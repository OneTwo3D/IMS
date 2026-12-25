import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import type { ShippingRequest } from '@/lib/domain/cart/providers/types'
import { buildCalcuratesBody, CALCURATES_ATTRIBUTES, calcuratesShippingProvider } from '@/lib/domain/cart/providers/calcurates-shipping'

const FIXTURES = join(process.cwd(), 'tests/fixtures/calcurates')
type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- an outside JSON body, read by path
const fixture = (name: string): { request: Json; response: Json } => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'))

type Line = ShippingRequest['lines'][number]
const line = (over: Partial<Line> = {}): Line => ({
  productId: 'p1', sku: 'DEMO-HOTEND', quantity: 2, unitPrice: '5.97', net: '11.94', weightKg: '0.35', categoryIds: ['4101', '4102'],
  lengthCm: '12', widthCm: '8', heightCm: '5', shippingClass: 'medium-items', originCodes: ['3PL'], backorder: false, ...over,
})
const ask = (over: Partial<ShippingRequest> = {}): ShippingRequest => ({
  shipTo: { country: 'DE', state: 'DE-BE', postcode: '00000', city: 'Musterstadt', line1: 'Beispielweg 1', line2: null, company: null },
  currency: 'EUR', customerType: 'private', vatNumberForRates: null, companyName: null, pricedAt: '2026-12-24T10:00:00.000Z', lines: [line()], goodsNet: '11.94', ...over,
})
const bodyOf = (req: ShippingRequest): Json => {
  const built = buildCalcuratesBody(req)
  assert.ok(built.ok, JSON.stringify(built))
  return built.body as Json
}

// --- The body ---

test('builds the body the plugin builds', () => {
  const { request } = fixture('de-eur')
  const lines = [
    line(),
    line({ productId: 'p2', sku: 'DEMO-FRAME', quantity: 1, unitPrice: '24.50', net: '24.50', weightKg: '1.2', categoryIds: ['4103'], lengthCm: '40', widthCm: '30', heightCm: '6', shippingClass: 'large-items', originCodes: ['CBG'] }),
  ]
  // What the plugin sends and the engine does not: it names the product by its shop id (the engine: the position of the line), and of the
  // attributes it sends only what the shop's rules read (CALCURATES_ATTRIBUTES).
  const NOT_SENT = ['date_created', 'date_modified', 'status', 'catalog_visibility', 'price', 'regular_price', 'sale_price', 'date_on_sale_from', 'date_on_sale_to',
    'total_sales', 'managing_stock', 'is_in_stock', 'backorders_allowed', 'low_stock_amount', 'is_sold_individually', 'purchase_note', 'tags']
  const expected = structuredClone(request)
  expected.products = expected.products.map((product: Json, index: number) => ({
    ...product, quoteItemId: index + 1, attributes: Object.fromEntries(Object.entries(product.attributes).filter(([name]) => !NOT_SENT.includes(name))),
  }))
  assert.deepEqual(bodyOf(ask({ lines })), expected)
})

test('sends every attribute named in the attribute map, and the origin codes', () => {
  assert.deepEqual(CALCURATES_ATTRIBUTES.map(([name]) => name), ['sku', 'length', 'width', 'height', 'categories', 'shipping_class', 'is_backorder', 'is_featured', 'virtual', 'downloadable'])
  const [product] = bodyOf(ask({ lines: [line({ originCodes: ['3PL', 'CBG'], backorder: true })] })).products
  assert.deepEqual(product.attributes, { sku: 'DEMO-HOTEND', length: 12, width: 8, height: 5, categories: [4101, 4102], shipping_class: 'medium-items', is_backorder: true, is_featured: false, virtual: false, downloadable: false })
  assert.deepEqual(product.origins, [{ origin: '3PL' }, { origin: 'CBG' }])
})

test('a size that is not known and a missing shipping class are left out; no origin in the shop is null', () => {
  const [product] = bodyOf(ask({ lines: [line({ lengthCm: null, heightCm: null, shippingClass: null, originCodes: [] })] })).products
  assert.deepEqual(Object.keys(product.attributes), ['sku', 'width', 'categories', 'is_backorder', 'is_featured', 'virtual', 'downloadable'])
  assert.equal(product.origins, null)
})

