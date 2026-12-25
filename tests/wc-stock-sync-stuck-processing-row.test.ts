import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A stock job left PROCESSING by a dead worker is unsafe to replay, so nothing reclaims it. A later stock change must not be folded into it
 * (it would wait behind the park for ever): once its lock is older than the drain lease the change goes into a NEW PENDING row under the next
 * generation key, and the parked row is left exactly as it was. A live (unexpired) PROCESSING row still absorbs the change. The DB and the
 * outbox enqueue are an in-memory store; nothing touches the network.
 */
type Row = {
  id: string; connector: string; operation: string; idempotencyKey: string; status: string; payloadJson: unknown
  lockedAt: Date | null; lockedBy: string | null; createdAt: Date; updatedAt: Date; attempts: number; nextAttemptAt: Date | null; lastError: string | null
}
const LEASE_MS = 600_000
let rows: Row[] = []
let seq = 0
const activity: Array<Record<string, unknown>> = []
let activityFails = false

type Where = { lockedBy?: string; lockedAt?: Date | { lt: Date } | null; lastError?: string | null; createdAt?: Date; updatedAt?: Date; idempotencyKey?: { startsWith: string } | { in: string[] }; id?: string | { in: string[] }; connector?: string; operation?: string; status?: string | { not: string }; OR?: Array<Record<string, unknown>> }

