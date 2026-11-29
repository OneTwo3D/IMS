import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The warehouse-despatch record a whole-order push link carries (WmsDespatchApplication) and the no-refund close that reads it. Two halves:
 * the writer (one idempotent upsert per matched shipment, each caught alone, none for a split link or a link-less order) and the reader
 * (wmsSentScopeDespatched: a partly refunded line is covered by ordered minus the refunds the push could see). Mocked: no database, no network.
 */
type Row = Record<string, unknown>
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityInTransaction: async () => undefined, logActivityPersisted: async () => true } })

const CREATED = new Date('2026-11-01T10:00:00Z')

function writerClient(opts: { link?: Row | null; shipments?: Row[]; failOn?: string[] }) {
  const upserts: Row[] = []
  const queries: Row[] = []
  const client = {
    wmsOrderPushLink: { findUnique: async () => (opts.link === undefined ? { id: 'link-1', scopeVersion: 3, scopeMode: 'FULL', createdAt: CREATED, pushWarehouseId: 'wh-wms' } : opts.link) },
    salesOrder: { findUnique: async () => ({ shipFromWarehouseId: 'wh-wms' }) },
    shipment: { findMany: async (args: Row) => { queries.push(args); return opts.shipments ?? [] } },
    wmsDespatchApplication: {
      upsert: async (args: { where: { idempotencyKey: string } } & Row) => {
        if (opts.failOn?.includes(args.where.idempotencyKey)) throw new Error('boom')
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
  await recordWholeOrderDespatchApplications(client, 'so-1', ['s1', 's2'])
  assert.equal(upserts.length, 2)
  assert.deepEqual(upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s1', 'link-1:shipment:s2'])
  assert.deepEqual(upserts[0].create, { linkId: 'link-1', scopeVersion: 3, idempotencyKey: 'link-1:shipment:s1', shipmentIds: ['s1'] })
  assert.deepEqual(upserts[0].update, {})
})

test('writer: an already-SHIPPED shipment is recorded too (re-poll repairs a missing record), scoped to the warehouse and to after the link existed', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const { client, upserts, queries } = writerClient({ shipments: [{ id: 's-old' }] })
  await recordWholeOrderDespatchApplications(client, 'so-1', ['s1'])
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
    await recordWholeOrderDespatchApplications(client, 'so-1', ['s1', 's2', 's3'])
    assert.deepEqual(upserts.map((u) => (u.where as Row).idempotencyKey), ['link-1:shipment:s2', 'link-1:shipment:s3'])
  } finally { errors.mock.restore() }
})

test('writer: nothing is written for a split (MIXED) link or an order with no link', async () => {
  const { recordWholeOrderDespatchApplications } = await import('@/lib/fulfillment/external-fulfillment')
  const mixed = writerClient({ link: { id: 'link-1', scopeVersion: 1, scopeMode: 'MIXED', createdAt: CREATED, pushWarehouseId: 'wh-wms' }, shipments: [{ id: 'x' }] })
  await recordWholeOrderDespatchApplications(mixed.client, 'so-1', ['s1'])
  assert.equal(mixed.upserts.length, 0)
  const none = writerClient({ link: null })
  await recordWholeOrderDespatchApplications(none.client, 'so-1', ['s1'])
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
const link = (pushedAt: Date | null = PUSHED) => ({ id: 'link-1', scopeMode: 'FULL', scopeVersion: 1, sentLineSkus: { l1: { own: 'A', sent: 'A' } }, pushedAt, scopeLines: [] })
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
