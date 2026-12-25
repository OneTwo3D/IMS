import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { maskSecret } from '@/lib/security/secret-mask'

// The mail server, the public app address, the TrackShip key and activity-log retention need a recent sign-in, like the backup target.

const state = { authAgeSeconds: 0, writes: [] as string[], stored: new Map<string, string>() }
const session = () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) - state.authAgeSeconds } })

mock.module('@/lib/auth', { namedExports: { auth: async () => session() } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityPersisted: async () => true } })
mock.module('@/lib/crontab-reconcile', { namedExports: { reconcileCrontab: async () => ({}) } })
const upsert = async ({ where }: { where: { key: string } }) => {
  state.writes.push(where.key)
}
mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        upsert,
        findUnique: async ({ where }: { where: { key: string } }) => (state.stored.has(where.key) ? { key: where.key, value: state.stored.get(where.key) } : null),
        findMany: async () => [...state.stored].map(([key, value]) => ({ key, value })),
        deleteMany: async () => ({ count: 0 }),
      },
      $transaction: async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)({ setting: { upsert, deleteMany: async () => ({ count: 0 }) } }) : Promise.all(arg as Promise<unknown>[]),
    },
  },
})

process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)

function reset(authAgeSeconds: number) {
  state.authAgeSeconds = authAgeSeconds
  state.writes.length = 0
  state.stored.clear()
}

const EMAIL = { smtp_host: '', smtp_port: '587', smtp_user: '', smtp_pass: '', smtp_secure: 'false', from_name: '', from_email: '', reply_to: '' }

const PROTECTED: Array<[string, () => Promise<unknown>]> = [
  ['the mail server', async () => (await import('@/app/actions/company')).saveEmailSettings(EMAIL as never)],
  ['the public app address', async () => (await import('@/app/actions/settings')).savePublicAppUrl('https://ims.example.com')],
  ['the TrackShip key', async () => (await import('@/app/actions/settings')).setSettings({ delivery_tracking_enabled: 'true', trackship_api_key: 'new-key' })],
  ['log retention', async () => (await import('@/app/actions/settings')).setSettings({ activity_log_retention_info: '1' })],
  ['log retention through setSetting', async () => (await import('@/app/actions/settings')).setSetting('activity_log_retention_error', '1')],
]

for (const [what, save] of PROTECTED) {
  test(`saving ${what} with an old sign-in asks for a new one and writes nothing`, async () => {
    reset(3600)
    const result = (await save()) as { success?: boolean; code?: string }
    assert.equal(result.success, false)
    assert.equal(result.code, 'fresh_auth_required')
    assert.deepEqual(state.writes, [])
  })

  test(`saving ${what} with a recent sign-in writes`, async () => {
    reset(0)
    const result = (await save()) as { code?: string }
    assert.equal(result.code, undefined)
    assert.ok(state.writes.length > 0)
  })
}

test('other preferences, and a delivery-tracking save that leaves the key alone, need no new sign-in', async () => {
  const { setSettings } = await import('@/app/actions/settings')
  reset(3600)
  state.stored.set('trackship_api_key', 'stored')
  assert.deepEqual(await setSettings({ delivery_tracking_enabled: 'false', trackship_api_key: maskSecret('stored') }), { status: 'saved' })
  reset(3600)
  assert.deepEqual(await setSettings({ delivery_tracking_enabled: 'false', trackship_api_key: '' }), { status: 'saved' })
})

test('clearing a stored TrackShip key needs a recent sign-in', async () => {
  const { setSettings } = await import('@/app/actions/settings')
  reset(3600)
  state.stored.set('trackship_api_key', 'stored')
  assert.equal((await setSettings({ trackship_api_key: '' }) as { code?: string }).code, 'fresh_auth_required')
})
