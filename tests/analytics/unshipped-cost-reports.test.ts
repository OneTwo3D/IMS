import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { book, fakeDb, type FakeLine, type FakeOrder } from './unshipped-cost-fixture'

/** Sales Statistics and Product Profitability read the same estimate as the dashboard, so the pages agree. */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/domain/inventory/quarantine-warehouse', { namedExports: { readReturnConditionCheckEnabled: async () => false, loadQuarantineQtyByProduct: async () => new Map() } })
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

const line = (id: string, productId: string, over: Partial<FakeLine> = {}): FakeLine => ({ id, productId, qty: 2, totalBase: 100, cogsBase: null, ...over })
const order = (id: string, lines: FakeLine[], over: Partial<FakeOrder> = {}): FakeOrder => ({ id, createdAt: new Date(), lines, ...over })

test.beforeEach(() => {
  book.products = { a: {}, b: {} }
  book.layers = [{ productId: 'a', remainingQty: 10, unitCostBase: 20 }]
  book.orders = [
    order('open', [line('l1', 'a')]),
    order('shipped', [line('l2', 'a', { cogsBase: 42, shipped: [{ productId: 'a', qty: 2 }] })]),
    order('unknown', [line('l3', 'b')]),
    order('historical', [line('l4', 'a')], { outsideImsFulfilmentAt: new Date('2026-12-01T10:00:00Z') }),
  ]
})

test('sales statistics: estimated, left out and historical orders', async () => {
  const { getProductSalesStats } = await import('@/app/actions/sales-stats')
  const { rows, summary } = await getProductSalesStats()
  assert.equal(summary.totalNetRevenue, 400)
  assert.equal(summary.totalCogs, 82)
  assert.equal(summary.totalGrossProfit, 118)
  assert.equal(summary.avgMarginPct, 59)
  assert.equal(summary.estimatedCostOrders, 1)
  assert.equal(summary.unknownCostOrders, 1)
  assert.equal(summary.profitExcludedOrders, 1)
  assert.equal(rows.find((r) => r.productId === 'a')!.marginPct, 59)
  const unknown = rows.find((r) => r.productId === 'b')!
  assert.deepEqual([unknown.netRevenue, unknown.cogs, unknown.grossProfit, unknown.marginPct], [100, 0, 0, 0])
})

test('product profitability: estimated, left out and historical orders', async () => {
  const { getProductProfitability } = await import('@/app/actions/product-profitability')
  const { summary } = await getProductProfitability()
  assert.equal(summary.currentFy.revenue, 400)
  assert.equal(summary.currentFy.cogs, 82)
  assert.equal(summary.currentFy.profit, 118)
  assert.equal(summary.currentFy.profitExact, '118')
  assert.equal(summary.currentFy.estimatedCostOrders, 1)
  assert.equal(summary.currentFy.unknownCostOrders, 1)
  assert.equal(summary.currentFy.profitExcludedOrders, 1)
})
