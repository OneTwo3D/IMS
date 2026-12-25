import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { mock } from 'node:test'

/**
 * The cancel classification through the REAL Mintsoft client (a local listener, no Mintsoft): the status and hop fields the classifier reads
 * are the client's own, not fixtures. One direct 4xx (409 definite, 403 transient) and one 200 Success:false.
 */
let baseUrl = ''
mock.module('@/lib/connectors/mintsoft/api/auth', {
  namedExports: {
    getMintsoftApiConfiguration: async () => ({ baseUrl, authMode: 'api_key', staticApiKey: 'k', username: '', password: '', webhookSecret: '', clientId: '5', orderLookupConnector: null }),
    getMintsoftAccessToken: async () => 'k',
    invalidateMintsoftAccessToken: async () => undefined,
  },
})
mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    getMintsoftSettings: async () => ({ mintsoft_client_id: '5', mintsoft_courier_service_map: '', mintsoft_default_courier_service_id: '', mintsoft_admin_order_url_template: 'https://wms.example/Order/{id}' }),
    MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE: 'https://wms.example/Order/{id}',
    parseMintsoftPositiveId: (value: string | null | undefined): number | null => {
      const parsed = Number.parseInt((value ?? '').trim(), 10)
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null
    },
  },
})

let cancelResponse: { status: number; body: string } = { status: 200, body: '{"Success":true}' }

async function withServer<T>(fn: () => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    res.writeHead(path === '/api/Order/900/Cancel' ? cancelResponse.status : 200, { 'content-type': 'application/json' })
    res.end(path === '/api/Order/900/Cancel' ? cancelResponse.body : '{"ID":900,"OrderNumber":"WC-1001","OrderStatusId":1,"ClientId":5}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  process.env.E2E_TEST_MODE = '1'
  process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
  process.env.MINTSOFT_WRITE_ALLOWED = `${baseUrl}|5`
  delete process.env.MINTSOFT_WRITES_LIVE_FROM
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  try { return await fn() } finally { delete process.env.MINTSOFT_WRITE_ALLOWED; server.close() }
}

async function cancel() {
  const { cancelMintsoftOrder } = await import('@/lib/connectors/mintsoft/api/order-push')
  return cancelMintsoftOrder('900', { expectedOrderNumber: 'WC-1001' })
}

test('real client: a direct 409 is NOT_CANCELLABLE; a direct 403 throws with the rejected-request wording', async () => {
  await withServer(async () => {
    cancelResponse = { status: 409, body: '{"Message":"conflict"}' }
    assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' })
    cancelResponse = { status: 403, body: '{"Message":"forbidden"}' }
    await assert.rejects(() => cancel(), /rejected the cancel request \(HTTP 403\)/)
  })
})

test('real client: a 200 Success:false with a message is NOT_CANCELLABLE; Success:true is a cancellation', async () => {
  await withServer(async () => {
    cancelResponse = { status: 200, body: '{"Success":false,"Message":"Order cannot be cancelled in its current status"}' }
    assert.deepEqual(await cancel(), { cancelled: false, status: 'NOT_CANCELLABLE' })
    cancelResponse = { status: 200, body: '{"Success":true}' }
    assert.deepEqual(await cancel(), { cancelled: true, status: 'CANCELLED' })
  })
})
