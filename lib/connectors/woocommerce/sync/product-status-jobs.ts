/**
 * THE DURABLE "SET THIS PRODUCT'S SHOP STATUS" JOBS (lib/products/shop-status.ts says when one is owed).
 *
 *   - the intent is an `integration_outbox` row written inside the transaction that changes the status;
 *   - one un-awaited attempt runs after the commit; the `shopping-webhook-inbox` cron retries and parks;
 *   - EVERY ATTEMPT re-reads IMS, then the shop, then IMS again immediately before the PUT;
 *   - the PUT body is `{ status }` and nothing else. A product is `draft`, a variation `private`, and either is `publish`
 *     again only where IMS itself switched it off (`products.shopHiddenByImsAt`);
 *   - ONE ATTEMPT PER PRODUCT AT A TIME, from the first shop read to the last IMS re-read: the claim takes a per-product
 *     advisory lock and refuses while another row of the product is PROCESSING inside its lease. The later row is left
 *     as it is and claimed later;
 *   - a write whose answer never came may still arrive (`products.shopWriteUnconfirmedAt`). Until it no longer can, a
 *     reading that needs no write is not believed: the job waits and reads again;
 *   - `wc_sync_product_enabled` off, or a held write, keeps the row without spending an attempt; with the WooCommerce
 *     integration off nothing is claimed.
 *
 * The shop's other language copies are not written here: the shop's own plugins follow a status change made through its API.
 *
 * Retry bound: 8 attempts on the outbox's back-off, then PERMANENT_FAILED on Sync > Exceptions, where Replay is safe.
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
  type WcProductStatusOutboxPayload,
} from '@/lib/domain/integrations/outbox-registry'
import { SHOP_STATUS_SELECT, shopTime, shopWriteUnsettledMs, wantedShopStatusOfRow, type ShopStatusAction, type ShopStatusRow } from '@/lib/products/shop-status'
import { ownStatusOf } from '@/lib/products/status-inheritance'
import { createWriteLedger, runInWriteLedger, type WriteLedger } from '@/lib/security/write-ledger'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { wcFetch, wcPut } from '../api'
import { assertWcAttemptMayWrite, runWithWcAttemptFence, WC_ORDER_COMPLETION_ATTEMPT_DEADLINE_MS } from '../attempt-fence'
import { wooDrainHold } from '../producer-egress'
import { isPermanentWcPutRejection } from './product-sync'

const CONNECTOR = 'woocommerce'
const OPERATION = INTEGRATION_OUTBOX_OPERATIONS.woocommerce.productStatus
const WORKER_ID = 'woocommerce-product-status'
export const WC_PRODUCT_STATUS_MAX_ATTEMPTS = 8

const keyPrefix = (productId: string) => `${buildOutboxIdempotencyKey(CONNECTOR, OPERATION, productId)}:`

/**
 * Queue on the TRANSACTION CLIENT of the status change. Every row sends what IMS wants at the time it runs, so a new row
 * REPLACES the product's rows that wait and have never failed: repeated shop deliveries while product sync is off leave one
 * open job, not one each. The replacement is a fresh row (due now, and newer than a cut-off), never the old one re-armed.
 * A row a worker holds is kept (it may have read IMS before this change), and so is one that is being retried.
 * False when the producer-side hold shadowed it (a shadow record is written instead, and nothing is replaced).
 */
export async function scheduleWcProductStatus(tx: Prisma.TransactionClient, productId: string): Promise<boolean> {
  const enqueued = await enqueueIntegrationOutbox({
    connector: CONNECTOR,
    operation: OPERATION,
    idempotencyKey: `${keyPrefix(productId)}${randomUUID()}`,
    payloadJson: { productId } satisfies WcProductStatusOutboxPayload,
    producer: { subjectType: 'Product', subjectId: productId },
  }, { client: tx })
  if (isOutboxEnqueueShadowed(enqueued)) return false
  // A claim that took a row first makes this delete skip it; a claim that comes second finds it gone.
  await tx.integrationOutbox.deleteMany({
    where: {
      connector: CONNECTOR,
      operation: OPERATION,
      status: { in: [INTEGRATION_OUTBOX_STATUS.PENDING, INTEGRATION_OUTBOX_STATUS.RETRYABLE_FAILED] },
      attempts: 0,
      idempotencyKey: { startsWith: keyPrefix(productId) },
      id: { not: enqueued.id },
    },
  })
  return true
}

export type WcProductStatusRunSummary = { claimed: number; succeeded: number; retried: number; held: number; deadLettered: number; errors: string[] }

