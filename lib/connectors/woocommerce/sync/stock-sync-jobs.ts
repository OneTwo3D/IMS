import { db } from '@/lib/db'
import { logActivity, logActivityPersisted } from '@/lib/activity-log'
import { COMPONENT_PRODUCT_STATUSES } from '@/lib/products/lifecycle'
import { pushStockToWc } from './stock-sync'
import type { StockSyncReason } from '@/app/generated/prisma/enums'
import {
  buildWcStockSyncOutboxPayload,
  parseWcStockSyncPayload,
  type WcStockSyncOutboxPayload,
} from './stock-sync-job-payload'
import {
  buildOutboxIdempotencyKey,
  claimIntegrationOutboxWork,
  enqueueIntegrationOutbox,
  INTEGRATION_OUTBOX_STATUS,
  isOutboxEnqueueShadowed,
  markIntegrationOutboxPermanentFailure,
  markIntegrationOutboxRetryableFailure,
  currentOutboxRowBeforeCutoff,
  outboxRowBeforeCutoff,
  refuseClaimedJobBeforeCutoff,
  type IntegrationOutboxRow,
} from '@/lib/domain/integrations/outbox'
import { INTEGRATION_OUTBOX_OPERATIONS } from '@/lib/domain/integrations/outbox-registry'
import { INTEGRATION_OUTBOX_DRAIN_LEASES_MS } from '@/lib/domain/integrations/outbox-leases'
import { wooDrainHold } from '../producer-egress'
import { PRODUCER_HELD_RETRY_DELAY_MS } from '@/lib/security/producer-disposition-constants'
import { runWithWcAttemptFence } from '../attempt-fence'
import { createWriteLedger, runInWriteLedger } from '@/lib/security/write-ledger'
import { WC_DRAIN_CLAIM_BUDGET_MS, WC_DRAIN_SCAN_WINDOW } from './order-status-claim-gate'

const WEBHOOK_ECHO_WINDOW_MS = 10 * 60 * 1000
const WC_STOCK_SYNC_CONNECTOR = 'woocommerce'
const WC_STOCK_SYNC_OPERATION = INTEGRATION_OUTBOX_OPERATIONS.woocommerce.stockSync
const WC_STOCK_SYNC_WORKER_ID = 'woocommerce-stock-sync'
const WC_STOCK_SYNC_MAX_ATTEMPTS = 12
const immediateStockSyncProductIds = new Set<string>()
let immediateStockSyncScheduled = false

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const MAX_DEPENDENT_KIT_DEPTH = 10

/**
 * Every KIT that contains one of `productIds` as a component, at any nesting depth (a gift box holding a kit that holds the
 * changed component is stale too). Breadth-first and bounded: a kit cycle adds nothing new and the depth is capped.
 */
export async function expandDependentKitIds(productIds: string[]): Promise<string[]> {
  if (productIds.length === 0) return []
  const found = new Set<string>()
  let frontier = [...new Set(productIds)]
  for (let depth = 0; depth < MAX_DEPENDENT_KIT_DEPTH && frontier.length > 0; depth++) {
    const rows = await db.productComponent.findMany({
      where: {
        componentId: { in: frontier },
        product: { lifecycleStatus: { in: COMPONENT_PRODUCT_STATUSES }, type: 'KIT' },
      },
      select: { productId: true },
    })
    frontier = []
    for (const row of rows) {
      if (found.has(row.productId)) continue
      found.add(row.productId)
      frontier.push(row.productId)
    }
  }
  return [...found]
}

async function expandProductScope(productIds: string[]): Promise<string[]> {
  const normalized = [...new Set(productIds.filter(Boolean))]
  if (normalized.length === 0) return []
  const dependentKitIds = await expandDependentKitIds(normalized)
  return [...new Set([...normalized, ...dependentKitIds])]
}

function wcStockSyncIdempotencyKey(productId: string): string {
  return buildOutboxIdempotencyKey(WC_STOCK_SYNC_CONNECTOR, WC_STOCK_SYNC_OPERATION, productId)
}

/** The lease the stock drain claims under (it passes no override, so the claim default). */
const WC_STOCK_SYNC_LEASE_MS = INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default

/** Generation `n` of a product's stock job. Generation 0 is the original key; later generations only exist behind a parked row. */
function wcStockSyncGenerationKey(productId: string, generation: number): string {
  return generation <= 0
    ? wcStockSyncIdempotencyKey(productId)
    : buildOutboxIdempotencyKey(WC_STOCK_SYNC_CONNECTOR, WC_STOCK_SYNC_OPERATION, productId, `g${generation}`)
}

function wcStockSyncGenerationPrefix(productId: string): string {
  return `${wcStockSyncIdempotencyKey(productId)}:g`
}

function splitStockKey(key: string): { base: string; generation: number } {
  const m = /^(.*):g([0-9]+)$/.exec(key)
  return m ? { base: m[1], generation: Number(m[2]) } : { base: key, generation: 0 }
}

