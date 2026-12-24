import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { offlineQuoteDeps, paidTotalOf, quoteInputFromWcOrder, quotePartsOf, replayCatalogueOf, vatRoundingOf, wooPartsOf, type ReplayMode, type ReplayOptions, type ReplaySettings } from '@/lib/domain/cart/comparison/from-wc-order'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import { quote } from '@/lib/domain/cart/quote/gather-facts'
import type { CompleteQuote, ProductFact } from '@/lib/domain/cart/quote/types'
import { validateRecording, type WooRecording } from '@/lib/ops/woo-recording'

// Every order, product, coupon and rule here is invented.

type Line = { product?: number; variation?: number; quantity?: number; subtotal: string; total?: string; tax?: string; flagged?: boolean }
type Order = {
  currency?: string; country?: string; postcode?: string; created?: string; status?: string; customer?: number; exempt?: 'yes' | 'no'; vatNumber?: string
  lines?: Line[]; shipping?: { total: string; title?: string; method?: string; instance?: string }[]
  fees?: { name?: string; total: string; tax?: string; kind?: string }[]
  coupons?: { code: string; discount: string; tax?: string; type?: string }[]
  meta?: Record<string, unknown>; total?: string; totalTax?: string; rate?: number
}

function order(o: Order = {}): WcFullOrder {
  const address = { first_name: 'Customer', last_name: 'Invented', company: '', address_1: '1 Fixture Street', address_2: '', city: 'Fixtureville', state: '', postcode: o.postcode ?? 'FX1 1AA', country: o.country ?? 'GB' }
  const meta = { ...(o.meta ?? {}), ...(o.exempt ? { is_vat_exempt: o.exempt } : {}), ...(o.vatNumber ? { _billing_vat_number: o.vatNumber } : {}) }
  return {
    id: 900_001, status: o.status ?? 'completed', currency: o.currency ?? 'GBP', customer_id: o.customer ?? 0, date_created_gmt: o.created ?? '2026-11-02T10:00:00',
    total: o.total ?? '0.00', total_tax: o.totalTax ?? '0.00', billing: address, shipping: address,
    meta_data: Object.entries(meta).map(([key, value], i) => ({ id: i + 1, key, value })),
    line_items: (o.lines ?? [{ subtotal: '4.99' }]).map((l, i) => ({
      id: i + 1, product_id: l.product ?? 10, variation_id: l.variation ?? 0, quantity: l.quantity ?? 1, subtotal: l.subtotal, total: l.total ?? l.subtotal,
      total_tax: l.tax ?? '0.00', subtotal_tax: l.tax ?? '0.00', sku: '', taxes: [{ id: 1, total: l.tax ?? '0.00', subtotal: l.tax ?? '0.00' }],
      meta_data: l.flagged ? [{ id: 1, key: '_wdr_discounts', value: 1 }] : [],
    })),
    tax_lines: [{ id: 1, rate_id: 1, rate_percent: o.rate ?? 20 }],
    shipping_lines: (o.shipping ?? []).map((s, i) => ({ id: 50 + i, method_title: s.title ?? 'Shipping', method_id: s.method ?? 'flat_rate', instance_id: s.instance ?? '3', total: s.total, total_tax: '0.00', taxes: [], meta_data: [] })),
    fee_lines: (o.fees ?? []).map((f, i) => ({ id: 60 + i, name: f.name ?? 'Fee', total: f.total, total_tax: f.tax ?? '0.00', taxes: [], meta_data: f.kind ? [{ id: 1, key: '_wclc_fee', value: '1' }, { id: 2, key: '_wclc_fee_kind', value: f.kind }] : [] })),
    coupon_lines: (o.coupons ?? []).map((c, i) => ({ id: 70 + i, code: c.code, discount: c.discount, discount_tax: c.tax ?? '0.00', meta_data: c.type ? [{ id: 1, key: 'coupon_info', value: JSON.stringify([i + 1, c.code, c.type, c.discount]) }] : [] })),
    refunds: [],
  } as unknown as WcFullOrder
}

