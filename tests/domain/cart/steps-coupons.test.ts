import assert from 'node:assert/strict'
import test from 'node:test'

import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { displayedSubtotal } from '../../../lib/domain/cart/quote/displayed-subtotal'
import { applyCoupons, couponAmounts, resolveCoupons } from '../../../lib/domain/cart/quote/steps/coupons'
import { applyDiscountRules } from '../../../lib/domain/cart/quote/steps/discount-rules'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import type { CouponFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { DiscountRule } from '../../../lib/domain/cart/rules/types'
import type { TaxRateCandidate } from '../../../lib/tax/resolve-rate'

const PRICED_AT = '2026-12-24T10:00:00.000Z'

const input: QuoteInput = {
  lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: null, pricedAt: PRICED_AT,
}

const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: productId, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, oversellAllowed: false, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
  categoryIdsWithAncestors: over.categoryIdsWithAncestors ?? over.categoryIds ?? [],
})

const vat = (countryCode: string, rate: number): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})

type Found = Extract<CouponFact, { state: 'found' }>
type Spec = Partial<Omit<Found, 'index' | 'state'>>
const found = (over: Spec = {}): Omit<Found, 'index'> => ({
  state: 'found', kind: 'percent', amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null, ...over,
})
const percent = (amount: string, over: Spec = {}) => found({ kind: 'percent', amount, ...over })
const basketOff = (amount: string, over: Spec = {}) => found({ kind: 'fixed_cart', amount, ...over })
const productOff = (amount: string, over: Spec = {}) => found({ kind: 'fixed_product', amount, ...over })
const loyalty = (amount: string, over: Spec = {}) => basketOff(amount, { origin: 'loyalty', ...over })
const credit = (amount: string, over: Spec = {}) => found({ kind: 'store_credit', amount, ...over })
type Coupon = Omit<Found, 'index'> | { state: 'not_found' } | { state: 'unsupported'; why: Extract<CouponFact, { state: 'unsupported' }>['why'] }

/** The shop's 10% as a cart-coupon rule on every line. */
const rule10: DiscountRule = {
  id: '19', priority: 1, exclusive: false, filters: [], conditions: [], modifiedAt: null, applyAs: 'cart_coupon',
  dateFrom: null, dateTo: null, type: 'simple', adjustment: { type: 'percentage', value: '10' },
}

const standard = [product('A', '4.99'), product('B', '12.49')] // 3 x 4.99 and 1 x 12.49: goods 27.46

type Basket = {
  coupons?: Coupon[]
  products?: ProductFact[]
  quantities?: number[]
  rules?: DiscountRule[]
  facts?: Partial<QuoteFacts>
  input?: Partial<QuoteInput>
}

function setup({ coupons = [], products = standard, quantities = products === standard ? [3, 1] : [], rules = [], facts: over, input: inputOver }: Basket) {
  const lines = products.map((p, i) => ({ productId: p.productId, quantity: quantities[i] ?? 1 })).filter((l) => l.quantity > 0)
  const quoteInput: QuoteInput = { ...input, codes: coupons.map((_, i) => `CODE-${i}`), ...inputOver, lines }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules }, taxRates: [vat('GB', 0.2), vat('FR', 0.2)],
    coupons: coupons.map((coupon, index) => ({ index, ...coupon })), ...over,
  }
  return { quoteInput, facts }
}

/** Steps 1 to 3 in the order computeQuote runs them. */
function run(basket: Basket) {
  const { quoteInput, facts } = setup(basket)
  return [applyLines, resolveCoupons, applyDiscountRules, applyCoupons].reduce((state, step) => step(state, quoteInput, facts), emptyState())
}

const couponLines = (basket: Basket) => run(basket).lines.map((l) => l.couponDiscount)
const couponTotal = (basket: Basket) => run(basket).totals.couponDiscountTotal
const rejected = (basket: Basket) => run(basket).rejectedCodes

