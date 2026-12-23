import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The daily forceAll stock reconcile works through the catalogue in id-ordered windows with a persisted cursor, so that one
 * cron request never reads the whole catalogue from WooCommerce. These tests drive runWcReconcile with a scripted stock push.
 */

const CURSOR_KEY = 'wc_stock_daily_reconcile_cursor'
const VERSION_KEY = 'wc_settings_version'
const cursorValue = (afterId: string, version = '0') => JSON.stringify({ afterId, version })
const STAMP_KEY = 'last_wc_stock_daily_reconcile_at'
const REQUEST_KEY = 'wc_stock_full_pass_requested'

const settings = new Map<string, string>()
const upserts: string[] = []
const deletes: string[] = []

const fakeDb = {
  $executeRaw: async () => 1,
  $transaction: async (fn: (tx: unknown) => unknown) => fn(fakeDb),
  setting: {
    findUnique: async (args: { where: { key: string } }) => (settings.has(args.where.key) ? { key: args.where.key, value: settings.get(args.where.key) } : null),
    upsert: async (args: { where: { key: string }; update: { value: string } }) => {
      upserts.push(args.where.key)
      settings.set(args.where.key, args.update.value)
      return null
    },
    deleteMany: async (args: { where: { key: string; value?: string } }) => {
      if (args.where.value !== undefined && settings.get(args.where.key) !== args.where.value) return { count: 0 }
      deletes.push(args.where.key)
      settings.delete(args.where.key)
      return { count: 1 }
    },
  },
}

type PushArgs = { forceAll?: boolean; chunk?: { afterId: string | null; limit: number } }
const pushCalls: PushArgs[] = []
let script: Array<Record<string, unknown>> = []

const activities: string[] = []
let backstopCalls = 0
let backstopResult: { synced: number; skipped: number; errors: string[] } = { synced: 0, skipped: 0, errors: [] }
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { level?: string; action?: string }) => { activities.push(`${e.level}:${e.action}`) }, logActivityPersisted: async () => true } })
mock.module('@/lib/connectors/woocommerce/sync/order-import', {
  namedExports: {
    isWcOrderWebhookPrimaryActive: async () => true,
    retryHeldWcSalesInvoiceReleases: async () => ({}),
    syncNewWcOrders: async () => ({}),
    runWcCancellationBackstop: async () => { backstopCalls += 1; return backstopResult },
  },
})
mock.module('@/lib/connectors/woocommerce/sync/product-sync', {
  namedExports: { isWcProductWebhookPrimaryActive: async () => true, syncAllWcProducts: async () => ({}) },
})
mock.module('@/lib/connectors/woocommerce/sync/stock-sync-jobs', { namedExports: { processQueuedWcStockSyncJobs: async () => ({ processed: 0 }) } })
mock.module('@/lib/connectors/woocommerce/sync/refund-stock-correction', { namedExports: { queueRefundStockCorrections: async () => ({}) } })
mock.module('@/lib/connectors/woocommerce/sync/stock-sync', {
  namedExports: {
    pushStockToWc: async (args: PushArgs) => {
      pushCalls.push(args)
      const next = script.shift()
      assert.ok(next, 'the push was called more often than scripted')
      if (next.requestAfter) { settings.set(REQUEST_KEY, String(next.requestAfter)); delete next.requestAfter }
      if (next.rebindAfter) { settings.set(VERSION_KEY, String(next.rebindAfter)); delete next.rebindAfter }
      return { synced: 0, skipped: 0, errors: [], candidates: 0, matched: 0, unmatched: 0, pushed: false, message: '', unmatchedSkuSample: [], ...next }
    },
  },
})

function reset(script_: Array<Record<string, unknown>>) {
  settings.clear()
  upserts.length = 0
  deletes.length = 0
  pushCalls.length = 0
  activities.length = 0
  script = script_
  backstopCalls = 0
  backstopResult = { synced: 0, skipped: 0, errors: [] }
  settings.set('wc_stock_sync_enabled', 'true')
  settings.set('last_wc_order_reconcile_at', new Date().toISOString())
}

const done = (nextCursor: string | null) => ({ chunk: { nextCursor, totalCandidates: 400 }, synced: 3 })