test('price is the net of the line per piece, at most 6 decimals', () => {
  assert.equal(bodyOf(ask()).products[0].price, 5.97)
  assert.equal(bodyOf(ask({ lines: [line({ quantity: 3, net: '10.00' })] })).products[0].price, 3.333333)
  assert.equal(bodyOf(ask({ lines: [line({ quantity: 3, net: '20.00' })] })).products[0].price, 6.666667)
})

test('sends estimate true while city or address line 1 is missing', () => {
  const full = ask().shipTo
  for (const over of [{ city: null }, { city: '  ' }, { line1: null }, { line1: '' }]) assert.equal(bodyOf(ask({ shipTo: { ...full, ...over } })).estimate, true, JSON.stringify(over))
})

test('sends estimate false for a complete address', () => {
  assert.equal(bodyOf(ask()).estimate, false)
  assert.equal(bodyOf(ask({ shipTo: { ...ask().shipTo, state: null } })).estimate, false)
})

test('empty address texts are empty, no person or telephone is named, and the VAT number is null when there is none', () => {
  const { shipTo, promoCode, customerGroup } = bodyOf(ask({ shipTo: { country: 'GB', postcode: 'ZZ1 1ZZ' } }))
  assert.deepEqual(shipTo, { country: 'GB', city: '', contactName: null, companyName: '', contactPhone: '', regionCode: '', regionName: null, postalCode: 'ZZ1 1ZZ', addressLine1: '', addressLine2: '', vatNumber: null })
  assert.equal(promoCode, null)
  assert.equal(customerGroup, 'guest')
  const business = bodyOf(ask({ companyName: 'Example GmbH', vatNumberForRates: 'DE000000000' })).shipTo
  assert.deepEqual([business.companyName, business.vatNumber], ['Example GmbH', 'DE000000000'])
})

// --- The provider ---

type Call = { body: unknown; options: { timeoutMs: number; useDailyBudget: boolean } }
function provider(answers: unknown | ((n: number) => unknown), useDailyBudget = true) {
  const calls: Call[] = []
  const made = calcuratesShippingProvider({ useDailyBudget }, {
    timeoutMs: async () => 4321,
    rates: async (body: unknown, options: Call['options']) => { calls.push({ body, options }); return typeof answers === 'function' ? answers(calls.length) : answers },
  })
  return { calls, options: (req: ShippingRequest = ask()) => made.options(req) }
}
const ok = (data: unknown) => ({ ok: true, data })

test('a request without a country or a postcode is not sent', async () => {
  const p = provider(ok(fixture('gb').response))
  for (const shipTo of [{ country: 'GB' }, { country: 'GB', postcode: '  ' }, { country: '', postcode: 'ZZ1 1ZZ' }]) {
    assert.deepEqual(await p.options(ask({ shipTo })), { ok: false, reason: 'error', code: 'calcurates_no_address' })
  }
  assert.equal(p.calls.length, 0)
})

test('a line without a weight is not sent', async () => {
  const p = provider(ok(fixture('gb').response))
  for (const weightKg of [null, '', '0', '-1', 'heavy']) {
    assert.deepEqual(await p.options(ask({ lines: [line(), line({ productId: 'p2', weightKg })] })), { ok: false, reason: 'error', code: 'calcurates_weight_missing' }, String(weightKg))
  }
  assert.equal(p.calls.length, 0)
})

test('origins that are not known leave the request unsent', async () => {
  const p = provider(ok(fixture('gb').response))
  assert.deepEqual(await p.options(ask({ lines: [line({ originCodes: null })] })), { ok: false, reason: 'error', code: 'product_terms_unknown' })
  assert.equal(p.calls.length, 0)
})

test('maps each rate to an option', async () => {
  const p = provider(ok(fixture('gb').response), false)
  assert.deepEqual(await p.options(), { ok: true, value: [
    { id: 'calcurates:9002_8002', label: 'Example Parcel Next Day', courierKey: 'calcurates:9002_8002', net: '6.40', dutiesIncluded: false, source: 'provider', currency: 'GBP' },
    { id: 'calcurates:9001_8001', label: 'Example Post Tracked 24', courierKey: 'calcurates:9001_8001', net: '7.15', dutiesIncluded: false, source: 'provider', currency: 'GBP' },
  ] })
  assert.deepEqual(p.calls[0]!.options, { timeoutMs: 4321, useDailyBudget: false })
})

