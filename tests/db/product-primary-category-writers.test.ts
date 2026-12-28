import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * EVERY WRITER OF Product.categoryId keeps the primary category among the product's category links, once a product has links (lib/products/primary-category-link.ts).
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-primary-category-writers.test.ts would have been skipped')
}

const session = { user: { id: `primary-link-${randomUUID()}`, role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => session, requireInternalUser: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })
let wcCategories: { id: number; name: string; slug: string; parent: number }[] = []
let wcVariations: unknown[] = []
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, query?: { page?: string }) => ({ data: query?.page !== '1' ? [] : path === '/products/categories' ? wcCategories : path.endsWith('/variations') ? wcVariations : [], totalPages: 1, totalItems: 0, error: null }),
    wcPut: async () => ({ data: null, error: null }),
  },
})

test('the primary category stays linked, whichever writer moves it', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { updateProduct } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { deleteCategory } = await import('@/app/actions/categories')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
  const { PRODUCT_CSV_COLUMNS } = await import('@/lib/products/csv-roundtrip/columns')

  const RUN = `PL-${process.pid}-${randomUUID().slice(0, 8)}`
  const categoryIds: string[] = []
  await db.user.create({ data: { id: session.user.id, email: `${RUN}@example.test`, name: 'Primary link', passwordHash: 'x' } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId: session.user.id } })
    await db.user.delete({ where: { id: session.user.id } })
    const products = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true, parentId: true } }))
    const all = products.map((p) => p.id)
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: all } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: all } } })
    await db.shoppingProductLink.deleteMany({ where: { productId: { in: all } } })
    await db.productSyncMark.deleteMany({ where: { productId: { in: all } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: all } } })
    await db.product.deleteMany({ where: { id: { in: products.filter((p) => p.parentId).map((p) => p.id) } } })
    await db.product.deleteMany({ where: { id: { in: all } } })
    await db.productCategory.deleteMany({ where: { OR: [{ id: { in: categoryIds } }, { nameNormalized: { startsWith: RUN.toLowerCase() } }] } })
  })

  const category = async (label: string, parentId: string | null = null) => {
    const name = `${RUN} ${label}`
    const created = await db.productCategory.create({ data: { name, nameNormalized: name.toLowerCase(), parentId }, select: { id: true } })
    categoryIds.push(created.id)
    return { id: created.id, name }
  }
  const from = await category('from')
  let serial = 0
  /** A product whose links are its primary, `from`. */
  const linked = async (data: Record<string, unknown> = {}) => {
    serial += 1
    const product = await db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}`, categoryId: from.id, ...data } })
    await db.productCategoryLink.create({ data: { productId: product.id, categoryId: from.id } })
    return product
  }
  const plain = async () => {
    serial += 1
    return db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}` } })
  }
  const state = async (id: string) => {
    const row = await db.product.findUniqueOrThrow({ where: { id }, select: { categoryId: true, categoryLinks: { select: { categoryId: true } } } })
    return { primary: row.categoryId, links: row.categoryLinks.map((link) => link.categoryId).sort() }
  }
  const form = (sku: string, categoryName: string) => {
    const data = new FormData()
    for (const [key, value] of Object.entries({ sku, name: `${sku} name`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', categoryName })) data.set(key, value)
    return data
  }
  const csv = async (text: string) => {
    const data = new FormData()
    data.set('file', new File([text], 'products.csv', { type: 'text/csv' }))
    data.set('mode', 'execute')
    return importProductsCsv(data)
  }

  await t.test('the product form', async () => {
    const to = await category('form')
    const [with_, without] = [await linked(), await plain()]
    for (const product of [with_, without]) {
      await assert.rejects(updateProduct(product.id, {}, form(product.sku, to.name)), /REDIRECT/)
    }
    assert.deepEqual(await state(with_.id), { primary: to.id, links: [from.id, to.id].sort() })
    assert.deepEqual(await state(without.id), { primary: to.id, links: [] })
    // Cleared: no primary, the links stay.
    await assert.rejects(updateProduct(with_.id, {}, form(with_.sku, '')), /REDIRECT/)
    assert.deepEqual(await state(with_.id), { primary: null, links: [from.id, to.id].sort() })
  })

  await t.test('the CSV import', async () => {
    const to = await category('import')
    const product = await linked()
    await csv(`sku,category\n${product.sku},${to.name}`)
    assert.deepEqual(await state(product.id), { primary: to.id, links: [from.id, to.id].sort() })
  })

  await t.test('the CSV edit', async () => {
    const to = await category('csv-edit')
    const product = await linked()
    const column = PRODUCT_CSV_COLUMNS.find((candidate) => candidate.key === 'category')!
    const written = await createProductCsvStore(db).writeBatch([{ id: product.id, sku: product.sku, expectedUpdatedAt: product.updatedAt, changes: [{ column: 'category', field: 'categoryId', value: to.id }] } as never], [column])
    assert.equal(written.written, 1, JSON.stringify(written))
    assert.deepEqual(await state(product.id), { primary: to.id, links: [from.id, to.id].sort() })
  })

  await t.test('the WooCommerce import, parent and variation', async () => {
    const base = 5_000_000 + randomInt(1_000_000)
    wcCategories = [{ id: base, name: `${RUN} woo`, slug: 'woo', parent: 0 }]
    const parent = await linked({ externalProductId: BigInt(base + 1), type: 'VARIABLE' })
    const variant = await linked({ externalProductId: BigInt(base + 2), type: 'VARIANT', parentId: parent.id })
    const common = { status: 'publish', regular_price: '0', attributes: [], images: [], meta_data: [], dimensions: {} }
    wcVariations = [{ ...common, id: base + 2, sku: variant.sku, name: variant.name, attributes: [] }]
    const synced = await syncWcProductToIms({ ...common, id: base + 1, sku: parent.sku, name: parent.name, type: 'variable', variations: [base + 2], categories: [{ id: base }] } as never)
    assert.equal(synced.success, true, JSON.stringify(synced))
    const woo = (await db.productCategory.findUniqueOrThrow({ where: { nameNormalized: `${RUN} woo`.toLowerCase() } })).id
    assert.deepEqual(await state(parent.id), { primary: woo, links: [from.id, woo].sort() })
    assert.deepEqual(await state(variant.id), { primary: woo, links: [from.id, woo].sort() })
  })

  await t.test('deleting the primary category moves it, and the link, to the parent', async () => {
    const top = await category('top')
    const child = await category('child', top.id)
    const product = await linked({ categoryId: child.id })
    await db.productCategoryLink.create({ data: { productId: product.id, categoryId: child.id } })
    const secondary = await linked()
    await db.productCategoryLink.create({ data: { productId: secondary.id, categoryId: child.id } })
    const result = await deleteCategory({ id: child.id })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(await state(product.id), { primary: top.id, links: [from.id, top.id].sort() })
    assert.deepEqual(await state(secondary.id), { primary: from.id, links: [from.id, top.id].sort() })
  })

  await t.test('every file that writes a product category calls the linking helper', () => {
    // The writers found by reading `categoryId` writes of `products`; a new one belongs here.
    for (const file of [
      'app/actions/products.ts', 'app/actions/import.ts', 'app/actions/categories.ts', 'lib/products/csv-roundtrip/store.ts',
      'lib/connectors/woocommerce/sync/product-sync.ts', 'scripts/backfill-wc-primary-category.ts',
    ]) assert.match(readFileSync(file, 'utf8'), /await linkPrimaryCategor/, file)
  })
})