test('a catalogue that fits in the request budget is reconciled in windows and stamped once, at the end', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done('p-150'), done('p-300'), done(null)])
  const results = await runWcReconcile()
  assert.deepEqual(pushCalls.map((call) => call.chunk?.afterId), [null, 'p-150', 'p-300'])
  assert.ok(pushCalls.every((call) => call.forceAll === true && (call.chunk?.limit ?? 0) > 0))
  assert.equal(upserts.filter((key) => key === STAMP_KEY).length, 1, 'stamped exactly once')
  assert.deepEqual(upserts.filter((key) => key === CURSOR_KEY), [CURSOR_KEY, CURSOR_KEY], 'cursor saved after each window that left more')
  assert.ok(deletes.includes(CURSOR_KEY), 'cursor cleared at the end of the pass')
  assert.equal(settings.has(CURSOR_KEY), false)
  assert.equal((results.stock as { chunks?: number }).chunks, 3)
})

test('a request past its budget saves the cursor, does not stamp, and the next run resumes from it even though a day has not passed', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done('p-150')])
  const realNow = Date.now
  let calls = 0
  // First read is the run start; every later read is 60 s on, i.e. past the budget.
  Date.now = () => (calls++ === 0 ? 1_000_000 : 1_060_000)
  try {
    const results = await runWcReconcile()
    const stock = results.stock as { reason?: string; resumeAfter?: string }
    assert.equal(stock.reason, 'reconciliation_continues_next_run')
    assert.equal(stock.resumeAfter, 'p-150')
  } finally {
    Date.now = realNow
  }
  assert.equal(pushCalls.length, 1, 'one window only')
  assert.equal(settings.get(CURSOR_KEY), cursorValue('p-150'))
  assert.ok(!upserts.includes(STAMP_KEY), 'an unfinished pass is not stamped')

  // The next run: a stamp from an hour ago says "not due", but the cursor says the pass is unfinished.
  settings.set(STAMP_KEY, new Date(Date.now() - 3600_000).toISOString())
  script = [done(null)]
  pushCalls.length = 0
  await runWcReconcile()
  assert.equal(pushCalls[0].chunk?.afterId, 'p-150', 'resumes after the saved cursor')
  assert.equal(settings.has(CURSOR_KEY), false)
  assert.ok(upserts.includes(STAMP_KEY), 'stamped when the pass reaches the end')
})

test('with no cursor and a fresh stamp the reconcile does not run', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([])
  settings.set(STAMP_KEY, new Date().toISOString())
  const results = await runWcReconcile()
  assert.equal(pushCalls.length, 0)
  assert.equal((results.stock as { reason?: string }).reason, 'daily_reconciliation_not_due')
})

test('a window that did not finish keeps the cursor and the stamp where they were, and is retried', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([{ message: 'WooCommerce API unreachable during preflight' }])
  settings.set(CURSOR_KEY, cursorValue('p-150'))
  const results = await runWcReconcile()
  assert.equal((results.stock as { reason?: string }).reason, 'reconciliation_window_incomplete')
  assert.equal(settings.get(CURSOR_KEY), cursorValue('p-150'))
  assert.ok(!upserts.includes(STAMP_KEY))
})

test('a first window refused outright (setting, credentials) is NOT stamped: the pass stays due and the refusal is reported', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([{ aborted: true, message: 'WooCommerce credentials are not configured' }])
  const results = await runWcReconcile()
  assert.equal((results.stock as { reason?: string }).reason, 'reconciliation_refused')
  assert.equal((results.stock as { reconciliationDue?: boolean }).reconciliationDue, true)
  assert.ok(!upserts.includes(STAMP_KEY), 'restored configuration is not suppressed for 24 h')
  assert.ok(!upserts.includes(CURSOR_KEY))
  // The next run, with the configuration restored, runs the pass.
  script = [done(null)]
  await runWcReconcile()
  assert.ok(upserts.includes(STAMP_KEY))
})