/**
 * Generations are looked up by EXACT key (`<base>`, `<base>:g1`, `<base>:g2`, ...), which the unique index on idempotencyKey serves, in
 * small fixed-size batches. A `startsWith` prefix filter is NOT index-backed (C.UTF-8 collation, no text_pattern_ops) and scanned every
 * stock.push row on every enqueue. Generations are only ever opened one past the newest, so they are contiguous; a pruned gap of up to a
 * batch is tolerated, and the walk continues into the next batch while the batch's last key is present.
 */
const STOCK_GENERATION_PROBE_BATCH = 8

type StockGenerationProbeRow = { id: string; idempotencyKey: string; status: string; lockedAt: Date | null; updatedAt: Date }

async function probeStockGenerations(base: string, fromGeneration: number): Promise<Array<StockGenerationProbeRow & { generation: number }>> {
  const found: Array<StockGenerationProbeRow & { generation: number }> = []
  for (let start = fromGeneration; ; start += STOCK_GENERATION_PROBE_BATCH) {
    const generations = Array.from({ length: STOCK_GENERATION_PROBE_BATCH }, (_, i) => start + i)
    const keyOf = (g: number) => (g <= 0 ? base : `${base}:g${g}`)
    const rows = await db.integrationOutbox.findMany({
      where: {
        connector: WC_STOCK_SYNC_CONNECTOR,
        operation: WC_STOCK_SYNC_OPERATION,
        idempotencyKey: { in: generations.map(keyOf) },
      },
      select: { id: true, idempotencyKey: true, status: true, lockedAt: true, updatedAt: true },
    })
    const byKey = new Map(rows.map((row) => [row.idempotencyKey, row]))
    for (const g of generations) {
      const row = byKey.get(keyOf(g))
      if (row) found.push({ ...row, generation: g })
    }
    if (!byKey.has(keyOf(generations[generations.length - 1]))) return found
  }
}

/** True when a NEWER generation row than this job's own exists for the same product: this row's quantity is already stale. */
async function hasNewerStockGeneration(job: { idempotencyKey?: string | null }): Promise<boolean> {
  if (!job.idempotencyKey) return false
  const { base, generation } = splitStockKey(job.idempotencyKey)
  return (await probeStockGenerations(base, generation + 1)).length > 0
}

/**
 * The instant the lease is judged against. The DATABASE clock unless a caller injects one (tests, the drain's own clock): `lockedAt`
 * is stamped by whichever process claimed the row, so judging it against this process's clock lets skew between the two expire a live
 * lease or keep a dead one for ever.
 */
