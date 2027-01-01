import assert from 'node:assert/strict'
import test from 'node:test'

import { neverShips } from '@/lib/domain/accounting/no-shipment-release'
import { headerTaxRate, orderWriteFromQuote, toPennies } from '@/lib/domain/cart/checkout/order-from-quote'
import type { CompleteQuote } from '@/lib/domain/cart/quote/types'
import { quoted, rateCandidate, TEN_PERCENT_COUPON, type QuoteSpec } from '../../helpers/cart-order-fixtures'

/** THE SALES ORDER OF A PAID CHECKOUT (lib/domain/cart/checkout/order-from-quote): the quote's figures as order columns. Pure. */

const PAID_AT = new Date('2026-12-01T10:05:00.000Z')
/** Plan 1's worked basket: 3 x 4.99 and 1 x 12.49, shipped in GB for 3.95. */
const BASKET = [{ id: 'A', price: '4.99', quantity: 3 }, { id: 'B', price: '12.49' }]

const method = { id: 'free_shipping:127', labels: { en: 'Free delivery', de: 'x', fr: 'x', es: 'x' }, courierKey: null, countries: ['GB'], requires: 'none' as const, minAmount: null, ignoreDiscounts: false }
const FREE_SHIPPING = { shippingId: method.id, facts: { freeShipping: { ok: true as const, methods: [method] }, shipping: { ok: true as const, value: [] } } }

const write = ({ quote, input }: ReturnType<typeof quoted>, paidAt: Date | null = PAID_AT, warrantyCouponCodes: string[] = []) =>
  orderWriteFromQuote({ quote, input, orderNumber: 'SO-1', baseCurrency: 'GBP', paidAt, taxRateName: 'VAT GB', warrantyCouponCodes, tickedSince: new Set() })
const of = (spec: QuoteSpec) => write(quoted(spec))
const text = (value: unknown) => String(value)
const money = (value: unknown) => Number(value).toFixed(2)
const lineMoney = (order: ReturnType<typeof write>) =>
  order.lines.map((l) => [text(l.unitPriceForeign), money(l.discountAmount), money(l.couponDiscountAmount), money(l.totalForeign), money(l.taxForeign)])

test('header amounts are the quote\'s', () => {
  const order = of({ products: BASKET, coupon: true })
  const d = order.data
  assert.deepEqual([money(d.totalForeign), money(d.taxForeign), money(d.shippingForeign), d.currency, text(d.fxRateToBase)], ['34.39', '5.73', '3.95', 'GBP', '1'])
  assert.deepEqual([money(d.subtotalForeign), money(d.totalBase), money(d.taxBase), money(d.shippingBase), money(d.subtotalBase), money(d.discountAmount)], ['24.71', '34.39', '5.73', '3.95', '24.71', '0.00'])
  assert.equal(d.pricesIncludeVat, false)
})

test('base amounts are foreign divided by the rate, to 4 decimals', () => {
  const made = quoted({ products: [{ id: 'A', price: '10.00' }], currency: 'EUR', fxRate: '1.17' })
  const order = write(made)
  const base = (value: unknown) => (Math.round((Number(value) / 1.17) * 1e4) / 1e4).toString()
  assert.equal(made.quote.fxRateToBase, '1.17')
  for (const [foreign, stored] of [['totalForeign', 'totalBase'], ['taxForeign', 'taxBase'], ['shippingForeign', 'shippingBase'], ['subtotalForeign', 'subtotalBase']] as const) {
    assert.equal(text(order.data[stored]), base(order.data[foreign]), stored)
  }
  const [line] = order.lines
  assert.deepEqual([text(line!.totalBase), text(line!.taxBase), text(line!.unitPriceBase)], [base(line!.totalForeign), base(line!.taxForeign), (Math.round((Number(line!.unitPriceForeign) / 1.17) * 1e6) / 1e6).toString()])
})

test('goods lines carry price, discounts and rate', () => {
  const order = of({ products: BASKET, coupon: true })
  assert.deepEqual(lineMoney(order), [['4.99', '1.50', '1.50', '13.47', '2.69'], ['12.49', '1.25', '1.25', '11.24', '2.25']])
  assert.deepEqual(order.lines.map((l) => [l.productId, l.sku, l.description, l.qty, l.taxRateId]), [['A', 'SKU-A', 'Item A', 3, 'vat-GB'], ['B', 'SKU-B', 'Item B', 1, 'vat-GB']])
})

