import assert from 'node:assert/strict'
import test from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { quotePartsOf, wooPartsOf, type ReplayCatalogue, type ReplayProduct } from '@/lib/domain/cart/comparison/from-wc-order'
import {
  chooseShippingOption, OurFault, priceEvidenceOf, remembered, replayOverlay, retryReasonOf, ruleChangedSince, shopSaleReplay, runCartComparison, sealedFrom,
  type ComparisonOptions, type ComparisonPorts, type ComparisonRow, type OrderRef, type PriceInForce,
} from '@/lib/domain/cart/comparison/run'
import { fixedBalances, fixedBusinessId, fixedDuty, fixedShipping, failingDuty, failingShipping } from '@/lib/domain/cart/providers/test-providers'
import type { DutyQuote, ShippingOption } from '@/lib/domain/cart/providers/types'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import { gatherQuoteFacts, type QuoteDeps } from '@/lib/domain/cart/quote/gather-facts'
import type { CompleteQuote, CouponFact, Quote, QuoteFacts } from '@/lib/domain/cart/quote/types'
import type { DiscountRule } from '@/lib/domain/cart/rules/types'
import { Prisma } from '../../../app/generated/prisma/client'

const NOW = new Date('2026-12-28T09:00:00.000Z')
const CREATED = '2026-12-27T10:00:00'
const CREATED_Z = `${CREATED}Z`
const dec = (value: string) => new Prisma.Decimal(value)

// --- The IMS side of a quote ---

type Row = Record<string, unknown>
const productRow = (id: string, over: Row = {}): Row => ({
  id, sku: `SKU-${id}`, name: id, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', active: true, parentId: null,
  salesPriceBase: dec('100'), salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  hsCode: '847780', countryOfOrigin: 'GB', weight: dec('0.5'), soldFree: false, depthCm: dec('10'), widthCm: dec('20'), heightCm: dec('30'), ...over,
})
const vatRow = (countryCode: string, rate: string) => ({
  id: `vat-${countryCode}`, name: `${countryCode.toUpperCase()} VAT`, rate: dec(rate), accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'BOTH', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})

function fakeDb(products: Row[], settings: Record<string, string>) {
  const fxRows = Object.entries({ EUR: '1.173', USD: '1.25' }).map(([toCurrency, rate], i) => ({ fromCurrency: 'GBP', toCurrency, rate: dec(rate), fetchedAt: new Date('2026-12-26T00:00:00Z'), source: 'manual', manualOverride: false, seq: BigInt(i) }))
  return {
    product: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => products.filter((p) => where.id.in.includes(p.id as string)) },
    taxRate: { findMany: async () => [vatRow('gb', '0.2'), vatRow('de', '0.19')] },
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

const DUTY: DutyQuote = { state: 'usable', duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }
const option = (over: Partial<ShippingOption> = {}): ShippingOption => ({ id: 'calcurates:1', label: 'Courier', courierKey: 'calcurates:1', net: '5.00', dutiesIncluded: false, source: 'provider', ...over })
const rule = (over: Partial<DiscountRule> = {}): DiscountRule => ({
  id: '7', priority: 10, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, applyAs: 'price', dateFrom: null, dateTo: null,
  type: 'simple', adjustment: { type: 'percentage', value: '10' }, ...over,
} as DiscountRule)

// --- The shop side ---

type Order = Record<string, unknown>
/** A GB order of one product at 100.00 with shipping 5.00: VAT 21.00, total 126.00. */
const wcOrder = (over: Order = {}): WcFullOrder => ({
  id: 501, number: '501', status: 'completed', currency: 'GBP', customer_id: 0, created_via: 'checkout', date_created_gmt: CREATED,
  total: '126.00', total_tax: '21.00', meta_data: [],
  billing: { country: 'GB', first_name: 'Zebedee', last_name: 'Quillfeather', email: 'zq@example.invalid', postcode: 'CB99 9ZZ', address_1: '1 Secretive Lane' },
  shipping: { country: 'GB', first_name: 'Zebedee', last_name: 'Quillfeather', postcode: 'CB99 9ZZ', address_1: '1 Secretive Lane' },
  line_items: [{ subtotal: '100.00', total: '100.00', product_id: 1, quantity: 1 }],
  shipping_lines: [{ method_id: 'calcurates', instance_id: '3', method_title: 'Courier', total: '5.00' }],
  fee_lines: [], coupon_lines: [], refunds: [], ...over,
}) as unknown as WcFullOrder

const replayProduct = (id: string, regular = '100'): ReplayProduct => ({
  regular, sale: null, saleFrom: null, saleTo: null,
  fact: {
    productId: id, sku: `SKU-${id}`, name: id, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: null, salePriceBase: null,
    salesPriceTaxInclusive: false, taxCategory: 'STANDARD', parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [],
    hsCodes: ['847780'], countryOfOrigin: 'GB', weightKg: '0.5', soldFree: false, lengthCm: '10', widthCm: '20', heightCm: '30',
    shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
  },
})

const catalogueOf = (over: Partial<ReplayCatalogue> = {}, products = ['p1', 'p2']): ReplayCatalogue => ({
  productIdByExternal: Object.fromEntries(products.map((id) => [id.slice(1), id])), categoryIdByExternal: {}, brandIdByExternal: {},
  sellableProductIds: products, products: Object.fromEntries(products.map((id) => [id, replayProduct(id)])), ruleRows: [], coupons: {}, roles: {},
  taxRates: [], settings: {}, deletedExternalIds: [], virtualProductIds: [], ...over,
})

type Setup = {
  orders?: WcFullOrder[]
  products?: Row[]
  settings?: Record<string, string>
  rules?: DiscountRule[]
  coupons?: CouponFact[]
  shipping?: QuoteDeps['shipping']
  duty?: QuoteDeps['duty']
  options?: ShippingOption[]
  catalogue?: ReplayCatalogue
  deps?: Partial<QuoteDeps>
  ports?: Partial<ComparisonPorts>
}

function harness(setup: Setup = {}) {
  const orders = setup.orders ?? [wcOrder()]
  const shipping = setup.shipping ?? fixedShipping(setup.options ?? [option()])
  const duty = setup.duty ?? fixedDuty(DUTY)
  const rows: ComparisonRow[] = []
  const calls = { priceObservations: 0, started: 0, readOrder: 0, liveDeps: 0 }
  const refs: OrderRef[] = orders.map((o, i) => ({ salesOrderId: `so-${i + 1}`, externalOrderId: String(i + 1), orderCreatedAt: CREATED_Z }))
  const deps: QuoteDeps = {
    db: fakeDb(setup.products ?? [productRow('p1'), productRow('p2')], setup.settings ?? {}),
    shipping, duty, balances: fixedBalances([]), businessIds: fixedBusinessId({ state: 'not_checked' }),
    catalogue: async () => ({ ok: true, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map(['p1', 'p2', 'p3'].map((id) => [id, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }])) } }),
    rules: async () => ({ ok: true, rules: setup.rules ?? [] }),
    coupons: async () => setup.coupons ?? [],
    roles: async () => { throw new Error('the live roles source is not used') },
    dutyConfig: async () => ({ ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }),
    euFeeConfig: async () => ({}),
    ...setup.deps,
  }
  const ports: ComparisonPorts = {
    missingSetting: async () => null,
    startLiveComparison: async () => { calls.started++; return true },
    recordPriceObservations: async () => { calls.priceObservations++ },
    pricesInForce: async () => new Map(),
    fixedPriceProducts: async () => new Map(),
    aeliaMarkups: async () => ({}),
    imsSurcharges: async () => ({}),
    imsFxRate: async () => null,
    tradeRoles: async () => [],
    pendingOrders: async (limit) => refs.slice(0, limit),
    givenUpOrders: async () => ({ refs: [], notGivenUp: [], cannotCompare: [] }),
    olderOrders: async (_selection, limit, tried) => refs.filter((ref) => !tried.includes(ref.salesOrderId)).slice(0, limit).map((ref) => ({ ...ref, replayed: false })),
    readOrder: async (externalOrderId) => { calls.readOrder++; return { ok: true, order: orders[Number(externalOrderId) - 1]! } },
    catalogue: async () => ({ ok: true, value: setup.catalogue ?? catalogueOf() }),
    liveDeps: async () => { calls.liveDeps++; return deps },
    save: async (row) => { rows.push(row) },
    ...setup.ports,
  }
  const run = (over: Partial<ComparisonOptions> = {}) => runCartComparison(ports, { kind: 'LIVE', maxOrders: 25, now: NOW, ...over })
  const calledProviders = () => ({ shipping: (shipping as ReturnType<typeof fixedShipping>).calls.length, duty: (duty as ReturnType<typeof fixedDuty>).calls.length })
  return { run, rows, calls, calledProviders, refs }
}

const only = <T>(list: T[]): T => {
  assert.equal(list.length, 1, `expected one, got ${JSON.stringify(list)}`)
  return list[0]!
}
const verdictOf = (row: ComparisonRow) => [row.status, row.cause, row.skipReason]

/** The prices in force at the order's creation, as observed, and whether a later observation exists. */
const earlier = (regularPrice: string, over: Partial<PriceInForce> = {}, productId = 'p1') => async () =>
  new Map([[productId, { regularPrice, salePrice: null, changedSince: true, ...over }]])
const many = (n: number, over: Order = {}) => Array.from({ length: n }, () => wcOrder(over))

// --- Pure choices ---

test('the shipping option is chosen by courier key, else by label without the duty suffix, and never guessed', () => {
  const line = (over: Order) => ({ method_id: 'calcurates', instance_id: '3', method_title: 'Courier', total: '5.00', ...over }) as unknown as WcFullOrder['shipping_lines'][number]
  const options = [option(), option({ id: 'calcurates:2', courierKey: 'calcurates:2(x)', label: 'Express' })]
  assert.equal(chooseShippingOption([line({})], options)?.id, 'calcurates:1')
  assert.equal(chooseShippingOption([line({ method_title: '  courier - Duties & tax included' })], options)?.id, 'calcurates:1')
  assert.equal(chooseShippingOption([line({ method_title: 'Express  - without duties &amp; tax' })], options)?.id, 'calcurates:2')
  const keyed = (key: string, title = 'Courier') => line({ method_title: title, meta_data: [{ key: '_o3d_courier_key', value: key }, { key: '_o3d_courier_label', value: title }] })
  assert.equal(chooseShippingOption([keyed('calcurates:2')], options)?.id, 'calcurates:2', 'the key wins over the label')
  assert.equal(chooseShippingOption([keyed('calcurates:9')], options), null, 'a stored key that no option holds is not answered by the label')
  assert.equal(chooseShippingOption([line({})], [option(), option({ id: 'calcurates:2', courierKey: 'calcurates:2' })]), null, 'two options with the label')
  assert.equal(chooseShippingOption([line({}), line({})], options), null)
  const free = option({ id: 'free_shipping:127', courierKey: null, source: 'free_shipping', label: 'Courier', net: '0.00' })
  assert.equal(chooseShippingOption([line({ method_id: 'free_shipping', instance_id: '127', method_title: 'Free' })], [free, ...options])?.id, 'free_shipping:127')
  assert.equal(chooseShippingOption([line({ method_id: 'free_shipping', instance_id: '5' })], [free]), null)
  assert.equal(chooseShippingOption([line({})], [free]), null, 'a paid line is never the free option')
})

test('a provider that did not answer is a retry; an answer, and a question never asked, are not', () => {
  const failed = (reason: 'timeout' | 'error' | 'unconfigured', code: string) => ({ ok: false as const, reason, code })
  const need = { shipping: true }
  assert.equal(retryReasonOf({ shipping: failed('timeout', 'timeout') }, need), 'provider')
  assert.equal(retryReasonOf({ shipping: failed('error', 'http_500') }, need), 'provider')
  assert.equal(retryReasonOf({ duty: failed('error', 'provider_threw') }, need), 'provider')
  assert.equal(retryReasonOf({ duty: failed('error', 'budget_spent') }, need), 'budget_spent')
  assert.equal(retryReasonOf({ shipping: failed('unconfigured', 'unconfigured') }, need), 'unconfigured')
  assert.equal(retryReasonOf({ businessId: { state: 'unavailable' } }, need), 'business_id')
  assert.equal(retryReasonOf({ balances: failed('error', 'x') }, need), 'balances')
  for (const code of ['product_terms_unknown', 'calcurates_no_address', 'calcurates_weight_missing', 'calcurates_bad_line', 'dutify_bad_request']) {
    assert.equal(retryReasonOf({ shipping: failed('error', code) }, need), null, code)
  }
  assert.equal(retryReasonOf({ shipping: failed('error', 'http_500') }, { shipping: false }), null, 'a free option needs no provider')
  assert.equal(retryReasonOf({ shipping: { ok: true, value: [] }, duty: { ok: false, reason: 'not_requested', code: 'not_requested' } }, need), null)
})

