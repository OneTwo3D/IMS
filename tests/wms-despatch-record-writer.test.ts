import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The warehouse-despatch record a whole-order push link carries (WmsDespatchApplication) and the no-refund close that reads it. Two halves:
 * the writer (one idempotent upsert per matched shipment, each caught alone, none for a split link or a link-less order) and the reader
 * (wmsSentScopeDespatched: a partly refunded line is covered by ordered minus the refunds the push could see). Mocked: no database, no network.
 */
type Row = Record<string, unknown>
mock.module('@/lib/db', { namedExports: { db: {} } })
const activity: Row[] = []
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Row) => { activity.push(entry) }, logActivityInTransaction: async () => undefined, logActivityPersisted: async () => true } })

const CREATED = new Date('2026-11-01T10:00:00Z')
const LINK = { id: 'link-1', scopeVersion: 3, scopeMode: 'FULL', externalOrderId: 'wo-2', pushWarehouseId: 'wh-wms' }

function writerClient(opts: { link?: Row | null; shipments?: Row[]; failOn?: string[]; failCode?: string; shipFrom?: string | null; episodeStart?: Date | null }) {
  const upserts: Row[] = []
  const queries: Row[] = []
  const client = {
    wmsOrderPushLink: { findUnique: async () => (opts.link === undefined ? LINK : opts.link) },
    salesOrder: { findUnique: async () => ({ shipFromWarehouseId: opts.shipFrom === undefined ? 'wh-wms' : opts.shipFrom }) },
    wmsOrderPushItem: { aggregate: async () => ({ _min: { createdAt: opts.episodeStart === undefined ? CREATED : opts.episodeStart } }) },
    shipment: { findMany: async (args: Row) => { queries.push(args); return opts.shipments ?? [] } },
    wmsDespatchApplication: {
      upsert: async (args: { where: { idempotencyKey: string } } & Row) => {
        if (opts.failOn?.includes(args.where.idempotencyKey)) throw Object.assign(new Error('boom'), opts.failCode ? { code: opts.failCode } : {})
        upserts.push(args)
        return {}
      },
    },
  }
  return { client: client as never, upserts, queries }
}

test('writer: one upsert per shipment, keyed link:shipment:id, at the link scope version', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const { client, upserts } = writerClient({})
  await recordWholeOrderDespatchApplications(client, 'so-1', ['s1', 's2'], 'wo-2')
  assert.equal(upserts.length, 2)
  assert.deepEqual(upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s1', 'link-1:shipment:s2'])
  assert.deepEqual(upserts[0].create, { linkId: 'link-1', scopeVersion: 3, idempotencyKey: 'link-1:shipment:s1', shipmentIds: ['s1'], externalOrderId: 'wo-2' })
  assert.deepEqual(upserts[0].update, { externalOrderId: 'wo-2' })
})

test('writer: an already-SHIPPED shipment is recorded too (re-poll repairs a missing record), scoped to the warehouse and to after the current warehouse order existed', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const { client, upserts, queries } = writerClient({ shipments: [{ id: 's-old' }] })
  await recordWholeOrderDespatchApplications(client, 'so-1', ['s1'], 'wo-2')
  assert.deepEqual(upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s1', 'link-1:shipment:s-old'])
  const where = queries[0].where as Row
  assert.equal(where.status, 'SHIPPED')
  assert.equal(where.warehouseId, 'wh-wms')
  assert.deepEqual(where.shippedAt, { gte: CREATED })
  assert.deepEqual(where.id, { notIn: ['s1'] })
})

test('writer: one failing upsert does not skip the rest', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const errors = mock.method(console, 'error', () => undefined)
  try {
    const { client, upserts } = writerClient({ failOn: ['link-1:shipment:s1'] })
    await recordWholeOrderDespatchApplications(client, 'so-1', ['s1', 's2', 's3'], 'wo-2')
    assert.deepEqual(upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s2', 'link-1:shipment:s3'])
  } finally { errors.mock.restore() }
})

test('writer: nothing is written for a split (MIXED) link or an order with no link', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const mixed = writerClient({ link: { ...LINK, scopeVersion: 1, scopeMode: 'MIXED' }, shipments: [{ id: 'x' }] })
  await recordWholeOrderDespatchApplications(mixed.client, 'so-1', ['s1'], 'wo-2')
  assert.equal(mixed.upserts.length, 0)
  const none = writerClient({ link: null })
  await recordWholeOrderDespatchApplications(none.client, 'so-1', ['s1'], 'wo-2')
  assert.equal(none.upserts.length, 0)
})