async function stockLeaseNow(override?: Date): Promise<Date> {
  if (override) return override
  const rows = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`
  return rows?.[0]?.now ?? new Date()
}

/** A PROCESSING row is past its lease when its lock is older than the lease; with NO lock stamp the last touch (updatedAt) stands in, so a null lockedAt cannot hold a row for ever. */
function stockRowLeaseExpired(row: { status: string; lockedAt: Date | null; updatedAt: Date }, now: Date): boolean {
  if (row.status !== INTEGRATION_OUTBOX_STATUS.PROCESSING) return false
  const stamp = row.lockedAt ?? row.updatedAt
  return stamp.getTime() < now.getTime() - WC_STOCK_SYNC_LEASE_MS
}

/**
 * An older generation's job must never go back in front of a worker once a newer generation exists: two claimable rows for one product
 * let the older quantity land last. So instead of requeueing / retrying it, close it (fenced on this claim) with a note. The newer
 * generation carries the latest absolute quantity, so nothing is lost. Returns true when the row was closed as superseded.
 */
async function closeIfSuperseded(job: IntegrationOutboxRow): Promise<boolean> {
  if (!(await hasNewerStockGeneration(job))) return false
  const closed = await db.integrationOutbox.updateMany({
    where: {
      id: job.id,
      status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
      lockedBy: WC_STOCK_SYNC_WORKER_ID,
      lockedAt: job.lockedAt,
    },
    data: {
      status: INTEGRATION_OUTBOX_STATUS.SUCCEEDED,
      nextAttemptAt: null,
      lastError: 'Superseded by a newer stock job generation for this product; closed without re-sending',
      lockedAt: null,
      lockedBy: null,
    },
  })
  return closed.count > 0
}

/**
 * WHICH KEY A NEW STOCK CHANGE FOR THIS PRODUCT IS WRITTEN UNDER.
 *
 * A product has one live stock job, folded into by every change. That is right while a worker is genuinely executing it, and wrong when
 * the worker is dead: the row is PROCESSING and `unsafe-to-replay`, so nothing reclaims it, and folding into it strands every later change
 * (and the product's WooCommerce stock) behind it for ever. So when the NEWEST generation's row is PROCESSING and its lock is older than
 * the drain lease, the holder is presumed dead and the change goes into a NEW row under the next generation key. The parked row is left
 * exactly as it is: still PROCESSING, still unsafe to replay, still visible in the outbox admin, and the warning logged here names it.
 * A live (unexpired) PROCESSING row, or any other status, is folded into as before.
 */
async function resolveStockOutboxKey(productId: string, nowOverride?: Date): Promise<string> {
  // Reached ONLY after the producer-side verdict let the enqueue through (see enqueueStockOutboxRow): under the hold nothing here runs.
  const base = wcStockSyncIdempotencyKey(productId)
  const rows = await probeStockGenerations(base, 0)
  const newest = rows.length === 0 ? null : rows[rows.length - 1]
  if (!newest) return base
  if (newest.status !== INTEGRATION_OUTBOX_STATUS.PROCESSING || !stockRowLeaseExpired(newest, await stockLeaseNow(nowOverride))) return newest.idempotencyKey
  const nextKey = wcStockSyncGenerationKey(productId, newest.generation + 1)
  await warnParkedStockRow({ productId, parkedOutboxId: newest.id, lockedAt: newest.lockedAt, nextKey })
  return nextKey
}


/** Stamped on the parked row's `lastError` by whoever is first to open the next generation behind it: the once-only claim on the warning. */
const PARKED_ROW_MARKER = 'Parked past the drain lease; its worker is presumed dead. Not replayed (unsafe to replay); the latest stock was queued as a newer job.'

/**
 * The operator-visible warning for a parked stock row, raised ONCE per parked row however many enqueues and sweeps reach it at the same time:
 * the first caller to stamp the marker on the row (a single conditional UPDATE) writes the entry, the rest see the marker and stay quiet.
 * The entry names the product's SKU. If the entry cannot be written the marker is taken off again, so the next enqueue or sweep warns instead
 * of the operator never hearing about the row.
 */
async function warnParkedStockRow(input: { productId: string; parkedOutboxId: string; lockedAt: Date | null; nextKey: string }): Promise<void> {
  const current = await db.integrationOutbox.findUnique({ where: { id: input.parkedOutboxId }, select: { lastError: true } })
  if (!current) return
  const previousError = current.lastError
  if (previousError?.startsWith(PARKED_ROW_MARKER)) return
  // The marker is PREFIXED to the row's own last error, which the operator reviewing the row still needs; the claim is conditional on that
  // error being unchanged, so of several racing callers exactly one stamps it.
  const stamped = previousError ? `${PARKED_ROW_MARKER} | Previous error: ${previousError}` : PARKED_ROW_MARKER
  const claimed = await db.integrationOutbox.updateMany({
    where: { id: input.parkedOutboxId, status: INTEGRATION_OUTBOX_STATUS.PROCESSING, lastError: previousError },
    data: { lastError: stamped },
  })
  if (claimed.count === 0) return
  const product = await db.product.findUnique({ where: { id: input.productId }, select: { sku: true } }).catch(() => null)
  const sku = product?.sku ?? null
  const written = await logActivityPersisted({
    entityType: 'SYNC',
    entityId: input.productId,
    action: 'stock_sync_parked_row',
    tag: 'sync',
    level: 'WARNING',
    description: `WooCommerce stock push job ${input.parkedOutboxId} for product ${sku ?? input.productId} has been PROCESSING past its lease; its worker is presumed dead. It is left parked (unsafe to replay) and the latest stock is queued as a new job. Review the parked row in the outbox admin.`,
    metadata: { productId: input.productId, sku, parkedOutboxId: input.parkedOutboxId, lockedAt: input.lockedAt?.toISOString() ?? null, newIdempotencyKey: input.nextKey },
  })
  if (written) return
  console.error(`[wc-stock-sync] could not write the parked-row warning for outbox ${input.parkedOutboxId} (product ${sku ?? input.productId}); will warn again on the next pass`)
  await db.integrationOutbox.updateMany({
    where: { id: input.parkedOutboxId, status: INTEGRATION_OUTBOX_STATUS.PROCESSING, lastError: stamped },
    data: { lastError: previousError },
  }).catch(() => undefined)
}

/**
 * THE DRAIN SWEEP FOR PARKED STOCK ROWS. Opening the next generation behind a parked row happens on the next stock change for that product,
 * so a worker killed mid-push (a deploy restart) with changes folded into its row left the product's WooCommerce stock stale until another
 * change arrived or the daily reconcile ran. This closes that gap: every stock job still PROCESSING past the drain lease, with no newer
 * generation behind it, gets the next generation opened as a FORCED push (so it is sent even if it matches the last pushed quantity) and the
 * parked-row warning raised. The parked row itself is untouched apart from the warning marker.
 *
 * IDEMPOTENT under concurrent sweeps and concurrent enqueues: the next generation is one unique key, so every caller lands on the same row
 * (the create conflict returns it and the payload is merged), and the warning is claimed with a conditional UPDATE. Once a newer generation
 * exists the parked row no longer qualifies, so a second pass does nothing. Held writes are shadowed by the enqueue, so nothing is queued.
 */
export async function sweepParkedWcStockPushRows(options?: { now?: Date; limit?: number }): Promise<{ examined: number; opened: number; errors: string[] }> {
  const now = await stockLeaseNow(options?.now)
  const out: { examined: number; opened: number; errors: string[] } = { examined: 0, opened: 0, errors: [] }
  // PARKED ROWS WITH NO NEWER GENERATION, IN THE QUERY. A parked row stays PROCESSING until an operator dead-letters it, so rows that already
  // have their next generation would otherwise fill the page for ever and hide a newly parked row behind them. "Newer exists" is asked as an
  // EXACT-KEY probe of the very next generation (`<base>:g<n+1>`), which the unique index on idempotencyKey serves; generations are only ever
  // opened one past the newest, so a row with any newer generation has this one. The marker is NOT used here: it is stamped before the next
  // generation is enqueued, so a failed enqueue after a written warning must still be re-swept. The page is bounded by LIMIT.
  const cutoff = new Date(now.getTime() - WC_STOCK_SYNC_LEASE_MS)
  const candidates = await db.$queryRaw<Array<{ id: string }>>`
    SELECT o.id FROM integration_outbox o
    WHERE o.connector = ${WC_STOCK_SYNC_CONNECTOR} AND o.operation = ${WC_STOCK_SYNC_OPERATION}
      AND o.status = ${INTEGRATION_OUTBOX_STATUS.PROCESSING}
      AND COALESCE(o."lockedAt", o."updatedAt") < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM integration_outbox n
        WHERE n."idempotencyKey" = regexp_replace(o."idempotencyKey", ':g[0-9]+$', '')
          || ':g' || ((COALESCE(substring(o."idempotencyKey" from ':g([0-9]+)$')::bigint, 0) + 1)::text)
      )
    ORDER BY COALESCE(o."lockedAt", o."updatedAt") ASC
    LIMIT ${options?.limit ?? 100}`
  const parked = candidates.length === 0
    ? []
    : await db.integrationOutbox.findMany({ where: { id: { in: candidates.map((row) => row.id) } }, orderBy: [{ lockedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }] })
  const handled = new Set<string>()
  for (const row of parked) {
    out.examined++
    try {
      const payload = parseWcStockSyncPayload({ id: row.id, payloadJson: row.payloadJson })
      if (handled.has(payload.productId)) continue
      if (await hasNewerStockGeneration(row)) continue
      handled.add(payload.productId)
      const queued = await enqueueWcStockSyncJobs([payload.productId], 'IMS_CHANGE', { force: true })
      if (queued.includes(payload.productId)) out.opened++
    } catch (error) {
      out.errors.push(`Parked stock job ${row.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return out
}

