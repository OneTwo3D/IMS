/** Requesting a refund from a return case, against a real database and through the app's own refund action. */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)

test('units not to be sent: one waiting refund with their quantity, the order let go, the stock entry at once', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const key = randomUUID()
    const made = await w.request(caseId, { idempotencyKey: key })
    assert.equal(made.replayed, false)
    const [refund] = await w.refunds()
    assert.equal(refund!.paymentState, 'WAITING')
    assert.equal(n(refund!.totalForeign), 20)
    assert.deepEqual(refund!.lines.map((line) => [n(line.qty), n(line.totalForeign), line.returnCaseLineId !== null]), [[2, 20, true]])
    const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })
    assert.equal(found.stage, 'REFUND_DUE')
    assert.ok(found.holdReleasedAt)
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })
    assert.equal(order.returnHoldAt, null)
    assert.notEqual(order.status, 'ON_HOLD')
    assert.equal((await w.stock()).reserved, 3)
    assert.equal(await w.refundNet('1210'), -8)
    assert.equal(await w.refundNet('4000'), 0, 'the sale is not taken back until the money is')

    assert.deepEqual(await w.request(caseId, { idempotencyKey: key }), { refundId: made.refundId, replayed: true })
    await assert.rejects(() => w.request(caseId, { idempotencyKey: key, payBeforeGoods: { reason: 'x' } }), /different request/)
    await assert.rejects(() => w.request(caseId), /Nothing is left to refund/)
    assert.equal((await w.refunds()).length, 1)
  })
})

test('returned units: nothing before they are booked in, unless a reason says why; then money only', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    const caseId = await w.open('RETURN', 2)
    await assert.rejects(() => w.request(caseId), /not booked in/)
    await assert.rejects(() => w.request(caseId, { payBeforeGoods: { reason: '  ' } }), /why the money goes back/)
    await w.request(caseId, { payBeforeGoods: { reason: 'long-standing customer' } })
    const [refund] = await w.refunds()
    assert.deepEqual(refund!.lines.map((line) => [n(line.qty), n(line.paidForQty), n(line.totalForeign)]), [[0, 2, 20]])
    const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { lines: true } })
    assert.equal(found.stage, 'REFUND_DUE')
    assert.deepEqual([found.lines[0]!.payBeforeGoods, found.lines[0]!.payBeforeGoodsReason], [true, 'long-standing customer'])
  })
})

test('the order discount comes off the proposal, and a changed amount stays within the line', { skip }, async () => {
  await withCaseRefunds({ ...one, discount: 5 }, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const { proposeCaseRefund } = await import('@/lib/domain/returns/case-refund')
    const proposal = await w.db.$transaction((tx) => proposeCaseRefund(tx, caseId))
    assert.deepEqual([proposal.discountForeign, proposal.totalForeign], [2, 18])
    await assert.rejects(() => w.request(caseId, { amounts: { [proposal.rows[0]!.key]: 51 } }), /Only 50\.00 is left/)
    await w.request(caseId)
    const [refund] = await w.refunds()
    assert.equal(n(refund!.totalForeign), 18)
  })
})

test('the whole order is not refunded while goods are still to be sent', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 0, { amounts: [{ kind: 'GOODWILL', agreedNet: 50 }] })
    await assert.rejects(() => w.request(caseId), /whole order while goods are still to be sent/)
    assert.equal((await w.refunds()).length, 0)
  })
})

test('units whose money was already given back are cancelled for 0, with nothing left waiting', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const money = await w.open('CANCEL', 0, { amounts: [{ kind: 'GOODWILL', agreedNet: 40, salesOrderLineId: w.lines[0]! }] })
    await w.request(money)
    await w.post()
    const caseId = await w.open('CANCEL', 2)
    // The 2 cancelled units are proposed at their own price, capped at the 10 left of the line: that would refund the whole order
    // while 3 units are still to be sent, so a person lowers it.
    await assert.rejects(() => w.request(caseId), /whole order while goods are still to be sent/)
    const [row] = await w.db.returnCaseLine.findMany({ where: { caseId } })
    await w.request(caseId, { amounts: { [`line:${row!.id}`]: 4 } })
    const [, second] = await w.refunds()
    assert.deepEqual(second!.lines.map((line) => [n(line.qty), n(line.totalForeign)]), [[2, 4]])
    await w.post()
    const third = await w.open('CANCEL', 1)
    await w.request(third, { amounts: { [`line:${(await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: third } })).id}`]: 0 } })
    const last = (await w.refunds())[2]!
    assert.deepEqual([n(last.totalForeign), last.paymentState, last.lines.map((line) => n(line.qty))], [0, null, [1]])
    assert.equal((await w.db.returnCase.findUniqueOrThrow({ where: { id: third } })).stage, 'CLOSED')
    assert.equal((await w.stock()).reserved, 2)
    assert.equal(await w.refundNet('1210'), -12)
  })
})

test('an operator refund of the order leaves what a case claims', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const refused = await w.s.request(4, { inIms: true, noWarehouse: true })
    assert.match(refused.success ? '' : refused.error, /Return case RMA\S+ already claims/)
    await w.s.refund(1, { inIms: true, noWarehouse: true })

    // The case still gets its two units.
    await w.post()
    await w.request(caseId)
    assert.equal((await w.refunds()).length, 2)
  })
})