function matches(row: Row, where: Where): boolean {
  if (where.id !== undefined && (typeof where.id === 'string' ? row.id !== where.id : !where.id.in.includes(row.id))) return false
  if (where.connector !== undefined && row.connector !== where.connector) return false
  if (where.operation !== undefined && row.operation !== where.operation) return false
  if (where.status !== undefined) {
    if (typeof where.status === 'string' ? row.status !== where.status : row.status === where.status.not) return false
  }
  if (where.lockedBy !== undefined && row.lockedBy !== where.lockedBy) return false
  if (where.lockedAt !== undefined) {
    if (where.lockedAt !== null && !(where.lockedAt instanceof Date)) { if (!row.lockedAt || !(row.lockedAt.getTime() < where.lockedAt.lt.getTime())) return false }
    else if (row.lockedAt?.getTime() !== (where.lockedAt as Date | null)?.getTime()) return false
  }
  if (where.lastError !== undefined && row.lastError !== where.lastError) return false
  if (where.createdAt !== undefined && row.createdAt.getTime() !== where.createdAt.getTime()) return false
  if (where.updatedAt !== undefined && row.updatedAt.getTime() !== where.updatedAt.getTime()) return false
  if (where.idempotencyKey) {
    const k = where.idempotencyKey
    if ('in' in k ? !k.in.includes(row.idempotencyKey) : !row.idempotencyKey.startsWith(k.startsWith)) return false
  }
  if (where.OR) {
    return where.OR.some((c) => {
      if ('lastError' in c) return row.lastError === c.lastError // { lastError: null }
      if ('NOT' in c) {
        const n = (c.NOT as { lastError: string | { startsWith: string } }).lastError
        if (row.lastError === null) return false // SQL: NOT (NULL LIKE ..) is not true
        return typeof n === 'string' ? row.lastError !== n : !row.lastError.startsWith(n.startsWith)
      }
      const k = c.idempotencyKey as string | { startsWith: string }
      return typeof k === 'string' ? row.idempotencyKey === k : row.idempotencyKey.startsWith(k.startsWith)
    })
  }
  return true
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      // The sweep's candidate query. Mirrors its SQL: PROCESSING past the cutoff, and NO row at the exact next-generation key.
      $queryRaw: async (strings: TemplateStringsArray, connector?: string, operation?: string, status?: string, cutoff?: Date, limit?: number) => {
        // The lease clock: the DATABASE's now (here, this process's, since the store is in memory).
        if (strings.join('').includes('clock_timestamp')) return [{ now: new Date() }]
        return rows
        .filter((r) => r.connector === connector && r.operation === operation && r.status === status && (r.lockedAt ?? r.updatedAt).getTime() < cutoff!.getTime())
        .filter((r) => {
          const m = /^(.*):g([0-9]+)$/.exec(r.idempotencyKey)
          const next = `${m ? m[1] : r.idempotencyKey}:g${(m ? Number(m[2]) : 0) + 1}`
          return !rows.some((n) => n.idempotencyKey === next)
        })
        .sort((x, y) => (x.lockedAt ?? x.updatedAt).getTime() - (y.lockedAt ?? y.updatedAt).getTime())
        .slice(0, limit)
        .map((r) => ({ id: r.id }))
      },
      integrationOutbox: {
        findMany: async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
        findUnique: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
        updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const hit = rows.filter((r) => matches(r, where))
          for (const r of hit) Object.assign(r, data)
          return { count: hit.length }
        },
      },
      product: { findUnique: async () => ({ sku: 'SKU-1' }) },
      stockSyncJob: { findMany: async () => [] },
      stockSyncState: { upsert: async () => ({}) },
      productComponent: { findMany: async () => [] },
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (o: Record<string, unknown>) => { activity.push(o) }, logActivityPersisted: async (o: Record<string, unknown>) => { if (activityFails) return false; activity.push(o); return true } } })
const claimSnapshots: Array<{ scoped: boolean; rows: string[] }> = []
let failEnqueueOf: string | null = null
let drainHeld = false
mock.module('@/lib/connectors/woocommerce/producer-egress', { namedExports: { wooDrainHold: () => ({ held: drainHeld }) } })
mock.module('@/lib/connectors/woocommerce/sync/stock-sync', { namedExports: { pushStockToWc: async () => ({ synced: 1, errors: [], message: 'ok' }) } })
mock.module('@/lib/domain/integrations/outbox', {
  namedExports: {
    buildOutboxIdempotencyKey: (...p: string[]) => p.join(':'),
    INTEGRATION_OUTBOX_STATUS: { PENDING: 'PENDING', PROCESSING: 'PROCESSING', SUCCEEDED: 'SUCCEEDED', PERMANENT_FAILED: 'PERMANENT_FAILED', RETRYABLE_FAILED: 'RETRYABLE_FAILED' },
    enqueueIntegrationOutbox: async (input: { connector: string; operation: string; idempotencyKey: string; payloadJson: unknown; nextAttemptAt?: Date }) => {
      if (failEnqueueOf !== null && input.idempotencyKey === failEnqueueOf) { failEnqueueOf = null; throw new Error('connection reset') }
      const existing = rows.find((r) => r.idempotencyKey === input.idempotencyKey)
      if (existing) return existing
      const row: Row = {
        id: `row-${++seq}`, connector: input.connector, operation: input.operation, idempotencyKey: input.idempotencyKey, status: 'PENDING',
        payloadJson: input.payloadJson, lockedAt: null, lockedBy: null, createdAt: new Date(), updatedAt: new Date(), attempts: 0,
        nextAttemptAt: input.nextAttemptAt ?? null, lastError: null,
      }
      rows.push(row)
      return row
    },
    isOutboxEnqueueShadowed: () => false,
    markIntegrationOutboxPermanentFailure: async () => undefined,
    markIntegrationOutboxRetryableFailure: async () => undefined,
    currentOutboxRowBeforeCutoff: async () => null,
    outboxRowBeforeCutoff: () => null,
    refuseClaimedJobBeforeCutoff: async () => null,
    claimIntegrationOutboxWork: async (input: { idempotencyKeys?: string[] }) => {
      claimSnapshots.push({ scoped: input.idempotencyKeys !== undefined, rows: rows.map((r) => `${r.idempotencyKey}:${r.status}`) })
      return []
    },
  },
})

const PRODUCT = 'prod1'
const BASE = 'woocommerce:stock.push:prod1'

function seedProcessing(key: string, lockAgeMs: number, payload: Record<string, unknown> = { productId: PRODUCT, reason: 'MANUAL', force: false, webhookQty: null }): Row {
  const row: Row = {
    id: `row-${++seq}`, connector: 'woocommerce', operation: 'stock.push', idempotencyKey: key, status: 'PROCESSING', payloadJson: payload,
    lockedAt: new Date(Date.now() - lockAgeMs), lockedBy: 'woocommerce-stock-sync', createdAt: new Date(Date.now() - lockAgeMs), updatedAt: new Date(),
    attempts: 1, nextAttemptAt: null, lastError: null,
  }
  rows.push(row)
  return row
}

