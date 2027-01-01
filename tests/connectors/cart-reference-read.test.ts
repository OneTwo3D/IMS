import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test, { mock } from 'node:test'

import { CATALOGUE_MAP_PATH, CUSTOMER_ROLES_PATH, DISCOUNT_RULES_PATH, FIXED_PRICE_PRODUCTS_PATH, HELPER_READ_ALLOWLIST, helperReadHopRefusal } from '@/lib/connectors/woocommerce/aelia-rates'
import {
  fetchWooCatalogueMap,
  fetchWooCustomerRoles,
  fetchWooDiscountRuleRows,
  readWooCoupons,
  fetchWooFixedCurrencyPriceProducts,
  readWooFreeShippingMethods,
  signCartReferenceRead,
} from '@/lib/connectors/woocommerce/cart-reference'
import type { WooGetPort, WooPage } from '@/lib/reconciliation-pack/woo-source'
import { createWooGetPort } from '@/lib/reconciliation-pack/woo-transport'

const SECRET = 'sekret-value'
const settings = { url: 'https://shop.example.com', secret: SECRET }
const BASE = new URL('https://shop.example.com/')
const hop = (url: string, method = 'GET', redirectCount = 0) => ({ method, url: new URL(url), redirectCount })

type Sent = { url: URL; init: RequestInit; options: { refuseRedirects?: boolean; hopGate?: (h: ReturnType<typeof hop>) => string | null } }
function fake(respond: (url: URL) => Response) {
  const sent: Sent[] = []
  const fetchImpl = (async (url: URL, init: RequestInit, options: Sent['options']) => { sent.push({ url: new URL(url), init, options }); return respond(new URL(url)) }) as never
  return { sent, deps: { fetchImpl, settings, now: () => 1_700_000_000_000, nonce: () => 'ab'.repeat(16) } }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const RULE_ROW = { id: '3', enabled: '1', deleted: '0', exclusive: '0', priority: '2', apply_to: null, filters: '{}', conditions: '[]', product_adjustments: '', cart_adjustments: null, buy_x_get_x_adjustments: null, buy_x_get_y_adjustments: null, bulk_adjustments: '{}', set_adjustments: '', other_discounts: null, date_from: null, date_to: null, usage_limits: '0', rule_language: null, additional: null, max_discount_sum: null, discount_type: 'wdr_simple_discount', modified_on: '2026-01-02 03:04:05', usage_limit_reached: '0' }

test('signs method, path, timestamp and nonce', async () => {
  const { sent, deps } = fake(() => json({ ok: true, rules: [] }))
  assert.deepEqual(await fetchWooDiscountRuleRows(deps), { ok: true, value: [] })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url.href, `https://shop.example.com${DISCOUNT_RULES_PATH}`)
  assert.equal(sent[0]!.init.method, 'GET')
  assert.equal(sent[0]!.init.body, undefined)
  const headers = sent[0]!.init.headers as Record<string, string>
  assert.equal(headers['X-OTI-Timestamp'], '1700000000')
  assert.equal(headers['X-OTI-Nonce'], 'ab'.repeat(16))
  const expected = createHmac('sha256', SECRET).update(`1700000000\nGET\n${DISCOUNT_RULES_PATH}\n${'ab'.repeat(16)}`).digest('hex')
  assert.equal(headers['X-OTI-Signature'], expected)
  assert.equal(signCartReferenceRead(DISCOUNT_RULES_PATH, { timestamp: 1_700_000_000, nonce: 'ab'.repeat(16) }, SECRET), expected)
  assert.equal(sent[0]!.options.refuseRedirects, true)
  assert.equal(sent[0]!.options.hopGate!(hop(sent[0]!.url.href)), null)
})

test('the allowlist: the rules path takes no parameter, the roles path only ids of digits and commas', () => {
  assert.deepEqual(HELPER_READ_ALLOWLIST.map((r) => r.path).slice(2, 6), [DISCOUNT_RULES_PATH, CUSTOMER_ROLES_PATH, FIXED_PRICE_PRODUCTS_PATH, CATALOGUE_MAP_PATH])
  assert.equal(FIXED_PRICE_PRODUCTS_PATH, '/wp-json/oti/v1/cart-reference/fixed-price-products')
  assert.equal(helperReadHopRefusal(BASE, hop(`https://shop.example.com${FIXED_PRICE_PRODUCTS_PATH}`)), null)
  assert.equal(helperReadHopRefusal(BASE, hop(`https://shop.example.com${FIXED_PRICE_PRODUCTS_PATH}?page=2`)), 'parameter')
  const rules = `https://shop.example.com${DISCOUNT_RULES_PATH}`
  const roles = `https://shop.example.com${CUSTOMER_ROLES_PATH}`
  assert.equal(helperReadHopRefusal(BASE, hop(rules)), null)
  assert.equal(helperReadHopRefusal(BASE, hop(`${rules}?ids=1`)), 'parameter')
  assert.equal(helperReadHopRefusal(BASE, hop(`${roles}?ids=1%2C22`)), null)
  for (const query of ['ids=', 'ids=a', 'ids=1,', 'ids=1&ids=2', 'ids=1&x=1', `ids=${'1'.repeat(701)}`, `ids=${Array.from({ length: 101 }, () => 1).join(',')}`]) {
    assert.equal(helperReadHopRefusal(BASE, hop(`${roles}?${query}`)), 'parameter', query.slice(0, 30))
  }
})

