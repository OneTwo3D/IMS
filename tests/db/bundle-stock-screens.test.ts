import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * BUNDLE (KIT) FIGURES ON THE REMAINING SCREENS: dashboard stock counts, Product Profitability, Sales Statistics, Inventory
 * Statistics (and its export) and the scanner's product card. A bundle holds no stock, so each per-product figure comes from its
 * parts, and no stock listing or total carries it. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/bundle-stock-screens.test.ts would have been skipped.')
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

test('bundle figures on the dashboard, reports and scanner card', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { getDashboardData } = await import('@/app/actions/dashboard')
  const { getProductProfitability } = await import('@/app/actions/product-profitability')
  const { getProductSalesStats } = await import('@/app/actions/sales-stats')
  const { getStockOnHand } = await import('@/app/actions/inventory-stats')
  const { loadProductCards } = await import('@/lib/mobile/dto')

  const RUN = `BF${randomUUID().slice(0, 8)}`.toUpperCase()
  const productIds: string[] = []
  const warehouseIds: string[] = []
  const orderIds: string[] = []

  t.after(async () => {
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.productComponent.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
  })

  const warehouse = async (name: string, data: Record<string, unknown> = {}) => {
    const row = await db.warehouse.create({ data: { code: `${RUN}-${name}`, name, ...data }, select: { id: true } })
    warehouseIds.push(row.id)
    return row.id
  }
  const main = await warehouse('A')
  const notForSale = await warehouse('C', { availableForSale: false })

  const counts = async () => {
    const { kpi } = await getDashboardData()
    return { low: kpi.lowStockCount, out: kpi.outOfStockCount }
  }
  /** What creating these products added to the two dashboard counts (tests/db files run one at a time). */
  const added = async (make: () => Promise<unknown>) => {
    const before = await counts()
    await make()
    const after = await counts()
    return { low: after.low - before.low, out: after.out - before.out }
  }

  const product = async (name: string, type: 'SIMPLE' | 'KIT' = 'SIMPLE') => {
    const row = await db.product.create({ data: { sku: `${RUN}-${name}`, name: `${name} fixture`, type }, select: { id: true } })
    productIds.push(row.id)
    return row.id
  }
  const stock = async (productId: string, warehouseId: string, quantity: number, reservedQty = 0) => {
    await db.stockLevel.create({ data: { productId, warehouseId, quantity, reservedQty } })
  }
  const bundle = async (name: string, parts: Array<[string, string]>) => {
    const id = await product(name, 'KIT')
    await db.productComponent.createMany({ data: parts.map(([componentId, qty], sortOrder) => ({ productId: id, componentId, qty, sortOrder })) })
    return id
  }

  const motor = await product('MOTOR')
  const lane = await product('LANE')
  const none = await product('NONE')
  await stock(motor, main, 100, 10)
  await stock(motor, notForSale, 40)
  await stock(lane, main, 8)

  let limited = ''
  let short = ''
  let plenty = ''
  let plain = ''

  await t.test('dashboard: a bundle is low or out by what its parts allow', async () => {
    // 90 motors free and 8 lanes at 2 each: 4 whole bundles.
    assert.deepEqual(await added(async () => { limited = await bundle('K-LIMITED', [[motor, '1'], [lane, '2']]) }), { low: 1, out: 0 })
    assert.deepEqual(await added(async () => { short = await bundle('K-SHORT', [[motor, '1'], [none, '1']]) }), { low: 0, out: 1 })
    assert.deepEqual(await added(async () => { plenty = await bundle('K-PLENTY', [[motor, '1']]) }), { low: 0, out: 0 })
    assert.deepEqual(await added(async () => {
      plain = await product('PLAIN')
      await stock(plain, main, 7, 4)
    }), { low: 1, out: 0 }, 'a plain product is counted as before')
  })

  await t.test('Product Profitability: Stock (and so "hide out of stock")', async () => {
    const rows = new Map((await getProductProfitability()).rows.map((row) => [row.productId, row.totalStock]))
    assert.equal(rows.get(limited), 4)
    assert.equal(rows.get(short), 0)
    assert.equal(rows.get(plenty), 90)
    assert.equal(rows.get(plain), 7, 'on hand, as before')
    assert.equal(rows.get(motor), 140)
  })

  await t.test('Sales Statistics: Qty Available, with On Hand and Allocated still the bundle\'s own', async () => {
    const order = await db.salesOrder.create({
      data: { status: 'COMPLETED', customerName: `${RUN} customer`, accountingInvoiceId: `${RUN}-inv`, subtotalBase: 40, totalBase: 40, subtotalForeign: 40, totalForeign: 40, currency: 'GBP', fxRateToBase: 1 },
      select: { id: true },
    })
    orderIds.push(order.id)
    for (const productId of [limited, short, plain]) {
      await db.salesOrderLine.create({ data: { orderId: order.id, productId, sku: `${RUN}-line`, description: 'line', qty: 1, unitPriceBase: 10, totalBase: 10, unitPriceForeign: 10, totalForeign: 10 } })
    }
    const rows = new Map((await getProductSalesStats()).rows.map((row) => [row.productId, row]))
    assert.equal(rows.get(limited)?.availableStock, 4)
    assert.equal(rows.get(short)?.availableStock, 0)
    assert.equal(rows.get(limited)?.currentStock, 0)
    assert.equal(rows.get(limited)?.reservedQty, 0)
    assert.equal(rows.get(plain)?.availableStock, 3)
  })

  await t.test('Inventory Statistics and its export: a bundle is not listed, so no total counts its parts twice', async () => {
    // An empty row left on a bundle (a product that became one), and one that still books a quantity.
    await stock(limited, main, 0)
    await stock(plenty, main, 2)
    const rows = (await getStockOnHand()).filter((row) => productIds.includes(row.productId))
    assert.equal(rows.some((row) => row.productId === limited), false)
    assert.equal(rows.find((row) => row.productId === plenty)?.quantity, 2, 'a booked quantity is not hidden')
    assert.equal(rows.find((row) => row.productId === plain)?.available, 3)
    await db.stockLevel.deleteMany({ where: { productId: { in: [limited, plenty] } } })
  })

  await t.test('scanner card: a bundle\'s free figure comes from its parts, its on hand stays 0', async () => {
    const [a, b, c] = await loadProductCards([limited, short, plain])
    assert.deepEqual(a?.stock.filter((row) => warehouseIds.includes(row.warehouseId)), [{ warehouseId: main, code: `${RUN}-A`, name: 'A', qty: '0', available: '4' }])
    assert.deepEqual(b?.stock, [])
    assert.deepEqual(c?.stock, [{ warehouseId: main, code: `${RUN}-A`, name: 'A', qty: '7', available: '3' }])
  })
})
