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
  const { setPrimaryCategory } = await import('@/lib/products/primary-category-link')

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
  /** A second category a product may also be in. */
  const kept = await category('kept')
  let serial = 0
  /** A product whose links are its primary, `from`. */
  const linked = async (data: Record<string, unknown> = {}) => {
    serial += 1
    const product = await db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}`, categoryId: from.id, ...data } })
    await db.productCategoryLink.create({ data: { productId: product.id, categoryId: from.id } })
    return product
  }
  const plain = async (data: Record<string, unknown> = {}) => {
    serial += 1
    return db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}`, ...data } })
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
    // The old primary goes, the new one comes; other links stay.
    assert.deepEqual(await state(with_.id), { primary: to.id, links: [to.id] })
    assert.deepEqual(await state(without.id), { primary: to.id, links: [] })
    // Cleared while the product is in another category: refused, nothing changed.
    const other = await category('form-other')
    await db.productCategoryLink.create({ data: { productId: with_.id, categoryId: other.id } })
    const refusedClear = await updateProduct(with_.id, {}, form(with_.sku, ''))
    // At the category field, and saying what can be done; no advice to reload.
    assert.deepEqual(refusedClear, { errors: { categoryName: ["The product is also in other webshop categories: choose one of the product's webshop categories as its category, or remove those first."] } })
    assert.deepEqual(await state(with_.id), { primary: to.id, links: [other.id, to.id].sort() })
    // With only the primary linked it clears, and so does a product without links.
    await db.productCategoryLink.delete({ where: { productId_categoryId: { productId: with_.id, categoryId: other.id } } })
    for (const product of [with_, without]) {
      await assert.rejects(updateProduct(product.id, {}, form(product.sku, '')), /REDIRECT/)
      assert.deepEqual(await state(product.id), { primary: null, links: [] })
    }
  })

  await t.test('the CSV import', async () => {
    const to = await category('import')
    const [product, without] = [await linked(), await plain()]
    await db.productCategoryLink.create({ data: { productId: product.id, categoryId: kept.id } })
    await csv(`sku,category\n${product.sku},${to.name}\n${without.sku},${to.name}`)
    assert.deepEqual(await state(product.id), { primary: to.id, links: [kept.id, to.id].sort() })
    assert.deepEqual(await state(without.id), { primary: to.id, links: [] })
  })

  await t.test('the CSV edit', async () => {
    const to = await category('csv-edit')
    const [product, without, held] = [await linked(), await plain(), await linked()]
    await db.productCategoryLink.create({ data: { productId: held.id, categoryId: kept.id } })
    const column = PRODUCT_CSV_COLUMNS.find((candidate) => candidate.key === 'category')!
    const edit = async (rows: { id: string; sku: string }[], value: string | null) => createProductCsvStore(db).writeBatch(
      await Promise.all(rows.map(async (row) => ({ id: row.id, sku: row.sku, expectedUpdatedAt: (await db.product.findUniqueOrThrow({ where: { id: row.id } })).updatedAt, changes: [{ column: 'category', field: 'categoryId', value }] }) as never)), [column])
    const written = await edit([product, without], to.id)
    assert.equal(written.written, 2, JSON.stringify(written))
    assert.deepEqual(await state(product.id), { primary: to.id, links: [to.id] })
    assert.deepEqual(await state(without.id), { primary: to.id, links: [] })
    const cleared = await edit([product, held], null)
    assert.equal(cleared.written, 1, JSON.stringify(cleared))
    assert.deepEqual(cleared.refusals?.map((refusal) => refusal.id), [held.id])
    assert.match(cleared.refusals![0]!.message, /remove those first$/)
    assert.deepEqual(await state(product.id), { primary: null, links: [] })
    assert.deepEqual(await state(held.id), { primary: from.id, links: [from.id, kept.id].sort() })
  })

  await t.test('a script, and a writer that finds no category', async () => {
    const to = await category('script')
    const [product, without] = [await linked(), await plain()]
    for (const row of [product, without]) await setPrimaryCategory(db, row.id, to.id)
    assert.deepEqual(await state(product.id), { primary: to.id, links: [to.id] })
    assert.deepEqual(await state(without.id), { primary: to.id, links: [] })
    // Finding nothing leaves a product with any link alone, its primary's own included; without links the primary is cleared.
    for (const row of [product, without]) await setPrimaryCategory(db, row.id, null)
    assert.deepEqual(await state(product.id), { primary: to.id, links: [to.id] })
    assert.deepEqual(await state(without.id), { primary: null, links: [] })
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
    assert.deepEqual(await state(parent.id), { primary: woo, links: [woo] })
    assert.deepEqual(await state(variant.id), { primary: woo, links: [woo] })
    // A product without links gets none from the import.
    const bare = await plain({ externalProductId: BigInt(base + 3) })
    assert.equal((await syncWcProductToIms({ ...common, id: base + 3, sku: bare.sku, name: bare.name, type: 'simple', categories: [{ id: base }] } as never)).success, true)
    assert.deepEqual(await state(bare.id), { primary: woo, links: [] })
  })

  await t.test('the WooCommerce import whose categories the mirror does not know, twice', async () => {
    const base = 8_000_000 + randomInt(1_000_000)
    wcCategories = []
    const only = await linked({ externalProductId: BigInt(base + 1) })
    const more = await linked({ externalProductId: BigInt(base + 2) })
    await db.productCategoryLink.create({ data: { productId: more.id, categoryId: kept.id } })
    const bare = await plain({ externalProductId: BigInt(base + 3), categoryId: from.id })
    const common = { status: 'publish', type: 'simple', regular_price: '0', attributes: [], images: [], meta_data: [], dimensions: {}, categories: [{ id: base + 999 }] }
    for (let round = 0; round < 2; round++) {
      for (const [index, row] of [only, more, bare].entries()) {
        assert.equal((await syncWcProductToIms({ ...common, id: base + 1 + index, sku: row.sku, name: row.name } as never)).success, true)
      }
      assert.deepEqual(await state(only.id), { primary: from.id, links: [from.id] }, `round ${round}`)
      assert.deepEqual(await state(more.id), { primary: from.id, links: [from.id, kept.id].sort() }, `round ${round}`)
      assert.deepEqual(await state(bare.id), { primary: null, links: [] }, `round ${round}`)
    }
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
    // A top category goes: the product takes its next link, a product without links none.
    const gone = await category('gone')
    const [with_, bare] = [await linked({ categoryId: gone.id }), await plain({ categoryId: gone.id })]
    await db.productCategoryLink.create({ data: { productId: with_.id, categoryId: gone.id } })
    assert.equal((await deleteCategory({ id: gone.id })).ok, true)
    assert.deepEqual(await state(with_.id), { primary: from.id, links: [from.id] })
    assert.deepEqual(await state(bare.id), { primary: null, links: [] })
    // Of several links left, the first in the order of the ids.
    const last = await category('gone-last')
    const several = await linked({ categoryId: last.id })
    const others = [from.id, kept.id].sort()
    await db.productCategoryLink.createMany({ data: [last.id, kept.id].map((categoryId) => ({ productId: several.id, categoryId })) })
    assert.equal((await deleteCategory({ id: last.id })).ok, true)
    assert.deepEqual(await state(several.id), { primary: others[0]!, links: others })
  })

  await t.test('every file that writes a product category calls the linking helper', () => {
    // The writers found by reading `categoryId` writes of `products`; a new one belongs here.
    for (const file of [
      'app/actions/products.ts', 'app/actions/import.ts', 'app/actions/categories.ts', 'lib/products/csv-roundtrip/store.ts',
      'lib/connectors/woocommerce/sync/product-sync.ts', 'scripts/backfill-wc-primary-category.ts',
    ]) assert.match(readFileSync(file, 'utf8'), /await (movePrimaryCategories|setPrimaryCategory)\(/, file)
  })
})