test('refuses a redirect, a foreign origin and any method but GET before sending', async () => {
  const { sent, deps } = fake(() => json({ ok: true, rules: [] }))
  await fetchWooDiscountRuleRows(deps)
  const gate = sent[0]!.options.hopGate!
  const good = `https://shop.example.com${DISCOUNT_RULES_PATH}`
  assert.equal(gate(hop(good, 'GET', 1)), 'redirect')
  assert.equal(gate(hop(`https://evil.example.com${DISCOUNT_RULES_PATH}`)), 'origin')
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(gate(hop(good, method)), 'method', method)
})

test('a 404 from an older helper is helper_too_old; other failures have their own closed codes', async () => {
  const cases: Array<[number, string]> = [[404, 'helper_too_old'], [401, 'unauthorised'], [403, 'unauthorised'], [500, 'unreachable']]
  for (const [status, code] of cases) assert.deepEqual(await fetchWooDiscountRuleRows(fake(() => json({}, status)).deps), { ok: false, code })
  assert.deepEqual(await fetchWooDiscountRuleRows(fake(() => new Response('<html>')).deps), { ok: false, code: 'unreadable' })
  assert.deepEqual(await fetchWooDiscountRuleRows(fake(() => json({ ok: true })).deps), { ok: false, code: 'unreadable' })
  assert.deepEqual(await fetchWooDiscountRuleRows(fake(() => { throw new Error('boom') }).deps), { ok: false, code: 'unreachable' })
  assert.deepEqual(await fetchWooDiscountRuleRows({ settings: { url: '', secret: '' } }), { ok: false, code: 'not_configured' })
  assert.deepEqual(await fetchWooCustomerRoles([1], fake(() => json({}, 404)).deps), { ok: false, code: 'helper_too_old' })
})

test('an error result never contains the response body or the secret', async () => {
  for (const respond of [() => json({ leak: 'BODY-TEXT', secret: SECRET }, 500), () => new Response(`BODY-TEXT ${SECRET}`), (): Response => { throw new Error(`BODY-TEXT ${SECRET}`) }]) {
    const result = JSON.stringify(await fetchWooDiscountRuleRows(fake(respond).deps))
    assert.ok(!result.includes('BODY-TEXT') && !result.includes(SECRET), result)
  }
})

test('the roles read signs the ids it asks for', async () => {
  const { sent, deps } = fake(() => json({ ok: true, roles: {} }))
  await fetchWooCustomerRoles([12, 13], deps)
  const expected = createHmac('sha256', SECRET).update(`1700000000\nGET\n${CUSTOMER_ROLES_PATH}?ids=12,13\n${'ab'.repeat(16)}`).digest('hex')
  assert.equal((sent[0]!.init.headers as Record<string, string>)['X-OTI-Signature'], expected)
  // signed raw, sent URL-encoded: the plugin signs what get_param gives back after decoding
  assert.equal(sent[0]!.url.search, '?ids=12%2C13')
})

test('rule rows keep only the known columns, with usage_limit_reached as a yes or no', async () => {
  const { deps } = fake(() => json({ ok: true, rules: [{ ...RULE_ROW, title: 'TITLE', used_limits: '4', created_by: '1' }, { ...RULE_ROW, id: '4', usage_limit_reached: '1' }] }))
  const result = await fetchWooDiscountRuleRows(deps)
  assert.ok(result.ok)
  assert.deepEqual(result.value, [{ ...RULE_ROW, usage_limit_reached: false }, { ...RULE_ROW, id: '4', usage_limit_reached: true }])
  const missing = Object.fromEntries(Object.entries(RULE_ROW).filter(([key]) => key !== 'filters'))
  assert.deepEqual(await fetchWooDiscountRuleRows(fake(() => json({ ok: true, rules: [missing] })).deps), { ok: false, code: 'unreadable' })
})

