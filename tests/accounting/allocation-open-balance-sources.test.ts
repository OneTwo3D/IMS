import assert from 'node:assert/strict'
import test from 'node:test'

import { allocationOpenBalanceFromSources } from '../../lib/domain/accounting/allocation-debit-posting-proof'

/**
 * The ONE definition of how an order's open Allocated Inventory balance combines its relief sources. The refund's
 * posting path and the allocation reversal's cap both call it.
 */
const none = { groupBRelief: 0, refundRelief: 0, reversalRelief: 0 }

test('no relief: the whole recorded debit is open', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none }), 100)
})

test('Group B relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, groupBRelief: 30 }), 70)
})

test('prior refund relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, refundRelief: 25.5 }), 74.5)
})

test('earlier reversal relief alone comes off the debit', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, ...none, reversalRelief: 10 }), 90)
})

test('all three sources combine', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 30, refundRelief: 20, reversalRelief: 10 }), 40)
})

test('exactly relieved is zero, over-relieved clamps at zero (never negative)', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 60, refundRelief: 40, reversalRelief: 0 }), 0)
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: 100, groupBRelief: 60, refundRelief: 40, reversalRelief: 5 }), 0)
})

test('Decimal-safe: 0.1 + 0.2 pence-level sums do not drift', () => {
  assert.equal(allocationOpenBalanceFromSources({ recordedDebit: '1.00', groupBRelief: '0.1', refundRelief: '0.2', reversalRelief: '0.3' }), 0.4)
})
