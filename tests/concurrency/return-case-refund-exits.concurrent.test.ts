/**
 * A return case always has a way to end, and the order always a way off its hold: refunds made outside a case that take part of what it
 * claims, money or units that have run out, holds and payments in either order, a withdrawal whose follow-up did not happen.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const two = { lines: [5, 3], layers: [{ wh: 'A' as const, qty: 8, cost: 4 }] }

const pay = async (caseId: string, refundId: string, paidGross?: number) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null, ...(paidGross === undefined ? {} : { paidGross }) })
const withdraw = async (caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const theCase = (w: CaseRefundWorld, id: string) => w.db.returnCase.findUniqueOrThrow({ where: { id } })
const theOrder = (w: CaseRefundWorld) => w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { status: true, returnHoldAt: true, refundStatus: true } })
const history = async (w: CaseRefundWorld, id: string) => (await w.db.returnCaseEvent.findMany({ where: { caseId: id } })).map((event) => event.code)
const answer = async (w: CaseRefundWorld, id: string) => {
  if ((await theCase(w, id)).openQuestion) await w.goodsIn.resolveReturnCaseQuestion({ caseId: id, actor: { userId: null, checkedPermission: 'sales.process' } as never })
}
/** A refund made in the shop: recorded whatever the cases claim. */
const shopRefund = async (w: CaseRefundWorld, qty: number) => {
  const made = await w.s.request(qty, { noWarehouse: true })
  assert.equal(made.success, true, made.success ? '' : made.error)
  if (!made.success) throw new Error('unreachable')
  await w.s.queueReversals(made.accountingSyncs)
  await w.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
  await w.s.release()
  await w.post()
  return made.createdRefund.id
}
/** Pays whatever the case can still ask for; the sentence when it can ask for nothing. */
const payRest = async (w: CaseRefundWorld, caseId: string) => {
  try {
    const made = await w.request(caseId)
    await w.post()
    if ((await w.refunds()).at(-1)!.paymentState === 'WAITING') await pay(caseId, made.refundId)
    await w.post()
    return 'paid'
  } catch (error) {
    return (error as Error).message
  }
}

test('a shop refund of more units than a case claims covers the claim in part, and the case ends', { skip }, async () => {
  for (const batched of [true, false]) {
    await withCaseRefunds(two, async (w) => {
      if (batched) await w.batch()
      const caseId = await w.open('CANCEL', 2)
      await shopRefund(w, 4)
      await answer(w, caseId)
      assert.equal((await theCase(w, caseId)).stage, 'CLOSED', `batched ${batched}`)
      assert.deepEqual(await theOrder(w), { status: (await theOrder(w)).status, returnHoldAt: null, refundStatus: 'PARTIAL' })
      assert.notEqual((await theOrder(w)).status, 'ON_HOLD')
      assert.equal((await w.refunds()).reduce((sum, row) => sum + n(row.totalForeign), 0), 40, 'nothing more was paid')
    })
  }
})

test('claim against shop refund, in every size and on both routes: the case ends and no unit or money goes back twice', { skip }, async () => {
  for (const [claim, out] of [[2, 4], [2, 5], [3, 3], [2, 2], [4, 5]] as const) {
    for (const route of ['CANCEL', 'RETURN'] as const) {
      const label = `${route} claim ${claim} shop ${out}`
      await withCaseRefunds(one, async (w) => {
        await w.batch()
        let caseId: string
        if (route === 'RETURN') { await w.ship(); await w.batch(); await w.openCase('UNKNOWN', [claim]); await w.approve(); caseId = w.caseId } else caseId = await w.open('CANCEL', claim)
        await shopRefund(w, out)
        await answer(w, caseId)
        if ((await theCase(w, caseId)).stage === 'WAITING_GOODS') { await w.book(0, claim); await w.post() }
        if ((await theCase(w, caseId)).stage === 'REFUND_DUE') assert.equal(await payRest(w, caseId), 'paid', label)
        assert.equal((await theCase(w, caseId)).stage, 'CLOSED', label)
        assert.equal((await theOrder(w)).returnHoldAt, null, label)
        const money = (await w.refunds()).reduce((sum, row) => sum + n(row.totalForeign), 0)
        assert.ok(money <= 50.001 && money >= out * 10, `${label}: ${money}`)
      })
    }
  }
})