test('customer roles: ids are sent in batches of at most 100, and only asked-for ids are accepted', async () => {
  const { sent, deps } = fake((url) => json({ ok: true, roles: Object.fromEntries(url.searchParams.get('ids')!.split(',').map((id) => [id, ['customer']])) }))
  const ids = Array.from({ length: 150 }, (_, i) => i + 1)
  const result = await fetchWooCustomerRoles([...ids, 1], deps)
  assert.ok(result.ok && Object.keys(result.value).length === 150)
  assert.deepEqual(sent.map((s) => s.url.searchParams.get('ids')!.split(',').length), [100, 50])
  for (const s of sent) assert.equal(s.options.hopGate!(hop(s.url.href)), null)
  // long ids are cut by length as well
  const long = fake(() => json({ ok: true, roles: {} }))
  await fetchWooCustomerRoles(Array.from({ length: 100 }, (_, i) => 1_000_000_000 + i), long.deps)
  assert.ok(long.sent.length === 2 && long.sent.every((s) => s.url.searchParams.get('ids')!.length <= 700))

  assert.deepEqual(await fetchWooCustomerRoles([], fake(() => { throw new Error('never') }).deps), { ok: true, value: {} })
  assert.deepEqual(await fetchWooCustomerRoles([0], deps), { ok: false, code: 'unreadable' })
  assert.deepEqual(await fetchWooCustomerRoles([1], fake(() => json({ ok: true, roles: { 2: ['administrator'] } })).deps), { ok: false, code: 'unreadable' })
})

type Asked = { collection: string; params: Record<string, string> }
function port(answer: (collection: string, params: Readonly<Record<string, string>>) => unknown) {
  const asked: Asked[] = []
  const p: WooGetPort = {
    async get(collection, params): Promise<WooPage> {
      asked.push({ collection, params: { ...params } })
      const body = answer(collection, params)
      if (body === undefined) return { ok: false }
      return { ok: true, status: 200, total: null, totalPages: null, body }
    },
  }
  return { asked, port: p }
}

const coupon = (over: Record<string, unknown> = {}) => ({
  code: 'test-code-a', discount_type: 'percent', amount: '10.00', date_expires_gmt: null, minimum_amount: '0.00', maximum_amount: '0.00', product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [],
  exclude_sale_items: false, individual_use: false, free_shipping: true, usage_limit: null, usage_count: 0, usage_limit_per_user: null, limit_usage_to_x_items: null, email_restrictions: ['someone@example.test'],
  meta_data: [{ id: 1, key: 'other', value: 'x' }, { id: 2, key: '_coupon_currency_data', value: { EUR: { coupon_amount: '12' } } }], date_modified_gmt: '2026-01-01T00:00:00', ...over,
})

test('coupons: one request per code, only the named fields, and no e-mail address or code leaves the reader', async () => {
  const p = port((_c, params) => (params.code === 'TEST-CODE-A' ? [coupon()] : params.code === 'test-code-b' ? [coupon({ code: 'test-code-b', email_restrictions: [] })] : []))
  const result = await readWooCoupons(p.port, ['TEST-CODE-A', 'nope', '  ', 'test-code-b'])
  assert.ok(result.ok)
  assert.deepEqual(p.asked.map((a) => [a.collection, a.params.code]), [['coupons', 'TEST-CODE-A'], ['coupons', 'nope'], ['coupons', 'test-code-b']])
  assert.equal(p.asked[0]!.params._fields, 'code,discount_type,amount,date_expires_gmt,minimum_amount,maximum_amount,product_ids,excluded_product_ids,product_categories,excluded_product_categories,exclude_sale_items,individual_use,free_shipping,usage_limit,usage_count,usage_limit_per_user,limit_usage_to_x_items,email_restrictions,meta_data,date_modified_gmt')
  assert.equal(result.value.length, 4)
  assert.equal(result.value[1], null)
  assert.equal(result.value[2], null)
  const first = result.value[0] as Record<string, unknown>
  assert.equal(first.email_restricted, true)
  assert.equal(first.free_shipping, true)
  assert.deepEqual(first.meta_data, [{ key: '_coupon_currency_data', value: { EUR: { coupon_amount: '12' } } }])
  assert.ok(!('email_restrictions' in first) && !('code' in first) && !('used_by' in first))
  assert.equal((result.value[3] as Record<string, unknown>).email_restricted, false)
  assert.ok(!JSON.stringify(result).includes('example.test'))
})