test('an unrounded line keeps the quote\'s total, and a price rule\'s change is in the unit price as the import stores it', () => {
  const order = of({ products: [{ id: 'A', price: '4.99', quantity: 3 }], priceRule: true, ...FREE_SHIPPING })
  assert.deepEqual(lineMoney(order), [['4.49', '0.00', '0.00', '13.47', '2.69']])
  assert.equal(money(order.data.totalForeign), '16.17') // not 13.47 + 2.69
  // A coupon on top of the price rule is the discount.
  const both = of({ products: [{ id: 'A', price: '4.99', quantity: 3 }], priceRule: true, coupon: true })
  const [line] = both.lines
  assert.equal(money(line!.discountAmount), money(line!.couponDiscountAmount))
  assert.ok(Number(line!.couponDiscountAmount) > 0)
  assert.ok(Math.abs(Number(line!.unitPriceForeign) * 3 - Number(line!.discountAmount) - Number(line!.totalForeign)) < 0.00001)
})

test('the stored line nets add up to goodsNet', () => {
  const made = quoted({ products: ['A', 'B', 'C'].map((id) => ({ id, price: '4.99', quantity: 3 })), priceRule: true })
  assert.equal(made.quote.totals.goodsNet, '40.42')
  const order = write(made)
  assert.deepEqual(order.lines.map((l) => money(l.totalForeign)), ['13.48', '13.47', '13.47'])
  assert.equal(money(order.data.subtotalForeign), '40.42')
})

test('pennies go to the values whose rounding lost the most, the earlier first', () => {
  assert.deepEqual(toPennies(['0.004', '0.004', '0.004'], '0.01'), ['0.01', '0.00', '0.00'])
  assert.deepEqual(toPennies(['1.001', '1.004', '1.003'], '3.01'), ['1.00', '1.01', '1.00'])
  assert.deepEqual(toPennies(['0.005', '0.006', '0.005'], '0.02'), ['0.00', '0.01', '0.01'])
  assert.deepEqual(toPennies([], '0.00'), [])
})

/** The quoted line with a rule that raised its price, which no rule of the engine's fixtures does on its own. */
function raised(couponDiscount: string, net: string, rulePriceChange: string) {
  const made = quoted({ products: [{ id: 'A', price: '10.00', quantity: 2 }] })
  const quote: CompleteQuote = {
    ...made.quote,
    lines: [{ ...made.quote.lines[0]!, ruleDiscount: '-1.00', rulePriceChange, couponDiscount, net }],
    totals: { ...made.quote.totals, goodsNet: net },
  }
  return write({ quote, input: made.input })
}

test('a rule that raises the price gives no negative discount', () => {
  for (const rulePriceChange of ['-1.00', '0.00']) {
    assert.deepEqual(lineMoney(raised('0.00', '21.00', rulePriceChange)).map((l) => l.slice(0, 4)), [['10.5', '0.00', '0.00', '21.00']])
    assert.deepEqual(lineMoney(raised('2.00', '19.00', rulePriceChange)).map((l) => l.slice(0, 4)), [['10.5', '2.00', '2.00', '19.00']])
  }
})

test('line tax is allocated per rate so that lines, fees and shipping add up to the order tax', () => {
  // 3 x 1.11 at 20%: 0.222 each, 0.666 in all, stored 0.67.
  const order = of({ products: ['A', 'B', 'C'].map((id) => ({ id, price: '1.11' })), shippingNet: '0.00' })
  assert.deepEqual(order.lines.map((l) => money(l.taxForeign)), ['0.23', '0.22', '0.22'])
  assert.equal(money(order.data.taxForeign), '0.67')
  const mixed = quoted({ products: BASKET, coupon: true })
  const sum = write(mixed).lines.reduce((total, l) => total + Number(l.taxForeign), 0)
  assert.equal((sum + Number(mixed.quote.shipping!.tax)).toFixed(2), '5.73')
})

