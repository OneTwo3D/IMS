/**
 * The Qoblex API snapshot: a READ-ONLY client (GET only, paginated, paced, bounded retries, no key in any message), the rendering of API records into the native
 * export files the first load reads, the `first-load:qoblex-snapshot` command, and the PARITY of the API path with the CSV path over equivalent synthetic data.
 * Every record here is invented; nothing is read from a real Qoblex account and no request leaves the process (the transport is injected).
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { runCli } from '../../lib/first-load/cli.ts'
import {
  DEFAULT_MAX_ATTEMPTS, QOBLEX_KEY_HEADER, QoblexApiError, QoblexInconsistentError, QoblexReadOnlyError, assertReadOnlyMethod, createQoblexClient, defaultTransport, normaliseBaseUrl,
  type QoblexTransport,
} from '../../lib/first-load/qoblex-api/client.ts'
import { MANIFEST_FILE, NATIVE_FILE_NAMES, assertVariantsComplete, assertOpenOrdersHaveLines, crossChecks, changedDuringPull, PROVENANCE_FILE, QOBLEX_SNAPSHOT_EXIT_CODE_TABLE, QOBLEX_SNAPSHOT_EXIT_CODES, runQoblexSnapshotCli } from '../../lib/first-load/qoblex-api/cli.ts'
import { QOBLEX_API_INCOMING_STOCK_MAP, QOBLEX_BUNDLES_MAP, QOBLEX_CONTACTS_MAP, QOBLEX_INCOMING_STOCK_MAP, QOBLEX_STOCK_ON_HAND_MAP } from '../../lib/first-load/qoblex-api/native-maps.ts'
import {
  businessTypeText, buildContacts, buildIncomingStock, buildStockOnHand, costText, decimalText, weightText, exportDateText, costCell, incomingRefusals, lineStillOpen, incomingStatusText, productStateText, renderNative, type QoblexPull,
} from '../../lib/first-load/qoblex-api/native.ts'
import { parseCsvStrict } from '../../lib/first-load/csv.ts'

const HERE = path.dirname(new URL(import.meta.url).pathname)
const NATIVE = path.join(HERE, 'fixtures', 'qoblex-native')
const FIXTURE = path.join(HERE, 'fixtures', 'qoblex-api', 'pull.json')
const SECRET = 'synthetic-key-value-1234567890'
const scratch = mkdtempSync(path.join(tmpdir(), 'first-load-qoblex-api-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let counter = 0
const fresh = (label: string) => path.join(scratch, `${label}-${++counter}`)
const loadPull = (): QoblexPull => JSON.parse(readFileSync(FIXTURE, 'utf8'))
const noSleep = async () => {}

// ---------------------------------------------------------------------------------------------------------------------
// A fake Qoblex: serves the fixture as endpoint-shaped JSON, in pages of two, and logs every request it is sent.
// ---------------------------------------------------------------------------------------------------------------------

interface Seen { method: string; path: string; query: URLSearchParams; headers: Record<string, string> }

function fakeQoblex(pull: QoblexPull, options: { pageSize?: number; afterFirstPage?: (path: string) => void; hideVariantId?: number; deletedVariants?: number } = {}): { transport: QoblexTransport; seen: Seen[] } {
  const pageSize = options.pageSize ?? 2
  const seen: Seen[] = []
  const served = new Set<string>()
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const byId = <T extends { id: number }>(all: T[], query: URLSearchParams): T[] => (query.get('sort_by') === 'id' ? [...all].sort((x, y) => x.id - y.id) : [...all])
  const paged = (pathName: string, all: Array<{ id: number }>, field: string, query: URLSearchParams) => {
    const page = Number(query.get('page') ?? '0')
    const rows = byId(all, query)
    const body = json({ [field]: rows.slice(page * pageSize, page * pageSize + pageSize), count: rows.length })
    if (!served.has(pathName)) { served.add(pathName); options.afterFirstPage?.(pathName) }
    return body
  }
  const transport: QoblexTransport = async (url, init) => {
    const parsed = new URL(url)
    seen.push({ method: init.method, path: parsed.pathname, query: parsed.searchParams, headers: init.headers })
    if (init.headers[QOBLEX_KEY_HEADER] !== SECRET) return json({ title: 'Unauthorized' }, 401)
    const q = parsed.searchParams
    switch (parsed.pathname) {
      case '/v1/account/locations': return json(pull.locations)
      case '/v1/account/units_of_measure': return json({ enable_unit_measurements: true, units: pull.units ?? [] })
      case '/v1/tax_classes': return json(pull.taxClasses)
      case '/v1/products': return paged(parsed.pathname, [...pull.products].sort((x, y) => x.id - y.id), 'products', new URLSearchParams([...q].filter(([k]) => k !== 'sort_by')))
      case '/v1/products/overview': {
        const offset = Number(q.get('offset') ?? '0')
        const counts = new Map<number, number>()
        for (const v of pull.variants) counts.set(v.product_id!, (counts.get(v.product_id!) ?? 0) + 1)
        const rows = byId(pull.products, q).map((p) => ({ id: p.id, variants_count: counts.get(p.id) ?? 0 }))
        return json({ data: rows.slice(offset, offset + pageSize), limit: pageSize, offset, total_count: rows.length })
      }
      case '/v1/variants': {
        const filters = q.get('filters')
        if (filters === 'is_deleted==true') return json({ variants: [], count: options.deletedVariants ?? 3 })
        if (filters !== 'is_deleted==false') return json({ title: 'the unfiltered count includes deleted variants' }, 400)
        const expand = (q.get('expand') ?? '').split(',')
        // the real API returns locations and components only when they are asked for
        const rows = pull.variants.filter((v) => v.id !== options.hideVariantId).map((v) => ({ ...v, locations: expand.includes('locations') ? v.locations : [], components: expand.includes('components') ? v.components : [] }))
        return paged(parsed.pathname, rows, 'variants', q)
      }
      case '/v1/purchase_orders': {
        // as the real API: the supplier only when asked for with expand=supplier; line items come with the order
        const withSupplier = (q.get('expand') ?? '').split(',').includes('supplier')
        return paged(parsed.pathname, pull.purchaseOrders.map((o) => (withSupplier ? o : { ...o, supplier: undefined })) as Array<{ id: number }>, 'lines', q)
      }
      case '/v1/suppliers': return paged(parsed.pathname, pull.suppliers.map(({ id, name, is_deleted, currency }) => ({ id, name, is_deleted, currency })), 'lines', q)
      default: {
        const match = /^\/v1\/suppliers\/(\d+)$/.exec(parsed.pathname)
        const supplier = match ? pull.suppliers.find((s) => String(s.id) === match[1]) : undefined
        return supplier ? json(supplier) : json({ title: 'Not found' }, 404)
      }
    }
  }
  return { transport, seen }
}

// ---------------------------------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------------------------------

test('the read-only guard refuses every method but GET, and nothing is sent', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'get']) assert.throws(() => assertReadOnlyMethod(method), QoblexReadOnlyError, method)
  assert.doesNotThrow(() => assertReadOnlyMethod('GET'))
  // The default transport judges the method of every hop itself, before any DNS lookup or connection: a POST never leaves.
  await assert.rejects(() => defaultTransport('https://api.qoblex.com/v1/products', { method: 'POST', headers: {} }), /read-only/)
})

test('the client exposes no way to send anything but a GET', () => {
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport: async () => new Response('{}'), sleep: noSleep })
  assert.deepEqual(Object.keys(client).sort(), ['get', 'getOffsetPaged', 'getPaged', 'requestCount'])
})

test('every request is a GET carrying the key in the qoblex-x-api-key header and nowhere else', async () => {
  const { transport, seen } = fakeQoblex(loadPull())
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport, sleep: noSleep, minIntervalMs: 0 })
  await client.get('/v1/account/locations')
  await client.getPaged('/v1/variants', 'variants', { expand: 'locations,components', filters: 'is_deleted==false' })
  assert.ok(seen.length >= 2)
  const variants = seen.filter((s) => s.path === '/v1/variants')
  assert.ok(variants.every((s) => s.query.get('expand') === 'locations,components'), 'variants are always asked with their locations and components, or the stock would be blank')
  assert.ok(variants.every((s) => s.query.get('sort_by') === 'id'), 'every paged list is sorted by id')
  await createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport, sleep: noSleep, minIntervalMs: 0 }).getPaged('/v1/products', 'products', {}, { sortBy: null })
  assert.ok(seen.filter((s) => s.path === '/v1/products').every((s) => !s.query.has('sort_by')), 'the product list is read in its default (id) order: sort_by=id is not honoured there')
  for (const request of seen) {
    assert.equal(request.method, 'GET')
    assert.equal(request.headers[QOBLEX_KEY_HEADER], SECRET)
    assert.ok(!request.path.includes(SECRET) && !request.query.toString().includes(SECRET), 'the key is never in the URL')
  }
})

test('a path outside /v1 is refused before any request', async () => {
  let called = false
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport: async () => { called = true; return new Response('{}') }, sleep: noSleep })
  await assert.rejects(() => client.get('/openapi/v1/openapi.json'), QoblexApiError)
  assert.equal(called, false)
})

test('the base URL must be a plain https origin', () => {
  assert.equal(normaliseBaseUrl('https://api.qoblex.com/'), 'https://api.qoblex.com')
  assert.throws(() => normaliseBaseUrl('http://api.qoblex.com'), /https/)
  assert.throws(() => normaliseBaseUrl('https://user:pass@api.qoblex.com'), /plain origin/)
  assert.throws(() => normaliseBaseUrl('not a url'), /valid URL/)
})

test('pagination is zero-based, stops on the list\'s count, and reports pages and records', async () => {
  const pull = loadPull()
  const { transport, seen } = fakeQoblex(pull)
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport, sleep: noSleep, minIntervalMs: 0 })
  const result = await client.getPaged<{ id: number }>('/v1/variants', 'variants', { filters: 'is_deleted==false' })
  assert.equal(result.records.length, pull.variants.length)
  assert.equal(result.count, pull.variants.length)
  assert.equal(result.pages, Math.ceil(pull.variants.length / 2))
  assert.deepEqual(seen.map((s) => s.query.get('page')), Array.from({ length: result.pages }, (_, i) => String(i)))
  assert.deepEqual(result.records.map((r) => r.id), pull.variants.map((v) => v.id))
})

test('a walk is refused unless it is complete and consistent: short, count moving, out of order, repeated, over, or a record without an id', async () => {
  const serve = (pages: unknown[][], counts: number | number[]): QoblexTransport => async (url) => {
    const page = Number(new URL(url).searchParams.get('page'))
    const count = Array.isArray(counts) ? counts[Math.min(page, counts.length - 1)] : counts
    return new Response(JSON.stringify({ variants: pages[page] ?? [], count }))
  }
  const options = { baseUrl: 'https://api.qoblex.com', apiKey: SECRET, sleep: noSleep, minIntervalMs: 0 }
  const walk = (transport: QoblexTransport) => createQoblexClient({ ...options, transport }).getPaged('/v1/variants', 'variants')
  // short: refused (a record was missed)
  await assert.rejects(() => walk(serve([[{ id: 1 }, { id: 2 }]], 5)), /a record was missed/)
  assert.equal((await walk(serve([[{ id: 1 }, { id: 2 }], [{ id: 3 }]], 3))).records.length, 3)
  // a record deleted mid-walk moves the count: refused, even for the list that may end short
  await assert.rejects(() => walk(serve([[{ id: 1 }, { id: 2 }], [{ id: 4 }]], [4, 3])), /count moved/)
  await assert.rejects(() => walk(serve([[{ id: 1 }, { id: 2 }, { id: 3 }]], 2)), QoblexInconsistentError)
  await assert.rejects(() => walk(serve([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]], 4)), /read twice/)
  await assert.rejects(() => walk(serve([[{ id: 3 }, { id: 2 }]], 2)), /not in id order/)
  await assert.rejects(() => walk(serve([[{ id: 1 }, { name: 'no id' }]], 2)), /no numeric id/)
  await assert.rejects(() => createQoblexClient({ ...options, transport: async () => new Response(JSON.stringify({ variants: [] })) }).getPaged('/v1/variants', 'variants'), /no "count"/)
})

test('the variant list is proved complete per product against the product overview', () => {
  const products = [{ id: 1 }, { id: 2 }]
  const variants = [{ id: 10, product_id: 1 }, { id: 11, product_id: 1 }, { id: 12, product_id: 2 }]
  const overview = [{ id: 1, variants_count: 2 }, { id: 2, variants_count: 1 }]
  assert.doesNotThrow(() => assertVariantsComplete(products, variants, overview))
  assert.throws(() => assertVariantsComplete(products, variants.slice(0, 2), overview), /different number of variants/, 'a variant missing from the list')
  assert.throws(() => assertVariantsComplete(products, variants, [overview[0], { id: 2, variants_count: 2 }]), /different number of variants/)
  assert.throws(() => assertVariantsComplete(products, [...variants, { id: 13, product_id: 99 }], overview), /belong to no listed product/)
  assert.throws(() => assertVariantsComplete(products, variants, [overview[0]]), /different products/)
})

test('a refused redirect is final and not retried', async () => {
  let calls = 0
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, sleep: noSleep, transport: async () => { calls++; throw new QoblexApiError('redirect refused', null, '/v1/products') } })
  await assert.rejects(() => client.get('/v1/products'), QoblexApiError)
  assert.equal(calls, 1)
})

test('the key is trimmed before it is sent', async () => {
  const { transport, seen } = fakeQoblex(loadPull())
  await createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: `  ${SECRET}\n`, transport, sleep: noSleep, minIntervalMs: 0 }).get('/v1/account/locations')
  assert.equal(seen[0].headers[QOBLEX_KEY_HEADER], SECRET)
})

test('requests are spaced by the minimum interval', async () => {
  let clock = 1_000_000
  const sleeps: number[] = []
  const client = createQoblexClient({
    baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 2100, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms },
    transport: async () => new Response('[]'),
  })
  await client.get('/v1/account/locations')
  await client.get('/v1/tax_classes')
  await client.get('/v1/tax_classes')
  assert.deepEqual(sleeps, [2100, 2100])
})

test('a 429 waits the Retry-After it names (capped) and tries again; a 5xx is retried with a doubling delay', async () => {
  const sleeps: number[] = []
  const queue = [429, 503, 502, 200]
  const client = createQoblexClient({
    baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, sleep: async (ms) => { sleeps.push(ms) },
    transport: async () => {
      const status = queue.shift()!
      return status === 200 ? new Response('[]') : new Response('{}', { status, headers: status === 429 ? { 'retry-after': '7' } : {} })
    },
  })
  assert.deepEqual(await client.get('/v1/account/locations'), [])
  assert.deepEqual(sleeps, [7500, 2000, 4000])
  assert.equal(client.requestCount(), 4)
  const capped: number[] = []
  const slow = createQoblexClient({
    baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, maxRetryAfterSeconds: 120, sleep: async (ms) => { capped.push(ms) },
    transport: (() => { const s = [429, 200]; return async () => (s.shift() === 429 ? new Response('{}', { status: 429, headers: { 'retry-after': '99999' } }) : new Response('[]')) })(),
  })
  await slow.get('/v1/account/locations')
  assert.deepEqual(capped, [120_500])
})

test('a refusal (401, 404, 400) is not retried; retries are bounded; the key is in no message', async () => {
  for (const status of [400, 401, 403, 404]) {
    let calls = 0
    const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, sleep: noSleep, transport: async () => { calls++; return new Response(`{"echo":"${SECRET}"}`, { status }) } })
    await assert.rejects(() => client.get('/v1/products'), (error: Error) => {
      assert.ok(error instanceof QoblexApiError)
      assert.equal((error as QoblexApiError).status, status)
      assert.ok(!error.message.includes(SECRET) && !String(error.stack).includes(SECRET), 'neither the key nor a response body is echoed')
      return true
    })
    assert.equal(calls, 1, `HTTP ${status} is final`)
  }
  let calls = 0
  const down = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, sleep: noSleep, transport: async () => { calls++; return new Response('{}', { status: 500 }) } })
  await assert.rejects(() => down.get('/v1/products'), /failed after 6 attempts/)
  assert.equal(calls, DEFAULT_MAX_ATTEMPTS)
  let networkCalls = 0
  const broken = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, minIntervalMs: 0, sleep: noSleep, transport: async () => { networkCalls++; throw new Error(`connect failed with ${SECRET}`) } })
  await assert.rejects(() => broken.get('/v1/products'), (error: Error) => { assert.ok(!error.message.includes(SECRET)); return true })
  assert.equal(networkCalls, DEFAULT_MAX_ATTEMPTS)
})

// ---------------------------------------------------------------------------------------------------------------------
// Cell rendering
// ---------------------------------------------------------------------------------------------------------------------

test('numbers render as the export prints them: no binary noise, cost at 4 decimal places, no exponent', () => {
  assert.equal(decimalText(54.89999999999999), '54.9')
  assert.equal(decimalText(0.30000000000000004), '0.3')
  assert.equal(decimalText(15), '15')
  assert.equal(decimalText(0.0000001), '0.0000001')
  assert.equal(decimalText(null), '')
  assert.equal(decimalText(Number.NaN), '')
  assert.equal(costText(19.231633037668427), '19.2316')
  assert.equal(costText(1.5), '1.5')
  assert.equal(costText(0), '0')
  assert.equal(costText(0.00004), '0')
  assert.equal(costText(null), '')
  assert.equal(costText(2.00005), '2.0001')
  assert.equal(weightText(0.28464), '0.2846', 'kilograms to 4 decimal places: a gram is not lost')
  assert.equal(weightText(0.30000000000000004), '0.3')
  assert.equal(weightText(2), '2')
  assert.equal(weightText(null), '')
  assert.equal(weightText(284.64, 'g'), '0.2846')
  assert.equal(weightText(1, 'lb'), '0.4536')
  assert.equal(weightText(10, 'oz'), '0.2835')
  assert.equal(weightText(5, 'stone'), '5 stone', 'an unknown unit is passed through as text the map refuses')
  assert.equal(weightText(5, null), '5 (no unit)')
  assert.equal(weightText(0, 'stone'), '0')
})

test('dates are the calendar date in the account zone (Europe/London), in the export\'s `ddd, MMM D YYYY`', () => {
  assert.equal(exportDateText('2026-10-07T23:00:00Z'), 'Thu, Oct 8 2026')
  assert.equal(exportDateText('2026-12-16T00:00:00Z'), 'Wed, Dec 16 2026')
  assert.equal(exportDateText('2026-07-09T23:00:00Z'), 'Fri, Jul 10 2026')
  assert.equal(exportDateText('2026-09-24T13:00:00.123Z'), 'Thu, Sep 24 2026')
  assert.equal(exportDateText(null), '')
  assert.equal(exportDateText('soon'), 'soon', 'a value that is not a date is passed through for the map to refuse')
})

test('product state and purchase order status are the export\'s closed-list values, and anything else is passed through to be refused', () => {
  assert.equal(productStateText({ id: 1, status: 'active', is_archived: false }), 'Active')
  assert.equal(productStateText({ id: 1, status: 'active', is_archived: true }), 'Archived')
  assert.equal(productStateText({ id: 1, status: 'archived', is_archived: true }), 'Archived')
  assert.equal(productStateText({ id: 1, status: 'draft', is_archived: false }), 'Draft')
  assert.equal(productStateText(undefined), 'Unknown')
  assert.equal(incomingStatusText({ id: 1, status: 'Open', receiving_status: 'Pending' }), 'Approved')
  assert.equal(incomingStatusText({ id: 1, status: 'Open', receiving_status: 'PartiallyReceived' }), 'PartiallyReceived')
  assert.equal(incomingStatusText({ id: 1, status: 'Open', receiving_status: 'FullyReceived' }), 'PartiallyReceived', 'a line is open or not by its quantities; the reader sets aside a fully received one')
  assert.equal(incomingStatusText({ id: 1, status: 'Open', receiving_status: 'Weird' }), 'Open/Weird')
  assert.equal(businessTypeText('Wholesale'), 'Wholesale')
  assert.equal(businessTypeText('Retailer'), 'Retail')
  assert.equal(businessTypeText(null), '')
})

// ---------------------------------------------------------------------------------------------------------------------
// The native files
// ---------------------------------------------------------------------------------------------------------------------

test('the stock, bundles and contacts maps the snapshot writes are byte for byte the maps the CSV path is tested with', () => {
  const same = (text: string, name: string) => assert.equal(text, readFileSync(path.join(NATIVE, 'maps', name), 'utf8'), name)
  same(QOBLEX_STOCK_ON_HAND_MAP, 'qoblex-stock-on-hand.map.json')
  same(QOBLEX_BUNDLES_MAP, 'qoblex-bundles.map.json')
  same(QOBLEX_CONTACTS_MAP, 'qoblex-contacts.map.json')
})

test('the incoming-stock map the snapshot writes is the hand-export map plus the `Ship To` column (the destination, instead of the MIL1 constant), the three order cost columns and the two pack columns', () => {
  type Dataset = { expectedHeaders: string[]; columns: Record<string, string>; constants?: Record<string, string>; valueMaps: Record<string, Record<string, string>> }
  const dataset = (text: string) => (JSON.parse(text) as { datasets: Record<string, Dataset> }).datasets['purchase-order-lines']
  const hand = dataset(QOBLEX_INCOMING_STOCK_MAP)
  const api = dataset(QOBLEX_API_INCOMING_STOCK_MAP)
  assert.deepEqual(api.expectedHeaders, [...hand.expectedHeaders, 'Ship To', 'Order Cost', 'Order Cost Description', 'Order Cost Kind', 'Purchase Unit', 'Pieces per Unit'])
  assert.equal(api.columns.destinationWarehouseCode, 'Ship To')
  assert.deepEqual(api.valueMaps.destinationWarehouseCode, { '1 MIL1': 'MIL1', '3 Restock': 'RES', '': '' })
  assert.equal(api.constants, undefined)
  assert.deepEqual(hand.constants, { destinationWarehouseCode: 'MIL1' })
  const apiColumns = { ...api.columns }
  delete apiColumns.destinationWarehouseCode
  assert.deepEqual([apiColumns.orderCostForeign, apiColumns.orderCostDescription, apiColumns.orderCostKind], ['Order Cost', 'Order Cost Description', 'Order Cost Kind'])
  for (const column of ['orderCostForeign', 'orderCostDescription', 'orderCostKind', 'purchaseUnit', 'purchaseUnitFactor']) delete apiColumns[column]
  assert.deepEqual(apiColumns, hand.columns)
  const apiValueMaps = { ...api.valueMaps }
  delete apiValueMaps.destinationWarehouseCode
  assert.deepEqual(apiValueMaps, hand.valueMaps)
  assert.equal(readFileSync(path.join(NATIVE, 'maps', 'qoblex-incoming-stock.map.json'), 'utf8'), QOBLEX_INCOMING_STOCK_MAP)
})

test('incoming stock: an order with nothing outstanding is set aside by the reader whatever its location (blank Ship To is not UNMAPPED_VALUE); an outstanding order with no or an unknown location is refused; a Restock order with nothing outstanding is set aside', async () => {
  const receiveAll = (o: QoblexPull['purchaseOrders'][number]) => { for (const l of o.line_items ?? []) l.received_quantity = l.quantity }
  // (a) fully received, received into Cambridge (neither MIL1 nor Restock): the cell is blank and the lines are FULLY_RECEIVED, not refused
  const a = loadPull()
  receiveAll(a.purchaseOrders[0])
  a.purchaseOrders[0].shipping_location_id = 19195
  const rowsA = parseCsvStrict(buildIncomingStock(a).text.slice(1)).rows
  assert.deepEqual(rowsA.filter((r) => r.cells[5] === 'PO900').map((r) => [r.cells[6], r.cells[13]]), [['Approved', ''], ['Approved', '']])
  const dirA = fresh('fully-received-cambridge')
  assert.equal((await snapshotCli(['--out', dirA, ...imsArgs()], a)).code, 0)
  const outA = (await prepare(path.join(dirA, MANIFEST_FILE), ['--dry-run'])).stdout
  assert.ok(outA.includes('| purchase-order-lines | EXCLUDED | FULLY_RECEIVED'), outA)
  assert.ok(!outA.includes('| purchase-order-lines | REJECTED | UNMAPPED_VALUE'), outA)
  // (b) outstanding, but no receiving location or one that is not listed: refused by status (and the cell is blank)
  for (const shipTo of [null, 99999]) {
    const b = loadPull()
    b.purchaseOrders[0].shipping_location_id = shipTo as number
    const rowsB = parseCsvStrict(buildIncomingStock(b).text.slice(1)).rows.filter((r) => r.cells[5] === 'PO900')
    assert.deepEqual(rowsB.map((r) => [r.cells[6], r.cells[13]]), [['Open/Refused:ShipToNotMilOrRestock', ''], ['Open/Refused:ShipToNotMilOrRestock', '']], String(shipTo))
    const dirB = fresh('no-location')
    assert.equal((await snapshotCli(['--out', dirB, ...imsArgs()], b)).code, 0)
    const outB = (await prepare(path.join(dirB, MANIFEST_FILE), ['--dry-run'])).stdout
    assert.ok(outB.includes('| purchase-order-lines | REJECTED |'), outB)
  }
  // (c) received into Restock with nothing outstanding: the cell is the Restock name and the lines are set aside, not refused
  const c = loadPull()
  receiveAll(c.purchaseOrders[0])
  c.purchaseOrders[0].shipping_location_id = 20273
  const rowsC = parseCsvStrict(buildIncomingStock(c).text.slice(1)).rows.filter((r) => r.cells[5] === 'PO900')
  assert.deepEqual(rowsC.map((r) => [r.cells[6], r.cells[13]]), [['Approved', '3 Restock'], ['Approved', '3 Restock']])
  const dirC = fresh('fully-received-restock')
  assert.equal((await snapshotCli(['--out', dirC, ...imsArgs()], c)).code, 0)
  const outC = (await prepare(path.join(dirC, MANIFEST_FILE), ['--dry-run'])).stdout
  assert.ok(outC.includes('| purchase-order-lines | EXCLUDED | FULLY_RECEIVED'), outC)
  assert.ok(!outC.includes('| purchase-order-lines | REJECTED | UNMAPPED_VALUE'), outC)
})

test('the stock report carries the pinned header, the label row, one block per warehouse location, and the variant\'s total', () => {
  const file = buildStockOnHand(loadPull())
  assert.ok(file.text.startsWith('﻿'))
  const parsed = parseCsvStrict(file.text.slice(1))
  const map = JSON.parse(QOBLEX_STOCK_ON_HAND_MAP) as { datasets: { products: { expectedHeaders: string[] } } }
  assert.deepEqual(parsed.rows[0].cells, map.datasets.products.expectedHeaders, 'the second row is exactly the header the map pins')
  const labels = parsed.header!.filter((cell) => cell !== '')
  assert.deepEqual(labels, ['1 MIL1', '2 Cambridge Warehouse', '3 Restock', '4 Quarantaine Cambridge', '5 RXT2'], 'the labels are the account\'s location names (the reader trims them, as it does the export\'s)')
  assert.equal(file.rows, loadPull().variants.length - 1, 'every variant but the bundle')
  assert.deepEqual(file.excluded, { bundleVariant: 1 })
  assert.ok(!file.text.includes('SYN-4001'), 'a kit is not in the stock report')
})

test('a warehouse the variant has no record in is a blank cell, a billing location is not a block, and the total stays the variant\'s own quantity', () => {
  const pull = loadPull()
  const first = pull.variants[0]
  first.locations = first.locations!.filter((l) => l.location_id !== 24481)
  const file = buildStockOnHand(pull)
  const parsed = parseCsvStrict(file.text.slice(1))
  const header = parsed.rows[0].cells
  const row = parsed.rows[1].cells
  const blockStarts = parsed.header!.map((cell, index) => (cell === '' ? -1 : index)).filter((i) => i >= 0)
  assert.equal(blockStarts.length, 5)
  const rxt2Quantity = blockStarts[4] + 1
  assert.equal(header[rxt2Quantity], 'Quantity')
  assert.equal(row[rxt2Quantity], '')
  assert.equal(row[header.indexOf('Quantity')], '15.000000')
})

test('bundles: a Bundle or BillOfMaterial header row followed by its Part rows; a simple variant is not listed', () => {
  const file = renderNative(loadPull()).bundles
  const parsed = parseCsvStrict(file.text.slice(1))
  assert.deepEqual(parsed.header, ['Product Name', 'SKU', 'Bundled Quantity', 'Total in Stock', 'Allocated', 'Available', 'Cost', 'Weight', 'Line Type'])
  assert.deepEqual(parsed.rows.map((r) => [r.cells[1], r.cells[2], r.cells[8]]), [
    ['SYN-4001', '', 'Bundle'], ['SYN-3001', '2', 'Part'], ['SYN-3002', '1', 'Part'], ['SYN-5001', '', 'BillOfMaterial'], ['SYN-3001', '5', 'Part'],
  ])
})

test('incoming stock: every line of an open regular order is written (the reader sets aside a fully received one); draft, closed, freight and drop-ship orders are counted, never loaded', () => {
  const file = buildIncomingStock(loadPull())
  const parsed = parseCsvStrict(file.text.slice(1))
  assert.deepEqual(parsed.rows.map((r) => [r.cells[5], r.cells[1], r.cells[6], r.cells[7], r.cells[8], r.cells[2], r.cells[4]]), [
    ['PO900', 'SYN-1001', 'Approved', '16', '0', 'Thu, Sep 24 2026', 'Thu, Oct 8 2026'],
    ['PO900', 'SYN-1002', 'Approved', '20', '0', 'Thu, Sep 24 2026', 'Thu, Oct 8 2026'],
    ['PO901', 'SYN-3001', 'PartiallyReceived', '10', '4', 'Wed, Apr 22 2026', 'Wed, Oct 14 2026'],
    ['PO901', 'SYN-3002', 'PartiallyReceived', '5', '5', 'Wed, Apr 22 2026', 'Wed, Oct 14 2026'],
  ])
  assert.deepEqual(file.excluded, { closedOrder: 1, draftOrder: 1 })
})

test('incoming stock: facts of an open order the report cannot see (tax inclusive, a currency that is not the supplier\'s, an order discount, not shipped to MIL1 or Restock) make its status one the reader refuses', () => {
  const cases: Array<[string, (o: QoblexPull['purchaseOrders'][number]) => void]> = [
    ['TaxInclusive', (o) => { o.is_tax_inclusive = true }],
    ['CurrencyNotSupplierCurrency', (o) => { o.currency = 'GBP' }],
    ['OrderDiscount', (o) => { o.total_discount = 12.5 }],
    ['ShipToNotMilOrRestock', (o) => { o.shipping_location_id = 19195 }],
  ]
  for (const [reason, change] of cases) {
    const pull = loadPull()
    change(pull.purchaseOrders[0])
    const parsed = parseCsvStrict(buildIncomingStock(pull).text.slice(1))
    assert.deepEqual(parsed.rows.slice(0, 2).map((r) => r.cells[6]), [`Open/Refused:${reason}`, `Open/Refused:${reason}`], reason)
    assert.equal(parsed.rows[2].cells[6], 'PartiallyReceived', 'another order is not affected')
  }
  // a line discount already accounted for in total_discount is not an order discount
  const pull = loadPull()
  pull.purchaseOrders[0].line_items![0].discount = 10
  pull.purchaseOrders[0].total_discount = 16 * 18.5 * 0.1
  pull.purchaseOrders[0].total = (454.6 - 16 * 18.5 * 0.1) / pull.purchaseOrders[0].currency_exchange_rate! // base currency
  assert.deepEqual(incomingRefusals(pull.purchaseOrders[0], pull, 19301), [])
  // an order with nothing outstanding is not judged (its lines are set aside by the reader)
  const done = loadPull()
  done.purchaseOrders[1].line_items![0].received_quantity = 10
  done.purchaseOrders[1].shipping_location_id = 19195
  assert.equal(parseCsvStrict(buildIncomingStock(done).text.slice(1)).rows[2].cells[6], 'PartiallyReceived')
})

test('incoming stock: the destination is the order\'s own location: MIL1 and Restock load into MIL1 and RES, any other warehouse is refused', async () => {
  const pull = loadPull()
  const restock = pull.locations.find((l) => l.name.trim() === '3 Restock')
  assert.ok(restock, 'the fixture has a Restock warehouse')
  pull.purchaseOrders[0].shipping_location_id = restock.id
  const parsed = parseCsvStrict(buildIncomingStock(pull).text.slice(1))
  assert.deepEqual(parsed.rows.map((r) => [r.cells[5], r.cells[6], r.cells[13]]), [['PO900', 'Approved', '3 Restock'], ['PO900', 'Approved', '3 Restock'], ['PO901', 'PartiallyReceived', '1 MIL1'], ['PO901', 'PartiallyReceived', '1 MIL1']])
  assert.deepEqual(incomingRefusals(pull.purchaseOrders[0], pull, 19301, restock.id), [])
  assert.deepEqual(incomingRefusals(pull.purchaseOrders[0], pull, 19301, null), ['ShipToNotMilOrRestock'], 'Restock is only accepted when it exists')
  const other = loadPull()
  other.purchaseOrders[0].shipping_location_id = 19195
  assert.equal(parseCsvStrict(buildIncomingStock(other).text.slice(1)).rows[0].cells[6], 'Open/Refused:ShipToNotMilOrRestock')
})

test('a PO received into Restock loads into RES through the generated map; a PO to another warehouse is refused (UNMAPPED_VALUE)', async () => {
  const pull = loadPull()
  pull.purchaseOrders[0].shipping_location_id = 20273
  const dir = fresh('restock-run')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs()], pull)).code, 0)
  const ok = await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])
  assert.ok(ok.stdout.includes('| RES |') || ok.stdout.includes('RES'), 'the report names the RES warehouse code')
  assert.ok(!ok.stdout.includes('| purchase-order-lines | REJECTED | UNMAPPED_VALUE |'))
  const other = loadPull()
  other.purchaseOrders[0].shipping_location_id = 19195
  const dir2 = fresh('cambridge-run')
  assert.equal((await snapshotCli(['--out', dir2, ...imsArgs()], other)).code, 0)
  const bad = await prepare(path.join(dir2, MANIFEST_FILE), ['--dry-run'])
  assert.ok(bad.stdout.includes('| purchase-order-lines | REJECTED | UNMAPPED_VALUE | 2 |'))
})

test('incoming stock: a line\'s SKU is found through the variants when the order carries only the variant id; a discount and a foreign status reach the map unchanged', () => {
  const pull = loadPull()
  pull.purchaseOrders[0].line_items![0].discount = 15
  pull.purchaseOrders[1].receiving_status = 'Weird'
  const parsed = parseCsvStrict(buildIncomingStock(pull).text.slice(1))
  assert.equal(parsed.rows[0].cells[1], 'SYN-1001')
  assert.equal(parsed.rows[0].cells[10], '15')
  assert.equal(parsed.rows[2].cells[6], 'Open/Weird')
})

test('contacts: class name from the class id, payment term by name, business type in the export\'s words, shipping address; a deleted supplier is counted, not listed', () => {
  const pull = loadPull()
  pull.suppliers[1].is_deleted = true
  pull.suppliers[2].business_type = 'Retailer'
  pull.suppliers[0].purchase_tax_class_id = 999
  const file = buildContacts(pull)
  const parsed = parseCsvStrict(file.text.slice(1))
  const cell = (row: number, name: string) => parsed.rows[row].cells[parsed.header!.indexOf(name)]
  assert.equal(parsed.rows.length, 2)
  assert.deepEqual(file.excluded, { deletedSupplier: 1 })
  assert.equal(cell(0, 'Purchase Tax Class Name'), 'Unknown tax class 999', 'an unknown class is passed through to be refused, never guessed')
  assert.equal(cell(0, 'Payment Term Name'), 'NONE')
  assert.equal(cell(0, 'Shipping Address Line1'), '1 Example Street')
  assert.equal(cell(1, 'Wholesale or Retail'), 'Retail')
})

// ---------------------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------------------

async function snapshotCli(args: string[], pull: QoblexPull, env: Record<string, string | undefined> = { QOBLEX_API_KEY: SECRET }, fakeOptions: Parameters<typeof fakeQoblex>[1] = {}) {
  const fake = fakeQoblex(pull, fakeOptions)
  let stdout = ''
  let stderr = ''
  const code = await runQoblexSnapshotCli(args, { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) }, { env, transport: fake.transport, sleep: noSleep, minIntervalMs: 0, now: () => Date.parse('2026-10-08T12:00:00Z') })
  return { code, stdout, stderr, seen: fake.seen }
}

const imsArgs = () => ['--ims-tax-rates', path.join(NATIVE, 'ims-tax-rates.csv'), '--ims-fx-rates', path.join(NATIVE, 'ims-fx-rates.csv')]

/**
 * PO900 (USD) has lines of 454.60; with shipping 30.00 and a discount of 4.50 that is 480.10. `change` writes the total in dollars and it is stored as Qoblex
 * gives it: in the base currency, with the order's rate of 1.25. Invented figures.
 */