test('coupons: the failing position is in the reason and never the code; a throwing port is a failure without its message', async () => {
  const throwing: WooGetPort = { get: async (_collection, params) => { if (params.code === 'SECRET-CODE') throw new Error('boom SECRET-CODE https://shop.example.com'); return { ok: true, status: 200, total: null, totalPages: null, body: [] } } }
  assert.deepEqual(await readWooCoupons(throwing, ['first', 'SECRET-CODE']), { ok: false, reason: 'unreachable:1' })
})

test('coupons: a code stored with HTML entities matches the typed one', async () => {
  const result = await readWooCoupons(port(() => [coupon({ code: 'a&amp;b&#039;c' })]).port, ["A&B'C"])
  assert.ok(result.ok && result.value[0] !== null)
})

test('coupons: e-mail restrictions given as an object are counted by their values', async () => {
  for (const [restrictions, expected] of [[{ 1: 'someone@example.test' }, true], [{}, false]] as const) {
    const result = await readWooCoupons(port(() => [coupon({ email_restrictions: restrictions })]).port, ['test-code-a'])
    assert.ok(result.ok)
    assert.equal((result.value[0] as Record<string, unknown>).email_restricted, expected)
    assert.ok(!JSON.stringify(result).includes('example.test'))
  }
})

test('coupons: a failed or odd answer is a failure, never "not found"', async () => {
  const noRestrictions = Object.fromEntries(Object.entries(coupon()).filter(([key]) => key !== 'email_restrictions'))
  for (const [answer, reason] of [[undefined, 'unreachable'], [{}, 'unreadable'], [[coupon(), coupon()], 'unreadable'], [[coupon({ code: 'another' })], 'unreadable'], [[noRestrictions], 'unreadable'], [[coupon({ email_restrictions: 'x' })], 'unreadable']] as const) {
    assert.deepEqual(await readWooCoupons(port(() => answer).port, ['test-code-a']), { ok: false, reason: `${reason}:0` })
  }
  assert.deepEqual(await readWooCoupons(port(() => []).port, ['ok', 'x'.repeat(129)]), { ok: false, reason: 'unreadable:1' })
})

const setting = (value: string, id = 'x') => ({ id, value })
/** Method 127 as the shop returned it on 2026-12-24 (title and settings in force, GBP). */
const METHOD_127 = {
  instance_id: 127, method_id: 'free_shipping', title: 'Free shipping  - 2 to 3 business days', enabled: true, order: 1,
  settings: { title: setting('Free shipping  - 2 to 3 business days', 'title'), requires: setting('either', 'requires'), min_amount: setting('30', 'min_amount'), ignore_discounts: setting('yes', 'ignore_discounts') },
}
const method = (instance: number, over: Record<string, unknown> = {}) => ({ instance_id: instance, method_id: 'free_shipping', title: `Free ${instance}`, enabled: true, order: 1, settings: { requires: setting('coupon'), min_amount: setting('0'), ignore_discounts: setting('no') }, ...over })
const SHOP: Record<string, unknown> = {
  'shipping/zones': [{ id: 0, order: 0 }, { id: 13, order: 1 }],
  'shipping/zones/0/methods': [method(156)],
  'shipping/zones/0/locations': [],
  'shipping/zones/13/methods': [
    { instance_id: 5, method_id: 'flat_rate', title: 'Flat', enabled: true, order: 2, settings: {} },
    METHOD_127,
    method(160, { enabled: false, settings: [] }),
  ],
  'shipping/zones/13/locations': [{ type: 'country', code: 'GB' }],
}

test('reads zones, locations and methods and returns the free_shipping rows only', async () => {
  const p = port((c) => SHOP[c])
  const result = await readWooFreeShippingMethods(p.port)
  assert.ok(result.ok)
  assert.deepEqual(result.value.map((r) => r.id), ['free_shipping:156', 'free_shipping:127', 'free_shipping:160'])
  assert.deepEqual(result.value[1], { zoneId: '13', zoneOrder: 1, locations: [{ type: 'country', code: 'GB' }], id: 'free_shipping:127', title: 'Free shipping  - 2 to 3 business days', enabled: true, requires: 'either', minAmount: '30', ignoreDiscounts: true })
  assert.ok(p.asked.every((a) => a.params._fields !== undefined))
  // zone 0 is read even when the zone list leaves it out
  const without = port((c) => (c === 'shipping/zones' ? [{ id: 13, order: 1 }] : SHOP[c]))
  const again = await readWooFreeShippingMethods(without.port)
  assert.ok(again.ok && again.value.some((r) => r.zoneId === '0'))
})

