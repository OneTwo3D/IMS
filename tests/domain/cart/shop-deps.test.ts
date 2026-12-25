import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { inspect } from 'node:util'

import { Prisma } from '../../../app/generated/prisma/client'

/**
 * THE LIVE SOURCES OF THE SHOP'S BASKETS: what two quotes share, through `quote()` and the real providers. Only the database, the shop's reads
 * and the two client calls are stand-ins; the clock is the test's.
 */

const port = { asked: [] as string[] }
mock.module('@/lib/tax/vat-difference-run', {
  namedExports: {
    createStoredWooPort: () => ({
      get: async (collection: string) => {
        port.asked.push(collection)
        return { ok: true, status: 200, body: [], total: '0', totalPages: '0' }
      },
    }),
  },
})
const warnings: string[] = []
mock.method(console, 'warn', (line: string) => void warnings.push(line))

const modules = async () => ({
  deps: await import('../../../lib/domain/cart/quote/shop-deps'),
  state: await import('../../../lib/domain/cart/providers/shop-state'),
  quote: (await import('../../../lib/domain/cart/quote/gather-facts')).quote,
  calcurates: await import('../../../lib/connectors/calcurates/rates-client'),
  dutify: await import('../../../lib/connectors/dutify/landed-cost-client'),
})

type Seams = NonNullable<Parameters<Awaited<ReturnType<typeof modules>>['deps']['shopQuoteDeps']>[0]>
type QuoteInput = import('../../../lib/domain/cart/quote/types').QuoteInput
type QuoteDeps = import('../../../lib/domain/cart/quote/gather-facts').QuoteDeps
type ShippingRequest = import('../../../lib/domain/cart/providers/types').ShippingRequest
type DutyRequest = import('../../../lib/domain/cart/providers/types').DutyRequest
type DutyQuote = import('../../../lib/domain/cart/providers/types').DutyQuote

const AT = '2026-12-01T10:00:00.000Z'
const dec = (value: string) => new Prisma.Decimal(value)

const product = {
  id: 'p1', sku: 'SKU-p1', name: 'Very Private Title', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', active: true, parentId: null,
  salesPriceBase: dec('900'), salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  hsCode: '847780', countryOfOrigin: 'GB', weight: dec('0.5'), oversellAllowed: true, depthCm: dec('10'), widthCm: dec('20'), heightCm: dec('30'),
}
const vat = (countryCode: string, rate: string) => ({
  id: `vat-${countryCode}`, name: `${countryCode.toUpperCase()} VAT`, rate: dec(rate), accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'BOTH', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})
const FREE = JSON.stringify([{ id: 'free_shipping:1', labels: { en: 'Free', de: 'Frei', fr: 'Gratuit', es: 'Gratis' }, courierKey: null, countries: ['GB'], requires: 'none', minAmount: null, ignoreDiscounts: false }])
const fakeDb = {
  product: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => [product].filter((p) => where.id.in.includes(p.id)) },
  taxRate: { findMany: async () => [vat('gb', '0.2')] },
  organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
  setting: { findUnique: async ({ where }: { where: { key: string } }) => (where.key === 'cart_free_shipping_methods' ? { key: where.key, value: FREE } : null) },
  fxRate: { groupBy: async () => [], findMany: async () => [] },
} as unknown as QuoteDeps['db']

const STORED = {
  cart_duty_ddp_countries: 'US', cart_duty_transport_mode: 'courier', cart_duty_preferential_rates: 'false', cart_duty_include_handling: 'true',
  cart_eu_fee_settings: '{}',
}

const catalogueRead = () => ({
  ok: true as const,
  value: {
    maps: { productIdByExternal: new Map([['7', 'p1']]), categoryIdByExternal: new Map([['3', 'c3']]), brandIdByExternal: new Map<string, string>(), sellableProductIds: new Set(['7']) },
    termsByProductId: new Map([['p1', { categoryIds: ['c3'], categoryIdsWithAncestors: ['c3', 'c0'], brandIds: [], originCodes: ['uk'], shippingClass: null, virtual: false }]]),
  },
})

/** A row of the shop's rule table: 10% off category 3. */
const ruleRow = (over: Record<string, unknown> = {}) => ({
  id: '1', enabled: '1', deleted: '0', exclusive: '0', priority: '1', apply_to: null,
  filters: '{"1":{"type":"product_category","method":"in_list","value":["3"]}}', conditions: '[]',
  product_adjustments: '{"type":"percentage","value":"10","cart_label":"Sale"}', cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
  bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null, usage_limits: '0',
  rule_language: '[]', additional: '{"condition_relationship":"and"}', max_discount_sum: null, discount_type: 'wdr_simple_discount', modified_on: null,
  usage_limit_reached: false, ...over,
})

