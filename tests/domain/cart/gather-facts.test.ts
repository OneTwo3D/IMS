import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { fixedBalances, fixedBusinessId, fixedDuty, fixedShipping } from '../../../lib/domain/cart/providers/test-providers'
import type { DutyQuote } from '../../../lib/domain/cart/providers/types'
import type { WooCatalogue } from '../../../lib/domain/cart/providers/woo-catalogue'
import { computeQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { couponNeedsTerms, gatherQuoteFacts, quote, ruleNeedsTerms, type QuoteDeps, readProducts } from '../../../lib/domain/cart/quote/gather-facts'
import type { CouponFact, Quote, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { DiscountRule } from '../../../lib/domain/cart/rules/types'
import { Prisma } from '../../../app/generated/prisma/client'

/** The gathering with a stand-in for the database; tests/db/cart-gather-facts.test.ts runs it against a real one. */

const AT = '2026-12-01T10:00:00.000Z'
const dec = (value: string) => new Prisma.Decimal(value)

const input: QuoteInput = {
  lines: [{ productId: 'p1', quantity: 2 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'A', pricedAt: AT,
}

type Row = Record<string, unknown>
const row = (id: string, over: Row = {}): Row => ({
  id, sku: `SKU-${id}`, name: id, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', active: true, parentId: null,
  salesPriceBase: dec('100'), salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  hsCode: '847780', countryOfOrigin: 'GB', weight: dec('0.5'), soldFree: false, depthCm: dec('10'), widthCm: dec('20'), heightCm: dec('30'), ...over,
})

const vatRow = (countryCode: string, rate: string) => ({
  id: `vat-${countryCode}`, name: `${countryCode.toUpperCase()} VAT`, rate: dec(rate), accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'BOTH', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})
const RATES = [vatRow('gb', '0.2'), vatRow('de', '0.19'), vatRow('es', '0.21'), vatRow('no', '0.25')]
const FX: Record<string, string> = { EUR: '1.173', NOK: '13.5', USD: '1.25' }

function fakeDb(products: Row[], settings: Record<string, string> = {}, pinned = false) {
  const fxRows = Object.entries(FX).map(([toCurrency, rate], i) => ({ fromCurrency: 'GBP', toCurrency, rate: dec(rate), fetchedAt: new Date('2026-11-30T00:00:00Z'), source: 'manual', manualOverride: pinned, seq: BigInt(i) }))
  return {
    product: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => products.filter((p) => where.id.in.includes(p.id as string)) },
    // The query is asserted, not imitated: the database test runs it for real, and only where that suite is enabled.
    taxRate: {
      findMany: async (args: { where: unknown; orderBy: unknown; select: { components: { where: unknown; orderBy: unknown } } }) => {
        assert.deepEqual(args.where, { active: true, usedFor: { in: ['SALES', 'BOTH'] } })
        assert.deepEqual(args.orderBy, [{ countryCode: 'asc' }, { taxCategory: 'asc' }, { name: 'asc' }, { id: 'asc' }])
        assert.deepEqual([args.select.components.where, args.select.components.orderBy], [{ active: true }, [{ sortOrder: 'asc' }, { name: 'asc' }]])
        return RATES
      },
    },
    organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (Object.hasOwn(settings, where.key) ? { key: where.key, value: settings[where.key] } : null),
      findMany: async () => [],
    },
    fxRate: {
      groupBy: async ({ where }: { where: { toCurrency: { in: string[] } } }) => fxRows.filter((r) => where.toCurrency.in.includes(r.toCurrency)).map((r) => ({ toCurrency: r.toCurrency, _max: { fetchedAt: r.fetchedAt } })),
      findMany: async () => fxRows,
    },
  } as unknown as QuoteDeps['db']
}

const catalogue = (ids: string[]): WooCatalogue => ({
  maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set() },
  termsByProductId: new Map(ids.map((id) => [id, { categoryIds: ['c1'], categoryIdsWithAncestors: ['c1', 'c0'], brandIds: ['b1'], originCodes: null, shippingClass: null, virtual: false }])),
})

const coupon = (index: number, over: Partial<Extract<CouponFact, { state: 'found' }>> = {}): CouponFact => ({
  index, state: 'found', kind: 'percent', amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false,
  origin: 'ordinary', perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null, ...over,
})

const rule = (over: Partial<DiscountRule> = {}): DiscountRule => ({
  id: '1', priority: 10, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, applyAs: 'price', dateFrom: null, dateTo: null,
  type: 'simple', adjustment: { type: 'percentage', value: '10' }, ...over,
} as DiscountRule)

const DUTY: DutyQuote = { state: 'usable', duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }
const option = { id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' as const }

type Setup = {
  products?: Row[]; settings?: Record<string, string>; rules?: DiscountRule[]; coupons?: CouponFact[]; known?: string[]; deps?: Partial<QuoteDeps>
}

function setup({ products = [row('p1')], settings, rules = [], coupons = [], known, deps: over }: Setup = {}) {
  const calls = { catalogue: 0, rules: [] as Date[], coupons: [] as string[][], roles: 0 }
  const shipping = fixedShipping([option])
  const duty = fixedDuty(DUTY)
  const balances = fixedBalances([])
  const businessIds = fixedBusinessId({ state: 'valid', identifier: { kind: 'vat_number', value: 'DE1' } })
  const deps: QuoteDeps = {
    db: fakeDb(products, settings), shipping, duty, balances, businessIds,
    catalogue: async () => { calls.catalogue++; return { ok: true, value: catalogue(known ?? products.map((p) => p.id as string)) } },
    rules: async (at) => { calls.rules.push(at); return { ok: true, rules } },
    coupons: async (codes) => { calls.coupons.push(codes); return coupons },
    roles: async () => { calls.roles++; return ['customer'] },
    dutyConfig: async () => ({ ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }),
    euFeeConfig: async () => ({}),
    ...over,
  }
  const providerCalls = () => [shipping.calls.length, duty.calls.length, balances.calls.length, businessIds.calls.length]
  return { deps, calls, shipping, duty, balances, businessIds, providerCalls }
}

const complete = (result: Quote) => {
  assert.ok(result.status === 'complete', JSON.stringify(result.status === 'incomplete' && [result.reasons, result.trace]))
  return result
}
const incomplete = (result: Quote) => {
  assert.ok(result.status === 'incomplete')
  return result
}
const to = (country: string, over: Partial<QuoteInput> = {}): QuoteInput => ({ ...input, shipTo: { country }, ...over })

test('gathers the facts of a GB basket and calls neither duty nor business id', async () => {
  const s = setup()
  const facts = await gatherQuoteFacts({ ...input, customerType: 'business', vatNumber: 'GB1' }, s.deps)
  assert.equal(facts.baseCurrency, 'GBP')
  assert.deepEqual(facts.fx, { ok: true, rate: '1', surchargePercent: '0', asOf: AT })
  assert.equal(facts.thresholdFx, undefined)
  assert.deepEqual(facts.businessId, { state: 'not_checked' })
  assert.deepEqual(facts.customerRoles, [])
  assert.equal(facts.coupons, undefined)
  assert.equal(facts.vatRounding, 'at_subtotal')
  assert.deepEqual(facts.freeShipping, { ok: true, methods: [] })
  assert.deepEqual(facts.duty, { ok: false, reason: 'not_requested', code: 'not_requested' })
  assert.deepEqual(facts.balances, { ok: false, reason: 'not_requested', code: 'not_requested' })
  assert.deepEqual(facts.products, [{
    productId: 'p1', sku: 'SKU-p1', name: 'p1', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: '100', salePriceBase: null,
    salesPriceTaxInclusive: false, taxCategory: 'STANDARD', parentProductId: null, categoryIds: ['c1'], categoryIdsWithAncestors: ['c1', 'c0'], brandIds: ['b1'],
    hsCodes: ['847780'], countryOfOrigin: 'GB', weightKg: '0.5', soldFree: false, lengthCm: '10', widthCm: '20', heightCm: '30',
    shippingClass: null, originCodes: null, isBackorder: false, virtual: false, giftCard: null,
  }])
  assert.deepEqual(s.providerCalls(), [1, 0, 0, 0])
  assert.deepEqual([s.calls.catalogue, s.calls.rules.map((d) => d.toISOString()), s.calls.coupons, s.calls.roles], [1, [AT], [], 0])
  assert.equal(complete(computeQuote({ ...input, customerType: 'business' }, facts)).totals.grandTotal, '244.74')
})

test('a product is sellable only when its status allows it and it is active; blank customs text is none; a variant takes what it lacks from its parent', async () => {
  const parent = row('par', { type: 'VARIABLE', hsCode: '391690', countryOfOrigin: 'DE', weight: dec('2'), depthCm: dec('1'), widthCm: dec('2'), heightCm: dec('3') })
  const variant = row('v', { type: 'VARIANT', parentId: 'par', hsCode: '  ', countryOfOrigin: null, weight: null, depthCm: null, widthCm: dec('9'), heightCm: null })
  const products = [variant, parent, row('off', { active: false, hsCode: null, countryOfOrigin: ' ' }), row('draft', { lifecycleStatus: 'DRAFT' }), row('eol', { lifecycleStatus: 'EOL' })]
  const lines = ['v', 'off', 'draft', 'eol', 'gone', 'v'].map((productId) => ({ productId, quantity: 1 }))
  const facts = await gatherQuoteFacts({ ...input, lines }, setup({ products }).deps)
  const byId = new Map(facts.products!.map((p) => [p.productId, p]))
  assert.deepEqual([...byId.keys()].sort(), ['draft', 'eol', 'off', 'par', 'v'])
  assert.deepEqual([byId.get('off')!.sellable, byId.get('draft')!.sellable, byId.get('eol')!.sellable], [false, false, true])
  assert.deepEqual([byId.get('off')!.hsCodes, byId.get('off')!.countryOfOrigin], [[], null])
  const v = byId.get('v')!
  assert.deepEqual([v.parentProductId, v.hsCodes, v.countryOfOrigin, v.weightKg, v.lengthCm, v.widthCm, v.heightCm], ['par', ['391690'], 'DE', '2', '1', '9', '3'])
})

test('an unreadable pricing instant is refused before any call', async () => {
  const s = setup({ deps: { db: {} as QuoteDeps['db'] } })
  await assert.rejects(gatherQuoteFacts({ ...input, pricedAt: 'soon' }, s.deps), /pricing instant/)
  assert.deepEqual([s.calls.catalogue, s.calls.rules.length, s.providerCalls()], [0, 0, [0, 0, 0, 0]])
})

test('the fx fact is the plain rate as stored with the surcharge of the currency', async () => {
  const s = setup({ settings: { cart_currency_surcharges: '{"EUR":"2"}' } })
  const eur = await gatherQuoteFacts({ ...input, currency: 'EUR' }, s.deps)
  assert.deepEqual(eur.fx, { ok: true, rate: '1.17300000', surchargePercent: '2', asOf: '2026-11-30T00:00:00.000Z' })
  assert.deepEqual((await gatherQuoteFacts({ ...input, currency: 'USD' }, s.deps)).fx, { ok: true, rate: '1.25000000', surchargePercent: '0', asOf: '2026-11-30T00:00:00.000Z' })
  assert.deepEqual((await gatherQuoteFacts({ ...input, currency: 'CHF' }, s.deps)).fx, { ok: false })
  const bad = setup({ settings: { cart_currency_surcharges: 'nonsense' } })
  assert.deepEqual((await gatherQuoteFacts({ ...input, currency: 'EUR' }, bad.deps)).fx, { ok: false })
  assert.equal((await gatherQuoteFacts(input, bad.deps)).fx!.ok, true)
})

test('an exchange rate more than 7 days older than the pricing instant is no rate, unless it is pinned by hand', async () => {
  // The rows are of 30 November, midnight.
  const at = (pricedAt: string, currency: string, over: Setup = {}) => gatherQuoteFacts(to('DE', { currency, pricedAt }), setup(over).deps)
  const exactly = await at('2026-12-07T00:00:00.000Z', 'USD')
  assert.deepEqual([exactly.fx!.ok, exactly.thresholdFx!.ok], [true, true])
  const older = await at('2026-12-07T00:00:00.001Z', 'USD')
  assert.deepEqual([older.fx, older.thresholdFx], [{ ok: false }, { ok: false }])
  assert.equal((await at('2027-03-01T00:00:00.000Z', 'GBP')).fx!.ok, true, 'the base currency needs no rate')
  const pinned = { deps: { db: fakeDb([row('p1')], {}, true) } }
  assert.equal((await at('2027-03-01T00:00:00.000Z', 'USD', pinned)).fx!.ok, true)
  const result = incomplete(await quote({ ...input, currency: 'USD', pricedAt: '2026-12-08T00:00:00.000Z' }, setup().deps))
  assert.ok(result.reasons.includes('no_exchange_rate'))
})

test('the threshold rate comes from the two base rates, without the surcharge', async () => {
  const s = setup({ settings: { cart_currency_surcharges: '{"EUR":"2"}' } })
  const rate = async (country: string, currency: string) => (await gatherQuoteFacts(to(country, { currency }), s.deps)).thresholdFx
  // With the date of the older rate and where the rates came from: what an order's VAT stamp records.
  const stored = '2026-11-30T00:00:00.000Z'
  assert.deepEqual(await rate('NO', 'EUR'), { ok: true, currency: 'NOK', rate: new Prisma.Decimal('13.5').div('1.173').toFixed(), asOf: stored, source: 'fx_rates:manual+manual' })
  assert.deepEqual(await rate('DE', 'GBP'), { ok: true, currency: 'EUR', rate: '1.173', asOf: stored, source: 'fx_rates:manual+base' })
  assert.deepEqual(await rate('MC', 'EUR'), { ok: true, currency: 'EUR', rate: '1', asOf: input.pricedAt, source: 'same_currency' })
  assert.deepEqual(await rate('NO', 'NOK'), { ok: true, currency: 'NOK', rate: '1', asOf: input.pricedAt, source: 'same_currency' })
  assert.deepEqual(await rate('DE', 'CHF'), { ok: false })
  assert.equal(await rate('US', 'EUR'), undefined)
})

test('a business to the EU with an identifier is checked before shipping is asked', async () => {
  const s = setup()
  const business = to('DE', { customerType: 'business', vatNumber: 'DE1' })
  const facts = await gatherQuoteFacts(business, s.deps)
  assert.deepEqual(s.businessIds.calls, [{ vatNumber: 'DE1', eori: null, country: 'DE' }])
  assert.equal(facts.businessId!.state, 'valid')
  assert.equal(s.shipping.calls[0]!.vatNumberForRates, 'DE1')
  for (const other of [to('DE', { customerType: 'business', vatNumber: ' ' }), to('MC', { customerType: 'business', vatNumber: 'FR1' }), to('DE', { vatNumber: 'DE1' })]) {
    assert.deepEqual((await gatherQuoteFacts(other, s.deps)).businessId, { state: 'not_checked' })
  }
  assert.equal(s.businessIds.calls.length, 1)
  const thrown = setup({ deps: { businessIds: { check: () => Promise.reject('DE1') } } })
  assert.deepEqual((await gatherQuoteFacts(business, thrown.deps)).businessId, { state: 'unavailable' })
})

test('duty is asked only for a delivery duty paid that needs a quote', async () => {
  const dear = [row('p1', { salesPriceBase: dec('900') })]
  const asked = async (given: QuoteInput, over: Setup = {}) => {
    const s = setup({ products: dear, ...over })
    await gatherQuoteFacts(given, s.deps)
    return s.duty.calls.length
  }
  assert.equal(await asked(to('DE')), 1)
  assert.equal(await asked(to('US')), 1)
  assert.equal(await asked(to('CA')), 0, 'delivered duty unpaid')
  assert.equal(await asked(to('DE'), { products: [row('p1', { salesPriceBase: dec('10') })] }), 0, 'flat rate')
  assert.equal(await asked(to('DE', { shippingOptionId: null })), 0)
  assert.equal(await asked(to('DE'), { deps: { shipping: fixedShipping([{ ...option, dutiesIncluded: true }]) } }), 0)
  assert.equal(await asked(to('DE'), { deps: { euFeeConfig: undefined } }), 0, 'the duty step cannot use an answer')
  assert.equal(await asked(to('US'), { deps: { dutyConfig: () => Promise.reject(new Error('x')) } }), 0)
})

test('duty and fee settings that are absent or cannot be read are left out', async () => {
  const s = setup({ deps: { euFeeConfig: async () => { throw new Error('x') }, dutyConfig: undefined } })
  const facts = await gatherQuoteFacts(to('DE'), s.deps)
  assert.equal('euFeeConfig' in facts, false)
  assert.equal('dutyConfig' in facts, false)
})

test('an override replaces the fact and its source is not called; undefined is no override', async () => {
  const shipping = { ok: true as const, value: [{ ...option, net: '1.00' }] }
  const s = setup({ deps: { overrides: { shipping, rules: undefined, vatRounding: 'per_line', customerRoles: ['b2b'], catalogue: undefined } as never } })
  const facts = await gatherQuoteFacts({ ...input, customer: { kind: 'customer', customerId: 'c' } }, s.deps)
  assert.equal(facts.shipping, shipping)
  assert.deepEqual([facts.vatRounding, facts.customerRoles, s.shipping.calls.length, s.calls.roles, s.calls.rules.length], ['per_line', ['b2b'], 0, 0, 1])
})

test('overridden facts are not gathered at all', async () => {
  const first = await gatherQuoteFacts(to('DE', { codes: ['X'] }), setup({ coupons: [coupon(0)] }).deps)
  const nothing = async () => { throw new Error('called') }
  const s = setup({ deps: { db: {} as never, catalogue: nothing, rules: nothing, coupons: nothing, roles: nothing, dutyConfig: nothing, euFeeConfig: nothing, overrides: first } })
  assert.deepEqual(await gatherQuoteFacts(to('DE', { codes: ['X'] }), s.deps), first)
  assert.deepEqual(s.providerCalls(), [0, 0, 0, 0])
})

test('the shop behaviour for sale items is never gathered: a quote without the override sells at the lower price', async () => {
  const facts = await gatherQuoteFacts(to('GB'), setup({ products: [row('p1', { salePriceBase: dec('1.00') })] }).deps)
  assert.ok(!('saleAgainstRule' in facts))
  const given = await gatherQuoteFacts(to('GB'), setup({ deps: { overrides: { saleAgainstRule: 'shop' } } }).deps)
  assert.equal(given.saleAgainstRule, 'shop', 'the override of the comparison is carried through')
})

/** Who names the flag at all: the type, the step that reads it, the gathering that carries an override through, and the comparison that sets it. No shop route. */
test('nothing but the comparison sets the shop behaviour for sale items', () => {
  const naming: string[] = []
  let scanned = 0
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'generated') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!/\.(ts|tsx|mts|mjs|js)$/.test(entry.name)) continue
      scanned += 1
      if (readFileSync(full, 'utf8').includes('saleAgainstRule')) naming.push(path.relative(process.cwd(), full))
    }
  }
  for (const root of ['app', 'lib', 'scripts']) walk(path.join(process.cwd(), root))
  assert.ok(scanned > 1000, `the scan must be non-vacuous (scanned ${scanned})`)
  assert.deepEqual(naming.sort(), [
    'lib/domain/cart/comparison/run.ts', 'lib/domain/cart/quote/gather-facts.ts', 'lib/domain/cart/quote/steps/discount-rules.ts', 'lib/domain/cart/quote/types.ts',
  ])
})