test('a method with no stored settings is returned with requires \'\' and minAmount null, never dropped', async () => {
  const result = await readWooFreeShippingMethods(port((c) => SHOP[c]).port)
  assert.ok(result.ok)
  const bare = result.value.find((r) => r.id === 'free_shipping:160')!
  assert.deepEqual([bare.enabled, bare.requires, bare.minAmount, bare.ignoreDiscounts], [false, '', null, false])
})

test('free shipping: only an empty list or object means no settings are stored; a missing field is unreadable', async () => {
  const withMethod = (entry: Record<string, unknown>) => readWooFreeShippingMethods(port((c) => (c === 'shipping/zones/0/methods' ? [entry] : SHOP[c])).port)
  for (const settings of [[], {}]) {
    const result = await withMethod(method(1, { settings }))
    assert.ok(result.ok && result.value.some((r) => r.id === 'free_shipping:1' && r.requires === '' && r.minAmount === null))
  }
  for (const settings of [undefined, null, 'x', [1]]) assert.deepEqual(await withMethod(method(1, { settings })), { ok: false, reason: 'unreadable' }, String(settings))
})

test('free shipping: a failed or odd read is a failure, never an empty list', async () => {
  assert.deepEqual(await readWooFreeShippingMethods(port(() => undefined).port), { ok: false, reason: 'unreachable' })
  assert.deepEqual(await readWooFreeShippingMethods(port((c) => (c === 'shipping/zones/13/locations' ? undefined : SHOP[c])).port), { ok: false, reason: 'unreachable' })
  assert.deepEqual(await readWooFreeShippingMethods(port(() => ({})).port), { ok: false, reason: 'unreadable' })
  assert.deepEqual(await readWooFreeShippingMethods(port((c) => (c === 'shipping/zones/0/methods' ? [method(1, { enabled: 'yes' })] : SHOP[c])).port), { ok: false, reason: 'unreadable' })
})

test('fixed prices: one signed helper read; ids, parent id and currency only', async () => {
  const { sent, deps } = fake(() => json({ ok: true, products: [{ id: '10', parent_id: null, currency: 'EUR', price: '12.50' }, { id: '21', parent_id: '12', currency: 'USD' }] }))
  assert.deepEqual(await fetchWooFixedCurrencyPriceProducts(deps), { ok: true, value: [{ externalProductId: '10', externalParentId: null, currency: 'EUR' }, { externalProductId: '21', externalParentId: '12', currency: 'USD' }] })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url.href, `https://shop.example.com${FIXED_PRICE_PRODUCTS_PATH}`)
  assert.equal(sent[0]!.options.hopGate!(hop(sent[0]!.url.href)), null)
  assert.equal((sent[0]!.init.headers as Record<string, string>)['X-OTI-Signature'], signCartReferenceRead(FIXED_PRICE_PRODUCTS_PATH, { timestamp: 1_700_000_000, nonce: 'ab'.repeat(16) }, SECRET))
  assert.deepEqual(await fetchWooFixedCurrencyPriceProducts(fake(() => json({ ok: true, products: [] })).deps), { ok: true, value: [] })
})

test('fixed prices: a failed or odd read is a failure, never an empty list', async () => {
  const read = (respond: () => Response) => fetchWooFixedCurrencyPriceProducts(fake(respond).deps)
  assert.deepEqual(await read(() => json({ code: 'rest_no_route' }, 404)), { ok: false, code: 'helper_too_old' })
  assert.deepEqual(await read(() => json({ code: 'oti_cart_prices_unreadable', message: 'post 11' }, 500)), { ok: false, code: 'unreadable' })
  assert.deepEqual(await read(() => json({ code: 'internal_server_error' }, 500)), { ok: false, code: 'unreachable' })
  for (const body of [{ ok: true }, { ok: true, products: [{ id: 'x', parent_id: null, currency: 'EUR' }] }, { ok: true, products: [{ id: '1', currency: 'EUR' }] }, { ok: true, products: [{ id: '1', parent_id: null, currency: 'euro' }] }, { ok: true, products: [null] }]) {
    assert.deepEqual(await read(() => json(body)), { ok: false, code: 'unreadable' }, JSON.stringify(body))
  }
})

/** The real transport with only the network replaced: every request must pass the gate the transport itself hands to the fetch seam. */
function gatedPort(answer: (url: URL) => unknown) {
  const passed: URL[] = []
  const fetchImpl = (async (url: URL, init: RequestInit, options: Sent['options']) => {
    assert.equal(options.hopGate!({ method: init.method!, url: new URL(url), redirectCount: 0 }), null, new URL(url).href)
    passed.push(new URL(url))
    return json(answer(new URL(url)))
  }) as never
  return { passed, port: createWooGetPort({ readCredentials: async () => ({ baseUrl: 'https://shop.example.com', key: 'ck_test', secret: 'cs_test' }), fetchImpl }) }
}

