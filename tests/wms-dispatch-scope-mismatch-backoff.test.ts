import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DISPATCH_SCOPE_MISMATCH_BASE_DELAY_MS,
  DISPATCH_SCOPE_MISMATCH_MAX_DELAY_MS,
  DISPATCH_SCOPE_MISMATCH_MAX_READS,
  runWmsDispatchSweepCore,
  scopeMismatchBackoffMs,
  scopeMismatchDueWhere,
  type WmsDispatchCandidate,
  type WmsDispatchSweepDeps,
} from '../lib/domain/wms/dispatch-sweep.ts'
import type { WmsOrderStatus } from '../lib/connectors/wms/types.ts'

/**
 * A scope mismatch is re-polled with exponential back-off, and after DISPATCH_SCOPE_MISMATCH_MAX_READS reads polling stops and the link is escalated ONCE to a standing
 * exception a person resolves. A read that no longer mismatches (or a replay) starts it afresh. The HIGH refused action stays and is written only when the link is read.
 */
const MIN = 60 * 1000
const status: WmsOrderStatus = {
  externalOrderId: 'M-1', externalOrderNumber: 'WC-1001', status: 'DESPATCHED', statusLabel: 'Despatched', isSplit: false, partCount: null, isMerged: false,
  mergedOrderNumbers: [], deepLinkUrl: null, tracking: [{ trackingNumber: 'TN1', carrier: 'DPD', despatchedAt: '2026-08-19T10:00:00Z' }], dispatched: true, raw: null,
}
const candidate: WmsDispatchCandidate = { linkId: 'l1', orderId: 'o1', externalOrderNumber: 'WC-1001' }

/** A tiny in-memory port: the link's streak columns, the clock, and what the sweep asked for. */
function rig(opts: { mismatch: () => boolean }) {
  const state = { now: 0, count: 0, nextAt: null as number | null, quarantinedAt: null as number | null, polls: 0, refusals: 0, escalations: 0, cleared: 0, errors: 0, unresolvedCleared: 0 }
  const deps: WmsDispatchSweepDeps = {
    // The selection honours the back-off and the escalation, exactly as the real where clauses do.
    listCandidates: async () => (state.quarantinedAt === null && (state.nextAt === null || state.nextAt <= state.now) ? [candidate] : []),
    fetchOrderStatus: async () => status,
    applyDispatch: async () => {
      state.polls += 1
      return opts.mismatch() ? { success: false, error: 'the units differ', refusal: 'wms_scope_mismatch' } : { success: true }
    },
    partsSupported: true,
    fetchOrderParts: async () => [],
    fetchPartItems: async () => [],
    pushPartialShipment: async () => ({ ok: true }),
    repointLink: async () => {},
    recordDispatchError: async () => { state.errors += 1; return { deadLettered: false } },
    clearDispatchFailures: async () => {},
    countLinksByOrderNumber: async (numbers) => new Map(numbers.map((number) => [number, 1])),
    recordRefusedAction: async () => { state.refusals += 1 },
    clearUnresolvedReads: async () => { state.unresolvedCleared += 1 },
    recordScopeMismatchRead: async () => {
      state.count += 1
      state.nextAt = state.now + scopeMismatchBackoffMs(state.count)
      return { count: state.count }
    },
    escalateScopeMismatch: async () => {
      if (state.quarantinedAt !== null || state.count < DISPATCH_SCOPE_MISMATCH_MAX_READS) return { escalated: false }
      state.quarantinedAt = state.now
      state.escalations += 1
      return { escalated: true }
    },
    clearScopeMismatch: async () => {
      if (state.count > 0 || state.nextAt !== null) state.cleared += 1
      state.count = 0
      state.nextAt = null
    },
  }
  return { state, deps }
}

test('back-off schedule: 10, 20, 40, 80, 160, 320 minutes, then capped at 6 hours', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 40].map((n) => scopeMismatchBackoffMs(n) / MIN), [10, 20, 40, 80, 160, 320, 360, 360, 360, 360, 360])
  assert.equal(scopeMismatchBackoffMs(1), DISPATCH_SCOPE_MISMATCH_BASE_DELAY_MS)
  assert.equal(scopeMismatchBackoffMs(0), DISPATCH_SCOPE_MISMATCH_BASE_DELAY_MS, 'never shorter than the base')
  assert.equal(scopeMismatchBackoffMs(1000), DISPATCH_SCOPE_MISMATCH_MAX_DELAY_MS, 'no overflow')
})