test('10% coupon', () => {
  const state = run({ coupons: [percent('10')] })
  assert.equal(state.totals.couponDiscountTotal, '2.75')
  assert.deepEqual(state.lines.map((l) => [l.couponDiscount, l.net]), [['1.50', '13.47'], ['1.25', '11.24']])
  assert.deepEqual([state.totals.goodsSubtotal, state.totals.goodsNet], ['27.46', '24.71'])
  assert.deepEqual(state.acceptedCoupons, [0])
  assert.deepEqual(state.reasons, [])
})

test('fixed basket 5.00', () => {
  const state = run({ coupons: [basketOff('5.00')] })
  assert.equal(state.totals.couponDiscountTotal, '5.00')
  assert.deepEqual(state.lines.map((l) => l.couponDiscount), ['3.75', '1.25'])
})

test('a fixed basket amount that does not divide is handed out penny by penny, dearest unit first', () => {
  assert.deepEqual(couponLines({ coupons: [basketOff('1.02')] }), ['0.76', '0.26'])
  assert.deepEqual(couponLines({ coupons: [basketOff('0.03')] }), ['0.02', '0.01'])
})

test('a fixed basket coupon is spread over every line, also when restricted to a product', () => {
  assert.deepEqual(couponLines({ coupons: [basketOff('5.00', { productIds: ['B'] })] }), ['3.75', '1.25'])
})

test('fixed product 1.00 on the first product', () => {
  const state = run({ coupons: [productOff('1.00', { productIds: ['A'] })] })
  assert.deepEqual(state.lines.map((l) => l.couponDiscount), ['3.00', '0.00'])
})

test('a fixed product amount is at most the line', () => {
  assert.deepEqual(couponLines({ coupons: [productOff('9.00')] }), ['14.97', '9.00'])
})

test('two coupons are not sequential', () => {
  assert.equal(couponTotal({ coupons: [percent('10'), percent('20')] }), '8.24')
})

test('fixed product coupons are applied before fixed basket coupons, whatever the order of the codes', () => {
  const coupons = [basketOff('4.00'), productOff('12.49', { productIds: ['B'] })]
  assert.deepEqual(couponLines({ coupons }), ['4.00', '12.49'])
})

test('a coupon never takes more than is left of a line', () => {
  const state = run({ coupons: [productOff('4.00', { productIds: ['A'] }), percent('50')] })
  assert.deepEqual(state.lines.map((l) => [l.couponDiscount, l.net]), [['14.97', '0.00'], ['6.25', '6.24']])
})

test('an ordinary coupon switches the discount rules off', () => {
  const state = run({ coupons: [percent('10')], rules: [rule10] })
  assert.deepEqual([state.totals.couponDiscountTotal, state.totals.ruleDiscountTotal], ['2.75', '0.00'])
  assert.equal(state.ordinaryCouponAccepted, true)
})

test('a rejected coupon leaves the rule in force', () => {
  const state = run({ coupons: [percent('10', { expiresAt: '2026-12-01T00:00:00.000Z' })], rules: [rule10] })
  assert.deepEqual([state.totals.ruleDiscountTotal, state.totals.couponDiscountTotal], ['2.75', '0.00'])
  assert.equal(state.ordinaryCouponAccepted, false)
})

test('a loyalty coupon keeps the rules on', () => {
  const state = run({ coupons: [loyalty('2.00')], rules: [rule10] })
  assert.deepEqual([state.totals.ruleDiscountTotal, state.totals.couponDiscountTotal, state.totals.goodsNet], ['2.75', '2.00', '22.71'])
  assert.equal(state.ordinaryCouponAccepted, false)
})

test('store credit keeps the rules on', () => {
  const state = run({ coupons: [credit('5.00')], rules: [rule10] })
  assert.equal(state.totals.ruleDiscountTotal, '2.75')
  assert.equal(state.ordinaryCouponAccepted, false)
})

test('a loyalty coupon beside a rule coupon takes at most what the rule left', () => {
  const state = run({ coupons: [loyalty('50.00')], rules: [rule10] })
  assert.deepEqual([state.totals.ruleDiscountTotal, state.totals.couponDiscountTotal, state.totals.goodsNet], ['2.75', '24.71', '0.00'])
  assert.deepEqual(state.lines.map((l) => l.net), ['0.00', '0.00'])
})

