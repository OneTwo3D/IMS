/**
 * The Qoblex API snapshot: a READ-ONLY client (GET only, paginated, paced, bounded retries, no key in any message), the rendering of API records into the native
 * export files the first load reads, the `first-load:qoblex-snapshot` command, and the PARITY of the API path with the CSV path over equivalent synthetic data.
 * Every record here is invented; nothing is read from a real Qoblex account and no request leaves the process (the transport is injected).
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { runCli } from '../../lib/first-load/cli.ts'
import {
  DEFAULT_MAX_ATTEMPTS, QOBLEX_KEY_HEADER, QoblexApiError, QoblexInconsistentError, QoblexReadOnlyError, assertReadOnlyMethod, createQoblexClient, defaultTransport, normaliseBaseUrl,
  type QoblexTransport,
} from '../../lib/first-load/qoblex-api/client.ts'
import { MANIFEST_FILE, NATIVE_FILE_NAMES, PROVENANCE_FILE, QOBLEX_SNAPSHOT_EXIT_CODE_TABLE, QOBLEX_SNAPSHOT_EXIT_CODES, runQoblexSnapshotCli } from '../../lib/first-load/qoblex-api/cli.ts'
import { QOBLEX_BUNDLES_MAP, QOBLEX_CONTACTS_MAP, QOBLEX_INCOMING_STOCK_MAP, QOBLEX_STOCK_ON_HAND_MAP } from '../../lib/first-load/qoblex-api/native-maps.ts'
import {
  businessTypeText, buildContacts, buildIncomingStock, buildStockOnHand, costText, decimalText, exportDateText, incomingStatusText, productStateText, renderNative, type QoblexPull,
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

function fakeQoblex(pull: QoblexPull, options: { pageSize?: number } = {}): { transport: QoblexTransport; seen: Seen[] } {
  const pageSize = options.pageSize ?? 2
  const seen: Seen[] = []
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const paged = (all: unknown[], field: string, query: URLSearchParams) => {
    const page = Number(query.get('page') ?? '0')
    return json({ [field]: all.slice(page * pageSize, page * pageSize + pageSize), count: all.length })
  }
  const transport: QoblexTransport = async (url, init) => {
    const parsed = new URL(url)
    seen.push({ method: init.method, path: parsed.pathname, query: parsed.searchParams, headers: init.headers })
    if (init.headers[QOBLEX_KEY_HEADER] !== SECRET) return json({ title: 'Unauthorized' }, 401)
    switch (parsed.pathname) {
      case '/v1/account/locations': return json(pull.locations)
      case '/v1/tax_classes': return json(pull.taxClasses)
      case '/v1/products': return paged(pull.products, 'products', parsed.searchParams)
      case '/v1/variants': return paged(pull.variants, 'variants', parsed.searchParams)
      case '/v1/purchase_orders': return paged(pull.purchaseOrders, 'lines', parsed.searchParams)
      case '/v1/suppliers': return paged(pull.suppliers.map(({ id, name, is_deleted, currency }) => ({ id, name, is_deleted, currency })), 'lines', parsed.searchParams)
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
  assert.deepEqual(Object.keys(client).sort(), ['get', 'getPaged', 'requestCount'])
})

test('every request is a GET carrying the key in the qoblex-x-api-key header and nowhere else', async () => {
  const { transport, seen } = fakeQoblex(loadPull())
  const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: SECRET, transport, sleep: noSleep, minIntervalMs: 0 })
  await client.get('/v1/account/locations')
  await client.getPaged('/v1/variants', 'variants', { expand: 'locations,components' })
  assert.ok(seen.length >= 2)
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
  const result = await client.getPaged<{ id: number }>('/v1/variants', 'variants')
  assert.equal(result.records.length, pull.variants.length)
  assert.equal(result.count, pull.variants.length)
  assert.equal(result.pages, Math.ceil(pull.variants.length / 2))
  assert.deepEqual(seen.map((s) => s.query.get('page')), Array.from({ length: result.pages }, (_, i) => String(i)))
  assert.deepEqual(result.records.map((r) => r.id), pull.variants.map((v) => v.id))
})

test('a walk that reads more than the list\'s count, or sees a record twice, is refused; one that ends short after an empty page is accepted and reports the shortfall', async () => {
  const serve = (pages: unknown[][], count: number): QoblexTransport => async (url) => {
    const page = Number(new URL(url).searchParams.get('page'))
    return new Response(JSON.stringify({ variants: pages[page] ?? [], count }))
  }
  const options = { baseUrl: 'https://api.qoblex.com', apiKey: SECRET, sleep: noSleep, minIntervalMs: 0 }
  // the real /v1/variants count is above what the pages hold: accepted, and the shortfall is returned
  const short = await createQoblexClient({ ...options, transport: serve([[{ id: 1 }, { id: 2 }]], 5) }).getPaged('/v1/variants', 'variants')
  assert.equal(short.records.length, 2)
  assert.equal(short.count, 5)
  assert.equal(short.shortfall, 3)
  const exact = await createQoblexClient({ ...options, transport: serve([[{ id: 1 }, { id: 2 }], [{ id: 3 }]], 3) }).getPaged('/v1/variants', 'variants')
  assert.equal(exact.shortfall, 0)
  await assert.rejects(() => createQoblexClient({ ...options, transport: serve([[{ id: 1 }, { id: 2 }, { id: 3 }]], 2) }).getPaged('/v1/variants', 'variants'), QoblexInconsistentError)
  await assert.rejects(() => createQoblexClient({ ...options, transport: serve([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]], 4) }).getPaged('/v1/variants', 'variants'), /read twice/)
  await assert.rejects(() => createQoblexClient({ ...options, transport: async () => new Response(JSON.stringify({ variants: [] })) }).getPaged('/v1/variants', 'variants'), /no "count"/)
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
  assert.equal(incomingStatusText({ id: 1, status: 'Open', receiving_status: 'FullyReceived' }), 'Open/FullyReceived')
  assert.equal(businessTypeText('Wholesale'), 'Wholesale')
  assert.equal(businessTypeText('Retailer'), 'Retail')
  assert.equal(businessTypeText(null), '')
})

// ---------------------------------------------------------------------------------------------------------------------
// The native files
// ---------------------------------------------------------------------------------------------------------------------

test('the four maps the snapshot writes are byte for byte the maps the CSV path is tested with', () => {
  const same = (text: string, name: string) => assert.equal(text, readFileSync(path.join(NATIVE, 'maps', name), 'utf8'), name)
  same(QOBLEX_STOCK_ON_HAND_MAP, 'qoblex-stock-on-hand.map.json')
  same(QOBLEX_BUNDLES_MAP, 'qoblex-bundles.map.json')
  same(QOBLEX_INCOMING_STOCK_MAP, 'qoblex-incoming-stock.map.json')
  same(QOBLEX_CONTACTS_MAP, 'qoblex-contacts.map.json')
})

test('the stock report carries the pinned header, the label row, one block per warehouse location, and the variant\'s total', () => {
  const file = buildStockOnHand(loadPull())
  assert.ok(file.text.startsWith('﻿'))
  const parsed = parseCsvStrict(file.text.slice(1))
  const map = JSON.parse(QOBLEX_STOCK_ON_HAND_MAP) as { datasets: { products: { expectedHeaders: string[] } } }
  assert.deepEqual(parsed.rows[0].cells, map.datasets.products.expectedHeaders, 'the second row is exactly the header the map pins')
  const labels = parsed.header!.filter((cell) => cell !== '')
  assert.deepEqual(labels, ['1 MIL1', '2 Cambridge Warehouse', '3 Restock', '4 Quarantaine Cambridge', '5 RXT2'], 'the labels are the account\'s location names (the reader trims them, as it does the export\'s)')
  assert.equal(file.rows, loadPull().variants.length)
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

test('incoming stock: open regular orders\' lines with a quantity still to receive; the rest is counted, never loaded', () => {
  const file = buildIncomingStock(loadPull())
  const parsed = parseCsvStrict(file.text.slice(1))
  assert.deepEqual(parsed.rows.map((r) => [r.cells[5], r.cells[1], r.cells[6], r.cells[7], r.cells[8], r.cells[2], r.cells[4]]), [
    ['PO900', 'SYN-1001', 'Approved', '16', '0', 'Thu, Sep 24 2026', 'Thu, Oct 8 2026'],
    ['PO900', 'SYN-1002', 'Approved', '20', '0', 'Thu, Sep 24 2026', 'Thu, Oct 8 2026'],
    ['PO901', 'SYN-3001', 'PartiallyReceived', '10', '4', 'Wed, Apr 22 2026', 'Wed, Oct 14 2026'],
  ])
  assert.deepEqual(file.excluded, { fullyReceivedLine: 1, closedOrder: 1, draftOrder: 1 })
})

test('incoming stock: a line\'s SKU is found through the variants when the order carries only the variant id; a discount and a foreign status reach the map unchanged', () => {
  const pull = loadPull()
  pull.purchaseOrders[0].line_items![0].discount = 15
  pull.purchaseOrders[1].receiving_status = 'FullyReceived'
  const parsed = parseCsvStrict(buildIncomingStock(pull).text.slice(1))
  assert.equal(parsed.rows[0].cells[1], 'SYN-1001')
  assert.equal(parsed.rows[0].cells[10], '15')
  assert.equal(parsed.rows[2].cells[6], 'Open/FullyReceived')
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

async function snapshotCli(args: string[], pull: QoblexPull, env: Record<string, string | undefined> = { QOBLEX_API_KEY: SECRET }) {
  const fake = fakeQoblex(pull)
  let stdout = ''
  let stderr = ''
  const code = await runQoblexSnapshotCli(args, { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) }, { env, transport: fake.transport, sleep: noSleep, minIntervalMs: 0, now: () => Date.parse('2026-10-08T12:00:00Z') })
  return { code, stdout, stderr, seen: fake.seen }
}

const imsArgs = () => ['--ims-tax-rates', path.join(NATIVE, 'ims-tax-rates.csv'), '--ims-fx-rates', path.join(NATIVE, 'ims-fx-rates.csv')]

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
    ['/v1/account/locations', 6], ['/v1/tax_classes', 2], ['/v1/products', 11], ['/v1/variants', 11], ['/v1/purchase_orders', 5], ['/v1/suppliers', 3], ['/v1/suppliers/{id}', 3],
  ])
  assert.deepEqual(provenance.crossChecks, { productsWithoutListedVariant: 0, variantsWithoutProduct: 0, unknownProductTypeSkus: ['SYN-6001'] })
  assert.deepEqual(provenance.rows, { 'stock-on-hand': 11, bundles: 5, 'incoming-stock': 3, contacts: 3 })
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

/** The CSV fixtures made equivalent to the API fixture: the kit also has its own (zero) row in the stock report, as every Qoblex product has, and the fully received line the API report never lists is not in the incoming file. */
function equivalentCsvDir(): string {
  const dir = fresh('csv-equivalent')
  cpSync(NATIVE, dir, { recursive: true })
  const stock = path.join(dir, 'stock-on-hand.csv')
  const stockText = readFileSync(stock, 'utf8')
  const lines = stockText.split('\r\n')
  const model = lines.find((l) => l.includes('"SYN-1003"'))
  assert.ok(model, 'precondition not reached: the zero-stock model row is in the fixture')
  const before = lines.findIndex((l) => l.includes('"SYN-5001"'))
  assert.ok(before > 0, 'precondition not reached: the BOM row is in the fixture')
  lines.splice(before, 0, model!.replace('"Synthetic zero stock","SYN-1003"', '"Synthetic kit","SYN-4001"').replace(',"0","0.000000"', ',"1","0.000000"'))
  writeFileSync(stock, lines.join('\r\n'))
  const incoming = path.join(dir, 'incoming-stock.csv')
  const kept = readFileSync(incoming, 'utf8').split('\r\n').filter((l) => !l.includes('"SYN-3002"'))
  writeFileSync(incoming, kept.join('\r\n'))
  return dir
}

