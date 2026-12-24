import assert from 'node:assert/strict'
import test from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { comparisonLivePorts, type LivePortsDeps, type ShopReads } from '@/lib/domain/cart/comparison/live-ports'
import { runCartComparison, type ComparisonRow } from '@/lib/domain/cart/comparison/run'
import { fixedDuty, fixedShipping } from '@/lib/domain/cart/providers/test-providers'
import { liveQuoteDeps } from '@/lib/domain/cart/quote/live-deps'
import type { WooCatalogue } from '@/lib/domain/cart/providers/woo-catalogue'
import { Prisma } from '../../../app/generated/prisma/client'

const dec = (value: string) => new Prisma.Decimal(value)
const productRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, sku: `SKU-${id}`, name: id, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', active: true, parentId: null,
  salesPriceBase: dec('100'), salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  hsCode: '847780', countryOfOrigin: 'GB', weight: dec('0.5'), oversellAllowed: true, depthCm: dec('10'), widthCm: dec('20'), heightCm: dec('30'), ...over,
})
const PRODUCTS = [productRow('p1'), productRow('p2', { type: 'VARIANT', parentId: 'p3' }), productRow('p3', { type: 'VARIABLE' })]
const STORED = new Map(Object.entries({
  cart_duty_ddp_countries: '', cart_duty_transport_mode: 'courier', cart_duty_preferential_rates: 'false', cart_duty_include_handling: 'true', cart_eu_fee_settings: '{}',
}))
const vat = { id: 'vat-gb', name: 'GB VAT', rate: dec('0.2'), accountingTaxType: null, countryCode: 'GB', taxCategory: 'STANDARD', usedFor: 'BOTH', isCompound: false, reverseCharge: false, reportingCategory: null, components: [] }
const client = (settings: Record<string, string> = {}) => ({
  product: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => PRODUCTS.filter((row) => where.id.in.includes(row.id)) },
  taxRate: { findMany: async () => [vat] },
  organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
  setting: {
    findUnique: async ({ where }: { where: { key: string } }) => (Object.hasOwn(settings, where.key) ? { key: where.key, value: settings[where.key] } : null),
    findMany: async () => [],
  },
  fxRate: { groupBy: async () => [], findMany: async () => [] },
}) as never

const terms = { categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], originCodes: null, shippingClass: null, virtual: null }
const catalogue: WooCatalogue = {
  maps: { productIdByExternal: new Map([['11', 'p1'], ['22', 'p2'], ['33', 'p3'], ['44', 'gone']]), categoryIdByExternal: new Map([['5', 'c1']]), brandIdByExternal: new Map(), sellableProductIds: new Set(['11', '22', '33']) },
  termsByProductId: new Map(['p1', 'p2', 'p3'].map((id) => [id, terms])),
}
const COUPON = { code: 'ten', discount_type: 'percent', amount: '10', date_modified_gmt: '2026-12-01T00:00:00', product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [], meta_data: [], email_restrictions: [],
  date_expires_gmt: null, minimum_amount: '0.00', maximum_amount: '0.00', exclude_sale_items: false, individual_use: false, free_shipping: false, usage_limit: null, usage_count: 0, usage_limit_per_user: null, limit_usage_to_x_items: null }

type Calls = Record<string, number>
function fakeShop(over: Partial<ShopReads> = {}, taxes: unknown[] = [{ id: 1, country: 'GB', state: '', rate: '20.0000', name: 'VAT', class: 'standard', compound: false, shipping: true, priority: 1 }]) {
  const calls: Calls = {}
  const count = (name: string) => { calls[name] = (calls[name] ?? 0) + 1 }
  const shop: ShopReads = {
    port: { get: async (route: string) => { count(route); return { ok: true, status: 200, total: null, totalPages: null, body: route === 'taxes' ? taxes : [COUPON] } } },
    order: async () => { count('order'); return { ok: false, code: 'not_found' } },
    product: async (productId, variationId) => { count(`product ${productId}/${variationId}`); return { ok: true, product: { regular: '100', sale: null, saleFrom: null, saleTo: null, virtual: false } } },
    catalogue: async () => { count('catalogue'); return { ok: true, value: catalogue } },
    ruleRows: async () => { count('rules'); return { ok: true, value: [] } },
    roles: async (ids) => { count('roles'); return { ok: true, value: Object.fromEntries(ids.filter((id) => id !== 404).map((id) => [String(id), ['customer']])) } },
    fixedPrices: async () => new Map(),
    markups: async () => ({}),
    ...over,
  }
  return { shop, calls }
}
const portsOf = (shop: ShopReads, deps: Partial<LivePortsDeps> = {}) => comparisonLivePorts({
  client: client(), shop: async () => shop, stored: async () => STORED, configured: async () => true, ...deps,
})

