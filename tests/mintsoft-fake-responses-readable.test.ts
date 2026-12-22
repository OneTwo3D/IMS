import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'

import { LIVE_ASN_ITEM_QUANTITY_KEYS, liveAsnBody, liveAsnItem } from './fixtures/mintsoft-live-asn-bodies.ts'

/**
 * EVERY RESPONSE OF THE E2E FAKE MINTSOFT IS READ BY THE PRODUCTION READER OF THAT ENDPOINT, with the values the
 * seed put in. A fake nobody reads with the real code can agree with a broken client, which is how ASN defects
 * passed every e2e run.
 *
 * Readable is not the same as live-shaped. What the repo records about each live shape:
 *   - ASN by id and ASN items (by id and list): recorded, tests/fixtures/mintsoft-live-asn-bodies.ts.
 *   - StockLevels row keys: recorded, the header of normalizeMintsoftStockLine.
 *   - Product by id (`ID`, `SKU`, `ClientId`, `Bundle`, `DisCont`) and the answer to a product update:
 *     recorded, lib/connectors/mintsoft/first-load-archive-write.ts.
 *   - Warehouse, product create (PUT), auth, and every other product field: NO recorded evidence.
 *   - Returns: NO recorded record shape, and docs/mintsoft.md records that live answers 404 on the
 *     `/api/Returns` path the connector calls. The returns assertions prove the fake and the connector agree
 *     with each other and nothing more.
 *   - Orders: the fake serves none.
 */
let stored = ''
mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findUnique: async () => ({ value: stored }),
        upsert: async ({ update }: { update: { value: string } }) => { stored = update.value },
      },
    },
  },
})
mock.module('@/lib/testing/e2e-route-guard', { namedExports: { getE2eRouteAccessError: () => null } })

const KEY = 'fake-key'
const SEED = {
  apiKey: KEY,
  warehouses: [{ id: '301', name: 'Fake Main' }],
  stockLevelsByWarehouse: { '301': [{ sku: 'SKU-A', productId: 501, clientId: 89, level: 7, totalStockLevel: 9 }] },
  products: [{ id: '501', sku: 'SKU-A', name: 'Widget', ean: '5012345678900', commodityCode: '847790', countryOfManufacture: 'CN' }],
  returns: [{ id: '77', warehouseId: '301', sku: 'SKU-A', qty: 2, orderReference: 'SO-1', reason: 'Damaged', receivedAt: '2026-04-21T12:00:00.000Z' }],
  asns: [{
    id: '6117', warehouseId: '301', reference: 'PO-FAKE-1', statusId: 4, status: 'BOOKEDIN', createdAt: '2026-09-24T09:40:00.000Z',
    lines: [{ id: '57449', sourceLineId: 'line-1', productId: '501', sku: 'SKU-A', quantity: 12, receivedQuantity: 10, bookedQuantity: 8 }],
  }],
}

let route: typeof import('../app/api/e2e/mintsoft/[...slug]/route.ts')
let client: typeof import('../lib/connectors/mintsoft/api/client.ts')
let normalizers: typeof import('../lib/connectors/mintsoft/api/normalizers.ts')

const unwrap = <T>(ns: T): T => ((ns as { default?: T }).default ?? ns)

before(async () => {
  route = unwrap(await import('../app/api/e2e/mintsoft/[...slug]/route.ts'))
  client = unwrap(await import('../lib/connectors/mintsoft/api/client.ts'))
  normalizers = unwrap(await import('../lib/connectors/mintsoft/api/normalizers.ts'))
  stored = JSON.stringify(SEED)
})

async function call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<unknown> {
  const url = new URL(`http://fake.test/api/e2e/mintsoft${path}`)
  const request = new Request(url, { method, headers: { 'ms-apikey': KEY }, body: body === undefined ? undefined : JSON.stringify(body) })
  Object.defineProperty(request, 'nextUrl', { value: url })
  const response = await route[method](request as never, { params: Promise.resolve({ slug: url.pathname.slice('/api/e2e/mintsoft/'.length).split('/') }) })
  assert.equal(response.status, 200, `${method} ${path}`)
  return response.json()
}

const keys = (value: unknown) => Object.keys(value as object).sort()

test('warehouses', async () => {
  const rows = await call('GET', '/api/Warehouse') as unknown[]
  assert.deepEqual(rows.map((row) => normalizers.normalizeMintsoftWarehouse(row)), [{ externalId: '301', name: 'Fake Main' }])
})

test('stock levels', async () => {
  const body = await call('GET', '/api/Product/StockLevels?WarehouseId=301') as unknown[]
  const [line, ...rest] = normalizers.normalizeMintsoftStockLevels(body)
  assert.equal(rest.length, 0)
  assert.deepEqual({ sku: line!.sku, onHand: line!.onHand, available: line!.available }, { sku: 'SKU-A', onHand: 9, available: 7 })
  assert.deepEqual(keys(body[0]), [
    'Breakdown', 'Bundle', 'ClientId', 'LastUpdated', 'Level', 'LowStockLevel', 'PreOrderable', 'ProductId', 'SKU', 'TotalStockLevel', 'WarehouseId',
  ])
})

