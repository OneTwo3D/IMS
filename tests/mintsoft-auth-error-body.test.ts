import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { mock } from 'node:test'

/**
 * A failed POST /api/Auth must throw the HTTP status plus a short scrubbed excerpt of the reply, never the whole body: the error
 * can reach the error tracker as free text, and the body may hold customer text or a credential in an unlisted form.
 */
const tx = {
  setting: { upsert: async () => ({}) },
  wmsConnection: { findFirst: async () => null, update: async () => ({}), upsert: async () => ({}) },
}
mock.module('@/lib/db', {
  namedExports: {
    db: {
      wmsConnection: { findFirst: async () => null },
      setting: { findMany: async () => [], findUnique: async () => null },
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  },
})
mock.module('@/lib/connectors/mintsoft/api/auth-lock', {
  namedExports: { withMintsoftAuthLock: async (_name: string, fn: (h: { assertHeld: () => Promise<void> }) => Promise<unknown>) => fn({ assertHeld: async () => undefined }) },
})
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValues: async (keys: string[]) => new Map(keys.map((key) => [key, key === 'mintsoft_client_id' ? '89' : ''] as const)),
    getSettingValue: async () => null,
    serializeSettingValue: (_key: string, value: string) => value,
  },
})

test('a failed login throws the status and a capped, scrubbed excerpt, not the whole body', async () => {
  const body = `Customer Jane Doe jane@example.com password=hunter2hunter2 ${'filler text '.repeat(200)}END-OF-BODY`
  const server = createServer((_req, res) => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end(body) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  process.env.E2E_TEST_MODE = '1'
  process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
  process.env.MINTSOFT_WRITE_ALLOWED = `${base}|89|login=u`
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  try {
    const { testMintsoftConnectionSettings } = await import('../lib/connectors/mintsoft/api/auth.ts')
    await assert.rejects(testMintsoftConnectionSettings(base, 'u', 'p'), (error: Error) => {
      assert.match(error.message, /^Mintsoft auth failed with status 500: /)
      assert.ok(error.message.length < 300, `message is ${error.message.length} characters`)
      assert.ok(!error.message.includes('END-OF-BODY'))
      assert.ok(!error.message.includes('hunter2'))
      assert.ok(!error.message.includes('jane@example.com'))
      return true
    })
  } finally {
    delete process.env.MINTSOFT_WRITE_ALLOWED
    server.close()
  }
})