type Verdict =
  | { kind: 'done' }
  | { kind: 'retry'; reason: string }
  | { kind: 'held'; reason: string; retryDelayMs?: number }
  | { kind: 'needs-operator'; reason: string }

const productIdOf = (row: IntegrationOutboxRow): string | null => {
  const id = (row.payloadJson as { productId?: unknown } | null)?.productId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/** Bounded by the lease: the row of a worker that died stops blocking then, whether or not it has been parked. */
const onePerProduct = {
  keyOf: (row: IntegrationOutboxRow) => {
    const productId = productIdOf(row)
    return productId === null ? null : `woocommerce-product-status:${productId}`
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

const readProduct = (productId: string) => db.product.findUnique({ where: { id: productId }, select: SHOP_STATUS_SELECT })

async function productSyncEnabled(): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: 'wc_sync_product_enabled' } }))?.value === 'true'
}

async function log(productId: string, action: string, level: 'INFO' | 'WARNING' | 'ERROR', description: string) {
  await logActivity({ entityType: 'PRODUCT', entityId: productId, action, tag: 'sync', level, description, resolveUser: false }).catch(() => {})
}

type Located = { path: string; status: string } | 'missing' | { error: string; permanent?: boolean; notFound?: boolean }
type ShopObject = { id: number; sku: string; status: string }

/** The shop's explicit "no such object": 404 with WooCommerce's invalid-id code. A 404 for a missing route says nothing. */
const isShopNotFound = (error: string) => /^WC API error: 404 woocommerce_rest_[a-z_]*invalid_id\b/.test(error)

/**
 * One object of the shop, by the stored id, or by SKU where there is none or the shop says it is gone. A stored id that
 * now names another SKU is never written to. The stored id is not rewritten here.
 */
async function locateIn(collection: `/${string}`, storedId: bigint | null, sku: string): Promise<Located> {
  if (storedId !== null) {
    const { data, error } = await wcFetch(`/${collection.slice(1)}/${storedId}`)
    if (!error) {
      const object = data as ShopObject
      if (object.sku !== sku) return { error: `the shop object ${storedId} no longer has SKU ${sku}`, permanent: true }
      return { path: `${collection}/${storedId}`, status: object.status }
    }
    if (!isShopNotFound(error)) return { error }
  }
  const { data, error } = await wcFetch(collection, { sku, per_page: '100' })
  if (error) return { error, notFound: isShopNotFound(error) }
  const matches = (data as ShopObject[]).filter((object) => object.sku === sku)
  if (matches.length > 1) return { error: `the shop has ${matches.length} objects with SKU ${sku}`, permanent: true }
  return matches.length === 0 ? 'missing' : { path: `${collection}/${matches[0]!.id}`, status: matches[0]!.status }
}

async function locate(product: ShopStatusRow): Promise<Located> {
  if (!product.parentId) return locateIn('/products', product.externalProductId, product.sku)
  const parent = product.parent!
  const under = (parentId: bigint | string) => locateIn(`/products/${parentId}/variations`, product.externalProductId, product.sku)
  const storedParentId = parent.externalProductId
  if (storedParentId !== null) {
    const found = await under(storedParentId)
    if (found !== 'missing' && !('error' in found && found.notFound)) return found
    // Not there. If the stored PARENT is gone too, look for the parent by SKU.
    const { error } = await wcFetch(`/products/${storedParentId}`)
    if (!error) return 'missing'
    if (!isShopNotFound(error)) return { error }
  }
  const bySku = await locateIn('/products', null, parent.sku)
  if (bySku === 'missing' || 'error' in bySku) return bySku
  const found = await under(bySku.path.split('/').pop()!)
  return found !== 'missing' && 'error' in found && found.notFound ? 'missing' : found
}

