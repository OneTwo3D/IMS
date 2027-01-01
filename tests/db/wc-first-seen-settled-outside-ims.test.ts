import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * o3d-hqvrp.92, on a real database: an order IMS first sees AFTER its sale was settled outside IMS.
 *
 *   completed / shipped-mapped  the goods already left through the incumbent. IMS consumes the stock and posts the cost as an out-of-band
 *                               despatch (on-hand down, FIFO layer consumed, SALE_DISPATCH movement, COGS), and never asks a warehouse to
 *                               pick it. The stock level WooCommerce is pushed (quantity - reservedQty) is therefore the REDUCED one.
 *   refunded                    stays refundable (PROCESSING, not CANCELLED), holds no allocation and is fenced from the warehouse; the
 *                               refund sweep's writer records its refund, so the sale/refund pair can reach the ledger.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Needs a scratch database; no network. Rows are committed (the import opens its own
 * transactions) and removed in `after`.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

/** The store's status selection is not what is under test: the order is admitted as the by-status backfill query admits it. */
const ADMITTED = { createAdmission: 'preauthorised-by-status-query' } as const

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-first-seen-settled-outside-ims.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  const { wmsCreateEligibleOrderWhere } = await import('../../lib/domain/wms/create-eligibility')
  return { db: db as Any, Prisma, importWcOrder, wmsCreateEligibleOrderWhere }
}

type Fixture = Awaited<ReturnType<typeof seed>>

async function seed(env: Awaited<ReturnType<typeof load>>, onHand = 10) {
  const { db, Prisma } = env
  const D = (v: number | string) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().slice(0, 8)
  // Only this test's warehouse may be the store's default, so the import ships from it.
  const warehouse = await db.warehouse.create({ data: { code: `F92${suffix}`, name: `f92 ${suffix}`, active: true, syncToStore: true, isDefault: false }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `F92-${suffix}`, name: `f92 ${suffix}`, type: 'SIMPLE' }, select: { id: true, sku: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: D(onHand), reservedQty: D(0) } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: D(onHand), remainingQty: D(onHand), unitCostBase: D(3), receivedAt: new Date(Date.now() - 40 * 86_400_000) } })
  const wcId = 800_000_000 + Math.floor(Math.random() * 90_000_000)
  return { suffix, warehouseId: warehouse.id as string, productId: product.id as string, sku: product.sku as string, wcId }
}

/** Record (or, with null, leave absent) the instant the opening stock was taken, the way the first-load apply does. Removed after the test. */
async function withCutoff(env: Awaited<ReturnType<typeof load>>, t: { after: (fn: () => Promise<void>) => void }, iso: string | null) {
  const { db } = env
  if (iso === null) return
  await db.firstLoadApplyRun.deleteMany({ where: { manifestDigest: { startsWith: 'f92-' } } })
  await db.firstLoadApplyRun.create({ data: { version: 1, manifestDigest: `f92-${randomUUID()}`, runId: `f92-${randomUUID()}`, status: 'APPLIED', facts: { openingStockCutoffAt: iso } } })
  t.after(async () => { await db.firstLoadApplyRun.deleteMany({ where: { manifestDigest: { startsWith: 'f92-' } } }) })
}

const CUTOFF = '2026-11-05T00:00:00.000Z'
const BEFORE_CUTOFF = '2026-11-01T09:00:00'
const AFTER_CUTOFF = '2026-11-10T11:00:00'

function wcOrder(fx: Fixture, status: string, qty = 2, extra: Record<string, unknown> = {}): Any {
  const stamp = '2026-11-10T10:00:00'
  return {
    id: fx.wcId, number: String(fx.wcId), status, currency: 'GBP', total: String(qty * 10), total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
    date_created_gmt: stamp, date_modified_gmt: stamp, date_paid_gmt: stamp, date_completed_gmt: null, customer_id: 0,
    billing: { first_name: 'Ada', last_name: 'Test', email: `f92-${fx.suffix}@example.invalid`, country: 'GB' }, shipping: { country: 'GB' },
    payment_method: 'bacs', payment_method_title: 'BACS',
    meta_data: [], tax_lines: [], shipping_lines: [], fee_lines: [], coupon_lines: [], refunds: [],
    line_items: [{ id: fx.wcId + 1, name: 'f92', product_id: 1, variation_id: 0, quantity: qty, subtotal: String(qty * 10), subtotal_tax: '0', total: String(qty * 10), total_tax: '0', sku: fx.sku, price: 10, taxes: [], meta_data: [] }],
    ...extra,
  }
}

/** A shop refund of both units of the fixture's single line. */
function shopRefund(fx: Fixture, at: string, qty = 2): Any {
  return {
    id: fx.wcId + 7, parent_id: fx.wcId, date_created: at, date_created_gmt: at, amount: `${qty * 10}.00`, reason: 'f92', refunded_by: 1, refunded_payment: true, meta_data: [],
    line_items: [{ id: fx.wcId + 8, name: 'f92', product_id: 1, variation_id: 0, quantity: -qty, tax_class: '', subtotal: `-${qty * 10}.00`, subtotal_tax: '0', total: `-${qty * 10}.00`, total_tax: '0', sku: fx.sku, meta_data: [{ key: '_refunded_item_id', value: String(fx.wcId + 1) }], refund_total: qty * 10, taxes: [] }],
  }
}

async function cleanup(env: Awaited<ReturnType<typeof load>>, fx: Fixture) {
  const { db } = env
  const links: Array<{ orderId: string }> = await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(fx.wcId) }, select: { orderId: true } })
  const orderIds = links.map((row) => row.orderId)
  if (orderIds.length > 0) {
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: { in: orderIds } }, { externalId: String(fx.wcId) }] } })
    await purge(db, 'sales_orders', 'id', orderIds)
  }
  const customers: Array<{ id: string }> = await db.customer.findMany({ where: { email: `f92-${fx.suffix}@example.invalid` }, select: { id: true } })
  await purge(db, 'customers', 'id', customers.map((row) => row.id))
  await purge(db, 'products', 'id', [fx.productId])
  await purge(db, 'warehouses', 'id', [fx.warehouseId])
}

