import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The Woo stock push (poll mode) bounds its completed-order read by a persisted boundary, and throttles the full read for a store whose read is
 * structurally incomplete. Driven through the real resolveWcHeldUnits (the function pushStockToWc calls) on a real database; the store's order
 * pages are served by a counting stub, so no request leaves the process. Everything is keyed to this run: its own connection generation (other
 * tests' dirty-order rows and settings belong to other generations), its own product and WooCommerce ids. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const GEN = `h379-${randomUUID()}`
const EXT = 8_000_000 + randomInt(1_000_000)
const SKU = `H379-${GEN}`
const KEYS = ['wc_completed_history_covered_at', 'wc_completed_full_read_incomplete_at', 'wc_order_reset_at', 'wc_stock_baseline_at', 'last_wc_order_sync_at', 'last_wc_order_reconcile_at']
const creds = { url: 'https://store.invalid', consumerKey: 'k', consumerSecret: 's' } as never
const BASELINE = '2026-06-01T00:00:00.000Z'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sync, held, base] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/woocommerce/sync/stock-sync.ts'),
    import('../../lib/connectors/woocommerce/sync/stock-held-orders.ts'),
    import('../../lib/connectors/woocommerce/sync/stock-baseline.ts'),
  ])
  return { db, sync, held, base }
}
type D = Awaited<ReturnType<typeof load>>

type Cfg = { completedIds: number[]; completed: string | undefined; churn?: number; total?: number | null }
function store(cfg: Cfg) {
  const asked: Record<string, string>[] = []
  const fetchOrdersPage = async (params: Record<string, string>) => {
    asked.push(params)
    if (params.orderby === 'modified') return { data: [], totalItems: cfg.churn ?? 0 }
    if (params.status !== 'completed') return { data: [], totalItems: 0 }
    const total = cfg.total === undefined ? cfg.completedIds.length : cfg.total
    if (params.per_page === '1') return { data: [], totalItems: total }
    return {
      data: cfg.completedIds.map((id) => ({ id, date_created_gmt: '2020-01-01T00:00:00', ...(cfg.completed ? { date_completed_gmt: cfg.completed } : {}), line_items: [{ product_id: EXT, variation_id: 0, quantity: 1, sku: '' }] })),
      totalItems: total,
    }
  }
  return { fetchOrdersPage, asked, completedReads: () => asked.filter((p) => p.status === 'completed' && p.per_page === '100').length }
}

const SHARED = [...KEYS, 'wc_settings_version']
async function reset(d: D) {
  await d.db.setting.deleteMany({ where: { key: { in: KEYS } } })
  await d.db.setting.upsert({ where: { key: 'wc_settings_version' }, create: { key: 'wc_settings_version', value: GEN }, update: { value: GEN } })
}
async function setBaseline(d: D, iso = BASELINE) {
  const r = await d.base.applyStockBaseline(d.db, iso, Date.parse('2030-01-01T00:00:00Z'))
  assert.ok(r.success)
}
async function withProduct(fn: (d: D) => Promise<void>) {
  const d = await load()
  // The settings rows are process-global: keep what was there and put it back.
  const saved = await d.db.setting.findMany({ where: { key: { in: SHARED } } })
  await d.db.product.create({ data: { sku: SKU, name: 'h379', externalProductId: EXT } as never })
  await reset(d)
  try {
    await fn(d)
  } finally {
    await d.db.setting.deleteMany({ where: { key: { in: SHARED } } })
    if (saved.length > 0) await d.db.setting.createMany({ data: saved.map((r) => ({ key: r.key, value: r.value })) })
    await d.db.product.deleteMany({ where: { sku: SKU } })
  }
}

