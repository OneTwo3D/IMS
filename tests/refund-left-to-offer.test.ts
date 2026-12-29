import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canRefundOrder } from '@/lib/domain/sales/fulfilment-summary'
import { refundLeftToOffer } from '@/lib/domain/sales/refund-left-to-offer'
import { allUnitsBeingRefunded, amountLeftNotice } from '@/lib/domain/sales/sales-order-money-view'

/** WHAT THE ORDER PAGE OFFERS OF THE SHIPPING CHARGE AND OF AN ORDER MARKED FULLY REFUNDED. */

const row = (totalForeign: number, lineKind: string | null = 'sale', totalBase = totalForeign) => ({ totalForeign, totalBase, lineKind })
/** Goods 6,000.00 and shipping 5.99: net 6,005.99, VAT 1,201.20. */
const noCredit = { storeCreditForeign: 0, storeCreditAssessment: null, discountAmount: 0, discountTaxSplit: null, taxRatePercent: 0.2, pricesIncludeVat: false, lines: [] }
const large = { ...noCredit, refundStatus: 'PARTIAL', currency: 'GBP', totalForeign: 7207.19, taxForeign: 1201.2, totalBase: 7207.19, taxBase: 1201.2, shippingForeign: 5.99, fxRateToBase: 1 }
const refundOf = (...lines: ReturnType<typeof row>[]) => ({ totalBase: lines.reduce((sum, line) => sum + line.totalBase, 0), totalsBasis: 'NET', lines })

