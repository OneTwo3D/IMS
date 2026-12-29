import assert from 'node:assert/strict'
import test from 'node:test'

import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { refundResultNotice } from '@/lib/domain/sales/refund-result-notice'
import { closingGross, grossRoundingShortfall, netRoundingShortfall, ownRoundingGross, partsRoundingBound, type RefundClosingFacts } from '@/lib/domain/sales/refund-remaining'
import { refundAllowancePart } from '@/lib/domain/sales/refund-target-balances'
import { buildRefundRequest } from '@/lib/domain/sales/sales-order-money-view'

/** Four lines of 20.83 + 4.16, order 99.96, three of them already refunded at 25.00 each. */
const facts: RefundClosingFacts = { orderGross: 99.96, orderNet: 83.32, netAllowance: 0.05, netShortfall: 0, priorNet: 62.49, priorGross: 75, priorParts: 3 }
const last = { ...facts, thisNet: 20.83, thisGross: 25, thisParts: 1, minorUnits: 2 }

test('the refund that takes the last net takes what is left of the total', () => {
  assert.deepEqual(closingGross(last), { gross: 24.96, adjustment: -0.04, closes: true, applies: true })
})

test('nothing is absorbed by a refund that leaves net behind, by an unpriceable earlier refund, or beyond rounding', () => {
  assert.equal(closingGross({ ...last, priorNet: 41.66 }).applies, false)
  assert.equal(closingGross({ ...last, priorGross: null }).applies, false)
  // Four lines, so four pennies: a fifth is not rounding.
  assert.equal(closingGross({ ...last, priorGross: 75.01 }).applies, false)
  assert.equal(closingGross({ ...last, priorGross: 120 }).applies, false, 'never a negative figure')
})

test('a figure above the refund\'s own rounding is given only where no net is left', () => {
  const up = { ...last, orderGross: 100.04 }
  assert.deepEqual(closingGross(up), { gross: 25.04, adjustment: 0.04, closes: true, applies: true })
  // A penny of net still to refund, within the FULL allowance: it has its own refund to come.
  assert.equal(closingGross({ ...up, orderNet: 83.33 }).applies, false)
  // The same, where it is the order's rounding shortfall that still leaves it refundable.
  assert.equal(closingGross({ ...up, netShortfall: 0.01 }).applies, false)
  // Downwards keeps the allowance.
  assert.equal(closingGross({ ...last, orderNet: 83.33 }).applies, true)
})

test('the bound is a minor unit a part, at least one, never above 1.00', () => {
  assert.equal(partsRoundingBound(0, 2), 0.01)
  assert.equal(partsRoundingBound(4, 2), 0.04)
  assert.equal(partsRoundingBound(500, 2), 1)
  assert.equal(partsRoundingBound(5, 0), 1)
})

test('a total finer than the currency is never paid out above itself', () => {
  assert.equal(closingGross({ ...last, orderGross: 29.845, orderNet: 24.875, priorNet: 12.44, priorGross: 14.93, priorParts: 1, thisNet: 12.435, thisGross: 14.92 }).gross, 14.91)
})

test('a refund rounds the VAT of each of its lines on its own', () => {
  assert.equal(ownRoundingGross([{ net: 20.83, rate: 0.2 }, { net: 20.83, rate: 0.2 }], 2), 50)
  assert.equal(ownRoundingGross([{ net: 259, rate: 0.1 }, { net: 259, rate: 0.1 }], 0), 570)
})

const line = (id: string) => ({ id, productId: null, description: 'Widget', qty: 1, unitPriceForeign: 20.83, discountAmount: 0, totalForeign: 20.83, taxForeign: 4.16, taxRatePercent: 0.2 })
const order = { taxRatePercent: 0.2, fxRateToBase: 1, lines: ['a', 'b', 'c', 'd'].map(line) }

