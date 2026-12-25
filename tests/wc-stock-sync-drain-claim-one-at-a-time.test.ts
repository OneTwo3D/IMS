import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * o3d-l0nml: the WooCommerce stock.push drain claims ONE job when its attempt starts (claimLimit 1 + excludeIds), never a batch of 25 up
 * front sharing one lockedAt, and stops claiming when its wall-clock budget is spent. Outbox, WooCommerce push and DB are doubled; nothing
 * touches the network.
 * Named mutation (shown red): the claim reverted to one batch call with `limit` and no claimLimit.
 */
type Job = { id: string; idempotencyKey: string; lockedAt: Date | null; updatedAt: Date; attempts: number; payloadJson: unknown }
let nowMs = 0
const claimCalls: Array<{ claimLimit?: number; limit?: number; excludeIds?: string[]; lockedAt: number }> = []
const pushed: string[] = []
let queue: string[] = []
const retryMarks: Array<Record<string, unknown>> = []
let settingDisabled = false
let pushDurationMs = 60_000
let newerGenerationRows: Array<{ idempotencyKey: string }> = []
let pushThrows = false
const forcedEnqueues: Array<{ productId: string; force: unknown }> = []

mock.module('@/lib/db', {
  namedExports: { db: { $queryRaw: async () => [], integrationOutbox: { updateMany: async () => ({ count: 1 }), findUnique: async () => null, findMany: async (a: { where: { status?: string; idempotencyKey?: { in?: string[] } } }) => (a.where.status || a.where.idempotencyKey?.in?.some((k) => !/:g[0-9]+$/.test(k)) ? [] : newerGenerationRows.filter((r) => a.where.idempotencyKey?.in?.includes(r.idempotencyKey))) }, stockSyncJob: { findMany: async () => [] }, stockSyncState: { upsert: async () => ({}) }, productComponent: { findMany: async () => [] } } },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })
mock.module('@/lib/connectors/woocommerce/producer-egress', { namedExports: { wooDrainHold: () => ({ held: false }) } })
mock.module('@/lib/connectors/woocommerce/sync/stock-sync', {
  namedExports: {
    pushStockToWc: async (o: { productIds: string[] }) => {
      pushed.push(o.productIds[0])
      nowMs += pushDurationMs
      if (pushThrows) throw new Error('socket hang up') // each push takes a minute of the fake clock by default
      if (settingDisabled) return { synced: 0, errors: [], message: 'Stock sync is disabled in settings', aborted: true, settingDisabled: true }
      return { synced: 1, errors: [], message: 'ok' }
    },
  },
})
mock.module('@/lib/domain/integrations/outbox', {
  namedExports: {
    buildOutboxIdempotencyKey: (...p: string[]) => p.join(':'),
    INTEGRATION_OUTBOX_STATUS: { PENDING: 'PENDING', PROCESSING: 'PROCESSING', SUCCEEDED: 'SUCCEEDED' },
    enqueueIntegrationOutbox: async (i: { payloadJson: { productId: string; force: unknown } }) => { forcedEnqueues.push({ productId: i.payloadJson.productId, force: i.payloadJson.force }); return {} },
    isOutboxEnqueueShadowed: () => false,
    markIntegrationOutboxPermanentFailure: async () => undefined,
    markIntegrationOutboxRetryableFailure: async (o: Record<string, unknown>) => { retryMarks.push(o) },
    currentOutboxRowBeforeCutoff: async () => null,
    outboxRowBeforeCutoff: async () => null,
    refuseClaimedJobBeforeCutoff: async () => null,
    claimIntegrationOutboxWork: async (o: { claimLimit?: number; limit?: number; excludeIds?: string[] }) => {
      claimCalls.push({ claimLimit: o.claimLimit, limit: o.limit, excludeIds: o.excludeIds ? [...o.excludeIds] : undefined, lockedAt: nowMs })
      const take = o.claimLimit ?? o.limit ?? 25
      const ids = queue.filter((id) => !(o.excludeIds ?? []).includes(id)).slice(0, take)
      queue = queue.filter((id) => !ids.includes(id))
      return ids.map((id): Job => ({
        id, idempotencyKey: `woocommerce:stock.push:p-${id}`, lockedAt: new Date(nowMs), updatedAt: new Date(nowMs), attempts: 0,
        payloadJson: { productId: `p-${id}`, reason: 'IMS_CHANGE', force: false, webhookQty: null },
      }))
    },
  },
})