function withCostLines(change: (order: QoblexPull['purchaseOrders'][number]) => void = () => {}): QoblexPull {
  const pull = loadPull()
  const order = pull.purchaseOrders[0]
  order.custom_lines = [
    { id: 1, name: 'Shipping', quantity: 1, price: 30, discount: 0, type: 'LandedCost' },
    { id: 2, name: 'Discount', quantity: 1, price: -4.5, discount: 0, type: 'LandedCost' },
  ]
  order.total = 480.1
  change(order)
  if (typeof order.total === 'number') order.total /= 1.25
  return pull
}

const po900Cells = (pull: QoblexPull) => parseCsvStrict(buildIncomingStock(pull).text.slice(1)).rows.filter((r) => r.cells[5] === 'PO900').map((r) => [r.cells[6], ...r.cells.slice(14, -2)])

test('incoming stock: an open order\'s shipping and discount lines are carried as one net amount with their names, on every line', () => {
  const carried = ['Approved', '25.5', 'Shipping 30.00 less discount 4.50', 'SHIPPING']
  assert.deepEqual(po900Cells(withCostLines()), [carried, carried])
  const one = withCostLines((o) => { o.custom_lines = [o.custom_lines![0]!]; o.total = 484.6 })
  assert.deepEqual(po900Cells(one)[0], ['Approved', '30', 'Shipping', 'SHIPPING'])
  const duty = withCostLines((o) => { o.custom_lines = [{ name: 'Customs duty', quantity: 2, price: 10, discount: 50, type: 'LandedCost' }]; o.total = 464.6 })
  assert.deepEqual(po900Cells(duty)[0], ['Approved', '10', 'Customs duty', ''], 'not shipping, so untagged')
  // zero-priced lines carry no money, taxed or not
  const free = withCostLines((o) => { o.custom_lines = [{ name: 'Shipping', quantity: 1, price: 0, discount: 0, type: 'LandedCost' }]; o.total = 454.6 })
  assert.deepEqual(po900Cells(free)[0], ['Approved', '', '', ''])
})

