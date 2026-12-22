import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * An unpaid shop order reserves stock but is not advanced to ALLOCATED, cannot be fulfilled from IMS, advances when payment arrives, and the correction script puts
 * already-advanced ones back. A manual (non-shop) order and a paid shop order behave exactly as before. Real Postgres.
 */
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, alloc, ship, sync, correction] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/sales/allocation-service.ts'),
    import('../../lib/domain/sales/shipment-service.ts'),
    import('../../lib/connectors/woocommerce/sync/order-status.ts'),
    import('../../lib/domain/sales/unpaid-order-correction.ts'),
  ])
  return { db, alloc, ship, sync, correction }
}
type Deps = Awaited<ReturnType<typeof deps>>

type Kind = { shop: boolean; paid: boolean; status?: 'PENDING_PAYMENT' | 'PROCESSING' | 'ALLOCATED' }

async function fixture(d: Deps, kind: Kind) {
  const { db } = d
  const suffix = randomUUID()
  const warehouse = await db.warehouse.create({ data: { code: `UP-${suffix.slice(0, 8)}`, name: `unpaid ${suffix}`, active: true, availableForSale: true, syncToStore: true, isDefault: false }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `UP-${suffix}`, name: `unpaid ${suffix}`, type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 5, reservedQty: 0 } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `UP-${suffix.slice(0, 8)}`, status: kind.status ?? 'PENDING_PAYMENT', currency: 'GBP',
      subtotalForeign: 30, totalForeign: 30, subtotalBase: 30, totalBase: 30, shipFromWarehouseId: warehouse.id,
      ...(kind.paid ? { paidAt: new Date() } : {}),
      lines: { create: [{ productId: product.id, description: 'unpaid line', sku: `UP-${suffix}`, qty: 3, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 30, totalBase: 30 }] },
    },
    select: { id: true },
  })
  if (kind.shop) await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `wc-${suffix}` } })
  return { orderId: order.id, productId: product.id, warehouseId: warehouse.id }
}
type Fx = Awaited<ReturnType<typeof fixture>>

async function destroy(d: Deps, fx: Fx) {
  const { db } = d
  await db.shipmentLine.deleteMany({ where: { shipment: { orderId: fx.orderId } } }).catch(() => undefined)
  await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => undefined)
  await db.orderAllocation.deleteMany({ where: { orderId: fx.orderId } }).catch(() => undefined)
  await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }).catch(() => undefined)
  await db.salesOrder.delete({ where: { id: fx.orderId } }).catch(() => undefined)
  await db.stockLevel.deleteMany({ where: { productId: fx.productId } }).catch(() => undefined)
  await db.product.delete({ where: { id: fx.productId } }).catch(() => undefined)
  await db.warehouse.delete({ where: { id: fx.warehouseId } }).catch(() => undefined)
}

const statusOf = async (d: Deps, id: string) => (await d.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { status: true } })).status

async function allocate(d: Deps, fx: Fx) {
  const result = await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
  assert.equal(result.success, true, `allocation: ${JSON.stringify(result).slice(0, 300)}`)
  assert.equal(await d.db.orderAllocation.count({ where: { orderId: fx.orderId } }), 1, 'the order holds its allocation row')
}

test('a) allocation reserves stock for an unpaid shop order but leaves it PENDING_PAYMENT', { skip }, async () => {
  const d = await deps()
  const fx = await fixture(d, { shop: true, paid: false })
  try {
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'PENDING_PAYMENT')
    const stock = await d.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.warehouseId } })
    assert.equal(Number(stock.reservedQty), 3, 'the stock is reserved exactly as before')
    // re-allocation (the sweep / a button) is the same
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'PENDING_PAYMENT')
  } finally { await destroy(d, fx) }
})

test('a) an unpaid shop order in PROCESSING is reserved but not advanced to ALLOCATED either', { skip }, async () => {
  const d = await deps()
  const fx = await fixture(d, { shop: true, paid: false, status: 'PROCESSING' })
  try {
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'PROCESSING')
  } finally { await destroy(d, fx) }
})

