/**
 * A return case that is refunded and booked in: the refund requested or paid while the goods are booked, a booking taken back
 * after the refund, and the hold let go by a case that closes through goods-in.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import test from 'node:test'

import { stockActor } from './return-case-goods-in-fixtures'
import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const ROUNDS = 4
const today = () => new Date().toISOString().slice(0, 10)
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const pay = async (caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null })
const theCase = (w: CaseRefundWorld) => w.db.returnCase.findUniqueOrThrow({ where: { id: w.caseId } })
const takeBack = (w: CaseRefundWorld, receiptId: string, requestId: string) => w.goodsIn.reverseReturnReceipt({ receiptId, requestId, actor: stockActor })
/** A whole order sent, and a case that wants `units` of it back. */
const returning = async (w: CaseRefundWorld, units: number) => {
  await w.batch(); await w.ship(); await w.batch(); await w.openCase('UNKNOWN', [units]); await w.approve()
}
const later = async <T>(ms: number, run: () => Promise<T>) => { await new Promise((resolve) => setTimeout(resolve, ms)); return run() }
const both = <A, B>(round: number, a: () => Promise<A>, b: () => Promise<B>) =>
  Promise.all([later(round % 2 ? 15 : 0, a), later(round % 2 ? 0 : 15, b)])
const moneyBack = async (w: CaseRefundWorld) => (await w.refunds()).reduce((sum, row) => sum + Number(row.totalForeign), 0)

test('a refund asked for, and then paid, while the goods are booked in', { skip, timeout: 600_000 }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, async (w) => {
      await returning(w, 2)
      const [made] = await both(round, () => w.request(w.caseId, { payBeforeGoods: { reason: 'agreed' } }), () => w.book(0, 1))
      await w.post()
      await both(round, () => pay(w.caseId, made.refundId), () => w.book(0, 1))
      await w.post()
      assert.equal((await theCase(w)).stage, 'CLOSED', `round ${round}`)
      assert.equal(await moneyBack(w), 20)
      await assertFinished(w, { sent: 3, kept: 30 }, `round ${round}`)
    })
  }
})

test('a booking taken back after the refund was asked for, or paid, pays nothing twice', { skip }, async () => {
  for (const paidFirst of [false, true]) {
    await withCaseRefunds(one, async (w) => {
      await returning(w, 2)
      const [first] = await w.book(0, 2)
      await w.post()
      const made = await w.request(w.caseId)
      await w.post()
      if (paidFirst) await pay(w.caseId, made.refundId)
      await w.post()
      await takeBack(w, first!.receiptId, 'u1')
      await w.post()
      assert.equal((await theCase(w)).stage, paidFirst ? 'WAITING_GOODS' : 'REFUND_DUE', `paid first ${paidFirst}`)
      await assert.rejects(() => w.request(w.caseId), /goods are not booked in|Nothing is left/)
      if (!paidFirst) await pay(w.caseId, made.refundId)
      await w.post()
      assert.equal((await theCase(w)).stage, 'WAITING_GOODS')
      await w.book(0, 2)
      await w.post()
      assert.equal((await theCase(w)).stage, 'CLOSED')
      assert.equal(await moneyBack(w), 20)
      await assertFinished(w, { sent: 3, kept: 30 }, `taken back, paid first ${paidFirst}`)
    })
  }
})

test('units sent after all: the case lets the order go, and closes when they are booked back', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const { createdShipments } = await w.rig.confirmSalesOrderShipments(w.db, w.s.orderId)
    await w.openCase('UNKNOWN', [2])
    const service = await import('@/lib/domain/returns/service')
    await service.approveReturnCase(w.caseId, { actorId: null, lines: [{ caseLineId: w.caseLines[0]!, route: 'CANCEL' }] }, new Date(), w.db)
    // The warehouse sent the parcel although the order was held: its record arrives.
    for (const { id: shipmentId } of createdShipments as Array<{ id: string }>) {
      for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED'] as const) {
        const moved = await w.rig.transitionShipmentStatus(w.db, { shipmentId, targetStatus, allowRecordWhenNotReady: true, completion: {} })
        assert.equal(moved.success, true, JSON.stringify(moved))
      }
    }
    const order = () => w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { returnHoldAt: true, status: true } })
    assert.equal((await order()).returnHoldAt, null)
    assert.equal((await theCase(w)).stage, 'WAITING_GOODS')
    await w.batch()
    await w.book(0, 2)
    await w.post()
    const made = await w.request(w.caseId)
    await w.post()
    await pay(w.caseId, made.refundId)
    await w.post()
    assert.equal((await theCase(w)).stage, 'CLOSED')
    await assertFinished(w, { sent: 3, kept: 30 }, 'sent after all')
  })
})
