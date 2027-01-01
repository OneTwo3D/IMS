import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { Prisma, ProductType, SalesOrderStatus } from '@/app/generated/prisma/client'
import { roundScaledForBound } from '@/lib/domain/sales/derived-figure-bound'
import { formatCompactMoney } from '@/lib/utils'
import { mountClientComponent } from '@/tests/fixtures/render-client-component'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/**
 * A figure printed with `≤` or `≥` is rounded TOWARD that mark. Rounded to nearest, a published 10.006
 * that the truth may exceed by 0.001 printed "10.01 ≥" over a truth of at most 10.007. Unmarked (and
 * `?`) figures keep round-to-nearest. Every input below has a fraction of a penny, so nearest and
 * directed rounding disagree.
 */

let ACTION_ORDERS: unknown[] = []
let CUSTOMER_REPORT: unknown = null

mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireRole: async () => ({}) },
})
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }), getBaseCurrencyCode: async () => 'GBP', DEFAULT_BASE_CURRENCY: 'GBP' } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: { findMany: async (args: { where?: { OR?: unknown; status?: { in?: string[] } }; select?: Record<string, unknown> }) => (args.where?.status?.in?.includes('DRAFT') ? [] : args.where?.OR || args.select?.payments ? ACTION_ORDERS : []) },
      product: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
      salesOrderRefund: { findMany: async () => [] },
      costLayer: { findMany: async () => [] },
      shoppingSyncLog: { findMany: async () => [] },
    },
  },
})
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', {
  namedExports: { useFormatDateTime: () => () => '1 Jan 2026', useTimeZone: () => 'UTC' },
})
mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => {} }) } })
mock.module('@/app/(dashboard)/analytics/_components/sales-analytics-page-utils', {
  namedExports: {
    loadCustomerAnalyticsReportForPage: async () => CUSTOMER_REPORT,
    salesAnalyticsFiltersForUi: () => ({}),
    salesAnalyticsFiltersFromSearch: () => ({}),
  },
})

// ---------------------------------------------------------------------------
// The helpers
// ---------------------------------------------------------------------------

test('roundScaledForBound: up under upper, down under lower, nearest otherwise, both signs, noise-proof', () => {
  const at = (value: number, bound: 'exact' | 'upper' | 'lower' | 'indeterminate') => roundScaledForBound(value * 100, 100, bound)
  assert.deepEqual([at(10.001, 'upper'), at(10.009, 'lower'), at(10.006, 'exact'), at(10.006, 'indeterminate')], [10.01, 10, 10.01, 10.01])
  assert.deepEqual([at(-10.009, 'upper'), at(-10.001, 'lower')], [-10, -10.01])
  // 0.1 + 0.2 = 0.30000000000000004: noise, not a fraction of a penny.
  assert.deepEqual([at(0.1 + 0.2, 'upper'), at(0.3 - 1e-15, 'lower')], [0.3, 0.3])
  assert.ok(Object.is(at(-0.001, 'upper'), 0), 'no negative zero')
})

test('compact money: the shortened dashboard figure is rounded toward its mark', () => {
  const compact = (value: number, bound?: 'upper' | 'lower') => formatCompactMoney(value, '£', 'PREFIX', undefined, bound)
  assert.deepEqual([compact(12_345), compact(12_345, 'upper'), compact(12_355, 'lower')], ['£12.3K', '£12.4K', '£12.3K'])
  assert.deepEqual([compact(-12_355, 'upper'), compact(-12_345, 'lower')], ['-£12.3K', '-£12.4K'])
  assert.equal(compact(1_234_000, 'upper'), '£1.3M')
  assert.equal(compact(12_300, 'upper'), '£12.3K', 'an exact tenth does not move')
})

// ---------------------------------------------------------------------------
// Sales Analytics, Customer Mix, Gross Margin
// ---------------------------------------------------------------------------

const D = (value: string | number) => new Prisma.Decimal(value)
const WINDOW = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }
const NOW = () => new Date('2026-06-30T00:00:00.000Z')