test('which rules and coupons need the shop terms of a product', () => {
  const filter = (kind: 'categories' | 'brands') => rule({ filters: [{ kind, method: 'not_in_list', categoryIds: ['c1'], brandIds: ['b1'] } as never] })
  const bxgy = rule({ type: 'buy_x_get_y', countBy: 'line', buy: { quantity: 1, maxQuantity: null }, get: { from: { kind: 'cheapest_in_categories', categoryIds: ['c1'] }, quantity: 1, adjustment: 'free' }, recursive: false } as never)
  assert.deepEqual([filter('categories'), filter('brands'), bxgy].map(ruleNeedsTerms), [true, true, true])
  assert.equal(ruleNeedsTerms(rule({ filters: [{ kind: 'on_sale', method: 'in_list' }], conditions: [{ kind: 'customer_role', method: 'in_list', roles: ['a'] }] })), false)
  assert.deepEqual([coupon(0, { categoryIds: ['c'] }), coupon(0, { excludedCategoryIds: ['c'] }), coupon(0), { index: 0, state: 'not_found' } as CouponFact].map(couponNeedsTerms), [true, true, false, false])
})

test('unknown terms without a rule or coupon that needs them leave only shipping unanswered', async () => {
  const s = setup({ known: [], rules: [rule()], coupons: [coupon(0)] })
  const facts = await gatherQuoteFacts({ ...input, codes: ['X'] }, s.deps)
  assert.deepEqual(facts.rules, { ok: true, rules: [rule()] })
  assert.equal(facts.coupons![0]!.state, 'found')
  assert.deepEqual(facts.shipping, { ok: false, reason: 'error', code: 'product_terms_unknown' })
  assert.equal(s.shipping.calls.length, 0)
  const result = incomplete(computeQuote({ ...input, codes: ['X'] }, facts))
  assert.deepEqual(result.reasons, ['shipping_unavailable'])
  assert.deepEqual(result.trace.filter((t) => t.step === 4), [{ step: 4, code: 'product_terms_unknown', detail: { productId: 'p1', sku: 'SKU-p1' } }])
  assert.equal(result.trace.some((t) => t.code === 'provider_failed'), false)
})

