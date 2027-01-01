import assert from 'node:assert/strict'
import test from 'node:test'

import type { ShippingOption } from '../../../lib/domain/cart/providers/types'
import { computeQuote, emptyState, runSteps } from '../../../lib/domain/cart/quote/compute-quote'
import { applyDutyAndFees, buildDutyRequest } from '../../../lib/domain/cart/quote/steps/duty-fees'
import { applyTaxTreatment } from '../../../lib/domain/cart/quote/steps/tax-treatment'
import type { FreeShippingMethod } from '../../../lib/domain/cart/quote/free-shipping'
import { toQuoteCurrency } from '../../../lib/domain/cart/quote/shop-rate'
import { applyCoupons, resolveCoupons } from '../../../lib/domain/cart/quote/steps/coupons'
import { applyDiscountRules } from '../../../lib/domain/cart/quote/steps/discount-rules'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import { applyShipping, buildShippingRequest } from '../../../lib/domain/cart/quote/steps/shipping'
import { calcuratesShippingProvider } from '../../../lib/domain/cart/providers/calcurates-shipping'
import type { DiscountRule } from '../../../lib/domain/cart/rules/types'
import type { BusinessIdFact, CouponFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

const PRICED_AT = '2026-12-24T10:00:00.000Z'

const base: QuoteInput = {
  lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: null, pricedAt: PRICED_AT,
}

const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: productId, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
})

const vat = (countryCode: string): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate: 0.2, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})

// The labels in the other languages are stand-ins: the shop's translations are entered by staff.
const labels = { en: 'Free shipping - 2 to 3 business days', de: 'DE stand-in', fr: 'FR stand-in', es: 'ES stand-in' }
const uk: FreeShippingMethod = { id: 'free_shipping:127', labels, courierKey: null, countries: ['GB'], requires: 'either', minAmount: '30.00', ignoreDiscounts: true }
const world: FreeShippingMethod = { id: 'free_shipping:153', labels, courierKey: null, countries: ['*'], requires: 'coupon', minAmount: null, ignoreDiscounts: false }

const option = (id: string, net: string): ShippingOption => ({ id, label: `Option ${id}`, courierKey: `courier-${id}`, net, dutiesIncluded: false, source: 'provider' })
const A = option('A', '3.95')
const B = option('B', '7.50')

type Found = Extract<CouponFact, { state: 'found' }>
const coupon = (over: Partial<Found> = {}): Found => ({
  index: 0, state: 'found', kind: 'fixed_cart', amount: '0', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null, ...over,
})
const freeShippingCoupon = coupon({ freeShipping: true })
const valid = { state: 'valid' as const, identifier: { kind: 'vat_number' as const, value: 'DE123' } }

type Basket = { price?: string; products?: ProductFact[]; quantities?: number[]; coupons?: CouponFact[]; methods?: FreeShippingMethod[]; facts?: Partial<QuoteFacts>; input?: Partial<QuoteInput> }

function setup({ price = '27.46', products = [product('A', price)], quantities = [], coupons = [], methods = [uk, world], facts: over, input: inputOver }: Basket) {
  const input: QuoteInput = {
    ...base, lines: products.map((p, i) => ({ productId: p.productId, quantity: quantities[i] ?? 1 })), codes: coupons.map((_, i) => `CODE-${i}`), ...inputOver,
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules: [] }, coupons, taxRates: [vat('GB'), vat('DE')],
    shipping: { ok: true, value: [A, B] }, freeShipping: { ok: true, methods }, thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' }, ...over,
  }
  return { input, facts }
}

function quote(basket: Basket) {
  const { input, facts } = setup(basket)
  const result = computeQuote(input, facts)
  return { ...result, reasons: result.status === 'incomplete' ? result.reasons : [] } // none for a complete quote
}

const offered = (basket: Basket) => quote(basket).shippingOptions.filter((o) => o.source === 'free_shipping').map((o) => o.id)

test('the chosen option is applied', () => {
  const result = quote({ price: '10.00', input: { shippingOptionId: 'B' } })
  assert.deepEqual(result.shipping, { optionId: 'B', label: 'Option B', courierKey: 'courier-B', net: '7.50', taxRateId: 'vat-GB', taxRate: '0.2', tax: '1.5000' })
  assert.equal(result.totals.shippingNet, '7.50')
  assert.deepEqual(result.shippingOptions, [A, B])
  assert.deepEqual(result.reasons, [])
})

test('no option chosen is incomplete', () => {
  const result = quote({ price: '10.00' })
  assert.deepEqual(result.reasons, ['shipping_not_chosen'])
  assert.equal(result.shipping, null)
  assert.equal(result.totals.shippingNet, undefined)
  assert.deepEqual(result.shippingOptions, [A, B])
})

