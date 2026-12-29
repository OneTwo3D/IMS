import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * BUNDLE (KIT) STOCK FIGURES AGAINST A REAL DATABASE: a bundle holds no stock rows, so the list, the variant table, the product
 * page card, the order form and the CSV export must all work its figure out from the parts, warehouse by warehouse.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/bundle-stock.test.ts would have been skipped.')
}

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireApiAuth: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('bundle stock on a real database', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { listProducts, getProduct, getKitStock } = await import('@/app/actions/products')
  const { getScopedStockLevelMap } = await import('@/app/actions/stock')
  const { GET: exportProducts } = await import('@/app/api/export/products/route')
  const { parseCsv } = await import('@/lib/csv')

  const RUN = `BS${randomUUID().slice(0, 8)}`.toUpperCase()
  const productIds: string[] = []
  const warehouseIds: string[] = []
  const switchKey = 'return_condition_check_enabled'
  const switchBefore = await db.setting.findUnique({ where: { key: switchKey } })

  t.after(async () => {
    await db.productComponent.deleteMany({ where: { OR: [{ productId: { in: productIds } }, { componentId: { in: productIds } }] } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    if (switchBefore) await db.setting.update({ where: { key: switchKey }, data: { value: switchBefore.value } })
    else await db.setting.deleteMany({ where: { key: switchKey } })
  })

  const warehouse = async (name: string, data: Record<string, unknown> = {}) => {
    const row = await db.warehouse.create({ data: { code: `${RUN}-${name}`, name, ...data }, select: { id: true } })
    warehouseIds.push(row.id)
    return row.id
  }
  const main = await warehouse('A')
  const second = await warehouse('B')
  const notForSale = await warehouse('C', { availableForSale: false })
  const closed = await warehouse('D', { active: false })
  const quarantine = await warehouse('Q', { type: 'QUARANTINE', availableForSale: false })

  const product = async (name: string, type: 'SIMPLE' | 'KIT' | 'VARIABLE' | 'VARIANT' | 'NON_INVENTORY' | 'BOM' = 'SIMPLE', data: Record<string, unknown> = {}) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${name}`, name: `${name} fixture`, type, ...data }, select: { id: true } })
    productIds.push(row.id)
    return row.id
  }
  const recipe = async (productId: string, parts: Array<[string, string]>) => {
    await db.productComponent.createMany({ data: parts.map(([componentId, qty], sortOrder) => ({ productId, componentId, qty, sortOrder })) })
  }
  const stock = async (productId: string, warehouseId: string, quantity: number, reservedQty = 0) => {
    await db.stockLevel.upsert({
      where: { productId_warehouseId: { productId, warehouseId } },
      create: { productId, warehouseId, quantity, reservedQty },
      update: { quantity, reservedQty },
    })
  }

  const motor = await product('MOTOR')
  const lane = await product('LANE', 'BOM')
  const glue = await product('GLUE')
  const leaflet = await product('LEAFLET', 'NON_INVENTORY')
  const apart = await product('APART')
  const held = await product('HELD')
  const gone = await product('GONE', 'SIMPLE', { lifecycleStatus: 'ARCHIVED', active: false })
  await stock(motor, main, 6)
  await stock(lane, main, 12)
  await stock(glue, main, 2)
  await stock(apart, second, 9)
  await stock(held, notForSale, 5)
  await stock(held, quarantine, 5)
  await stock(held, closed, 5)
  await stock(gone, main, 5)

  const bundle = async (name: string, parts: Array<[string, string]>, data: Record<string, unknown> = {}, type: 'KIT' = 'KIT') => {
    const id = await product(name, type, data)
    if (parts.length) await recipe(id, parts)
    return id
  }
  const basic = await bundle('K-BASIC', [[motor, '1'], [lane, '1']])
  await bundle('K-SPLIT', [[motor, '1'], [apart, '1']])
  const onlyHeld = await bundle('K-HELD', [[held, '1']])
  await bundle('K-FRACTION', [[glue, '0.25']])
  await bundle('K-LEAFLET', [[motor, '2'], [leaflet, '1']])
  const inner = await bundle('K-INNER', [[motor, '1'], [lane, '1']])
  await bundle('K-OUTER', [[inner, '2'], [motor, '1']])
  await bundle('K-EMPTY', [])
  const loopA = await bundle('K-LOOPA', [])
  const loopB = await bundle('K-LOOPB', [[loopA, '1']])
  await recipe(loopA, [[loopB, '1']])
  await bundle('K-ARCHIVED', [[gone, '1']])

  const parent = await product('PARENT', 'VARIABLE')
  const simpleChild = await product('PARENT-S', 'VARIANT', { parentId: parent })
  const bundleChild = await bundle('PARENT-K', [[motor, '1']], { parentId: parent })
  await stock(simpleChild, main, 3)
  const onlyBundles = await product('PARENT2', 'VARIABLE')
  await bundle('PARENT2-K', [[lane, '1']], { parentId: onlyBundles })

  const listed = async (params: Record<string, unknown> = {}) => {
    const result = await listProducts({ search: RUN, type: 'ALL', pageSize: 100, ...params })
    return new Map(result.products.map((row) => [row.sku.slice(RUN.length + 1), row]))
  }

  await t.test('list: whole bundles from the parts, warehouse by warehouse', async () => {
    const rows = await listed()
    const available = (name: string) => rows.get(name)?.availableStock
    assert.equal(available('K-BASIC'), '6.00', '6 motors and 12 lane kits')
    assert.equal(available('K-SPLIT'), '0.00', 'parts in two warehouses are not combined')
    assert.equal(available('K-HELD'), '0.00', 'stock only in quarantine, not-for-sale and inactive warehouses')
    assert.equal(available('K-FRACTION'), '8.00', '2 of a part used 0.25 at a time')
    assert.equal(available('K-LEAFLET'), '3.00', 'a non-inventory part is skipped')
    assert.equal(available('K-OUTER'), '2.00', 'nested: 3 motors and 2 lane kits each')
    assert.equal(available('K-EMPTY'), '0.00')
    assert.equal(available('K-LOOPA'), '0.00')
    assert.equal(available('K-ARCHIVED'), '0.00', 'an archived part, as the shop push counts it')
    assert.equal(rows.get('K-BASIC')?.bundleFromParts, true)
    assert.equal(rows.get('K-BASIC')?.totalStock, '0.00', 'no physical stock of its own')
    assert.equal(rows.get('MOTOR')?.bundleFromParts, undefined)
    assert.equal(rows.get('MOTOR')?.availableStock, '6.00')
  })

  await t.test('list: a variable parent holds only its stocked variations', async () => {
    const rows = await listed()
    assert.equal(rows.get('PARENT')?.totalStock, '3.00')
    assert.equal(rows.get('PARENT')?.availableStock, '3.00')
    assert.equal(rows.get('PARENT')?.bundleVariantCount, 1)
    assert.equal(rows.get('PARENT')?.variantCount, 2)
    assert.equal(rows.get('PARENT2')?.bundleVariantCount, 1)
    assert.equal(rows.get('PARENT2')?.variantCount, 1)
  })

  await t.test('list: sorting by stock uses the figure a bundle shows', async () => {
    const order = [...(await listed({ sort: 'totalStock', dir: 'desc' })).keys()]
    assert.ok(order.indexOf('K-FRACTION') < order.indexOf('MOTOR'), '8 sorts above 6')
    assert.ok(order.indexOf('K-BASIC') < order.indexOf('PARENT'), '6 sorts above 3')
  })

  await t.test('product page: detail, variant table and card agree', async () => {
    assert.equal((await getProduct(basic))?.availableStock, '6.00')
    const detail = await getProduct(parent)
    const child = detail?.variants.find((v) => v.id === bundleChild)
    assert.equal(child?.availableStock, '6.00')
    assert.equal(child?.bundleFromParts, true)
    assert.equal(detail?.totalStock, '0.00', 'the parent has no stock of its own; unchanged')
    assert.equal(detail?.bundleVariantCount, 1)

    await stock(motor, notForSale, 4)
    await stock(lane, notForSale, 4)
    const card = (await getKitStock(basic)).filter((row) => warehouseIds.includes(row.warehouseId))
    const row = (id: string) => card.find((entry) => entry.warehouseId === id)
    assert.equal(row(main)?.calculatedQty, 6)
    assert.equal(row(main)?.counted, true)
    assert.equal(row(notForSale)?.calculatedQty, 4, 'listed')
    assert.equal(row(notForSale)?.counted, false, 'but not counted')
    assert.equal(row(closed), undefined)
    assert.equal((await getProduct(basic))?.availableStock, '6.00')
  })

  await t.test('order form: the per-warehouse stock map carries the bundle figure', async () => {
    const map = await getScopedStockLevelMap({ productIds: [basic, motor] })
    assert.deepEqual(map[basic]?.[main], { total: 0, available: 6 })
    assert.equal(map[basic]?.[notForSale]?.available, 0)
    assert.equal(map[motor]?.[main]?.available, 6)
    const one = await getScopedStockLevelMap({ productIds: [basic], warehouseIds: [main] })
    assert.deepEqual(Object.keys(one[basic] ?? {}), [main])
  })

  await t.test('products CSV: the bundle figure is in its own column, never in totalStock', async () => {
    const csv = parseCsv(await (await exportProducts(new Request('http://localhost/api/export/products'))).text())
    const row = (name: string) => csv.find((entry) => entry.sku === `${RUN}-${name}`)
    assert.equal(row('K-BASIC')?.bundleAvailable, '6.00')
    assert.equal(row('K-BASIC')?.totalStock, '0.00')
    assert.equal(row('MOTOR')?.bundleAvailable, '')
  })

  await t.test('quarantine stock never counts, even in a warehouse still marked for sale', async () => {
    await db.warehouse.update({ where: { id: quarantine }, data: { availableForSale: true } })
    await db.setting.upsert({ where: { key: switchKey }, create: { key: switchKey, value: 'true' }, update: { value: 'true' } })
    assert.equal((await listed()).get('K-HELD')?.availableStock, '0.00')
    assert.equal((await getKitStock(onlyHeld)).find((row) => row.warehouseId === quarantine)?.counted, false)
  })

  await t.test('reserved part stock is not free', async () => {
    await stock(motor, main, 6, 2)
    assert.equal((await listed()).get('K-BASIC')?.availableStock, '4.00')
    assert.equal((await getKitStock(basic)).find((row) => row.warehouseId === main)?.calculatedQty, 4)
    await stock(motor, main, 6, 0)
  })

})
