import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Full checkDeliveryStatus() path for SHIPPED orders that have NO tracking number. With the shopping-connector source the linked
 * WooCommerce order's status is read; only a Woo status of `delivered` advances the order. TrackShip is never asked about a null number.
 */

type Order = {
  id: string
  externalOrderNumber: string
  status: string
  trackingNumber: string | null
  shipments: Array<{ status: string; trackingNumber: string | null; shippedAt?: Date | null }>
  shippedAt?: Date | null
  wooId: number | null
}

let source = 'woocommerce'
let orders: Order[] = []
let wooStatus = new Map<number, string>()
const wooReads: string[] = []
const transitions: string[] = []
const trackShipCalls: unknown[] = []
let findManyCalls = 0

type Where = {
  status?: string
  trackingNumber?: null | { not: null }
  shippedAt?: { gte: Date }
  shipments?: { none?: ShipmentWhere; some?: ShipmentWhere }
  shoppingLinks?: { some?: unknown }
  OR?: Array<Record<string, unknown>>
}
type ShipmentWhere = { status: string; trackingNumber?: { not: null }; shippedAt?: { gte?: Date; not?: null } }

function shipmentMatches(s: Order['shipments'][number], w: ShipmentWhere): boolean {
  if (s.status !== w.status) return false
  if (w.trackingNumber && s.trackingNumber === null) return false
  if (w.shippedAt?.not === null && !s.shippedAt) return false
  if (w.shippedAt?.gte && !(s.shippedAt && s.shippedAt >= w.shippedAt.gte)) return false
  return true
}

function matches(o: Order, w: Record<string, unknown>): boolean {
  const where = w as Where
  if (where.status && o.status !== where.status) return false
  if ('trackingNumber' in where) {
    if (where.trackingNumber === null && o.trackingNumber !== null) return false
    if ((where.trackingNumber as { not: null } | null)?.not === null && o.trackingNumber === null) return false
  }
  if (where.shippedAt && !(o.shippedAt && o.shippedAt >= where.shippedAt.gte)) return false
  const { none, some } = where.shipments ?? {}
  if (none && o.shipments.some((s) => shipmentMatches(s, none))) return false
  if (some && !o.shipments.some((s) => shipmentMatches(s, some))) return false
  if (where.OR && !where.OR.some((branch) => matches(o, branch))) return false
  if (where.shoppingLinks?.some && o.wooId === null) return false
  return true
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findMany: async () => [
          { key: 'delivery_tracking_enabled', value: 'true' },
          { key: 'delivery_tracking_source', value: source },
          { key: 'trackship_api_key', value: 'key' },
        ],
      },
      salesOrder: {
        findMany: async (args: { where: Record<string, unknown>; take?: number; cursor?: { id: string }; skip?: number }) => {
          findManyCalls++
          let rows = orders.filter((o) => matches(o, args.where)).sort((a, b) => a.id.localeCompare(b.id))
          if (args.cursor) rows = rows.slice(rows.findIndex((r) => r.id === args.cursor!.id) + (args.skip ?? 0))
          if (args.take) rows = rows.slice(0, args.take)
          return rows.map((o) => ({
            id: o.id,
            externalOrderNumber: o.externalOrderNumber,
            trackingNumber: o.trackingNumber,
            shippingService: 'Royal Mail',
            shipments: o.shipments.filter((s) => s.status === 'SHIPPED' && s.trackingNumber !== null).map((s, i) => ({ id: `${o.id}-s${i}`, ...s, shippingService: 'Royal Mail' })),
          }))
        },
      },
      shoppingOrderLink: {
        findFirst: async ({ where }: { where: { orderId: string } }) => {
          const o = orders.find((x) => x.id === where.orderId)
          return o?.wooId ? { externalOrderId: String(o.wooId) } : null
        },
      },
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: { getWcCredentials: async () => ({ url: 'https://shop.test', key: 'k', secret: 's' }) },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async (url: string) => {
      if (String(url).includes('trackship.com')) throw new Error('unexpected')
      const id = Number(String(url).split('/orders/')[1])
      wooReads.push(String(id))
      return { ok: true, json: async () => ({ status: wooStatus.get(id) ?? 'processing', meta_data: [] }) }
    },
  },
})
mock.module('@/lib/shopping', {
  namedExports: {
    getOrderDeliveryStatus: async (orderId: string, opts?: { strictDeliveredOnly?: boolean }) => {
      const { getWcDeliveryStatusForSalesOrder } = await import('@/lib/connectors/woocommerce/delivery')
      return getWcDeliveryStatusForSalesOrder(orderId, opts)
    },
  },
})
mock.module('@/app/actions/sales', {
  namedExports: {
    applySalesOrderStatusTransition: async (id: string) => { transitions.push(id); return { success: true } },
  },
})

const DAY = 24 * 60 * 60 * 1000
const ago = (days: number) => new Date(Date.now() - days * DAY)
function recent(days = 1) { return { status: 'SHIPPED', trackingNumber: null, shippedAt: ago(days) } }

