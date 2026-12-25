import assert from 'node:assert/strict'
import test from 'node:test'

import { cartDto, quoteDto } from '../../../lib/domain/cart/http/dto'
import { REASON_ORDER } from '../../../lib/domain/cart/quote/compute-quote'
import type { CartView } from '../../../lib/domain/cart/basket/service'
import type { Quote } from '../../../lib/domain/cart/quote/types'

/** What the shop API sends of a basket and of a quote: every field picked by name, on every level. */

const EXTRA = 'zzExtra'
/** A copy with an unknown key on every object in it, as a field added to the engine later would be. */
function marked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(marked)
  if (typeof value !== 'object' || value === null) return value
  return { ...Object.fromEntries(Object.entries(value).map(([key, part]) => [key, marked(part)])), [EXTRA]: 'must not be sent' }
}

const line = {
  productId: 'p1', sku: 'S', description: 'D', quantity: 2, unitPrice: '10.00', priceSource: 'base', onSale: false, regularUnitPrice: '10.00', ruleDiscount: '0.00',
  couponDiscount: '0.00', net: '20.00', rulePriceChange: '0.00', taxRateId: 't1', taxRate: '0.2', tax: '4.0000', hsCodes: ['8479'], countryOfOrigin: 'GB', weightKg: '1',
  categoryIds: ['c'], categoryIdsWithAncestors: ['c'],
}
const fee = { kind: 'duty_fee', label: 'Duty', net: '1.00', taxable: true, taxRateId: 't1', taxRate: '0.2', tax: '0.20', components: { duty: '1.00', tax: '0.00', handling: '0.00' } }
const option = { id: 'A', label: 'Courier', courierKey: 'k', net: '3.95', dutiesIncluded: false, source: 'provider', currency: 'GBP' }
const body = {
  engineVersion: 2, currency: 'GBP', pricedAt: '2026-12-01T10:00:00.000Z', fxRateToBase: '1', lines: [line], fees: [fee],
  shipping: { optionId: 'A', label: 'Courier', courierKey: 'k', net: '3.95', taxRateId: 't1', taxRate: '0.2', tax: '0.79' }, shippingOptions: [option],
  treatment: { scheme: 'domestic', deliveryTerms: null, destination: 'GB', vatRemoved: false, thresholdCurrency: null, intrinsicValue: null, convertedValue: null },
  rejectedCodes: [{ index: 0, reason: 'not_found' }], businessIdUnverified: true, trace: [{ step: 1, code: 'x', detail: {} }],
}
const totals = {
  goodsSubtotal: '20.00', ruleDiscountTotal: '0.00', couponDiscountTotal: '0.00', goodsNet: '20.00', shippingNet: '3.95', feesNet: '1.00',
  taxByRate: [{ taxRateId: 't1', rate: '0.2', tax: '4.99' }], taxTotal: '4.99', grandTotal: '29.94',
}

const without = (value: object, ...keys: string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
const sent = {
  ...without(body, 'trace'),
  lines: [without(line, 'taxRateId', 'categoryIds', 'categoryIdsWithAncestors')], fees: [without(fee, 'taxRateId')],
  shipping: without(body.shipping, 'taxRateId', 'courierKey'), shippingOptions: [without(option, 'courierKey', 'currency')],
}
/** As the wire has it. */
const wire = (value: unknown) => JSON.parse(JSON.stringify(value))

test('a complete quote is sent field by field; an unknown field on any level is not sent', () => {
  const quote = { ...body, status: 'complete', totals, credit: { applied: [{ index: 0, amount: '1.00' }], total: '1.00' }, amountDue: '28.94' }
  const expected = { ...sent, status: 'complete', totals: { ...totals, taxByRate: [{ rate: '0.2', tax: '4.99' }] }, credit: quote.credit, amountDue: '28.94' }
  assert.deepEqual(wire(quoteDto(marked(quote) as Quote)), expected)
})

test('an incomplete quote has no key that could be added up to a price; absent parts stay absent or null', () => {
  const details = [
    { reason: 'product_unavailable', line: 0, productId: 'p1', why: 'no_price' }, { reason: 'unsupported_coupon', code: 0, why: 'other' },
    { reason: 'no_address', missing: ['country'] }, { reason: 'shipping_option_unknown', optionId: 'B' },
  ]
  const quote = { ...body, status: 'incomplete', reasons: ['no_address'], details, totals: without(totals, 'grandTotal'), shipping: null, treatment: null, lines: [{ ...line, taxRate: null, tax: null }] }
  const expected = { ...without(sent, 'fees', 'shipping'), status: 'incomplete', reasons: ['no_address'], details, treatment: null, lines: [{ ...sent.lines[0], taxRate: null, tax: null }] }
  assert.deepEqual(wire(quoteDto(marked(quote) as Quote)), expected)
})

test('whatever the reason, an incomplete quote sends no part of a price that could be added up', () => {
  for (const reason of Object.keys(REASON_ORDER)) {
    const quote = { ...body, status: 'incomplete', reasons: [reason], details: [], totals: without(totals, 'grandTotal') }
    const answer = wire(quoteDto(quote as unknown as Quote))
    assert.deepEqual(['totals', 'credit', 'amountDue', 'fees', 'shipping'].filter((key) => key in answer), [], reason)
    assert.equal(answer.shippingOptions.length, 1, 'the caller must be able to choose')
  }
})

test('a basket is sent field by field and without its customer id', () => {
  const view: CartView = {
    id: 'c1', owner: 'customer', customerId: 'cust', channel: 'web', currency: 'GBP', customerType: 'business', vatNumber: 'V', eori: null,
    contact: { name: 'A', email: null, phone: null }, shipTo: { country: 'GB', city: null }, billTo: null, codes: ['X'], shippingOptionId: 'A',
    lines: [{ productId: 'p1', quantity: 1 }], status: 'ACTIVE', version: 3, expiresAt: '2027-01-01T00:00:00.000Z',
  }
  assert.deepEqual(wire(cartDto(marked(view) as CartView)), without(view, 'customerId'))
})
