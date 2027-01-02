import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { book, fakeDb, type FakeLine, type FakeOrder } from './unshipped-cost-fixture'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/** Goods on a line with no linked product have no knowable cost. Duty and fee lines, and gift cards, are not goods. */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/domain/inventory/quarantine-warehouse', { namedExports: { readReturnConditionCheckEnabled: async () => false, loadQuarantineQtyByProduct: async () => new Map(), sellableStockLevelWhere: () => ({}) } })
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

const NOW = new Date()
const NOON = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const normal: FakeLine = { id: 'l1', productId: 'a', qty: 2, totalBase: 100, cogsBase: null }
const unlinked: FakeLine = { id: 'x', productId: null, sku: 'wc-9859', externalLineItemId: 5, qty: 2, totalBase: 50, cogsBase: null }
const order = (lines: FakeLine[], over: Partial<FakeOrder> = {}): FakeOrder => ({ id: 'o1', createdAt: NOON, lines, ...over })

type Case = { name: string; order: FakeOrder; unknown: boolean; revenue: number; mixWithheld?: boolean }
const CASES: Case[] = [
  { name: 'a normal line', order: order([normal]), unknown: false, revenue: 100 },
  { name: 'a fee line', order: order([normal, { id: 'x', productId: null, qty: 1, totalBase: 12, cogsBase: null }]), unknown: false, revenue: 100 },
  { name: 'a fee line with the fee marker', order: order([normal, { id: 'x', productId: null, sku: 'duty', externalLineItemId: 9, wclcFeeKind: 'duty_flat', qty: 1, totalBase: 12, cogsBase: null }]), unknown: false, revenue: 100 },
  { name: 'a gift card line', order: order([normal, { ...unlinked, sku: 'GIFT', giftCard: true }]), unknown: false, revenue: 100 },
  { name: 'an unlinked goods line', order: order([normal, unlinked]), unknown: true, revenue: 150 },
  {
    name: 'an unlinked goods line refunded in full',
    order: order([normal, unlinked], { refunds: [{ lineId: 'x', productId: null, qty: 2, totalBase: 50 }], refundStatus: 'PARTIAL' }),
    // Customer Mix also asks for a dispatch of every ordered unit, refunded or not, so it withholds this one as it did before.
    unknown: false, revenue: 100, mixWithheld: true,
  },
]

test.beforeEach(() => {
  book.products = { a: {} }
  book.layers = [{ productId: 'a', remainingQty: 10, unitCostBase: 20 }]
})

/** The cost and profit every reader should state: the normal line's estimate, or nothing when the order is left out. */
const expected = (c: Case) => ({ revenue: c.revenue, cogs: c.unknown ? 0 : 40, profit: c.unknown ? 0 : 60 })

for (const c of CASES) {
  test(`dashboard: ${c.name}`, async () => {
    book.orders = [c.order]
    const { getDashboardData } = await import('@/app/actions/dashboard')
    const { kpi } = await getDashboardData('today', 'previous_period')
    assert.deepEqual({ revenue: kpi.netSalesCurrent, cogs: kpi.cogsCurrent, profit: kpi.profitCurrent }, expected(c))
    assert.equal(kpi.unknownCostOrdersCurrent, c.unknown ? 1 : 0)
    assert.equal(kpi.estimatedCostOrdersCurrent, c.unknown ? 0 : 1)
  })

  test(`sales statistics: ${c.name}`, async () => {
    book.orders = [c.order]
    const { getProductSalesStats } = await import('@/app/actions/sales-stats')
    const { summary } = await getProductSalesStats()
    assert.deepEqual({ revenue: summary.totalNetRevenue, cogs: summary.totalCogs, profit: summary.totalGrossProfit }, expected(c))
    assert.equal(summary.unknownCostOrders, c.unknown ? 1 : 0)
    assert.equal(summary.estimatedCostOrders, c.unknown ? 0 : 1)
  })

  test(`product profitability: ${c.name}`, async () => {
    book.orders = [c.order]
    const { getProductProfitability } = await import('@/app/actions/product-profitability')
    const { summary } = await getProductProfitability()
    const fy = summary.currentFy
    assert.deepEqual({ revenue: fy.revenue, cogs: fy.cogs, profit: fy.profit }, expected(c))
    assert.equal(fy.unknownCostOrders, c.unknown ? 1 : 0)
    assert.equal(fy.estimatedCostOrders, c.unknown ? 0 : 1)
  })

  test(`customer mix: ${c.name}`, async () => {
    book.orders = [c.order]
    const { getCustomerAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
    const reads = fakeDb.salesOrder as unknown as { findMany: (args: unknown) => Promise<Array<{ lines: Array<{ productId: string | null }> }>> }
    const client = {
      ...fakeDb,
      salesOrder: {
        findMany: async (args: unknown) => (await reads.findMany(args)).map((row) => ({
          ...row, taxBase: 0,
          lines: row.lines.map((l) => ({ ...l, taxBase: 0, product: l.productId ? { id: l.productId, sku: l.productId, name: l.productId, type: 'SIMPLE', category: null } : null })),
        })),
      },
      cogsEntry: { findMany: async () => [] },
      salesOrderRefund: {
        findMany: async () => (c.order.refunds ?? []).map((r) => ({
          orderId: c.order.id, totalsBasis: 'NET', totalBase: r.totalBase,
          lines: [{ salesOrderLineId: r.lineId, productId: r.productId, qty: r.qty, totalBase: r.totalBase }],
        })),
      },
    } as unknown as SalesFulfillmentAnalyticsClient
    const day = NOON.toISOString().slice(0, 10)
    const { totals, notices } = await getCustomerAnalyticsReport({ dateFrom: day, dateTo: day }, { client, now: () => NOON, baseCurrency: async () => 'GBP' })
    assert.equal(Number(totals.netRevenueBase), c.revenue)
    // A customer whose only order is left out has no costed figure to total.
    const withheld = c.mixWithheld || c.unknown
    assert.equal(withheld ? totals.grossProfitBase : Number(totals.grossProfitBase), withheld ? 'Withheld' : expected(c).profit)
    const note = c.unknown ? '1 order left out: no cost known.' : 'Includes estimated cost for 1 order not shipped yet.'
    assert.ok(notices.includes(note), notices.join('\n'))
  })
}

test('a cost already booked on an unlinked line is known', async () => {
  book.orders = [order([normal, { ...unlinked, cogsBase: 10 }])]
  const { getDashboardData } = await import('@/app/actions/dashboard')
  const { kpi } = await getDashboardData('today', 'previous_period')
  assert.equal(kpi.cogsCurrent, 50)
  assert.equal(kpi.unknownCostOrdersCurrent, 0)
})

test('an order of nothing but unlinked goods is left out, with or without the made-up SKU', async () => {
  const { loadUnshippedCostEstimates } = await import('@/lib/analytics/unshipped-cost-server')
  const goods = (sku: string) => ({ id: 'x', productId: null, qty: 1, cogsBase: null, sku, wclcFeeKind: null, externalLineItemId: 5 })
  for (const sku of ['wc-9859', '7662137-1', '']) {
    const estimates = await loadUnshippedCostEstimates([{ id: 'o1', lines: [goods(sku)] }])
    assert.equal(estimates.get('o1')?.kind, 'unknown', sku)
  }
})