test('a percent coupon rounds an exact half down', () => {
  assert.equal(couponTotal({ coupons: [percent('5')], products: [product('A', '2.50')] }), '0.12')
})

test('the split follows the shop', () => {
  const state = run({ coupons: [percent('5')], products: [product('A', '29.68'), product('B', '20.86')] })
  assert.equal(state.totals.couponDiscountTotal, '2.53')
  assert.deepEqual(state.lines.map((l) => l.couponDiscount), ['1.49', '1.04'])
})

const eur = { input: { currency: 'EUR' }, facts: { fx: { ok: true as const, rate: '1.17300000', surchargePercent: '2', asOf: PRICED_AT } } }

test('a fixed coupon is converted, unless it holds a value for the currency', () => {
  assert.equal(couponTotal({ ...eur, coupons: [basketOff('5.00')] }), '5.98')
  const own = { EUR: { amount: '6.00', minimumSpend: null, maximumSpend: null } }
  assert.equal(couponTotal({ ...eur, coupons: [basketOff('5.00', { perCurrency: own })] }), '6.00')
})

test('a percentage is never converted', () => {
  const own = { EUR: { amount: '50', minimumSpend: null, maximumSpend: null } }
  const { quoteInput, facts } = setup({ ...eur })
  assert.equal(couponAmounts({ index: 0, ...percent('10', { perCurrency: own }) }, quoteInput, facts).amount, '10')
})

test('minimum and maximum spend are converted, and a value of the currency is used as it is', () => {
  const { quoteInput, facts } = setup({ ...eur })
  const fact = (over: Spec) => couponAmounts({ index: 0, ...basketOff('5.00', over) }, quoteInput, facts)
  assert.deepEqual(fact({ minimumSpend: '30.00' }), { amount: '5.98', minimumSpend: '35.89', maximumSpend: null })
  const perCurrency = { EUR: { amount: null, minimumSpend: '36.00', maximumSpend: '40.00' } }
  assert.deepEqual(fact({ minimumSpend: '30.00', perCurrency }), { amount: '5.98', minimumSpend: '36.00', maximumSpend: '40.00' })
  assert.deepEqual(fact({ minimumSpend: '0', maximumSpend: '0.00' }), { amount: '5.98', minimumSpend: null, maximumSpend: null })
})

test('a coupon without a usable rate is not applied', () => {
  const state = run({ coupons: [basketOff('5.00')], input: { currency: 'EUR' } })
  assert.ok(state.reasons.includes('no_exchange_rate'))
  assert.deepEqual(state.acceptedCoupons, [])
  assert.deepEqual(state.rejectedCodes, [])
})

test('store credit is not a discount and is kept for step 9', () => {
  const state = run({ coupons: [credit('5.00')] })
  assert.equal(state.totals.couponDiscountTotal, '0.00')
  assert.deepEqual(state.acceptedCoupons, [0])
  assert.deepEqual(state.rejectedCodes, [])
})

test('expired, minimum spend not met and restricted to another product are rejected and take nothing off', () => {
  const cases: [string, Coupon][] = [
    ['expired', percent('10', { expiresAt: '2026-12-24T09:59:59.000Z' })],
    ['minimum_spend', percent('10', { minimumSpend: '33.00' })],
    ['not_applicable', percent('10', { productIds: ['Z'] })],
  ]
  for (const [reason, coupon] of cases) {
    const state = run({ coupons: [coupon] })
    assert.deepEqual(state.rejectedCodes, [{ index: 0, reason }], reason)
    assert.equal(state.totals.couponDiscountTotal, '0.00', reason)
    assert.deepEqual(state.acceptedCoupons, [], reason)
    assert.deepEqual(state.reasons, [], reason)
  }
  assert.deepEqual(rejected({ coupons: [percent('10', { expiresAt: PRICED_AT })] }), [])
})

test('an expiry that cannot be read is unsupported', () => {
  assert.deepEqual(run({ coupons: [percent('10', { expiresAt: 'soon' })] }).reasons, ['unsupported_coupon'])
})