async function attempt(productId: string, ledger: WriteLedger): Promise<Verdict> {
  const product = await readProduct(productId)
  const action = product && wantedShopStatusOfRow(product)
  // Superseded (set back meanwhile, or gone) is a success that touches the shop not at all.
  if (!product || !action) return { kind: 'done' }
  if (!(await productSyncEnabled())) return { kind: 'held', reason: 'WooCommerce product sync is switched off (wc_sync_product_enabled); the shop status waits' }

  const found = await locate(product)
  if (found === 'missing') {
    // A Component need not be in the shop at all, so that is no warning.
    await log(productId, 'wc_product_status_left', product.lifecycleStatus === 'COMPONENT' ? 'INFO' : 'WARNING', `${product.sku} was not found in the shop, so its status there was not changed`)
    return { kind: 'done' }
  }
  if ('error' in found) return { kind: found.permanent ? 'needs-operator' : 'retry', reason: found.error }

  const hidden = product.parentId ? 'private' : 'draft'
  const nothingToWrite = action === 'hide' ? found.status !== 'publish' : found.status !== hidden
  const unsettled = shopWriteUnsettledMs(product.shopWriteUnconfirmedAt)
  if (nothingToWrite && unsettled > 0) {
    return { kind: 'held', reason: `an earlier status write for ${product.sku} may still arrive in the shop; it is read again when it no longer can`, retryDelayMs: unsettled }
  }
  if (action === 'hide' && nothingToWrite) return { kind: 'done' }
  if (nothingToWrite) {
    // Changed in the shop since IMS switched it off: the shop's choice stands.
    await db.product.update({ where: { id: productId }, data: { shopHiddenByImsAt: null, shopWriteUnconfirmedAt: null } })
    if (found.status !== 'publish') {
      await log(productId, 'wc_product_status_left', 'INFO', `${product.sku} is "${found.status}" in the shop, not as IMS left it, so it was not published`)
    }
    return { kind: 'done' }
  }
  return write(productId, ledger, product, action, found.path, action === 'hide' ? hidden : 'publish')
}

async function write(productId: string, ledger: WriteLedger, product: ShopStatusRow, action: ShopStatusAction, path: string, status: string): Promise<Verdict> {
  // The mark is written BEFORE the request: a write whose answer is lost is still known to be ours. It is withdrawn only when
  // the request certainly changed nothing: it never left (the transport counts a write as it dispatches it), or the shop
  // refused it for good. A mark kept for a write that did not arrive is harmless: the retry writes it, and a return to Active
  // finds the object published and clears it.
  const marked = action === 'hide' && product.shopHiddenByImsAt === null
  await db.product.update({ where: { id: productId }, data: { shopWriteUnconfirmedAt: new Date(), shopHiddenByImsAt: marked ? new Date() : undefined } })
  const unmark = async () => {
    await db.product.update({ where: { id: productId }, data: { shopWriteUnconfirmedAt: product.shopWriteUnconfirmedAt, shopHiddenByImsAt: marked ? null : undefined } })
  }
  const writesBefore = ledger.writes
  const nothingLeft = () => ledger.writes === writesBefore

  let answer: Awaited<ReturnType<typeof wcPut>>
  try {
    // Re-reads IMS (stillWanted) and the row's ownership immediately before the request.
    await assertWcAttemptMayWrite()
    answer = await wcPut(path, { status })
  } catch (error) {
    if (nothingLeft()) await unmark()
    throw error
  }
  if (answer.held) {
    await unmark()
    return { kind: 'held', reason: answer.error ?? 'the write to WooCommerce is held' }
  }
  if (answer.error) {
    const permanent = isPermanentWcPutRejection(answer.error)
    if (permanent || nothingLeft()) await unmark()
    return { kind: permanent ? 'needs-operator' : 'retry', reason: answer.error }
  }
  const stored = answer.data as { status?: string; date_modified_gmt?: string } | null
  if (stored?.status !== status) return { kind: 'needs-operator', reason: `the shop accepted the request but the status of ${product.sku} is "${stored?.status}", not "${status}"` }

  await db.product.update({
    where: { id: productId },
    data: { shopStatusWrittenAt: shopTime(stored.date_modified_gmt) ?? new Date(), shopHiddenByImsAt: action === 'show' ? null : undefined, shopWriteUnconfirmedAt: null },
  })
  await log(productId, 'wc_product_status_set', 'INFO', `${product.sku} set to "${status}" in the shop (${action === 'show' ? 'Active again in IMS' : ownStatusOf(product) === 'COMPONENT' ? 'a Component in IMS' : 'archived in IMS'})`)

  // A change made while the request was on the wire.
  const now = await readProduct(productId)
  const next = now && wantedShopStatusOfRow(now)
  return next && next !== action ? { kind: 'retry', reason: `${product.sku} changed in IMS while its shop status was being written` } : { kind: 'done' }
}

/**
 * Rows claimed by a worker that never recorded a result (a killed process): PERMANENT_FAILED, visible, never re-claimed
 * automatically. Compare-and-set on the dead worker's own lock. Returns how many were parked.
 */
async function parkStaleWcProductStatusClaims(now: Date): Promise<number> {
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
        lastError: 'the worker never recorded a result, so it is not known whether the shop was changed; Replay re-reads both systems first',
        nextAttemptAt: null, lockedAt: null, lockedBy: null, attempts: { increment: 1 },
      },
    })
    if (result.count === 0) continue
    parked++
    const productId = (row.payloadJson as { productId?: string } | null)?.productId ?? 'unknown'
    await log(productId, 'wc_product_status_dead_lettered', 'ERROR', `It is not known whether the shop status of product ${productId} was changed. Replay it from Sync exceptions.`)
  }
  return parked
}