type StockOutboxEnqueue = Omit<Parameters<typeof enqueueIntegrationOutbox>[0], 'connector' | 'operation' | 'idempotencyKey'>

/**
 * Enqueue under the ORIGINAL key first, so the producer-side verdict (the hold) is asked exactly as before and a shadowed write reads and
 * creates nothing. Only a write that passed is then resolved to the right generation: when that is a later one, the enqueue is repeated under it.
 */
async function enqueueStockOutboxRow(productId: string, now: Date | undefined, input: StockOutboxEnqueue) {
  const baseKey = wcStockSyncIdempotencyKey(productId)
  const row = await enqueueIntegrationOutbox({ connector: WC_STOCK_SYNC_CONNECTOR, operation: WC_STOCK_SYNC_OPERATION, idempotencyKey: baseKey, ...input })
  if (isOutboxEnqueueShadowed(row)) return row
  const key = await resolveStockOutboxKey(productId, now)
  if (key === baseKey) return row
  return await enqueueIntegrationOutbox({ connector: WC_STOCK_SYNC_CONNECTOR, operation: WC_STOCK_SYNC_OPERATION, idempotencyKey: key, ...input })
}

function samePayload(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

type ApplyStockOutboxPayloadOptions = {
  row: IntegrationOutboxRow
  productId: string
  reason: StockSyncReason
  force?: boolean
  webhookQty?: number | null
  nextAttemptAt: Date
  status: string
  attempts?: number
  lastError?: string | null
}

async function applyStockOutboxPayload(options: ApplyStockOutboxPayloadOptions): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = attempt === 0
      ? options.row
      : await db.integrationOutbox.findUnique({ where: { id: options.row.id } })
    if (!current) return false

    const payload = parseWcStockSyncPayload({
      id: current.id,
      payloadJson: buildWcStockSyncOutboxPayload(
        options.productId,
        options.reason,
        { force: options.force, webhookQty: options.webhookQty },
        current.payloadJson,
      ),
    })

    if (current.status === INTEGRATION_OUTBOX_STATUS.PROCESSING) {
      // A LIVE producer is writing into a job a worker holds. EVERY such enqueue, identical payload or not, MOVES THE JOB'S CREATION TIME in the
      // same statement. The worker read the stock BEFORE this event, so the moved creation time is the generation stamp that stops
      // completeClaimedJob taking an unchanged payload for proof the event was handled: the worker requeues the job and the next pass
      // re-reads and pushes the latest absolute level. (A reservation release landing after the worker's read and before its send has an
      // identical merged payload; dropping it would push the earlier, lower quantity and nothing would ever re-pass.) With a cut-off in
      // force the same move also keeps a job that predates the instant from being refused by the worker's send-time check and excluded by
      // every later claim, stranding the new update for ever. The job is re-dated in the same statement that merges the payload (the claim
      // is keyed on its lock, not on createdAt, so the worker is unaffected), and the worker, which judges the current row, sends it.
      const updated = await db.integrationOutbox.updateMany({
        where: {
          id: current.id,
          status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
        },
        data: {
          // strictly later than the value the worker holds, so the generation always differs
          createdAt: new Date(Math.max(Date.now(), current.createdAt.getTime() + 1)),
          payloadJson: payload,
          lastError: null,
        },
      })
      if (updated.count > 0) return true
      continue
    }

    const resetAttempts = current.status === INTEGRATION_OUTBOX_STATUS.SUCCEEDED
      || current.status === INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED
    // THE WRITER-SIDE CUT-OFF, AND WHY THIS ROW IS RE-DATED. A product has ONE stock job for ever (its key is the product), re-armed in
    // place by every stock change. The cut-off keeps a job created before the live-from instant from ever being delivered, and a row
    // re-armed here is not that job: it is a NEW push of the current stock, ordered by a LIVE producer decision that the enqueue above has
    // just taken after the instant. Left with its old creation time it would be refused for ever and the product's stock would stop
    // syncing. A stock push is an absolute state, so delivering it now is correct (the ownership map marks it as needing no business-event
    // time). The re-dating happens only while a floor is in force, so with the switch off the update is exactly what it was.
    const redate = outboxRowBeforeCutoff({ connector: current.connector, operation: current.operation, createdAt: current.createdAt }) !== null
    const updated = await db.integrationOutbox.updateMany({
      where: {
        id: current.id,
        status: { not: INTEGRATION_OUTBOX_STATUS.PROCESSING },
      },
      data: {
        ...(redate ? { createdAt: new Date() } : {}),
        connector: WC_STOCK_SYNC_CONNECTOR,
        operation: WC_STOCK_SYNC_OPERATION,
        // the row keeps the key it was found under: a generation row stays on its generation key
        idempotencyKey: current.idempotencyKey,
        payloadJson: payload,
        status: options.status,
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        ...(options.attempts === undefined && resetAttempts ? { attempts: 0 } : {}),
        nextAttemptAt: options.nextAttemptAt,
        lastError: options.lastError ?? null,
        lockedAt: null,
        lockedBy: null,
      },
    })
    if (updated.count > 0) return true
  }
  return false
}