test('unknown terms where a category rule or coupon decides leave the quote incomplete', async () => {
  const categories = rule({ filters: [{ kind: 'categories', method: 'not_in_list', categoryIds: ['c9'] }] })
  for (const failed of [{ known: [] as string[] }, { deps: { catalogue: async () => ({ ok: false as const, code: 'unreachable' }) } }, { deps: { catalogue: () => Promise.reject(null) } }]) {
    const s = setup({ rules: [categories], coupons: [coupon(0, { excludedCategoryIds: ['c9'] }), coupon(1)], ...failed })
    const facts = await gatherQuoteFacts({ ...input, codes: ['X', 'Y'] }, s.deps)
    assert.deepEqual(facts.rules, { ok: false, unsupported: [{ ruleId: '*', why: 'product_terms_unknown' }] })
    assert.deepEqual(facts.coupons![0], { index: 0, state: 'unsupported', why: 'other' })
    assert.equal(facts.coupons![1]!.state, 'found')
    const result = incomplete(computeQuote({ ...input, codes: ['X', 'Y'] }, facts))
    assert.ok(result.reasons.includes('unsupported_coupon'))
    assert.ok(!result.reasons.includes('shipping_unavailable'), 'nothing was asked, so no shipping price is missed')
  }
})

test('rules and coupons that cannot be read are never none', async () => {
  const s = setup({ deps: { rules: () => Promise.reject('secret'), coupons: () => Promise.reject(new Error('secret')) } })
  const facts = await gatherQuoteFacts({ ...input, codes: ['X', 'Y'] }, s.deps)
  assert.deepEqual(facts.rules, { ok: false, unsupported: [{ ruleId: '*', why: 'rules_unreadable' }] })
  assert.deepEqual(facts.coupons, [{ index: 0, state: 'unsupported', why: 'not_readable' }, { index: 1, state: 'unsupported', why: 'not_readable' }])
})

