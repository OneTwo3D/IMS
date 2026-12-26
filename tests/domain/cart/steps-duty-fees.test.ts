import assert from 'node:assert/strict'
import test from 'node:test'

import type { DutyQuote, ShippingOption } from '../../../lib/domain/cart/providers/types'
import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { shipmentVat } from '../../../lib/domain/cart/quote/shipment-vat'
import { applyDutyAndFees, buildDutyRequest } from '../../../lib/domain/cart/quote/steps/duty-fees'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import { applyCoupons } from '../../../lib/domain/cart/quote/steps/coupons'
import { applyShipping } from '../../../lib/domain/cart/quote/steps/shipping'
import { applyTaxTreatment } from '../../../lib/domain/cart/quote/steps/tax-treatment'
import type { DutyConfigFact, ProductFact, QuoteFacts, QuoteInput, QuoteState } from '../../../lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'
import { DEFAULT_EU_FEE_CONFIG } from '../../../lib/trade/eu-customs-fees'

const AT = '2026-12-01T10:00:00.000Z'

const base: QuoteInput = {
  lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'DE' }, billTo: null, currency: 'EUR', codes: [], shippingOptionId: 'A', pricedAt: AT,
}

const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: `Item ${productId}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: ['8477.80'], countryOfOrigin: 'CN', weightKg: null, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
})

const vat = (countryCode: string, rate = 0.21, over: Partial<TaxRateCandidate> = {}): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [], ...over,
})

const dutyConfig: DutyConfigFact = { ddpCountries: ['US', 'CH'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }
const answer = (over: Partial<DutyQuote> = {}): DutyQuote => ({
  state: 'usable', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'EUR', ...over,
})
const duty = (over: Partial<DutyQuote> = {}) => ({ ok: true as const, value: answer(over) })
const option = (over: Partial<ShippingOption> = {}): ShippingOption => ({ id: 'A', label: 'A', courierKey: null, net: '10.00', dutiesIncluded: false, source: 'provider', ...over })
/** The live shop's mode: its Dutify quote holds the Union handling fee. */
const SHOP = { uhfOverThreshold: 'dutify' as const }

type Basket = { products?: ProductFact[]; quantities?: number[]; country?: string; input?: Partial<QuoteInput>; facts?: Partial<QuoteFacts> }

function setup({ products = [product('A', '100.00')], quantities = [], country = 'DE', input: over, facts: factsOver }: Basket) {
  const input: QuoteInput = { ...base, lines: products.map((p, i) => ({ productId: p.productId, quantity: quantities[i] ?? 1 })), shipTo: { country }, ...over }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules: [] }, coupons: [], taxRates: [vat('DE'), vat('FR', 0.2), vat('GR', 0.24), vat('GB', 0.2), vat('NO', 0.25)],
    fx: { ok: true, rate: '1', surchargePercent: '0', asOf: AT }, thresholdFx: { ok: true, currency: 'EUR', rate: '1' }, freeShipping: { ok: true, methods: [] },
    shipping: { ok: true, value: [option()] }, euFeeConfig: {}, dutyConfig, ...factsOver,
  }
  return { input, facts }
}

function quote(basket: Basket) {
  const { input, facts } = setup(basket)
  const result = computeQuote(input, facts)
  return { ...result, reasons: result.status === 'incomplete' ? result.reasons : [] } // none for a complete quote
}

const fees = (basket: Basket) => {
  const result = quote(basket)
  assert.deepEqual(result.reasons, [])
  return result.fees
}
const codes = (result: { trace: { step: number; code: string }[] }) => result.trace.filter((t) => t.step === 6).map((t) => t.code)
const unavailable = (basket: Basket, traceCode: string, reason = 'duty_unavailable') => {
  const result = quote(basket)
  assert.deepEqual(result.reasons, [reason], JSON.stringify(basket.facts))
  assert.deepEqual(result.fees, [])
  assert.ok(codes(result).includes(traceCode), `${traceCode} in ${codes(result).join()}`)
}

const flat = (kind: 'duty_flat' | 'uhf', label: string, net: string, rate = '0.21', taxRateId: string | null = 'vat-DE') =>
  ({ kind, label, net, taxable: true, taxRateId, taxRate: taxRateId === null ? null : rate, tax: taxRateId === null ? null : (Number(net) * Number(rate)).toFixed(4), components: null }) // null: no rate to tax it with
const dutyFee = (net: string, components: { duty: string; tax: string; handling: string }) =>
  ({ kind: 'duty_fee', label: 'Import Duty', net, taxable: false, taxRateId: null, taxRate: '0', tax: '0.0000', components })

// --- No fees ---

test('domestic has no fees', () => {
  assert.deepEqual(fees({ country: 'GB', facts: { euFeeConfig: undefined, dutyConfig: undefined } }), [])
})

test('EU business has no fees', () => {
  const basket = { input: { customerType: 'business' as const }, facts: { businessId: { state: 'valid' as const, identifier: { kind: 'vat_number' as const, value: 'DE1' } }, euFeeConfig: undefined } }
  assert.deepEqual(fees(basket), [])
  assert.deepEqual(fees({ ...basket, products: [product('A', '900.00')] }), [])
})

test('duty that was not requested where none is due is no fault', () => {
  assert.deepEqual(fees({ country: 'GB', facts: { duty: { ok: false, reason: 'not_requested', code: 'not_requested' } } }), [])
  // Norway under the limit (VOEC) and an export without duty paid have none either.
  const nok = { thresholdFx: { ok: true as const, currency: 'NOK' as const, rate: '10' } }
  assert.deepEqual(fees({ country: 'NO', facts: { ...nok, euFeeConfig: undefined } }), [])
  assert.deepEqual(fees({ country: 'CA', facts: { euFeeConfig: undefined } }), [])
})

// --- Flat fees up to 150 EUR ---

const TWO_CODES = [product('A', '20.00'), product('B', '10.00', { hsCodes: ['3916.90'] })]

test('IOSS basket with two HS codes', () => {
  const result = quote({ products: TWO_CODES, facts: { euFeeConfig: SHOP } })
  assert.deepEqual(result.reasons, [])
  assert.equal(result.treatment!.scheme, 'eu_ioss')
  assert.deepEqual(result.fees, [flat('duty_flat', 'EU Import Duty', '6.00'), flat('uhf', 'EU Customs Fee', '4.00')])
})

test('fees are converted from EUR at the threshold rate', () => {
  const result = fees({ products: TWO_CODES, input: { currency: 'GBP' }, facts: { thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' } } })
  assert.deepEqual(result.map((f) => f.net), ['5.13', '3.42']) // 6 / 1.17 = 5.128, 4 / 1.17 = 3.419: the total rounded once
})

test('before the handling fee takes effect there is the duty alone', () => {
  assert.deepEqual(fees({ input: { pricedAt: '2026-10-31T23:00:00.000Z' } }).map((f) => [f.kind, f.net]), [['duty_flat', '3.00']])
})

test('flat fees do not depend on shipping, chosen or not, duties included or not', () => {
  const unchosen = quote({ input: { shippingOptionId: null } })
  assert.deepEqual(unchosen.reasons, ['shipping_not_chosen'])
  assert.deepEqual(unchosen.fees.map((f) => f.net), ['3.00', '2.00'])
  const included = fees({ facts: { shipping: { ok: true, value: [option({ dutiesIncluded: true })] } } })
  assert.deepEqual(included.map((f) => f.net), ['3.00', '2.00'])
})

test('an EU destination without the fee settings is incomplete, never the module default', () => {
  unavailable({ facts: { euFeeConfig: undefined } }, 'fee_settings_not_gathered')
  unavailable({ products: [product('A', '900.00')], facts: { euFeeConfig: undefined, duty: duty() } }, 'fee_settings_not_gathered')
  unavailable({ country: 'MC', facts: { euFeeConfig: undefined } }, 'fee_settings_not_gathered')
})

test('a missing standard rate for a taxable fee is tax_rate_missing', () => {
  const result = quote({ facts: { taxRates: [] } })
  assert.deepEqual(result.reasons, ['tax_rate_missing'])
  assert.deepEqual(result.fees, [flat('duty_flat', 'EU Import Duty', '3.00', '0', null), flat('uhf', 'EU Customs Fee', '2.00', '0', null)])
  assert.ok(codes(result).includes('vat_rate_missing'))
})

test('Monaco has the fees of France, at the French rate, whoever buys', () => {
  for (const customerType of ['private', 'business'] as const) {
    const result = fees({ country: 'MC', input: { customerType } })
    assert.deepEqual(result, [flat('duty_flat', 'EU Import Duty', '3.00', '0.2', 'vat-FR'), flat('uhf', 'EU Customs Fee', '2.00', '0.2', 'vat-FR')])
  }
  assert.deepEqual(fees({ country: 'el' }).map((f) => f.taxRateId), ['vat-GR', 'vat-GR'])
})

// --- Above 150 EUR ---

// 198.86 of goods and 10.00 of shipping: VAT at 21% is 43.8606.
const BIG = [product('A', '198.86')]
const over = (quoteOver: Partial<DutyQuote> = {}, facts: Partial<QuoteFacts> = {}, basket: Basket = {}): Basket =>
  ({ products: BIG, ...basket, facts: { euFeeConfig: SHOP, duty: duty({ duty: '3.86', salesTax: '43.86', ...quoteOver }), ...facts } })

test('over the threshold with a usable duty quote: one duty fee, the missing handling fee covered', () => {
  const result = quote(over())
  assert.deepEqual(result.reasons, [])
  assert.equal(result.treatment!.scheme, 'eu_ddp')
  // 3.86 + the fee grossed by 21% (2.42); the store VAT covers the import VAT.
  assert.deepEqual(result.fees, [dutyFee('6.28', { duty: '3.86', handling: '2.00', tax: '0.42' })])
})

test('dutify mode keeps the fee of the quote and adds VAT outside the store VAT credit, once', () => {
  assert.deepEqual(fees(over({ additional: '2.00', unionHandling: '2.00' })), [dutyFee('6.28', { duty: '3.86', handling: '2.00', tax: '0.42' })])
  // A part of the additional charges that is not the fee stays duty.
  assert.deepEqual(fees(over({ additional: '7.00', unionHandling: '1.50' })), [dutyFee('11.18', { duty: '9.36', handling: '1.50', tax: '0.32' })])
  // A fee above the additional charges is never more than them.
  assert.deepEqual(fees(over({ additional: '1.00', unionHandling: '2.00' })), [dutyFee('5.07', { duty: '3.86', handling: '1.00', tax: '0.21' })])
})

test('wclc mode replaces the fee of the quote with ours, once', () => {
  const expected = [dutyFee('6.28', { duty: '3.86', handling: '2.00', tax: '0.42' })]
  for (const euFeeConfig of [{}, { uhfOverThreshold: 'wclc' as const }]) {
    assert.deepEqual(fees(over({ additional: '1.50', unionHandling: '1.50' }, { euFeeConfig })), expected)
    assert.deepEqual(fees(over({}, { euFeeConfig })), expected)
  }
})

test('where our fee is not owed the fee of the quote is kept, in wclc mode too', () => {
  const result = fees(over({ additional: '2.00', unionHandling: '2.00' }, { euFeeConfig: { uhfEnabled: false } }))
  assert.deepEqual(result, [dutyFee('6.28', { duty: '3.86', handling: '2.00', tax: '0.42' })])
  assert.deepEqual(fees(over({}, { euFeeConfig: { uhfEnabled: false } })), [dutyFee('3.86', { duty: '3.86', handling: '0.00', tax: '0.00' })])
})

test('additional charges that are not itemised get nothing of ours', () => {
  for (const euFeeConfig of [{}, SHOP]) {
    const result = quote(over({ additional: '5.00', unionHandling: null }, { euFeeConfig }))
    assert.deepEqual(result.reasons, [])
    assert.deepEqual(result.fees, [dutyFee('8.86', { duty: '8.86', handling: '0.00', tax: '0.00' })])
    assert.ok(codes(result).includes('union_fee_unidentified'))
  }
  // Not known with no additional charges is not ambiguous: the fee is covered.
  assert.deepEqual(fees(over({ unionHandling: null })).map((f) => f.net), ['6.28'])
})

test('a quote that priced nothing still owes the handling fee, on a line of its own', () => {
  const nothing = over({ state: 'none', duty: '0.00', salesTax: '0.00' })
  assert.deepEqual(fees(nothing), [dutyFee('2.42', { duty: '0.00', handling: '2.00', tax: '0.42' })])
})

test('import VAT beyond the store VAT is charged, never netted off the duty', () => {
  // 50.00 - 43.8606 = 6.1394; 3.86 + 6.1394 + 2.42 = 12.4194
  assert.deepEqual(fees(over({ salesTax: '50.00' })), [dutyFee('12.42', { duty: '3.86', handling: '2.00', tax: '6.56' })])
  assert.deepEqual(fees(over({ salesTax: '10.00' })).map((f) => f.net), ['6.28'])
})

test('the store VAT follows the rounding rule of the quote', () => {
  const products = [product('A', '100.02'), product('B', '100.02'), product('C', '100.02')]
  const net = (vatRounding: 'at_subtotal' | 'per_line') => fees(over({ salesTax: '70.00' }, { vatRounding }, { products }))[0]!.net
  assert.equal(net('at_subtotal'), '11.17') // store VAT 65.1126
  assert.equal(net('per_line'), '11.18') // store VAT 65.10
})

test('excise counts as duty, and the handling of the quote only where included', () => {
  const parts = { excise: '1.00', handling: '4.00' }
  assert.deepEqual(fees(over(parts)), [dutyFee('11.28', { duty: '8.86', handling: '2.00', tax: '0.42' })])
  assert.deepEqual(fees(over(parts, { dutyConfig: { ...dutyConfig, includeHandling: false } })), [dutyFee('7.28', { duty: '4.86', handling: '2.00', tax: '0.42' })])
})

test('the fee of the module is converted like the flat fees', () => {
  // 200.00 GBP is 234.00 EUR. 2.42 EUR / 1.17 = 2.07, 2.00 / 1.17 = 1.71.
  const result = fees({
    products: [product('A', '200.00')], input: { currency: 'GBP' },
    facts: { euFeeConfig: SHOP, thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' }, duty: duty({ duty: '3.00', currency: 'GBP' }) },
  })
  assert.deepEqual(result, [dutyFee('5.07', { duty: '3.00', handling: '1.71', tax: '0.36' })])
})

test('a duty fee line that is taxable gets the fee net, at the standard rate', () => {
  const result = fees(over({}, { euFeeConfig: { dutyFeeLineTaxable: true } }))
  assert.deepEqual(result, [{ ...dutyFee('5.86', { duty: '3.86', handling: '2.00', tax: '0.00' }), taxable: true, taxRateId: 'vat-DE', taxRate: '0.21', tax: '1.2306' }])
})

test('a missing rate where VAT is due gives no duty fee', () => {
  unavailable(over({}, { taxRates: [] }), 'vat_rate_missing', 'tax_rate_missing')
  // The goods have their rate, the standard rate for the handling fee is missing.
  const reduced = [product('A', '198.86', { taxCategory: 'REDUCED' })]
  unavailable(over({}, { taxRates: [vat('DE', 0.07, { id: 'vat-DE-reduced', taxCategory: 'REDUCED' })] }, { products: reduced }), 'vat_rate_missing', 'tax_rate_missing')
})

// --- Exports ---

const us = (quoteOver: Partial<DutyQuote> = {}, facts: Partial<QuoteFacts> = {}, basket: Basket = {}): Basket =>
  ({ country: 'US', ...basket, facts: { duty: duty(quoteOver), euFeeConfig: undefined, taxRates: [], ...facts } })

test('US with a usable quote', () => {
  assert.deepEqual(fees(us({ additional: '75.51' })), [dutyFee('75.51', { duty: '75.51', handling: '0.00', tax: '0.00' })])
})

test('a destination outside the EU never gets a Union fee', () => {
  for (const country of ['US', 'CH']) {
    for (const unionHandling of ['0.00', null, '2.00']) {
      for (const euFeeConfig of [undefined, {}, SHOP]) {
        const basket = us({ additional: '75.51', unionHandling }, { euFeeConfig }, { country })
        assert.deepEqual(fees(basket), [dutyFee('75.51', { duty: '75.51', handling: '0.00', tax: '0.00' })])
      }
    }
  }
  assert.deepEqual(fees(us({ state: 'none' })), [])
})

test('an all-zero duty quote is an answer', () => {
  const result = quote(us({ state: 'none' }))
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.fees, [])
})

test('a fee of a penny or less is not a line', () => {
  assert.deepEqual(fees(us({ duty: '0.01' })), [])
  assert.deepEqual(fees(us({ duty: '0.02' })).map((f) => f.net), ['0.02'])
})

// --- Failures ---

test('a duty provider failure is incomplete, never an estimate', () => {
  for (const reason of ['timeout', 'error', 'unconfigured'] as const) {
    unavailable(us({}, { duty: { ok: false, reason, code: 'dutify_500' } }), 'provider_failed')
    unavailable(over({}, { duty: { ok: false, reason, code: 'dutify_500' } }), 'provider_failed')
  }
  // Nothing was asked: no failure of the provider, but still no answer.
  unavailable(us({}, { duty: { ok: false, reason: 'not_requested', code: 'not_requested' } }), 'duty_not_gathered')
  const result = quote(us({}, { duty: { ok: false, reason: 'error', code: 'Ann at 1 Road' } }))
  assert.deepEqual(result.trace.filter((t) => t.step === 6).map((t) => t.detail), [{ provider: 'duty', reason: 'error', code: 'other' }])
  unavailable(us({}, { duty: undefined }), 'duty_not_gathered')
})

test('a duty answer that cannot be trusted is a failure', () => {
  const bad: Partial<DutyQuote>[] = [
    { duty: '-1.00' }, { salesTax: '' }, { additional: 'abc' }, { excise: '1e3' }, { handling: undefined as unknown as string }, { unionHandling: '-2.00' },
    { unionHandling: undefined as unknown as null }, { currency: 'USD' }, { state: 'other' as unknown as 'none' }, { state: 'none', duty: '1.00' },
  ]
  for (const quoteOver of bad) unavailable(us(quoteOver), 'duty_answer_unreadable')
})

test('duty settings that were not gathered leave the request unmade', () => {
  unavailable(over({}, { dutyConfig: undefined }), 'duty_settings_not_gathered')
})

test('a fee regime that does not fit the treatment is incomplete', () => {
  unavailable({ facts: { euFeeConfig: { thresholdEur: '50' } } }, 'duty_regime_unpriced')
  unavailable(over({}, { euFeeConfig: { thresholdEur: '1000' } }), 'duty_regime_unpriced')
})

// For Norway `convertedValue` is one unit's value, not a consignment's: only the EU rule may read it.
test('an export with duty paid never reads the converted value', () => {
  const nok = { thresholdFx: { ok: true as const, currency: 'NOK' as const, rate: '1000' } }
  const basket = setup({ country: 'NO', facts: { ...nok, dutyConfig: { ddpCountries: ['NO'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
    duty: { ok: true, value: { state: 'usable', duty: '5.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'EUR' } } } })
  const { state } = priced({ country: 'NO', facts: basket.facts })
  assert.deepEqual([state.treatment!.scheme, state.treatment!.deliveryTerms], ['export', 'DDP'])
  const without = applyDutyAndFees({ ...state, treatment: { ...state.treatment!, convertedValue: null } }, basket.input, basket.facts)
  assert.deepEqual(without, { ...applyDutyAndFees(state, basket.input, basket.facts), treatment: without.treatment })
  assert.deepEqual([without.fees.map((f) => f.kind), without.reasons], [["duty_fee"], []], JSON.stringify(without.trace))
})

test('unpriced is incomplete', () => {
  const { input, facts } = setup({})
  const state: QuoteState = { ...priced({}).state }
  const unknown = { ...state, treatment: { ...state.treatment!, convertedValue: null } } // the module cannot place a consignment with no value
  const result = applyDutyAndFees(unknown, input, facts)
  assert.deepEqual([result.reasons, result.fees], [['duty_unavailable'], []])
  assert.ok(codes(result).includes('duty_regime_unpriced'))
  const unreadable = applyDutyAndFees(state, { ...input, pricedAt: 'soon' }, facts)
  assert.deepEqual([unreadable.reasons, unreadable.fees], [['duty_unavailable'], []])
})

test('without a chosen option there is no request, no duty fee and no reason of its own', () => {
  const result = quote(us({ duty: '5.00' }, {}, { input: { shippingOptionId: null } }))
  assert.deepEqual(result.reasons, ['shipping_not_chosen'])
  assert.deepEqual(result.fees, [])
  assert.deepEqual(codes(result), ['duty_not_asked'])
})

test('shipping that already includes duties stands the duty fee down', () => {
  const shipping = { ok: true as const, value: [option({ dutiesIncluded: true })] }
  for (const euFeeConfig of [{}, SHOP]) {
    // The Union handling fee is not duty: it is still owed, alone and grossed. Nothing of the duty quote is added.
    const eu = quote(over({ duty: '30.00' }, { shipping, euFeeConfig }))
    assert.deepEqual(eu.reasons, [])
    assert.deepEqual(eu.fees, [dutyFee('2.42', { duty: '0.00', handling: '2.00', tax: '0.42' })])
    assert.ok(codes(eu).includes('duty_included_in_shipping'))
  }
  assert.deepEqual(fees(over({}, { shipping, duty: undefined, dutyConfig: undefined })).map((f) => f.net), ['2.42'])
  const exported = quote(us({ duty: '30.00' }, { shipping }))
  assert.deepEqual([exported.reasons, exported.fees, codes(exported)], [[], [], ['duty_included_in_shipping']])
})

// --- The request ---

function priced(basket: Basket) {
  const { input, facts } = setup(basket)
  const state = [applyLines, applyCoupons, applyShipping, applyTaxTreatment].reduce((s, step) => step(s, input, facts), emptyState())
  return { state, input, facts }
}
const request = (basket: Basket) => {
  const { state, input, facts } = priced(basket)
  return buildDutyRequest(state, input, facts)
}

test('the duty request carries what the shop sends', () => {
  const products = [
    product('A', '100.00', { hsCodes: ['n/a', '8477.80.9990', '3916.90'], weightKg: '1.25' }),
    product('B', '33.33', { hsCodes: [], countryOfOrigin: 'China', weightKg: null }),
  ]
  assert.deepEqual(request({ products, quantities: [2], input: { shipTo: { country: 'us', state: ' ny ' }, currency: 'USD' } }), {
    exportCountry: 'GB', importCountry: 'US', importState: 'NY', currency: 'USD', shippingNet: '10.00', importType: 'private', transportMode: 'courier', preferentialRates: false,
    lines: [
      { key: 'A', title: 'Item A', unitPrice: '100.00', quantity: 2, hsCode: '847780', hsCountry: null, originCountry: 'CN', weightKg: '2.5' },
      { key: 'B', title: 'Item B', unitPrice: '33.33', quantity: 1, hsCode: null, hsCountry: null, originCountry: null, weightKg: null },
    ],
  })
})

test('the unit price is the line net over the quantity, to 4 decimals', () => {
  const { state, input, facts } = priced({ country: 'US', quantities: [3] })
  const sent = buildDutyRequest({ ...state, lines: [{ ...state.lines[0]!, net: '100.00' }] }, input, facts)!
  assert.equal(sent.lines[0]!.unitPrice, '33.3333')
})

test('which quotes need a duty request', () => {
  assert.equal(request({ country: 'GB' }), null)
  assert.equal(request({}), null, 'eu_ioss')
  assert.equal(request({ country: 'CA', facts: { dutyConfig: { ...dutyConfig, ddpCountries: [] } } }), null, 'export DDU')
  assert.equal(request({ country: 'NO', facts: { thresholdFx: { ok: true, currency: 'NOK', rate: '10' } } }), null, 'voec')
  assert.equal(request({ products: BIG, input: { customerType: 'business' }, facts: { businessId: { state: 'valid', identifier: { kind: 'eori', value: 'DE1' } } } }), null)
  assert.equal(request({ country: 'ZZ' }), null)
  assert.equal(request({ country: 'US', products: [] }), null)
  assert.equal(request({ country: 'US', products: [product('A', '1.00'), product('B', '1.00', { sellable: false })] }), null, 'a part of the basket')
  assert.equal(request({ country: 'US', input: { shippingOptionId: null } }), null)
  assert.equal(request({ country: 'US', facts: { shipping: { ok: true, value: [option({ dutiesIncluded: true })] } } }), null)
  assert.equal(request({ country: 'US', facts: { dutyConfig: undefined } }), null)
  assert.equal(request({ products: BIG })!.importCountry, 'DE')
  assert.equal(request({ products: BIG, input: { customerType: 'business' } })!.importType, 'private')
  assert.equal(request({ products: BIG, country: 'MC' })!.importCountry, 'FR')
  assert.equal(request({ products: BIG, country: 'EL' })!.importCountry, 'GR')
  assert.equal(request({ country: 'US', input: { customerType: 'business' } })!.importType, 'commercial')
  assert.equal(request({ country: 'CH' })!.importCountry, 'CH', 'asked at any value')
})

test('the step changes neither the state nor the facts it was given', () => {
  const { state, input, facts } = priced(over())
  const before = JSON.stringify([state, input, facts])
  assert.equal(applyDutyAndFees(state, input, facts).fees.length, 1)
  assert.equal(JSON.stringify([state, input, facts]), before)
})

// --- VAT of the shipment, shared with the VAT step ---

const REDUCED = product('B', '10.00', { taxCategory: 'REDUCED' })
const ZERO = product('C', '10.00', { taxCategory: 'ZERO' })
const rates = [vat('DE'), vat('DE', 0.07, { id: 'reduced', taxCategory: 'REDUCED' }), vat('DE', 0, { id: 'zero', taxCategory: 'ZERO' })]

function shipment(products: ProductFact[], facts: Partial<QuoteFacts> = {}, basket: Basket = {}) {
  const { state, input, facts: all } = priced({ products, ...basket, facts: { taxRates: rates, ...facts } })
  const result = shipmentVat(state, input, all)
  const text = (part: { taxRateId: string | null; taxRate: string; tax: { toFixed(): string } } | null) => part && [part.taxRateId, part.taxRate, part.tax.toFixed()]
  return { lines: result.lines.map(text), shipping: text(result.shipping), standard: result.standard }
}

test('VAT per line and for shipping: the standard rate where any line has it, else the highest', () => {
  const standard = { taxRateId: 'vat-DE', taxRate: '0.21' }
  assert.deepEqual(shipment([REDUCED, product('A', '10.00')]), {
    lines: [['reduced', '0.07', '0.7'], ['vat-DE', '0.21', '2.1']], shipping: ['vat-DE', '0.21', '2.1'], standard,
  })
  assert.deepEqual(shipment([ZERO, REDUCED]).shipping, ['reduced', '0.07', '0.7'])
})

test('no VAT where it is removed or the goods are exported', () => {
  const zero = [null, '0', '0']
  for (const result of [
    shipment([REDUCED], {}, { country: 'US' }),
    shipment([REDUCED], { businessId: { state: 'valid', identifier: { kind: 'eori', value: 'DE1' } } }, { input: { customerType: 'business' } }),
  ]) {
    assert.deepEqual(result, { lines: [zero], shipping: zero, standard: { taxRateId: null, taxRate: '0' } })
  }
})

test('a missing rate is said, not guessed', () => {
  assert.deepEqual(shipment([REDUCED], { taxRates: [vat('DE')] }), { lines: [null], shipping: null, standard: { taxRateId: 'vat-DE', taxRate: '0.21' } })
  assert.deepEqual(shipment([product('A', '10.00')], { taxRates: [] }), { lines: [null], shipping: null, standard: null })
})

// --- Settings that cannot be used ---

const unusable = (basket: Basket, key: string, code = 'fee_setting_unusable') => {
  const result = quote(basket)
  assert.deepEqual([result.reasons, result.fees], [['duty_unavailable'], []])
  assert.deepEqual(result.trace.filter((t) => t.step === 6).map((t) => [t.code, t.detail]), [[code, { key }]])
}
const settings = (value: unknown) => ({ euFeeConfig: value as QuoteFacts['euFeeConfig'] })

const BAD_SETTINGS: [string, string, unknown][] = [
  ['an invalid date', 'uhfEffective', new Date('garbage')],
  ['uhfEnabled undefined', 'uhfEnabled', undefined],
  ['uhfPerUnit undefined', 'uhfPerUnit', undefined],
  ['uhfPerUnit empty', 'uhfPerUnit', ''],
  ['dutyEnabled undefined', 'dutyEnabled', undefined],
  ['a negative amount', 'dutyPerUnit', '-3'],
  ['a date as text', 'uhfEffective', '2026-11-01T00:00:00.000Z'],
  ['an amount that is no number', 'uhfPerUnit', 'abc'],
  ['a mode that is not known', 'uhfOverThreshold', 'auto'],
  ['a switch as text', 'dutyFeeLineTaxable', 'no'],
  ['null', 'thresholdEur', null],
  ['digits that are no whole number', 'hsDigits', Number.NaN],
]
for (const [name, key, value] of BAD_SETTINGS) {
  test(`a fee setting that cannot be used (${name}) leaves the quote incomplete`, () => {
    unusable({ facts: settings({ [key]: value }) }, key)
  })
}

test('the fees the unusable settings must not drop', () => {
  assert.deepEqual(fees({}).map((f) => f.net), ['3.00', '2.00'])
  assert.deepEqual(fees({ facts: settings({ ...DEFAULT_EU_FEE_CONFIG }) }).map((f) => f.net), ['3.00', '2.00'])
})

// Every key the module has: one added to it is tried here too.
for (const key of Object.keys(DEFAULT_EU_FEE_CONFIG)) {
  test(`${key} present and undefined is unusable`, () => unusable({ facts: settings({ [key]: undefined }) }, key))
}

test('fee settings that are not an object are unusable', () => {
  for (const value of ['dutify', 7, []]) unusable({ facts: settings(value) }, 'euFeeConfig')
})

const OVER = [product('A', '900.00')]
const quoted = (facts: Partial<QuoteFacts> = {}): Basket => ({ products: OVER, facts: { duty: duty({ duty: '10.00' }), ...facts } })

test('over 150 EUR the fee is 12.42', () => assert.deepEqual(fees(quoted()).map((f) => f.net), ['12.42']))
for (const [name, key, value] of BAD_SETTINGS.slice(0, 2)) {
  test(`over 150 EUR, ${name} does not drop the handling fee`, () => unusable(quoted(settings({ [key]: value })), key))
}

test('quoted handling is included: 20.42', () => {
  assert.deepEqual(fees(quoted({ duty: duty({ duty: '10.00', handling: '8.00' }) })).map((f) => f.net), ['20.42'])
})

test('includeHandling that is no boolean leaves the quote incomplete', () => {
  for (const includeHandling of [undefined, null, 'yes']) {
    const bad = { ...dutyConfig, includeHandling: includeHandling as unknown as boolean }
    unusable(quoted({ duty: duty({ duty: '10.00', handling: '8.00' }), dutyConfig: bad }), 'includeHandling', 'duty_setting_unusable')
  }
})

// --- Provider amounts beyond the penny ---

const tooFine: [string, Partial<DutyQuote>, QuoteFacts['euFeeConfig']][] = [
  ['a fee of 1.714', { duty: '3.334', additional: '1.714', unionHandling: '1.714' }, {}],
  ['a fee of 0.004', { duty: '10.00', additional: '0.004', unionHandling: '0.004' }, SHOP],
  ['a negative tax component', { duty: '3.335', additional: '1.715', unionHandling: '1.715' }, { dutyFeeLineTaxable: true, uhfOverThreshold: 'dutify' }],
]
for (const [name, parts, euFeeConfig] of tooFine) {
  test(`more than 2 decimals is unreadable: ${name}`, () => unavailable(over(parts, { euFeeConfig }), 'duty_answer_unreadable'))
}

for (const [name, value] of [['null', null], ['text', 'ok'], ['a number', 0], ['a list', []]] as const) {
  test(`a duty answer that is ${name} is unreadable, not an exception`, () => {
    unavailable(us({}, { duty: { ok: true, value: value as unknown as DutyQuote } }), 'duty_answer_unreadable')
  })
}

// --- What the trace says about a Duty Fee ---

const detailOf = (basket: Basket, code: string) => quote(basket).trace.filter((t) => t.step === 6 && t.code === code).map((t) => t.detail)

test('a charged Duty Fee says the VAT credit used and what became of the handling fee', () => {
  const charged = (basket: Basket) => detailOf(basket, 'duty_fee_charged')
  assert.deepEqual(charged(over()), [{ vatCredit: '43.86', handling: 'added' }]) // the store VAT is 43.8606, the quote's 43.86
  assert.deepEqual(charged(over({ salesTax: '50.00' })), [{ vatCredit: '43.86', handling: 'added' }])
  assert.deepEqual(charged(over({ salesTax: '10.00' })), [{ vatCredit: '10.00', handling: 'added' }])
  assert.deepEqual(charged(over({ additional: '2.00', unionHandling: '2.00' })), [{ vatCredit: '43.86', handling: 'kept' }])
  assert.deepEqual(charged(over({ additional: '1.50', unionHandling: '1.50' }, { euFeeConfig: {} })), [{ vatCredit: '43.86', handling: 'replaced' }])
  assert.deepEqual(charged(over({}, { euFeeConfig: { uhfEnabled: false } })), [{ vatCredit: '43.86', handling: 'none' }])
  assert.deepEqual(charged(us({ additional: '75.51' })), [{ vatCredit: '0.00', handling: 'none' }])
  const shipping = { ok: true as const, value: [option({ dutiesIncluded: true })] }
  assert.deepEqual(charged(over({}, { shipping })), [{ vatCredit: '0.00', handling: 'added' }])
})

test('a Duty Fee of a penny or less, and a quote that priced nothing, are in the trace', () => {
  assert.deepEqual(codes(quote(us({ duty: '0.01' }))), ['duty_fee_not_charged'])
  assert.deepEqual(codes(quote(us({ state: 'none' }))), ['duty_quote_priced_nothing', 'duty_fee_not_charged'])
  const nothing = over({ state: 'none', duty: '0.00', salesTax: '0.00' })
  assert.deepEqual(codes(quote(nothing)), ['duty_quote_priced_nothing', 'duty_fee_charged'])
})

test('an unidentified Union fee is noted only where a Union fee is owed', () => {
  const basket = over({ additional: '3.00', unionHandling: null }, { euFeeConfig: { uhfEnabled: false } })
  assert.ok(!codes(quote(basket)).includes('union_fee_unidentified'))
  assert.ok(!codes(quote(us({ additional: '3.00', unionHandling: null }))).includes('union_fee_unidentified'))
})

test('a 0% standard rate stops a kept handling fee as it stops a missing one', () => {
  const zero = { taxRates: [vat('DE', 0)] }
  for (const parts of [{ additional: '2.00', unionHandling: '2.00' }, {}]) {
    unavailable(over(parts, zero), 'vat_rate_missing', 'tax_rate_missing')
  }
})

test('a fee setting that is not known is unusable, and its name is not repeated', () => {
  unusable({ facts: settings({ uhfPerUnt: '2' }) }, 'unknown_key')
  unusable({ facts: settings({ uhfPerUnt: '2', other: true }) }, 'unknown_key')
})

test('an origin country that is no ISO code is not sent', () => {
  for (const countryOfOrigin of ['UK', 'ZZ', 'EL']) {
    assert.equal(request({ country: 'US', products: [product('A', '100.00', { countryOfOrigin })] })!.lines[0]!.originCountry, null, countryOfOrigin)
  }
})

test('an export country that is no ISO code leaves the request unmade and says so', () => {
  for (const exportCountry of ['UK', 'ZZ', '', 'gb']) {
    const bad = { ...dutyConfig, exportCountry }
    assert.equal(request({ country: 'US', facts: { dutyConfig: bad } }), null, exportCountry)
    unusable(us({}, { dutyConfig: bad }), 'exportCountry', 'duty_setting_unusable')
  }
})

// --- Further cases of the rules ---

test('exactly 150 EUR is flat fees; a penny more needs the duty quote', () => {
  assert.deepEqual(fees({ products: [product('A', '150.00')] }).map((f) => f.kind), ['duty_flat', 'uhf'])
  unavailable({ products: [product('A', '150.01')], facts: { duty: { ok: false, reason: 'error', code: 'x' } } }, 'provider_failed')
})

test('Monaco over the threshold is charged at the French rate', () => {
  // store VAT 41.772 of 43.86; the handling fee grossed by 20%: 3.86 + 2.088 + 2.40 = 8.348
  assert.deepEqual(fees(over({}, {}, { country: 'MC' })), [dutyFee('8.35', { duty: '3.86', handling: '2.00', tax: '2.49' })])
})

test('the Isle of Man, Jersey and Guernsey have no fees', () => {
  for (const country of ['IM', 'JE', 'GG']) assert.deepEqual(fees({ country, facts: { euFeeConfig: undefined } }), [], country)
})

test('a kept handling fee in a GBP quote', () => {
  const result = fees(over(
    { duty: '3.00', salesTax: '0.00', additional: '1.71', unionHandling: '1.71', currency: 'GBP' },
    { thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' } },
    { products: [product('A', '200.00')], input: { currency: 'GBP' } },
  ))
  assert.deepEqual(result, [dutyFee('5.07', { duty: '3.00', handling: '1.71', tax: '0.36' })])
})

test('a kept fee on a taxable line stays net; a priced-nothing quote still gives a non-taxable line', () => {
  const euFeeConfig = { ...SHOP, dutyFeeLineTaxable: true }
  assert.deepEqual(fees(over({ additional: '2.00', unionHandling: '2.00' }, { euFeeConfig })), [
    { ...dutyFee('5.86', { duty: '3.86', handling: '2.00', tax: '0.00' }), taxable: true, taxRateId: 'vat-DE', taxRate: '0.21', tax: '1.2306' },
  ])
  assert.deepEqual(fees(over({ state: 'none', duty: '0.00', salesTax: '0.00' }, { euFeeConfig: { dutyFeeLineTaxable: true } })), [
    dutyFee('2.42', { duty: '0.00', handling: '2.00', tax: '0.42' }),
  ])
})

test('shipping that includes duties: the handling fee needs its rate, and is converted', () => {
  const shipping = { ok: true as const, value: [option({ dutiesIncluded: true })] }
  unavailable(over({}, { shipping, taxRates: [] }), 'vat_rate_missing', 'tax_rate_missing')
  const gbp = over({}, { shipping, thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' } }, { products: [product('A', '200.00')], input: { currency: 'GBP' } })
  assert.deepEqual(fees(gbp).map((f) => f.net), ['2.07'])
})

test('over the threshold before the handling fee takes effect there is the duty alone', () => {
  assert.deepEqual(fees(over({}, {}, { input: { pricedAt: '2026-10-01T10:00:00.000Z' } })), [dutyFee('3.86', { duty: '3.86', handling: '0.00', tax: '0.00' })])
})

test('fee settings that are no plain object are unusable, whatever keys they show', () => {
  class Settings { dutyEnabled = false; uhfEnabled = false }
  for (const value of [new Map([['dutyEnabled', false], ['uhfEnabled', false]]), new Date(0), new Settings(), Object.create({ dutyEnabled: false })]) {
    unusable({ facts: settings(value) }, 'euFeeConfig')
    assert.equal('grandTotal' in quote({ facts: settings(value) }).totals, false)
  }
  assert.deepEqual(fees({ facts: settings(Object.assign(Object.create(null), { dutyEnabled: false })) }).map((f) => f.kind), ['uhf'])
})

test('a handling fee alone of a penny or less is not a line, and the trace says so', () => {
  const shipping = { ok: true as const, value: [option({ dutiesIncluded: true })] }
  const basket = over({}, { shipping, euFeeConfig: { ...SHOP, uhfPerUnit: '0.01' }, taxRates: [vat('DE', 0)] })
  assert.deepEqual(fees(basket), [])
  assert.deepEqual(codes(quote(basket)), ['duty_included_in_shipping', 'duty_fee_not_charged'])
})