test('[db] a completed first-seen order consumes on-hand, books COGS, is never a WMS candidate, and the stock push level is the reduced one (o3d-hqvrp.92)', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder, wmsCreateEligibleOrderWhere } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)

  const result = await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: AFTER_CUTOFF }), ADMITTED)
  assert.ok(result.success && result.orderId, JSON.stringify(result))
  const orderId = result.orderId as string

  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, outsideImsFulfilmentAt: true, refundStatus: true } })
  assert.equal(order.status, 'SHIPPED', 'promoted through the shipment, not written as a post-dispatch status')
  assert.ok(order.outsideImsFulfilmentAt, 'marked as settled outside IMS')

  // On-hand consumed, nothing left reserved: the level the stock push writes (quantity - reservedQty) is 8, not 10.
  const level = await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
  assert.equal(Number(level.quantity), 8, 'on-hand went down by the despatched quantity')
  assert.equal(Number(level.reservedQty), 0, 'nothing is left reserved for goods that already left')
  assert.equal(Number(level.quantity) - Number(level.reservedQty), 8, 'the stock push level (quantity - reservedQty) is the reduced one')

  // FIFO consumed and the cost of sales posted.
  const layer = await db.costLayer.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
  assert.equal(Number(layer.remainingQty), 8, 'the FIFO layer was consumed')
  const movements = await db.stockMovement.findMany({ where: { productId: fx.productId, type: 'SALE_DISPATCH' }, select: { id: true } })
  assert.equal(movements.length, 1, 'one SALE_DISPATCH movement')
  assert.equal(await db.cogsEntry.count({ where: { movementId: { in: movements.map((m: { id: string }) => m.id) } } }), 1, 'COGS was posted')

  // Never a warehouse create candidate, and nothing was sent.
  assert.equal(await db.wmsOrderPushLink.count({ where: { orderId } }), 0, 'no warehouse push link')
  assert.equal(await db.salesOrder.count({ where: { id: orderId, ...wmsCreateEligibleOrderWhere([fx.warehouseId]) } }), 0, 'not selected by the create predicate')

  // Replaying the delivery is idempotent: no second consumption.
  const again = await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: '2026-11-10T11:00:00' }), ADMITTED)
  assert.equal(again.success, true, JSON.stringify(again))
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 8)
  assert.equal(await db.stockMovement.count({ where: { productId: fx.productId, type: 'SALE_DISPATCH' } }), 1)

  const logs = await db.activityLog.findMany({ where: { entityId: orderId, action: { startsWith: 'wc_import_first_seen' } }, select: { action: true, level: true } })
  assert.ok(logs.some((l: { action: string; level: string }) => l.action === 'wc_import_first_seen_despatched' && l.level === 'INFO'), 'logged at INFO on the order')
})

test('[db] with no stock the first-seen completed order does NOT hold the sweep cursor: the import succeeds, the owed despatch is on the exceptions list, and the bounded retry books it once stock arrives', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder, wmsCreateEligibleOrderWhere } = env
  const fx = await seed(env, 0)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 3, { date_completed_gmt: AFTER_CUTOFF })

  const first = await importWcOrder(payload, ADMITTED)
  assert.equal(first.success, true, 'acknowledged: an owed despatch must not hold the cursor')
  const orderId = first.orderId as string
  assert.ok(orderId)
  assert.notEqual((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(await db.salesOrder.count({ where: { id: orderId, ...wmsCreateEligibleOrderWhere([fx.warehouseId]) } }), 0, 'never a WMS candidate')
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const rows = await db.shoppingSyncLog.findMany({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true } })
  assert.equal(rows.length, 1, 'one open Sync > Exceptions entry')
  assert.equal(rows[0].payload.refusal, 'insufficient_physical_stock')

  // Redelivery does not re-run the booking or stack rows: the retry job owns it.
  await importWcOrder(payload, ADMITTED)
  assert.equal(await db.shoppingSyncLog.count({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId } }), 1)
  assert.equal((await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true } })).payload.occurrences, 1)

  // Still no stock: the retry counts an attempt and leaves it owed.
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  const stillNone = await retryOwedOutsideImsDespatches(20, live)
  assert.equal(stillNone.stillOwed >= 1, true, JSON.stringify(stillNone))

  // Stock arrives: the next pass books it.
  await db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { quantity: new Prisma.Decimal('10') } })
  await db.costLayer.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { remainingQty: new Prisma.Decimal('10'), receivedQty: new Prisma.Decimal('10') } })
  const booked = await retryOwedOutsideImsDespatches(20, live, new Date(Date.now() + 2 * 3_600_000))
  assert.equal(booked.booked >= 1, true, JSON.stringify(booked))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 7)
  assert.equal(await db.shoppingSyncLog.count({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId } }), 0, 'the exceptions entry closed itself')
})

test('[db] an owed despatch that never gets stock ends in a visible terminal state after the attempt cap', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 0)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 1, { date_completed_gmt: AFTER_CUTOFF })
  const first = await importWcOrder(payload, ADMITTED)
  const orderId = first.orderId as string
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const { retryOwedOutsideImsDespatches, OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const row = await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { id: true, payload: true } })
  await db.shoppingSyncLog.update({ where: { id: row.id }, data: { payload: { ...row.payload, retryAttempts: OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } } })
  const out = await retryOwedOutsideImsDespatches(20, async () => ({ order: payload }))
  assert.equal(out.terminal >= 1, true, JSON.stringify(out))
  const after = await db.shoppingSyncLog.findFirstOrThrow({ where: { id: row.id }, select: { payload: true, errorMessage: true } })
  assert.equal(after.payload.terminal, true)
  assert.match(after.errorMessage, /Gave up retrying/)
  // No longer retried.
  const again = await retryOwedOutsideImsDespatches(20, async () => ({ order: payload }))
  assert.equal(again.scanned, 0)
})