function readerClient(opts: { ordered: number; refunds: Array<{ createdAt: Date; qty: number }>; shippedQty: number }) {
  const refundQueries: Row[] = []
  const client = {
    salesOrderLine: { findMany: async () => [{ id: 'l1', productId: 'p1', qty: opts.ordered, fulfillmentRequirements: null }] },
    salesOrderRefund: {
      findMany: async (args: { where: { createdAt: { lte: Date } } }) => {
        refundQueries.push(args as never)
        return opts.refunds.filter((r) => r.createdAt <= args.where.createdAt.lte).map((r) => ({ lines: [{ salesOrderLineId: 'l1', qty: r.qty }] }))
      },
    },
    wmsDespatchApplication: { findMany: async () => [{ shipmentIds: ['s1'] }] },
    shipmentLine: { findMany: async () => [{ lineId: 'l1', productId: 'p1', qty: opts.shippedQty }] },
    product: { findMany: async () => [] },
  }
  return { client: client as never, refundQueries }
}

const PUSHED = new Date('2026-11-10T12:00:00Z')
const link = (pushedAt: Date | null = PUSHED) => ({ id: 'link-1', scopeMode: 'FULL', scopeVersion: 1, externalOrderId: 'wo-2', sentLineSkus: { l1: { own: 'A', sent: 'A' } }, pushedAt, scopeLines: [] })
const warn = () => mock.method(console, 'warn', () => undefined)

test('reader: a partly refunded line is covered by ordered minus the refund the push saw', async () => {
  const { wmsSentScopeDespatched } = await import('@/lib/domain/sales/allocation-service')
  const w = warn()
  try {
    const { client } = readerClient({ ordered: 5, refunds: [{ createdAt: new Date('2026-11-09T00:00:00Z'), qty: 2 }], shippedQty: 3 })
    assert.equal(await wmsSentScopeDespatched(client, link(), 'so-1'), true)
  } finally { w.mock.restore() }
})

test('reader: fail-safe, a refund recorded just before the send (the warehouse may not have seen it) is not subtracted, nor is one after it', async () => {
  const { wmsSentScopeDespatched } = await import('@/lib/domain/sales/allocation-service')
  const w = warn()
  try {
    const justBefore = readerClient({ ordered: 5, refunds: [{ createdAt: new Date(PUSHED.getTime() - 5_000), qty: 2 }], shippedQty: 3 })
    assert.equal(await wmsSentScopeDespatched(justBefore.client, link(), 'so-1'), false)
    const after = readerClient({ ordered: 5, refunds: [{ createdAt: new Date(PUSHED.getTime() + 60_000), qty: 2 }], shippedQty: 3 })
    assert.equal(await wmsSentScopeDespatched(after.client, link(), 'so-1'), false)
    const noPushTime = readerClient({ ordered: 5, refunds: [{ createdAt: new Date('2026-11-09T00:00:00Z'), qty: 2 }], shippedQty: 3 })
    assert.equal(await wmsSentScopeDespatched(noPushTime.client, link(null), 'so-1'), false)
  } finally { w.mock.restore() }
})

test('reader: units short of ordered minus refunded still refuse, and no refunds means the ordered quantity', async () => {
  const { wmsSentScopeDespatched } = await import('@/lib/domain/sales/allocation-service')
  const w = warn()
  try {
    const short = readerClient({ ordered: 5, refunds: [{ createdAt: new Date('2026-11-09T00:00:00Z'), qty: 2 }], shippedQty: 2 })
    assert.equal(await wmsSentScopeDespatched(short.client, link(), 'so-1'), false)
    const plain = readerClient({ ordered: 5, refunds: [], shippedQty: 5 })
    assert.equal(await wmsSentScopeDespatched(plain.client, link(), 'so-1'), true)
  } finally { w.mock.restore() }
})

test('writer: a unique violation is a success; any other failed write logs ONE warning for the despatch', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const errors = mock.method(console, 'error', () => undefined)
  try {
    activity.length = 0
    const dup = writerClient({ failOn: ['link-1:shipment:s1'], failCode: 'P2002' })
    await recordWholeOrderDespatchApplications(dup.client, 'so-1', ['s1', 's2'], 'wo-2')
    assert.equal(errors.mock.callCount(), 0, 'P2002 is the outcome wanted, not an error')
    assert.equal(activity.length, 0)
    const bad = writerClient({ failOn: ['link-1:shipment:s1', 'link-1:shipment:s2'] })
    await recordWholeOrderDespatchApplications(bad.client, 'so-1', ['s1', 's2', 's3'], 'wo-2')
    assert.equal(activity.length, 1)
    assert.equal(activity[0].level, 'WARNING')
    assert.equal(activity[0].entityId, 'so-1')
    assert.equal((activity[0].metadata as Row).failures, 2)
  } finally { errors.mock.restore() }
})

