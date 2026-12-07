import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { WmsOrderPushInput } from '@/lib/connectors/wms/types'

/**
 * Mintsoft explodes a bundle SKU into component rows on CREATE but refuses it on an existing order (PUT /Items answers HTTP 200 Success:false
 * "Invalid ProductId!"). An amendment therefore adds the components, adds/updates go before deletes, and a failed add sends no delete. Doubles only.
 */

let itemRows: Array<{ ID: number; SKU: string; Quantity: number }> = []
let writes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = []
type WriteRecord = typeof writes
let refuseSku: string | null = null
let transportFailSku: string | null = null
let refuseDelete = false
let bundleReads = 0
let headerPosts = 0
let bundleAnswer: { status?: number; data?: unknown; error?: string } = {
  data: { ID: 322271, SKU: 'K', Components: [{ SKU: 'A', ProductId: 1, Quantity: 1 }, { SKU: 'B', ProductId: 2, Quantity: 3 }] },
}

mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    getMintsoftSettings: async () => ({ mintsoft_client_id: '5', mintsoft_courier_service_map: '', mintsoft_default_courier_service_id: '', mintsoft_admin_order_url_template: 'https://wms.example/Order/{id}' }),
    MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE: 'https://wms.example/Order/{id}',
    parseMintsoftPositiveId: (value: string | null | undefined): number | null => {
      const trimmed = (value ?? '').trim()
      return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : null
    },
  },
})

