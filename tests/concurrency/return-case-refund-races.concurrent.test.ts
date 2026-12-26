/**
 * Refunds of a return case while something else changes the same order, truly in parallel, ten times each. Whatever wins, no unit and
 * no money goes back twice and the books agree with what was sent and paid.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const ROUNDS = 10
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)

const race = (name: string, body: (w: CaseRefundWorld, round: number) => Promise<void>) =>
  test(name, { skip, timeout: 600_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) await withCaseRefunds(one, (w) => body(w, round))
  })
/** Gives one side a head start on every second round, so that both orders of arrival happen. */
const later = async <T>(ms: number, run: () => Promise<T>) => { await new Promise((resolve) => setTimeout(resolve, ms)); return run() }
const both = <A, B>(round: number, a: () => Promise<A>, b: () => Promise<B>) =>
  Promise.allSettled([later(round % 2 ? 15 : 0, a), later(round % 2 ? 0 : 15, b)]) as Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]>
const ok = (result: PromiseSettledResult<unknown>) => result.status === 'fulfilled'
const why = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected' ? (result.reason as Error).message : 'ok')

const pay = async (w: CaseRefundWorld, caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null })
const withdraw = async (w: CaseRefundWorld, caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const units = async (w: CaseRefundWorld) => (await w.refunds()).flatMap((refund) => refund.lines).reduce((sum, line) => sum + n(line.qty), 0)
const money = async (w: CaseRefundWorld) => (await w.refunds()).reduce((sum, refund) => sum + n(refund.totalForeign), 0)
/** An ordinary refund as the order page records it (the old route), with its follow-up entries. */
const ordinary = async (w: CaseRefundWorld, qty: number) => {
  const made = await w.s.request(qty, { inIms: true, noWarehouse: true })
  if (!made.success) throw new Error(made.error)
  await w.s.queueReversals(made.accountingSyncs)
  await w.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
  return made
}

race('two requests for the same units: exactly one', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const results = await both(round, () => w.request(caseId), () => w.request(caseId))
  assert.equal(results.filter(ok).length, 1, results.map(why).join(' / '))
  assert.deepEqual([(await w.refunds()).length, await units(w), await money(w)], [1, 2, 20])
})

race('the same request twice at once: one refund, the same answer', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const idempotencyKey = randomUUID()
  const results = await both(round, () => w.request(caseId, { idempotencyKey }), () => w.request(caseId, { idempotencyKey }))
  assert.equal(results.filter(ok).length, 2, results.map(why).join(' / '))
  const [a, b] = results.map((result) => (result as PromiseFulfilledResult<{ refundId: string; replayed: boolean }>).value)
  assert.equal(a!.refundId, b!.refundId)
  assert.equal((await w.refunds()).length, 1)
})

race('a request and an ordinary refund of the other units: both, and nothing twice', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const results = await both(round, () => w.request(caseId), () => ordinary(w, 3))
  // While the other refund's stock entry is still being queued the second one is told to wait, as between any two refunds:
  // either of the two, whichever came second.
  assert.ok(results.some(ok), results.map(why).join(' / '))
  if (!ok(results[0])) { assert.match(why(results[0]), /unresolved accounting/); await w.request(caseId) }
  if (!ok(results[1])) { assert.match(why(results[1]), /unresolved accounting/); await ordinary(w, 3) }
  assert.deepEqual([await units(w), await money(w)], [5, 50])
})

race('a request and an ordinary refund that wants the same units: the ordinary one is refused', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const results = await both(round, () => w.request(caseId), () => ordinary(w, 4))
  assert.deepEqual(results.map(ok), [true, false], results.map(why).join(' / '))
  assert.deepEqual([await units(w), await money(w)], [2, 20])
})

race('a request and a shop refund import of the same units: the shop refund is kept, the units go back once', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 5)
  const results = await both(round, () => w.request(caseId), () => w.s.request(5, { noWarehouse: true }))
  const shop = results[1]
  assert.equal(shop.status, 'fulfilled', why(shop))
  const recorded = shop.status === 'fulfilled' && shop.value.success
  // Whichever came second is refused; a shop refund refused here is parked by the import for a person.
  assert.equal(results.filter(ok).length - (recorded ? 0 : 1), 1, `${why(results[0])} / shop recorded ${recorded}`)
  assert.deepEqual([(await w.refunds()).length, await units(w), await money(w)], [1, 5, 50])
})

