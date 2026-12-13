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
/** Replies for successive sends; absent = 200. */
let replies: Response[] = []
let egressCalls = 0
let egressSeq: Array<string | null> = [null]
const egressRefusal: () => string | null = () => egressSeq[Math.min(egressCalls - 1, egressSeq.length - 1)] ?? null
let holdRefusal: string | null = null
let tenant = 'tenant-shared-budget'
let tenantCounter = 0
mock.module('@/lib/connectors/xero/auth', {
  namedExports: {
    getAccessToken: async () => ({ accessToken: 'test-token', tenantId: tenant }),
    getStoredTenantBlockReason: async () => null,
    getGrantedScopes: async () => [],
  },
})
mock.module('@/lib/security/connector-fetch', {
  namedExports: { connectorFetch: async () => { sent += 1; return replies.shift() ?? new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }) } },
})
mock.module('@/lib/connectors/accounting-posting-intent', { namedExports: { accountingPostingIntentRefusal: () => null } })
mock.module('@/lib/connectors/accounting-egress-authorization', { namedExports: { accountingEgressRefusal: async () => { egressCalls += 1; return egressRefusal() } } })
mock.module('@/lib/security/outbound-write-grant', {
  namedExports: { outboundWriteRefusal: () => holdRefusal, OutboundWriteHeldError: class extends Error {} },
})
mock.module('@/lib/security/outbound-write-refusal-log', { namedExports: { recordOutboundWriteRefusal: async () => undefined } })
mock.module('@/lib/connectors/xero/day-limit-observation', { namedExports: { persistDayLimitObservation: async () => undefined } })

function reset() {
  sent = 0
  replies = []
  egressCalls = 0
  egressSeq = [null]
  tenant = `tenant-shared-budget-${++tenantCounter}`
  sharedBudgetStub.refuseFromCall = null
  holdRefusal = null
  sharedBudgetStub.grantedSlots.length = 0
  sharedBudgetStub.releasedSlots.length = 0
  sharedBudgetStub.throwOnCall = null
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
  assert.deepEqual(sharedBudgetStub.reserved, [tenant])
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
  egressSeq = ['egress is not authorised for this organisation']
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, false)
  assert.equal(sent, 0)
  assert.deepEqual(sharedBudgetStub.reserved, [tenant])
  assert.deepEqual(sharedBudgetStub.released, [tenant])
})

const rateLimited = () => new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } })

test('(a) a retry after a real Xero 429 spends a SECOND slot of its own, each for the same organisation', async () => {
  reset()
  replies = [rateLimited()]
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.ok, true)
  assert.equal(sent, 2)
  assert.deepEqual(sharedBudgetStub.reserved, [tenant, tenant])
  assert.deepEqual(sharedBudgetStub.released, [], 'both attempts were sent, so both keep their slot')
})

test('(b) a shared refusal on a RETRY is not tagged not-sent and carries no local-budget token (an earlier attempt really went out)', async () => {
  reset()
  replies = [rateLimited()]
  // the first reservation is granted, the second (the retry's) is refused
  sharedBudgetStub.refuseFromCall = { n: 2, outcome: { ok: false, used: 950, limit: 950, waitMs: 3_600_000 } }
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(sent, 1, 'only the first attempt was sent')
  assert.equal(res.ok, false)
  assert.equal(res.status, 429)
  assert.equal(res.notSent, undefined, 'a request already went out, so the refusal must not claim pre-egress')
  assert.match(res.error ?? '', /across all IMS processes/)
  assert.equal(parseLocalBudgetRefusal(res.error ?? ''), null, 'no local-budget token: it cannot be read as a deferral of an unsent call')
})

test('a reservation that FAILS on a retry hands back the real 429 Xero gave, not an untagged status 0', async () => {
  reset()
  replies = [rateLimited()]
  sharedBudgetStub.throwOnCall = { n: 2, error: new Error('pool timeout') }
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(sent, 1)
  assert.equal(res.ok, false)
  assert.equal(res.status, 429, 'the last real reply, so the caller sees "answered 429", not "may have been sent"')
  assert.equal(res.notSent, undefined)
})

test('a reservation that FAILS on a retry after an EMPTY-bodied Xero 429 still classifies as a rate limit with a backoff (no retry is spent)', async () => {
  reset()
  replies = [new Response('', { status: 429, headers: { 'Retry-After': '0' } })]
  sharedBudgetStub.throwOnCall = { n: 2, error: new Error('pool timeout') }
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const { isRateLimitError, getRateLimitBackoffMs, LOCAL_BUDGET_MIN_DEFER_MS } = await import('@/lib/connectors/xero/deferral')
  const res = await xeroGet('Organisation')
  assert.equal(res.status, 429)
  assert.equal(res.notSent, undefined)
  assert.equal(isRateLimitError(res.error ?? ''), true, `the processor must defer this, not spend a retry: ${res.error}`)
  assert.ok(getRateLimitBackoffMs(0, res.error ?? '') >= LOCAL_BUDGET_MIN_DEFER_MS, 'the wait is at least the local budget minimum, not the slept Retry-After')
})

