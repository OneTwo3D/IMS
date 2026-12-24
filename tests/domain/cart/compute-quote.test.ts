import assert from 'node:assert/strict'
import test from 'node:test'

import { computeQuote, emptyState, finishQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { ENGINE_VERSION, type IncompleteReason, type ProductFact, type Quote, type QuoteFacts, type QuoteInput, type QuoteState } from '../../../lib/domain/cart/quote/types'
import { sumExact, sumMoney, toExact, toMoney, toMoneyHalfDown } from '../../../lib/domain/cart/quote/money'
import { failingDuty, failingShipping, fixedBalances, fixedBusinessId, fixedDuty, fixedShipping } from '../../../lib/domain/cart/providers/test-providers'
import type { DutyRequest, ShippingRequest } from '../../../lib/domain/cart/providers/types'

const input: QuoteInput = {
  lines: [{ productId: 'p1', quantity: 3 }],
  customer: { kind: 'guest' },
  customerType: 'private',
  vatNumber: null,
  eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' },
  billTo: null,
  currency: 'GBP',
  codes: [],
  shippingOptionId: null,
  pricedAt: '2026-12-24T10:00:00.000Z',
}

const part: ProductFact = {
  productId: 'p1', sku: 'SKU-1', name: 'Part', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: '12.49', salePriceBase: '9.99', salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], hsCodes: ['848590'], countryOfOrigin: 'GB', weightKg: '0.1', oversellAllowed: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCode: null, isBackorder: false,
}

function frozenCopy<T>(value: T): T {
  const freeze = (v: unknown): unknown => {
    if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v) }
    return v
  }
  return freeze(structuredClone(value)) as T
}

test('computeQuote with no lines is incomplete', () => {
  const quote = computeQuote({ ...input, lines: [] }, {})
  assert.equal(quote.status, 'incomplete')
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_lines'])
  assert.equal('grandTotal' in quote.totals, false)
  assert.equal('amountDue' in quote, false)
  assert.equal(quote.engineVersion, ENGINE_VERSION)
  assert.equal(quote.currency, 'GBP')
  assert.equal(quote.pricedAt, input.pricedAt)
})

test('computeQuote with lines and no ship-to is incomplete with no_address', () => {
  const quote = computeQuote({ ...input, shipTo: null }, { baseCurrency: 'GBP', products: [part], rules: { ok: true, rules: [] } })
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_address'])
})

test('computeQuote reports every reason at once, in a stable order', () => {
  const quote = computeQuote({ ...input, lines: [], shipTo: null }, {})
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_lines', 'no_address'])
})

test('a basket whose lines no step priced is never complete', () => {
  const quote = computeQuote(input, {})
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['product_unavailable'])
})

test('computeQuote is pure', () => {
  const facts: QuoteFacts = {
    customerRoles: ['customer'], shipping: { ok: false, reason: 'not_requested', code: 'x' },
    baseCurrency: 'GBP', fx: { ok: true, rate: '1.17300000', surchargePercent: '2', asOf: input.pricedAt },
    products: [part],
  }
  const eur: QuoteInput = { ...input, currency: 'EUR' }
  const first = computeQuote(eur, facts)
  assert.equal(first.lines.length, 1)
  assert.deepEqual(computeQuote(eur, facts), first)
  assert.deepEqual(computeQuote(frozenCopy(eur), frozenCopy(facts)), first)
})

test('a new state has both coupon flags off and nothing in it', () => {
  const state = emptyState()
  assert.equal(state.ordinaryCouponAccepted, false)
  assert.equal(state.freeShippingByCoupon, false)
  assert.deepEqual([state.lines, state.reasons, state.trace, state.totals], [[], [], [], {}])
})

