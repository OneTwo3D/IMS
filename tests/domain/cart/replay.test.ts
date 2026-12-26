import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { legacyDutySkip, offlineQuoteDeps, paidTotalOf, settledDeps, quoteInputFromWcOrder, quotePartsOf, replayCatalogueOf, vatRoundingOf, wooPartsOf, type ReplayMode, type ReplayOptions, type ReplaySettings } from '@/lib/domain/cart/comparison/from-wc-order'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import { quote } from '@/lib/domain/cart/quote/gather-facts'
import type { CompleteQuote, CouponFact, ProductFact } from '@/lib/domain/cart/quote/types'
import { insideGitWorkTree, validateRecording, type WooRecording } from '@/lib/ops/woo-recording'

// Every order, product, coupon and rule here is invented.

type Line = { product?: number; variation?: number; quantity?: number; subtotal: string; total?: string; tax?: string; wdr?: unknown }
type Order = {
  currency?: string; country?: string; postcode?: string; created?: string; status?: string; customer?: number; exempt?: 'yes' | 'no'; vatNumber?: string
  lines?: Line[]; shipping?: { total: string; title?: string; method?: string; instance?: string }[]
  fees?: { name?: string; total: string; tax?: string; kind?: string }[]
  coupons?: { code: string; discount: string; tax?: string; type?: string | null; virtual?: boolean; info?: false }[]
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
      meta_data: l.wdr === undefined ? [] : [{ id: 1, key: '_wdr_discounts', value: l.wdr }],
    })),
    tax_lines: [{ id: 1, rate_id: 1, rate_percent: o.rate ?? 20 }],
    shipping_lines: (o.shipping ?? [{ total: '0.00' }]).map((s, i) => ({ id: 50 + i, method_title: s.title ?? 'Shipping', method_id: s.method ?? 'flat_rate', instance_id: s.instance ?? '3', total: s.total, total_tax: '0.00', taxes: [], meta_data: [] })),
    fee_lines: (o.fees ?? []).map((f, i) => ({ id: 60 + i, name: f.name ?? 'Fee', total: f.total, total_tax: f.tax ?? '0.00', taxes: [], meta_data: f.kind ? [{ id: 1, key: '_wclc_fee', value: '1' }, { id: 2, key: '_wclc_fee_kind', value: f.kind }] : [] })),
    coupon_lines: (o.coupons ?? []).map((c, i) => ({ id: 70 + i, code: c.code, discount: c.discount, discount_tax: c.tax ?? '0.00', meta_data: c.info === false ? [] : [{ id: 1, key: 'coupon_info', value: JSON.stringify([c.virtual ? 0 : i + 1, c.code, c.type === undefined ? 'percent' : c.type, c.discount]) }] })),
    refunds: [],
  } as unknown as WcFullOrder
}

/** `_wdr_discounts` of a line: unit prices ex VAT in the order's currency, and the rules that were looked at. */
const wdr = (initial: number, discounted: number, quantity = 1, ruleId = 1, appliedIn = 'product_level') => ({
  initial_price: initial, discounted_price: discounted, is_free_product: false, saved_amount: Number(((initial - discounted) * quantity).toFixed(6)),
  applied_rules: { [ruleId]: { id: ruleId, type: 'simple_discount', discount: { applied_in: appliedIn, discount_type: 'percentage', discount_value: 10, discount_quantity: quantity, discount_price: initial - discounted } } },
})

type Product = { id: number; parent?: number; regular: string; sale?: string; categories?: string[] }

