import assert from 'node:assert/strict'
import test from 'node:test'
import { fullRefundAllowance } from '@/lib/domain/sales/refund-remaining'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { evaluateRefundStatusReconciliationRows } from '@/lib/domain/sales/refund-status-reconciliation'

/** FULLY REFUNDED IS DECIDED BY THE MONEY LEFT: at most 0.1% of the net total, never less than 1.1p and never more than 5p. */

const limitsFor = (net: string, refunded: string[]) => refundLimits({ totalBase: net, taxBase: '0' }, refunded.map((totalBase) => ({ totalBase, totalsBasis: 'NET' })))

/** What the daily check says for an order stored as `refundStatus`. */
const check = (net: string, refunded: string[], refundStatus: 'FULL' | 'PARTIAL', added = 0) => evaluateRefundStatusReconciliationRows({
  sourceRowLimitReached: false,
  salesOrders: [{
    id: 'o1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'PROCESSING', refundStatus, totalBase: String(Number(net) + added), taxBase: '0',
    refunds: refunded.map((totalBase, index) => ({ id: `r${index}`, creditNoteNumber: null, totalBase, refundedAt: new Date(0), totalsBasis: 'NET' })),
  }],
})

test('the allowance is 0.1% of the net total, held between 0.011 and 0.05', () => {
  for (const [net, allowance] of [['5', '0.011'], ['11', '0.011'], ['20', '0.02'], ['50', '0.05'], ['6005.99', '0.05'], ['0', '0.011']] as const) {
    assert.equal(fullRefundAllowance(net).toString(), allowance, `net ${net}`)
  }
})

const CASES: Array<{ net: string; refunded: string[]; full: boolean }> = [
  { net: '6005.99', refunded: ['6000.00'], full: false }, // the shipping is still to refund
  { net: '6005.99', refunded: ['6000.00', '5.99'], full: true },
  { net: '1000.00', refunded: ['999.96'], full: true },
  { net: '1000.00', refunded: ['999.95'], full: true },
  { net: '1000.00', refunded: ['999.94'], full: false },
  { net: '10.00', refunded: ['9.99'], full: true },
  { net: '10.00', refunded: ['9.98'], full: false },
  { net: '5.00', refunded: ['4.989'], full: true },
  { net: '5.00', refunded: ['4.9889'], full: false },
  { net: '1200.00', refunded: ['1199.99'], full: true },
]

for (const { net, refunded, full } of CASES) {
  test(`net ${net}, refunded ${refunded.join(' + ')}: ${full ? '' : 'not '}fully refunded, and the daily check agrees`, () => {
    assert.equal(limitsFor(net, refunded).wouldBeFull(), full)
    assert.deepEqual(check(net, refunded, full ? 'FULL' : 'PARTIAL'), [])
    assert.equal(check(net, refunded, full ? 'PARTIAL' : 'FULL').length, 1)
  })
}

test('an exchange raises the net total the allowance is taken from', () => {
  // 1000.00 returned on an order raised by 5.99 of replacement: 5.99 is still to refund.
  assert.equal(limitsFor('1000.00', []).wouldBeFull(1000, 5.99), false)
  assert.equal(limitsFor('1000.00', []).wouldBeFull(1005.99, 5.99), true)
})

test('an order marked fully refunded with money left is worded as money still to refund', () => {
  const [finding] = check('6005.99', ['6000.00'], 'FULL')
  assert.equal(finding.code, 'sales_order_refund_status_mismatch')
  assert.equal(finding.severity, 'critical')
  assert.match(finding.message, /5\.99 \(without VAT, in the base currency\) is still to refund/)
  assert.equal((finding.details as { stillToRefundBase?: string }).stillToRefundBase, '5.99')
})
