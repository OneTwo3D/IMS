import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A WooCommerce cancellation or withdrawal on a hand-linked order: its own inbox family, a Mark handled action that RESOLVES the row (who and when kept),
 * and no second row for the same status afterwards. The fake database APPLIES every `where` it is given (equality, `in`), so a wrong-family id or a
 * wrong-status row is really refused.
 */

type Row = Record<string, unknown> & { id: string }
const logs: Row[] = []
const tasks: Row[] = []
const permissions: string[] = []
let pushLink: Record<string, unknown> | null = null
let failWrites = false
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
  create: async ({ data }: { data: Record<string, unknown> }) => { if (failWrites) throw new Error('pool timeout'); logs.push({ id: `log-${nextId++}`, createdAt: new Date(), ...data }) },
  update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { Object.assign(logs.find((r) => r.id === where.id)!, data) },
  updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const hit = logs.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }
  },
  deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
    const hit = logs.filter((r) => matches(r, where)); for (const r of hit) logs.splice(logs.indexOf(r), 1); return { count: hit.length }
  },
}
const wmsOperatorTask = { createMany: async ({ data }: { data: Row[] }) => { tasks.push(...data); return { count: data.length } } }
const fakeDb = {
  shoppingSyncLog: logTable,
  shoppingOrderLink: { findUnique: async () => ({ orderId: 'so-hand', handLinked: true }) },
  wmsOrderPushLink: { findUnique: async () => pushLink },
  $transaction: async (fn: (t: unknown) => unknown) => fn({ $queryRaw: async () => [], shoppingSyncLog: logTable, wmsOperatorTask }),
}
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireFreshPermission: async () => ({ user: { id: 'user-1', email: 'ops@example.com' } }),
    requirePermission: async (p: string) => { permissions.push(p); return { user: { id: 'user-1', email: 'ops@example.com' } } },
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Row) => { activity.push(entry) } } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValues: async () => new Map<string, string>(), getSettingValue: async () => null } })
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

function reset() { logs.length = 0; activity.length = 0; tasks.length = 0; permissions.length = 0; pushLink = null; failWrites = false }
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

  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }) // a redelivery with nothing in between
  assert.equal(open().length, 0, 'no re-surfacing after dismissal while the status has not changed')

  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'pending-wdraw' }) // a NEW status change
  assert.equal(open().length, 1)
  assert.equal(logs.filter((r) => r.status === 'SYNCED').length, 0, 'the older handled row is replaced by the new open one')
})

test('cancelled -> handled -> processing -> cancelled raises a NEW open row (a later cancel is never suppressed by an earlier handled one)', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal((await dismissWcHandLinkedStatusChange(open()[0].id)).success, true)
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing' }), false)
  assert.equal(logs.filter((r) => r.status === 'SYNCED').length, 0, 'an intervening normal status re-arms')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), true)
  assert.equal(open().length, 1, 'the second cancel is held again')
  // The same for a withdrawal that was rejected and filed again.
  assert.equal((await dismissWcHandLinkedStatusChange(open()[0].id)).success, true)
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing' })
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'pending-wdraw' })
  assert.equal(open().length, 1)
})

test('Mark handled needs sales.process as well as sync', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  const { dismissWcHandLinkedStatusChange } = await import('../app/actions/sync-exceptions.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  await dismissWcHandLinkedStatusChange(open()[0].id)
  assert.ok(permissions.includes('sales.process'))
})

test('FAIL CLOSED: a failed row write THROWS (so the delivery is retried) and leaves no half-written state', async () => {
  reset()
  failWrites = true
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  await assert.rejects(() => surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), /pool timeout/)
  assert.equal(open().length, 0)
  // The entry points a delivery takes propagate it, so the webhook answers its retry path rather than 200.
  const { applyWithdrawalToLinkedOrder } = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
  await assert.rejects(() => applyWithdrawalToLinkedOrder({ id: 920, number: '920', status: 'cancelled' } as never), /pool timeout/)
})

test('an order ALREADY IN THE WAREHOUSE raises an operator task (never an automatic cancel) and the row says so', async () => {
  reset()
  pushLink = { connector: 'mintsoft', externalOrderId: 'M-9', externalOrderNumber: 'WMS-9', state: 'SYNCED', order: { orderNumber: 'SO-9' } }
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].externalOrderId, 'M-9')
  assert.match(String(tasks[0].queryText), /stop it in the warehouse system/)
  assert.equal((open()[0].payload as { inWarehouse: boolean }).inWarehouse, true)
  assert.match(String(open()[0].errorMessage), /ALREADY IN THE WAREHOUSE/)
  // Not in the warehouse yet: no task.
  reset()
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(tasks.length, 0)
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