// "(VAT & Duty paid)" says how the parcel travels. The shop charges the duty apart from the postage, so `dutiesIncluded: true` would lose it.
test('the additional text is part of the label and of the courier key, and never says that duty is included', async () => {
  const answer = await provider(ok(fixture('de-eur').response)).options()
  assert.deepEqual(answer, { ok: true, value: [
    { id: 'calcurates:9003_8004', label: 'Example Euro Priority(VAT & Duty paid)', courierKey: 'calcurates:9003_8004(VAT & Duty paid)', net: '19.42', dutiesIncluded: false, source: 'provider', currency: 'GBP' },
  ] })
})

const rate = (cost: unknown, currency: unknown = 'GBP') => ({ cost, currency, tax: null })
const flat = (id: number, over: Json = {}) => ({ id, code: 'f', name: `Flat ${id}`, displayName: null, additionalText: null, success: true, priority: null, message: null, rate: rate(5), ...over })
const empty = () => ({ flatRates: [], freeShipping: [], tableRates: [], carriers: [], inStorePickups: [], rateShopping: [], mergedShippingOptions: [], cheapestMergedShippingOptions: [] })
const response = (over: Json = {}) => ok({ origins: [], shippingOptions: { ...empty(), ...over }, metadata: {} })
const values = async (over: Json) => {
  const answer = await provider(response(over)).options()
  assert.ok(answer.ok, JSON.stringify(answer))
  return answer.value
}

test('every group gives ids and names of its own form', async () => {
  const service = (id: number, over: Json = {}) => ({ id, name: `Service ${id}`, displayName: null, additionalText: [], success: true, priority: 1, ...over })
  const carrier = (over: Json = {}) => ({ id: 30, name: 'Carrier', displayName: 'Shown', success: true, priority: null, rates: [{ success: true, rate: rate(9), services: [service(31), service(32, { additionalText: ['a', 'b'] }), service(33, { displayName: 'Service 31' })] }], ...over })
  const options = await values({
    flatRates: [flat(1, { displayName: 'Flat shown' })], freeShipping: [flat(2, { rate: rate(0) })], carriers: [carrier()],
    rateShopping: [{ id: 40, name: 'Shopping', success: true, priority: null, carriers: [carrier({ id: 41, displayName: null, rates: [{ success: true, rate: rate(10), services: [service(42)] }] })] }],
    inStorePickups: [{ id: 50, name: 'Pickup', success: true, priority: null, stores: [flat(51, { name: 'Store', rate: rate(1) })] }],
    mergedShippingOptions: [flat(60, { name: 'Merged', rate: rate(11) })], cheapestMergedShippingOptions: [flat(70, { name: 'Cheapest', rate: rate(12) })],
  })
  assert.deepEqual(Object.fromEntries(options.map((o) => [o.id, o.label])), {
    'calcurates:1': 'Flat shown', 'calcurates:2': 'Flat 2', 'calcurates:30_31_32_33': 'Shown. Service 31, Service 32(a\nb)', 'calcurates:40_41_42': 'Carrier. Service 42',
    'calcurates:50_51': 'Store', 'calcurates:60': 'Merged', 'calcurates:70': 'Cheapest',
  })
})

test('options come in the order of the shop: priority, priority of the item, cost, label; none last', async () => {
  const table = (id: number, priority: number | null, methods: Json[]) => ({ id, name: `T${id}`, success: true, priority, methods })
  const options = await values({
    tableRates: [table(1, null, [flat(11, { rate: rate(1) })]), table(2, 5, [flat(21, { priority: null, rate: rate(1) }), flat(22, { priority: 2, rate: rate(9) }), flat(23, { priority: 2, rate: rate(3), name: 'b' }), flat(24, { priority: 2, rate: rate(3), name: 'a' })]), table(3, 0, [flat(31, { rate: rate(99) })])],
  })
  assert.deepEqual(options.map((o) => o.id.split('_')[1]), ['31', '24', '23', '22', '21', '11'])
})

test('a cost is rounded to 2 decimals half up, and zero is a price', async () => {
  const options = await values({ flatRates: [flat(1, { rate: rate(0) }), flat(2, { rate: rate(1.005) }), flat(3, { rate: rate(3.9499, 'eur') })] })
  assert.deepEqual(options.map((o) => [o.net, (o as { currency?: string }).currency]), [['0.00', 'GBP'], ['1.01', 'GBP'], ['3.95', 'EUR']])
})