function domainOrder(o: { id: string; customerId?: string; totalBase: string; taxBase?: string; lineBase?: string; paidAt?: Date | null }) {
  const line = o.lineBase ?? o.totalBase
  return {
    id: o.id, status: SalesOrderStatus.SHIPPED, currency: 'GBP', customerId: o.customerId ?? 'c1', customerName: o.customerId ?? 'c1',
    customerEmail: null, createdAt: new Date('2026-06-10T00:00:00.000Z'), expectedDelivery: null,
    paidAt: o.paidAt === undefined ? new Date('2026-06-11T00:00:00.000Z') : o.paidAt,
    totalForeign: D(o.totalBase), totalBase: D(o.totalBase), taxForeign: D(o.taxBase ?? '0'), taxBase: D(o.taxBase ?? '0'),
    shippingForeign: D(0), shippingBase: D(0), discountAmount: D(0), shoppingLinks: [],
    lines: [{
      id: `l-${o.id}`, productId: 'p1', sku: 'P1', description: 'p1', qty: D(1), totalForeign: D(line), totalBase: D(line),
      taxForeign: D(0), taxBase: D(0), discountAmount: D(0),
      product: { id: 'p1', sku: 'P1', type: ProductType.SIMPLE, name: 'p1', category: { name: 'Cat' } },
    }],
  }
}

function domainClient(
  orders: ReturnType<typeof domainOrder>[],
  credits: Array<{ orderId: string; totalBase: string; totalsBasis: string }>,
  costByOrder: Record<string, string> = {},
): SalesFulfillmentAnalyticsClient {
  const costed = orders.filter((o) => costByOrder[o.id] !== undefined)
  const productRef = { sku: 'P1', name: 'p1', category: { name: 'Cat' } }
  return {
    product: { findMany: async () => [{ id: 'p1', type: 'SIMPLE', productComponents: [] }] },
    salesOrder: { findMany: async () => orders },
    salesOrderRefund: { findMany: async () => credits.map((c) => ({ orderId: c.orderId, totalBase: D(c.totalBase), totalForeign: D(c.totalBase), totalsBasis: c.totalsBasis })) },
    salesOrderRefundLine: {
      findMany: async () => credits.map((c, i) => ({ refundId: `R${i}`, productId: 'p1', lineKind: 'sale', totalBase: D(c.totalBase), salesOrderLine: { productId: 'p1' }, refund: { totalsBasis: c.totalsBasis, totalBase: D(c.totalBase) } })),
    },
    stockMovement: { findMany: async () => costed.map((o) => ({ id: `mv-${o.id}`, qty: D(1), referenceId: o.id, productId: 'p1', shipmentLine: { lineId: `l-${o.id}` } })) },
    cogsEntry: {
      findMany: async () => costed.map((o) => ({
        id: `cogs-${o.id}`, qty: D(1), totalCostBase: D(costByOrder[o.id]!),
        movement: { id: `mv-${o.id}`, referenceType: 'SalesOrder', referenceId: o.id, productId: 'p1', createdAt: new Date('2026-06-12T00:00:00.000Z'), product: productRef, shipmentLine: { line: { productId: 'p1', product: productRef } } },
      })),
    },
    shipment: { findMany: async () => [] },
    activityLog: { findMany: async () => [] },
  } as unknown as SalesFulfillmentAnalyticsClient
}

/** An order whose goods are `goods` with 1 of VAT on top: a VAT-inclusive credit on it cannot be converted from these figures. */
function vatOrder(goods: string, over: { id?: string; customerId?: string } = {}) {
  return domainOrder({ id: over.id ?? 'o1', customerId: over.customerId, totalBase: D(goods).add(1).toString(), taxBase: '1', lineBase: goods })
}

