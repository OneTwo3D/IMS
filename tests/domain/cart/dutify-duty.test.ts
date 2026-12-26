import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { fetchDutifyQuote, type DutifyResult } from '../../../lib/connectors/dutify/landed-cost-client'
import { buildDutifyPayload, consignmentKey, dutifyDutyProvider, type DutyCache } from '../../../lib/domain/cart/providers/dutify-duty'
import { runSteps } from '../../../lib/domain/cart/quote/compute-quote'
import { buildDutyRequest } from '../../../lib/domain/cart/quote/steps/duty-fees'
import { applyTaxTreatment } from '../../../lib/domain/cart/quote/steps/tax-treatment'
import type { QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { DutyQuote, DutyRequest } from '../../../lib/domain/cart/providers/types'

/** The duty provider: the payload the shop's duty plugin builds, the answer read strictly, one paid request per consignment and day. */

const DIR = path.join(process.cwd(), 'tests/fixtures/dutify')
const fixture = (name: string) => JSON.parse(readFileSync(path.join(DIR, name), 'utf8'))

const line = (over: Partial<DutyRequest['lines'][number]> = {}): DutyRequest['lines'][number] => ({
  key: 'ref-eu-1', title: '3D printer extruder hotend assembly', unitPrice: '194.19', quantity: 1, hsCode: '848590', hsCountry: null, originCountry: 'ES', weightKg: '0.5', ...over,
})
const request = (over: Partial<DutyRequest> = {}): DutyRequest => ({
  exportCountry: 'GB', importCountry: 'DE', importState: null, currency: 'EUR', shippingNet: '32.80', importType: 'private', transportMode: 'courier',
  preferentialRates: false, lines: [line()], ...over,
})
const us = (over: Partial<DutyRequest> = {}) =>
  request({ importCountry: 'US', importState: 'CA', currency: 'USD', lines: [line({ key: 'ref-us-1', originCountry: 'CN' })], ...over })

const answerOf = (name: string): DutifyResult => {
  const body = fixture(name)
  return { ok: true, attributes: body.data.attributes, included: body.included }
}
const answer = (attributes: Record<string, unknown> = {}, included: unknown[] = []): DutifyResult => ({
  ok: true, included,
  attributes: { currency_code: 'EUR', duty_total: '1.00', sales_tax_total: '2.00', additional_tax_and_charges_total: '0.0', excise_total: '0.0', handling_fee_total: '0.0', ...attributes },
})

function setup(result: DutifyResult = answer()) {
  const rows = new Map<string, { quote: DutyQuote; at: number }>()
  const sent: { payload: unknown; options: unknown }[] = []
  const state = { result, now: new Date('2031-05-01T00:00:00Z') }
  const cache: DutyCache = {
    read: async (hash, now) => {
      const row = rows.get(hash)
      return row && now.getTime() - row.at < 86_400_000 ? row.quote : null
    },
    write: async (hash, quote, now) => { rows.set(hash, { quote, at: now.getTime() }) },
  }
  const deps = { cache, timeoutMs: async () => 8000, now: () => state.now, quote: async (payload: unknown, options: unknown) => { sent.push({ payload, options }); return state.result } }
  const ask = (req: DutyRequest = request(), useDailyBudget = true) => dutifyDutyProvider({ useDailyBudget }, deps).quote(req)
  return { deps, ask, sent, rows, state }
}
const valueOf = async (result: DutifyResult, req: DutyRequest = request()) => {
  const got = await setup(result).ask(req)
  assert.ok(got.ok, JSON.stringify(got))
  return got.value
}
const UNREADABLE = { ok: false, reason: 'error', code: 'dutify_unreadable' }

test('builds the payload wclc builds', () => {
  const cases: [string, DutyRequest][] = [
    ['eu-cif-es-origin.request.json', request()],
    ['us-fob.request.json', us()],
    ['eu-tca-gb-origin.request.json', request({ preferentialRates: true, lines: [line({ key: 'ref-tca-1', originCountry: 'GB', unitPrice: '167.12' })] })],
  ]
  for (const [name, req] of cases) assert.deepEqual(buildDutifyPayload(req), fixture(name), name)
})

test('what is not known is sent as unknown or left out, and nothing personal is sent', () => {
  const req = request({
    shippingNet: '0.00', preferentialRates: true,
    lines: [line({ hsCode: null, hsCountry: 'DE', originCountry: null, weightKg: null, title: '  ' }), line({ key: 'b', hsCountry: 'GB' })],
  })
  const { data } = buildDutifyPayload(req) as { data: Record<string, unknown> & { line_items: Record<string, unknown>[] } }
  assert.ok(!('shipping_cost' in data))
  assert.equal(data.import_state_code, '')
  assert.deepEqual(data.line_items[0], { origin_country_code: null, certificate_of_origin: true, unit_price: 194.19, quantity: 1, product_title: 'Product ref-eu-1', external_id: 'ref-eu-1' })
  assert.equal(data.line_items[1]!.product_classification_hs_country_code, 'GB')
  assert.deepEqual(Object.keys(data).sort(), ['description', 'export_country_code', 'import_country_code', 'import_state_code', 'import_type', 'input_currency_code', 'line_items', 'mode_of_transport'])
})

test('every field of every line is one of the list, and nothing of the customer or the address reaches the body', () => {
  const who = { name: 'Zebedee Quillfeather', line1: '17 Marmalade Passage', city: 'Little Snoring', postcode: 'QX9 7ZZ', company: 'Quillfeather Widgets', vat: 'DE811222333', eori: 'DE1234567890123', code: 'secret-code-77' }
  const address = { country: 'CH', line1: who.line1, line2: who.name, city: who.city, postcode: who.postcode, company: who.company }
  const input: QuoteInput = {
    lines: [{ productId: 'p1', quantity: 2 }, { productId: 'p2', quantity: 1 }], customer: { kind: 'customer', customerId: who.name }, customerType: 'business',
    vatNumber: who.vat, eori: who.eori, shipTo: address, billTo: address, currency: 'GBP', codes: [who.code], shippingOptionId: 'A', pricedAt: '2026-12-01T10:00:00.000Z',
  }
  const product = (productId: string) => ({
    productId, sku: `SKU-${productId}`, name: `Item ${productId}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: '10.00', salePriceBase: null,
    salesPriceTaxInclusive: false, taxCategory: 'STANDARD' as const, parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: ['8477.80'],
    countryOfOrigin: 'CN', weightKg: '0.2', oversellAllowed: false, soldFree: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
  })
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products: [product('p1'), product('p2')], rules: { ok: true, rules: [] }, coupons: [{ index: 0, state: 'not_found' }], taxRates: [],
    fx: { ok: true, rate: '1', surchargePercent: '0', asOf: '2026-12-01T10:00:00.000Z' }, freeShipping: { ok: true, methods: [] },
    shipping: { ok: true, value: [{ id: 'A', label: 'A', courierKey: null, net: '10.00', dutiesIncluded: false, source: 'provider' }] },
    dutyConfig: { ddpCountries: ['CH'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
  }
  const duty = buildDutyRequest(runSteps(input, facts, applyTaxTreatment), input, facts)
  assert.ok(duty, 'a request is made')
  const body = buildDutifyPayload(duty) as { data: Record<string, unknown> & { line_items: Record<string, unknown>[] } }
  const allowed = ['certificate_of_origin', 'external_id', 'measurements', 'origin_country_code', 'product_classification_hs', 'product_classification_hs_country_code', 'product_title', 'quantity', 'unit_price']
  assert.equal(body.data.line_items.length, 2)
  for (const sent of body.data.line_items) for (const key of Object.keys(sent)) assert.ok(allowed.includes(key), key)
  assert.deepEqual(Object.keys(body.data).filter((key) => !['description', 'export_country_code', 'import_country_code', 'import_state_code', 'import_type', 'input_currency_code', 'line_items', 'mode_of_transport', 'shipping_cost'].includes(key)), [])
  const text = JSON.stringify(body)
  for (const [name, value] of Object.entries(who)) assert.ok(!text.includes(value), name)
})

test('two products with a blank title and no HS code are not one consignment', async () => {
  const s = setup()
  await s.ask(request({ lines: [line({ key: 'a', hsCode: null, title: ' ' })] }))
  await s.ask(request({ lines: [line({ key: 'b', hsCode: null, title: '' })] }))
  assert.equal(s.sent.length, 2)
})

test('a stored answer in another currency, or one that priced nothing and holds amounts, is asked again', async () => {
  const good: DutyQuote = { state: 'usable', duty: '1.00', salesTax: '2.00', additional: '0.00', excise: '0.00', handling: '0.00', currency: 'EUR', unionHandling: '0.00' }
  const zero: DutyQuote = { ...good, state: 'none', duty: '0.00', salesTax: '0.00' }
  for (const kept of [{ ...good, currency: 'USD' }, { ...good, state: 'none' as const }, { ...zero, unionHandling: '1.00' }]) {
    const s = setup()
    s.deps.cache = { read: async () => kept, write: async () => {} }
    assert.equal((await s.ask()).ok, true)
    assert.equal(s.sent.length, 1, JSON.stringify(kept))
  }
  for (const kept of [good, zero]) {
    const s = setup()
    s.deps.cache = { read: async () => kept, write: async () => {} }
    assert.deepEqual(await s.ask(), { ok: true, value: kept })
    assert.equal(s.sent.length, 0)
  }
})

test('a cache or a timeout setting that hangs does not hold the quote', async () => {
  const hang = () => new Promise<never>(() => {})
  const soon = <T,>(work: Promise<T>) => Promise.race([work, new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 500).unref())])
  const keep = setInterval(() => {}, 50)
  try {
    for (const part of ['read', 'write', 'timeout'] as const) {
      const s = setup()
      if (part === 'read') s.deps.cache = { ...s.deps.cache, read: hang }
      if (part === 'write') s.deps.cache = { ...s.deps.cache, write: hang }
      if (part === 'timeout') s.deps.timeoutMs = hang
      const result = await soon(dutifyDutyProvider({ useDailyBudget: true }, { ...s.deps, storeLimitMs: 20 }).quote(request()))
      assert.ok(result !== 'held' && result.ok, `${part}: ${JSON.stringify(result)}`)
      assert.equal(s.sent.length, 1, part)
      if (part === 'timeout') assert.equal((s.sent[0]!.options as { timeoutMs: number }).timeoutMs, 8000)
    }
  } finally {
    clearInterval(keep)
  }
})

test('reads the five totals', async () => {
  const eu = await valueOf(answerOf('eu-cif-es-origin.json'))
  assert.deepEqual(eu, { state: 'usable', duty: '3.86', salesTax: '43.86', additional: '0.00', excise: '0.00', handling: '0.00', currency: 'EUR', unionHandling: '0.00' })
  const american = await valueOf(answerOf('us-fob.json'), us())
  assert.deepEqual([american.additional, american.unionHandling, american.currency], ['75.51', '0.00', 'USD'])
  assert.equal((await valueOf(answerOf('eu-uhf-de-two-lines.json'))).unionHandling, '4.00')
  assert.equal((await valueOf(answer({ duty_total: 1.005, currency_code: ' eur ' }))).duty, '1.01')
})

test('a missing total is unusable', async () => {
  for (const total of ['duty_total', 'sales_tax_total', 'additional_tax_and_charges_total', 'excise_total', 'handling_fee_total', 'currency_code']) {
    const result = answer()
    assert.ok(result.ok)
    delete result.attributes[total]
    assert.deepEqual(await setup(result).ask(), UNREADABLE, total)
  }
})

test('a negative total is unusable, and so is one that is no amount or in another currency', async () => {
  for (const bad of ['-1.00', -1, '', ' 1', '1,00', '1e3', 'NaN', Infinity, null, true, ['1']]) {
    assert.deepEqual(await setup(answer({ excise_total: bad })).ask(), UNREADABLE, String(bad))
  }
  for (const currency_code of ['USD', '', 5]) assert.deepEqual(await setup(answer({ currency_code })).ask(), UNREADABLE, String(currency_code))
})

test('all five totals zero is an answer of none', async () => {
  const zero = { duty_total: '0.0', sales_tax_total: '0', additional_tax_and_charges_total: 0, excise_total: '0.00', handling_fee_total: '0.0' }
  assert.deepEqual(await valueOf(answer(zero)), { state: 'none', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', currency: 'EUR', unionHandling: '0.00' })
  const small = await valueOf(answer({ ...zero, duty_total: '0.001' }))
  assert.deepEqual([small.state, small.duty], ['usable', '0.00'])
})

test('the combined total is never read', async () => {
  const plain = await valueOf(answer())
  assert.deepEqual(await valueOf(answer({ combined_duties_total: '999.00', landed_cost_total: 'nonsense' })), plain)
})

test('the Union handling fee is told apart only where the additional charges are fully itemised', async () => {
  const item = (name: unknown, total_value: unknown) => ({ type: 'additional_tax_and_charge', attributes: { name, total_value } })
  const of = async (total: string, included: unknown[]) => (await valueOf(answer({ additional_tax_and_charges_total: total }, included))).unionHandling
  assert.equal(await of('6.00', [item('European Union Handling Fee (UHF)', '4.0'), item('Another charge', '2.00')]), '4.00')
  assert.equal(await of('6.00', [item('union handling fee', 2), item('Customs (uhf)', '2'), item('Other', '2')]), '4.00')
  assert.equal(await of('6.01', [item('UHF handling', '6.00')]), '0.00', 'a penny of rounding is allowed')
  for (const malformed of [item('', '2.00'), item(5, '2.00'), item('X', 'two'), item('X', '-2'), { type: 'additional_tax_and_charge' }]) {
    assert.equal(await of('6.00', [item('(UHF)', '4.00'), malformed]), null, JSON.stringify(malformed))
  }
  assert.equal(await of('6.00', [item('(UHF)', '4.00')]), null, 'an incomplete sum')
  assert.equal(await of('6.00', []), null, 'nothing included')
  assert.equal(await of('6.00', [null, 'x', { type: 'calculation_note' }]), null)
})

test('a failure keeps its code, and its reason where there is one for it', async () => {
  for (const [code, reason] of [['unconfigured', 'unconfigured'], ['timeout', 'timeout'], ['budget_spent', 'error'], ['dutify_http_500', 'error'], ['dutify_auth', 'error']] as const) {
    assert.deepEqual(await setup({ ok: false, code }).ask(), { ok: false, reason, code })
  }
  const thrown = setup()
  thrown.deps.quote = async () => { throw new Error('secret text') }
  assert.deepEqual(await thrown.ask(), { ok: false, reason: 'error', code: 'dutify_network' })
})

test('the same canonical consignment is asked once per day', async () => {
  const s = setup()
  const first = await s.ask()
  const again = await s.ask(request({ lines: [line({ key: 'another-basket', title: 'renamed' })] }))
  assert.deepEqual([s.sent.length, again], [1, first])
  s.state.now = new Date('2031-05-01T23:59:59Z')
  await s.ask()
  assert.equal(s.sent.length, 1)
  s.state.now = new Date('2031-05-02T00:00:00Z')
  await s.ask()
  assert.equal(s.sent.length, 2)
})

test('the order of the lines makes no difference; everything that can change the answer does', async () => {
  const s = setup()
  const a = line({ key: 'a' })
  const b = line({ key: 'b', hsCode: '903180' })
  await s.ask(request({ lines: [a, b] }))
  await s.ask(request({ lines: [b, a] }))
  assert.equal(s.sent.length, 1)
  const variants: Partial<DutyRequest>[] = [
    { exportCountry: 'DE' }, { importCountry: 'FR' }, { importState: 'BY' }, { importType: 'commercial' }, { transportMode: 'postal' }, { preferentialRates: true },
    { shippingNet: '33.00' }, { lines: [{ ...a, quantity: 2 }, b] }, { lines: [{ ...a, unitPrice: '194.1901' }, b] }, { lines: [{ ...a, weightKg: null }, b] },
    { lines: [{ ...a, originCountry: null }, b] }, { lines: [{ ...a, hsCountry: 'GB' }, b] }, { lines: [{ ...a, hsCode: '848599' }, b] }, { lines: [a] },
  ]
  for (const variant of variants) await s.ask(request({ lines: [a, b], ...variant }))
  assert.equal(s.sent.length, 1 + variants.length)
})

test('the currency is part of the key: one instance does not serve another currency what it remembers', async () => {
  const s = setup()
  const provider = dutifyDutyProvider({ useDailyBudget: true }, s.deps)
  assert.equal((await provider.quote(request())).ok, true)
  s.state.result = answer({ currency_code: 'USD' })
  const american = await provider.quote(request({ currency: 'USD' }))
  assert.ok(american.ok && american.value.currency === 'USD', JSON.stringify(american))
  assert.equal(s.sent.length, 2)
})

test('shipping is left out of the key for the United States only, and titles count only without a code', async () => {
  const american = setup(answer({ currency_code: 'USD' }))
  await american.ask(us({ shippingNet: '32.80' }))
  await american.ask(us({ shippingNet: '100.00' }))
  assert.equal(american.sent.length, 1)
  assert.equal((american.sent[0]!.payload as { data: { shipping_cost: number } }).data.shipping_cost, 32.8)
  const german = setup()
  await german.ask(request({ shippingNet: '32.80' }))
  await german.ask(request({ shippingNet: '100.00' }))
  assert.equal(german.sent.length, 2)
  const uncoded = setup()
  await uncoded.ask(request({ lines: [line({ hsCode: null, title: 'A bicycle' })] }))
  await uncoded.ask(request({ lines: [line({ hsCode: null, title: '  a   BICYCLE ' })] }))
  assert.equal(uncoded.sent.length, 1)
  await uncoded.ask(request({ lines: [line({ hsCode: null, title: 'A handbag' })] }))
  assert.equal(uncoded.sent.length, 2)
})

test('within one run the same consignment is sent once, and a failure is not kept', async () => {
  const s = setup({ ok: false, code: 'timeout' })
  s.deps.cache = { read: async () => null, write: async () => {} }
  const provider = dutifyDutyProvider({ useDailyBudget: true }, s.deps)
  await provider.quote(request())
  s.state.result = answer()
  assert.equal((await provider.quote(request())).ok, true)
  assert.equal((await provider.quote(request())).ok, true)
  assert.equal(s.sent.length, 2)
  assert.equal(s.rows.size, 0)
})

test('only an answer is kept for the day, and a cache that fails does not fail the quote', async () => {
  const failed = setup({ ok: false, code: 'dutify_http_500' })
  await failed.ask()
  const unreadable = setup(answer({ duty_total: '-1' }))
  await unreadable.ask()
  assert.equal(failed.rows.size + unreadable.rows.size, 0)
  const broken = setup()
  broken.deps.cache = { read: async () => { throw new Error('no database') }, write: async () => { throw new Error('no database') } }
  assert.equal((await broken.ask()).ok, true)
})

test('a cached answer counts in neither counter', async () => {
  let budgeted = 0
  let live = 0
  let fetched = 0
  const body = JSON.stringify({ data: { type: 'landed_cost_result', attributes: (answer() as { attributes: unknown }).attributes } })
  const s = setup()
  const client = {
    apiKey: async () => 'k',
    takeCall: async () => (budgeted += 1, true),
    countLive: async () => (live += 1, { count: live, level: 100 }),
    fetchImpl: (async () => (fetched += 1, new Response(body, { status: 200 }))) as never,
  }
  s.deps.quote = (payload, options) => fetchDutifyQuote(payload, options as { timeoutMs: number; useDailyBudget: boolean }, client)
  for (const useDailyBudget of [true, true, false]) assert.equal((await s.ask(request(), useDailyBudget)).ok, true)
  assert.deepEqual([budgeted, live, fetched], [1, 0, 1])
})

test('the fixtures hold no address, telephone number, ticket id or key', () => {
  for (const name of readdirSync(DIR)) {
    const text = readFileSync(path.join(DIR, name), 'utf8')
    for (const banned of ['@', '+44', 'o3d-', 'X-API-KEY']) assert.ok(!text.includes(banned), `${name}: ${banned}`)
  }
})

test('the time limit is read before the store, so that no wait lies between a miss and the call', async () => {
  const s = setup()
  const order: string[] = []
  const { cache, timeoutMs, quote } = s.deps
  await dutifyDutyProvider({ useDailyBudget: true }, {
    ...s.deps,
    timeoutMs: async () => { order.push('timeout'); return timeoutMs() },
    cache: { read: async (hash, now) => { order.push('read'); return cache.read(hash, now) }, write: cache.write },
    quote: async (payload, options) => { order.push('quote'); return quote(payload, options) },
  }).quote(request())
  assert.deepEqual(order, ['timeout', 'read', 'quote'])
})

test('the second look takes its own now: an answer stored a moment after this quote began is taken, not paid for again', async () => {
  const s = setup()
  const clock = { at: Date.parse('2031-05-01T00:00:00Z') }
  const rows = new Map<string, { quote: DutyQuote; at: number }>()
  // As the real store, a row from the future of the reader is no answer.
  const cache: DutyCache = {
    read: async (hash, now) => {
      const row = rows.get(hash)
      return row && now.getTime() >= row.at ? row.quote : null
    },
    write: async () => {},
  }
  const paid = await s.ask()
  assert.ok(paid.ok)
  s.sent.length = 0
  const got = await dutifyDutyProvider({ useDailyBudget: false }, {
    ...s.deps,
    cache,
    now: () => new Date((clock.at += 1000)),
    share: async (call, already) => {
      // An equal request of another quote pays and stores its answer between the two looks.
      clock.at += 5000
      rows.set(consignmentKey(request()), { quote: paid.value, at: clock.at })
      return (await already!()) ?? call()
    },
  }).quote(request())
  assert.deepEqual(got, paid)
  assert.deepEqual(s.sent, [], 'not sent again')
})

test('a payload that cannot be built is a refusal before sending: not guarded, not counted', async () => {
  const s = setup()
  let guarded = 0
  const got = await dutifyDutyProvider({ useDailyBudget: false }, {
    ...s.deps,
    share: async (call) => { guarded += 1; return call() },
    // A title that is no text: the key never reads it where there is an HS code, the payload does.
  }).quote(request({ lines: [line({ hsCode: '847989', title: null as unknown as string })] }))
  assert.deepEqual(got, { ok: false, reason: 'error', code: 'dutify_bad_request' })
  assert.deepEqual([guarded, s.sent.length], [0, 0])
})
