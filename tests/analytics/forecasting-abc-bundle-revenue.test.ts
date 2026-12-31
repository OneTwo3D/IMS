import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'

/**
 * The reorder forecast's ABC class ranks the products it plans. A bundle is not one of them: its revenue counts for its parts,
 * each by its share of the parts' cost (by quantity where all cost nothing), so a part sold only in bundles is not ranked C.
 *
 * Revenue: bundle 1000 (parts PART and X, one of each, costing 9 and 1), X on its own 500, Y 300, an archived product 5000 and a
 * bundle with no recipe 7000. Ranked: PART 900 (50%, A), X 600 (83%, B), Y 300 (C).
 */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined } })

const KITS = ['KIT', 'EMPTY']
const D = (value: number) => new Prisma.Decimal(value)

mock.module('@/lib/products/bundle-availability', {
  namedExports: {
    loadBundleRecipes: async (_client: unknown, ids: string[]) => ({
      graph: new Map(),
      recipes: new Map(ids.map((id) => [id, id === 'KIT'
        ? { parts: [{ productId: 'PART', qty: D(1) }, { productId: 'X', qty: D(1) }], problem: null }
        : { parts: [], problem: 'no-recipe' }])),
    }),
  },
})

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: { findUnique: async () => null },
      product: {
        findMany: async (args: { where: { type?: unknown } }) => args.where.type === 'KIT'
          ? KITS.map((id) => ({ id, type: 'KIT' }))
          : ['PART', 'X', 'Y'].map((id) => ({
              id, sku: id, name: id, imageUrl: null, parent: null, stockUnit: 'pcs',
              preferredSupplierId: null, preferredSupplier: null, stockLevels: [],
            })),
      },
      stockMovement: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
      salesOrderLine: {
        findMany: async () => [['KIT', 1000], ['X', 500], ['Y', 300], ['ARCHIVED', 5000], ['EMPTY', 7000]]
          .map(([productId, totalBase]) => ({ productId, totalBase })),
      },
      costLayer: {
        findMany: async () => [
          { productId: 'PART', remainingQty: D(1), unitCostBase: D(9) },
          { productId: 'X', remainingQty: D(1), unitCostBase: D(1) },
        ],
      },
    },
  },
})

test('a part sold only inside bundles is ranked by its share of their revenue', async () => {
  const { generateForecasts } = await import('@/app/actions/forecasting')
  for (const options of [{}, { supplierId: 's1' }]) {
    const abc = Object.fromEntries((await generateForecasts(options)).map((row) => [row.sku, row.abcClass]))
    assert.deepEqual(abc, { PART: 'A', X: 'B', Y: 'C' })
  }
})

test('bundle revenue is split by quantity where no part has a cost, and nothing is lost in rounding', async () => {
  const { splitBundleRevenue } = await import('@/lib/domain/inventory/bundle-demand')
  const recipes = new Map([['KIT', { parts: [{ productId: 'a', qty: D(1) }, { productId: 'b', qty: D(2) }], problem: null }]])
  const split = splitBundleRevenue(new Map([['KIT', 100], ['a', 5]]), recipes, new Map())
  assert.deepEqual([...split].sort(), [['a', 38.3333], ['b', 66.6667]])
})