const RATE = { ok: true as const, data: { shippingOptions: { flatRates: [{ success: true, id: 5, name: 'Courier', priority: 1, rate: { cost: 3.95, currency: 'GBP' } }], freeShipping: [], mergedShippingOptions: [], cheapestMergedShippingOptions: [], tableRates: [], inStorePickups: [], carriers: [], rateShopping: [] } } }
const DUTY_ANSWER = { ok: true as const, attributes: { currency_code: 'GBP', duty_total: '12.00', sales_tax_total: '0.00', additional_tax_and_charges_total: '0.00', excise_total: '0.00', handling_fee_total: '0.00' }, included: [] }

function world(over: { rows?: Record<string, unknown>[] } = {}) {
  const clock = { at: Date.parse(AT) }
  const calls = { catalogue: 0, rows: 0, roles: [] as string[], rates: 0, duty: 0 }
  const answers = {
    catalogue: catalogueRead as () => unknown,
    rates: async (): Promise<unknown> => RATE,
    duty: async (): Promise<unknown> => DUTY_ANSWER,
  }
  const kept = new Map<string, DutyQuote>()
  const seams: Seams = {
    now: () => clock.at,
    catalogue: async () => { calls.catalogue++; return answers.catalogue() as never },
    rows: async () => { calls.rows++; return { ok: true, value: over.rows ?? [] } },
    roles: async (customer) => {
      if (customer.kind === 'guest') return []
      calls.roles.push(customer.customerId)
      return ['customer']
    },
    shipping: { rates: async () => { calls.rates++; return answers.rates() as never }, timeoutMs: async () => 1000 },
    duty: {
      quote: async () => { calls.duty++; return answers.duty() as never },
      cache: { read: async (hash) => kept.get(hash) ?? null, write: async (hash, quote) => void kept.set(hash, quote) },
      timeoutMs: async () => 1000,
      now: () => new Date(clock.at),
    },
    stored: async () => new Map(Object.entries(STORED)),
  }
  return { clock, calls, answers, seams, kept }
}

async function freshDeps(w: ReturnType<typeof world>): Promise<QuoteDeps> {
  const { deps } = await modules()
  return { ...(await deps.shopQuoteDeps(w.seams)), db: fakeDb }
}