function recording(products: Product[], shop: Partial<NonNullable<WooRecording['shop']>> = {}): WooRecording {
  const entry = (p: Product) => ({
    productId: p.parent ?? p.id, variationId: p.parent ? p.id : 0, sku: `INV-${p.id}`, type: p.parent ? 'variation' : 'simple', status: 'publish', manageStock: false, stockQuantity: null,
    parentId: p.parent ?? 0, regularPrice: p.regular, salePrice: p.sale ?? null, saleFrom: null, saleTo: null, modifiedAt: null, categoryIds: p.parent ? [] : p.categories ?? ['15'],
    weight: '0.10', length: null, width: null, height: null, hsCode: '8477900000', countryOfOrigin: 'CN', taxClass: '', shippingClass: null, virtual: false,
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
  const o = order({ lines: [{ quantity: 2, subtotal: '24.98', total: '23.73' }], coupons: [{ code: 'rule-label-1', discount: '1.25', type: 'fixed_cart', virtual: true }] })
  assert.equal(wooPartsOf(o).discounts, '1.25')
})

test('a price-change rule is in linePrices', () => {
  // 2 x 12.49 less 5% = 23.731: the line carries the changed price and no discount.
  const o = order({ lines: [{ quantity: 2, subtotal: '23.73', wdr: wdr(12.49, 11.8655, 2) }] })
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

test('paidTotalOf: a stored payout currency must be the order\'s; with none stored the sum has to be near the stored total', () => {
  const stripe = { _stripe_fee: '0.52', _stripe_net: '30.28', _stripe_currency: 'GBP' }
  assert.equal(paidTotalOf(order({ meta: stripe, total: '30.82' })), '30.80')
  assert.equal(paidTotalOf(order({ currency: 'EUR', meta: stripe, total: '30.80' })), null, 'paid out in another currency')
  assert.equal(paidTotalOf(order({ meta: { ...stripe, _stripe_net: 'redacted' }, total: '30.80' })), null)
  // PayPal stores no currency: 1.10 + 29.70 = 30.80.
  const paypal = { _paypal_fee: '1.10', _paypal_net: '29.70' }
  assert.equal(paidTotalOf(order({ meta: paypal, total: '30.80' })), '30.80')
  assert.equal(paidTotalOf(order({ meta: paypal, total: '30.85' })), '30.80', '5p away')
  assert.equal(paidTotalOf(order({ meta: paypal, total: '30.86' })), null, '6p away')
  assert.equal(paidTotalOf(order({ meta: paypal, total: '' })), null)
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
    oversellAllowed: false, soldFree: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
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
  assert.equal(skip(order({ lines: [{ quantity: 3, subtotal: '10.00' }] })), 'unpriced_line')
  // Two lines of one product at two prices: the engine holds one price for a product.
  assert.equal(skip(order({ lines: [{ subtotal: '4.99' }, { subtotal: '3.99' }] })), 'two_prices')
  assert.equal(skip(order({ lines: [{ quantity: 0, subtotal: '4.99' }] })), 'bad_quantity')
  assert.equal(skip(order({ created: 'not a date' })), 'unreadable_date')
  assert.equal(skip(order({ fees: [{ name: 'Fee (store credit)', total: '-1.00' }] })), 'credit_conflict')
  assert.equal(skip(order({ shipping: [{ total: '3.95' }, { total: '1.00' }] })), 'two_shipping_lines')
  assert.equal(skip(order({ fees: [{ total: '1.00', kind: 'redacted' }] })), 'unknown_fee_kind')
  assert.equal(skip(order({ fees: [{ total: '1.00', kind: 'surprise' }] })), 'unknown_fee_kind')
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
  name: string; orderId: number; sum: string[]; discounts?: 'recorded'; reason?: string; skip?: string
  rules?: Record<string, unknown>[]; coupons?: NonNullable<WooRecording['shop']>['coupons']; settings?: ReplaySettings // in place of the file's
}
type CaseFile = { real?: boolean; settings?: ReplaySettings; recording: WooRecording; cases: Case[] }

const readCases = (directory: string) => (existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith('.json')).sort() : [])
  .map((name) => ({ name, file: JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as CaseFile }))

/** Recorded orders of the shop hold its prices and rules: they live outside this public repository, in the directory this variable names. */
function realCaseFiles() {
  const directory = process.env.CART_REPLAY_REAL_DIR
  if (!directory) return []
  assert.ok(!insideGitWorkTree(directory), 'CART_REPLAY_REAL_DIR must be outside every git work tree')
  const files = readCases(directory)
  assert.ok(files.length > 0, 'CART_REPLAY_REAL_DIR holds no case file')
  return files.map(({ name, file }) => ({ name, file: { ...file, real: true } }))
}

const caseFiles = () => [...readCases(CASE_DIR), ...realCaseFiles()]

test('the repository holds invented cases only', () => {
  assert.deepEqual(readCases(CASE_DIR).filter(({ file }) => file.real !== undefined).map(({ name }) => name), [])
})

function readCase(file: CaseFile, one: Case) {
  const recording = validateRecording(file.recording)
  const shop = recording.shop!
  const order = recording.orders.find((o) => o.id === one.orderId) as unknown as WcFullOrder
  assert.ok(order, `${one.name}: the recording holds no order ${one.orderId}`)
  const shopCatalogue = replayCatalogueOf({ ...recording, shop: { ...shop, rules: one.rules ?? shop.rules, coupons: one.coupons ?? shop.coupons } }, one.settings ?? file.settings)
  const mode = one.discounts === 'recorded' ? 'recorded_prices_and_discounts' : 'recorded_prices'
  const read = quoteInputFromWcOrder(order, shopCatalogue, mode, { recordedShipping: true, recordedDuty: true })
  return { read, order, shopCatalogue }
}

async function replayCase(file: CaseFile, one: Case) {
  const { read, order, shopCatalogue } = readCase(file, one)
  assert.equal(read.skip, null, one.name)
  // Every case is an order as the shop prices it, so sale items are treated its way (the engine itself sells at the lower price).
  const { deps, calls } = offlineQuoteDeps({ ...read.overrides, saleAgainstRule: 'shop' })
  const got = await quote(read.input, deps)
  assert.deepEqual(calls, [], one.name)
  assert.equal(got.status, 'complete', `${one.name}: ${JSON.stringify(got.status === 'incomplete' ? got.reasons : [])}`)
  // The plain rate of the quote's currency: 1 in the base currency, and always known on a quote that is complete.
  if (read.input.currency === 'GBP') assert.equal(got.fxRateToBase, '1', one.name)
  else assert.match(got.fxRateToBase ?? '', /^\d+(\.\d+)?$/, one.name)
  return { got: got as CompleteQuote, order, shopCatalogue }
}

/** The coupon types a quote computed: of the order's coupon lines, those whose code the quote accepted. */
function couponTypesComputed(got: CompleteQuote, codes: string[], order: WcFullOrder, shopCatalogue: ReturnType<typeof replayCatalogueOf>): string[] {
  const rejected = new Set(got.rejectedCodes.map((entry) => entry.index))
  return (order.coupon_lines ?? []).flatMap((line) => {
    const code = String((line as { code?: unknown }).code)
    const index = codes.indexOf(code)
    const row = index >= 0 && !rejected.has(index) ? shopCatalogue.coupons[code.replace(/-store_credit$/i, '')] : undefined
    return row ? [String(row.discount_type) === 'smart_coupon' ? 'store_credit' : String(row.discount_type)] : []
  })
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
      if (one.skip !== undefined) {
        assert.equal(readCase(file, one).read.skip, one.skip, `${name}: ${one.name}`)
        continue
      }
      const { got, order, shopCatalogue } = await replayCase(file, one)
      assert.deepEqual(quotePartsOf(got), wooPartsOf(order), `${name}: ${one.name}`)
      if (!file.real || one.discounts === 'recorded') continue
      for (const entry of got.trace) {
        if (entry.code !== 'rule_applied') continue
        computed.add(String(shopCatalogue.ruleRows.find((row) => String(row.id) === entry.detail.ruleId)?.discount_type))
      }
      for (const type of couponTypesComputed(got, readCase(file, one).read.input.codes, order, shopCatalogue)) computed.add(type)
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

// --- Missing data is a skip, never a complete and wrong quote ---

/** A rule as the helper lists it: 10% off everything, as a price change unless said otherwise. */
const ruleRow = (over: Record<string, unknown> = {}) => ({
  id: '1', enabled: '1', deleted: '0', exclusive: '0', priority: '1', apply_to: null, filters: '{"1":{"type":"all_products"}}', conditions: '[]',
  product_adjustments: '{"type":"percentage","value":"10","cart_label":""}', cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
  bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null, usage_limits: '0', rule_language: '[]',
  additional: '{"condition_relationship":"and"}', max_discount_sum: null, discount_type: 'wdr_simple_discount', modified_on: null, usage_limit_reached: false, ...over,
})
const labelled = ruleRow({ product_adjustments: '{"type":"percentage","value":"10","apply_as_cart_rule":"1","cart_label":"rule-label-1"}' })

test('a coupon line with id 0 is a rule\'s own coupon, whatever its name; with a positive id it is a coupon', () => {
  const read = (coupon: { code: string; virtual?: boolean; info?: false }, mode: ReplayMode = 'recorded_prices', rules: Record<string, unknown>[] = [labelled]) =>
    quoteInputFromWcOrder(order({ coupons: [{ discount: '0.50', ...coupon }] }), catalogue(undefined, { rules, coupons: [{ code: 'rule-label-1', row: couponRow() }] }), mode)
  assert.deepEqual([read({ code: 'rule-label-1', virtual: true }).skip, read({ code: 'rule-label-1', virtual: true }).input.codes], [null, []])
  // A real coupon whose name is a rule's label.
  assert.deepEqual(read({ code: 'rule-label-1' }).input.codes, ['rule-label-1'])
  // The rule was renamed or deleted since the order: its discount cannot be computed, and it can still be taken from the order.
  const renamed = { code: 'rule-label-9', virtual: true }
  assert.equal(read(renamed).skip, 'rule_missing')
  assert.equal(read({ code: 'rule-label-1', virtual: true }, 'recorded_prices', [ruleRow({ ...labelled, enabled: '0' })]).skip, 'rule_missing')
  assert.deepEqual([read(renamed, 'recorded_prices_and_discounts').skip, read(renamed, 'recorded_prices_and_discounts').input.codes], [null, []])
})

test('a code the shop has no coupon for now is missing data; store credit is applied from the order', async () => {
  const gone = (type: string | null, code = 'coupon-1') => order({ lines: [{ quantity: 2, subtotal: '9.98', total: '8.98' }], coupons: [{ code, discount: '1.00', type }] })
  assert.equal(quoteInputFromWcOrder(gone('percent'), catalogue(), 'recorded_prices').skip, 'coupon_missing')
  assert.equal(quoteInputFromWcOrder(gone(null, 'wlr-coupon-1'), catalogue(), 'recorded_prices').skip, 'coupon_missing')
  assert.equal(quoteInputFromWcOrder(gone('percent'), catalogue(), 'recorded_prices_and_discounts').skip, null)
  // 4.99 + 0.00 shipping, VAT 0.998 = 1.00, total 5.99; 2.00 of credit: 3.99 left to pay.
  const paid = order({ coupons: [{ code: 'coupon-2-STORE_CREDIT', discount: '2.00', type: 'smart_coupon' }], totalTax: '1.00', total: '3.99', lines: [{ subtotal: '4.99', tax: '0.998' }] })
  const read = quoteInputFromWcOrder(paid, catalogue(), 'recorded_prices', { recordedShipping: true })
  const { deps, calls } = offlineQuoteDeps(read.overrides)
  const got = await quote(read.input, deps) as CompleteQuote
  assert.deepEqual([read.skip, calls, got.status, got.rejectedCodes, got.amountDue], [null, [], 'complete', [], '3.99'])
  assert.deepEqual(quotePartsOf(got), wooPartsOf(paid))
})

test('a changed line price is taken from the order\'s record, never from today\'s price', async () => {
  // Sold at 9.00 after 10% off 10.00; today the product costs 12.00.
  const sold = order({ lines: [{ quantity: 2, subtotal: '18.00', tax: '3.60', wdr: wdr(10, 9, 2) }], totalTax: '3.60', total: '21.60' })
  const today = (rules: Record<string, unknown>[]) => catalogue([{ id: 10, regular: '12.00' }], { rules })
  const read = quoteInputFromWcOrder(sold, today([ruleRow()]), 'recorded_prices', { recordedShipping: true })
  const { deps } = offlineQuoteDeps(read.overrides)
  const got = await quote(read.input, deps) as CompleteQuote
  assert.deepEqual([got.status, got.lines[0]!.unitPrice, quotePartsOf(got).linePrices, got.totals.grandTotal], ['complete', '10.00', '18.00', '21.60'])
  // The rule that changed the price is gone.
  assert.equal(quoteInputFromWcOrder(sold, today([]), 'recorded_prices').skip, 'rule_missing')
  assert.equal(quoteInputFromWcOrder(sold, today([ruleRow({ id: '2' })]), 'recorded_prices').skip, 'rule_missing')
  assert.equal(quoteInputFromWcOrder(sold, today([]), 'recorded_prices_and_discounts').skip, null)
  // A rule that was listed and did not win (nothing saved) need not be there.
  assert.equal(quoteInputFromWcOrder(order({ lines: [{ subtotal: '10.00', wdr: wdr(10, 10, 1, 7) }] }), today([]), 'recorded_prices').skip, null)
  // The shop's float noise: 11.960999999999999 is 11.961, and 13.29 less it is what was saved.
  const noisy = order({ lines: [{ subtotal: '11.961', wdr: wdr(13.29, 11.960999999999999) }] })
  assert.equal(quoteInputFromWcOrder(noisy, today([ruleRow()]), 'recorded_prices').skip, null)
})

test('a record of a changed price that cannot be read is a skip', () => {
  const skip = (value: unknown) => quoteInputFromWcOrder(order({ lines: [{ subtotal: '9.00', wdr: value }] }), catalogue(undefined, { rules: [ruleRow()] }), 'recorded_prices').skip
  for (const value of [1, 'redacted', {}, { ...wdr(10, 9), initial_price: 'redacted' }, { ...wdr(10, 9), saved_amount: undefined }, { ...wdr(10, 9), applied_rules: 'x' }, wdr(10, 8)]) {
    assert.equal(skip(value), 'unreadable_wdr', JSON.stringify(value))
  }
  assert.equal(skip(JSON.stringify(wdr(10, 9))), null, 'JSON text is read too')
})

test('store-credit records that disagree skip the order', () => {
  const skip = (o: WcFullOrder) => quoteInputFromWcOrder(o, catalogue(), 'recorded_prices_and_discounts').skip
  // A contribution with no coupon line for it.
  assert.equal(skip(order({ meta: { smart_coupons_contribution: { 'coupon-1': '10.00' } } })), 'credit_conflict')
  // In EUR the contribution is in GBP, beside the line's own GBP figures: that is no disagreement.
  const eur = order({ currency: 'EUR', meta: { _base_currency_exchange_rate: '0.80000000', smart_coupons_contribution: { 'coupon-1-STORE_CREDIT': '4.00' } }, coupons: [{ code: 'coupon-1-STORE_CREDIT', discount: '5.00', type: 'smart_coupon' }] })
  ;(eur.coupon_lines![0] as unknown as { meta_data: unknown[] }).meta_data.push({ id: 2, key: 'discount_amount_base_currency', value: '4.00' }, { id: 3, key: 'discount_amount_tax_base_currency', value: '0' })
  assert.equal(skip(eur), null)
  // A coupon line with no record of its type at all.
  assert.equal(skip(order({ coupons: [{ code: 'coupon-1', discount: '1.00', info: false }] })), 'no_coupon_type')
  assert.equal(skip(order({ coupons: [{ code: 'gift card 5', discount: '1.00', info: false }] })), 'credit_conflict')
  // A rule's line recognised by its name alone, on a line with no record.
  assert.equal(quoteInputFromWcOrder(order({ coupons: [{ code: 'rule-label-1', discount: '1.00', info: false }] }), catalogue(undefined, { rules: [labelled] }), 'recorded_prices_and_discounts').skip, null)
})

test('a blank amount, a missing shipping line and a deleted product are skips with their own reason', () => {
  const skip = (o: WcFullOrder, shop: Partial<NonNullable<WooRecording['shop']>> = {}) => quoteInputFromWcOrder(o, catalogue(undefined, shop), 'recorded_prices').skip
  for (const o of [
    order({ lines: [{ subtotal: '' }] }), order({ lines: [{ subtotal: '4.99', total: '' }] }), order({ lines: [{ subtotal: '4.99', tax: '' }] }),
    order({ shipping: [{ total: '' }] }), order({ fees: [{ total: '' }] }), order({ coupons: [{ code: 'coupon-1', discount: '' }] }), order({ total: '' }), order({ totalTax: '' }),
  ]) assert.equal(skip(o), 'blank_amount')
  assert.equal(skip(order({ shipping: [] })), 'no_shipping_line')
  assert.equal(skip(order({ shipping: [{ total: '0.00', title: 'Shipped by FedEx' }] })), 'no_shipping_line')
  const virtual = recording([{ id: 10, regular: '4.99' }])
  virtual.catalogue[0]!.virtual = true
  assert.equal(quoteInputFromWcOrder(order({ shipping: [] }), replayCatalogueOf(virtual), 'recorded_prices').skip, null)
  assert.equal(skip(order(), { deletedProducts: ['10'] }), 'deleted_product')
  assert.equal(skip(order({ lines: [{ product: 30, variation: 31, subtotal: '4.99' }] }), { deletedProducts: ['30'] }), 'deleted_product')
})

test('an old duty line cannot stand for the engine\'s flat duty under the EU low-value scheme', () => {
  const eur = recording([{ id: 10, regular: '4.99' }])
  const legacy = (goods: string) => order({
    currency: 'EUR', country: 'DE', meta: { _base_currency_exchange_rate: '0.80000000' }, lines: [{ subtotal: goods }], fees: [{ name: 'EU Import Duty', total: '4.50' }],
  })
  const skip = (goods: string, mode: ReplayMode = 'recorded_prices') => quoteInputFromWcOrder(legacy(goods), replayCatalogueOf(eur), mode, { recordedDuty: true }).skip
  assert.equal(skip('20.00'), 'legacy_duty')
  assert.equal(skip('20.00', 'live'), 'legacy_duty')
  assert.equal(skip('20.00', 'recorded_all'), 'legacy_duty')
  // Above 150 EUR the engine takes the duty from the order, the old line with it.
  assert.equal(skip('200.00'), null)
  assert.equal(skip('200.00', 'live'), null)
})

// --- Live mode ---

test('live mode passes the recorded shipping and duty on when asked, and names no option when not', () => {
  const o = order({ shipping: [{ total: '3.95' }], fees: [{ name: 'Fee', total: '12.00', kind: 'duty_fee' }] })
  const plain = quoteInputFromWcOrder(o, catalogue(), 'live')
  assert.deepEqual([plain.input.shippingOptionId, plain.overrides.shipping, plain.overrides.duty, plain.overrides.products], [null, undefined, undefined, undefined])
  const read = quoteInputFromWcOrder(o, catalogue(), 'live', { recordedShipping: true, recordedDuty: true })
  assert.equal(read.input.shippingOptionId, 'recorded:flat_rate:3')
  const shipping = read.overrides.shipping!
  assert.deepEqual(shipping.ok && shipping.value.map((option) => [option.id, option.net]), [['recorded:flat_rate:3', '3.95']])
  const duty = read.overrides.duty!
  assert.equal(duty.ok && duty.value.duty, '12.00')
  assert.equal(read.overrides.products, undefined, 'the rest is gathered')
})

test('a live-mode input is quoted against providers, with a settled order\'s coupons treated as usable', async () => {
  // 2 x 4.99 = 9.98 less 10% = 1.00 -> 8.98; the provider's shipping 3.95; VAT 12.93 x 0.2 = 2.586 -> 2.59; total 15.516 -> 15.52.
  const o = order({ lines: [{ quantity: 2, subtotal: '9.98', total: '8.98' }], coupons: [{ code: 'coupon-1', discount: '1.00' }] })
  const read = quoteInputFromWcOrder(o, catalogue(), 'live')
  const stored = replayCatalogueOf(recording([{ id: 10, regular: '4.99' }]))
  const { deps, calls } = offlineQuoteDeps({ ...read.overrides, products: [{ ...stored.products['wc-10']!.fact, salesPriceBase: '4.99' }], taxRates: stored.taxRates, freeShipping: { ok: true, methods: [] } })
  const spent: CouponFact = {
    index: 0, state: 'found', kind: 'percent', amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [], categoryIds: [],
    excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {}, usageLimitReached: true, emailRestricted: true, modifiedAt: null,
  }
  const providers = settledDeps({
    ...deps, rules: async () => ({ ok: true, rules: [] }), coupons: async () => [spent],
    shipping: { options: async () => ({ ok: true, value: [{ id: 'live:1', label: 'Courier', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' }] }) },
  })
  const got = await quote({ ...read.input, shippingOptionId: 'live:1' }, providers) as CompleteQuote
  assert.deepEqual([calls, got.status, got.totals.grandTotal], [[], 'complete', '15.52'])
  // A code the shop no longer has is missing data: the quote is refused, not completed without the discount.
  const gone = await quote({ ...read.input, shippingOptionId: 'live:1' }, { ...providers, coupons: settledDeps({ ...deps, coupons: async () => [{ index: 0, state: 'not_found' }] }).coupons })
  assert.equal(gone.status, 'incomplete')
})

test('a price record is matched to the shop\'s 2 decimal line subtotal within half a penny per line, and prices the line', async () => {
  // 10% off 15.95 is 14.355, which the REST API writes as a subtotal of 14.36 (or 14.35). 3 of them: 43.065, written 43.07 or 43.06.
  const skip = (subtotal: string, quantity = 1, unit = 14.354999999999999) =>
    quoteInputFromWcOrder(order({ lines: [{ quantity, subtotal, wdr: wdr(15.95, unit, quantity) }] }), catalogue([{ id: 10, regular: '15.95' }], { rules: [ruleRow()] }), 'recorded_prices').skip
  for (const [subtotal, quantity] of [['14.36', 1], ['14.35', 1], ['43.07', 3], ['43.06', 3]] as const) assert.equal(skip(subtotal, quantity), null, subtotal)
  assert.equal(skip('14.36', 1, 14.35), 'unreadable_wdr', 'a penny out')
  assert.equal(skip('43.08', 3), 'unreadable_wdr')
  // 15.95 + VAT 0.2: the engine takes 10% off the record's 15.95: 14.355 -> 14.36; VAT 2.872 -> 2.87; total 17.23.
  const read = quoteInputFromWcOrder(order({ lines: [{ subtotal: '14.35', wdr: wdr(15.95, 14.355) }] }), catalogue([{ id: 10, regular: '20.00' }], { rules: [ruleRow()] }), 'recorded_prices', { recordedShipping: true })
  const got = await quote(read.input, offlineQuoteDeps(read.overrides).deps) as CompleteQuote
  assert.deepEqual([got.lines[0]!.unitPrice, got.totals.grandTotal], ['15.95', '17.23'])
  // Two lines of one product under one record are one line, however each subtotal was rounded.
  const two = order({ lines: [{ subtotal: '14.36', wdr: wdr(15.95, 14.355) }, { quantity: 3, subtotal: '43.07', wdr: wdr(15.95, 14.355, 3) }] })
  assert.equal(quoteInputFromWcOrder(two, catalogue([{ id: 10, regular: '15.95' }], { rules: [ruleRow()] }), 'recorded_prices').skip, null)
})

test('a price record of 3 decimals prices the line', async () => {
  // Nothing saved: 11.961 is the shop's price; the line is 11.96, VAT 2.392 -> 2.39, total 14.35.
  const o = order({ lines: [{ subtotal: '11.96', tax: '2.39', wdr: wdr(11.961, 11.961) }], totalTax: '2.39', total: '14.35' })
  const read = quoteInputFromWcOrder(o, catalogue([{ id: 10, regular: '12.00' }]), 'recorded_prices', { recordedShipping: true })
  assert.equal(read.skip, null)
  const got = await quote(read.input, offlineQuoteDeps(read.overrides).deps) as CompleteQuote
  assert.deepEqual(quotePartsOf(got), wooPartsOf(o))
})

test('the legacy duty check is judged with the scheme of the quote, for a live quote too', () => {
  const o = order({ country: 'DE', fees: [{ name: 'EU Import Duty', total: '4.50' }] })
  // A GBP order with no recorded EUR rate: the input cannot tell the scheme, so the gathered quote does.
  assert.equal(quoteInputFromWcOrder(o, catalogue(), 'live', { recordedDuty: true }).skip, null)
  assert.equal(legacyDutySkip(o, { scheme: 'eu_ioss' }), 'legacy_duty')
  assert.deepEqual([legacyDutySkip(o, { scheme: 'eu_ddp' }), legacyDutySkip(o, null)], [null, null])
  assert.equal(legacyDutySkip(order({ fees: [{ total: '4.50', kind: 'duty_fee' }] }), { scheme: 'eu_ioss' }), null)
})

test('a rule that shows no cart label: its virtual line is found under the placeholder of its title', () => {
  // As the recorder writes it: the title's placeholder stands as the label.
  const read = quoteInputFromWcOrder(order({ coupons: [{ code: 'rule-label-1', discount: '0.50', virtual: true }] }), catalogue(undefined, { rules: [labelled] }), 'recorded_prices')
  assert.deepEqual([read.skip, read.input.codes], [null, []])
})

// --- Smaller gaps of a replay ---

test('recorded line amounts keep the precision the order stores', () => {
  // (A subtotal that is no unit price in pennies skips the order unless the line has a record; the discounted total is often not one.)
  const o = order({ lines: [{ quantity: 2, subtotal: '23.72', total: '21.3579' }] })
  const read = quoteInputFromWcOrder(o, catalogue(), 'recorded_prices_and_discounts')
  assert.deepEqual([read.skip, read.overrides.recordedLines], [null, [{ productId: 'wc-10', subtotal: '23.72', total: '21.3579' }]])
})

test('the VAT rounding rule is read from the shipping tax too, and a case says where the order cannot tell', () => {
  const shipped = (tax: string) => {
    const o = order({ lines: [{ subtotal: '5.00', tax: '1.00' }], shipping: [{ total: '3.33' }] })
    Object.assign(o.shipping_lines![0]!, { total_tax: tax, taxes: [{ id: 1, total: tax }] })
    return o
  }
  // 20% of 3.33 is 0.666: the goods (1.00) tell nothing, the shipping does.
  const read = (o: WcFullOrder) => { const got = quoteInputFromWcOrder(o, catalogue(), 'recorded_prices'); return [got.overrides.vatRounding, got.marks] }
  assert.deepEqual(read(shipped('0.67')), ['per_line', []])
  assert.deepEqual(read(shipped('0.666')), ['at_subtotal', []])
  assert.deepEqual(read(order({ lines: [{ subtotal: '5.00', tax: '1.00' }] })), ['at_subtotal', ['vat_rounding_undecided']])
})

test('a sale date that cannot be read is a skip; one with a zone is read', () => {
  const dated = (saleFrom: string | null, saleTo: string | null = null) => {
    const source = recording([{ id: 10, regular: '10.00', sale: '8.00' }])
    Object.assign(source.catalogue[0]!, { saleFrom, saleTo })
    return quoteInputFromWcOrder(order({ lines: [{ subtotal: '8.00' }] }), replayCatalogueOf(source), 'recorded_prices')
  }
  assert.equal(dated('redacted').skip, 'unreadable_sale_date')
  assert.equal(dated(null, 'next week').skip, 'unreadable_sale_date')
  const zoned = dated('2026-11-01T00:00:00+00:00', '2026-11-30T00:00:00Z')
  assert.deepEqual([zoned.skip, zoned.overrides.products![0]!.salePriceBase !== null], [null, true])
})

test('a rule or coupon the order used and that changed after it marks the case', () => {
  // The order is of 2026-11-02 10:00 UTC. Its line was priced by rule 1; rule 2 is another of the shop's.
  const taken = (over: { coupon?: string | null; rule?: string | null; other?: string | null; line?: boolean; virtual?: boolean }) => {
    const o = order({
      lines: [{ subtotal: '4.00', total: '3.50', ...(over.line !== false && { wdr: wdr(4.99, 4, 1, 1) }) }],
      coupons: [{ code: 'coupon-1', discount: '0.50' }, ...(over.virtual ? [{ code: 'label-1', discount: '0.00' }] : [])],
    })
    if (over.virtual) (o.coupon_lines![1] as unknown as { meta_data: unknown[] }).meta_data = [{ id: 2, key: 'coupon_info', value: JSON.stringify([0, 'label-1', 'fixed_cart', 0]) }]
    const shop = catalogue(undefined, {
      rules: [ruleRow({ modified_on: over.rule ?? null }), ruleRow({ id: 2, modified_on: over.other ?? null, cart_adjustments: JSON.stringify({ cart_label: 'label-1' }) })],
      coupons: [{ code: 'coupon-1', row: couponRow({ date_modified_gmt: over.coupon ?? null }) }],
    })
    const read = quoteInputFromWcOrder(o, shop, 'recorded_prices')
    assert.equal(read.skip, null)
    return read.marks.filter((mark) => mark === 'edited_since_order')
  }
  const [before, after] = ['2026-11-01 09:00:00', '2026-11-03 09:00:00']
  assert.deepEqual(taken({}), [])
  assert.deepEqual(taken({ coupon: '2026-11-01T09:00:00', rule: before }), [])
  assert.deepEqual(taken({ coupon: '2026-11-03T09:00:00' }), ['edited_since_order'])
  assert.deepEqual(taken({ rule: after }), ['edited_since_order'])
  assert.deepEqual(taken({ other: after }), [], 'a rule the order did not use')
  assert.deepEqual(taken({ rule: after, line: false }), [], 'no line records it')
  assert.deepEqual(taken({ other: after, virtual: true }), ['edited_since_order'], 'used as the cart rule its coupon line names')
})

test('a store credit touched since the order marks nothing; a percent coupon does', () => {
  // Store credit is payment, not a discount, and spending it may move its modified date.
  const marks = (code: string, row: Record<string, unknown>, type: string) => {
    const o = order({ coupons: [{ code, discount: '1.00', type }] })
    const shop = catalogue(undefined, { coupons: [{ code: 'coupon-1', row: couponRow({ ...row, date_modified_gmt: '2026-11-03T09:00:00' }) }] })
    const read = quoteInputFromWcOrder(o, shop, 'recorded_prices')
    assert.equal(read.skip, null)
    return read.marks.filter((mark) => mark === 'edited_since_order')
  }
  assert.deepEqual(marks('coupon-1-STORE_CREDIT', { discount_type: 'smart_coupon' }, 'smart_coupon'), [])
  assert.deepEqual(marks('coupon-1', {}, 'percent'), ['edited_since_order'])
})

test('free shipping stays known from the order\'s record where the coupon is gone', () => {
  const o = order({ coupons: [{ code: 'coupon-1', discount: '0.50' }] })
  ;(o.coupon_lines![0] as unknown as { meta_data: unknown[] }).meta_data = [{ id: 1, key: 'coupon_info', value: JSON.stringify([5, 'coupon-1', 'percent', 10, true]) }]
  for (const mode of ['recorded_prices_and_discounts', 'recorded_all'] as ReplayMode[]) {
    const [coupon] = quoteInputFromWcOrder(o, catalogue(), mode).overrides.coupons!
    assert.equal(coupon!.state === 'found' && coupon!.freeShipping, true, mode)
  }
})

test('coverage counts a coupon type only when the quote took the code', async () => {
  const taken = async (row: Record<string, unknown>) => {
    const shopCatalogue = catalogue(undefined, { coupons: [{ code: 'coupon-1', row: couponRow(row) }] })
    const o = order({ coupons: [{ code: 'coupon-1', discount: '0.50' }] })
    const read = quoteInputFromWcOrder(o, shopCatalogue, 'recorded_prices', { recordedShipping: true })
    const got = await quote(read.input, offlineQuoteDeps(read.overrides).deps) as CompleteQuote
    return couponTypesComputed(got, read.input.codes, o, shopCatalogue)
  }
  assert.deepEqual(await taken({}), ['percent'])
  assert.deepEqual(await taken({ date_expires_gmt: '2026-10-01T00:00:00' }), [], 'a rejected coupon gave no discount')
})

test('the origins of the recorded catalogue map reach the product facts; a recording without them leaves them not known', () => {
  const base = recording([{ id: 10, regular: '4.99' }])
  assert.equal(replayCatalogueOf(base).products['wc-10']!.fact.originCodes, null)
  base.shop!.catalogueMap.products[0]!.originCodes = ['CBG']
  assert.deepEqual(replayCatalogueOf(base).products['wc-10']!.fact.originCodes, ['CBG'])
})

test('a recorded virtual product is a virtual fact; a recording without the field leaves it not known', () => {
  const given = recording([{ id: 10, regular: '4.99' }])
  given.catalogue[0]!.virtual = true
  assert.equal(replayCatalogueOf(given).products['wc-10']!.fact.virtual, true)
  delete (given.catalogue[0] as { virtual?: boolean }).virtual
  assert.equal(replayCatalogueOf(given).products['wc-10']!.fact.virtual, null)
})

test('the engine itself charges the sale price where the shop dropped it: the two sale item cases', async () => {
  const file = caseFiles().find(({ name }) => name === 'synthetic.json')!.file
  const cases = file.cases.filter((one) => one.name.includes('sale item'))
  assert.equal(cases.length, 2)
  for (const one of cases) {
    const { read } = readCase(file, one)
    const got = await quote(read.input, offlineQuoteDeps(read.overrides).deps)
    assert.deepEqual([quotePartsOf(got as CompleteQuote).linePrices, quotePartsOf(got as CompleteQuote).discounts], ['19.98', '0.00'], one.name)
    assert.ok(got.trace.some((entry) => entry.code === 'sale_price_kept'), one.name)
  }
})

test('a past order with a price of 0 is replayed with that price, whatever the product is marked as', async () => {
  // Nothing for the goods, shipping 3.95; VAT 0.79; total 4.74.
  const o = order({ lines: [{ subtotal: '0.00' }], shipping: [{ total: '3.95' }], totalTax: '0.79', total: '4.74' })
  for (const mode of ['recorded_prices', 'recorded_prices_and_discounts'] as const) {
    const read = quoteInputFromWcOrder(o, catalogue(), mode, { recordedShipping: true })
    const { deps } = offlineQuoteDeps(read.overrides)
    const got = await quote(read.input, deps)
    assert.equal(got.status, 'complete', `${mode}: ${JSON.stringify(got)}`)
    assert.deepEqual(quotePartsOf(got as CompleteQuote), wooPartsOf(o), mode)
  }
})