test('writer: a despatch of another warehouse order than the link holds records nothing (one WARNING); the despatch id is what is stamped', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  activity.length = 0
  const moved = writerClient({})
  await recordWholeOrderDespatchApplications(moved.client, 'so-1', ['s1'], 'wo-1')
  assert.equal(moved.upserts.length, 0)
  assert.equal(moved.queries.length, 0)
  assert.equal(activity.length, 1)
  assert.equal(activity[0].level, 'WARNING')
  const unknown = writerClient({})
  await recordWholeOrderDespatchApplications(unknown.client, 'so-1', ['s1'], null)
  assert.equal(unknown.upserts.length, 0)
})

test('writer: a link with no warehouse order, no warehouse, or no read-back of the order lines repairs nothing (only driven shipments are recorded)', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const noOrder = writerClient({ link: { ...LINK, externalOrderId: null }, shipments: [{ id: 'x' }] })
  await recordWholeOrderDespatchApplications(noOrder.client, 'so-1', ['s1'], 'wo-2')
  assert.equal(noOrder.upserts.length, 0)
  const noWarehouse = writerClient({ link: { ...LINK, pushWarehouseId: null }, shipFrom: null, shipments: [{ id: 'x' }] })
  await recordWholeOrderDespatchApplications(noWarehouse.client, 'so-1', ['s1'], 'wo-2')
  assert.deepEqual(noWarehouse.upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s1'])
  assert.equal(noWarehouse.queries.length, 0, 'no unscoped shipment query')
  const noItems = writerClient({ episodeStart: null, shipments: [{ id: 'x' }] })
  await recordWholeOrderDespatchApplications(noItems.client, 'so-1', ['s1'], 'wo-2')
  assert.deepEqual(noItems.upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s1'])
  assert.equal(noItems.queries.length, 0)
})

test('reader: the recorded sent quantity is used as it stands (a refund made or deleted since changes nothing), and the fallback stays fail-closed', async () => {
  const { wmsSentScopeDespatched } = await import('@/lib/domain/sales/allocation-service')
  const w = warn()
  try {
    const withQty = { ...link(), sentLineSkus: { l1: { own: 'A', sent: 'A', qty: 3 } } }
    // 5 ordered, 3 sent (a 2-unit refund preceded the send): shipped 3 covers; a refund row recorded long after the send is irrelevant.
    const a = readerClient({ ordered: 5, refunds: [{ createdAt: new Date(PUSHED.getTime() + 600_000), qty: 2 }], shippedQty: 3 })
    assert.equal(await wmsSentScopeDespatched(a.client, withQty, 'so-1'), true)
    assert.equal(a.refundQueries.length, 0, 'the refund table is not consulted when every line records its quantity')
    // The refund that lowered the sent quantity was deleted: ordered 5, sent 3 is still what the warehouse holds, shipped 2 does not cover.
    const b = readerClient({ ordered: 5, refunds: [], shippedQty: 2 })
    assert.equal(await wmsSentScopeDespatched(b.client, withQty, 'so-1'), false)
    // No externalOrderId on a whole-order link: nothing to prove against.
    const c = readerClient({ ordered: 5, refunds: [], shippedQty: 5 })
    assert.equal(await wmsSentScopeDespatched(c.client, { ...withQty, externalOrderId: null }, 'so-1'), false)
  } finally { w.mock.restore() }
})

test('sent-quantity record: ordered minus refunded per line (a fully refunded line is absent), and the stored JSON keeps qty through a parse', async () => {
  const { sentLineSkusOf } = await import('@/lib/domain/wms/order-push-sweep')
  const { parseSentLineSkus } = await import('@/lib/domain/wms/sku-rename-hold')
  const order = {
    lines: [
      { id: 'l1', sku: 'A', productId: 'p1', qty: 5, taxForeign: 0, totalForeign: 10, description: 'W' },
      { id: 'l2', sku: 'B', productId: 'p2', qty: 2, taxForeign: 0, totalForeign: 10, description: 'X' },
    ],
    refunds: [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }, { salesOrderLineId: 'l2', qty: 2 }] }],
  }
  const record = sentLineSkusOf(order as never)
  assert.deepEqual(record, { l1: { own: 'A', sent: 'A', qty: 3 } })
  assert.deepEqual(parseSentLineSkus(record), record)
  assert.deepEqual(parseSentLineSkus({ l1: { own: 'A', sent: 'A', qty: -1 } }), { l1: { own: 'A', sent: 'A' } }, 'an invalid quantity is dropped, so the reader falls back fail-closed')
})
