import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { WooFreeShippingRow } from '@/lib/connectors/woocommerce/cart-reference'
import type { FreeShippingFact } from '@/lib/domain/cart/quote/free-shipping'
import { emptyState } from '@/lib/domain/cart/quote/compute-quote'
import { resolveCoupons } from '@/lib/domain/cart/quote/steps/coupons'
import { applyLines } from '@/lib/domain/cart/quote/steps/lines'
import type { CouponFact, ProductFact, QuoteFacts, QuoteInput } from '@/lib/domain/cart/quote/types'
import type { WooGetPort, WooPage } from '@/lib/reconciliation-pack/woo-source'

// Every use of the database is counted: none of these loaders may write, and only the roles lookup may read.
const dbUse: string[] = []
const linkQueries: unknown[] = []
const shoppingCustomerLink = {
  findMany: async (args: unknown) => { linkQueries.push(args); return [{ externalCustomerId: '7' }] },
}
mock.module('@/lib/db', {
  namedExports: {
    db: new Proxy({}, {
      get: (_target, name) => {
        dbUse.push(String(name))
        if (name === 'shoppingCustomerLink') return shoppingCustomerLink
        throw new Error('no database in this test')
      },
    }),
  },
})

const load = async () => ({
  ...(await import('@/lib/domain/cart/providers/woo-reference')),
  ...(await import('@/lib/domain/cart/providers/woo-balances')),
})

const CODES = { percent: 'SAVE10-secretcode', credit: 'GIFT-secretcode', loyalty: 'wlr-secretcode' }

function coupon(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    discount_type: 'percent', amount: '10.00', date_expires_gmt: null, minimum_amount: '0.00', maximum_amount: '', product_ids: [], excluded_product_ids: [],
    product_categories: [], excluded_product_categories: [], exclude_sale_items: false, individual_use: false, free_shipping: false, usage_limit: null, usage_count: 0,
    usage_limit_per_user: null, limit_usage_to_x_items: null, email_restrictions: [], meta_data: [], date_modified_gmt: '2026-01-02T03:04:05',
    ...overrides,
  }
}

/** A shop holding these coupons by code; a code not named is not found. */
function port(byCode: Record<string, Record<string, unknown>>, down = false): WooGetPort {
  return {
    get: async (_collection, params): Promise<WooPage> => {
      if (down) return { ok: false }
      const found = byCode[params.code ?? '']
      return { ok: true, status: 200, total: null, totalPages: null, body: found ? [{ code: params.code, ...found }] : [] }
    },
  }
}

const couponMaps = { productIdByExternal: new Map([['1', 'a'], ['2', 'a'], ['3', 'b']]), categoryIdByExternal: new Map([['10', 'cat']]), sellableProductIds: new Set(['999']) }

async function facts(overrides: Record<string, unknown>, code = CODES.percent) {
  const { wooCouponsSource } = await load()
  const [fact] = await wooCouponsSource(port({ [code]: coupon(overrides) }), async () => couponMaps)([code])
  return fact!
}
const found = async (overrides: Record<string, unknown>, code?: string) => {
  const fact = await facts(overrides, code)
  assert.equal(fact.state, 'found', JSON.stringify(fact))
  return fact as Extract<typeof fact, { state: 'found' }>
}

test('maps percent, fixed_cart, fixed_product and smart_coupon', async () => {
  for (const [type, kind] of [['percent', 'percent'], ['fixed_cart', 'fixed_cart'], ['fixed_product', 'fixed_product'], ['smart_coupon', 'store_credit']]) {
    assert.equal((await found({ discount_type: type })).kind, kind)
  }
  assert.deepEqual(await found({ product_ids: [1, 2], excluded_product_ids: [3], product_categories: [10], minimum_amount: '5.00', date_expires_gmt: '2026-12-31T23:59:59', individual_use: true }), {
    index: 0, state: 'found', kind: 'percent', amount: '10.00', expiresAt: '2026-12-31T23:59:59.000Z', minimumSpend: '5.00', maximumSpend: null,
    productIds: ['a'], excludedProductIds: ['b'], categoryIds: ['cat'], excludedCategoryIds: [], excludeSaleItems: false, individualUse: true, freeShipping: false,
    origin: 'ordinary', perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: '2026-01-02T03:04:05.000Z',
  })
})