/** Claim and run the queued jobs, one at a time. Never throws for a job's own failure. */
export async function processWcProductStatusJobs(options: { productIds?: string[]; limit?: number; now?: Date } = {}): Promise<WcProductStatusRunSummary> {
  const summary: WcProductStatusRunSummary = { claimed: 0, succeeded: 0, retried: 0, held: 0, deadLettered: 0, errors: [] }
  if (options.productIds?.length === 0) return summary
  // The integration switched off: claim nothing, so the rows wait with every attempt unspent. Asked here because the attempt
  // straight after a save does not pass the cron route's own check.
  if (!(await isIntegrationPluginEnabled('woocommerce'))) return summary
  // The claim boundary of the producer-side hold: while held, claim nothing and spend no attempt.
  if (wooDrainHold(undefined, 'product.status').held) return summary
  if (!options.productIds) summary.deadLettered += await parkStaleWcProductStatusClaims(options.now ?? new Date())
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
      maxAttempts: WC_PRODUCT_STATUS_MAX_ATTEMPTS,
      now: options.now ?? new Date(),
    })
    if (!job?.lockedAt) break
    attempted.push(job.id)
    summary.claimed++
    const claim = { id: job.id, workerId: WORKER_ID, lockedAt: job.lockedAt }
    let productId: string
    try {
      productId = parseIntegrationOutboxPayload<WcProductStatusOutboxPayload>({ connector: CONNECTOR, operation: OPERATION, payloadJson: job.payloadJson, rowId: job.id }).productId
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

    const ledger = createWriteLedger()
    let verdict: Verdict
    try {
      const wanted = async () => {
        const product = await readProduct(productId)
        return product ? wantedShopStatusOfRow(product) : null
      }
      const actionAtStart = await wanted()
      const fence = {
        signal: AbortSignal.timeout(WC_ORDER_COMPLETION_ATTEMPT_DEADLINE_MS),
        stillOwned: async () => (await db.integrationOutbox.count({ where: { id: job.id, status: 'PROCESSING', lockedBy: WORKER_ID, lockedAt: job.lockedAt } })) === 1,
        mayStillSend: async () => (await currentOutboxRowBeforeCutoff(job)) === null,
        stillWanted: async () => (await wanted()) === actionAtStart && await productSyncEnabled() && await isIntegrationPluginEnabled('woocommerce'),
      }
      verdict = await runInWriteLedger(ledger, () => runWithWcAttemptFence(fence, () => attempt(productId, ledger)))
    } catch (error) {
      verdict = { kind: 'retry', reason: error instanceof Error ? error.message : String(error) }
    }

    try {
      if (verdict.kind === 'done') {
        await markIntegrationOutboxSuccess(claim)
        summary.succeeded++
        continue
      }
      summary.errors.push(verdict.reason)
      if (verdict.kind === 'needs-operator') {
        await markIntegrationOutboxPermanentFailure({ ...claim, error: verdict.reason })
        summary.deadLettered++
        await log(productId, 'wc_product_status_dead_lettered', 'ERROR', `The shop status of product ${productId} needs an operator: ${verdict.reason}`)
        continue
      }
      const row = await markIntegrationOutboxRetryableFailure({
        ...claim,
        error: verdict.reason,
        ...(verdict.kind === 'held' ? { heldWithoutAttempt: true, retryDelayMs: verdict.retryDelayMs } : {}),
        noWriteSent: ledger.writes === 0,
        attemptsBeforeFailure: job.attempts,
        maxAttempts: WC_PRODUCT_STATUS_MAX_ATTEMPTS,
        now: options.now,
      })
      if (verdict.kind === 'held') {
        summary.held++
      } else if (row.status === INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED) {
        summary.deadLettered++
        await log(productId, 'wc_product_status_dead_lettered', 'ERROR', `Setting the shop status of product ${productId} gave up after ${WC_PRODUCT_STATUS_MAX_ATTEMPTS} attempts (${verdict.reason}). Fix the cause, then Replay it from Sync exceptions.`)
      } else {
        summary.retried++
        await log(productId, 'wc_product_status_retry', 'WARNING', `Setting the shop status of product ${productId} will be retried: ${verdict.reason}`)
      }
    } catch (error) {
      summary.errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  return summary
}
