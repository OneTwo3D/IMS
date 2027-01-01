import assert from 'node:assert/strict'
import test from 'node:test'

import type { ShippingOption } from '../../../lib/domain/cart/providers/types'
import { computeQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { giftCardReading } from '../../../lib/domain/cart/quote/gift-card'
import type { DutyConfigFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

/** A gift card is what `Product.giftCard` says it is. "Virtual and zero-rated" is only what a quote is priced as while nobody has said, and nothing is sold on it. */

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

const plastic = (over: Partial<ProductFact> = {}) => product('P', '25.00', { taxCategory: 'ZERO', virtual: false, ...over })
const vouchers = (result: ReturnType<typeof quote>) => result.lines.map((line) => [line.productId, line.voucher === true])

test('the mark reads as a card, as goods, or as not settled', () => {
  const read = (giftCard: boolean | null | undefined, virtual: boolean | null, taxCategory: ProductFact['taxCategory']) => {
    const { voucher, unsettled } = giftCardReading({ giftCard, virtual, taxCategory })
    return [voucher, unsettled]
  }
  assert.deepEqual(read(true, true, 'ZERO'), [true, null])
  assert.deepEqual(read(true, false, 'ZERO'), [true, null], 'a card that is posted is a card')
  assert.deepEqual(read(false, true, 'ZERO'), [false, null], 'a zero-rated download that staff said is no card')
  assert.deepEqual(read(null, true, 'ZERO'), [true, 'unmarked'], 'nobody said: never read as no')
  assert.deepEqual(read(undefined, true, 'ZERO'), [true, 'unmarked'])
  assert.deepEqual(read(true, true, 'STANDARD'), [true, 'tax_category'], 'a card set up to be taxed')
  assert.deepEqual(read(null, false, 'ZERO'), [false, null])
  assert.deepEqual(read(null, true, 'STANDARD'), [false, null])
  assert.deepEqual(read(null, null, 'ZERO'), [false, null])
})

test('a zero-rated download that staff said is no card is goods, at the rate of its destination', () => {
  const gb = quote({ products: [card('V', '25.00', { giftCard: false })], country: 'GB', currency: 'GBP' })
  assert.deepEqual([gb.status, vouchers(gb)], ['complete', [['V', false]]])
  const de = quote({ products: [card('V', '25.00', { giftCard: false })] })
  assert.deepEqual(de.reasons, ['tax_rate_missing'], 'no home rate is borrowed, as for other zero-rated goods')
})

test('a marked card that is posted is a card: no VAT anywhere, and not in the value of the goods', () => {
  const result = quote({ products: [product('A', '100.00'), plastic({ giftCard: true })] })
  assert.deepEqual([result.status, vouchers(result), result.lines.map((line) => line.taxRate)], ['complete', [['A', false], ['P', true]], ['0.19', '0']])
  assert.deepEqual([result.treatment?.scheme, result.treatment?.intrinsicValue], ['eu_ioss', '100.00'])
})

test('a posted zero-rated product nobody marked stays goods', () => {
  const result = quote({ products: [plastic()], country: 'GB', currency: 'GBP' })
  assert.deepEqual(vouchers(result), [['P', false]])
})
