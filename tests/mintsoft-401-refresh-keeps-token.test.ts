import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { mock } from 'node:test'

import { OutboundWriteHeldError, outboundWriteRefusal } from '../lib/security/outbound-write-grant'
import { setOutboundRefusalSink } from '../lib/security/outbound-write-refusal-log'

/**
 * A 401 must never delete the stored Mintsoft key before the refresh has produced a replacement. The refresh is POST /api/Auth, which
 * the outbound-write hold refuses: deleting first left a held installation with no key at all, so even reads stopped.
 * Part 1 drives the real request client (auth doubled). Part 2 drives the real auth module with a held login (settings + db doubled).
 */
process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
setOutboundRefusalSink(async () => undefined)

let baseUrl = ''
let invalidated = 0
let refreshOutcome: 'held' | 'ok' = 'held'
const keysUsed: string[] = []
const refusedKeys: string[] = []

mock.module('@/lib/connectors/mintsoft/api/auth', {
  namedExports: {
    getMintsoftApiConfiguration: async () => ({ baseUrl, authMode: 'credentials', staticApiKey: '', username: 'u', password: 'p', webhookSecret: '', clientId: '89', orderLookupConnector: null }),
    getMintsoftAccessToken: async (options?: { forceRefresh?: boolean; refusedKey?: string }) => {
      if (options?.forceRefresh) refusedKeys.push(String(options.refusedKey))
      if (!options?.forceRefresh) return 'old'
      if (refreshOutcome === 'held') {
        const refusal = outboundWriteRefusal({ connectorName: 'Mintsoft', method: 'POST', url: 'https://api.mintsoft.co.uk/api/Auth', writeScopeId: '89', env: {} })
        assert.ok(refusal)
        throw new OutboundWriteHeldError(refusal, 0)
      }
      return 'new'
    },
    invalidateMintsoftAccessToken: async () => { invalidated += 1 },
  },
})

test('a 401 read with a HELD refresh: the stored key is not invalidated, the result is a pure hold', async () => {
  const server = createServer((req, res) => { keysUsed.push(String(req.headers['ms-apikey'])); res.writeHead(401); res.end() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  process.env.E2E_TEST_MODE = '1'
  try {
    const { mintsoftRequest } = await import('../lib/connectors/mintsoft/api/client')
    invalidated = 0
    refreshOutcome = 'held'
    const result = await mintsoftRequest('/api/Warehouse')
    assert.equal(result.held, true)
    assert.equal(invalidated, 0, 'the stored key was left alone')
    // A refresh that works replays with the new key, still without a delete-first invalidation.
    refreshOutcome = 'ok'
    keysUsed.length = 0
    await mintsoftRequest('/api/Warehouse')
    assert.deepEqual(keysUsed, ['old', 'new'])
    assert.equal(invalidated, 0)
    assert.deepEqual(refusedKeys.slice(-1), ['old'], 'the refresh is told which key was refused (compare-and-swap)')
  } finally {
    delete process.env.E2E_TEST_MODE
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
