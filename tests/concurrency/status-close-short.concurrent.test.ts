import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock, type TestContext } from 'node:test'
import { AWAITING_PAYMENT_ACTION_REFUSAL } from '@/lib/domain/sales/awaiting-payment'
import { canMarkShipped, canRefundOrder } from '@/lib/domain/sales/fulfilment-summary'
import { WAITING_REFUND_REFUSAL } from '@/lib/domain/sales/waiting-refund-text'
import { BATCH_TYPES, withShopOrder, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * An order that still owes units cannot be closed by status: the daily batch amounts of the units that were never sent
 * (Allocated Inventory, Unearned Revenue) would stay open. Refunding them first, then "Mark as shipped", ends at zero.
 * Against a real Postgres through the app's own actions and services. 5 ordered at 10, cost 4.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const signedIn = async () => ({ user: { id: undefined, role: 'ADMIN' } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: signedIn, requireInternalUser: signedIn, requireRole: signedIn, requireFreshPermission: signedIn } })
mock.module('@/lib/auth', { namedExports: { auth: signedIn } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const REFUSAL = /^This order still owes units that have not shipped: .+ Ship them \(Create Shipments\), or refund them if they will not be sent\. Then mark the order as shipped\.$/
const NOT_SHIPPED = 'An order can be completed only after it has shipped'
const CLOSED_BOOKS = { unearned: 0, allocated: 0, cogs: 8, sales: 20 }

const actions = () => import('@/app/actions/sales')
const finish = async (s: ShopRefundScenario) => (await actions()).markSalesOrderShipped(s.orderId)
const markShipped = async (s: ShopRefundScenario) => (await actions()).updateSalesOrderStatus(s.orderId, 'SHIPPED')
const statusOf = async (s: ShopRefundScenario) => (await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { status: true } })).status

/** A1 and A2, then 2 of 5 ship (journaled or not). */
async function twoShipped(s: ShopRefundScenario, journaled: boolean) {
  await s.batch()
  await s.ship(2)
  if (journaled) await s.batch()
}

/** What the order page asks before it shows the two buttons. */
async function buttons(s: ShopRefundScenario) {
  const { getSalesOrder } = await actions()
  const order = (await getSalesOrder(s.orderId))!
  const shipments = await s.db.shipment.findMany({ where: { orderId: s.orderId }, select: { status: true } })
  return {
    refund: canRefundOrder({ status: order.status, refundStatus: order.refundStatus, partlyShipped: order.partlyShipped === true, exchangeOffered: false }),
    markShipped: canMarkShipped({ status: order.status, shipmentStatuses: shipments.map((row) => row.status), outstandingQty: order.shipmentOutstandingQty, archived: order.archived, withdrawalUndecided: Boolean(order.withdrawalHoldAt) && !order.withdrawalApproved }),
  }
}

async function snapshot(s: ShopRefundScenario) {
  return {
    status: await statusOf(s),
    rows: await s.db.orderAllocation.findMany({ where: { orderId: s.orderId }, orderBy: { id: 'asc' } }),
    stock: await s.stockNow(),
    balances: await s.balances(),
  }
}

async function closeAndBatch(s: ShopRefundScenario) {
  const shipped = await markShipped(s)
  assert.equal(shipped.success, true, shipped.error)
  await s.batch()
  const completed = await (await actions()).updateSalesOrderStatus(s.orderId, 'COMPLETED')
  assert.equal(completed.success, true, completed.error)
  await s.batch()
  assert.equal(await statusOf(s), 'COMPLETED')
}

/** The closed books of an order refunded in IMS: its journals are sync-log rows, not the fixture's own list. */
async function ledgerWithImsRefunds(s: ShopRefundScenario) {
  const refunds = await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const rows = await s.db.accountingSyncLog.findMany({
    where: { type: { not: 'CREDIT_NOTE' }, OR: [{ type: { in: [...BATCH_TYPES] } }, { referenceId: { in: [s.orderId, ...refunds.map((r) => r.id)] } }] },
    select: { payload: true },
  })
  const lines = rows.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
  const net = (code: string) => Math.round(lines.filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  return { unearned: net('2100'), allocated: net('1210'), cogs: net('5000'), sales: 50 - 30 - net('4000') }
}

for (const kit of [false, true]) {
  for (const journaled of [true, false]) {
    const label = `${kit ? 'kit' : 'product'}, ${journaled ? 'journaled' : 'not yet journaled'}`

    test(`2 of 5 shipped (${label}): Shipped is refused and nothing changes`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await twoShipped(s, journaled)
        const before = await snapshot(s)
        const refused = await markShipped(s)
        assert.equal(refused.success, false)
        assert.match(String(refused.error), REFUSAL)
        assert.match(String(refused.error), kit ? /\(kit parts outstanding\)/ : /\(3 outstanding\)/)
        assert.deepEqual(await snapshot(s), before)

        // The storefront sync's token is refused too, as a failure that can clear.
        const { applySalesOrderStatusTransition } = await actions()
        const { INTERNAL_STATUS_TRANSITION_BYPASS } = await import('@/lib/sales/status-transition-bypass')
        const bypassed = await applySalesOrderStatusTransition(s.orderId, 'SHIPPED', undefined, { internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS })
        assert.equal(bypassed.success, false)
        assert.match(String(bypassed.error), REFUSAL)
        assert.notEqual(bypassed.permanent, true)
        assert.deepEqual(await snapshot(s), before)
        assert.deepEqual(await buttons(s), { refund: true, markShipped: false })
      })
    })

    test(`2 of 5 shipped (${label}): refund the 3 in the shop, then Shipped and Completed leave nothing open`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await twoShipped(s, journaled)
        await s.refund(3)
        assert.deepEqual(await s.stored(), [3], 'the refund cancelled the unshipped units')
        assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
        await closeAndBatch(s)
        assert.deepEqual(await s.balances(), CLOSED_BOOKS)
        assert.equal((await s.stockOf()).reserved, 0)
      })
    })

    test(`2 of 5 shipped (${label}): refund the 3 in IMS, then Shipped and Completed leave nothing open`, { skip }, async (t) => {
      await withShopOrder({ kit }, async (s) => {
        await twoShipped(s, journaled)
        // The IMS action prices its credit note from the line's VAT rate: a zero rate, as the order carries no tax.
        const zero = await s.db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
        // An active rate without a country is a candidate for every order: left behind, it changes what later files resolve.
        t.after(() => s.db.taxRate.delete({ where: { id: zero.id } }))
        await s.db.salesOrderLine.update({ where: { id: s.lineId }, data: { taxRateId: zero.id } })
        const { createRefund } = await actions()
        const refunded = await createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 3, totalBase: 30 }], 'Not sending the rest', undefined, { goodsCameBack: false })
        assert.equal(refunded.success, true, JSON.stringify(refunded))
        assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
        await closeAndBatch(s)
        assert.deepEqual(await ledgerWithImsRefunds(s), CLOSED_BOOKS)
        assert.equal((await s.stockOf()).reserved, 0)
      })
    })
  }
}

