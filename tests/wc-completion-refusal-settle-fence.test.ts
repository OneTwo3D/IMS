import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Settling an open WooCommerce completion refusal from a NON-completed store event reads the row, compares event times and closes it,
 * all inside ONE transaction that first takes the order row lock (the lock the raise path takes). The real race is pinned in
 * tests/concurrency/wc-completion-refusal-settle-race.concurrent.test.ts; this pins the sequence and the existing rules.
 */

const calls: string[] = []
const state = { row: null as { id: string; payload: Record<string, unknown> | null } | null, updates: 0 }

const tx = {
  $queryRaw: async (strings: TemplateStringsArray) => { calls.push(`raw:${strings.join('?').replace(/\s+/g, ' ').trim()}`); return [] },
  shoppingSyncLog: {
    findFirst: async () => { calls.push('find'); return state.row },
    updateMany: async () => { calls.push('update'); state.updates += 1; return { count: 1 } },
  },
}
mock.module('@/lib/db', {
  namedExports: { db: { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } },
})

const resolveWcCompletionRefusalIfNewer = (orderId: string, eventAt: Date | null) =>
  import('@/lib/connectors/woocommerce/sync/completion-refusal').then((m) => m.resolveWcCompletionRefusalIfNewer(orderId, eventAt))

const T1 = new Date('2026-12-01T10:00:00Z')
const T2 = new Date('2026-12-01T11:00:00Z')

function reset(payload: Record<string, unknown> | null) {
  calls.length = 0
  state.updates = 0
  state.row = { id: 'row1', payload }
}

test('locks the order row before reading, and closes a strictly newer settle', async () => {
  reset({ refusal: 'coverage_shortfall', refusedEventAt: T1.toISOString() })
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T2), 1)
  assert.match(calls[0], /FOR UPDATE/)
  assert.deepEqual(calls.slice(1), ['find', 'update'])
})

test('an older or equal event settles nothing', async () => {
  reset({ refusal: 'coverage_shortfall', refusedEventAt: T2.toISOString() })
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T1), 0)
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T2), 0)
  assert.equal(state.updates, 0)
})

test('no event time settles nothing and takes no lock; a refusal with no recorded time is settled by any dated event', async () => {
  reset({ refusal: 'coverage_shortfall', refusedEventAt: T2.toISOString() })
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', null), 0)
  assert.equal(calls.length, 0)
  reset({ refusal: 'coverage_shortfall', refusedEventAt: null })
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T1), 1)
})

test('an operator-parked reopen is never settled by a store event', async () => {
  reset({ refusal: 'store_reopened_operator_decision', refusedEventAt: T1.toISOString() })
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T2), 0)
  assert.equal(state.updates, 0)
})

test('no open row settles nothing', async () => {
  calls.length = 0
  state.row = null
  assert.equal(await resolveWcCompletionRefusalIfNewer('o1', T2), 0)
  assert.equal(state.updates, 0)
})
