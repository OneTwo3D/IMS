/**
 * `MintsoftConnector.validateConnection()` answers with a result, whatever is stored: it never rejects, and never quotes the stored
 * auth mode (a key can be pasted into that field by mistake). Only the process boundary (settings reads, Prisma) is stubbed.
 */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const PASTED = 'pasted-secret-value'
let settingsError: Error | null = null

const dbStub: unknown = new Proxy({}, { get: () => new Proxy({}, { get: (_m, method: string) => async () => (method === 'findMany' ? [] : null) }) })
mock.module('@/lib/db', { namedExports: { db: dbStub, prisma: dbStub } })
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValue: async (key: string) => { if (settingsError) throw settingsError; return key === 'mintsoft_auth_mode' ? PASTED : null },
    getSettingValues: async (keys: readonly string[]) => {
      if (settingsError) throw settingsError
      return new Map(keys.filter((key) => key === 'mintsoft_auth_mode').map((key) => [key, PASTED]))
    },
    getSettingValueWithFallback: async (key: string) => { if (settingsError) throw settingsError; return key === 'mintsoft_auth_mode' ? PASTED : '' },
    setSettingValue: async () => undefined,
  },
})

async function connector() {
  const { MintsoftConnector } = await import('@/lib/connectors/mintsoft')
  return new MintsoftConnector()
}

test('a malformed auth mode is a failure result that does not quote the value', async () => {
  settingsError = null
  const target = await connector()
  await assert.rejects(() => target.isConfigured(), /is not recognised/, 'CONTROL: the predicate under it does reject on these stubs')
  const result = await target.validateConnection()
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /auth mode is not recognised \(expected credentials or api_key\)/)
  assert.doesNotMatch(result.error ?? '', new RegExp(PASTED))
})

test('any other failure reading the settings is a generic failure result', async () => {
  settingsError = new Error('connect ECONNREFUSED postgresql://user:hunter2@db')
  const result = await (await connector()).validateConnection()
  assert.deepEqual(result, { success: false, error: 'Mintsoft connection settings could not be read' })
})
