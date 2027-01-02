import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { Prisma } from '@/app/generated/prisma/client'
import { mountClientComponent } from '@/tests/fixtures/render-client-component'

/**
 * Receivable and turnover figures printed with `≤` are rounded UP, and the mark on a figure comes from
 * exactly the rows it sums. Every input has a fraction of a penny, so nearest and upward rounding disagree.
 * A credit of unproven basis makes an order `upper` (≤) when positive and `indeterminate` (≈) otherwise.
 */

const THIS_YEAR = new Date().getFullYear()

let ORDERS: unknown[] = []
let CUSTOMER: unknown = null

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    requireRole: async () => ({}),
    requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
  },
})
mock.module('@/lib/base-currency', { namedExports: { DEFAULT_BASE_CURRENCY: 'GBP', getBaseCurrencyCode: async () => 'GBP', getBaseCurrencyDisplay: async () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) } })
mock.module('@/lib/security/finance-analytics-page-access', { namedExports: { requireFinanceAnalyticsAccess: async () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityPersisted: async () => true } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: { findMany: async () => ORDERS },
      purchaseInvoice: { findMany: async () => [] },
      customer: { findMany: async () => [CUSTOMER], findUnique: async () => CUSTOMER },
    },
  },
})
mock.module('next/navigation', { namedExports: { useRouter: () => ({ push() {}, replace() {}, refresh() {} }) } })
mock.module('next/link', {
  defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children),
})
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', { namedExports: { useFormatDateTime: () => (iso: string) => iso, useTimeZone: () => 'UTC' } })

const D = (value: string) => new Prisma.Decimal(value)

/** `credit` is an unproven-basis credit note: not subtracted, only marks the figure. */
function order(id: string, totalBase: string, credit: string | null, extra: Record<string, unknown> = {}) {
  return {
    id, orderNumber: id, externalOrderNumber: null, status: 'SHIPPED', invoiceNumber: `INV-${id}`, accountingInvoiceId: `x-${id}`, shoppingLinks: [],
    customerId: 'c1', customerName: 'Buyer', customerEmail: null, salesRep: null, shipFromWarehouse: null,
    createdAt: new Date('2026-05-01T00:00:00.000Z'), invoicedAt: new Date('2026-05-01T00:00:00.000Z'), paymentDueAt: new Date('2026-07-30T00:00:00.000Z'),
    paidAt: null, paidEvents: [], paymentRemovals: [], paymentRemovedForeign: null,
    currency: 'GBP', totalBase: D(totalBase), totalForeign: D(totalBase), taxBase: D('0'), payments: [],
    refunds: credit === null ? [] : [{ totalBase: D(credit), totalsBasis: null, lines: [], refundedAt: new Date('2026-05-02T00:00:00.000Z') }],
    ...extra,
  }
}

const DEPS = { now: () => new Date('2026-06-30T00:00:00.000Z') }
/** Due dates against the 30 June cutoff: not yet due, and 1-30 days overdue. */
const OVERDUE = { paymentDueAt: new Date('2026-06-20T00:00:00.000Z') }

async function arReport() {
  const { getArAgingReport } = await import('@/lib/domain/finance/finance-period-analytics')
  return getArAgingReport({}, { deps: DEPS })
}

test('AR aging: each bucket, the balance and the total are marked and rounded up from the orders they sum', async () => {
  ORDERS = [
    order('a', '10.0044', '1'), // current, upper
    order('b', '10.0044', '1'), // current, upper
    order('c', '20.0044', null, OVERDUE), // 1-30, exact
    order('d', '30.0044', null, { customerId: 'c2', customerName: 'Exact only' }),
  ]
  const report = await arReport()
  const [exactRow, row] = [report.rows.find((r) => r.partyName === 'Exact only')!, report.rows.find((r) => r.partyName === 'Buyer')!]
  // 20.0088 rounds up once to 20.01. The overdue bucket sums only the exact order: unmarked, nearest.
  assert.deepEqual([row.current, row.currentBound, row.bucket1, row.bucket1Bound, row.bucket2, row.bucket2Bound], ['20.01', 'upper', '20', 'exact', '0', 'exact'])
  assert.deepEqual([row.outstandingBase, row.outstandingBound], ['40.02', 'upper']) // 40.0132 up; the nearest sum is 40
  assert.deepEqual([exactRow.outstandingBase, exactRow.outstandingBound], ['30', 'exact'])
  assert.deepEqual([report.totals.outstandingBase, report.totals.outstandingBound], ['70.02', 'upper']) // 70.0176 up
})