test('a PROCESSING row past its lease is left parked and the change gets a new PENDING row under the next generation key', async () => {
  rows = []; activity.length = 0
  const parked = seedProcessing(BASE, LEASE_MS + 60_000)
  const before = JSON.stringify({ ...parked, lastError: null })
  const { enqueueWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const queued = await enqueueWcStockSyncJobs([PRODUCT], 'WC_WEBHOOK', { webhookQty: 7 })
  assert.deepEqual(queued, [PRODUCT])
  assert.equal(rows.length, 2)
  assert.equal(JSON.stringify({ ...rows[0], lastError: null }), before, 'the parked row is untouched (still PROCESSING, same lock, same payload) apart from the warning marker')
  assert.match(String(rows[0].lastError), /^Parked past the drain lease/)
  const fresh = rows[1]
  assert.equal(fresh.idempotencyKey, `${BASE}:g1`)
  assert.equal(fresh.status, 'PENDING')
  assert.deepEqual(fresh.payloadJson, { productId: PRODUCT, reason: 'WC_WEBHOOK', force: false, webhookQty: 7 })
  assert.equal(activity.length, 1, 'the parked row is surfaced to an operator as a warning')
  assert.equal(activity[0].level, 'WARNING')
  assert.equal((activity[0].metadata as { parkedOutboxId: string }).parkedOutboxId, parked.id)
  assert.match(String(activity[0].description), /SKU-1/, 'the warning names the SKU')
  assert.equal((activity[0].metadata as { sku: string }).sku, 'SKU-1')
})

test('later changes fold into the new generation row, and a stuck generation row opens the next generation', async () => {
  rows = []; activity.length = 0
  seedProcessing(BASE, LEASE_MS + 60_000)
  const { enqueueWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  await enqueueWcStockSyncJobs([PRODUCT], 'DAILY_RECONCILIATION')
  assert.equal(rows.length, 2, 'the second change folds into the g1 row (PENDING), it does not open a third')
  assert.equal((rows[1].payloadJson as { reason: string }).reason, 'DAILY_RECONCILIATION')
  // that generation's worker dies too
  Object.assign(rows[1], { status: 'PROCESSING', lockedAt: new Date(Date.now() - LEASE_MS - 1000), lockedBy: 'woocommerce-stock-sync' })
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.equal(rows.length, 3)
  assert.equal(rows[2].idempotencyKey, `${BASE}:g2`)
  assert.equal(rows[2].status, 'PENDING')
  assert.equal(rows[0].status, 'PROCESSING')
  assert.equal(rows[1].status, 'PROCESSING')
})

test('a live PROCESSING row (lock inside the lease) still absorbs the change, as before', async () => {
  rows = []; activity.length = 0
  const live = seedProcessing(BASE, 30_000)
  const createdAt = live.createdAt.getTime()
  const { enqueueWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await enqueueWcStockSyncJobs([PRODUCT], 'WC_WEBHOOK', { webhookQty: 3 })
  assert.equal(rows.length, 1, 'no new row')
  assert.equal(rows[0].status, 'PROCESSING')
  assert.deepEqual(rows[0].payloadJson, { productId: PRODUCT, reason: 'WC_WEBHOOK', force: false, webhookQty: 3 })
  assert.ok(rows[0].createdAt.getTime() > createdAt, 'the generation stamp still moves')
  assert.equal(activity.length, 0)
})

test('no existing row: the first job uses the original key', async () => {
  rows = []; activity.length = 0
  const { enqueueWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].idempotencyKey, BASE)
})

function claimSnapshot(row: Row): Row {
  return { ...row }
}

test('an older generation whose completion would requeue it is closed as superseded when a newer generation exists', async () => {
  rows = []; activity.length = 0
  const older = seedProcessing(BASE, 60_000)
  const job = claimSnapshot(older)
  // a live producer merged into the job after the claim (payload and generation stamp moved), which is what makes completion requeue it
  older.payloadJson = { productId: PRODUCT, reason: 'IMS_CHANGE', force: false, webhookQty: 9 }
  older.createdAt = new Date(older.createdAt.getTime() + 5)
  older.updatedAt = new Date(older.updatedAt.getTime() + 5)
  rows.push({ ...older, id: `row-${++seq}`, idempotencyKey: `${BASE}:g1`, status: 'PENDING', lockedAt: null, lockedBy: null })
  const { completeClaimedJob } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const outcome = await completeClaimedJob(job as never)
  assert.equal(outcome, 'succeeded')
  assert.equal(older.status, 'SUCCEEDED', 'closed, not put back in front of a worker')
  assert.match(String(older.lastError), /Superseded/)
  assert.equal(rows[1].status, 'PENDING', 'the newer generation is untouched')
})

test('control: with no newer generation the same completion requeues the row', async () => {
  rows = []; activity.length = 0
  const only = seedProcessing(BASE, 60_000)
  const job = claimSnapshot(only)
  only.payloadJson = { productId: PRODUCT, reason: 'IMS_CHANGE', force: false, webhookQty: 9 }
  only.createdAt = new Date(only.createdAt.getTime() + 5)
  only.updatedAt = new Date(only.updatedAt.getTime() + 5)
  const { completeClaimedJob } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  assert.equal(await completeClaimedJob(job as never), 'requeued')
  assert.equal(only.status, 'PENDING')
})

test('the warning is raised once per parked row, and again on the next pass when the entry could not be written', async () => {
  rows = []; activity.length = 0
  seedProcessing(BASE, LEASE_MS + 60_000).lastError = 'boom before the worker died'
  const { enqueueWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  activityFails = true
  const errSpy = mock.method(console, 'error', () => undefined)
  try {
    await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  } finally { activityFails = false; errSpy.mock.restore() }
  assert.equal(activity.length, 0)
  assert.equal(rows[0].lastError, 'boom before the worker died', 'the marker is released and the row\'s own error restored when the entry was not written')
  // the retry: the newest row is now PENDING g1, so force it parked-again to model the next pass finding the same parked row
  rows.pop()
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.equal(activity.length, 1)
  rows.pop()
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.equal(activity.length, 1, 'a second enqueue behind the same parked row does not warn again')
})

test('sweep: a parked row with no newer generation gets the next generation as a forced push and a SKU warning', async () => {
  rows = []; activity.length = 0
  const parked = seedProcessing(BASE, LEASE_MS + 60_000)
  const { sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const out = await sweepParkedWcStockPushRows()
  assert.deepEqual(out, { examined: 1, opened: 1, errors: [] })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, parked.id)
  assert.equal(rows[1].idempotencyKey, `${BASE}:g1`)
  assert.equal(rows[1].status, 'PENDING')
  assert.equal((rows[1].payloadJson as { force: boolean }).force, true)
  assert.equal(activity.length, 1)
  assert.match(String(activity[0].description), /SKU-1/)
  // idempotent: the handled row now has its next generation, so the second sweep does not even select it
  assert.deepEqual(await sweepParkedWcStockPushRows(), { examined: 0, opened: 0, errors: [] })
  assert.equal(rows.length, 2)
  assert.equal(activity.length, 1)
})

test('sweep: a live row, a non-PROCESSING row and a parked row that already has a newer generation are left alone', async () => {
  rows = []; activity.length = 0
  seedProcessing(BASE, 30_000) // live
  const other = seedProcessing('woocommerce:stock.push:prod2', LEASE_MS + 1000, { productId: 'prod2', reason: 'MANUAL', force: false, webhookQty: null })
  rows.push({ ...other, id: `row-${++seq}`, idempotencyKey: 'woocommerce:stock.push:prod2:g1', status: 'PENDING', lockedAt: null, lockedBy: null })
  const { sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const out = await sweepParkedWcStockPushRows()
  assert.equal(out.opened, 0)
  assert.equal(rows.length, 3)
  assert.equal(activity.length, 0)
})

test('sweep: an enqueue that fails AFTER the warning was written is swept again, opens :g1, and does not warn twice', async () => {
  rows = []; activity.length = 0
  seedProcessing(BASE, LEASE_MS + 60_000)
  const { sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  failEnqueueOf = `${BASE}:g1`
  const first = await sweepParkedWcStockPushRows()
  assert.equal(first.opened, 0)
  assert.equal(first.errors.length, 1)
  assert.equal(activity.length, 1, 'the warning was written before the enqueue failed')
  assert.match(String(rows[0].lastError), /^Parked past the drain lease/)
  assert.equal(rows.length, 1, 'no :g1 yet')
  const second = await sweepParkedWcStockPushRows()
  assert.deepEqual(second, { examined: 1, opened: 1, errors: [] })
  assert.equal(rows[1].idempotencyKey, `${BASE}:g1`)
  assert.equal(activity.length, 1, 'no second warning')
  assert.deepEqual(await sweepParkedWcStockPushRows(), { examined: 0, opened: 0, errors: [] })
})

test('the marker keeps the parked row\'s own last error after it', async () => {
  rows = []; activity.length = 0
  const parked = seedProcessing(BASE, LEASE_MS + 60_000)
  parked.lastError = 'HTTP 500 from the store'
  const { sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await sweepParkedWcStockPushRows()
  assert.match(String(rows[0].lastError), /^Parked past the drain lease.*Previous error: HTTP 500 from the store$/)
  assert.equal(activity.length, 1)
  assert.deepEqual(await sweepParkedWcStockPushRows(), { examined: 0, opened: 0, errors: [] })
})

test('sweep: handled parked rows piling up beyond the limit do not hide a newly parked row', async () => {
  rows = []; activity.length = 0
  const { sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  for (let i = 0; i < 5; i++) {
    seedProcessing(`woocommerce:stock.push:old${i}`, LEASE_MS + 600_000 - i, { productId: `old${i}`, reason: 'MANUAL', force: false, webhookQty: null })
  }
  assert.equal((await sweepParkedWcStockPushRows({ limit: 5 })).opened, 5)
  activity.length = 0
  // five handled rows (older) now fill a limit-5 page; a fresh parked row is newer than all of them
  seedProcessing(BASE, LEASE_MS + 60_000)
  const out = await sweepParkedWcStockPushRows({ limit: 5 })
  assert.deepEqual(out, { examined: 1, opened: 1, errors: [] })
  assert.ok(rows.some((r) => r.idempotencyKey === `${BASE}:g1`))
  assert.equal(activity.length, 1)
})

test('drain: an unscoped drain sweeps before it claims, so :g1 is claimable in the same pass', async () => {
  rows = []; activity.length = 0; claimSnapshots.length = 0
  seedProcessing(BASE, LEASE_MS + 60_000)
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await processQueuedWcStockSyncJobs({ migrateLegacy: false })
  assert.ok(claimSnapshots.length >= 1)
  assert.ok(claimSnapshots[0].rows.includes(`${BASE}:g1:PENDING`), 'g1 existed (PENDING) when the first claim ran')
  assert.equal(activity.length, 1)
})

test('drain: a scoped (immediate) drain does not sweep', async () => {
  rows = []; activity.length = 0; claimSnapshots.length = 0
  seedProcessing('woocommerce:stock.push:other', LEASE_MS + 60_000, { productId: 'other', reason: 'MANUAL', force: false, webhookQty: null })
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await processQueuedWcStockSyncJobs({ productIds: [PRODUCT], migrateLegacy: false })
  assert.equal(rows.length, 1)
  assert.equal(activity.length, 0)
  assert.equal(claimSnapshots[0]?.scoped, true)
})

test('drain: a held drain enqueues nothing and writes no marker', async () => {
  rows = []; activity.length = 0; claimSnapshots.length = 0
  const parked = seedProcessing(BASE, LEASE_MS + 60_000)
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  drainHeld = true
  try {
    const out = await processQueuedWcStockSyncJobs({ migrateLegacy: false })
    assert.equal(out.held, true)
  } finally { drainHeld = false }
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lastError, parked.lastError)
  assert.equal(activity.length, 0)
  assert.equal(claimSnapshots.length, 0)
})

test('a PROCESSING row with NO lockedAt is parked once its last touch is past the lease; inside the lease it still absorbs the change', async () => {
  rows = []; activity.length = 0
  const stale = seedProcessing(BASE, LEASE_MS + 60_000)
  Object.assign(stale, { lockedAt: null, lockedBy: null, updatedAt: new Date(Date.now() - LEASE_MS - 60_000) })
  const { enqueueWcStockSyncJobs, sweepParkedWcStockPushRows } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.deepEqual(rows.map((r) => r.idempotencyKey), [BASE, `${BASE}:g1`], 'the null-lock row past the lease was stepped past')

  rows = []; activity.length = 0
  const fresh = seedProcessing(BASE, 30_000)
  Object.assign(fresh, { lockedAt: null, lockedBy: null, updatedAt: new Date(Date.now() - 30_000) })
  await enqueueWcStockSyncJobs([PRODUCT], 'IMS_CHANGE')
  assert.equal(rows.length, 1, 'a null-lock row inside the lease is folded into')
  const swept = await sweepParkedWcStockPushRows()
  assert.equal(swept.examined, 0)
})
