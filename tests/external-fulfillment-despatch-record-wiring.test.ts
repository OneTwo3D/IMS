import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * applyExternalFulfillmentUpdate -> recordWholeOrderDespatchApplications: a WMS despatch records the shipments it drove (and repairs the ones already shipped
 * in the current warehouse order), a storefront completion records nothing, a re-poll writes the record again, and a record that cannot be written never fails
 * the despatch (one WARNING is logged). Mocked: no database, no network.
 */
type Row = Record<string, unknown>
const state = {
  order: { id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: 'WC-1', status: 'ALLOCATED', refundStatus: 'NONE', shipFromWarehouseId: 'wh-wms' } as Row,
  shipments: [] as Row[],
  transitions: [] as Array<[string, string]>,
  activity: [] as Row[],
  upserts: [] as Row[],
  linkReadFails: false,
  upsertFails: new Set<string>(),
}
const LINK = { id: 'link-1', scopeVersion: 1, scopeMode: 'FULL', externalOrderId: 'wo-2', pushWarehouseId: 'wh-wms' }

mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Row) => { state.activity.push(entry) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      wmsOrderPushLink: {
        // Only the writer's own read (it selects the warehouse order and scope version together) fails when asked to.
        findUnique: async (args: { select?: Row }) => {
          if (state.linkReadFails && args.select?.externalOrderId && args.select?.scopeVersion && args.select?.scopeMode) throw new Error('link read boom')
          return { ...LINK }
        },
      },
      wmsOrderPushItem: { aggregate: async () => ({ _min: { createdAt: new Date('2026-11-01T00:00:00Z') } }) },
      wmsDespatchApplication: {
        upsert: async (args: { where: { idempotencyKey: string } } & Row) => {
          if (state.upsertFails.has(args.where.idempotencyKey)) throw new Error('write boom')
          state.upserts.push(args)
          return {}
        },
      },
      salesOrder: { findUnique: async () => ({ ...state.order }), findFirst: async () => ({ ...state.order }) },
      salesOrderLine: { count: async () => 1, findMany: async () => [] },
      shipmentLine: { findMany: async () => [] },
      salesOrderRefundLine: { findMany: async () => [] },
      stockMovement: { findMany: async () => [] },
      orderAllocation: { count: async () => 1 },
      shipment: {
        count: async () => state.shipments.length,
        // The despatch's own read (open shipments) and the writer's repair read (already SHIPPED) go through the same table.
        findMany: async (args: { where?: { status?: unknown } }) => (args.where?.status === 'SHIPPED'
          ? state.shipments.filter((row) => row.status === 'SHIPPED').map((row) => ({ id: row.id }))
          : state.shipments.filter((row) => row.status !== 'SHIPPED').map((row) => ({ ...row }))),
      },
    },
  },
})
mock.module('@/app/actions/allocation', {
  namedExports: {
    autoAllocateOrder: async () => ({ success: true, allocationCount: 1, unallocatedQty: 0 }),
    confirmAllocations: async () => ({ success: true }),
    updateShipmentStatus: async (shipmentId: string, target: string) => {
      state.transitions.push([shipmentId, target])
      const row = state.shipments.find((s) => s.id === shipmentId)
      if (row) row.status = target
      return { success: true }
    },
  },
})
mock.module('@/lib/products/kit-fulfillment', { namedExports: { loadFulfillmentProductGraph: async () => new Map(), expandFulfillmentRequirementsDecimal: () => [] } })

function reset(shipments: Row[]) {
  state.shipments = shipments
  state.transitions = []
  state.activity = []
  state.upserts = []
  state.linkReadFails = false
  state.upsertFails = new Set()
}
async function apply(source: 'mintsoft' | 'woocommerce', despatchExternalOrderId: string | null = 'wo-2') {
  const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
  return applyExternalFulfillmentUpdate({ source, lookup: { orderId: 'so-1' }, targetShipmentStatus: 'SHIPPED', ...(source === 'mintsoft' ? { despatchExternalOrderId } : {}) })
}
const keysOf = () => state.upserts.map((u) => (u.where as { idempotencyKey: string }).idempotencyKey)

test('a Mintsoft despatch records every shipment it drove to SHIPPED against the link, stamped with the warehouse order', async () => {
  reset([{ id: 'shp-a', status: 'PACKED', warehouseId: 'wh-wms' }, { id: 'shp-b', status: 'PICKING', warehouseId: 'wh-wms' }])
  assert.deepEqual(await apply('mintsoft'), { success: true })
  assert.deepEqual(keysOf().sort(), ['link-1:shipment:shp-a', 'link-1:shipment:shp-b'])
  assert.ok(state.upserts.every((u) => (u.create as Row).externalOrderId === 'wo-2'))
})

test('a re-poll of a despatch whose shipments are already SHIPPED writes the lost record again', async () => {
  reset([{ id: 'shp-a', status: 'SHIPPED', warehouseId: 'wh-wms' }, { id: 'shp-b', status: 'PACKED', warehouseId: 'wh-wms' }])
  await apply('mintsoft')
  assert.deepEqual(keysOf().sort(), ['link-1:shipment:shp-a', 'link-1:shipment:shp-b'])
})

test('a storefront-sourced completion records nothing against the warehouse link', async () => {
  reset([{ id: 'shp-a', status: 'PACKED', warehouseId: 'wh-wms' }])
  assert.deepEqual(await apply('woocommerce'), { success: true })
  assert.deepEqual(state.upserts, [])
})

test('a record that cannot be written (link unreadable, or a write failing mid-batch) never fails the despatch and logs one WARNING', async () => {
  const errors = mock.method(console, 'error', () => undefined)
  try {
    reset([{ id: 'shp-a', status: 'PACKED', warehouseId: 'wh-wms' }, { id: 'shp-b', status: 'PACKED', warehouseId: 'wh-wms' }])
    state.linkReadFails = true
    assert.deepEqual(await apply('mintsoft'), { success: true })
    assert.deepEqual(state.transitions.map(([id]) => id).sort(), ['shp-a', 'shp-b'], 'the shipments still shipped')
    assert.equal(state.activity.filter((a) => a.action === 'wms_despatch_record_failed').length, 1)

    reset([{ id: 'shp-a', status: 'PACKED', warehouseId: 'wh-wms' }, { id: 'shp-b', status: 'PACKED', warehouseId: 'wh-wms' }])
    state.upsertFails = new Set(['link-1:shipment:shp-a'])
    assert.deepEqual(await apply('mintsoft'), { success: true })
    assert.deepEqual(keysOf(), ['link-1:shipment:shp-b'], 'the later shipment is still recorded')
    const warnings = state.activity.filter((a) => a.action === 'wms_despatch_record_failed')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]!.level, 'WARNING')
  } finally { errors.mock.restore() }
})

test('a despatch of an EARLIER warehouse order (the link moved on while it was applied), or one that does not say, records nothing and logs a WARNING; the despatch still succeeds', async () => {
  const errors = mock.method(console, 'error', () => undefined)
  try {
    for (const claimed of ['wo-1', null]) {
      reset([{ id: 'shp-a', status: 'PACKED', warehouseId: 'wh-wms' }])
      assert.deepEqual(await apply('mintsoft', claimed), { success: true })
      assert.deepEqual(state.upserts, [], `nothing recorded for ${String(claimed)}`)
      assert.equal(state.activity.filter((a) => a.action === 'wms_despatch_record_failed').length, 1)
    }
  } finally { errors.mock.restore() }
})