type Product = { id: number; parent?: number; regular: string; sale?: string; categories?: string[] }

function recording(products: Product[], shop: Partial<NonNullable<WooRecording['shop']>> = {}): WooRecording {
  const entry = (p: Product) => ({
    productId: p.parent ?? p.id, variationId: p.parent ? p.id : 0, sku: `INV-${p.id}`, type: p.parent ? 'variation' : 'simple', status: 'publish', manageStock: false, stockQuantity: null,
    parentId: p.parent ?? 0, regularPrice: p.regular, salePrice: p.sale ?? null, saleFrom: null, saleTo: null, modifiedAt: null, categoryIds: p.parent ? [] : p.categories ?? ['15'],
    weight: '0.10', length: null, width: null, height: null, hsCode: '8477900000', countryOfOrigin: 'CN', taxClass: '', shippingClass: null,
  })
  const parents = [...new Set(products.flatMap((p) => p.parent ?? []))]
  return {
    schemaVersion: 2, recordedAt: '2026-12-01T00:00:00.000Z', method: 'GET-only', statuses: ['completed'], perPage: 100, pages: [], orders: [],
    catalogue: products.map(entry),
    taxRates: [{ id: 1, country: 'GB', state: '', rate: '20.0000', name: 'VAT', class: 'standard', compound: false, shipping: true, priority: 1 }],
    shop: {
      catalogueMap: {
        defaultLanguage: 'en',
        products: [
          ...parents.map((id) => ({ id: String(id), parentId: null, variation: false, sku: `INV-${id}`, group: null, sellable: true, categoryIds: ['15'], brandIds: [] })),
          ...products.map((p) => ({ id: String(p.id), parentId: p.parent ? String(p.parent) : null, variation: p.parent !== undefined, sku: `INV-${p.id}`, group: null, sellable: true, categoryIds: p.parent ? [] : p.categories ?? ['15'], brandIds: [] })),
        ],
        categories: [{ id: '15', parentId: null, group: null }], brands: [],
      },
      rules: [], coupons: [], customerRoles: {},
      parents: parents.map((id) => ({ ...entry({ id, regular: '' }), type: 'variable', regularPrice: null })),
      ...shop,
    },
  }
}

const catalogue = (products: Product[] = [{ id: 10, regular: '4.99' }], shop: Partial<NonNullable<WooRecording['shop']>> = {}, settings: ReplaySettings = {}) =>
  replayCatalogueOf(recording(products, shop), settings)

/** A percent coupon row as the recorder writes it. */
const couponRow = (over: Record<string, unknown> = {}) => ({
  discount_type: 'percent', amount: '10', date_expires_gmt: null, minimum_amount: '', maximum_amount: '', product_ids: [], excluded_product_ids: [], product_categories: [],
  excluded_product_categories: [], exclude_sale_items: false, individual_use: false, free_shipping: false, usage_limit: null, usage_count: 0, usage_limit_per_user: null,
  limit_usage_to_x_items: null, date_modified_gmt: null, email_restricted: false, other_restrictions: false, meta_data: [], ...over,
})

const parts = (over: Partial<ReturnType<typeof wooPartsOf>>) => ({ linePrices: '4.99', discounts: '0.00', shipping: '0.00', duty: '0.00', fees: '0.00', vat: '0.00', total: '0.00', ...over })

// --- wooPartsOf ---

test('wooPartsOf sums a recorded order', () => {
  // 2 x 4.99 = 9.98 and 12.49: lines 22.47. Coupon 2.00. Shipping 3.95. Fee 1.00. VAT as stored.
  const o = order({
    lines: [{ quantity: 2, subtotal: '9.98', total: '7.98' }, { product: 11, subtotal: '12.49' }],
    coupons: [{ code: 'coupon-1', discount: '2.00', type: 'fixed_cart' }], shipping: [{ total: '3.95' }], fees: [{ total: '1.00' }], totalTax: '5.08', total: '30.50',
  })
  assert.deepEqual(wooPartsOf(o), parts({ linePrices: '22.47', discounts: '2.00', shipping: '3.95', fees: '1.00', vat: '5.08', total: '30.50' }))
})

