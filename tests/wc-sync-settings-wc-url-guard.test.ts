/**
 * The erasure password binding in saveWcSyncSettings reads the STORED wc_url. That only means something
 * while wc_url is not itself writable through the sync-settings form, so the form's key list and its
 * settings type must never carry the connection credentials.
 *
 * The key list is read as RESOLVED VALUES, off the shipped getWcSyncSettings (which asks the settings
 * store for exactly SYNC_SETTING_KEYS): a credential added through a constant, a spread or a
 * double-quoted string is seen like any other. It cannot be imported directly, because a 'use server'
 * module may only export async functions.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as realSettings from '../lib/settings-store.ts'
import { WC_SETTINGS_VERSION_KEY } from '../lib/connectors/woocommerce/sync-lock.ts'

const requested: string[][] = []
mock.module('@/lib/settings-store', {
  namedExports: {
    ...realSettings,
    getSettingValues: async (keys: readonly string[]) => {
      requested.push([...keys])
      return new Map<string, string>()
    },
    getActiveSettingEnvOverrides: () => ({}),
  },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    freshAuthFailureResult: () => null,
  },
})

test('SYNC_SETTING_KEYS never includes the connection credentials', async () => {
  const { getWcSyncSettings } = await import('../app/actions/wc-sync.ts')
  requested.length = 0
  await getWcSyncSettings()
  const keys = requested.find((list) => list.includes('wc_sync_enabled'))
  assert.ok(keys, 'the settings read asked for the sync keys')
  assert.ok(keys.includes(WC_SETTINGS_VERSION_KEY), 'precondition: this is the SYNC_SETTING_KEYS read, which adds the version key')
  assert.ok(keys.length >= 18, `read the real list (${keys.length} keys)`)
  for (const k of ['wc_url', 'wc_consumer_key', 'wc_consumer_secret']) {
    assert.ok(!keys.includes(k), `${k} must stay out of the sync-settings keys`)
  }
})

test('the WcSyncSettings form type never carries wc_url', () => {
  const source = readFileSync(path.join(process.cwd(), 'app/actions/wc-sync.ts'), 'utf8')
  const m = /export type WcSyncSettings = \{/.exec(source)
  assert.ok(m, 'found the type')
  const rest = source.slice(m.index)
  const end = rest.search(/\n\}/)
  assert.ok(end > 0, 'block end found')
  const type = rest.slice(0, end)
  assert.ok(type.includes('wc_sync_enabled'), 'read the real type')
  assert.ok(!/\bwc_url\b/.test(type), 'wc_url must stay out of WcSyncSettings')
})