/** The report without its Inputs section (file names, digests and sizes differ by construction: the two paths hold different bytes). */
const reportBody = (markdown: string): string => markdown.replace(/## Inputs[\s\S]*?## Not supplied/, '## Not supplied')

test('PARITY, refusals: over equivalent data the API path and the CSV path produce the same report (every check, row accounting line, finding and refusal code)', async () => {
  const api = fresh('parity-api')
  assert.equal((await snapshotCli(['--out', api, ...imsArgs(), '--as-of', '2026-10-08'], loadPull())).code, 0)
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
  assert.equal((await snapshotCli(['--out', api, ...imsArgs(), '--as-of', '2026-10-08'], pull)).code, 0)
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
    { label: 'a non-zero line discount on an open line', code: 'PO_LINE_DISCOUNT_NOT_SUPPORTED', api: (p) => { p.purchaseOrders[0].line_items![0].discount = 10 } },
    { label: 'a product status outside Active and Archived', code: 'UNMAPPED_VALUE', api: (p) => { p.products[0].status = 'draft' } },
    { label: 'a product type outside the closed list', code: 'UNMAPPED_VALUE', api: (p) => { p.variants[0].product_type = 'gadget' } },
    { label: 'a stock total that its warehouse blocks do not add up to', code: 'WIDE_TOTAL_MISMATCH', api: (p) => { p.variants[0].quantity = 99 } },
    { label: 'a positive quantity with no cost on a variant', code: 'MISSING_UNIT_COST', api: (p) => { p.variants[0].moving_average_cost = null } },
    { label: 'an open order status that is neither Approved nor PartiallyReceived', code: 'UNMAPPED_VALUE', api: (p) => { p.purchaseOrders[0].receiving_status = 'FullyReceived' } },
    { label: 'an open order from a supplier that is not in the contacts', code: 'SUPPLIER_NOT_IN_FILE', api: (p) => { p.purchaseOrders[0].supplier = { name: 'Nobody Ltd' } } },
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