test('two claims on one line, one shop refund over both: each is covered for its part', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const a = await w.open('CANCEL', 1)
    const b = await w.open('CANCEL', 2)
    const refundId = await shopRefund(w, 4)
    await answer(w, a); await answer(w, b)
    assert.deepEqual([(await theCase(w, a)).stage, (await theCase(w, b)).stage], ['CLOSED', 'CLOSED'])
    assert.equal((await theOrder(w)).returnHoldAt, null)
    const cover = (await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId } })).returnCaseCover as Array<{ qty: string }>
    assert.equal(cover.reduce((sum, row) => sum + n(row.qty), 0), 3)
  })
})

test('an agreed amount that no longer fits ends the case, and the history says so', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const goodwill = await w.open('CANCEL', 1)
    const rest = await w.open('CANCEL', 4)
    await w.stated(goodwill, 5)
    const first = await w.request(rest); await w.post(); await pay(rest, first.refundId); await w.post()
    const second = await w.request(goodwill); await w.post(); await pay(goodwill, second.refundId); await w.post()
    assert.equal((await theCase(w, goodwill)).stage, 'CLOSED')
    assert.equal((await theOrder(w)).returnHoldAt, null)
    assert.ok((await history(w, goodwill)).includes('nothing_left_to_refund'))
  })
  // The money runs out by another case's refund, without the case being touched itself.
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const amountOnly = await w.open('CANCEL', 0, { amounts: [{ kind: 'GOODWILL', agreedNet: 0.01 }] })
    assert.equal((await theCase(w, amountOnly)).stage, 'REFUND_DUE')
    const all = await w.open('CANCEL', 5)
    await w.stated(amountOnly, 5)
    const made = await w.request(all); await w.post(); await pay(all, made.refundId)
    assert.equal((await theCase(w, amountOnly)).stage, 'CLOSED')
    assert.ok((await history(w, amountOnly)).includes('nothing_left_to_refund'))
  })
})

test('a payment that arrives while a case holds an order that waited for it lets the order go on', { skip }, async () => {
  for (const [label, start, paidBefore, paidMeanwhile, ends] of [
    ['bank transfer paid during the hold', 'ON_HOLD', false, true, 'PROCESSING'],
    ['still not paid', 'ON_HOLD', false, false, 'ON_HOLD'],
    ['held by a person, already paid', 'ON_HOLD', true, false, 'ON_HOLD'],
    ['pending payment, paid during the hold', 'PENDING_PAYMENT', false, true, 'PROCESSING'],
  ] as const) {
    await withCaseRefunds(one, async (w) => {
      // An order waiting on hold for its payment carries the import's record of that.
      const awaiting = start === 'ON_HOLD' && !paidBefore ? { holdAwaitsPaymentSince: new Date() } : {}
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: start, paidAt: paidBefore ? new Date() : null, invoiceNumber: null, ...awaiting } })
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      const caseId = await w.open('CANCEL', 2)
      if (paidMeanwhile) await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { paidAt: new Date() } })
      await (await import('@/lib/domain/returns/service')).withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
      const order = await theOrder(w)
      assert.deepEqual([order.status, order.returnHoldAt], [ends, null], label)
    })
  }
})

