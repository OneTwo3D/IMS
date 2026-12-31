import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Dashboard: COGS, profit and margin leave out historical orders; sales, order counts and best-seller
 * revenue keep them. Three orders today, each 100 ex-VAT:
 *   costed       cost 40, no outside-IMS marker
 *   historical   outside-IMS marker, no shipment, no cost  -> OUT of profit
 *   shipped late outside-IMS marker (created before the opening count) but despatched through IMS:
 *                shipped shipment + cost 30                -> stays IN
 */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })

const NOW = new Date()
const TODAY_NOON = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const MARKED = new Date('2026-12-01T10:00:00.000Z')

function order(id: string, over: { cogsBase: number | null; outsideImsFulfilmentAt: Date | null; shipments: unknown[]; productId?: string }) {
  const productId = over.productId ?? `prod-${id}`
  return {
    id, externalOrderNumber: null, customerName: 'Acme', status: 'COMPLETED', createdAt: TODAY_NOON,
    outsideImsFulfilmentAt: over.outsideImsFulfilmentAt, shipments: over.shipments,
    totalBase: 110, taxBase: 10, subtotalBase: 100, shippingBase: 0, discountAmount: 0, fxRateToBase: 1,
    pricesIncludeVat: false, taxRatePercent: 20, shoppingLinks: [],
    lines: [{ cogsBase: over.cogsBase, qty: 1, totalBase: 100, discountAmount: 0, productId, sku: `SKU-${id}`, description: `P ${id}`, taxRate: { rate: 0.2 } }],
    refunds: [] as unknown[],
  }
}

let ORDERS: ReturnType<typeof order>[] = []
let OWED: string[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: {
        findMany: async (args: { where?: { OR?: unknown; status?: { in?: string[] } } }) => (args.where?.OR ? ORDERS : []),
      },
      product: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
      salesOrderRefund: { findMany: async () => [] },
      costLayer: { findMany: async () => [] },
      shoppingSyncLog: { findMany: async () => OWED.map((entityId) => ({ entityId })) },
    },
  },
})

const run = async () => (await import('@/app/actions/dashboard')).getDashboardData('today', 'previous_period')

test.beforeEach(() => { OWED = [] })

test('dashboard: profit, COGS and margin leave out a historical order; sales and order counts keep it', async () => {
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
    order('late', { cogsBase: 30, outsideImsFulfilmentAt: MARKED, shipments: [{ id: 's2' }] }),
  ]
  const { kpi, topProducts } = await run()
  assert.equal(kpi.ordersCurrent, 3, 'orders keep the historical one')
  assert.equal(kpi.netSalesCurrent, 300, 'sales keep it')
  assert.equal(kpi.avgOrderValue, 100)
  assert.equal(kpi.cogsCurrent, 70)
  // Profit over the two costed orders: (200 - 70). Margin 130 / 200 = 65%. Without the exclusion it was 230 / 300 = 76.7%.
  assert.equal(kpi.profitCurrent, 130)
  assert.equal(kpi.marginCurrent, 65)
  assert.equal(kpi.profitExcludedOrdersCurrent, 1)
  assert.equal(kpi.profitExcludedOrdersComparison, 0)
  assert.equal(kpi.profitBoundCurrent, 'exact')
  // Best sellers: revenue and units keep the historical product; its margin has no cost basis and shows none.
  const hist = topProducts.find((p) => p.productId === 'prod-historical')!
  assert.equal(hist.netRevenue, 100)
  assert.equal(hist.qtySold, 1)
  assert.equal(hist.marginPct, 0)
  assert.equal(topProducts.find((p) => p.productId === 'prod-late')!.marginPct, 70, 'created before the cutoff, shipped after it: stays in profit')
  assert.equal(topProducts.find((p) => p.productId === 'prod-costed')!.marginPct, 60)
})

test('dashboard: the chart bucket margin leaves the historical order out too', async () => {
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
  ]
  const { chartData } = await run()
  const point = chartData.find((p) => p.netSales > 0)!
  assert.equal(point.netSales, 200)
  assert.equal(point.cogs, 40)
  assert.equal(point.marginPct, 60)
})

test('dashboard: with nothing historical the figures are exactly as before', async () => {
  ORDERS = [order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [] })]
  const { kpi } = await run()
  assert.equal(kpi.profitCurrent, 60)
  assert.equal(kpi.marginCurrent, 60)
  assert.equal(kpi.profitExcludedOrdersCurrent, 0)
})

