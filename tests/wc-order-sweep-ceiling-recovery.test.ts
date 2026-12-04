import assert from 'node:assert/strict'
import { cursorRaw } from './helpers/cursor-raw'
import { serveWcOrders, type StoreOrder } from './helpers/wc-order-store'
import test, { mock } from 'node:test'

import { describeWcPageWalkCeilingStall } from '@/lib/connectors/woocommerce/api'

/**
 * A page-ceiling stall in the order sweep. The sweep reads `modified` ascending and pages by keyset, so when the ceiling (lowered to 12 pages
 * here) is hit, the cursor is carried to the proven position and later runs continue; nothing is skipped. When no progress is possible the
 * ERROR stands and the cursor is held.
 */

const CEILING = 12

type SettingRow = { key: string; value: string }

const settings = new Map<string, string>()
const fetchedPages: string[] = []
const settingUpserts: string[] = []
const activity: Array<Record<string, unknown>> = []
const handled = new Set<number>()

/** The orders the store holds; it honours `modified_after` / `modified_before` / `page` (the sweep pages by keyset on modification time). */
let storeOrders: StoreOrder[] = []
/** When set, answers GET /orders instead of the honest store (a store that ignores the requested order). */
let servePatch: ((params: Record<string, string>) => StoreOrder[]) | null = null

function settingRow(key: string): SettingRow | null {
  const value = settings.get(key)
  return value === undefined ? null : { key, value }
}

async function upsert({ where, create, update }: {
  where: { key: string }
  create: SettingRow
  update: { value: string }
}) {
  settingUpserts.push(where.key)
  settings.set(where.key, settings.has(where.key) ? update.value : create.value)
  return { key: where.key, value: settings.get(where.key) ?? '' }
}

const sweepDb: Record<string, unknown> = {}
mock.module('@/lib/db', {
  namedExports: {
    db: Object.assign(sweepDb, {
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) => settingRow(where.key),
        findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.map((key) => settingRow(key)).filter(Boolean),
        deleteMany: async ({ where }: { where: { key: string } }) => { settings.delete(where.key); return { count: 1 } },
        upsert,
      },
      salesOrder: { findFirst: async () => ({ id: 'so-1' }) },
      $queryRaw: async () => [],
      $executeRaw: cursorRaw((key, value) => upsert({ where: { key }, create: { key, value }, update: { value } })),
      // The cursor, its status fingerprint and the outage bookkeeping are written together, in one interactive transaction.
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => await run(sweepDb),
    }),
  },
})

mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async (entry: Record<string, unknown>) => { activity.push(entry) } },
})

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (_path: string, params: Record<string, string>) => {
      // The cancellation backstop (o3d-hqvrp.82) reads cancelled/trash orders; it has its own test, so these sweep tests see no extra read.
      if (_path === '/orders' && (params?.status === 'cancelled' || params?.status === 'trash')) return { data: [], totalPages: 1, totalItems: 0 }
      const page = String(params.page ?? '1')
      fetchedPages.push(page)
      const rows = servePatch ? servePatch(params) : serveWcOrders(storeOrders, params)
      return { data: rows, totalPages: 1, totalItems: rows.length, error: null }
    },
    // The REAL describer, so the sentence the stall test reads is the shipped one.
    MAX_WC_PAGE_WALK_PAGES: CEILING,
    describeWcPageWalkCeilingStall,
  },
})

/**
 * The per-ORDER import, stubbed at the boundary the sweep calls it through.
 *
 * `skipped-withdrawal` is the one outcome that makes the loop body a no-op with no error, so the
 * walk itself is what is under test rather than the order importer. A DIFFERENT outcome would push
 * into `result.errors` and hold the cursor for a reason this file is not about — which would make
 * every assertion below pass for the wrong reason.
 */
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', {
  namedExports: {
    getWithdrawalStatuses: async () => ({ submitted: 'pending-wdraw', approved: 'withdrawn' }),
    importWcOrderGuarded: async (order: { id: number }) => { handled.add(order.id); return { outcome: 'skipped-withdrawal' } },
  },
})


const T0 = Date.parse('2026-08-01T00:00:00Z')
const gmtText = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '')
const stamped = (id: number, ms: number): StoreOrder => ({ id, number: String(id), status: 'processing', line_items: [], date_modified_gmt: gmtText(ms) })

async function runSweep(keep = false) {
  if (!keep) settings.clear()
  settings.set('wc_initial_import_completed', 'true')
  settings.set('wc_sync_order_statuses', '["processing"]')
  if (!keep) settings.set('last_wc_order_sync_at', '2026-07-01T00:00:00.000Z')
  fetchedPages.length = 0
  settingUpserts.length = 0
  activity.length = 0
  const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
  return syncNewWcOrders({ mode: 'poll' })
}