test('a mismatch that never clears is read at most MAX times over about 29 hours, escalated exactly once, then not polled again', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  // A sweep every 5 minutes for 7 days.
  for (let tick = 0; tick < 7 * 24 * 12; tick += 1) {
    state.now = tick * 5 * MIN
    await runWmsDispatchSweepCore(deps)
  }
  assert.equal(state.polls, DISPATCH_SCOPE_MISMATCH_MAX_READS, 'bounded: a week of sweeps reads the link only MAX times')
  assert.equal(state.escalations, 1, 'escalated once, not every pass')
  assert.equal(state.refusals, DISPATCH_SCOPE_MISMATCH_MAX_READS, 'the HIGH row is written when the link is read, not on every sweep')
  assert.equal(state.errors, 0, 'never an error: never dead-lettered, never read by the breaker')
  assert.ok(state.quarantinedAt !== null && state.quarantinedAt <= 30 * 60 * MIN, 'set aside inside about 29 hours')
})

test('reads before the cap are backed off and do not escalate; the pass that reaches the cap escalates and does not clear the standing exception', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  for (let read = 1; read < DISPATCH_SCOPE_MISMATCH_MAX_READS; read += 1) {
    state.now = (state.nextAt ?? 0)
    await runWmsDispatchSweepCore(deps)
    assert.equal(state.count, read)
    assert.equal(state.escalations, 0)
  }
  const unresolvedClearedBefore = state.unresolvedCleared
  state.now = state.nextAt as number
  const { logs } = await runWmsDispatchSweepCore(deps)
  assert.equal(state.escalations, 1)
  assert.equal(state.unresolvedCleared, unresolvedClearedBefore, 'the escalation is not undone by the unresolved-streak reset')
  assert.match(logs[0].reason, /polling stopped and a person has been asked to resolve it/)
  assert.equal(logs[0].action, 'pending')
})

test('a link in back-off is not read until the wait is over', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 1)
  state.now = 9 * MIN
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 1, 'still inside the first 10 minutes')
  state.now = 10 * MIN
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 2)
  state.now = 29 * MIN
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 2, 'the second wait is 20 minutes')
  state.now = 30 * MIN
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 3)
})

test('resolution: a read that matches again ends the streak and the despatch is applied as normal', async () => {
  let mismatch = true
  const { state, deps } = rig({ mismatch: () => mismatch })
  for (let read = 0; read < 3; read += 1) {
    state.now = state.nextAt ?? 0
    await runWmsDispatchSweepCore(deps)
  }
  assert.equal(state.count, 3)
  mismatch = false
  state.now = state.nextAt as number
  const { counters } = await runWmsDispatchSweepCore(deps)
  assert.equal(counters.dispatched, 1)
  assert.equal(state.count, 0)
  assert.equal(state.nextAt, null)
  assert.equal(state.escalations, 0)
})

test('resolution after the escalation: a replay (the streak columns reset and the link back in the candidate set) resumes normal processing', async () => {
  let mismatch = true
  const { state, deps } = rig({ mismatch: () => mismatch })
  for (let tick = 0; tick < 3 * 24 * 12; tick += 1) {
    state.now = tick * 5 * MIN
    await runWmsDispatchSweepCore(deps)
  }
  assert.equal(state.escalations, 1)
  const pollsBefore = state.polls
  // A person fixes the order and replays it from Sync > Exceptions (replayStuckDispatch resets both streak columns and the quarantine).
  mismatch = false
  state.quarantinedAt = null
  state.count = 0
  state.nextAt = null
  state.now += 5 * MIN
  const { counters } = await runWmsDispatchSweepCore(deps)
  assert.equal(counters.dispatched, 1)
  assert.equal(state.polls, pollsBefore + 1)
})