test('an unsupported rule or coupon asks no provider for shipping', async () => {
  const rules = setup({ deps: { rules: () => Promise.reject(new Error('x')) } })
  await gatherQuoteFacts(input, rules.deps)
  assert.equal(rules.shipping.calls.length, 0)
  const coupons = setup({ coupons: [{ index: 0, state: 'unsupported', why: 'other' }] })
  await gatherQuoteFacts({ ...input, codes: ['X'] }, coupons.deps)
  assert.equal(coupons.shipping.calls.length, 0)
})

test('a provider that throws or rejects with anything is provider_threw, without its text', async () => {
  const dear = [row('p1', { salesPriceBase: dec('900') })]
  for (const thrown of [new Error('1 Secret Road'), '1 Secret Road', undefined]) {
    const reject = () => Promise.reject(thrown)
    const s = setup({ products: dear, coupons: [coupon(0, { kind: 'store_credit' })], deps: { duty: { quote: reject }, balances: { balances: reject } } })
    const given = to('DE', { codes: ['X'] })
    const facts = await gatherQuoteFacts(given, s.deps)
    const failed = { ok: false, reason: 'error', code: 'provider_threw' }
    assert.deepEqual([facts.duty, facts.balances], [failed, failed])
    const result = incomplete(computeQuote(given, facts))
    assert.deepEqual(result.trace.filter((t) => t.code === 'provider_failed').map((t) => [t.step, t.detail]), [
      [6, { provider: 'duty', reason: 'error', code: 'provider_threw' }], [9, { provider: 'balances', reason: 'error', code: 'provider_threw' }],
    ])
    assert.ok(!JSON.stringify([facts, result]).includes('Secret'))
  }
  const sync = setup({ deps: { shipping: { options: () => { throw new Error('x') } } } })
  assert.deepEqual((await gatherQuoteFacts(input, sync.deps)).shipping, { ok: false, reason: 'error', code: 'provider_threw' })
})

