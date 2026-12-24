import assert from 'node:assert/strict'
import test from 'node:test'

import {
  retryWaitingRefundAccounting,
  selectWaitingRefundsForRun,
  waitingRefundCursor,
  WAITING_REFUND_RETRY_TIME_BUDGET_MS,
  WAITING_REFUND_RETRY_LIMIT,
  WAITING_REFUND_RETRY_MIN_AGE_MS,
  type WaitingRefundRetryDeps,
} from '@/lib/domain/sales/waiting-refund-retry'

const made = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i))
const candidates = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `r${i}`, createdAt: made(i), accountingWarning: null }))
const after = (i: number) => waitingRefundCursor(candidates(i + 1)[i]!)
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id)

test('after a run that reached the newest, the oldest is first again', () => {
  assert.deepEqual(ids(selectWaitingRefundsForRun(candidates(3), after(2), 3)), ['r0', 'r1', 'r2'])
  assert.deepEqual(ids(selectWaitingRefundsForRun(candidates(3), null, 3)), ['r0', 'r1', 'r2'])
})

test('more than one run takes: each run starts after the last and wraps, so every refund is reached', () => {
  const waiting = candidates(5)
  assert.deepEqual(ids(selectWaitingRefundsForRun(waiting, null, 2)), ['r0', 'r1'])
  assert.deepEqual(ids(selectWaitingRefundsForRun(waiting, after(1), 2)), ['r2', 'r3'])
  assert.deepEqual(ids(selectWaitingRefundsForRun(waiting, after(3), 2)), ['r4', 'r0'])
})

test('the cursor\'s refund has left the list: the run goes on from its place, not from the oldest', () => {
  const waiting = candidates(5).filter((refund) => refund.id !== 'r2')
  assert.deepEqual(ids(selectWaitingRefundsForRun(waiting, after(2), 2)), ['r3', 'r4'])
  // Same instant: the id decides.
  const twins = ['a', 'c', 'd'].map((id) => ({ id, createdAt: made(0), accountingWarning: null }))
  assert.deepEqual(ids(selectWaitingRefundsForRun(twins, waitingRefundCursor({ id: 'b', createdAt: made(0), accountingWarning: null }), 1)), ['c'])
})

function deps(count: number, overrides: Partial<WaitingRefundRetryDeps> = {}) {
  const seen = { retried: [] as string[], cursor: [] as string[], before: [] as Date[] }
  const value: WaitingRefundRetryDeps = {
    accountingOn: async () => true,
    loadWaiting: async (before) => { seen.before.push(before); return candidates(count) },
    readCursor: async () => seen.cursor.at(-1) ?? null,
    writeCursor: async (id) => { seen.cursor.push(id) },
    retry: async (id) => { seen.retried.push(id); return { success: true } },
    ...overrides,
  }
  return { deps: value, seen }
}

test('accounting off: nothing is loaded or retried', async () => {
  const { deps: d, seen } = deps(2, { accountingOn: async () => false })
  assert.deepEqual(await retryWaitingRefundAccounting(d), { attempted: 0, succeeded: 0, refused: 0, accountingOff: true })
  assert.equal(seen.before.length, 0)
  assert.equal(seen.retried.length, 0)
})

test('only refunds older than the minimum age are asked for', async () => {
  const { deps: d, seen } = deps(0)
  const now = new Date('2026-12-24T12:00:00Z')
  await retryWaitingRefundAccounting(d, now)
  assert.equal(seen.before[0]!.getTime(), now.getTime() - WAITING_REFUND_RETRY_MIN_AGE_MS)
})

test('a refused, a skipped and a throwing retry: the run goes on and only refusals are counted', async () => {
  const { deps: d } = deps(4, {
    retry: async (id) => {
      if (id === 'r0') return { success: false, error: 'no' }
      if (id === 'r1') return { success: false, skipped: true }
      if (id === 'r2') throw new Error('boom')
      return { success: true }
    },
  })
  assert.deepEqual(await retryWaitingRefundAccounting(d), { attempted: 4, succeeded: 1, refused: 2 })
})

test('two runs over more refunds than one takes reach them all, though every one is refused', async () => {
  const { deps: d, seen } = deps(WAITING_REFUND_RETRY_LIMIT + 3, { retry: async (id) => { seen.retried.push(id); return { success: false } } })
  await retryWaitingRefundAccounting(d)
  await retryWaitingRefundAccounting(d)
  assert.equal(new Set(seen.retried).size, WAITING_REFUND_RETRY_LIMIT + 3)
})

test('no further refund is started after the time budget, and the next run goes on from there', async () => {
  let now = 0
  const { deps: d, seen } = deps(5, { clock: () => now, retry: async (id) => { seen.retried.push(id); now += WAITING_REFUND_RETRY_TIME_BUDGET_MS / 2; return { success: true } } })
  assert.deepEqual(await retryWaitingRefundAccounting(d), { attempted: 2, succeeded: 2, refused: 0 })
  assert.equal(seen.cursor.at(-1), after(1), 'the cursor is only as far as what was attempted')
  await retryWaitingRefundAccounting(d)
  assert.deepEqual(seen.retried, ['r0', 'r1', 'r2', 'r3'])
})
