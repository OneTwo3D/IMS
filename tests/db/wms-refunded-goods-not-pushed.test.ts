import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * AN ORDER WHOSE GOODS ARE ALL REFUNDED BUT NOT ITS SHIPPING IS NOT FULLY REFUNDED, AND IS STILL NOT SENT TO THE WAREHOUSE (a real database).
 *
 * Drives the REAL sweep over the REAL Prisma port. The warehouse connector is a double that records what it is asked to send: no warehouse is
 * contacted. Fixtures are unique per run and removed afterwards.
 *
 * The same for money given back WITHOUT items (the shop refunds an amount: one refund line, quantity 0, no order line) once it covers the value of
 * the goods still to be sent: not created at the warehouse, and a task where the order is already there.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/wms-refunded-goods-not-pushed.test.ts would have been skipped.')
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sweep, limits, refunds, inbox] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/wms/order-push-sweep.ts'),
    import('../../lib/domain/sales/refund-limits.ts'),
    import('../../lib/domain/sales/refund-service.ts'),
    import('../../lib/domain/wms/push-recovery-affordance.ts'),
  ])
  return { db, sweep, limits, refunds, inbox }
}
type Deps = Awaited<ReturnType<typeof deps>>

/** 3 units for 6000.00 (or `unitPrice` each), shipping 5.99. `refundedUnits` of them are refunded; the shipping is not. */
async function seed(d: Deps, tag: string, refundedUnits: number, unitPrice = 2000, storeCredit = 0) {
  const goods = 3 * unitPrice
  // Store credit is a payment: the stored order total is what was left to pay after it.
  const total = Math.round((goods + 5.99 - storeCredit) * 100) / 100
  const warehouse = await d.db.warehouse.create({ data: { code: tag, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const connection = await d.db.wmsConnection.create({ data: { connector: 'mintsoft', label: tag, active: true }, select: { id: true } })
  await d.db.externalWmsBinding.create({
    data: { connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `ext-${tag}`, active: true, stockSyncMode: 'ALIGN_TO_WMS', alignmentConfirmedAt: new Date() },
  })
  // One zero rate on the line: the refund service takes an amount without items only on a uniformly taxed order.
  const rate = await d.db.taxRate.create({ data: { name: `VAT-${tag}`, rate: 0, accountingTaxType: `T-${tag}`, countryCode: 'ZZ' }, select: { id: true } })
  const product = await d.db.product.create({ data: { sku: `P-${tag}`, name: `Widget ${tag}` }, select: { id: true } })
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: `RG-${tag}`, status: 'PROCESSING', paidAt: new Date('2026-06-10T00:00:00Z'), shipFromWarehouseId: warehouse.id, customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      shippingForeign: 5.99, shippingBase: 5.99, subtotalForeign: goods, totalForeign: total, subtotalBase: goods, totalBase: total,
      ...(storeCredit > 0 ? { storeCreditForeign: storeCredit, storeCreditAssessment: 'ASSESSED' as const } : {}),
      lines: { create: [{ description: 'Widget', sku: `P-${tag}`, productId: product.id, qty: 3, unitPriceForeign: unitPrice, unitPriceBase: unitPrice, totalForeign: goods, totalBase: goods, taxRateId: rate.id }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const ids = { rateId: rate.id, warehouseId: warehouse.id, connectionId: connection.id, productId: product.id, orderId: order.id }
  if (refundedUnits === 0) return ids
  const amount = refundedUnits * unitPrice
  await d.db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: amount, totalBase: amount, totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: order.lines[0]!.id, description: 'Widget', qty: refundedUnits, unitPriceBase: unitPrice, totalForeign: amount, totalBase: amount }] } },
  })
  const full = d.limits.refundLimits({ totalBase: String(total), taxBase: '0', storeCreditForeign: '0', storeCreditAssessment: null, fxRateToBase: '1' }, [{ totalBase: String(amount), totalsBasis: 'NET' }]).wouldBeFull()
  assert.equal(full, false, 'the 5.99 of shipping keeps the order open')
  await d.db.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'PARTIAL' } })
  return ids
}
/** An amount given back without items, recorded by the real refund service (what a storefront refund of a plain amount becomes). */
async function refundAmount(d: Deps, orderId: string, amount: number) {
  const result = await d.refunds.createSalesOrderRefund(d.db, {
    orderId,
    lines: [{ productId: null, description: 'Refund', qty: 0, totalForeign: amount, totalBase: amount, lineKind: 'sale' }] as never,
    reason: 'amount only', creditNotePrefix: `CNRG-${orderId.slice(-8)}-`, accountingSettings: null,
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
}
const tasksOf = (d: Deps, orderId: string) => d.db.wmsOperatorTask.findMany({ where: { orderId, reason: 'REFUND_NOTE' }, select: { queryText: true } })
async function cleanup(d: Deps, s: Awaited<ReturnType<typeof seed>>) {
  await d.db.activityLog.deleteMany({ where: { entityId: s.orderId } })
  await d.db.refusedAction.deleteMany({ where: { entityId: s.orderId } })
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: s.orderId } })
  await d.db.wmsOperatorTask.deleteMany({ where: { orderId: s.orderId } })
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: s.orderId } })
  await d.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: s.orderId } } })
  await d.db.salesOrderRefund.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderLine.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrder.deleteMany({ where: { id: s.orderId } })
  await d.db.product.deleteMany({ where: { id: s.productId } })
  await d.db.taxRate.deleteMany({ where: { id: s.rateId } })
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