test('a parcel holding refunded units beside a dispatched one: Mark as shipped waits until it is reopened', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await twoShipped(s, true)
    const packed = await s.draft()
    await s.move(packed, ['PICKING', 'PACKED'])
    await s.refund(3)
    assert.deepEqual(await buttons(s), { refund: true, markShipped: false })
    const refused = await markShipped(s)
    assert.match(String(refused.error), /not all shipments are shipped yet/)
    const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
    const reopened = await reopenShipmentForRepackAction(packed)
    assert.equal(reopened.success, true, JSON.stringify(reopened))
    assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
    await closeAndBatch(s)
    assert.deepEqual(await s.balances(), CLOSED_BOOKS)
  })
})

test('a fully shipped order with a delivery charge line can still be set to Shipped', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.db.salesOrderLine.create({
      data: { orderId: s.orderId, description: 'Delivery', qty: 1, unitPriceForeign: 5, unitPriceBase: 5, taxForeign: 0, taxBase: 0, totalForeign: 5, totalBase: 5 },
    })
    await s.batch()
    await s.ship()
    // Despatch moves the order by itself; put it back to reach the status action's own check.
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
    const shipped = await markShipped(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.equal(await statusOf(s), 'SHIPPED')
  })
})

test('the storefront token cannot complete or deliver an order that has not shipped', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const { applySalesOrderStatusTransition } = await actions()
    const { INTERNAL_STATUS_TRANSITION_BYPASS } = await import('@/lib/sales/status-transition-bypass')
    assert.equal(await statusOf(s), 'ALLOCATED')
    const before = await snapshot(s)
    for (const target of ['COMPLETED', 'DELIVERED'] as const) {
      const refused = await applySalesOrderStatusTransition(s.orderId, target, undefined, { internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS })
      assert.equal(refused.success, false, target)
      assert.equal(refused.error, NOT_SHIPPED)
      assert.notEqual(refused.permanent, true)
    }
    assert.deepEqual(await snapshot(s), before)
  })
})

