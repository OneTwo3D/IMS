import assert from 'node:assert/strict'
import test from 'node:test'
import { amountsCoverUnshippedGoods, fullRefundAllowance } from '@/lib/domain/sales/refund-remaining'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { refundCoversGoodsQuery } from '@/lib/domain/wms/operator-tasks'
import { evaluateRefundStatusReconciliationRows } from '@/lib/domain/sales/refund-status-reconciliation'

/** FULLY REFUNDED IS DECIDED BY THE MONEY LEFT: at most 0.1% of the net total, never less than 1.1p and never more than 5p. */

const limitsFor = (net: string, refunded: string[]) => refundLimits({ totalBase: net, taxBase: '0', storeCreditForeign: '0', storeCreditAssessment: null, fxRateToBase: '1' }, refunded.map((totalBase) => ({ totalBase, totalsBasis: 'NET' })))

/** What the daily check says for an order stored as `refundStatus`. */
const check = (net: string, refunded: string[], refundStatus: 'FULL' | 'PARTIAL', added = 0) => evaluateRefundStatusReconciliationRows({
  sourceRowLimitReached: false,
  salesOrders: [{
    id: 'o1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'PROCESSING', refundStatus, totalBase: String(Number(net) + added), taxBase: '0', storeCreditForeign: '0', storeCreditAssessment: null, fxRateToBase: '1',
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

/** MONEY GIVEN BACK WITHOUT ITEMS COVERS THE GOODS STILL TO BE SENT. Goods 100.00 (4 x 25.00), shipping 5.99. */
type Line = { salesOrderLineId?: string | null; qty: number; lineKind?: string | null; totalForeign: number }
const amount = (totalForeign: number, extra: Partial<Line> = {}): Line => ({ qty: 0, lineKind: 'sale', totalForeign, ...extra })
const unit = (qty: number, totalForeign: number): Line => ({ salesOrderLineId: 'g', qty, lineKind: 'sale', totalForeign })
const covers = (refunds: Line[], opts: { total?: number; fee?: number; shipped?: number; storeCredit?: number } = {}) => amountsCoverUnshippedGoods({
  totalForeign: opts.total ?? 105.99 + (opts.fee ?? 0), taxForeign: 0, shippingForeign: 5.99, storeCreditForeign: opts.storeCredit ?? 0,
  lines: [
    { id: 'g', sku: 'G', qty: 4, totalForeign: 100, wclcFeeKind: null },
    ...(opts.fee ? [{ id: 'f', sku: null, qty: 1, totalForeign: opts.fee, wclcFeeKind: 'surcharge' }] : []),
  ],
  refunds: refunds.map((line) => ({ lines: [line] })),
}, new Map(opts.shipped ? [['g', opts.shipped]] : []))

test('amounts without items cover the goods only from their value up', () => {
  assert.equal(covers([amount(99.9)]), false)
  assert.equal(covers([amount(99.96)]), true, 'within the allowance')
  assert.equal(covers([amount(100)]), true)
  assert.equal(covers([amount(60), amount(40)]), true)
  assert.equal(covers([amount(100, { salesOrderLineId: 'g' })]), true, 'an amount against a line, no units')
  assert.equal(covers([]), false)
})

test('units, shipments, an order discount, fees and shipping or discount rows', () => {
  assert.equal(covers([unit(3, 75), amount(25)]), true)
  assert.equal(covers([unit(3, 75), amount(24)]), false)
  assert.equal(covers([amount(50)], { shipped: 2 }), true)
  assert.equal(covers([amount(50)], { shipped: 4 }), false, 'nothing left to send')
  assert.equal(covers([unit(4, 100), amount(5)]), false, 'no goods left')
  // 10.00 off the order: the goods were charged 90.00.
  assert.equal(covers([amount(90)], { total: 95.99 }), true)
  assert.equal(covers([amount(89)], { total: 95.99 }), false)
  // A 10.00 fee is not goods: it does not raise what has to be covered, and a refund of the fee line does not count.
  assert.equal(covers([amount(100)], { fee: 10 }), true)
  assert.equal(covers([amount(95), amount(10, { salesOrderLineId: 'f' })], { fee: 10 }), false)
  assert.equal(covers([amount(100, { lineKind: 'shipping' })]), false)
  assert.equal(covers([amount(100, { lineKind: 'discount' })]), false)
})

test('store credit is a payment: it is put back before the goods are valued', () => {
  // 80.00 of the 105.99 was paid by store credit, so the stored total is 25.99.
  const paidByCredit = { total: 25.99, storeCredit: 80 }
  assert.equal(covers([amount(20)], paidByCredit), false)
  assert.equal(covers([amount(100)], paidByCredit), true)
})

test('the task for covered goods: an amount-only refund leaves the choice, a refund with units also asks for them to be removed', () => {
  const amountOnly = refundCoversGoodsQuery('W1', 'SO-1', 'CN-1', false)
  assert.match(amountOnly, /please cancel warehouse order W1; if they should still go, nothing needs to change\.$/)
  const withUnits = refundCoversGoodsQuery('W1', 'SO-1', 'CN-1', true)
  assert.doesNotMatch(withUnits, /nothing needs to change/)
  assert.match(withUnits, /please cancel warehouse order W1\./)
  assert.match(withUnits, /reduces the line quantities.*can no longer be amended automatically, please remove the refunded items/)
})
