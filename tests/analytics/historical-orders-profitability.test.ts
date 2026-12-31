import { orderWindow } from '../helpers/period-window'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** Product profitability: profit and COGS leave out historical orders; revenue and quantity keep them. */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })

const NOW = new Date()
const MARKED = new Date('2026-12-01T10:00:00.000Z')

function order(over: { cogsBase: number | null; outsideImsFulfilmentAt: Date | null; shipments: unknown[]; refunds?: unknown[] }) {
  return {
    fxRateToBase: 1, discountAmount: 0, pricesIncludeVat: false, taxRatePercent: 20, shoppingLinks: [],
    outsideImsFulfilmentAt: over.outsideImsFulfilmentAt, shipments: over.shipments,
    totalBase: 110, taxBase: 10, shippingBase: 0,
    lines: [{ productId: 'p1', qty: 1, totalBase: 100, cogsBase: over.cogsBase, discountAmount: 0, taxRate: { rate: 0.2 } }],
    refunds: ((over.refunds ?? []) as Array<{ lines: Array<{ totalBase: number }> }>).map((r) => ({ totalBase: r.lines.reduce((s, l) => s + l.totalBase, 0), ...r })),
  }
}

let CURRENT: ReturnType<typeof order>[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      organisation: { findFirst: async () => ({ financialYearStartMonth: 1, financialYearStartDay: 1 }) },
      product: { findMany: async () => [{ id: 'p1', sku: 'SKU-1', name: 'Widget', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', salesPriceBase: null, salePriceBase: null, stockLevels: [] }] },
      costLayer: { findMany: async () => [] },
      salesOrder: {
        findMany: async (args: { where: unknown }) => (orderWindow(args.where).gte.getFullYear() === NOW.getFullYear() ? CURRENT : []),
      },
    },
  },
})

test('profitability: a historical order stays in revenue and quantity, out of COGS and profit', async () => {
  CURRENT = [
    order({ cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order({ cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [] }),
    order({ cogsBase: 30, outsideImsFulfilmentAt: MARKED, shipments: [{ id: 's2' }] }),
  ]
  const { rows, summary } = await (await import('@/app/actions/product-profitability')).getProductProfitability()
  const fy = rows[0].currentFy
  assert.equal(fy.revenue, 300)
  assert.equal(fy.qtySold, 3)
  assert.equal(fy.cogs, 70)
  assert.equal(fy.profit, 130, 'profit over the two costed orders: 200 - 70')
  assert.equal(fy.profitExact, '130')
  assert.equal(fy.profitExcludedOrders, 1)
  assert.equal(summary.currentFy.profit, 130)
  assert.equal(summary.currentFy.profitExcludedOrders, 1)
  assert.equal(summary.previousFy.profitExcludedOrders, 0)
})

test('profitability: a refund on a historical order moves revenue, not profit', async () => {
  CURRENT = [
    order({ cogsBase: 40, outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }] }),
    order({ cogsBase: null, outsideImsFulfilmentAt: MARKED, shipments: [], refunds: [{ totalsBasis: 'NET', lines: [{ productId: 'p1', qty: 1, totalBase: 100 }] }] }),
  ]
  const { rows } = await (await import('@/app/actions/product-profitability')).getProductProfitability()
  const fy = rows[0].currentFy
  assert.equal(fy.revenue, 100)
  assert.equal(fy.profit, 60)
  assert.equal(fy.profitExact, '60')
})