test('claims one job at a time, each stamped when its own attempt starts', async () => {
  nowMs = 0; claimCalls.length = 0; pushed.length = 0; queue = ['a', 'b', 'c']
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const summary = await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
  assert.equal(summary.processed, 3)
  assert.equal(summary.errors.length, 0, summary.errors.join('|'))
  assert.ok(claimCalls.every((c) => c.claimLimit === 1), 'every claim asks for exactly one job')
  assert.deepEqual(claimCalls.slice(0, 3).map((c) => c.lockedAt), [0, 60_000, 120_000], 'each job is locked when its attempt starts, not all at t0')
  assert.deepEqual(claimCalls[2].excludeIds, ['a', 'b'])
})

test('stops claiming once the wall-clock budget is spent', async () => {
  nowMs = 0; claimCalls.length = 0; pushed.length = 0; queue = ['a', 'b', 'c', 'd', 'e']
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  const summary = await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs), drainBudgetMs: 90_000 })
  assert.equal(summary.processed, 2, 'jobs started at t=0 and t=60s; the drain stops at t=120s > 90s')
  assert.equal(queue.length, 3, 'the rest stay queued, unclaimed')
})

test('o3d-v17zc: a push the wc_stock_sync_enabled setting refuses is released without spending an attempt', async () => {
  nowMs = 0; claimCalls.length = 0; pushed.length = 0; retryMarks.length = 0; queue = ['a']; settingDisabled = true
  try {
    const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
    await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
  } finally { settingDisabled = false }
  assert.equal(retryMarks.length, 1)
  assert.equal(retryMarks[0].refusedBySetting, true, 'the drain says the refusal came from the setting, so the row spends no attempt')
})

test('a push that outlived the lease queues one forced push afterwards, so the newest quantity is sent last', async () => {
  nowMs = 0; pushed.length = 0; forcedEnqueues.length = 0; queue = ['a']; pushDurationMs = 11 * 60_000; newerGenerationRows = [{ idempotencyKey: 'woocommerce:stock.push:p-a:g1' }]
  try {
    const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
    const summary = await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
    assert.deepEqual(summary.errors, [])
  } finally { pushDurationMs = 60_000; newerGenerationRows = [] }
  assert.deepEqual(forcedEnqueues, [{ productId: 'p-a', force: true }])
})

test('a push inside the lease queues nothing extra', async () => {
  nowMs = 0; pushed.length = 0; forcedEnqueues.length = 0; queue = ['a']
  const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
  await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
  assert.equal(forcedEnqueues.length, 0)
})

test('a push that throws after outliving the lease still queues the forced push when a newer generation exists', async () => {
  nowMs = 0; forcedEnqueues.length = 0; queue = ['a']; pushDurationMs = 11 * 60_000; pushThrows = true
  newerGenerationRows = [{ idempotencyKey: 'woocommerce:stock.push:p-a:g1' }]
  try {
    const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
    const summary = await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
    assert.equal(summary.failed, 1)
  } finally { pushDurationMs = 60_000; pushThrows = false; newerGenerationRows = [] }
  assert.deepEqual(forcedEnqueues, [{ productId: 'p-a', force: true }])
})

test('an overrun on the newest generation (no newer row) queues nothing', async () => {
  nowMs = 0; forcedEnqueues.length = 0; queue = ['a']; pushDurationMs = 11 * 60_000; newerGenerationRows = []
  try {
    const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
    await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
  } finally { pushDurationMs = 60_000 }
  assert.equal(forcedEnqueues.length, 0)
})

test('a failed push on an older generation closes it as superseded instead of marking it for retry', async () => {
  nowMs = 0; retryMarks.length = 0; queue = ['a']; pushThrows = true
  newerGenerationRows = [{ idempotencyKey: 'woocommerce:stock.push:p-a:g1' }]
  try {
    const { processQueuedWcStockSyncJobs } = await import('../lib/connectors/woocommerce/sync/stock-sync-jobs.ts')
    await processQueuedWcStockSyncJobs({ migrateLegacy: false, clock: () => new Date(nowMs) })
  } finally { pushThrows = false; newerGenerationRows = [] }
  assert.equal(retryMarks.length, 0, 'not handed back for retry')
})