test('a throwing roles leaves the fact out, and a role rule then refuses', async () => {
  const s = setup({ rules: [rule({ conditions: [{ kind: 'customer_role', method: 'in_list', roles: ['b2b'] }] })], deps: { roles: () => Promise.reject(new Error('x')) } })
  const customer: QuoteInput = { ...input, customer: { kind: 'customer', customerId: 'c' } }
  const facts = await gatherQuoteFacts(customer, s.deps)
  assert.equal('customerRoles' in facts, false)
  assert.deepEqual(incomplete(computeQuote(customer, facts)).reasons, ['unsupported_rule'])
})

test('an accepted store credit in second position keeps its index, and all codes are asked about', async () => {
  const s = setup({ coupons: [{ index: 0, state: 'not_found' }, coupon(1, { kind: 'store_credit' })] })
  const balances = fixedBalances([{ index: 1, balance: '5.00', currency: 'GBP' }])
  const result = complete(await quote({ ...input, codes: ['GONE', 'CREDIT'] }, { ...s.deps, balances }))
  assert.deepEqual(balances.calls, [{ codes: ['GONE', 'CREDIT'], currency: 'GBP' }])
  assert.deepEqual(result.credit.applied, [{ index: 1, amount: '5.00' }])
  assert.ok(!JSON.stringify(result).includes('CREDIT'))
})

