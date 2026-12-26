import assert from 'node:assert/strict'
import test from 'node:test'

import type { BalanceFact } from '../../../lib/domain/cart/providers/types'
import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { applyCredit } from '../../../lib/domain/cart/quote/steps/credit'
import type { CouponFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

const AT = '2026-12-01T10:00:00.000Z'

const product = (productId: string, price: string): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: productId, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, oversellAllowed: false, soldFree: true,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
})

const gb: TaxRateCandidate = {
  id: 'vat-GB', name: 'VAT', rate: 0.2, accountingTaxType: null, countryCode: 'GB', taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
}

const credit = (index: number): CouponFact => ({
  index, state: 'found', kind: 'store_credit', amount: '0', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null,
})

const balance = (index: number, amount: string, currency = 'GBP'): BalanceFact => ({ index, balance: amount, currency })
const balances = (...value: BalanceFact[]) => ({ ok: true as const, value })

type Basket = { codes?: number; coupons?: CouponFact[]; input?: Partial<QuoteInput>; facts?: Partial<QuoteFacts>; lines?: [string, number][] }

/** By default the worked basket: 3 x 4.99 and 12.49, shipping 3.95, 37.69 in all. */
function quote({ codes = 1, coupons, input: over, facts: factsOver, lines = [['4.99', 3], ['12.49', 1]] }: Basket) {
  const input: QuoteInput = {
    lines: lines.map(([, quantity], i) => ({ productId: `p${i}`, quantity })), customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
    shipTo: { country: 'GB' }, billTo: null, currency: 'GBP', codes: Array.from({ length: codes }, (_, i) => `SECRET-${i}`), shippingOptionId: 'A', pricedAt: AT, ...over,
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products: lines.map(([price], i) => product(`p${i}`, price)), rules: { ok: true, rules: [] },
    coupons: coupons ?? Array.from({ length: codes }, (_, i) => credit(i)), taxRates: [gb], freeShipping: { ok: true, methods: [] },
    shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }] }, ...factsOver,
  }
  return computeQuote(input, facts)
}
function complete(basket: Basket) {
  const result = quote(basket)
  assert.ok(result.status === 'complete', JSON.stringify(result.status === 'incomplete' && [result.reasons, result.trace]))
  return result
}
const paid = (basket: Basket) => {
  const result = complete(basket)
  return [result.credit.applied.map((a) => [a.index, a.amount]), result.credit.total, result.amountDue]
}
const step9 = (result: { trace: { step: number; code: string; detail: unknown }[] }) => result.trace.filter((t) => t.step === 9).map((t) => [t.code, t.detail])

test('credit is payment, applied after tax', () => {
  const without = complete({ codes: 0 })
  const result = complete({ facts: { balances: balances(balance(0, '10.00')) } })
  assert.deepEqual(result.credit, { applied: [{ index: 0, amount: '10.00' }], total: '10.00' })
  assert.equal(result.amountDue, '27.69')
  assert.deepEqual(result.totals, without.totals)
  assert.equal(result.totals.grandTotal, '37.69')
  assert.deepEqual(step9(result), [['credit_applied', { index: 0, amount: '10.00' }]])
  assert.ok(!JSON.stringify(result).includes('SECRET'), 'no code in the quote')
})

test('credit never exceeds the total', () => {
  assert.deepEqual(paid({ facts: { balances: balances(balance(0, '50.00')) } }), [[[0, '37.69']], '37.69', '0.00'])
})

test('two credits are used in the order of the codes', () => {
  assert.deepEqual(paid({ codes: 2, facts: { balances: balances(balance(1, '50.00'), balance(0, '10.00')) } }), [[[0, '10.00'], [1, '27.69']], '37.69', '0.00'])
  // Nothing is taken from a credit that is not needed.
  assert.deepEqual(paid({ codes: 2, facts: { balances: balances(balance(0, '50.00'), balance(1, '10.00')) } }), [[[0, '37.69']], '37.69', '0.00'])
})

const eur = (amount: string): Basket => ({
  input: { currency: 'EUR' }, lines: [[amount, 1]],
  facts: {
    fx: { ok: true, rate: '1.173', surchargePercent: '2', asOf: AT }, balances: balances(balance(0, '20.00')),
    shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '0.00', dutiesIncluded: false, source: 'provider' }] },
  },
})

test('a GBP balance in a EUR quote is converted half up', () => {
  // 20.00 x 1.173 x 1.02 = 23.9292
  const big = eur('26.25') // 31.41 EUR, 37.69 with VAT
  assert.deepEqual(paid(big), [[[0, '23.93']], '23.93', '13.76'])
  assert.equal(complete(big).totals.grandTotal, '37.69')
  const small = eur('6.96') // 8.33 EUR, 10.00 with VAT
  assert.deepEqual(paid(small), [[[0, '10.00']], '10.00', '0.00'])
})

test('a balance already in the quote currency is not converted', () => {
  const basket = eur('26.25')
  assert.deepEqual(paid({ ...basket, facts: { ...basket.facts, balances: balances(balance(0, '20.00', 'EUR')) } }), [[[0, '20.00']], '20.00', '17.69'])
})

test('a balance of 0 applies nothing and says so', () => {
  const result = complete({ facts: { balances: balances(balance(0, '0.00')) } })
  assert.deepEqual(result.credit, { applied: [], total: '0.00' })
  assert.equal(result.amountDue, '37.69')
  assert.deepEqual(step9(result), [['credit_empty', { index: 0 }]])
})

