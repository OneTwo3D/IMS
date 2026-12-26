/**
 * Stopping the shipment of units a return case does not want sent: the case's own hold on the order, the confirmation,
 * and a dispatch that arrives anyway.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { withWorld, type World } from './return-case-goods-in-fixtures'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const options = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }], caseKind: 'none' as const }

async function modules() {
  const [stop, service, allocation, eligibility] = await Promise.all([
    import('@/lib/domain/returns/return-stop'),
    import('@/lib/domain/returns/service'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/wms/create-eligibility'),
  ])
  return { ...stop, ...service, ...allocation, ...eligibility }
}

async function openCancel(w: World, qty: number) {
  await w.openCase('UNKNOWN', [qty])
  return w.caseId
}

const approveCancel = async (w: World, caseId: string) => {
  const m = await modules()
  const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
  return m.approveReturnCase(caseId, { actorId: null, lines: [{ caseLineId: line.id, route: 'CANCEL' }] }, new Date(), w.db)
}

const order = (w: World) => w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { status: true, returnHoldAt: true } })
const caseRow = (w: World, id: string) => w.db.returnCase.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { route: 'asc' } } } })

async function eligible(w: World) {
  const m = await modules()
  return (await w.db.salesOrder.count({ where: { id: w.s.orderId, returnHoldAt: m.WMS_CREATE_ELIGIBLE_ORDER_FENCES.returnHoldAt } })) === 1
}

const moveStatus = async (w: World, targetStatus: 'PROCESSING' | 'ALLOCATED' | 'ON_HOLD') => {
  const m = await modules()
  return w.db.$transaction((tx) => m.updateSalesOrderStatusUnderLock(tx, { orderId: w.s.orderId, targetStatus, bypass: true }))
}

async function withWms(w: World, body: (connectionId: string) => Promise<void>) {
  const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `stop-${randomUUID().slice(0, 8)}` } })
  try {
    await body(connection.id)
  } finally {
    await w.db.wmsOrderPushLink.deleteMany({ where: { orderId: w.s.orderId } })
    await w.db.wmsConnection.delete({ where: { id: connection.id } })
  }
}

test('approving units not to send holds the order; with no warehouse system nobody has to confirm', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    const before = (await order(w)).status
    const caseId = await openCancel(w, 2)
    assert.equal((await order(w)).returnHoldAt, null, 'an undecided case holds nothing')
    const derived = await approveCancel(w, caseId)
    assert.equal(derived.stage, 'REFUND_DUE')
    const held = await order(w)
    assert.equal(held.status, 'ON_HOLD')
    assert.ok(held.returnHoldAt)
    assert.equal(await eligible(w), false)
    await assert.rejects(() => moveStatus(w, 'PROCESSING'), /a return case holds this order/)
    assert.equal((await order(w)).status, 'ON_HOLD')
    assert.equal((await caseRow(w, caseId)).statusBeforeHold, before)
  })
})

test('with a warehouse system the case is stopping until it is on record', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    await withWms(w, async () => {
      const m = await modules()
      await w.db.wmsOrderPushLink.create({ data: { orderId: w.s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `x-${randomUUID()}` } })
      const caseId = await openCancel(w, 2)
      assert.equal((await approveCancel(w, caseId)).stage, 'STOPPING')
      // A hold the warehouse has not confirmed proves nothing.
      await w.db.wmsOrderPushLink.update({ where: { orderId: w.s.orderId }, data: { state: 'HELD', cancelledAt: null } })
      await m.autoConfirmStoppedCases(w.db)
      assert.equal((await caseRow(w, caseId)).stage, 'STOPPING')
      await w.db.wmsOrderPushLink.update({ where: { orderId: w.s.orderId }, data: { cancelledAt: new Date() } })
      await m.autoConfirmStoppedCases(w.db)
      assert.equal((await caseRow(w, caseId)).stage, 'REFUND_DUE')
      assert.equal((await order(w)).status, 'ON_HOLD', 'a confirmed stop keeps the hold until the units are off the order')
    })
  })
})

test('a person confirms the stop; a queued order that was never tried needs nobody', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    await withWms(w, async () => {
      const m = await modules()
      const caseId = await openCancel(w, 2)
      assert.equal((await approveCancel(w, caseId)).stage, 'STOPPING', 'no link while a warehouse system is connected: a person confirms')
      assert.equal((await m.confirmStopped({ caseId, actorId: null }, new Date(), w.db)).stage, 'REFUND_DUE')
      await assert.rejects(() => m.confirmStopped({ caseId, actorId: null }, new Date(), w.db), /no units waiting/)
      await m.rejectReturnCase(caseId, { actorId: null }, new Date(), w.db).catch(() => undefined)
      await m.withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
      await w.db.wmsOrderPushLink.create({ data: { orderId: w.s.orderId, connector: 'mintsoft' } })
      const second = await openCancel(w, 2)
      assert.equal((await approveCancel(w, second)).stage, 'REFUND_DUE')
    })
  })
})

test('the hold is released by the case that set it, and only its own mark', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    const m = await modules()
    const before = (await order(w)).status
    const first = await openCancel(w, 1)
    await approveCancel(w, first)
    const second = await openCancel(w, 1)
    await approveCancel(w, second)
    await m.withdrawReturnCase(first, { actorId: null }, new Date(), w.db)
    assert.equal((await order(w)).status, 'ON_HOLD')
    assert.ok((await order(w)).returnHoldAt, 'the other case still holds it')
    await m.withdrawReturnCase(second, { actorId: null }, new Date(), w.db)
    assert.deepEqual(await order(w), { status: before, returnHoldAt: null })
    assert.equal(await eligible(w), true)

    // A person's hold stays.
    await moveStatus(w, 'ON_HOLD')
    const third = await openCancel(w, 1)
    await approveCancel(w, third)
    await m.withdrawReturnCase(third, { actorId: null }, new Date(), w.db)
    assert.deepEqual(await order(w), { status: 'ON_HOLD', returnHoldAt: null })

    // A withdrawal hold placed while the case holds the order stays too.
    await moveStatus(w, 'PROCESSING')
    const fourth = await openCancel(w, 1)
    await approveCancel(w, fourth)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { withdrawalHoldAt: new Date() } })
    await m.withdrawReturnCase(fourth, { actorId: null }, new Date(), w.db)
    assert.deepEqual(await order(w), { status: 'ON_HOLD', returnHoldAt: null })
  })
})

test('cancelling the order ends the hold, and nothing is put back', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    const m = await modules()
    const caseId = await openCancel(w, 2)
    await approveCancel(w, caseId)
    await w.db.$transaction((tx) => m.updateSalesOrderStatusUnderLock(tx, { orderId: w.s.orderId, targetStatus: 'CANCELLED', bypass: true }))
    assert.deepEqual(await order(w), { status: 'CANCELLED', returnHoldAt: null })
  })
})

test('units that leave while the case is stopping become units that come back', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    await withWms(w, async () => {
      // A parcel of 4 is on the packing table when the case asks for 2 not to be sent.
      const { createdShipments } = await w.rig.confirmSalesOrderShipments(w.db, w.s.orderId)
      const shipmentId = createdShipments[0]!.id
      const row = await w.db.shipmentLine.findFirstOrThrow({ where: { shipmentId } })
      await w.db.shipmentLine.update({ where: { id: row.id }, data: { qty: '4' } })
      const caseId = await openCancel(w, 2)
      assert.equal((await approveCancel(w, caseId)).stage, 'STOPPING')
      for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED'] as const) {
        const moved = await w.rig.transitionShipmentStatus(w.db, { shipmentId, targetStatus, allowRecordWhenNotReady: true })
        assert.equal(moved.success, true, JSON.stringify(moved))
      }
      const found = await caseRow(w, caseId)
      assert.deepEqual(found.lines.map((line) => [line.route, Number(line.approvedQty)]).sort(), [['CANCEL', 1], ['RETURN', 1]])
      assert.equal(found.stage, 'STOPPING', 'one unit is still to be stopped')
      assert.equal((await order(w)).status, 'ON_HOLD')
      assert.ok(await w.db.returnCaseEvent.findFirst({ where: { caseId, code: 'dispatched_while_stopping' } }))
    })
  })
})

test('all the units leave: the case stops stopping and the order is let go', { skip: !RUN }, async () => {
  await withWorld(options, async (w) => {
    await withWms(w, async () => {
      const { createdShipments } = await w.rig.confirmSalesOrderShipments(w.db, w.s.orderId)
      const shipmentId = createdShipments[0]!.id
      const caseId = await openCancel(w, 2)
      await approveCancel(w, caseId)
      for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED'] as const) {
        const moved = await w.rig.transitionShipmentStatus(w.db, { shipmentId, targetStatus, allowRecordWhenNotReady: true, completion: {} })
        assert.equal(moved.success, true, JSON.stringify(moved))
      }
      const found = await caseRow(w, caseId)
      assert.deepEqual(found.lines.map((line) => [line.route, Number(line.approvedQty)]), [['RETURN', 2]])
      assert.equal(found.stage, 'WAITING_GOODS')
      assert.deepEqual(await order(w), { status: 'SHIPPED', returnHoldAt: null })
    })
  })
})