test('an empty basket and a missing address make no provider call and throw nothing', async () => {
  for (const given of [{ ...input, lines: [], codes: ['X'] }, { ...input, shipTo: null, codes: ['X'] }, { ...input, shipTo: { country: 'ZZ' }, codes: ['X'] }]) {
    const s = setup({ coupons: [coupon(0, { kind: 'store_credit' })] })
    const result = incomplete(await quote({ ...given, customerType: 'business', vatNumber: 'DE1' }, s.deps))
    assert.deepEqual(s.providerCalls(), [0, 0, 0, 0])
    assert.ok(!result.reasons.includes('balance_unavailable'))
  }
})

test('facts are plain data: a stored copy gives the same quote', async () => {
  const s = setup({ products: [row('p1', { salesPriceBase: dec('900') })], coupons: [coupon(0, { kind: 'store_credit' })], rules: [rule()] })
  const given = to('US', { codes: ['X'], currency: 'EUR' })
  const balances = fixedBalances([{ index: 0, balance: '5.00', currency: 'GBP' }])
  const facts = await gatherQuoteFacts(given, { ...s.deps, balances, duty: fixedDuty({ ...DUTY, currency: 'EUR' }), euFeeConfig: undefined })
  const stored = JSON.parse(JSON.stringify(facts))
  assert.deepEqual(stored, facts)
  assert.deepEqual(complete(computeQuote(given, stored)), computeQuote(given, facts))
})

