import assert from 'node:assert/strict'
import test from 'node:test'

import { IOSS_THRESHOLD_EUR, VOEC_THRESHOLD_NOK } from '../../../lib/domain/accounting/eu-vat-regime'
import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { pickDestinationRate } from '../../../lib/domain/cart/quote/destination'
import { acceptedBusinessId, businessVatRemoved, displayedSubtotal } from '../../../lib/domain/cart/quote/displayed-subtotal'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import { buildShippingRequest } from '../../../lib/domain/cart/quote/steps/shipping'
import type { BusinessIdFact, DutyConfigFact, ProductFact, QuoteFacts, QuoteInput, TaxTreatment } from '../../../lib/domain/cart/quote/types'
import { toDecimal } from '../../../lib/domain/math/decimal'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

const base: QuoteInput = {
  lines: [{ productId: 'A', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'A', pricedAt: '2026-12-24T10:00:00.000Z',
}

const product = (price: string): ProductFact => ({
  productId: 'A', sku: 'SKU-A', name: 'A', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
})

const dutyConfig: DutyConfigFact = { ddpCountries: ['US', 'CA'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }
const eur = { ok: true as const, currency: 'EUR' as const, rate: '1.17' }
const nok = { ok: true as const, currency: 'NOK' as const, rate: '1' }

const validVat: BusinessIdFact = { state: 'valid', identifier: { kind: 'vat_number', value: 'FR123' } }
const unverifiedEori: BusinessIdFact = { state: 'unverified', identifier: { kind: 'eori', value: 'FR999' } }

const vat = (countryCode: string, rate: number): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})

type Basket = { price?: string; country?: string; input?: Partial<QuoteInput>; facts?: Partial<QuoteFacts> }

function quote({ price = '10.00', country = 'GB', input: over, facts: factsOver }: Basket) {
  const result = computeQuote(
    { ...base, shipTo: { country }, ...over },
    {
      baseCurrency: 'GBP', products: [product(price)], rules: { ok: true, rules: [] }, taxRates: [vat('DE', 0.19), vat('FR', 0.2), vat('GR', 0.24), vat('GB', 0.2), vat('NO', 0.25)], freeShipping: { ok: true, methods: [] },
      shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }] },
      thresholdFx: eur, dutyConfig, euFeeConfig: {},
      // For step 6, so that a treatment over the threshold has its duty answer: nothing owed.
      duty: { ok: true, value: { state: 'none', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: over?.currency ?? 'GBP' } },
      ...factsOver,
    },
  )
  return { ...result, reasons: result.status === 'incomplete' ? result.reasons : [] } // none for a complete quote
}

/** The treatment of a basket that steps 4 and 5 find no fault with. */
function treatment(basket: Basket): TaxTreatment {
  const result = quote(basket)
  assert.deepEqual(result.reasons, [])
  return result.treatment!
}

const summary = (t: TaxTreatment) => [t.scheme, t.deliveryTerms, t.vatRemoved]
const none = { thresholdCurrency: null, intrinsicValue: null, convertedValue: null }

test('GB and the Isle of Man are domestic', () => {
  for (const country of ['GB', 'IM']) {
    assert.deepEqual(treatment({ country, facts: { thresholdFx: { ok: false }, dutyConfig: undefined } }), { scheme: 'domestic', deliveryTerms: null, destination: country, vatRemoved: false, ...none }, country)
  }
  assert.equal(treatment({ country: 'UK' }).destination, 'GB')
})

test('Jersey and Guernsey are outside the UK VAT area: an export, with the terms of any export', () => {
  for (const country of ['JE', 'GG']) {
    assert.deepEqual(treatment({ country, facts: { thresholdFx: { ok: false } } }), { scheme: 'export', deliveryTerms: 'DDU', destination: country, vatRemoved: false, ...none }, country)
    assert.equal(treatment({ country, facts: { dutyConfig: { ...dutyConfig, ddpCountries: [country] } } }).deliveryTerms, 'DDP')
    const unknown = quote({ country, facts: { dutyConfig: undefined } })
    assert.deepEqual([unknown.reasons, unknown.treatment], [['duty_unavailable'], null])
  }
})

