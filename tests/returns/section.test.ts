/** The pure rules of the RMA section: next step, late, who may do what, the address filters and the late-limit settings. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { toDecimal } from '../../lib/domain/math/decimal.ts'
import { availableReturnCaseActions, returnCaseActionPermission, type CaseActionFacts } from '../../lib/domain/returns/access.ts'
import { caseAmountShown, returnCaseMoney } from '../../lib/domain/returns/amounts.ts'
import { approvalFormLines, approvalPayload } from '../../lib/domain/returns/approval-form.ts'
import { dayStart, nextDayStart, todayStart } from '../../lib/domain/returns/dates.ts'
import { LATE_LIMIT_SETTING_KEYS } from '../../lib/domain/returns/late-limits.ts'
import { parseReturnCaseFilters, returnCaseListQuery } from '../../lib/domain/returns/list-query.ts'
import {
  DEFAULT_LATE_LIMITS, OPEN_STAGES, STAGES_OF_WHO, lateCutoffs, nextStepLine, returnCaseLateReasons, returnCaseNextStep, type CaseWorkFacts,
} from '../../lib/domain/returns/next-step.ts'
import { findSwitch, validateSwitchValue, effectiveValue } from '../../lib/domain/settings/system-switches.ts'

const NOW = new Date('2026-07-20T12:00:00Z')
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000)
const cutoffs = lateCutoffs(DEFAULT_LATE_LIMITS, NOW, todayStart(NOW, 'Europe/London'))
const facts = (patch: Partial<CaseWorkFacts>): CaseWorkFacts => ({
  stage: 'TO_DECIDE', kind: 'RETURN', outcome: null, receivedAt: NOW, decidedAt: null, refundDueAt: null, unpaidRefundSince: null,
  hasRefund: false, expectedUnits: 0, arrivedUnits: 0, openQuestion: false, ...patch,
})
const late = (patch: Partial<CaseWorkFacts>) => returnCaseLateReasons(facts(patch), cutoffs, DEFAULT_LATE_LIMITS)

test('next step and who, for every stage and the mixed cases', () => {
  const line = (patch: Partial<CaseWorkFacts>) => nextStepLine(returnCaseNextStep(facts(patch)))
  assert.equal(line({}), 'Approve or reject (support)')
  assert.equal(line({ kind: 'UNKNOWN' }), 'Find out what this is and decide (support)')
  assert.equal(line({ stage: 'STOPPING', expectedUnits: 2 }), 'Stop these items before they ship (warehouse)')
  assert.equal(line({ stage: 'WAITING_GOODS', expectedUnits: 3 }), 'Wait for the goods to arrive (warehouse)')
  assert.equal(line({ stage: 'WAITING_GOODS', expectedUnits: 3, arrivedUnits: 1 }), '1 of 3 arrived, wait for the rest (warehouse)')
  assert.equal(line({ stage: 'REFUND_DUE' }), 'Refund the customer (accounts)')
  assert.equal(line({ stage: 'REFUND_DUE', unpaidRefundSince: NOW }), 'Pay the requested refund (accounts)')
  assert.equal(line({ stage: 'CLOSED' }), 'Nothing to do')
  assert.deepEqual(Object.values(STAGES_OF_WHO).flat().sort(), [...OPEN_STAGES].sort(), 'every open stage has exactly one owner')
})

test('late: each rule, its boundary and what is never late', () => {
  assert.equal(late({ receivedAt: ago(3) }).length, 0, 'the limit itself is not late')
  assert.equal(late({ receivedAt: ago(4) }).length, 1)
  assert.equal(late({ stage: 'STOPPING', receivedAt: ago(90), decidedAt: ago(90) }).length, 0)
  assert.equal(late({ stage: 'WAITING_GOODS', receivedAt: ago(90), decidedAt: ago(30) }).length, 0)
  assert.equal(late({ stage: 'WAITING_GOODS', receivedAt: ago(90), decidedAt: ago(31) }).length, 1)
  // Due today (London) is not late, due yesterday is.
  assert.equal(late({ stage: 'REFUND_DUE', refundDueAt: new Date('2026-07-19T23:00:00Z') }).length, 0)
  assert.equal(late({ stage: 'REFUND_DUE', refundDueAt: new Date('2026-07-19T22:59:59Z') }).length, 1)
  assert.equal(late({ stage: 'WAITING_GOODS', refundDueAt: ago(5), hasRefund: true }).length, 0, 'paid, only the goods are awaited')
  assert.equal(late({ stage: 'WAITING_GOODS', refundDueAt: ago(5) }).length, 1)
  assert.equal(late({ stage: 'REFUND_DUE', unpaidRefundSince: ago(4) }).length, 1)
  assert.equal(late({ stage: 'CLOSED', receivedAt: ago(400), refundDueAt: ago(400) }).length, 0)
})

test('days are days of the company time zone, also over a clock change', () => {
  assert.equal(dayStart('2026-03-29', 'Europe/London').toISOString(), '2026-03-29T00:00:00.000Z')
  assert.equal(nextDayStart('2026-03-29', 'Europe/London').toISOString(), '2026-03-29T23:00:00.000Z')
  assert.equal(todayStart(new Date('2026-07-19T23:30:00Z'), 'Europe/London').toISOString(), '2026-07-19T23:00:00.000Z')
})

test('who may do what, and no action where the facts refuse it', () => {
  const open: CaseActionFacts = { stage: 'TO_DECIDE', decided: false, rejected: false, withdrawn: false, replaced: false, hasRefunds: false, goodsMoved: false, erased: false,
    canBook: false, hasLiveBooking: false, awaitingUnits: 0, expectsGoods: false, openQuestion: false, unstoppedUnits: 0, refundable: false, unpaidRefunds: false, stopBlocksRefund: false }
  const approved: CaseActionFacts = { ...open, stage: 'REFUND_DUE', decided: true }
  const all = ['approve', 'reject', 'withdraw', 'set_amounts', 'staff_note']
  for (const role of ['ADMIN', 'MANAGER', 'WAREHOUSE']) assert.deepEqual(availableReturnCaseActions(role, open), all, role)
  for (const role of ['FINANCE', 'READONLY', 'SUPPLIER']) assert.deepEqual(availableReturnCaseActions(role, open), [], role)
  assert.deepEqual(availableReturnCaseActions('WAREHOUSE', approved), ['withdraw', 'staff_note'], 'amounts of an approved case need the refund right')
  assert.deepEqual(availableReturnCaseActions('FINANCE', approved), ['set_amounts'])
  assert.deepEqual(availableReturnCaseActions('READONLY', approved), [])
  assert.deepEqual(availableReturnCaseActions('ADMIN', { ...approved, hasRefunds: true }), ['staff_note'])
  assert.deepEqual(availableReturnCaseActions('ADMIN', { ...approved, goodsMoved: true }), ['set_amounts', 'staff_note'])
  assert.deepEqual(availableReturnCaseActions('ADMIN', { ...open, stage: 'CLOSED', rejected: true, decided: true, erased: true }), [])
  // Goods: who is offered what, and only where the facts allow it.
  const goods: CaseActionFacts = { ...approved, stage: 'WAITING_GOODS', canBook: true, hasLiveBooking: true, awaitingUnits: 2, expectsGoods: true }
  const goodsActions = (role: string, facts: CaseActionFacts = goods) =>
    availableReturnCaseActions(role, facts).filter((action) => ['book_in', 'undo_booking', 'never_arrived', 'proof_of_sending', 'answer_question'].includes(action))
  for (const role of ['ADMIN', 'MANAGER', 'WAREHOUSE']) assert.deepEqual(goodsActions(role), ['never_arrived', 'proof_of_sending', 'book_in', 'undo_booking'], role)
  for (const role of ['FINANCE', 'READONLY', 'SUPPLIER']) assert.deepEqual(goodsActions(role), [], role)
  assert.deepEqual(goodsActions('ADMIN', { ...goods, canBook: false, hasLiveBooking: false, awaitingUnits: 0, expectsGoods: false }), [])
  assert.deepEqual(goodsActions('ADMIN', { ...goods, stage: 'CLOSED' }), ['book_in', 'undo_booking'])
  assert.deepEqual(goodsActions('WAREHOUSE', { ...goods, stage: 'TO_DECIDE', openQuestion: true }), ['proof_of_sending', 'answer_question', 'book_in', 'undo_booking'])
  assert.deepEqual(availableReturnCaseActions('ADMIN', { ...approved, stage: 'TO_DECIDE', openQuestion: true }).filter((action) => action === 'approve' || action === 'reject'), [], 'a decided case is not decided again')

  // The refund: who is offered what, and only where the facts allow it.
  const money: CaseActionFacts = { ...approved, unstoppedUnits: 1, refundable: true, unpaidRefunds: true }
  const moneyActions = (role: string, facts: CaseActionFacts = money) =>
    availableReturnCaseActions(role, facts).filter((action) => ['confirm_stopped', 'request_refund', 'mark_paid', 'withdraw_refund'].includes(action))
  assert.deepEqual(moneyActions('ADMIN', { ...money, stage: 'STOPPING' }), ['confirm_stopped', 'request_refund', 'mark_paid', 'withdraw_refund'])
  assert.deepEqual(moneyActions('WAREHOUSE', { ...money, stage: 'STOPPING' }), ['confirm_stopped'])
  assert.deepEqual(moneyActions('FINANCE'), ['request_refund', 'mark_paid', 'withdraw_refund'])
  assert.deepEqual(moneyActions('FINANCE', { ...money, stage: 'CLOSED' }), ['mark_paid', 'withdraw_refund'])
  assert.deepEqual(moneyActions('ADMIN', { ...money, stage: 'STOPPING', withdrawn: true, unpaidRefunds: false }), [])
  assert.deepEqual(moneyActions('ADMIN', { ...money, openQuestion: true, unpaidRefunds: false }), [])
  for (const role of ['READONLY', 'SUPPLIER']) assert.deepEqual(moneyActions(role, { ...money, stage: 'STOPPING' }), [], role)
  assert.deepEqual(moneyActions('ADMIN', { ...money, stage: 'STOPPING', stopBlocksRefund: true }), ['confirm_stopped', 'mark_paid', 'withdraw_refund'], 'no request while only the stop is missing')

  assert.equal(returnCaseActionPermission('set_amounts', { approved: false }), 'sales.process')
  assert.equal(returnCaseActionPermission('set_amounts', { approved: true }), 'sales.refund')
  assert.equal(returnCaseActionPermission('open', { approved: false }), 'sales.process')
})

test('the address carries the filters and unreadable values are left out', () => {
  const filters = parseReturnCaseFilters({ tab: 'all', stage: 'REFUND_DUE', kind: 'RETURN', source: 'SUPPORT', reason: 'r1', by: 'accounts', from: '2026-01-02', to: '2026-02-03', q: ' abc ', page: '3' })
  assert.deepEqual(parseReturnCaseFilters(Object.fromEntries(new URLSearchParams(returnCaseListQuery(filters)))), filters)
  const junk = parseReturnCaseFilters({ tab: 'x', stage: 'CLOSED', kind: 'x', by: 'x', from: '2026-02-30', to: 'tomorrow', page: '-1' })
  assert.deepEqual(junk, parseReturnCaseFilters({}))
  assert.equal(returnCaseListQuery(junk), '')
  assert.equal(parseReturnCaseFilters({ late: '1', stage: 'TO_DECIDE' }).stage, null, 'Late and a stage are exclusive')
})

test('what a case may show as money', () => {
  const figure = (closed: boolean, total: number, paid: Array<number | null>) => {
    const shown = caseAmountShown(closed, toDecimal(total), paid.map((value) => (value === null ? null : toDecimal(value))))
    return [shown.kind, shown.amount?.toFixed(2) ?? null]
  }
  assert.deepEqual(figure(false, 18, []), ['due', '18.00'])
  assert.deepEqual(figure(false, 0, []), ['due', null])
  assert.deepEqual(figure(true, 18, []), ['nothing', null])
  assert.deepEqual(figure(true, 18, [10, 2.5]), ['refunded', '12.50'])
  assert.deepEqual(figure(true, 18, [10, null]), ['refunded', null], 'a sum that is not recorded is not guessed')
})

test('the approval form sends the only route that is possible, and says when it is not what was asked', () => {
  const item = { caseLineId: 'l1', description: 'Widget', asked: 2, wanted: 'CANCEL' as const }
  const option = (maxCancel: number, maxReturn: number) => [{ caseLineId: 'l1', requested: 2, max: Math.min(2, maxCancel + maxReturn), maxCancel, maxReturn, unreadable: false }]
  const build = (maxCancel: number, maxReturn: number, typed = {}) => {
    const lines = approvalFormLines([item], option(maxCancel, maxReturn), typed)
    return { note: lines[0]!.note, payload: approvalPayload(lines) }
  }
  const shipped = build(0, 2)
  assert.deepEqual(shipped.payload, { ok: true, lines: [{ caseLineId: 'l1', approvedQty: '2', route: 'RETURN' }] })
  assert.match(shipped.note!, /Asked for: do not send/)
  assert.deepEqual(build(2, 0), { note: null, payload: { ok: true, lines: [{ caseLineId: 'l1', approvedQty: '2', route: 'CANCEL' }] } })
  assert.deepEqual(build(2, 1).payload, { ok: true, lines: [{ caseLineId: 'l1', approvedQty: '2', route: 'CANCEL' }] }, 'a choice starts at what was asked')
  assert.equal(build(2, 1, { l1: { route: '' } }).payload.ok, false)
  assert.equal(build(2, 1, { l1: { route: 'RETURN' } }).payload.ok, false, 'two cannot come back where one was sent')
  assert.deepEqual(build(0, 0).payload, { ok: true, lines: [{ caseLineId: 'l1', approvedQty: '0', route: null }] })
  // Some of each: the number not to send goes along, and no single route.
  assert.deepEqual(build(2, 1, { l1: { route: 'SPLIT', cancelQty: '1' } }).payload, { ok: true, lines: [{ caseLineId: 'l1', approvedQty: '2', route: null, cancelQty: '1' }] })
  assert.equal(build(2, 1, { l1: { route: 'SPLIT' } }).payload.ok, false)
  assert.equal(build(2, 1, { l1: { route: 'SPLIT', cancelQty: '0' } }).payload.ok, false, 'two cannot come back where one was sent')
})

test('the three late limits are registered settings with the defaults the reader uses', () => {
  for (const [name, key] of Object.entries(LATE_LIMIT_SETTING_KEYS)) {
    const definition = findSwitch(key)!
    assert.equal(definition.defaultValue, String(DEFAULT_LATE_LIMITS[name as keyof typeof DEFAULT_LATE_LIMITS]), key)
    assert.deepEqual(validateSwitchValue(definition, '14'), { ok: true, value: '14' })
    for (const bad of ['0', '-1', '1.5', '1000', ' 3', '']) assert.equal(validateSwitchValue(definition, bad).ok, false, `${key} ${bad}`)
    assert.equal(effectiveValue(definition, 'x'), definition.defaultValue)
  }
})

test('shipping on a case carries the VAT of the shipping, also where an order discount took VAT off the total', () => {
  const shippingGross = (order: { taxForeign: string; discountAmount: string }) => returnCaseMoney(
    [],
    [{ kind: 'SHIPPING', agreedNet: '10' }],
    { currency: 'GBP', storeCreditForeign: '0', storeCreditAssessment: null, totalForeign: '120', shippingForeign: '10', linesTaxForeign: '20', taxRatePercent: '0.2', ...order },
  ).total.toFixed(2)
  assert.equal(shippingGross({ taxForeign: '22', discountAmount: '0' }), '12.00')
  // Lines 20 + shipping 2 - discount 2: the rest after the lines is 0, but the shipping was charged at 20%.
  assert.equal(shippingGross({ taxForeign: '20', discountAmount: '12' }), '12.00')
  assert.equal(shippingGross({ taxForeign: '21', discountAmount: '6' }), '12.00')
  // Shipping without VAT on an order with VAT on its goods, and an order without VAT at all.
  assert.equal(shippingGross({ taxForeign: '20', discountAmount: '0' }), '10.00')
  assert.equal(shippingGross({ taxForeign: '0', discountAmount: '12' }), '10.00')
})

test('a kit of which only part was sent is not waited for whole: only the parts that left can come back', async () => {
  const { computeAvailability } = await import('../../lib/domain/returns/availability.ts')
  const D = (value: number) => toDecimal(value)
  // Two kits of one A and one B: both A and one B have left, so one kit is complete and one is half sent.
  const line = {
    salesOrderLineId: 'l1', productId: 'kit', sku: null, description: 'kit', ordered: D(2), shipped: D(2), shippedWhole: D(1),
    despatched: new Map([['a', D(2)], ['b', D(1)]]), unreadable: false, neverShips: false,
    requirements: [{ productId: 'a', factor: D(1) }, { productId: 'b', factor: D(1) }], refundedOutside: D(0), cancelledOutside: D(0),
  }
  const free = computeAvailability(line, [])
  assert.deepEqual([free.unshipped.toFixed(), free.shipped.toFixed(), free.component('a').toFixed(), free.component('b').toFixed()], ['0', '1', '2', '1'])
})

test('units confirmed stopped take their part of what is left of a line, and the rest waits only while there is room', async () => {
  const { unstoppedQty } = await import('../../lib/domain/returns/stage.ts')
  const waiting = (stopped: number, unitsLeft: number) => unstoppedQty({ route: 'CANCEL', approvedQty: toDecimal(3), stoppedQty: toDecimal(stopped), refundedQty: toDecimal(0), unitsLeft: toDecimal(unitsLeft) } as never).toFixed()
  assert.deepEqual([waiting(0, 1), waiting(1, 1), waiting(1, 5), waiting(3, 5)], ['1', '0', '2', '0'])
})

/** Kits of `factors` parts per kit, `ordered` of them, with `sent` units of each part despatched. */
async function kitOf(ordered: number, factors: Record<string, number>, sent: Record<string, number>) {
  const { computeAvailability } = await import('../../lib/domain/returns/availability.ts')
  const D = (value: number) => toDecimal(value)
  const parts = Object.keys(factors)
  const units = (round: (value: number) => number) => parts.map((part) => round((sent[part] ?? 0) / factors[part]!))
  const line = {
    salesOrderLineId: 'l1', productId: 'kit', sku: null, description: 'kit', ordered: D(ordered),
    shipped: D(Math.min(ordered, Math.max(...units(Math.ceil)))), shippedWhole: D(Math.min(ordered, ...units(Math.floor))),
    despatched: new Map(parts.map((part) => [part, D(sent[part] ?? 0)])), unreadable: false, neverShips: false,
    requirements: parts.map((part) => ({ productId: part, factor: D(factors[part]!) })), refundedOutside: D(0), cancelledOutside: D(0),
  }
  type Claim = ['kit' | string, number, ('CANCEL' | 'RETURN' | null)?]
  return (claims: Claim[] = [], over: Partial<typeof line> = {}) => {
    const free = computeAvailability({ ...line, ...over }, claims.map(([of, qty, route]) => (
      { salesOrderLineId: 'l1', componentProductId: of === 'kit' ? null : of, route: route === undefined ? 'RETURN' as const : route, qty: D(qty) })))
    return [free.unshipped.toNumber(), free.shipped.toNumber(), ...parts.map((part) => free.component(part).toNumber())]
  }
}

