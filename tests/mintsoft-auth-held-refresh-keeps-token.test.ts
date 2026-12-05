import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { setOutboundRefusalSink } from '../lib/security/outbound-write-refusal-log'

/** The real auth module: a forced refresh whose login is HELD throws and leaves the stored key and its expiry exactly as they were. */
process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
setOutboundRefusalSink(async () => undefined)

const settings = new Map<string, string>([
  ['mintsoft_base_url', 'https://api.mintsoft.co.uk'], ['mintsoft_username', 'u'], ['mintsoft_password', 'p'],
  ['mintsoft_auth_mode', 'credentials'], ['mintsoft_client_id', '89'], ['mintsoft_api_key', 'stored-key'],
])
const mutations: string[] = []
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValues: async () => settings,
    getSettingValue: async (key: string) => settings.get(key) ?? null,
    serializeSettingValue: (v: unknown) => String(v),
    setSettingValue: async (key: string) => { mutations.push(`set:${key}`) },
  },
})
mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    resolveMintsoftAuthMode: (v: string) => v,
    getMintsoftSettings: async () => ({
      mintsoft_username: 'u', mintsoft_password: 'p', mintsoft_auth_mode: 'credentials', mintsoft_static_api_key: '',
      mintsoft_webhook_secret: '', mintsoft_client_id: '89',
    }),
  },
})
mock.module('@/lib/connectors/mintsoft/api/auth-lock', {
  namedExports: { withMintsoftAuthLock: async (_name: string, fn: (ctx: { assertHeld: () => Promise<void> }) => Promise<unknown>) => fn({ assertHeld: async () => undefined }) },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      wmsConnection: { findFirst: async () => ({ baseUrl: 'https://api.mintsoft.co.uk', tokenExpiresAt: null, orderLookupConnector: null }), updateMany: async () => { mutations.push('wmsConnection.updateMany') } },
      setting: { createMany: async () => ({ count: 0 }), findMany: async () => [], deleteMany: async () => { mutations.push('setting.deleteMany') } },
      $transaction: async (ops: unknown[]) => { await Promise.all(ops) },
    },
  },
})

test('a forced refresh under the producer hold throws held and deletes/changes nothing', async () => {
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'mintsoft'
  try {
    const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
    await assert.rejects(getMintsoftAccessToken({ forceRefresh: true }), /held|HELD/i)
    assert.deepEqual(mutations, [], 'the stored key was not deleted or rewritten')
    assert.equal(settings.get('mintsoft_api_key'), 'stored-key')
  } finally {
    delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  }
})