test('[db] a first-seen completed order without lines gives up saying so, not that stock is missing', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 0, { date_completed_gmt: AFTER_CUTOFF, line_items: [] })
  const first = await importWcOrder(payload, ADMITTED)
  assert.ok(first.success && first.orderId, JSON.stringify(first))
  const orderId = first.orderId as string
  assert.equal(await db.salesOrderLine.count({ where: { orderId } }), 0, 'precondition: no lines')
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const { retryOwedOutsideImsDespatches, OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const row = await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { id: true, payload: true } })
  assert.equal(row.payload.refusal, 'order_has_no_lines')
  await db.shoppingSyncLog.update({ where: { id: row.id }, data: { payload: { ...row.payload, retryAttempts: OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } } })
  await retryOwedOutsideImsDespatches(20, async () => ({ order: payload }))
  const after = await db.shoppingSyncLog.findFirstOrThrow({ where: { id: row.id }, select: { payload: true, errorMessage: true } })
  assert.equal(after.payload.terminal, true)
  assert.match(after.errorMessage, /Gave up retrying .*the order has no lines in IMS/)
  assert.doesNotMatch(after.errorMessage, /stock/)
})

test('[db] after the give-up Sync > Exceptions shows the give-up text, and a redelivered completion books an order that has got lines', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 0, { date_completed_gmt: AFTER_CUTOFF, line_items: [] })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  assert.ok(orderId)
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const { loadOpenWcCompletionRefusals } = await import('../../lib/connectors/woocommerce/sync/completion-refusal')
  const { retryOwedOutsideImsDespatches, OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const row = await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { id: true, payload: true } })
  await db.shoppingSyncLog.update({ where: { id: row.id }, data: { payload: { ...row.payload, retryAttempts: OUTSIDE_IMS_DESPATCH_MAX_ATTEMPTS } } })
  await retryOwedOutsideImsDespatches(20, async () => ({ order: payload }))
  const listed = async () => (await loadOpenWcCompletionRefusals()).find((entry) => entry.orderId === orderId)
  assert.match((await listed())!.error, /^Gave up retrying .*the order has no lines in IMS/)

  // A redelivery while there are still no lines changes nothing.
  const status = async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status
  await importWcOrder(payload, ADMITTED)
  assert.match((await listed())!.error, /^Gave up retrying/)

  await db.salesOrderLine.create({
    data: { orderId, productId: fx.productId, sku: fx.sku, description: 'f92', qty: new Prisma.Decimal(1), unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 },
  })
  const again = await importWcOrder({ ...payload, date_modified_gmt: '2026-11-12T10:00:00' }, ADMITTED)
  assert.equal(again.success, true, JSON.stringify(again))
  assert.equal(await status(), 'SHIPPED')
  assert.equal(await listed(), undefined)
  assert.equal(await db.stockMovement.count({ where: { productId: fx.productId, type: 'SALE_DISPATCH' } }), 1)
  // And again, as the webhook's status sync and any later delivery would: booked once.
  const { syncWcOrderStatus } = await import('../../lib/connectors/woocommerce/sync/order-status')
  await syncWcOrderStatus(payload)
  await importWcOrder(payload, ADMITTED)
  assert.equal(await db.stockMovement.count({ where: { productId: fx.productId, type: 'SALE_DISPATCH' } }), 1)
})

test('[db] a first-seen completed order without lines is booked by the retry once it has lines, with no new delivery', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 0, { date_completed_gmt: AFTER_CUTOFF, line_items: [] })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  assert.ok(orderId)
  // Added in IMS (Edit order): the shop sends nothing.
  await db.salesOrderLine.create({
    data: { orderId, productId: fx.productId, sku: fx.sku, description: 'f92', qty: new Prisma.Decimal(1), unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 },
  })
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  await retryOwedOutsideImsDespatches(20, async () => ({ order: payload }))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
})

test('[db] a completed order dated BEFORE the opening-stock instant has no stock effect; one with no instant on record has none either (fail closed)', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder, wmsCreateEligibleOrderWhere } = env
  for (const scenario of [{ name: 'before the instant', cutoff: CUTOFF as string | null, completed: BEFORE_CUTOFF }, { name: 'no instant recorded', cutoff: null, completed: AFTER_CUTOFF }]) {
    const fx = await seed(env, 10)
    const cleanupLater = () => cleanup(env, fx)
    try {
      const cut = await db.firstLoadApplyRun.count()
      assert.equal(cut, 0, 'precondition: no run record')
      if (scenario.cutoff) await db.firstLoadApplyRun.create({ data: { version: 1, manifestDigest: `f92-${randomUUID()}`, runId: `f92-${randomUUID()}`, status: 'APPLIED', facts: { openingStockCutoffAt: scenario.cutoff } } })
      const result = await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: scenario.completed, date_paid_gmt: scenario.completed, date_created_gmt: scenario.completed }), ADMITTED)
      assert.ok(result.success && result.orderId, `${scenario.name}: ${JSON.stringify(result)}`)
      const orderId = result.orderId as string
      const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, outsideImsFulfilmentAt: true } })
      assert.equal(order.status, 'COMPLETED', `${scenario.name}: recorded with its own status`)
      assert.ok(order.outsideImsFulfilmentAt)
      const level = await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
      assert.equal(Number(level.quantity), 10, `${scenario.name}: on-hand untouched`)
      assert.equal(Number(level.reservedQty), 0, `${scenario.name}: nothing reserved`)
      assert.equal(await db.orderAllocation.count({ where: { orderId } }), 0)
      assert.equal(await db.stockMovement.count({ where: { productId: fx.productId } }), 0, `${scenario.name}: no movement`)
      assert.equal(await db.shipment.count({ where: { orderId } }), 0)
      assert.equal(Number((await db.costLayer.findFirstOrThrow({ where: { productId: fx.productId } })).remainingQty), 10, `${scenario.name}: FIFO untouched`)
      assert.equal(await db.salesOrder.count({ where: { id: orderId, ...wmsCreateEligibleOrderWhere([fx.warehouseId]) } }), 0)
      // And a replay does not consume either.
      await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: scenario.completed, date_paid_gmt: scenario.completed, date_created_gmt: scenario.completed }), ADMITTED)
      assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 10)
    } finally {
      await cleanupLater()
      await db.firstLoadApplyRun.deleteMany({ where: { manifestDigest: { startsWith: 'f92-' } } })
    }
  }
  void t
})