const lineFact = (productId: string, unitPrice: string, regularUnitPrice = unitPrice) => ({ productId, unitPrice, regularUnitPrice })

test('price evidence passes only where every line whose price differs has its own', () => {
  const live = [lineFact('p1', '100.00'), lineFact('p2', '50.00'), lineFact('p3', '10.00')]
  const recorded = [lineFact('p1', '80.00'), lineFact('p2', '40.00'), lineFact('p3', '10.00')]
  const of = (observed: string[], fixed: [string, string[]][] = [], currency = 'EUR') =>
    priceEvidenceOf({ live, recorded, earlier: recorded.filter((line) => observed.includes(line.productId)), fixed: new Map(fixed), currency })
  assert.deepEqual(of(['p1', 'p2']), { priceChangedSince: true, fixedCurrencyPrice: false })
  assert.deepEqual(of(['p1']), { priceChangedSince: false, fixedCurrencyPrice: false }, 'one changed product does not excuse another line')
  assert.deepEqual(of(['p1', 'p3']), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(of(['p1'], [['p2', ['EUR']]]), { priceChangedSince: true, fixedCurrencyPrice: true })
  assert.deepEqual(of([], [['p1', ['EUR']], ['p2', ['EUR']]]), { priceChangedSince: false, fixedCurrencyPrice: true })
  assert.deepEqual(of([], [['p1', ['USD']], ['p2', ['EUR']]]), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(of([], [['p1', ['GBP']], ['p2', ['GBP']]], 'GBP'), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(priceEvidenceOf({ live, recorded: live, earlier: live, fixed: new Map(), currency: 'GBP' }), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(priceEvidenceOf({ live: [lineFact('p1', '10.00', '12.00')], recorded: [lineFact('p1', '10.00')], earlier: [], fixed: new Map(), currency: 'GBP' }), { priceChangedSince: false, fixedCurrencyPrice: false })
  // A line whose regular price alone differs needs its own evidence too.
  assert.deepEqual(priceEvidenceOf({
    live: [lineFact('p1', '10.00', '12.00'), lineFact('p2', '50.00')], recorded: [lineFact('p1', '10.00'), lineFact('p2', '40.00')],
    earlier: [lineFact('p2', '40.00')], fixed: new Map(), currency: 'GBP',
  }), { priceChangedSince: false, fixedCurrencyPrice: false })
  // An earlier price that does not arrive at the order's is no evidence.
  assert.deepEqual(priceEvidenceOf({ live, recorded, earlier: [lineFact('p1', '85.00'), lineFact('p2', '40.00')], fixed: new Map(), currency: 'GBP' }), { priceChangedSince: false, fixedCurrencyPrice: false })
})

test('a rule or coupon changed since the order: the mark, or a newer rule the live quote applied', () => {
  const live = (ruleId: string) => ({ trace: [{ step: 2, code: 'rule_applied', detail: { ruleId, productId: 'p1', amount: '1.00' } }] }) as unknown as Quote
  const rules = { ok: true as const, rules: [rule({ modifiedAt: '2026-12-27T10:00:01Z' }), rule({ id: '8', modifiedAt: CREATED_Z })] }
  assert.equal(ruleChangedSince(['edited_since_order'], live('8'), rules, CREATED_Z), true)
  assert.equal(ruleChangedSince([], live('7'), rules, CREATED_Z), true)
  assert.equal(ruleChangedSince([], live('8'), rules, CREATED_Z), false, 'strictly after')
  assert.equal(ruleChangedSince([], live('99'), rules, CREATED_Z), false)
})

test('an overlay replay gathers shipping, duty and what depends on them live, and changes only the GBP prices of the live products', () => {
  const liveProducts = [{ ...replayProduct('p1').fact, salesPriceBase: '100', weightKg: '9' }]
  const replayFacts = {
    input: { shippingOptionId: null, lines: [] } as never, skip: null, marks: [],
    overrides: {
      products: [{ ...replayProduct('p1').fact, salesPriceBase: '80', salePriceBase: '70', weightKg: '0.5' }],
      shipping: { ok: true as const, value: [] }, duty: { ok: false as const, reason: 'unconfigured' as const, code: 'not_recorded' }, freeShipping: { ok: true as const, methods: [] },
      euFeeConfig: {}, dutyConfig: {} as never, thresholdFx: { ok: false as const }, taxRates: [], balances: { ok: true as const, value: [] }, coupons: [],
    } satisfies Partial<QuoteFacts>,
  }
  const overlay = replayOverlay(replayFacts, { products: liveProducts }, 'calcurates:1')
  assert.ok(overlay)
  assert.equal(overlay.input.shippingOptionId, 'calcurates:1')
  assert.deepEqual(Object.keys(overlay.overrides).sort(), ['coupons', 'products', 'saleAgainstRule'])
  assert.equal(overlay.overrides.saleAgainstRule, 'shop', "the order's recorded prices are the shop's, and are judged its way")
  assert.deepEqual(overlay.overrides.products, [{ ...liveProducts[0], salesPriceBase: '80', salePriceBase: '70' }])
  assert.equal(replayOverlay({ ...replayFacts, skip: 'rule_missing' }, { products: liveProducts }, null), null)
})

// --- LIVE runs ---

test('a matching order runs one quote and saves one row', async () => {
  const h = harness()
  const summary = await h.run()
  assert.deepEqual(summary, { compared: 1, matched: 1, passed: 0, failed: 0, skipped: 0, notCompared: 0, errors: 0, errorsBy: { read: 0, catalogue: 0, quote: 0, save: 0 }, gaveUp: 0, outOfRegion: 0, more: false, stopped: null })
  const row = only(h.rows)
  assert.deepEqual([row.salesOrderId, row.kind, ...verdictOf(row)], ['so-1', 'LIVE', 'MATCH', null, null])
  assert.deepEqual([row.region, row.currency, row.tradeAccount, row.recordedFxRate, row.imsFxRate, row.fxRateDiffers, row.surchargePercent, row.surchargeDiffers], ['GB', 'GBP', false, null, null, false, null, false])
  assert.deepEqual([row.wooScheme, row.imsScheme, row.comparedAt, row.orderCreatedAt.toISOString()], ['domestic', 'domestic', NOW, '2026-12-27T10:00:00.000Z'])
  assert.equal(row.parts.length, 7)
  assert.deepEqual(h.calledProviders(), { shipping: 1, duty: 0 })
  assert.equal(h.calls.started, 1)
  assert.equal(h.calls.priceObservations, 1)
})

test('price evidence gives a second quote and a pass', async () => {
  const order = wcOrder({ total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const h = harness({ orders: [order], ports: { pricesInForce: earlier('80') } })
  const summary = await h.run()
  assert.equal(summary.passed, 1, JSON.stringify([summary, h.rows]))
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'price_changed', null])
  assert.equal(h.calledProviders().duty, 0)
  assert.ok(h.calledProviders().shipping <= 2)
})

test('a live shipping difference does not pass because of price evidence, nor because of rule evidence', async () => {
  const order = wcOrder({ total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const price = harness({ orders: [order], options: [option({ net: '6.00' })], ports: { pricesInForce: earlier('80') } })
  await price.run()
  assert.deepEqual(verdictOf(only(price.rows)), ['FAIL', 'shipping_rate', null])

  const rules = harness({ rules: [rule({ modifiedAt: '2026-12-27T11:00:00Z' })], options: [option({ net: '6.00' })] })
  await rules.run()
  assert.deepEqual(verdictOf(only(rules.rows)), ['FAIL', 'shipping_rate', null])
})

test('a live duty difference does not pass because of price or rule evidence', async () => {
  const us = { billing: { country: 'US' }, shipping: { country: 'US' } }
  const order = wcOrder({
    ...us, total: '87.00', total_tax: '0.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }],
    fee_lines: [{ total: '2.00', meta_data: [{ key: '_wclc_fee_kind', value: 'duty_fee' }] }],
  })
  const h = harness({ orders: [order], ports: { pricesInForce: earlier('80') }, rules: [rule({ modifiedAt: '2026-12-27T11:00:00Z' })] })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['FAIL', 'duty_quote', null], JSON.stringify(row.parts))
})

test('rule evidence passes a live rule the order did not have, with the unit prices unchanged', async () => {
  const h = harness({ rules: [rule({ modifiedAt: '2026-12-27T11:00:00Z' })] })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed', null])
})

test('a rule that changed before the order is no evidence', async () => {
  const h = harness({ rules: [rule({ modifiedAt: '2026-12-01T00:00:00Z' })] })
  await h.run()
  assert.equal(only(h.rows).status, 'FAIL')
})

test('an order made by staff is judged on its own prices', async () => {
  const order = wcOrder({ created_via: 'admin', total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const h = harness({ orders: [order] })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'manual_edit', null])
})

test('an order of a missing or unknown channel is not a staff order: its price difference fails', async () => {
  for (const created_via of ['rest-api', '', undefined]) {
    const order = wcOrder({ created_via, total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
    const h = harness({ orders: [order] })
    await h.run()
    assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'unexplained', null], String(created_via))
  }
})

test('provider calls for one order: one shipping call over both passes and the replays, one duty call at most', async () => {
  const order = wcOrder({ billing: { country: 'US' }, shipping: { country: 'US' }, total: '106.00', total_tax: '0.00' })
  const h = harness({ orders: [order] })
  await h.run()
  const calls = h.calledProviders()
  assert.equal(calls.shipping, 1)
  assert.ok(calls.duty <= 1, JSON.stringify(calls))
})

test('an order without a shipping line is quoted once', async () => {
  const order = wcOrder({ total: '120.00', total_tax: '20.00', shipping_lines: [] })
  const h = harness({ orders: [order], catalogue: catalogueOf({ virtualProductIds: ['p1'] }) })
  await h.run()
  assert.equal(h.rows.length, 1)
  assert.equal(h.calledProviders().duty, 0)
})

test('no option of the engine is the one of the order: a shipping failure', async () => {
  const h = harness({ options: [option({ label: 'Something else' })] })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'shipping_rate', null])
})

/** The catalogue of the live quote where the shop's helper does not say whether p1 is virtual. */
const virtualUnknown: Partial<QuoteDeps> = {
  catalogue: async () => ({ ok: true, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map(['p1', 'p2', 'p3'].map((id) => [id, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: null }])) } }),
}

test('a live quote of a product not known to be virtual or not is not judged: no shipping failure, no pass', async () => {
  for (const [name, order] of [['shipped', wcOrder()], ['without a shipping line', wcOrder({ total: '120.00', total_tax: '20.00', shipping_lines: [] })]] as const) {
    const h = harness({ orders: [order], deps: virtualUnknown, catalogue: name === 'shipped' ? undefined : catalogueOf({ virtualProductIds: ['p1'] }) })
    const summary = await h.run()
    assert.deepEqual([summary.notCompared, summary.failed, summary.passed, summary.matched, h.rows.length, summary.stopped], [1, 0, 0, 0, 0, null], name)
    assert.equal(h.calledProviders().duty, 0, name)
  }
  const old = harness({ orders: [wcOrder({ date_created_gmt: OLD })], deps: virtualUnknown, ports: oldRef() })
  const summary = await old.run()
  assert.deepEqual([summary.gaveUp, summary.failed], [1, 0])
  assert.deepEqual(verdictOf(only(old.rows)), ['SKIPPED', null, 'not_comparable_product_terms'])
})

test('an unknown flag hides no difference of the goods: a wrong unit price fails', async () => {
  const order = wcOrder({ total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const h = harness({ orders: [order], deps: virtualUnknown })
  const summary = await h.run()
  assert.deepEqual([summary.failed, summary.notCompared], [1, 0], JSON.stringify(summary))
  assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'shipping_rate', null])
})

test('an unknown flag beside another reason is judged as without the flag', async () => {
  const two = { line_items: [{ subtotal: '100.00', total: '100.00', product_id: 1, quantity: 1 }, { subtotal: '100.00', total: '100.00', product_id: 2, quantity: 1 }] }
  const cases: [string, Setup, string][] = [
    ['no_exchange_rate', { orders: [wcOrder({ currency: 'EUR' })] }, 'no_exchange_rate'],
    ['product_unavailable', { orders: [wcOrder(two)], products: [productRow('p1'), productRow('p2', { salesPriceBase: null })] }, 'product_unavailable'],
    ['tax_rate_missing', { orders: [wcOrder()], products: [productRow('p1', { taxCategory: 'REDUCED' })] }, 'tax_rate_missing'],
  ]
  for (const [name, setup, reason] of cases) {
    const reasons: string[] = []
    const run = async (deps?: Partial<QuoteDeps>) => {
      const h = harness({ ...setup, deps })
      const summary = await h.run()
      for (const row of h.rows) reasons.push(JSON.stringify(row))
      return [summary.notCompared, summary.failed, h.rows.map(verdictOf)]
    }
    const without = await run()
    assert.deepEqual(await run(virtualUnknown), without, name)
    assert.equal(without[0], 0, name)
    if (name !== 'no_exchange_rate') assert.ok(reasons.every((text) => text.includes(reason)), `${name}: ${reasons.join()}`)
  }
})

test('tax_rate_missing that only an unknown flag causes leaves a mixed voucher order unjudged; from any other line it fails', async () => {
  // A voucher (ZERO) not known to be virtual counts as physical, and the IMS has a ZERO rate at home only.
  const de = { billing: { country: 'DE' }, shipping: { country: 'DE' } }
  const lines = (price: string) => [{ subtotal: price, total: price, product_id: 1, quantity: 1 }, { subtotal: '100.00', total: '100.00', product_id: 2, quantity: 1 }]
  const mixed = async (price: string, first: Row = {}, second: Row = {}) => {
    const h = harness({ orders: [wcOrder({ ...de, line_items: lines(price) })], products: [productRow('p1', first), productRow('p2', { taxCategory: 'ZERO', ...second })], deps: virtualUnknown })
    const summary = await h.run()
    return { summary: [summary.notCompared, summary.failed], rows: h.rows }
  }
  const only_ = await mixed('100.00')
  assert.deepEqual([only_.summary, only_.rows.length], [[1, 0], 0], JSON.stringify(only_.rows.map(verdictOf)))
  const other = await mixed('100.00', { taxCategory: 'REDUCED' })
  assert.deepEqual(other.summary, [0, 1], 'a line whose rate is missing whatever the flag says')
  assert.ok(JSON.stringify(other.rows).includes('tax_rate_missing'))
  const price = await mixed('80.00')
  assert.deepEqual(price.summary, [0, 1], 'the goods differ')
  const answeredNo = await mixed('100.00', {}, { giftCard: false })
  assert.deepEqual(answeredNo.summary, [0, 1], 'staff have said it is no card: its rate is missing whatever the flag says')
})

test('a provider that did not answer is retried, not failed', async () => {
  for (const reason of ['timeout', 'error'] as const) {
    const h = harness({ shipping: failingShipping(reason) })
    const summary = await h.run()
    assert.deepEqual([summary.notCompared, summary.failed, h.rows.length, summary.stopped], [1, 0, 0, null], reason)
  }
  const us = wcOrder({ billing: { country: 'US' }, shipping: { country: 'US' }, total: '106.00', total_tax: '0.00' })
  const duty = harness({ orders: [us], duty: failingDuty('timeout') })
  assert.equal((await duty.run()).notCompared, 1)
  assert.equal(duty.rows.length, 0)
})

test('an empty answer of the shipping provider is a failure', async () => {
  const h = harness({ options: [] })
  const summary = await h.run()
  assert.equal(summary.failed, 1)
  assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'shipping_rate', null])
})

