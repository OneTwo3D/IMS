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
let detailAnswer: { data: unknown; status: number } = { data: { ID: 900, OrderNumber: 'WC-1001', OrderStatusId: 1, ClientId: 5 }, status: 200 }
const RESET_DETAIL = detailAnswer
let detailSeq: Array<{ data: unknown; status: number }> = []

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
      if (pathname === '/api/Order/900') return detailSeq.shift() ?? detailAnswer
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
const reset = () => { detailAnswer = RESET_DETAIL; detailSeq = [] }
const LIVE = { data: { ID: 900, OrderNumber: 'WC-1001', OrderStatusId: 1, ClientId: CLIENT }, status: 200 }

test('only a business refusal is definite: a direct 409 or 422 is NOT_CANCELLABLE', async () => {
  reset()
  for (const status of [409, 422]) {
    cancelAnswer = err(status)
    assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' }, String(status))
    assert.equal(cancelCalls, 1)
  }
})

test('400, 403, 405, 413 and any other 4xx are transient (throw), with text naming a rejected cancel request, the HTTP status, and that the order is NOT cancelled', async () => {
  reset()
  for (const status of [400, 403, 405, 413, 418]) {
    cancelAnswer = err(status)
    await assert.rejects(() => cancel(), (e: Error) => {
      assert.match(e.message, /rejected the cancel request/)
      assert.match(e.message, new RegExp(`HTTP ${status}`))
      assert.match(e.message, /API key/)
      assert.match(e.message, /NOT cancelled/)
      return true
    }, String(status))
  }
})

test('a 404 on /Cancel is NOT_FOUND only if a fresh read agrees; if the order is still there it throws (retried), never settles', async () => {
  reset()
  cancelAnswer = err(404)
  await assert.rejects(() => cancel(), /rejected the cancel request/, 'the re-read finds the order')
  detailSeq = [LIVE, { data: null, status: 404 }]
  assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_FOUND' }, 'the gate read found it, the re-read did not')
  reset()
})

test('401, 408, 429, 5xx, transport errors and held writes stay transient: they throw', async () => {
  reset()
  for (const answer of [err(401), err(408), err(429), err(500), err(502), err(503), { data: null, error: 'fetch failed', status: 500 } as CancelAnswer, { data: null, error: 'write held', status: 500, held: true } as CancelAnswer]) {
    cancelAnswer = answer
    await assert.rejects(() => cancel(), Error, JSON.stringify(answer))
  }
})

test('a 4xx after a followed redirect, or with unknown provenance, proves nothing and stays transient (even 409/422)', async () => {
  reset()
  for (const status of [409, 422]) {
    for (const redirectsFollowed of [1, 2, null, undefined]) {
      cancelAnswer = err(status, { redirectsFollowed })
      await assert.rejects(() => cancel(), /failed with status/, `${status}/${String(redirectsFollowed)}`)
    }
  }
})

test('a 200 with Success:false and a refusal message is NOT_CANCELLABLE', async () => {
  reset()
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled in its current status' }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' })
})

test('"already cancelled" wording is trusted only when a fresh status read says CANCELLED; a live order is NOT_CANCELLABLE', async () => {
  reset()
  cancelAnswer = { data: { Success: false, Message: 'Cannot cancel: 1 item already cancelled, order is being picked' }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' }, 'the re-read still says NEW')
  detailSeq = [LIVE, { data: { ID: 900, OrderNumber: 'WC-1001', OrderStatusId: 3, ClientId: CLIENT }, status: 200 }]
  assert.deepEqual(await cancel(), { cancelled: false, status: 'ALREADY_CANCELLED' }, 'the re-read says CANCELLED')
  reset()
})

test('a 200 with Success:false and NO message, or after a followed redirect, stays transient: it throws', async () => {
  reset()
  cancelAnswer = { data: { Success: false }, status: 200, redirectsFollowed: 0 }
  await assert.rejects(() => cancel(), /Mintsoft order cancel failed/)
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled' }, status: 200, redirectsFollowed: 1 }
  await assert.rejects(() => cancel(), /Order cannot be cancelled/)
  cancelAnswer = { data: { Success: false, Message: 'Order cannot be cancelled' }, status: 200 }
  await assert.rejects(() => cancel(), /Order cannot be cancelled/)
})

test('control: Success:true is still a cancellation', async () => {
  reset()
  cancelAnswer = { data: { Success: true }, status: 200, redirectsFollowed: 0 }
  assert.deepEqual(await cancel(), { cancelled: true, status: 'CANCELLED' })
})