test('incoming stock: cost lines that cannot be carried, and a total the lines do not explain, refuse the order by status', () => {
  const cases: Array<[string, (o: QoblexPull['purchaseOrders'][number]) => void]> = [
    ['CustomLinesNetNotPositive', (o) => { o.custom_lines = [o.custom_lines![1]!]; o.total = 450.1 }],
    ['CustomLinesNetNotPositive', (o) => { o.custom_lines![1]!.price = -30; o.total = 454.6 }],
    ['CustomLinesTaxed', (o) => { o.tax_total = 6; o.total = 486.1 }],
    ['CustomLinesTaxed', (o) => { delete o.tax_total }],
    ['CustomLineTypeUnknown', (o) => { o.custom_lines![0]!.type = 'Expense' }],
    ['CustomLineAmountUnknown+OrderTotalDiffers', (o) => { o.custom_lines![0]!.price = null; o.total = 999 }],
    ['OrderTotalDiffers', (o) => { delete o.custom_lines }],
    ['OrderTotalDiffers', (o) => { o.total = 500 }],
  ]
  for (const [code, change] of cases) {
    const cells = po900Cells(withCostLines(change))
    // an unreadable line leaves the total unchecked
    const want = code.startsWith('CustomLineAmountUnknown') ? 'CustomLineAmountUnknown' : code
    assert.deepEqual(cells, [[`Open/Refused:${want}`, '', '', ''], [`Open/Refused:${want}`, '', '', '']], code)
  }
  assert.equal(crossChecks(withCostLines((o) => { delete o.total })).openOrdersWithoutTotal, 1, 'an order with no total is counted, not passed as checked')
  assert.equal(crossChecks(withCostLines((o) => { delete o.currency_exchange_rate })).openOrdersWithoutTotal, 1, 'a base-currency total cannot be read without the rate')
  assert.equal(crossChecks(loadPull()).openOrdersWithoutTotal, 0)
})

