import assert from 'node:assert/strict'
import test from 'node:test'

import { IOSS_THRESHOLD_EUR, VOEC_THRESHOLD_NOK } from '../../../lib/domain/accounting/eu-vat-regime'
import { computeQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { businessVatRemoved } from '../../../lib/domain/cart/quote/displayed-subtotal'
import type { BusinessIdFact, DutyConfigFact, ProductFact, QuoteFacts, QuoteInput, TaxTreatment } from '../../../lib/domain/cart/quote/types'
import { toDecimal } from '../../../lib/domain/math/decimal'

const base: QuoteInput = {
  lines: [{ productId: 'A', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'A', pricedAt: '2026-12-24T10:00:00.000Z',
}

const product = (price: string): ProductFact => ({
  productId: 'A', sku: 'SKU-A', name: 'A', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, oversellAllowed: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCode: null, isBackorder: false,
})

const dutyConfig: DutyConfigFact = { ddpCountries: ['US', 'CA'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }
const eur = { ok: true as const, currency: 'EUR' as const, rate: '1.17' }
const nok = { ok: true as const, currency: 'NOK' as const, rate: '1' }

type Basket = { price?: string; country?: string; input?: Partial<QuoteInput>; facts?: Partial<QuoteFacts> }

function quote({ price = '10.00', country = 'GB', input: over, facts: factsOver }: Basket) {
  const result = computeQuote(
    { ...base, shipTo: { country }, ...over },
    {
      baseCurrency: 'GBP', products: [product(price)], rules: { ok: true, rules: [] }, taxRates: [], freeShipping: { ok: true, methods: [] },
      shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }] },
      thresholdFx: eur, dutyConfig, ...factsOver,
    },
  )
  assert.ok(result.status === 'incomplete') // the VAT and total steps are not written yet
  return result
}

/** The treatment of a basket that steps 4 and 5 find no fault with. */
function treatment(basket: Basket): TaxTreatment {
  const result = quote(basket)
  assert.deepEqual(result.reasons, [])
  return result.treatment!
}

const summary = (t: TaxTreatment) => [t.scheme, t.deliveryTerms, t.vatRemoved]
const none = { thresholdCurrency: null, intrinsicValue: null, convertedValue: null }

test('GB is domestic, and so are the territories of the GB rate', () => {
  for (const country of ['GB', 'IM', 'JE', 'GG']) {
    assert.deepEqual(treatment({ country, facts: { thresholdFx: { ok: false }, dutyConfig: undefined } }), { scheme: 'domestic', deliveryTerms: null, destination: country, vatRemoved: false, ...none }, country)
  }
  assert.equal(treatment({ country: 'UK' }).destination, 'GB')
})

test('EU private at or under 150 EUR is IOSS', () => {
  assert.deepEqual(treatment({ country: 'DE', price: '128.20' }), { scheme: 'eu_ioss', deliveryTerms: 'DDP', destination: 'DE', vatRemoved: false, thresholdCurrency: 'EUR', intrinsicValue: '128.20', convertedValue: '149.99' })
  assert.deepEqual(treatment({ country: 'DE', price: '128.21' }), { scheme: 'eu_ddp', deliveryTerms: 'DDP', destination: 'DE', vatRemoved: false, thresholdCurrency: 'EUR', intrinsicValue: '128.21', convertedValue: '150.01' })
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
  const t = treatment({ country: 'FR', price: '500.00', input: { customerType: 'business' }, facts: { businessId: { state: 'valid' }, thresholdFx: { ok: false } } })
  assert.deepEqual(t, { scheme: 'eu_business', deliveryTerms: 'DDU', destination: 'FR', vatRemoved: true, ...none })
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

test('Monaco follows France', () => {
  assert.deepEqual(summary(treatment({ country: 'MC' })), ['eu_ioss', 'DDP', false])
  assert.deepEqual(summary(treatment({ country: 'MC', price: '500.00' })), ['eu_ddp', 'DDP', false])
  const business = { customerType: 'business' as const }
  const facts = { businessId: { state: 'valid' as const } }
  assert.deepEqual(summary(treatment({ country: 'MC', input: business, facts })), ['eu_business', 'DDU', true])
  assert.equal(businessVatRemoved({ ...base, ...business, shipTo: { country: 'MC' } }, facts), true)
})

test('the VAT removal of the subtotals and of the treatment never differ', () => {
  const states: (BusinessIdFact | undefined)[] = [{ state: 'valid' }, { state: 'invalid' }, { state: 'unavailable' }, { state: 'not_checked' }, undefined]
  let removed = 0
  for (const country of ['FR', 'fr', 'DE', 'GR', 'EL', 'MC', 'mc', 'NO', 'GB', 'UK', 'IM', 'CH', 'US', 'XI']) {
    for (const customerType of ['private', 'business'] as const) {
      for (const businessId of states) {
        const input = { ...base, customerType, shipTo: { country } }
        const t = treatment({ country, input: { customerType }, facts: { businessId, thresholdFx: country === 'NO' ? nok : eur } })
        assert.equal(businessVatRemoved(input, { businessId }), t.vatRemoved, `${country} ${customerType} ${businessId?.state}`)
        if (t.vatRemoved) removed += 1
      }
    }
  }
  assert.equal(removed, 7, 'FR, fr, DE, GR, EL, MC, mc')
})

test('Norway at or under 3000 NOK is VOEC', () => {
  const norway = (price: string) => treatment({ country: 'NO', price, facts: { thresholdFx: { ...nok, rate: '13.5' } } })
  assert.deepEqual(norway('222.22'), { scheme: 'voec', deliveryTerms: 'DDP', destination: 'NO', vatRemoved: false, thresholdCurrency: 'NOK', intrinsicValue: '222.22', convertedValue: '2999.97' })
  assert.deepEqual(norway('222.23'), { scheme: 'export', deliveryTerms: 'DDU', destination: 'NO', vatRemoved: false, thresholdCurrency: 'NOK', intrinsicValue: '222.23', convertedValue: '3000.11' })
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

test('a blank country is no address', () => {
  const result = quote({ country: ' ' })
  assert.deepEqual(result.reasons, ['no_address'])
  assert.equal(result.treatment, null)
})
