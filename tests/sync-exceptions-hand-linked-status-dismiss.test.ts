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
    if (want && typeof want === 'object' && 'path' in (want as object)) {
      const w = want as { path: string[]; equals: unknown }
      return w.path.reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), have) === w.equals
    }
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
  delete: async ({ where }: { where: { id: string } }) => { logs.splice(logs.findIndex((r) => r.id === where.id), 1) },
  deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
    const hit = logs.filter((r) => matches(r, where)); for (const r of hit) logs.splice(logs.indexOf(r), 1); return { count: hit.length }
  },
}
const wmsOperatorTask = { findMany: async () => [] as Row[], update: async () => ({}), createMany: async ({ data }: { data: Row[] }) => { tasks.push(...data); return { count: data.length } } }
const fakeDb = {
  shoppingSyncLog: logTable,
  shoppingOrderLink: { findUnique: async () => ({ orderId: 'so-hand', handLinked: true }) },
  wmsOrderPushLink: { findUnique: async () => pushLink },
  $transaction: async (fn: (t: unknown) => unknown) => fn({ $queryRaw: async () => [], shoppingSyncLog: logTable, wmsOperatorTask, wmsOrderPushLink: fakeDb.wmsOrderPushLink }),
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

const pushLinkRow = (over: Record<string, unknown>) => ({ connector: 'mintsoft', externalOrderId: null, externalOrderNumber: null, state: 'PENDING_CREATE', lastAttemptAt: null, dispatchedCallFloor: 0, pushedAt: null, cancelledAt: null, order: { orderNumber: 'SO-9' }, ...over })

test('every push state except "never sent" counts as possibly in the warehouse: a create in flight, DEAD_LETTER, AMBIGUOUS, HELD raise the task; queued/never-dispatched, no-remote-call and cancelled do not', async () => {
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  const cases: Array<[string, Record<string, unknown> | null, boolean]> = [
    ['no link', null, false],
    ['queued, never dispatched', pushLinkRow({}), false],
    ['create in flight (dispatch stamp)', pushLinkRow({ lastAttemptAt: new Date() }), true],
    ['validation failed, nothing sent', pushLinkRow({ state: 'VALIDATION_FAILED' }), false],
    ['validation failed after a remote attempt', pushLinkRow({ state: 'VALIDATION_FAILED', dispatchedCallFloor: 2 }), true],
    ['cancelled before any create', pushLinkRow({ state: 'CANCELLED', cancelledAt: new Date() }), false],
    ['dead letter', pushLinkRow({ state: 'DEAD_LETTER', dispatchedCallFloor: 1, externalOrderId: 'M-3' }), true],
    ['ambiguous create', pushLinkRow({ state: 'AMBIGUOUS_CREATE' }), true],
    ['held with a warehouse order', pushLinkRow({ state: 'HELD', externalOrderId: 'M-4', pushedAt: new Date() }), true],
    ['held, cancelled, never created', pushLinkRow({ state: 'HELD', cancelledAt: new Date() }), false],
    ['synced', pushLinkRow({ state: 'SYNCED', externalOrderId: 'M-5', pushedAt: new Date() }), true],
  ]
  for (const [name, link, expectTask] of cases) {
    reset()
    pushLink = link
    await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
    assert.equal(tasks.length, expectTask ? 1 : 0, name)
    assert.equal((open()[0].payload as { inWarehouse: boolean }).inWarehouse, expectTask, name)
  }
})

test('RACE: a row written while the create was not yet in the warehouse raises the task when the SAME status is surfaced again after the order got there, once', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(tasks.length, 0)
  assert.equal(open().length, 1)
  pushLink = pushLinkRow({ state: 'SYNCED', externalOrderId: 'M-9', pushedAt: new Date() })
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), true)
  assert.equal(tasks.length, 1, 'the task is raised now')
  assert.equal(open().length, 1, 'still one open row')
  assert.equal((open()[0].payload as { inWarehouse: boolean }).inWarehouse, true)
  assert.match(String(open()[0].errorMessage), /ALREADY IN THE WAREHOUSE/)
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(tasks.length, 1, 'not raised a second time')
})

test('the hand-linked task has its own reason and wording (not "cancel not honoured") and never names the warehouse vendor', async () => {
  reset()
  pushLink = pushLinkRow({ state: 'SYNCED', externalOrderId: 'M-9', pushedAt: new Date() })
  const { surfaceHandLinkedWooStatusChange } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(tasks[0].reason, 'HAND_LINKED_WC_CANCEL')
  const { WMS_OPERATOR_TASK_REASON_LABELS } = await import('../lib/domain/wms/operator-tasks.ts')
  const label = WMS_OPERATOR_TASK_REASON_LABELS.HAND_LINKED_WC_CANCEL
  assert.match(label, /Cancelled in WooCommerce after it was sent to the warehouse: stop it in the warehouse system/)
  assert.doesNotMatch(label + String(tasks[0].queryText), /mintsoft/i)
  assert.notEqual(label, WMS_OPERATOR_TASK_REASON_LABELS.CANCEL_NOTICE)
})

test('a later delivery with an ordinary status that is provably NEWER clears a "not verified" hold, but not a stale, undated, refunded, failed or trash one, and never a real cancel row', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange, writeHandLinkedStatusRow } = await import('../lib/connectors/woocommerce/sync/hand-link.ts')
  const tx = { $queryRaw: async () => [], shoppingSyncLog: logTable, wmsOperatorTask, wmsOrderPushLink: fakeDb.wmsOrderPushLink }
  await writeHandLinkedStatusRow(tx as never, { orderId: 'so-hand', externalOrderId: '920', label: 'WooCommerce order 920', kind: 'unverified', status: 'unverified' })
  assert.equal(open().length, 1)
  const future = new Date(Date.now() + 3_600_000).toISOString().replace(/Z$/, '')
  const past = new Date(Date.now() - 3_600_000).toISOString().replace(/Z$/, '')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing' }), false)
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing', date_modified_gmt: past }), false)
  for (const status of ['refunded', 'failed', 'trash']) await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status, date_modified_gmt: future })
  assert.equal(open().length, 1, 'undated, stale and non-clearing deliveries leave the hold')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing', date_modified_gmt: future }), false)
  assert.equal(open().length, 0, 'the unverified hold is gone')
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(open().length, 1)
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'processing' })
  assert.equal(open().length, 1, 'a real cancel row is left for an operator')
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