test('the coupon read\'s request passes the real transport gate', async () => {
  const gated = gatedPort(() => [])
  assert.deepEqual(await readWooCoupons(gated.port, ['A code & more']), { ok: true, value: [null] })
  assert.equal(gated.passed.length, 1)
  assert.equal(gated.passed[0]!.searchParams.get('code'), 'A code & more')
})

test('the free-shipping read\'s requests pass the real transport gate', async () => {
  const gated = gatedPort((url) => SHOP[url.pathname.replace('/wp-json/wc/v3/', '')])
  const result = await readWooFreeShippingMethods(gated.port)
  assert.ok(result.ok && result.value.length === 3)
  assert.equal(gated.passed.length, 5)
})

// --- The catalogue map ---

const PRODUCT = { id: '11', parent_id: null, variation: false, sku: 'ABC', group: '11', sellable: true, category_ids: ['100'], brand_ids: ['200'] }
const CATALOGUE = {
  ok: true, default_language: 'en',
  products: [PRODUCT, { ...PRODUCT, id: '41', parent_id: '11', variation: true, sku: null, group: null, category_ids: [], brand_ids: [] }],
  categories: [{ id: '100', parent_id: '7', group: null }],
  brands: [{ id: '200', group: '200' }],
}

test('catalogue map: one signed helper read, in the shop\'s own ids', async () => {
  const { sent, deps } = fake(() => json(CATALOGUE))
  assert.deepEqual(await fetchWooCatalogueMap(deps), { ok: true, value: {
    defaultLanguage: 'en',
    products: [
      { id: '11', parentId: null, variation: false, sku: 'ABC', group: '11', sellable: true, categoryIds: ['100'], brandIds: ['200'] },
      { id: '41', parentId: '11', variation: true, sku: null, group: null, sellable: true, categoryIds: [], brandIds: [] },
    ],
    categories: [{ id: '100', parentId: '7', group: null }],
    brands: [{ id: '200', group: '200' }],
  } })
  assert.equal(CATALOGUE_MAP_PATH, '/wp-json/oti/v1/cart-reference/catalogue-map')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url.href, `https://shop.example.com${CATALOGUE_MAP_PATH}`)
  assert.equal(sent[0]!.options.hopGate!(hop(sent[0]!.url.href)), null)
  assert.equal(sent[0]!.options.hopGate!(hop(`${sent[0]!.url.href}?lang=en`)), 'parameter')
  assert.equal((sent[0]!.init.headers as Record<string, string>)['X-OTI-Signature'], signCartReferenceRead(CATALOGUE_MAP_PATH, { timestamp: 1_700_000_000, nonce: 'ab'.repeat(16) }, SECRET))
})

test('catalogue map: this read alone has 60 seconds, in its own signal and in the transport', async () => {
  const signals: number[] = []
  const original = AbortSignal.timeout.bind(AbortSignal)
  const spy = mock.method(AbortSignal, 'timeout', (ms: number) => { signals.push(ms); return original(ms) })
  try {
    const catalogue = fake(() => json(CATALOGUE))
    await fetchWooCatalogueMap(catalogue.deps)
    const rules = fake(() => json({ ok: true, rules: [] }))
    await fetchWooDiscountRuleRows(rules.deps)
    assert.deepEqual(signals, [60_000, 15_000])
    const env = (entry: Sent) => (entry.options as { env?: Record<string, string | undefined> }).env
    // The transport has its own limit (30 seconds unless set), which would otherwise cut this read short.
    assert.equal(env(catalogue.sent[0]!)!.CONNECTOR_FETCH_TIMEOUT_MS, '60000')
    assert.equal(env(catalogue.sent[0]!)!.PATH, process.env.PATH, 'the rest of the environment is kept')
    assert.equal(env(rules.sent[0]!), undefined)
  } finally {
    spy.mock.restore()
  }
})

test('catalogue map: a 404 is helper_too_old, the plugin\'s own failure is unreadable', async () => {
  const read = (respond: () => Response) => fetchWooCatalogueMap(fake(respond).deps)
  assert.deepEqual(await read(() => json({ code: 'rest_no_route' }, 404)), { ok: false, code: 'helper_too_old' })
  assert.deepEqual(await read(() => json({ code: 'oti_cart_catalogue_unreadable' }, 500)), { ok: false, code: 'unreadable' })
  assert.deepEqual(await read(() => json({}, 502)), { ok: false, code: 'unreachable' })
})

