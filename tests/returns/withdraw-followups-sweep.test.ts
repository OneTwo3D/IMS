/** The sweep of owed withdrawal follow-ups, one row at a time: a failing row, a closed one, one already warned about, the time budget. */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

let rows: Array<{ refundId: string; orderId: string; reversal: unknown }> = []
let gone = new Set<string>()
let breaks = new Set<string>()
let blocked = new Set<string>()
let warned = new Set<string>()
let done: string[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrderRefundDeletion: {
        findMany: async () => rows,
        updateMany: async ({ where }: { where: { refundId: string } }) => { done.push(where.refundId); return { count: 1 } },
        update: async ({ where, data }: { where: { refundId: string }; data: { reversal: unknown } }) => { rows.find((each) => each.refundId === where.refundId)!.reversal = data.reversal },
      },
      salesOrderRefund: {
        count: async ({ where }: { where: { id: string } }) => {
          if (breaks.has(where.id)) throw new Error('read failed')
          return gone.has(where.id) ? 0 : 1
        },
      },
      activityLog: {
        findFirst: async ({ where }: { where: { entityId: string } }) => (warned.has(where.entityId) ? { id: 'w' } : null),
        create: async ({ data }: { data: { entityId: string } }) => { warned.add(data.entityId) },
      },
    },
  },
})
mock.module('@/app/actions/allocation', {
  namedExports: { autoAllocateOrder: async (orderId: string) => (blocked.has(orderId) ? { success: false, failed: true } : { success: true }) },
})

const row = (id: string) => ({ refundId: id, orderId: id, reversal: { lines: [] } })
const sweep = async (options?: { budgetMs?: number }) => (await import('@/lib/domain/returns/case-refund-withdraw')).completeOwedWithdrawalFollowUps(options)

function reset() {
  rows = []
  gone = new Set()
  breaks = new Set()
  blocked = new Set()
  warned = new Set()
  done = []
}

test('a row that fails does not stop the others, and is reported as new only once', async (t) => {
  t.mock.method(console, 'error', () => {})
  reset()
  rows = [row('broken'), row('blocked'), row('gone'), row('fine')]
  breaks = new Set(['broken'])
  blocked = new Set(['blocked'])
  gone = new Set(['gone'])
  assert.deepEqual(await sweep(), { completed: 1, owed: 2, newlyOwed: 2 })
  assert.deepEqual(done, ['gone', 'fine'], 'a row with nothing to follow up is closed')
  rows = [row('broken'), row('blocked')]
  assert.deepEqual(await sweep(), { completed: 0, owed: 2, newlyOwed: 0 })
})

test('out of time, one row is still done each run', async () => {
  reset()
  rows = [row('a'), row('b')]
  assert.deepEqual(await sweep({ budgetMs: 0 }), { completed: 1, owed: 0, newlyOwed: 0 })
  assert.deepEqual(done, ['a'])
})

test('a row that always fails goes to the back, so a newer one is not kept waiting', async (t) => {
  t.mock.method(console, 'error', () => {})
  reset()
  rows = [row('broken'), row('newer')]
  breaks = new Set(['broken'])
  assert.deepEqual(await sweep({ budgetMs: 0 }), { completed: 0, owed: 1, newlyOwed: 1 })
  assert.deepEqual(await sweep({ budgetMs: 0 }), { completed: 1, owed: 0, newlyOwed: 0 })
  assert.deepEqual(done, ['newer'])
})

test('fifty rows that keep failing do not keep the next one out of the run after', async (t) => {
  t.mock.method(console, 'error', () => {})
  reset()
  const failing = Array.from({ length: 50 }, (_, index) => `broken-${index}`)
  rows = [...failing.map(row), row('newer')]
  breaks = new Set(failing)
  assert.deepEqual(await sweep(), { completed: 0, owed: 50, newlyOwed: 50 })
  assert.deepEqual((await sweep()).completed, 1)
  assert.deepEqual(done, ['newer'])
})