async function salesReport(totalBase: string, credit: [string, string] | null, currency = 'GBP') {
  const { getSalesAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  const client = domainClient([vatOrder(totalBase)], credit ? [{ orderId: 'o1', totalBase: credit[0], totalsBasis: credit[1] }] : [])
  const report = await getSalesAnalyticsReport({ ...WINDOW, groupBy: 'customer' }, { client, now: NOW, baseCurrency: async () => currency })
  const row = report.rows[0]!
  assert.deepEqual([row.netRevenue, row.netRevenueBound], [report.totals.netRevenue, report.totals.netRevenueBound], 'one order: row and total agree')
  return [report.totals.netRevenue, report.totals.netRevenueBound]
}

test('sales analytics: net revenue is rounded toward its mark, to the currency minor unit', async () => {
  // A GROSS credit on an order with VAT cannot be taken off this ex-VAT figure: positive is ≤, negative is ≥.
  assert.deepEqual(await salesReport('10.0004', ['0.0001', 'GROSS']), ['10.01', 'upper'])
  assert.deepEqual(await salesReport('10.0060', ['-0.001', 'GROSS']), ['10', 'lower'])
  assert.deepEqual(await salesReport('10.0050', null), ['10.01', 'exact'])
  assert.deepEqual(await salesReport('100.004', ['1', 'GROSS'], 'JPY'), ['101', 'upper'])
  assert.deepEqual(await salesReport('10.0004', ['1', 'GROSS'], 'KWD'), ['10.001', 'upper'])
  // Negative figures: NET credit 20.006 takes 10 to -10.006.
  const { getSalesAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  for (const [credit, extra, expected, bound] of [['20.004', '-0.001', '-10.01', 'lower'], ['20.006', '0.001', '-10', 'upper']] as const) {
    const client = domainClient([vatOrder('10')], [{ orderId: 'o1', totalBase: credit, totalsBasis: 'NET' }, { orderId: 'o1', totalBase: extra, totalsBasis: 'GROSS' }])
    const report = await getSalesAnalyticsReport({ ...WINDOW, groupBy: 'customer' }, { client, now: NOW })
    assert.deepEqual([report.totals.netRevenue, report.totals.netRevenueBound], [expected, bound])
  }
})

async function customerReport(orders: ReturnType<typeof domainOrder>[], credits: Parameters<typeof domainClient>[1], cost: Record<string, string>) {
  const { getCustomerAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  return getCustomerAnalyticsReport(WINDOW, { client: domainClient(orders, credits, cost), now: NOW })
}

test('customer mix: every marked money figure is rounded toward its mark, rows and totals', async () => {
  // Ex-VAT revenue 10.0044; a GROSS credit cannot be taken off it (≤).
  const gross = await customerReport(
    [domainOrder({ id: 'o1', totalBase: '12.0048', taxBase: '2.0004' })],
    [{ orderId: 'o1', totalBase: '1', totalsBasis: 'GROSS' }],
    { o1: '3' },
  )
  for (const figures of [gross.rows[0]!, gross.totals]) {
    assert.deepEqual(
      [figures.netRevenueExVatBase, figures.netRevenueExVatBaseBound, figures.grossProfitBase, figures.grossProfitBaseBound, figures.netRevenueBase, figures.netRevenueBaseBound],
      ['10.01', 'upper', '7.01', 'upper', '10.01', 'upper'],
    )
  }
  // A NET credit on an unpaid order comes off the revenue exactly; AR exposure, which includes VAT, is the bounded one.
  const net = await customerReport(
    [domainOrder({ id: 'o1', totalBase: '12.0048', taxBase: '2.0004', paidAt: null })],
    [{ orderId: 'o1', totalBase: '1', totalsBasis: 'NET' }],
    { o1: '3' },
  )
  for (const figures of [net.rows[0]!, net.totals]) {
    assert.deepEqual(
      [figures.netRevenueBase, figures.netRevenueBaseBound, figures.arExposureBase, figures.arExposureBaseBound, figures.netRevenueExVatBase, figures.netRevenueExVatBaseBound],
      ['9', 'exact', '12.01', 'upper', '9', 'exact'],
    )
  }
})

async function footerCell(report: unknown, key: string): Promise<string> {
  CUSTOMER_REPORT = report
  const { default: Page } = await import('@/app/(dashboard)/analytics/customers/page')
  const element = await Page({ searchParams: Promise.resolve({}) }) as { props: { columns: Array<{ key: string; footer?: unknown }> } }
  return String(element.props.columns.find((c) => c.key === key)!.footer)
}

test('customer mix: the ex-VAT net revenue footer carries the mark of the orders it sums', async () => {
  const bounded = await customerReport([vatOrder('100')], [{ orderId: 'o1', totalBase: '1', totalsBasis: 'GROSS' }], { o1: '3' })
  assert.equal(await footerCell(bounded, 'netRevenueExVat'), 'at most 100')

  // The footer sums costed customers only. c2 is not costed, so its unplaced credit is not in the sum.
  const excluded = await customerReport(
    [vatOrder('100', { customerId: 'c1' }), vatOrder('50', { id: 'o2', customerId: 'c2' })],
    [{ orderId: 'o2', totalBase: '1', totalsBasis: 'GROSS' }],
    { o1: '3' },
  )
  assert.equal(excluded.totals.netRevenueExVatBase, '100')
  assert.equal(excluded.totals.netRevenueExVatBaseBound, 'exact')
  assert.equal(await footerCell(excluded, 'netRevenueExVat'), '100')
})

test('customer mix: a credit on an uncosted customer does not mark or round the profit total', async () => {
  // c2 is not costed, so neither its profit nor its negative credit is in the total: 10.006 - 3 is exact.
  const report = await customerReport(
    [vatOrder('10.006', { customerId: 'c1' }), vatOrder('50', { id: 'o2', customerId: 'c2' })],
    [{ orderId: 'o2', totalBase: '-1', totalsBasis: 'GROSS' }],
    { o1: '3' },
  )
  assert.deepEqual([report.totals.grossProfitBase, report.totals.grossProfitBaseBound], ['7.01', 'exact'])
})

test('gross margin: revenue, profit and a marked margin % are rounded toward their marks', async () => {
  const { getMarginAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  const report = async (lineBase: string, credit: string) => getMarginAnalyticsReport(WINDOW, {
    client: domainClient([vatOrder(lineBase)], [{ orderId: 'o1', totalBase: credit, totalsBasis: 'GROSS' }], { o1: '3' }),
    now: NOW,
  })
  const upper = await report('10.0004', '1')
  for (const figures of [upper.rows[0]!, upper.totals]) {
    // 7.0004 / 10.0004 = 70.0011...% — nearest would print 70 under a ≤.
    assert.deepEqual(
      [figures.revenueBase, figures.grossProfitBase, figures.marginPct, figures.marginPctBound],
      ['10.01', '7.01', '70.01', 'upper'],
    )
  }
  const lower = await report('10.0060', '-1')
  for (const figures of [lower.rows[0]!, lower.totals]) {
    // The margin of a negative credit has no direction (`?`), so it stays at nearest: 7.006 / 10.006.
    assert.deepEqual(
      [figures.revenueBase, figures.revenueBaseBound, figures.grossProfitBase, figures.marginPct, figures.marginPctBound],
      ['10', 'lower', '7', '70.02', 'indeterminate'],
    )
  }
})

// ---------------------------------------------------------------------------
// Sales Statistics, aging and the dashboard
// ---------------------------------------------------------------------------

function actionOrder(lineBase: number, cogsBase: number, credits: Array<[number, string]>, vat = 1) {
  return {
    id: 'A', externalOrderNumber: null, orderNumber: 'A', customerId: 'c1', customerName: 'Acme', salesRep: null, status: 'COMPLETED',
    createdAt: new Date(), totalBase: Number((lineBase + vat).toFixed(6)), subtotalBase: lineBase, taxBase: vat, shippingBase: 0, discountAmount: 0, fxRateToBase: 1,
    pricesIncludeVat: false, taxRatePercent: 0.2, shoppingLinks: [], shipFromWarehouse: null, payments: [], paidAt: null,
    lines: [{ productId: 'p1', sku: 'SKU-1', description: 'Widget', qty: 1, totalBase: lineBase, discountAmount: 0, cogsBase, taxRate: { rate: 0.2 } }],
    refunds: credits.map(([totalBase, totalsBasis]) => ({ totalsBasis, totalBase, lines: [{ productId: 'p1', qty: 0, totalBase }] })),
  }
}

async function salesStats() {
  const { getProductSalesStats } = await import('@/app/actions/sales-stats')
  return getProductSalesStats()
}

test('sales statistics: rows and summary are rounded toward their marks', async () => {
  const read = async () => {
    const { rows, summary } = await salesStats()
    const row = rows[0]!
    return {
      row: [row.netRevenue, row.grossProfit, row.avgOrderValue, row.marginPct],
      summary: [summary.totalNetRevenue, summary.totalGrossProfit, summary.avgOrderValue, summary.avgMarginPct],
      bounds: [row.netRevenueBound, row.marginPctBound, summary.netRevenueBound, summary.avgMarginPctBound],
    }
  }
  ACTION_ORDERS = [actionOrder(10.006, 3, [[-0.001, 'GROSS']])]
  assert.deepEqual(await read(), { row: [10, 7, 10, 70], summary: [10, 7, 10, 70], bounds: ['lower', 'indeterminate', 'lower', 'indeterminate'] })
  // 7.004 / 10.004 = 70.012%: the ≤ margin goes up to 70.1 at its one decimal.
  ACTION_ORDERS = [actionOrder(10.004, 3, [[1, 'GROSS']])]
  assert.deepEqual(await read(), { row: [10.01, 7.01, 10.01, 70.1], summary: [10.01, 7.01, 10.01, 70.1], bounds: ['upper', 'upper', 'upper', 'upper'] })
  ACTION_ORDERS = [actionOrder(10.006, 3, [])]
  assert.deepEqual(await read(), { row: [10.01, 7.01, 10.01, 70], summary: [10.01, 7.01, 10.01, 70], bounds: ['exact', 'exact', 'exact', 'exact'] })
})

test('sales statistics: an upper-bounded balance is rounded up in Invoices and Aging; overdue buckets print the same figure', async () => {
  const { receivableBalance } = await import('@/lib/domain/sales/receivable-balance')
  const bounded = receivableBalance(actionOrder(10.004, 0, [[1, 'UNKNOWN']], 0), new Date())
  assert.deepEqual([bounded.bound, bounded.balance, bounded.markedBalance], ['upper', 10, 10.01])

  ACTION_ORDERS = [actionOrder(10.004, 0, [[1, 'UNKNOWN']], 0)]
  const { getCustomerAging, getInvoiceStats } = await import('@/app/actions/sales-stats')
  const aging = (await getCustomerAging())[0]!
  assert.deepEqual([aging.dueAmount, aging.dueBound, aging.overdue0_30], [10.01, 'upper', 10.01])
  const invoice = (await getInvoiceStats())[0]!
  assert.deepEqual([invoice.balance, invoice.balanceBound], [10.01, 'upper'])
})

async function dashboard() {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  return getDashboardData('today', 'previous_period')
}

test('dashboard: cards, charts and best sellers are rounded toward their marks', async () => {
  const read = async () => {
    const { kpi, chartData, topProducts } = await dashboard()
    const point = chartData.find((p) => p.netSales !== 0)!
    const top = topProducts[0]!
    return [kpi.netSalesCurrent, kpi.profitCurrent, kpi.avgOrderValue, kpi.marginCurrent, point.netSales, point.marginPct, top.netRevenue, top.marginPct]
  }
  ACTION_ORDERS = [actionOrder(10.006, 3, [[-0.001, 'GROSS']])]
  assert.deepEqual(await read(), [10, 7, 10, 70, 10, 70, 10, 70])
  ACTION_ORDERS = [actionOrder(10.004, 3, [[1, 'GROSS']])]
  assert.deepEqual(await read(), [10.01, 7.01, 10.01, 70.1, 10.01, 70.1, 10.01, 70.1])
  ACTION_ORDERS = [actionOrder(10.006, 3, [])]
  assert.deepEqual(await read(), [10.01, 7.01, 10.01, 70, 10.01, 70, 10.01, 70])
})

test('dashboard: the comparison period is rounded toward its own marks', async () => {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  ACTION_ORDERS = [{ ...actionOrder(10.004, 3, [[1, 'GROSS']]), createdAt: yesterday }]
  const { kpi, chartData } = await dashboard()
  const point = chartData.find((p) => p.compNetSales !== 0)!
  assert.deepEqual([kpi.netSalesComparison, kpi.marginComparison, point.compNetSales, point.compMarginPct], [10.01, 70.1, 10.01, 70.1])
})

test('dashboard: the shortened cards round toward their marks on screen', async () => {
  ACTION_ORDERS = [actionOrder(12_345, 1_000, [[1, 'GROSS']])]
  const data = await dashboard()
  const { DashboardClient } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const html = mountClientComponent(DashboardClient as unknown as (props: unknown) => unknown, {
    kpi: { ...data.kpi, netSalesComparison: 12_345, netSalesBoundComparison: 'upper' }, chartData: data.chartData, topProducts: data.topProducts,
    recentOrders: [], incomingPOs: [], periodLabel: 'Today', compLabel: 'Yesterday', initialPeriod: 'today', initialCompare: 'previous_period', costFiguresVisible: true,
  }).render().html
  assert.match(html, />£12\.4K ≤<\/p>/, 'net sales and comparison')
  assert.equal(html.match(/>£12\.4K ≤<\/p>/g)?.length, 2)
  assert.match(html, /Profit: £11\.4K ≤/)
})
