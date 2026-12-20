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
    totalBase: 100, subtotalBase: 100, shippingBase: 0, discountAmount: 0, fxRateToBase: 1,
    pricesIncludeVat: false, taxRatePercent: 20, shoppingLinks: [],
    lines: [{ cogsBase: over.cogsBase, qty: 1, totalBase: 100, discountAmount: 0, productId, sku: `SKU-${id}`, description: `P ${id}`, taxRate: { rate: 0.2 } }],
    refunds: [] as unknown[],
  }
}

let ORDERS: ReturnType<typeof order>[] = []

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
    },
  },
})

const run = async () => (await import('@/app/actions/dashboard')).getDashboardData('today', 'previous_period')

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