test('the prepared purchase-order file carries the order cost; an order that is not loaded whole is refused rather than given a share', async () => {
  // as in the clean parity run: without the fixture's deliberately refused products, so that the import files are written
  const pull = withCostLines()
  pull.variants = pull.variants.filter((v) => !['SYN-6001', 'SYN-7001', 'SYN-2000-01'].includes(v.sku!))
  const dir = fresh('cost-lines')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--as-of', '2026-10-08', '--zero-cost-skus', zeroCostFile()], pull)).code, 0)
  const out = fresh('cost-lines-out')
  const result = await prepare(path.join(dir, MANIFEST_FILE), ['--out', out])
  const file = readdirSync(out).find((f) => f.includes('purchase-orders'))
  assert.ok(file, result.stdout + result.stderr)
  {
    const parsed = parseCsvStrict(readFileSync(path.join(out, file), 'utf8'))
    const at = (name: string) => parsed.header.indexOf(name)
    const rows = parsed.rows.filter((r) => r.cells[at('orderKey')] === 'QBX-PO900')
    assert.deepEqual(rows.map((r) => [r.cells[at('orderCostForeign')], r.cells[at('orderCostDescription')], r.cells[at('orderCostKind')]]), Array(2).fill(['25.5', 'Shipping 30.00 less discount 4.50', 'SHIPPING']))
  }
  // part received: the received units are in opening stock at Qoblex's own cost, so how much of the shipping is left is not known
  for (const received of [1, 16]) {
    const part = withCostLines((o) => { o.line_items![0]!.received_quantity = received; o.receiving_status = 'PartiallyReceived' })
    const partDir = fresh('cost-lines-part')
    assert.equal((await snapshotCli(['--out', partDir, ...imsArgs(), '--zero-cost-skus', zeroCostFile()], part)).code, 0)
    const report = (await prepare(path.join(partDir, MANIFEST_FILE), ['--dry-run'])).stdout
    assert.ok(report.includes('| purchase-order-lines | REJECTED | ORDER_COST_ON_PART_OF_ORDER |'), report)
  }
})