race('a request and the dispatch of the parcel: paid for once, and a question when the refunded units left', async (w, round) => {
  await w.batch()
  const { createdShipments } = await w.rig.confirmSalesOrderShipments(w.db, w.s.orderId)
  const shipmentId = createdShipments[0]!.id
  for (const targetStatus of ['PICKING', 'PACKED'] as const) await w.rig.transitionShipmentStatus(w.db, { shipmentId, targetStatus, allowRecordWhenNotReady: true })
  const caseId = await w.open('CANCEL', 2)
  const results = await both(round, () => w.request(caseId), async () => {
    const moved = await w.rig.transitionShipmentStatus(w.db, { shipmentId, targetStatus: 'SHIPPED', allowRecordWhenNotReady: true, completion: {} })
    if (!moved.success) throw new Error(JSON.stringify(moved))
  })
  assert.equal(results[1].status, 'fulfilled', why(results[1]))
  const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { lines: true } })
  if (ok(results[0])) {
    assert.equal(found.openQuestion, 'shipped_after_refund')
    assert.equal(await units(w), 2)
  } else {
    assert.deepEqual(found.lines.map((line) => line.route), ['RETURN'], why(results[0]))
    assert.equal((await w.refunds()).length, 0)
  }
})

race('paid twice at once: one payment, one set of entries', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const made = await w.request(caseId)
  await w.post()
  const results = await both(round, () => pay(w, caseId, made.refundId), () => pay(w, caseId, made.refundId))
  assert.deepEqual(results.map(why), ['ok', 'ok'])
  assert.deepEqual(results.map((result) => (result as PromiseFulfilledResult<{ alreadyPaid: boolean }>).value.alreadyPaid).sort(), [false, true])
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: made.refundId, type: 'CREDIT_NOTE' } }), 1)
  await assertFinished(w, { sent: 3, kept: 30 }, `round ${round}`)
})

race('paid and withdrawn at once: one of the two', async (w, round) => {
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const made = await w.request(caseId)
  await w.post()
  const results = await both(round, () => pay(w, caseId, made.refundId), () => withdraw(w, caseId, made.refundId))
  assert.equal(results.filter(ok).length, 1, results.map(why).join(' / '))
  if (ok(results[0])) {
    await assertFinished(w, { sent: 3, kept: 30 }, `paid, round ${round}`)
  } else {
    assert.equal((await w.refunds()).length, 0, why(results[0]))
    assert.equal(await w.refundNet('2100'), 0)
    assert.equal((await w.stock()).reserved, 5)
  }
})

race('a request and the nightly batch', async (w, round) => {
  const caseId = await w.open('CANCEL', 2)
  const results = await both(round, () => w.request(caseId), () => w.s.batch())
  assert.deepEqual(results.map(why), ['ok', 'ok'])
  const made = (results[0] as PromiseFulfilledResult<{ refundId: string }>).value
  await w.post()
  await pay(w, caseId, made.refundId)
  await assertFinished(w, { sent: 3, kept: 30 }, `round ${round}`)
})

race('opening a case and refunding the order: the same units are never paid twice', async (w, round) => {
  await w.batch()
  const results = await both(round, () => w.open('CANCEL', 5), () => ordinary(w, 5))
  if (ok(results[0])) {
    const caseId = (results[0] as PromiseFulfilledResult<string>).value
    const asked = await Promise.allSettled([w.request(caseId)])
    assert.equal(ok(asked[0]!), !ok(results[1]), `${why(asked[0]!)} / ${why(results[1])}`)
  } else {
    assert.equal(results[1].status, 'fulfilled', why(results[1]))
  }
  assert.deepEqual([(await w.refunds()).length, await units(w), await money(w)], [1, 5, 50])
})
