import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The Woo stock push (poll mode) bounds its completed-order read by a persisted boundary, and throttles the full read for a store that has none.
 * Driven through the real resolveWcHeldUnits (the function pushStockToWc calls) on a real database; the store's order pages are served by a
 * counting stub, so no request leaves the process. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const KEYS = ['wc_completed_history_covered_at', 'wc_completed_full_read_incomplete_at', 'wc_order_reset_at', 'wc_settings_version', 'last_wc_order_sync_at', 'last_wc_order_reconcile_at']
// A generation of its own: dirty-order rows left by other tests belong to other generations and must not make this picture incomplete.
const GEN = 'h379-gen'
const creds = { url: 'https://store.invalid', consumerKey: 'k', consumerSecret: 's' } as never

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sync] = await Promise.all([import('../../lib/db/index.ts'), import('../../lib/connectors/woocommerce/sync/stock-sync.ts')])
  return { db, sync }
}

type Page = { completedIds: number[]; created: string; churn?: number }
function store(cfg: Page) {
  const asked: Record<string, string>[] = []
  const fetchOrdersPage = async (params: Record<string, string>) => {
    asked.push(params)
    if (params.orderby === 'modified') return { data: [], totalItems: cfg.churn ?? 0 }
    if (params.status !== 'completed') return { data: [], totalItems: 0 }
    if (params.per_page === '1') return { data: [], totalItems: cfg.completedIds.length }
    return { data: cfg.completedIds.map((id) => ({ id, date_created_gmt: cfg.created, line_items: [{ product_id: 11, variation_id: 0, quantity: 1, sku: '' }] })), totalItems: cfg.completedIds.length }
  }
  const completedReads = () => asked.filter((p) => p.status === 'completed' && p.per_page === '100').length
  return { fetchOrdersPage, asked, completedReads }
}

async function reset(d: Awaited<ReturnType<typeof load>>) {
  await d.db.product.deleteMany({ where: { sku: 'H379-P1' } })
  await d.db.product.create({ data: { sku: 'H379-P1', name: 'h379', externalProductId: 11 } as never })
  await d.db.shoppingOrderLink.deleteMany({ where: { externalOrderId: { startsWith: 'h379-' } } })
  await d.db.salesOrder.deleteMany({ where: { orderNumber: { startsWith: 'h379-' } } })
  await d.db.setting.deleteMany({ where: { key: { in: KEYS } } })
  await d.db.setting.create({ data: { key: 'wc_settings_version', value: GEN } })
}

async function cleanup(d: Awaited<ReturnType<typeof load>>) {
  await reset(d)
  await d.db.setting.deleteMany({ where: { key: 'wc_settings_version' } })
  await d.db.product.deleteMany({ where: { sku: 'H379-P1' } })
}

async function seedImportedOrder(d: Awaited<ReturnType<typeof load>>, createdAt: Date) {
  const order = await d.db.salesOrder.create({
    data: { orderNumber: 'h379-1', status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, taxForeign: 0, taxBase: 0 } as never,
    select: { id: true },
  })
  await d.db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: 'h379-900', createdAt } })
}

test('a never-imported completed order from before the first import does not block the boundary; the next push reads only what changed', { skip }, async () => {
  const d = await load()
  await reset(d)
  try {
    const old = '2020-01-01T00:00:00'
    // No import yet: nothing is exempt, so no boundary.
    const s0 = store({ completedIds: [5], created: old })
    const r0 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s0.fetchOrdersPage })
    assert.ok(r0.ok)
    assert.equal(r0.completedHistoryCoveredAtMs, null)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } }), null)

    // IMS imports its first order (after the old order was created): the old one is now pre-import and the boundary is proven and PERSISTED.
    await seedImportedOrder(d, new Date())
    const s1 = store({ completedIds: [5], created: old })
    const r1 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s1.fetchOrdersPage })
    assert.ok(r1.ok)
    assert.equal(r1.incomplete, false)
    assert.ok(r1.completedHistoryCoveredAtMs !== null)
    assert.equal([...r1.heldByProduct.values()][0], 1, 'the pre-import order is still charged on the run that read it')

    const row = await d.db.setting.findUnique({ where: { key: 'wc_completed_history_covered_at' } })
    assert.ok(row, 'the boundary was written by the stock-sync read path')
    assert.equal(JSON.parse(row.value).v, GEN)
    assert.equal(s1.asked.find((p) => p.status === 'completed' && p.per_page === '100')?.modified_after, undefined, 'the proving read is exhaustive')

    // Next push: the completed read is bounded by the boundary.
    const s2 = store({ completedIds: [], created: old })
    const r2 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s2.fetchOrdersPage })
    assert.ok(r2.ok)
    const bounded = s2.asked.find((p) => p.status === 'completed' && p.per_page === '100')
    assert.ok(bounded?.modified_after, 'the second push is bounded by modified_after')
    assert.ok(Date.parse(bounded.modified_after) <= Date.parse(JSON.parse(row.value).at))

    // A completed order created AFTER the first import and never imported still blocks (a fresh settings generation so the old boundary is not trusted).
    await d.db.setting.deleteMany({ where: { key: 'wc_completed_history_covered_at' } })
    const s3 = store({ completedIds: [6], created: new Date(Date.now() + 60_000).toISOString().replace(/Z$/, '') })
    const r3 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s3.fetchOrdersPage })
    assert.ok(r3.ok)
    assert.equal(r3.completedHistoryCoveredAtMs, null)
  } finally {
    await cleanup(d)
  }
})

test('a store whose full completed read is not proven is not read in full on every push; the reuse is fail-closed and expires', { skip }, async () => {
  const d = await load()
  await reset(d)
  try {
    // Churn while the walk runs: the read is incomplete, so it is recorded.
    const s1 = store({ completedIds: [5], created: '2020-01-01T00:00:00', churn: 2 })
    const r1 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s1.fetchOrdersPage })
    assert.ok(r1.ok)
    assert.equal(r1.incomplete, true)
    assert.equal(s1.completedReads(), 1)
    assert.ok(await d.db.setting.findUnique({ where: { key: 'wc_completed_full_read_incomplete_at' } }))

    // Immediately again: no completed page is requested, and the picture is still incomplete (forced-zero only).
    const s2 = store({ completedIds: [5], created: '2020-01-01T00:00:00' })
    const r2 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s2.fetchOrdersPage })
    assert.ok(r2.ok)
    assert.equal(r2.incomplete, true)
    assert.equal(r2.completedHistoryCoveredAtMs, null)
    assert.equal(s2.asked.filter((p) => p.status === 'completed').length, 0, 'no completed read while the incomplete result is fresh')

    // A marker of another connection generation, or an old one, throttles nothing: the read is made, proves out, and the marker is cleared.
    await d.db.setting.update({ where: { key: 'wc_completed_full_read_incomplete_at' }, data: { value: JSON.stringify({ at: new Date(Date.now() - 7 * 3600_000).toISOString(), v: GEN }) } })
    const s3 = store({ completedIds: [5], created: '2020-01-01T00:00:00' })
    const r3 = await d.sync.resolveWcHeldUnits(d.db, creds, GEN, { fetchOrdersPage: s3.fetchOrdersPage })
    assert.ok(r3.ok)
    assert.equal(r3.incomplete, false)
    assert.equal(s3.completedReads(), 1)
    assert.equal(await d.db.setting.findUnique({ where: { key: 'wc_completed_full_read_incomplete_at' } }), null)
  } finally {
    await cleanup(d)
  }
})
