import assert from 'node:assert/strict'
import test from 'node:test'

import { closingGross, netRoundingShortfall, ownRoundingGross, partsRoundingBound, type RefundClosingFacts } from '@/lib/domain/sales/refund-remaining'
import { refundAllowancePart } from '@/lib/domain/sales/refund-target-balances'
import { buildRefundRequest } from '@/lib/domain/sales/sales-order-money-view'

/** Four lines of 20.83 + 4.16, order 99.96, three of them already refunded at 25.00 each. */
const facts: RefundClosingFacts = { orderGross: 99.96, orderNet: 83.32, netAllowance: 0.05, priorNet: 62.49, priorGross: 75, priorParts: 3 }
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
  assert.deepEqual(once.total, { net: 83.32, vat: 16.64, gross: 99.96 })
  assert.equal(once.closingAdjustment, -0.04)
  const priorRefundLines = ['a', 'b', 'c'].map((id) => ({ salesOrderLineId: id, qty: 1, totalForeign: 20.83, totalBase: 20.83, lineKind: 'sale' }))
  const fourth = buildRefundRequest({ ...order, priorRefundLines, closing: facts }, [{ lineId: 'd', qty: 1 }])
  assert.deepEqual(fourth.total, { net: 20.83, vat: 4.13, gross: 24.96 })
  // Without the facts, and where the refund closes nothing, the figure is the lines' own.
  assert.equal(buildRefundRequest({ ...order, priorRefundLines }, [{ lineId: 'd', qty: 1 }]).total.gross, 25)
  assert.equal(buildRefundRequest({ ...order, closing: { ...facts, priorNet: 0, priorGross: 0, priorParts: 0 } }, [{ lineId: 'a', qty: 1 }]).total.gross, 25)
})

const header = {
  currency: 'GBP', totalForeign: '49.98', taxForeign: '8.34', storeCreditForeign: 0, storeCreditAssessment: null, shippingForeign: 0,
  discountAmount: 0, taxRatePercent: '0.2', pricesIncludeVat: false, lines: [{ totalForeign: '20.83' }, { totalForeign: '20.83' }],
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
