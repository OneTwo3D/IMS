import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * WHAT MAKES THE STORE HEAR OF A CHANGED SELLABLE QUANTITY WHEN NO STOCK MOVED (real server actions, real database).
 *
 *   1. saving a KIT's recipe queues a stock push for that kit, only when the recipe changed, never for a BOM
 *   2. moving a warehouse into or out of the storefront stock asks for a full stock pass; other edits do not
 *   3. a queue or request that fails leaves the committed save a success
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/store-stock-push-triggers.test.ts would have been skipped')
}

const session = { user: { id: 'ssp-op-1', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => undefined,
    logActivityPersisted: async () => true,
    logActivityInTransaction: async () => undefined,
    redactActivityLogText: (t: string) => t,
    sanitizeActivityLogMetadata: (v: unknown) => v,
  },
})

const queued: string[][] = []
let queueFails = false

test('store stock push triggers', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')

  // The real facade, so the full-pass request is written through it; only the per-product queue is recorded here.
  const shopping = await import('@/lib/shopping')
  mock.module('@/lib/shopping', {
    namedExports: {
      ...shopping,
      enqueueStockSync: async (ids: string[]) => {
        if (queueFails) throw new Error('queue down')
        queued.push(ids)
      },
      requestStockFullPass: async () => {
        if (queueFails) throw new Error('queue down')
        await shopping.requestStockFullPass()
      },
    },
  })
  const { db } = await import('@/lib/db')
  const { saveProductComponents } = await import('@/app/actions/products')
  const settings = await import('@/app/actions/settings')
  const { STOCK_FULL_PASS_REQUEST_KEY } = await import('@/lib/connectors/woocommerce/sync/stock-full-pass-request')

  const tag = randomUUID().slice(0, 8)
  const productIds: string[] = []
  const warehouseIds: string[] = []
  const settingKeys = ['plugin_woocommerce_enabled', 'wc_url', 'wc_consumer_key', 'wc_consumer_secret', STOCK_FULL_PASS_REQUEST_KEY]
  const settingsBefore = await db.setting.findMany({ where: { key: { in: settingKeys } } })
  t.after(async () => {
    await db.productComponent.deleteMany({ where: { productId: { in: productIds } } })
    await db.bomItem.deleteMany({ where: { componentProductId: { in: productIds } } })
    await db.bom.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.setting.deleteMany({ where: { key: { in: settingKeys } } })
    if (settingsBefore.length > 0) await db.setting.createMany({ data: settingsBefore.map((row) => ({ key: row.key, value: row.value })) })
  })
  for (const [key, value] of [['plugin_woocommerce_enabled', 'true'], ['wc_url', 'https://shop.invalid'], ['wc_consumer_key', 'ck_test'], ['wc_consumer_secret', 'cs_test']] as const) {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }

  const product = async (suffix: string, type: 'SIMPLE' | 'KIT' | 'BOM') => {
    const row = await db.product.create({ data: { sku: `SSP-${tag}-${suffix}`, name: `ssp ${suffix}`, type } })
    productIds.push(row.id)
    return row.id
  }
  const a = await product('A', 'SIMPLE')
  const b = await product('B', 'SIMPLE')
  const kit = await product('KIT', 'KIT')
  const bom = await product('BOM', 'BOM')

  const save = async (productId: string, lines: Array<[string, string]>) => {
    queued.length = 0
    const result = await saveProductComponents(productId, lines.map(([componentId, qty]) => ({ componentId, qty })))
    assert.equal(result.success, true, JSON.stringify(result))
  }

  await t.test('a KIT recipe queues its kit only when it changes', async () => {
    await save(kit, [[a, '1']])
    assert.deepEqual(queued, [[kit]], 'first components')
    await save(kit, [[a, '1.0']])
    assert.deepEqual(queued, [], 'the same recipe written differently')
    await save(kit, [[a, '2']])
    assert.deepEqual(queued, [[kit]], 'a quantity')
    await save(kit, [[a, '2'], [b, '1']])
    assert.deepEqual(queued, [[kit]], 'an added line')
    await save(kit, [[b, '1'], [a, '2']])
    assert.deepEqual(queued, [], 'only the line order')
    await save(kit, [])
    assert.deepEqual(queued, [[kit]], 'an emptied recipe')
  })

  await t.test('a BOM sells from its own stock, so its recipe queues nothing', async () => {
    await save(bom, [[a, '1']])
    assert.deepEqual(queued, [])
  })

  await t.test('a failed queue still saves the recipe', async () => {
    queueFails = true
    try {
      await save(kit, [[b, '3']])
    } finally {
      queueFails = false
    }
    assert.equal(await db.productComponent.count({ where: { productId: kit, componentId: b } }), 1)
  })

  const input = (flags: Partial<{ name: string; syncToStore: boolean; active: boolean; availableForSale: boolean }> = {}) => ({
    code: `SSP-${tag}`, name: 'ssp warehouse', type: 'STANDARD' as const, country: 'GB', availableForSale: true, availableForPurchaseOrders: false,
    syncToStore: false, isDefault: false, defaultReturnWarehouse: false, active: true, ...flags,
  })
  const request = async () => (await db.setting.findUnique({ where: { key: STOCK_FULL_PASS_REQUEST_KEY } }))?.value ?? null
  const clearRequest = () => db.setting.deleteMany({ where: { key: STOCK_FULL_PASS_REQUEST_KEY } })

  await t.test('a warehouse entering or leaving the storefront stock asks for a full pass', async () => {
    await clearRequest()
    const created = await settings.createWarehouse(input())
    assert.equal(created.success, true, JSON.stringify(created))
    const id = created.item!.id
    warehouseIds.push(id)

    const update = async (flags: Parameters<typeof input>[0], expected: boolean, why: string) => {
      await clearRequest()
      const result = await settings.updateWarehouse(id, input(flags))
      assert.equal(result.success, true, JSON.stringify(result))
      assert.equal((await request()) !== null, expected, why)
    }
    await update({ name: 'renamed' }, false, 'a rename')
    await update({ availableForSale: false }, false, 'available for sale does not feed the store quantity')
    await update({ syncToStore: true }, true, 'switched on')
    await update({ syncToStore: true, name: 'renamed' }, false, 'a rename while synced')
    await update({ syncToStore: true, active: false }, true, 'deactivated')
    await update({ syncToStore: false, active: false }, false, 'the switch of an inactive warehouse')
    await update({ syncToStore: true }, true, 'back on')
    await update({ syncToStore: false }, true, 'switched off')

    // The delete button deactivates a warehouse that has stock rows.
    await update({ syncToStore: true }, true, 'on again')
    await db.stockLevel.create({ data: { productId: a, warehouseId: id, quantity: 0 } })
    await clearRequest()
    const removed = await settings.deleteWarehouse(id)
    assert.equal(removed.deactivated, true, JSON.stringify(removed))
    assert.notEqual(await request(), null, 'deactivated by delete')

    queueFails = true
    try {
      await update({ syncToStore: true }, false, 'the request failed and the save still succeeded')
    } finally {
      queueFails = false
    }
    await db.stockLevel.deleteMany({ where: { warehouseId: id } })
  })
})
