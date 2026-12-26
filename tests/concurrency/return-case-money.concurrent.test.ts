/**
 * Money faults of return cases: what goodwill and units may claim together, a single part of a kit, an order with a discount, and
 * claims that have to stay payable. Prices are 10 a unit and a unit costs 4.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100
const five = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const two = { lines: [5, 5], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }] }
const goodwill = (value: number) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value }] })

const request = async (w: CaseRefundWorld, qty: number, extra: { amounts?: Array<{ kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }> } = {}) => {
  const service = await import('@/lib/domain/returns/service')
  return (await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: qty > 0 ? [{ salesOrderLineId: w.lines[0]!, qty }] : [], amounts: extra.amounts },
    'SUPPORT', new Date(), w.db,
  )).id
}
/** Requests the refund of a case, posts it, and says what it came to without VAT. */
const refundOf = async (w: CaseRefundWorld, caseId: string, how: Record<string, unknown> = {}) => {
  const made = await w.request(caseId, how)
  await w.post()
  return r2(n((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId }, select: { totalForeign: true } })).totalForeign))
}

test('goodwill without a line and units together stay within what the items were paid', { skip }, async () => {
  // 5 units of 10 with 25 off the order and 10 shipping: the items were paid 25.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const open = (which: 'goodwill' | 'units', value: number) => (which === 'units' ? w.open('CANCEL', value) : w.open('CANCEL', 0, goodwill(value)))
      const second = first === 'goodwill' ? 'units' : 'goodwill'
      await open(first, first === 'units' ? 3 : 20)
      await assert.rejects(() => open(second, second === 'units' ? 3 : 20), /left to refund on the items of this order/, first)
      assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 1)
    })
  }
  // Within the items' money both are accepted, and each gets what was approved, whichever is paid first.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const units = await w.open('CANCEL', 3)
      const money = await w.open('CANCEL', 0, goodwill(10))
      const got: Record<string, number> = {}
      for (const which of first === 'units' ? ['units', 'money'] : ['money', 'units']) got[which] = await refundOf(w, which === 'units' ? units : money)
      assert.deepEqual(got, { units: 15, money: 10 }, `${first} first`)
    })
  }
})

test('goodwill is spread over money no other case claims, so units claimed before it are paid in full', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await w.batch()
    const units = await w.open('CANCEL', 5)
    const money = await w.open('CANCEL', 0, goodwill(30))
    assert.equal(await refundOf(w, money), 30)
    assert.equal(await refundOf(w, units), 50)
  })
})

test('shipping claims of several cases together stay within the shipping', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await w.batch()
    const shipping = (value: number) => request(w, 0, { amounts: [{ kind: 'SHIPPING', agreedNet: value }] })
    await shipping(6)
    await assert.rejects(() => shipping(6), /Only 4\.00 GBP without VAT of the shipping is left to claim/)
    await shipping(4)
  })
})

test('claims that add up to the whole order can be requested once the unsent goods are sent', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(50))
    await assert.rejects(() => w.request(money), /or request this refund after they have been sent/)
    await w.ship([5])
    await w.batch()
    assert.equal(await refundOf(w, money), 50)
  })
})