test('a) CONTROLS: a paid shop order and an unpaid MANUAL order advance to ALLOCATED exactly as before', { skip }, async () => {
  const d = await deps()
  const paidShop = await fixture(d, { shop: true, paid: true })
  const manualPending = await fixture(d, { shop: false, paid: false })
  const manualProcessing = await fixture(d, { shop: false, paid: false, status: 'PROCESSING' })
  try {
    await allocate(d, paidShop)
    assert.equal(await statusOf(d, paidShop.orderId), 'ALLOCATED', 'paid shop order')
    await allocate(d, manualPending)
    assert.equal(await statusOf(d, manualPending.orderId), 'ALLOCATED', 'manual order on credit terms (no paidAt by design)')
    await allocate(d, manualProcessing)
    assert.equal(await statusOf(d, manualProcessing.orderId), 'ALLOCATED')
  } finally { await destroy(d, paidShop); await destroy(d, manualPending); await destroy(d, manualProcessing) }
})

test('a) a hand-linked order is treated as a manual order', { skip }, async () => {
  const d = await deps()
  const fx = await fixture(d, { shop: true, paid: false })
  try {
    await d.db.shoppingOrderLink.updateMany({ where: { orderId: fx.orderId }, data: { handLinked: true } })
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'ALLOCATED')
  } finally { await destroy(d, fx) }
})

test('b) payment arrives: PENDING_PAYMENT -> PROCESSING through the sync guard, then allocation takes the normal ALLOCATED status', { skip }, async () => {
  const d = await deps()
  const fx = await fixture(d, { shop: true, paid: false })
  try {
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'PENDING_PAYMENT')
    // the shop reports payment: paidAt is written by the import update, then the status sync moves the order
    await d.db.salesOrder.update({ where: { id: fx.orderId }, data: { paidAt: new Date() } })
    await d.db.$transaction((tx) => d.alloc.updateSalesOrderStatusUnderLock(tx, {
      orderId: fx.orderId, targetStatus: 'PROCESSING', bypass: true,
      guardUnderLock: (current, now) => d.sync.wcStatusSyncRefusal(current, 'PROCESSING', now),
    }))
    assert.equal(await statusOf(d, fx.orderId), 'PROCESSING')
    await allocate(d, fx)
    assert.equal(await statusOf(d, fx.orderId), 'ALLOCATED', 'fully allocated and paid: the ordinary post-allocation status')
    assert.equal(Number((await d.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId } })).reservedQty), 3, 'reservation unchanged')
  } finally { await destroy(d, fx) }
})

test('b) the sync may put an ALLOCATED-but-unpaid order back to PENDING_PAYMENT, keeping allocations, and only while paidAt is null', { skip }, async () => {
  const d = await deps()
  const unpaid = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const paid = await fixture(d, { shop: true, paid: true, status: 'ALLOCATED' })
  try {
    await d.alloc.allocateSalesOrder(d.db as never, { orderId: unpaid.orderId })
    await d.alloc.allocateSalesOrder(d.db as never, { orderId: paid.orderId })
    const toPending = (id: string) => d.db.$transaction((tx) => d.alloc.updateSalesOrderStatusUnderLock(tx, {
      orderId: id, targetStatus: 'PENDING_PAYMENT', bypass: true,
      guardUnderLock: (current, now) => d.sync.wcStatusSyncRefusal(current, 'PENDING_PAYMENT', now),
    }))
    await toPending(unpaid.orderId)
    assert.equal(await statusOf(d, unpaid.orderId), 'PENDING_PAYMENT')
    assert.equal(await d.db.orderAllocation.count({ where: { orderId: unpaid.orderId } }), 1, 'allocations kept')
    await assert.rejects(() => toPending(paid.orderId), /does not allow ALLOCATED -> PENDING_PAYMENT/)
    assert.equal(await statusOf(d, paid.orderId), 'ALLOCATED', 'a paid order is never demoted')
  } finally { await destroy(d, unpaid); await destroy(d, paid) }
})

test('c) Create Shipments is refused for an unpaid shop order, and works for a paid shop order and a manual order', { skip }, async () => {
  const d = await deps()
  const unpaid = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const paid = await fixture(d, { shop: true, paid: true, status: 'ALLOCATED' })
  const manual = await fixture(d, { shop: false, paid: false, status: 'ALLOCATED' })
  try {
    for (const fx of [unpaid, paid, manual]) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    await assert.rejects(() => d.ship.confirmSalesOrderShipments(d.db as never, unpaid.orderId, { refuseAwaitingPayment: true }), /awaiting payment/)
    assert.equal(await d.db.shipment.count({ where: { orderId: unpaid.orderId } }), 0, 'nothing written')
    assert.equal((await d.ship.confirmSalesOrderShipments(d.db as never, paid.orderId, { refuseAwaitingPayment: true })).shipmentCount, 1)
    assert.equal((await d.ship.confirmSalesOrderShipments(d.db as never, manual.orderId, { refuseAwaitingPayment: true })).shipmentCount, 1)
  } finally { await destroy(d, unpaid); await destroy(d, paid); await destroy(d, manual) }
})

