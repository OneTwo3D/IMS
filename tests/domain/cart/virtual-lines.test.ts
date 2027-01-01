import assert from 'node:assert/strict'
import test from 'node:test'

import type { ShippingOption } from '../../../lib/domain/cart/providers/types'
import { computeQuote, runSteps } from '../../../lib/domain/cart/quote/compute-quote'
import { displayedSubtotal, subtotalRateUnknown } from '../../../lib/domain/cart/quote/displayed-subtotal'
import { buildDutyRequest } from '../../../lib/domain/cart/quote/steps/duty-fees'
import { applyTaxTreatment } from '../../../lib/domain/cart/quote/steps/tax-treatment'
import type { DutyConfigFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

/** Virtual lines never cross a border; a virtual ZERO line is a voucher; only lines that are shipped choose the VAT rate of the shipping. */

const AT = '2026-12-01T10:00:00.000Z'
const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: `Item ${productId}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: ['8477.80'], countryOfOrigin: 'CN', weightKg: null, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
})
const card = (productId: string, price: string, over: Partial<ProductFact> = {}) => product(productId, price, { virtual: true, taxCategory: 'ZERO', hsCodes: [], countryOfOrigin: null, ...over })
const vat = (countryCode: string | null, rate: number, taxCategory: TaxRateCandidate['taxCategory'] = 'STANDARD'): TaxRateCandidate => ({
  id: `${taxCategory}-${countryCode}`, name: `${countryCode} ${taxCategory}`, rate, accountingTaxType: null, countryCode, taxCategory,
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})
const RATES = [vat('GB', 0.2), vat('GB', 0, 'ZERO'), vat('DE', 0.19), vat('NO', 0.25)]
const option: ShippingOption = { id: 'A', label: 'A', courierKey: null, net: '10.00', dutiesIncluded: false, source: 'provider' }
const dutyConfig: DutyConfigFact = { ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }

type Basket = { products: ProductFact[]; country?: string; currency?: string; facts?: Partial<QuoteFacts>; input?: Partial<QuoteInput> }
function setup({ products, country = 'DE', currency = 'EUR', facts: over, input: inputOver }: Basket) {
  const input: QuoteInput = {
    lines: products.map((p) => ({ productId: p.productId, quantity: 1 })), customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
    shipTo: { country, postcode: '00000' }, billTo: null, currency, codes: [], shippingOptionId: 'A', pricedAt: AT, ...inputOver,
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules: [] }, coupons: [], taxRates: RATES, fx: { ok: true, rate: '1', surchargePercent: '0', asOf: AT },
    thresholdFx: { ok: true, currency: country === 'NO' ? 'NOK' : 'EUR', rate: '1' }, freeShipping: { ok: true, methods: [] },
    shipping: { ok: true, value: [option] }, euFeeConfig: {}, dutyConfig, ...over,
  }
  return { input, facts }
}
const quote = (basket: Basket) => {
  const { input, facts } = setup(basket)
  const result = computeQuote(input, facts)
  return { ...result, reasons: result.status === 'incomplete' ? result.reasons : [] }
}
const dutyRequest = (basket: Basket) => {
  const { input, facts } = setup(basket)
  return buildDutyRequest(runSteps(input, facts, applyTaxTreatment), input, facts)
}
const noted = (result: { trace: { code: string; detail: unknown }[] }) => result.trace.filter((t) => t.code === 'virtual_lines_not_in_customs_value').map((t) => t.detail)

// --- The customs value and the fees ---

test('virtual lines do not count towards the EU threshold or the flat fees', () => {
  const result = quote({ products: [product('A', '100.00'), product('V', '100.00', { virtual: true, hsCodes: ['9999.99'] })] })
  assert.deepEqual(result.reasons, [])
  assert.deepEqual([result.treatment?.scheme, result.treatment?.intrinsicValue, result.treatment?.convertedValue], ['eu_ioss', '100.00', '100.00'])
  assert.deepEqual(result.fees.map((f) => [f.kind, f.net]), [['duty_flat', '3.00'], ['uhf', '2.00']], 'one heading, not two')
  assert.deepEqual(noted(result), [{ count: 1 }])
})

test('virtual lines do not count towards the Norwegian threshold', () => {
  const result = quote({ products: [product('A', '10.00'), product('V', '9000.00', { virtual: true })], country: 'NO', currency: 'NOK' })
  assert.deepEqual([result.treatment?.scheme, result.treatment?.intrinsicValue], ['voec', '10.00'])
})

test('a product that is not known to be virtual counts as physical in an incomplete quote', () => {
  const result = quote({ products: [product('A', '100.00'), product('B', '100.00', { virtual: null })] })
  assert.deepEqual(result.reasons, ['shipping_unavailable'], 'the reading never reaches a complete quote')
  assert.equal(result.treatment?.scheme, 'eu_ddp')
  assert.deepEqual(noted(result), [])
  assert.equal(dutyRequest({ products: [product('A', '100.00'), product('B', '100.00')] })!.lines.length, 2)
})

test('virtual lines are left out of the duty request', () => {
  const request = dutyRequest({ products: [product('A', '200.00'), product('V', '50.00', { virtual: true })] })
  assert.deepEqual(request!.lines.map((l) => l.key), ['A'])
  const us = { products: [product('A', '20.00'), product('V', '50.00', { virtual: true })], country: 'US', currency: 'USD' }
  assert.deepEqual(dutyRequest(us)!.lines.map((l) => l.key), ['A'])
  assert.deepEqual(noted(quote(us)), [{ count: 1 }])
})

test('a basket of virtual lines only has no duty, no fees, no duty question and no duty reason', () => {
  for (const [country, currency] of [['DE', 'EUR'], ['NO', 'NOK'], ['US', 'USD'], ['CH', 'GBP']] as const) {
    const basket = { products: [card('V', '9000.00')], country, currency, facts: { dutyConfig: undefined, euFeeConfig: undefined, duty: undefined, shipping: undefined } }
    const result = quote(basket)
    assert.deepEqual(result.reasons, [], country)
    assert.deepEqual(result.fees, [], country)
    assert.ok(!result.trace.some((t) => t.step === 6), `${country}: ${result.trace.map((t) => t.code).join()}`)
    assert.equal(dutyRequest(basket), null, country)
    assert.equal(dutyRequest({ ...basket, facts: { dutyConfig } }), null, country)
  }
})

test('a basket of vouchers only needs no threshold rate and gets its scheme from the destination, without delivery terms', () => {
  for (const [country, currency, scheme] of [['DE', 'EUR', 'eu_ioss'], ['MC', 'EUR', 'eu_ioss'], ['NO', 'NOK', 'voec'], ['US', 'USD', 'export'], ['CH', 'GBP', 'export']] as const) {
    const basket = { products: [card('V', '9000.00')], country, currency, facts: { thresholdFx: undefined, taxRates: RATES } }
    const result = quote(basket)
    assert.deepEqual(result.reasons, [], country)
    const t = result.treatment!
    assert.deepEqual([t.scheme, t.deliveryTerms, t.thresholdCurrency, t.intrinsicValue, t.convertedValue], [scheme, null, null, null, null], country)
    assert.deepEqual(result.fees, [], country)
    assert.deepEqual(taxed(result), [[scheme === 'export' ? null : 'ZERO-GB', '0']], country) // an export names no rate
  }
})

test('a basket of vouchers only of an accepted EU business has no delivery terms either', () => {
  const result = quote({
    products: [card('V', '10.00')], country: 'DE', currency: 'EUR', facts: { thresholdFx: undefined, taxRates: RATES, businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'DE1' } } },
    input: { customerType: 'business', vatNumber: 'DE1' },
  })
  assert.deepEqual(result.reasons, [])
  assert.deepEqual([result.treatment?.scheme, result.treatment?.deliveryTerms, result.treatment?.vatRemoved], ['eu_business', null, true])
})

test('virtual goods that are no vouchers, and a voucher beside a refused line, still need the threshold rate', () => {
  const download = quote({ products: [product('A', '10.00', { virtual: true })], facts: { thresholdFx: undefined } })
  assert.deepEqual(download.reasons, ['no_exchange_rate'])
  const both = quote({ products: [card('V', '10.00'), product('A', '10.00', { virtual: true })], facts: { thresholdFx: undefined } })
  assert.deepEqual(both.reasons, ['no_exchange_rate'])
  const refused = quote({ products: [card('V', '10.00')], facts: { thresholdFx: undefined }, input: { lines: [{ productId: 'V', quantity: 1 }, { productId: 'gone', quantity: 1 }] } })
  assert.deepEqual(refused.reasons, ['product_unavailable', 'no_exchange_rate'])
})

// --- Vouchers: virtual and ZERO ---

const taxed = (result: ReturnType<typeof quote>) => result.lines.map((l) => [l.taxRateId, l.taxRate])

test('a voucher takes the ZERO rate of its destination where there is one', () => {
  const result = quote({ products: [card('V', '10.00')], facts: { taxRates: [...RATES, vat('DE', 0, 'ZERO')] } })
  assert.deepEqual(taxed(result), [['ZERO-DE', '0']])
})

test('without one it takes the home ZERO rate, whatever the destination', () => {
  for (const shipTo of [{ country: 'DE' }, { country: 'FR' }, { country: 'NO' }, { country: 'ES', postcode: '35001' }, { country: 'ES' }]) {
    const result = quote({ products: [card('V', '10.00')], country: shipTo.country, currency: shipTo.country === 'NO' ? 'NOK' : 'EUR', input: { shipTo } })
    assert.deepEqual(taxed(result), [['ZERO-GB', '0']], JSON.stringify(shipTo))
    assert.deepEqual(result.reasons, [], JSON.stringify(shipTo))
  }
})

test('a ZERO rate that is not 0 is never given to a voucher', () => {
  for (const taxRates of [[vat('GB', 0, 'ZERO'), vat('DE', 0.07, 'ZERO')], [vat('GB', 0.05, 'ZERO'), vat('DE', 0.19)], [vat('GB', 0.2)]]) {
    const result = quote({ products: [card('V', '10.00')], facts: { taxRates } })
    assert.deepEqual(taxed(result), [[null, null]], JSON.stringify(taxRates.map((r) => r.id)))
    assert.deepEqual(result.reasons, ['tax_rate_missing'])
  }
})

test('physical zero-rated goods and virtual standard-rated goods are taxed as before', () => {
  assert.deepEqual(taxed(quote({ products: [card('B', '10.00', { virtual: false })] })), [[null, null]])
  assert.deepEqual(taxed(quote({ products: [card('B', '10.00', { virtual: null })] })), [[null, null]])
  assert.deepEqual(taxed(quote({ products: [product('V', '10.00', { virtual: true })] })), [['STANDARD-DE', '0.19']])
})

test('the displayed subtotal picks the same rate for a voucher', () => {
  for (const [shipTo, country] of [[{ country: 'DE' }, 'DE'], [{ country: 'ES' }, 'ES']] as const) {
    const { input, facts } = setup({ products: [card('V', '10.00')], country, input: { shipTo } })
    const state = runSteps(input, facts, applyTaxTreatment)
    assert.equal(displayedSubtotal(state, input, facts), '10.00')
    assert.equal(subtotalRateUnknown(state, input, facts), false, country)
    const wrong = setup({ products: [card('V', '10.00')], country, input: { shipTo }, facts: { taxRates: [vat('GB', 0.05, 'ZERO')] } })
    const other = runSteps(wrong.input, wrong.facts, applyTaxTreatment)
    assert.equal(subtotalRateUnknown(other, wrong.input, wrong.facts), true, country)
    assert.equal(displayedSubtotal(other, wrong.input, wrong.facts), '10.00', 'a rate that is not 0 is not charged')
  }
})

// --- Shipping VAT ---

test('only lines that are shipped choose the VAT rate of the shipping', () => {
  const zeroGoods = product('B', '10.00', { taxCategory: 'ZERO', virtual: false })
  const gb = { country: 'GB', currency: 'GBP' }
  assert.equal(quote({ ...gb, products: [product('V', '10.00', { virtual: true }), zeroGoods] }).shipping?.taxRate, '0')
  assert.equal(quote({ ...gb, products: [card('V', '10.00'), product('A', '10.00')] }).shipping?.taxRate, '0.2')
  assert.equal(quote({ ...gb, products: [product('V', '10.00', { virtual: null }), zeroGoods] }).shipping?.taxRate, '0.2')
})

// --- A product whose virtual flag is not known ---

/** An EU basket of a voucher of 200 and goods of 1, sent with the free-shipping option. */
const unknownBasket = (flag: boolean | null): Basket => ({
  products: [product('V', '200.00', { virtual: flag, taxCategory: 'ZERO', hsCodes: ['4907.00'] }), product('A', '1.00', { virtual: false })],
  input: { shippingOptionId: 'free_shipping:1' },
  facts: {
    taxRates: [...RATES, vat('DE', 0, 'ZERO')],
    freeShipping: { ok: true, methods: [{ id: 'free_shipping:1', labels: { en: 'Free', de: 'Frei', fr: 'Gratuit', es: 'Gratis' }, courierKey: null, countries: ['DE'], requires: 'min_amount', minAmount: '0', ignoreDiscounts: false }] },
    duty: { ok: true, value: { state: 'usable', duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'EUR' } },
  },
})

test('a priced product whose virtual flag is not known never gives a complete quote', () => {
  const unknown = computeQuote(setup(unknownBasket(null)).input, setup(unknownBasket(null)).facts)
  assert.ok(unknown.status === 'incomplete', JSON.stringify(unknown))
  assert.deepEqual(unknown.reasons, ['shipping_unavailable'])
  assert.deepEqual(unknown.trace.filter((t) => t.code === 'product_terms_unknown').map((t) => t.step), [4])
  assert.equal(dutyRequest(unknownBasket(null)), null, 'nothing is asked of the billed provider')
  for (const flag of [true, false]) assert.deepEqual(quote(unknownBasket(flag)).reasons, [], String(flag))
})

test('a voucher line says so, and no other line does', () => {
  const result = quote({ products: [card('V', '10.00'), product('D', '10.00', { virtual: true }), product('Z', '10.00', { taxCategory: 'ZERO' }), product('A', '10.00')], country: 'GB', currency: 'GBP' })
  assert.deepEqual(result.lines.map((line) => [line.productId, line.voucher]), [['V', true], ['D', undefined], ['Z', undefined], ['A', undefined]])
})
