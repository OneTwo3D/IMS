import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { createRecordingDb, type QueryContext } from './security/recording-db'

// Removing a SKU from the never-create list must clear the product-pull cursors (next pull is a full walk); adding one must not.
process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)
delete process.env.ENCRYPTION_KEY

const stored = new Map<string, string>([['wc_url', 'https://shop.example.test'], ['wc_product_pull_excluded_skus', 'AAA\nBBB']])
mock.module('@/lib/auth', {
  namedExports: { auth: async () => ({ user: { id: 'u1', email: 'u@example.test', name: 'U', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }) },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_rethrow: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
let settingsMocked = false
async function mockSettings() {
  if (settingsMocked) return
  const realSettings = await import('@/lib/settings-store')
  mock.module('@/lib/settings-store', { namedExports: { ...realSettings, getSettingValue: async (key: string) => stored.get(key) ?? null } })
  settingsMocked = true
}
const deletes: Array<{ where: { key: { in: string[] } } }> = []
const recorder = createRecordingDb((ctx: QueryContext) => {
  if (ctx.model === 'setting' && ctx.op === 'upsert') return {}
  if (ctx.model === 'setting' && ctx.op === 'deleteMany') { deletes.push(ctx.args[0] as { where: { key: { in: string[] } } }); return { count: 2 } }
  if (ctx.model === 'setting' && ctx.op === 'findMany') return []
  return null
})
mock.module('@/lib/db', { namedExports: { db: recorder.db } })

test('removing a SKU clears both product-pull cursors', async () => {
  await mockSettings()
  const { saveWcSyncSettings } = await import('@/app/actions/wc-sync')
  deletes.length = 0
  const result = await saveWcSyncSettings({ wc_product_pull_excluded_skus: 'aaa' })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(deletes.length, 1)
  assert.deepEqual(deletes[0].where.key.in.sort(), ['last_wc_product_reconcile_at', 'last_wc_product_sync_at'])
})

test('adding a SKU, or re-saving the same list, leaves the cursors alone', async () => {
  await mockSettings()
  const { saveWcSyncSettings } = await import('@/app/actions/wc-sync')
  deletes.length = 0
  assert.equal((await saveWcSyncSettings({ wc_product_pull_excluded_skus: 'AAA\nBBB\nCCC' })).success, true)
  assert.equal((await saveWcSyncSettings({ wc_product_pull_excluded_skus: ' bbb, aaa ' })).success, true)
  assert.equal(deletes.length, 0)
})