test('a legacy duty line without a kind counts as duty', () => {
  for (const name of ['EU Import Duty', 'Import Duty', 'EU Duty']) assert.equal(wooPartsOf(order({ fees: [{ name, total: '3.00' }] })).duty, '3.00', name)
  // 3.00 + 2.10 of two marked lines; a line that is neither stays a fee.
  const o = order({ fees: [{ name: 'Fee', total: '3.00', kind: 'duty_flat' }, { name: 'Fee', total: '2.10', kind: 'uhf' }, { name: 'Fee', total: '0.50' }] })
  assert.deepEqual([wooPartsOf(o).duty, wooPartsOf(o).fees], ['5.10', '0.50'])
})

test('a virtual rule coupon is a rule discount', () => {
  const o = order({ lines: [{ quantity: 2, subtotal: '24.98', total: '23.73' }], coupons: [{ code: 'rule-label-1', discount: '1.25', type: 'fixed_cart' }] })
  assert.equal(wooPartsOf(o).discounts, '1.25')
})

test('a price-change rule is in linePrices', () => {
  // 2 x 12.49 less 5% = 23.731: the line carries the changed price and no discount.
  const o = order({ lines: [{ quantity: 2, subtotal: '23.73', flagged: true }] })
  assert.deepEqual([wooPartsOf(o).linePrices, wooPartsOf(o).discounts], ['23.73', '0.00'])
})

test("the credit coupon's discount amount is not a discount", () => {
  const o = order({ coupons: [{ code: 'coupon-1-STORE_CREDIT', discount: '4.00', type: 'smart_coupon' }], total: '0.99' })
  // 4.99 of goods, 4.00 of it paid with credit: the total before credit is 0.99 + 4.00.
  assert.deepEqual([wooPartsOf(o).discounts, wooPartsOf(o).total], ['0.00', '4.99'])
})

test('the credit used in a EUR order is read from the coupon line', () => {
  // The order meta holds another figure for the same credit (in the base currency), which is never read.
  const o = order({
    currency: 'EUR', coupons: [{ code: 'coupon-1-STORE_CREDIT', discount: '5.00', tax: '0.00', type: 'smart_coupon' }], total: '20.00',
    meta: { smart_coupons_contribution: { 'coupon-1-STORE_CREDIT': '4.18' } },
  })
  assert.equal(wooPartsOf(o).total, '25.00')
})

test('the Shipped by FedEx line is ignored', () => {
  const o = order({ shipping: [{ total: '3.95' }, { total: '0.00', title: 'Shipped by FedEx' }] })
  assert.equal(wooPartsOf(o).shipping, '3.95')
  // It is not a second shipping method either: the replay still has one line to take the price from.
  assert.equal(quoteInputFromWcOrder(o, catalogue(), 'recorded_prices', { recordedShipping: true }).skip, null)
})

test('a loyalty coupon is read as origin loyalty', () => {
  const o = order({ coupons: [{ code: 'wlr-coupon-1', discount: '0.50', type: 'percent' }] })
  const read = quoteInputFromWcOrder(o, catalogue(undefined, { coupons: [{ code: 'wlr-coupon-1', row: couponRow() }] }), 'recorded_prices')
  const [coupon] = read.overrides.coupons!
  assert.equal(coupon!.state === 'found' && coupon!.origin, 'loyalty')
})

test('vatRoundingOf tells the two rounding rules apart', () => {
  const three = (tax: string) => order({ lines: [1, 2, 3].map((i) => ({ product: 10 + i, subtotal: '1.11', tax })) })
  // 20% of 1.11 is 0.222: stored as 0.22 the shop rounded per line, stored as 0.222 it did not.
  assert.equal(vatRoundingOf(three('0.22')), 'per_line')
  assert.equal(vatRoundingOf(three('0.222')), 'at_subtotal')
  // Where rounding changes nothing (20% of 5.00), nothing is shown: at the subtotal, the shop's setting.
  assert.equal(vatRoundingOf(order({ lines: [{ subtotal: '5.00', tax: '1.00' }] })), 'at_subtotal')
})