test('a reservation that fails on the FIRST attempt is tagged not-sent', async () => {
  reset()
  sharedBudgetStub.throwOnCall = { n: 1, error: new Error('pool timeout') }
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(sent, 0)
  assert.equal(res.status, 0)
  assert.equal(res.notSent, 'rate-budget-unavailable')
})

test('(c) a release names the exact bucket its reservation was granted, on the egress arm', async () => {
  reset()
  egressSeq = ['egress refused at the send']
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation')
  assert.equal(res.notSent, 'egress-unauthorised')
  assert.equal(sent, 0)
  assert.equal(sharedBudgetStub.grantedSlots.length, 1)
  assert.deepEqual(sharedBudgetStub.releasedSlots, sharedBudgetStub.grantedSlots, 'the released bucket is the granted one, not "the newest"')
})

test('(c2) the bounded-deadline arm gives its slot back too', async () => {
  reset()
  const { xeroGet } = await import('@/lib/connectors/xero/api')
  const res = await xeroGet('Organisation', { bounded: { timeoutMs: 1000, deadlineAt: Date.now() + 1 } })
  assert.equal(res.notSent, 'bounded-deadline')
  assert.equal(sent, 0)
  assert.equal(sharedBudgetStub.reserved.length, 1)
  assert.deepEqual(sharedBudgetStub.releasedSlots, sharedBudgetStub.grantedSlots)
})

test('(c3) the bounded-deadline arm does NOT wait for a slow release (the caller holds database locks), while the other arms still do', async () => {
  reset()
  let finish!: () => void
  sharedBudgetStub.holdRelease = new Promise<void>((resolve) => { finish = resolve })
  try {
    const { xeroGet } = await import('@/lib/connectors/xero/api')
    const bounded = await Promise.race([
      xeroGet('Organisation', { bounded: { timeoutMs: 1000, deadlineAt: Date.now() + 1 } }),
      new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1500)),
    ])
    assert.notEqual(bounded, 'waited', 'the bounded refusal came back while the release was still pending')
    assert.equal((bounded as { notSent?: string }).notSent, 'bounded-deadline')
    assert.equal(sharedBudgetStub.releasedSlots.length, 1, 'the release was started')
    reset()
    sharedBudgetStub.holdRelease = new Promise<void>((resolve) => { finish = resolve })
    egressSeq = ['egress refused at the send']
    let settled = false
    const unbounded = xeroGet('Organisation').then((r) => { settled = true; return r })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(settled, false, 'an unbounded refusal still waits for its release')
    finish()
    assert.equal((await unbounded).notSent, 'egress-unauthorised')
  } finally { finish(); sharedBudgetStub.holdRelease = null }
})

test('(e) no reservation when the local DAY check refuses first', async () => {
  reset()
  process.env.XERO_DAY_CALL_BUDGET = '1'
  try {
    const { xeroGet } = await import('@/lib/connectors/xero/api')
    assert.equal((await xeroGet('Organisation')).ok, true)
    assert.equal(sharedBudgetStub.reserved.length, 1)
    const res = await xeroGet('Organisation')
    assert.equal(res.status, 429)
    assert.equal(res.notSent, 'rate-budget-refused')
    assert.equal(sent, 1)
    assert.equal(sharedBudgetStub.reserved.length, 1, 'the local refusal spent nothing from the shared budget')
  } finally { delete process.env.XERO_DAY_CALL_BUDGET }
})

test('(d) no slot is reserved when the outbound-write hold (the kill switch) refuses first', async () => {
  reset()
  holdRefusal = 'outbound writes are held'
  const { xeroPost } = await import('@/lib/connectors/xero/api')
  const res = await xeroPost('Invoices', { Invoices: [] })
  assert.equal(res.ok, false)
  assert.equal(res.notSent, 'outbound-write-held')
  assert.equal(sent, 0)
  assert.deepEqual(sharedBudgetStub.reserved, [], 'a held call burns no budget')
  assert.equal(egressCalls, 0)
})

test('the day budget is configurable by XERO_DAY_CALL_BUDGET, defaults to 950, and ignores a value that is not a whole number in range', async () => {
  const { xeroDayCallBudget, XERO_SHARED_DAY_BUDGET_DEFAULT } = await import('@/lib/connectors/xero/shared-call-budget')
  assert.equal(XERO_SHARED_DAY_BUDGET_DEFAULT, 950)
  assert.equal(xeroDayCallBudget(undefined), 950)
  assert.equal(xeroDayCallBudget(''), 950)
  assert.equal(xeroDayCallBudget('4900'), 4900)
  for (const bad of ['0', '-5', '9.5', 'abc', '100001', 'NaN', '1e9']) assert.equal(xeroDayCallBudget(bad), 950, bad)
})
