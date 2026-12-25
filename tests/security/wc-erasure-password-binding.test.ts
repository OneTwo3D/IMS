import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { createRecordingDb, type QueryContext } from './recording-db'

/**
 * The storefront erasure application password is bound to the shop address it was entered for: saving a new password records the address of that moment
 * (`wc_erasure_api_password_url`); an unchanged (empty or masked) password leaves the binding alone; the form can never write the binding itself.
 */
process.env.SETTINGS_ENCRYPTION_KEY = 'wc_erasure_bind_test_key________'
delete process.env.ENCRYPTION_KEY

mock.module('@/lib/auth', {
  namedExports: {
    auth: async () => ({ user: { id: 'u1', email: 'u@example.test', name: 'U', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_rethrow: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })

let shopUrl: string | null = 'https://shop.example.com/'
const upserts: Array<{ key: string; value: string }> = []
const recorder = createRecordingDb((ctx: QueryContext) => {
  if (ctx.model === 'setting' && ctx.op === 'upsert') {
    const a = ctx.args[0] as { where: { key: string }; update: { value: string } }
    upserts.push({ key: a.where.key, value: a.update.value })
    return {}
  }
  if (ctx.model === 'setting' && ctx.op === 'findUnique') {
    const key = (ctx.args[0] as { where: { key: string } }).where.key
    return key === 'wc_url' && shopUrl ? { key, value: shopUrl } : null
  }
  if (ctx.model === 'setting' && ctx.op === 'findMany') return []
  return null
})
mock.module('@/lib/db', { namedExports: { db: recorder.db } })

const bindingWrites = () => upserts.filter((u) => u.key === 'wc_erasure_api_password_url')

test('saving a new erasure password records the shop address it was entered for', async () => {
  const { saveWcSyncSettings } = await import('@/app/actions/wc-sync')
  upserts.length = 0
  shopUrl = 'https://shop.example.com/'
  const r = await saveWcSyncSettings({ wc_erasure_api_password: 'abcd efgh ijkl mnop' })
  assert.equal(r.success, true, JSON.stringify(r))
  assert.deepEqual(upserts.map((u) => u.key).sort(), ['wc_erasure_api_password', 'wc_erasure_api_password_url'])
  assert.match(bindingWrites()[0]!.value, /shop\.example\.com/)
})

test('an unchanged (empty) password leaves the binding alone, and the form cannot write the binding itself', async () => {
  const { saveWcSyncSettings } = await import('@/app/actions/wc-sync')
  upserts.length = 0
  const r = await saveWcSyncSettings({ wc_erasure_api_password: '', wc_erasure_api_user: 'eraser', ...({ wc_erasure_api_password_url: 'https://evil.example.net' } as object) })
  assert.equal(r.success, true, JSON.stringify(r))
  assert.deepEqual(upserts.map((u) => u.key), ['wc_erasure_api_user'])
})

test('a shop address that is not a valid storefront binds to nothing (every send is then refused)', async () => {
  const { saveWcSyncSettings } = await import('@/app/actions/wc-sync')
  upserts.length = 0
  shopUrl = null
  const r = await saveWcSyncSettings({ wc_erasure_api_password: 'abcd efgh ijkl mnop' })
  assert.equal(r.success, true, JSON.stringify(r))
  assert.equal(bindingWrites().length, 1)
  assert.equal(bindingWrites()[0]!.value, '')
})