test('c) picking / dispatching a shipment on an unpaid shop order is refused (in-app), a warehouse-reported move is still recorded', { skip }, async () => {
  const d = await deps()
  const fx = await fixture(d, { shop: true, paid: true, status: 'ALLOCATED' })
  try {
    await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    await d.ship.confirmSalesOrderShipments(d.db as never, fx.orderId)
    const shipment = await d.db.shipment.findFirstOrThrow({ where: { orderId: fx.orderId }, select: { id: true } })
    // the order's payment is later reversed in IMS (legacy: a shipment already exists on an unpaid order)
    await d.db.salesOrder.update({ where: { id: fx.orderId }, data: { paidAt: null } })
    await assert.rejects(() => d.ship.transitionShipmentStatus(d.db as never, { shipmentId: shipment.id, targetStatus: 'PICKING', refuseAwaitingPayment: true }), /awaiting payment/)
    assert.equal((await d.db.shipment.findUniqueOrThrow({ where: { id: shipment.id } })).status, 'PENDING')
    // a system caller (no operator flag) is not fenced, and neither is a warehouse report
    // pick under a warehouse report (allowRecordWhenNotReady) is the goods' physical state and is still recorded
    const recorded = await d.ship.transitionShipmentStatus(d.db as never, { shipmentId: shipment.id, targetStatus: 'PICKING', allowRecordWhenNotReady: true })
    assert.equal(recorded.success, true)
    // paid again: the in-app move goes through
    await d.db.salesOrder.update({ where: { id: fx.orderId }, data: { paidAt: new Date() } })
    const packed = await d.ship.transitionShipmentStatus(d.db as never, { shipmentId: shipment.id, targetStatus: 'PACKED', refuseAwaitingPayment: true })
    assert.equal(packed.success, true)
  } finally { await destroy(d, fx) }
})

test('e) the correction script moves unpaid shop orders in ALLOCATED/PROCESSING (no shipment) back to PENDING_PAYMENT, keeps allocations, logs, and is idempotent', { skip }, async () => {
  const d = await deps()
  const legacyAllocated = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const legacyProcessing = await fixture(d, { shop: true, paid: false, status: 'PROCESSING' })
  const paidShop = await fixture(d, { shop: true, paid: true, status: 'ALLOCATED' })
  const manual = await fixture(d, { shop: false, paid: false, status: 'ALLOCATED' })
  const shipped = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const all = [legacyAllocated, legacyProcessing, paidShop, manual, shipped]
  try {
    for (const fx of all) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    // allocation no longer advances the unpaid ones: put them where the OLD code left them
    await d.db.salesOrder.updateMany({ where: { id: { in: [legacyAllocated.orderId, shipped.orderId] } }, data: { status: 'ALLOCATED' } })
    await d.db.shipment.create({ data: { orderId: shipped.orderId, warehouseId: shipped.warehouseId, status: 'PENDING' } })

    const dry = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: false })
    const dryIds = new Set(dry.candidates.map((c) => c.id))
    assert.ok(dryIds.has(legacyAllocated.orderId) && dryIds.has(legacyProcessing.orderId), 'both unpaid shop orders are found')
    for (const other of [paidShop, manual, shipped]) assert.ok(!dryIds.has(other.orderId), 'paid / manual / shipment-bearing orders are not candidates')
    assert.equal(dry.moved.length, 0)
    assert.equal(await statusOf(d, legacyAllocated.orderId), 'ALLOCATED', 'dry run wrote nothing')

    const applied = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: true })
    const movedIds = new Set(applied.moved.map((c) => c.id))
    assert.ok(movedIds.has(legacyAllocated.orderId) && movedIds.has(legacyProcessing.orderId))
    assert.equal(await statusOf(d, legacyAllocated.orderId), 'PENDING_PAYMENT')
    assert.equal(await statusOf(d, legacyProcessing.orderId), 'PENDING_PAYMENT')
    assert.equal(await d.db.orderAllocation.count({ where: { orderId: legacyAllocated.orderId } }), 1, 'allocations kept')
    assert.equal(Number((await d.db.stockLevel.findFirstOrThrow({ where: { productId: legacyAllocated.productId } })).reservedQty), 3, 'reservation kept')
    assert.equal(await statusOf(d, paidShop.orderId), 'ALLOCATED')
    assert.equal(await statusOf(d, manual.orderId), 'ALLOCATED')
    assert.equal(await statusOf(d, shipped.orderId), 'ALLOCATED')
    assert.equal(await d.db.activityLog.count({ where: { entityId: legacyAllocated.orderId, action: d.correction.UNPAID_CORRECTION_ACTION } }), 1, 'one activity entry')

    const again = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: true })
    assert.ok(!again.moved.some((c) => c.id === legacyAllocated.orderId || c.id === legacyProcessing.orderId), 'second run moves nothing already moved')
    assert.equal(await d.db.activityLog.count({ where: { entityId: legacyAllocated.orderId, action: d.correction.UNPAID_CORRECTION_ACTION } }), 1, 'no second entry')
  } finally { for (const fx of all) await destroy(d, fx) }
})

