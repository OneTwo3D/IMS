import '../helpers/xero-shared-budget-stub'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { sharedBudgetStub } from '../helpers/xero-shared-budget-stub'
import { parseLocalBudgetRefusal } from '@/lib/connectors/xero/deferral'

/**
 * THE SHARED XERO DAY BUDGET, AT THE TRANSPORT. The database half (the atomic reservation, two independent clients, the rolling window) is
 * tests/concurrency/xero-shared-call-budget.concurrent.test.ts; this file drives the REAL transport (`xeroGet`) over a doubled `connectorFetch`
 * and a doubled reservation, and pins what the transport does with each answer.
 */

let sent = 0
let egressRefusal: string | null = null
mock.module('@/lib/connectors/xero/auth', {
  namedExports: {
    getAccessToken: async () => ({ accessToken: 'test-token', tenantId: 'tenant-shared-budget' }),
    getStoredTenantBlockReason: async () => null,
    getGrantedScopes: async () => [],
  },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: { connectorFetch: async () => { sent += 1; return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }) } },
})
mock.module('@/lib/connectors/accounting-posting-intent', { namedExports: { accountingPostingIntentRefusal: () => null } })
mock.module('@/lib/connectors/accounting-egress-authorization', { namedExports: { accountingEgressRefusal: async () => egressRefusal } })
mock.module('@/lib/security/outbound-write-grant', {
  namedExports: { outboundWriteRefusal: () => null, OutboundWriteHeldError: class extends Error {} },
})
mock.module('@/lib/connectors/xero/day-limit-observation', { namedExports: { persistDayLimitObservation: async () => undefined } })

function reset() {
  sent = 0
  egressRefusal = null
  sharedBudgetStub.outcome = null
  sharedBudgetStub.reserved.length = 0
  sharedBudgetStub.released.length = 0
}

test('every attempt spends one shared slot BEFORE it is sent, for the organisation it is addressed to', async () => {
  reset()
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, true)
  assert.equal(sent, 1)
  assert.deepEqual(sharedBudgetStub.reserved, ['tenant-shared-budget'])
  assert.deepEqual(sharedBudgetStub.released, [], 'a sent attempt keeps its slot')
})

test('a spent shared budget refuses the call NOT SENT, as a 429 that reads as a day deferral (same as the local cap)', async () => {
  reset()
  sharedBudgetStub.outcome = { ok: false, used: 950, limit: 950, waitMs: 5_400_000 }
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, false)
  assert.equal(res.status, 429)
  assert.equal(sent, 0, 'nothing reached the socket')
  assert.equal(res.notSent, 'rate-budget-refused')
  assert.match(res.error ?? '', /across all IMS processes: 950 of 950/)
  assert.deepEqual(parseLocalBudgetRefusal(res.error ?? ''), { kind: 'day', waitMs: 5_400_000 }, 'deferred for the shared wait, no retry spent')
})

test('a shared budget that cannot be read is a refusal (NOT SENT, status 0), never permission to send', async () => {
  reset()
  sharedBudgetStub.outcome = new Error('connection refused')
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, false)
  assert.equal(res.status, 0)
  assert.equal(sent, 0)
  assert.equal(res.notSent, 'rate-budget-unavailable')
  assert.match(res.error ?? '', /connection refused/)
})

test('an attempt refused AFTER its slot was taken (egress authorisation) gives the slot back', async () => {
  reset()
  egressRefusal = 'egress is not authorised for this organisation'
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, false)
  assert.equal(sent, 0)
  assert.deepEqual(sharedBudgetStub.reserved, ['tenant-shared-budget'])
  assert.deepEqual(sharedBudgetStub.released, ['tenant-shared-budget'])
})

test('the day budget is configurable by XERO_DAY_CALL_BUDGET, defaults to 950, and ignores a value that is not a whole number in range', async () => {
  const { xeroDayCallBudget, XERO_SHARED_DAY_BUDGET_DEFAULT } = await import('@/lib/connectors/xero/shared-call-budget')
  assert.equal(XERO_SHARED_DAY_BUDGET_DEFAULT, 950)
  assert.equal(xeroDayCallBudget(undefined), 950)
  assert.equal(xeroDayCallBudget(''), 950)
  assert.equal(xeroDayCallBudget('4900'), 4900)
  for (const bad of ['0', '-5', '9.5', 'abc', '100001', 'NaN', '1e9']) assert.equal(xeroDayCallBudget(bad), 950, bad)
})