test('EU private at or under 150 EUR is IOSS', () => {
  assert.deepEqual(treatment({ country: 'DE', price: '128.20' }), { scheme: 'eu_ioss', deliveryTerms: 'DDP', destination: 'DE', vatRemoved: false, thresholdCurrency: 'EUR', intrinsicValue: '128.20', convertedValue: '149.99', thresholdRate: '1.17' })
  assert.deepEqual(treatment({ country: 'DE', price: '128.21' }), { scheme: 'eu_ddp', deliveryTerms: 'DDP', destination: 'DE', vatRemoved: false, thresholdCurrency: 'EUR', intrinsicValue: '128.21', convertedValue: '150.01', thresholdRate: '1.17' })
})

const inEur = (price: string) => ({ price, country: 'DE', input: { currency: 'EUR' }, facts: { fx: { ok: true as const, rate: '1', surchargePercent: '0', asOf: base.pricedAt }, thresholdFx: { ...eur, rate: '1' } } })

test('exactly 150.00 EUR is still IOSS', () => {
  assert.deepEqual(summary(treatment(inEur('150.00'))), ['eu_ioss', 'DDP', false])
})

test('the thresholds are the regime module\'s', () => {
  const over = (value: string) => toDecimal(value).add('0.01').toFixed(2)
  assert.equal(treatment(inEur(toDecimal(IOSS_THRESHOLD_EUR).toFixed(2))).scheme, 'eu_ioss')
  assert.equal(treatment(inEur(over(IOSS_THRESHOLD_EUR))).scheme, 'eu_ddp')
  const norway = (price: string) => ({ price, country: 'NO', input: { currency: 'NOK' }, facts: { fx: { ok: true as const, rate: '1', surchargePercent: '0', asOf: base.pricedAt }, thresholdFx: nok } })
  assert.equal(treatment(norway(toDecimal(VOEC_THRESHOLD_NOK).toFixed(2))).scheme, 'voec')
  assert.equal(treatment(norway(over(VOEC_THRESHOLD_NOK))).scheme, 'export')
})

test('the value compared is the goods after coupons, before shipping', () => {
  const coupon = { index: 0, state: 'found' as const, kind: 'fixed_cart' as const, amount: '1.00', expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary' as const, perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null }
  const t = treatment({ country: 'DE', price: '129.00', input: { codes: ['X'] }, facts: { coupons: [coupon] } })
  assert.deepEqual([t.scheme, t.intrinsicValue], ['eu_ioss', '128.00'])
})

test('EU business with a valid identifier has no VAT and ships DDU', () => {
  const result = quote({ country: 'FR', price: '500.00', input: { customerType: 'business' }, facts: { businessId: validVat, thresholdFx: { ok: false } } })
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.treatment, { scheme: 'eu_business', deliveryTerms: 'DDU', destination: 'FR', vatRemoved: true, ...none, acceptedIdKind: 'vat_number' })
  assert.deepEqual(result.trace.filter((t) => t.step === 5), [])
})

test('an EORI that could not be checked is accepted and marked for a manual check', () => {
  const result = quote({ country: 'FR', price: '500.00', input: { customerType: 'business' }, facts: { businessId: unverifiedEori } })
  assert.deepEqual(result.treatment, { scheme: 'eu_business', deliveryTerms: 'DDU', destination: 'FR', vatRemoved: true, ...none, acceptedIdKind: 'eori' })
  assert.deepEqual(result.trace.filter((t) => t.step === 5), [{ step: 5, code: 'business_id_unverified', detail: {} }])
  assert.doesNotMatch(JSON.stringify(result.trace), /FR999/)
  // Outside the EU-27 it changes nothing and marks nothing.
  assert.deepEqual(quote({ country: 'US', input: { customerType: 'business' }, facts: { businessId: unverifiedEori } }).trace.filter((t) => t.step === 5), [])
})

test('an identifier with a blank value is not accepted', () => {
  const blank: BusinessIdFact[] = [{ state: 'valid', identifier: { kind: 'vat_number', value: ' ' } }, { state: 'unverified', identifier: { kind: 'eori', value: '' } }]
  for (const businessId of blank) {
    const result = quote({ country: 'FR', input: { customerType: 'business' }, facts: { businessId } })
    assert.deepEqual(summary(result.treatment!), ['eu_ioss', 'DDP', false])
    assert.deepEqual(result.trace.filter((t) => t.step === 5), [{ step: 5, code: 'business_id_not_accepted', detail: { state: businessId.state } }])
  }
})