test('fixed basket 50.00 on a 27.46 basket stops at the goods and leaves shipping alone', () => {
  const { quoteInput, facts } = setup({ coupons: [basketOff('50.00')] })
  const priced = [applyLines, resolveCoupons, applyDiscountRules].reduce((state, step) => step(state, quoteInput, facts), emptyState())
  const state = applyCoupons({ ...priced, totals: { shippingNet: '3.95' } }, quoteInput, facts)
  assert.deepEqual([state.totals.couponDiscountTotal, state.totals.goodsNet, state.totals.shippingNet], ['27.46', '0.00', '3.95'])
})

test('the minimum spend includes VAT', () => {
  assert.equal(couponTotal({ coupons: [percent('10', { minimumSpend: '30.00' })] }), '2.75')
  assert.deepEqual(rejected({ coupons: [percent('10', { maximumSpend: '30.00' })] }), [{ index: 0, reason: 'maximum_spend' }])
  // 27.46 x 1.2 = 32.952, compared without rounding, as the shop does.
  assert.deepEqual(rejected({ coupons: [percent('10', { minimumSpend: '32.95', maximumSpend: '32.96' })] }), [])
  assert.deepEqual(rejected({ coupons: [percent('10', { minimumSpend: '32.96' })] }), [{ index: 0, reason: 'minimum_spend' }])
  assert.deepEqual(rejected({ coupons: [percent('10', { maximumSpend: '32.95' })] }), [{ index: 0, reason: 'maximum_spend' }])
})

test('the displayed subtotal takes the destination rate, per line where the shop rounds per line', () => {
  const subtotal = (basket: Basket) => {
    const { quoteInput, facts } = setup(basket)
    return displayedSubtotal(applyLines(emptyState(), quoteInput, facts), quoteInput, facts)
  }
  assert.equal(subtotal({}), '32.95')
  assert.equal(subtotal({ input: { shipTo: { country: 'US' } } }), '27.46')
  const three = { products: ['A', 'B', 'C'].map((id) => product(id, '1.11')) }
  assert.equal(subtotal(three), '4.00') // 3.33 x 1.2 = 3.996
  assert.equal(subtotal({ ...three, facts: { vatRounding: 'per_line' } }), '3.99') // 3 x (1.11 + 0.22)
  assert.equal(subtotal({ products: [product('A', '10.00', { taxCategory: 'ZERO' })] }), '10.00')
})

test('no VAT is added for an EU business with a valid identifier', () => {
  const basket = (over: Basket) => rejected({ coupons: [percent('10', { minimumSpend: '30.00' })], input: { customerType: 'business', shipTo: { country: 'FR' } }, ...over })
  assert.deepEqual(basket({ facts: { businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'FR1' } } } }), [{ index: 0, reason: 'minimum_spend' }])
  assert.deepEqual(basket({ facts: { businessId: { state: 'unavailable' } } }), [])
  // Outside the EU the identifier removes nothing.
  assert.deepEqual(basket({ facts: { businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'FR1' } } }, input: { customerType: 'business' } }), [])
})

test('the subtotal for a coupon leaves the cart-coupon rule out and takes a price-change rule in', () => {
  const half: DiscountRule = { ...rule10, applyAs: 'price', type: 'simple', adjustment: { type: 'percentage', value: '50' } }
  assert.deepEqual(rejected({ coupons: [loyalty('2.00', { minimumSpend: '32.00' })], rules: [rule10] }), [])
  assert.deepEqual(rejected({ coupons: [loyalty('2.00', { minimumSpend: '30.00' })], rules: [half] }), [{ index: 0, reason: 'minimum_spend' }])
  // An ordinary coupon switches that rule off, so it is judged on the basket without it.
  assert.deepEqual(rejected({ coupons: [percent('10', { minimumSpend: '30.00' })], rules: [half] }), [])
  // And a loyalty coupon beside an accepted ordinary one is judged without the rules too.
  assert.deepEqual(rejected({ coupons: [loyalty('2.00', { minimumSpend: '30.00' }), percent('10')], rules: [half] }), [])
})