test('shipping is offered while it is left, whatever the order status', () => {
  assert.deepEqual(refundLeftToOffer(large, []), { shipping: 5.99, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(large, [refundOf(row(6000))]), { shipping: 5.99, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(large, [refundOf(row(6000)), refundOf(row(2, 'shipping'))]), { shipping: 3.99, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(large, [refundOf(row(5.99, 'shipping'))]), { shipping: 0, amountLeft: 0 })
})

test('an order marked fully refunded with more than the allowance left names what is left', () => {
  const full = { ...large, refundStatus: 'FULL' }
  assert.deepEqual(refundLeftToOffer(full, [refundOf(row(6000))]), { shipping: 5.99, amountLeft: 5.99 })
  assert.deepEqual(refundLeftToOffer(full, [refundOf(row(6000)), refundOf(row(5.95, 'shipping'))]), { shipping: 0.04, amountLeft: 0 }, 'within the allowance')
  assert.deepEqual(refundLeftToOffer(full, [refundOf(row(6000), row(5.99, 'shipping'))]), { shipping: 0, amountLeft: 0 })
})

test('the shipping offered never passes what is left of the order', () => {
  // 3.00 of the order was already given back as an amount against no charge.
  assert.deepEqual(refundLeftToOffer(large, [refundOf(row(6000), row(3))]), { shipping: 2.99, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(large, [refundOf(row(6000), row(5.99))]), { shipping: 0, amountLeft: 0 })
})

test('an order in another currency: the same, in the order currency', () => {
  const eur = { ...noCredit, refundStatus: 'FULL', currency: 'EUR', totalForeign: 72, taxForeign: 12, totalBase: 62.61, taxBase: 10.44, shippingForeign: 6, fxRateToBase: 1.15 }
  assert.deepEqual(refundLeftToOffer(eur, [refundOf(row(54, 'sale', 46.9565))]), { shipping: 6, amountLeft: 5.9955 })
})

test('an order a penny short of its parts is offered the whole shipping charge; short by more than rounding, only what fits', () => {
  // Goods 50.00 and shipping 6.00, but the order's net is 55.99.
  const short = { ...large, totalForeign: 67.19, taxForeign: 11.2, totalBase: 67.19, taxBase: 11.2, shippingForeign: 6, lines: [{ totalForeign: 50 }] }
  assert.deepEqual(refundLeftToOffer(short, [refundOf(row(50))]), { shipping: 6, amountLeft: 0 })
  // 55.96 against 56.00 is more than a penny for each of the two parts.
  assert.deepEqual(refundLeftToOffer({ ...short, totalForeign: 67.16, totalBase: 67.16 }, [refundOf(row(50))]), { shipping: 5.96, amountLeft: 0 })
})

test('two pennies short: the last of a shipping charge refunded in steps is offered whole', () => {
  // Goods 50.00 and shipping 6.00 on a net of 55.98: after 55.90 the net has 0.08 left, the shipping charge 0.10.
  const short = { ...large, totalForeign: 67.18, taxForeign: 11.2, totalBase: 67.18, taxBase: 11.2, shippingForeign: 6, lines: [{ totalForeign: 50 }] }
  assert.deepEqual(refundLeftToOffer(short, [refundOf(row(50)), refundOf(row(5.9, 'shipping'))]), { shipping: 0.1, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(short, [refundOf(row(50)), refundOf(row(5.98, 'shipping'))]), { shipping: 0.02, amountLeft: 0 })
  // The same order in euros.
  const eur = { ...short, currency: 'EUR', totalBase: 58.4174, taxBase: 9.7391, fxRateToBase: 1.15 }
  assert.deepEqual(refundLeftToOffer(eur, [refundOf(row(50, 'sale', 43.4783)), refundOf(row(5.9, 'shipping', 5.1304))]), { shipping: 0.1, amountLeft: 0 })
})

test('a currency without minor units: whole yen, never above what the server accepts', () => {
  // Rate 190: the net is 10999 against goods 10000 and shipping 1000.
  const yen = { ...noCredit, refundStatus: 'PARTIAL', currency: 'JPY', totalForeign: 13199, taxForeign: 2200, totalBase: 69.4684, taxBase: 11.5789, shippingForeign: 1000, fxRateToBase: 190 }
  const goods = refundOf(row(10000, 'sale', 52.6316))
  assert.deepEqual(refundLeftToOffer(yen, [goods]), { shipping: 999, amountLeft: 0 })
  // A charge stored with a fraction of a yen is offered in whole yen, the next one down where rounding up passes the charge.
  assert.deepEqual(refundLeftToOffer({ ...yen, totalForeign: 13202, shippingForeign: 1000.6 }, [goods]), { shipping: 1000, amountLeft: 0 })
})

test('the notice of a fully refunded order says when the amount left cannot be refunded in the dialog', () => {
  const lines = [{ id: 'a', qty: 2 }]
  const gone = [{ salesOrderLineId: 'a', qty: 2 }]
  assert.equal(amountLeftNotice({ lines, priorRefundLines: [], amountLeft: 10, shippingLeft: 0 }), '')
  assert.equal(amountLeftNotice({ lines, priorRefundLines: gone, amountLeft: 5.99, shippingLeft: 5.99 }), '')
  assert.match(amountLeftNotice({ lines, priorRefundLines: gone, amountLeft: 1, shippingLeft: 0 }), /cannot be refunded in this dialog/)
  assert.match(amountLeftNotice({ lines, priorRefundLines: gone, amountLeft: 10, shippingLeft: 5.99 }), /[Oo]nly the shipping charge.*cannot be refunded in this dialog/)
})

test('an earlier refund on an unknown basis: nothing is offered, the server refuses it', () => {
  assert.deepEqual(refundLeftToOffer({ ...large, refundStatus: 'FULL' }, [{ totalBase: 6000, totalsBasis: null, lines: [row(6000)] }]), { shipping: 0, amountLeft: 0 })
})

test('Refund on a fully refunded order: only with an amount left, never on a cancelled or unbooked one', () => {
  const offer = (status: string, amountLeft: boolean) => canRefundOrder({ status, refundStatus: 'FULL', partlyShipped: false, exchangeOffered: false, amountLeft, booked: { hasPayment: false, hasInvoice: false, paidAt: null } })
  for (const status of ['ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED']) {
    assert.equal(offer(status, true), true, status)
    assert.equal(offer(status, false), false, status)
  }
  for (const status of ['DRAFT', 'PENDING_PAYMENT', 'CANCELLED']) assert.equal(offer(status, true), false, status)
})

test('every unit is being refunded: what the shipping warning asks', () => {
  const lines = [{ id: 'a', qty: 5 }, { id: 'b', qty: 1 }]
  const prior = [{ salesOrderLineId: 'a', qty: 2 }, { salesOrderLineId: null, qty: 0 }]
  const sel = (a: number, b: number) => [{ lineId: 'a', qty: a }, { lineId: 'b', qty: b }]
  assert.equal(allUnitsBeingRefunded(lines, prior, sel(3, 1)), true)
  assert.equal(allUnitsBeingRefunded(lines, prior, sel(2, 1)), false)
  assert.equal(allUnitsBeingRefunded(lines, prior, sel(3, 0)), false)
  assert.equal(allUnitsBeingRefunded(lines, prior, sel(0, 0)), false, 'nothing is being refunded')
  // Units paid back from a return case count as gone.
  assert.equal(allUnitsBeingRefunded(lines, [{ salesOrderLineId: 'a', qty: 0, paidUnits: 5 }], sel(0, 1)), true)
})

/** An order of 60: goods 40.00 and shipping 10.00 before VAT 10.00, paid 45.00 in money and 15.00 with store credit. */
const credit = { ...noCredit, refundStatus: 'PARTIAL', currency: 'GBP', totalForeign: 45, taxForeign: 10, totalBase: 45, taxBase: 10, shippingForeign: 10, fxRateToBase: 1, storeCreditForeign: 15, storeCreditAssessment: 'ASSESSED' }

test('store credit counts in the shipping offered, only where the import assessed it', () => {
  assert.deepEqual(refundLeftToOffer(credit, []), { shipping: 10, amountLeft: 0 })
  assert.deepEqual(refundLeftToOffer(credit, [refundOf(row(40))]), { shipping: 10, amountLeft: 0 })
  for (const storeCreditAssessment of ['REVIEW_REQUIRED', null]) {
    assert.deepEqual(refundLeftToOffer({ ...credit, storeCreditAssessment }, [refundOf(row(40))]), { shipping: 0, amountLeft: 0 }, String(storeCreditAssessment))
  }
})

test('store credit: an order marked fully refunded at the lower ceiling names what is now left', () => {
  const full = { ...credit, refundStatus: 'FULL' }
  assert.deepEqual(refundLeftToOffer(full, [refundOf(row(35))]), { shipping: 10, amountLeft: 15 })
  assert.deepEqual(refundLeftToOffer({ ...full, storeCreditAssessment: 'REVIEW_REQUIRED' }, [refundOf(row(35))]), { shipping: 0, amountLeft: 0 })
})

test('store credit in another currency, in the order currency', () => {
  const eur = { ...credit, currency: 'EUR', totalBase: 39.1304, taxBase: 8.6957, fxRateToBase: 1.15 }
  assert.deepEqual(refundLeftToOffer(eur, [refundOf(row(40, 'sale', 34.7826))]), { shipping: 10, amountLeft: 0 })
})