test('AR aging: an indeterminate order marks ≈ only the figures that include it', async () => {
  ORDERS = [
    order('a', '10.0044', '0'), // current, indeterminate
    order('b', '20.0044', '1', OVERDUE), // 1-30, upper
  ]
  const row = (await arReport()).rows[0]!
  assert.deepEqual([row.current, row.currentBound, row.bucket1, row.bucket1Bound], ['10', 'indeterminate', '20.01', 'upper'])
  assert.deepEqual([row.outstandingBase, row.outstandingBound], ['30', 'indeterminate'])

  // Nets to zero only because the credit could not be placed: no aged amount, but what is owed is ≈.
  ORDERS = [order('z', '10', '0', { paidAt: new Date('2026-05-03T00:00:00.000Z') })]
  const uncertain = await arReport()
  const zero = uncertain.rows[0]!
  assert.deepEqual([zero.outstandingBase, zero.outstandingBound, zero.current, zero.currentBound], ['0', 'indeterminate', '0', 'exact'])
  assert.equal(uncertain.totals.outstandingBound, 'indeterminate')
})

test('AR aging: an upper sum is rounded up to the base currency minor unit', async () => {
  const { getArAgingReport } = await import('@/lib/domain/finance/finance-period-analytics')
  ORDERS = [order('a', '100.0044', '1')]
  for (const [currency, expected] of [['JPY', '101'], ['KWD', '100.005'], ['GBP', '100.01']] as const) {
    const report = await getArAgingReport({}, { deps: { ...DEPS, baseCurrency: async () => currency } })
    assert.deepEqual([report.rows[0]!.outstandingBase, report.totals.outstandingBase], [expected, expected], currency)
  }
})

type PageElement = { props: { columns: Array<{ key: string; render: (row: never) => unknown }>; summary: Array<{ label: string; value: string }>; rows: never[] } }

function cells(element: PageElement, keys: string[]): string[] {
  return keys.map((key) => String(element.props.columns.find((column) => column.key === key)!.render(element.props.rows[0]!)))
}

test('AR aging page and CSV print the marks', async () => {
  ORDERS = [order('a', '10.0044', '1')]
  const { default: Page } = await import('@/app/(dashboard)/analytics/ar-aging/page')
  const element = await Page({ searchParams: Promise.resolve({ dateTo: '2026-06-30' }) }) as unknown as PageElement
  assert.deepEqual(cells(element, ['current', 'bucket1', 'outstanding']), ['≤ 10.01', '0', '≤ 10.01'])
  assert.equal(element.props.summary.find((item) => item.label === 'Outstanding')!.value, '≤ 10.01')

  const { GET } = await import('@/app/api/export/finance-analytics/route')
  const [header, line] = (await (await GET(new NextRequest('http://localhost/api/export/finance-analytics?report=ar-aging&dateTo=2026-06-30'))).text()).split('\r\n')
  const csv = Object.fromEntries(header!.split(',').map((name, index) => [name, line!.split(',')[index]]))
  assert.deepEqual(
    [csv.current, csv.currentBound, csv['1-30 days'], csv['1-30 days bound'], csv.outstandingBase, csv.outstandingBound],
    ['10.01', 'upper', '0', 'exact', '10.01', 'upper'],
  )
})

test('currency summary: AR figures and totals under ≤ are rounded up from unrounded balances', async () => {
  const usd = (id: string, credit: string | null) => order(id, '10.0044', credit, { currency: 'USD', totalForeign: D('20.0088') })
  ORDERS = [usd('a', '1'), usd('b', '1'), order('c', '30.0044', null)]
  const { getCurrencySummaryReport } = await import('@/lib/domain/finance/finance-period-analytics')
  const report = await getCurrencySummaryReport({ dateFrom: '2026-05-01', dateTo: '2026-06-30' }, { deps: DEPS })
  const [gbp, dollars] = [report.rows.find((r) => r.currency === 'GBP')!, report.rows.find((r) => r.currency === 'USD')!]
  // 20.0088 base and 40.0176 foreign, each rounded up once.
  assert.deepEqual([dollars.arOutstandingBase, dollars.arOutstandingForeign, dollars.arOutstandingBound], ['20.01', '40.02', 'upper'])
  assert.deepEqual([gbp.arOutstandingBase, gbp.arOutstandingForeign, gbp.arOutstandingBound], ['30', '30', 'exact'])
  assert.deepEqual([report.totals.arOutstandingBase, report.totals.arOutstandingBound], ['50.02', 'upper']) // 50.0132

  const { default: Page } = await import('@/app/(dashboard)/analytics/currency-summary/page')
  const element = await Page({ searchParams: Promise.resolve({ dateFrom: '2026-05-01', dateTo: '2026-06-30' }) }) as unknown as PageElement
  assert.equal(element.props.summary.find((item) => item.label === 'AR base')!.value, '≤ 50.02')
})

