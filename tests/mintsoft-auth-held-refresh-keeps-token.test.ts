import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

import * as realTransport from '../lib/security/connector-fetch'
import { setOutboundRefusalSink } from '../lib/security/outbound-write-refusal-log'

/**
 * The real auth module (settings, db, lock and transport doubled) after a 401:
 *  - a refresh that is HELD or fails leaves the stored key exactly as it was and only marks it stale (expiry cleared);
 *  - the refresh is a compare-and-swap on the refused key: a key already replaced by someone else is returned with no login;
 *  - overlapping 401s make ONE login (each login mints a new tenant key and invalidates the last);
 *  - with no credentials the dead key is dropped and the call throws.
 */
process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
setOutboundRefusalSink(async () => undefined)

const settings = new Map<string, string>()
let connection = { baseUrl: 'https://api.mintsoft.co.uk', tokenExpiresAt: null as Date | null, orderLookupConnector: null as string | null }
let credentials = { username: 'u', password: 'p' }
const mutations: string[] = []
let logins = 0
let loginGate: Promise<void> | null = null
let failLogin = false

mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetchRedirectsFollowed: realTransport.connectorFetchRedirectsFollowed,
    connectorFetch: async () => {
      logins += 1
      if (loginGate) await loginGate
      if (failLogin) return new Response('{"Message":"bad"}', { status: 401 })
      return new Response(JSON.stringify({ ApiKey: `minted-${logins}` }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  },
})
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValues: async () => settings,
    getSettingValue: async (key: string) => settings.get(key) ?? null,
    serializeSettingValue: (_k: string, v: unknown) => String(v),
  },
})
mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    resolveMintsoftAuthMode: (v: string) => v,
    getMintsoftSettings: async () => ({
      mintsoft_username: credentials.username, mintsoft_password: credentials.password, mintsoft_auth_mode: 'credentials', mintsoft_static_api_key: '',
      mintsoft_webhook_secret: '', mintsoft_client_id: '89',
    }),
  },
})
// The lease is a mutex here (one login at a time), which is what the real lease gives.
let lockTail: Promise<unknown> = Promise.resolve()
mock.module('@/lib/connectors/mintsoft/api/auth-lock', {
  namedExports: {
    withMintsoftAuthLock: (_name: string, fn: (ctx: { assertHeld: () => Promise<void> }) => Promise<unknown>) => {
      const run = lockTail.then(() => fn({ assertHeld: async () => undefined }))
      lockTail = run.catch(() => undefined)
      return run
    },
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      wmsConnection: {
        findFirst: async () => connection,
        updateMany: async (args: { data: { tokenExpiresAt?: Date | null } }) => { mutations.push('wmsConnection.updateMany'); if ('tokenExpiresAt' in args.data) connection.tokenExpiresAt = args.data.tokenExpiresAt ?? null },
      },
      setting: { deleteMany: async () => { mutations.push('setting.deleteMany'); settings.delete('mintsoft_api_key') } },
      $transaction: async (arg: unknown) => {
        if (Array.isArray(arg)) { await Promise.all(arg); return }
        await (arg as (tx: unknown) => Promise<void>)({
          setting: { upsert: async (a: { update: { value: string } }) => { mutations.push('setting.upsert'); settings.set('mintsoft_api_key', a.update.value) } },
          wmsConnection: { findFirst: async () => ({ id: 'c1' }), update: async (a: { data: { tokenExpiresAt: Date } }) => { connection.tokenExpiresAt = a.data.tokenExpiresAt } },
        })
      },
    },
  },
})

const FRESH = () => new Date(Date.now() + 60 * 60 * 1000)

beforeEach(() => {
  settings.clear()
  settings.set('mintsoft_api_key', 'stored-key')
  connection = { baseUrl: 'https://api.mintsoft.co.uk', tokenExpiresAt: FRESH(), orderLookupConnector: null }
  credentials = { username: 'u', password: 'p' }
  mutations.length = 0
  logins = 0
  loginGate = null
  failLogin = false
})

test('a forced refresh under the producer hold throws held; the key is kept and only marked stale', async () => {
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'mintsoft'
  try {
    const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
    await assert.rejects(getMintsoftAccessToken({ forceRefresh: true, refusedKey: 'stored-key' }), /held|HELD/i)
    assert.equal(settings.get('mintsoft_api_key'), 'stored-key', 'the stored key is untouched')
    assert.equal(mutations.includes('setting.deleteMany'), false)
    assert.equal(mutations.includes('setting.upsert'), false)
    assert.equal(connection.tokenExpiresAt, null, 'the refused key is marked stale so scheduled polls stand down')
    assert.equal(logins, 0)
  } finally {
    delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  }
})

test('a refresh whose login FAILS leaves the key stored (stale), never deleted', async () => {
  failLogin = true
  const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
  await assert.rejects(getMintsoftAccessToken({ forceRefresh: true, refusedKey: 'stored-key' }))
  assert.equal(settings.get('mintsoft_api_key'), 'stored-key')
  assert.equal(mutations.includes('setting.deleteMany'), false)
  assert.equal(connection.tokenExpiresAt, null)
})

test('compare-and-swap: the stored key already differs from the refused one, so it is returned and no login is made', async () => {
  const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
  assert.equal(await getMintsoftAccessToken({ forceRefresh: true, refusedKey: 'older-refused-key' }), 'stored-key')
  assert.equal(logins, 0)
  assert.deepEqual(mutations, [])
})

test('overlapping 401s on the same refused key make exactly ONE login and all get the same new key', async () => {
  let release!: () => void
  loginGate = new Promise<void>((resolve) => { release = resolve })
  const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
  const calls = [1, 2, 3].map(() => getMintsoftAccessToken({ forceRefresh: true, refusedKey: 'stored-key' }))
  // A request that started during the refresh finds the key stale and joins, rather than sending the dead key or logging in again.
  const late = getMintsoftAccessToken()
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  const keys = await Promise.all([...calls, late])
  assert.equal(logins, 1, 'one login')
  assert.deepEqual(new Set(keys), new Set(['minted-1']))
  assert.equal(settings.get('mintsoft_api_key'), 'minted-1')
})

test('no credentials to renew with: the refused key is dropped and the call throws (it is not handed back)', async () => {
  credentials = { username: '', password: '' }
  const { getMintsoftAccessToken } = await import('../lib/connectors/mintsoft/api/auth')
  await assert.rejects(getMintsoftAccessToken({ forceRefresh: true, refusedKey: 'stored-key' }), /not configured/)
  assert.equal(settings.has('mintsoft_api_key'), false)
  assert.equal(logins, 0)
})
