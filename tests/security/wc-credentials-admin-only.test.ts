import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

import { createRecordingDb, type QueryContext } from './recording-db'

/**
 * Replacing the WooCommerce connection (store URL, consumer key and secret, webhook secret, erasure
 * application password) is for ADMIN only, with a recent sign-in. Ordinary sync operations stay with
 * any role holding `sync` (MANAGER included).
 */
process.env.SETTINGS_ENCRYPTION_KEY = 'wc_admin_only_test_key__________'
delete process.env.ENCRYPTION_KEY

const STORE = 'https://shop.example.com'
let role = 'ADMIN'
let signedInSecondsAgo = 0

mock.module('@/lib/auth', {
  namedExports: {
    auth: async () => ({
      user: { id: 'u1', email: 'u@example.test', name: 'U', role, sessionAuthTime: Math.floor(Date.now() / 1000) - signedInSecondsAgo },
    }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_rethrow: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })

const outbound: string[] = []
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string) => {
      outbound.push(path)
      return { data: null, error: 'refused by the test store' }
    },
    wcPost: async () => ({ error: 'unused' }),
    wcPut: async () => ({ error: 'unused' }),
  },
})

const SETTINGS: Record<string, string> = {
  wc_url: STORE,
  wc_consumer_key: 'ck_stored',
  wc_consumer_secret: 'cs_stored',
  wc_erasure_api_user: 'eraser',
}
const writes: string[] = []
const recorder = createRecordingDb((ctx: QueryContext) => {
  if (ctx.model.startsWith('$')) return null
  const args = ctx.args[0] as { where?: { key?: string | { in: string[] } } } | undefined
  if (/^(create|createMany|update|updateMany|upsert|delete|deleteMany)$/.test(ctx.op)) {
    writes.push(`${ctx.model}.${ctx.op}${typeof args?.where?.key === 'string' ? `:${args.where.key}` : ''}`)
    return { count: 0 }
  }
  if (ctx.model === 'setting' && ctx.op === 'findUnique') {
    const key = typeof args?.where?.key === 'string' ? args.where.key : ''
    return key in SETTINGS ? { key, value: SETTINGS[key] } : null
  }
  if (ctx.model === 'setting' && ctx.op === 'findMany') {
    const keys = (args?.where?.key as { in: string[] } | undefined)?.in ?? []
    return keys.filter((k) => k in SETTINGS).map((key) => ({ key, value: SETTINGS[key] }))
  }
  return ctx.op === 'findMany' ? [] : null
})
const client = recorder.db as Record<string, unknown>
const db: unknown = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'then') return undefined
    if (prop === '$transaction') {
      return async (work: unknown) => (typeof work === 'function' ? (work as (tx: unknown) => unknown)(db) : Promise.all(work as Promise<unknown>[]))
    }
    return client[prop as string]
  },
})
mock.module('@/lib/db', { namedExports: { db } })

beforeEach(() => {
  role = 'ADMIN'
  signedInSecondsAgo = 0
  writes.length = 0
  outbound.length = 0
})

const actions = () => import('@/app/actions/wc-sync')

const CREDENTIAL_CALLS: Array<[string, () => Promise<unknown>]> = [
  ['saveWcCredentials', async () => (await actions()).saveWcCredentials('https://other.example.org', 'ck_new', 'cs_new')],
  ['testWcCredentials', async () => (await actions()).testWcCredentials('https://other.example.org', 'ck_new', 'cs_new')],
  ['saveWcSyncSettings (webhook secret)', async () => (await actions()).saveWcSyncSettings({ wc_webhook_secret: 'a-new-webhook-secret' })],
  ['saveWcSyncSettings (erasure password)', async () => (await actions()).saveWcSyncSettings({ wc_erasure_api_password: 'a new app password' })],
  ['saveWcSyncSettings (erasure user)', async () => (await actions()).saveWcSyncSettings({ wc_erasure_api_user: 'someone-else' })],
  ['revokePreviousWcWebhookSecret', async () => (await actions()).revokePreviousWcWebhookSecret()],
]

for (const [name, call] of CREDENTIAL_CALLS) {
  test(`${name}: a freshly signed-in MANAGER is refused, with nothing written or sent`, async () => {
    role = 'MANAGER'
    await assert.rejects(call(), /Forbidden/)
    assert.deepEqual(writes, [])
    assert.deepEqual(outbound, [])
  })

  test(`${name}: a stale MANAGER is refused outright, not asked to sign in again`, async () => {
    role = 'MANAGER'
    signedInSecondsAgo = 3600
    await assert.rejects(call(), /Forbidden/)
    assert.deepEqual(writes, [])
  })

  test(`${name}: a freshly signed-in ADMIN is allowed`, async () => {
    const result = await call() as { success: boolean; code?: string }
    assert.notEqual(result.code, 'fresh_auth_required')
    assert.ok(writes.length > 0 || outbound.length > 0, 'the action did not get past its guard')
  })

  test(`${name}: an ADMIN with a stale sign-in writes and sends nothing`, async () => {
    signedInSecondsAgo = 3600
    const outcome = await call().then((value) => value as { success: boolean; code?: string }, (error: Error) => error)
    // testWcCredentials throws on a stale sign-in; the others return the structured step-up failure.
    if (!(outcome instanceof Error)) assert.equal(outcome.code, 'fresh_auth_required')
    assert.deepEqual(writes, [])
    assert.deepEqual(outbound, [])
  })
}

test('MANAGER can still save ordinary sync settings, including a form that echoes the unchanged connection fields', async () => {
  role = 'MANAGER'
  signedInSecondsAgo = 3600
  const { saveWcSyncSettings } = await actions()
  const result = await saveWcSyncSettings({ wc_cogs_sync_enabled: 'true', wc_webhook_secret: '', wc_erasure_api_password: '', wc_erasure_api_user: 'eraser' })
  assert.equal(result.success, true)
  assert.ok(writes.includes('setting.upsert:wc_cogs_sync_enabled'))
  assert.ok(!writes.includes('setting.upsert:wc_webhook_secret'))
})

test('MANAGER with a recent sign-in can still reset the cached product ids', async () => {
  role = 'MANAGER'
  const { resetWcProductIdCache } = await actions()
  assert.equal((await resetWcProductIdCache()).success, true)
  assert.ok(writes.includes('product.updateMany'))
})

test('the product id reset still needs a recent sign-in', async () => {
  role = 'MANAGER'
  signedInSecondsAgo = 3600
  const { resetWcProductIdCache } = await actions()
  await assert.rejects(resetWcProductIdCache())
  assert.deepEqual(writes, [])
})
