import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { book, fakeDb, type FakeLine, type FakeOrder } from './unshipped-cost-fixture'

/** An order that has not shipped is costed at today's unit cost until it ships; then the booked cost takes over. */

let role = 'ADMIN'
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role } }) } })
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

const NOW = new Date()
const NOON = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const run = async () => (await import('@/app/actions/dashboard')).getDashboardData('today', 'previous_period')

const line = (id: string, productId: string | null, over: Partial<FakeLine> = {}): FakeLine => ({ id, productId, qty: 2, totalBase: 100, cogsBase: null, ...over })
const order = (id: string, lines: FakeLine[], over: Partial<FakeOrder> = {}): FakeOrder => ({ id, createdAt: NOON, lines, ...over })

test.beforeEach(() => {
  role = 'ADMIN'
  book.orders = []
  book.products = { a: {}, b: {}, part1: {}, part2: {}, kit: { type: 'KIT', components: [{ id: 'part1', qty: 2 }, { id: 'part2', qty: 1 }] }, service: { type: 'NON_INVENTORY' } }
  book.layers = [{ productId: 'a', remainingQty: 10, unitCostBase: 20 }]
})

test('unshipped: estimated at the current unit cost, not 100% margin', async () => {
  book.orders = [order('o1', [line('l1', 'a')])]
  const { kpi, chartData, topProducts } = await run()
  assert.equal(kpi.cogsCurrent, 40)
  assert.equal(kpi.profitCurrent, 60)
  assert.equal(kpi.marginCurrent, 60)
  assert.equal(kpi.estimatedCostOrdersCurrent, 1)
  assert.equal(kpi.unknownCostOrdersCurrent, 0)
  assert.equal(kpi.marginBoundCurrent, 'exact', 'an estimate carries no bound')
  assert.equal(chartData.find((p) => p.netSales > 0)!.estimated, true)
  assert.equal(topProducts[0]!.marginPct, 60)
})

test('the same order after despatch uses the booked cost and drops the note', async () => {
  book.orders = [order('o1', [line('l1', 'a', { cogsBase: 42, shipped: [{ productId: 'a', qty: 2 }] })])]
  const { kpi, chartData } = await run()
  assert.equal(kpi.cogsCurrent, 42)
  assert.equal(kpi.estimatedCostOrdersCurrent, 0)
  assert.equal(chartData.find((p) => p.netSales > 0)!.estimated, false)
})

test('partly shipped: booked cost for the unit sent plus an estimate for the unit still to send', async () => {
  book.orders = [order('o1', [line('l1', 'a', { cogsBase: 21, shipped: [{ productId: 'a', qty: 1 }] })])]
  const { kpi } = await run()
  assert.equal(kpi.cogsCurrent, 41)
  assert.equal(kpi.estimatedCostOrdersCurrent, 1)
})

test('a unit refunded before shipping is not estimated', async () => {
  book.orders = [order('o1', [line('l1', 'a')], { refunds: [{ lineId: 'l1', productId: 'a', qty: 1, totalBase: 50 }], refundStatus: 'PARTIAL' })]
  const { kpi, topProducts } = await run()
  assert.equal(kpi.cogsCurrent, 20)
  assert.equal(kpi.profitCurrent, 30)
  assert.equal(topProducts[0]!.marginPct, 60)
})

test('a kit is the sum of its components; a service line costs nothing', async () => {
  book.layers = [{ productId: 'part1', remainingQty: 10, unitCostBase: 3 }, { productId: 'part2', remainingQty: 10, unitCostBase: 4 }]
  book.orders = [order('o1', [line('l1', 'kit'), line('l2', 'service', { totalBase: 10 }), line('l3', null, { totalBase: 5 })])]
  const { kpi } = await run()
  assert.equal(kpi.cogsCurrent, 20, '2 kits x (2 x 3 + 1 x 4)')
  assert.equal(kpi.estimatedCostOrdersCurrent, 1)
})

test('no stock held: the latest cost layer is used', async () => {
  book.layers = [{ productId: 'a', remainingQty: 0, unitCostBase: 7, receivedAt: 1 }, { productId: 'a', remainingQty: 0, unitCostBase: 9, receivedAt: 2 }]
  book.orders = [order('o1', [line('l1', 'a')])]
  assert.equal((await run()).kpi.cogsCurrent, 18)
})