test('[db] the reallocation sweep and the backorder allocator never select an order settled outside IMS (refunded, historical or awaiting its booking)', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  const result = await importWcOrder(wcOrder(fx, 'refunded', 2), ADMITTED)
  const orderId = result.orderId as string
  const { REALLOCATION_SWEEP_SELECTION } = await import('../../lib/fulfillment/reallocation-sweep-selection')
  assert.equal(await db.salesOrder.count({ where: { id: orderId, ...REALLOCATION_SWEEP_SELECTION } }), 0, 'not selected by the reallocation sweep')
  // CONTROL: the same order without the marker is selected, so the exclusion is what the test measures.
  await db.salesOrder.update({ where: { id: orderId }, data: { outsideImsFulfilmentAt: null } })
  assert.equal(await db.salesOrder.count({ where: { id: orderId, ...REALLOCATION_SWEEP_SELECTION } }), 1, 'CONTROL: selected without the marker')
  await db.salesOrder.update({ where: { id: orderId }, data: { outsideImsFulfilmentAt: new Date() } })
  // The backorder allocator: replenishing the product allocates nothing to it.
  const { allocateBackordersForProducts } = await import('../../lib/fulfillment/backorder-allocator')
  await allocateBackordersForProducts([fx.productId], { source: 'purchase_receipt' })
  assert.equal(await db.orderAllocation.count({ where: { orderId } }), 0, 'the backorder allocator left it alone')
  // CONTROL: without the marker the allocator does allocate it.
  await db.salesOrder.update({ where: { id: orderId }, data: { outsideImsFulfilmentAt: null } })
  await allocateBackordersForProducts([fx.productId], { source: 'purchase_receipt' })
  assert.ok(await db.orderAllocation.count({ where: { orderId } }) > 0, 'CONTROL: allocated without the marker')
})

test('[db] partial stock is owed, not permanent: the reservation is released, the row stays retryable, and a first partial receipt does not abandon the order', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const fx = await seed(env, 1)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 3, { date_completed_gmt: AFTER_CUTOFF })
  const result = await importWcOrder(payload, ADMITTED)
  assert.equal(result.success, true, JSON.stringify(result))
  const orderId = result.orderId as string
  assert.equal(await db.orderAllocation.count({ where: { orderId } }), 0, 'no allocation left')
  assert.equal(await db.shipment.count({ where: { orderId } }), 0, 'no pending shipment left')
  const level = async () => db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
  assert.equal(Number((await level()).reservedQty), 0, 'nothing reserved for goods that already left')
  assert.equal(Number((await level()).quantity), 1, 'on-hand untouched')
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const row = await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true } })
  assert.equal(row.payload.refusal, 'insufficient_physical_stock', 'owed (retryable), not a permanent coverage refusal')
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  // A first PARTIAL receipt (2 of 3 units): still owed.
  await db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { quantity: new Prisma.Decimal('2') } })
  await db.costLayer.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { remainingQty: new Prisma.Decimal('2'), receivedQty: new Prisma.Decimal('2') } })
  const partial = await retryOwedOutsideImsDespatches(20, live, new Date(Date.now() + 30 * 60_000))
  assert.equal(partial.stillOwed >= 1, true, JSON.stringify(partial))
  assert.equal(Number((await level()).reservedQty), 0)
  // Full stock: booked.
  await db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { quantity: new Prisma.Decimal('10') } })
  await db.costLayer.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { remainingQty: new Prisma.Decimal('10'), receivedQty: new Prisma.Decimal('10') } })
  const full = await retryOwedOutsideImsDespatches(20, live, new Date(Date.now() + 2 * 3_600_000))
  assert.equal(full.booked >= 1, true, JSON.stringify(full))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await level()).quantity), 7)
})

test('[db] terminal and unrelated open rows never starve a newer owed despatch; a store order that is no longer a despatch is not booked', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const first = await seed(env, 0)
  t.after(() => cleanup(env, first))
  await withCutoff(env, t, CUTOFF)
  const p1 = wcOrder(first, 'completed', 1, { date_completed_gmt: AFTER_CUTOFF })
  const r1 = await importWcOrder(p1, ADMITTED)
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  const row1 = await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: r1.orderId as string }, select: { id: true, payload: true } })
  await db.shoppingSyncLog.update({ where: { id: row1.id }, data: { payload: { ...row1.payload, terminal: true } } })
  const second = await seed(env, 0)
  t.after(() => cleanup(env, second))
  const p2 = wcOrder(second, 'completed', 1, { date_completed_gmt: AFTER_CUTOFF })
  const r2 = await importWcOrder(p2, ADMITTED)
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const seen: string[] = []
  const out = await retryOwedOutsideImsDespatches(1, async (id) => { seen.push(id); return { order: id === String(second.wcId) ? { ...p2, status: 'processing', date_completed_gmt: null } : p1 } })
  assert.deepEqual(seen, [String(second.wcId)], 'the newer owed row is reached although a terminal row is older')
  assert.equal(out.reopened, 1, JSON.stringify(out))
  assert.equal((await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: r2.orderId as string }, select: { payload: true } })).payload.refusal, 'store_reopened_operator_decision', 'parked for an operator, not booked and not closed')
  assert.equal(await db.stockMovement.count({ where: { productId: second.productId } }), 0)
})

test('[db] an order completed between the stock extract and the apply consumes stock; the reader fails on a read error or a malformed instant and is null only when absent', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  // Extract two days ago, apply an hour ago: the order was completed yesterday, between the two.
  const extracted = new Date(Date.now() - 2 * 86_400_000)
  await withCutoff(env, t, extracted.toISOString())
  const completed = new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d{3}Z$/, '')
  const result = await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: completed, date_paid_gmt: completed, date_created_gmt: completed }), ADMITTED)
  assert.ok(result.success && result.orderId, JSON.stringify(result))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId as string }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 8)

  const { readOpeningStockCutoff } = await import('../../lib/connectors/woocommerce/sync/opening-stock-cutoff')
  assert.equal((await readOpeningStockCutoff())?.toISOString(), extracted.toISOString())
  await db.firstLoadApplyRun.updateMany({ where: { manifestDigest: { startsWith: 'f92-' } }, data: { facts: { openingStockCutoffAt: 'not a date' } } })
  await assert.rejects(readOpeningStockCutoff(), /not a readable date/)
  await db.firstLoadApplyRun.updateMany({ where: { manifestDigest: { startsWith: 'f92-' } }, data: { facts: {} } })
  assert.equal(await readOpeningStockCutoff(), null, 'absent: null')
})