const totals = {
  goodsSubtotal: '1.00', ruleDiscountTotal: '0.00', couponDiscountTotal: '0.00', goodsNet: '1.00',
  shippingNet: '0.00', feesNet: '0.00', taxByRate: [], taxTotal: '0.00', grandTotal: '1.00',
}
const treatment = { scheme: 'domestic', deliveryTerms: null, destination: 'GB', vatRemoved: false, thresholdCurrency: null, intrinsicValue: null, convertedValue: null } as const
const shipping = { optionId: 'A', label: 'A', courierKey: null, net: '0.00', taxRateId: 'vat-GB', taxRate: '0.2', tax: '0.0000' }
const pricedState = (over: Partial<QuoteState>): QuoteState => ({ ...emptyState(), totals, amountDue: '1.00', treatment, shipping, ...over })

test('finishQuote lists each reason once, in the declared order, and drops the grand total', () => {
  const state = frozenCopy(pricedState({ reasons: ['duty_unavailable', 'no_exchange_rate', 'duty_unavailable', 'no_address'] }))
  const quote = finishQuote(input, state)
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_address', 'no_exchange_rate', 'duty_unavailable'])
  assert.equal('grandTotal' in quote.totals, false)
  assert.equal(quote.totals.goodsNet, '1.00')
  assert.equal('amountDue' in quote, false)
  assert.equal('credit' in quote, false)
})

test('finishQuote is complete with no reason and every total; with no reason and something missing it throws', () => {
  const line = { productId: 'p1' } as QuoteState['lines'][number]
  const complete = finishQuote(input, pricedState({ lines: [line] }))
  assert.ok(complete.status === 'complete')
  assert.equal(complete.totals.grandTotal, '1.00')
  assert.equal(complete.amountDue, '1.00')
  assert.deepEqual(complete.credit, { applied: [], total: '0.00' })
  assert.equal('reasons' in complete, false)
  assert.throws(() => finishQuote(input, pricedState({ lines: [line], totals: {} })), /grandTotal/)
  assert.throws(() => finishQuote(input, pricedState({ lines: [line], amountDue: null })), /amountDue/)
})

test('toMoney rounds half up', () => {
  assert.equal(toMoney('1.005'), '1.01')
  assert.equal(toMoney('2.675'), '2.68')
  assert.equal(toMoney('-1.005'), '-1.01')
  assert.equal(toMoney(0), '0.00')
  assert.equal(toMoney('-0.001'), '0.00')
})

test('toMoneyHalfDown sends an exact half down', () => {
  assert.equal(toMoneyHalfDown('0.125'), '0.12')
  assert.equal(toMoneyHalfDown('0.1251'), '0.13')
  assert.equal(toMoneyHalfDown('0.126'), '0.13')
})

test('toExact keeps fractions', () => {
  assert.equal(toExact('13.473'), '13.473')
  assert.equal(toExact('13.4'), '13.40')
  assert.equal(toExact('13.470'), '13.47')
  assert.equal(toExact('0.00000001'), '0.00000001')
})