test('a limited run is not used up by blocked candidates', { skip }, async () => {
  const d = await deps()
  const all: Fx[] = []
  try {
    // oldest first: blocked, then two that can move
    for (let i = 0; i < 3; i++) all.push(await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' }))
    const [blocked, first, second] = all
    for (const [i, fx] of all.entries()) await d.db.salesOrder.update({ where: { id: fx.orderId }, data: { createdAt: new Date(Date.UTC(2000, 0, i + 1)) } })
    await d.db.salesOrder.update({ where: { id: blocked.orderId }, data: { withdrawalHoldAt: new Date() } })

    const dry = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: false, limit: 1 })
    assert.deepEqual(dry.candidates.map((c) => c.id), [blocked.orderId, first.orderId])
    assert.deepEqual(dry.skipped.map((c) => c.id), [blocked.orderId])

    const run1 = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: true, limit: 1 })
    assert.deepEqual(run1.moved.map((c) => c.id), [first.orderId])
    assert.equal(await statusOf(d, second.orderId), 'ALLOCATED', 'the limit holds')
    const run2 = await d.correction.correctUnpaidShopOrders(d.db as never, { apply: true, limit: 1 })
    assert.deepEqual(run2.moved.map((c) => c.id), [second.orderId])
    assert.equal(await statusOf(d, blocked.orderId), 'ALLOCATED')
  } finally { for (const fx of all) await destroy(d, fx) }
})

test('c) an operator move to Picking / Shipped is refused for an unpaid shop order; the same move on a paid order is untouched', { skip }, async () => {
  const d = await deps()
  const { applySalesOrderStatusTransition } = await import('../../app/actions/sales.ts')
  const { INTERNAL_STATUS_TRANSITION_AUTH_ONLY } = await import('../../lib/sales/status-transition-bypass.ts')
  const unpaid = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const paid = await fixture(d, { shop: true, paid: true, status: 'ALLOCATED' })
  try {
    for (const fx of [unpaid, paid]) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    const move = (id: string) => applySalesOrderStatusTransition(id, 'PICKING' as never, undefined, { internalBypassToken: INTERNAL_STATUS_TRANSITION_AUTH_ONLY, pushStatusToWooCommerce: false })
    const refused = await move(unpaid.orderId)
    assert.equal(refused.success, false)
    assert.match(refused.error ?? '', /awaiting payment/)
    assert.equal(await statusOf(d, unpaid.orderId), 'ALLOCATED')
    // The paid order passes the fence. (The action's cache revalidation needs a Next request, so outside one it reports that after the status has moved: only the fence is asserted here.)
    const paidMove = await move(paid.orderId)
    assert.doesNotMatch(paidMove.error ?? '', /awaiting payment/)
    assert.equal(await statusOf(d, paid.orderId), 'PICKING')
  } finally { await destroy(d, unpaid); await destroy(d, paid) }
})