test('a backlog wider than the ceiling is worked through across runs, nothing skipped, ties larger than a page included', async () => {
  // 150 orders share one second in the middle (more than a page); the rest are 10 minutes apart. 2600 orders, 12 pages (1200 rows) a run.
  const orders: StoreOrder[] = []
  for (let id = 1; id <= 2600; id++) orders.push(stamped(id, T0 + (id >= 1500 && id < 1650 ? 1500 : id) * 600_000))
  storeOrders = orders
  handled.clear()

  const first = await runSweep()
  assert.deepEqual(first.errors, [], 'progress was possible, so not an error')
  assert.equal(first.warnings?.filter((w) => /INCOMPLETE/.test(w)).length, 1)
  assert.equal(activity.filter((a) => a.action === 'wc_order_sync_ceiling_partial_advance').length, 1)
  assert.equal(fetchedPages.length, CEILING)
  const cursor1 = Date.parse(settings.get('last_wc_order_sync_at') ?? '')
  assert.ok(cursor1 > Date.parse('2026-07-01T00:00:00Z'), 'the cursor moved')
  const newestRead = Math.max(...orders.filter((o) => handled.has(o.id)).map((o) => Date.parse(`${o.date_modified_gmt}Z`)))
  assert.ok(cursor1 < newestRead, 'strictly older than the newest second read')
  assert.ok(orders.every((o) => handled.has(o.id) || Date.parse(`${o.date_modified_gmt}Z`) > cursor1), 'every order at or before the cursor was read')
  assert.equal(settingUpserts.includes('wc_order_sweep_last_success_at'), false, 'not a finished sweep')

  let runs = 1
  while (handled.size < orders.length && runs < 10) { await runSweep(true); runs++ }
  assert.equal(handled.size, orders.length, 'every order was handled across the runs')
  const last = await runSweep(true)
  assert.deepEqual(last.errors, [])
  assert.ok(settingUpserts.includes('wc_order_sweep_last_success_at'), 'the run that reaches an empty page is a complete sweep')
})

test('a burst of equal modified times larger than the ceiling: first run advances to just before it, the next ERRORs and holds the cursor', async () => {
  // 20 earlier orders, then 700 sharing one second: reading that window exhaustively (twice through) costs more than the 12-page ceiling.
  const orders: StoreOrder[] = []
  for (let id = 1; id <= 20; id++) orders.push(stamped(id, T0 + id * 600_000))
  for (let id = 21; id <= 720; id++) orders.push(stamped(id, T0 + 100 * 3600_000))
  storeOrders = orders
  handled.clear()

  const first = await runSweep()
  assert.deepEqual(first.errors, [])
  const cursor = settings.get('last_wc_order_sync_at')
  // Everything strictly before the burst's second was read (the window before it was read exhaustively); the burst itself is not trusted.
  assert.equal(Date.parse(cursor ?? ''), T0 + 100 * 3600_000 - 1000)

  const second = await runSweep(true)
  assert.equal(second.errors.length, 1)
  assert.match(second.errors[0], /RETRYING CANNOT CLEAR IT/)
  assert.equal(settings.get('last_wc_order_sync_at'), cursor, 'held')
  assert.equal(activity.filter((a) => a.action === 'wc_order_sync_ceiling_stall').length, 1)
})

test('a normal walk is unchanged: it reaches an empty page, advances, and escalates nothing', async () => {
  storeOrders = [stamped(1, T0), stamped(2, T0 + 1000)]
  handled.clear()
  const result = await runSweep()
  assert.deepEqual(result.errors, [])
  assert.equal((result.warnings ?? []).filter((w) => /INCOMPLETE/.test(w)).length, 0)
  assert.equal(handled.size, 2)
  assert.deepEqual(activity.filter((a) => /ceiling/.test(String(a.action))), [])
  assert.ok(settingUpserts.includes('last_wc_order_sync_at'))
})

test('a store that returns rows out of modified order gets no partial advance: ERROR, cursor held', async () => {
  // A plugin that overrides the sort: the walk is served newest first, so `position` would run ahead of unread rows.
  const orders: StoreOrder[] = []
  for (let id = 1; id <= 2600; id++) orders.push(stamped(id, T0 + id * 6 * 3600_000))
  storeOrders = orders
  handled.clear()
  servePatch = (params) => serveWcOrders(storeOrders, { ...params, orderby: 'date' }).reverse()

  const result = await runSweep()
  servePatch = null

  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /RETRYING CANNOT CLEAR IT/)
  assert.equal(settings.get('last_wc_order_sync_at'), '2026-07-01T00:00:00.000Z', 'the cursor did not move')
  assert.equal(activity.filter((a) => a.action === 'wc_order_sync_ceiling_partial_advance').length, 0)
})
