import assert from 'node:assert/strict'
import test from 'node:test'

import { paidAtAsOf, type PaidEventRow } from '@/lib/domain/sales/paid-state'
import { receivableBalance } from '@/lib/domain/sales/receivable-balance'

const d = (s: string) => new Date(`${s}T12:00:00.000Z`)
let n = 0
const ev = (paidAt: string | null, previous: string | null, written: string, effective?: string): PaidEventRow => ({
  id: ++n, paidAt: paidAt ? d(paidAt) : null, previousPaidAt: previous ? d(previous) : null, effectiveAt: d(effective ?? paidAt ?? written), createdAt: d(written),
})

test('no events: the current paidAt, as before the history existed', () => {
  assert.equal(paidAtAsOf({ paidAt: d('2026-03-01') }, d('2026-04-01'))?.toISOString(), d('2026-03-01').toISOString())
  assert.equal(paidAtAsOf({ paidAt: null, paidEvents: [] }, d('2026-04-01')), null)
})

test('paid then cleared: paid before the clear, unpaid after', () => {
  const events = [ev('2026-03-01', null, '2026-03-01'), ev(null, '2026-03-01', '2026-03-20')]
  assert.ok(paidAtAsOf({ paidAt: null, paidEvents: events }, d('2026-03-10')))
  assert.equal(paidAtAsOf({ paidAt: null, paidEvents: events }, d('2026-03-25')), null)
  assert.equal(paidAtAsOf({ paidAt: null, paidEvents: events }, d('2026-02-01')), null)
})

test('a backdated re-pay written after the clear wins from then on', () => {
  const events = [ev('2026-03-01', null, '2026-03-01'), ev(null, '2026-03-01', '2026-03-20'), ev('2026-03-05', null, '2026-03-22')]
  assert.ok(paidAtAsOf({ paidEvents: events }, d('2026-03-25')))
  assert.ok(paidAtAsOf({ paidEvents: events }, d('2026-03-10')))
})

test('before the first event the state is what the first write found', () => {
  const events = [ev(null, '2026-03-01', '2026-03-20')]
  assert.ok(paidAtAsOf({ paidAt: null, paidEvents: events }, d('2026-03-10')))
  assert.equal(paidAtAsOf({ paidAt: null, paidEvents: events }, d('2026-02-01'))?.toISOString(), d('2026-03-01').toISOString())
})

test('receivableBalance uses the history: cleared order is settled as of a date before the clear', () => {
  const events = [ev('2026-03-01', null, '2026-03-01'), ev(null, '2026-03-01', '2026-03-20')]
  const order = { totalBase: 100, totalForeign: 100, currency: 'GBP', paidAt: null, paidEvents: events, payments: [] }
  assert.equal(receivableBalance(order, d('2026-03-10')).balance, 0)
  assert.equal(receivableBalance(order, d('2026-03-25')).balance, 100)
  assert.equal(receivableBalance({ ...order, paidEvents: undefined }, d('2026-03-10')).balance, 100, 'no history loaded: current paidAt (null) as before')
})