test('not_found is rejected, not an error', () => {
  const state = run({ coupons: [{ state: 'not_found' }, percent('10')] })
  assert.deepEqual(state.rejectedCodes, [{ index: 0, reason: 'not_found' }])
  assert.deepEqual(state.reasons, [])
  assert.equal(state.totals.couponDiscountTotal, '2.75')
})

test('a free-shipping coupon is accepted', () => {
  const state = run({ coupons: [percent('10', { freeShipping: true })] })
  assert.equal(state.totals.couponDiscountTotal, '2.75')
  assert.equal(state.freeShippingByCoupon, true)

  const nothingOff = run({ coupons: [basketOff('0', { freeShipping: true })], rules: [rule10] })
  assert.deepEqual([nothingOff.totals.couponDiscountTotal, nothingOff.totals.ruleDiscountTotal], ['0.00', '0.00'])
  assert.deepEqual([nothingOff.freeShippingByCoupon, nothingOff.ordinaryCouponAccepted, nothingOff.rejectedCodes], [true, true, []])

  assert.equal(run({ coupons: [percent('10', { freeShipping: true, minimumSpend: '99.00' })] }).freeShippingByCoupon, false)
})

test('unsupported, usage limit reached and email restricted make the quote incomplete', () => {
  const cases: Coupon[] = [{ state: 'unsupported', why: 'discount_type' }, percent('10', { usageLimitReached: true }), percent('10', { emailRestricted: true })]
  for (const coupon of cases) {
    const state = run({ coupons: [coupon], rules: [rule10] })
    assert.deepEqual(state.reasons, ['unsupported_coupon'])
    assert.deepEqual([state.totals.couponDiscountTotal, state.acceptedCoupons, state.rejectedCodes], ['0.00', [], []])
  }
})

test('an e-mail restriction on a coupon that is rejected anyway rejects it', () => {
  const state = run({ coupons: [percent('10', { emailRestricted: true, minimumSpend: '99.00' })] })
  assert.deepEqual([state.rejectedCodes, state.reasons], [[{ index: 0, reason: 'minimum_spend' }], []])
})

test('an e-mail restriction on store credit does not make the quote incomplete', () => {
  const state = run({ coupons: [credit('5.00', { emailRestricted: true })] })
  assert.deepEqual([state.reasons, state.acceptedCoupons], [[], [0]])
  assert.deepEqual(state.trace.filter((t) => t.step === 3), [{ step: 3, code: 'credit_email_restricted', detail: { index: 0 } }])
})

test('a code without a fact is not read as no coupon', () => {
  const state = run({ input: { codes: ['X'] } })
  assert.deepEqual(state.reasons, ['unsupported_coupon'])
})

test('the same code twice counts once', () => {
  const state = run({ coupons: [percent('10'), percent('10')], input: { codes: ['Save10', 'SAVE10 '] } })
  assert.deepEqual(state.rejectedCodes, [{ index: 1, reason: 'already_applied' }])
  assert.equal(state.totals.couponDiscountTotal, '2.75')
})

test('a percent coupon takes only the products it is for', () => {
  const lines = (over: Spec, products = standard) => couponLines({ coupons: [percent('10', over)], products, quantities: [3, 1] })
  assert.deepEqual(lines({ productIds: ['B'] }), ['0.00', '1.25'])
  assert.deepEqual(lines({ excludedProductIds: ['B'] }), ['1.50', '0.00'])
  const inCategories = [product('A', '4.99', { categoryIds: ['c1'] }), product('B', '12.49', { categoryIds: ['c2'] })]
  assert.deepEqual(lines({ categoryIds: ['c2'] }, inCategories), ['0.00', '1.25'])
  assert.deepEqual(lines({ excludedCategoryIds: ['c2'] }, inCategories), ['1.50', '0.00'])
  const variants = [product('A', '4.99'), product('B', '12.49', { parentProductId: 'P' })]
  assert.deepEqual(lines({ productIds: ['P'] }, variants), ['0.00', '1.25'])
  const onSale = [product('A', '4.99'), product('B', '20.00', { salePriceBase: '12.49' })]
  assert.deepEqual(lines({ excludeSaleItems: true }, onSale), ['1.50', '0.00'])
})

