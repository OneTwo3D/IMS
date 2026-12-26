import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Product.soldFree, "sold free of charge": who can change it (the product form and the CSV import, with inventory.prices) and who never does
 * (the WooCommerce product sync), against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-sold-free.test.ts would have been skipped')
}

// WAREHOUSE edits products and may not edit prices.
const session = { user: { id: 'sold-free-op', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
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

test('the mark "sold free of charge"', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { createProduct, updateProduct, getProduct, listProducts } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')

  const RUN = `SF-${process.pid}-${randomUUID().slice(0, 8)}`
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
  const stored = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id }, select: { soldFree: true } })).soldFree
  const form = (sku: string, soldFree?: 'true' | 'false') => {
    const data = new FormData()
    data.set('sku', sku)
    data.set('name', `${sku} name`)
    data.set('type', 'SIMPLE')
    data.set('lifecycleStatus', 'ACTIVE')
    data.set('salesPriceBase', '0')
    if (soldFree) data.set('soldFree', soldFree)
    return data
  }
  const as = async <T>(role: string, run: () => Promise<T>): Promise<T> => {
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

  await t.test('a new product is unmarked unless someone who may edit prices marks it', async () => {
    for (const [sku, role, posted, expected] of [
      [`${RUN}-N1`, 'ADMIN', undefined, false], [`${RUN}-N2`, 'ADMIN', 'true', true], [`${RUN}-N3`, 'WAREHOUSE', 'true', false],
    ] as const) {
      await as(role, () => save(() => createProduct({}, form(sku, posted))))
      assert.equal((await db.product.findUniqueOrThrow({ where: { sku } })).soldFree, expected, sku)
    }
  })

  await t.test('an edit changes it only with inventory.prices, and a form without the field leaves it', async () => {
    const product = await mk({ salesPriceBase: '0' })
    const edit = (posted?: 'true' | 'false') => save(() => updateProduct(product.id, {}, form(product.sku, posted)))
    await edit('true')
    assert.equal(await stored(product.id), true)
    await edit()
    assert.equal(await stored(product.id), true, 'absent leaves the stored value')
    await as('WAREHOUSE', () => edit('false'))
    assert.equal(await stored(product.id), true, 'without the price permission')
    assert.equal((await getProduct(product.id))!.soldFree, true)
    await edit('false')
    assert.equal(await stored(product.id), false)
    await as('WAREHOUSE', () => edit('true'))
    assert.equal(await stored(product.id), false)
  })

  await t.test('the mark is withheld from people without inventory.prices, as the prices are', async () => {
    const parent = await mk({ type: 'VARIABLE' })
    const variant = await mk({ type: 'VARIANT', parentId: parent.id, soldFree: true, salesPriceBase: '0' })
    const simple = await mk({ soldFree: true, salesPriceBase: '0' })
    for (const [role, expected] of [['ADMIN', true], ['WAREHOUSE', null]] as const) {
      await as(role, async () => {
        assert.equal((await getProduct(variant.id))!.soldFree, expected, role)
        assert.equal((await getProduct(parent.id))!.variants[0]!.soldFree, expected, `${role} variant of a parent`)
        const listed = (await listProducts({ search: simple.sku })).products.find((p) => p.id === simple.id)
        assert.equal(listed!.soldFree, expected, `${role} list`)
      })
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
    await csv(`sku,soldFree\n${product.sku},TRUE`)
    assert.equal(await stored(product.id), true)
    await csv(`sku,soldFree,name\n${product.sku},,renamed`)
    assert.equal(await stored(product.id), true, 'empty cell')
    await csv(`sku,name\n${product.sku},renamed again`)
    assert.equal(await stored(product.id), true, 'absent column')
    for (const mode of ['preview', 'execute']) {
      const result = await csv(`sku,soldFree\n${product.sku},maybe`, mode)
      assert.match((result.errors ?? []).join('\n'), /soldFree "maybe" is not TRUE or FALSE/, mode)
      assert.equal(await stored(product.id), true, mode)
    }
    await csv(`sku,soldfree\n${product.sku},no`)
    assert.equal(await stored(product.id), false)

    // A new row has nothing to leave unchanged: it is made unmarked, and the report says so.
    for (const mode of ['preview', 'execute']) {
      const unreadable = `${RUN}-C2`
      const result = await csv(`sku,name,soldFree\n${unreadable},${unreadable},maybe`, mode)
      assert.match((result.errors ?? []).join('\n'), /soldFree "maybe" is not TRUE or FALSE — not marked/, mode)
      assert.doesNotMatch((result.errors ?? []).join('\n'), /left unchanged/, mode)
    }
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku: `${RUN}-C2` } })).soldFree, false)

    const created = `${RUN}-C1`
    await csv(`sku,name,soldFree\n${created},${created},yes`)
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku: created } })).soldFree, true)
  })

  await t.test('CSV import: the column needs inventory.prices, as a price column does', async () => {
    const product = await mk()
    const result = await as('WAREHOUSE', () => csv(`sku,soldFree\n${product.sku},TRUE`))
    assert.match((result.errors ?? []).join('\n'), /need the inventory\.prices permission/)
    assert.equal(await stored(product.id), false)
  })

  await t.test('the WooCommerce product sync never writes it', async () => {
    const externalProductId = BigInt(4_000_000 + randomInt(1_000_000))
    const marked = await mk({ externalProductId, soldFree: true })
    const payload = (id: number, sku: string) => ({ id, sku, name: sku, type: 'simple', status: 'publish', regular_price: '0', variations: [], attributes: [], categories: [], images: [], meta_data: [], dimensions: {} }) as never
    const synced = await syncWcProductToIms(payload(Number(externalProductId), marked.sku))
    assert.equal(synced.success, true, JSON.stringify(synced))
    assert.equal(await stored(marked.id), true)
    const sku = `${RUN}-WC`
    const fresh = await syncWcProductToIms(payload(Number(externalProductId) + 1, sku))
    assert.equal(fresh.success, true, JSON.stringify(fresh))
    assert.equal((await db.product.findUniqueOrThrow({ where: { sku } })).soldFree, false)
  })
})