test('a cursor taken against another WooCommerce settings version is dropped: the pass restarts from the beginning, with no stamp', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done('p-150')])
  settings.set(VERSION_KEY, '7')
  settings.set(CURSOR_KEY, cursorValue('p-300', '6')) // saved before a rebind or cache reset
  settings.set(STAMP_KEY, new Date(Date.now() - 3600_000).toISOString()) // not due by the clock: only the cursor says unfinished
  const realNow = Date.now
  let calls = 0
  Date.now = () => (calls++ === 0 ? 1_000_000 : 1_060_000)
  try { await runWcReconcile() } finally { Date.now = realNow }
  assert.equal(pushCalls[0].chunk?.afterId, null, 'starts again from the beginning')
  assert.equal(settings.get(CURSOR_KEY), cursorValue('p-150', '7'), 'the new cursor carries the current version')
  assert.equal(upserts.includes(STAMP_KEY), false, 'no stamp')
})

test('an unreadable (legacy) cursor is dropped the same way, and a cursor of the current version is kept', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done(null)])
  settings.set(CURSOR_KEY, 'p-150')
  await runWcReconcile()
  assert.equal(pushCalls[0].chunk?.afterId, null)
  reset([done(null)])
  settings.set(VERSION_KEY, '7')
  settings.set(CURSOR_KEY, cursorValue('p-150', '7'))
  await runWcReconcile()
  assert.equal(pushCalls[0].chunk?.afterId, 'p-150')
})

test('a held or shadowed window stops the pass without stamping and leaves the cursor', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done('p-150'), { held: true, aborted: true }])
  const results = await runWcReconcile()
  assert.equal((results.stock as { reason?: string }).reason, 'outbound_write_held')
  assert.equal(settings.get(CURSOR_KEY), cursorValue('p-150'))
  assert.ok(!upserts.includes(STAMP_KEY))
})

test('a first window that did not finish (no cursor yet, not a gate refusal) is not stamped either, and says so in the activity log', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([{ message: 'partial failure', errors: ['lookup failure for SKU X: boom'] }])
  const results = await runWcReconcile()
  assert.equal((results.stock as { reason?: string }).reason, 'reconciliation_window_incomplete')
  assert.ok(!upserts.includes(STAMP_KEY), 'no stamp over a window with failed products')
  assert.ok(!upserts.includes(CURSOR_KEY), 'no cursor advance')
  assert.deepEqual(activities, ['WARNING:stock_reconcile_window'])
})

test('a later window with failed products holds the pass at that window: cursor stays, no stamp, a warning each run', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done('p-150'), { errors: ['batch push 1: boom'] }])
  const results = await runWcReconcile()
  assert.equal((results.stock as { resumeAfter?: string }).resumeAfter, 'p-150')
  assert.equal(settings.get(CURSOR_KEY), cursorValue('p-150'))
  assert.ok(!upserts.includes(STAMP_KEY))
  assert.equal(activities.length, 1)
})

test('a rebind between the last window and the stamp: no stamp, the cursor is left, the pass stays due', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([{ ...done(null), rebindAfter: 9 }])
  settings.set(VERSION_KEY, '8')
  settings.set(CURSOR_KEY, cursorValue('p-300', '8'))
  const results = await runWcReconcile()
  assert.equal((results.stock as { reason?: string }).reason, 'settings_changed_before_stamp')
  assert.equal((results.stock as { reconciliationDue?: boolean }).reconciliationDue, true)
  assert.ok(!upserts.includes(STAMP_KEY), 'the new store is not stamped as reconciled')
  assert.ok(!deletes.includes(CURSOR_KEY), 'the cursor is not cleared by this run')
  // Next run: the old cursor is of another version, so the pass starts again from the beginning.
  script = [done(null)]
  pushCalls.length = 0
  await runWcReconcile()
  assert.equal(pushCalls[0].chunk?.afterId, null)
  assert.ok(upserts.includes(STAMP_KEY))
})