test('a rate that did not succeed, at any level, is no option', async () => {
  const options = await values({
    flatRates: [flat(1, { success: false, message: 'Not for you' }), flat(2, { success: false })],
    tableRates: [{ id: 3, name: 'T', success: false, methods: [flat(31)] }],
    carriers: [{ id: 4, name: 'C', success: false, rates: [{ success: true, rate: rate(1), services: [{ id: 41, name: 'S' }] }] }, { id: 5, name: 'C', success: true, rates: [{ success: false, rate: null, services: [] }] }],
    rateShopping: [{ id: 6, name: 'R', success: false, carriers: [{ id: 61, name: 'C', success: true, rates: [{ success: true, rate: rate(1), services: [{ id: 62, name: 'S' }] }] }] }],
    inStorePickups: [{ id: 7, name: 'P', success: false, stores: [flat(71)] }],
    mergedShippingOptions: [flat(8, { success: false })],
  })
  assert.deepEqual(options, [])
})

test('an empty rate list is { ok: true, value: [] }', async () => {
  assert.deepEqual(await provider(response()).options(), { ok: true, value: [] })
})

const UNREADABLE = { ok: false, reason: 'error', code: 'calcurates_unreadable' }

test('a rate with no price or a negative price is dropped and, if none remain, the result is unreadable', async () => {
  const bad = [flat(1, { rate: null }), flat(2, { rate: rate(undefined) }), flat(3, { rate: rate(-0.01) }), flat(4, { rate: rate('5') }), flat(5, { rate: rate(Number.POSITIVE_INFINITY) }), flat(6, { rate: rate(5, '') }), flat(7, { name: '' })]
  for (const one of bad) assert.deepEqual(await provider(response({ flatRates: [one] })).options(), UNREADABLE, JSON.stringify(one))
  assert.deepEqual((await values({ flatRates: [...bad, flat(9)] })).map((o) => o.id), ['calcurates:9'])
})

test('an answer of another shape, or with the same rate twice, is unreadable', async () => {
  const { tableRates, ...withoutTables } = empty()
  assert.deepEqual(tableRates, [])
  const shapes: unknown[] = [null, [], {}, { shippingOptions: null }, { shippingOptions: withoutTables }, { shippingOptions: { ...empty(), flatRates: {} } }, { shippingOptions: { ...empty(), flatRates: [null] } }, { shippingOptions: { ...empty(), tableRates: [{ id: 1, name: 'T', success: true }] } }]
  for (const data of shapes) assert.deepEqual(await provider(ok(data)).options(), UNREADABLE, JSON.stringify(data))
  assert.deepEqual(await provider(response({ flatRates: [flat(1)], freeShipping: [flat(1)] })).options(), UNREADABLE)
  assert.deepEqual(await provider(response({ flatRates: [flat(1, { id: 'x' })] })).options(), UNREADABLE)
})

test('the failures of the client keep their meaning', async () => {
  const cases: [string, string, string][] = [
    ['unconfigured', 'unconfigured', 'unconfigured'], ['timeout', 'timeout', 'timeout'], ['http_500', 'error', 'http_500'], ['unreachable', 'error', 'unreachable'],
    ['unreadable', 'error', 'calcurates_unreadable'], ['budget_spent', 'error', 'budget_spent'],
  ]
  for (const [code, reason, expected] of cases) assert.deepEqual(await provider({ ok: false, code }).options(), { ok: false, reason, code: expected }, code)
})

test('the same request within one run is sent once; a failed one is asked again', async () => {
  const p = provider((n: number) => (n === 1 ? { ok: false, code: 'http_500' } : response({ flatRates: [flat(1)] })))
  assert.equal((await p.options()).ok, false)
  const [a, b] = await Promise.all([p.options(), p.options()])
  assert.equal(p.calls.length, 2)
  assert.deepEqual(a, b)
  assert.ok(a.ok)
  a.value.length = 0 // what a caller does with its answer changes no other
  const again = await p.options()
  assert.ok(again.ok && again.value.length === 1)
  await p.options(ask({ lines: [line({ quantity: 3 })] }))
  assert.equal(p.calls.length, 3)
})

// --- The fixtures ---

test('the fixtures hold nothing of an account or of a person', () => {
  const files = readdirSync(FIXTURES)
  assert.ok(files.length >= 2)
  for (const file of files) {
    const text = readFileSync(join(FIXTURES, file), 'utf8')
    for (const forbidden of ['accountNumber', '@', '+44', 'surcharge', 'baseRate']) assert.ok(!text.includes(forbidden), `${file}: ${forbidden}`)
  }
})