test('the command pulls with GET requests only, writes native files, maps, a prepare manifest and a provenance record, and prints no key', async () => {
  const out = fresh('snap')
  const result = await snapshotCli(['--out', out, ...imsArgs()], loadPull())
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.OK, result.stderr)
  assert.ok(result.seen.length > 10)
  assert.ok(result.seen.every((s) => s.method === 'GET'))
  assert.ok(!result.stdout.includes(SECRET) && !result.stderr.includes(SECRET))
  const names = readdirSync(out).sort()
  assert.deepEqual(names, [...Object.values(NATIVE_FILE_NAMES), 'first-load.manifest.json', 'ims-fx-rates.csv', 'ims-tax-rates.csv', 'maps', PROVENANCE_FILE].sort())
  assert.equal(statSync(out).mode & 0o777, 0o700)
  assert.equal(statSync(path.join(out, PROVENANCE_FILE)).mode & 0o777, 0o600)
  const provenance = JSON.parse(readFileSync(path.join(out, PROVENANCE_FILE), 'utf8'))
  assert.equal(provenance.source, 'qoblex-api')
  assert.equal(provenance.readOnly, true)
  assert.equal(provenance.pulledAt, '2026-10-08T12:00:00.000Z')
  assert.equal(provenance.origin, 'https://api.qoblex.com')
  assert.equal(provenance.requests, result.seen.length)
  assert.deepEqual(provenance.endpoints.map((e: { path: string; records: number }) => [e.path, e.records]), [
    ['/v1/account/locations', 6], ['/v1/account/units_of_measure', 0], ['/v1/tax_classes', 2], ['/v1/products', 11], ['/v1/variants', 11], ['/v1/products/overview', 11], ['/v1/purchase_orders', 5], ['/v1/suppliers', 3], ['/v1/suppliers/{id}', 3],
  ])
  assert.deepEqual(provenance.crossChecks, { productsWithoutListedVariant: 0, variantsWithoutProduct: 0, unknownProductTypeSkus: ['SYN-6001'], untrackedVariants: 0, blankCostWithStock: 1, zeroCostSkusApplied: [], zeroCostSkusUnused: [], fullyReceivedVariantNotListed: 0, fullyReceivedCostNotValid: 0, openOrdersWithoutTotal: 0 })
  assert.deepEqual(provenance.rows, { 'stock-on-hand': 10, bundles: 5, 'incoming-stock': 4, contacts: 3 })
  assert.ok(!JSON.stringify(provenance).includes(SECRET))
  // a sha256 for every file but the record itself, and --verify agrees
  assert.ok(provenance.files.length >= 10)
  assert.ok(provenance.files.every((f: { sha256: string }) => /^[0-9a-f]{64}$/.test(f.sha256)))
  const verified = await snapshotCli(['--verify', out], loadPull())
  assert.equal(verified.code, 0, verified.stderr)
  assert.equal(verified.seen.length, 0, '--verify makes no request')
})

test('--verify refuses a snapshot whose file was changed or removed', async () => {
  const out = fresh('snap-tamper')
  assert.equal((await snapshotCli(['--out', out], loadPull())).code, 0)
  writeFileSync(path.join(out, 'contacts.csv'), readFileSync(path.join(out, 'contacts.csv'), 'utf8') + ' ')
  const changed = await snapshotCli(['--verify', out], loadPull())
  assert.equal(changed.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.match(changed.stderr, /contacts\.csv does not match/)
  rmSync(path.join(out, 'bundles.csv'))
  assert.match((await snapshotCli(['--verify', out], loadPull())).stderr, /bundles\.csv is missing/)
})

test('the manifest lists exactly the inputs the CSV manifest lists (same datasets, same maps, same order), and names the IMS-side files it was given', async () => {
  const out = fresh('snap-manifest')
  assert.equal((await snapshotCli(['--out', out, ...imsArgs()], loadPull())).code, 0)
  const api = JSON.parse(readFileSync(path.join(out, MANIFEST_FILE), 'utf8'))
  const csv = JSON.parse(readFileSync(path.join(NATIVE, 'manifest.json'), 'utf8'))
  const shape = (manifest: { inputs: Array<{ dataset: string; columnMap?: string; supersedesEarlier?: boolean }> }) => manifest.inputs.map((i) => [i.dataset, i.columnMap ?? null, i.supersedesEarlier ?? false])
  assert.deepEqual(shape(api), shape(csv))
  for (const key of ['formatVersion', 'baseCurrency', 'purchaseOrderKeyPrefix', 'maxPurchaseTaxRate']) assert.equal(api[key], csv[key], key)
})

test('credentials: a missing key, an origin that is not allowlisted, or a bad URL stop the command before the first request', async () => {
  const out = fresh('snap-creds')
  const none = await snapshotCli(['--out', out], loadPull(), {})
  assert.equal(none.code, QOBLEX_SNAPSHOT_EXIT_CODES.CREDENTIALS)
  assert.equal(none.seen.length, 0)
  const elsewhere = await snapshotCli(['--out', out], loadPull(), { QOBLEX_API_KEY: SECRET, QOBLEX_API_URL: 'https://example.invalid' })
  assert.equal(elsewhere.code, QOBLEX_SNAPSHOT_EXIT_CODES.CREDENTIALS)
  assert.match(elsewhere.stderr, /not on the allowlist/)
  assert.ok(!elsewhere.stderr.includes(SECRET))
  assert.equal(elsewhere.seen.length, 0)
  const allowed = await snapshotCli(['--out', out, '--allow-origin', 'https://example.invalid'], loadPull(), { QOBLEX_API_KEY: SECRET, QOBLEX_API_URL: 'https://example.invalid' })
  assert.equal(allowed.code, 0, allowed.stderr)
  const bad = await snapshotCli(['--out', fresh('snap-bad')], loadPull(), { QOBLEX_API_KEY: SECRET, QOBLEX_API_URL: 'http://api.qoblex.com' })
  assert.equal(bad.code, QOBLEX_SNAPSHOT_EXIT_CODES.CREDENTIALS)
})

test('an unknown argument never has its value echoed (only the part before =)', async () => {
  const result = await snapshotCli(['--out', fresh('snap-eq'), `--api-key=${SECRET}`], loadPull())
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
  assert.ok(!result.stderr.includes(SECRET))
  assert.match(result.stderr, /unknown argument "--api-key"/)
})

test('usage: a key on the command line is refused and --out is required', async () => {
  const withKey = await snapshotCli(['--out', fresh('snap-usage'), '--api-key', SECRET], loadPull())
  assert.equal(withKey.code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
  assert.ok(!withKey.stderr.includes(SECRET), 'the refusal does not echo the value')
  assert.equal((await snapshotCli([], loadPull())).code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
})

test('an output directory that is not empty is refused before anything is requested; a failed pull writes nothing', async () => {
  const used = fresh('snap-used')
  assert.equal((await snapshotCli(['--out', used], loadPull())).code, 0)
  const again = await snapshotCli(['--out', used], loadPull())
  assert.equal(again.code, QOBLEX_SNAPSHOT_EXIT_CODES.OUTPUT_FAILED)
  assert.equal(again.seen.length, 0)
  const refused = fresh('snap-refused')
  const result = await snapshotCli(['--out', refused], loadPull(), { QOBLEX_API_KEY: 'a-different-key' })
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.ok(!existsSync(refused), 'nothing is written when the pull fails')
  assert.ok(!result.stderr.includes('a-different-key'))
})

test('the exit-code table in the document is exactly the command\'s table', () => {
  const doc = readFileSync(path.join(HERE, '..', '..', 'docs', 'first-load-input-spec.md'), 'utf8')
  const start = doc.indexOf('### Qoblex snapshot exit codes')
  assert.ok(start >= 0, 'the section exists')
  const body = doc.slice(start, doc.indexOf('\n## ', start))
  const rows = body.split('\n').filter((line) => /^\| \d/.test(line)).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
  assert.deepEqual(rows, QOBLEX_SNAPSHOT_EXIT_CODE_TABLE.map((row) => [String(row.code), row.name, row.meaning]))
})

// ---------------------------------------------------------------------------------------------------------------------
// Parity with the CSV path
// ---------------------------------------------------------------------------------------------------------------------

async function prepare(manifest: string, extra: string[]) {
  let stdout = ''
  let stderr = ''
  const code = await runCli(['--manifest', manifest, ...extra], { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) })
  return { code, stdout, stderr }
}

/** The CSV fixtures: equivalent to the API fixture as it stands (the stock report has no kit row in either, and every line of an open order is in both). */
/** The owner-confirmed zero-cost list the parity runs use: the fixture's 'no cost' product is a CSV cell of 0, which the API path only writes when the SKU is listed. */
function zeroCostFile(): string {
  const file = path.join(fresh('zero'), 'zero-cost.txt')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, '# confirmed by the owner\nSYN-8001\n')
  return file
}

function equivalentCsvDir(): string {
  const dir = fresh('csv-equivalent')
  cpSync(NATIVE, dir, { recursive: true })
  return dir
}

/** The report without its Inputs section (file names, digests and sizes differ by construction: the two paths hold different bytes). */
const reportBody = (markdown: string): string => markdown.replace(/## Inputs[\s\S]*?## Not supplied/, '## Not supplied')

test('PARITY, refusals: over equivalent data the API path and the CSV path produce the same report (every check, row accounting line, finding and refusal code)', async () => {
  const api = fresh('parity-api')
  assert.equal((await snapshotCli(['--out', api, ...imsArgs(), '--as-of', '2026-10-08', '--zero-cost-skus', zeroCostFile()], loadPull())).code, 0)
  const csv = equivalentCsvDir()
  const viaApi = await prepare(path.join(api, MANIFEST_FILE), ['--dry-run'])
  const viaCsv = await prepare(path.join(csv, 'manifest.json'), ['--dry-run'])
  assert.equal(viaApi.code, viaCsv.code)
  assert.equal(viaApi.code, 1, 'the fixture carries the refusals on purpose')
  assert.equal(reportBody(viaApi.stdout), reportBody(viaCsv.stdout))
  // the refusals are real, not an empty comparison
  for (const code of ['UNMAPPED_VALUE', 'NEGATIVE_ON_HAND', 'VARIANT_WITHOUT_PARENT', 'SUPERSEDED_BY_LATER_FILE', 'LOT_COLLAPSED', 'SUPPLIER', 'PO_LINE', 'RECIPE_LINE']) {
    assert.ok(viaApi.stdout.includes(code), `${code} is in the report`)
  }
})

test('PARITY, datasets: with the refused rows taken out of both, the import files are byte for byte the same', async () => {
  const drop = ['SYN-6001', 'SYN-7001', 'SYN-2000-01']
  const pull = loadPull()
  pull.variants = pull.variants.filter((v) => !drop.includes(v.sku!))
  const api = fresh('parity-clean-api')
  assert.equal((await snapshotCli(['--out', api, ...imsArgs(), '--as-of', '2026-10-08', '--zero-cost-skus', zeroCostFile()], pull)).code, 0)
  const csv = equivalentCsvDir()
  for (const name of ['stock-on-hand.csv']) {
    const file = path.join(csv, name)
    writeFileSync(file, readFileSync(file, 'utf8').split('\r\n').filter((l) => !drop.some((sku) => l.includes(`"${sku}"`))).join('\r\n'))
  }
  const outApi = fresh('parity-clean-out-api')
  const outCsv = fresh('parity-clean-out-csv')
  const a = await prepare(path.join(api, MANIFEST_FILE), ['--out', outApi])
  const c = await prepare(path.join(csv, 'manifest.json'), ['--out', outCsv])
  assert.equal(a.code, 0, a.stdout + a.stderr)
  assert.equal(c.code, 0, c.stdout + c.stderr)
  const importFiles = readdirSync(outCsv).filter((f) => !f.startsWith('validation-report'))
  assert.ok(importFiles.length >= 4, `import files were written (${importFiles.join(', ')})`)
  assert.deepEqual(readdirSync(outApi).sort(), readdirSync(outCsv).sort())
  for (const file of importFiles) assert.equal(readFileSync(path.join(outApi, file), 'utf8'), readFileSync(path.join(outCsv, file), 'utf8'), file)
})

test('PARITY, rules: a rule the CSV path refuses is refused the same way when the same fact arrives through the API', async () => {
  const cases: Array<{ label: string; code: string; api: (pull: QoblexPull) => void }> = [
    { label: 'a Retail contact', code: 'UNLISTED_ROW_KIND', api: (p) => { p.suppliers[0].business_type = 'Retailer' } },
    { label: 'a contact with no currency', code: 'MISSING_CURRENCY', api: (p) => { p.suppliers[0].currency = '' } },
    { label: 'a purchase tax class outside the pinned map', code: 'UNMAPPED_VALUE', api: (p) => { p.taxClasses[0].name = 'Reverse Charge' } },
    { label: 'a contact with no purchase tax class', code: 'MISSING_PURCHASE_TAX_TYPE', api: (p) => { p.suppliers[0].purchase_tax_class_id = null } },
    { label: 'a product status outside Active and Archived', code: 'UNMAPPED_VALUE', api: (p) => { p.products[0].status = 'draft' } },
    { label: 'a product type outside the closed list', code: 'UNMAPPED_VALUE', api: (p) => { p.variants[0].product_type = 'gadget' } },
    { label: 'a stock total that its warehouse blocks do not add up to', code: 'WIDE_TOTAL_MISMATCH', api: (p) => { p.variants[0].quantity = 99 } },
    { label: 'a positive quantity with no cost on a variant (the API says 0 or nothing: a BLANK cost is written)', code: 'MISSING_UNIT_COST', api: (p) => { p.variants[0].moving_average_cost = 0 } },
    { label: 'an open order status that is neither Approved nor PartiallyReceived', code: 'UNMAPPED_VALUE', api: (p) => { p.purchaseOrders[0].receiving_status = 'Weird' } },
    { label: 'an open order from a supplier that is not in the contacts', code: 'SUPPLIER_NOT_IN_FILE', api: (p) => { p.purchaseOrders[0].supplier = { id: 9001, name: 'Nobody Ltd' } } },
  ]
  for (const item of cases) {
    const pull = loadPull()
    item.api(pull)
    const dir = fresh('rule')
    assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--as-of', '2026-10-08'], pull)).code, 0, item.label)
    const result = await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])
    assert.equal(result.code, 1, `${item.label}: blocked`)
    assert.ok(result.stdout.includes(item.code), `${item.label}: expected ${item.code}\n${result.stdout.slice(result.stdout.indexOf('## Row accounting'), result.stdout.indexOf('## Findings'))}`)
  }
})

