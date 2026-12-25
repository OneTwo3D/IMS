import assert from 'node:assert/strict'
import test from 'node:test'

import { describeShortfallCleared, handCreditWarning, splitWcRefundAgainstRemoval, wcSplitText } from '@/lib/domain/accounting/payment-removal-reconciliation'
import type { RestorationWithdrawals } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { toDecimal } from '@/lib/domain/math/decimal'

/** The words of the removal reports: what they claim must be true at the moment they are written. */
const none = (): RestorationWithdrawals => ({ withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: [], leftover: toDecimal(0) })

test('L6: the withdrawal made AHEAD of a chargeback does not say the shortfall is cleared (it is not, yet)', () => {
  const w = { ...none(), withdrawn: [{ recordId: 'r1', refundId: 'f1' }] }
  const pre = describeShortfallCleared('SO-1', 'GBP', 20, w, 'pre-chargeback')
  assert.ok(pre)
  assert.doesNotMatch(pre.description, /is cleared/)
  assert.match(pre.description, /AHEAD of the chargeback/)
  const cleared = describeShortfallCleared('SO-1', 'GBP', 20, w, 'cleared')
  assert.match(cleared?.description ?? '', /is cleared \(the order is no longer paid\)/, 'the clear itself still says so: it has happened')
})

test('L7: on a full reversal the hand-credit warning does not say money came back; it says the whole order is credited once and the hand credit is a second credit', () => {
  const hand = [{ recordId: 'r1', amount: '20', state: 'manual' as const }]
  const full = handCreditWarning('SO-1', 'GBP', hand, 'full-reversal')
  assert.doesNotMatch(full, /Money came back|received/)
  assert.match(full, /credited ONCE/)
  assert.match(full, /SECOND credit/)
  const cleared = handCreditWarning('SO-1', 'GBP', hand, 'cleared')
  assert.doesNotMatch(cleared, /Money came back/)
  assert.match(handCreditWarning('SO-1', 'GBP', hand), /Money came back/, 'a restoration still says so')
  const report = describeShortfallCleared('SO-1', 'GBP', 20, { ...none(), handCredits: hand }, 'full-reversal')
  assert.ok(report?.alerts.some((a) => /SECOND credit/.test(a.message)))
})

test('L5: the remainder is reported with the amount that is still missing', () => {
  const text = handCreditWarning('SO-1', 'GBP', [{ recordId: 'r1', amount: '12.5', state: 'remainder' }])
  assert.match(text, /12\.5 GBP, the part still missing/)
})

test('a WooCommerce refund is used once: the removal takes its part and only the excess is left for the rest of the payment', () => {
  assert.deepEqual([splitWcRefundAgainstRemoval(50, 30, 'GBP').againstRemoval.toString(), splitWcRefundAgainstRemoval(50, 30, 'GBP').leftForRest.toString()], ['30', '20'])
  assert.deepEqual([splitWcRefundAgainstRemoval(10, 30, 'GBP').againstRemoval.toString(), splitWcRefundAgainstRemoval(10, 30, 'GBP').leftForRest.toString()], ['10', '0'])
  assert.match(wcSplitText(50, 30, 'GBP'), /30 GBP of the WooCommerce refund\(s\) is set against this removal and is NOT available against the rest of the reversed payment: only 20 GBP/)
  assert.match(wcSplitText(undefined, 30, 'GBP'), /only 0 GBP/)
})