const order = (over: Record<string, unknown> = {}) => ({
  id: 501, number: '501', status: 'completed', currency: 'GBP', customer_id: 0, created_via: 'checkout', date_created_gmt: '2026-12-27T10:00:00',
  total: '126.00', total_tax: '21.00', meta_data: [], billing: { country: 'GB' }, shipping: { country: 'GB' },
  line_items: [{ subtotal: '100.00', total: '100.00', product_id: 11, variation_id: 0, quantity: 1 }],
  shipping_lines: [{ method_id: 'calcurates', instance_id: '1', method_title: 'Courier', total: '5.00' }], fee_lines: [], coupon_lines: [], refunds: [], ...over,
}) as unknown as WcFullOrder

const built = async (ports: ReturnType<typeof portsOf>, of: WcFullOrder) => {
  const answer = await ports.catalogue(of)
  assert.ok(answer.ok, JSON.stringify(answer))
  return answer
}

test('the catalogue of an order holds its products by IMS id with the shop prices, their parents, its coupons and its customer roles', async () => {
  const taxes = [
    { id: 1, country: 'GB', state: '', rate: '20.0000', name: 'VAT', class: 'standard', compound: false, shipping: true, priority: 1 },
    { id: 2, country: 'ES', state: 'CN', rate: '7.0000', name: 'IGIC', class: 'standard' },
    { id: 3, country: 'ES', state: '', rate: '0.0000', name: 'by postcode', class: 'standard', postcodes: ['35001'] },
  ]
  const shop = fakeShop({ product: async () => ({ ok: true, product: { regular: '90', sale: '80', saleFrom: '2026-12-01T00:00:00', saleTo: null, virtual: false } }) }, taxes)
  const answer = await built(portsOf(shop.shop, { client: client({ cart_free_shipping_methods: '[]' }) }), order({
    customer_id: 7, coupon_lines: [{ code: 'ten', discount: '10.00', discount_tax: '2.00', meta_data: [] }],
    line_items: [{ subtotal: '100.00', total: '90.00', product_id: 33, variation_id: 22, quantity: 1 }],
  }))
  const value = answer.value
  assert.deepEqual(Object.keys(value.products).sort(), ['p2', 'p3'])
  assert.deepEqual([value.products.p2!.regular, value.products.p2!.sale, value.products.p2!.saleFrom, value.products.p2!.fact.parentProductId, value.products.p2!.fact.categoryIds], ['90', '80', '2026-12-01T00:00:00', 'p3', ['c1']])
  assert.equal(value.productIdByExternal['22'], 'p2')
  assert.deepEqual(Object.keys(value.coupons), ['ten'])
  assert.deepEqual(value.roles, { '7': ['customer'] })
  assert.deepEqual([value.taxRates.map((rate) => rate.id), answer.limitedTaxRates], [['wc-rate-1'], 2])
  assert.deepEqual([value.settings.freeShipping, value.settings.dutyConfig?.transportMode, value.settings.euFeeConfig], [[], 'courier', {}])
})

test('a product or a customer the shop does not have is said to be gone, never an empty answer', async () => {
  const shop = fakeShop({ product: async () => ({ ok: true, product: null }) })
  const answer = await built(portsOf(shop.shop), order({ customer_id: 404 }))
  assert.deepEqual([answer.value.deletedExternalIds, Object.keys(answer.value.products), answer.value.roles], [['11'], [], {}])
})

test('anything that cannot be read makes the catalogue not ok', async () => {
  const no = async () => ({ ok: false as const, code: 'unreachable' as const })
  const unreadablePort = (route: string) => ({ get: async (asked: string) => (asked === route ? { ok: false as const } : { ok: true as const, status: 200, total: null, totalPages: null, body: [] }) })
  const cases: [string, Partial<ShopReads>][] = [
    ['catalogue', { catalogue: no }], ['rules', { ruleRows: no }], ['product', { product: no }], ['roles', { roles: no }],
    ['taxes', { port: unreadablePort('taxes') }], ['coupons', { port: unreadablePort('coupons') }],
  ]
  for (const [name, over] of cases) {
    const answer = await portsOf(fakeShop(over).shop).catalogue(order({ customer_id: 7, coupon_lines: [{ code: 'ten', discount: '0', discount_tax: '0' }] }))
    assert.equal(answer.ok, false, name)
    assert.match((answer as { code: string }).code, /^[a-z0-9_]+$/, name)
  }
})