test('a missing amount never becomes zero', () => {
  for (const bad of [null, undefined, '', '  ', 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
    const value = bad as unknown as string
    for (const call of [() => toMoney(value), () => toMoneyHalfDown(value), () => toExact(value), () => sumMoney(['1.00', value]), () => sumExact([value])]) {
      assert.throws(call, Error, String(bad))
    }
  }
})

test('sums are exact decimals', () => {
  assert.equal(sumMoney(['0.10', '0.20', '0.03']), '0.33')
  assert.equal(sumMoney([]), '0.00')
  assert.equal(sumExact(['13.473', '0.10']), '13.573')
  assert.equal(sumExact([]), '0.00')
})

test('the test providers return what they were given and record their calls', async () => {
  const shippingRequest = { currency: 'GBP' } as ShippingRequest
  const dutyRequest = { currency: 'USD' } as DutyRequest
  const options = [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' as const }]
  const dutyQuote = { state: 'none' as const, duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'USD' }

  const shipping = fixedShipping(options)
  assert.deepEqual(await shipping.options(shippingRequest), { ok: true, value: options })
  assert.deepEqual(shipping.calls, [shippingRequest])
  const duty = fixedDuty(dutyQuote)
  assert.deepEqual(await duty.quote(dutyRequest), { ok: true, value: dutyQuote })
  assert.deepEqual(duty.calls, [dutyRequest])
  const noShipping = failingShipping('timeout')
  assert.deepEqual(await noShipping.options(shippingRequest), { ok: false, reason: 'timeout', code: 'test_timeout' })
  assert.equal(noShipping.calls.length, 1)
  const noDuty = failingDuty('error')
  assert.deepEqual(await noDuty.quote(dutyRequest), { ok: false, reason: 'error', code: 'test_error' })
  assert.equal(noDuty.calls.length, 1)
  const balances = fixedBalances([{ index: 0, balance: '10.00', currency: 'GBP' }])
  assert.deepEqual(await balances.balances(['CODE'], 'EUR'), { ok: true, value: [{ index: 0, balance: '10.00', currency: 'GBP' }] })
  assert.deepEqual(balances.calls, [{ codes: ['CODE'], currency: 'EUR' }])
  const businessId = fixedBusinessId({ state: 'invalid' })
  const check = { vatNumber: 'FR1', eori: null, country: 'FR' }
  assert.deepEqual(await businessId.check(check), { state: 'invalid' })
  assert.deepEqual(businessId.calls, [check])
})

// --- Every quote is complete or says why ---

const coupons = (kind: 'percent' | 'store_credit', index: number) => ({
  index, state: 'found' as const, kind, amount: '10', expiresAt: null, minimumSpend: '1.00', maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: true, origin: 'ordinary' as const, perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null,
})
const rateFor = (countryCode: string) => ({
  id: `vat-${countryCode}`, name: countryCode, rate: 0.2, accountingTaxType: null, countryCode, taxCategory: 'STANDARD' as const,
  usedFor: 'SALES' as const, isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})

const fullFacts: QuoteFacts = {
  baseCurrency: 'GBP', products: [part, { ...part, productId: 'dear', salesPriceBase: '900.00', salePriceBase: null }, { ...part, productId: 'off', sellable: false }],
  fx: { ok: true, rate: '1.17', surchargePercent: '2', asOf: input.pricedAt }, thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' },
  rules: { ok: true, rules: [] }, customerRoles: [], coupons: [coupons('percent', 0), coupons('store_credit', 1)],
  taxRates: ['GB', 'DE', 'FR', 'ES'].map(rateFor), vatRounding: 'at_subtotal',
  shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }] },
  freeShipping: { ok: true, methods: [] },
  duty: { ok: true, value: { state: 'usable', duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } },
  balances: { ok: true, value: [{ index: 1, balance: '5.00', currency: 'GBP' }] },
  businessId: { state: 'valid', identifier: { kind: 'eori', value: 'DE1' } }, euFeeConfig: {},
  dutyConfig: { ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
}

// A reason and the trace codes that explain it. no_lines, no_address and shipping_not_chosen explain themselves.
const EXPLAINS: Record<Exclude<IncompleteReason, 'no_lines' | 'no_address' | 'shipping_not_chosen'>, string[]> = {
  product_unavailable: ['line_refused'],
  no_exchange_rate: ['line_refused', 'coupon_no_rate', 'free_shipping_no_rate', 'threshold_rate_missing', 'fee_rate_missing', 'balance_rate_missing'],
  unsupported_rule: ['rule_unsupported', 'rules_unusable'],
  unsupported_coupon: ['coupon_unsupported'],
  shipping_unavailable: ['shipping_provider_failed', 'shipping_provider_unreadable', 'shipping_provider_not_gathered', 'free_shipping_unreadable'],
  tax_rate_missing: ['vat_rate_missing'],
  duty_unavailable: [
    'export_duty_settings_missing', 'fee_settings_not_gathered', 'fee_setting_unusable', 'duty_regime_unpriced', 'pricing_instant_unreadable',
    'duty_settings_not_gathered', 'duty_setting_unusable', 'duty_not_gathered', 'duty_provider_failed', 'duty_answer_unreadable',
  ],
  balance_unavailable: ['balance_not_gathered', 'balance_provider_failed', 'balance_answer_unreadable', 'balance_missing', 'balance_rate_missing'],
}