test('b) the sync does NOT put an unpaid ALLOCATED order back when it has a shipment, a withdrawal request or was settled outside IMS (read under the lock)', { skip }, async () => {
  const d = await deps()
  const shipped = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const withdrawn = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const outside = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const all = [shipped, withdrawn, outside]
  try {
    for (const fx of all) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    await d.db.shipment.create({ data: { orderId: shipped.orderId, warehouseId: shipped.warehouseId, status: 'PENDING' } })
    await d.db.salesOrder.update({ where: { id: withdrawn.orderId }, data: { withdrawalHoldAt: new Date() } })
    await d.db.salesOrder.update({ where: { id: outside.orderId }, data: { outsideImsFulfilmentAt: new Date() } })
    const toPending = (id: string) => d.db.$transaction((tx) => d.alloc.updateSalesOrderStatusUnderLock(tx, {
      orderId: id, targetStatus: 'PENDING_PAYMENT', bypass: true,
      guardUnderLock: (current, now) => d.sync.wcStatusSyncRefusal(current, 'PENDING_PAYMENT', now),
    }))
    for (const fx of all) {
      await assert.rejects(() => toPending(fx.orderId), /does not move ALLOCATED back/)
      assert.equal(await statusOf(d, fx.orderId), 'ALLOCATED')
    }
  } finally { for (const fx of all) await destroy(d, fx) }
})

test('e) the correction re-reads the skip conditions under the order lock: a hold or shipment recorded after the scan stops the move', { skip }, async () => {
  const d = await deps()
  const held = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  const shipped = await fixture(d, { shop: true, paid: false, status: 'ALLOCATED' })
  try {
    for (const fx of [held, shipped]) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    await d.db.salesOrder.updateMany({ where: { id: { in: [held.orderId, shipped.orderId] } }, data: { status: 'ALLOCATED' } })
    // the scan has run when $transaction is reached: record the new facts exactly there
    const racing = {
      salesOrder: d.db.salesOrder,
      $transaction: async (fn: never, o?: never) => {
        await d.db.salesOrder.update({ where: { id: held.orderId }, data: { withdrawalHoldAt: new Date() } })
        await d.db.shipment.create({ data: { orderId: shipped.orderId, warehouseId: shipped.warehouseId, status: 'PENDING' } }).catch(() => undefined)
        return d.db.$transaction(fn, o)
      },
    }
    const out = await d.correction.correctUnpaidShopOrders(racing as never, { apply: true })
    assert.ok(out.candidates.some((c) => c.id === held.orderId), 'the scan found it eligible')
    assert.ok(!out.moved.some((c) => c.id === held.orderId || c.id === shipped.orderId))
    assert.equal(await statusOf(d, held.orderId), 'ALLOCATED')
    assert.equal(await statusOf(d, shipped.orderId), 'ALLOCATED')
  } finally { await destroy(d, held); await destroy(d, shipped) }
})

test('b) payment recorded in IMS (Mark paid / record payment) on an unpaid shop order releases it: ends ALLOCATED with its stock reserved', { skip }, async () => {
  const d = await deps()
  const shop = await fixture(d, { shop: true, paid: false })
  const manual = await fixture(d, { shop: false, paid: false })
  const stillUnpaid = await fixture(d, { shop: true, paid: false })
  try {
    for (const fx of [shop, manual, stillUnpaid]) await d.alloc.allocateSalesOrder(d.db as never, { orderId: fx.orderId })
    assert.equal(await statusOf(d, shop.orderId), 'PENDING_PAYMENT')
    // what Mark paid / the payment that covers the total write, then the release step both call
    await d.db.salesOrder.update({ where: { id: shop.orderId }, data: { paidAt: new Date() } })
    assert.equal(await d.sync.releaseOrderPaidInIms(shop.orderId), 'advanced')
    assert.equal(await statusOf(d, shop.orderId), 'ALLOCATED')
    assert.equal(Number((await d.db.stockLevel.findFirstOrThrow({ where: { productId: shop.productId } })).reservedQty), 3, 'stock reserved')
    assert.equal(await d.db.orderAllocation.count({ where: { orderId: shop.orderId } }), 1)
    // idempotent, and not for other orders
    assert.equal(await d.sync.releaseOrderPaidInIms(shop.orderId), 'not-applicable')
    await d.db.salesOrder.update({ where: { id: manual.orderId }, data: { paidAt: new Date() } })
    assert.equal(await d.sync.releaseOrderPaidInIms(manual.orderId), 'not-applicable', 'a manual order is left to the operator')
    assert.equal(await d.sync.releaseOrderPaidInIms(stillUnpaid.orderId), 'not-applicable', 'no payment recorded')
    assert.equal(await statusOf(d, stillUnpaid.orderId), 'PENDING_PAYMENT')
  } finally { for (const fx of [shop, manual, stillUnpaid]) await destroy(d, fx) }
})
