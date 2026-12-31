import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** Sales Statistics: COGS, profit and margin leave out historical orders; revenue, quantity and order counts keep them. */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })

const MARKED = new Date('2026-12-01T10:00:00.000Z')

function order(id: string, over: { cogsBase: number | null; outsideImsFulfilmentAt: Date | null; shipments: unknown[]; refunds?: unknown[] }) {
  return {
    id, totalBase: 110, taxBase: 10, discountAmount: 0, fxRateToBase: 1, pricesIncludeVat: false, taxRatePercent: 0.2,
    customerName: 'Acme', salesRep: null, shoppingLinks: [],
    outsideImsFulfilmentAt: over.outsideImsFulfilmentAt, shipments: over.shipments,
    lines: [{ productId: 'p1', sku: 'SKU-1', description: 'Widget', qty: 1, totalBase: 100, discountAmount: 0, cogsBase: over.cogsBase, taxRate: { rate: 0.2 } }],
    refunds: ((over.refunds ?? []) as Array<{ lines: Array<{ totalBase: number }> }>).map((r) => ({ totalBase: r.lines.reduce((s, l) => s + l.totalBase, 0), ...r })),
  }
}

let ORDERS: ReturnType<typeof order>[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: { findMany: async () => ORDERS },
      product: { findMany: async () => [{ id: 'p1', sku: 'SKU-1', name: 'Widget', type: 'SIMPLE', stockUnit: 'pcs', barcode: null, mpn: null, weight: null, salesPriceBase: null, lifecycleStatus: 'ACTIVE', stockLevels: [] }] },
    },
  },
})

const stats = async () => (await import('@/app/actions/sales-stats')).getProductSalesStats()

test('sales stats: a historical order stays in revenue, quantity and orders but out of COGS, profit and margin', async () => {
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
    // Created before the opening stock count, despatched through IMS after it: shipped + costed, so it stays in profit.
    order('late', { cogsBase: 30, outsideImsFulfilmentAt: MARKED, shipments: [{ id: 's2' }] }),
  ]
  const { rows, summary } = await stats()
  const row = rows[0]
  assert.equal(row.qtySold, 3)
  assert.equal(row.netRevenue, 300)
  assert.equal(row.orderCount, 3)
  assert.equal(row.cogs, 70)
  assert.equal(row.profitNetRevenue, 200)
  assert.equal(row.grossProfit, 130, 'profit over the two costed orders: 200 - 70')
  assert.equal(row.marginPct, 65)
  assert.equal(summary.totalOrders, 3)
  assert.equal(summary.totalNetRevenue, 300)
  assert.equal(summary.avgOrderValue, 100)
  assert.equal(summary.totalCogs, 70)
  assert.equal(summary.totalGrossProfit, 130)
  assert.equal(summary.avgMarginPct, 65)
  assert.equal(summary.profitExcludedOrders, 1)
})

test('sales stats: a refund against a historical order reduces revenue but not profit', async () => {
  const refund = [{ totalsBasis: 'NET', lines: [{ productId: 'p1', qty: 1, totalBase: 100 }] }]
  ORDERS = [
    order('costed', { cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [], refunds: refund }),
  ]
  const { rows, summary } = await stats()
  const row = rows[0]
  assert.equal(row.netRevenue, 100, 'revenue nets the refund: 200 - 100')
  assert.equal(row.profitNetRevenue, 100, 'profit is over the costed order alone')
  assert.equal(row.grossProfit, 60)
  assert.equal(summary.totalGrossProfit, 60)
  assert.equal(row.grossProfitBound, 'exact')
})

test('sales stats: a product sold only through historical orders has revenue and no profit figure', async () => {
  ORDERS = [order('historical', { cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] })]
  const { rows, summary } = await stats()
  assert.equal(rows[0].netRevenue, 100)
  assert.equal(rows[0].cogs, 0)
  assert.equal(rows[0].grossProfit, 0)
  assert.equal(rows[0].marginPct, 0)
  assert.equal(summary.profitExcludedOrders, 1)
})