test('a spent budget ends the run and the rest stays pending', async () => {
  const spent = { calls: [] as unknown[], options: async (request: unknown) => { spent.calls.push(request); return { ok: false as const, reason: 'error' as const, code: 'budget_spent' } } }
  const h = harness({ orders: [wcOrder(), wcOrder()], shipping: spent })
  const summary = await h.run()
  assert.deepEqual([summary.stopped, summary.notCompared, h.rows.length, h.calls.readOrder], ['budget_spent', 1, 0, 1])
})

test('a missing key stops the run before the first order', async () => {
  const h = harness({ ports: { missingSetting: async () => 'calcurates_api_key' } })
  const summary = await h.run()
  assert.deepEqual([summary.stopped, summary.missing, h.calls.readOrder, h.calls.started], ['unconfigured', 'calcurates_api_key', 0, 0])
  const late = harness({ shipping: failingShipping('unconfigured') })
  assert.equal((await late.run()).stopped, 'unconfigured')
})

test('refused reads of the rules, the coupons and the catalogue are retried', async () => {
  const rules = harness({ deps: { rules: async () => ({ ok: false, unsupported: [{ ruleId: '*', why: 'rules_unreadable' }] }) } })
  assert.equal((await rules.run()).notCompared, 1, 'rules')
  const catalogue = harness({ deps: { catalogue: async () => ({ ok: false, code: 'unreadable' }) } })
  assert.equal((await catalogue.run()).notCompared, 1, 'catalogue')
  const order = wcOrder({ coupon_lines: [{ code: 'saveten', discount: '0.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] }] })
  const coupons = harness({ orders: [order], deps: { coupons: async () => { throw new Error('refused') } } })
  assert.equal((await coupons.run()).notCompared, 1, 'coupons')
  const config = harness({ orders: [wcOrder({ billing: { country: 'US' }, shipping: { country: 'US' }, total: '106.00', total_tax: '0.00' })], deps: { dutyConfig: async () => { throw new Error('db') } } })
  assert.equal((await config.run()).notCompared, 1, 'duty settings')
  assert.equal(rules.rows.length + catalogue.rows.length + coupons.rows.length + config.rows.length, 0)
})

test('an order that cannot be read is counted notCompared and no row is saved; three in a row stop the run', async () => {
  const unreadable = { readOrder: async () => ({ ok: false as const, code: 'http_500' }) }
  const h = harness({ ports: unreadable })
  assert.deepEqual([(await h.run()).notCompared, h.rows.length], [1, 0])
  const four = harness({ orders: many(4), ports: unreadable })
  const summary = await four.run()
  assert.deepEqual([summary.stopped, summary.notCompared], ['shop_unreadable', 4])
  const gone = harness({ orders: many(4), ports: { readOrder: async () => ({ ok: false, code: 'not_found' }) } })
  assert.deepEqual([(await gone.run()).stopped, (await gone.run()).notCompared], [null, 4])
  const catalogue = harness({ ports: { catalogue: async () => ({ ok: false, code: 'http_500' }) } })
  assert.deepEqual([(await catalogue.run()).notCompared, catalogue.rows.length], [1, 0])
})

test('a refused read of the fixed prices or the markups stops the run', async () => {
  const fixed = harness({ ports: { fixedPriceProducts: async () => { throw new Error('x') } } })
  assert.deepEqual([(await fixed.run()).stopped, fixed.rows.length], ['shop_unreadable', 0])
  const markups = harness({ ports: { aeliaMarkups: async () => { throw new Error('x') } } })
  assert.deepEqual([(await markups.run()).stopped, markups.rows.length], ['shop_unreadable', 0])
})

test('one order that throws does not stop the run, and its error text is not returned', async () => {
  let n = 0
  const h = harness({
    orders: [wcOrder(), wcOrder()],
    ports: { save: async () => { if (n++ === 0) throw new Error('Quillfeather exploded') } },
  })
  const summary = await h.run()
  assert.deepEqual([summary.errors, summary.matched], [1, 1])
  assert.ok(!JSON.stringify(summary).includes('Quillfeather'))
})

test('skipped orders are saved without a quote or a provider call', async () => {
  const orders = [wcOrder({ created_via: 'ebay' }), wcOrder({ status: 'cancelled' }), wcOrder({ total: '' })]
  const h = harness({ orders })
  const summary = await h.run()
  assert.deepEqual([summary.skipped, summary.compared], [3, 0])
  assert.deepEqual(h.rows.map((r) => r.skipReason), ['other_channel', 'cancelled', 'blank_amount'])
  assert.deepEqual(h.rows.map((r) => r.trace), [null, null, null])
  assert.equal(h.rows[2]!.parts.length, 0)
  assert.deepEqual([h.calledProviders(), h.calls.liveDeps], [{ shipping: 0, duty: 0 }, 0])
})

test('the recorded exchange rate is used, the surcharge once, and another rate in the IMS is marked', async () => {
  const order = wcOrder({
    currency: 'EUR', total: '13.16', total_tax: '2.19', line_items: [{ subtotal: '5.97', total: '5.97', product_id: 1, quantity: 1 }],
    meta_data: [{ key: '_base_currency_exchange_rate', value: '0.852514919' }],
  })
  const h = harness({ orders: [order], products: [productRow('p1', { salesPriceBase: dec('4.99') })], ports: { imsFxRate: async () => '1.17300000', imsSurcharges: async () => ({ EUR: '2' }), aeliaMarkups: async () => ({ EUR: '2%' }) } })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['MATCH', null, null], JSON.stringify(row.parts))
  assert.deepEqual([row.surchargePercent, row.surchargeDiffers, row.fxRateDiffers, row.imsFxRate], ['2.00', false, false, '1.17300000'])
  assert.match(row.recordedFxRate!, /^1\.1730000/)

  const other = harness({ orders: [order], products: [productRow('p1', { salesPriceBase: dec('4.99') })], ports: { imsFxRate: async () => '1.19000000', imsSurcharges: async () => ({ EUR: '3' }), aeliaMarkups: async () => ({ EUR: '2%' }) } })
  await other.run()
  assert.deepEqual([only(other.rows).status, only(other.rows).fxRateDiffers, only(other.rows).surchargeDiffers], ['MATCH', true, true])
  const unread = harness({ orders: [order], products: [productRow('p1', { salesPriceBase: dec('4.99') })], ports: { imsSurcharges: async () => null } })
  await unread.run()
  assert.deepEqual([only(unread.rows).surchargeDiffers, only(unread.rows).fxRateDiffers], [true, true])
})

test('an order with a product on the fixed-price list is saved with cause fixed_currency_price when its recorded-price replay matches', async () => {
  const order = wcOrder({
    currency: 'EUR', total: '13.16', total_tax: '2.19', line_items: [{ subtotal: '5.97', total: '5.97', product_id: 1, quantity: 1 }],
    meta_data: [{ key: '_base_currency_exchange_rate', value: '0.852514919' }],
  })
  const h = harness({ orders: [order], ports: { fixedPriceProducts: async () => new Map([['p1', ['EUR']]]) }, options: [option()] })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'fixed_currency_price', null])
})

test('a trade account is marked', async () => {
  const order = wcOrder({ customer_id: 9 })
  const h = harness({ orders: [order], catalogue: catalogueOf({ roles: { '9': ['wholesale'] } }), ports: { tradeRoles: async () => ['wholesale'] } })
  await h.run()
  assert.deepEqual([only(h.rows).tradeAccount, only(h.rows).status], [true, 'MATCH'])
  const private_ = harness({ orders: [order], catalogue: catalogueOf({ roles: { '9': ['customer'] } }), ports: { tradeRoles: async () => ['wholesale'] } })
  await private_.run()
  assert.equal(only(private_.rows).tradeAccount, false)
})

test('shop VAT rates the engine leaves out are marked on the row', async () => {
  const h = harness({ ports: { catalogue: async () => ({ ok: true, value: catalogueOf(), limitedTaxRates: 2 }) } })
  await h.run()
  assert.ok(only(h.rows).marks.includes('limited_tax_rates'))
})

test('a customer the shop no longer has is compared, without roles', async () => {
  const h = harness({ orders: [wcOrder({ customer_id: 9 })] })
  const summary = await h.run()
  assert.deepEqual([summary.matched, only(h.rows).tradeAccount], [1, false])
  assert.ok(only(h.rows).marks.includes('customer_missing'), JSON.stringify(only(h.rows).marks))
  const there = harness({ orders: [wcOrder({ customer_id: 9 })], catalogue: catalogueOf({ roles: { '9': [] } }) })
  await there.run()
  const guest = harness()
  await guest.run()
  for (const other of [there, guest]) assert.ok(!only(other.rows).marks.includes('customer_missing'))
})

test('errors are counted by the step that threw: read, catalogue, quote and save', async () => {
  const thrower = async (): Promise<never> => { throw new Error('Quillfeather') }
  const zero = { read: 0, catalogue: 0, quote: 0, save: 0 }
  // A port that answers nothing where an answer was due throws in the step that asked.
  const nothing = (async () => undefined) as never
  const cases: [keyof typeof zero, Partial<ComparisonPorts>][] = [
    ['read', { readOrder: nothing }],
    ['catalogue', { catalogue: nothing }],
    ['quote', { liveDeps: thrower }],
    ['save', { save: thrower }],
  ]
  for (const [step, ports] of cases) {
    const summary = await harness({ ports }).run()
    assert.deepEqual([summary.errors, summary.errorsBy], [1, { ...zero, [step]: 1 }], step)
    assert.ok(!JSON.stringify(summary).includes('Quillfeather'))
  }
})

test('a failed first replay page throws', async () => {
  const h = harness({ ports: { olderOrders: async () => { throw new Error('db') } } })
  await assert.rejects(h.run({ kind: 'REPLAY', selection: { from: new Date('2026-01-01'), to: NOW, regions: [] } }), /db/)
})

test('an order with free shipping is compared, whatever the shipping provider does', async () => {
  const methods = JSON.stringify([{ id: 'free_shipping:127', labels: { en: 'Free', de: 'Frei', fr: 'Libre', es: 'Gratis' }, courierKey: null, countries: ['GB'], requires: 'none', minAmount: null, ignoreDiscounts: false }])
  const order = wcOrder({ total: '120.00', total_tax: '20.00', shipping_lines: [{ method_id: 'free_shipping', instance_id: '127', method_title: 'Free', total: '0.00' }] })
  const h = harness({ orders: [order], settings: { cart_free_shipping_methods: methods }, shipping: failingShipping('timeout') })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['MATCH', null, null], JSON.stringify(row.parts))
  assert.equal((row.trace as { shipping: { optionId: string } }).shipping.optionId, 'free_shipping:127')
})