const refused = (basket: Basket, code: string, detail: object = {}) => {
  const result = quote(basket)
  assert.ok(result.status === 'incomplete', code)
  assert.deepEqual(result.reasons, ['balance_unavailable'], code)
  assert.equal('amountDue' in result, false)
  assert.equal('credit' in result, false)
  assert.equal('grandTotal' in result.totals, false)
  assert.deepEqual(step9(result), [[code, detail]])
}

test('a balance in a third currency is balance_unavailable', () => {
  const basket = eur('26.25')
  refused({ ...basket, facts: { ...basket.facts, balances: balances(balance(0, '20.00', 'USD')) } }, 'balance_answer_unreadable')
})

test('a balance failure is incomplete', () => {
  refused({ facts: { balances: { ok: false, reason: 'timeout', code: 'woo_unreachable' } } }, 'provider_failed', { provider: 'balances', reason: 'timeout', code: 'woo_unreachable' })
  refused({ facts: { balances: { ok: false, reason: 'error', code: 'Ann, 1 Road' } } }, 'provider_failed', { provider: 'balances', reason: 'error', code: 'other' })
  refused({}, 'balance_not_gathered')
})

test('an accepted credit without a balance in the answer is balance_unavailable', () => {
  refused({ codes: 2, facts: { balances: balances(balance(0, '50.00')) } }, 'balance_missing', { index: 1 })
})

test('a balance answer that cannot be trusted is balance_unavailable', () => {
  const bad: unknown[] = [
    null, 'x', {}, [null], [balance(0, '-1.00')], [balance(0, '1.005')], [balance(0, '')], [balance(0, 'abc')], [balance(1, '1.00')], [balance(-1, '1.00')],
    [balance(0.5, '1.00')], [balance(0, '1.00'), balance(0, '1.00')], [{ index: 0, balance: 5, currency: 'GBP' }], [balance(0, '1.00', 'EUR')],
  ]
  for (const value of bad) refused({ facts: { balances: { ok: true, value: value as BalanceFact[] } } }, 'balance_answer_unreadable')
})

test('no store-credit code means no balance is needed', () => {
  for (const balancesFact of [undefined, { ok: false as const, reason: 'not_requested' as const, code: 'x' }]) {
    const result = complete({ codes: 0, facts: { balances: balancesFact } })
    assert.equal(result.amountDue, '37.69')
    assert.deepEqual(step9(result), [])
  }
  // A code that is no store credit needs none either, and a balance given for it is not used.
  const unknown = complete({ coupons: [{ index: 0, state: 'not_found' }], facts: { balances: balances(balance(0, '10.00')) } })
  assert.equal(unknown.amountDue, '37.69')
})

test('a refused store credit is not spent', () => {
  const expired = { ...credit(0), expiresAt: '2026-01-01T00:00:00.000Z' } as CouponFact
  const result = complete({ coupons: [expired], facts: { balances: balances(balance(0, '10.00')) } })
  assert.equal(result.amountDue, '37.69')
})

test('a balance failure is a reason also where there is no grand total', () => {
  const result = quote({ input: { shippingOptionId: null }, facts: { balances: { ok: false, reason: 'error', code: 'x' } } })
  assert.ok(result.status === 'incomplete')
  assert.deepEqual(result.reasons, ['shipping_not_chosen', 'balance_unavailable'])
})

test('a credit that is not needed says so', () => {
  const two = complete({ codes: 2, facts: { balances: balances(balance(0, '50.00'), balance(1, '10.00')) } })
  assert.deepEqual(step9(two), [['credit_applied', { index: 0, amount: '37.69' }], ['credit_not_needed', { index: 1 }]])
  const nothing = complete({ lines: [['0.00', 1]], facts: { balances: balances(balance(0, '5.00')), shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '0.00', dutiesIncluded: false, source: 'provider' }] } } })
  assert.deepEqual([nothing.totals.grandTotal, nothing.amountDue, step9(nothing)], ['0.00', '0.00', [['credit_not_needed', { index: 0 }]]])
})

test('a conversion at an exact half goes up', () => {
  const result = complete({
    input: { currency: 'EUR' },
    facts: { fx: { ok: true, rate: '1.25', surchargePercent: '10', asOf: AT }, balances: balances(balance(0, '1.00')) },
  })
  assert.equal(result.credit.total, '1.38') // 1.375
})

// Through computeQuote a coupon is not accepted without a rate, so the step is asked directly.
test('a balance that needs a rate that is missing is no_exchange_rate', () => {
  const state = applyCredit(
    { ...emptyState(), acceptedCoupons: [0] },
    { currency: 'EUR', codes: ['X'] } as QuoteInput,
    { baseCurrency: 'GBP', fx: { ok: false }, coupons: [credit(0)], balances: balances(balance(0, '1.00')) },
  )
  assert.deepEqual(state.reasons, ['no_exchange_rate'])
  assert.deepEqual(step9(state), [['balance_rate_missing', { index: 0 }]])
})

test('a provider reason that is not known is not copied, and a missing code is said to be missing', () => {
  refused({ facts: { balances: { ok: false, reason: 'secret text', code: 'x' } as never } }, 'provider_failed', { provider: 'balances', reason: 'other', code: 'x' })
  refused({ facts: { balances: { ok: false, reason: 'error' } as never } }, 'provider_failed', { provider: 'balances', reason: 'error', code: 'missing' })
})
