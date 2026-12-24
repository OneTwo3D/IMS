import assert from 'node:assert/strict'
import test from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import type { ReplayCatalogue, ReplayProduct } from '@/lib/domain/cart/comparison/from-wc-order'
import {
  chooseShippingOption, priceEvidenceOf, replayOverlay, retryReasonOf, ruleChangedSince, runCartComparison,
  type ComparisonOptions, type ComparisonPorts, type ComparisonRow, type OrderRef,
} from '@/lib/domain/cart/comparison/run'
import { fixedBalances, fixedBusinessId, fixedDuty, fixedShipping, failingDuty, failingShipping } from '@/lib/domain/cart/providers/test-providers'
import type { DutyQuote, ShippingOption } from '@/lib/domain/cart/providers/types'
import type { QuoteDeps } from '@/lib/domain/cart/quote/gather-facts'
import type { CouponFact, Quote, QuoteFacts } from '@/lib/domain/cart/quote/types'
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
  hsCode: '847780', countryOfOrigin: 'GB', weight: dec('0.5'), oversellAllowed: true, depthCm: dec('10'), widthCm: dec('20'), heightCm: dec('30'), ...over,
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
    hsCodes: ['847780'], countryOfOrigin: 'GB', weightKg: '0.5', oversellAllowed: true, lengthCm: '10', widthCm: '20', heightCm: '30',
    shippingClass: null, originCodes: null, isBackorder: false, virtual: null,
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
    catalogue: async () => ({ ok: true, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map(['p1', 'p2', 'p3'].map((id) => [id, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: null }])) } }),
    rules: async () => ({ ok: true, rules: setup.rules ?? [] }),
    coupons: async () => setup.coupons ?? [],
    roles: async () => { throw new Error('the live roles source is not used') },
    dutyConfig: async () => ({ ddpCountries: ['US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }),
    euFeeConfig: async () => ({}),
    ...setup.deps,
  }
  const ports: ComparisonPorts = {
    missingSetting: async () => null,
    startLiveComparison: async () => { calls.started++ },
    recordPriceObservations: async () => { calls.priceObservations++ },
    priceChangedProducts: async () => [],
    fixedPriceProducts: async () => new Map(),
    aeliaMarkups: async () => ({}),
    imsSurcharges: async () => ({}),
    imsFxRate: async () => null,
    tradeRoles: async () => [],
    pendingOrders: async (limit) => refs.slice(0, limit),
    olderOrders: async (_selection, limit) => refs.slice(0, limit),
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
    priceEvidenceOf({ live, recorded, observed: new Set(observed), fixed: new Map(fixed), currency })
  assert.deepEqual(of(['p1', 'p2']), { priceChangedSince: true, fixedCurrencyPrice: false })
  assert.deepEqual(of(['p1']), { priceChangedSince: false, fixedCurrencyPrice: false }, 'one changed product does not excuse another line')
  assert.deepEqual(of(['p1', 'p3']), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(of(['p1'], [['p2', ['EUR']]]), { priceChangedSince: true, fixedCurrencyPrice: true })
  assert.deepEqual(of([], [['p1', ['EUR']], ['p2', ['EUR']]]), { priceChangedSince: false, fixedCurrencyPrice: true })
  assert.deepEqual(of([], [['p1', ['USD']], ['p2', ['EUR']]]), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(of([], [['p1', ['GBP']], ['p2', ['GBP']]], 'GBP'), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(priceEvidenceOf({ live, recorded: live, observed: new Set(['p1']), fixed: new Map(), currency: 'GBP' }), { priceChangedSince: false, fixedCurrencyPrice: false })
  assert.deepEqual(priceEvidenceOf({ live: [lineFact('p1', '10.00', '12.00')], recorded: [lineFact('p1', '10.00')], observed: new Set(), fixed: new Map(), currency: 'GBP' }), { priceChangedSince: false, fixedCurrencyPrice: false })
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
  assert.deepEqual(Object.keys(overlay.overrides).sort(), ['coupons', 'products'])
  assert.deepEqual(overlay.overrides.products, [{ ...liveProducts[0], salesPriceBase: '80', salePriceBase: '70' }])
  assert.equal(replayOverlay({ ...replayFacts, skip: 'rule_missing' }, { products: liveProducts }, null), null)
})

// --- LIVE runs ---

test('a matching order runs one quote and saves one row', async () => {
  const h = harness()
  const summary = await h.run()
  assert.deepEqual(summary, { compared: 1, matched: 1, passed: 0, failed: 0, skipped: 0, notCompared: 0, errors: 0, stopped: null })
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
  const h = harness({ orders: [order], ports: { priceChangedProducts: async () => ['p1'] } })
  const summary = await h.run()
  assert.equal(summary.passed, 1, JSON.stringify([summary, h.rows]))
  assert.deepEqual(verdictOf(only(h.rows)), ['PASS_INPUT_CHANGED', 'price_changed', null])
  assert.equal(h.calledProviders().duty, 0)
  assert.ok(h.calledProviders().shipping <= 2)
})

test('a live shipping difference does not pass because of price evidence, nor because of rule evidence', async () => {
  const order = wcOrder({ total: '102.00', total_tax: '17.00', line_items: [{ subtotal: '80.00', total: '80.00', product_id: 1, quantity: 1 }] })
  const price = harness({ orders: [order], options: [option({ net: '6.00' })], ports: { priceChangedProducts: async () => ['p1'] } })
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
  const h = harness({ orders: [order], ports: { priceChangedProducts: async () => ['p1'] }, rules: [rule({ modifiedAt: '2026-12-27T11:00:00Z' })] })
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
  const many = harness({ orders: [wcOrder(), wcOrder(), wcOrder(), wcOrder()], ports: unreadable })
  const summary = await many.run()
  assert.deepEqual([summary.stopped, summary.notCompared], ['shop_unreadable', 3])
  const gone = harness({ orders: [wcOrder(), wcOrder(), wcOrder(), wcOrder()], ports: { readOrder: async () => ({ ok: false, code: 'not_found' }) } })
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
    ports: { priceChangedProducts: async () => [], imsFxRate: async () => null, catalogue: async () => { if (n++ === 0) throw new Error('Quillfeather exploded'); return { ok: true, value: catalogueOf() } } },
  })
  const summary = await h.run()
  assert.deepEqual([summary.errors, summary.matched, h.rows.length], [1, 1, 1])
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
  assert.equal(asked, 200)
  await h.run({ maxOrders: 10 })
  assert.equal(asked, 20)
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
