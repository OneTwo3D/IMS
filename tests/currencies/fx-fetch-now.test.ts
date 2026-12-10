import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { aeliaAnswer, createFxSourceFakeDb } from '@/tests/helpers/fx-source-fake-db'

/** "Fetch rates now" (fetchFxRatesNow in app/actions/currencies.ts): permission-gated, runs the existing source-aware refresh, words refusals. Database and transport are faked. */

const ACTIVE = [{ code: 'GBP', active: true }, { code: 'EUR', active: true }, { code: 'USD', active: true }, { code: 'NOK', active: true }]
let fake = createFxSourceFakeDb()
let allowed = true
const calls = { read: 0, permission: [] as string[] }
let aeliaBody: unknown = aeliaAnswer()

mock.module('@/lib/db', { namedExports: { db: new Proxy({}, { get: (_t, k) => (fake.db as never)[k] }) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP', resolveBaseCurrencyCode: async () => 'GBP' } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (p: string) => { calls.permission.push(p); if (!allowed) throw new Error('Forbidden'); return { user: { id: 'u', role: 'ADMIN' } } },
    requireInternalUser: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
  },
})
mock.module('@/lib/shopping', { namedExports: { pushFxRatesToConnectors: async () => [] } })
mock.module('@/lib/connectors/woocommerce/sync/order-import', { namedExports: { retryPendingWcOrdersWaitingForFx: async () => ({ attempted: 0, imported: 0, stillPending: 0, failed: 0 }) } })
mock.module('@/lib/connectors/woocommerce/aelia-rates', { namedExports: { readAeliaRatesFromWc: async () => { calls.read += 1; return { ok: true, body: aeliaBody } } } })

function reset(settings: Record<string, string> = { fx_rate_source: 'aelia' }) {
  fake = createFxSourceFakeDb({ currencies: ACTIVE, settings })
  allowed = true
  calls.read = 0
  calls.permission = []
  aeliaBody = aeliaAnswer()
}

test('an admin fetch with the FX source Aelia reads Aelia (the existing ingest) and stores its rates, empty table included', async () => {
  reset()
  assert.equal(fake.rates.length, 0)
  const { fetchFxRatesNow } = await import('@/app/actions/currencies')
  const r = await fetchFxRatesNow()
  assert.equal(r.success, true)
  assert.equal(r.source, 'aelia')
  assert.deepEqual([...r.updated].sort(), ['EUR', 'NOK', 'USD'])
  assert.equal(calls.read, 1)
  assert.deepEqual(calls.permission, ['settings.company'])
  assert.deepEqual([...new Set(fake.rates.map((x) => x.source))], ['aelia'])
  assert.match(r.message, /Stored 3 new rates from Aelia/)
})

test('a user without the permission is refused before anything is read or stored', async () => {
  reset()
  allowed = false
  const { fetchFxRatesNow } = await import('@/app/actions/currencies')
  await assert.rejects(() => fetchFxRatesNow(), /Forbidden/)
  assert.equal(calls.read, 0)
  assert.equal(fake.rates.length, 0)
})

test('a currency Aelia does not list is surfaced as not configured in Aelia; the others are stored and nothing is invented', async () => {
  reset()
  aeliaBody = aeliaAnswer({ rates: (aeliaAnswer().rates as Array<{ currency: string }>).filter((x) => x.currency !== 'NOK') })
  const { fetchFxRatesNow } = await import('@/app/actions/currencies')
  const r = await fetchFxRatesNow()
  assert.deepEqual(r.failed, ['NOK'])
  assert.equal(fake.rates.some((x) => x.toCurrency === 'NOK'), false)
  assert.match(r.message, /No usable rate for NOK/)
  assert.match(r.message, /NOK .*(Aelia|no rate)/)
})

test('a whole-read refusal (wrong base currency) is returned as a failure with the reason', async () => {
  reset()
  aeliaBody = aeliaAnswer({ base: 'EUR' })
  const { fetchFxRatesNow } = await import('@/app/actions/currencies')
  const r = await fetchFxRatesNow()
  assert.equal(r.success, false)
  assert.match(r.message, /base_mismatch/)
  assert.match(r.message, /No rate was stored or invented/)
  assert.equal(fake.rates.length, 0)
})

test('the action is a settings.company action and the button is on the FX Rates table, empty state included', () => {
  const src = readFileSync('app/actions/currencies.ts', 'utf8')
  const action = src.slice(src.indexOf('export async function fetchFxRatesNow'))
  assert.match(action.slice(0, 200), /requirePermission\('settings\.company'\)/)
  const ui = readFileSync('components/settings/fx-rates-table.tsx', 'utf8')
  assert.ok(ui.indexOf('<FetchRatesNowControl') < ui.indexOf('rates.length === 0'), 'the button renders above the table, so it shows with no rows')
})
