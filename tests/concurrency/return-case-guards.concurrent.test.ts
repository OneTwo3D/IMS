/**
 * What must hold before return cases are switched on: a unit and a sum of money are claimed once, whether by a case, by two
 * cases or by a refund made beside them, also when both arrive at the same moment.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const ROUNDS = 10
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const goodwill = (value: number, salesOrderLineId?: string) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value, salesOrderLineId }] })

/** An ordinary refund as the order page records it (not from a case). */
const ordinary = (w: CaseRefundWorld, qty: number) => w.s.request(qty, { inIms: true, noWarehouse: true })
const returnable = async (w: CaseRefundWorld) => (await (await import('@/lib/domain/returns/availability')).readReturnableLines(w.db as never, w.s.orderId))
  .map((line) => ({ unshipped: n(line.unshipped), shipped: n(line.shipped) }))[0]!
const caseNumber = async (w: CaseRefundWorld, id: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id }, select: { number: true } })).number
const claimedRefunds = async (w: CaseRefundWorld) => (await w.refunds()).flatMap((refund) => refund.lines).reduce((sum, line) => sum + n(line.qty), 0)

test('an undecided case holds its units against an ordinary refund; switched off it does not', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 4)
    const refused = await ordinary(w, 2)
    assert.equal(refused.success, false)
    assert.match(refused.success ? '' : refused.error, new RegExp(`Return case ${await caseNumber(w, caseId)} already claims[\\s\\S]*Approve the case and refund from it, or reject it`))
    assert.equal((await w.refunds()).length, 0)

    await w.db.setting.update({ where: { key: 'return_cases_enabled' }, data: { value: 'false' } })
    try {
      const made = await ordinary(w, 2)
      assert.equal(made.success, true, made.success ? '' : made.error)
    } finally {
      await w.db.setting.update({ where: { key: 'return_cases_enabled' }, data: { value: 'true' } })
    }
  })
})

test('a case and an ordinary refund of the same units at the same moment: exactly one wins', { skip, timeout: 600_000 }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const later = async <T>(ms: number, run: () => Promise<T>) => { await new Promise((resolve) => setTimeout(resolve, ms)); return run() }
      const [opened, refunded] = await Promise.allSettled([later(round % 2 ? 15 : 0, () => w.open('CANCEL', 4)), later(round % 2 ? 0 : 15, () => ordinary(w, 4))])
      assert.equal(refunded!.status, 'fulfilled')
      const refundWon = refunded!.status === 'fulfilled' && (refunded as PromiseFulfilledResult<{ success: boolean }>).value.success
      assert.equal(Number(opened!.status === 'fulfilled') + Number(refundWon), 1, `round ${round}`)
      assert.equal(await claimedRefunds(w), refundWon ? 4 : 0)
      assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), refundWon ? 0 : 1)
    })
  }
})

test('one cap for the money of an order: items, goodwill and fees of all cases, and the refunds made', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const line = w.lines[0]!
    // 5 units of 10: 2 units and 31 of goodwill are more than the 50 the order sold.
    await assert.rejects(() => w.open('CANCEL', 2, goodwill(31)), /Only 50\.00 GBP without VAT is left to refund on this order/)
    await assert.rejects(() => w.open('CANCEL', 2, goodwill(31, line)), /for one of the items or fees/)
    const first = await w.open('CANCEL', 2, goodwill(20))
    await assert.rejects(async () => w.open('CANCEL', 0, goodwill(11)), new RegExp(`Return case ${await caseNumber(w, first)} already claims part of it`))
    await assert.rejects(() => w.open('CANCEL', 3, goodwill(1)), /is left to refund on this order/)
    assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 1)
    // Changing the amounts of a case is held to the same cap.
    const second = await w.open('CANCEL', 0, goodwill(10))
    const { setReturnCaseAmounts } = await import('@/lib/domain/returns/service')
    await assert.rejects(() => setReturnCaseAmounts(second, { amounts: [{ kind: 'GOODWILL', agreedNet: 11 }], actorId: null }, new Date(), w.db), /is left to refund/)
    assert.deepEqual((await w.db.returnCaseAmount.findMany({ where: { caseId: second } })).map((row) => n(row.agreedNet)), [10])
  })
})

test('an order refunded in full by amount shows no units left to claim', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.ship([5])
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(50))
    assert.deepEqual(await returnable(w), { unshipped: 0, shipped: 5 })
    await w.request(money)
    assert.deepEqual(await returnable(w), { unshipped: 0, shipped: 0 })
    await assert.rejects(() => w.open('RETURN', 1), /already been refunded in full/)
  })
})