test('catalogue map: any bad row refuses the whole answer', async () => {
  const bad: Record<string, unknown>[] = [
    { default_language: 5 }, { default_language: undefined }, { products: undefined }, { categories: {} }, { brands: null },
    ...[
      null, { ...PRODUCT, id: 'x' }, { ...PRODUCT, id: 11 }, { ...PRODUCT, parent_id: 0 }, { ...PRODUCT, parent_id: undefined }, { ...PRODUCT, sku: 5 },
      { ...PRODUCT, group: '999' }, { ...PRODUCT, group: undefined }, { ...PRODUCT, sellable: 'yes' }, { ...PRODUCT, category_ids: ['999'] },
      { ...PRODUCT, brand_ids: ['100'] }, { ...PRODUCT, category_ids: null }, { ...PRODUCT, parent_id: '999' },
    ].map((row) => ({ products: [row] })),
    { products: [PRODUCT, PRODUCT] },
    { categories: [{ id: '100', parent_id: null, group: null }, { id: '100', parent_id: null, group: null }] },
    { categories: [{ id: '100', parent_id: null, group: '200' }] },
    { categories: [{ id: '100', group: null }] },
    { brands: [{ id: '200', group: null }, { id: '200', group: null }] },
    { brands: [{ id: 'x', group: null }] },
  ]
  for (const over of bad) assert.deepEqual(await fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, ...over })).deps), { ok: false, code: 'unreadable' }, JSON.stringify(over))
})

test('catalogue map: a variation of a parent in the trash is not sellable and allowed; no Polylang and no brands are answers', async () => {
  const orphan = { ...PRODUCT, id: '51', parent_id: '50', variation: true, group: null, sellable: false, category_ids: [], brand_ids: [] }
  const result = await fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, default_language: null, products: [{ ...PRODUCT, brand_ids: [] }, orphan], brands: [] })).deps)
  assert.ok(result.ok && result.value.products[1]!.parentId === '50' && result.value.defaultLanguage === null && result.value.brands.length === 0)
})

test('catalogue map: a shop with no products or no categories is not an answer', async () => {
  const read = (over: Record<string, unknown>) => fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, ...over })).deps)
  assert.deepEqual(await read({ products: [] }), { ok: false, code: 'unreadable' })
  assert.deepEqual(await read({ categories: [], products: [{ ...PRODUCT, category_ids: [] }] }), { ok: false, code: 'unreadable' })
})

test('catalogue map: a variation has no terms of its own and cannot be sold without its parent', async () => {
  const read = (parent: Record<string, unknown>, variation: Record<string, unknown>) =>
    fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, products: [{ ...PRODUCT, ...parent }, { ...PRODUCT, id: '41', parent_id: '11', variation: true, group: null, category_ids: [], brand_ids: [], ...variation }] })).deps)
  const refusedAs = { ok: false, code: 'unreadable' }
  assert.equal((await read({}, {})).ok, true)
  assert.equal((await read({ sellable: false }, { sellable: false })).ok, true)
  assert.deepEqual(await read({}, { category_ids: ['100'] }), refusedAs)
  assert.deepEqual(await read({}, { brand_ids: ['200'] }), refusedAs)
  assert.deepEqual(await read({ sellable: false }, {}), refusedAs)
  for (const variation of [undefined, 'yes', null]) assert.deepEqual(await read({}, { variation }), refusedAs, String(variation))
})

test('catalogue map: a sellable variation with no parent is refused', async () => {
  const orphan = { ...PRODUCT, id: '41', parent_id: null, variation: true, group: null, category_ids: [], brand_ids: [] }
  const read = (sellable: boolean) => fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, products: [PRODUCT, { ...orphan, sellable }] })).deps)
  assert.deepEqual(await read(true), { ok: false, code: 'unreadable' })
  // Control: the helper sends a variation without a listed parent as not sellable, which is an answer.
  assert.equal((await read(false)).ok, true)
})