test('the whole-shop reads are made once per run, shared with the live sources, and a failed one is asked again', async () => {
  let failures = 1
  const shop = fakeShop()
  const catalogueRead = shop.shop.catalogue
  shop.shop.catalogue = async () => (failures-- > 0 ? { ok: false, code: 'timeout' } : catalogueRead())
  const ports = portsOf(shop.shop)
  assert.equal((await ports.catalogue(order())).ok, false)
  await Promise.all([built(ports, order()), built(ports, order())])
  const deps = await ports.liveDeps()
  assert.equal(await ports.liveDeps(), deps, 'one set of providers for the run')
  assert.equal((await deps.catalogue()).ok, true)
  await deps.rules(new Date())
  await built(ports, order())
  assert.deepEqual([shop.calls.catalogue, shop.calls.rules, shop.calls.taxes, shop.calls['product 11/0']], [1, 1, 1, 1])
})

test('the live sources count against the daily budget and their coupons throw where the shop cannot be read', async () => {
  const seen: unknown[] = []
  const shop = fakeShop({ port: { get: async () => ({ ok: false }) } })
  const ports = portsOf(shop.shop, { liveDeps: (options, seams) => { seen.push(options); return liveQuoteDeps(options, seams) } })
  const deps = await ports.liveDeps()
  assert.deepEqual(seen, [{ useDailyBudget: true }])
  await assert.rejects(deps.coupons(['ten']))
})

test('a setting or key a run cannot do without is named', async () => {
  const of = (absent: string[], stored = STORED) => portsOf(fakeShop().shop, { configured: async (key) => !absent.includes(key), stored: async () => stored })
  assert.equal(await of([]).missingSetting('LIVE'), null)
  for (const key of ['calcurates_website_key', 'dutify_api_key', 'wc_url', 'wc_consumer_key', 'wc_consumer_secret', 'wc_webhook_secret']) {
    assert.equal(await of([key]).missingSetting('LIVE'), key)
  }
  assert.equal(await of(['calcurates_website_key']).missingSetting('REPLAY'), null, 'a replay asks for no shipping price')
  const without = new Map(STORED)
  without.delete('cart_eu_fee_settings')
  assert.equal(await of([], without).missingSetting('REPLAY'), 'cart_eu_fee_settings')
})

test('a run over these ports, with stand-in providers, matches the order', async () => {
  const shop = fakeShop({ order: async () => ({ ok: true, order: order() }) })
  const rows: ComparisonRow[] = []
  const stored = () => portsOf(shop.shop, {
    liveDeps: (options, seams) => liveQuoteDeps(options, {
      ...seams,
      shipping: () => fixedShipping([{ id: 'calcurates:1', label: 'Courier', courierKey: null, net: '5.00', dutiesIncluded: false, source: 'provider' }]),
      duty: () => fixedDuty({ state: 'none', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }),
    }).then((deps) => ({ ...deps, db: client() })),
  })
  const ports = {
    ...stored(),
    startLiveComparison: async () => true, recordPriceObservations: async () => {}, pricesInForce: async () => new Map(), imsSurcharges: async () => ({}),
    imsFxRate: async () => null, tradeRoles: async () => [], olderOrders: async () => [],
    pendingOrders: async () => [{ salesOrderId: 'so-1', externalOrderId: '501', orderCreatedAt: '2026-12-27T10:00:00.000Z' }],
    save: async (row: ComparisonRow) => { rows.push(row) },
  }
  const summary = await runCartComparison(ports, { kind: 'LIVE', maxOrders: 5, now: new Date('2026-12-28T00:00:00Z') })
  assert.deepEqual([summary.matched, summary.errors, summary.notCompared], [1, 0, 0], JSON.stringify([summary, rows[0]?.parts]))
  assert.deepEqual([rows[0]!.status, rows[0]!.cause], ['MATCH', null])
})