test("the order's own VAT rounding is used", async () => {
  // Three lines of 1.02 at 20%: 0.204 each, 0.20 rounded per line (0.60), 0.61 on the sum. With the shipping 1.60 per line, 1.61 at the subtotal.
  const line = (id: number) => ({ subtotal: '1.02', total: '1.02', total_tax: '0.20', product_id: id, quantity: 1, taxes: [{ id: 1, total: '0.20' }] })
  const order = wcOrder({
    total: '9.66', total_tax: '1.60', line_items: [line(1), line(2), line(3)], tax_lines: [{ rate_id: 1, rate_percent: 20 }],
    shipping_lines: [{ method_id: 'calcurates', instance_id: '3', method_title: 'Courier', total: '5.00', total_tax: '1.00', taxes: [{ id: 1, total: '1.00' }] }],
  })
  const products = ['p1', 'p2', 'p3'].map((id) => productRow(id, { salesPriceBase: dec('1.02') }))
  const h = harness({ orders: [order], products, catalogue: catalogueOf({}, ['p1', 'p2', 'p3']) })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['MATCH', null, null], JSON.stringify(row.parts))
})

test('a credit partly spent in another currency is no difference, and its balance is not stored', async () => {
  const order = wcOrder({
    currency: 'EUR', total: '0.00', total_tax: '2.19', line_items: [{ subtotal: '5.97', total: '5.97', product_id: 1, quantity: 1 }],
    meta_data: [{ key: '_base_currency_exchange_rate', value: '0.852514919' }],
    coupon_lines: [{ code: 'gift-abc', discount: '13.16', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'smart_coupon' } }] }],
  })
  const credit: CouponFact = {
    index: 0, state: 'found', kind: 'store_credit', amount: '500.00', expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [],
    categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
    usageLimitReached: false, emailRestricted: false, modifiedAt: null,
  }
  const balances = { calls: [] as unknown[], balances: async () => ({ ok: true as const, value: [{ index: 0, balance: '431.17', currency: 'GBP' }] }) }
  const h = harness({ orders: [order], products: [productRow('p1', { salesPriceBase: dec('4.99') })], coupons: [credit], deps: { balances } })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['MATCH', null, null], JSON.stringify([row.parts, row.trace]))
  assert.ok(!JSON.stringify(row).includes('431.17'))
})