mock.module('@/lib/connectors/mintsoft/api/client', {
  namedExports: {
    mintsoftRequest: async (path: string, init?: { method?: string; body?: string }) => {
      const pathname = path.split('?')[0]
      const method = init?.method ?? 'GET'
      if (pathname === '/api/Product/322271/Bundle') { bundleReads += 1; return { data: null, status: 200, ...bundleAnswer } }
      if (pathname === '/api/Order/900' && method === 'GET') return { data: { ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', OrderStatusId: 1, ClientId: 5 }, status: 200 }
      if (pathname === '/api/Order/900' && method === 'POST') headerPosts += 1
      if (pathname === '/api/Order/900' && method === 'POST') return { data: { Success: true, OrderId: 900 }, status: 200 }
      if (pathname.startsWith('/api/Order/900/Items')) {
        if (method === 'GET') return { data: itemRows, status: 200 }
        const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
        writes.push({ method, path: pathname, body })
        if (method === 'DELETE' && refuseDelete) return { data: { Success: false, Message: 'Cannot delete' }, status: 200 }
        if (body && body.SKU === transportFailSku) return { data: null, error: 'Mintsoft request failed with status 500', status: 500 }
        if (body && body.SKU === refuseSku) return { data: { Success: false, Message: 'Invalid ProductId!' }, status: 200 }
        return { data: { Success: true }, status: 200 }
      }
      throw new Error(`Unexpected Mintsoft path: ${method} ${path}`)
    },
  },
})

const line = (sku: string, quantity: number, extra: Record<string, unknown> = {}) => ({ sku, quantity, unitPriceExVat: 10, unitPriceVat: 2, description: sku, ...extra })
const KIT = line('K', 1, { kit: { components: [{ sku: 'A', perUnit: 1 }, { sku: 'B', perUnit: 2 }] } })

function input(lines: WmsOrderPushInput['lines']): WmsOrderPushInput {
  return {
    orderNumber: 'WC-1001', externalReference: 'REF-1001', externalWarehouseId: '3', currency: 'GBP', email: 'a@example.com', phone: null, vatNumber: null, comments: null,
    courierService: 'Royal Mail', totalVat: 0, shippingExVat: 0, shippingVat: 0, discountExVat: 0, discountVat: 0, lines,
    shippingAddress: { firstName: 'A', lastName: 'B', company: '', address1: '1 St', address2: '', town: 'T', county: '', postCode: 'PC1', country: 'GB' },
  }
}

async function amend(lines: WmsOrderPushInput['lines'], rows: typeof itemRows) {
  itemRows = rows
  writes = []
  const { updateMintsoftOrder } = await import('@/lib/connectors/mintsoft/api/order-push')
  return updateMintsoftOrder('900', input(lines))
}

test('a kit re-added on an existing order sends the components (never the kit SKU), adds first, the delete last', async () => {
  const result = await amend([KIT], [{ ID: 7, SKU: 'STALE', Quantity: 1 }])
  assert.equal(result.updated, true)
  assert.deepEqual(writes.map((w) => `${w.method} ${w.body?.SKU ?? w.path.split('/').pop()}`), ['PUT A', 'PUT B', 'DELETE 7'])
  assert.equal(writes.some((w) => w.body?.SKU === 'K'), false)
  assert.deepEqual(writes.filter((w) => w.method === 'PUT').map((w) => w.body?.Quantity), [1, 2])
})

test('Success:false "Invalid ProductId!" on an add fails the amendment and NO delete is sent', async () => {
  refuseSku = 'B'
  try {
    await assert.rejects(() => amend([KIT], [{ ID: 7, SKU: 'STALE', Quantity: 1 }]), /Invalid ProductId!/)
  } finally { refuseSku = null }
  assert.equal(writes.some((w) => w.method === 'DELETE'), false)
  assert.deepEqual(writes.map((w) => w.method), ['PUT', 'PUT'])
})

test('a transport failure on an add (ambiguous) also sends no delete', async () => {
  transportFailSku = 'A'
  try {
    await assert.rejects(() => amend([KIT], [{ ID: 7, SKU: 'STALE', Quantity: 1 }]))
  } finally { transportFailSku = null }
  assert.equal(writes.some((w) => w.method === 'DELETE'), false)
})

test('a refused UPDATE sends no delete either', async () => {
  refuseSku = 'A'
  try {
    await assert.rejects(() => amend([line('A', 3)], [{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'A', Quantity: 1 }]), /Invalid ProductId!/)
  } finally { refuseSku = null }
  assert.deepEqual(writes.map((w) => w.method), ['POST'])
})

const KIT_ID = line('K', 1, { kit: { externalProductId: '322271', components: [{ sku: 'IMS-FLAT', perUnit: 9 }] } })

test('a linked kit is diffed at component level against MINTSOFT\'s own recipe (not IMS\'s), never sent as a kit SKU, and re-running on the post-add rows writes nothing', async () => {
  bundleReads = 0
  // First pass: the order holds nothing of the kit. Mintsoft's recipe is A x1 + B x3.
  await amend([KIT_ID], [{ ID: 13, SKU: 'GONE', Quantity: 1 }])
  assert.deepEqual(writes.map((w) => `${w.method} ${w.body?.SKU ?? w.path.split('/').pop()}`), ['PUT A', 'PUT B', 'DELETE 13'])
  assert.deepEqual(writes.filter((w) => w.method === 'PUT').map((w) => w.body?.Quantity), [1, 3])
  assert.ok(writes.every((w) => w.body?.SKU !== 'K' && w.body?.SKU !== 'IMS-FLAT'))
  // each component add carries its Mintsoft ProductId from the Bundle read, with the SKU
  assert.deepEqual(writes.filter((w) => w.method === 'PUT').map((w) => w.body?.ProductId), [1, 2])
  assert.equal(bundleReads, 1)
  // Second pass against the rows the first one produced: converged, no write at all (so a repeat can never add a kit twice).
  await amend([KIT_ID], [{ ID: 21, SKU: 'A', Quantity: 1 }, { ID: 22, SKU: 'B', Quantity: 3 }])
  assert.deepEqual(writes, [])
})

test('an identical header (same digest) is not posted again: still unbundled it writes nothing; a CHANGED header is posted again once; once the bundle exists the items apply with no header re-post', async () => {
  const original = bundleAnswer
  try {
    bundleAnswer = { status: 404, error: 'Mintsoft request failed with status 404' }
    itemRows = [{ ID: 13, SKU: 'GONE', Quantity: 1 }]
    writes = []
    headerPosts = 0
    const { updateMintsoftOrder } = await import('@/lib/connectors/mintsoft/api/order-push')
    const first = await updateMintsoftOrder('900', input([KIT_ID]))
    assert.equal(headerPosts, 1)
    assert.equal(first.headerPosted, true)
    const digest = first.headerDigest
    assert.match(String(digest), /^[0-9a-f]{64}$/)
    assert.deepEqual(writes, [])
    const held = await updateMintsoftOrder('900', { ...input([KIT_ID]), skipHeaderIfDigest: digest })
    assert.equal(held.headerPosted, false)
    assert.match(String(held.itemsNotApplied), /not a bundle in Mintsoft/)
    assert.equal(headerPosts, 1, 'no header re-post')
    assert.deepEqual(writes, [])
    // a different header (the address changed): posted again, with a new digest
    const edited = { ...input([KIT_ID]), shippingAddress: { ...input([KIT_ID]).shippingAddress, address1: '2 Other St' }, skipHeaderIfDigest: digest }
    const changed = await updateMintsoftOrder('900', edited)
    assert.equal(changed.headerPosted, true)
    assert.equal(headerPosts, 2)
    assert.notEqual(changed.headerDigest, digest)
    bundleAnswer = original
    writes = []
    const applied = await updateMintsoftOrder('900', { ...input([KIT_ID]), skipHeaderIfDigest: digest })
    assert.equal(applied.itemsNotApplied, undefined)
    assert.equal(applied.headerPosted, false)
    assert.equal(headerPosts, 2, 'still no header re-post')
    assert.deepEqual(writes.map((w) => `${w.method} ${w.body?.SKU ?? w.path.split('/').pop()}`), ['PUT A', 'PUT B', 'DELETE 13'])
  } finally { bundleAnswer = original }
})

test('a failed LATER write followed by a rerun never adds the kit twice (the kit rows already match, so only the failing write is retried)', async () => {
  const rows = [{ ID: 21, SKU: 'A', Quantity: 1 }, { ID: 22, SKU: 'B', Quantity: 3 }]
  refuseSku = 'X'
  try {
    for (let pass = 0; pass < 3; pass += 1) {
      await assert.rejects(() => amend([KIT_ID, line('X', 1)], rows), /Invalid ProductId!/)
      assert.deepEqual(writes.map((w) => `${w.method} ${w.body?.SKU}`), ['PUT X'], 'only the refused write is repeated; no kit row is added')
    }
  } finally { refuseSku = null }
})

test('a linked kit whose Mintsoft recipe cannot be read refuses the amendment before ANY write; an unreadable bundle is operator-visible, a failed read is a plain retry', async () => {
  const { WmsAmendmentNotSentError } = await import('@/lib/connectors/wms/courier-form')
  const original = bundleAnswer
  try {
    for (const [answer, visible] of [
      [{ error: 'Mintsoft request failed with status 500', status: 500 }, false],
      [{ data: { ID: 322271, SKU: 'K', Components: [{ SKU: 'A', Quantity: 1 }, { Quantity: 2 }] } }, true],
    ] as const) {
      bundleAnswer = answer
      const error = await amend([{ ...KIT_ID, kit: { externalProductId: '322271' } }], [{ ID: 13, SKU: 'GONE', Quantity: 1 }]).then(() => null, (e: unknown) => e)
      assert.ok(error instanceof WmsAmendmentNotSentError)
      assert.equal((error as InstanceType<typeof WmsAmendmentNotSentError>).operatorVisible, visible)
      assert.match((error as Error).message, /Mintsoft recipe of kit K/)
      assert.deepEqual(writes, [])
    }
  } finally { bundleAnswer = original }
})

test('a LINKED kit whose Mintsoft product is NOT a bundle (404 or nothing) sends the HEADER only and NO item write of any kind, and says so; an UNLINKED kit keeps the pinned recipe', async () => {
  const original = bundleAnswer
  try {
    for (const answer of [{ status: 404, error: 'Mintsoft request failed with status 404' }, { data: {} }]) {
      bundleAnswer = answer
      // a plain line that WOULD change (A 1 -> 2), a stale row that WOULD be deleted, and the kit: none of it is written
      headerPosts = 0
      const result = await amend([KIT_ID, line('A', 2)], [{ ID: 13, SKU: 'GONE', Quantity: 1 }, { ID: 14, SKU: 'A', Quantity: 1 }])
      assert.equal(result.updated, true)
      assert.equal(result.itemsReconciled, undefined)
      assert.match(String(result.itemsNotApplied), /^Mintsoft product 322271 linked to kit K is not a bundle in Mintsoft \(yet\): create the bundle in Mintsoft or link the kit to its Mintsoft bundle\./)
      assert.equal(headerPosts, 1, 'the header change is sent')
      assert.deepEqual(writes, [], 'no item add, update or delete is sent')
    }
    // a bundle that is readable on the same order is not held back
    bundleAnswer = original
    const ok = await amend([KIT_ID], [])
    assert.equal(ok.itemsNotApplied, undefined)
    assert.ok(writes.some((w) => w.method === 'PUT'))
    // a failed read (transient) still refuses the whole amendment: nothing is sent, header included
    bundleAnswer = { error: 'Mintsoft request failed with status 500', status: 500 }
    headerPosts = 0
    await assert.rejects(() => amend([KIT_ID], []), /Mintsoft recipe of kit K/)
    assert.deepEqual(writes, [])
    assert.equal(headerPosts, 0)
    bundleAnswer = original
    // unlinked kit: pinned recipe, no Bundle read
    const reads = bundleReads
    await amend([KIT], [])
    assert.deepEqual((writes as WriteRecord).map((w) => w.body?.SKU), ['A', 'B'])
    assert.equal(bundleReads, reads)
  } finally { bundleAnswer = original }
})

test('duplicate rows that already add up to the wanted total are left alone: kits sharing a component converge to NO write on the second run', async () => {
  // Two kits share component A: K (A x1 + B x3) and K2 (A x1). Mintsoft keeps one row per source: A 1 + A 1, B 3.
  bundleAnswer = { data: { ID: 322271, SKU: 'K', Components: [{ SKU: 'A', ProductId: 1, Quantity: 1 }, { SKU: 'B', ProductId: 2, Quantity: 3 }] } }
  const K2 = line('K2', 1, { kit: { components: [{ sku: 'A', perUnit: 1 }] } })
  await amend([KIT_ID, K2], [])
  assert.deepEqual(writes.filter((w) => w.method === 'PUT').map((w) => `${w.body?.SKU}x${w.body?.Quantity}`), ['Ax2', 'Bx3'])
  await amend([KIT_ID, K2], [{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'A', Quantity: 1 }, { ID: 3, SKU: 'B', Quantity: 3 }])
  assert.deepEqual(writes, [], 'no consolidation of rows whose total already matches')
})

test('a DELETE answered 200 Success:false is a failure (the pass throws), like a refused add', async () => {
  refuseDelete = true
  try {
    await assert.rejects(() => amend([line('A', 1)], [{ ID: 1, SKU: 'A', Quantity: 1 }, { ID: 2, SKU: 'GONE', Quantity: 1 }]), /refused the delete of item 2: Cannot delete/)
  } finally { refuseDelete = false }
})

test('an UNLINKED kit adds the pinned IMS components: no ProductId, never the kit SKU', async () => {
  await amend([KIT], [])
  assert.deepEqual(writes.map((w) => w.body?.SKU), ['A', 'B'])
  assert.ok(writes.every((w) => w.body?.ProductId === undefined))
})

test('attachKitRecipesForAmendment: product id preferred, recipe the fallback, neither refuses; no kit no lookup; refunded kit needs nothing', async () => {
  const { attachKitRecipesForAmendment } = await import('@/lib/domain/wms/order-push-sweep')
  const mk = (id: string, sku: string, productId: string, snapshot: unknown, type = 'KIT') => ({ id, sku, productId, qty: 1, taxForeign: 0, totalForeign: 10, description: sku, fulfillmentRequirements: snapshot, product: { type, sku } })
  const snap = (productId: string, reqs: Array<[string, string]>) => ({ version: 1, productId, graphVersion: 1, capturedAt: '2026-01-01T00:00:00.000Z', requirements: reqs.map(([p, f]) => ({ productId: p, factor: f })) })
  const order = { lines: [mk('l1', 'K', 'pk', snap('pk', [['pa', '1'], ['pb', '2']])), mk('l2', 'P', 'pp', null, 'SIMPLE')], skuRemap: undefined, sentSkuByLine: undefined } as never
  let lookups = 0
  const mkLookup = (links: Record<string, string>, skus: Record<string, string>) => async () => { lookups += 1; return { skuByProduct: new Map(Object.entries(skus)), externalIdByKitProduct: new Map(Object.entries(links)) } }
  const both = await attachKitRecipesForAmendment(order, input([line('K', 2), line('P', 1)]), 'mintsoft', mkLookup({ pk: '322271' }, { pa: 'A', pb: 'B' }))
  assert.deepEqual(both.lines[0]!.kit, { externalProductId: '322271', components: [{ sku: 'A', perUnit: 1 }, { sku: 'B', perUnit: 2 }] })
  assert.equal(both.lines[1]!.kit, undefined)
  // no product id known: the components are the fallback
  const fallback = await attachKitRecipesForAmendment(order, input([line('K', 2)]), 'mintsoft', mkLookup({}, { pa: 'A', pb: 'B' }))
  assert.deepEqual(fallback.lines[0]!.kit, { components: [{ sku: 'A', perUnit: 1 }, { sku: 'B', perUnit: 2 }] })
  // a non-numeric id is not a product id
  const junk = await attachKitRecipesForAmendment(order, input([line('K', 2)]), 'mintsoft', mkLookup({ pk: 'abc' }, { pa: 'A', pb: 'B' }))
  assert.equal(junk.lines[0]!.kit?.externalProductId, undefined)
  // product id known, recipe unreadable: still fine (the warehouse uses its own recipe)
  const bad = { lines: [mk('l1', 'K', 'pk', { version: 99, nonsense: true })], skuRemap: undefined, sentSkuByLine: undefined } as never
  const idOnly = await attachKitRecipesForAmendment(bad, input([line('K', 1)]), 'mintsoft', mkLookup({ pk: '322271' }, {}))
  assert.deepEqual(idOnly.lines[0]!.kit, { externalProductId: '322271' })
  // neither: refused
  await assert.rejects(() => attachKitRecipesForAmendment(bad, input([line('K', 1)]), 'mintsoft', mkLookup({}, {})), /no known warehouse product id and no readable pinned recipe/)
  await assert.rejects(() => attachKitRecipesForAmendment(order, input([line('K', 1)]), 'mintsoft', mkLookup({}, {})), /no readable pinned recipe/)
  // a kit refunded to nothing is not in the payload: no lookup
  lookups = 0
  const refunded = await attachKitRecipesForAmendment(order, input([line('P', 1)]), 'mintsoft', mkLookup({}, {}))
  assert.equal(lookups, 0)
  assert.equal(refunded.lines[0]!.kit, undefined)
})