test('EU business not validated is treated as private', () => {
  const states: (BusinessIdFact | undefined)[] = [{ state: 'invalid' }, { state: 'unavailable' }, { state: 'not_checked' }, undefined]
  for (const businessId of states) {
    for (const [price, scheme] of [['10.00', 'eu_ioss'], ['500.00', 'eu_ddp']]) {
      const result = quote({ country: 'FR', price, input: { customerType: 'business' }, facts: { businessId } })
      assert.deepEqual(summary(result.treatment!), [scheme, 'DDP', false], String(businessId?.state))
      assert.deepEqual(result.trace.filter((t) => t.step === 5), [{ step: 5, code: 'business_id_not_accepted', detail: { state: businessId?.state ?? 'not_gathered' } }])
    }
  }
  assert.deepEqual(quote({ country: 'FR' }).trace.filter((t) => t.step === 5), [], 'a private customer')
})

test('a private Monaco customer follows France', () => {
  assert.deepEqual(summary(treatment({ country: 'MC' })), ['eu_ioss', 'DDP', false])
  assert.deepEqual(summary(treatment({ country: 'MC', price: '500.00' })), ['eu_ddp', 'DDP', false])
})

test('a business in Monaco gets no VAT-free treatment: the ruling is for the EU-27', () => {
  const input = { customerType: 'business' as const, vatNumber: 'FR123', eori: 'FR999' }
  for (const businessId of [validVat, unverifiedEori]) {
    for (const [price, scheme] of [['10.00', 'eu_ioss'], ['500.00', 'eu_ddp']]) {
      const result = quote({ country: 'MC', price, input, facts: { businessId } })
      assert.deepEqual(summary(result.treatment!), [scheme, 'DDP', false])
      assert.deepEqual(result.trace.filter((t) => t.step === 5), [], 'neither accepted nor refused: the identifier does not apply')
    }
    assert.equal(businessVatRemoved({ ...base, ...input, shipTo: { country: 'MC' } }, { businessId }), false)
  }
})

const monaco = (rates: TaxRateCandidate[], businessId: BusinessIdFact | undefined = validVat) => {
  const input: QuoteInput = { ...base, customerType: 'business', shipTo: { country: 'MC' } }
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product('25.00')], taxRates: rates, businessId }
  const state = applyLines(emptyState(), input, facts)
  return { subtotal: displayedSubtotal(state, input, facts), request: buildShippingRequest({ ...state, totals: { goodsNet: '25.00' } }, input, facts)! }
}

test('the Monaco rate is used, else the French one, also for a business', () => {
  assert.equal(monaco([vat('FR', 0.1), vat('MC', 0.2)]).subtotal, '30.00')
  assert.equal(monaco([vat('FR', 0.2)]).subtotal, '30.00')
  assert.equal(monaco([vat('FR', 0.2)]).request.vatNumberForRates, null)
  const pick = (rates: TaxRateCandidate[], country: string) => pickDestinationRate({ productCategory: 'STANDARD', country, rates }).taxRateId
  assert.equal(pick([vat('FR', 0.2), vat('MC', 0.2)], 'MC'), 'vat-MC')
  assert.equal(pick([vat('FR', 0.2)], ' mc '), 'vat-FR')
  assert.equal(pick([vat('FR', 0.2), { ...vat('MC', 0.2), countryCode: null, id: 'global' }], 'MC'), 'vat-FR', 'a rate for every country is not a Monaco rate')
  assert.equal(pick([vat('FR', 0.2)], 'BE'), null, 'only Monaco borrows the French rate')
})

test('an alias of a country finds its rate', () => {
  const pick = (country: string) => pickDestinationRate({ productCategory: 'STANDARD', country, rates: [vat('GB', 0.2), vat('GR', 0.24)] }).taxRateId
  for (const [country, id] of [['UK', 'vat-GB'], [' GB ', 'vat-GB'], ['gb', 'vat-GB'], ['EL', 'vat-GR']]) assert.equal(pick(country), id, country)
  for (const country of ['GB', 'UK', ' GB ']) {
    const input: QuoteInput = { ...base, shipTo: { country } }
    const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product('27.46')], taxRates: [vat('GB', 0.2)] }
    assert.equal(displayedSubtotal(applyLines(emptyState(), input, facts), input, facts), '32.95', country)
  }
})