test('the cursor clear and the stamp are written inside one transaction, not around it', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done(null)])
  settings.set(CURSOR_KEY, cursorValue('p-300', '0'))
  const order: string[] = []
  const realTransaction = fakeDb.$transaction
  const realDelete = fakeDb.setting.deleteMany
  const realUpsert = fakeDb.setting.upsert
  const tag = (where: { key: string }) => (where.key === STAMP_KEY ? 'stamp' : where.key === CURSOR_KEY ? 'cursor' : 'other')
  fakeDb.setting.deleteMany = async (a) => { order.push(`db:delete:${tag(a.where)}`); return realDelete(a) }
  fakeDb.setting.upsert = async (a) => { order.push(`db:upsert:${tag(a.where)}`); return realUpsert(a) }
  fakeDb.$transaction = async (fn) => {
    order.push('tx-begin')
    const tx = {
      $executeRaw: async () => 1,
      setting: {
        findUnique: fakeDb.setting.findUnique,
        deleteMany: async (a: { where: { key: string } }) => { order.push(`tx:delete:${tag(a.where)}`); return realDelete(a) },
        upsert: async (a: { where: { key: string }; update: { value: string } }) => { order.push(`tx:upsert:${tag(a.where)}`); return realUpsert(a) },
      },
    }
    const out = await fn(tx)
    order.push('tx-end')
    return out
  }
  try { await runWcReconcile() } finally {
    fakeDb.$transaction = realTransaction; fakeDb.setting.deleteMany = realDelete; fakeDb.setting.upsert = realUpsert
  }
  assert.deepEqual(order.slice(order.indexOf('tx-begin')), ['tx-begin', 'tx:delete:cursor', 'tx:upsert:stamp', 'tx-end'])
  assert.ok(!order.some((entry) => entry.startsWith('db:') && (entry.endsWith(':stamp') || entry.endsWith(':cursor'))), 'nothing outside the transaction touches the stamp or the cursor')
})

test('the cancellation backstop runs on every pass, even in webhook-primary mode with the daily order reconcile not due, and its errors are reported', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([])
  settings.delete('wc_stock_sync_enabled')
  const quiet = await runWcReconcile()
  assert.equal(backstopCalls, 1, 'ran although the order reconcile was skipped (webhook_primary_active)')
  assert.equal((quiet.orders as { skipped?: boolean }).skipped, true)
  assert.equal(quiet.cancellations, undefined, 'nothing to report when clean')
  backstopResult = { synced: 0, skipped: 0, errors: ['WooCommerce cancelled orders could not be read'] }
  const failed = await runWcReconcile()
  assert.equal(backstopCalls, 2)
  assert.deepEqual(failed.cancellations, { errors: ['WooCommerce cancelled orders could not be read'] })
})

test('a requested full pass runs although the daily stamp is fresh, and clears the request it served', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([done(null)])
  settings.set(STAMP_KEY, new Date().toISOString())
  settings.set(REQUEST_KEY, 'r1')
  await runWcReconcile()
  assert.deepEqual(pushCalls.map((call) => call.chunk?.afterId), [null])
  assert.equal(settings.has(REQUEST_KEY), false)
})

test('a pass that started before the request begins again, and keeps the request on its cursor', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  // The second window is not completed, so the pass is left part-way with its cursor.
  reset([done('p-150'), { errors: ['lookup failed'], aborted: true }])
  settings.set(CURSOR_KEY, cursorValue('p-300'))
  settings.set(REQUEST_KEY, 'r1')
  await runWcReconcile()
  assert.equal(pushCalls[0]?.chunk?.afterId, null)
  assert.equal(settings.get(CURSOR_KEY), JSON.stringify({ afterId: 'p-150', version: '0', request: 'r1' }))
  assert.equal(settings.get(REQUEST_KEY), 'r1')

  // The next run carries on with that pass rather than starting over, and serves the request.
  script = [done(null)]
  pushCalls.length = 0
  await runWcReconcile()
  assert.deepEqual(pushCalls.map((call) => call.chunk?.afterId), ['p-150'])
  assert.equal(settings.has(REQUEST_KEY), false)
})

test('a request made while a pass runs is not cleared by it, and the next run starts another pass', async () => {
  const { runWcReconcile } = await import('@/lib/connectors/woocommerce/sync/reconcile')
  reset([{ ...done(null), requestAfter: 'r2' }])
  settings.set(REQUEST_KEY, 'r1')
  await runWcReconcile()
  assert.equal(settings.get(REQUEST_KEY), 'r2')

  script = [done(null)]
  pushCalls.length = 0
  await runWcReconcile()
  assert.deepEqual(pushCalls.map((call) => call.chunk?.afterId), [null])
  assert.equal(settings.has(REQUEST_KEY), false)
})