test('[db] a SHIPPED-mapped first-seen order is despatched the same way, and the later WooCommerce completion does not refuse it', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(async () => { await db.shoppingStatusMapping.deleteMany({ where: { connector: 'woocommerce', externalStatus: `shipped-f92-${fx.suffix}` } }); await cleanup(env, fx) })
  const slug = `shipped-f92-${fx.suffix}`
  await withCutoff(env, t, CUTOFF)
  await db.shoppingStatusMapping.create({ data: { connector: 'woocommerce', externalStatus: slug, imsStatus: 'SHIPPED' } })

  const result = await importWcOrder(wcOrder(fx, slug, 1), ADMITTED)
  assert.ok(result.success && result.orderId, JSON.stringify(result))
  const orderId = result.orderId as string
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 9)

  // WooCommerce later moves the order to `completed`: the completion flow runs against the already-shipped order and succeeds, with no second consumption.
  const { processWcCompletion } = await import('../../lib/connectors/woocommerce/sync/completion-flow')
  const completion = await processWcCompletion(orderId, wcOrder(fx, 'completed', 1, { date_completed_gmt: '2026-11-10T12:00:00' }))
  assert.equal(completion.kind, 'fulfilled', JSON.stringify(completion))
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 9)
  assert.equal(await db.stockMovement.count({ where: { productId: fx.productId, type: 'SALE_DISPATCH' } }), 1)
})

test('[db] a refunded first-seen order is not cancelled, holds no allocation, is fenced from the warehouse, and the refund sweep records its refund', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder, wmsCreateEligibleOrderWhere } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))

  const result = await importWcOrder(wcOrder(fx, 'refunded', 2), ADMITTED)
  assert.ok(result.success && result.orderId, JSON.stringify(result))
  const orderId = result.orderId as string
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, outsideImsFulfilmentAt: true } })
  assert.equal(order.status, 'PROCESSING', 'a status createRefund accepts (CANCELLED is refused)')
  assert.ok(order.outsideImsFulfilmentAt)
  assert.equal(await db.orderAllocation.count({ where: { orderId } }), 0, 'no allocation: no live demand')
  const level = await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
  assert.equal(Number(level.reservedQty), 0)
  assert.equal(Number(level.quantity), 10, 'never left the warehouse, so on-hand is untouched')
  assert.equal(await db.wmsOrderPushLink.count({ where: { orderId } }), 0)
  assert.equal(await db.salesOrder.count({ where: { id: orderId, ...wmsCreateEligibleOrderWhere([fx.warehouseId]) } }), 0, 'fenced from the warehouse create pass')

  // The refund sweep's writer accepts the store's refund against it.
  const { syncWcRefund } = await import('../../lib/connectors/woocommerce/sync/refund-sync')
  const refund = {
    id: fx.wcId + 7, parent_id: fx.wcId, date_created: '2026-11-11T10:00:00', date_created_gmt: '2026-11-11T10:00:00', amount: '20.00', reason: 'f92', refunded_by: 1, refunded_payment: true, meta_data: [],
    line_items: [{ id: fx.wcId + 8, name: 'f92', product_id: 1, variation_id: 0, quantity: -2, tax_class: '', subtotal: '-20.00', subtotal_tax: '0', total: '-20.00', total_tax: '0', sku: fx.sku, meta_data: [{ key: '_refunded_item_id', value: String(fx.wcId + 1) }], refund_total: 20, taxes: [] }],
  }
  const synced = await syncWcRefund(fx.wcId, refund as Any)
  assert.ok(['applied', 'already-applied'].includes(synced.outcome), `refund recorded, got ${JSON.stringify(synced)}`)
  const after = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, refundStatus: true } })
  assert.equal(after.refundStatus, 'FULL')
  assert.notEqual(after.status, 'CANCELLED')
  assert.equal(await db.salesOrderRefund.count({ where: { orderId } }), 1)
})

test('[db] a shop refund on a HISTORICAL order counts every unit as cancelled before sending: recorded, no stock back, no return warehouse', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 10)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  // A default return warehouse exists, as on a live installation, so that "no stock back" is not explained by having nowhere to put it.
  if (await db.warehouse.count({ where: { defaultReturnWarehouse: true, active: true } }) === 0) {
    await db.warehouse.update({ where: { id: fx.warehouseId }, data: { defaultReturnWarehouse: true } })
    t.after(async () => { await db.warehouse.updateMany({ where: { id: fx.warehouseId }, data: { defaultReturnWarehouse: false } }) })
  }
  const imported = await importWcOrder(wcOrder(fx, 'completed', 2, { date_completed_gmt: BEFORE_CUTOFF, date_paid_gmt: BEFORE_CUTOFF, date_created_gmt: BEFORE_CUTOFF }), ADMITTED)
  assert.ok(imported.success && imported.orderId, JSON.stringify(imported))
  const orderId = imported.orderId as string

  const { syncWcRefund } = await import('../../lib/connectors/woocommerce/sync/refund-sync')
  const synced = await syncWcRefund(fx.wcId, shopRefund(fx, '2026-11-11T10:00:00'))
  assert.equal(synced.outcome, 'applied', JSON.stringify(synced))

  const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId }, select: { returnWarehouseId: true, lines: { select: { qty: true, bookedUnshippedQty: true } } } })
  assert.equal(refund.returnWarehouseId, null, 'no return warehouse on the refund')
  assert.deepEqual(refund.lines.map((line: { qty: unknown; bookedUnshippedQty: unknown }) => [Number(line.qty), Number(line.bookedUnshippedQty)]), [[2, 2]], 'both units booked as never sent')
  assert.equal(await db.stockMovement.count({ where: { productId: fx.productId } }), 0, 'no movement')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 10, 'no stock back')
})

const REFUSAL_PAYLOAD = async (env: Awaited<ReturnType<typeof load>>, orderId: string) => {
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  return env.db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { id: true, payload: true } }) as Promise<{ id: string; payload: Any }>
}