test('coupons: a restriction that an add-on plugin keeps in coupon meta is flagged, without its keys or values', async () => {
  const flagged = async (meta: [string, unknown][]) => {
    const meta_data = meta.map(([key, value], id) => ({ id, key, value }))
    const result = await readWooCoupons(port(() => [coupon({ meta_data })]).port, ['test-code-a'])
    assert.ok(result.ok)
    const row = result.value[0] as Record<string, unknown>
    assert.deepEqual(row.meta_data, [], 'no restriction is passed on')
    assert.ok(!JSON.stringify(row).includes('wc_sc') && !JSON.stringify(row).includes('secret-value'))
    return row.other_restrictions
  }
  const none: [string, unknown][] = []
  assert.equal(await flagged(none), false)
  const lists = ['_pwb_coupon_restriction', '_pwb_coupon_exclude_brands', 'product_brands', 'exclude_product_brands', 'sa_cbl_billing_locations', 'sa_cbl_shipping_locations']
  for (const key of lists) {
    for (const empty of ['', null, [], {}]) assert.equal(await flagged([[key, empty]]), false, `${key} ${JSON.stringify(empty)}`)
    for (const limit of [['secret-value'], { 0: 'secret-value' }, 'secret-value', 0, false]) assert.equal(await flagged([[key, limit]]), true, `${key} ${JSON.stringify(limit)}`)
  }
  // Where to look is not a limit.
  assert.equal(await flagged([['sa_cbl_locations_lookup_in', { address: 'billing' }]]), false)
  const quantities = 'wc_sc_product_quantity_restrictions'
  const smart = (min: unknown, max: unknown) => ({ type: 'cart', values: { condition: 'all', total: { min: '', max: '' }, product: { 12: { min, max } } } })
  for (const empty of ['', null, [], {}, smart('', ''), smart(0, '0'), { type: 'cart', values: { total: { min: 0, max: '' } } }]) assert.equal(await flagged([[quantities, empty]]), false, JSON.stringify(empty))
  for (const limit of [smart('2', ''), smart('', 3), smart({ a: 1 }, ''), { values: { total: { min: '1', max: '' } } }, 'a:1:{s:3:"min";i:2;}', 5]) assert.equal(await flagged([[quantities, limit]]), true, JSON.stringify(limit))
  for (const [value, expected] of [['yes', true], ['', false], ['no', false], [null, false], [['yes'], true], [true, true]] as const) assert.equal(await flagged([['is_pick_price_of_product', value]]), expected, JSON.stringify(value))
  // One limit among empty entries is a limit, also where the key is held twice.
  assert.equal(await flagged([['product_brands', []], ['product_brands', ['secret-value']]]), true)
})

test('the title the plugin sends for a cart rule with no label is passed on', async () => {
  const { deps } = fake(() => json({ ok: true, rules: [{ ...RULE_ROW, cart_title: 'Invented Days' }] }))
  const result = await fetchWooDiscountRuleRows(deps)
  assert.ok(result.ok)
  assert.equal((result.value[0] as { cart_title?: string }).cart_title, 'Invented Days')
})

test('catalogue map: shipping class and origin codes are read where the plugin sends them (1.7.0), and absent where it does not', async () => {
  const answer = async (products: Record<string, unknown>[]) => fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, products })).deps)
  const sent = await answer([{ ...PRODUCT, shipping_class: 'large-items', origin_codes: ['3PL', 'CBG'] }, { ...PRODUCT, id: '12', group: null, shipping_class: null, origin_codes: [] }])
  assert.ok(sent.ok)
  assert.deepEqual(sent.value.products.map((p) => [p.shippingClass, p.originCodes]), [['large-items', ['3PL', 'CBG']], [null, []]])
  const older = await answer([PRODUCT])
  assert.ok(older.ok)
  assert.ok(!('shippingClass' in older.value.products[0]!) && !('originCodes' in older.value.products[0]!))
  for (const bad of [{ shipping_class: 5 }, { shipping_class: '' }, { origin_codes: null }, { origin_codes: '3PL' }, { origin_codes: [3] }]) {
    assert.deepEqual(await answer([{ ...PRODUCT, ...bad }]), { ok: false, code: 'unreadable' }, JSON.stringify(bad))
  }
})

test('catalogue map: virtual is read where the plugin sends it, absent where it does not, and a boolean only', async () => {
  const answer = async (products: Record<string, unknown>[]) => fetchWooCatalogueMap(fake(() => json({ ...CATALOGUE, products })).deps)
  const sent = await answer([{ ...PRODUCT, virtual: true }, { ...PRODUCT, id: '12', group: null, virtual: false }])
  assert.ok(sent.ok)
  assert.deepEqual(sent.value.products.map((p) => p.virtual), [true, false])
  const older = await answer([PRODUCT])
  assert.ok(older.ok)
  assert.ok(!('virtual' in older.value.products[0]!))
  for (const virtual of [null, 'yes', 1]) assert.deepEqual(await answer([{ ...PRODUCT, virtual }]), { ok: false, code: 'unreadable' }, String(virtual))
})