test('a warehouse despatch of a short order is still refused, and accepted once the rest is refunded', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await twoShipped(s, true)
    const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
    const despatch = () => applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED' })
    const short = await despatch()
    assert.equal(short.success, false)
    assert.equal(short.success ? '' : short.refusal, 'coverage_shortfall')
    assert.match(short.success ? '' : short.error, /or refund the units that will not be sent \(Refund is offered on a partly shipped order that is Allocated, Picking or Packing\)\.$/)
    await s.refund(3)
    const accepted = await despatch()
    assert.equal(accepted.success, true, accepted.success ? '' : accepted.error)
    assert.equal(await statusOf(s), 'SHIPPED')
    await s.batch()
    assert.deepEqual(await s.balances(), CLOSED_BOOKS)
  })
})

test('a short despatch warns with the two ways to finish the order', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const parcel = await s.draft(2)
    const { updateShipmentStatus } = await import('@/app/actions/allocation')
    for (const target of ['PICKING', 'PACKED', 'SHIPPED'] as const) {
      const moved = await updateShipmentStatus(parcel, target)
      assert.equal(moved.success, true, moved.error)
    }
    const warnings = await s.activity('shipped_short')
    assert.equal(warnings.length, 1)
    assert.match(String(warnings[0]!.description), /Allocate and ship the remainder, or refund the units that will not be sent and then mark the order as shipped\.$/)
  })
})

/** Ships line A alone: line B is taken off the draft before it is dispatched, so B stays allocated and unshipped. */
async function shipOnlyLineA(s: ShopRefundScenario, lineB: string) {
  const shipmentId = await s.draft()
  await s.db.shipmentLine.deleteMany({ where: { shipmentId, lineId: lineB } })
  await s.dispatch(shipmentId)
}

/** Moves one unit of the line's reservation (of each component) to a second warehouse, with the stock behind it. */
async function splitOverTwoWarehouses(t: TestContext, s: ShopRefundScenario, lineId: string) {
  const second = await s.db.warehouse.create({ data: { code: `W2${s.orderId.slice(-8)}`, name: `second ${s.orderId}`, availableForSale: true }, select: { id: true } })
  // Runs after the scenario has removed the order and the product's stock.
  t.after(() => s.db.warehouse.delete({ where: { id: second.id } }))
  const rows = await s.db.orderAllocation.findMany({ where: { orderId: s.orderId, lineId } })
  assert.ok(rows.length > 0, 'the line is allocated')
  for (const row of rows) {
    const units = Number(row.qty) / 3
    const layer = await s.db.costLayer.findFirstOrThrow({ where: { productId: row.productId, warehouseId: row.warehouseId, remainingQty: { gte: units } } })
    await s.db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: { decrement: units }, receivedQty: { decrement: units } } })
    await s.db.costLayer.create({ data: { productId: row.productId, warehouseId: second.id, receivedQty: units, remainingQty: units, unitCostBase: layer.unitCostBase } })
    await s.db.stockLevel.update({ where: { productId_warehouseId: { productId: row.productId, warehouseId: row.warehouseId } }, data: { quantity: { decrement: units }, reservedQty: { decrement: units } } })
    await s.db.stockLevel.create({ data: { productId: row.productId, warehouseId: second.id, quantity: units, reservedQty: units } })
    // The amount the batch posted for the row is split with it.
    const posted = row.allocationBatchAmount == null ? null : Number(row.allocationBatchAmount)
    const moved = posted == null ? null : Math.round(posted / Number(row.qty) * units * 1e4) / 1e4
    await s.db.orderAllocation.update({ where: { id: row.id }, data: { qty: { decrement: units }, ...(moved == null ? {} : { allocationBatchAmount: posted! - moved }) } })
    await s.db.orderAllocation.create({ data: { orderId: row.orderId, lineId: row.lineId, productId: row.productId, warehouseId: second.id, qty: units, allocationBatchAmount: moved, fulfillmentGraphVersion: row.fulfillmentGraphVersion } })
  }
}

