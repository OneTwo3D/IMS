import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { aeliaAnswer, createFxSourceFakeDb, type FakeFxRateRow } from '@/tests/helpers/fx-source-fake-db'

/**
 * THE WARNING FOR AN OLD AELIA UPDATE TIME: more than 48 hours old at read time is warned about (activity log and admin notification), once per refresh.
 * The warning changes nothing about what is stored.
 */

const ACTIVE = [{ code: 'GBP', active: true }, { code: 'EUR', active: true }, { code: 'USD', active: true }, { code: 'NOK', active: true }]
const HOUR = 3_600_000
let fake = createFxSourceFakeDb()
let body: unknown
const activity: Array<{ level?: string; description: string }> = []
const notices: Array<{ type: string; title: string }> = []
let notifyThrows = false

const db = () => ({ ...fake.db, user: { findMany: async () => { if (notifyThrows) throw new Error('no users'); return [{ id: 'admin-1' }] } } })
mock.module('@/lib/db', { namedExports: { db: new Proxy({}, { get: (_t, k) => (db() as never)[k] }) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP', resolveBaseCurrencyCode: async () => 'GBP' } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { level?: string; description: string }) => { activity.push(e) } } })
mock.module('@/lib/notifications', { namedExports: { notify: async (n: { type: string; title: string }) => { notices.push(n) } } })
mock.module('@/lib/connectors/woocommerce/sync/order-import', { namedExports: { retryPendingWcOrdersWaitingForFx: async () => ({ attempted: 0, imported: 0, stillPending: 0, failed: 0 }) } })
mock.module('@/lib/connectors/woocommerce/aelia-rates', { namedExports: { readAeliaRatesFromWc: async () => ({ ok: true, body }) } })

async function refresh(ageMs: number, rates: FakeFxRateRow[] = []) {
  fake = createFxSourceFakeDb({ currencies: ACTIVE, rates, settings: { fx_rate_source: 'aelia' } })
  body = aeliaAnswer({ last_update: new Date(Date.now() - ageMs).toISOString() })
  activity.length = 0
  notices.length = 0
  const { fetchAllFxRatesInternal } = await import('@/lib/currencies/fx-refresh')
  return fetchAllFxRatesInternal()
}
const warnings = () => activity.filter((a) => a.level === 'WARNING' && /Aelia last updated its exchange rates/.test(a.description))

test('an update time under 48 hours old is not warned about', async () => {
  const result = await refresh(47 * HOUR)
  assert.equal(result.success, true)
  assert.equal(warnings().length, 0)
  assert.equal(notices.length, 0)
})

test('an update time of exactly 48 hours is not warned about; one millisecond more is', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T12:00:00Z') })
  assert.equal((await refresh(48 * HOUR)).success, true)
  assert.equal(warnings().length, 0)
  assert.equal((await refresh(48 * HOUR + 1)).success, true)
  assert.equal(warnings().length, 1)
})

test('an old answer behind newer stored rates is refused and warned about: the stored rows stay as they were', async () => {
  const newer = new Date(Date.now() - HOUR)
  const stored = ['EUR', 'USD', 'NOK'].map((toCurrency) => ({ fromCurrency: 'GBP', toCurrency, rate: '9.5', fetchedAt: newer, source: 'aelia', manualOverride: false }))
  const result = await refresh(100 * HOUR, stored)
  assert.deepEqual(result.updated, [])
  assert.deepEqual([...result.failed].sort(), ['EUR', 'NOK', 'USD'])
  assert.deepEqual(fake.rates, stored)
  assert.equal(fake.settings.get('fx_last_fetch_attempt_status'), 'partial')
  assert.match(fake.settings.get('fx_last_fetch_error')!, /aelia_update_regressed/)
  assert.equal(warnings().length, 1)
  assert.match(warnings()[0]!.description, /100 hours ago.*keeps using the latest rates it has stored; rates older than those are refused/)
  assert.equal(notices.length, 1)
})

test('an update time over 48 hours old is warned about once per refresh, and the rates are stored all the same', async () => {
  const result = await refresh(49 * HOUR)
  assert.equal(result.success, true)
  assert.deepEqual([...result.updated].sort(), ['EUR', 'NOK', 'USD'])
  assert.equal(fake.rates.length, 3)
  assert.equal(fake.settings.get('fx_last_fetch_attempt_status'), 'success')
  assert.equal(warnings().length, 1)
  assert.match(warnings()[0]!.description, /49 hours ago.*keeps using the latest rates it has stored/)
  assert.deepEqual(notices.map((n) => [n.type, n.title]), [['warning', 'Aelia exchange rates are old']])
})

test('a warning that cannot be written does not fail the refresh', async (t) => {
  t.mock.method(console, 'error', () => {})
  notifyThrows = true
  try {
    const result = await refresh(72 * HOUR)
    assert.equal(result.success, true)
    assert.equal(fake.settings.get('fx_last_fetch_attempt_status'), 'success')
  } finally { notifyThrows = false }
})
