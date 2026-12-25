import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// The baseline widens what a stock push may publish, so its action asks for the permission IMS uses for other stock/accounting-affecting
// settings, with a fresh sign-in, BEFORE it touches anything; it is not part of Save Settings (a stale form could re-bind it).
const src = readFileSync('app/actions/wc-sync.ts', 'utf8')
const body = src.slice(src.indexOf('export async function saveWcStockBaseline'), src.indexOf('// WC connection credentials'))

test('saveWcStockBaseline requires a fresh settings.company session before anything else', () => {
  assert.ok(body.includes("requireFreshPermission('settings.company')"))
  assert.ok(body.indexOf("requireFreshPermission('settings.company')") < body.indexOf('applyStockBaseline('))
})

test('Save Settings cannot write the baseline', () => {
  const save = src.slice(src.indexOf('export async function saveWcSyncSettings'), src.indexOf('export async function saveWcStockBaseline'))
  assert.ok(save.includes('entry[0] !== WC_STOCK_BASELINE_KEY'))
  assert.ok(!save.includes('wc_stock_baseline'))
})