test('a coupon maximum is refused for every spelling of the United Kingdom', () => {
  const coupon = { index: 0, state: 'found' as const, kind: 'percent' as const, amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: '30.00', productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary' as const, perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null }
  for (const country of ['GB', 'UK', ' GB ']) {
    const result = quote({ country, price: '27.46', input: { codes: ['X'] }, facts: { coupons: [coupon], taxRates: [vat('GB', 0.2)] } })
    assert.deepEqual(result.rejectedCodes, [{ index: 0, reason: 'maximum_spend' }], country)
  }
})

test('the VAT removal of the subtotals and of the treatment never differ', () => {
  const states: (BusinessIdFact | undefined)[] = [validVat, unverifiedEori, { state: 'invalid' }, { state: 'unavailable' }, { state: 'not_checked' }, undefined]
  let removed = 0
  for (const country of ['FR', 'fr', 'DE', 'GR', 'EL', 'MC', 'mc', 'NO', 'GB', 'UK', 'IM', 'JE', 'CH', 'US', 'XI', 'ZZ']) {
    for (const customerType of ['private', 'business'] as const) {
      for (const businessId of states) {
        const input = { ...base, customerType, shipTo: { country } }
        const result = quote({ country, input: { customerType }, facts: { businessId, thresholdFx: country === 'NO' ? nok : eur } })
        assert.equal(businessVatRemoved(input, { businessId }), result.treatment?.vatRemoved ?? false, `${country} ${customerType} ${businessId?.state}`)
        if (result.treatment?.vatRemoved) removed += 1
      }
    }
  }
  assert.equal(removed, 10, 'FR, fr, DE, GR, EL, each with a valid and an unverified identifier')
})

test('Norway at or under 3000 NOK is VOEC', () => {
  const norway = (price: string) => treatment({ country: 'NO', price, facts: { thresholdFx: { ...nok, rate: '13.5' } } })
  assert.deepEqual(norway('222.22'), { scheme: 'voec', deliveryTerms: 'DDP', destination: 'NO', vatRemoved: false, thresholdCurrency: 'NOK', intrinsicValue: '222.22', convertedValue: '2999.97', thresholdRate: '13.5' })
  assert.deepEqual(norway('222.23'), { scheme: 'export', deliveryTerms: 'DDU', destination: 'NO', vatRemoved: false, thresholdCurrency: 'NOK', intrinsicValue: '222.23', convertedValue: '3000.11', thresholdRate: '13.5' })
})

test('US is export, DDP only where duty is quoted', () => {
  assert.deepEqual(treatment({ country: 'US', facts: { thresholdFx: { ok: false } } }), { scheme: 'export', deliveryTerms: 'DDP', destination: 'US', vatRemoved: false, ...none })
  assert.deepEqual(summary(treatment({ country: 'AU' })), ['export', 'DDU', false])
})

test('duty settings that were not gathered are not "no DDP countries"', () => {
  const result = quote({ country: 'US', facts: { dutyConfig: undefined } })
  assert.deepEqual(result.reasons, ['duty_unavailable'])
  assert.equal(result.treatment, null)
})

test('a missing threshold rate is incomplete', () => {
  const bad: QuoteFacts['thresholdFx'][] = [{ ok: false }, undefined, nok, { ...eur, rate: '0' }, { ...eur, rate: '' }, { ...eur, rate: '-1' }]
  for (const thresholdFx of bad) {
    const result = quote({ country: 'DE', facts: { thresholdFx } })
    assert.deepEqual(result.reasons, ['no_exchange_rate'], JSON.stringify(thresholdFx))
    assert.equal(result.treatment, null)
  }
  assert.deepEqual(quote({ country: 'NO', facts: { thresholdFx: eur } }).reasons, ['no_exchange_rate'], 'a EUR rate for Norway')
})

test('a country that is not a known code is no address, in steps 4 and 5 alike', () => {
  const free = { id: 'free_shipping:1', labels: { en: 'a', de: 'b', fr: 'c', es: 'd' }, courierKey: null, countries: ['*'], requires: 'none' as const, minAmount: null, ignoreDiscounts: true }
  for (const country of [' ', 'DEU', 'Germany', 'ZZ', 'XI']) {
    const result = quote({ country, facts: { freeShipping: { ok: true, methods: [free] } } })
    assert.deepEqual(result.reasons, ['no_address'], country)
    assert.deepEqual([result.treatment, result.shipping, result.shippingOptions, result.totals.shippingNet], [null, null, [], undefined], country)
    const input: QuoteInput = { ...base, shipTo: { country } }
    const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product('10.00')] }
    assert.equal(buildShippingRequest({ ...applyLines(emptyState(), input, facts), totals: { goodsNet: '10.00' } }, input, facts), null, country)
  }
})