// --- Overridden rules and coupons meet products whose terms are not known ---

const inC1 = rule({ filters: [{ kind: 'categories', method: 'in_list', categoryIds: ['c1'] }] })
const shippingGiven = { ok: true as const, value: [option] }

test('an overridden category rule is refused where a gathered product has unknown terms', async () => {
  const s = setup({ known: [], deps: { overrides: { rules: { ok: true, rules: [inC1] }, shipping: shippingGiven } } })
  const result = incomplete(await quote(input, s.deps))
  assert.deepEqual(result.reasons, ['unsupported_rule'])
})

test('an overridden category coupon is refused where the catalogue cannot be read', async () => {
  const s = setup({
    deps: {
      catalogue: async () => ({ ok: false, code: 'unreachable' }),
      overrides: { coupons: [coupon(0, { excludedCategoryIds: ['c1'] })], shipping: shippingGiven },
    },
  })
  const result = incomplete(await quote({ ...input, codes: ['X'] }, s.deps))
  assert.deepEqual(result.reasons, ['unsupported_coupon'])
})

test('with the products overridden too, the catalogue is not read and rules and coupons stay as given', async () => {
  const gathered = await gatherQuoteFacts(input, setup().deps)
  const overrides = { products: gathered.products, rules: { ok: true as const, rules: [inC1] }, coupons: [coupon(0, { excludedCategoryIds: ['c9'] })], shipping: shippingGiven }
  const s = setup({ known: [], deps: { overrides } })
  const facts = await gatherQuoteFacts({ ...input, codes: ['X'] }, s.deps)
  assert.deepEqual([facts.rules, facts.coupons, s.calls.catalogue], [overrides.rules, overrides.coupons, 0])
  complete(computeQuote({ ...input, codes: ['X'] }, facts))
})

// --- Calls that are not worth making ---

test('a rule that is over or has not started needs no shop terms', async () => {
  const dated = (dateFrom: string | null, dateTo: string | null) => rule({ filters: [{ kind: 'categories', method: 'in_list', categoryIds: ['c1'] }], dateFrom, dateTo })
  for (const out of [dated(null, '2020-01-01T00:00:00.000Z'), dated('2027-01-01T00:00:00.000Z', null)]) {
    const facts = await gatherQuoteFacts(input, setup({ known: [], rules: [out] }).deps)
    assert.deepEqual(facts.rules, { ok: true, rules: [out] })
  }
  // Both ends count, as in the discount step.
  for (const current of [dated(AT, null), dated(null, AT)]) {
    const facts = await gatherQuoteFacts(input, setup({ known: [], rules: [current] }).deps)
    assert.equal(facts.rules!.ok, false)
  }
})

test('duty is not asked where the quote cannot be complete anyway, and the reasons are as if it had been', async () => {
  const dear = [row('p1', { salesPriceBase: dec('900') })]
  const hopeless: [string, QuoteInput, Setup][] = [
    ['unreadable rule set', to('US'), { deps: { rules: async () => ({ ok: false, unsupported: [{ ruleId: '1', why: 'filter' }] }) } }],
    ['region with its own VAT', { ...input, shipTo: { country: 'ES', postcode: '35001' } }, {}],
    ['region not judged', to('ES'), {}],
    ['no VAT rate', to('IT'), {}],
  ]
  for (const [label, given, over] of hopeless) {
    const s = setup({ products: dear, ...over })
    const facts = await gatherQuoteFacts(given, s.deps)
    assert.equal(s.duty.calls.length, 0, label)
    const result = incomplete(computeQuote(given, facts))
    const answered = incomplete(computeQuote(given, { ...facts, duty: { ok: true, value: DUTY } }))
    assert.deepEqual(result.reasons, answered.reasons, label)
    assert.ok(!result.reasons.includes('duty_unavailable'), label)
    assert.deepEqual(result.trace.filter((t) => t.step === 6).map((t) => [t.code, t.detail]), [['duty_not_asked', { why: 'quote_incomplete' }]], label)
    assert.equal('feesNet' in result.totals, false, `${label}: a fee may be owed and is not listed`)
  }
})

test('an empty basket asks no business identifier service', async () => {
  const s = setup()
  await gatherQuoteFacts(to('DE', { lines: [], customerType: 'business', vatNumber: 'DE1' }), s.deps)
  assert.deepEqual(s.providerCalls(), [0, 0, 0, 0])
})