test('product by id, and the answer to a product update', async () => {
  const body = await call('GET', '/api/Product/501') as Record<string, unknown>
  const product = normalizers.normalizeMintsoftProduct(body)
  assert.deepEqual(
    { id: product?.externalId, sku: product?.sku, barcode: product?.barcode },
    { id: '501', sku: 'SKU-A', barcode: '5012345678900' },
  )
  assert.equal(client.mintsoftFieldValue(body, 'countryOfManufacture'), 'CN')
  assert.equal(client.mintsoftFieldValue(body, 'commodityCode'), '847790')
  assert.equal(body.ID, 501)
  assert.equal('ProductId' in body, false, 'a live product is keyed by ID')
  assert.equal(body.ClientId, 89)
  assert.equal(typeof body.Bundle, 'boolean')
  assert.equal(typeof body.DisCont, 'boolean')

  const answer = await call('POST', '/api/Product', { ID: 501, SKU: 'SKU-A', Name: 'Widget' }) as Record<string, unknown>
  assert.equal(answer.Success, true, 'every live writer judges an update by Success')
  assert.equal(normalizers.normalizeMintsoftProduct(answer), null, 'so IMS reads the product back by id')
})

test('product create', async () => {
  const body = await call('PUT', '/api/Product', { SKU: 'SKU-B', Name: 'Second' })
  const product = normalizers.normalizeMintsoftProduct(body)
  assert.deepEqual({ id: product?.externalId, sku: product?.sku }, { id: '502', sku: 'SKU-B' })
})

test('ASN by id', async () => {
  const body = await call('GET', '/api/ASN/6117') as Record<string, unknown>
  const asn = client.normalizeMintsoftAsnFetchByIdResult('6117', { status: 200, data: body })
  assert.equal(asn?.externalAsnId, '6117')
  assert.equal(asn?.status, 'BOOKEDIN')
  assertLine(asn!.lines[0]!)

  const live = liveAsnBody()
  assert.deepEqual(keys(body), keys(live))
  assert.deepEqual(keys((body.Items as unknown[])[0]), keys(liveAsnItem()))
})

test('ASN list, both list readers', async () => {
  const rows = await call('GET', '/api/ASN/List?PageNo=1&Limit=100&IncludeASNItems=true') as Array<Record<string, unknown>>
  const forRecovery = client.normalizeMintsoftAsnListRowForRecovery(rows[0]!)
  const forBookedIn = normalizers.normalizeMintsoftAsn(rows[0]!)
  for (const asn of [forRecovery, forBookedIn]) {
    assert.equal(asn?.externalAsnId, '6117')
    assert.equal(asn?.status, 'BOOKEDIN')
    assertLine(asn!.lines[0]!)
  }
  const item = (rows[0]!.Items as unknown[])[0]
  for (const key of LIVE_ASN_ITEM_QUANTITY_KEYS) assert.ok(keys(item).includes(key), key)
  assert.deepEqual(keys(item), keys(liveAsnItem()))
})

function assertLine(line: NonNullable<ReturnType<typeof normalizers.normalizeMintsoftAsnLine>>) {
  assert.equal(line.externalLineId, '57449')
  assert.equal(line.sourceLineId, 'line-1')
  assert.equal(line.externalProductId, '501')
  assert.equal(line.sku, 'SKU-A')
  assert.equal(line.expectedQty, 12)
  assert.equal(line.receipt.kind, 'reported')
  assert.ok(line.receipt.kind === 'reported')
  assert.equal(line.receipt.arrivedAtWarehouseQty, 10)
  assert.equal(line.receipt.bookedIntoStockQty, 8)
}

test('ASN create', async () => {
  const answer = await call('PUT', '/api/ASN', {
    WarehouseId: 301, POReference: 'PO-FAKE-2', GoodsInType: 'Carton', Quantity: 1,
    Items: [{ SourceLineId: 'line-2', ProductId: 501, SKU: 'SKU-A', Quantity: 3 }],
  })
  assert.equal(client.readMintsoftAsnCreateResultId(answer), 6118)
})

test('returns (the fake and the connector agree; no live shape is recorded)', async () => {
  const records = await client.readMintsoftReturnsPaged(
    async (path) => ({ data: await call('GET', path) }),
    new Date('2026-04-01T00:00:00.000Z'),
  )
  assert.deepEqual(records.map(({ raw: _raw, ...record }) => record), [{
    externalReturnId: '77', externalWarehouseId: '301', sku: 'SKU-A', qty: 2,
    orderReference: 'SO-1', reason: 'Damaged', receivedAt: '2026-04-21T12:00:00.000Z',
  }])
})