test('each fee is its own line with its own rate', () => {
  const made = quoted({
    products: [{ id: 'A', price: '20.00' }], country: 'DE', currency: 'EUR', fxRate: '1', rates: [rateCandidate('DE', 0.19)],
    facts: { euFeeConfig: {}, dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' } },
  })
  assert.deepEqual(made.quote.fees.map((fee) => fee.kind), ['duty_flat', 'uhf'])
  const fees = write(made).lines.slice(1)
  assert.deepEqual(fees.map((l) => [l.productId, l.wclcFeeKind, l.description, l.qty, money(l.totalForeign), l.taxRateId, money(l.couponDiscountAmount), money(l.discountAmount)]),
    made.quote.fees.map((fee) => [null, fee.kind, fee.label, 1, fee.net, 'vat-DE', '0.00', '0.00']))
  assert.equal((write(made).lines.reduce((total, l) => total + Number(l.taxForeign), 0) + Number(made.quote.shipping!.tax)).toFixed(2), made.quote.totals.taxTotal)
})

test('shipping fills shippingService, courierKey and shippingMethodId; the header rate is shipping\'s', () => {
  const made = quoted({ products: BASKET })
  const d = write(made).data
  assert.deepEqual([d.shippingService, d.courierKey, d.shippingMethodId, text(d.taxRatePercent)], ['Standard delivery', null, 'A', '0.2'])
  assert.equal(headerTaxRate(made.quote).taxRateId, 'vat-GB')
  assert.equal(write(made).taxRateName, 'VAT GB')
})

test('the free-shipping option gives an order with shipping 0.00 and no shipping tax', () => {
  const made = quoted({ products: BASKET, ...FREE_SHIPPING })
  const order = write(made)
  assert.deepEqual([money(order.data.shippingForeign), order.data.shippingMethodId, order.data.shippingService, order.data.courierKey], ['0.00', 'free_shipping:127', 'Free delivery', null])
  assert.equal(order.lines.reduce((total, l) => total + Number(l.taxForeign), 0).toFixed(2), money(order.data.taxForeign))
})

test('a basket with nothing to ship has no shipping, and its header rate is the first goods line\'s', () => {
  const made = quoted({ products: [{ id: 'V', price: '10.00', virtual: true }], input: { shippingOptionId: null } })
  assert.equal(made.quote.shipping, null)
  const d = write({ quote: made.quote, input: { ...made.input, shipTo: null, billTo: { country: 'GB', postcode: 'CB1 1AA' } } }).data
  assert.deepEqual([d.shippingService, d.shippingMethodId, money(d.shippingForeign), headerTaxRate(made.quote).taxRateId], [null, null, '0.00', 'vat-GB'])
  assert.deepEqual([(d.shippingAddress as { country?: string }).country, (d.billingAddress as { country?: string }).country], ['GB', 'GB'])
})

test('status is PROCESSING when paid; line-allocated discounts, assessed store credit, no shop link', () => {
  const made = quoted({ products: BASKET })
  const paid = write(made)
  assert.deepEqual([paid.data.status, paid.data.discountModel, money(paid.data.storeCreditForeign), paid.data.storeCreditAssessment], ['PROCESSING', 'LINE_ALLOCATED', '0.00', 'ASSESSED'])
  assert.equal(write(made, null).data.status, 'PENDING_PAYMENT')
  assert.equal(paid.externalOrderNumber, null)
  for (const key of ['shoppingLinks', 'paidAt', 'unregisteredPaidAt']) assert.equal(key in paid.data, false, key)
  assert.deepEqual([paid.queueInvoice, paid.allowMissingTaxRate, paid.orderNumber, paid.customerId], [false, false, 'SO-1', null])
})

test('an order with 30.00 credit on 37.69 is charged 7.69, with its parts at full value', () => {
  const made = quoted({ products: BASKET })
  assert.equal(made.quote.amountDue, '37.69')
  const credited: CompleteQuote = { ...made.quote, credit: { applied: [{ index: 0, amount: '30.00' }], total: '30.00' }, amountDue: '7.69' }
  const [plain, order] = [write(made), write({ quote: credited, input: made.input })]
  assert.deepEqual([money(order.data.totalForeign), money(order.data.totalBase), money(order.data.storeCreditForeign)], ['7.69', '7.69', '30.00'])
  assert.deepEqual([order.lines, order.data.shippingForeign, order.data.taxForeign, order.data.subtotalForeign], [plain.lines, plain.data.shippingForeign, plain.data.taxForeign, plain.data.subtotalForeign])
  const euro = quoted({ products: BASKET, currency: 'EUR', fxRate: '1.17' })
  const paidPartly = write({ quote: { ...euro.quote, credit: { applied: [], total: '30.00' }, amountDue: '7.69' }, input: euro.input })
  assert.equal(money(paidPartly.data.totalBase), (7.69 / 1.17).toFixed(2))
})

test('names and addresses are stored as the import stores them; none is invented', () => {
  const d = of({ products: BASKET }).data
  assert.deepEqual([d.customerName, d.customerEmail, d.customerVatNumber], ['Zebediah van Quillfeather', 'quillfeather@example.invalid', null])
  const address = {
    firstName: 'Zebediah van', lastName: 'Quillfeather', company: 'Quillfeather Ltd', address1: '1 Test Street', phone: '01234 567890', email: 'quillfeather@example.invalid',
    line1: '1 Test Street, Quillfeather Ltd', line2: 'Unit 2', city: 'Cambridge', county: 'Cambs', postcode: 'CB1 1AA', country: 'GB',
  }
  assert.deepEqual([d.shippingAddress, d.billingAddress], [address, address])
  const oneWord = quoted({ products: BASKET, input: { contact: { name: 'Quillfeather', email: null, phone: null }, billTo: { country: 'GB', line1: '2 Other Road' }, vatNumber: 'GB123' } })
  const stored = write(oneWord).data
  const billing = stored.billingAddress as Record<string, unknown>
  assert.deepEqual([billing.firstName, billing.lastName, billing.address1, stored.customerVatNumber], ['Quillfeather', undefined, '2 Other Road', 'GB123'])
  const nowhere = write({ ...oneWord, input: { ...oneWord.input, shipTo: null, billTo: null } }).data
  assert.deepEqual(['shippingAddress' in nowhere, 'billingAddress' in nowhere], [false, false])
})

test('a fee line of a webshop order never ships, and the other shapes are judged as before', () => {
  const line = (over: Partial<Parameters<typeof neverShips>[0]>) => neverShips({ productId: null, externalFeeItemId: null, wclcFeeKind: null, ...over })
  assert.equal(line({ wclcFeeKind: 'duty_fee' }), true) // the webshop's: no product and no shop fee item
  assert.equal(line({ externalFeeItemId: 7 }), true) // an imported one
  assert.equal(line({}), false) // goods not matched to a product may be physical
  assert.equal(line({ productId: 'p', product: { type: 'NON_INVENTORY' } }), true)
  assert.equal(line({ productId: 'p', product: { type: 'SIMPLE' }, wclcFeeKind: 'duty_fee' }), false)
})

test('the order keeps the codes it was priced with and the line discounts, as the import writes them', () => {
  const made = quoted({ products: BASKET, coupon: true })
  const input = { ...made.input, codes: [' SPRING10 ', 'refused', 'CREDIT'] }
  const quote: CompleteQuote = { ...made.quote, rejectedCodes: [{ index: 1, reason: 'expired' }], credit: { applied: [{ index: 2, amount: '0.00' }], total: '0.00' } }
  const order = write({ quote, input })
  assert.equal(order.data.discountStr, 'spring10')
  assert.deepEqual(order.lines.map((l) => [l.discountStr, l.warrantyReplacement]), [['1.50', false], ['1.25', false]])
  const none = of({ products: BASKET })
  assert.deepEqual([none.data.discountStr, ...none.lines.map((l) => l.discountStr)], [null, null, null])
})

test('a goods line that a warranty coupon makes free is marked, a fee line and a charged line are not', () => {
  const free = quoted({ products: [{ id: 'A', price: '10.00' }], coupon: true, facts: { coupons: [{ ...TEN_PERCENT_COUPON, amount: '100' }] } })
  assert.deepEqual(write(free, PAID_AT, ['x']).lines.map((l) => l.warrantyReplacement), [true])
  assert.deepEqual(write(free, PAID_AT, ['other']).lines.map((l) => l.warrantyReplacement), [false])
  assert.deepEqual(write(quoted({ products: [{ id: 'A', price: '10.00' }], coupon: true }), PAID_AT, ['x']).lines.map((l) => l.warrantyReplacement), [false])
})

test('a gift card line is marked as one, and another goods line says nothing: its product may still', () => {
  const order = of({ products: [{ id: 'A', price: '10.00' }, { id: 'CARD', price: '25.00', virtual: true, taxCategory: 'ZERO' }], rates: [rateCandidate('GB', 0.2), rateCandidate('GB', 0, { id: 'zero-GB', taxCategory: 'ZERO' })] })
  assert.deepEqual(order.lines.map((line) => [line.productId, line.giftCard]), [['A', undefined], ['CARD', true]])
})
