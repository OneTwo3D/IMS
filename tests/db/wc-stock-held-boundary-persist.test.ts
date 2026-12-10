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
  const [{ db }, sync, held] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/woocommerce/sync/stock-sync.ts'),
    import('../../lib/connectors/woocommerce/sync/stock-held-orders.ts'),
  ])
  return { db, sync, held }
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

async function reset(d: D) {
  await d.db.setting.deleteMany({ where: { key: { in: KEYS } } })
  await d.db.setting.upsert({ where: { key: 'wc_settings_version' }, create: { key: 'wc_settings_version', value: GEN }, update: { value: GEN } })
}
async function setBaseline(d: D) {
  const value = d.held.encodeStockBaseline(Date.parse(BASELINE), GEN)
  await d.db.setting.upsert({ where: { key: 'wc_stock_baseline_at' }, create: { key: 'wc_stock_baseline_at', value }, update: { value } })
}
async function withProduct(fn: (d: D) => Promise<void>) {
  const d = await load()
  await d.db.product.create({ data: { sku: SKU, name: 'h379', externalProductId: EXT } as never })
  await reset(d)
  try {
    await fn(d)
  } finally {
    await d.db.setting.deleteMany({ where: { key: { in: [...KEYS, 'wc_settings_version'] } } })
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