for (const [name, layers] of [['no cost history', []], ['only a zero-cost layer', [{ productId: 'b', remainingQty: 5, unitCostBase: 0 }]]] as const) {
  test(`${name}: the whole order is left out of COGS, profit and margin, and counted`, async () => {
    book.layers = [{ productId: 'a', remainingQty: 10, unitCostBase: 20 }, ...layers]
    book.orders = [order('o1', [line('l1', 'a')]), order('o2', [line('l2', 'a'), line('l3', 'b')])]
    const { kpi, topProducts } = await run()
    assert.equal(kpi.ordersCurrent, 2)
    assert.equal(kpi.netSalesCurrent, 300, 'sales keep it')
    assert.equal(kpi.cogsCurrent, 40)
    assert.equal(kpi.profitCurrent, 60)
    assert.equal(kpi.marginCurrent, 60)
    assert.equal(kpi.unknownCostOrdersCurrent, 1)
    assert.equal(kpi.estimatedCostOrdersCurrent, 1)
    assert.equal(kpi.profitExcludedOrdersCurrent, 0, 'it is not a historical order')
    assert.equal(kpi.profitExcludedNetSalesCurrent, 200)
    assert.equal(topProducts.find((p) => p.productId === 'a')!.qtySold, 4)
    assert.equal(topProducts.find((p) => p.productId === 'a')!.marginPct, 60)
    const { cashBridgeRows } = await import('@/app/(dashboard)/dashboard/dashboard-client')
    const bars = new Map(cashBridgeRows(kpi).map((bar) => [bar.name, bar.value]))
    assert.equal(bars.get('Net Sales')! + bars.get('Excluded (no cost recorded)')! + bars.get('COGS')!, bars.get('Margin'))
  })
}

test('mixed period: tiles, chart buckets and best sellers add up to the same totals', async () => {
  book.layers.push({ productId: 'b', remainingQty: 4, unitCostBase: 10 })
  book.orders = [
    order('shipped', [line('l1', 'a', { cogsBase: 42, shipped: [{ productId: 'a', qty: 2 }] })], { createdAt: new Date(NOON.getTime() - 3_600_000) }),
    order('open', [line('l2', 'b')]),
    order('unknown', [line('l3', 'part1')]),
    order('historical', [line('l4', 'a')], { outsideImsFulfilmentAt: new Date('2026-12-01T10:00:00Z') }),
  ]
  const { kpi, chartData, topProducts } = await run()
  assert.equal(kpi.cogsCurrent, 62)
  assert.equal(kpi.profitCurrent, 138)
  assert.equal(kpi.profitExcludedOrdersCurrent, 1, 'historical orders are counted as before')
  assert.equal(kpi.estimatedCostOrdersCurrent, 1)
  assert.equal(kpi.unknownCostOrdersCurrent, 1)
  assert.equal(chartData.reduce((s, p) => s + p.cogs, 0), 62)
  assert.equal(chartData.reduce((s, p) => s + p.netSales, 0), 400)
  const margins = new Map(topProducts.map((p) => [p.productId, p.marginPct]))
  assert.equal(margins.get('a'), 58)
  assert.equal(margins.get('b'), 80)
  assert.equal(margins.get('part1'), 0)
})

test('a foreign currency order is estimated in base currency', async () => {
  book.orders = [order('o1', [line('l1', 'a', { totalBase: 80 })], { currency: { fxRateToBase: 0.8, totalForeign: 100 } })]
  const { kpi } = await run()
  assert.equal(kpi.cogsCurrent, 40)
  assert.equal(kpi.marginCurrent, 50)
})

test('a role without cost permission gets no estimate, count or flag', async () => {
  role = 'READONLY'
  book.orders = [order('o1', [line('l1', 'a')]), order('o2', [line('l2', 'b')])]
  const { kpi, chartData } = await run()
  assert.equal(kpi.cogsCurrent, 0)
  assert.equal(kpi.estimatedCostOrdersCurrent, 0)
  assert.equal(kpi.unknownCostOrdersCurrent, 0)
  assert.equal(chartData.some((p) => p.estimated || p.compEstimated), false)
})

test('the note and the chart tooltip say what is estimated and what is left out', async () => {
  const { estimatedCostNote } = await import('@/lib/analytics/unshipped-cost-note')
  assert.equal(estimatedCostNote(29, 3), 'Includes estimated cost for 29 orders not shipped yet. 3 orders left out: no cost known.')
  assert.equal(estimatedCostNote(1, 0), 'Includes estimated cost for 1 order not shipped yet.')
  assert.equal(estimatedCostNote(0, 1), '1 order left out: no cost known.')
  assert.equal(estimatedCostNote(0, 0), null)
  const { marginChartTooltip } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const point = { marginPctBound: 'exact', compMarginPctBound: 'exact', estimated: true, compEstimated: false } as never
  assert.equal(marginChartTooltip(60, 'marginPct', point, 'Now', 'Then')[0], '60.0% (estimated)')
  assert.equal(marginChartTooltip(60, 'compMarginPct', point, 'Now', 'Then')[0], '60.0%')
})