test('the dialog shows the figure the server takes: the whole order at once, and the last line of four', () => {
  const once = buildRefundRequest({ ...order, closing: { ...facts, priorNet: 0, priorGross: 0, priorParts: 0 } }, order.lines.map((l) => ({ lineId: l.id, qty: 1 })))
  assert.deepEqual(once.total, { net: 83.32, vat: 16.68, gross: 99.96 })
  assert.equal(once.closingAdjustment, -0.04)
  const priorRefundLines = ['a', 'b', 'c'].map((id) => ({ salesOrderLineId: id, qty: 1, totalForeign: 20.83, totalBase: 20.83, lineKind: 'sale' }))
  const fourth = buildRefundRequest({ ...order, priorRefundLines, closing: facts }, [{ lineId: 'd', qty: 1 }])
  assert.deepEqual(fourth.total, { net: 20.83, vat: 4.17, gross: 24.96 })
  // Without the facts, and where the refund closes nothing, the figure is the lines' own.
  assert.equal(buildRefundRequest({ ...order, priorRefundLines }, [{ lineId: 'd', qty: 1 }]).total.gross, 25)
  assert.equal(buildRefundRequest({ ...order, closing: { ...facts, priorNet: 0, priorGross: 0, priorParts: 0 } }, [{ lineId: 'a', qty: 1 }]).total.gross, 25)
})

test('the closing difference is rounding, not VAT: a reverse-charge refund closed a penny down shows no VAT', () => {
  const reverse = { ...order, taxRatePercent: 0, lines: [{ ...line('a'), taxForeign: 0, taxRatePercent: 0 }] }
  const request = buildRefundRequest({ ...reverse, closing: { ...facts, orderGross: 20.82, orderNet: 20.82, netShortfall: 0.01, priorNet: 0, priorGross: 0, priorParts: 0 } }, [{ lineId: 'a', qty: 1 }])
  assert.deepEqual(request.total, { net: 20.83, vat: 0, gross: 20.82 })
  assert.equal(request.closingAdjustment, -0.01)
})

const header = {
  currency: 'GBP', totalForeign: '49.98', taxForeign: '8.34', storeCreditForeign: 0, storeCreditAssessment: null, shippingForeign: 0,
  discountAmount: 0, discountTaxSplit: null, taxRatePercent: '0.2', pricesIncludeVat: false, lines: [{ totalForeign: '20.83', taxForeign: '4.17' }, { totalForeign: '20.83', taxForeign: '4.17' }],
}

test('the net shortfall of an order against its parts counts only as far as rounding goes', () => {
  assert.equal(netRoundingShortfall(header).toString(), '0.02')
  assert.equal(netRoundingShortfall({ ...header, totalForeign: '49.97' }).toString(), '0', 'three pennies on two parts')
  assert.equal(netRoundingShortfall({ ...header, totalForeign: '50.00' }).toString(), '0', 'no shortfall')
  // A discount is not a shortfall, in either basis.
  assert.equal(netRoundingShortfall({ ...header, totalForeign: '39.98', discountAmount: 10 }).toString(), '0.02')
  assert.equal(netRoundingShortfall({ ...header, totalForeign: '39.98', discountAmount: 12, pricesIncludeVat: true }).toString(), '0.02')
})

test('shipping is one part of the rounding allowance whatever rate it is grossed up at; a discount is one part a rate', () => {
  assert.equal(refundAllowancePart(null, 'shipping', 0.2), refundAllowancePart(null, 'shipping', 0.21))
  assert.notEqual(refundAllowancePart(null, 'discount', 0.2), refundAllowancePart(null, 'discount', 0.05))
  assert.equal(refundAllowancePart('line', 'sale', 0.2), refundAllowancePart('line', 'sale', 0.05))
})

test('an order with store credit that is not counted has no shortfall: its total is short by money', () => {
  // 0.02 of store credit, never assessed: 49.98 in money, the parts 50.00.
  const uncounted = { ...header, storeCreditForeign: '0.02', storeCreditAssessment: null }
  assert.equal(netRoundingShortfall(uncounted).toString(), '0')
  assert.equal(grossRoundingShortfall(uncounted).toString(), '0')
  assert.equal(netRoundingShortfall({ ...uncounted, storeCreditAssessment: 'ASSESSED' }).toString(), '0', 'counted: the parts are not short')
})