test('a success that is not a boolean, at any level, makes the whole answer unreadable', async () => {
  const carrier = (over: Json) => ({ id: 30, name: 'C', success: true, rates: [{ success: true, rate: rate(1), services: [{ id: 31, name: 'S' }] }], ...over })
  for (const success of [1, 'yes', undefined]) {
    const bad: Json[] = [
      { flatRates: [flat(2, { success })] },
      { freeShipping: [flat(2, { success })] },
      { tableRates: [{ id: 3, name: 'T', success, methods: [flat(31)] }] },
      { tableRates: [{ id: 3, name: 'T', success: true, methods: [flat(31, { success })] }] },
      { inStorePickups: [{ id: 7, name: 'P', success, stores: [flat(71)] }] },
      { inStorePickups: [{ id: 7, name: 'P', success: true, stores: [flat(71, { success })] }] },
      { carriers: [carrier({ success })] },
      { carriers: [carrier({ rates: [{ success, rate: rate(1), services: [{ id: 31, name: 'S' }] }] })] },
      { rateShopping: [{ id: 6, name: 'R', success, carriers: [carrier({})] }] },
      { rateShopping: [{ id: 6, name: 'R', success: true, carriers: [carrier({ success })] }] },
      { mergedShippingOptions: [flat(8, { success })] },
      { cheapestMergedShippingOptions: [flat(9, { success })] },
    ]
    for (const one of bad) {
      const answer = { ...one, flatRates: [...((one.flatRates as Json[] | undefined) ?? []), flat(1)] }
      assert.deepEqual(await provider(response(answer)).options(), UNREADABLE, `${String(success)} ${Object.keys(one).join()}`)
    }
  }
})

for (const absent of [null, undefined]) {
  test(`a successful carrier with rates ${String(absent)} gives no option and loses no other`, async () => {
    assert.deepEqual((await values({ flatRates: [flat(1)], carriers: [{ id: 30, name: 'C', success: true, rates: absent }] })).map((o) => o.id), ['calcurates:1'])
  })
  test(`rate shopping with carriers ${String(absent)} gives no option and loses no other`, async () => {
    assert.deepEqual((await values({ flatRates: [flat(1)], rateShopping: [{ id: 6, name: 'R', success: true, carriers: absent }] })).map((o) => o.id), ['calcurates:1'])
  })
  test(`a rate shopping carrier with rates ${String(absent)} gives no option and loses no other`, async () => {
    const shopping = { id: 6, name: 'R', success: true, carriers: [{ id: 61, name: 'C', success: true, rates: absent }] }
    assert.deepEqual((await values({ flatRates: [flat(1)], rateShopping: [shopping] })).map((o) => o.id), ['calcurates:1'])
  })
}

test('the eight groups, the methods of a table and the stores of a pickup stay strict', async () => {
  for (const over of [{ carriers: null }, { rateShopping: null }, { tableRates: [{ id: 3, name: 'T', success: true, methods: null }] }, { inStorePickups: [{ id: 7, name: 'P', success: true, stores: null }] }]) {
    assert.deepEqual(await provider(response({ flatRates: [flat(1)], ...over })).options(), UNREADABLE, JSON.stringify(over))
  }
})

// --- Left over from the review of the Calcurates prices ---

const table = (rate: unknown, additionalText?: unknown) => ({
  shippingOptions: {
    flatRates: [{ id: 1, name: 'Flat', success: true, rate, ...(additionalText === undefined ? {} : { additionalText }) }],
    freeShipping: [], tableRates: [], carriers: [], inStorePickups: [], rateShopping: [], mergedShippingOptions: [], cheapestMergedShippingOptions: [],
  },
})
const eur = (cost: unknown) => ({ cost, currency: 'EUR' })

test('an additional text given as plain text counts like a list of one; any other type is unreadable', async () => {
  const text = await provider(ok(table(eur(5), 'VAT paid'))).options()
  assert.ok(text.ok)
  assert.deepEqual([text.value[0]!.label, text.value[0]!.courierKey], ['Flat(VAT paid)', 'calcurates:1(VAT paid)'])
  for (const none of [null, undefined]) {
    const result = await provider(ok(table(eur(5), none))).options()
    assert.equal(result.ok && result.value[0]!.label, 'Flat', String(none))
  }
  for (const other of [1, true, { a: 'b' }]) {
    assert.deepEqual(await provider(ok(table(eur(5), other))).options(), { ok: false, reason: 'error', code: 'calcurates_unreadable' }, JSON.stringify(other))
  }
})