test('paidTotalOf reads what the gateway paid out, only in the order\'s currency', () => {
  const stripe = { _stripe_fee: '0.52', _stripe_net: '30.28', _stripe_currency: 'GBP' }
  assert.equal(paidTotalOf(order({ meta: stripe })), '30.80')
  assert.equal(paidTotalOf(order({ meta: { _paypal_fee: '1.00', _paypal_net: '29.00', _paypal_currency: 'GBP' } })), '30.00')
  assert.equal(paidTotalOf(order({ currency: 'EUR', meta: stripe })), null, 'paid out in another currency')
  assert.equal(paidTotalOf(order({ meta: { ...stripe, _stripe_net: 'redacted' } })), null)
  assert.equal(paidTotalOf(order({ meta: { _stripe_fee: '0.52', _stripe_net: '30.28' } })), null, 'currency not known')
  assert.equal(paidTotalOf(order()), null)
})

// --- What the order settles ---

test('pricedAt is the order\'s GMT instant, and the business identifier is what the order settled', () => {
  const read = (o: WcFullOrder) => quoteInputFromWcOrder(o, catalogue(), 'recorded_prices')
  const exempt = read(order({ country: 'DE', exempt: 'yes', vatNumber: 'redacted' }))
  assert.equal(exempt.input.pricedAt, '2026-11-02T10:00:00Z')
  assert.equal(exempt.input.customerType, 'business')
  assert.equal(exempt.overrides.businessId!.state, 'valid')
  const refused = read(order({ country: 'DE', exempt: 'no', vatNumber: 'redacted' }))
  assert.deepEqual([refused.input.customerType, refused.overrides.businessId], ['business', { state: 'invalid' }])
  const private_ = read(order({ country: 'DE', exempt: 'no' }))
  assert.deepEqual([private_.input.customerType, private_.input.vatNumber, private_.overrides.businessId], ['private', null, { state: 'not_checked' }])
})

