import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A WooCommerce order status of `delivered` (set by TrackShip or by hand) counts as delivery
 * evidence even without `_trackship_status` order meta.
 */

let wcOrder: Record<string, unknown> = {}

mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: { getWcCredentials: async () => ({ url: 'https://shop.test', key: 'k', secret: 's' }) },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async () => ({ ok: true, json: async () => wcOrder }),
  },
})

async function status(order: Record<string, unknown>) {
  wcOrder = order
  const { getWcDeliveryStatus } = await import('@/lib/connectors/woocommerce/delivery')
  return (await getWcDeliveryStatus(42))?.status ?? null
}

test('hand-set Woo delivered status with no TrackShip meta is delivered', async () => {
  assert.equal(await status({ status: 'delivered', meta_data: [] }), 'delivered')
})

test('Woo delivered status wins over a stale in-transit TrackShip meta', async () => {
  assert.equal(
    await status({ status: 'delivered', meta_data: [{ key: '_trackship_status', value: 'in_transit' }] }),
    'delivered',
  )
})

test('processing order with no meta is not delivery evidence', async () => {
  assert.equal(await status({ status: 'processing', meta_data: [] }), null)
})

test('existing behaviour kept: TrackShip meta and completed', async () => {
  assert.equal(await status({ status: 'processing', meta_data: [{ key: '_trackship_status', value: 'in_transit' }] }), 'in_transit')
  assert.equal(await status({ status: 'completed', meta_data: [] }), 'delivered')
})