test('[db] each retry attempt is counted exactly once, and the back-off reaches the 14-day age bound instead of giving up in hours', { skip }, async (t) => {
  const env = await load()
  const { importWcOrder } = env
  const fx = await seed(env, 1)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 3, { date_completed_gmt: AFTER_CUTOFF })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  const first = await REFUSAL_PAYLOAD(env, orderId)
  assert.equal(first.payload.occurrences, 1, 'the import recorded the partial-stock refusal once (the completion flow and the booking path share one count)')
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  const t0 = new Date(Date.parse(first.payload.firstRefusedAt) + 60_000)
  const one = await retryOwedOutsideImsDespatches(20, live, t0)
  assert.equal(one.stillOwed, 1, JSON.stringify(one))
  const afterOne = await REFUSAL_PAYLOAD(env, orderId)
  assert.equal(afterOne.payload.retryAttempts, 1, 'one attempt')
  assert.equal(afterOne.payload.occurrences, 2, 'ONE more occurrence for the attempt (it was counted twice before: the completion flow and the booking path)')
  assert.equal((await retryOwedOutsideImsDespatches(20, live, new Date(t0.getTime() + 60_000))).scanned, 0, 'not due again inside the back-off')
  // Walk the clock: each pass runs when the row says it is next due. The stock never changes, so only the first pass is an attempt.
  let now = t0
  let passes = 1
  const delays: number[] = []
  for (; passes < 60; passes++) {
    const row = await REFUSAL_PAYLOAD(env, orderId)
    if (row.payload.terminal) break
    const due = new Date(row.payload.nextAttemptAt)
    delays.push(due.getTime() - now.getTime())
    now = due
    await retryOwedOutsideImsDespatches(20, live, now)
  }
  const done = await REFUSAL_PAYLOAD(env, orderId)
  assert.equal(done.payload.terminal, true, 'reaches the terminal state')
  const ageDays = (now.getTime() - Date.parse(done.payload.firstRefusedAt)) / 86_400_000
  assert.ok(ageDays > 14 && ageDays < 16.1, `gave up at the 14-day age bound, not hours in: ${ageDays}`)
  assert.ok(passes >= 14 && passes <= 22, `about 17 checks in 14 days, not 30 attempts in hours: ${passes}`)
  assert.deepEqual(delays.slice(0, 3).map((ms) => ms / 60_000), [15, 60, 240], 'back off 15 minutes, 1 hour, 4 hours, then daily')
  assert.ok(done.payload.retryAttempts >= 14 && done.payload.retryAttempts < 20, `unchanged stock: no attempt on the early checks, then one forced attempt a day (${done.payload.retryAttempts}); the 30-attempt cap is not what ends it`)
})

test('[db] a retry with no stock level changed since the last attempt does not reserve, release, sync stock or log; a changed level does attempt', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const fx = await seed(env, 1)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const payload = wcOrder(fx, 'completed', 3, { date_completed_gmt: AFTER_CUTOFF })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  const base = Date.now()
  const at = (minutes: number) => new Date(base + minutes * 60_000)
  const first = await retryOwedOutsideImsDespatches(20, live, at(1))
  assert.equal(first.skipped, 0, 'the first retry has nothing to compare with: it attempts')
  const logs = () => db.activityLog.count({ where: { entityId: orderId } })
  const syncs = () => db.shoppingSyncLog.count({ where: { entityType: 'StockLevel', createdAt: { gte: new Date(base - 5000) } } })
  const before = { logs: await logs(), syncs: await syncs(), row: (await REFUSAL_PAYLOAD(env, orderId)).payload }
  const quiet = await retryOwedOutsideImsDespatches(20, live, at(30))
  assert.equal(quiet.skipped, 1, JSON.stringify(quiet))
  assert.equal(quiet.stillOwed, 1)
  assert.equal(await logs(), before.logs, 'no activity rows on an unchanged retry')
  assert.equal(await syncs(), before.syncs, 'no stock sync enqueued')
  const after = (await REFUSAL_PAYLOAD(env, orderId)).payload
  assert.equal(after.retryAttempts, before.row.retryAttempts, 'not counted as an attempt')
  assert.equal(after.occurrences, before.row.occurrences)
  // A stock level moves (a partial receipt): the next due check attempts again.
  await db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { quantity: new Prisma.Decimal('2') } })
  await db.costLayer.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { remainingQty: new Prisma.Decimal('2'), receivedQty: new Prisma.Decimal('2') } })
  const changed = await retryOwedOutsideImsDespatches(20, live, at(24 * 60))
  assert.equal(changed.skipped, 0, JSON.stringify(changed))
  assert.equal((await REFUSAL_PAYLOAD(env, orderId)).payload.retryAttempts, 2)
})

