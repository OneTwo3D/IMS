import assert from 'node:assert/strict'
import test from 'node:test'

import type { DutyQuote, ShippingOption } from '../../../lib/domain/cart/providers/types'
import { computeQuote, emptyState, finishQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { applyTotals } from '../../../lib/domain/cart/quote/steps/totals'
import { applyVat } from '../../../lib/domain/cart/quote/steps/vat'
import type { CouponFact, ProductFact, QuoteFacts, QuoteInput, QuoteState } from '../../../lib/domain/cart/quote/types'
import type { DiscountRule } from '../../../lib/domain/cart/rules/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

const AT = '2026-12-01T10:00:00.000Z'

const base: QuoteInput = {
  lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'A', pricedAt: AT,
}

const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: `Item ${productId}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: ['847780'], countryOfOrigin: 'GB', weightKg: null, oversellAllowed: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCode: null, isBackorder: false, ...over,
})

const vat = (countryCode: string, rate = 0.2, over: Partial<TaxRateCandidate> = {}): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [], ...over,
})
const RATES = [vat('GB'), vat('GB', 0, { id: 'gb-zero', taxCategory: 'ZERO' }), vat('DE', 0.19), vat('ES', 0.21), vat('PT', 0.23), vat('FR')]

const option = (net: string, over: Partial<ShippingOption> = {}): ShippingOption => ({ id: 'A', label: 'A', courierKey: null, net, dutiesIncluded: false, source: 'provider', ...over })
const ships = (net: string) => ({ ok: true as const, value: [option(net)] })

const tenPercent: DiscountRule = {
  id: '1', priority: 10, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, applyAs: 'price', dateFrom: null, dateTo: null,
  type: 'simple', adjustment: { type: 'percentage', value: '10' },
}

const tenPercentCoupon: CouponFact = {
  index: 0, state: 'found', kind: 'percent', amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null,
}

type Basket = { products?: ProductFact[]; quantities?: number[]; country?: string; input?: Partial<QuoteInput>; facts?: Partial<QuoteFacts> }

function setup({ products = [product('A', '10.00')], quantities = [], country, input: over, facts: factsOver }: Basket) {
  const input: QuoteInput = {
    ...base, lines: products.map((p, i) => ({ productId: p.productId, quantity: quantities[i] ?? 1 })),
    ...(country === undefined ? {} : { shipTo: { country } }), ...over,
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules: [] }, coupons: [], taxRates: RATES, vatRounding: 'at_subtotal',
    thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' }, freeShipping: { ok: true, methods: [] }, shipping: ships('0.00'), ...factsOver,
  }
  return { input, facts }
}

function quote(basket: Basket) {
  const { input, facts } = setup(basket)
  return computeQuote(input, facts)
}
function complete(basket: Basket) {
  const result = quote(basket)
  assert.ok(result.status === 'complete', JSON.stringify(result.status === 'incomplete' && [result.reasons, result.trace]))
  return result
}
function incomplete(basket: Basket) {
  const result = quote(basket)
  assert.ok(result.status === 'incomplete')
  assert.equal('grandTotal' in result.totals, false)
  assert.equal('amountDue' in result, false)
  assert.equal('credit' in result, false)
  return result
}
const vatTrace = (result: { trace: { step: number; code: string; detail: unknown }[] }) => result.trace.filter((t) => t.step === 7).map((t) => [t.code, t.detail])

const PENNIES = ['A', 'B', 'C'].map((id) => product(id, '1.11'))
const BASKET = [product('A', '4.99'), product('B', '12.49')]

test('VAT is rounded at subtotal, not per line', () => {
  const once = complete({ products: PENNIES })
  assert.deepEqual([once.totals.taxTotal, once.totals.grandTotal], ['0.67', '4.00']) // 3.33 x 0.2 = 0.666
  assert.deepEqual(once.lines.map((l) => l.tax), ['0.2220', '0.2220', '0.2220'])
  const perLine = complete({ products: PENNIES, facts: { vatRounding: 'per_line' } })
  assert.deepEqual([perLine.totals.taxTotal, perLine.totals.grandTotal], ['0.66', '3.99']) // 3 x 0.22
  assert.deepEqual(perLine.lines.map((l) => l.tax), ['0.2200', '0.2200', '0.2200'])
  const unsaid = complete({ products: PENNIES, facts: { vatRounding: undefined } })
  assert.equal(unsaid.totals.taxTotal, '0.67', 'no rule given is once per order')
})

test('a rule price keeps its fractions to the grand total', () => {
  const result = complete({ products: [product('A', '4.99')], quantities: [3], facts: { rules: { ok: true, rules: [tenPercent] } } })
  assert.equal(result.totals.goodsNet, '13.47')
  assert.equal(result.totals.taxTotal, '2.69') // 13.473 x 0.2 = 2.6946
  assert.equal(result.totals.grandTotal, '16.17') // 16.1676, not 13.47 + 2.69
})

// Lines of 0.945 and 2.745 at 21%: the VAT is 0.19845 + 0.57645 = 0.7749 and the total 4.4649. From the 4-decimal texts it would be 0.775 and 4.465.
test('totals are summed from the unrounded tax, not from the 4-decimal texts', () => {
  const result = complete({
    products: [product('A', '1.05'), product('B', '3.05')], facts: { rules: { ok: true, rules: [tenPercent] }, taxRates: [vat('GB', 0.21)] },
  })
  assert.deepEqual(result.lines.map((l) => l.tax), ['0.1985', '0.5765'])
  assert.equal(result.totals.taxTotal, '0.77')
  assert.equal(result.totals.grandTotal, '4.46')
  assert.equal(result.totals.taxByRate[0]!.tax, '0.77')
})

test('the worked basket', () => {
  const result = complete({ products: BASKET, quantities: [3, 1], facts: { shipping: ships('3.95') } })
  assert.deepEqual(result.totals, {
    goodsSubtotal: '27.46', ruleDiscountTotal: '0.00', couponDiscountTotal: '0.00', goodsNet: '27.46', shippingNet: '3.95', feesNet: '0.00',
    taxByRate: [{ taxRateId: 'vat-GB', rate: '0.2', tax: '6.28' }], taxTotal: '6.28', grandTotal: '37.69',
  })
  assert.equal(result.amountDue, '37.69')
  assert.deepEqual(result.shipping, { optionId: 'A', label: 'A', courierKey: null, net: '3.95', taxRateId: 'vat-GB', taxRate: '0.2', tax: '0.7900' })
  assert.deepEqual(result.lines.map((l) => [l.taxRateId, l.taxRate, l.tax]), [['vat-GB', '0.2', '2.9940'], ['vat-GB', '0.2', '2.4980']])
})

test('the worked basket with a 10% coupon', () => {
  const result = complete({ products: BASKET, quantities: [3, 1], input: { codes: ['X'] }, facts: { shipping: ships('3.95'), coupons: [tenPercentCoupon] } })
  assert.equal(result.totals.goodsNet, '24.71')
  assert.equal(result.totals.taxTotal, '5.73') // (24.71 + 3.95) x 0.2 = 5.732
  assert.equal(result.totals.grandTotal, '34.39')
})

test('shipping takes the goods rate', () => {
  const result = complete({ products: [product('A', '10.00', { taxCategory: 'ZERO' })], facts: { shipping: ships('3.95') } })
  assert.equal(result.shipping!.tax, '0.0000')
  assert.equal(result.totals.taxTotal, '0.00')
  assert.equal(result.totals.grandTotal, '13.95')
  assert.deepEqual(result.totals.taxByRate, [{ taxRateId: 'gb-zero', rate: '0', tax: '0.00' }], '0% is a rate')
})

test('mixed rates are reported by rate', () => {
  const result = complete({ products: [product('A', '10.00'), product('B', '10.00', { taxCategory: 'ZERO' })] })
  assert.deepEqual(result.totals.taxByRate, [{ taxRateId: 'vat-GB', rate: '0.2', tax: '2.00' }, { taxRateId: 'gb-zero', rate: '0', tax: '0.00' }])
  assert.equal(result.totals.taxTotal, '2.00')
})

test('VAT removed means zero tax on every part', () => {
  const result = complete({
    country: 'DE', input: { customerType: 'business' }, facts: { shipping: ships('3.95'), businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'DE1' } } },
  })
  assert.equal(result.treatment!.vatRemoved, true)
  assert.deepEqual([result.totals.taxByRate, result.totals.taxTotal, result.totals.grandTotal], [[], '0.00', '13.95'])
  assert.deepEqual([...result.lines, result.shipping!].map((l) => [l.taxRateId, l.taxRate, l.tax]), [[null, '0', '0.0000'], [null, '0', '0.0000']])
})

const NO_FLAT_FEES = { dutyEnabled: false, uhfEnabled: false }
const AT_PAR = { ok: true as const, currency: 'EUR' as const, rate: '1' } // the fee amounts are EUR

test('IOSS charges the destination rate', () => {
  const result = complete({ products: [product('A', '100.00')], country: 'DE', facts: { euFeeConfig: NO_FLAT_FEES } })
  assert.equal(result.treatment!.scheme, 'eu_ioss')
  assert.equal(result.totals.taxTotal, '19.00')
  assert.equal(result.totals.grandTotal, '119.00')
})

test('a rate that only resolves by fallback is incomplete', () => {
  const result = incomplete({ facts: { taxRates: [vat('DE')], shipping: ships('3.95') } })
  assert.deepEqual(result.reasons, ['tax_rate_missing'])
  assert.deepEqual(vatTrace(result), [['vat_rate_missing', { for: 'line', productId: 'A' }], ['vat_rate_missing', { for: 'shipping' }]])
  assert.equal(result.totals.goodsNet, '10.00')
  assert.equal(result.totals.shippingNet, '3.95')
  assert.equal(result.totals.feesNet, '0.00')
  assert.equal('taxTotal' in result.totals, false)
  assert.equal('taxByRate' in result.totals, false)
})

test('a taxable fee is taxed at the destination standard rate; a non-taxable fee carries none', () => {
  const flat = complete({ products: [product('A', '100.00')], country: 'DE', facts: { euFeeConfig: {}, thresholdFx: AT_PAR } })
  assert.deepEqual(flat.fees.map((f) => [f.net, f.taxRateId, f.taxRate, f.tax]), [['3.00', 'vat-DE', '0.19', '0.5700'], ['2.00', 'vat-DE', '0.19', '0.3800']])
  assert.deepEqual([flat.totals.feesNet, flat.totals.taxTotal, flat.totals.grandTotal], ['5.00', '19.95', '124.95'])
  assert.deepEqual(flat.totals.taxByRate, [{ taxRateId: 'vat-DE', rate: '0.19', tax: '19.95' }])

  const answer: DutyQuote = { state: 'usable', duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }
  const exported = complete({
    country: 'US',
    facts: { duty: { ok: true, value: answer }, dutyConfig: { ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' } },
  })
  assert.deepEqual(exported.fees.map((f) => [f.net, f.taxable, f.taxRateId, f.tax]), [['10.00', false, null, '0.0000']])
  assert.deepEqual([exported.totals.feesNet, exported.totals.taxByRate, exported.totals.taxTotal, exported.totals.grandTotal], ['10.00', [], '0.00', '20.00'])
})

test('a taxable fee with no standard rate leaves the quote incomplete and the tax total out', () => {
  const result = incomplete({ products: [product('A', '100.00')], country: 'DE', facts: { euFeeConfig: {}, taxRates: [], thresholdFx: AT_PAR } })
  assert.deepEqual(result.reasons, ['tax_rate_missing'])
  assert.ok(vatTrace(result).some(([, detail]) => (detail as { for: string }).for === 'fee'))
  assert.equal(result.totals.feesNet, '5.00')
  assert.equal('taxTotal' in result.totals, false)
})

// --- Regions with their own VAT ---

const REGIONS: [string, string | null, string | null, string][] = [
  ['ES', 'GC', null, 'canary_islands'], ['ES', 'CN', null, 'canary_islands'], ['ES', 'es-cn', '28001', 'canary_islands'], ['ES', 'tf', null, 'canary_islands'], ['ES', 'ES-CE', null, 'ceuta'], ['ES', 'ML', null, 'melilla'],
  ['ES', null, '35001', 'canary_islands'], ['ES', null, ' 38 001', 'canary_islands'], ['ES', null, '51001', 'ceuta'], ['ES', null, '52001', 'melilla'],
  ['PT', 'PT-30', null, 'madeira'], ['PT', 'PT-20', null, 'azores'], ['PT', null, '9000-123', 'madeira'], ['PT', null, '9500', 'azores'], ['PT', null, '9999-999', 'azores'],
]

test('a region with VAT of its own is never charged the mainland rate', () => {
  for (const [country, state, postcode, region] of REGIONS) {
    const shipTo = { country, state, postcode }
    const result = incomplete({ input: { shipTo }, facts: { euFeeConfig: {}, shipping: ships('3.95') } })
    assert.deepEqual(result.reasons, ['tax_rate_missing'], `${country} ${state} ${postcode}`)
    assert.deepEqual(vatTrace(result)[0], ['special_vat_region', { country, region }])
    assert.deepEqual(result.lines.map((l) => l.taxRateId), [null])
    assert.deepEqual(result.fees.map((f) => f.taxRateId), [null, null], 'the duty step reads the same rates')
    assert.ok(!JSON.stringify(result.trace).includes('001'), 'no postcode in the trace')
  }
})

test('the mainland is charged its rate', () => {
  for (const [country, state, postcode] of [
    ['ES', 'M', '28001'], ['ES', 'Las Palmas', '28001'], ['ES', null, 'ES-28 001'], ['PT', null, '1000-001'], ['PT', 'PT-11', '8999'], ['PT', 'Madeira', '1000001'],
    ['FR', null, null], ['FR', null, '35000'], ['FR', 'GC', '97100'],
  ] as const) {
    const result = complete({ input: { shipTo: { country, state, postcode } }, facts: { euFeeConfig: {} } })
    assert.ok(result.lines[0]!.taxRateId, `${country} ${postcode}`)
  }
})

const NOT_JUDGED: [string, string | null, string | null][] = [
  ['ES', null, null], ['ES', null, '3501'], ['ES', null, '350011'], ['ES', 'Las Palmas', null], ['ES', 'M', null], ['ES', null, 'SW1A 35001'],
  ['PT', null, null], ['PT', 'Madeira', null], ['PT', null, '9'], ['PT', null, '90001'], ['PT', 'PT-11', null],
]

test('a Spanish or Portuguese address whose region cannot be told is not quoted with VAT', () => {
  for (const [country, state, postcode] of NOT_JUDGED) {
    const at = `${country} ${state} ${postcode}`
    const result = incomplete({ input: { shipTo: { country, state, postcode } }, facts: { euFeeConfig: {}, shipping: ships('3.95') } })
    assert.deepEqual(result.reasons, ['tax_rate_missing'], at)
    assert.deepEqual(vatTrace(result).filter(([code]) => code !== 'vat_rate_missing'), [['vat_region_not_judged', { country }]], at)
    assert.deepEqual([...result.lines, result.shipping!, ...result.fees].map((l) => l.taxRateId), [null, null, null, null], at)
    assert.equal('taxTotal' in result.totals, false, at)
    for (const text of [state, postcode]) if (text && text.length > 2) assert.ok(!JSON.stringify(result.trace).includes(text), `no address text: ${at}`)
  }
})

test('an accepted business needs no postcode', () => {
  for (const postcode of [null, '9']) {
    const result = complete({
      input: { customerType: 'business', shipTo: { country: 'PT', postcode } },
      facts: { businessId: { state: 'valid', identifier: { kind: 'eori', value: 'PT1' } } },
    })
    assert.equal(result.totals.taxTotal, '0.00')
  }
})

test('an accepted business pays no VAT in such a region either', () => {
  const result = complete({
    input: { customerType: 'business', shipTo: { country: 'ES', postcode: '35001' } },
    facts: { businessId: { state: 'valid', identifier: { kind: 'eori', value: 'ES1' } } },
  })
  assert.equal(result.totals.taxTotal, '0.00')
})

// --- Incomplete quotes ---

test('an incomplete quote from any earlier step has no grand total', () => {
  const result = incomplete({ facts: { shipping: { ok: false, reason: 'error', code: 'x' } } })
  assert.deepEqual(result.reasons, ['shipping_unavailable'])
  assert.equal(result.totals.goodsNet, '10.00')
  for (const key of ['shippingNet', 'taxByRate', 'taxTotal'] as const) assert.equal(key in result.totals, false, key)
})

test('with no treatment the tax step adds nothing of its own and leaves tax out', () => {
  const result = incomplete({ country: 'US', facts: { taxRates: [] } }) // no duty settings: no treatment
  assert.deepEqual(result.reasons, ['duty_unavailable'])
  assert.equal(result.treatment, null)
  assert.deepEqual(vatTrace(result), [])
  for (const key of ['feesNet', 'taxByRate', 'taxTotal'] as const) assert.equal(key in result.totals, false, key)
})

// Norway's scheme follows the value of the goods: VOEC up to 3000 NOK (VAT charged), an export above it (none).
const norway = (facts: Partial<QuoteFacts>): Basket => ({
  products: [product('A', '230.00')], country: 'NO', input: { codes: ['X'] },
  facts: {
    thresholdFx: { ok: true, currency: 'NOK', rate: '13.5' }, taxRates: [vat('NO', 0.25)],
    dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }, ...facts,
  },
})

test('where the goods value decides the scheme, a Norwegian export has no tax total while the goods are not wholly known', () => {
  for (const facts of [
    { coupons: [{ index: 0, state: 'unsupported' as const, why: 'other' as const }] },
    { coupons: [], rules: { ok: false as const, unsupported: [{ ruleId: '9', why: 'x' }] } },
  ]) {
    const result = incomplete(norway(facts))
    assert.equal(result.treatment!.scheme, 'export')
    for (const key of ['taxByRate', 'taxTotal'] as const) assert.equal(key in result.totals, false, key)
  }
  const judged = complete(norway({ coupons: [tenPercentCoupon] }))
  assert.deepEqual([judged.treatment!.scheme, judged.totals.taxTotal], ['voec', '51.75'])
})

test('an export without a threshold has no VAT whatever the goods are', () => {
  const result = incomplete({ ...norway({ coupons: [{ index: 0, state: 'unsupported', why: 'other' }] }), country: 'US' })
  assert.deepEqual([result.totals.taxByRate, result.totals.taxTotal], [[], '0.00'])
})

test('a basket with a line left out has no goods, fee or tax totals', () => {
  const result = incomplete({ products: [product('A', '10.00'), product('B', '10.00', { sellable: false })], facts: { shipping: ships('3.95') } })
  assert.deepEqual(result.reasons, ['product_unavailable'])
  assert.deepEqual(result.totals, { shippingNet: '3.95' })
})

test('with a coupon or a rule that cannot be judged, only the totals it cannot change are given', () => {
  for (const facts of [
    { coupons: [{ index: 0, state: 'unsupported' as const, why: 'other' as const }] },
    { rules: { ok: false as const, unsupported: [{ ruleId: '9', why: 'x' }] } },
  ]) {
    const result = incomplete({ input: { codes: ['X'] }, facts })
    assert.deepEqual(result.totals, { goodsSubtotal: '10.00', shippingNet: '0.00' })
  }
})

test('the fee total is left out while the fees are not known', () => {
  const unquoted = incomplete({ products: [product('A', '900.00')], country: 'DE', facts: { euFeeConfig: {}, duty: { ok: false, reason: 'error', code: 'x' } } })
  assert.equal(unquoted.totals.goodsNet, '900.00')
  for (const key of ['feesNet', 'taxTotal'] as const) assert.equal(key in unquoted.totals, false, key)
  const unchosen = incomplete({ products: [product('A', '900.00')], country: 'DE', input: { shippingOptionId: null }, facts: { euFeeConfig: {} } })
  assert.equal('feesNet' in unchosen.totals, false, 'no duty quote is asked without an option')
})

test('a grand total of 0.00 is complete', () => {
  const result = complete({ products: [product('A', '0.00')] })
  assert.deepEqual([result.totals.grandTotal, result.amountDue], ['0.00', '0.00'])
})

// --- Programming errors ---

test('a total below zero is thrown, never made 0', () => {
  const { input, facts } = setup({})
  const done = complete({})
  const state: QuoteState = {
    ...emptyState(), lines: [{ ...done.lines[0]!, net: '-10.00' }], shipping: done.shipping, treatment: done.treatment, feesComplete: true,
    totals: { goodsNet: '-10.00', shippingNet: '0.00' },
  }
  assert.throws(() => applyTotals(state, input, facts), /below zero/)
})

test('no reason and a missing total is thrown, naming what is missing', () => {
  assert.throws(() => finishQuote(base, emptyState()), /grandTotal.*amountDue.*treatment.*shipping/)
  const done = complete({})
  const state: QuoteState = { ...emptyState(), totals: done.totals, treatment: done.treatment, shipping: done.shipping }
  assert.throws(() => finishQuote(base, state), /without: amountDue$/)
})

test('the steps change neither the state nor the facts they were given', () => {
  const { input, facts } = setup({})
  const done = complete({})
  const state: QuoteState = { ...emptyState(), lines: done.lines, shipping: done.shipping, treatment: done.treatment, feesComplete: true }
  const before = JSON.stringify([state, input, facts])
  applyTotals(applyVat(state, input, facts), input, facts)
  assert.equal(JSON.stringify([state, input, facts]), before)
})