test('a stored discount split is the discount: it is not stripped at the order\'s default rate', () => {
  // 10.50 including VAT on lines at 5%: 10.00 net. Stripped at 20% it would read 8.75 and invent a shortfall beyond the parts.
  const split = [{ taxRateId: 'low', accountingTaxType: null, reverseCharge: false, rate: 0.05, netForeign: 10, taxForeign: 0.5, netBase: 10, taxBase: 0.5 }]
  const discounted = { ...header, discountAmount: '10.50', pricesIncludeVat: true, totalForeign: '39.48', taxForeign: '7.84', discountTaxSplit: split }
  assert.equal(netRoundingShortfall(discounted).toString(), '0.02')
  assert.equal(netRoundingShortfall({ ...discounted, discountTaxSplit: null }).toString(), '0')
})

test('the shortfall with VAT is the gross parts\' own: an order short without VAT and exact with it gains no room', () => {
  const exact = { ...header, totalForeign: '25.00', taxForeign: '4.18', lines: [{ totalForeign: '20.83', taxForeign: '4.17' }] }
  assert.equal(netRoundingShortfall(exact).toString(), '0.01')
  assert.equal(grossRoundingShortfall(exact).toString(), '0')
  assert.equal(grossRoundingShortfall(header).toString(), '0.02')
  // Short with VAT only (the net parts come to the net total): the VAT allowance of each part already covers rounding.
  assert.equal(grossRoundingShortfall({ ...header, totalForeign: '49.98', taxForeign: '8.32' }).toString(), '0')
  // Shipping is taxed at the order's rate: 25.00 and 6.00 + 1.20 on 32.19.
  const shipped = { ...exact, totalForeign: '32.19', taxForeign: '5.37', shippingForeign: 6 }
  assert.equal(grossRoundingShortfall(shipped).toString(), '0.01')
  // Shipping the order's VAT holds nothing for is not taken as taxed.
  assert.equal(grossRoundingShortfall({ ...exact, totalForeign: '30.99', taxForeign: '4.17', shippingForeign: 6 }).toString(), '0.01')
})

test('the shortfall raises the base ceiling converted at the order\'s rate', () => {
  const base = { totalBase: 40, taxBase: 0, fxRateToBase: 1.25, storeCreditForeign: 0, storeCreditAssessment: null }
  assert.equal(refundLimits({ ...base, netShortfallForeign: 0.05 }, []).wouldExceed(40.04), false)
  assert.equal(refundLimits({ ...base, netShortfallForeign: 0.05 }, []).wouldExceed(40.06), true)
})

test('the dialog says one thing about what the server recorded, or nothing', () => {
  const money = (amount: number) => amount.toFixed(2)
  const preview = { previewNet: 20.83, previewGross: 25, previewClosingAdjustment: 0, recordedNet: 20.83 }
  assert.equal(refundResultNotice(preview, money), '')
  assert.match(refundResultNotice({ ...preview, recordedNet: 20.8 }, money), /recorded at 20\.80 net, not the 20\.83/)
  assert.match(refundResultNotice({ ...preview, recordedNet: 20.8 }, money), /credit note shows the recorded figures/)
  // Both figures moved: the amount to pay back is named too.
  const both = refundResultNotice({ ...preview, recordedNet: 20.8, closingGross: 24.92 }, money)
  assert.match(both, /recorded at 20\.80 net, not the 20\.83.*what is left of its total is 24\.92 incl\. VAT\. Pay back no more/)
  assert.doesNotMatch(both, /credit note/)
  assert.match(refundResultNotice({ ...preview, closingGross: 24.96 }, money), /what is left of its total is 24\.96 incl\. VAT, not the 25\.00/)
  assert.equal(refundResultNotice({ ...preview, closingGross: 25 }, money), '')
  // The preview showed a closing figure and the server used none.
  assert.match(refundResultNotice({ ...preview, previewGross: 24.96, previewClosingAdjustment: -0.04 }, money), /preview showed 24\.96.*without that figure/)
})
