import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

// Customer Mix: no internal grouping key, and totals that add up to the figures on the rows.
// One customer with an account (shipped and costed) and one guest (nothing shipped, so no cost).

const D = (value: string) => new Prisma.Decimal(value)
const order = (id: string, customerId: string | null, name: string, total: string) => ({
  id, customerId, customerFirstName: null, customerLastName: null, customerEmail: customerId ? null : 'guest@example.com',
  customer: { firstName: name, lastName: null, company: null }, customerName: name,
  createdAt: new Date('2026-06-10T00:00:00.000Z'), paidAt: new Date('2026-06-11T00:00:00.000Z'), status: 'COMPLETED',
  currency: 'GBP', fxRateToBase: D('1'), totalForeign: D(total), totalBase: D(total), taxBase: D('0'), shippingBase: D('0'),
  discountAmount: D('0'), totalsBasis: 'NET',
  lines: [{ id: `line-${id}`, productId: 'product-1', qty: D('1'), totalBase: D(total), taxBase: D('0'), product: { id: 'product-1', sku: 'P', name: 'P', type: 'SIMPLE', category: null } }],
})
const ORDERS = [order('a', 'cust-1', 'Acme', '200'), order('b', null, 'Guest', '100')]

function client(costed: boolean): SalesFulfillmentAnalyticsClient {
  const empty = { findMany: async () => [] }
  return {
    salesOrder: { findMany: async () => ORDERS },
    stockMovement: { findMany: async () => (costed ? [{ id: 'mv-a', type: 'SALE_DISPATCH', referenceType: 'SalesOrder', referenceId: 'a', productId: 'product-1', qty: D('1'), note: null, createdAt: new Date('2026-06-12T00:00:00.000Z'), salesOrderLineId: 'line-a', shipmentLineId: null }] : []) },
    cogsEntry: { findMany: async () => (costed ? [{ qty: D('1'), totalCostBase: D('30'), movement: { id: 'mv-a', referenceId: 'a' } }] : []) },
    salesOrderRefund: empty, salesOrderRefundLine: empty, shipment: empty, activityLog: empty,
    product: { findMany: async () => [{ id: 'product-1', type: 'SIMPLE', productComponents: [] }] },
  } as unknown as SalesFulfillmentAnalyticsClient
}

const WINDOW = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }
const run = async (costed: boolean) => {
  const { getCustomerAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  return getCustomerAnalyticsReport(WINDOW, { client: client(costed), now: () => new Date('2026-06-30T00:00:00.000Z'), baseCurrency: async () => 'GBP' })
}

mock.module('@/lib/auth/server', { namedExports: { requireRole: async () => ({}), requireApiAuth: async () => ({}) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({ code: 'GBP', symbol: '£' }) } })

test('the costed-order totals add up to the rows that show a figure', async () => {
  const report = await run(true)
  assert.equal(report.rows.length, 2)
  for (const key of ['netRevenueExVatBase', 'grossProfitBase'] as const) {
    const shown = report.rows.map((row) => row[key]).filter((value) => value !== null)
    assert.equal(shown.length, 1, 'the guest with no cost has no figure')
    assert.equal(report.totals[key], String(shown.reduce((sum, value) => sum + Number(value), 0)))
  }
})

test('with no customer costed the totals read Withheld, never 0', async () => {
  const report = await run(false)
  assert.deepEqual(report.rows.map((row) => [row.netRevenueExVatBase, row.grossProfitBase]), [[null, null], [null, null]])
  assert.equal(report.totals.netRevenueExVatBase, 'Withheld')
  assert.equal(report.totals.grossProfitBase, 'Withheld')
})

test('no grouping key on the screen or in the CSV', async () => {
  const report = await run(true)
  assert.equal(report.rows.some((row) => 'groupToken' in row), false)

  const { SALES_ANALYTICS_EXPORTS } = await import('@/app/api/export/sales-analytics/route')
  assert.equal(SALES_ANALYTICS_EXPORTS.customers.columns.some((column) => /token|group/i.test(column)), false)

  const utils = await import('@/app/(dashboard)/analytics/_components/sales-analytics-page-utils')
  mock.module('@/app/(dashboard)/analytics/_components/sales-analytics-page-utils', { namedExports: { ...utils, loadCustomerAnalyticsReportForPage: async () => report } })
  const { default: Page } = await import('@/app/(dashboard)/analytics/customers/page')
  const element = await Page({ searchParams: Promise.resolve({}) }) as unknown as { props: { columns: Array<{ key: string; label: string; render: (row: unknown) => unknown }>; rows: unknown[] } }
  assert.equal(element.props.columns.some((column) => /token|group/i.test(`${column.key} ${column.label}`)), false)
  const exVat = element.props.columns.find((column) => column.key === 'netRevenueExVat')!
  assert.deepEqual(element.props.rows.map((row) => exVat.render(row)), ['200', 'Withheld'])
})