test('dashboard: an owed or refused despatch (open completion-refusal row) is NOT historical and stays in the profit cohort', async () => {
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('owed', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
  ]
  OWED = ['owed']
  const { kpi } = await run()
  assert.equal(kpi.profitExcludedOrdersCurrent, 1, 'only the genuinely historical order is excluded')
  assert.equal(kpi.profitExcludedNetSalesCurrent, 100)
  // Profit over costed + owed: revenue 200, cost 40 (the owed order has no cost booked yet).
  assert.equal(kpi.profitCurrent, 160)
})

test('dashboard: the Cash Bridge adds up with an explicit Excluded step', async () => {
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
  ]
  const { kpi } = await run()
  const { cashBridgeRows } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const bars = new Map(cashBridgeRows(kpi).map((b) => [b.name, b.value]))
  assert.equal(bars.get('Net Sales'), 200)
  assert.equal(bars.get('Excluded (no cost recorded)'), -100)
  assert.equal(bars.get('COGS'), -40)
  assert.equal(bars.get('Margin'), 60)
  assert.equal(bars.get('Net Sales')! + bars.get('Excluded (no cost recorded)')! + bars.get('COGS')!, bars.get('Margin'))
  // Nothing excluded: no extra step.
  ORDERS = [order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [] })]
  const clean = await run()
  assert.ok(!cashBridgeRows(clean.kpi).some((b) => b.name.startsWith('Excluded')))
})

test('dashboard: the Excluded step is marked when an excluded order has credit that could not be subtracted', async () => {
  const historical = order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] })
  historical.refunds = [{ totalBase: 20, totalsBasis: 'GROSS', createdAt: TODAY_NOON, lines: [] }]
  ORDERS = [order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }), historical]
  const { kpi } = await run()
  const { cashBridgeRows } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const bounds = new Map(cashBridgeRows(kpi).map((b) => [b.name, b.bound]))
  assert.equal(bounds.get('Excluded (no cost recorded)'), 'upper')
  assert.equal(bounds.get('Net Sales'), 'upper')
  assert.equal(bounds.get('Margin'), 'exact', 'the credit is on an order profit leaves out')

  // Negative unplaced credit on the excluded order: the step is a floor.
  historical.refunds = [{ totalBase: -20, totalsBasis: 'GROSS', createdAt: TODAY_NOON, lines: [] }]
  assert.equal((await run()).kpi.profitExcludedNetSalesBoundCurrent, 'lower')

  // Unplaced credit on a costed order only: the Excluded step stays exact.
  historical.refunds = []
  ORDERS[0]!.refunds = [{ totalBase: 20, totalsBasis: 'GROSS', createdAt: TODAY_NOON, lines: [] }]
  assert.equal((await run()).kpi.profitExcludedNetSalesBoundCurrent, 'exact')
})

test('dashboard: a marked bridge step shows the signed figure its marker is about', async () => {
  const { cashBridgeTooltipText } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const text = (value: number, row: Parameters<typeof cashBridgeTooltipText>[1]) => cashBridgeTooltipText(value, row, (v) => v.toFixed(2))
  // Excluded net sales of -10 (drawn as +10) with 20 not subtracted: the true figure is between -30 and -10.
  assert.match(text(10, { bound: 'upper', deducted: true }), /^-10\.00 ≤/)
  assert.match(text(-100, { bound: 'upper', deducted: true }), /^100\.00 ≤/)
  assert.match(text(-5, { bound: 'upper' }), /^-5\.00 ≤/)
  assert.match(text(-5, { bound: 'indeterminate' }), /^-5\.00 \?/)
  assert.match(text(-5, { bound: 'lower' }), /^-5\.00 ≥ \(lower bound/)
  assert.match(text(10, { bound: 'lower', deducted: true }), /^-10\.00 ≥/)
  assert.equal(text(-40, { bound: 'exact' }), '40.00')
})

test('dashboard: the excluded historical net sales are rounded toward their own mark', async () => {
  // 10.006 with a negative gross-basis credit of 0.001: a floor, so 10.00 and not the nearest 10.01.
  const historical = order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] })
  historical.lines[0]!.totalBase = 10.006
  historical.totalBase = 20.006
  historical.refunds = [{ totalsBasis: 'GROSS', totalBase: -0.001, lines: [] }]
  ORDERS = [historical]
  const { kpi } = await run()
  assert.equal(kpi.profitExcludedNetSalesBoundCurrent, 'lower')
  assert.equal(kpi.profitExcludedNetSalesCurrent, 10)
})