test('a shop refund of the units a case claims marks them on the case and asks a question', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship([3]); await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const shop = await w.s.request(2, { noWarehouse: true })
    assert.equal(shop.success, true, shop.success ? '' : shop.error)
    const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { lines: { include: { refundLines: true } } } })
    assert.equal(found.openQuestion, 'refunded_outside')
    assert.equal(found.stage, 'TO_DECIDE')
    assert.equal(found.lines[0]!.refundLines.length, 1)
    assert.ok(found.holdReleasedAt, 'the units are off the order: nothing is left to hold back')
    await assert.rejects(() => w.request(caseId), /question a person must answer/)
  })
})

test('units a closed case paid back are not refunded a second time from the order, though their row has no quantity', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    await w.openCase('UNKNOWN', [2]); await w.approve(); await w.book(0, 2); await w.post()
    // Less money than the units cost: the money left on the line would allow a refund of 4 units.
    const [line] = await w.db.returnCaseLine.findMany({ where: { caseId: w.caseId }, select: { id: true } })
    const made = await w.request(w.caseId, { amounts: { [`line:${line!.id}`]: 5 } })
    await w.post()
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    await markCaseRefundPaid({ caseId: w.caseId, refundId: made.refundId, day: today(), reference: 'bank 1', actorId: null })
    assert.equal((await w.caseRow()).stage, 'CLOSED')
    await w.post()

    const four = await w.s.request(4, { inIms: true, noWarehouse: true })
    assert.match(four.success ? '' : four.error, /exceeds (the 3 still refundable|remaining refundable qty 3\.00)/)
    await w.s.refund(3, { inIms: true, noWarehouse: true })
  })
})

test('no money goes back on an order that was never paid or invoiced, whatever the case hold shows; the units are still cancelled for 0', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'PENDING_PAYMENT', paidAt: null, invoiceNumber: null } })
    await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    const caseId = await w.open('CANCEL', 2)
    assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'ON_HOLD')
    await assert.rejects(() => w.request(caseId), /has not been paid or invoiced/)
    assert.equal((await w.refunds()).length, 0)

    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    await w.request(caseId, { amounts: { [`line:${line.id}`]: 0 } })
    const [refund] = await w.refunds()
    assert.deepEqual([n(refund!.totalForeign), refund!.paymentState, refund!.lines.map((row) => n(row.qty))], [0, null, [2]])
  })
})

test('an order invoiced on account and not yet paid can be refunded, as from the order page', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'PENDING_PAYMENT', paidAt: null, invoiceNumber: `ACC-${w.s.orderId.slice(-6)}` } })
    await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    const caseId = await w.open('CANCEL', 2)
    await w.request(caseId)
    assert.equal((await w.refunds())[0]!.paymentState, 'WAITING')
  })
})

test('the status from before the hold is read from the hold in force, not from one that was released', { skip }, async () => {
  const { withdrawReturnCase } = await import('@/lib/domain/returns/service')
  for (const [first, then, refused] of [['PENDING_PAYMENT', 'PROCESSING', false], ['PROCESSING', 'PENDING_PAYMENT', true]] as const) {
    await withCaseRefunds(one, async (w) => {
      const move = (status: 'PENDING_PAYMENT' | 'PROCESSING') => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status, paidAt: null, invoiceNumber: null } })
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      await move(first)
      const earlier = await w.open('CANCEL', 1)
      await withdrawReturnCase(earlier, { actorId: null }, new Date(), w.db)
      await move(then)
      const caseId = await w.open('CANCEL', 2)
      if (refused) await assert.rejects(() => w.request(caseId), /has not been paid or invoiced/)
      else await w.request(caseId)
    })
  }
})

test('two holds on one order: the second records no status of its own, and the order goes back to the latest status a hold was put on', { skip }, async () => {
  const { withdrawReturnCase } = await import('@/lib/domain/returns/service')
  await withCaseRefunds(one, async (w) => {
    const status = async () => (await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status
    const recorded = async (id: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id } })).statusBeforeHold
    const drop = (id: string) => withdrawReturnCase(id, { actorId: null }, new Date(), w.db)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'PENDING_PAYMENT', paidAt: null } })
    const a = await w.open('CANCEL', 1)
    const b = await w.open('CANCEL', 1)
    assert.deepEqual([await recorded(a), await recorded(b)], ['PENDING_PAYMENT', null])
    await drop(a)
    assert.deepEqual([await status(), await recorded(b)], ['ON_HOLD', 'PENDING_PAYMENT'])
    await drop(b)
    assert.equal(await status(), 'PENDING_PAYMENT')

    // A person lifts the hold by hand, the order moves on, and a second case holds it again.
    const c = await w.open('CANCEL', 1)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'PROCESSING' } })
    const d = await w.open('CANCEL', 1)
    await drop(d)
    assert.equal(await status(), 'ON_HOLD')
    await drop(c)
    assert.equal(await status(), 'PROCESSING')
  })
})