for (const [size, unitPrice] of [['large', 2000], ['ordinary', 100 / 3]] as const) {
  const price = Math.round(unitPrice * 100) / 100
  const goods = Math.round(3 * price * 100) / 100

  test(`${size} order, not at the warehouse: the goods value refunded without items holds the create`, { skip }, async (t) => {
    const d = await deps()
    const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, price)
    t.after(() => cleanup(d, s))
    await refundAmount(d, s.orderId, goods)
    for (let pass = 0; pass < 2; pass++) {
      assert.equal((await sweepOnce(d)).created.has(s.orderId), false, `sweep ${pass + 1} sends nothing`)
      const link = await linkOf(d, s.orderId)
      assert.equal(link?.state, 'VALIDATION_FAILED')
      assert.match(link?.lastError ?? '', /cover the value of the goods still to be sent.*Create Shipments/)
    }
    assert.deepEqual(await tasksOf(d, s.orderId), [], 'nothing is at the warehouse, so there is no task')
  })

  test(`${size} order, already at the warehouse: the same refund raises one task and cancels nothing`, { skip }, async (t) => {
    const d = await deps()
    const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, price)
    t.after(() => cleanup(d, s))
    await sweepOnce(d)
    assert.equal((await linkOf(d, s.orderId))?.state, 'SYNCED')
    await refundAmount(d, s.orderId, goods)
    const tasks = await tasksOf(d, s.orderId)
    assert.equal(tasks.length, 1)
    assert.match(tasks[0]!.queryText, /without items.*If the goods must not be sent, please cancel/)
    await sweepOnce(d)
    assert.equal((await linkOf(d, s.orderId))?.state, 'SYNCED', 'IMS does not cancel by itself')
    assert.equal((await tasksOf(d, s.orderId)).length, 1)
  })
}

test('several amounts: below the goods value the order is sent as before; once they add up it is held, or a task is raised', { skip }, async (t) => {
  const d = await deps()
  const unsent = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100)
  const sent = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100)
  t.after(() => cleanup(d, unsent))
  t.after(() => cleanup(d, sent))
  await sweepOnce(d)
  // Put one of the two back to "not yet at the warehouse".
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: unsent.orderId } })
  await refundAmount(d, unsent.orderId, 200)
  await refundAmount(d, sent.orderId, 200)
  assert.deepEqual((await sweepOnce(d)).created.get(unsent.orderId)?.map((line) => line.quantity), [3], 'a goodwill amount below the goods value changes nothing')
  assert.deepEqual(await tasksOf(d, sent.orderId), [])
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: unsent.orderId } })
  await refundAmount(d, unsent.orderId, 100)
  await refundAmount(d, sent.orderId, 100)
  assert.equal((await sweepOnce(d)).created.has(unsent.orderId), false)
  assert.equal((await tasksOf(d, sent.orderId)).length, 1)
})