function customer(salesOrders: unknown[]) {
  return {
    id: 'c1', firstName: 'Buyer', lastName: '', email: null, phone: null, company: null, taxNumber: null, billingAddress: null, shippingAddress: null,
    notes: null, active: true, createdAt: new Date('2025-01-01T00:00:00.000Z'), gdprAnonymisedAt: null, _count: { salesOrders: salesOrders.length }, salesOrders,
  }
}

const placed = (id: string, year: number, totalBase: string, credit: string | null) =>
  order(id, totalBase, credit, { createdAt: new Date(`${year}-06-15T00:00:00.000Z`), refundStatus: 'NONE', _count: { lines: 1 } })

test('contacts: lifetime, this year and each year are marked and rounded up from their own orders', async () => {
  const { getCustomers, getCustomerDetail } = await import('@/app/actions/customers')
  // Last year holds the upper orders; this year's order is exact.
  CUSTOMER = customer([placed('a', THIS_YEAR - 1, '10.0044', '1'), placed('b', THIS_YEAR - 1, '10.0044', '1'), placed('c', THIS_YEAR, '30.0044', null)])
  const [row] = await getCustomers()
  assert.deepEqual([row!.lifetimeValueBase, row!.lifetimeValueUpperBound], [50.02, true]) // 50.0132 up
  assert.deepEqual([row!.currentYearSalesBase, row!.currentYearSalesBound], [30, 'exact'])

  const detail = (await getCustomerDetail('c1'))!
  assert.equal(detail.totalTurnoverBase, 50.02)
  assert.deepEqual([detail.annualTurnoverBase[String(THIS_YEAR - 1)], detail.annualTurnoverBound[String(THIS_YEAR - 1)]], [20.01, 'upper'])
  assert.deepEqual([detail.annualTurnoverBase[String(THIS_YEAR)], detail.annualTurnoverBound[String(THIS_YEAR)]], [30, 'exact'])

  const { ContactsClient } = await import('@/app/(dashboard)/sales/contacts/contacts-client')
  const list = renderToStaticMarkup(React.createElement(ContactsClient, { initialCustomers: [row!] }))
  assert.ok(list.includes('≤ £50.02'), 'lifetime value is marked')
  assert.ok(list.includes('>£30.00<'), 'this year sums no bounded order, so it is unmarked')

  const { CustomerDetailClient } = await import('@/app/(dashboard)/sales/contacts/[id]/customer-detail-client')
  const card = renderToStaticMarkup(React.createElement(CustomerDetailClient, { customer: detail }))
  assert.ok(card.includes('≤ £50.02') && card.includes('≤ £20.01'))
  assert.ok(card.includes('>£30.00<'))
})

test('customer aging: an overdue bucket prints the same marked figure as the amount due', async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400000)
  const aged = (id: string, days: number, credit: string | null) => order(id, '10.0044', credit, { invoicedAt: daysAgo(days), createdAt: daysAgo(days) })
  ORDERS = [aged('u', 45, '1'), aged('i', 75, '0'), aged('e', 100, null)]
  const { getCustomerAging } = await import('@/app/actions/sales-stats')
  const rows = await getCustomerAging()
  assert.deepEqual(
    rows.map((r) => [r.dueAmount, r.dueBound, r.overdue31_60, r.overdue61_90, r.overdue91plus]),
    [[10.01, 'upper', 10.01, 0, 0], [10, 'indeterminate', 0, 10, 0], [10, 'exact', 0, 0, 10]],
  )

  const { SalesStatsClient } = await import('@/app/(dashboard)/analytics/sales-stats/sales-stats-client')
  const mounted = mountClientComponent(SalesStatsClient, {
    productStats: { rows: [], summary: EMPTY_SUMMARY }, shipments: [], details: [], invoices: [], refunds: [], aging: rows, savedViews: [],
  } as unknown as Parameters<typeof SalesStatsClient>[0])
  await mounted.click(mounted.render().controls.find((control) => control.label === 'Customer Aging'))
  const html = mounted.render().html
  const count = (text: string) => html.split(`>${text}<`).length - 1
  // Once under Due and once under its bucket.
  assert.equal(count('≤ £10.01'), 2)
  assert.equal(count('≈ £10.00'), 2)
  assert.equal(html.split('≤').length - 1, 2)
  assert.equal(html.split('≈').length - 1, 2)
})

const EMPTY_SUMMARY = {
  totalNetRevenue: 0, netRevenueBound: 'exact', totalCogs: 0, totalGrossProfit: 0, grossProfitBound: 'exact', avgMarginPct: 0, avgMarginPctBound: 'exact',
  avgOrderValue: 0, totalOrders: 0, totalQtySold: 0, totalRevenue: 0, totalRefunds: 0, refundsGrossBasis: 0, refundsUnknownBasis: 0, profitExcludedOrders: 0,
}