export async function completeClaimedJob(job: IntegrationOutboxRow): Promise<'succeeded' | 'requeued'> {
  const succeeded = await db.integrationOutbox.updateMany({
    where: {
      id: job.id,
      status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
      lockedBy: WC_STOCK_SYNC_WORKER_ID,
      lockedAt: job.lockedAt,
      updatedAt: job.updatedAt,
    },
    data: {
      status: INTEGRATION_OUTBOX_STATUS.SUCCEEDED,
      nextAttemptAt: null,
      lastError: null,
      lockedAt: null,
      lockedBy: null,
    },
  })
  if (succeeded.count > 0) return 'succeeded'

  const current = await db.integrationOutbox.findUnique({
    where: { id: job.id },
    select: { payloadJson: true, createdAt: true },
  })
  if (!current) {
    throw new Error(`WooCommerce stock outbox job ${job.id} could not be completed by ${WC_STOCK_SYNC_WORKER_ID}`)
  }
  // An unchanged payload is proof the work was handled ONLY if nothing was merged since the claim: while a cut-off applies every merge moves the creation time,
  // so a moved creation time means a live event arrived after the worker read the stock, and the job is requeued below even when its payload is identical.
  if (samePayload(current.payloadJson, job.payloadJson) && current.createdAt.getTime() === job.createdAt.getTime()) {
    const completed = await db.integrationOutbox.updateMany({
      where: {
        id: job.id,
        status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
        lockedBy: WC_STOCK_SYNC_WORKER_ID,
        lockedAt: job.lockedAt,
        createdAt: job.createdAt,
      },
      data: {
        status: INTEGRATION_OUTBOX_STATUS.SUCCEEDED,
        nextAttemptAt: null,
        lastError: null,
        lockedAt: null,
        lockedBy: null,
      },
    })
    if (completed.count > 0) return 'succeeded'
    throw new Error(`WooCommerce stock outbox job ${job.id} could not be completed by ${WC_STOCK_SYNC_WORKER_ID}`)
  }

  if (await closeIfSuperseded(job)) return 'succeeded'

  const requeued = await db.integrationOutbox.updateMany({
    where: {
      id: job.id,
      status: INTEGRATION_OUTBOX_STATUS.PROCESSING,
      lockedBy: WC_STOCK_SYNC_WORKER_ID,
      lockedAt: job.lockedAt,
    },
    data: {
      status: INTEGRATION_OUTBOX_STATUS.PENDING,
      nextAttemptAt: new Date(),
      lastError: null,
      lockedAt: null,
      lockedBy: null,
    },
  })
  if (requeued.count === 0) {
    throw new Error(`WooCommerce stock outbox job ${job.id} changed while processing but could not be requeued`)
  }
  return 'requeued'
}

