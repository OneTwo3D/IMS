import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { mountClientComponent, type Control } from './fixtures/render-client-component'

/** Changing the dashboard's period and comparison: an older answer must not overwrite a newer choice, and a refused choice must not stick. */

type Pending = { args: unknown[]; resolve: (orders: number) => void; reject: (error: Error) => void }
let pending: Pending[] = []

const kpi = (orders: number) => ({
  ordersCurrent: orders, ordersComparison: 0, grossSalesCurrent: 0, grossSalesComparison: 0, netSalesCurrent: 0, netSalesComparison: 0,
  netSalesBoundCurrent: 'exact', netSalesBoundComparison: 'exact', discountsCurrent: 0, refundsCurrent: 0, refundBasisCompleteCurrent: true,
  refundBasisCompleteComparison: true, avgOrderValue: 0, cogsCurrent: 0, cogsComparison: 0, profitCurrent: 0, profitBoundCurrent: 'exact',
  marginCurrent: 0, marginComparison: 0, marginBoundCurrent: 'exact', marginBoundComparison: 'exact', profitExcludedOrdersCurrent: 0,
  profitExcludedOrdersComparison: 0, profitExcludedNetSalesCurrent: 0, profitExcludedNetSalesBoundCurrent: 'exact', shippingCurrent: 0,
  refundsGrossBasisCurrent: 0, refundsUnknownBasisCurrent: 0, totalProducts: 0, activeProducts: 0, inventoryValue: 0, openPurchaseOrders: 0,
  openPOValue: 0, pendingSalesOrders: 0, pendingSalesValue: 0, lowStockCount: 0, outOfStockCount: 0,
})

mock.module('@/app/actions/dashboard', {
  namedExports: {
    getDashboardData: (...args: unknown[]) => new Promise((resolve, reject) => {
      pending.push({
        args,
        resolve: (orders) => resolve({ kpi: kpi(orders), chartData: [], topProducts: [], periodLabel: 'P', compLabel: 'C' }),
        reject,
      })
    }),
  },
})
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', {
  namedExports: { useFormatDateTime: () => () => '1 Jan 2026', useTimeZone: () => 'UTC' },
})

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function mount() {
  pending = []
  const { DashboardClient } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const mounted = mountClientComponent(DashboardClient as unknown as (props: unknown) => unknown, {
    kpi: kpi(1), chartData: [], topProducts: [], recentOrders: [], incomingPOs: [], periodLabel: 'P', compLabel: 'C',
    initialPeriod: 'this_month', initialCompare: 'previous_period',
  })
  const controls = () => mounted.render().controls
  const periodSelect = () => controls().find((c) => c.label.includes('This Week'))!
  const compareSelect = () => controls().find((c) => c.label.includes('vs Previous Year'))!
  const choose = (control: Control, value: string) => control.onChange!({ target: { value } })
  const html = () => mounted.render().html
  const dates = (from: string, to: string) => {
    const inputs = () => controls().filter((c) => c.onChange && c.label === '')
    choose(inputs()[0], from)
    choose(inputs()[1], to)
  }
  const apply = () => controls().find((c) => c.label === 'Apply')!.onClick!()
  return { html, choose, periodSelect, compareSelect, dates, apply }
}

const shownOrders = (html: string) => Number(/(\d+) orders/.exec(html)![1])
const shownCompare = (html: string) => /<option value="(previous_[a-z]+)" selected="">/.exec(html)![1]

test('a slower earlier answer does not replace the figures of a newer selection', async () => {
  const view = await mount()
  view.choose(view.periodSelect(), 'this_year')
  view.choose(view.periodSelect(), 'last_7d')
  pending[1].resolve(7)
  await settle()
  pending[0].resolve(365)
  await settle()
  assert.equal(shownOrders(view.html()), 7)
})

test('a slower earlier failure does not put a message over a newer selection', async (t) => {
  t.mock.method(console, 'error', () => {})
  const view = await mount()
  view.choose(view.periodSelect(), 'this_year')
  view.choose(view.periodSelect(), 'last_7d')
  pending[1].resolve(7)
  await settle()
  pending[0].reject(new Error('boom'))
  await settle()
  assert.doesNotMatch(view.html(), /role="alert"/)
})

test('an answer that arrives after Custom Range was chosen is ignored', async () => {
  const view = await mount()
  view.choose(view.periodSelect(), 'this_year')
  view.choose(view.periodSelect(), 'custom')
  pending[0].resolve(365)
  await settle()
  assert.equal(shownOrders(view.html()), 1)
})

test('a successful load clears the message', async (t) => {
  t.mock.method(console, 'error', () => {})
  const view = await mount()
  view.choose(view.periodSelect(), 'this_year')
  pending[0].reject(new Error('boom'))
  await settle()
  assert.match(view.html(), /role="alert"/)
  view.choose(view.periodSelect(), 'last_7d')
  pending[1].resolve(7)
  await settle()
  assert.doesNotMatch(view.html(), /role="alert"/)
})

test('a comparison refused by validation leaves the selector on the comparison the figures use', async () => {
  const view = await mount()
  view.choose(view.periodSelect(), 'custom')
  view.dates('2026-02-01', '2026-01-01')
  view.choose(view.compareSelect(), 'previous_year')
  await settle()
  assert.equal(pending.length, 0, 'nothing was asked')
  assert.match(view.html(), /on or before the end date/)
  assert.equal(shownCompare(view.html()), 'previous_period')
})

test('an accepted comparison stays selected, and is what a later refusal returns to', async () => {
  const view = await mount()
  view.choose(view.compareSelect(), 'previous_year')
  pending[0].resolve(2)
  await settle()
  assert.equal(shownCompare(view.html()), 'previous_year')
  view.choose(view.periodSelect(), 'custom')
  view.dates('2026-02-01', '2026-01-01')
  view.choose(view.compareSelect(), 'previous_fy')
  assert.equal(shownCompare(view.html()), 'previous_year')
})

test('a load that fails returns the selector to the comparison the figures use', async (t) => {
  t.mock.method(console, 'error', () => {})
  const view = await mount()
  view.choose(view.compareSelect(), 'previous_year')
  pending[0].reject(new Error('boom'))
  await settle()
  assert.equal(shownCompare(view.html()), 'previous_period')
})

test('before the first order the start-here checklist replaces the period figures and charts', async () => {
  const { DashboardClient } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const render = (startHere: unknown) => mountClientComponent(DashboardClient as unknown as (props: unknown) => unknown, {
    kpi: kpi(0), chartData: [], topProducts: [], recentOrders: [], incomingPOs: [], periodLabel: 'P', compLabel: 'C',
    initialPeriod: 'this_month', initialCompare: 'previous_period', startHere,
  }).render().html
  const fresh = render([{ key: 'supplier', label: 'Add a supplier', detail: 'd', done: false }])
  assert.match(fresh, /Start here/)
  assert.doesNotMatch(fresh, /Recent Orders|Best Sellers|Incoming POs|This Week/)
  const trading = render(null)
  assert.doesNotMatch(trading, /Start here/)
  assert.match(trading, /Recent Orders/)
  assert.match(trading, /This Week/)
})