test('with a stock baseline, a never-imported order completed before it does not block the boundary; the next push reads only what changed', { skip }, async () => {
  await withProduct(async (d) => {
    const before = '2026-01-01T00:00:00'
    // No baseline: nothing is exempt, so no boundary.
    const s0 = store({ completedIds: [EXT + 1], completed: before })
    const r0 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s0.fetchOrdersPage })
    assert.ok(r0.ok)
    assert.equal(r0.completedHistoryCoveredAtMs, null)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }), null)

    await setBaseline(d)
    const s1 = store({ completedIds: [EXT + 1], completed: before })
    const r1 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s1.fetchOrdersPage })
    assert.ok(r1.ok)
    assert.equal(r1.incomplete, false)
    assert.ok(r1.completedHistoryCoveredAtMs !== null)
    assert.equal([...r1.heldByProduct.values()][0], 1, 'still charged on the run that read it')
    const row = await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } })
    assert.ok(row, 'the boundary was written by the stock-sync read path')
    assert.equal(JSON.parse(row.value).v, GEN)
    assert.equal(s1.asked.find((p) => p.status === 'completed' && p.per_page === '100')?.modified_after, undefined, 'the proving read is exhaustive')

    const s2 = store({ completedIds: [], completed: before })
    const r2 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s2.fetchOrdersPage })
    assert.ok(r2.ok)
    const bounded = s2.asked.find((p) => p.status === 'completed' && p.per_page === '100')
    assert.ok(bounded?.modified_after, 'the second push is bounded by modified_after')
    assert.ok(Date.parse(bounded.modified_after) <= Date.parse(JSON.parse(row.value).at))

    // Completed AFTER the baseline (even if created long before): still blocks. The boundary is cleared first so the read is exhaustive again.
    await d.db.setting.deleteMany({ where: { key: 'wc_completed_history_covered_at' } })
    const s3 = store({ completedIds: [EXT + 2], completed: '2026-07-01T00:00:00' })
    const r3 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s3.fetchOrdersPage })
    assert.ok(r3.ok)
    assert.equal(r3.completedHistoryCoveredAtMs, null)

    // A baseline set under another generation is not trusted.
    await d.db.setting.deleteMany({ where: { key: 'wc_completed_history_covered_at' } })
    await d.db.setting.update({ where: { key: 'wc_stock_baseline_at' }, data: { value: d.held.encodeStockBaseline(Date.parse(BASELINE), 'other-generation') } })
    const s4 = store({ completedIds: [EXT + 1], completed: before })
    const r4 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s4.fetchOrdersPage })
    assert.ok(r4.ok)
    assert.equal(r4.completedHistoryCoveredAtMs, null)
  })
})

test('a structurally unprovable full read (no X-WP-Total) is not repeated on every push; a churn hit is retried at once; the reuse expires', { skip }, async () => {
  await withProduct(async (d) => {
    const churned = store({ completedIds: [EXT + 1], completed: '2026-01-01T00:00:00', churn: 2 })
    const rc = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: churned.fetchOrdersPage })
    assert.ok(rc.ok && rc.incomplete)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_full_read_incomplete_at' } }), null, 'churn is transient: nothing is remembered')

    const s1 = store({ completedIds: [EXT + 1], completed: '2026-01-01T00:00:00', total: null })
    const r1 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s1.fetchOrdersPage })
    assert.ok(r1.ok)
    assert.equal(r1.incomplete, true)
    assert.equal(s1.completedReads(), 1)
    assert.ok(await d.db.setting.findUnique({ where: { key: 'wc_completed_full_read_incomplete_at' } }))

    const s2 = store({ completedIds: [EXT + 1], completed: '2026-01-01T00:00:00' })
    const r2 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s2.fetchOrdersPage })
    assert.ok(r2.ok)
    assert.equal(r2.incomplete, true)
    assert.equal(r2.completedHistoryCoveredAtMs, null)
    assert.equal(s2.asked.filter((p) => p.status === 'completed').length, 0, 'no completed read while the incomplete result is fresh')

    await d.db.setting.update({ where: { key: 'wc_completed_full_read_incomplete_at' }, data: { value: JSON.stringify({ at: new Date(Date.now() - 7 * 3600_000).toISOString(), v: GEN }) } })
    const s3 = store({ completedIds: [EXT + 1], completed: '2026-01-01T00:00:00' })
    const r3 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s3.fetchOrdersPage })
    assert.ok(r3.ok)
    assert.equal(r3.incomplete, false)
    assert.equal(s3.completedReads(), 1)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_full_read_incomplete_at' } }), null)
  })
})