async function migrateLegacyWcStockSyncJobs(productIds?: string[], limit = 100): Promise<number> {
  const jobs = await db.stockSyncJob.findMany({
    where: {
      connector: WC_STOCK_SYNC_CONNECTOR,
      ...(productIds ? { productId: { in: productIds } } : {}),
    },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  })

  for (const job of jobs) {
    const row = await enqueueStockOutboxRow(job.productId, undefined, {
      payloadJson: buildWcStockSyncOutboxPayload(
        job.productId,
        job.reason,
        { force: job.force, webhookQty: job.webhookQty },
      ),
      nextAttemptAt: job.availableAt,
      producer: { subjectType: 'Product', subjectId: job.productId, summary: { reason: job.reason, legacyJob: true } },
    })
    // The producer-side hold shadowed it: no outbox row exists, so the legacy job is NOT migrated and NOT deleted. It stays
    // exactly where it was, and is never turned into queued work while the hold stands.
    if (isOutboxEnqueueShadowed(row)) continue
    const migrated = await applyStockOutboxPayload({
      row,
      productId: job.productId,
      reason: job.reason,
      force: job.force,
      webhookQty: job.webhookQty,
      nextAttemptAt: job.availableAt,
      status: job.status === 'FAILED'
        ? job.attempts >= WC_STOCK_SYNC_MAX_ATTEMPTS
          ? INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED
          : INTEGRATION_OUTBOX_STATUS.RETRYABLE_FAILED
        : INTEGRATION_OUTBOX_STATUS.PENDING,
      attempts: job.attempts,
      lastError: job.lastError,
    })
    if (!migrated) continue

    await db.stockSyncJob.delete({
      where: {
        connector_productId: {
          connector: job.connector,
          productId: job.productId,
        },
      },
    }).catch(() => {
      // Another worker may have migrated the same legacy row.
    })
  }

  return jobs.length
}

/**
 * Queue the stock push for these products. Returns the product ids that now have a queued job: the ids the producer-side hold
 * SHADOWED are not in it (nothing was queued for them, a shadow record was kept), so the immediate-processing caller processes
 * nothing for them and no caller reads a shadow as queued work.
 */
export async function enqueueWcStockSyncJobs(
  productIds: string[],
  reason: StockSyncReason,
  options?: { force?: boolean; webhookQty?: number | null },
): Promise<string[]> {
  const scope = await expandProductScope(productIds)
  if (scope.length === 0) return []
  const now = new Date()
  await migrateLegacyWcStockSyncJobs(scope, Math.max(scope.length, 1))

  const queuedScope: string[] = []
  for (const productId of scope) {
    const row = await enqueueStockOutboxRow(productId, undefined, {
      payloadJson: buildWcStockSyncOutboxPayload(productId, reason, options),
      nextAttemptAt: now,
      producer: { subjectType: 'Product', subjectId: productId, summary: { reason, force: options?.force === true } },
    })
    if (isOutboxEnqueueShadowed(row)) continue
    const queued = await applyStockOutboxPayload({
      row,
      productId,
      reason,
      force: options?.force,
      webhookQty: options?.webhookQty,
      nextAttemptAt: now,
      status: INTEGRATION_OUTBOX_STATUS.PENDING,
    })
    if (!queued) throw new Error(`WooCommerce stock outbox job for product ${productId} could not be queued`)
    queuedScope.push(productId)
  }

  return queuedScope
}

// d2jd (codex): retain on ANY error, not only when nothing synced. A single
// outbox job can push MORE than one product — a scoped VARIABLE parent expands
// to its children, and a scoped component pulls in dependent kits — and those
// expanded products have no outbox job of their own. So a mixed-success run (one
// product synced, another hit a transient preflight/lookup error) must still be
// retried, or the failed product stays stale until the daily reconcile. Re-pushing
// the already-synced products on retry is an idempotent no-op (the lastPushedQty
// dedupe skips them); genuinely permanent errors stay bounded by MAX_ATTEMPTS →
// PERMANENT_FAILED.
// Exported for unit tests.
export function shouldRetainJob(
  result: { synced: number; errors: string[]; aborted?: boolean },
  job: { force: boolean; reason: StockSyncReason },
): boolean {
  if (result.errors.length > 0) return true
  if (result.aborted === true) return true
  if (job.force && result.synced === 0) return true
  if (job.reason === 'WC_WEBHOOK' && result.synced === 0) return true
  return false
}