test('the saved row holds no personal data', async () => {
  const order = wcOrder({
    meta_data: [{ key: 'vat_number', value: 'DE999999999' }],
    coupon_lines: [{ code: 'quillfeather-vip', discount: '0.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] }],
  })
  const h = harness({ orders: [order], catalogue: catalogueOf({ coupons: { 'quillfeather-vip': {} } }) })
  await h.run()
  assert.notEqual(only(h.rows).status, 'SKIPPED')
  assert.ok(only(h.rows).trace)
  const text = JSON.stringify(only(h.rows))
  for (const secret of ['Zebedee', 'Quillfeather', 'quillfeather', 'zq@example.invalid', 'CB99', 'Secretive', 'DE999999999']) assert.ok(!text.includes(secret), secret)
})

test('maxOrders is capped at 200, and stuck orders do not use up the cap', async () => {
  let asked = 0
  const h = harness({ ports: { pendingOrders: async (limit) => { asked = limit; return [] } } })
  await h.run({ maxOrders: 5000 })
  assert.equal(asked, 400)
  await h.run({ maxOrders: 10 })
  assert.equal(asked, 40)
  const orders = [wcOrder(), wcOrder(), wcOrder()]
  const stuck = harness({ orders, ports: { readOrder: async (id) => (id === '1' ? { ok: false, code: 'not_found' } : { ok: true, order: orders[Number(id) - 1]! }) } })
  const summary = await stuck.run({ maxOrders: 1 })
  assert.deepEqual([summary.notCompared, summary.compared], [1, 1])
})

// --- REPLAY runs ---

const SELECTION = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-28T00:00:00Z'), regions: ['GB' as const, 'US' as const] }
const replayRun = (h: ReturnType<typeof harness>) => h.run({ kind: 'REPLAY', selection: SELECTION })
const neverShipping = () => ({ calls: [] as unknown[], options: async () => { throw new Error('a replay asked for shipping') } })

test('a replay takes the recorded prices and shipping, calls no shipping provider and asks duty only where due', async () => {
  const gb = harness({ shipping: neverShipping(), products: [productRow('p1', { salesPriceBase: dec('555') })] })
  const summary = await replayRun(gb)
  assert.deepEqual([summary.matched, summary.errors], [1, 0], JSON.stringify(gb.rows))
  const row = only(gb.rows)
  assert.deepEqual([row.kind, ...verdictOf(row)], ['REPLAY', 'MATCH', null, null])
  assert.deepEqual([gb.calledProviders(), gb.calls.priceObservations, gb.calls.started], [{ shipping: 0, duty: 0 }, 0, 0])

  const us = harness({ orders: [wcOrder({ billing: { country: 'US' }, shipping: { country: 'US' }, total: '106.00', total_tax: '0.00', fee_lines: [{ total: '1.00', meta_data: [{ key: '_wclc_fee_kind', value: 'duty_fee' }] }] })], shipping: neverShipping() })
  await replayRun(us)
  assert.equal(us.calledProviders().duty, 1)
  assert.equal(only(us.rows).region, 'US')
})

test('a replay with rule evidence also takes the recorded discounts', async () => {
  // The order got 5.00 off by a coupon that gives 10% now.
  const order = wcOrder({
    total: '120.00', total_tax: '20.00', line_items: [{ subtotal: '100.00', total: '95.00', product_id: 1, quantity: 1 }],
    coupon_lines: [{ code: 'save', discount: '5.00', discount_tax: '1.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] }],
  })
  const save = (modified: string) => ({
    discount_type: 'percent', amount: '10', date_modified_gmt: modified, date_expires_gmt: null, minimum_amount: '', maximum_amount: '',
    product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [], exclude_sale_items: false, individual_use: false,
    free_shipping: false, meta_data: [], email_restricted: false, other_restrictions: false, limit_usage_to_x_items: null, usage_limit: null, usage_limit_per_user: null, usage_count: 0,
  })
  const changed = harness({ orders: [order], catalogue: catalogueOf({ coupons: { save: save('2026-12-27T12:00:00') } }), shipping: neverShipping() })
  await replayRun(changed)
  assert.deepEqual(verdictOf(only(changed.rows)), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed', null], JSON.stringify(only(changed.rows).parts))
  assert.ok(only(changed.rows).marks.includes('edited_since_order'))
  const unchanged = harness({ orders: [order], catalogue: catalogueOf({ coupons: { save: save('2026-12-01T12:00:00') } }), shipping: neverShipping() })
  await replayRun(unchanged)
  assert.equal(only(unchanged.rows).status, 'FAIL')
})

test('a replay neither counts nor saves an order outside the regions asked for', async () => {
  const h = harness({ orders: [wcOrder({ billing: { country: 'CH' }, shipping: { country: 'CH' } }), wcOrder()], shipping: neverShipping() })
  const summary = await h.run({ kind: 'REPLAY', maxOrders: 1, selection: SELECTION })
  assert.deepEqual([summary.compared, summary.notCompared, h.rows.map((r) => r.salesOrderId)], [1, 0, ['so-2']])
})

// --- Retries are found before a billed call ---

const US = { billing: { country: 'US' }, shipping: { country: 'US' } }
const usOrder = (over: Order = {}) => wcOrder({ ...US, total: '106.00', total_tax: '0.00', ...over })

const CREDIT: CouponFact = {
  index: 0, state: 'found', kind: 'store_credit', amount: '500.00', expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [],
  categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null,
}

test('an order that will be retried makes no duty call', async () => {
  const order = usOrder({ coupon_lines: [{ code: 'gift-abc', discount: '1.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'smart_coupon' } }] }] })
  const balances = { calls: [] as unknown[], balances: async () => ({ ok: false as const, reason: 'timeout' as const, code: 'timeout' }) }
  const h = harness({ orders: [order], coupons: [CREDIT], deps: { balances } })
  assert.equal((await h.run()).notCompared, 1)
  assert.deepEqual([h.calledProviders().duty, h.rows.length], [0, 0])

  const fees = harness({ orders: [usOrder()], deps: { euFeeConfig: async () => { throw new Error('db') } } })
  assert.equal((await fees.run()).notCompared, 1)
  assert.deepEqual([fees.calledProviders().duty, fees.rows.length], [0, 0])
})

const legacyOrder = () => wcOrder({
  billing: { country: 'DE' }, shipping: { country: 'DE' }, total: '125.00', total_tax: '19.00', fee_lines: [{ name: 'EU Import Duty', total: '3.00', meta_data: [] }],
})

test('an order with an older duty line under the low-value scheme is skipped, in both kinds, and only with every read answered', async () => {
  const live = harness({ orders: [legacyOrder()] })
  await live.run()
  assert.deepEqual(verdictOf(only(live.rows)), ['SKIPPED', null, 'legacy_duty'])
  const replay = harness({ orders: [legacyOrder()], shipping: neverShipping() })
  await replay.run({ kind: 'REPLAY', selection: { ...SELECTION, regions: [] } })
  assert.deepEqual(verdictOf(only(replay.rows)), ['SKIPPED', null, 'legacy_duty'])
  const refused = harness({ orders: [legacyOrder()], deps: { dutyConfig: async () => { throw new Error('db') } } })
  assert.equal((await refused.run()).notCompared, 1)
  const late = harness({ orders: [legacyOrder()], shipping: failingShipping('timeout') })
  assert.equal((await late.run()).notCompared, 1)
  assert.equal(refused.rows.length + late.rows.length, 0)
})

// --- Three failed shop reads in a row ---

const stopOf = async (h: ReturnType<typeof harness>) => {
  const summary = await h.run()
  return [summary.stopped, summary.notCompared, summary.errors]
}
const couponOrder = { coupon_lines: [{ code: 'saveten', discount: '0.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] }] }

test('a refused read of the rules, the coupons or the catalogue is a failed shop read', async () => {
  for (const why of ['rules_unreadable', 'maps_unreadable'] as const) {
    const rules = harness({ orders: many(5), deps: { rules: async () => ({ ok: false, unsupported: [{ ruleId: '*', why }] }) } })
    assert.deepEqual(await stopOf(rules), ['shop_unreadable', 4, 0], why)
  }
  const thrown = harness({ orders: many(5), deps: { rules: async () => { throw new Error('refused') } } })
  assert.deepEqual(await stopOf(thrown), ['shop_unreadable', 4, 0])
  const coupons = harness({ orders: many(5, couponOrder), deps: { coupons: async () => { throw new Error('refused') } } })
  assert.deepEqual(await stopOf(coupons), ['shop_unreadable', 4, 0])
  const catalogue = harness({ orders: many(5), deps: { catalogue: async () => ({ ok: false, code: 'unreadable' }) } })
  assert.deepEqual(await stopOf(catalogue), ['shop_unreadable', 4, 0])
  // With a provider that failed too, the order is still one the shop could not be read for.
  const both = harness({ orders: many(5), shipping: failingShipping('timeout'), deps: { rules: async () => ({ ok: false, unsupported: [{ ruleId: '*', why: 'rules_unreadable' }] }) } })
  assert.deepEqual(await stopOf(both), ['shop_unreadable', 4, 0])
})

test('a port of the shop that throws is a failed shop read; a refused settings read is not', async () => {
  for (const port of ['readOrder', 'catalogue'] as const) {
    const h = harness({ orders: many(5), ports: { [port]: async () => { throw new Error('x') } } })
    assert.deepEqual(await stopOf(h), ['shop_unreadable', 4, 0], port)
  }
  const config = harness({ orders: Array.from({ length: 5 }, () => usOrder()), deps: { dutyConfig: async () => { throw new Error('db') } } })
  assert.deepEqual(await stopOf(config), [null, 5, 0])
})

/** One LIVE order per letter: m matches, f the shop cannot be read, p no duty answer, e the save throws, n not found, s skipped (eBay). */
const sequence = (codes: string) => {
  const orders = [...codes].map((c) => (c === 's' ? wcOrder({ created_via: 'ebay' }) : c === 'p' ? usOrder() : wcOrder()))
  return harness({
    orders,
    duty: failingDuty('timeout'),
    ports: {
      readOrder: async (id) => (codes[Number(id) - 1] === 'f' ? { ok: false, code: 'http_500' } : codes[Number(id) - 1] === 'n' ? { ok: false, code: 'not_found' } : { ok: true, order: orders[Number(id) - 1]! }),
      save: async (row) => { if (codes[Number(row.salesOrderId.slice(3)) - 1] === 'e') throw new Error('x') },
    },
  })
}
const run = async (codes: string) => {
  const h = sequence(codes)
  const summary = await h.run({ maxOrders: 200 })
  return [summary.stopped, summary.compared, summary.skipped, summary.notCompared, summary.errors]
}

test('three faults in a row, of any kind, ask one order from the far end before the run stops', async () => {
  // The probe is the last of the batch; it matches, so the run goes on with the fourth.
  assert.deepEqual(await run('fffmm'), [null, 2, 0, 3, 0])
  assert.deepEqual(await run('fffmf'), ['shop_unreadable', 0, 0, 4, 0])
  assert.deepEqual(await run('pppmm'), [null, 2, 0, 3, 0])
  assert.deepEqual(await run('pppmp'), ['provider_unavailable', 0, 0, 4, 0])
  assert.deepEqual(await run('eeemm'), [null, 2, 0, 0, 3])
  assert.deepEqual(await run('eeeme'), ['errors', 0, 0, 0, 4])
  // The kind of the last fault names the stop; with none left there is nothing to ask.
  assert.deepEqual(await run('fpe'), ['errors', 0, 0, 2, 1])
  assert.deepEqual(await run('epf'), ['shop_unreadable', 0, 0, 2, 1])
})

test('a compared order ends the streak; a skipped one only a streak of shop reads; not found leaves it', async () => {
  assert.deepEqual((await run('ffmffm'))[0], null)
  assert.deepEqual((await run('ffsffm'))[0], null)
  assert.deepEqual((await run('ppspm'))[0], null, 'the probe matches')
  assert.deepEqual(await run('ppsp'), ['provider_unavailable', 0, 1, 3, 0])
  assert.deepEqual(await run('eese'), ['errors', 0, 1, 0, 3])
  assert.deepEqual(await run('ffnf'), ['shop_unreadable', 0, 0, 4, 0])
})

test('a probe that ends the streak leaves the run its three probes', async () => {
  // Each streak is ended by the probe (an m from the far end).
  assert.deepEqual(await run('fff' + 'fff' + 'fff' + 'fff' + 'mmmm'), [null, 4, 0, 12, 0])
})

test('orders that always fail do not keep a repeated replay from the good ones', async () => {
  const failing = new Set(Array.from({ length: 12 }, (_, i) => String(i * 10 + 1)))
  const orders = many(120)
  const replayedAt = new Map<string, number>()
  let round = 0
  let saved: string[] = []
  const h: ReturnType<typeof harness> = harness({ orders, shipping: neverShipping(), ports: {
    readOrder: async (id) => (failing.has(id) ? { ok: false, code: 'http_500' } : { ok: true, order: orders[Number(id) - 1]! }),
    // Never replayed first, then the longest ago.
    olderOrders: async (_selection, limit, tried) => h.refs.filter((ref) => !tried.includes(ref.salesOrderId))
      .sort((a, b) => (replayedAt.get(a.salesOrderId) ?? 0) - (replayedAt.get(b.salesOrderId) ?? 0)).slice(0, limit)
      .map((ref) => ({ ...ref, replayed: replayedAt.has(ref.salesOrderId) })),
    save: async (row) => { replayedAt.set(row.salesOrderId, ++round); saved.push(row.salesOrderId) },
  } })
  for (let i = 0; i < 4; i++) {
    saved = []
    const summary = await h.run({ kind: 'REPLAY', maxOrders: 200, selection: SELECTION })
    assert.deepEqual([summary.stopped, summary.compared, new Set(saved).size], [null, 108, 108], `run ${i}`)
  }
})

test('nothing is given up as shop_read in a run that stopped because the shop could not be read', async () => {
  const orders = Array.from({ length: 8 }, () => wcOrder({ date_created_gmt: OLD }))
  const h: ReturnType<typeof harness> = harness({ orders, ports: {
    readOrder: async (id) => (id === '1' ? { ok: true, order: orders[0]! } : { ok: false, code: 'http_500' }),
    pendingOrders: async () => h.refs.map((ref) => ({ ...ref, orderCreatedAt: `${OLD}Z` })),
  } })
  const summary = await h.run()
  assert.deepEqual([summary.stopped, summary.gaveUp, summary.notCompared, h.rows.length], ['shop_unreadable', 0, 4, 1])
})

test('a failed read of a further replay page keeps the summary', async () => {
  const h: ReturnType<typeof harness> = harness({ orders: many(2), shipping: neverShipping(), ports: {
    olderOrders: async (_selection, _limit, tried) => {
      if (tried.length > 0) throw new Error('db')
      return h.refs.map((ref) => ({ ...ref, replayed: false }))
    },
  } })
  // Both orders of the first page are tried; the next page and the read of `more` fail.
  const summary = await replayRun(h)
  assert.deepEqual([summary.stopped, summary.compared, summary.errors, summary.more], ['errors', 2, 2, true])
  assert.deepEqual(summary.errorsBy, { read: 2, catalogue: 0, quote: 0, save: 0 })
})

// --- Behaviours of the streak in the run ---

test('a give-up that cannot be saved is a fault, at once and at the end of the run', async () => {
  const gone = harness({ orders: many(6, { date_created_gmt: OLD }), ports: { readOrder: async () => ({ ok: false, code: 'not_found' }), save: async () => { throw new Error('db') }, pendingOrders: async () => gone.refs.map((ref) => ({ ...ref, orderCreatedAt: `${OLD}Z` })) } })
  assert.equal((await gone.run()).stopped, 'errors')

  const orders = [wcOrder({ date_created_gmt: OLD }), wcOrder()]
  const late = harness({ orders, ports: {
    readOrder: async (id) => (id === '1' ? { ok: false, code: 'http_500' } : { ok: true, order: orders[1]! }),
    pendingOrders: async () => late.refs.map((ref) => ({ ...ref, orderCreatedAt: `${OLD}Z` })),
    save: async (row) => { if (row.status === 'SKIPPED') throw new Error('db') },
  } })
  const summary = await late.run()
  assert.deepEqual([summary.gaveUp, summary.notCompared, summary.errors, summary.compared], [0, 0, 1, 1])
  assert.deepEqual(summary.errorsBy, { read: 0, catalogue: 0, quote: 0, save: 1 })
})

test('a reason that ends the run is not renamed by the streak', async () => {
  const spent = { calls: [] as unknown[], options: async () => ({ ok: false as const, reason: 'error' as const, code: 'budget_spent' }) }
  const h = harness({ orders: many(4), shipping: spent, ports: { readOrder: async (id) => (id === '4' ? { ok: true, order: wcOrder() } : { ok: false, code: 'http_500' }) } })
  assert.equal((await h.run()).stopped, 'budget_spent')
})

test('an order outside the regions ends a streak of shop reads only', async () => {
  const ch = { billing: { country: 'CH' }, shipping: { country: 'CH' } }
  const of = async (codes: string) => {
    const orders = [...codes].map((c) => (c === 'o' ? wcOrder(ch) : c === 'p' ? usOrder() : wcOrder()))
    const h = harness({
      orders, duty: failingDuty('timeout'), shipping: neverShipping(),
      ports: { readOrder: async (id) => (codes[Number(id) - 1] === 'f' ? { ok: false, code: 'http_500' } : { ok: true, order: orders[Number(id) - 1]! }) },
    })
    return (await replayRun(h)).stopped
  }
  assert.equal(await of('ffoffm'), null)
  assert.equal(await of('ppop'), 'provider_unavailable')
  // Without the order outside, the fourth would be the third fault and the last one the probe.
  assert.equal(await of('ffoffmf'), null)
})

test('a provider outage or failing saves cost at most four duty calls, whatever the selection', async () => {
  const us = Array.from({ length: 1200 }, () => usOrder())
  for (const kind of ['REPLAY', 'LIVE'] as const) {
    const down = harness({ orders: us, duty: failingDuty('timeout'), ...(kind === 'REPLAY' && { shipping: neverShipping() }) })
    const first = await down.run({ kind, maxOrders: 5, selection: SELECTION })
    assert.deepEqual([first.stopped, down.calledProviders().duty], ['provider_unavailable', 4], kind)
    const unsaved = harness({ orders: us, ports: { save: async () => { throw new Error('db') } }, ...(kind === 'REPLAY' && { shipping: neverShipping() }) })
    const second = await unsaved.run({ kind, maxOrders: 5, selection: SELECTION })
    assert.deepEqual([second.stopped, unsaved.calledProviders().duty], ['errors', 4], kind)
  }
})

test('orders whose shop read always fails do not stop the queue, and are given up only beside one read well', async () => {
  const old = () => wcOrder({ date_created_gmt: OLD })
  const failing = { ...couponOrder, date_created_gmt: OLD }
  const deps = { coupons: async () => { throw new Error('refused') } }
  const h = harness({ orders: [wcOrder(failing), wcOrder(failing), wcOrder(failing), old(), old()], deps })
  const summary = await h.run()
  assert.deepEqual([summary.stopped, summary.compared, summary.skipped, summary.gaveUp, summary.notCompared], [null, 2, 3, 3, 0])
  assert.deepEqual(h.rows.filter((r) => r.status === 'SKIPPED').map((r) => [r.salesOrderId, r.skipReason, r.region]), ['so-1', 'so-2', 'so-3'].map((id) => [id, 'not_comparable_shop_read', 'GB']))

  const alone = harness({ orders: [wcOrder(failing), wcOrder({ created_via: 'ebay', date_created_gmt: OLD })], deps })
  const none = await alone.run()
  assert.deepEqual([none.gaveUp, none.notCompared, alone.rows.length], [0, 1, 1], 'an eBay order reads no catalogue')
  const young = harness({ orders: [wcOrder(couponOrder), wcOrder()], deps })
  assert.deepEqual([(await young.run()).gaveUp, young.rows.length], [0, 1])
  const replay = harness({ orders: [wcOrder(failing), old()], deps, shipping: neverShipping(), ports: { readOrder: async (id) => (id === '1' ? { ok: false, code: 'http_500' } : { ok: true, order: old() }) } })
  assert.equal((await replayRun(replay)).gaveUp, 0)
})

test('no order is given up because its save threw', async () => {
  const saved: ComparisonRow[] = []
  let n = 0
  const h = harness({ orders: [wcOrder({ date_created_gmt: OLD })], ports: { save: async (row) => { if (n++ === 0) throw new Error('deadlock'); saved.push(row) } } })
  const summary = await h.run()
  assert.deepEqual([summary.errors, summary.gaveUp, summary.skipped, saved.length], [1, 0, 0, 0])
})

test('more counts the orders never replayed, and a failed read of it keeps the summary', async () => {
  const done = new Set<string>()
  const h: ReturnType<typeof harness> = harness({ orders: many(3), shipping: neverShipping(), ports: {
    olderOrders: async (_selection, limit, tried) => h.refs.filter((ref) => !tried.includes(ref.salesOrderId))
      .map((ref) => ({ ...ref, replayed: done.has(ref.salesOrderId) })).sort((a, b) => Number(a.replayed) - Number(b.replayed)).slice(0, limit),
    save: async (row) => { done.add(row.salesOrderId) },
  } })
  const again = () => h.run({ kind: 'REPLAY', maxOrders: 2, selection: SELECTION })
  assert.deepEqual([(await again()).more, (await again()).more], [true, false])
  let asked = 0
  const broken = harness({ orders: many(3), shipping: neverShipping(), ports: {
    olderOrders: async (_selection, limit, tried) => { if (limit === 1) { asked++; throw new Error('db') } return tried.length > 0 ? [] : [{ salesOrderId: 'so-1', externalOrderId: '1', orderCreatedAt: CREATED_Z, replayed: false }] },
  } })
  const summary = await replayRun(broken)
  assert.deepEqual([asked, summary.compared, summary.errors, summary.more], [1, 1, 1, true])
})

// --- The seven day limit ---

const OLD = '2026-12-20T08:00:00' // more than 7 days before NOW
const oldRef = (over: Partial<ComparisonPorts> = {}) => ({ pendingOrders: async () => [{ salesOrderId: 'so-1', externalOrderId: '1', orderCreatedAt: `${OLD}Z` }], ...over })

test('an order older than seven days that cannot be compared for its own state is given up', async () => {
  const cases: [string, Setup][] = [
    ['provider', { shipping: failingShipping('timeout') }],
    ['not_found', { ports: { readOrder: async () => ({ ok: false, code: 'not_found' }) } }],
    ['error', { ports: { pricesInForce: async () => { throw new Error('Quillfeather') } }, options: [option({ net: '6.00' })] }],
  ]
  for (const [word, setup] of cases) {
    const h = harness({ ...setup, orders: [wcOrder({ date_created_gmt: OLD })], ports: oldRef(setup.ports) })
    const summary = await h.run()
    assert.deepEqual([summary.skipped, summary.gaveUp, summary.notCompared, summary.errors, summary.compared], [1, 1, 0, 0, 0], word)
    const row = only(h.rows)
    assert.deepEqual(verdictOf(row), ['SKIPPED', null, `not_comparable_${word}`])
    assert.deepEqual([row.region, row.currency], word === 'not_found' ? [null, null] : ['GB', 'GBP'], word)
    assert.deepEqual([row.trace, row.parts, row.orderCreatedAt.toISOString()], [null, [], `${OLD}.000Z`])
    assert.ok(!JSON.stringify(row).includes('Quillfeather'))
  }
  const balances = { calls: [] as unknown[], balances: async () => ({ ok: false as const, reason: 'timeout' as const, code: 'timeout' }) }
  const credit = harness({ orders: [usOrder({ date_created_gmt: OLD, coupon_lines: [{ code: 'gift-abc', discount: '1.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'smart_coupon' } }] }] })], coupons: [CREDIT], deps: { balances }, ports: oldRef() })
  await credit.run()
  assert.equal(only(credit.rows).skipReason, 'not_comparable_balances')

  const young = harness({ shipping: failingShipping('timeout') })
  assert.deepEqual([(await young.run()).gaveUp, young.rows.length], [0, 0])
  const goneYoung = harness({ ports: { readOrder: async () => ({ ok: false, code: 'not_found' }) } })
  assert.deepEqual([(await goneYoung.run()).gaveUp, goneYoung.rows.length], [0, 0])
})

test('a fault of the run or of a source never gives an order up', async () => {
  const old = [wcOrder({ date_created_gmt: OLD })]
  const spent = { calls: [] as unknown[], options: async () => ({ ok: false as const, reason: 'error' as const, code: 'budget_spent' }) }
  const refusedKey = { calls: [] as unknown[], options: async () => ({ ok: false as const, reason: 'error' as const, code: 'http_401' }) }
  const setups: Setup[] = [
    { shipping: spent }, { shipping: failingShipping('unconfigured') }, { shipping: refusedKey },
    { ports: { readOrder: async () => ({ ok: false, code: 'http_500' }) } }, { ports: { catalogue: async () => ({ ok: false, code: 'http_500' }) } },
    { deps: { rules: async () => { throw new Error('x') } } }, { deps: { euFeeConfig: async () => { throw new Error('db') } } },
  ]
  for (const setup of setups) {
    const h = harness({ ...setup, orders: old, ports: oldRef(setup.ports) })
    const summary = await h.run()
    assert.deepEqual([summary.gaveUp, summary.notCompared, h.rows.length], [0, 1, 0], JSON.stringify(summary))
  }
  const replay = harness({ orders: old, ports: {
    readOrder: async () => ({ ok: false, code: 'not_found' }),
    olderOrders: async (_selection, _limit, tried) => (tried.length > 0 ? [] : [{ salesOrderId: 'so-1', externalOrderId: '1', orderCreatedAt: `${OLD}Z`, replayed: false }]),
  } })
  await replay.run({ kind: 'REPLAY', selection: SELECTION })
  assert.equal(replay.rows.length, 0)
})

// --- Provider answers ---

test('a refused key or account ends the run at once', async () => {
  for (const code of ['http_401', 'http_403', 'http_429']) {
    const shipping = { calls: [] as unknown[], options: async () => ({ ok: false as const, reason: 'error' as const, code }) }
    assert.deepEqual(await stopOf(harness({ orders: many(3), shipping })), ['provider_refused', 1, 0], code)
  }
  for (const code of ['dutify_auth', 'dutify_quota', 'dutify_rate_limited']) {
    const duty = { calls: [] as unknown[], quote: async () => ({ ok: false as const, reason: 'error' as const, code }) }
    assert.deepEqual(await stopOf(harness({ orders: [usOrder(), usOrder()], duty })), ['provider_refused', 1, 0], code)
  }
})

test('a request a provider refuses as it is fails the order', async () => {
  for (const code of ['http_400', 'http_422']) {
    const need = { shipping: true }
    assert.equal(retryReasonOf({ shipping: { ok: false, reason: 'error', code } }, need), null, code)
    assert.equal(retryReasonOf({ duty: { ok: false, reason: 'error', code: `dutify_${code}` } }, need), null, code)
    assert.equal(retryReasonOf({ balances: { ok: false, reason: 'error', code } }, need), 'balances', 'balances are read from the shop')
  }
  const duty = { calls: [] as unknown[], quote: async () => ({ ok: false as const, reason: 'error' as const, code: 'dutify_http_422' }) }
  const h = harness({ orders: [usOrder()], duty })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'duty_quote', null])
})

test('a start of the comparison that cannot be read ends a LIVE run', async () => {
  const h = harness({ ports: { startLiveComparison: async () => false } })
  const summary = await h.run()
  assert.deepEqual([summary.stopped, summary.missing, h.calls.readOrder, h.calls.priceObservations], ['unconfigured', 'cart_comparison_started_at', 0, 0])
})

// --- Price evidence ---

test('price evidence needs the price in force at the order to give the price of the order', async () => {
  const order = wcOrder({ total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const run = async (port: ComparisonPorts['pricesInForce'], catalogue = catalogueOf()) => {
    const asked: [string[], string][] = []
    const h = harness({ orders: [order], catalogue, ports: { pricesInForce: async (ids, at) => { asked.push([ids, at.toISOString()]); return port(ids, at) } } })
    await h.run()
    assert.deepEqual(asked, [[['p1'], '2026-12-27T10:00:00.000Z']], 'asked for the instant of the order')
    return verdictOf(only(h.rows)).slice(0, 2)
  }
  assert.deepEqual(await run(earlier('80')), ['PASS_INPUT_CHANGED', 'price_changed'])
  assert.deepEqual((await run(earlier('100')))[0], 'FAIL', 'the price in force was not the order price')
  assert.deepEqual((await run(earlier('80', { changedSince: false })))[0], 'FAIL', 'no later change')
  assert.deepEqual((await run(async () => new Map()))[0], 'FAIL', 'nothing observed at or before the order')
  assert.deepEqual(await run(earlier('90', { salePrice: '80' })), ['PASS_INPUT_CHANGED', 'price_changed'], 'the earlier sale price')
  // The IMS stores no sale dates: the engine sold at the sale price in force, whatever the shop dates it now.
  const dated = catalogueOf()
  dated.products.p1 = { ...dated.products.p1!, saleTo: '2026-12-01T00:00:00' }
  assert.deepEqual(await run(earlier('90', { salePrice: '80' }), dated), ['PASS_INPUT_CHANGED', 'price_changed'])
})

test("a sale the shop dates after the order excuses no price the engine would not have quoted", async () => {
  const catalogue = catalogueOf()
  catalogue.products.p1 = { ...catalogue.products.p1!, sale: '79', saleFrom: '2026-12-28T00:00:00' }
  const h = harness({ products: [productRow('p1', { salePriceBase: dec('79') })], catalogue, ports: { pricesInForce: earlier('100', { salePrice: '80' }) } })
  await h.run()
  assert.equal(only(h.rows).status, 'FAIL')
})

test("the row holds the shop order's creation date", async () => {
  const h = harness({ orders: [wcOrder({ date_created_gmt: '2026-12-26T07:00:00' })] })
  await h.run()
  assert.equal(only(h.rows).orderCreatedAt.toISOString(), '2026-12-26T07:00:00.000Z')
})

// --- Rule and coupon evidence, per source ---

const couponRow = (amount: string, modified: string) => ({
  discount_type: 'percent', amount, date_modified_gmt: modified, date_expires_gmt: null, minimum_amount: '', maximum_amount: '',
  product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [], exclude_sale_items: false, individual_use: false,
  free_shipping: false, meta_data: [], email_restricted: false, other_restrictions: false, limit_usage_to_x_items: null, usage_limit: null, usage_limit_per_user: null, usage_count: 0,
})
const couponLine = (code: string, discount: string) => ({ code, discount, discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] })
const couponFact = (index: number, amount: string): CouponFact => ({ ...CREDIT, index, kind: 'percent', amount } as CouponFact)
const BEFORE = '2026-12-01T12:00:00'
const AFTER = '2026-12-27T12:00:00'

test('a changed coupon excuses its own discount only, LIVE and REPLAY', async () => {
  // aa gives 5%, saved again with the same amount; bb gives 10% and the shop took 2.00.
  const order = wcOrder({
    total: '117.60', total_tax: '19.60', line_items: [{ subtotal: '100.00', total: '93.00', product_id: 1, quantity: 1 }],
    coupon_lines: [couponLine('aa', '5.00'), couponLine('bb', '2.00')],
  })
  const facts = [couponFact(0, '5'), couponFact(1, '10')]
  const run = async (aa: string, bb: string, kind: 'LIVE' | 'REPLAY') => {
    const h = harness({ orders: [order], coupons: facts, catalogue: catalogueOf({ coupons: { aa: couponRow('5', aa), bb: couponRow('10', bb) } }), ...(kind === 'REPLAY' && { shipping: neverShipping() }) })
    await h.run({ kind, selection: SELECTION })
    return verdictOf(only(h.rows)).slice(0, 2)
  }
  for (const kind of ['LIVE', 'REPLAY'] as const) {
    assert.equal((await run(AFTER, BEFORE, kind))[0], 'FAIL', kind)
    assert.deepEqual(await run(BEFORE, AFTER, kind), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed'], kind)
  }
})

const ruleRow = (id: string, modified: string, value = '10') => ({
  id, enabled: '1', deleted: '0', exclusive: '0', priority: '1', apply_to: null, filters: '{"1":{"type":"all_products"}}', conditions: '[]',
  product_adjustments: `{"type":"percentage","value":"${value}","cart_label":"Sale ${id}"}`, cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
  bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null, usage_limits: '0',
  rule_language: '[]', additional: '{"condition_relationship":"and"}', max_discount_sum: null, discount_type: 'wdr_simple_discount', modified_on: modified.replace('T', ' '), usage_limit_reached: false,
})
const recordedRule = (id: number, initial: number, discounted: number) => [{ key: '_wdr_discounts', value: {
  initial_price: initial, discounted_price: discounted, saved_amount: initial - discounted, applied_rules: { [id]: { id, discount: { applied_in: 'product_level' } } },
} }]

test('the automatic rules are one source: one of them must have changed, and an unchanged other one is marked', async () => {
  // The order had rule 8 at 5.00; the engine gives 10.00 by rule 7.
  const order = wcOrder({
    total: '120.00', total_tax: '20.00', line_items: [{ subtotal: '95.00', total: '95.00', product_id: 1, quantity: 1, meta_data: recordedRule(8, 100, 95) }],
  })
  const run = async (live: string, used: string) => {
    const h = harness({ orders: [order], rules: [rule({ id: '7', modifiedAt: live })], catalogue: catalogueOf({ ruleRows: [ruleRow('8', used, '5')] }) })
    await h.run()
    const row = only(h.rows)
    return [row.status, row.marks.includes('other_discount_sources')]
  }
  assert.deepEqual(await run(`${BEFORE}Z`, BEFORE), ['FAIL', false])
  assert.deepEqual(await run(`${AFTER}Z`, BEFORE), ['PASS_INPUT_CHANGED', true])
  const both = await run(`${AFTER}Z`, AFTER)
  assert.deepEqual(both, ['PASS_INPUT_CHANGED', false])
})

test('a changed coupon does not excuse an unchanged rule that differs', async () => {
  const order = wcOrder({
    total: '115.20', total_tax: '19.20', line_items: [{ subtotal: '100.00', total: '91.00', product_id: 1, quantity: 1 }],
    coupon_lines: [couponLine('aa', '5.00'), couponLine('Sale 7', '4.00')].map((line, i) => (i === 1 ? { ...line, meta_data: [{ key: 'coupon_info', value: '[0,"Sale 7","fixed_cart",4]' }] } : line)),
  })
  const h = harness({ orders: [order], coupons: [couponFact(0, '5')], catalogue: catalogueOf({ coupons: { aa: couponRow('5', AFTER) }, ruleRows: [ruleRow('7', BEFORE)] }) })
  await h.run()
  assert.equal(only(h.rows).status, 'FAIL')
})

test('a replay takes a changed rule as evidence', async () => {
  const h = harness({ orders: [wcOrder()], catalogue: catalogueOf({ ruleRows: [ruleRow('7', AFTER)] }), shipping: neverShipping() })
  await replayRun(h)
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed', null], JSON.stringify(only(h.rows).parts))
})

// --- REPLAY paging ---

test('a replay pages past orders outside the regions and says what it left', async () => {
  const ch = wcOrder({ billing: { country: 'CH' }, shipping: { country: 'CH' } })
  const h = harness({ orders: [...Array.from({ length: 250 }, () => ch), wcOrder()], shipping: neverShipping() })
  const summary = await replayRun(h)
  assert.deepEqual([summary.outOfRegion, summary.compared, summary.more], [250, 1, false])

  const capped = harness({ orders: many(3), shipping: neverShipping() })
  const first = await capped.run({ kind: 'REPLAY', maxOrders: 2, selection: SELECTION })
  assert.deepEqual([first.compared, first.more], [2, true])

  const endless = harness({ orders: Array.from({ length: 1100 }, () => ch), shipping: neverShipping() })
  const bounded = await replayRun(endless)
  assert.deepEqual([bounded.outOfRegion, bounded.more, endless.calls.readOrder], [1000, true, 1000])
})

// --- Gaps the review found ---

test('skipped orders count towards the cap', async () => {
  const h = harness({ orders: [...many(2, { created_via: 'ebay' }), wcOrder()] })
  const summary = await h.run({ maxOrders: 2 })
  assert.deepEqual([summary.skipped, summary.compared, h.rows.length], [2, 0, 2])
})

test('an equal duty question is put to the provider once', async () => {
  // Made by staff, so a replay is run; its prices are the live ones, so it asks the same.
  const h = harness({ orders: [usOrder({ created_via: 'admin', total: '110.00' })] })
  await h.run()
  assert.equal(h.rows.length, 1)
  assert.equal(h.calledProviders().duty, 1)
})

test('a provider that does not answer a replay leaves the order for later', async () => {
  let n = 0
  const duty = { calls: [] as unknown[], quote: async () => (n++ === 0 ? { ok: true as const, value: DUTY } : { ok: false as const, reason: 'timeout' as const, code: 'timeout' }) }
  const order = usOrder({ total: '86.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const h = harness({ orders: [order], duty, ports: { pricesInForce: earlier('80') } })
  const summary = await h.run()
  assert.deepEqual([n, summary.notCompared, h.rows.length], [2, 1, 0])
})

test('a remembered answer is a copy each time', async () => {
  let n = 0
  const ask = remembered(async (key: string) => ({ key, list: [++n] }))
  const [a, b] = [await ask('x'), await ask('x')]
  a.list.push(9)
  assert.deepEqual([b.list, (await ask('x')).list, n], [[1], [1], 1])
})

test('a replay that reaches a sealed source throws, even where the quote swallows it', async () => {
  const sealed = sealedFrom({} as QuoteDeps)
  assert.equal(await sealed.ask(async () => 'done'), 'done')
  await assert.rejects(sealed.ask(async () => sealed.deps.rules(NOW).catch(() => 'swallowed')), /must not call/)
})

test('a coupon the live quote says changed counts as changed', async () => {
  // aa is changed by the recording and takes the order's own amount; bb differs and only the live read dates its change.
  const order = wcOrder({
    total: '117.60', total_tax: '19.60', line_items: [{ subtotal: '100.00', total: '93.00', product_id: 1, quantity: 1 }],
    coupon_lines: [couponLine('aa', '5.00'), couponLine('bb', '2.00')],
  })
  const h = harness({
    orders: [order], coupons: [couponFact(0, '5'), { ...couponFact(1, '10'), modifiedAt: `${AFTER}Z` } as CouponFact],
    catalogue: catalogueOf({ coupons: { aa: couponRow('5', AFTER), bb: couponRow('10', BEFORE) } }),
  })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)).slice(0, 2), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed'])
})

// --- Leftovers of the review ---

test('a lost lock stops the run before the next order, with a code word', async () => {
  let asked = 0
  const h = harness({ orders: many(5) })
  const summary = await h.run({ lockLost: () => asked++ >= 2 })
  assert.deepEqual([summary.stopped, summary.compared, h.rows.length], ['lock_lost', 2, 2])
  const old = harness({ orders: many(5, { date_created_gmt: OLD }), ports: { pendingOrders: async () => old.refs.map((ref) => ({ ...ref, orderCreatedAt: `${OLD}Z` })) } })
  assert.equal((await old.run({ lockLost: () => true })).compared, 0)
})

test('an early skip does not end a streak that holds a failed catalogue read, and nothing is given up', async () => {
  for (const early of [{ status: 'cancelled' }, { created_via: 'ebay' }]) {
    const orders = [...'goocooc' + 'ooc'].map((c, i) => wcOrder(c === 'g' ? {} : { date_created_gmt: OLD, ...(c === 'c' ? early : {}), id: 500 + i }))
    let reads = 0
    const h: ReturnType<typeof harness> = harness({ orders, ports: {
      catalogue: async () => (reads++ === 0 ? { ok: true, value: catalogueOf() } : { ok: false, code: 'http_500' }),
    } })
    const summary = await h.run()
    assert.deepEqual([summary.stopped, summary.gaveUp], ['shop_unreadable', 0], JSON.stringify([early, summary]))
    assert.deepEqual(h.rows.filter((row) => row.skipReason?.startsWith('not_comparable_')), [])
  }
})

test('an order whose line list is malformed is counted under the quote step', async () => {
  const summary = await harness({ orders: [wcOrder({ line_items: [null] })] }).run()
  assert.deepEqual(summary.errorsBy, { read: 0, catalogue: 0, quote: 1, save: 0 })
})

test('a lock lost during the last order is noticed, and no old order is given up after it', async () => {
  let asked = 0
  const last = harness({ orders: many(2) })
  const summary = await last.run({ lockLost: () => asked++ >= 2 })
  assert.deepEqual([summary.compared, summary.stopped], [2, 'lock_lost'])

  // Two old orders whose own shop read failed, and one read well: the lock is gone by the time they would be given up.
  const orders = [wcOrder({ date_created_gmt: OLD }), wcOrder({ date_created_gmt: OLD }), wcOrder()]
  const run = async (lostAt: number) => {
    let calls = 0
    let reads = 0
    const h: ReturnType<typeof harness> = harness({ orders, ports: {
      pendingOrders: async () => h.refs.map((ref, i) => ({ ...ref, orderCreatedAt: i < 2 ? `${OLD}Z` : CREATED_Z })),
      catalogue: async () => (reads++ < 2 ? { ok: false, code: 'http_500' } : { ok: true, value: catalogueOf() }),
    } })
    const summary = await h.run({ lockLost: () => calls++ >= lostAt })
    return [summary.stopped, summary.gaveUp, h.rows.length]
  }
  assert.deepEqual(await run(99), [null, 2, 3])
  assert.deepEqual(await run(4), ['lock_lost', 0, 1], 'lost before the give-ups')
  assert.deepEqual(await run(6), ['lock_lost', 1, 2], 'lost between the two')
})

test('an order outside the regions reads no catalogue and ends no streak of failed catalogue reads', async () => {
  const orders = [...'cococ'].map((c) => wcOrder(c === 'o' ? { shipping: { country: 'US' }, billing: { country: 'US' } } : {}))
  const h = harness({ orders, ports: { catalogue: async () => ({ ok: false, code: 'http_500' }) } })
  const summary = await h.run({ kind: 'REPLAY', selection: { from: new Date('2026-12-01T00:00:00Z'), to: NOW, regions: ['GB'] } })
  assert.deepEqual([summary.stopped, summary.outOfRegion], ['shop_unreadable', 2], JSON.stringify(summary))
})

test('a foreign row says the shop stated no markup, which is not the same as none recorded', async () => {
  const stated: Record<string, string | null>[] = [{}, { EUR: null }]
  for (const markups of stated) {
    const h = harness({ orders: [wcOrder({ currency: 'EUR' })], ports: { aeliaMarkups: async () => markups } })
    await h.run()
    assert.equal(only(h.rows).shopMarkup, 'none', JSON.stringify(markups))
  }
})

test('the reason a run stopped is kept when the lock is lost as well, and nothing is given up then', async () => {
  const orders = [wcOrder({ date_created_gmt: OLD }), wcOrder(), wcOrder()]
  let reads = 0
  let asked = 0
  let shipped = 0
  const fixed = fixedShipping([option()])
  const spent = { options: async (request: Parameters<typeof fixed.options>[0]) => (shipped++ === 0 ? fixed.options(request) : { ok: false as const, reason: 'error' as const, code: 'budget_spent' }) }
  const h: ReturnType<typeof harness> = harness({ orders, deps: { shipping: spent }, ports: {
    pendingOrders: async () => h.refs.map((ref, i) => ({ ...ref, orderCreatedAt: i === 0 ? `${OLD}Z` : CREATED_Z })),
    catalogue: async () => (reads++ === 0 ? { ok: false, code: 'http_500' } : { ok: true, value: catalogueOf() }),
  } })
  const summary = await h.run({ lockLost: () => asked++ >= 3 })
  assert.deepEqual([summary.stopped, summary.gaveUp, summary.compared, h.rows.length], ['budget_spent', 0, 1, 1], JSON.stringify(summary))
})

test('a fault of our own inside a source of the engine is an error, not the shop\'s', async () => {
  const order = wcOrder({ coupon_lines: [{ code: 'saveten', discount: '0.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'percent' } }] }] })
  const h = harness({ orders: [order], deps: { coupons: async () => { throw new OurFault() } } })
  const summary = await h.run()
  assert.deepEqual([summary.errors, summary.notCompared, h.rows.length], [1, 0, 0], JSON.stringify(summary))
})

test('a fault of our own reading a store-credit balance is an error, not an order to be given up', async () => {
  const order = usOrder({ date_created_gmt: OLD, coupon_lines: [{ code: 'gift-abc', discount: '1.00', discount_tax: '0.00', meta_data: [{ key: 'coupon_data', value: { discount_type: 'smart_coupon' } }] }] })
  const balances = { calls: [] as unknown[], balances: async () => { throw new OurFault() } }
  const h = harness({ orders: [order], coupons: [CREDIT], deps: { balances }, ports: oldRef() })
  const summary = await h.run()
  assert.deepEqual([summary.errors, summary.notCompared, h.rows.length], [1, 0, 0], JSON.stringify(summary))
})

test('the row holds the markup of the shop it was judged against, none in the base currency', async () => {
  const h = harness({ orders: [wcOrder({ currency: 'EUR' })], ports: { aeliaMarkups: async () => ({ EUR: '2%' }) } })
  await h.run()
  assert.equal(only(h.rows).shopMarkup, '2%')
  const gbp = harness({ ports: { aeliaMarkups: async () => ({ GBP: '9%' }) } })
  await gbp.run()
  assert.equal(only(gbp.rows).shopMarkup, null)
})

// --- Judging a given-up order again, by hand ---

test('a run for named orders judges those given up after an error, and only those, whatever their age', async () => {
  const asked: string[][] = []
  const h = harness({ orders: many(3), ports: { givenUpOrders: async (ids) => { asked.push(ids); return { refs: [h.refs[1]!], notGivenUp: ['so-9'], cannotCompare: [{ id: 'so-3', missing: ['creation_date'] }] } } } })
  const summary = await h.run({ orders: ['so-2', 'so-9', 'so-3'] })
  assert.deepEqual(asked, [['so-2', 'so-9', 'so-3']])
  assert.deepEqual(h.rows.map((r) => [r.salesOrderId, r.status]), [['so-2', 'MATCH']])
  assert.deepEqual([summary.compared, summary.matched, summary.notGivenUp], [1, 1, ['so-9']])
  assert.deepEqual(summary.cannotCompare, [{ id: 'so-3', missing: ['creation_date'] }])
})

test('a run for named orders never writes a give-up: an order that fails again keeps the row it has', async () => {
  for (const [name, ports] of [
    ['a thrown quote', { catalogue: async () => { throw new OurFault() } }],
    ['an error', { pricesInForce: async () => { throw new Error('x') }, readOrder: async () => ({ ok: true as const, order: wcOrder({ total: '130.00' }) }) }],
    ['a failed provider', {}],
    ['a failed shop read', { readOrder: async () => ({ ok: false as const, code: 'http_500' }) }],
  ] as const) {
    const h = harness({
      orders: [wcOrder({ date_created_gmt: '2026-11-02T10:00:00' })],
      ...(name === 'a failed provider' && { shipping: failingShipping('timeout') }),
      ports: { ...ports, givenUpOrders: async () => ({ refs: h.refs, notGivenUp: [], cannotCompare: [] }) },
    })
    const summary = await h.run({ orders: ['so-1'] })
    assert.deepEqual([h.rows.length, summary.gaveUp, summary.compared], [0, 0, 0], name)
    assert.ok(summary.notCompared + summary.errors === 1 || summary.stopped !== null, `${name}: ${JSON.stringify(summary)}`)
  }
})

test('a run for named orders is a LIVE run only', async () => {
  const h = harness()
  await assert.rejects(h.run({ kind: 'REPLAY', orders: ['so-1'], selection: { from: new Date(0), to: NOW, regions: [] } }), /LIVE/)
})

// --- A product on sale with a discount rule: the shop dropped the sale price, the engine keeps the lower price ---

const saleProducts = [productRow('p1', { salePriceBase: dec('80') }), productRow('p2')]
/** The shop's way: 10% off the regular 100.00 replaces the sale price of 80.00. 90.00, shipping 5.00, VAT 19.00, total 114.00. */
const oldWayOrder = (over: Order = {}) => wcOrder({ total: '114.00', total_tax: '19.00', line_items: [{ subtotal: '90.00', total: '90.00', product_id: 1, quantity: 1 }], ...over })

test('an order the shop priced the old way passes as sale_price_kept', async () => {
  const h = harness({ orders: [oldWayOrder()], products: saleProducts, rules: [rule()] })
  const summary = await h.run()
  const row = only(h.rows)
  assert.deepEqual([...verdictOf(row), summary.passed], ['PASS_INPUT_CHANGED', 'sale_price_kept', null, 1], JSON.stringify(row.parts))
  assert.equal(row.parts.find((p) => p.part === 'linePrices')!.ims, '80.00', 'the row holds what the engine charges now')
  assert.ok(JSON.stringify(row.trace).includes('"sale_price_kept"'))
})

test('an order priced the old way with one more difference fails', async () => {
  const h = harness({ orders: [oldWayOrder()], products: saleProducts, rules: [rule()], options: [option({ net: '6.00' })] })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['FAIL', 'shipping_rate', null])
})

test('an exclusive rule that lost on a sale line another rule wins: the shop way is replayed and passes', async () => {
  const rules = [rule({ id: '7', exclusive: true }), rule({ id: '8', adjustment: { type: 'percentage', value: '30' } })]
  const h = harness({ orders: [oldWayOrder()], products: saleProducts, rules })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['PASS_INPUT_CHANGED', 'sale_price_kept', null], JSON.stringify(row.parts))
  assert.equal(row.parts.find((p) => p.part === 'linePrices')!.ims, '70.00')
  assert.ok(JSON.stringify(row.trace).includes('"exclusive_rule_passed_over"'))
})

/** The shop's way to the US: 90.00, shipping 5.00, duty 1.00. */
const oldWayUsOrder = (over: Order = {}) => oldWayOrder({ ...US, total: '96.00', total_tax: '0.00', fee_lines: [{ total: '1.00', meta_data: [{ key: '_wclc_fee_kind', value: 'duty_fee' }] }], ...over })

test('the shop way replay asks shipping and duty once more, and not at all where the goods differ', async () => {
  const same = harness({ orders: [oldWayUsOrder()], products: saleProducts, rules: [rule()] })
  await same.run()
  assert.deepEqual([verdictOf(only(same.rows)), same.calledProviders()], [['PASS_INPUT_CHANGED', 'sale_price_kept', null], { shipping: 2, duty: 2 }], JSON.stringify(only(same.rows).parts))

  const other = harness({ orders: [oldWayUsOrder({ line_items: [{ subtotal: '85.00', total: '85.00', product_id: 1, quantity: 1 }], total: '91.00' })], products: saleProducts, rules: [rule()] })
  await other.run()
  assert.equal(only(other.rows).status, 'FAIL')
  assert.deepEqual(other.calledProviders(), { shipping: 1, duty: 1 })
})

test('a daily budget that runs out during the shop way replay leaves the order for a later run', async () => {
  const spent = { ok: false as const, reason: 'error' as const, code: 'budget_spent' }
  const stubs = {
    shipping: () => { const first = fixedShipping([option()]); return { shipping: { options: async (request: Parameters<QuoteDeps['shipping']['options']>[0]) => (first.calls.length === 0 ? first.options(request) : spent) } } },
    duty: () => { const first = fixedDuty(DUTY); return { duty: { quote: async (request: Parameters<QuoteDeps['duty']['quote']>[0]) => (first.calls.length === 0 ? first.quote(request) : spent) } } },
  }
  for (const [name, stub] of Object.entries(stubs)) {
    const h = harness({ orders: [oldWayUsOrder()], products: saleProducts, rules: [rule()], deps: stub() })
    const summary = await h.run()
    assert.deepEqual([summary.stopped, summary.notCompared, h.rows.length], ['budget_spent', 1, 0], name)
  }
})

test('the replay of the shop behaviour is asked only for a sale line kept from a rule, and only where the quote does not match', async () => {
  const basket = { lines: [{ productId: 'p1', quantity: 1 }], customer: { kind: 'guest' as const }, customerType: 'private' as const, vatNumber: null, eori: null, shipTo: { country: 'GB' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'calcurates:1', pricedAt: CREATED_Z }
  const quoted = async (products: Row[]) => {
    const facts = await gatherQuoteFacts(basket, {
      db: fakeDb(products, {}), shipping: fixedShipping([option()]), duty: fixedDuty(DUTY), balances: fixedBalances([]), businessIds: fixedBusinessId({ state: 'not_checked' }),
      catalogue: async () => ({ ok: true, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([['p1', { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }]]) } }),
      rules: async () => ({ ok: true, rules: [rule()] }), coupons: async () => [], roles: async () => [],
    })
    return { input: basket, facts, quote: computeQuote(basket, facts) }
  }
  let asked = 0
  const ask = (found: Quote) => async () => { asked++; return found }
  const [onSale, full] = [await quoted(saleProducts), await quoted([productRow('p1')])]
  assert.deepEqual([onSale.quote.status, full.quote.status], ['complete', 'complete'], JSON.stringify(onSale.quote))
  const theOldWay = wooPartsOf(oldWayOrder())
  assert.deepEqual(await shopSaleReplay(theOldWay, full, ask(full.quote)), { shopLike: full }, 'no sale line')
  assert.deepEqual(await shopSaleReplay(quotePartsOf(onSale.quote as CompleteQuote), onSale, ask(onSale.quote)), { shopLike: onSale }, 'the order matches')
  const otherGoods = await shopSaleReplay({ ...theOldWay, linePrices: '85.00' }, onSale, ask(onSale.quote))
  assert.deepEqual([otherGoods.replay, otherGoods.shopLike.quote.lines[0]!.net], [undefined, '90.00'], "the goods differ: the shop's discounts are still read")
  assert.equal(asked, 0)
  assert.equal((await shopSaleReplay(theOldWay, onSale, ask(onSale.quote))).replay, onSale.quote)
  assert.equal(asked, 1)
  // Equal amounts on another tax scheme are no match: the replay is gone on to, and here the shop's way gives other goods.
  const exact = quotePartsOf(onSale.quote as CompleteQuote)
  const other = await shopSaleReplay(exact, onSale, ask(onSale.quote), 'eu_ioss')
  assert.deepEqual([other.replay, other.shopLike.quote.lines[0]!.net], [undefined, '90.00'])
  assert.deepEqual(await shopSaleReplay(exact, onSale, ask(onSale.quote), (onSale.quote as CompleteQuote).treatment!.scheme), { shopLike: onSale })
  assert.equal(asked, 1)
})

test('a recorded-price replay of an order with a sale line is priced the shop way and keeps its own cause', async () => {
  // At the order the regular price was 90.00 and the sale price 80.00; the shop charged 10% off 90.00. The regular price is 100.00 now.
  const order = oldWayOrder({
    total: '103.20', total_tax: '17.20',
    line_items: [{ subtotal: '81.00', total: '81.00', product_id: 1, quantity: 1, meta_data: [{ key: '_wdr_discounts', value: {
      initial_price: 90, discounted_price: 81, saved_amount: 9, applied_rules: { 7: { id: 7, discount: { applied_in: 'product_level' } } },
    } }] }],
  })
  const products = { p1: { ...replayProduct('p1'), sale: '80' } }
  const h = harness({ orders: [order], products: saleProducts, rules: [rule()], catalogue: catalogueOf({ products, ruleRows: [ruleRow('7', '2026-12-01T00:00:00')] }, ['p1']), ports: { pricesInForce: earlier('90', { salePrice: '80' }) } })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'price_changed', null], JSON.stringify(only(h.rows).parts))
})

test('a replayed older order with a sale line passes as sale_price_kept', async () => {
  const order = oldWayOrder({
    line_items: [{ subtotal: '90.00', total: '90.00', product_id: 1, quantity: 1, meta_data: [{ key: '_wdr_discounts', value: {
      initial_price: 100, discounted_price: 90, saved_amount: 10, applied_rules: { 7: { id: 7, discount: { applied_in: 'product_level' } } },
    } }] }],
  })
  const products = { p1: { ...replayProduct('p1'), sale: '80' } }
  const h = harness({ orders: [order], shipping: neverShipping(), catalogue: catalogueOf({ products, ruleRows: [ruleRow('7', '2026-12-01T00:00:00')] }, ['p1']) })
  await replayRun(h)
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'sale_price_kept', null], JSON.stringify(only(h.rows).parts))
})

// --- A price of 0 ---

/** A GB order of one product given away: shipping 5.00, VAT 1.00, total 6.00. */
const freeOrder = (over: Order = {}) => wcOrder({ line_items: [{ subtotal: '0.00', total: '0.00', product_id: 1, quantity: 1 }], total: '6.00', total_tax: '1.00', ...over })
const zeroProduct = (soldFree: boolean) => [productRow('p1', { salesPriceBase: dec('0'), soldFree })]

test('an order that differs only because an unmarked product costs 0 is left out under its own name, not failed', async () => {
  const h = harness({ orders: [freeOrder()], products: zeroProduct(false) })
  const summary = await h.run()
  assert.deepEqual([summary.skipped, summary.failed, summary.matched], [1, 0, 0])
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['SKIPPED', null, 'unmarked_free_product'])
  assert.match(JSON.stringify(row.trace), /"why":"zero_price"/, 'the stored quote says which product')
  assert.deepEqual(h.calledProviders(), { shipping: 1, duty: 0 }, 'the refused quote asked no provider')
})

test('the same order with the product marked matches', async () => {
  const h = harness({ orders: [freeOrder()], products: zeroProduct(true) })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['MATCH', null, null])
})

test('an unmarked product does not hide another difference of the order', async () => {
  const h = harness({ orders: [freeOrder()], products: zeroProduct(false), options: [option({ net: '9.00' })] })
  await h.run()
  const row = only(h.rows)
  assert.deepEqual(verdictOf(row), ['FAIL', 'shipping_rate', null])
  assert.ok(row.marks.includes('unmarked_free_product'))
})

test('a price of 0 that was in force at the order is price evidence without the mark', async () => {
  const h = harness({ orders: [freeOrder()], ports: { pricesInForce: earlier('0') } })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'price_changed', null])
})

test('a changed input of an order that is left out for the missing mark is still named', async () => {
  const order = freeOrder({ line_items: [{ subtotal: '0.00', total: '0.00', product_id: 1, quantity: 1 }, { subtotal: '80.00', total: '80.00', product_id: 2, quantity: 1 }], total: '102.00', total_tax: '17.00' })
  const h = harness({ orders: [order], products: [...zeroProduct(false), productRow('p2')], ports: { pricesInForce: earlier('80', {}, 'p2') } })
  await h.run()
  assert.deepEqual(verdictOf(only(h.rows)), ['SKIPPED', 'price_changed', 'unmarked_free_product'])
})

test('a REPLAY takes the recorded price of 0 as sold', async () => {
  const h = harness({ orders: [freeOrder()], products: zeroProduct(false) })
  await h.run({ kind: 'REPLAY', selection: { from: new Date('2026-12-01'), to: NOW, regions: [] } })
  assert.deepEqual(verdictOf(only(h.rows)), ['MATCH', null, null])
})