test('every quote is complete with all its totals, or incomplete with reasons that the trace explains', () => {
  const line = (productId: string, quantity = 1) => [{ productId, quantity }]
  const inputs: Partial<QuoteInput>[] = [
    {}, { lines: [] }, { lines: line('off') }, { lines: [...line('p1'), ...line('off')] }, { lines: line('p1', 0) }, { lines: line('dear') },
    { shipTo: null }, { shippingOptionId: null }, { shippingOptionId: 'none' }, { pricedAt: 'soon' },
    ...['GB', 'DE', 'MC', 'NO', 'US', 'CH', 'CA', 'JE', 'PT', 'ZZ', ''].flatMap((country) => [{ shipTo: { country } }, { shipTo: { country }, lines: line('dear') }]),
    { shipTo: { country: 'ES', postcode: '35001' } }, { shipTo: { country: 'ES' } }, { shipTo: { country: 'ES', postcode: '28001' } }, { shipTo: { country: 'DE' }, customerType: 'business' as const },
    { codes: ['a', 'b'] }, { codes: ['b'] }, { codes: ['a', 'b'], lines: [] }, { codes: ['a', 'b'], shipTo: { country: 'DE' } },
  ]
  const facts: QuoteFacts[] = [
    fullFacts, {},
    ...(Object.keys(fullFacts) as (keyof QuoteFacts)[]).map((key) => ({ ...fullFacts, [key]: undefined })),
    { ...fullFacts, shipping: { ok: false, reason: 'error', code: 'x' } }, { ...fullFacts, duty: { ok: false, reason: 'timeout', code: 'x' } },
    { ...fullFacts, balances: { ok: false, reason: 'error', code: 'x' } }, { ...fullFacts, fx: { ok: false } }, { ...fullFacts, thresholdFx: { ok: false } },
    { ...fullFacts, rules: { ok: false, unsupported: [] } }, { ...fullFacts, taxRates: [] }, { ...fullFacts, freeShipping: { ok: false } },
    { ...fullFacts, coupons: [{ index: 0, state: 'unsupported', why: 'other' }, { index: 1, state: 'not_found' }] },
  ]
  let done = 0
  for (const over of inputs) {
    for (const currency of ['GBP', 'EUR']) {
      for (const [n, given] of facts.entries()) {
        const asked: QuoteInput = { ...input, shippingOptionId: 'A', currency, ...over }
        const at = `${JSON.stringify(over)} ${currency} facts ${n}`
        let result!: Quote
        assert.doesNotThrow(() => { result = computeQuote(asked, given) }, at)
        if (result.status === 'complete') {
          done++
          for (const key of ['goodsSubtotal', 'ruleDiscountTotal', 'couponDiscountTotal', 'goodsNet', 'shippingNet', 'feesNet', 'taxByRate', 'taxTotal', 'grandTotal'] as const) {
            assert.notEqual(result.totals[key], undefined, `${key}: ${at}`)
          }
          assert.ok(result.amountDue !== null && result.treatment && result.shipping, at)
          continue
        }
        assert.ok(result.reasons.length > 0, at)
        assert.equal('grandTotal' in result.totals, false, at)
        const codes = new Set(result.trace.map((t) => t.code))
        for (const reason of result.reasons) {
          if (reason === 'no_lines' || reason === 'no_address' || reason === 'shipping_not_chosen') continue
          assert.ok(EXPLAINS[reason].some((code) => codes.has(code)), `${reason} is not explained: ${at} ${[...codes].join()}`)
        }
      }
    }
  }
  assert.ok(done > 100, `only ${done} complete quotes: the table is not testing them`)
})