/**
 * Line A (2 units) ships; line B (3 units) is refunded but the refund's accounting fails. Closing now would trim B's
 * allocation and its posted amount, the retry would relieve nothing and Allocated Inventory would stay at 12.
 */
for (const kit of [false, true]) {
  for (const where of ['shop', 'IMS'] as const) {
    test(`a refund waiting for its accounting (${kit ? 'kit' : 'product'}, ${where} refund): Shipped is refused until the retry succeeds`, { skip }, async (t) => {
      await withShopOrder({ kit, lines: [2, 3] }, async (s) => {
        await s.batch()
        const [, lineB] = s.lines
        await shipOnlyLineA(s, lineB!)
        await s.batch()
        await splitOverTwoWarehouses(t, s, lineB!)
        // Nothing releases B's reservation here: the refund is left exactly as a failed second step leaves it.
        const refundId = await s.refundWaiting(3, { inIms: where === 'IMS', ...(where === 'IMS' ? { noWarehouse: true } : {}), lines: [{ lineId: lineB!, qty: 3 }] })
        assert.equal((await (await actions()).getSalesOrder(s.orderId))!.refundWaitingAccounting, true)
        const before = await snapshot(s)

        const refused = await markShipped(s)
        assert.equal(refused.success, false)
        assert.equal(refused.error, WAITING_REFUND_REFUSAL)
        const { applySalesOrderStatusTransition } = await actions()
        const { INTERNAL_STATUS_TRANSITION_BYPASS } = await import('@/lib/sales/status-transition-bypass')
        const bypassed = await applySalesOrderStatusTransition(s.orderId, 'SHIPPED', undefined, { internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS })
        assert.equal(bypassed.error, WAITING_REFUND_REFUSAL)
        assert.notEqual(bypassed.permanent, true)
        assert.deepEqual(await snapshot(s), before)

        await s.retry(refundId)
        assert.equal((await (await actions()).getSalesOrder(s.orderId))!.refundWaitingAccounting, false)
        const accepted = await markShipped(s)
        assert.equal(accepted.success, true, accepted.error)
        await s.batch()
        const balances = await s.balances()
        assert.deepEqual({ unearned: balances.unearned, allocated: balances.allocated }, { unearned: 0, allocated: 0 })
        assert.equal((await s.stockOf()).reserved, 0)
      })
    })
  }
}

test('a refund whose credit note alone is held does not block Shipped', { skip }, async () => {
  await withShopOrder({ lines: [2, 3] }, async (s) => {
    await s.batch()
    await s.ship(2)
    await s.batch()
    const [, lineB] = s.lines
    const refunded = await s.refund(3, { lines: [{ lineId: lineB!, qty: 3 }] })
    // Staged, with the flag still set: what a held credit note leaves behind.
    await s.db.salesOrderRefund.update({ where: { id: refunded.createdRefund.id }, data: { accountingRetryRequired: true } })
    assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
    assert.equal((await (await actions()).getSalesOrder(s.orderId))!.refundWaitingAccounting, false)
    const accepted = await markShipped(s)
    assert.equal(accepted.success, true, accepted.error)
    await s.batch()
    assert.deepEqual(await s.balances(), CLOSED_BOOKS)
    assert.equal((await s.stockOf()).reserved, 0)
  })
})

