import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

/**
 * Deleting a product that WooCommerce still sells would leave the store selling something IMS no longer knows.
 * Bulk delete and variant delete must both refuse it on the server, whichever record holds the link.
 */
type FakeProduct = { id: string; sku: string; parentId: string | null; externalProductId: bigint | null; shoppingLink?: boolean; syncLog?: 'SYNCED' | 'FAILED'; activity?: boolean; pushState?: { connector: string; lastPushedRemoteId: string | null }; contentSource?: string; customsInherited?: string[] }

const state = { products: [] as FakeProduct[], deleted: [] as string[], cleanups: [] as string[] }
const product = (id: string, extra: Partial<FakeProduct> = {}): FakeProduct => ({ id, sku: id.toUpperCase(), parentId: null, externalProductId: null, ...extra })

type IdFilter = string | { in: string[] }
const matches = (value: string, filter: IdFilter) => typeof filter === 'string' ? value === filter : filter.in.includes(value)
type LinkClause = {
  externalProductId?: { not: null }
  shoppingLinks?: { some: { connector: string } }
  stockSyncStates?: { some: { connector: string; lastPushedRemoteId: { not: null } } }
  content?: { is: { sourceSystem: string } }
  customsInherited?: { isEmpty: boolean }
}
/** Evaluates the link query as Postgres would, so a dropped or widened condition changes which products are deleted. */
function hasLink(p: FakeProduct, clause: LinkClause): boolean {
  if (clause.externalProductId) return p.externalProductId !== null
  if (clause.shoppingLinks) return clause.shoppingLinks.some.connector === 'woocommerce' && p.shoppingLink === true
  if (clause.stockSyncStates) return p.pushState?.connector === clause.stockSyncStates.some.connector && p.pushState.lastPushedRemoteId !== null
  if (clause.content) return p.contentSource === clause.content.is.sourceSystem
  if (clause.customsInherited?.isEmpty === false) return (p.customsInherited?.length ?? 0) > 0
  throw new Error(`unknown link condition ${JSON.stringify(clause)}`)
}
const activityModel = { count: async ({ where }: { where: { productId: string } }) => state.products.some((p) => p.id === where.productId && p.activity) ? 1 : 0, groupBy: async ({ where }: { where: { productId: IdFilter } }) => state.products.filter((p) => p.activity && matches(p.id, where.productId)).map((p) => ({ productId: p.id })) }
const cleanupModel = { deleteMany: async ({ where }: { where: { productId?: string; entityId?: string } }) => { state.cleanups.push((where.productId ?? where.entityId)!); return { count: 0 } } }

const db: Record<string, unknown> = {
  product: {
    findUnique: async ({ where }: { where: { id: string } }) => state.products.find((p) => p.id === where.id) ?? null,
    findMany: async ({ where }: { where: { id: IdFilter; OR?: LinkClause[] } }) => {
      const rows = state.products.filter((p) => matches(p.id, where.id))
      const clauses = where.OR
      return clauses ? rows.filter((p) => clauses.some((clause) => hasLink(p, clause))) : rows
    },
    groupBy: async ({ where }: { where: { parentId: IdFilter } }) => state.products.filter((p) => p.parentId && matches(p.parentId, where.parentId)).map((p) => ({ parentId: p.parentId })),
    delete: async ({ where }: { where: { id: string } }) => { state.deleted.push(where.id) },
    count: async ({ where }: { where: { parentId: string } }) => state.products.filter((p) => p.parentId === where.parentId).length,
  },
  // Each product is deleted inside its own transaction, behind a row lock.
  $queryRaw: async () => [],
  $transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(db),
  shoppingSyncLog: {
    ...cleanupModel,
    findMany: async ({ where }: { where: { connector: string; entityType: string; status: string; entityId: IdFilter } }) => {
      assert.deepEqual([where.connector, where.entityType], ['woocommerce', 'Product'])
      return state.products.filter((p) => p.syncLog === where.status && matches(p.id, where.entityId)).map((p) => ({ entityId: p.id }))
    },
  },
  stockMovement: activityModel,
  salesOrderLine: activityModel,
  purchaseOrderLine: activityModel,
  costLayer: activityModel,
  salesOrderRefundLine: activityModel,
  stockLevel: cleanupModel,
  supplierProduct: cleanupModel,
  productOption: cleanupModel,
}

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('next/navigation', { namedExports: { redirect: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/auth/server', {
  namedExports: { requireAuth: async () => ({}), requireInternalUser: async () => ({}), requirePermission: async () => {} },
})
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, pushProductMetadata: async () => {} } })
mock.module('@/lib/db', { namedExports: { db } })