test('a coupon with nothing it applies to is not_applicable', () => {
  const sale = [product('A', '20.00', { salePriceBase: '10.00', categoryIds: ['c1'] }), product('B', '10.00')]
  const reasons = (coupon: Coupon) => rejected({ coupons: [coupon], products: sale }).map((r) => r.reason)
  assert.deepEqual(reasons(percent('10', { categoryIds: ['c9'] })), ['not_applicable'])
  assert.deepEqual(reasons(percent('10', { categoryIds: ['c1'], excludeSaleItems: true })), ['not_applicable'])
  assert.deepEqual(reasons(percent('10', { excludedProductIds: ['A', 'B'] })), ['not_applicable'])
  // A basket coupon is refused by one excluded line, a product coupon only leaves that line out.
  assert.deepEqual(reasons(basketOff('1.00', { excludedProductIds: ['B'] })), ['not_applicable'])
  assert.deepEqual(reasons(basketOff('1.00', { excludedCategoryIds: ['c1'] })), ['not_applicable'])
  assert.deepEqual(reasons(basketOff('1.00', { excludeSaleItems: true })), ['not_applicable'])
  assert.deepEqual(reasons(percent('10', { excludedProductIds: ['B'] })), [])
})

test('individual use keeps one ordinary coupon, and never removes loyalty coupons or store credit', () => {
  const only = percent('10', { individualUse: true })
  const later = run({ coupons: [only, percent('20')] })
  assert.deepEqual([later.rejectedCodes, later.acceptedCoupons], [[{ index: 1, reason: 'individual_use' }], [0]])
  const earlier = run({ coupons: [percent('20'), only] })
  assert.deepEqual([earlier.rejectedCodes, earlier.acceptedCoupons], [[{ index: 0, reason: 'individual_use' }], [1]])
  const combined = run({ coupons: [loyalty('1.00'), only, credit('5.00', { individualUse: true }), loyalty('1.00', { individualUse: true })] })
  assert.deepEqual([combined.rejectedCodes, combined.acceptedCoupons], [[], [0, 1, 2, 3]])
  assert.equal(combined.totals.couponDiscountTotal, '4.75')
})

test('an individual-use coupon that is not valid removes nothing', () => {
  const state = run({ coupons: [percent('20'), percent('10', { individualUse: true, minimumSpend: '99.00' })] })
  assert.deepEqual(state.acceptedCoupons, [0])
})

test('computeQuote resolves coupons before the rules, and no code reaches the quote', () => {
  const { quoteInput, facts } = setup({ coupons: [percent('10'), percent('10', { productIds: ['Z'] })], rules: [rule10], input: { codes: ['SECRET-ONE', 'SECRET-TWO'] } })
  const quote = computeQuote(quoteInput, facts)
  assert.deepEqual([quote.totals.couponDiscountTotal, quote.totals.ruleDiscountTotal], ['2.75', '0.00'])
  assert.deepEqual(quote.rejectedCodes, [{ index: 1, reason: 'not_applicable' }])
  assert.ok(!JSON.stringify(quote).includes('SECRET'))
})

test('the reason of an unsupported coupon reaches the trace only as one of the known words', () => {
  const why = (given: string) => {
    const coupon = { state: 'unsupported', why: given } as unknown as Coupon
    return run({ coupons: [coupon] }).trace.find((t) => t.code === 'coupon_unsupported')?.detail.why
  }
  for (const known of ['discount_type', 'item_limit', 'per_user_limit', 'other', 'not_readable']) assert.equal(why(known), known)
  for (const unknown of ['coupon SECRET-ONE is odd', 'toString', '']) assert.equal(why(unknown), 'other')
})