test('lower case and the aliases UK and EL are known', () => {
  assert.deepEqual([treatment({ country: 'de' }).destination, treatment({ country: ' uk ' }).destination, treatment({ country: 'EL' }).destination], ['DE', 'GB', 'GR'])
})

test('a rate without a country never applies to an export destination', () => {
  const global: TaxRateCandidate = { ...vat('GB', 0.2), id: 'vat-any', countryCode: null }
  for (const country of ['JE', 'GG', 'US', 'CH', 'NO']) {
    const picked = pickDestinationRate({ productCategory: 'STANDARD', country, rates: [global] })
    assert.deepEqual([picked.matched, picked.taxRateId], ['fallback', null], country)
  }
  for (const country of ['GB', 'IM', 'DE', 'MC']) {
    const zero = { ...global, rate: 0, taxCategory: 'ZERO' as const }
    assert.equal(pickDestinationRate({ productCategory: 'ZERO', country, rates: [zero] }).taxRateId, 'vat-any', country)
    assert.equal(pickDestinationRate({ productCategory: 'STANDARD', country, rates: [global] }).matched, 'fallback', country)
  }
})

test('the Isle of Man falls back to the GB rate, as Monaco does to the French one', () => {
  const rates = [vat('GB', 0.2), { ...vat('GB', 0.2), id: 'vat-any', countryCode: null }]
  assert.equal(pickDestinationRate({ productCategory: 'STANDARD', country: 'IM', rates }).taxRateId, 'vat-GB')
  assert.equal(pickDestinationRate({ productCategory: 'STANDARD', country: 'IM', rates: [...rates, vat('IM', 0.2)] }).taxRateId, 'vat-IM')
})

test('a Monaco line in another tax category takes the French rate of that category', () => {
  const reduced: TaxRateCandidate = { ...vat('FR', 0.055), id: 'vat-FR-reduced', taxCategory: 'REDUCED' }
  const picked = pickDestinationRate({ productCategory: 'REDUCED', country: 'MC', rates: [vat('FR', 0.2), reduced] })
  assert.equal(picked.taxRateId, 'vat-FR-reduced')
})

test('only an EORI is accepted unchecked', () => {
  const businessId = { state: 'unverified', identifier: { kind: 'vat_number', value: 'FR123' } } as unknown as BusinessIdFact
  assert.equal(acceptedBusinessId({ businessId }), null)
  assert.deepEqual(acceptedBusinessId({ businessId: unverifiedEori }), { kind: 'eori', value: 'FR999' })
})

test('Norway above the limit needs the duty settings, and a Norwegian business is treated as any other', () => {
  const above = { price: '4000.00', country: 'NO', facts: { thresholdFx: nok } }
  const unknown = quote({ ...above, facts: { thresholdFx: nok, dutyConfig: undefined } })
  assert.deepEqual([unknown.reasons, unknown.treatment], [['duty_unavailable'], null])
  const business = { ...above, input: { customerType: 'business' as const }, facts: { thresholdFx: nok, businessId: validVat } }
  assert.deepEqual(summary(quote(business).treatment!), ['export', 'DDU', false])
  assert.deepEqual(summary(quote({ ...business, price: '100.00' }).treatment!), ['voec', 'DDP', false])
})

test('the threshold compares the surcharged price at the plain rate', () => {
  // 100.00 GBP x 1.25 x 1.04 = 130.00 USD; at 1.16 EUR that is 150.80, over the limit. The surcharge is not taken out again.
  const fx = { ok: true as const, rate: '1.25', surchargePercent: '4', asOf: base.pricedAt }
  const result = quote({ price: '100.00', country: 'DE', input: { currency: 'USD' }, facts: { fx, thresholdFx: { ok: true, currency: 'EUR', rate: '1.16' } } })
  assert.deepEqual([result.treatment!.intrinsicValue, result.treatment!.convertedValue, result.treatment!.scheme], ['130.00', '150.80', 'eu_ddp'])
})

test('with no country or an unknown one, a rate without a country still applies; an export never takes it', () => {
  const global: TaxRateCandidate = { ...vat('GB', 0.2), id: 'vat-any', countryCode: null }
  const pick = (country: string) => pickDestinationRate({ productCategory: 'STANDARD', country, rates: [global] }).taxRateId
  assert.deepEqual(['', 'ZZ'].map(pick), ['vat-any', 'vat-any'])
  assert.equal(pick('US'), null)
})

