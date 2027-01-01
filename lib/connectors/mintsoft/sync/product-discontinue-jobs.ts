/**
 * THE DURABLE "SET OR REMOVE MINTSOFT'S DISCONTINUED MARK" JOBS (lib/domain/wms/product-discontinue.ts says when one is owed).
 *
 *   - the intent is an `integration_outbox` row written inside the transaction that changes the status; the `mintsoft-webhook-sweeper`
 *     cron sends, retries and parks. Nothing is sent from inside a save;
 *   - THE REQUEST is the one verified on the live tenant (see ../first-load-archive-write.ts): `POST /api/Product` with ONLY
 *     `{ID, SKU, DisCont}`. HTTP 200 proves nothing: `Success === true` is required and the product is read back;
 *   - DISCONTINUE ONLY WITH NO STOCK: the stock of the product over every warehouse Mintsoft lists is read first. Any stock, a warehouse
 *     list or stock list that cannot be read, a list that misses a warehouse connected to IMS, or no stock row for it anywhere (never read as 0) = nothing is sent. Stock: the job waits and
 *     looks again, without spending an attempt, for as long as it takes;
 *   - REMOVE ONLY WHAT IMS SET (`wms_product_links.discontinuedByImsExternalId`). A product already marked when IMS looks is done, and is
 *     not recorded as ours (the first-load archive command's marks stay that way too);
 *   - BUNDLES ARE LEFT ALONE: the write was never verified on a Mintsoft bundle;
 *   - EVERY ATTEMPT re-reads IMS, the Mintsoft product and (to discontinue) its stock, then IMS again immediately before the POST;
 *   - one attempt per product at a time; a write whose answer never came may still arrive (`discontinueUnconfirmedAt`), and until it no
 *     longer can, a reading that needs no write is not believed.
 *
 * Retry bound: 8 attempts on the outbox's back-off, then PERMANENT_FAILED on Sync > Exceptions, where Replay is safe.
 * Requests are sequential and paced. `POST /api/Auth` is never asked for from here (withMintsoftNoLogin).
 */
import { randomUUID } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import {
  buildOutboxIdempotencyKey,
  claimIntegrationOutboxWork,
  enqueueIntegrationOutbox,
  isOutboxEnqueueShadowed,
  markIntegrationOutboxPermanentFailure,
  markIntegrationOutboxRetryableFailure,
  markIntegrationOutboxSuccess,
  currentOutboxRowBeforeCutoff,
  refuseClaimedJobBeforeCutoff,
  INTEGRATION_OUTBOX_STATUS,
  type IntegrationOutboxClient,
  type IntegrationOutboxRow,
} from '@/lib/domain/integrations/outbox'
import { INTEGRATION_OUTBOX_DRAIN_LEASES_MS } from '@/lib/domain/integrations/outbox-leases'
import {
  INTEGRATION_OUTBOX_OPERATIONS,
  parseIntegrationOutboxPayload,
  type MintsoftProductDiscontinueOutboxPayload,
} from '@/lib/domain/integrations/outbox-registry'
import { isMarkedByIms, wantedWmsDiscontinue } from '@/lib/domain/wms/product-discontinue'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { withMintsoftNoLogin } from '../api/auth-no-login'
import { getMintsoftApiConfiguration } from '../api/auth'
import { mintsoftRequest } from '../api/client'
import { extractMintsoftArrayPayloadStrict, extractMintsoftObjectPayload, normalizeMintsoftStockLevels } from '../api/normalizers'
import { mintsoftDrainHold } from '../producer-egress'

const CONNECTOR = 'mintsoft'
const OPERATION = INTEGRATION_OUTBOX_OPERATIONS.mintsoft.productDiscontinue
const WORKER_ID = 'mintsoft-product-discontinue'
export const MINTSOFT_DISCONTINUE_MAX_ATTEMPTS = 8
/** How long a job waits before it looks at the stock again. */
export const MINTSOFT_DISCONTINUE_STOCK_WAIT_MS = 6 * 60 * 60_000
/** How long a write whose answer never came may still take effect in Mintsoft. Longer than the request timeout and the drain lease. */
export const MINTSOFT_DISCONTINUE_SETTLE_MS = 15 * 60_000
const REQUEST_TIMEOUT_MS = 60_000
const MIN_INTERVAL_MS = 1000

const keyPrefix = (productId: string) => `${buildOutboxIdempotencyKey(CONNECTOR, OPERATION, productId)}:`

