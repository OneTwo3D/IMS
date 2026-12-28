import assert from 'node:assert/strict'
import test from 'node:test'
import { returnCaseMoney } from '@/lib/domain/returns/amounts'
import { toDecimal } from '@/lib/domain/math/decimal'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { orderRefundTotals, uncountedStoreCreditReason } from '@/lib/domain/sales/refund-remaining'
import { previewRefundSplit, refundSplitText } from '@/lib/domain/sales/refund-split-text'
import { evaluateRefundStatusReconciliationRows } from '@/lib/domain/sales/refund-status-reconciliation'
import { shopRefundAmountEquals, shopRefundQuery } from '@/lib/domain/sales/shop-refund-tasks'

/** An order of 60 paid 45 in money and 15 with store credit: total 45, VAT 10 (on the whole 50 of goods), store credit 15. */
const facts = { totalBase: '45', taxBase: '10', fxRateToBase: '1', storeCreditForeign: '15', storeCreditAssessment: 'ASSESSED' }

test('credit notes may come to the total plus the store credit, money to the total', () => {
  const totals = orderRefundTotals({ total: '45', tax: '10', storeCredit: '15' })
  assert.deepEqual([totals.net.toFixed(2), totals.gross.toFixed(2), totals.money.toFixed(2)], ['50.00', '60.00', '45.00'])
  const limits = refundLimits(facts, [])
  assert.deepEqual([limits.netOrderTotal, limits.grossOrderTotal], [50, 60])
  assert.equal(limits.wouldExceed(50), false)
  assert.equal(limits.wouldExceed(50.02), true)
  assert.equal(limits.wouldBeFull(35), false)
  assert.equal(limits.wouldBeFull(50), true)
})

test('the store credit is turned into base currency at the order rate, and counts only with a usable rate', () => {
  // EUR at 1.15: total 45, VAT 10 and credit 15 EUR.
  const eur = { totalBase: '39.1304', taxBase: '8.6957', fxRateToBase: '1.15', storeCreditForeign: '15', storeCreditAssessment: 'ASSESSED' }
  assert.equal(refundLimits(eur, []).netOrderTotal.toFixed(2), '43.48')
  assert.equal(refundLimits({ ...eur, fxRateToBase: null }, []).netOrderTotal.toFixed(2), '30.43')
})

test('store credit that is not assessed keeps the lower ceiling and says why', () => {
  for (const storeCreditAssessment of ['REVIEW_REQUIRED', null]) {
    assert.equal(refundLimits({ ...facts, storeCreditAssessment }, []).netOrderTotal, 35)
  }
  assert.match(uncountedStoreCreditReason({ storeCreditForeign: '15', storeCreditAssessment: 'REVIEW_REQUIRED' }, 'GBP') ?? '', /15\.00 GBP .*held for store-credit review/)
  assert.match(uncountedStoreCreditReason({ storeCreditForeign: '15', storeCreditAssessment: null }) ?? '', /never assessed/)
  assert.equal(uncountedStoreCreditReason({ storeCreditForeign: '15', storeCreditAssessment: 'ASSESSED' }), null)
  assert.equal(uncountedStoreCreditReason({ storeCreditForeign: '0', storeCreditAssessment: null }), null)
})

test('the refund status check counts the store credit: 35 net is partly refunded, 50 net is fully', () => {
  const findings = (net: string, refundStatus: string) => evaluateRefundStatusReconciliationRows({
    sourceRowLimitReached: false,
    salesOrders: [{
      id: 'o1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'SHIPPED', refundStatus, ...facts,
      refunds: [{ id: 'r1', creditNoteNumber: 'CN-1', totalBase: net, refundedAt: new Date(0), totalsBasis: 'NET' }],
    }],
  }).map((finding) => finding.code)
  assert.deepEqual(findings('35', 'PARTIAL'), [])
  assert.deepEqual(findings('50', 'FULL'), [])
})

test('goodwill on a case carries the VAT rate of the whole of the goods (20 %), not of the money paid (28.6 %)', () => {
  const money = returnCaseMoney([], [{ kind: 'GOODWILL', agreedNet: '10' }], {
    currency: 'GBP', totalForeign: '45', taxForeign: '10', storeCreditForeign: '15', storeCreditAssessment: 'ASSESSED',
    shippingForeign: '0', linesTaxForeign: '10', discountAmount: '0', taxRatePercent: '0.2',
  })
  assert.equal(money.total.toFixed(2), '12.00')
})

test('the dialog states money and store credit apart, money first', () => {
  assert.deepEqual(previewRefundSplit(60, 45), { money: 45, storeCredit: 15 })
  assert.deepEqual(previewRefundSplit(12, 0), { money: 0, storeCredit: 12 })
  assert.equal(previewRefundSplit(45, 45), null)
  assert.equal(refundSplitText('45.00', '15.00'), '45.00 in money, 15.00 as store credit')
})

test('the shop task names the money apart from the store credit, and a WooCommerce refund of the money is the one that matches', () => {
  const query = shopRefundQuery({ orderNumber: 'SO-1', creditNoteNumber: 'CN-1', currency: 'GBP', grossForeign: '60.00', moneyForeign: '45.00', storeCreditForeign: '15.00', netForeign: '50.00', reasonKind: 'GOODS_RETURNED' })
  assert.match(query, /refund 45\.00 GBP in money .* give 15\.00 GBP as store credit/)
  assert.match(query, /Do NOT pay more than 45\.00 GBP in money/)
  const open = { taskId: 't', refundId: 'r', creditNoteNumber: 'CN-1', currency: 'GBP', grossForeign: '60.00', moneyForeign: '45.00' }
  assert.equal(shopRefundAmountEquals(open, 'GBP', toDecimal('45')), true)
  assert.equal(shopRefundAmountEquals(open, 'GBP', toDecimal('60')), false)
})