// --- Two rates for one country, and rates without a country ---

const named = (countryCode: string, name: string, rate: number, over: Partial<TaxRateCandidate> = {}): TaxRateCandidate => ({ ...vat('GB', rate), id: name, name, countryCode, ...over })
const chosen = (rates: TaxRateCandidate[], country: string, productCategory: TaxRateCandidate['taxCategory'] = 'STANDARD') =>
  pickDestinationRate({ productCategory, country, rates })

const ES = [named('es', 'CI VAT', 0), named('es', 'ES VAT', 0.21)]
const PT = [named('pt', 'PT VAT', 0.23), named('pt', 'PT-30 VAT', 0.22)]

test('mainland Spain takes 21% and Portugal 23% whatever the row order', () => {
  for (const rates of [ES, [...ES].reverse()]) assert.equal(chosen(rates, 'ES').taxRateId, 'ES VAT')
  for (const rates of [PT, [...PT].reverse()]) assert.equal(chosen(rates, 'PT').taxRateId, 'PT VAT')
})

test('two rates that differ with none, or two, named for the country are not known', () => {
  for (const rates of [[named('es', 'CI VAT', 0), named('es', 'Spain', 0.21)], [ES[1]!, { ...ES[1]!, id: 'again', rate: 0.1 }]]) {
    for (const list of [rates, [...rates].reverse()]) assert.equal(chosen(list, 'ES').matched, 'fallback')
  }
  const global = named('x', 'Taxes & Duties', 0, { countryCode: null, taxCategory: 'ZERO' })
  assert.equal(chosen([global, { ...global, id: 'five', rate: 0.05 }], 'DE', 'ZERO').matched, 'fallback')
  // An ambiguous rate of the country is not replaced by the shared one, nor by the French one for Monaco.
  const zeros = [named('de', 'a', 0, { taxCategory: 'ZERO' }), named('de', 'b', 0.05, { taxCategory: 'ZERO' }), global]
  assert.equal(chosen(zeros, 'DE', 'ZERO').matched, 'fallback')
  assert.equal(chosen([named('mc', 'a', 0.2), named('mc', 'b', 0.1), named('fr', 'FR VAT', 0.2)], 'MC').matched, 'fallback')
})

test('the name is matched exactly: a row with a trailing space is not the one named for the country', () => {
  const spaced = named('es', 'ES VAT ', 0.1)
  for (const rates of [[ES[0]!, spaced, ES[1]!], [ES[1]!, spaced, ES[0]!]]) assert.equal(chosen(rates, 'ES').taxRateId, 'ES VAT')
  assert.equal(chosen([ES[0]!, spaced], 'ES').matched, 'fallback')
})

test('equal percentages take the first in the order given', () => {
  assert.equal(chosen([named('es', 'one', 0.21), named('es', 'two', 0.21)], 'ES').taxRateId, 'one')
})

test('a reverse charge rate is no candidate', () => {
  const reverse = named('de', 'DE reverse', 0, { reverseCharge: true })
  assert.equal(chosen([reverse, named('de', 'DE VAT', 0.19)], 'DE').taxRateId, 'DE VAT')
  assert.equal(chosen([reverse], 'DE').matched, 'fallback')
})

test('a country-less rate counts for a known country only outside the standard category', () => {
  const standard = named('x', 'Taxes & Duties', 0, { countryCode: null })
  const zero = { ...standard, id: 'zero', taxCategory: 'ZERO' as const }
  for (const country of ['GB', 'IM', 'DE', 'MC', 'ES']) {
    assert.equal(chosen([standard], country).matched, 'fallback', country)
    assert.equal(chosen([standard, zero], country, 'ZERO').taxRateId, 'zero', country)
  }
})

test('a lower-case country code matches', () => {
  assert.equal(chosen([named('de', 'DE VAT', 0.19)], 'DE').taxRateId, 'DE VAT')
})

