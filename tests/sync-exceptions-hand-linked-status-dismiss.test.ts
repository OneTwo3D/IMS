import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A WooCommerce cancellation or withdrawal on a hand-linked order has its own inbox row family and a Mark handled action: nothing else ever clears the row.
 */

type Row = Record<string, unknown>
const state = { row: null as Row | null, deleted: [] as Row[], activity: [] as Row[] }

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requirePermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Row) => { state.activity.push(entry) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      shoppingSyncLog: {
        findFirst: async () => state.row,
        deleteMany: async ({ where }: { where: Row }) => { state.deleted.push(where); const had = state.row; state.row = null; return { count: had ? 1 : 0 } },
      },
    },
  },
})

test('Mark handled deletes only the open hand-linked status row, records who did it, and says it clears only the row', async () => {
  state.row = { id: 'log-1', entityId: 'so-1', externalId: '920' }
  state.deleted = []; state.activity = []
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  const result = await dismissWcHandLinkedStatusChange('log-1')
  assert.equal(result.success, true)
  assert.equal(state.deleted.length, 1)
  assert.equal(state.deleted[0].recordKind, 'wc_hand_linked_status_change')
  assert.equal(state.deleted[0].status, 'QUARANTINED')
  assert.equal(state.deleted[0].id, 'log-1')
  assert.equal(state.activity[0].action, 'wc_hand_linked_status_change_dismissed')
  assert.match(String(state.activity[0].description), /clears only the exception row/)
})

test('Mark handled on a row that is already gone is refused and writes nothing', async () => {
  state.row = null
  state.deleted = []; state.activity = []
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  const result = await dismissWcHandLinkedStatusChange('log-1')
  assert.equal(result.success, false)
  assert.equal(state.activity.length, 0)
})