/** The IMS refund of `qty` unshipped units, priced from a zero VAT rate on the line (the order carries no tax). */
async function refundInIms(t: TestContext, s: ShopRefundScenario, qty: number) {
  const zero = await s.db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
  t.after(() => s.db.taxRate.delete({ where: { id: zero.id } }))
  await s.db.salesOrderLine.update({ where: { id: s.lineId }, data: { taxRateId: zero.id } })
  return (await actions()).createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty, totalBase: qty * 10 }], 'Not sending the rest', undefined, { goodsCameBack: false })
}

/** A storefront link the import wrote; removed with the order's outbox rows. */
async function shopLink(t: TestContext, s: ShopRefundScenario) {
  const link = await s.db.shoppingOrderLink.create({ data: { orderId: s.orderId, connector: 'woocommerce', externalOrderId: `wc-${s.orderId}` }, select: { id: true } })
  t.after(() => s.db.shoppingOrderLink.deleteMany({ where: { id: link.id } }))
  // A shop order allocates only from storefront-synced warehouses.
  await s.db.warehouse.update({ where: { id: s.mainId }, data: { syncToStore: true } })
}

const outboxOperations = async (s: ShopRefundScenario) =>
  (await s.db.integrationOutbox.findMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } }, select: { operation: true } })).map((row) => row.operation).sort()

for (const held of ['PROCESSING', 'ON_HOLD'] as const) {
  for (const kit of [false, true]) {
    test(`${held}, partly shipped (${kit ? 'kit' : 'product'}): Refund is offered, the rest is refunded, Mark as shipped goes through Allocated`, { skip }, async (t) => {
      await withShopOrder({ kit }, async (s) => {
        await shopLink(t, s)
        await twoShipped(s, true)
        const { updateSalesOrderStatus } = await actions()
        const moved = await updateSalesOrderStatus(s.orderId, held)
        assert.equal(moved.success, true, moved.error)
        assert.deepEqual(await buttons(s), { refund: true, markShipped: false })

        // Still owed: the finish is refused and the order, its hold included, is left exactly as it was.
        const before = await snapshot(s)
        const outboxBefore = await outboxOperations(s)
        const short = await finish(s)
        assert.equal(short.success, false)
        assert.match(String(short.error), /^This order still owes units .+ It cannot be marked as shipped until they are shipped or refunded\.$/)
        assert.deepEqual(await snapshot(s), before)
        assert.deepEqual(await outboxOperations(s), outboxBefore, 'no release was queued')

        const refunded = await refundInIms(t, s, 3)
        assert.equal(refunded.success, true, JSON.stringify(refunded))
        assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
        assert.equal(await statusOf(s), held)

        // Allocate succeeds and changes nothing (what the order page now says), and the direct move still does not exist.
        const { autoAllocateOrder } = await import('@/app/actions/allocation')
        const allocation = await autoAllocateOrder(s.orderId)
        assert.deepEqual([allocation.success, allocation.allocationCount, allocation.unallocatedQty, await statusOf(s)], [true, 0, 0, held])
        const direct = await updateSalesOrderStatus(s.orderId, 'SHIPPED')
        assert.equal(direct.error, `Cannot transition sales order from ${held} to SHIPPED`)

        const shipped = await finish(s)
        assert.equal(shipped.success, true, shipped.error)
        assert.equal(await statusOf(s), 'SHIPPED')
        const logged = (await s.activity('status_changed')).filter((row) => row.level === 'INFO').map((row) => row.metadata as { previousStatus: string; newStatus: string })
        assert.ok(logged.some((row) => row.previousStatus === held && row.newStatus === 'SHIPPED'), JSON.stringify(logged))
        const queued = await outboxOperations(s)
        assert.equal(queued.includes('order.complete'), true, JSON.stringify(queued))
        assert.equal(queued.includes('order.release-hold'), held === 'ON_HOLD', JSON.stringify(queued))
        await s.batch()
        assert.equal((await s.stockOf()).reserved, 0)
        assert.deepEqual(await ledgerWithImsRefunds(s), CLOSED_BOOKS)
      })
    })
  }

  test(`${held}: the finish keeps the refusals of Mark as shipped`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await twoShipped(s, true)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: held } })
      const refusedUnchanged = async (expected: string | RegExp) => {
        const before = await snapshot(s)
        const refused = await finish(s)
        assert.equal(refused.success, false)
        if (typeof expected === 'string') assert.equal(refused.error, expected)
        else assert.match(String(refused.error), expected)
        assert.deepEqual(await snapshot(s), before)
      }
      await s.refundWaiting(3, { noWarehouse: true })
      await refusedUnchanged(WAITING_REFUND_REFUSAL)
      await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { accountingRetryRequired: false } })

      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      assert.equal((await buttons(s)).markShipped, false)
      await refusedUnchanged(/EU withdrawal request/)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: null } })

      await shopLink(t, s)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: null } })
      await refusedUnchanged(AWAITING_PAYMENT_ACTION_REFUSAL)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: new Date() } })
      const shipped = await finish(s)
      assert.equal(shipped.success, true, shipped.error)
    })
  })
}