test('any other discount_type is unsupported', async () => {
  assert.deepEqual(await facts({ discount_type: 'booking_person' }), { index: 0, state: 'unsupported', why: 'discount_type' })
})

test('a coupon the engine cannot express is unsupported', async () => {
  assert.deepEqual(await facts({ limit_usage_to_x_items: 1 }), { index: 0, state: 'unsupported', why: 'item_limit' })
  assert.deepEqual(await facts({ usage_limit_per_user: 1 }), { index: 0, state: 'unsupported', why: 'per_user_limit' })
  for (const overrides of [
    { amount: '' }, { amount: 'ten' }, { product_ids: [999] }, { excluded_product_ids: [999] }, { product_categories: [999] },
    { minimum_amount: 'x' }, { date_expires_gmt: 'soon' }, { exclude_sale_items: 'no' }, { meta_data: [{ key: '_coupon_currency_data', value: 'junk' }] },
    { meta_data: [{ key: '_coupon_currency_data', value: { EUR: { coupon_amount: 'x' } } }] },
  ]) assert.deepEqual(await facts(overrides), { index: 0, state: 'unsupported', why: 'other' }, JSON.stringify(overrides))
})

test('a code that starts with wlr- has origin loyalty', async () => {
  assert.equal((await found({}, CODES.loyalty)).origin, 'loyalty')
  assert.equal((await found({}, CODES.loyalty.toUpperCase())).origin, 'loyalty')
  assert.equal((await found({})).origin, 'ordinary')
})

test('free_shipping true is kept', async () => {
  assert.equal((await found({ free_shipping: true })).freeShipping, true)
})

test('_coupon_currency_data fills perCurrency', async () => {
  const value = { EUR: { coupon_amount: '12.50', minimum_amount: '20', maximum_amount: '' }, USD: { coupon_amount: '' }, GBP: { coupon_amount: '99' } }
  assert.deepEqual((await found({ meta_data: [{ key: '_coupon_currency_data', value }] })).perCurrency, {
    EUR: { amount: '12.50', minimumSpend: '20', maximumSpend: null },
    USD: { amount: null, minimumSpend: null, maximumSpend: null },
  })
  assert.deepEqual((await found({ meta_data: [{ key: '_coupon_currency_data', value: '' }] })).perCurrency, {})
})