test('a chosen id that is not offered is incomplete', () => {
  for (const shippingOptionId of ['C', 'free_shipping:127']) {
    const result = quote({ price: '10.00', input: { shippingOptionId } })
    assert.deepEqual(result.reasons, ['shipping_option_unknown'], shippingOptionId) // stale, or never offered: not the same as no choice
    assert.equal(result.shipping, null)
  }
})

test('a provider failure is incomplete, never free', () => {
  for (const reason of ['timeout', 'error', 'unconfigured', 'not_requested'] as const) {
    const result = quote({ price: '10.00', facts: { shipping: { ok: false, reason, code: 'calcurates_timeout' } }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['shipping_unavailable'], reason)
    assert.equal(result.shipping, null)
    assert.equal(result.totals.shippingNet, undefined)
    assert.deepEqual(result.shippingOptions, [])
    const expected = reason === 'not_requested' ? ['shipping_provider_not_gathered', undefined] : ['provider_failed', reason] // nothing asked is no failure
    assert.ok(result.trace.some((t) => t.step === 4 && t.code === expected[0] && t.detail.reason === expected[1]), reason)
  }
})

test('an empty option list is shipping_unavailable', () => {
  const result = quote({ price: '10.00', facts: { shipping: { ok: true, value: [] } } })
  assert.deepEqual(result.reasons, ['shipping_unavailable'])
  assert.equal(result.shipping, null)
})

test('shipping that was not gathered, or with an unreadable price, is never free', () => {
  for (const shipping of [undefined, { ok: true as const, value: [A, option('B', '')] }, { ok: true as const, value: [option('A', 'free')] }, { ok: true as const, value: [option('A', '-1.00')] }]) {
    const result = quote({ price: '10.00', facts: { shipping }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['shipping_unavailable'], JSON.stringify(shipping))
    assert.equal(result.shipping, null)
  }
})

test('without an address or without lines the step says nothing of its own', () => {
  assert.deepEqual(quote({ input: { shipTo: null } }).reasons, ['no_address'])
  assert.deepEqual(quote({ products: [], facts: { shipping: undefined } }).reasons, ['no_lines'])
})

test('the UK threshold counts VAT', () => {
  const at = quote({ price: '25.00' })
  assert.deepEqual(at.shippingOptions[0], { id: 'free_shipping:127', label: labels.en, courierKey: null, net: '0.00', dutiesIncluded: false, source: 'free_shipping' })
  assert.deepEqual(at.shippingOptions.map((o) => o.id), ['free_shipping:127', 'A', 'B'])
  assert.deepEqual(offered({ price: '24.99' }), [])
})

test('the free option is offered, not forced', () => {
  const unchosen = quote({})
  assert.deepEqual(unchosen.reasons, ['shipping_not_chosen'])
  assert.equal(unchosen.shipping, null)
  assert.equal(quote({ input: { shippingOptionId: 'A' } }).shipping!.net, '3.95')
  const free = quote({ input: { shippingOptionId: 'free_shipping:127' } })
  assert.deepEqual([free.shipping!.net, free.shipping!.tax, free.totals.shippingNet], ['0.00', '0.0000', '0.00'])
  assert.deepEqual(free.reasons, []) // nothing from steps 4 and 5 keeps it from completing
})

test('the threshold ignores discounts', () => {
  const off20 = { coupons: [coupon({ amount: '20.00' })] }
  assert.deepEqual(offered(off20), ['free_shipping:127'])
  assert.deepEqual(offered({ ...off20, methods: [{ ...uk, ignoreDiscounts: false }] }), []) // 7.46 is 8.95 including VAT
  // Control: the same method without the coupon is offered at 32.95.
  assert.deepEqual(offered({ methods: [{ ...uk, ignoreDiscounts: false }] }), ['free_shipping:127'])
})

test('after discounts, exactly the minimum is met', () => {
  const methods = [{ ...uk, ignoreDiscounts: false }]
  assert.deepEqual(offered({ price: '35.00', methods, coupons: [coupon({ amount: '10.00' })] }), ['free_shipping:127'])
  assert.deepEqual(offered({ price: '35.00', methods, coupons: [coupon({ amount: '10.01' })] }), [])
})

test('a coupon opens it below the threshold', () => {
  assert.deepEqual(offered({ price: '10.00', coupons: [freeShippingCoupon] }), ['free_shipping:127'])
  const rejected = { price: '10.00', coupons: [coupon({ freeShipping: true, minimumSpend: '100.00' })] }
  assert.deepEqual(quote(rejected).rejectedCodes, [{ index: 0, reason: 'minimum_spend' }])
  assert.deepEqual(offered(rejected), [])
})

test('a coupon-only zone needs the coupon', () => {
  const de = { price: '200.00', input: { shipTo: { country: 'DE' } } }
  assert.deepEqual(offered(de), [])
  assert.deepEqual(offered({ ...de, coupons: [freeShippingCoupon] }), ['free_shipping:153'])
})

test('the label follows the locale', () => {
  assert.equal(quote({ input: { locale: 'de' } }).shippingOptions[0]!.label, labels.de)
  assert.equal(quote({ input: {} }).shippingOptions[0]!.label, labels.en)
})

test('requires both', () => {
  const methods = [{ ...uk, requires: 'both' as const }]
  assert.deepEqual(offered({ methods }), [])
  assert.deepEqual(offered({ methods, price: '10.00', coupons: [freeShippingCoupon] }), [])
  assert.deepEqual(offered({ methods, coupons: [freeShippingCoupon] }), ['free_shipping:127'])
})

test('a provider failure does not block free shipping', () => {
  const shipping = { ok: false as const, reason: 'timeout' as const, code: 'calcurates_timeout' }
  const chosen = quote({ facts: { shipping }, input: { shippingOptionId: 'free_shipping:127' } })
  assert.deepEqual(chosen.reasons, [])
  assert.equal(chosen.shipping!.net, '0.00')
  const not = quote({ facts: { shipping } })
  assert.deepEqual(not.reasons, ['shipping_unavailable'])
  assert.deepEqual(not.shippingOptions.map((o) => o.id), ['free_shipping:127'])
})

test('the minimum in another currency', () => {
  const fx = { ok: true as const, rate: '1.173', surchargePercent: '2', asOf: PRICED_AT }
  assert.equal(toQuoteCurrency('30', fx), '35.89') // 30 x 1.19646 = 35.8938
  const eur = { facts: { fx }, input: { currency: 'EUR' } }
  // 25.00 GBP is 29.91 EUR, 35.89 with VAT; 24.99 GBP is 29.90 EUR, 35.88.
  assert.deepEqual(offered({ ...eur, price: '25.00' }), ['free_shipping:127'])
  assert.deepEqual(offered({ ...eur, price: '24.99' }), [])
})

test('an unreadable setting is not "no free shipping"', () => {
  for (const freeShipping of [{ ok: false as const }, undefined]) {
    const result = quote({ facts: { freeShipping }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['shipping_unavailable'])
    assert.equal(result.shipping!.net, '3.95')
    assert.deepEqual(result.shippingOptions, [A, B])
  }
})

test('a validated EU business shows no VAT in the subtotal that is compared', () => {
  const methods = [{ ...world, requires: 'min_amount' as const, minAmount: '30.00' }]
  const de = { price: '25.00', methods, input: { shipTo: { country: 'DE' }, customerType: 'business' as const } }
  assert.deepEqual(offered({ ...de, facts: { businessId: valid } }), [])
  assert.deepEqual(offered({ ...de, facts: { businessId: { state: 'invalid' } } }), ['free_shipping:153'])
  // A Monaco business keeps its VAT, so the minimum is met: 25.00 is 30.00 including VAT, at the French rate where there is none for Monaco.
  const mc = { ...de, input: { shipTo: { country: 'MC' }, customerType: 'business' as const }, facts: { businessId: valid, taxRates: [vat('FR')] } }
  assert.deepEqual(offered(mc), ['free_shipping:153'])
})

test('the Channel Islands keep their free shipping method', () => {
  const channel = { ...world, id: 'free_shipping:152', countries: ['GG', 'IM', 'JE'] }
  for (const country of ['GG', 'IM', 'JE']) {
    assert.deepEqual(offered({ methods: [uk, channel], coupons: [freeShippingCoupon], input: { shipTo: { country } } }), ['free_shipping:152'], country)
  }
})

// --- The request to the provider ---

const sized = product('A', '10.00', {
  weightKg: '1.2', categoryIds: ['310'], categoryIdsWithAncestors: ['310', '100'], lengthCm: '30.00', widthCm: '20.00', heightCm: '10.00', shippingClass: 'voron', originCodes: ['3PL'], isBackorder: true,
})

function request(basket: Basket) {
  const { input, facts } = setup(basket)
  const state = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  return buildShippingRequest(state, input, facts)
}

test('the shipping request carries what the shipping rules read', () => {
  const shipTo = { country: 'GB', postcode: 'CB1 1AA', company: 'Stand-in Ltd' }
  assert.deepEqual(request({ products: [sized, product('B', '5.00')], quantities: [2], coupons: [coupon({ amount: '5.00' })], input: { shipTo } }), {
    shipTo: { ...shipTo, state: null, city: null, line1: null, line2: null }, currency: 'GBP', customerType: 'private', vatNumberForRates: null, companyName: 'Stand-in Ltd', pricedAt: PRICED_AT,
    lines: [
      {
        productId: 'A', sku: 'SKU-A', quantity: 2, unitPrice: '10.00', net: '16.66', weightKg: '1.2', categoryIds: ['310'], // the product's own, as the shop's shipping plugin sends them
        lengthCm: '30.00', widthCm: '20.00', heightCm: '10.00', shippingClass: 'voron', originCodes: ['3PL'], backorder: true,
      },
      { productId: 'B', sku: 'SKU-B', quantity: 1, unitPrice: '5.00', net: '3.34', weightKg: null, categoryIds: [], lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, backorder: false },
    ],
    goodsNet: '20.00',
  })
})

test('the provider gets the accepted identifier and no other number', () => {
  const sent = (businessId: BusinessIdFact, over: Partial<QuoteInput> = {}) =>
    request({ input: { shipTo: { country: 'DE' }, customerType: 'business', vatNumber: 'DE-TYPED-VAT', eori: 'DE-TYPED-EORI', ...over }, facts: { businessId } })!.vatNumberForRates
  // The EORI was accepted; the invalid VAT number typed beside it is not sent.
  assert.equal(sent({ state: 'valid', identifier: { kind: 'eori', value: 'DE999' } }), 'DE999')
  assert.equal(sent({ state: 'unverified', identifier: { kind: 'eori', value: ' DE999 ' } }), 'DE999')
  assert.equal(sent(valid), 'DE123')
  assert.equal(sent({ state: 'invalid' }), null)
  assert.equal(sent({ state: 'unavailable' }), null)
  assert.equal(sent(valid, { customerType: 'private' }), null)
  assert.equal(sent(valid, { shipTo: { country: 'GB' } }), null)
  assert.equal(sent(valid, { shipTo: { country: 'MC' } }), null)
})

test('there is no request for a basket the provider cannot be asked about', () => {
  assert.equal(request({ input: { shipTo: null } }), null)
  assert.equal(request({ products: [] }), null)
  assert.equal(request({ products: [sized, product('B', '5.00', { sellable: false })] }), null, 'a part of the basket')
  assert.notEqual(request({ products: [sized] }), null)
})

test('the step changes neither the state nor the facts it was given', () => {
  const { input, facts } = setup({ input: { shippingOptionId: 'A' } })
  const state = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  const before = JSON.stringify([state, input, facts])
  assert.notEqual(applyShipping(state, input, facts).shipping, null)
  assert.equal(JSON.stringify([state, input, facts]), before)
})

// --- Provider answers the engine cannot use ---

const traced = (result: { trace: { step: number; code: string; detail: Record<string, unknown> }[] }) =>
  result.trace.filter((t) => t.step === 4).map((t) => [t.code, t.detail])

test('a price with more than 2 decimals, a repeated id and a free shipping id make the answer unreadable', () => {
  for (const value of [[A, option('B', '0.004')], [option('A', '7.505')], [A, option('A', '7.50')], [A, option('free_shipping:127', '1.00')]]) {
    const result = quote({ price: '10.00', facts: { shipping: { ok: true, value } }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['shipping_unavailable'], JSON.stringify(value))
    assert.deepEqual(result.shippingOptions, [])
    assert.deepEqual(traced(result), [['shipping_provider_unreadable', { why: 'unreadable' }]])
  }
})

test('a price that is a number, not text, makes the answer unreadable', () => {
  const value = [{ ...A, net: 3.95 as unknown as string }]
  const result = quote({ price: '10.00', facts: { shipping: { ok: true, value } }, input: { shippingOptionId: 'A' } })
  assert.deepEqual(result.reasons, ['shipping_unavailable'])
  assert.deepEqual(traced(result), [['shipping_provider_unreadable', { why: 'unreadable' }]])
  assert.equal('grandTotal' in result.totals, false)
})

test('every shipping_unavailable is explained in the trace', () => {
  const of = (facts: Partial<QuoteFacts>) => traced(quote({ price: '10.00', facts, input: { shippingOptionId: 'A' } }))
  assert.deepEqual(of({ shipping: { ok: true, value: [] } }), [['shipping_provider_unreadable', { why: 'empty' }]])
  assert.deepEqual(of({ shipping: undefined }), [['shipping_provider_not_gathered', {}]])
  assert.deepEqual(of({ freeShipping: { ok: false } }), [['free_shipping_unreadable', { why: 'unreadable' }]])
  assert.deepEqual(of({ freeShipping: undefined }), [['free_shipping_unreadable', { why: 'not_gathered' }]])
})

test('the trace holds the provider failure code, or "other" for text that is not a code', () => {
  for (const [code, traceCode] of [['calcurates_500', 'calcurates_500'], ['Basket of Ann <ann@example.com>', 'other'], ['', 'other']]) {
    const result = quote({ price: '10.00', facts: { shipping: { ok: false, reason: 'error', code: code! } } })
    assert.deepEqual(traced(result), [['provider_failed', { provider: 'shipping', reason: 'error', code: traceCode }]])
  }
})

test('the request carries the named address fields, the normalised country and no blank company', () => {
  const shipTo = { country: 'uk', postcode: 'CB1 1AA', company: '  ', name: 'Somebody' }
  const sent = request({ products: [sized], input: { shipTo } })!
  assert.deepEqual(sent.shipTo, { country: 'GB', state: null, postcode: 'CB1 1AA', city: null, line1: null, line2: null, company: null })
  assert.equal(sent.companyName, null)
  const greek = request({ products: [sized], input: { shipTo: { country: 'EL', state: 'I', city: 'Athens', line1: '1 Road', line2: 'Flat 2', company: null } } })!
  assert.deepEqual(greek.shipTo, { country: 'GR', state: 'I', postcode: null, city: 'Athens', line1: '1 Road', line2: 'Flat 2', company: null })
  assert.equal(greek.companyName, null)
})

test('cart-coupon and price-change rules count in the free shipping subtotals', () => {
  const rule = (applyAs: 'price' | 'cart_coupon'): DiscountRule => ({
    id: '1', priority: 1, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, dateFrom: null, dateTo: null,
    applyAs, type: 'simple', adjustment: { type: 'percentage', value: '20' },
  })
  const run = (applyAs: 'price' | 'cart_coupon', ignoreDiscounts: boolean) =>
    offered({ price: '30.00', methods: [{ ...uk, ignoreDiscounts }], facts: { rules: { ok: true, rules: [rule(applyAs)] } } })
  // 30.00 is 36.00 including VAT; 20% off is 28.80. A price change counts in both figures, a cart coupon only after discounts.
  assert.deepEqual(run('price', true), [])
  assert.deepEqual(run('price', false), [])
  assert.deepEqual(run('cart_coupon', true), ['free_shipping:127'])
  assert.deepEqual(run('cart_coupon', false), [])
})

test('per_line rounds the tax of each line in the free shipping comparison', () => {
  // 8.331 x 1.2 = 9.9972 a line: three are 29.99 unrounded, 30.00 when each line's tax (1.6662 -> 1.67) is rounded first.
  const basket: Basket = { products: [product('A', '8.34'), product('B', '8.34'), product('C', '8.34')], methods: [uk] }
  const lines = (vatRounding: 'at_subtotal' | 'per_line') => {
    const { input, facts } = setup({ ...basket, facts: { vatRounding } })
    const state = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
    const priced = { ...state, lines: state.lines.map((l) => ({ ...l, unitPrice: '8.331', net: '8.331' })) }
    return applyShipping(priced, input, facts).shippingOptions.map((o) => o.id).filter((id) => id.startsWith('free'))
  }
  assert.deepEqual(lines('at_subtotal'), [])
  assert.deepEqual(lines('per_line'), ['free_shipping:127'])
})

test('step 4 reads country aliases', () => {
  assert.deepEqual(offered({ input: { shipTo: { country: 'UK' } } }), ['free_shipping:127'])
  assert.deepEqual(offered({ price: '100.00', methods: [{ ...uk, countries: ['GR'] }], input: { shipTo: { country: 'el' } } }), ['free_shipping:127'])
})

test('without an exchange rate step 4 offers no free option and builds no request', () => {
  const { input, facts } = setup({})
  const priced = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  const eur = { ...input, currency: 'EUR' }
  const state = applyShipping(priced, eur, facts)
  assert.deepEqual(state.reasons, ['no_exchange_rate', 'shipping_not_chosen'])
  assert.deepEqual(state.shippingOptions.map((o) => o.id), ['A', 'B'])
  assert.ok(state.trace.some((t) => t.step === 4 && t.code === 'free_shipping_no_rate'))
  assert.equal(buildShippingRequest({ ...priced, reasons: ['no_exchange_rate'] }, input, facts), null)
})

test('where a rule or coupon already rules a complete quote out, no provider is asked for shipping and none is missed', () => {
  const { input, facts } = setup({})
  const priced = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  for (const reason of ['unsupported_rule', 'unsupported_coupon'] as const) assert.equal(buildShippingRequest({ ...priced, reasons: [reason] }, input, facts), null, reason)
  const unasked = { ok: false as const, reason: 'not_requested' as const, code: 'not_requested' }
  for (const shipping of [unasked, undefined]) {
    const result = quote({ facts: { rules: { ok: false, unsupported: [{ ruleId: '7', why: 'filter' }] }, shipping }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['unsupported_rule'])
    assert.deepEqual(result.trace.filter((t) => t.step === 4), [{ step: 4, code: 'shipping_not_asked', detail: { why: 'quote_incomplete' } }])
  }
})

test('the duty step knows from the state, not from the trace, that no shipping price was asked for', () => {
  const { input, facts } = setup({})
  const abroad = { ...input, shipTo: { country: 'US', postcode: '10001' } }
  const delivered = { ddpCountries: ['US'], includeHandling: true, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
  const unasked = { ...facts, dutyConfig: delivered, rules: { ok: false as const, unsupported: [{ ruleId: '7', why: 'filter' as const }] }, shipping: undefined }
  const state = runSteps(abroad, unasked, applyTaxTreatment)
  assert.equal(state.shippingNotAsked, true)
  assert.equal(runSteps(abroad, facts, applyTaxTreatment).shippingNotAsked, false)
  const why = (from: typeof state) => applyDutyAndFees(from, abroad, unasked).trace.find((t) => t.code === 'duty_not_asked')?.detail
  assert.deepEqual(why({ ...state, trace: [] }), { why: 'quote_incomplete' })
  assert.deepEqual(why({ ...state, shippingNotAsked: false }), { why: 'shipping_not_chosen' })
})

test('an unknown country with every line refused gives both reasons', () => {
  const result = quote({ products: [product('A', '10.00', { sellable: false })], input: { shipTo: { country: 'ZZ' } } })
  assert.deepEqual(result.reasons, ['no_address', 'product_unavailable'])
})

for (const [name, value] of [['null', null], ['an object', { length: 1 }], ['text', 'A'], ['a list holding null', [null]]] as const) {
  test(`a shipping answer that is ${name} is unreadable, not an exception`, () => {
    const result = quote({ price: '10.00', facts: { shipping: { ok: true, value: value as unknown as ShippingOption[] } }, input: { shippingOptionId: 'A' } })
    assert.deepEqual(result.reasons, ['shipping_unavailable'])
    assert.deepEqual(traced(result), [['shipping_provider_unreadable', { why: 'unreadable' }]])
  })
}

// --- A free-shipping minimum that cannot be judged ---

const overVat: FreeShippingMethod = { ...uk, id: 'free_shipping:200', countries: ['NO'], requires: 'min_amount', minAmount: '450.00' }
// One unit is 200.00, NOK 3,200.00 at this rate: above the limit for a single item, so an export, which needs no Norwegian VAT rate of its own.
const norway = (basket: Basket) => quote({
  price: '200.00', quantities: [2], methods: [overVat], ...basket, input: { shipTo: { country: 'NO' }, shippingOptionId: 'A', ...basket.input },
  facts: { thresholdFx: { ok: true, currency: 'NOK', rate: '16' }, dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }, ...basket.facts },
})
const notJudged = (result: { trace: { code: string }[] }) => result.trace.filter((t) => t.code === 'free_shipping_minimum_not_judged').length

test('a free shipping minimum is not judged while the subtotal lacks a VAT rate', () => {
  // 2 x 200.00 = 400.00 without VAT; with a 25% rate it would be 500.00, over the 450.00 minimum. No NO rate is configured.
  const result = norway({})
  assert.deepEqual(result.reasons, ['tax_rate_missing'])
  assert.equal(notJudged(result), 1)
  assert.deepEqual(result.trace.filter((t) => t.code === 'free_shipping_minimum_not_judged'), [{ step: 4, code: 'free_shipping_minimum_not_judged', detail: {} }])
})

test('a missing rate has no effect where no minimum decides', () => {
  for (const over of [{ requires: 'coupon' as const, minAmount: null }, { requires: 'none' as const, minAmount: null }, { requires: 'either' as const }, { requires: 'both' as const }]) {
    const granting = over.requires === 'either'
    const result = norway({ methods: [{ ...overVat, ...over }], coupons: granting ? [freeShippingCoupon] : [] })
    assert.equal(notJudged(result), 0, over.requires)
    assert.ok(!result.reasons.includes('tax_rate_missing'), over.requires)
  }
  // With the rate the free option is offered and nothing is missing.
  const rated = norway({ facts: { taxRates: [vat('GB'), vat('NO')] } })
  assert.deepEqual([rated.reasons, notJudged(rated), rated.shippingOptions[0]!.id], [[], 0, 'free_shipping:200'])
})

test('shipping not asked for unknown product terms is traced under its own code, not as a provider failure', () => {
  const result = quote({ price: '10.00', facts: { shipping: { ok: false, reason: 'error', code: 'product_terms_unknown' } } })
  assert.deepEqual(result.reasons, ['shipping_unavailable'])
  assert.deepEqual(result.trace.filter((t) => t.step === 4), [{ step: 4, code: 'product_terms_unknown', detail: {} }])
})

test('a product not known to be virtual or not is named in the trace, once however many lines hold it', () => {
  const unknown = (id: string) => ({ ...product(id, '10.00'), virtual: null })
  for (const shipping of [undefined, { ok: false as const, reason: 'error' as const, code: 'product_terms_unknown' }]) {
    const result = quote({ products: [unknown('A'), product('B', '5.00'), unknown('C'), unknown('A')], facts: shipping ? { shipping } : {} })
    assert.deepEqual(result.trace.filter((t) => t.code === 'product_terms_unknown').map((t) => t.detail), [{ productId: 'A', sku: 'SKU-A' }, { productId: 'C', sku: 'SKU-C' }])
  }
})

test('the chosen option has no VAT rate before the VAT step: not known, not 0', () => {
  const { input, facts } = setup({ price: '10.00', input: { shippingOptionId: 'A' } })
  const state = [applyLines, applyShipping].reduce((current, step) => step(current, input, facts), emptyState())
  assert.deepEqual([state.shipping!.taxRate, state.shipping!.tax], [null, null])
})

// --- Options priced in another currency (a provider holds no exchange rate) ---

const priced = (currency: string | undefined, net = '3.95'): ShippingOption => ({ ...option('A', net), currency })
const eurFx = { ok: true as const, rate: '1.173', surchargePercent: '2', asOf: PRICED_AT }
const sold = { price: '10.00', input: { shippingOptionId: 'A' } }

for (const currency of ['EUR', 'USD']) {
  test(`a GBP cost of 3.95 is offered at '4.73' in ${currency}`, () => {
    const result = quote({ ...sold, input: { ...sold.input, currency }, facts: { fx: eurFx, shipping: { ok: true, value: [priced('GBP')] } } })
    assert.equal(result.shipping?.net, '4.73')
    assert.deepEqual(result.shippingOptions.filter((o) => o.source === 'provider'), [option('A', '4.73')]) // in the quote's currency, with no currency of its own
    assert.deepEqual(result.reasons, [])
  })
}

test('an option already in the currency of the quote is taken as it is', () => {
  for (const [currency, given] of [['GBP', 'GBP'], ['EUR', 'EUR'], ['EUR', undefined]] as const) {
    const result = quote({ ...sold, input: { ...sold.input, currency }, facts: { fx: eurFx, shipping: { ok: true, value: [priced(given)] } } })
    assert.deepEqual(result.shippingOptions.filter((o) => o.source === 'provider'), [option('A', '3.95')], `${currency} ${given}`)
  }
})

test('an option in the base currency without an exchange rate is no price', () => {
  // Priced lines, then no rate at the shipping step.
  const { input, facts } = setup({ ...sold, input: { ...sold.input, currency: 'EUR' }, facts: { fx: eurFx, shipping: { ok: true, value: [priced('GBP')] } } })
  const state = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  const result = applyShipping(state, input, { ...facts, fx: { ok: false } as never })
  assert.deepEqual(result.shippingOptions, [])
  assert.equal(result.shipping, null)
  assert.ok(result.reasons.includes('no_exchange_rate'))
  assert.equal(result.reasons.filter((r) => r === 'no_exchange_rate').length, 1)
  assert.ok(result.trace.some((t) => t.code === 'shipping_price_no_rate'))
})

test('an option in a third currency, or in a currency that cannot be read, makes the answer unreadable', () => {
  for (const given of ['USD', 'eur', '', 5 as never]) {
    const result = quote({ ...sold, input: { ...sold.input, currency: 'EUR' }, facts: { fx: eurFx, shipping: { ok: true, value: [priced(given)] } } })
    assert.deepEqual(result.shippingOptions.filter((o) => o.source === 'provider'), [], String(given))
    assert.ok(result.trace.some((t) => t.code === 'shipping_provider_unreadable'), String(given))
  }
})

test('provider and step together: the pounds Calcurates gives are offered in the currency of the quote', async () => {
  const provider = calcuratesShippingProvider({ useDailyBudget: false }, {
    timeoutMs: async () => 1000,
    rates: async () => ({ ok: true, data: { shippingOptions: {
      flatRates: [{ id: 1, name: 'Flat', success: true, rate: { cost: 3.95, currency: 'GBP' } }], freeShipping: [], tableRates: [], carriers: [], inStorePickups: [], rateShopping: [], mergedShippingOptions: [], cheapestMergedShippingOptions: [],
    } } }),
  })
  const basket = { ...sold, price: '10.00', products: [product('A', '10.00', { weightKg: '0.5', originCodes: ['3PL'] })], input: { shippingOptionId: 'calcurates:1', currency: 'EUR' } }
  const { input, facts } = setup({ ...basket, facts: { fx: eurFx } })
  const state = [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((s, step) => step(s, input, facts), emptyState())
  const answer = await provider.options(buildShippingRequest(state, input, facts)!)
  const result = computeQuote(input, { ...facts, shipping: answer })
  assert.equal(result.shipping?.net, '4.73')
  assert.equal(result.shipping?.courierKey, 'calcurates:1')
})

// --- Virtual products ---

const virtual = (id: string, over: Partial<ProductFact> = {}) => product(id, '10.00', { virtual: true, ...over })
const requestOf = (basket: Basket) => {
  const { input, facts } = setup(basket)
  return buildShippingRequest([applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((state, step) => step(state, input, facts), emptyState()), input, facts)
}

test('a virtual line is left out of the shipping request; a line not known to be virtual goes as before', () => {
  const sent = requestOf({ products: [virtual('G'), product('A', '27.46', { virtual: false }), product('B', '1.00', { virtual: null })] })
  assert.deepEqual(sent?.lines.map((line) => line.productId), ['A', 'B'])
})

test('a basket of virtual lines only is asked about nowhere', () => {
  assert.equal(requestOf({ products: [virtual('G'), virtual('H')] }), null)
})

for (const shippingOptionId of [null, 'A', 'free_shipping:127', 'calcurates:9']) {
  test(`a basket of virtual lines only needs no shipping, with the option ${String(shippingOptionId)} in the input`, () => {
    const result = quote({ products: [virtual('G')], input: { shippingOptionId }, facts: { shipping: { ok: false, reason: 'not_requested', code: 'not_requested' }, freeShipping: undefined } })
    assert.deepEqual(result.reasons, [])
    assert.equal(result.status, 'complete')
    assert.equal(result.shipping, null)
    assert.deepEqual(result.shippingOptions, [])
    assert.equal(result.totals.shippingNet, '0.00')
    assert.deepEqual([result.totals.taxTotal, result.status === 'complete' && result.totals.grandTotal], ['2.00', '12.00'])
    assert.deepEqual(result.trace.filter((entry) => entry.step === 4), [{ step: 4, code: 'shipping_not_needed', detail: {} }])
  })
}

test('with a line left out, the virtual lines that remain do not say that nothing has to be shipped', () => {
  const result = quote({ products: [virtual('G'), product('A', '27.46', { sellable: false })] })
  assert.ok(result.reasons.includes('shipping_not_chosen'))
  assert.ok(!result.trace.some((entry) => entry.code === 'shipping_not_needed'))
})

test('the duty provider is not asked about a basket with nothing to ship', () => {
  const { input, facts } = setup({ products: [virtual('G', { salesPriceBase: '200.00' })], input: { shipTo: { country: 'CH', postcode: '8001' } } })
  const known: QuoteFacts = { ...facts, dutyConfig: { ddpCountries: ['CH'], exportCountry: 'GB', includeHandling: false, transportMode: 'courier', preferentialRates: false } }
  assert.equal(buildDutyRequest(runSteps(input, known, applyTaxTreatment), input, known), null)
})

test('a shipping price refused for want of a weight names the lines without one', () => {
  const products = [product('A', '10.00', { weightKg: '0.5' }), product('B', '10.00'), product('C', '10.00', { weightKg: '0' }), product('V', '10.00', { virtual: true })]
  const result = quote({ products, facts: { shipping: { ok: false, reason: 'error', code: 'calcurates_weight_missing' } } })
  assert.deepEqual(result.trace.filter((t) => t.code === 'shipping_weight_missing').map((t) => t.detail), [{ productId: 'B', sku: 'SKU-B' }, { productId: 'C', sku: 'SKU-C' }])
})
