import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * An ANSWERED cancel refusal is a definite refusal, not a transient failure.
 *
 * Mintsoft is LIVE: the transport is a mock, nothing here can reach it. Every arm drives the real cancelMintsoftOrder with the ownership
 * read answering "ours, NEW" and the /Cancel call answering as configured.
 */

process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)

const CLIENT = 5
type CancelAnswer = { data: unknown; error?: string; status: number; redirectsFollowed?: number | null; held?: true }
let cancelAnswer: CancelAnswer = { data: { Success: true }, status: 200, redirectsFollowed: 0 }
let cancelCalls = 0

mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    getMintsoftSettings: async () => ({
      mintsoft_client_id: String(CLIENT),
      mintsoft_courier_service_map: '',
      mintsoft_default_courier_service_id: '',
      mintsoft_admin_order_url_template: 'https://wms.example/Order/{id}',
    }),
    MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE: 'https://wms.example/Order/{id}',
    parseMintsoftPositiveId: (value: string | null | undefined): number | null => {
      const trimmed = (value ?? '').trim()
      if (!/^\d+$/.test(trimmed)) return null
      const parsed = Number.parseInt(trimmed, 10)
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null
    },
  },
})

mock.module('@/lib/connectors/mintsoft/api/client', {
  namedExports: {
    mintsoftRequest: async (path: string) => {
      const pathname = path.split('?')[0]
      if (/^\/api\/Order\/900\/Cancel$/.test(pathname)) {
        cancelCalls += 1
        return cancelAnswer
      }
      if (pathname === '/api/Order/900') return { data: { ID: 900, OrderNumber: 'WC-1001', OrderStatusId: 1, ClientId: CLIENT }, status: 200 }
      throw new Error(`Unexpected Mintsoft path: ${path}`)
    },
  },
})

async function cancel() {
  const { cancelMintsoftOrder } = await import('@/lib/connectors/mintsoft/api/order-push')
  cancelCalls = 0
  return cancelMintsoftOrder('900', { expectedOrderNumber: 'WC-1001' })
}

const err = (status: number, extra: Partial<CancelAnswer> = {}): CancelAnswer => ({ data: null, error: `Mintsoft request failed with status ${status}`, status, redirectsFollowed: 0, ...extra })

test('a direct 4xx on /Cancel (400, 403, 409, 422) is a definite refusal: NOT_CANCELLABLE, not a throw', async () => {
  for (const status of [400, 403, 409, 422]) {
    cancelAnswer = err(status)
    assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' }, String(status))
    assert.equal(cancelCalls, 1)
  }
})

test('a 4xx whose text says the order is already cancelled is ALREADY_CANCELLED', async () => {
  cancelAnswer = err(400, { error: 'Order is already cancelled' })
  assert.deepEqual(await cancel(), { cancelled: false, status: 'ALREADY_CANCELLED' })
})

test('a 404 on /Cancel itself is NOT_FOUND (deleted or merged away), never a throw and never a cancellation', async () => {
  cancelAnswer = err(404)
  assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_FOUND' })
})

test('401, 408, 429 stay transient: they throw', async () => {
  for (const status of [401, 408, 429]) {
    cancelAnswer = err(status)
    await assert.rejects(() => cancel(), /failed with status/, String(status))
  }
})

test('5xx, a transport error (status 500, no hops known) and a held write stay transient: they throw', async () => {
  for (const answer of [err(500), err(502), err(503), { data: null, error: 'fetch failed', status: 500 } as CancelAnswer, { data: null, error: 'write held', status: 500, held: true } as CancelAnswer]) {
    cancelAnswer = answer
    await assert.rejects(() => cancel(), Error, JSON.stringify(answer))
  }
})

test('a 4xx that arrived after a followed redirect, or with unknown provenance, proves nothing and stays transient', async () => {
  for (const redirectsFollowed of [1, 2, null, undefined]) {
    cancelAnswer = err(400, { redirectsFollowed })
    await assert.rejects(() => cancel(), /failed with status 400/, String(redirectsFollowed))
  }
})

test('a 200 with Success:false and a refusal message is a definite refusal (NOT_CANCELLABLE); "already cancelled" is ALREADY_CANCELLED', async () => {
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled in its current status' }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' })
  cancelAnswer = { data: { Success: false, Message: 'Order is already cancelled' }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: false, status: 'ALREADY_CANCELLED' })
})

test('a 200 with Success:false and NO message, or a Success:false after a followed redirect, stays transient: it throws', async () => {
  cancelAnswer = { data: { Success: false }, status: 200, redirectsFollowed: 0 }
  await assert.rejects(() => cancel(), /Mintsoft order cancel failed/)
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled' }, status: 200, redirectsFollowed: 1 }
  await assert.rejects(() => cancel(), /Order cannot be cancelled/)
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled' }, status: 200 }
  await assert.rejects(() => cancel(), /Order cannot be cancelled/)
})

test('control: Success:true is still a cancellation', async () => {
  cancelAnswer = { data: { Success: true }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: true, status: 'CANCELLED' })
})
