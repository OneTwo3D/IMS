import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE OPERATOR "MARK HANDLED" ACTION FOR A LOST STORE-CREDIT ALLOCATION ROW, AGAINST A REAL POSTGRES. The row is not closed by the watchdog, so this action is its only close path:
 * the tests drive the real server action (not a direct update), then the raiser, to prove a handled invoice is never relisted with an instruction, alerted or raised again.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/store-credit-lost-allocation-handled.test.ts would have been skipped.')
}

const auth: { permissions: Set<string>; fresh: boolean; userId?: string } = { permissions: new Set<string>(['sales.refund']), fresh: true }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'u-handled' } }),
    requireFreshPermission: async (permission: string) => {
      if (!auth.permissions.has(permission)) throw new Error(`Forbidden: missing permission ${permission}`)
      if (!auth.fresh) throw Object.assign(new Error('fresh auth'), { freshAuth: true })
      return { user: { id: auth.userId } }
    },
    freshAuthFailureResult: (e: { freshAuth?: boolean }) => (e?.freshAuth ? { success: false, freshAuthRequired: true } : null),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { entityType: string; entityId: string; action: string; userId?: string; description: string }) => {
  const { db } = await import('../../lib/db')
  await db.activityLog.create({ data: { entityType: e.entityType as never, entityId: e.entityId, action: e.action, tag: 'accounting', userId: e.userId ?? null, description: e.description } })
} } })

const payloadFor = (invoiceNumber: string, refundId: number) => ({ invoiceNumber, _storeCreditSettlement: { version: 1, credits: [{ code: 'c', gross: '10', origin: 'refund', refundId }] } })

test('[db] Mark handled: closes the row as OPERATOR_CONFIRMED with who and when; a later lost invoice reopens it naming only the new one, with the handled one as "already handled"', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const sweep = await import('../../lib/connectors/xero/store-credit-settlement-sweep')
  const actions = await import('../../app/actions/refused-actions')
  const run = randomUUID().slice(0, 8)
  const order = `so-mh-${run}`
  const A = `INV ${run}: A`, B = `INV-${run}-B`
  const user = await db.user.create({ data: { email: `mh-${run}@example.test`, name: 'MH', role: 'FINANCE', active: true, passwordHash: 'x' } })
  ;auth.userId = user.id
  const ids: string[] = []
  const mk = async (n: string, r: number) => { ids.push((await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order, payload: payloadFor(n, r) } as never, select: { id: true } })).id) }
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
    await db.user.delete({ where: { id: user.id } }).catch(() => {})
  })
  const row = () => db.refusedAction.findFirstOrThrow({ where: { entityId: order, gate: 'SC_ALLOCATION_UNRECORDED' } })
  const mine = (l: Array<{ orderId: string; invoiceNumber: string }>) => l.filter((x) => x.orderId === order).map((x) => x.invoiceNumber)

  await mk(A, 1)
  assert.deepEqual(mine(await sweep.raiseLostStoreCreditAllocations(db)), [A])
  const first = await row()

  // Wrong permission / stale sign-in change nothing.
  auth.permissions = new Set(['sync'])
  await assert.rejects(() => actions.markStoreCreditAllocationHandledAction(first.id), /Forbidden/)
  auth.permissions = new Set(['sales.refund']); auth.fresh = false
  assert.deepEqual(await actions.markStoreCreditAllocationHandledAction(first.id), { success: false, freshAuthRequired: true })
  auth.fresh = true
  assert.equal((await row()).resolvedAt, null)
  // Another row is refused by the action.
  const other = await db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_FAILED', permanence: 'PERMANENT', severity: 'HIGH', detail: 'x' } })
  assert.equal((await actions.markStoreCreditAllocationHandledAction(other.id)).success, false)

  // The real action.
  assert.deepEqual(await actions.markStoreCreditAllocationHandledAction(first.id), { success: true })
  const closed = await row()
  assert.equal(closed.resolution, 'OPERATOR_CONFIRMED')
  assert.notEqual(closed.resolvedAt, null)
  const log = await db.activityLog.findFirstOrThrow({ where: { entityId: order, action: 'xero_store_credit_allocation_marked_handled' } })
  assert.equal(log.userId, user.id, 'who')
  assert.equal((await actions.markStoreCreditAllocationHandledAction(first.id)).success, false, 'already handled')
  assert.deepEqual(mine(await sweep.raiseLostStoreCreditAllocations(db)), [], 'a handled invoice is never raised again')

  // A later invoice reopens the row for that invoice only; the handled one is "already handled", with no instruction and not re-listed as lost.
  await db.refusedAction.updateMany({ where: { id: first.id }, data: { alertedAt: new Date() } })
  await mk(B, 2)
  assert.deepEqual(mine(await sweep.raiseLostStoreCreditAllocations(db)), [B])
  const reopened = await row()
  assert.equal(reopened.resolvedAt, null)
  assert.equal(reopened.alertedAt, null, 'a new episode alerts')
  assert.match(reopened.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
  assert.ok(!(reopened.detail ?? '').includes(`Sales invoice ${A} is posted`), 'the handled invoice is not relisted as lost')
  assert.ok((reopened.detail ?? '').includes(`Sales invoice ${A}: already handled.`), 'a name with a space and a colon survives')
  assert.equal(mine(await sweep.raiseLostStoreCreditAllocations(db)).length, 0)
})
