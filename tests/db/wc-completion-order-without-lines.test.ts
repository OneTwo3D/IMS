import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * A store order completed while the IMS order has no lines at all: refused for good (acknowledged, one Sync > Exceptions row), never marked shipped by itself,
 * and fulfilled by a later completion once the order has lines. Delivered the way the order webhook delivers it: import first, then the status sync.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Needs a scratch database; no network. Rows are committed and removed in `after`.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-completion-order-without-lines.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const STAMP = '2026-11-10T10:00:00'
const PAID = '2026-11-10T10:05:00'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  const { syncWcOrderStatus } = await import('../../lib/connectors/woocommerce/sync/order-status')
  const { applyExternalFulfillmentUpdate } = await import('../../lib/fulfillment/external-fulfillment')
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  return { db: db as Any, Prisma, importWcOrder, syncWcOrderStatus, applyExternalFulfillmentUpdate, openWcCompletionRefusalWhere }
}

/** A paid store order imported as processing with no lines, plus a stocked product to add to it later. */
async function seed(t: { after: (fn: () => Promise<void>) => void }) {
  const env = await load()
  const { db, Prisma } = env
  const suffix = randomUUID().slice(0, 8)
  const warehouse = await db.warehouse.create({ data: { code: `NL${suffix}`, name: `nl ${suffix}`, active: true, syncToStore: true, isDefault: true }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `NL-${suffix}`, name: 'nl goods', type: 'SIMPLE' }, select: { id: true, sku: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: new Prisma.Decimal(5), reservedQty: new Prisma.Decimal(0) } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: new Prisma.Decimal(5), remainingQty: new Prisma.Decimal(5), unitCostBase: new Prisma.Decimal(3), receivedAt: new Date('2026-10-01T00:00:00Z') } })
  const wcId = 800_000_000 + Math.floor(Math.random() * 90_000_000)
  const order = (status: string, modified = STAMP): Any => ({
    id: wcId, number: String(wcId), status, currency: 'GBP', total: '0', total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
    date_created_gmt: STAMP, date_modified_gmt: modified, date_paid_gmt: PAID, customer_id: 0,
    billing: { first_name: 'Ada', last_name: 'Test', email: `nl-${suffix}@example.invalid`, country: 'GB' }, shipping: { country: 'GB' },
    payment_method: 'x', payment_method_title: 'X', meta_data: [], tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [], fee_lines: [], line_items: [],
  })
  t.after(async () => {
    const links: Array<{ orderId: string }> = await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } })
    const orderIds = links.map((row) => row.orderId)
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: { in: orderIds } }, { externalId: String(wcId) }] } })
    await purge(db, 'sales_orders', 'id', orderIds)
    const customers: Array<{ id: string }> = await db.customer.findMany({ where: { email: `nl-${suffix}@example.invalid` }, select: { id: true } })
    await purge(db, 'customers', 'id', customers.map((row) => row.id))
    await purge(db, 'products', 'id', [product.id])
    await purge(db, 'warehouses', 'id', [warehouse.id])
  })

  const admitted = { createAdmission: 'preauthorised-by-status-query' } as never
  const imported = await env.importWcOrder(order('processing'), admitted)
  assert.equal(imported.success, true, JSON.stringify(imported))
  const { orderId } = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } })
  assert.equal(await db.salesOrderLine.count({ where: { orderId } }), 0, 'precondition: no lines')

  const deliver = async (payload: Any) => {
    const result = await env.importWcOrder(payload, admitted)
    assert.equal(result.success, true, JSON.stringify(result))
    return env.syncWcOrderStatus(payload)
  }
  const state = async () => {
    const so = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, shipments: { select: { status: true } }, allocations: { select: { id: true } } } })
    const refusals = await db.shoppingSyncLog.findMany({ where: { ...env.openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true } })
    return { so, refusals }
  }
  return { env, orderId, order, deliver, state, product }
}

test('[db] a completion of an order with no lines is refused for good, listed once, and fulfils the order once it has lines', { skip }, async (t) => {
  const fx = await seed(t)
  const before = (await fx.state()).so.status

  for (const modified of ['2026-11-10T10:06:00', '2026-11-10T10:07:00']) {
    const result = await fx.deliver(fx.order('completed', modified))
    assert.equal(result.success, false)
    assert.equal(result.refusal, 'order_has_no_lines')
    assert.equal(result.permanent, true, 'the webhook acknowledges it instead of retrying')
    assert.match(result.error ?? '', /has no lines in IMS/)
  }
  const refused = await fx.state()
  assert.equal(refused.so.status, before)
  assert.equal(refused.so.shipments.length, 0)
  assert.equal(refused.so.allocations.length, 0)
  assert.equal(refused.refusals.length, 1, 'one Sync > Exceptions row')
  assert.equal(refused.refusals[0].payload.refusal, 'order_has_no_lines')

  await fx.env.db.salesOrderLine.create({
    data: { orderId: fx.orderId, productId: fx.product.id, sku: fx.product.sku, description: 'nl goods', qty: new fx.env.Prisma.Decimal(1), unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 },
  })
  const result = await fx.deliver(fx.order('completed', '2026-11-10T10:08:00'))
  assert.equal(result.success, true, JSON.stringify(result))
  const done = await fx.state()
  assert.equal(done.so.status, 'SHIPPED')
  assert.deepEqual(done.so.shipments.map((row: Any) => row.status), ['SHIPPED'])
  assert.equal(done.refusals.length, 0, 'the row closed itself')
})

test('[db] a warehouse despatch of an order with no lines is still an ordinary, retryable failure and ships nothing', { skip }, async (t) => {
  const fx = await seed(t)
  const before = (await fx.state()).so.status
  const outcome = await fx.env.applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: fx.orderId }, targetShipmentStatus: 'SHIPPED' })
  assert.equal(outcome.success, false)
  if (outcome.success) return
  assert.equal(outcome.refusal, 'shipment_creation_failed')
  assert.equal(outcome.permanent, false)
  assert.equal((await fx.state()).so.status, before)
})