/**
 * Queue on the TRANSACTION CLIENT of the status change. One row per change; every row sends what IMS wants at the time it runs, so two are
 * harmless. False when the producer-side hold shadowed it (a shadow record is written instead, and nothing is sent later).
 */
export async function scheduleMintsoftProductDiscontinue(tx: Prisma.TransactionClient, productId: string): Promise<boolean> {
  const enqueued = await enqueueIntegrationOutbox({
    connector: CONNECTOR,
    operation: OPERATION,
    idempotencyKey: `${keyPrefix(productId)}${randomUUID()}`,
    payloadJson: { productId } satisfies MintsoftProductDiscontinueOutboxPayload,
    producer: { subjectType: 'Product', subjectId: productId },
  }, { client: tx })
  return !isOutboxEnqueueShadowed(enqueued)
}

export type MintsoftDiscontinueRunSummary = {
  claimed: number
  succeeded: number
  retried: number
  /** Kept without spending an attempt: the hold, or an earlier write that may still arrive. */
  held: number
  /** Kept without spending an attempt: Mintsoft still holds stock of the product (or does not say it holds none). */
  waiting: number
  deadLettered: number
  errors: string[]
}

type Verdict =
  | { kind: 'done' }
  | { kind: 'retry'; reason: string }
  | { kind: 'held'; reason: string; retryDelayMs?: number }
  | { kind: 'waiting'; reason: string }
  | { kind: 'needs-operator'; reason: string }

const SELECT = {
  id: true,
  sku: true,
  lifecycleStatus: true,
  wmsProductLinks: {
    where: { connector: CONNECTOR },
    select: { id: true, externalProductId: true, discontinuedByImsExternalId: true, discontinueUnconfirmedAt: true },
    take: 1,
  },
} satisfies Prisma.ProductSelect

async function readWanted(productId: string) {
  const product = await db.product.findUnique({ where: { id: productId }, select: SELECT })
  const link = product?.wmsProductLinks[0]
  if (!product || !link) return null
  const action = wantedWmsDiscontinue(product.lifecycleStatus, isMarkedByIms(link))
  return action === null ? null : { product, link, action }
}
type Wanted = NonNullable<Awaited<ReturnType<typeof readWanted>>>

/** One Mintsoft request, at least `interval` after the one before it. */
type Request = typeof mintsoftRequest
function paced(interval: number): Request {
  let last = 0
  return (async (path: string, init?: RequestInit) => {
    const wait = last + interval - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      return await mintsoftRequest(path, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } finally {
      last = Date.now()
    }
  }) as Request
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string; held?: boolean }

type RemoteProduct = { sku: string; discontinued: boolean | null; bundle: boolean | null; clientId: unknown }

async function readRemote(request: Request, externalId: string): Promise<Read<RemoteProduct | 'missing'>> {
  const answer = await request<unknown>(`/api/Product/${encodeURIComponent(externalId)}`)
  if (answer.status === 404) return { ok: true, value: 'missing' }
  if (answer.error) return { ok: false, reason: `the Mintsoft product ${externalId} could not be read: ${answer.error}`, held: answer.held }
  const raw = extractMintsoftObjectPayload(answer.data)
  if (!raw || String(raw.ID) !== externalId || typeof raw.SKU !== 'string') return { ok: false, reason: `Mintsoft's answer for product ${externalId} is not that product` }
  return {
    ok: true,
    value: {
      sku: raw.SKU,
      discontinued: typeof raw.DisCont === 'boolean' ? raw.DisCont : null,
      bundle: typeof raw.Bundle === 'boolean' ? raw.Bundle : null,
      clientId: raw.ClientId,
    },
  }
}