test('after a deduction the next unit is proposed at its own price, and thirds add up to the line', { skip }, async () => {
  const proposed = async (w: CaseRefundWorld, caseId: string) => {
    const row = (await (await import('@/lib/domain/returns/case-refund')).proposeCaseRefund(w.db as never, caseId)).rows[0]!
    return { key: row.key, amount: row.amountForeign }
  }
  for (const discount of [0, 5]) {
    await withCaseRefunds({ ...one, discount }, async (w) => {
      await w.batch()
      for (let unit = 1; unit <= 5; unit++) {
        const caseId = await w.open('CANCEL', 1)
        const row = await proposed(w, caseId)
        assert.equal(row.amount, 10, `unit ${unit} discount ${discount}`)
        const made = await w.request(caseId); await w.post()
        const asked = n((await w.refunds()).at(-1)!.totalForeign)
        await pay(caseId, made.refundId, unit === 1 ? asked - 3 : undefined); await w.post()
      }
    })
  }
  // An agreed amount: 16 for two units, the first paid 5.
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship(); await w.batch(); await w.openCase('UNKNOWN', [2]); await w.approve()
    await w.db.returnCaseLine.update({ where: { id: w.caseLines[0]! }, data: { agreedNet: 16 } })
    await w.book(0, 1); await w.post(); const first = await w.request(w.caseId); await w.post(); await pay(w.caseId, first.refundId, 5); await w.post()
    await w.book(0, 1); await w.post()
    assert.equal((await proposed(w, w.caseId)).amount, 8)
  })
  // 10 over three units.
  await withCaseRefunds({ lines: [3], layers: [{ wh: 'A', qty: 3, cost: 4 }] }, async (w) => {
    const line = w.lines[0]!
    await w.db.salesOrderLine.update({ where: { id: line }, data: { totalForeign: '10', totalBase: '10' } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { subtotalForeign: '10', subtotalBase: '10', totalForeign: '10', totalBase: '10' } })
    await w.batch()
    const amounts: number[] = []
    for (let unit = 0; unit < 3; unit++) {
      const caseId = await w.open('CANCEL', 1)
      amounts.push((await proposed(w, caseId)).amount)
      const made = await w.request(caseId); await w.post(); await pay(caseId, made.refundId); await w.post()
    }
    assert.deepEqual(amounts, [3.33, 3.34, 3.33])
  })
})

test('a payment repeated with a different amount is refused', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId); await w.post()
    await pay(caseId, made.refundId, 18)
    assert.deepEqual(await pay(caseId, made.refundId, 18), { alreadyPaid: true })
    assert.deepEqual(await pay(caseId, made.refundId), { alreadyPaid: true })
    await assert.rejects(() => pay(caseId, made.refundId, 24), /already recorded as paid with 18\.00/)
  })
})

const reservedOf = async (w: CaseRefundWorld) => (await w.stock()).reserved
const followUps = async (w: CaseRefundWorld, refundId: string) => (await w.db.salesOrderRefundDeletion.findUniqueOrThrow({ where: { refundId } })).followUpsDoneAt

test('a withdrawal whose follow-up did not happen does it when asked again', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId)
    // The reservation cannot be written: the withdrawal stands, and the follow-up stays owed.
    await w.db.$executeRawUnsafe(`CREATE FUNCTION case_refund_block() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'blocked by the test'; END $$ LANGUAGE plpgsql`)
    await w.db.$executeRawUnsafe(`CREATE TRIGGER case_refund_block BEFORE INSERT OR UPDATE ON order_allocations FOR EACH ROW WHEN (NEW."orderId" = '${w.s.orderId}') EXECUTE FUNCTION case_refund_block()`)
    try {
      const out = await withdraw(caseId, made.refundId)
      assert.match(out.warning ?? '', /could not be reserved/)
      assert.equal(await followUps(w, made.refundId), null)
      assert.equal(await reservedOf(w), 3)
    } finally {
      await w.db.$executeRawUnsafe('DROP TRIGGER case_refund_block ON order_allocations')
      await w.db.$executeRawUnsafe('DROP FUNCTION case_refund_block()')
    }
    assert.deepEqual(await withdraw(caseId, made.refundId), { alreadyWithdrawn: true })
    assert.equal(await reservedOf(w), 5)
    assert.notEqual(await followUps(w, made.refundId), null)
  })
})

test('a withdrawal on a partly shipped order reserves the units again', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship([3]); await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId); await w.post()
    assert.deepEqual(await withdraw(caseId, made.refundId), { alreadyWithdrawn: false })
    assert.equal(await reservedOf(w), 2)
    await (await import('@/lib/domain/returns/service')).withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
    await assertFinished(w, { sent: 5, kept: 50 }, 'withdrawn, part shipped')
  })
})