test('PARITY, Deleted and Unknown: an Unknown product type is rejected for an owner decision, and the run lists it', async () => {
  const dir = fresh('unknown')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs()], loadPull())).code, 0)
  const text = readFileSync(path.join(dir, 'stock-on-hand.csv'), 'utf8')
  assert.ok(/"?SYN-6001"?,[^\r\n]*,Unknown,/.test(text), 'a variant with no product type is written as Unknown')
  const result = await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])
  assert.ok(result.stdout.includes('| products | REJECTED | UNMAPPED_VALUE | 1 |'), 'the Unknown product is refused for an owner decision')
  // the snapshot names those products itself, before the dry run: the owner needs the list
  const provenance = JSON.parse(readFileSync(path.join(dir, PROVENANCE_FILE), 'utf8'))
  assert.deepEqual(provenance.crossChecks.unknownProductTypeSkus, ['SYN-6001'])
})

// ---------------------------------------------------------------------------------------------------------------------
// Completeness, point in time, and the facts the API states differently
// ---------------------------------------------------------------------------------------------------------------------

test('a record deleted in the middle of a walk is refused, for every list, and nothing is written', async () => {
  for (const [list, remove] of [
    ['/v1/products', (p: QoblexPull) => { p.products.splice(5, 1) }],
    ['/v1/purchase_orders', (p: QoblexPull) => { p.purchaseOrders.splice(3, 1) }],
    ['/v1/suppliers', (p: QoblexPull) => { p.suppliers.splice(2, 1) }],
    ['/v1/variants', (p: QoblexPull) => { p.variants.splice(6, 1) }],
  ] as const) {
    const pull = loadPull()
    const out = fresh('midwalk')
    const result = await snapshotCli(['--out', out], pull, undefined, { afterFirstPage: (served) => { if (served === list) remove(pull) } })
    assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED, `${list}: ${result.stderr}`)
    assert.ok(!existsSync(out), `${list}: nothing is written`)
  }
})

test('a variant the variant list leaves out while the product overview counts it is refused', async () => {
  const out = fresh('hidden-variant')
  const result = await snapshotCli(['--out', out], loadPull(), undefined, { hideVariantId: 5 })
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.match(result.stderr, /different number of variants/)
  assert.ok(!existsSync(out))
})

test('the variant walk asks for is_deleted==false (the unfiltered count includes deleted variants); the deleted count is recorded and printed', async () => {
  const out = fresh('count-deleted')
  const result = await snapshotCli(['--out', out], loadPull(), undefined, { deletedVariants: 40 })
  assert.equal(result.code, 0, result.stderr)
  const filters = result.seen.filter((s) => s.path === '/v1/variants').map((s) => s.query.get('filters'))
  assert.deepEqual([...new Set(filters)].sort(), ['is_deleted==false', 'is_deleted==true'])
  assert.equal(JSON.parse(readFileSync(path.join(out, PROVENANCE_FILE), 'utf8')).deletedVariantsNotListed, 40)
  assert.match(result.stdout, /soft-deleted variants the API counts but never lists[^\n]*: 40/)
})

test('a pull is a point in time: anything changed in Qoblex after it began is refused', async () => {
  const late = '2026-10-08T12:00:01Z'
  const started = Date.parse('2026-10-08T12:00:00Z')
  assert.deepEqual(changedDuringPull(loadPull(), started), { variants: 0, purchaseOrders: 0, invalid: 0, variantsWithTimestamp: 11 })
  const pull = loadPull()
  pull.variants[0].stock_changed_at = late
  pull.variants[1].last_updated_time = late
  pull.purchaseOrders[0].last_updated_at = late
  assert.deepEqual(changedDuringPull(pull, started), { variants: 2, purchaseOrders: 1, invalid: 0, variantsWithTimestamp: 11 })
  const out = fresh('changed')
  const result = await snapshotCli(['--out', out], pull)
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.match(result.stderr, /changed during the pull/)
  assert.ok(!existsSync(out))
})