// Each row reads [kits not to send, whole kits back, parts A back, parts B back].
test('a part claimed from the half sent kit leaves the complete kit claimable whole', async () => {
  const free = await kitOf(2, { a: 1, b: 1 }, { a: 2, b: 1 })
  assert.deepEqual(free([['a', 1]]), [0, 1, 1, 1])
  // The only other B is in the complete kit: claiming it breaks that kit.
  assert.deepEqual(free([['b', 1]]), [0, 0, 2, 0])
  assert.deepEqual(free([['a', 2]]), [0, 0, 0, 1])
  assert.deepEqual(free([['kit', 1]]), [0, 0, 1, 0])
  assert.deepEqual(free([['kit', 1], ['a', 1]]), [0, 0, 0, 0])
  assert.deepEqual(free([['a', 1], ['kit', 1]]), [0, 0, 0, 0])
})

test('whole kits left are counted from the parts sent, whatever the factor', async () => {
  // Two kits of two A and one B: three A and one B left.
  const free = await kitOf(2, { a: 2, b: 1 }, { a: 3, b: 1 })
  assert.deepEqual(free(), [0, 1, 3, 1])
  assert.deepEqual(free([['a', 1]]), [0, 1, 2, 1])
  assert.deepEqual(free([['a', 2]]), [0, 0, 1, 1])
  assert.deepEqual(free([['b', 1]]), [0, 0, 3, 0])
  assert.deepEqual(free([['kit', 1]]), [0, 0, 1, 0])
})

test('the half sent kit under undecided claims and refunds made elsewhere', async () => {
  // Three ordered: one complete, one with its A only, one not sent.
  const free = await kitOf(3, { a: 1, b: 1 }, { a: 2, b: 1 })
  assert.deepEqual(free(), [1, 1, 2, 1])
  assert.deepEqual(free([['a', 1]]), [1, 1, 1, 1])
  // An undecided claim takes the unsent kit first, then a sent one.
  assert.deepEqual(free([['kit', 1, null]]), [0, 1, 2, 1])
  assert.deepEqual(free([['kit', 2, null]]), [0, 0, 1, 0])
  assert.deepEqual(free([['kit', 1, null], ['a', 1]]), [0, 1, 1, 1])
  const D = (value: number) => toDecimal(value)
  // One cancelled by a refund made outside a case is the unsent one; one that came back is one of the sent.
  assert.deepEqual(free([], { refundedOutside: D(1), cancelledOutside: D(1) }), [0, 1, 2, 1])
  assert.deepEqual(free([['a', 1]], { refundedOutside: D(1), cancelledOutside: D(1) }), [0, 1, 1, 1])
  assert.deepEqual(free([], { refundedOutside: D(2), cancelledOutside: D(1) }), [0, 0, 1, 0])
})