test('Mark as shipped copies the parcels tracking numbers and the latest despatch date to the order', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const first = await s.draft(1)
    await s.dispatch(first)
    const second = await s.draft(1)
    await s.dispatch(second)
    const [early, late] = [new Date('2026-01-02T10:00:00Z'), new Date('2026-01-05T10:00:00Z')]
    await s.db.shipment.update({ where: { id: first }, data: { trackingNumber: 'TRK-LATE', shippedAt: late } })
    await s.db.shipment.update({ where: { id: second }, data: { trackingNumber: 'TRK-EARLY', shippedAt: early } })
    await s.refund(3)
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    const order = await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { trackingNumber: true, shippedAt: true } })
    assert.deepEqual(order, { trackingNumber: 'TRK-EARLY, TRK-LATE', shippedAt: late })
  })
})

test('Mark as shipped gives an erased order no tracking number', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const parcel = await s.draft(2)
    await s.dispatch(parcel)
    await s.db.shipment.update({ where: { id: parcel }, data: { trackingNumber: 'TRK-PARCEL' } })
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { erasedAt: new Date() } })
    await s.refund(3)
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { trackingNumber: true } })).trackingNumber, null)
  })
})

test('Mark as shipped keeps a tracking number the order already holds', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const parcel = await s.draft(2)
    await s.dispatch(parcel)
    await s.db.shipment.update({ where: { id: parcel }, data: { trackingNumber: 'TRK-PARCEL' } })
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { trackingNumber: 'TRK-OWN' } })
    await s.refund(3)
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { trackingNumber: true } })).trackingNumber, 'TRK-OWN')
  })
})

test('a kit with one part short is refused by naming kits, not a part count', { skip }, async () => {
  await withShopOrder({ kit: true }, async (s) => {
    const parcel = await s.draft()
    await s.db.shipmentLine.deleteMany({ where: { shipmentId: parcel, productId: s.parts[1]!.productId } })
    await s.db.shipment.update({ where: { id: parcel }, data: { status: 'SHIPPED', shippedAt: new Date() } })
    const refused = await markShipped(s)
    assert.match(String(refused.error), /: sh \(kit parts outstanding\)\./)
  })
})

test('one line split over two warehouses: what is owed is counted across both', { skip }, async (t) => {
  await withShopOrder({ lines: [2, 3] }, async (s) => {
    await s.batch()
    const [, lineB] = s.lines
    await splitOverTwoWarehouses(t, s, lineB!)
    const { createdShipments } = await s.rig.confirmSalesOrderShipments(s.db, s.orderId)
    const parcels = await s.db.shipment.findMany({ where: { id: { in: createdShipments.map((row) => row.id) } }, select: { id: true, warehouseId: true } })
    assert.equal(parcels.length, 2, 'one parcel per warehouse')
    await s.db.shipment.delete({ where: { id: parcels.find((row) => row.warehouseId !== s.mainId)!.id } })
    await s.dispatch(parcels.find((row) => row.warehouseId === s.mainId)!.id)
    await s.batch()
    const short = await markShipped(s)
    assert.match(String(short.error), /: sh \(1 outstanding\)\./)
    await s.refund(1, { lines: [{ lineId: lineB!, qty: 1 }] })
    assert.deepEqual(await buttons(s), { refund: true, markShipped: true })
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    await s.batch()
    assert.equal((await s.balances()).allocated, 0)
    assert.equal((await s.stockOf()).reserved, 0)
  })
})