test('the catalogue and the settings sources are called as methods of the dependencies', async () => {
  const base = setup().deps
  class Deps {
    readonly ids = ['p1']
    async catalogue() { return { ok: true as const, value: catalogue(this.ids) } }
    async dutyConfig() { return { ddpCountries: this.ids, includeHandling: true, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' } }
    async euFeeConfig() { return { hsDigits: this.ids.length + 5 } }
  }
  const made = new Deps()
  const deps: QuoteDeps = Object.assign(made, { db: base.db, shipping: base.shipping, duty: base.duty, balances: base.balances, businessIds: base.businessIds, rules: base.rules, coupons: base.coupons, roles: base.roles })
  const facts = await gatherQuoteFacts(to('DE'), deps)
  assert.deepEqual(facts.products![0]!.categoryIds, ['c1'])
  assert.deepEqual([facts.dutyConfig!.ddpCountries, facts.euFeeConfig], [['p1'], { hsDigits: 6 }])
})

// --- Replay through the overrides alone ---

/** Everything that could reach outside throws, so a replay that asks for anything fails. */
const nothingOutside = (overrides: QuoteDeps['overrides']): QuoteDeps => {
  const nothing = (): never => { throw new Error('a replay reached outside') }
  return { db: {} as never, shipping: { options: nothing }, duty: { quote: nothing }, balances: { balances: nothing }, businessIds: { check: nothing }, catalogue: nothing, rules: nothing, coupons: nothing, roles: nothing, overrides }
}

test('a stored copy replays a quote with EU fees', async () => {
  const s = setup({ products: [row('p1', { salesPriceBase: dec('100') })] })
  const given = to('DE', { lines: [{ productId: 'p1', quantity: 1 }] })
  const facts = await gatherQuoteFacts(given, s.deps)
  const first = complete(computeQuote(given, facts))
  assert.deepEqual(first.fees.map((f) => f.kind), ['duty_flat', 'uhf'])
  assert.deepEqual(await quote(given, nothingOutside(JSON.parse(JSON.stringify(facts)))), first)
})

test('a stored copy replays a quote with a percent coupon', async () => {
  const s = setup({ coupons: [coupon(0)] })
  const given = { ...input, codes: ['X'] }
  const facts = await gatherQuoteFacts(given, s.deps)
  const first = complete(computeQuote(given, facts))
  assert.equal(first.totals.couponDiscountTotal, '20.00') // 10% of 2 x 100.00
  assert.deepEqual(await quote(given, nothingOutside(JSON.parse(JSON.stringify(facts)))), first)
})

test('the shop\'s origins and shipping class reach the product facts and the shipping request', async () => {
  const s = setup()
  s.deps.catalogue = async () => ({ ok: true, value: { ...catalogue(['p1']), termsByProductId: new Map([['p1', { categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], originCodes: ['3PL'], shippingClass: 'large-items', virtual: false }]]) } })
  const facts = await gatherQuoteFacts(input, s.deps)
  assert.deepEqual([facts.products![0]!.originCodes, facts.products![0]!.shippingClass, facts.products![0]!.isBackorder], [['3PL'], 'large-items', false])
  assert.deepEqual([s.shipping.calls[0]!.lines[0]!.originCodes, s.shipping.calls[0]!.lines[0]!.shippingClass], [['3PL'], 'large-items'])
})

test('a basket the shop says is all virtual calls no shipping provider and needs no shipping', async () => {
  const s = setup()
  s.deps.catalogue = async () => ({ ok: true, value: { ...catalogue(['p1']), termsByProductId: new Map([['p1', { categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], originCodes: [], shippingClass: null, virtual: true }]]) } })
  const facts = await gatherQuoteFacts(input, s.deps)
  assert.equal(facts.products![0]!.virtual, true)
  assert.equal(s.shipping.calls.length, 0)
  const result = complete(computeQuote(input, facts))
  assert.equal(result.totals.shippingNet, '0.00')
  assert.equal(result.shipping, null)
})

test('the mark "sold free of charge" is read of the product itself, never of its parent', async () => {
  const asked: Record<string, unknown>[] = []
  const rows = [row('v', { parentId: 'parent', type: 'VARIANT', soldFree: false }), row('parent', { type: 'VARIABLE', soldFree: true }), row('m', { soldFree: true })]
  const db = { product: { findMany: async (args: { where: { id: { in: string[] } }; select: Record<string, unknown> }) => { asked.push(args.select); return rows.filter((r) => args.where.id.in.includes(r.id as string)) } } } as unknown as QuoteDeps['db']
  const facts = await readProducts(db, ['v', 'm'])
  assert.deepEqual(Object.fromEntries(facts.map((fact) => [fact.productId, fact.soldFree])), { m: true, v: false, parent: true })
  assert.ok(asked.length > 0 && asked.every((select) => select.soldFree === true))
})