test('moving the baseline earlier, or clearing it, withdraws a proven boundary: the next read is exhaustive again and holds the order completed in between', { skip }, async () => {
  await withProduct(async (d) => {
    const between = '2026-03-01T00:00:00'
    await setBaseline(d, '2026-06-01T00:00:00Z')
    const s1 = store({ completedIds: [EXT + 1], completed: between })
    const r1 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s1.fetchOrdersPage })
    assert.ok(r1.ok && r1.completedHistoryCoveredAtMs !== null)
    assert.ok(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }))
    // The next push is bounded.
    const s2 = store({ completedIds: [], completed: between })
    await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s2.fetchOrdersPage })
    assert.ok(s2.asked.find((p) => p.status === 'completed' && p.per_page === '100')?.modified_after)

    for (const change of ['2026-02-01T00:00:00Z', '']) {
      await setBaseline(d, '2026-06-01T00:00:00Z')
      await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: store({ completedIds: [EXT + 1], completed: between }).fetchOrdersPage })
      assert.ok(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }), 'boundary proven again')
      await setBaseline(d, change)
      assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }), null, 'a baseline change deletes the boundary')
      const s3 = store({ completedIds: [EXT + 1], completed: between })
      const r3 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s3.fetchOrdersPage })
      assert.ok(r3.ok)
      assert.equal(s3.asked.find((p) => p.status === 'completed' && p.per_page === '100')?.modified_after, undefined, 'unbounded again')
      assert.equal([...r3.heldByProduct.values()][0], 1, 'the order completed in between is held again')
    }

    // Even a boundary that survives somehow is not trusted under another baseline.
    await setBaseline(d, '2026-06-01T00:00:00Z')
    const at = Date.now()
    assert.equal(d.held.trustedCoveredHistoryBoundary(d.held.encodeCoveredHistoryBoundary(at, GEN, Date.parse('2026-06-01T00:00:00Z')), GEN, null, Date.parse('2026-02-01T00:00:00Z')), null)
    assert.equal(d.held.trustedCoveredHistoryBoundary(d.held.encodeCoveredHistoryBoundary(at, GEN, null), GEN, null, null), new Date(at).toISOString())
  })
})

test('a push that read the old baseline cannot persist its boundary after the baseline changed', { skip }, async () => {
  await withProduct(async (d) => {
    await setBaseline(d, '2026-06-01T00:00:00Z')
    const used = Date.parse('2026-06-01T00:00:00Z')
    await setBaseline(d, '2026-02-01T00:00:00Z') // the operator's correction commits while the run is in flight
    assert.equal(await d.sync.persistCoveredHistoryBoundary(d.db, Date.now(), GEN, used), false)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }), null)
    assert.equal(await d.sync.persistCoveredHistoryBoundary(d.db, Date.now(), GEN, Date.parse('2026-02-01T00:00:00Z')), true)
  })
})

test('applyStockBaseline: rejects future, unparseable and offset-less values; clears; an unchanged value writes nothing; bound to the generation', { skip }, async () => {
  await withProduct(async (d) => {
    const now = Date.parse('2026-12-10T12:00:00Z')
    const apply = (v: string) => d.base.applyStockBaseline(d.db, v, now)
    for (const [v, code] of [['2027-01-01T00:00:00Z', 'wc_stock_baseline_future'], ['yesterday', 'wc_stock_baseline_invalid'], ['2026-06-01T10:00:00', 'wc_stock_baseline_invalid'], ['2026-06-01', 'wc_stock_baseline_invalid'], ['2026-13-45T00:00:00Z', 'wc_stock_baseline_invalid']] as const) {
      const r = await apply(v)
      assert.ok(!r.success && r.code === code, `${v} -> ${code}`)
    }
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_stock_baseline_at' } }), null, 'nothing was written')
    const ok = await apply('2026-06-01T10:00:00+01:00')
    assert.ok(ok.success && ok.changed && ok.atMs === Date.parse('2026-06-01T09:00:00Z'))
    const row = await d.db.setting.findUnique({ where: { key: 'wc_stock_baseline_at' } })
    assert.equal(JSON.parse(row!.value).v, GEN)
    const again = await apply('2026-06-01T09:00:00Z')
    assert.ok(again.success && !again.changed, 'same instant: no write, no log')
    const cleared = await apply('')
    assert.ok(cleared.success && cleared.changed)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_stock_baseline_at' } }), null)
    const clearedAgain = await apply('  ')
    assert.ok(clearedAgain.success && !clearedAgain.changed)
  })
})