export async function processQueuedWcStockSyncJobs(options?: {
  productIds?: string[]
  limit?: number
  migrateLegacy?: boolean
  /** Test seams: the clock the drain budget and the claims read, and the budget itself. */
  clock?: () => Date
  drainBudgetMs?: number
}): Promise<{ processed: number; synced: number; failed: number; errors: string[]; held?: true }> {
  const limit = options?.limit ?? 25
  const productIds = options?.productIds !== undefined ? [...new Set(options.productIds)] : undefined
  const summary: { processed: number; synced: number; failed: number; errors: string[]; held?: true } = { processed: 0, synced: 0, failed: 0, errors: [] }
  if (productIds?.length === 0) return summary

  // The claim boundary of the producer-side hold: while WooCommerce is held, claim nothing and migrate nothing. A job queued
  // before the hold was switched on stays exactly as it is (no claim, no attempt spent) and is never sent while the hold stands.
  if (wooDrainHold(undefined, 'stock').held) return { ...summary, held: true }

  if (options?.migrateLegacy !== false) {
    await migrateLegacyWcStockSyncJobs(productIds, limit)
  }

  // CLAIM -> ATTEMPT -> MARK, ONE JOB AT A TIME (same shape as the order-status drains): each job is claimed only when its attempt is
  // about to start, so a job at the back of a 25-row drain cannot age past the lease while it waits, and the drain stops claiming once
  // its wall-clock budget is spent.
  const clock = options?.clock ?? (() => new Date())
  // The cron drain (no product scope) also opens the next generation behind any stock job a dead worker left PROCESSING past its lease, so the
  // folded changes in it are pushed now instead of waiting for the next change to that product or the daily reconcile.
  if (productIds === undefined) {
    const swept = await sweepParkedWcStockPushRows({ now: options?.clock ? clock() : undefined })
    summary.errors.push(...swept.errors)
  }

  const startedAt = clock().getTime()
  const budgetMs = options?.drainBudgetMs ?? WC_DRAIN_CLAIM_BUDGET_MS
  const attempted: string[] = []

  while (attempted.length < limit) {
    if (clock().getTime() - startedAt > budgetMs) break
    const [job] = await claimIntegrationOutboxWork({
      connector: WC_STOCK_SYNC_CONNECTOR,
      operation: WC_STOCK_SYNC_OPERATION,
      idempotencyKeys: productIds?.map(wcStockSyncIdempotencyKey),
      idempotencyKeyPrefixes: productIds?.map(wcStockSyncGenerationPrefix),
      limit: WC_DRAIN_SCAN_WINDOW,
      claimLimit: 1,
      excludeIds: attempted,
      workerId: WC_STOCK_SYNC_WORKER_ID,
      maxAttempts: WC_STOCK_SYNC_MAX_ATTEMPTS,
      now: clock(),
    })
    if (!job) break
    attempted.push(job.id)
    summary.processed++
    if (!job.lockedAt) {
      summary.failed++
      summary.errors.push(`WooCommerce stock outbox job ${job.id} was claimed without lockedAt`)
      continue
    }

    let payload: WcStockSyncOutboxPayload
    try {
      payload = parseWcStockSyncPayload(job)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await markIntegrationOutboxPermanentFailure({
        id: job.id,
        workerId: WC_STOCK_SYNC_WORKER_ID,
        lockedAt: job.lockedAt,
        error: message,
      })
      summary.failed++
      summary.errors.push(message)
      continue
    }

    // THE WRITER-SIDE CUT-OFF, RE-DERIVED IMMEDIATELY BEFORE THE SEND: this worker may hold a claim taken before a floor came into force. A job
    // older than the live-from instant is parked without sending, in one statement keyed on this claim; and every stock write inside the push asks
    // again (the fence below). With no floor in force both are no-ops and nothing extra is queried.
    const parkedBeforeCutoff = await refuseClaimedJobBeforeCutoff(job, WC_STOCK_SYNC_WORKER_ID)
    if (parkedBeforeCutoff !== null) {
      summary.failed++
      summary.errors.push(parkedBeforeCutoff)
      continue
    }

    // The writes this claim dispatches are counted (lib/security/write-ledger.ts): a hold that follows a write that already left is not the job's only outcome.
    const ledger = createWriteLedger()
    // THE SLOW WORKER'S LATE PUSH. If this attempt outlived the lease, a newer enqueue may already have queued the latest quantity under a
    // new generation (the row looked dead), and this send is an OLDER absolute value that can land after it. Once it is finished, queue
    // one forced push so the newest quantity is sent last.
    try {
      const result = await runInWriteLedger(ledger, () => runWithWcAttemptFence(
        { signal: new AbortController().signal, stillOwned: async () => true, mayStillSend: async () => (await currentOutboxRowBeforeCutoff(job)) === null },
        () => pushStockToWc({
          productIds: [payload.productId],
          forceProductIds: payload.force ? [payload.productId] : [],
          source: payload.reason,
        }),
      ))

      // A push the producer-side hold refused AFTER this job was claimed (the confirmation went away between the drain's ask and the push) is handed
      // back unsent, with NO attempt spent: a hold is the installation's decision, not a failure of the work, and must never march the job to PERMANENT_FAILED.
      if (result.held === true) {
        if (!(await closeIfSuperseded(job))) await markIntegrationOutboxRetryableFailure({
          id: job.id,
          workerId: WC_STOCK_SYNC_WORKER_ID,
          lockedAt: job.lockedAt,
          error: result.errors.join(' | ') || result.message || 'WooCommerce stock sync held',
          attemptsBeforeFailure: job.attempts,
          maxAttempts: WC_STOCK_SYNC_MAX_ATTEMPTS,
          noWriteSent: ledger.writes === 0,
          heldWithoutAttempt: true,
          retryDelayMs: PRODUCER_HELD_RETRY_DELAY_MS,
        })
        summary.failed++
        summary.errors.push(...(result.errors.length > 0 ? result.errors : [result.message || `Product ${payload.productId}: stock held`]))
        continue
      }

      if (shouldRetainJob(result, payload)) {
        if (!(await closeIfSuperseded(job))) await markIntegrationOutboxRetryableFailure({
          id: job.id,
          workerId: WC_STOCK_SYNC_WORKER_ID,
          lockedAt: job.lockedAt,
          error: result.errors.join(' | ') || result.message || 'WooCommerce stock sync failed',
          attemptsBeforeFailure: job.attempts,
          maxAttempts: WC_STOCK_SYNC_MAX_ATTEMPTS,
          noWriteSent: ledger.writes === 0,
          // The setting is off: keep the job and spend no attempt, or a switched-off setting dead-letters every queued row.
          refusedBySetting: result.settingDisabled === true,
        })
        summary.failed++
        // Always record a reason: a retained force/abort case (e.g. version_changed
        // race, disabled/credentials/no-warehouses) returns synced=0 with EMPTY
        // result.errors and only a result.message, which would otherwise log an
        // empty errors[] and make the "queued failure" warning undiagnosable.
        summary.errors.push(
          ...(result.errors.length > 0
            ? result.errors
            : [result.message || `Product ${payload.productId}: stock not pushed (retained for retry)`]),
        )
        continue
      }

      const completion = await completeClaimedJob(job)
      if (completion === 'requeued') {
        summary.synced += result.synced
        continue
      }

      if (payload.reason === 'DAILY_RECONCILIATION') {
        await db.stockSyncState.upsert({
          where: {
            connector_productId: {
              connector: WC_STOCK_SYNC_CONNECTOR,
              productId: payload.productId,
            },
          },
          create: {
            connector: WC_STOCK_SYNC_CONNECTOR,
            productId: payload.productId,
            lastCorrectedAt: new Date(),
          },
          update: { lastCorrectedAt: new Date() },
        })
      }
      summary.synced += result.synced
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!(await closeIfSuperseded(job).catch(() => false))) await markIntegrationOutboxRetryableFailure({
        id: job.id,
        workerId: WC_STOCK_SYNC_WORKER_ID,
        lockedAt: job.lockedAt,
        error: message,
        attemptsBeforeFailure: job.attempts,
        maxAttempts: WC_STOCK_SYNC_MAX_ATTEMPTS,
        noWriteSent: ledger.writes === 0,
      })
      summary.failed++
      summary.errors.push(message)
    } finally {
      // Whatever the outcome (success, failure, throw), and ONLY when a newer generation exists: that is the case in which a newer quantity
      // may already be on its way and this older send could land after it. An overrun on the newest row has nothing to re-order against,
      // and queueing from it would re-arm the row past its backoff and attempt cap.
      try {
        if (clock().getTime() - job.lockedAt.getTime() > WC_STOCK_SYNC_LEASE_MS && await hasNewerStockGeneration(job)) {
          await enqueueWcStockSyncJobs([payload.productId], 'IMS_CHANGE', { force: true })
        }
      } catch (error) {
        summary.errors.push(`Product ${payload.productId}: could not queue the forced stock push after a lease overrun: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return summary
}

export async function enqueueAndProcessImmediateWcStockSync(
  productIds: string[],
  reason: Extract<StockSyncReason, 'IMS_CHANGE' | 'WC_WEBHOOK' | 'MANUAL'>,
  options?: {
    force?: boolean
    webhookQty?: number | null
    /** Called once the jobs are durably recorded (or the hold shadowed them), BEFORE they are processed. Not called when the enqueue throws. */
    onEnqueued?: () => Promise<void>
  },
): Promise<void> {
  const { onEnqueued, ...enqueueOptions } = options ?? {}
  const scope = await enqueueWcStockSyncJobs(productIds, reason, enqueueOptions)
  if (onEnqueued) await onEnqueued()
  if (scope.length === 0) return
  for (const productId of scope) immediateStockSyncProductIds.add(productId)
  if (immediateStockSyncScheduled) return

  immediateStockSyncScheduled = true
  await nextTick()
  const coalescedScope = [...immediateStockSyncProductIds]
  immediateStockSyncProductIds.clear()
  immediateStockSyncScheduled = false

  const outcome = await processQueuedWcStockSyncJobs({
    productIds: coalescedScope,
    limit: coalescedScope.length,
    migrateLegacy: false,
  })
  if (outcome.failed > 0) {
    await logActivity({
      entityType: 'SYNC',
      action: 'stock_sync_enqueue',
      tag: 'sync',
      level: 'WARNING',
      description: `Immediate WooCommerce stock sync left ${outcome.failed} queued failure(s) for retry`,
      metadata: {
        productIds: coalescedScope,
        errors: outcome.errors.slice(0, 10),
      },
    })
  }
}

export async function recordIncomingWcWebhook(productId: string, qty: number | null): Promise<void> {
  await db.stockSyncState.upsert({
    where: {
      connector_productId: {
        connector: WC_STOCK_SYNC_CONNECTOR,
        productId,
      },
    },
    create: {
      connector: WC_STOCK_SYNC_CONNECTOR,
      productId,
      lastWebhookQty: qty,
      lastWebhookAt: new Date(),
    },
    update: {
      lastWebhookQty: qty,
      lastWebhookAt: new Date(),
    },
  })
}

export async function shouldSuppressWcWebhookEcho(productId: string, qty: number | null): Promise<boolean> {
  const state = await db.stockSyncState.findUnique({
    where: {
      connector_productId: {
        connector: WC_STOCK_SYNC_CONNECTOR,
        productId,
      },
    },
    select: { lastPushedAt: true, lastPushedQty: true },
  })
  if (!state?.lastPushedAt) return false
  if (qty == null || state.lastPushedQty == null) return false
  const ageMs = Date.now() - state.lastPushedAt.getTime()
  return ageMs >= 0 && ageMs <= WEBHOOK_ECHO_WINDOW_MS && state.lastPushedQty === qty
}