test('a cost of more than 9 digits, or a positive one that rounds to nothing, is not a price', async () => {
  for (const cost of [1e9, 1e300, 1e-7, 0.004]) {
    assert.deepEqual(await provider(ok(table(eur(cost)))).options(), { ok: false, reason: 'error', code: 'calcurates_unreadable' }, String(cost))
  }
  for (const [cost, net] of [[999999999, '999999999.00'], [0.005, '0.01'], [0, '0.00']] as const) {
    const result = await provider(ok(table(eur(cost)))).options()
    assert.equal(result.ok && result.value[0]!.net, net, String(cost))
  }
})

test('a basket without lines, or a quantity that is no whole number above 0, is not sent', async () => {
  const p = provider(ok(fixture('gb').response))
  for (const lines of [[], [line({ quantity: 0 })], [line({ quantity: 1.5 })], [line({ quantity: -1 })], [line(), line({ productId: 'p2', quantity: NaN })]]) {
    assert.deepEqual(await p.options(ask({ lines })), { ok: false, reason: 'error', code: 'calcurates_bad_line' }, JSON.stringify(lines.map((l) => l.quantity)))
  }
  assert.equal(p.calls.length, 0)
})

test('the postcode, city and address lines are sent trimmed', () => {
  const { shipTo } = bodyOf(ask({ shipTo: { country: 'DE', postcode: ' 00000 ', city: ' Musterstadt ', line1: ' Beispielweg 1 ', line2: ' Hof ' } }))
  assert.deepEqual([shipTo.postalCode, shipTo.city, shipTo.addressLine1, shipTo.addressLine2], ['00000', 'Musterstadt', 'Beispielweg 1', 'Hof'])
})

// The shapes of the published specification (every required member of each group). They are not real answers.
test('a successful rate of each of the eight groups, as the specification gives it, is one option', async () => {
  const rate = { currency: 'EUR', cost: 5, tax: null }
  const origin = { id: 1, code: 'CBG', name: 'Origin', isDefault: true }
  const flat = (id: number) => ({ id, code: `flat_${id}`, name: `Flat ${id}`, success: true, rate })
  const free = { id: 2, code: 'free_2', name: 'Free', success: true, rate: { currency: 'EUR', cost: 0 } }
  const tableRate = { id: 3, name: 'Table', success: true, methods: [{ id: 30, code: 'method_30', name: 'Method', success: true, rate }] }
  const service = (id: number) => ({ id, code: `s_${id}`, serviceCode: 'GROUND', name: `Service ${id}`, origin, success: true, products: [] })
  const carrier = (id: number) => ({ id, providerCode: 'dhl', carrierCode: 'dhl', accountNumber: 'ACCOUNT', name: `Carrier ${id}`, success: true, rates: [{ services: [service(id * 10)], success: true, rate }] })
  const pickup = { id: 5, name: 'Pickup', success: true, stores: [{ id: 50, code: 'store_50', name: 'Store', success: true, origin, rate }] }
  const merged = (id: number) => ({ id, name: `Merged ${id}`, success: true, flatRates: [], freeShipping: [], tableRates: [], carriers: [], inStorePickups: [], rateShopping: [], rate })
  const data = {
    shippingOptions: {
      flatRates: [flat(1)], freeShipping: [free], tableRates: [tableRate], carriers: [carrier(4)], inStorePickups: [pickup],
      rateShopping: [{ id: 6, name: 'Shopping', success: true, carriers: [carrier(7)] }], mergedShippingOptions: [merged(8)], cheapestMergedShippingOptions: [merged(9)],
    },
  }
  const result = await provider(ok(data)).options()
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(result.value.map((o) => o.id).sort(), ['calcurates:1', 'calcurates:2', 'calcurates:3_30', 'calcurates:4_40', 'calcurates:5_50', 'calcurates:6_7_70', 'calcurates:8', 'calcurates:9'])
})

test('a settings read of the time limit that never settles does not hold the quote up: the default applies', { timeout: 10_000 }, async () => {
  const seen: number[] = []
  const provider = calcuratesShippingProvider({ useDailyBudget: false }, {
    timeoutMs: () => new Promise<number>(() => {}),
    storeLimitMs: 20,
    rates: async (_body, options) => { seen.push(options.timeoutMs); return { ok: false, code: 'timeout' } },
  })
  assert.deepEqual(await provider.options(ask()), { ok: false, reason: 'timeout', code: 'timeout' })
  assert.deepEqual(seen, [10_000])
})