test('a code that is not found is listed also when there is no exchange rate', () => {
  const state = run({ coupons: [basketOff('5.00'), { state: 'not_found' }], input: { currency: 'EUR' } })
  assert.deepEqual(state.rejectedCodes, [{ index: 1, reason: 'not_found' }])
  assert.ok(state.reasons.includes('no_exchange_rate'))
  assert.deepEqual(state.acceptedCoupons, [])
})

const applications = (basket: Basket) => run(basket).trace.filter((t) => t.code === 'coupon_applied').map((t) => t.detail)

test('every applied coupon leaves a trace entry with what it took', () => {
  assert.deepEqual(applications({ coupons: [basketOff('5.00'), percent('10'), credit('1.00')] }), [
    { index: 1, amount: '2.75' },
    { index: 0, amount: '5.00' },
  ])
})

test('of two coupons of one type the smaller amount applies first', () => {
  const coupons = [productOff('4.00'), productOff('3.00')]
  assert.deepEqual(applications({ coupons, products: [product('A', '5.00')] }), [
    { index: 1, amount: '3.00' },
    { index: 0, amount: '2.00' },
  ])
})

test('a loyalty percent coupon beside a cart-coupon rule works on the price before both', () => {
  const state = run({ coupons: [percent('10', { origin: 'loyalty' })], rules: [rule10] })
  assert.deepEqual(state.lines.map((l) => [l.ruleDiscount, l.couponDiscount, l.net]), [['1.50', '1.50', '11.97'], ['1.25', '1.25', '9.99']])
  assert.deepEqual([state.totals.ruleDiscountTotal, state.totals.couponDiscountTotal, state.totals.goodsNet], ['2.75', '2.75', '21.96'])
})

test('a loyalty fixed-product coupon beside a cart-coupon rule takes at most what the rule left', () => {
  const each = (amount: string) => run({ coupons: [productOff(amount, { origin: 'loyalty', productIds: ['A'] })], rules: [rule10] })
  assert.deepEqual(each('1.00').lines.map((l) => [l.ruleDiscount, l.couponDiscount, l.net]), [['1.50', '3.00', '10.47'], ['1.25', '0.00', '11.24']])
  assert.deepEqual(each('4.99').lines.map((l) => [l.ruleDiscount, l.couponDiscount, l.net]), [['1.50', '13.47', '0.00'], ['1.25', '0.00', '11.24']])
})

test('a negative amount takes nothing and a percentage over 100 takes the goods', () => {
  for (const coupon of [percent('-10'), basketOff('-5.00'), productOff('-1.00')]) assert.equal(couponTotal({ coupons: [coupon] }), '0.00', coupon.state)
  assert.deepEqual(couponLines({ coupons: [percent('150')] }), ['14.97', '12.49'])
})

test('pennies left over go to the earlier of two lines with the same unit price', () => {
  assert.deepEqual(couponLines({ coupons: [basketOff('1.01')], products: [product('A', '5.00'), product('B', '5.00')] }), ['0.51', '0.50'])
  assert.deepEqual(couponLines({ coupons: [percent('10')], products: [product('A', '0.15'), product('B', '0.15')] }), ['0.02', '0.01'])
})

test('the steps do not change the state they were given', () => {
  const { quoteInput, facts } = setup({ coupons: [percent('10')], rules: [rule10] })
  const priced = applyLines(emptyState(), quoteInput, facts)
  const before = structuredClone(priced)
  const resolved = resolveCoupons(priced, quoteInput, facts)
  assert.deepEqual(priced, before)
  const beforeApply = structuredClone(resolved)
  applyCoupons(resolved, quoteInput, facts)
  assert.deepEqual(resolved, beforeApply)
})

test('a coupon or a rule that brings a product with a price to 0 is no refusal', () => {
  const rule100: DiscountRule = { ...rule10, adjustment: { type: 'percentage', value: '100' } }
  for (const basket of [{ coupons: [percent('100')] }, { rules: [rule100] }]) {
    const state = run({ ...basket, products: [product('A', '4.99')] })
    assert.deepEqual([state.lines.map((l) => [l.unitPrice, l.net]), state.reasons], [[['4.99', '0.00']], []], JSON.stringify(basket))
  }
})