/** A EUR basket of one 10 GBP product (12 EUR) with one coupon, through steps 1 and 3. */
function judge(fact: CouponFact) {
  const product: ProductFact = {
    productId: 'a', sku: 'A', name: 'A', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: '10', salePriceBase: null,
    salesPriceTaxInclusive: false, taxCategory: 'STANDARD', parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null,
    weightKg: null, oversellAllowed: false, soldFree: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
  }
  const input: QuoteInput = {
    lines: [{ productId: 'a', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
    shipTo: { country: 'FR' }, billTo: null, currency: 'EUR', codes: ['SAVE'], shippingOptionId: null, pricedAt: '2026-12-24T10:00:00.000Z',
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products: [product], rules: { ok: true, rules: [] }, coupons: [fact],
    fx: { ok: true, rate: '1.2', surchargePercent: '0', asOf: '2026-12-24' },
    taxRates: [{ id: 'fr', name: 'FR', rate: 0.2, accountingTaxType: null, countryCode: 'FR', taxCategory: 'STANDARD', usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [] }],
  }
  return [applyLines, resolveCoupons].reduce((state, step) => step(state, input, facts), emptyState())
}

test('a per-currency minimum of "0" is no minimum, not "convert the GBP one"', async () => {
  const eur = (minimum_amount: string) => [{ key: '_coupon_currency_data', value: { EUR: { minimum_amount, maximum_amount: '' } } }]
  const zero = await found({ minimum_amount: '50', meta_data: eur('0') })
  assert.deepEqual(zero.perCurrency.EUR, { amount: null, minimumSpend: '0', maximumSpend: null })
  assert.deepEqual(judge(zero).acceptedCoupons, [0])
  // An empty value falls back to the converted GBP minimum of 60 EUR.
  const empty = judge(await found({ minimum_amount: '50', meta_data: eur('') }))
  assert.deepEqual(empty.rejectedCodes, [{ index: 0, reason: 'minimum_spend' }])
})

test('a per-currency maximum of "0" is no maximum, not "convert the GBP one"', async () => {
  const eur = (maximum_amount: string) => [{ key: '_coupon_currency_data', value: { EUR: { minimum_amount: '', maximum_amount } } }]
  const zero = await found({ maximum_amount: '5', meta_data: eur('0') })
  assert.deepEqual(zero.perCurrency.EUR, { amount: null, minimumSpend: null, maximumSpend: '0' })
  assert.deepEqual(judge(zero).acceptedCoupons, [0])
  // An empty value falls back to the converted GBP maximum of 6 EUR.
  const empty = judge(await found({ maximum_amount: '5', meta_data: eur('') }))
  assert.deepEqual(empty.rejectedCodes, [{ index: 0, reason: 'maximum_spend' }])
})

test('usage_count at usage_limit sets usageLimitReached', async () => {
  assert.equal((await found({ usage_limit: 3, usage_count: 3 })).usageLimitReached, true)
  assert.equal((await found({ usage_limit: 3, usage_count: 2 })).usageLimitReached, false)
  assert.equal((await found({ usage_limit: 0, usage_count: 9 })).usageLimitReached, false)
})

test('email_restrictions non-empty sets emailRestricted', async () => {
  const fact = await found({ email_restrictions: ['someone@example.com'] })
  assert.equal(fact.emailRestricted, true)
  assert.doesNotMatch(JSON.stringify(fact), /example\.com/)
})

test('the returned facts carry index, never the code', async () => {
  const { wooCouponsSource } = await load()
  const result = await wooCouponsSource(port({ [CODES.percent]: coupon(), [CODES.credit]: coupon({ discount_type: 'smart_coupon' }) }), async () => couponMaps)([CODES.percent, 'nothing-secretcode', CODES.credit])
  assert.deepEqual(result.map((f) => [f.index, f.state]), [[0, 'found'], [1, 'not_found'], [2, 'found']])
  assert.doesNotMatch(JSON.stringify(result), /secretcode/)
})

test('a coupon read that fails is unsupported for every code, never not found', async () => {
  const { wooCouponsSource } = await load()
  assert.deepEqual(await wooCouponsSource(port({}, true), async () => couponMaps)(['a', 'b']), [{ index: 0, state: 'unsupported', why: 'not_readable' }, { index: 1, state: 'unsupported', why: 'not_readable' }])
})

const row = (zoneId: string, instance: number, overrides: Partial<WooFreeShippingRow> = {}): WooFreeShippingRow => ({
  zoneId, zoneOrder: 0, locations: [], id: `free_shipping:${instance}`, title: 'Free shipping', enabled: true, requires: 'coupon', minAmount: '0', ignoreDiscounts: false, ...overrides,
})
const countries = (...codes: string[]) => codes.map((code) => ({ type: 'country', code }))
const SHOP: WooFreeShippingRow[] = [
  row('0', 156),
  row('32', 152, { locations: countries('GG', 'IM', 'JE'), minAmount: '50', ignoreDiscounts: true }),
  row('13', 127, { locations: countries('GB'), requires: 'either', minAmount: '30', ignoreDiscounts: true }),
  row('16', 153, { locations: ['AF', 'AS', 'EU', 'NA', 'OC', 'SA'].map((code) => ({ type: 'continent', code })) }),
]
const method = (instance: number, list: string[], requires: 'coupon' | 'either', minAmount: string, ignoreDiscounts: boolean) => ({
  id: `free_shipping:${instance}`, labels: { en: 'x', de: 'x', fr: 'x', es: 'x' }, courierKey: null, countries: list, requires, minAmount, ignoreDiscounts,
})
const SETTING: Extract<FreeShippingFact, { ok: true }> = {
  ok: true,
  methods: [method(127, ['GB'], 'either', '30.00', true), method(152, ['JE', 'GG', 'IM'], 'coupon', '50', true), method(153, ['*'], 'coupon', '0', false)],
}

test('the four methods of the shop against a setting that lacks one is one mismatch', async () => {
  const { freeShippingMismatches } = await load()
  assert.deepEqual(freeShippingMismatches(SHOP, SETTING), [])
  assert.deepEqual(freeShippingMismatches(SHOP, { ok: true, methods: SETTING.methods.slice(1) }), [{ id: 'free_shipping:127', what: 'missing' }])
})

test('a method the setting holds with other values is a mismatch', async () => {
  const { freeShippingMismatches } = await load()
  const shop = [{ ...SHOP[2]!, minAmount: '35' }, { ...SHOP[1]!, requires: 'either', locations: countries('GG') }]
  assert.deepEqual(freeShippingMismatches(shop, SETTING), [
    { id: 'free_shipping:127', what: 'minAmount' },
    { id: 'free_shipping:152', what: 'countries, requires' },
    { id: 'free_shipping:153', what: 'only_in_setting' },
  ])
  assert.deepEqual(freeShippingMismatches([{ ...SHOP[2]!, ignoreDiscounts: false, requires: 'min_amount' }], SETTING), [
    { id: 'free_shipping:127', what: 'requires, ignoreDiscounts' }, { id: 'free_shipping:152', what: 'only_in_setting' }, { id: 'free_shipping:153', what: 'only_in_setting' },
  ])
  assert.deepEqual(freeShippingMismatches([SHOP[2]!], { ok: false }), [{ id: 'free_shipping:127', what: 'setting_unreadable' }])
})

test('a disabled method is no mismatch', async () => {
  const { freeShippingMismatches } = await load()
  assert.deepEqual(freeShippingMismatches([row('13', 160, { enabled: false, locations: countries('GB') })], { ok: true, methods: [] }), [])
})

test('a method only in the setting is a mismatch, one the shop has disabled is named so', async () => {
  const { freeShippingMismatches } = await load()
  const shop = SHOP.map((entry) => (entry.id === 'free_shipping:127' ? { ...entry, enabled: false } : entry)).filter((entry) => entry.id !== 'free_shipping:153')
  assert.deepEqual(freeShippingMismatches(shop, SETTING), [{ id: 'free_shipping:127', what: 'disabled_in_shop' }, { id: 'free_shipping:153', what: 'only_in_setting' }])
})

test("a store-credit coupon's amount is its balance, in GBP", async () => {
  const { wooBalanceProvider } = await load()
  const provider = wooBalanceProvider(port({ [CODES.percent]: coupon(), [CODES.credit]: coupon({ discount_type: 'smart_coupon', amount: '25.5' }) }))
  assert.deepEqual(await provider.balances([CODES.percent, 'unknown', CODES.credit], 'EUR'), { ok: true, value: [{ index: 2, balance: '25.50', currency: 'GBP' }] })
})

test('malformed currency data is a failed read, never the GBP amount', async () => {
  const { wooBalanceProvider } = await load()
  for (const value of ['junk', 5, ['x'], { EUR: 'junk' }, { EUR: [] }, { EUR: { coupon_amount: 30 } }, { EUR: { coupon_amount: 'x' } }, { EUR: { coupon_amount: [] } }]) {
    const provider = wooBalanceProvider(port({ [CODES.credit]: coupon({ discount_type: 'smart_coupon', meta_data: [{ key: '_coupon_currency_data', value }] }) }))
    assert.deepEqual(await provider.balances([CODES.credit], 'EUR'), { ok: false, reason: 'error', code: 'woo_unreadable' }, JSON.stringify(value))
  }
  for (const value of ['', null, [], {}, { USD: { coupon_amount: '1' } }, { EUR: {} }, { EUR: { coupon_amount: '' } }, { EUR: { coupon_amount: null } }]) {
    const provider = wooBalanceProvider(port({ [CODES.credit]: coupon({ discount_type: 'smart_coupon', meta_data: [{ key: '_coupon_currency_data', value }] }) }))
    assert.deepEqual(await provider.balances([CODES.credit], 'EUR'), { ok: true, value: [{ index: 0, balance: '10.00', currency: 'GBP' }] }, JSON.stringify(value))
  }
})

test('a value for the quote currency in _coupon_currency_data is used instead, in that currency', async () => {
  const { wooBalanceProvider } = await load()
  const meta_data = [{ key: '_coupon_currency_data', value: { EUR: { coupon_amount: '30' }, USD: { coupon_amount: '' } } }]
  const provider = wooBalanceProvider(port({ [CODES.credit]: coupon({ discount_type: 'smart_coupon', meta_data }) }))
  assert.deepEqual(await provider.balances([CODES.credit], 'EUR'), { ok: true, value: [{ index: 0, balance: '30.00', currency: 'EUR' }] })
  assert.deepEqual(await provider.balances([CODES.credit], 'USD'), { ok: true, value: [{ index: 0, balance: '10.00', currency: 'GBP' }] })
})

test("a read failure is { ok: false, reason: 'error' }, never a zero balance", async () => {
  const { wooBalanceProvider } = await load()
  assert.deepEqual(await wooBalanceProvider(port({}, true)).balances([CODES.credit], 'GBP'), { ok: false, reason: 'error', code: 'woo_unreachable' })
  for (const amount of ['', '-1', 'x']) {
    const provider = wooBalanceProvider(port({ [CODES.credit]: coupon({ discount_type: 'smart_coupon', amount }) }))
    assert.deepEqual(await provider.balances([CODES.credit], 'GBP'), { ok: false, reason: 'error', code: 'woo_unreadable' })
  }
})

const settings = { url: 'https://shop.example.com', secret: 'secret' }
const answer = (body: unknown, status = 200) => ({ settings, fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as never })

const price = (id: string, currency: string) => ({ id, parent_id: null, currency })

test('maps the four language copies of one product to one IMS product id with its currencies', async () => {
  const { wooFixedPriceProductsSource } = await load()
  const maps = { productIdByExternal: new Map([['11', 'a'], ['12', 'a'], ['13', 'a'], ['14', 'a']]) }
  const source = wooFixedPriceProductsSource(answer({ ok: true, products: [price('11', 'USD'), price('12', 'EUR'), price('13', 'EUR'), price('14', 'USD')] }), async () => maps)
  assert.deepEqual(await source(), new Map([['a', ['EUR', 'USD']]]))
})

test('a product the IMS does not hold is left out', async () => {
  const { wooFixedPriceProductsSource } = await load()
  const source = wooFixedPriceProductsSource(answer({ ok: true, products: [price('99', 'EUR')] }), async () => ({ productIdByExternal: new Map() }))
  assert.deepEqual(await source(), new Map())
})

test('a read failure throws and is never an empty map', async () => {
  const { wooFixedPriceProductsSource } = await load()
  const maps = { productIdByExternal: new Map<string, string>() }
  await assert.rejects(wooFixedPriceProductsSource(answer({}, 500), async () => maps)(), /woo_fixed_prices_unreachable/)
  await assert.rejects(wooFixedPriceProductsSource(answer({ ok: true }), async () => maps)(), /woo_fixed_prices_unreadable/)
})

test('nothing is written to the database', async () => {
  const { wooFixedPriceProductsSource, wooRulesSource, wooCouponsSource, wooBalanceProvider, wooMarkupsSource, wooRolesSource } = await load()
  dbUse.length = 0
  await wooFixedPriceProductsSource(answer({ ok: true, products: [price('1', 'EUR')] }), async () => ({ productIdByExternal: new Map([['1', 'a']]) }))()
  assert.equal((await wooRulesSource({ maps: async () => maps, read: answer({ ok: true, rules: [] }) })(new Date())).ok, true)
  const shop = port({ [CODES.credit]: coupon({ discount_type: 'smart_coupon' }) })
  assert.equal((await wooCouponsSource(shop, async () => couponMaps)([CODES.credit]))[0]!.state, 'found')
  assert.equal((await wooBalanceProvider(shop).balances([CODES.credit], 'EUR')).ok, true)
  await wooMarkupsSource(aelia([{ currency: 'EUR', rate: '1.17', markup: '2%' }]))()
  await wooRolesSource({ read: answer({ ok: true, roles: { '7': ['customer'] } }), externalIds: async () => [7] })({ kind: 'customer', customerId: 'one' })
  assert.deepEqual(dbUse, [])
})

test('roles: the shop account of a customer is read from the WooCommerce customer link', async () => {
  const { wooRolesSource } = await load()
  dbUse.length = 0
  linkQueries.length = 0
  const source = wooRolesSource({ read: answer({ ok: true, roles: { '7': ['wholesale'] } }) })
  assert.deepEqual(await source({ kind: 'customer', customerId: 'cust-1' }), ['wholesale'])
  assert.deepEqual(linkQueries, [{ where: { customerId: 'cust-1', connector: 'woocommerce' }, select: { externalCustomerId: true } }])
  assert.deepEqual(dbUse, ['shoppingCustomerLink'])
})

const maps = { productIdByExternal: new Map<string, string>(), categoryIdByExternal: new Map<string, string>(), brandIdByExternal: new Map<string, string>(), sellableProductIds: new Set<string>() }

test('a rules read failure is a refusal', async () => {
  const { wooRulesSource } = await load()
  const failed = (why: string) => ({ ok: false, unsupported: [{ ruleId: '*', why }] })
  const at = new Date('2026-12-24T10:00:00Z')
  assert.deepEqual(await wooRulesSource({ maps: async () => maps, read: answer({}, 500) })(at), failed('rules_unreadable'))
  assert.deepEqual(await wooRulesSource({ maps: async () => { throw new Error('no maps') }, read: answer({ ok: true, rules: [] }) })(at), failed('maps_unreadable'))
  assert.deepEqual(await wooRulesSource({ maps: async () => maps, read: answer({ ok: true, rules: [] }) })(at), { ok: true, rules: [] })
})

test('an unexpected error while the rules are read into the engine is a refusal, not a rejected promise', async () => {
  const { wooRulesSource } = await load()
  const rule = { id: '1', enabled: '1', deleted: '0', exclusive: '0', priority: '1', filters: '{"1":{"type":"products","method":"in_list","value":["1"]}}', conditions: '[]', product_adjustments: '{"type":"percentage","value":"10"}', discount_type: 'wdr_simple_discount', usage_limit_reached: 0 }
  const full = Object.fromEntries(['apply_to', 'cart_adjustments', 'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments', 'bulk_adjustments', 'set_adjustments', 'other_discounts', 'date_from', 'date_to', 'usage_limits', 'rule_language', 'additional', 'max_discount_sum', 'modified_on'].map((key) => [key, null]))
  const broken = { ...maps, productIdByExternal: { get: () => { throw new TypeError('boom') } } as never }
  assert.deepEqual(await wooRulesSource({ maps: async () => broken, read: answer({ ok: true, rules: [{ ...full, ...rule }] }) })(new Date('2026-12-24T10:00:00Z')), { ok: false, unsupported: [{ ruleId: '*', why: 'rules_unreadable' }] })
})

test('the maps are asked for once per read, and without them nothing is judged or given', async () => {
  const { wooCouponsSource, wooFixedPriceProductsSource } = await load()
  let asked = 0
  const source = wooCouponsSource(port({ [CODES.percent]: coupon(), [CODES.credit]: coupon() }), async () => { asked++; return couponMaps })
  await source([CODES.percent, CODES.credit])
  assert.equal(asked, 1)
  await source([CODES.percent])
  assert.equal(asked, 2)
  const down = async (): Promise<never> => { throw new Error('no maps') }
  assert.deepEqual(await wooCouponsSource(port({ [CODES.percent]: coupon() }), down)([CODES.percent, 'unknown']), [{ index: 0, state: 'unsupported', why: 'not_readable' }, { index: 1, state: 'not_found' }])
  await assert.rejects(wooFixedPriceProductsSource(answer({ ok: true, products: [] }), down)(), /no maps/)
})

test('roles: a guest has none to read, a customer is looked up by the shop id, and a failure throws', async () => {
  const { wooRolesSource } = await load()
  const read = answer({ ok: true, roles: { '7': ['wholesale'] } })
  const source = wooRolesSource({ read, externalIds: async (id) => (id === 'one' ? [7] : id === 'two' ? [7, 8] : id === 'gone' ? [9] : []) })
  assert.deepEqual(await source({ kind: 'guest' }), [])
  assert.deepEqual(await source({ kind: 'customer', customerId: 'one' }), ['wholesale'])
  for (const customerId of ['none', 'two', 'gone']) await assert.rejects(source({ kind: 'customer', customerId }), /woo_roles_/)
  await assert.rejects(wooRolesSource({ read: answer({}, 500), externalIds: async () => [7] })({ kind: 'customer', customerId: 'one' }), /woo_roles_unreachable/)
})

const aelia = (rates: unknown[]) => ({
  read: { settings, fetchImpl: (async () => new Response(JSON.stringify({ ok: true, base: 'GBP', last_update: '2026-12-01T00:00:00Z', rates }))) as never },
  now: new Date('2026-12-02T00:00:00Z'),
})

test("the markups are Aelia's, per currency; an entry that cannot be read is marked and a failed read throws", async () => {
  const { wooMarkupsSource } = await load()
  const markups = await wooMarkupsSource(aelia([{ currency: 'EUR', rate: '1.17', markup: '2%' }, { currency: 'USD', rate: '1.3' }, { currency: 'NOK', rate: 'x', markup: '2%' }]))()
  assert.deepEqual(markups, { EUR: '2%', USD: null, NOK: 'unreadable' })
  await assert.rejects(wooMarkupsSource({ read: answer({}, 500) })(), /woo_markups_/)
})

const RATES = { EUR: '1.196043', USD: '1.3', NOK: '12.688825' }
const TWO = { EUR: '2', USD: '2', NOK: '2' }

test("Aelia 2% against IMS '2' for EUR, USD and NOK is no mismatch", async () => {
  const { surchargeMismatches } = await load()
  assert.deepEqual(surchargeMismatches({ EUR: '2%', USD: '2.00%', NOK: '2 %' }, TWO, ['EUR', 'USD', 'NOK'], RATES), [])
})

test("Aelia 2% against an IMS map without NOK is one mismatch { currency: 'NOK', aelia: '2%', ims: '0' }", async () => {
  const { surchargeMismatches } = await load()
  assert.deepEqual(surchargeMismatches({ EUR: '2%', NOK: '2%' }, { EUR: '2' }, ['EUR', 'NOK'], RATES), [{ currency: 'NOK', aelia: '2%', ims: '0' }])
})

test("a markup Aelia does not return (null) against IMS '0' is no mismatch, against '2' it is one", async () => {
  const { surchargeMismatches } = await load()
  assert.deepEqual(surchargeMismatches({ EUR: null }, { EUR: '0' }, ['EUR', 'USD'], RATES), [])
  assert.deepEqual(surchargeMismatches({ EUR: null }, { EUR: '2' }, ['EUR'], RATES), [{ currency: 'EUR', aelia: null, ims: '2' }])
})

test("the plain number 0.02 at an EUR rate of 1.196043 is 1.67%: a mismatch against '2', none against '1.67'", async () => {
  const { surchargeMismatches } = await load()
  assert.deepEqual(surchargeMismatches({ EUR: '0.02' }, { EUR: '2' }, ['EUR'], RATES), [{ currency: 'EUR', aelia: '0.02', ims: '2' }])
  assert.deepEqual(surchargeMismatches({ EUR: '0.02' }, { EUR: '1.67' }, ['EUR'], RATES), [])
})

test("the plain number 0.02 at a NOK rate of 12.688825 is 0.16%: a mismatch against '2'", async () => {
  const { surchargeMismatches } = await load()
  assert.equal(surchargeMismatches({ NOK: '0.02' }, { NOK: '2' }, ['NOK'], RATES).length, 1)
  assert.deepEqual(surchargeMismatches({ NOK: '0.02' }, { NOK: '0.16' }, ['NOK'], RATES), [])
})

test('a plain number without a rate is a mismatch', async () => {
  const { surchargeMismatches } = await load()
  for (const rates of [{}, { EUR: '0' }, { EUR: '' }]) assert.equal(surchargeMismatches({ EUR: '0' }, {}, ['EUR'], rates as Record<string, string>).length, 1)
  assert.equal(surchargeMismatches({ EUR: 'unreadable' }, {}, ['EUR'], RATES).length, 1)
})

test('a coupon limited by an add-on plugin is unsupported', async () => {
  assert.deepEqual(await facts({ meta_data: [{ key: 'exclude_product_brands', value: ['5'] }] }), { index: 0, state: 'unsupported', why: 'other' })
  assert.equal((await facts({ meta_data: [{ key: 'exclude_product_brands', value: [] }] })).state, 'found')
})

test('with the catalogue maps unreadable, a code the shop has a coupon for is unsupported', async () => {
  const { wooCouponsSource } = await load()
  const facts = await wooCouponsSource(port({ [CODES.percent]: coupon() }), async () => { throw new Error('no maps') })([CODES.percent, 'nothing-secretcode'])
  assert.deepEqual(facts, [{ index: 0, state: 'unsupported', why: 'not_readable' }, { index: 1, state: 'not_found' }])
})