const realFetch = globalThis.fetch
test.beforeEach(() => {
  source = 'woocommerce'
  wooReads.length = 0
  transitions.length = 0
  trackShipCalls.length = 0
  findManyCalls = 0
  globalThis.fetch = (async (...a: unknown[]) => { trackShipCalls.push(a); throw new Error('no network') }) as typeof fetch
  orders = [
    { id: 'a-del', externalOrderNumber: '1', status: 'SHIPPED', trackingNumber: null, shipments: [recent()], wooId: 101 },
    { id: 'b-notdel', externalOrderNumber: '2', status: 'SHIPPED', trackingNumber: null, shipments: [recent()], wooId: 102 },
    { id: 'c-completed', externalOrderNumber: '3', status: 'SHIPPED', trackingNumber: null, shipments: [recent()], wooId: 103 },
    { id: 'd-nonwoo', externalOrderNumber: '4', status: 'SHIPPED', trackingNumber: null, shipments: [recent()], wooId: null },
  ]
  wooStatus = new Map([[101, 'delivered'], [102, 'processing'], [103, 'completed']])
})
test.afterEach(() => { globalThis.fetch = realFetch })

test('shipped Woo order without tracking: Woo delivered advances to DELIVERED; others stay SHIPPED', async () => {
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  const result = await checkDeliveryStatus()
  assert.deepEqual(transitions, ['a-del'])
  assert.equal(result.delivered, 1)
  assert.equal(result.checked, 3)
  // Read-only towards Woo, and the non-Woo order was never looked up.
  assert.deepEqual(wooReads.sort(), ['101', '102', '103'])
  assert.equal(trackShipCalls.length, 0)
})

test('Woo "completed" alone is not delivery evidence for an order without tracking', async () => {
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  await checkDeliveryStatus()
  assert.ok(!transitions.includes('c-completed'))
})

test('tracked orders keep the old behaviour (completed counts as delivered)', async () => {
  orders = [{ id: 't1', externalOrderNumber: '9', status: 'SHIPPED', trackingNumber: 'RM1', shipments: [recent()], wooId: 201 }]
  wooStatus = new Map([[201, 'completed']])
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  const result = await checkDeliveryStatus()
  assert.deepEqual(transitions, ['t1'])
  assert.equal(result.delivered, 1)
})

test('TrackShip source never sends a null tracking number and leaves untracked orders alone', async () => {
  source = 'trackship'
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  const result = await checkDeliveryStatus()
  assert.equal(trackShipCalls.length, 0)
  assert.deepEqual(transitions, [])
  assert.deepEqual(wooReads, [])
  assert.equal(result.checked, 0)
})

test('the untracked read is paged', async () => {
  orders = Array.from({ length: 450 }, (_, i) => ({
    id: `o${String(i).padStart(4, '0')}`, externalOrderNumber: String(i), status: 'SHIPPED', trackingNumber: null, shipments: [recent()], wooId: 1000 + i,
  }))
  wooStatus = new Map()
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  const result = await checkDeliveryStatus()
  assert.equal(result.checked, 450)
  assert.ok(findManyCalls >= 4) // 1 tracked read + 3 pages of 200
})

test('an untracked order shipped 46 days ago is not read, one shipped 44 days ago is', async () => {
  orders = [
    { id: 'old', externalOrderNumber: '1', status: 'SHIPPED', trackingNumber: null, shipments: [recent(46)], wooId: 301 },
    { id: 'fresh', externalOrderNumber: '2', status: 'SHIPPED', trackingNumber: null, shipments: [recent(44)], wooId: 302 },
  ]
  wooStatus = new Map([[301, 'delivered'], [302, 'delivered']])
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  await checkDeliveryStatus()
  assert.deepEqual(wooReads, ['302'])
  assert.deepEqual(transitions, ['fresh'])
})

test('the order shippedAt stands in only when no shipped shipment carries a date', async () => {
  const undated = { status: 'SHIPPED', trackingNumber: null, shippedAt: null }
  orders = [
    { id: 'no-row', externalOrderNumber: '1', status: 'SHIPPED', trackingNumber: null, shippedAt: ago(2), shipments: [], wooId: 401 },
    { id: 'undated', externalOrderNumber: '2', status: 'SHIPPED', trackingNumber: null, shippedAt: ago(2), shipments: [undated], wooId: 402 },
    { id: 'no-row-old', externalOrderNumber: '3', status: 'SHIPPED', trackingNumber: null, shippedAt: ago(46), shipments: [], wooId: 403 },
    { id: 'no-date', externalOrderNumber: '4', status: 'SHIPPED', trackingNumber: null, shippedAt: null, shipments: [undated], wooId: 404 },
    // The dated shipment decides, even against a recent order date.
    { id: 'dated-old', externalOrderNumber: '5', status: 'SHIPPED', trackingNumber: null, shippedAt: ago(1), shipments: [recent(46)], wooId: 405 },
  ]
  wooStatus = new Map([401, 402, 403, 404, 405].map((id) => [id, 'delivered']))
  const { checkDeliveryStatus } = await import('@/lib/trackship')
  await checkDeliveryStatus()
  assert.deepEqual(wooReads.sort(), ['401', '402'])
  assert.deepEqual(transitions.sort(), ['no-row', 'undated'])
})