test('an export takes no rate of another country: the home zero-rated output rate is not the rate of a destination', () => {
  const rows = [
    named('gb', 'GB Standard', 0.2), named('gb', 'GB Zero', 0, { taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT' }),
    named('gb', 'Taxes & Duties', 0, { countryCode: null, accountingTaxType: 'NONE' }),
  ]
  for (const country of ['NO', 'CH', 'US', 'JE']) {
    for (const category of ['STANDARD', 'REDUCED', 'SECOND_REDUCED', 'ZERO', 'EXEMPT'] as const) {
      const picked = chosen(rows, country, category)
      assert.deepEqual([picked.matched, picked.taxRateId, picked.taxRateValue], ['fallback', null, 0], `${country} ${category}`)
    }
  }
  assert.deepEqual([chosen([...rows, named('no', 'NO VAT', 0.25)], 'NO').matched, chosen([...rows, named('no', 'NO VAT', 0.25)], 'NO').taxRateId], ['exact', 'NO VAT'])
  assert.equal(chosen(rows, 'GB').taxRateId, 'GB Standard')
  assert.equal(chosen(rows, 'IM').taxRateId, 'GB Standard')
})


test('a 0% row of the destination in another category does not answer a taxed category', () => {
  const rows = [named('gb', 'GB Standard', 0.2), named('ch', 'CH Zero', 0, { taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT' })]
  for (const category of ['STANDARD', 'REDUCED', 'SECOND_REDUCED'] as const) {
    const picked = chosen(rows, 'CH', category)
    assert.deepEqual([picked.matched, picked.taxRateId], ['fallback', null], category)
  }
  assert.deepEqual([chosen(rows, 'CH', 'ZERO').matched, chosen(rows, 'CH', 'ZERO').taxRateId], ['exact', 'CH Zero'])
})

test('MC and DE take no rate of another country either, and XI, no known code, only the rate without a country', () => {
  const rows = [
    named('gb', 'GB Standard', 0.2), named('gb', 'GB Zero', 0, { taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT' }),
    named('gb', 'Taxes & Duties', 0, { countryCode: null, accountingTaxType: 'NONE' }),
  ]
  for (const country of ['MC', 'DE']) {
    for (const category of ['STANDARD', 'REDUCED', 'ZERO'] as const) assert.deepEqual([chosen(rows, country, category).matched, chosen(rows, country, category).taxRateId], ['fallback', null], `${country} ${category}`)
  }
  assert.equal(chosen(rows, 'XI').taxRateId, 'Taxes & Duties')
})

// --- Norway judges the dearest single item (the shop's "any item above"), the EU the whole order ---

type Item = { price: string; quantity?: number; virtual?: boolean }
const couponOff = (amount: string) => ({ index: 0, state: 'found' as const, kind: 'fixed_cart' as const, amount, expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary' as const, perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null })

/** A basket to `country` in the threshold's currency at a rate of 1, so that prices are the values compared. */
function basketOf(items: Item[], { country = 'NO', rate = '1', coupon }: { country?: string; rate?: string; coupon?: string } = {}) {
  const currency = country === 'NO' ? 'NOK' : 'EUR'
  return quote({
    country,
    input: { currency, codes: coupon ? ['X'] : [], lines: items.map((item, index) => ({ productId: `P${index}`, quantity: item.quantity ?? 1 })) },
    facts: {
      products: items.map((item, index) => ({ ...product(item.price), productId: `P${index}`, virtual: item.virtual ?? false })),
      coupons: coupon ? [couponOff(coupon)] : [],
      fx: { ok: true, rate: '1', surchargePercent: '0', asOf: base.pricedAt },
      thresholdFx: { ok: true, currency: currency === 'NOK' ? 'NOK' : 'EUR', rate },
    },
  })
}
const judged = (...args: Parameters<typeof basketOf>) => {
  const result = basketOf(...args)
  assert.deepEqual(result.reasons, [])
  const t = result.treatment!
  return { scheme: t.scheme, intrinsicValue: t.intrinsicValue, convertedValue: t.convertedValue, compared: result.trace.filter((entry) => entry.code === 'unit_value_compared').map((entry) => entry.detail) }
}

test('Norway: two items of NOK 2,000 each are voec', () => {
  assert.deepEqual(judged([{ price: '2000.00' }, { price: '2000.00' }]), { scheme: 'voec', intrinsicValue: '4000.00', convertedValue: '2000.00', compared: [{ index: 0, amount: '2000.00', converted: '2000.00' }] })
})

test('Norway: one item of 3,000.01 is export, also with a cheap one beside it, and exactly 3,000 is voec', () => {
  assert.equal(judged([{ price: '3000.01' }]).scheme, 'export')
  assert.deepEqual(judged([{ price: '5.00' }, { price: '3000.01' }]), { scheme: 'export', intrinsicValue: '3005.01', convertedValue: '3000.01', compared: [{ index: 1, amount: '3000.01', converted: '3000.01' }] })
  assert.equal(judged([{ price: '3000.00' }]).scheme, 'voec')
})

test('Norway: the value of one unit is compared, not of its line', () => {
  assert.deepEqual(judged([{ price: '1500.00', quantity: 3 }]), { scheme: 'voec', intrinsicValue: '4500.00', convertedValue: '1500.00', compared: [{ index: 0, amount: '1500.00', converted: '1500.00' }] })
})

test('Norway: the unit value is after coupons, and is rounded once, after the conversion', () => {
  assert.deepEqual(judged([{ price: '3100.00' }], { coupon: '100.00' }), { scheme: 'voec', intrinsicValue: '3000.00', convertedValue: '3000.00', compared: [{ index: 0, amount: '3000.00', converted: '3000.00' }] })
  // 100.00 for 3 units at 12: 400.00; a unit rounded to 33.33 first would give 399.96.
  assert.deepEqual(judged([{ price: '40.00', quantity: 3 }], { coupon: '20.00', rate: '12' }).compared, [{ index: 0, amount: '33.33', converted: '400.00' }])
})

test('Norway: a virtual item does not cross the border', () => {
  const result = judged([{ price: '5000.00', virtual: true }, { price: '10.00' }])
  assert.deepEqual([result.scheme, result.intrinsicValue, result.compared], ['voec', '10.00', [{ index: 1, amount: '10.00', converted: '10.00' }]])
})

test('the EU judges the whole order: two items of EUR 100 are eu_ddp, and no unit is compared', () => {
  assert.deepEqual(judged([{ price: '100.00' }, { price: '100.00' }], { country: 'DE' }), { scheme: 'eu_ddp', intrinsicValue: '200.00', convertedValue: '200.00', compared: [] })
})

test('a unit value that does not divide evenly is converted before it is divided', () => {
  // Three at 134.00 less 2.00 are 400.00, and 400.00 for three at 22.5000375 is 3000.005 a unit, which rounds above the limit. 400.00 / 3 cut
  // first would fall just short of it.
  const coupon = {
    index: 0, state: 'found' as const, kind: 'fixed_cart' as const, amount: '2.00', expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [],
    excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false,
    origin: 'ordinary' as const, perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null,
  }
  const three = (rate: string) => treatment({ country: 'NO', price: '134.00', input: { lines: [{ productId: 'A', quantity: 3 }], codes: ['TWO'] }, facts: { coupons: [coupon], thresholdFx: { ...nok, rate } } })
  assert.deepEqual([three('22.5000375').scheme, three('22.5000375').convertedValue], ['export', '3000.01'])
  assert.deepEqual([three('22.5').scheme, three('22.5').convertedValue], ['voec', '3000.00'])
})

// --- What an order's VAT stamp needs of the treatment ---

test('where a threshold was judged the treatment keeps the rate, its date and its source', () => {
  const dated = { ok: true as const, currency: 'EUR' as const, rate: '0.92', asOf: '2026-11-30T00:00:00.000Z', source: 'fx_rates:manual+manual' }
  const kept = treatment({ country: 'DE', input: { currency: 'USD' }, facts: { fx: { ok: true, rate: '1.25', surchargePercent: '0', asOf: base.pricedAt }, thresholdFx: dated } })
  assert.deepEqual([kept.thresholdRate, kept.thresholdRateAsOf, kept.thresholdRateSource], ['0.92', '2026-11-30T00:00:00.000Z', 'fx_rates:manual+manual'])
  // A replayed order states a rate without a date or a source.
  const stated = treatment({ country: 'DE' })
  assert.deepEqual([stated.thresholdRate, stated.thresholdRateAsOf, stated.thresholdRateSource], [eur.rate, undefined, undefined])
  assert.equal(treatment({ country: 'GB' }).thresholdRate, undefined, 'none judged')
})

test('a business without VAT keeps which identifier was accepted, never the number', () => {
  const kept = treatment({ country: 'FR', input: { customerType: 'business' }, facts: { businessId: unverifiedEori } })
  assert.equal(kept.acceptedIdKind, 'eori')
  assert.equal(treatment({ country: 'FR', input: { customerType: 'business' }, facts: { businessId: validVat } }).acceptedIdKind, 'vat_number')
  assert.equal(treatment({ country: 'FR' }).acceptedIdKind, undefined)
  assert.ok(!JSON.stringify(kept).includes('FR999'))
})