test('[db] a store order that is reopened is parked for an operator and stays fenced; only the audited operator release clears the fence; cancelled and refunded close and stay fenced', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const { REALLOCATION_SWEEP_SELECTION } = await import('../../lib/fulfillment/reallocation-sweep-selection')
  const { retryOwedOutsideImsDespatches, releaseReopenedOrderFence } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const { openWcCompletionRefusalWhere, WC_REOPENED_OPERATOR_DECISION_REFUSAL } = await import('../../lib/domain/sales/wc-sync-row-families')
  const base = await seed(env, 0)
  t.after(() => cleanup(env, base))
  await withCutoff(env, t, CUTOFF)
  for (const status of ['cancelled', 'refunded', 'processing', 'on-hold', 'pending']) {
    const one = await seed(env, 0)
    t.after(() => cleanup(env, one))
    const p = wcOrder(one, 'completed', 1, { date_completed_gmt: AFTER_CUTOFF })
    const orderId = (await importWcOrder(p, ADMITTED)).orderId as string
    assert.ok((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { outsideImsFulfilmentAt: true } })).outsideImsFulfilmentAt, 'precondition: fenced')
    const out = await retryOwedOutsideImsDespatches(20, async () => ({ order: { ...p, status, date_completed_gmt: null } }))
    const parked = status !== 'cancelled' && status !== 'refunded'
    assert.equal(parked ? out.reopened >= 1 : out.resolved >= 1, true, `${status}: ${JSON.stringify(out)}`)
    const fenced = async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { outsideImsFulfilmentAt: true } })).outsideImsFulfilmentAt !== null
    assert.equal(await fenced(), true, `${status}: the fence is NEVER cleared automatically`)
    assert.equal(await db.salesOrder.count({ where: { id: orderId, ...REALLOCATION_SWEEP_SELECTION } }), 0, `${status}: still ignored by the allocation sweep`)
    const open = await db.shoppingSyncLog.findFirst({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true, errorMessage: true } })
    if (!parked) { assert.equal(open, null, `${status}: row closed`); continue }
    assert.equal(open?.payload.refusal, WC_REOPENED_OPERATOR_DECISION_REFUSAL, `${status}: a visible open Exceptions row`)
    assert.match(open.errorMessage, /operator decision needed/)
    const { loadOpenWcCompletionRefusals } = await import('../../lib/connectors/woocommerce/sync/completion-refusal')
    assert.match((await loadOpenWcCompletionRefusals()).find((entry) => entry.orderId === orderId)!.error, /operator decision needed/, `${status}: and the screen says so`)
    assert.notEqual(open.payload.terminal, true, `${status}: a parked row is never terminal`)
    if (status !== 'processing') continue
    // The operator release: refused for an order with no parked row, otherwise audited and clearing the fence.
    assert.equal((await releaseReopenedOrderFence(one.suffix, null)).success, false)
    const user = await db.user.create({ data: { email: `f92-${randomUUID()}@example.test`, name: 'op', passwordHash: 'x', role: 'ADMIN' } })
    t.after(async () => { await db.activityLog.deleteMany({ where: { userId: user.id } }); await db.user.delete({ where: { id: user.id } }) })
    // The store is re-read first: completed / shipped / cancelled / unreadable all refuse, and nothing changes.
    for (const refused of [{ order: { ...p, status: 'completed' } }, { order: { ...p, status: 'cancelled', date_completed_gmt: null } }, { failed: true as const }]) {
      assert.equal((await releaseReopenedOrderFence(orderId, user.id, async () => refused)).success, false)
      assert.equal(await fenced(), true, 'still fenced after a refused release')
    }
    const released = await releaseReopenedOrderFence(orderId, user.id, async () => ({ order: { ...p, status: 'processing', date_completed_gmt: null } }))
    assert.deepEqual(released, { success: true })
    assert.equal(await fenced(), false, 'fence cleared by the operator')
    assert.equal(await db.shoppingSyncLog.count({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId } }), 0, 'row closed')
    const audit = await db.activityLog.findFirstOrThrow({ where: { entityId: orderId, action: 'wc_import_first_seen_outside_ims_fence_released' }, select: { userId: true, metadata: true } })
    assert.equal(audit.userId, user.id, 'the activity row carries who confirmed')
    assert.equal(await db.salesOrder.count({ where: { id: orderId, ...REALLOCATION_SWEEP_SELECTION } }), 1, 'now visible to the allocation sweep')
    assert.equal((await releaseReopenedOrderFence(orderId, user.id, async () => ({ order: p }))).success, false, 'a second release finds nothing waiting')
  }
})

test('[db] an owed order of a KIT line is retried when the COMPONENTS arrive (the signature expands kits like allocation does)', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const comp = await seed(env, 0)
  t.after(() => cleanup(env, comp))
  const kit = await db.product.create({ data: { sku: `F92KIT-${comp.suffix}`, name: 'kit', type: 'KIT' }, select: { id: true, sku: true } })
  await db.productComponent.create({ data: { productId: kit.id, componentId: comp.productId, qty: new Prisma.Decimal('1') } })
  t.after(async () => { await db.productComponent.deleteMany({ where: { productId: kit.id } }) })
  await withCutoff(env, t, CUTOFF)
  const fx = { ...comp, sku: kit.sku as string }
  const payload = wcOrder(fx, 'completed', 2, { date_completed_gmt: AFTER_CUTOFF })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  t.after(async () => { await db.product.delete({ where: { id: kit.id } }).catch(() => undefined) })
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  const base = Date.now()
  const at = (minutes: number) => new Date(base + minutes * 60_000)
  assert.equal((await retryOwedOutsideImsDespatches(20, live, at(1))).skipped, 0)
  assert.equal((await retryOwedOutsideImsDespatches(20, live, at(30))).skipped, 1, 'nothing changed: skipped')
  await db.stockLevel.updateMany({ where: { productId: comp.productId, warehouseId: comp.warehouseId }, data: { quantity: new Prisma.Decimal('10') } })
  await db.costLayer.updateMany({ where: { productId: comp.productId, warehouseId: comp.warehouseId }, data: { remainingQty: new Prisma.Decimal('10'), receivedQty: new Prisma.Decimal('10') } })
  const out = await retryOwedOutsideImsDespatches(20, live, at(120))
  assert.equal(out.skipped, 0, 'the component receipt was seen')
  assert.equal(out.booked, 1, JSON.stringify(out))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: comp.productId, warehouseId: comp.warehouseId } })).quantity), 8)
})

test('[db] an order short only because OTHER orders reserved the stock is retried when those reservations are released', { skip }, async (t) => {
  const env = await load()
  const { db, importWcOrder } = env
  const fx = await seed(env, 5)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const where = { productId: fx.productId, warehouseId: fx.warehouseId }
  // A live order takes all five units (a real allocation, so its reservation is backed by allocation rows).
  const otherFx = { ...fx, wcId: fx.wcId + 10 }
  const otherId = (await importWcOrder(wcOrder(otherFx, 'processing', 5), ADMITTED)).orderId as string
  t.after(async () => { await db.activityLog.deleteMany({ where: { entityId: otherId } }); await db.shoppingSyncLog.deleteMany({ where: { entityId: otherId } }); const { purge: p } = await import('../helpers/purge-rows'); await p(db, 'sales_orders', 'id', [otherId]) })
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where })).reservedQty), 5, 'precondition: the other order holds the stock')
  const payload = wcOrder(fx, 'completed', 3, { date_completed_gmt: AFTER_CUTOFF })
  const orderId = (await importWcOrder(payload, ADMITTED)).orderId as string
  assert.notEqual((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED', 'precondition: owed')
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const live = async () => ({ order: payload })
  const base = Date.now()
  const at = (minutes: number) => new Date(base + minutes * 60_000)
  await retryOwedOutsideImsDespatches(20, live, at(1))
  assert.equal((await retryOwedOutsideImsDespatches(20, live, at(30))).skipped, 1, 'unchanged: skipped')
  // The other order's reservation is released: quantity does not move, reservedQty does.
  const { lockSalesOrder, releaseOrderAllocationsForDeallocationInTx } = await import('../../lib/domain/sales/allocation-service')
  await db.$transaction(async (tx: Any) => { await lockSalesOrder(tx, otherId); await releaseOrderAllocationsForDeallocationInTx(tx, otherId, { cause: 'test', userId: null }) })
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where })).reservedQty), 0, 'precondition: released')
  const out = await retryOwedOutsideImsDespatches(20, live, at(120))
  assert.equal(out.skipped, 0)
  assert.equal(out.booked, 1, JSON.stringify(out))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
})

