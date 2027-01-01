import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Product.webshopPreorder, the webshop's pre-order mark: who can change it (the product form and the CSV import, with inventory.edit) and who never
 * does (the WooCommerce product sync), against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-webshop-preorder.test.ts would have been skipped')
}

// WAREHOUSE edits products and may not edit prices. READONLY edits neither.
const session = { user: { id: 'preorder-op', role: 'ADMIN' as import('@/lib/permissions').Role } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: import('@/lib/permissions').Permission) => {
      const { hasPermission } = await import('@/lib/permissions')
      if (!hasPermission(session.user.role, permission)) throw new Error(`Forbidden: ${permission}`)
      return session
    },
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async () => ({ data: [], totalPages: 1, totalItems: 0, error: null }),
    wcPut: async () => ({ data: null, error: null }),
  },
})

test('the webshop pre-order mark', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { createProduct, updateProduct, getProduct } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')

  const RUN = `PO-${process.pid}-${randomUUID().slice(0, 8)}`
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: products } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
    await db.shoppingProductLink.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
  })

  let serial = 0
  const mk = (extra: Record<string, unknown> = {}) => {
    serial += 1
    return db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}`, type: 'SIMPLE', ...extra } })
  }
  const stored = (id: string) => db.product.findUniqueOrThrow({ where: { id }, select: { webshopPreorder: true, soldFree: true } })
  const marked = async (id: string) => (await stored(id)).webshopPreorder
  const form = (sku: string, fields: Record<string, string> = {}) => {
    const data = new FormData()
    for (const [key, value] of Object.entries({ sku, name: `${sku} name`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', salesPriceBase: '0', ...fields })) data.set(key, value)
    return data
  }
  const as = async <T>(role: import('@/lib/permissions').Role, run: () => Promise<T>): Promise<T> => {
    session.user.role = role
    try {
      return await run()
    } finally {
      session.user.role = 'ADMIN'
    }
  }
  const save = async (run: () => Promise<unknown>) => {
    try {
      const state = await run()
      assert.fail(`not saved: ${JSON.stringify(state)}`)
    } catch (error) {
      // A saved product ends in a redirect.
      assert.match(String(error), /REDIRECT/)
    }
  }

  await t.test('a new product is unmarked unless someone who may edit products marks it', async () => {
    for (const [sku, role, posted, expected] of [
      [`${RUN}-N1`, 'ADMIN', undefined, false], [`${RUN}-N2`, 'ADMIN', 'true', true], [`${RUN}-N3`, 'WAREHOUSE', 'true', true],
    ] as const) {
      await as(role, () => save(() => createProduct({}, form(sku, posted ? { webshopPreorder: posted } : {}))))
      assert.equal((await db.product.findUniqueOrThrow({ where: { sku } })).webshopPreorder, expected, sku)
    }
  })

  await t.test('an edit needs inventory.edit, not the price permission, leaves soldFree alone, and a form without the field leaves it', async () => {
    for (const soldFree of [true, false]) {
      const product = await mk({ salesPriceBase: '0', soldFree })
      const edit = (fields: Record<string, string>) => save(() => updateProduct(product.id, {}, form(product.sku, fields)))
      await as('WAREHOUSE', () => edit({ webshopPreorder: 'true', soldFree: String(!soldFree) }))
      assert.deepEqual(await stored(product.id), { webshopPreorder: true, soldFree })
      await edit({})
      assert.equal(await marked(product.id), true, 'absent leaves the stored value')
      assert.equal((await getProduct(product.id))!.webshopPreorder, true)
      await as('WAREHOUSE', () => edit({ webshopPreorder: 'false' }))
      assert.deepEqual(await stored(product.id), { webshopPreorder: false, soldFree })
      await assert.rejects(as('READONLY', () => updateProduct(product.id, {}, form(product.sku, { webshopPreorder: 'true' }))), /Forbidden: inventory\.edit/)
      assert.equal(await marked(product.id), false)
    }
  })

  const csv = async (text: string, mode = 'execute') => {
    const data = new FormData()
    data.set('file', new File([text], 'products.csv', { type: 'text/csv' }))
    data.set('mode', mode)
    return importProductsCsv(data)
  }

  await t.test('CSV import: sets it, leaves it for an empty or absent column, and reports a cell it cannot read', async () => {
    const product = await mk()
    await as('WAREHOUSE', () => csv(`sku,webshopPreorder\n${product.sku},TRUE`))
    assert.equal(await marked(product.id), true)
    await csv(`sku,webshopPreorder,name\n${product.sku},,renamed`)
    assert.equal(await marked(product.id), true, 'empty cell')
    await csv(`sku,name\n${product.sku},renamed again`)
    assert.equal(await marked(product.id), true, 'absent column')
    for (const mode of ['preview', 'execute']) {
      const result = await csv(`sku,webshopPreorder\n${product.sku},maybe`, mode)
      assert.match((result.errors ?? []).join('\n'), /webshopPreorder "maybe" is not TRUE or FALSE — left unchanged/, mode)
      assert.equal(await marked(product.id), true, mode)
    }
    await csv(`sku,webshoppreorder\n${product.sku},no`)
    assert.equal(await marked(product.id), false)

    // A new row has nothing to leave unchanged: it is made unmarked, and the report says so.
    const unreadable = `${RUN}-C2`
    const result = await csv(`sku,name,webshopPreorder\n${unreadable},${unreadable},maybe`)
    assert.match((result.errors ?? []).join('\n'), /webshopPreorder "maybe" is not TRUE or FALSE — not marked/)
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku: unreadable } })).webshopPreorder, false)

    const created = `${RUN}-C1`
    await csv(`sku,name,webshopPreorder\n${created},${created},yes`)
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku: created } })).webshopPreorder, true)
  })

  await t.test('the WooCommerce product sync never writes it', async () => {
    const externalProductId = BigInt(5_000_000 + randomInt(1_000_000))
    const existing = await mk({ externalProductId, webshopPreorder: true })
    const payload = (id: number, sku: string) => ({ id, sku, name: sku, type: 'simple', status: 'publish', regular_price: '0', backorders: 'yes', stock_status: 'onbackorder', variations: [], attributes: [], categories: [], images: [], meta_data: [], dimensions: {} }) as never
    const synced = await syncWcProductToIms(payload(Number(externalProductId), existing.sku))
    assert.equal(synced.success, true, JSON.stringify(synced))
    assert.equal(await marked(existing.id), true)
    const sku = `${RUN}-WC`
    const fresh = await syncWcProductToIms(payload(Number(externalProductId) + 1, sku))
    assert.equal(fresh.success, true, JSON.stringify(fresh))
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku } })).webshopPreorder, false)
  })
})
