/**
 * The erasure password binding in saveWcSyncSettings reads the STORED wc_url. That only means something
 * while wc_url is not itself writable through the sync-settings form, so the form's key list and its
 * settings type must never carry the connection credentials.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const source = readFileSync(path.join(process.cwd(), 'app/actions/wc-sync.ts'), 'utf8')

function block(start: RegExp): string {
  const m = start.exec(source)
  assert.ok(m, `found ${start}`)
  const rest = source.slice(m.index)
  const end = rest.search(/\n\]|\n\}/)
  assert.ok(end > 0, 'block end found')
  return rest.slice(0, end)
}

test('SYNC_SETTING_KEYS never includes the connection credentials', () => {
  const keys = block(/const SYNC_SETTING_KEYS = \[/)
  assert.ok(keys.includes('wc_sync_enabled'), 'read the real list')
  for (const k of ['wc_url', 'wc_consumer_key', 'wc_consumer_secret']) {
    assert.ok(!keys.includes(`'${k}'`), `${k} must stay out of the sync-settings keys`)
  }
})

test('the WcSyncSettings form type never carries wc_url', () => {
  const type = block(/export type WcSyncSettings = \{/)
  assert.ok(type.includes('wc_sync_enabled'), 'read the real type')
  assert.ok(!/\bwc_url\b/.test(type), 'wc_url must stay out of WcSyncSettings')
})