test('[db] a parked reopened row is re-read daily: completed again with no stock then stock arrives books once; a store cancel closes it and keeps the fence', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma, importWcOrder } = env
  const { retryOwedOutsideImsDespatches } = await import('../../lib/connectors/woocommerce/sync/outside-ims-despatch')
  const { openWcCompletionRefusalWhere, WC_REOPENED_OPERATOR_DECISION_REFUSAL } = await import('../../lib/domain/sales/wc-sync-row-families')
  const fx = await seed(env, 0)
  t.after(() => cleanup(env, fx))
  await withCutoff(env, t, CUTOFF)
  const p = wcOrder(fx, 'completed', 2, { date_completed_gmt: AFTER_CUTOFF })
  const orderId = (await importWcOrder(p, ADMITTED)).orderId as string
  const reopened = { ...p, status: 'processing', date_completed_gmt: null }
  const base = Date.now()
  const at = (hours: number) => new Date(base + hours * 3_600_000)
  const row = async () => (await db.shoppingSyncLog.findFirstOrThrow({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId }, select: { payload: true } })).payload
  assert.equal((await retryOwedOutsideImsDespatches(20, async () => ({ order: reopened }), at(0.01))).reopened, 1)
  assert.equal((await row()).refusal, WC_REOPENED_OPERATOR_DECISION_REFUSAL)
  assert.notEqual((await row()).terminal, true)
  assert.equal((await retryOwedOutsideImsDespatches(20, async () => ({ order: reopened }), at(1))).scanned, 0, 'not due again inside the day')
  // Still reopened a day later: stays parked.
  assert.equal((await retryOwedOutsideImsDespatches(20, async () => ({ order: reopened }), at(25))).reopened, 0)
  assert.equal((await row()).refusal, WC_REOPENED_OPERATOR_DECISION_REFUSAL)
  // The store completes it again; IMS has no stock: un-parked, owed again, fence kept.
  const out = await retryOwedOutsideImsDespatches(20, async () => ({ order: p }), at(50))
  assert.equal(out.stillOwed, 1, JSON.stringify(out))
  assert.equal((await row()).refusal, 'insufficient_physical_stock', 'an ordinary owed row again')
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { outsideImsFulfilmentAt: true } })).outsideImsFulfilmentAt !== null, true)
  // Stock arrives: booked once.
  await db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { quantity: new Prisma.Decimal('10') } })
  await db.costLayer.updateMany({ where: { productId: fx.productId, warehouseId: fx.warehouseId }, data: { remainingQty: new Prisma.Decimal('10'), receivedQty: new Prisma.Decimal('10') } })
  const booked = await retryOwedOutsideImsDespatches(20, async () => ({ order: p }), at(80))
  assert.equal(booked.booked, 1, JSON.stringify(booked))
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status, 'SHIPPED')
  assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })).quantity), 8, 'consumed exactly once')

  // Park, then the store cancels: the row closes and the fence stays.
  const other = await seed(env, 0)
  t.after(() => cleanup(env, other))
  const p2 = wcOrder(other, 'completed', 1, { date_completed_gmt: AFTER_CUTOFF })
  const orderId2 = (await importWcOrder(p2, ADMITTED)).orderId as string
  await retryOwedOutsideImsDespatches(20, async () => ({ order: { ...p2, status: 'processing', date_completed_gmt: null } }), at(100))
  const cancelled = await retryOwedOutsideImsDespatches(20, async () => ({ order: { ...p2, status: 'cancelled', date_completed_gmt: null } }), at(130))
  assert.equal(cancelled.resolved, 1, JSON.stringify(cancelled))
  assert.equal(await db.shoppingSyncLog.count({ where: { ...openWcCompletionRefusalWhere(), entityId: orderId2 } }), 0, 'closed')
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId2 }, select: { outsideImsFulfilmentAt: true } })).outsideImsFulfilmentAt !== null, true, 'fence kept')
})

test('[db] the retry query has a supporting partial index on the open completion-refusal rows', { skip }, async () => {
  const env = await load()
  const rows = await env.db.$queryRaw`SELECT indexdef FROM pg_indexes WHERE tablename = 'shopping_sync_logs' AND indexname = 'shopping_sync_logs_open_wc_completion_refusal_idx'` as Array<{ indexdef: string }>
  assert.equal(rows.length, 1, 'the index exists')
  assert.match(rows[0].indexdef, /WHERE/)
  assert.match(rows[0].indexdef, /WC_COMPLETION_REFUSAL/)
  assert.match(rows[0].indexdef, /QUARANTINED/)
  // And the retry's own query is one the planner can serve from it (it states the plain conjuncts, not only the COALESCE form).
  const { Prisma } = env
  const { openWcCompletionRefusalRowSql, openWcCompletionRefusalIndexPredicateSql } = await import('../../lib/domain/sales/wc-sync-row-families')
  const plan = await env.db.$transaction(async (tx: Any) => {
    await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off')
    return tx.$queryRaw(Prisma.sql`EXPLAIN SELECT "shopping_sync_logs".id FROM "shopping_sync_logs" JOIN "sales_orders" so ON so.id = "shopping_sync_logs"."entityId"
      WHERE ${openWcCompletionRefusalRowSql()} AND ${Prisma.raw(openWcCompletionRefusalIndexPredicateSql('"shopping_sync_logs"'))}`)
  }) as Array<Record<string, string>>
  assert.match(plan.map((row) => Object.values(row)[0]).join('\n'), /shopping_sync_logs_open_wc_completion_refusal_idx/, 'the retry query uses the partial index')
})