test('a connector without the back-off deps behaves as before (read every pass, nothing escalated)', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  delete deps.recordScopeMismatchRead
  delete deps.escalateScopeMismatch
  delete deps.clearScopeMismatch
  for (let pass = 0; pass < 20; pass += 1) await runWmsDispatchSweepCore(deps)
  assert.equal(state.polls, 20)
  assert.equal(state.escalations, 0)
})

test('an escalation another sweep already made is not raised twice', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  let calls = 0
  deps.escalateScopeMismatch = async () => { calls += 1; return { escalated: false } }
  for (let read = 0; read < DISPATCH_SCOPE_MISMATCH_MAX_READS + 2; read += 1) {
    state.now = state.nextAt ?? 0
    await runWmsDispatchSweepCore(deps)
  }
  assert.ok(calls >= 1)
  assert.equal(state.escalations, 0)
})

test('the poll selections carry the back-off filter (source-level pin): candidates, reconcile rotation, and both delta look-ups', async () => {
  const { readFileSync } = await import('node:fs')
  const text = readFileSync(new URL('../lib/domain/wms/dispatch-sweep.ts', import.meta.url), 'utf8')
  assert.equal((text.match(/AND: \[scopeMismatchDueWhere\(\)\]/g) ?? []).length, 4)
  const due = scopeMismatchDueWhere(new Date('2026-12-20T10:00:00Z'))
  assert.deepEqual(due, { OR: [{ dispatchScopeMismatchNextAt: null }, { dispatchScopeMismatchNextAt: { lte: new Date('2026-12-20T10:00:00Z') } }] })
})

test('the replay and re-point writers reset the streak (source-level pin)', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['../app/actions/sync-exceptions.ts', '../lib/domain/wms/order-push-sweep.ts', '../app/actions/wms-order-push.ts', '../lib/domain/wms/dispatch-sweep.ts']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(text, /dispatchScopeMismatchCount: 0/, file)
    assert.match(text, /dispatchScopeMismatchNextAt: null/, file)
  }
})

test('a replay that lands between the count and the back-off write is not overwritten by a back-off', async () => {
  const { recordScopeMismatchReadOn } = await import('../lib/domain/wms/dispatch-sweep.ts')
  const row = { count: 2, nextAt: null as Date | null }
  const store = {
    async update() { row.count += 1; return { dispatchScopeMismatchCount: row.count } },
    async updateMany(args: { where: { dispatchScopeMismatchCount: number }; data: { dispatchScopeMismatchNextAt: Date } }) {
      if (row.count !== args.where.dispatchScopeMismatchCount) return { count: 0 }
      row.nextAt = args.data.dispatchScopeMismatchNextAt
      return { count: 1 }
    },
  }
  // Undisturbed: count 3, next read 40 minutes on.
  assert.deepEqual(await recordScopeMismatchReadOn(store as never, 'l1', () => 0), { count: 3 })
  assert.equal(row.nextAt?.getTime(), 40 * MIN)
  // A replay (the person releases the link) between the two writes.
  row.nextAt = null
  const racing = { ...store, async update() { row.count += 1; const value = row.count; row.count = 0; return { dispatchScopeMismatchCount: value } } }
  await recordScopeMismatchReadOn(racing as never, 'l1', () => 0)
  assert.equal(row.nextAt, null, 'the replayed link keeps no back-off')
  assert.equal(row.count, 0)
})

test('two sweeps at the cap: the one that loses the escalation does not clear the standing exception (the link stays set aside, alerted once)', async () => {
  const { state, deps } = rig({ mismatch: () => true })
  // The unresolved-streak reset really clears the set-aside stamp, as the real one does.
  deps.clearUnresolvedReads = async () => { state.unresolvedCleared += 1; state.quarantinedAt = null }
  state.count = DISPATCH_SCOPE_MISMATCH_MAX_READS - 1
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.escalations, 1)
  assert.notEqual(state.quarantinedAt, null)
  // A second sweep that had already read the link before it was set aside reaches the cap too and loses the compare-and-set.
  deps.listCandidates = async () => [candidate]
  await runWmsDispatchSweepCore(deps)
  assert.equal(state.escalations, 1, 'alerted once')
  assert.equal(state.unresolvedCleared, 0, 'the loser did not reset the unresolved state')
  assert.notEqual(state.quarantinedAt, null, 'still set aside, still on Sync > Exceptions')
})