const actions = () => import('@/app/actions/products')

beforeEach(() => { state.products = []; state.deleted = []; state.cleanups = [] })

test('bulk delete skips every kind of WooCommerce-linked product, says why, and deletes the rest', async () => {
  state.products = [
    product('mapped', { externalProductId: BigInt(101) }),
    product('link-row', { shoppingLink: true }),
    product('synced', { syncLog: 'SYNCED' }),
    product('variation', { parentId: 'parent', externalProductId: BigInt(102) }),
    product('plain'),
    product('failed-sync', { syncLog: 'FAILED' }),
    product('new-variant', { parentId: 'linked-parent' }),
  ]
  const result = await (await actions()).bulkDeleteProducts(state.products.map((p) => p.id))
  assert.deepEqual(result.skipped, ['MAPPED', 'LINK-ROW', 'SYNCED', 'VARIATION'].map((sku) => ({ sku, reason: 'linked to WooCommerce' })))
  assert.equal(result.deleted, 3)
  assert.deepEqual(state.deleted, ['plain', 'failed-sync', 'new-variant'])
  assert.deepEqual([...new Set(state.cleanups)], ['plain', 'failed-sync', 'new-variant'], 'nothing belonging to a skipped product is cleared')
})

for (const [name, extra] of [['mapped', { externalProductId: BigInt(101) }], ['link row', { shoppingLink: true }], ['synced', { syncLog: 'SYNCED' }]] as const) {
  test(`variant delete refuses a WooCommerce-linked variant (${name}) and touches nothing`, async () => {
    state.products = [product('v1', { parentId: 'parent', ...extra })]
    const result = await (await actions()).deleteOrDeactivateVariant('v1')
    assert.equal(result.action, 'error')
    assert.match(result.error!, /linked to WooCommerce/)
    assert.deepEqual([state.deleted, state.cleanups], [[], []])
  })
}

// "Reset cached product IDs", a store rebind and a type or parent change clear externalProductId, and inbound sync writes its
// SYNCED log for the parent only. These are what an imported variation still holds afterwards.
const AFTER_ID_RESET: Array<[string, Partial<FakeProduct>]> = [
  ['stock pushed', { pushState: { connector: 'woocommerce', lastPushedRemoteId: '102' } }],
  ['imported content', { contentSource: 'woocommerce' }],
  ['inherited customs', { customsInherited: ['hsCode'] }],
]
for (const [name, extra] of AFTER_ID_RESET) {
  test(`an imported variation whose id was reset is still refused (${name}), by both delete paths`, async () => {
    state.products = [product('v1', { parentId: 'parent', ...extra })]
    const { deleteOrDeactivateVariant, bulkDeleteProducts } = await actions()
    assert.match((await deleteOrDeactivateVariant('v1')).error ?? '', /linked to WooCommerce/)
    assert.deepEqual(await bulkDeleteProducts(['v1']), { deleted: 0, skipped: [{ sku: 'V1', reason: 'linked to WooCommerce' }] })
    assert.deepEqual([state.deleted, state.cleanups], [[], []])
  })
}

test('a stock state that never pushed, or belongs to another connector, is not a WooCommerce link', async () => {
  state.products = [
    product('webhook-only', { pushState: { connector: 'woocommerce', lastPushedRemoteId: null } }),
    product('other-connector', { pushState: { connector: 'other', lastPushedRemoteId: '9' } }),
    product('no-inheritance', { customsInherited: [] }),
  ]
  assert.deepEqual(await (await actions()).bulkDeleteProducts(state.products.map((p) => p.id)), { deleted: 3, skipped: [] })
})

test('variant delete: a linked variant with activity still gets the deactivate offer', async () => {
  state.products = [product('v1', { parentId: 'parent', externalProductId: BigInt(101), activity: true })]
  assert.deepEqual(await (await actions()).deleteOrDeactivateVariant('v1'), { action: 'error', error: 'HAS_ACTIVITY' })
})

test('variant delete still deletes an unlinked variant', async () => {
  state.products = [product('v1', { parentId: 'parent' })]
  assert.deepEqual(await (await actions()).deleteOrDeactivateVariant('v1'), { action: 'deleted' })
  assert.deepEqual(state.deleted, ['v1'])
})
