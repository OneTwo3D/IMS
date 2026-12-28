import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * AN ORDER WHOSE GOODS ARE ALL REFUNDED BUT NOT ITS SHIPPING IS NOT FULLY REFUNDED, AND IS STILL NOT SENT TO THE WAREHOUSE (a real database).
 *
 * Drives the REAL sweep over the REAL Prisma port. The warehouse connector is a double that records what it is asked to send: no warehouse is
 * contacted. Fixtures are unique per run and removed afterwards.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/wms-refunded-goods-not-pushed.test.ts would have been skipped.')
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sweep, limits] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/wms/order-push-sweep.ts'),
    import('../../lib/domain/sales/refund-limits.ts'),
  ])
  return { db, sweep, limits }
}
type Deps = Awaited<ReturnType<typeof deps>>

/** 3 units for 6000.00, shipping 5.99. `refundedUnits` of them are refunded; the shipping is not. */
async function seed(d: Deps, tag: string, refundedUnits: number) {
  const warehouse = await d.db.warehouse.create({ data: { code: tag, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const connection = await d.db.wmsConnection.create({ data: { connector: 'mintsoft', label: tag, active: true }, select: { id: true } })
  await d.db.externalWmsBinding.create({
    data: { connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `ext-${tag}`, active: true, stockSyncMode: 'ALIGN_TO_WMS', alignmentConfirmedAt: new Date() },
  })
  const product = await d.db.product.create({ data: { sku: `P-${tag}`, name: `Widget ${tag}` }, select: { id: true } })
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: `RG-${tag}`, status: 'PROCESSING', paidAt: new Date('2026-06-10T00:00:00Z'), shipFromWarehouseId: warehouse.id, customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      shippingForeign: 5.99, shippingBase: 5.99, subtotalForeign: 6000, totalForeign: 6005.99, subtotalBase: 6000, totalBase: 6005.99,
      lines: { create: [{ description: 'Widget', sku: `P-${tag}`, productId: product.id, qty: 3, unitPriceForeign: 2000, unitPriceBase: 2000, totalForeign: 6000, totalBase: 6000 }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const amount = refundedUnits * 2000
  await d.db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: amount, totalBase: amount, totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: order.lines[0]!.id, description: 'Widget', qty: refundedUnits, unitPriceBase: 2000, totalBase: amount }] } },
  })
  const full = d.limits.refundLimits({ totalBase: '6005.99', taxBase: '0' }, [{ totalBase: String(amount), totalsBasis: 'NET' }]).wouldBeFull()
  assert.equal(full, false, 'the 5.99 of shipping keeps the order open')
  await d.db.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'PARTIAL' } })
  return { warehouseId: warehouse.id, connectionId: connection.id, productId: product.id, orderId: order.id }
}
async function cleanup(d: Deps, s: Awaited<ReturnType<typeof seed>>) {
  await d.db.activityLog.deleteMany({ where: { entityId: s.orderId } })
  await d.db.refusedAction.deleteMany({ where: { entityId: s.orderId } })
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: s.orderId } } })
  await d.db.salesOrderRefund.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderLine.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrder.deleteMany({ where: { id: s.orderId } })
  await d.db.product.deleteMany({ where: { id: s.productId } })
  await d.db.externalWmsBinding.deleteMany({ where: { connectionId: s.connectionId } })
  await d.db.wmsConnection.deleteMany({ where: { id: s.connectionId } })
  await d.db.warehouse.deleteMany({ where: { id: s.warehouseId } })
}

/** Every order the sweep offers the warehouse, by IMS order id (other files' orders may be in the same database). */
async function sweepOnce(d: Deps) {
  const created = new Map<string, Array<{ quantity: number }>>()
  const amended = new Map<string, Array<{ quantity: number }>>()
  const connector = {
    pushOrder: async (input: { externalReference: string; lines: Array<{ quantity: number }> }) => {
      created.set(input.externalReference, input.lines)
      return { externalOrderId: `wms-${input.externalReference}`, externalOrderNumber: `WN-${input.externalReference}`, status: 'NEW' }
    },
    updateOrder: async (externalOrderId: string, input: { lines: Array<{ quantity: number }> }) => {
      amended.set(externalOrderId, input.lines)
      return { updated: true, status: 'NEW', itemsReconciled: true }
    },
    cancelOrder: async () => ({ cancelled: true, status: 'CANCELLED' }),
    addOrderComment: async () => {},
    verifyPushedOrder: async () => 'ours' as const,
    probeOrderPresence: async () => 'MISSING' as const,
  }
  await d.sweep.runWmsOrderPushSweepCore(connector as never, 'mintsoft', d.sweep.createPrismaWmsOrderPushPort(), { batchSize: 1000 })
  return { created, amended }
}
const linkOf = (d: Deps, orderId: string) => d.db.wmsOrderPushLink.findUnique({ where: { orderId }, select: { state: true, externalOrderId: true, lastError: true } })

test('every unit refunded, the shipping not: no warehouse order is created, on this sweep or the next', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 3)
  t.after(() => cleanup(d, s))
  for (let pass = 0; pass < 2; pass++) {
    assert.equal((await sweepOnce(d)).created.has(s.orderId), false, `sweep ${pass + 1} sends nothing`)
    const link = await linkOf(d, s.orderId)
    assert.equal(link?.state, 'VALIDATION_FAILED')
    assert.equal(link?.externalOrderId, null)
    assert.match(link?.lastError ?? '', /Every item of this order has been refunded/)
  }
})

test('two of three units refunded: the remaining unit is still sent', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 2)
  t.after(() => cleanup(d, s))
  assert.deepEqual((await sweepOnce(d)).created.get(s.orderId)?.map((line) => line.quantity), [1])
})

test('the last unit refunded after the order reached the warehouse: the amendment still takes the item off it', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 2)
  t.after(() => cleanup(d, s))
  await sweepOnce(d)
  assert.equal((await linkOf(d, s.orderId))?.state, 'SYNCED')
  const line = await d.db.salesOrderLine.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  await d.db.salesOrderRefund.create({
    data: { orderId: s.orderId, totalForeign: 2000, totalBase: 2000, totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: line.id, description: 'Widget', qty: 1, unitPriceBase: 2000, totalBase: 2000 }] } },
  })
  await d.db.$executeRaw`UPDATE sales_orders SET "updatedAt" = now() + interval '1 hour' WHERE id = ${s.orderId}`
  assert.deepEqual((await sweepOnce(d)).amended.get(`wms-${s.orderId}`), [], 'the guard is for creates only')
})