test('cost: no cost with stock on hand is a BLANK cell, so MISSING_UNIT_COST is raised exactly as for a blank in the export; only an owner-listed SKU is written 0', async () => {
  const variant = loadPull().variants.find((v) => v.sku === 'SYN-8001')!
  assert.equal(costCell(variant, new Set()), '')
  assert.equal(costCell({ ...variant, moving_average_cost: null }, new Set()), '')
  assert.equal(costCell(variant, new Set(['SYN-8001'])), '0')
  assert.equal(costCell(variant, new Set(['SYN-OTHER'])), '')
  assert.equal(costCell({ ...variant, quantity: 0 }, new Set()), '0', 'no stock: the cost is not needed')
  assert.equal(costCell({ ...variant, moving_average_cost: 1.23456 }, new Set()), '1.2346')
  // API path, no list: refused
  const refused = fresh('cost-blank')
  assert.equal((await snapshotCli(['--out', refused, ...imsArgs(), '--as-of', '2026-10-08'], loadPull())).code, 0)
  const viaApi = await prepare(path.join(refused, MANIFEST_FILE), ['--dry-run'])
  assert.ok(viaApi.stdout.includes('MISSING_UNIT_COST'))
  assert.ok(!viaApi.stdout.includes('ZERO_COST_OPENING_STOCK'))
  // CSV path, the same fact as a blank cell: the same refusal
  const csv = equivalentCsvDir()
  editFileText(path.join(csv, 'stock-on-hand.csv'), /("SYN-8001",[^\r\n]*?"Active",[^\r\n]*?,"simple",[^\r\n]*?,"[^"]*"),"0"/, '$1,""')
  const viaCsv = await prepare(path.join(csv, 'manifest.json'), ['--dry-run'])
  assert.ok(viaCsv.stdout.includes('MISSING_UNIT_COST'))
  // the owner's list turns it into the warning, and the provenance lists the SKU
  const listed = fresh('cost-listed')
  assert.equal((await snapshotCli(['--out', listed, ...imsArgs(), '--as-of', '2026-10-08', '--zero-cost-skus', zeroCostFile()], loadPull())).code, 0)
  const withList = await prepare(path.join(listed, MANIFEST_FILE), ['--dry-run'])
  assert.ok(withList.stdout.includes('ZERO_COST_OPENING_STOCK'))
  assert.ok(!withList.stdout.includes('MISSING_UNIT_COST'))
  const provenance = JSON.parse(readFileSync(path.join(listed, PROVENANCE_FILE), 'utf8'))
  assert.deepEqual(provenance.crossChecks.zeroCostSkusApplied, ['SYN-8001'])
  assert.equal(provenance.crossChecks.blankCostWithStock, 0)
  assert.match(provenance.zeroCostSkusFileSha256, /^[0-9a-f]{64}$/)
})

function editFileText(file: string, pattern: RegExp, replacement: string): void {
  const text = readFileSync(file, 'utf8')
  assert.ok(pattern.test(text), `precondition not reached: ${pattern} matches ${file}`)
  writeFileSync(file, text.replace(pattern, replacement))
}

test('an untracked variant is written non-inventory and counted; the Product column is the variant\'s own name', () => {
  const pull = loadPull()
  pull.variants[0].is_tracked = false
  const file = buildStockOnHand(pull)
  const parsed = parseCsvStrict(file.text.slice(1))
  const header = parsed.rows[0].cells
  const row = (sku: string) => parsed.rows.slice(1).find((r) => r.cells[header.indexOf('Sku')] === sku)!.cells
  assert.equal(row('SYN-1001')[header.indexOf('Product Type')], 'non-inventory')
  assert.equal(row('SYN-1002')[header.indexOf('Product Type')], 'simple')
  // checked against a real export: the Product column is the variant's name, not the parent's product_name
  assert.equal(row('SYN-1002')[header.indexOf('Product')], 'Synthetic widget B')
  assert.notEqual(pull.variants[1].product_name, pull.variants[1].name)
  assert.equal(row('SYN-2000-01')[header.indexOf('Product')], 'Synthetic variant red')
})

test('a bundle or BOM whose product is archived or not listed is not written as a KIT or BOM, and is counted', () => {
  const pull = loadPull()
  pull.products.find((p) => p.id === pull.variants.find((v) => v.sku === 'SYN-4001')!.product_id)!.is_archived = true
  pull.variants.find((v) => v.sku === 'SYN-5001')!.product_id = 424242
  const file = renderNative(pull).bundles
  assert.equal(file.rows, 0)
  assert.deepEqual(file.excluded, { bundleNotActive: 1, bundleWithoutProduct: 1 })
})

test('bundle weights are kilograms: grams, pounds and ounces are converted, an unknown unit is passed through for the map to refuse', async () => {
  const pull = loadPull()
  const kit = pull.variants.find((v) => v.sku === 'SYN-4001')!
  kit.weight = 250
  kit.weight_unit = 'g'
  const bom = pull.variants.find((v) => v.sku === 'SYN-5001')!
  bom.weight = 3
  bom.weight_unit = 'stone'
  const rows = parseCsvStrict(renderNative(pull).bundles.text.slice(1)).rows
  assert.equal(rows.find((r) => r.cells[1] === 'SYN-4001' && r.cells[8] === 'Bundle')!.cells[7], '0.25')
  assert.equal(rows.find((r) => r.cells[1] === 'SYN-5001' && r.cells[8] === 'BillOfMaterial')!.cells[7], '3 stone')
  const dir = fresh('weight')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs()], pull)).code, 0)
  assert.ok((await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])).stdout.includes('BAD_NUMBER'))
})

test('--non-stock-skus: the owner\'s decision list is copied into the run and named in the manifest, and the Unknown product loads as NON_INVENTORY', async () => {
  const list = path.join(fresh('nonstock'), 'non-stock-skus.csv')
  mkdirSync(path.dirname(list), { recursive: true })
  writeFileSync(list, 'sku,reason\nSYN-6001,"Licence fee, intangible (owner decision)"\n')
  const dir = fresh('nonstock-run')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--non-stock-skus', list], loadPull())).code, 0)
  assert.ok(JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf8')).inputs.some((i: { dataset: string; file: string }) => i.dataset === 'non-stock-skus' && i.file === 'non-stock-skus.csv'))
  const result = await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])
  assert.ok(!result.stdout.includes('| products | REJECTED | UNMAPPED_VALUE |'), 'the Unknown product is no longer refused')
  assert.ok(!result.stdout.includes('UNLISTED_ROW_KIND'))
})

test('--sku-exclusions: the repo owner list is copied into the run and named in the manifest; a second file with a different reason for the same SKU is CONFLICTING_EXCLUSION', async () => {
  const list = path.resolve('ops/first-load/sku-exclusions.csv')
  const dir = fresh('exclusions-run')
  assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--sku-exclusions', list], loadPull())).code, 0)
  const manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'))
  assert.ok(manifest.inputs.some((i: { dataset: string; file: string }) => i.dataset === 'sku-exclusions' && i.file === 'sku-exclusions.csv'))
  assert.equal(readFileSync(path.join(dir, 'sku-exclusions.csv'), 'utf8'), readFileSync(list, 'utf8'), 'the copy is byte-identical')
  const ok = await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])
  assert.ok(ok.stdout.includes('| sku-exclusions | EMITTED | EXCLUSION_REGISTERED | 70 |'), 'all 70 rows registered')
  assert.ok(!ok.stdout.includes('CONFLICTING_EXCLUSION'))
  // a second exclusion file naming one of the SKUs with another reason is refused
  writeFileSync(path.join(dir, 'second-exclusions.csv'), 'sku,reason\n425415627,"a different reason for the same SKU"\n')
  manifest.inputs.push({ dataset: 'sku-exclusions', file: 'second-exclusions.csv' })
  writeFileSync(path.join(dir, 'second.manifest.json'), JSON.stringify(manifest))
  const conflict = await prepare(path.join(dir, 'second.manifest.json'), ['--dry-run'])
  assert.ok(conflict.stdout.includes('CONFLICTING_EXCLUSION'))
})

test('--sku-exclusions is validated when the snapshot is taken: a malformed list is refused before anything is written, and a repeated flag is refused', async () => {
  const write = (name: string, text: string) => { const file = path.join(fresh(name), 'list.csv'); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); return file }
  const bad: Array<[string, string, RegExp]> = [
    ['wrong header', 'code,why\nA1,"x reason"\n', /header sku,reason/],
    ['no reason', 'sku,reason\nA1,\n', /needs a written reason/],
    ['bad sku', 'sku,reason\n#A1,"a reason"\n', /starts with "#"/],
    ['one sku, two reasons', 'sku,reason\nA1,"first"\nA1,"second"\n', /different reasons/],
    ['short row', 'sku,reason\nA1\n', /expected 2 cells|not a readable CSV/],
  ]
  for (const [name, text, pattern] of bad) {
    const dir = fresh(`excl-bad-${name.replace(/ /g, '-')}`)
    const result = await snapshotCli(['--out', dir, ...imsArgs(), '--sku-exclusions', write(`excl-src-${name.replace(/ /g, '-')}`, text)], loadPull())
    assert.notEqual(result.code, 0, name)
    assert.match(result.stderr, pattern, name)
    assert.ok(!existsSync(path.join(dir, MANIFEST_FILE)), `${name}: nothing was written`)
  }
  // an exact duplicate row is fine (prepare reports DUPLICATE_EXCLUSION); a good list is accepted
  assert.equal((await snapshotCli(['--out', fresh('excl-good'), ...imsArgs(), '--sku-exclusions', write('excl-src-good', 'sku,reason\nA1,"a reason"\nA1,"a reason"\n')], loadPull())).code, 0)
  const list = write('excl-src-once', 'sku,reason\nA1,"a reason"\n')
  const twice = await snapshotCli(['--out', fresh('excl-twice'), ...imsArgs(), '--sku-exclusions', list, '--sku-exclusions', list], loadPull())
  assert.notEqual(twice.code, 0)
  assert.match(twice.stderr, /--sku-exclusions may be given only once/)
})

test('a fully received line is set aside whatever its SKU or price, and counted by what it would have been refused for; an open line keeps every check', async () => {
  const run = async (edit: (text: string) => string) => {
    const dir = equivalentCsvDir()
    const file = path.join(dir, 'incoming-stock.csv')
    const before = readFileSync(file, 'utf8')
    const after = edit(before)
    assert.notEqual(after, before, 'precondition not reached: the edit changed the file')
    writeFileSync(file, after)
    return (await prepare(path.join(dir, 'manifest.json'), ['--dry-run'])).stdout
  }
  // SYN-3002 is the fixture's fully received line (5 of 5); SYN-3001 is open (4 of 10)
  const noSku = await run((t) => t.replace('"Synthetic SYN-3002","SYN-3002"', '"Synthetic SYN-3002",""'))
  assert.ok(noSku.includes('| purchase-order-lines | EXCLUDED | FULLY_RECEIVED_SKU_NOT_VALID | 1 |'))
  assert.ok(!noSku.includes('| purchase-order-lines | REJECTED | BAD_SKU |'), 'a set-aside line never blocks')
  const badCost = await run((t) => t.replace('"Wed, Oct 14 2026","PO901","PartiallyReceived","5","5","0.2"', '"Wed, Oct 14 2026","PO901","PartiallyReceived","5","5","0.123456789"'))
  assert.ok(badCost.includes('| purchase-order-lines | EXCLUDED | FULLY_RECEIVED_COST_NOT_VALID | 1 |'))
  assert.ok(!badCost.includes('BAD_UNIT_COST'))
  const plain = await run((t) => t.replace('"5","5","0.2"', '"5","5","0.21"'))
  assert.ok(plain.includes('| purchase-order-lines | EXCLUDED | FULLY_RECEIVED | 1 |'))
  // the same faults on a line that still has a quantity to receive are refused, unchanged
  const openNoSku = await run((t) => t.replace('"Synthetic SYN-3001","SYN-3001"', '"Synthetic SYN-3001",""'))
  assert.ok(openNoSku.includes('| purchase-order-lines | REJECTED | BAD_SKU | 1 |'))
  const openBadCost = await run((t) => t.replace('"10","4","0.4"', '"10","4","0.123456789"'))
  assert.ok(openBadCost.includes('| purchase-order-lines | REJECTED | BAD_UNIT_COST | 1 |'))
})