test('the recorded rate is inverted, and the markup of the day is put on it', () => {
  const at = (created: string) => quoteInputFromWcOrder(order({ currency: 'EUR', created, meta: { _base_currency_exchange_rate: '0.83579894' }, lines: [{ subtotal: '6.07' }] }), catalogue(), 'live').overrides.fx!
  // 1 / 0.83579894 = 1.19646000 (0.83579894 x 1.19646 = 1.0000000 to 9 places).
  // Before 2026-12-23 13:56 UTC the markup was 0.02 ADDED to the rate: 4.99 x (1.196460 + 0.02) = 4.99 x 1.216460 = 6.0701354, so 6.07.
  // From that instant it is 2% OF the rate: 4.99 x 1.196460 x 1.02 = 4.99 x 1.2203892 = 6.0897421, so 6.09.
  const product: ProductFact = {
    productId: 'p', sku: 'INV', name: 'Invented', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: '4.99', salePriceBase: null, salesPriceTaxInclusive: false,
    taxCategory: 'STANDARD', parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null,
    oversellAllowed: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCode: null, isBackorder: false,
  }
  const priceWith = (fx: ReturnType<typeof at>) => computeQuote(
    { lines: [{ productId: 'p', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null, shipTo: null, billTo: null, currency: 'EUR', codes: [], shippingOptionId: null, pricedAt: '2026-11-02T10:00:00Z' },
    { baseCurrency: 'GBP', products: [product], fx },
  ).lines[0]!.unitPrice
  assert.equal(priceWith(at('2026-12-23T13:55:59')), '6.07')
  assert.equal(priceWith(at('2026-12-23T13:56:00')), '6.09')
  // The base currency needs no meta; a foreign order without a usable value has no rate, never a rate of 1.
  assert.deepEqual(quoteInputFromWcOrder(order(), catalogue(), 'live').overrides.fx, { ok: true, rate: '1', surchargePercent: '0', asOf: '2026-11-02T10:00:00Z' })
  for (const value of [undefined, '0', '-1', 'redacted', '']) {
    const fx = quoteInputFromWcOrder(order({ currency: 'EUR', meta: value === undefined ? {} : { _base_currency_exchange_rate: value } }), catalogue(), 'live').overrides.fx
    assert.deepEqual(fx, { ok: false }, String(value))
  }
})

test('an order that cannot be replayed is skipped with its reason, never guessed', () => {
  const skip = (o: WcFullOrder, products?: Product[]) => quoteInputFromWcOrder(o, catalogue(products), 'recorded_prices', { recordedShipping: true }).skip
  assert.equal(skip(order({ status: 'cancelled' })), 'cancelled')
  assert.equal(skip(order({ status: 'failed' })), 'failed')
  assert.equal(skip(order({ lines: [] })), 'no_lines')
  assert.equal(skip(order({ lines: [{ product: 99, subtotal: '4.99' }] })), 'unmapped_product')
  // 10.00 for 3 units is no unit price, and the line carries no record of a changed price.
  assert.equal(skip(order({ lines: [{ quantity: 3, subtotal: '10.00' }] })), 'unsupported_line')
  // Two lines of one product at two prices: the engine holds one price for a product.
  assert.equal(skip(order({ lines: [{ subtotal: '4.99' }, { subtotal: '3.99' }] })), 'unsupported_line')
  assert.equal(skip(order({ fees: [{ name: 'Fee (store credit)', total: '-1.00' }] })), 'unsupported_line')
  assert.equal(skip(order({ shipping: [{ total: '3.95' }, { total: '1.00' }] })), 'unsupported_line')
})

test('a schema 1 recording is refused: it holds no prices', () => {
  const { shop, ...old } = recording([{ id: 10, regular: '4.99' }])
  assert.ok(shop)
  assert.throws(() => replayCatalogueOf({ ...old, schemaVersion: 1 }), /schema 1 recording holds no prices/)
})

test('a product id resolves through the shop catalogue map, language copies included', () => {
  const base = recording([{ id: 10, regular: '4.99' }])
  base.shop!.catalogueMap.products = [
    { id: '10', parentId: null, variation: false, sku: 'INV-10', group: '10', sellable: true, categoryIds: ['15'], brandIds: [] },
    { id: '210', parentId: null, variation: false, sku: 'INV-10', group: '10', sellable: true, categoryIds: ['15'], brandIds: [] },
    // The same SKU as product 10, but no translation of it: never matched by SKU.
    { id: '999', parentId: null, variation: false, sku: 'INV-10', group: null, sellable: true, categoryIds: ['15'], brandIds: [] },
  ]
  const shopCatalogue = replayCatalogueOf(base)
  const of = (product: number) => quoteInputFromWcOrder(order({ lines: [{ product, subtotal: '4.99' }] }), shopCatalogue, 'recorded_prices')
  assert.deepEqual(of(210).input.lines, of(10).input.lines)
  assert.equal(of(10).skip, null)
  assert.equal(of(999).skip, 'unmapped_product')
})

// --- Replay reaches nothing outside ---

test('a replayed order is quoted from what it and the recording hold, and calls nothing', async () => {
  // 2 x 4.99 = 9.98; shipping 3.95; VAT (13.93 x 0.2 = 2.786) 2.79; total 16.72.
  const o = order({ lines: [{ quantity: 2, subtotal: '9.98' }], shipping: [{ total: '3.95' }], totalTax: '2.79', total: '16.72', customer: 500_001 })
  for (const mode of ['recorded_prices', 'recorded_prices_and_discounts', 'recorded_all'] as const) {
    const read = quoteInputFromWcOrder(o, catalogue(), mode, { recordedShipping: true })
    const { deps, calls } = offlineQuoteDeps(read.overrides)
    const got = await quote(read.input, deps)
    assert.deepEqual(calls, [], mode)
    assert.equal(got.status, 'complete', mode)
    assert.deepEqual(quotePartsOf(got as CompleteQuote), wooPartsOf(o), mode)
  }
  // Without the recorded shipping no option is chosen and there is no provider: the quote says so.
  const read = quoteInputFromWcOrder(o, catalogue(), 'recorded_prices')
  const { deps, calls } = offlineQuoteDeps(read.overrides)
  const got = await quote(read.input, deps)
  assert.deepEqual([read.input.shippingOptionId, calls, got.status], [null, [], 'incomplete'])
})

test('recorded discounts are taken from the order, not computed', async () => {
  // The order's own line total is 20% off; no rule or coupon of the recording says so. 9.98 - 2.00 = 7.98; VAT 1.596 = 1.60.
  const o = order({ lines: [{ quantity: 2, subtotal: '9.98', total: '7.98' }], coupons: [{ code: 'coupon-1', discount: '2.00', type: 'percent' }], shipping: [{ total: '0.00' }], totalTax: '1.60', total: '9.58' })
  for (const mode of ['recorded_prices_and_discounts', 'recorded_all'] as ReplayMode[]) {
    const read = quoteInputFromWcOrder(o, catalogue(), mode, { recordedShipping: true })
    const { deps, calls } = offlineQuoteDeps(read.overrides)
    const got = await quote(read.input, deps)
    assert.deepEqual([calls, got.status], [[], 'complete'])
    assert.deepEqual(quotePartsOf(got as CompleteQuote), wooPartsOf(o), mode)
  }
})

test('recordedDuty takes the duty fee from the order', async () => {
  // Germany, over 150 EUR (order in EUR, rate 1 for the threshold): 200.00 of goods, duty 12.00 taxed, 19% VAT.
  // VAT (200.00 + 12.00) x 0.19 = 40.28; total 200.00 + 12.00 + 40.28 = 252.28.
  const eur = recording([{ id: 10, regular: '4.99' }])
  eur.taxRates = [{ id: 2, country: 'DE', state: '', rate: '19.0000', name: 'DE VAT', class: 'standard', compound: false, shipping: true, priority: 1 }]
  const o = order({
    currency: 'EUR', country: 'DE', meta: { _base_currency_exchange_rate: '0.80000000' }, lines: [{ subtotal: '200.00' }], rate: 19,
    shipping: [{ total: '0.00' }], fees: [{ name: 'Fee', total: '12.00', tax: '2.28', kind: 'duty_fee' }], totalTax: '40.28', total: '252.28',
  })
  const read = quoteInputFromWcOrder(o, replayCatalogueOf(eur), 'recorded_prices', { recordedShipping: true, recordedDuty: true } as ReplayOptions)
  const { deps, calls } = offlineQuoteDeps(read.overrides)
  const got = await quote(read.input, deps)
  assert.deepEqual([calls, got.status], [[], 'complete'])
  assert.deepEqual(quotePartsOf(got as CompleteQuote), wooPartsOf(o))
})

// --- The cases in tests/fixtures/cart-replay (see the README there) ---

const CASE_DIR = path.join(process.cwd(), 'tests/fixtures/cart-replay')
const RULE_TYPES = ['wdr_simple_discount', 'wdr_bulk_discount', 'wdr_buy_x_get_y_discount'] // the set discount is out: no paid order used it
const COUPON_TYPES = ['percent', 'fixed_cart', 'fixed_product', 'store_credit']

type Case = {
  name: string; orderId: number; sum: string[]; discounts?: 'recorded'; reason?: string
  rules?: Record<string, unknown>[]; coupons?: NonNullable<WooRecording['shop']>['coupons']; settings?: ReplaySettings // in place of the file's
}
type CaseFile = { real?: boolean; settings?: ReplaySettings; recording: WooRecording; cases: Case[] }

const caseFiles = () => (existsSync(CASE_DIR) ? readdirSync(CASE_DIR).filter((name) => name.endsWith('.json')).sort() : [])
  .map((name) => ({ name, file: JSON.parse(readFileSync(path.join(CASE_DIR, name), 'utf8')) as CaseFile }))

async function replayCase(file: CaseFile, one: Case) {
  const recording = validateRecording(file.recording)
  const shop = recording.shop!
  const order = recording.orders.find((o) => o.id === one.orderId) as unknown as WcFullOrder
  assert.ok(order, `${one.name}: the recording holds no order ${one.orderId}`)
  const shopCatalogue = replayCatalogueOf({ ...recording, shop: { ...shop, rules: one.rules ?? shop.rules, coupons: one.coupons ?? shop.coupons } }, one.settings ?? file.settings)
  const mode = one.discounts === 'recorded' ? 'recorded_prices_and_discounts' : 'recorded_prices'
  const read = quoteInputFromWcOrder(order, shopCatalogue, mode, { recordedShipping: true, recordedDuty: true })
  assert.equal(read.skip, null, one.name)
  const { deps, calls } = offlineQuoteDeps(read.overrides)
  const got = await quote(read.input, deps)
  assert.deepEqual(calls, [], one.name)
  assert.equal(got.status, 'complete', `${one.name}: ${JSON.stringify(got.status === 'incomplete' ? got.reasons : [])}`)
  return { got: got as CompleteQuote, order, shopCatalogue }
}

test('each case in tests/fixtures/cart-replay/*.json matches to the penny on every part', async () => {
  const files = caseFiles()
  assert.ok(files.flatMap(({ file }) => file.cases).length > 0, 'the directory holds no case')
  const computed = new Set<string>()
  for (const { name, file } of files) {
    assert.ok(file.cases.length > 0, `${name} holds no case`)
    for (const one of file.cases) {
      if (one.discounts !== undefined) {
        assert.equal(one.discounts, 'recorded', one.name)
        assert.ok(one.reason?.trim(), `${one.name}: recorded discounts need a reason`)
      }
      const { got, order, shopCatalogue } = await replayCase(file, one)
      assert.deepEqual(quotePartsOf(got), wooPartsOf(order), `${name}: ${one.name}`)
      if (!file.real || one.discounts === 'recorded') continue
      for (const entry of got.trace) {
        if (entry.code !== 'rule_applied') continue
        computed.add(String(shopCatalogue.ruleRows.find((row) => String(row.id) === entry.detail.ruleId)?.discount_type))
      }
      for (const line of order.coupon_lines ?? []) {
        const row = shopCatalogue.coupons[String((line as { code?: unknown }).code).replace(/-store_credit$/i, '')]
        if (row) computed.add(String(row.discount_type) === 'smart_coupon' ? 'store_credit' : String(row.discount_type))
      }
    }
  }
  // Starts to apply with the first real case.
  if (files.some(({ file }) => file.real)) {
    assert.deepEqual([...RULE_TYPES, ...COUPON_TYPES].filter((type) => !computed.has(type)), [], 'types without a case with computed discounts')
  }
})

test('the synthetic case (the worked basket of the engine as a hand-written order): all seven parts equal', async () => {
  const file = caseFiles().find(({ name }) => name === 'synthetic.json')?.file
  assert.ok(file, 'synthetic.json is missing')
  const { got, order } = await replayCase(file, file.cases[0]!)
  // 3 x 4.99 + 12.49 = 27.46; shipping 3.95; VAT 31.41 x 0.2 = 6.282 -> 6.28; total 37.69.
  const expected = { linePrices: '27.46', discounts: '0.00', shipping: '3.95', duty: '0.00', fees: '0.00', vat: '6.28', total: '37.69' }
  assert.deepEqual(wooPartsOf(order), expected)
  assert.deepEqual(quotePartsOf(got), expected)
})