const input: QuoteInput = {
  lines: [{ productId: 'p1', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB9 9ZZ', city: 'Secretville', line1: '1 Hidden Lane' }, billTo: null, currency: 'GBP', codes: [],
  shippingOptionId: 'calcurates:5', pricedAt: AT,
}
const toUs = (over: Partial<QuoteInput> = {}): QuoteInput => ({ ...input, shipTo: { country: 'US', state: 'NY', postcode: '10001', city: 'Secretville', line1: '1 Hidden Lane' }, ...over })
const price = async (w: ReturnType<typeof world>, given: QuoteInput = input) => (await modules()).quote(given, await freshDeps(w))

const shippingRequest = (over: Partial<ShippingRequest> = {}): ShippingRequest => ({
  shipTo: { country: 'GB', postcode: 'CB9 9ZZ', city: 'Secretville', line1: '1 Hidden Lane' }, currency: 'GBP', customerType: 'private',
  vatNumberForRates: null, companyName: null, pricedAt: AT, goodsNet: '10.00',
  lines: [{ productId: 'p1', sku: 'SKU-p1', quantity: 1, unitPrice: '10.00', net: '10.00', weightKg: '1', categoryIds: [], lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: [], backorder: false }],
  ...over,
})
const dutyRequest = (over: Partial<DutyRequest> = {}): DutyRequest => ({
  exportCountry: 'GB', importCountry: 'US', importState: 'NY', currency: 'GBP', shippingNet: '3.95', importType: 'private', transportMode: 'courier',
  preferentialRates: false,
  lines: [{ key: 'p1', title: 'Very Private Title', unitPrice: '900.0000', quantity: 1, hsCode: null, hsCountry: null, originCountry: 'GB', weightKg: '0.5' }],
  ...over,
})

test.beforeEach(async () => {
  ;(await modules()).state.resetShopStateForTests()
  warnings.length = 0
  port.asked.length = 0
})

test('two quotes in a row read the catalogue once', async () => {
  const w = world()
  for (let i = 0; i < 2; i++) assert.equal((await price(w)).status, 'complete')
  assert.deepEqual([w.calls.catalogue, w.calls.rows], [1, 1])
  w.clock.at += 5 * 60_000
  await price(w)
  assert.deepEqual([w.calls.catalogue, w.calls.rows], [2, 2])
})

test('a failed catalogue read is answered again for 10 seconds, so that not every quote waits for a shop that is down', async () => {
  const w = world()
  w.answers.catalogue = () => ({ ok: false, code: 'unreachable' })
  await price(w)
  w.answers.catalogue = catalogueRead
  w.clock.at += 9_999
  assert.equal((await price(w)).status, 'incomplete')
  assert.equal(w.calls.catalogue, 1)
  w.clock.at += 1
  assert.equal((await price(w)).status, 'complete')
  assert.equal(w.calls.catalogue, 2)
})

// Next bundles routes separately, each with its own copy of the module: what they share is on globalThis.
test('the memory is held on globalThis, so that it is one for the process', async () => {
  const { state } = await modules()
  const held = state.shopState()
  assert.equal((globalThis as { cartShopState?: unknown }).cartShopState, held)
  assert.equal(state.shopState(), held)
})

test('a rule row whose end lies between two quotes inside the 5 minutes is over in the second', async () => {
  // The shop stores London wall clock; in December that is UTC. The rules end one minute after the first quote.
  const end = String(Date.parse(AT) / 1000 + 60)
  const later = new Date(Date.parse(AT) + 120_000).toISOString()
  const w = world({ rows: [ruleRow({ date_to: end })] })
  const first = await price(w)
  assert.ok(first.status === 'complete')
  assert.equal(first.totals.ruleDiscountTotal, '90.00')
  w.clock.at += 120_000
  const second = await price(w, { ...input, pricedAt: later })
  assert.ok(second.status === 'complete')
  assert.equal(second.totals.ruleDiscountTotal, '0.00')
  assert.equal(w.calls.rows, 1)

  // A rule the engine cannot express refuses the quote only until it is over: nothing parsed is remembered.
  const { state } = await modules()
  state.resetShopStateForTests()
  const odd = world({ rows: [ruleRow({ date_to: end, discount_type: 'wdr_set_discount' })] })
  assert.equal((await price(odd)).status, 'incomplete')
  odd.clock.at += 120_000
  assert.equal((await price(odd, { ...input, pricedAt: later })).status, 'complete')
  assert.equal(odd.calls.rows, 1)
})

test('what is remembered cannot be written, and a quote with category rules and a role writes none of it', async () => {
  const w = world({ rows: [ruleRow({ conditions: '{"1":{"type":"user_role","options":{"operator":"in_list","value":["customer"]}}}' })] })
  const customer = { ...input, customer: { kind: 'customer' as const, customerId: 'cust-1' } }
  const first = await price(w, customer)
  assert.ok(first.status === 'complete', inspect(first))
  assert.equal(first.totals.ruleDiscountTotal, '90.00')
  assert.deepEqual(await price(w, customer), first)
  const deps = await freshDeps(w)
  const catalogue = await deps.catalogue()
  assert.ok(catalogue.ok)
  assert.throws(() => catalogue.value.maps.productIdByExternal.set('8', 'p2'), TypeError)
  assert.throws(() => catalogue.value.termsByProductId.get('p1')!.categoryIds.push('c9'), TypeError)
  const roles = await deps.roles(customer.customer)
  assert.throws(() => roles.push('wholesale'), TypeError)
})

test('a customer’s roles are remembered for 5 minutes, each customer’s own; a guest has none to read', async () => {
  const w = world()
  const deps = await freshDeps(w)
  const of = (customerId: string) => deps.roles({ kind: 'customer', customerId })
  await of('a')
  await of('b')
  await of('a')
  assert.deepEqual(await deps.roles({ kind: 'guest' }), [])
  assert.deepEqual(w.calls.roles, ['a', 'b'])
  w.clock.at += 5 * 60_000
  await of('a')
  assert.deepEqual(w.calls.roles, ['a', 'b', 'a'])
})

test('at most 1000 customers’ roles are remembered, the oldest goes first', async () => {
  const w = world()
  const deps = await freshDeps(w)
  const of = (customerId: string) => deps.roles({ kind: 'customer', customerId })
  for (let i = 0; i <= 1000; i++) await of(`c${i}`)
  w.calls.roles.length = 0
  await of('c1')
  await of('c1000')
  assert.deepEqual(w.calls.roles, [])
  await of('c0')
  assert.deepEqual(w.calls.roles, ['c0'])
})

test('coupons and balances are read fresh every time', async () => {
  const deps = await freshDeps(world())
  for (let i = 0; i < 2; i++) {
    await deps.coupons(['SAVE'])
    await deps.balances.balances(['SAVE'], 'GBP')
  }
  assert.deepEqual(port.asked, ['coupons', 'coupons', 'coupons', 'coupons'])
})

test('a paused shipping provider gives shipping_unavailable, never a total without shipping', async () => {
  const w = world()
  w.answers.rates = async () => ({ ok: false, code: 'http_503' })
  const deps = await freshDeps(w)
  for (const postcode of ['A1', 'A2', 'A3']) await deps.shipping.options(shippingRequest({ shipTo: { country: 'GB', postcode } }))
  w.answers.rates = async () => RATE
  const result = await price(w)
  assert.ok(result.status === 'incomplete')
  assert.ok(result.reasons.includes('shipping_unavailable'), inspect(result.reasons))
  assert.equal((result.totals as Record<string, unknown>).grandTotal, undefined)
  assert.ok(result.trace.some((entry) => entry.detail.code === 'provider_paused'), inspect(result.trace))
  assert.equal(w.calls.rates, 3)
  assert.deepEqual(warnings, ['[cart] shipping provider paused: http_503'])
})

test('a basket with the free-shipping option chosen stays complete while shipping is paused', async () => {
  const w = world()
  w.answers.rates = async () => ({ ok: false, code: 'timeout' })
  const deps = await freshDeps(w)
  for (const postcode of ['A1', 'A2', 'A3']) await deps.shipping.options(shippingRequest({ shipTo: { country: 'GB', postcode } }))
  const result = await price(w, { ...input, shippingOptionId: 'free_shipping:1' })
  assert.ok(result.status === 'complete', inspect(result))
  assert.equal(result.totals.shippingNet, '0.00')
  assert.equal(w.calls.rates, 3)
})

test('the shipping key is the request without the instant it was priced at', async () => {
  const w = world()
  w.answers.rates = async () => ({ ok: false, code: 'http_400' })
  const deps = await freshDeps(w)
  await deps.shipping.options(shippingRequest())
  const again = await deps.shipping.options(shippingRequest({ pricedAt: '2026-12-02T00:00:00.000Z' }))
  assert.deepEqual(again, { ok: false, reason: 'error', code: 'http_400' })
  await deps.shipping.options(shippingRequest({ goodsNet: '11.00' }))
  assert.equal(w.calls.rates, 2)
})

test('an answer that cannot be read is held back for 120 seconds but does not pause', async () => {
  const w = world()
  w.answers.rates = async () => ({ ok: true, data: {} })
  w.answers.duty = async () => ({ ok: true, attributes: {}, included: [] })
  const deps = await freshDeps(w)
  for (const postcode of ['A1', 'A1', 'A2', 'A3', 'A4']) {
    assert.deepEqual(await deps.shipping.options(shippingRequest({ shipTo: { country: 'GB', postcode } })), { ok: false, reason: 'error', code: 'calcurates_unreadable' })
  }
  for (const importState of ['AL', 'AL', 'AK', 'AZ', 'AR']) {
    assert.deepEqual(await deps.duty.quote(dutyRequest({ importState })), { ok: false, reason: 'error', code: 'dutify_unreadable' })
  }
  assert.deepEqual([w.calls.rates, w.calls.duty, warnings], [4, 4, []])
})

test('a refusal before anything is sent is answered afresh: the completed address gets its price at once', async () => {
  const w = world()
  const deps = await freshDeps(w)
  for (let i = 0; i < 4; i++) {
    const refused = await deps.shipping.options(shippingRequest({ shipTo: { country: 'GB' } }))
    assert.deepEqual(refused, { ok: false, reason: 'error', code: 'calcurates_no_address' })
  }
  assert.equal((await deps.shipping.options(shippingRequest())).ok, true)
  assert.deepEqual(warnings, [])
})

test('twenty equal duty requests at once make one call', async () => {
  const w = world()
  const quotes = await Promise.all(Array.from({ length: 20 }, () => freshDeps(w)))
  const answers = await Promise.all(quotes.map((deps) => deps.duty.quote(dutyRequest())))
  assert.equal(w.calls.duty, 1)
  assert.ok(answers.every((answer) => answer.ok && answer.value.duty === '12.00'))
})

test('a quote that missed the store while an equal one was under way finds the answer there and sends nothing', async () => {
  const w = world()
  const cache = w.seams.duty!.cache!
  let reads = 0
  let release!: () => void
  const late = new Promise<void>((resolve) => { release = resolve })
  w.seams.duty!.cache = {
    write: cache.write,
    // The second read is the other quote's: it misses, and its answer arrives when the first quote is over.
    read: async (hash, now) => {
      if (++reads !== 2) return cache.read(hash, now)
      await late
      return null
    },
  }
  const [first, second] = [await freshDeps(w), await freshDeps(w)]
  const a = first.duty.quote(dutyRequest())
  const b = second.duty.quote(dutyRequest())
  const paid = await a
  release()
  assert.deepEqual(await b, paid)
  assert.equal(w.calls.duty, 1)
})

test('a paused duty provider gives duty_unavailable, never a total without duty; a stored answer is still given', async () => {
  const w = world()
  const deps = await freshDeps(w)
  const stored = await deps.duty.quote(dutyRequest())
  assert.equal(stored.ok, true)
  w.answers.duty = async () => ({ ok: false, code: 'dutify_network' })
  for (const importState of ['AL', 'AK', 'AZ']) await deps.duty.quote(dutyRequest({ importState }))
  assert.equal(w.calls.duty, 4)
  const result = await price(w, toUs())
  assert.ok(result.status === 'incomplete', inspect(result))
  assert.ok(result.reasons.includes('duty_unavailable'), inspect(result.reasons))
  assert.equal((result.totals as Record<string, unknown>).grandTotal, undefined)
  assert.ok(result.trace.some((entry) => entry.detail.code === 'provider_paused'), inspect(result.trace))
  assert.deepEqual(await (await freshDeps(w)).duty.quote(dutyRequest()), stored)
  assert.equal(w.calls.duty, 4, 'nothing was sent while paused')
})

test('nothing in the providers’ state holds an address, a title or a code', async () => {
  const w = world()
  w.answers.rates = async () => ({ ok: false, code: 'http_500' })
  w.answers.duty = async () => ({ ok: false, code: 'dutify_network' })
  const deps = await freshDeps(w)
  for (const postcode of ['CB9 9ZZ', 'CB9 9ZY', 'CB9 9ZX', 'CB9 9ZW']) {
    await deps.shipping.options(shippingRequest({ shipTo: { country: 'GB', postcode, line1: '1 Hidden Lane', city: 'Secretville' }, vatNumberForRates: 'GB123456789' }))
  }
  await deps.duty.quote(dutyRequest())
  const { state } = await modules()
  const { shipping, duty } = state.shopState()
  const held = JSON.stringify([shipping, duty], (_, value) => (value instanceof Map ? [...value] : value))
  assert.match(held, /http_500/)
  assert.match(held, /dutify_network/)
  assert.match(held, /[0-9a-f]{64}/)
  assert.doesNotMatch(held, /Hidden|Secretville|CB9|GB123456789|Private|SKU-p1/)
})

test('pricing works when both daily budgets are spent: baskets are not held to them', async () => {
  const { calcurates, dutify } = await modules()
  const w = world()
  const taken: string[] = []
  const spent = (name: string) => async () => { taken.push(name); return false }
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 })
  w.seams.shipping!.rates = (body, options) => calcurates.fetchCalcuratesRates(body, options, {
    config: async () => ({ key: 'test', baseUrl: 'https://calcurates.invalid' }), takeCall: spent('shipping'), fetchImpl: answer(RATE.data),
  })
  w.seams.duty!.quote = (payload, options) => dutify.fetchDutifyQuote(payload, options, {
    apiKey: async () => 'test', takeCall: spent('duty'), countLive: async () => ({ count: 1, level: 100 }),
    fetchImpl: answer({ data: { type: 'landed_cost_result', attributes: DUTY_ANSWER.attributes } }),
  })
  const result = await price(w, toUs())
  assert.ok(result.status === 'complete', inspect(result))
  assert.equal(result.totals.shippingNet, '3.95')
  assert.ok(result.fees.some((fee) => fee.net === '12.00'), inspect(result.fees))
  assert.deepEqual(taken, [])
})