test('the snapshot counts the fully received lines whose variant is not listed or whose price the importer could not hold', () => {
  const pull = loadPull()
  pull.purchaseOrders[1].line_items![1].product_variant = { id: 999999 }
  pull.purchaseOrders[1].line_items![1].price = 0.123456789
  const checks = crossChecks(pull)
  assert.equal(checks.fullyReceivedVariantNotListed, 1)
  assert.equal(checks.fullyReceivedCostNotValid, 1)
})

// ---------------------------------------------------------------------------------------------------------------------
// Round 3
// ---------------------------------------------------------------------------------------------------------------------

test('a null quantity or received quantity is a blank cell, the reader refuses it (BAD_QTY), and the line is never set aside', async () => {
  for (const edit of [(l: { quantity?: number | null; received_quantity?: number | null }) => { l.quantity = null }, (l: { quantity?: number | null; received_quantity?: number | null }) => { l.received_quantity = null }]) {
    const pull = loadPull()
    edit(pull.purchaseOrders[0].line_items![0])
    const row = parseCsvStrict(buildIncomingStock(pull).text.slice(1)).rows[0].cells
    assert.ok(row[7] === '' || row[8] === '', 'the null is a blank cell, not 0')
    const dir = fresh('nullqty')
    assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--as-of', '2026-10-08'], pull)).code, 0)
    const report = (await prepare(path.join(dir, MANIFEST_FILE), ['--dry-run'])).stdout
    assert.ok(report.includes('| purchase-order-lines | REJECTED | BAD_QTY | 1 |'), 'refused as BAD_QTY')
  }
  assert.equal(lineStillOpen({ quantity: null, received_quantity: 5 }), true)
  assert.equal(lineStillOpen({ quantity: 5, received_quantity: null }), true)
  assert.equal(lineStillOpen({ quantity: 5, received_quantity: 5 }), false)
  const pull = loadPull()
  pull.purchaseOrders[1].line_items![1].quantity = null
  assert.equal(crossChecks(pull).fullyReceivedVariantNotListed, 0, 'a line with an unknown quantity is not counted as fully received')
})

test('the point-in-time check cannot be made, and so the run is refused, when a timestamp is unreadable or has no zone, or no variant has any', async () => {
  const started = Date.parse('2026-10-08T12:00:00Z')
  const noZone = loadPull()
  noZone.variants[0].stock_changed_at = '2026-10-01T10:00:00'
  assert.equal(changedDuringPull(noZone, started).invalid, 1)
  const junk = loadPull()
  junk.purchaseOrders[0].last_updated_at = 'yesterday'
  assert.equal(changedDuringPull(junk, started).invalid, 1)
  for (const [label, pull] of [['no zone', noZone], ['unreadable', junk]] as const) {
    const out = fresh('ts')
    const result = await snapshotCli(['--out', out], pull)
    assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED, label)
    assert.match(result.stderr, /cannot be made/)
    assert.ok(!existsSync(out))
  }
  const none = loadPull()
  for (const v of none.variants) { v.stock_changed_at = null; v.last_updated_time = null }
  assert.equal(changedDuringPull(none, started).variantsWithTimestamp, 0)
  const out = fresh('ts-none')
  assert.equal((await snapshotCli(['--out', out], none)).code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.ok(!existsSync(out))
})

test('a bill of materials is kept whatever its product\'s state; a kit of an archived product is left out and counted', () => {
  const pull = loadPull()
  const bom = pull.variants.find((v) => v.sku === 'SYN-5001')!
  pull.products.find((p) => p.id === bom.product_id)!.is_archived = true
  pull.products.find((p) => p.id === pull.variants.find((v) => v.sku === 'SYN-4001')!.product_id)!.is_archived = true
  const file = renderNative(pull).bundles
  assert.deepEqual(parseCsvStrict(file.text.slice(1)).rows.map((r) => r.cells[1]), ['SYN-5001', 'SYN-3001'])
  assert.deepEqual(file.excluded, { bundleNotActive: 1 })
})

test('open orders: one without lines is counted, and one that is not fully received and has none refuses the pull; the supplier is only there when asked for', async () => {
  const pull = loadPull()
  pull.purchaseOrders[1].line_items = []
  assert.equal(buildIncomingStock(pull).excluded.openOrderWithoutLines, 1)
  assert.throws(() => assertOpenOrdersHaveLines(pull.purchaseOrders), /list no line items/)
  pull.purchaseOrders[1].receiving_status = 'FullyReceived'
  assert.doesNotThrow(() => assertOpenOrdersHaveLines(pull.purchaseOrders))
  const lost = loadPull()
  lost.purchaseOrders[0].line_items = []
  const out = fresh('nolines')
  const result = await snapshotCli(['--out', out], lost)
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED)
  assert.ok(!existsSync(out))
  const po = (await snapshotCli(['--out', fresh('expand')], loadPull())).seen.find((s) => s.path === '/v1/purchase_orders')!
  assert.equal(po.query.get('expand'), 'supplier')
})

test('cancelled and deleted orders are skipped and counted, not refused as an unknown status', () => {
  const pull = loadPull()
  pull.purchaseOrders[0].status = 'Cancelled'
  pull.purchaseOrders[1].status = 'Deleted'
  const file = buildIncomingStock(pull)
  assert.deepEqual(file.excluded, { cancelledOrder: 1, deletedOrder: 1, closedOrder: 1, draftOrder: 1 })
  assert.equal(file.rows, 0)
})

test('the order discount tolerance allows a cent of rounding per line', () => {
  const pull = loadPull()
  const order = pull.purchaseOrders[0]
  order.line_items![0].discount = 10
  const exact = 16 * 18.5 * 0.1
  order.total = (454.6 - exact) / order.currency_exchange_rate! // Qoblex keeps the total in the base currency
  order.total_discount = exact + 0.012
  assert.deepEqual(incomingRefusals(order, pull, 19301), [], 'a rounding difference over two lines is not an order discount')
  order.total_discount = exact + 0.5
  assert.deepEqual(incomingRefusals(order, pull, 19301), ['OrderDiscount'])
})

test('an unknown argument is never echoed: a token that is not an option is named by position only, and a bad --allow-origin value is not echoed', async () => {
  const stray = await snapshotCli(['--out', fresh('stray'), SECRET], loadPull())
  assert.equal(stray.code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
  assert.ok(!stray.stderr.includes(SECRET))
  assert.match(stray.stderr, /at position 3/)
  const origin = await snapshotCli(['--out', fresh('badorigin'), '--allow-origin', `not-an-origin-${SECRET}`], loadPull())
  assert.equal(origin.code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
  assert.ok(!origin.stderr.includes(SECRET))
})

// [mutation: --zero-cost-skus read with readFileSync(..., 'utf8') instead of the strict decode]
test('--zero-cost-skus is decoded strictly: an invalid-UTF-8 file is refused, not snapshotted as U+FFFD', async () => {
  const file = path.join(fresh('zero-badutf8'), 'zero.txt')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, Buffer.concat([Buffer.from('SYN-8001\n# caf'), Buffer.from([0xe9]), Buffer.from('\n')]))
  const out = fresh('zero-badutf8-run')
  const result = await snapshotCli(['--out', out, '--zero-cost-skus', file], loadPull())
  assert.equal(result.code, QOBLEX_SNAPSHOT_EXIT_CODES.USAGE)
  assert.match(result.stderr, /not valid UTF-8/)
})

test('--zero-cost-skus entries that matched nothing are printed, and the counts say what they count', async () => {
  const file = path.join(fresh('zero-unused'), 'zero.txt')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, 'SYN-8001\nSYN-NOPE\n')
  const pull = loadPull()
  pull.variants[0].is_tracked = false
  pull.variants[0].moving_average_cost = 0
  const result = await snapshotCli(['--out', fresh('zero-run'), '--zero-cost-skus', file], pull)
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /WARNING: 1 SKU\(s\) in the --zero-cost-skus list matched no variant with stock and no cost: SYN-NOPE/)
  assert.match(result.stdout, /tracked variants with stock and no cost, written with a BLANK cost[^\n]*: 0; untracked variants written as non-inventory: 1/)
})

test('a line ordered in packs reaches the prepared purchase-order file in pieces, with its unit', async () => {
  const prepared = async (inPacks: boolean) => {
    const pull = loadPull()
    pull.variants = pull.variants.filter((v) => !['SYN-6001', 'SYN-7001', 'SYN-2000-01'].includes(v.sku!))
    if (inPacks) {
      pull.units = [{ name: 'pk2', quantity: 2, base_measurement: 'Each' }]
      pull.purchaseOrders[0].line_items![0]!.quantity_unit = 'pk2'
    }
    const dir = fresh('packs')
    assert.equal((await snapshotCli(['--out', dir, ...imsArgs(), '--as-of', '2026-10-08', '--zero-cost-skus', zeroCostFile()], pull)).code, 0)
    const out = fresh('packs-out')
    const result = await prepare(path.join(dir, MANIFEST_FILE), ['--out', out])
    const file = readdirSync(out).find((f) => f.includes('purchase-orders'))
    assert.ok(file, result.stdout + result.stderr)
    const parsed = parseCsvStrict(readFileSync(path.join(out, file), 'utf8'))
    return parsed.rows.filter((r) => r.cells[parsed.header.indexOf('orderKey')] === 'QBX-PO900').map((r) => Object.fromEntries(parsed.header.map((h, i) => [h, r.cells[i]])))
  }
  const [plain, packs] = [await prepared(false), await prepared(true)]
  assert.equal(packs.length, plain.length)
  const sorted = (rows: Array<Record<string, string>>) => [...rows].sort((a, b) => a.sku.localeCompare(b.sku))
  const [before, after] = [sorted(plain), sorted(packs)]
  const changed = after.findIndex((r) => r.purchaseUnit !== '')
  assert.ok(changed >= 0, 'one line is in packs')
  assert.deepEqual([after[changed].purchaseUnit, after[changed].purchaseUnitFactor, Number(after[changed].qty), Number(after[changed].unitCostForeign)], ['pk2', '2', Number(before[changed].qty) * 2, Number(before[changed].unitCostForeign) / 2])
  for (const [index, row] of after.entries()) if (index !== changed) assert.deepEqual(row, before[index])
})