/** The stock of one product over every warehouse Mintsoft lists, which must include every one connected to IMS. Any doubt is a failed read, never a zero. */
async function readStock(request: Request, externalId: string, sku: string, clientId: unknown): Promise<Read<{ rows: number; onHand: number }>> {
  const listed = await request<unknown>('/api/Warehouse')
  if (listed.error) return { ok: false, reason: `the Mintsoft warehouse list could not be read: ${listed.error}`, held: listed.held }
  try {
    const warehouses = extractMintsoftArrayPayloadStrict(listed.data, 'Warehouse').map((item) => {
      const raw = extractMintsoftObjectPayload(item)
      const id = String(raw?.ID ?? raw?.Id ?? raw?.WarehouseId ?? '')
      if (!/^[1-9][0-9]*$/.test(id)) throw new Error('a listed warehouse has no usable id')
      return id
    })
    if (warehouses.length === 0) return { ok: false, reason: 'Mintsoft lists no warehouse, so the stock of the product is unknown' }
    // A list without a warehouse IMS is connected to is not the whole list: its stock would be read as none.
    const connected = await db.externalWmsBinding.findMany({ where: { connector: CONNECTOR, active: true }, select: { externalWarehouseId: true } })
    const unlisted = connected.map((binding) => binding.externalWarehouseId.trim()).filter((id) => !warehouses.includes(id))
    if (unlisted.length > 0) return { ok: false, reason: `Mintsoft does not list warehouse ${unlisted.join(', ')}, which is connected to IMS, so the stock of the product is unknown` }
    let rows = 0
    let onHand = 0
    for (const warehouse of warehouses) {
      const answer = await request<unknown>(`/api/Product/StockLevels?${new URLSearchParams({ WarehouseId: warehouse })}`)
      if (answer.error) return { ok: false, reason: `the stock of Mintsoft warehouse ${warehouse} could not be read: ${answer.error}`, held: answer.held }
      for (const line of normalizeMintsoftStockLevels(answer.data)) {
        const raw = line.raw as { ProductId?: unknown; WarehouseId?: unknown; ClientId?: unknown } | undefined
        const rowId = String(raw?.ProductId ?? '')
        if (!/^[1-9][0-9]*$/.test(rowId)) return { ok: false, reason: `a stock row of Mintsoft warehouse ${warehouse} names no product` }
        if (rowId !== externalId) {
          if (line.sku === sku.trim()) return { ok: false, reason: `the stock of Mintsoft warehouse ${warehouse} holds ${sku} under another product id (${rowId})` }
          continue
        }
        // As in first-load-archive-write.ts: a row that contradicts the question proves nothing about this product.
        if (String(raw?.WarehouseId) !== warehouse || String(raw?.ClientId) !== String(clientId) || line.sku !== sku.trim()) {
          return { ok: false, reason: `the stock row of ${sku} in Mintsoft warehouse ${warehouse} does not name that warehouse, our client and that SKU` }
        }
        rows += 1
        onHand += line.onHand
      }
    }
    return { ok: true, value: { rows, onHand } }
  } catch (error) {
    return { ok: false, reason: `Mintsoft's stock could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function log(productId: string, action: string, level: 'INFO' | 'WARNING' | 'ERROR', description: string) {
  await logActivity({ entityType: 'PRODUCT', entityId: productId, action: `mintsoft_product_discontinue_${action}`, tag: 'sync', level, description, resolveUser: false }).catch(() => {})
}

const unsettledMs = (unconfirmedAt: Date | null) => (unconfirmedAt ? Math.max(0, unconfirmedAt.getTime() + MINTSOFT_DISCONTINUE_SETTLE_MS - Date.now()) : 0)

/** Write the two IMS columns of the link, only while the link still names the same Mintsoft product. */
async function mark(link: Wanted['link'], data: { discontinuedByImsExternalId?: string | null; discontinueUnconfirmedAt?: Date | null }) {
  await db.wmsProductLink.updateMany({ where: { id: link.id, externalProductId: link.externalProductId }, data })
}

const unsettledVerdict = (sku: string, retryDelayMs: number): Verdict => ({ kind: 'held', reason: `an earlier write for ${sku} may still arrive in Mintsoft; it is read again when it no longer can`, retryDelayMs })

const failed = (read: { reason: string; held?: boolean }): Verdict => ({ kind: read.held ? 'held' : 'retry', reason: read.reason })

async function attempt(productId: string, request: Request, mayStillSend: () => Promise<boolean>): Promise<Verdict> {
  const wanted = await readWanted(productId)
  // Superseded (set back meanwhile, gone, or unlinked) is a success that touches Mintsoft not at all.
  if (!wanted) return { kind: 'done' }
  const { product, link, action } = wanted
  const externalId = link.externalProductId
  if (!/^[1-9][0-9]*$/.test(externalId)) return { kind: 'needs-operator', reason: `the Mintsoft product id stored for ${product.sku} ("${externalId}") is not a number` }

  const found = await readRemote(request, externalId)
  if (!found.ok) return failed(found)
  if (found.value === 'missing') {
    await log(productId, 'left', 'WARNING', `${product.sku} was not found in Mintsoft, so its discontinued mark there was not changed`)
    return { kind: 'done' }
  }
  const remote = found.value
  const { clientId } = await getMintsoftApiConfiguration()
  if (remote.sku !== product.sku) return { kind: 'needs-operator', reason: `Mintsoft product ${externalId} has SKU "${remote.sku}", not "${product.sku}"` }
  if (clientId && String(remote.clientId) !== String(clientId)) return { kind: 'needs-operator', reason: `Mintsoft product ${externalId} of ${product.sku} belongs to another client` }
  if (remote.discontinued === null) return { kind: 'needs-operator', reason: `Mintsoft does not say whether ${product.sku} is discontinued` }

  const target = action === 'discontinue'
  if (remote.discontinued === target) {
    const unsettled = unsettledMs(link.discontinueUnconfirmedAt)
    if (unsettled > 0) return unsettledVerdict(product.sku, unsettled)
    // Discontinued already: done, and not ours unless IMS set it. Restoring: the mark is gone already, so is IMS's claim.
    await mark(link, { discontinueUnconfirmedAt: null, ...(target ? {} : { discontinuedByImsExternalId: null }) })
    return { kind: 'done' }
  }
  if (remote.bundle !== false) {
    await log(productId, 'left', 'WARNING', `${product.sku} is ${remote.bundle ? 'a bundle' : 'not stated to be a single product'} in Mintsoft, so its discontinued mark was not changed. Set it in Mintsoft if it should be.`)
    return { kind: 'done' }
  }
  if (target) {
    const stock = await readStock(request, externalId, product.sku, remote.clientId)
    if (!stock.ok) return failed(stock)
    if (stock.value.rows === 0) return { kind: 'waiting', reason: `Mintsoft shows no stock record of ${product.sku} in any warehouse, so its stock is unknown and it is not marked discontinued` }
    if (stock.value.onHand !== 0) return { kind: 'waiting', reason: `Mintsoft still holds ${stock.value.onHand} of ${product.sku}, so it is not marked discontinued yet` }
  }
  return write(request, wanted, remote.sku, mayStillSend)
}

async function write(request: Request, wanted: Wanted, sku: string, mayStillSend: () => Promise<boolean>): Promise<Verdict> {
  const { product, link, action } = wanted
  const target = action === 'discontinue'
  const externalId = link.externalProductId

  // Re-read immediately before sending.
  const now = await readWanted(product.id)
  if (now?.action !== action || now.link.externalProductId !== externalId) return { kind: 'retry', reason: `${product.sku} changed in IMS before its Mintsoft write` }
  if (!(await mayStillSend())) return { kind: 'retry', reason: `the Mintsoft write of ${product.sku} is no longer allowed to leave` }

  // Recorded BEFORE the request: a write whose answer is lost is still known to be ours. Withdrawn only when the request certainly
  // changed nothing: it never left, or Mintsoft answered that it refused it (Success false, or a direct 401).
  await mark(link, { discontinueUnconfirmedAt: new Date(), ...(target ? { discontinuedByImsExternalId: externalId } : {}) })
  const unmark = () => mark(link, { discontinueUnconfirmedAt: link.discontinueUnconfirmedAt, discontinuedByImsExternalId: link.discontinuedByImsExternalId })

  const answer = await request<unknown>('/api/Product', { method: 'POST', body: JSON.stringify({ ID: Number(externalId), SKU: sku, DisCont: target }) })
  if (answer.held) {
    await unmark()
    return { kind: 'held', reason: answer.error ?? 'the write to Mintsoft is held' }
  }
  if (answer.error) {
    // A 401 straight back from this request (no redirect followed) proves it was not processed: the rule in ../api/client.ts.
    if (answer.status === 401 && answer.redirectsFollowed === 0) await unmark()
    return { kind: 'retry', reason: answer.error }
  }
  const body = answer.data as { Success?: unknown; Message?: unknown } | null
  if (body?.Success === false) {
    await unmark()
    return { kind: 'retry', reason: `Mintsoft refused the change of ${sku}: ${String(body.Message ?? '(no message)').slice(0, 200)}` }
  }
  if (body?.Success !== true) return { kind: 'retry', reason: `Mintsoft answered without saying whether the change of ${sku} succeeded` }

  const after = await readRemote(request, externalId)
  if (!after.ok) return { kind: 'retry', reason: after.reason }
  if (after.value === 'missing' || after.value.discontinued !== target) {
    return { kind: 'needs-operator', reason: `Mintsoft accepted the change but ${sku} does not read as ${target ? '' : 'not '}discontinued` }
  }
  // An EARLIER write with no answer can still arrive after this one: its time and IMS's claim stay until it no longer can, so that it is read again.
  const earlier = unsettledMs(link.discontinueUnconfirmedAt) > 0 ? link.discontinueUnconfirmedAt : null
  await mark(link, { discontinueUnconfirmedAt: earlier, discontinuedByImsExternalId: target || earlier ? externalId : null })
  await log(product.id, 'set', 'INFO', `${sku} ${target ? 'marked discontinued in Mintsoft (archived in IMS)' : 'no longer marked discontinued in Mintsoft (no longer archived in IMS)'}`)

  // A change made while the request was on the wire.
  const next = await readWanted(product.id)
  // While the claim is kept, a restored product still reads as wanting a restore: that is the same action, not a change.
  if (next && next.action !== action) return { kind: 'retry', reason: `${sku} changed in IMS while its Mintsoft mark was being written` }
  return earlier ? unsettledVerdict(sku, unsettledMs(earlier)) : { kind: 'done' }
}

const productIdOf = (row: IntegrationOutboxRow): string | null => {
  const id = (row.payloadJson as { productId?: unknown } | null)?.productId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/** Bounded by the lease: the row of a worker that died stops blocking then, whether or not it has been parked. */
const onePerProduct = {
  keyOf: (row: IntegrationOutboxRow) => {
    const productId = productIdOf(row)
    return productId === null ? null : `${WORKER_ID}:${productId}`
  },
  mayClaim: async (tx: IntegrationOutboxClient, row: IntegrationOutboxRow, now: Date) => (await tx.integrationOutbox.findMany({
    where: {
      connector: CONNECTOR,
      operation: OPERATION,
      status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
      lockedAt: { gt: new Date(now.getTime() - INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default) },
      id: { not: row.id },
      payloadJson: { path: ['productId'], equals: productIdOf(row)! },
    },
    take: 1,
  })).length === 0,
}

/** Rows claimed by a worker that never recorded a result: PERMANENT_FAILED, visible, never re-claimed automatically. */
async function parkStaleMintsoftDiscontinueClaims(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default)
  const rows = await db.integrationOutbox.findMany({
    where: { connector: CONNECTOR, operation: OPERATION, status: INTEGRATION_OUTBOX_STATUS.PROCESSING, lockedAt: { lt: cutoff } },
    select: { id: true, lockedBy: true, lockedAt: true, payloadJson: true },
    take: 100,
  })
  let parked = 0
  for (const row of rows) {
    const result = await db.integrationOutbox.updateMany({
      where: { id: row.id, status: INTEGRATION_OUTBOX_STATUS.PROCESSING, lockedBy: row.lockedBy, lockedAt: row.lockedAt },
      data: {
        status: INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED,
        lastError: 'the worker never recorded a result, so it is not known whether Mintsoft was changed; Replay re-reads both systems first',
        nextAttemptAt: null, lockedAt: null, lockedBy: null, attempts: { increment: 1 },
      },
    })
    if (result.count === 0) continue
    parked++
    const productId = (row.payloadJson as { productId?: string } | null)?.productId ?? 'unknown'
    await log(productId, 'dead_lettered', 'ERROR', `It is not known whether the Mintsoft discontinued mark of product ${productId} was changed. Replay it from Sync exceptions.`)
  }
  return parked
}

/** Claim and run the queued jobs, one at a time. Never throws for a job's own failure. */
export async function processMintsoftProductDiscontinueJobs(
  options: { productIds?: string[]; limit?: number; now?: Date; minIntervalMs?: number } = {},
): Promise<MintsoftDiscontinueRunSummary> {
  const summary: MintsoftDiscontinueRunSummary = { claimed: 0, succeeded: 0, retried: 0, held: 0, waiting: 0, deadLettered: 0, errors: [] }
  if (options.productIds?.length === 0) return summary
  // Switched off, or held: claim nothing, so the rows wait with every attempt unspent.
  if (!(await isIntegrationPluginEnabled('mintsoft'))) return summary
  if (mintsoftDrainHold().held) return summary
  if (!options.productIds) summary.deadLettered += await parkStaleMintsoftDiscontinueClaims(options.now ?? new Date())
  const request = paced(options.minIntervalMs ?? MIN_INTERVAL_MS)
  const attempted: string[] = []
  const startedAt = Date.now()

  while (attempted.length < (options.limit ?? 25) && Date.now() - startedAt < 60_000) {
    const [job] = await claimIntegrationOutboxWork({
      connector: CONNECTOR,
      operation: OPERATION,
      ...(options.productIds ? { idempotencyKeyPrefixes: options.productIds.map(keyPrefix) } : {}),
      limit: 100,
      claimLimit: 1,
      claimGate: onePerProduct,
      excludeIds: attempted,
      workerId: WORKER_ID,
      maxAttempts: MINTSOFT_DISCONTINUE_MAX_ATTEMPTS,
      now: options.now ?? new Date(),
    })
    if (!job?.lockedAt) break
    attempted.push(job.id)
    summary.claimed++
    const claim = { id: job.id, workerId: WORKER_ID, lockedAt: job.lockedAt }
    let productId: string
    try {
      productId = parseIntegrationOutboxPayload<MintsoftProductDiscontinueOutboxPayload>({ connector: CONNECTOR, operation: OPERATION, payloadJson: job.payloadJson, rowId: job.id }).productId
    } catch (error) {
      await markIntegrationOutboxPermanentFailure({ ...claim, error: error instanceof Error ? error.message : String(error) })
      summary.deadLettered++
      continue
    }
    const parkedBeforeCutoff = await refuseClaimedJobBeforeCutoff(job, WORKER_ID, options.now ? { now: options.now } : {})
    if (parkedBeforeCutoff !== null) {
      summary.deadLettered++
      summary.errors.push(parkedBeforeCutoff)
      continue
    }

    const mayStillSend = async () => (await db.integrationOutbox.count({ where: { id: job.id, status: 'PROCESSING', lockedBy: WORKER_ID, lockedAt: job.lockedAt } })) === 1
      && (await currentOutboxRowBeforeCutoff(job)) === null
      && await isIntegrationPluginEnabled('mintsoft')
    let verdict: Verdict
    try {
      verdict = await withMintsoftNoLogin(() => attempt(productId, request, mayStillSend))
    } catch (error) {
      verdict = { kind: 'retry', reason: error instanceof Error ? error.message : String(error) }
    }

    try {
      if (verdict.kind === 'done') {
        await markIntegrationOutboxSuccess(claim)
        summary.succeeded++
        continue
      }
      if (verdict.kind === 'needs-operator') {
        summary.errors.push(verdict.reason)
        await markIntegrationOutboxPermanentFailure({ ...claim, error: verdict.reason })
        summary.deadLettered++
        await log(productId, 'dead_lettered', 'ERROR', `The Mintsoft discontinued mark of product ${productId} needs an operator: ${verdict.reason}`)
        continue
      }
      const spared = verdict.kind === 'held' || verdict.kind === 'waiting'
      const row = await markIntegrationOutboxRetryableFailure({
        ...claim,
        error: verdict.reason,
        ...(spared ? { heldWithoutAttempt: true } : {}),
        ...(verdict.kind === 'held' ? { retryDelayMs: verdict.retryDelayMs } : {}),
        ...(verdict.kind === 'waiting' ? { retryDelayMs: MINTSOFT_DISCONTINUE_STOCK_WAIT_MS } : {}),
        attemptsBeforeFailure: job.attempts,
        maxAttempts: MINTSOFT_DISCONTINUE_MAX_ATTEMPTS,
        now: options.now,
      })
      if (verdict.kind === 'waiting') {
        summary.waiting++
        // Said once per job and figure, not every time the job looks again.
        if (job.lastError !== verdict.reason) await log(productId, 'waiting_stock', 'WARNING', `${verdict.reason}. IMS looks again later and marks it once the stock is gone.`)
      } else if (verdict.kind === 'held') {
        summary.held++
      } else if (row.status === INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED) {
        summary.errors.push(verdict.reason)
        summary.deadLettered++
        await log(productId, 'dead_lettered', 'ERROR', `Changing the Mintsoft discontinued mark of product ${productId} gave up after ${MINTSOFT_DISCONTINUE_MAX_ATTEMPTS} attempts (${verdict.reason}). Fix the cause, then Replay it from Sync exceptions.`)
      } else {
        summary.errors.push(verdict.reason)
        summary.retried++
        await log(productId, 'retry', 'WARNING', `Changing the Mintsoft discontinued mark of product ${productId} will be retried: ${verdict.reason}`)
      }
    } catch (error) {
      summary.errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  return summary
}