test('a parked order that is now fully refunded or cancelled leaves Sync > Exceptions, unless it may have reached the warehouse', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 3)
  t.after(() => cleanup(d, s))
  await sweepOnce(d)
  const listed = async () => (await d.db.wmsOrderPushLink.count({ where: { AND: [d.inbox.WMS_PUSH_INBOX_WHERE, { orderId: s.orderId }] } })) === 1
  const order = (data: Record<string, unknown>) => d.db.salesOrder.update({ where: { id: s.orderId }, data })
  const link = (data: Record<string, unknown>) => d.db.wmsOrderPushLink.update({ where: { orderId: s.orderId }, data })
  assert.equal(await listed(), true, 'partly refunded: a person still has to act')
  await order({ refundStatus: 'FULL' })
  assert.equal(await listed(), false, 'fully refunded')
  await order({ refundStatus: 'PARTIAL', status: 'CANCELLED' })
  assert.equal(await listed(), false, 'cancelled')
  await link({ dispatchedCallFloor: 1 })
  assert.equal(await listed(), true, 'a create may have been sent')
  await link({ dispatchedCallFloor: 0, externalOrderId: 'E-1' })
  assert.equal(await listed(), true, 'the warehouse holds an order')
  await link({ externalOrderId: null, state: 'DEAD_LETTER' })
  assert.equal(await listed(), true, 'a failed push is not a payload that never built')
  await link({ state: 'VALIDATION_FAILED' })
  // Sent by hand (or otherwise gone): the warehouse will never be sent it, so there is nothing left to do on the row.
  for (const status of ['SHIPPED', 'DELIVERED', 'COMPLETED']) {
    await order({ status })
    assert.equal(await listed(), false, status)
    await link({ dispatchedCallFloor: 1 })
    assert.equal(await listed(), true, `${status}, a create may have been sent`)
    await link({ dispatchedCallFloor: 0 })
  }
  await order({ status: 'PROCESSING' })
  assert.equal(await listed(), true, 'still to be sent: listed')
})

test('store credit is a payment, not a discount: a goodwill amount below the goods value is still sent, one that covers them is held', { skip }, async (t) => {
  const d = await deps()
  // Goods 300.00, shipping 5.99, 280.00 paid by store credit: 25.99 left to pay.
  const unsent = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100, 280)
  const sent = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100, 280)
  // 3.00 of credit, so that an amount for all the goods still leaves the order partly refunded.
  const covered = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100, 3)
  for (const s of [unsent, sent, covered]) t.after(() => cleanup(d, s))
  await sweepOnce(d)
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: [unsent.orderId, covered.orderId] } } })
  await refundAmount(d, unsent.orderId, 20)
  await refundAmount(d, sent.orderId, 20)
  await refundAmount(d, covered.orderId, 300)
  const { created } = await sweepOnce(d)
  assert.deepEqual(created.get(unsent.orderId)?.map((line) => line.quantity), [3])
  assert.deepEqual(await tasksOf(d, sent.orderId), [])
  assert.equal(created.has(covered.orderId), false)
  assert.match((await linkOf(d, covered.orderId))?.lastError ?? '', /cover the value of the goods still to be sent/)
})

test('an amount, then units, on an order at the warehouse: the one task asks to cancel or else to remove the refunded units', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `rg${randomUUID().slice(0, 8)}`, 0, 100)
  t.after(() => cleanup(d, s))
  await sweepOnce(d)
  await refundAmount(d, s.orderId, 200)
  assert.deepEqual(await tasksOf(d, s.orderId), [], 'below the goods value: no task')
  const line = await d.db.salesOrderLine.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  const result = await d.refunds.createSalesOrderRefund(d.db, {
    orderId: s.orderId,
    lines: [{ lineId: line.id, productId: s.productId, description: 'Widget', qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' }] as never,
    reason: 'one unit', creditNotePrefix: `CNRG-${s.orderId.slice(-8)}-`, accountingSettings: null,
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  const tasks = await tasksOf(d, s.orderId)
  assert.equal(tasks.length, 1)
  assert.match(tasks[0]!.queryText, /please cancel warehouse order/)
  assert.match(tasks[0]!.queryText, /remove the refunded items/)
  assert.doesNotMatch(tasks[0]!.queryText, /nothing needs to change/)
})
