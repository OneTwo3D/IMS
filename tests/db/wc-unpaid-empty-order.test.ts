import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * An order built by hand in the shop: first delivered unpaid with no lines, then with its line, on a real database.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Needs a scratch database; no network. Rows are committed and removed in `after`.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-unpaid-empty-order.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  return { db: db as Any, importWcOrder }
}

test('[db] an unpaid order first delivered with no lines is left out, and the next delivery imports it once with its line', { skip }, async (t) => {
  const { db, importWcOrder } = await load()
  const suffix = randomUUID().slice(0, 8)
  const wcId = 700_000_000 + Math.floor(Math.random() * 90_000_000)
  const email = `ue-${suffix}@example.invalid`
  const product = await db.product.create({ data: { sku: `UE-${suffix}`, name: 'ue goods', type: 'SIMPLE' }, select: { id: true, sku: true } })
  const warehouse = await db.warehouse.create({ data: { code: `UE${suffix}`, name: `ue ${suffix}`, active: true, syncToStore: true, isDefault: true }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 5, reservedQty: 0 } })
  const links = () => db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } }) as Promise<Array<{ orderId: string }>>
  t.after(async () => {
    const orderIds = (await links()).map((row) => row.orderId)
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: { in: orderIds } }, { externalId: String(wcId) }] } })
    await purge(db, 'sales_orders', 'id', orderIds)
    const customers: Array<{ id: string }> = await db.customer.findMany({ where: { email }, select: { id: true } })
    await purge(db, 'customers', 'id', customers.map((row) => row.id))
    await purge(db, 'products', 'id', [product.id])
    await purge(db, 'warehouses', 'id', [warehouse.id])
  })

  const line = { id: wcId + 1, name: 'ue goods', product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku: product.sku, price: 10, taxes: [], meta_data: [] }
  const delivery = (lines: Any[], modified: string): Any => ({
    id: wcId, number: String(wcId), status: 'pending', currency: 'GBP', total: String(10 * lines.length), total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
    date_created_gmt: '2026-11-10T10:00:00', date_modified_gmt: modified, date_paid_gmt: null, customer_id: 0,
    billing: { first_name: 'Ada', last_name: 'Test', email, country: 'GB' }, shipping: { country: 'GB' },
    payment_method: 'x', payment_method_title: 'X', meta_data: [], tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [], fee_lines: [], line_items: lines,
  })
  const admitted = { createAdmission: 'preauthorised-by-status-query' } as const

  const first = await importWcOrder(delivery([], '2026-11-10T10:00:00'), admitted)
  assert.equal(first.success, true, JSON.stringify(first))
  assert.equal(first.leftOut, 'unpaid_without_lines')
  assert.deepEqual(await links(), [], 'no order')
  assert.equal(await db.customer.count({ where: { email } }), 0, 'and no customer')

  // The same modified second (WooCommerce's resolution): nothing remembers the first delivery.
  const second = await importWcOrder(delivery([line], '2026-11-10T10:00:00'), admitted)
  assert.equal(second.success, true, JSON.stringify(second))
  const held = await links()
  assert.equal(held.length, 1)
  const lines: Array<{ productId: string; qty: unknown }> = await db.salesOrderLine.findMany({ where: { orderId: held[0].orderId }, select: { productId: true, qty: true } })
  assert.deepEqual(lines.map((row) => [row.productId, Number(row.qty)]), [[product.id, 1]])

  // An order IMS holds takes the update path, empty or not.
  const third = await importWcOrder(delivery([], '2026-11-10T10:01:00'), admitted)
  assert.equal(third.success, true, JSON.stringify(third))
  assert.equal(third.leftOut, undefined)
  assert.equal(third.orderId, held[0].orderId)
})
