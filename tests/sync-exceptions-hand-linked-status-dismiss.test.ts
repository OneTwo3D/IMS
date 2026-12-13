import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A WooCommerce cancellation or withdrawal on a hand-linked order: its own inbox family, a Mark handled action that RESOLVES the row (who and when kept),
 * and no second row for the same status afterwards. The fake database APPLIES every `where` it is given (equality, `in`), so a wrong-family id or a
 * wrong-status row is really refused.
 */

type Row = Record<string, unknown> & { id: string }
const logs: Row[] = []
const activity: Row[] = []
let nextId = 1

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    const have = row[key]
    if (want && typeof want === 'object' && 'in' in (want as object)) return ((want as { in: unknown[] }).in).includes(have)
    return have === want
  })
}
const logTable = {
  findFirst: async ({ where }: { where: Record<string, unknown> }) => logs.find((r) => matches(r, where)) ?? null,
  findMany: async ({ where }: { where: Record<string, unknown> }) => logs.filter((r) => matches(r, where)),
  create: async ({ data }: { data: Record<string, unknown> }) => { logs.push({ id: `log-${nextId++}`, createdAt: new Date(), ...data }) },
  update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { Object.assign(logs.find((r) => r.id === where.id)!, data) },
  updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const hit = logs.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }
  },
  deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
    const hit = logs.filter((r) => matches(r, where)); for (const r of hit) logs.splice(logs.indexOf(r), 1); return { count: hit.length }
  },
}
const fakeDb = {
  shoppingSyncLog: logTable,
  shoppingOrderLink: { findUnique: async () => ({ orderId: 'so-hand', handLinked: true }) },
  $transaction: async (fn: (t: unknown) => unknown) => fn({ $queryRaw: async () => [], shoppingSyncLog: logTable }),
}
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requirePermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Row) => { activity.push(entry) } } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValues: async () => new Map<string, string>(), getSettingValue: async () => null } })
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

function reset() { logs.length = 0; activity.length = 0 }
const open = () => logs.filter((r) => r.recordKind === 'wc_hand_linked_status_change' && r.status === 'QUARANTINED')

test('surfacing writes one open row; the same status again writes no second one', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), true)
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(open().length, 1)
  assert.match(String(open()[0].errorMessage), /held from the warehouse until handled/)
})

test('Mark handled RESOLVES the row with who and when, and the same status is NOT raised again; a different status is', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  const id = open()[0].id
  const result = await dismissWcHandLinkedStatusChange(id)
  assert.equal(result.success, true)
  assert.equal(open().length, 0)
  const resolved = logs.find((r) => r.id === id)!
  assert.equal(resolved.status, 'SYNCED', 'kept, not deleted')
  assert.equal((resolved.payload as { handledBy: string }).handledBy, 'user-1')
  assert.ok((resolved.payload as { handledAt: string }).handledAt)
  assert.equal(activity.at(-1)!.action, 'wc_hand_linked_status_change_dismissed')

  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }) // a later delivery, same status
  assert.equal(open().length, 0, 'no re-surfacing after dismissal with the same status')

  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'pending-wdraw' }) // a NEW status change
  assert.equal(open().length, 1)
  assert.equal(logs.filter((r) => r.status === 'SYNCED').length, 0, 'the older handled row is replaced by the new open one')
})

test('Mark handled refuses a row of another family (an edit-drift row) and an already handled row, and changes nothing', async () => {
  reset()
  logs.push({ id: 'edit-1', connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrderEdit', recordKind: 'wc_order_edit_drift', status: 'QUARANTINED', entityId: 'so-hand', externalId: '920' })
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  const wrong = await dismissWcHandLinkedStatusChange('edit-1')
  assert.equal(wrong.success, false)
  assert.equal(logs[0].status, 'QUARANTINED', 'the edit-drift row is untouched')
  assert.equal(activity.length, 0)

  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  const id = open()[0].id
  assert.equal((await dismissWcHandLinkedStatusChange(id)).success, true)
  assert.equal((await dismissWcHandLinkedStatusChange(id)).success, false, 'a second press finds no open row')
})
