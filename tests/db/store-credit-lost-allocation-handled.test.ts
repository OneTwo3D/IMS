import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE OPERATOR "MARK HANDLED" ACTION FOR A STORE-CREDIT ALLOCATION WARNING, AGAINST A REAL POSTGRES. The row is not closed by the watchdog, so this action is its only close path:
 * the tests drive the real server actions (not a direct update), then the raiser, to prove a handled invoice is never relisted with an instruction, alerted or raised again.
 * Authorization goes through the REAL role-to-permission table (lib/permissions): the mock only supplies the signed-in role.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/store-credit-lost-allocation-handled.test.ts would have been skipped.')
}

const auth: { role: string; fresh: boolean; userId?: string } = { role: 'FINANCE', fresh: true }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      const { hasPermission } = await import('../../lib/permissions')
      if (!hasPermission(auth.role, permission as never)) throw new Error(`Forbidden: missing permission ${permission}`)
      return { user: { id: auth.userId, role: auth.role } }
    },
    requireFreshPermission: async (permission: string) => {
      const { hasPermission } = await import('../../lib/permissions')
      if (!hasPermission(auth.role, permission as never)) throw new Error(`Forbidden: missing permission ${permission}`)
      if (!auth.fresh) throw Object.assign(new Error('fresh auth'), { freshAuth: true })
      return { user: { id: auth.userId, role: auth.role } }
    },
    freshAuthFailureResult: (e: { freshAuth?: boolean }) => (e?.freshAuth ? { success: false, freshAuthRequired: true } : null),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const payloadFor = (invoiceNumber: string, refundId: number) => ({ invoiceNumber, _storeCreditSettlement: { version: 1, credits: [{ code: 'c', gross: '10', origin: 'refund', refundId }] } })

async function world(prefix: string, role = 'FINANCE') {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const sweep = await import('../../lib/connectors/xero/store-credit-settlement-sweep')
  const actions = await import('../../app/actions/refused-actions')
  const run = randomUUID().slice(0, 8)
  const order = `${prefix}-${run}`
  const user = await db.user.create({ data: { email: `${prefix}-${run}@example.test`, name: 'MH', role: role as never, active: true, passwordHash: 'x' } })
  auth.userId = user.id; auth.role = role; auth.fresh = true
  const ids: string[] = []
  const mk = async (n: string, r: number) => { ids.push((await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order, payload: payloadFor(n, r) } as never, select: { id: true } })).id) }
  const cleanup = async () => {
    await db.refusedAction.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
    await db.notification.deleteMany({ where: { userId: user.id } }).catch(() => {})
    await db.user.delete({ where: { id: user.id } }).catch(() => {})
  }
  const row = (gate = 'SC_ALLOCATION_UNRECORDED') => db.refusedAction.findFirstOrThrow({ where: { entityId: order, gate } })
  const version = async (gate = 'SC_ALLOCATION_UNRECORDED') => { const r = await row(gate); return `${r.attempts}@${r.lastSeenAt.toISOString()}` }
  const mine = (l: Array<{ orderId: string; invoiceNumber: string }>) => l.filter((x) => x.orderId === order).map((x) => x.invoiceNumber)
  return { db, sweep, actions, run, order, user, mk, cleanup, row, version, mine }
}

test('[db] Mark handled: closes the row as OPERATOR_CONFIRMED with who and when; a later lost invoice reopens it naming only the new one, with the handled one as "already handled"', { skip }, async (t) => {
  const w = await world('so-mh')
  t.after(w.cleanup)
  const { db, actions, sweep } = w
  const A = `INV ${w.run}: A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  assert.deepEqual(w.mine(await sweep.raiseLostStoreCreditAllocations(db)), [A])
  const first = await w.row()
  const v1 = await w.version()

  // A role without sales.refund (the real table) and a stale sign-in change nothing.
  auth.role = 'WAREHOUSE'
  await assert.rejects(() => actions.markStoreCreditAllocationHandledAction(first.id, v1), /Forbidden/)
  auth.role = 'FINANCE'; auth.fresh = false
  assert.deepEqual(await actions.markStoreCreditAllocationHandledAction(first.id, v1), { success: false, freshAuthRequired: true })
  auth.fresh = true
  assert.equal((await w.row()).resolvedAt, null)
  // Another kind of row is refused by the action.
  const other = await db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_CREDIT_NOTE_NOT_ALLOCATABLE', permanence: 'PERMANENT', severity: 'MEDIUM', detail: 'x' } })
  assert.equal((await actions.markStoreCreditAllocationHandledAction(other.id, await w.version('SC_CREDIT_NOTE_NOT_ALLOCATABLE'))).success, false)
  // A malformed version is refused.
  assert.equal((await actions.markStoreCreditAllocationHandledAction(first.id, 'nonsense')).success, false)
  assert.equal((await w.row()).resolvedAt, null)

  // The real action.
  assert.deepEqual(await actions.markStoreCreditAllocationHandledAction(first.id, v1), { success: true })
  const closed = await w.row()
  assert.equal(closed.resolution, 'OPERATOR_CONFIRMED')
  assert.notEqual(closed.resolvedAt, null)
  const log = await db.activityLog.findFirstOrThrow({ where: { entityId: w.order, action: 'xero_store_credit_allocation_marked_handled' } })
  assert.equal(log.userId, w.user.id, 'who')
  assert.equal((await actions.markStoreCreditAllocationHandledAction(first.id, v1)).success, false, 'already handled')
  assert.deepEqual(w.mine(await sweep.raiseLostStoreCreditAllocations(db)), [], 'a handled invoice is never raised again')

  // A later invoice reopens the row for that invoice only; the handled one is "already handled", with no instruction and not re-listed as lost.
  await db.refusedAction.updateMany({ where: { id: first.id }, data: { alertedAt: new Date() } })
  await w.mk(B, 2)
  assert.deepEqual(w.mine(await sweep.raiseLostStoreCreditAllocations(db)), [B])
  const reopened = await w.row()
  assert.equal(reopened.resolvedAt, null)
  assert.equal(reopened.alertedAt, null, 'a new episode alerts')
  assert.match(reopened.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
  assert.ok(!(reopened.detail ?? '').includes(`Sales invoice ${A} is posted`), 'the handled invoice is not relisted as lost')
  assert.ok((reopened.detail ?? '').includes(`Sales invoice ${A}: already handled.`), 'a name with a space and a colon survives')
  assert.equal(w.mine(await sweep.raiseLostStoreCreditAllocations(db)).length, 0)
})

test('[db] Finance reaches the warnings through the real permission table: the sales.refund list works, Sync > Exceptions (sync) does not, and a role without sales.refund gets neither', { skip }, async (t) => {
  const w = await world('so-fin')
  t.after(w.cleanup)
  await w.mk(`INV-${w.run}-A`, 1)
  await w.sweep.raiseLostStoreCreditAllocations(w.db)
  const warnings = await w.actions.listStoreCreditWarnings()
  const mine = warnings.rows.filter((r) => r.orderId === w.order)
  assert.equal(mine.length, 1)
  assert.equal(mine[0].canMarkHandled, true)
  await assert.rejects(() => w.actions.listRefusedActions(), /Forbidden: missing permission sync/, 'FINANCE has no sync permission: the Exceptions page is not its surface')
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(mine[0].id, mine[0].version), { success: true }, 'Finance closes it')
  for (const role of ['WAREHOUSE', 'READONLY']) {
    auth.role = role
    await assert.rejects(() => w.actions.listStoreCreditWarnings(), /Forbidden/)
  }
  auth.role = 'MANAGER'
  assert.ok(Array.isArray((await w.actions.listStoreCreditWarnings()).rows), 'Manager reaches it too')
})

test('[db] a warning raised after the page loaded is never closed unseen: the stale Mark handled is refused, then works on the reloaded version', { skip }, async (t) => {
  const w = await world('so-stale')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.sweep.raiseLostStoreCreditAllocations(w.db)
  const pageVersion = await w.version()
  const id = (await w.row()).id
  await new Promise((r) => setTimeout(r, 20))
  await w.mk(B, 2) // the nightly check finds B after the page loaded
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [B])
  const result = await w.actions.markStoreCreditAllocationHandledAction(id, pageVersion)
  assert.equal(result.success, false)
  assert.match(('error' in result && result.error) || '', /changed/)
  const open = await w.row()
  assert.equal(open.resolvedAt, null, 'B is still open and can alert')
  assert.match(open.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(id, await w.version()), { success: true })
  assert.equal(await w.db.activityLog.count({ where: { entityId: w.order, action: 'xero_store_credit_allocation_marked_handled' } }), 1)
})

test('[db] Mark handled landing between the raiser\'s read and its upsert cannot reopen the row listing the just-handled invoice', { skip }, async (t) => {
  const w = await world('so-race')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.sweep.raiseLostStoreCreditAllocations(w.db)
  const id = (await w.row()).id
  const pageVersion = await w.version()
  await w.mk(B, 2)
  let handling: Promise<unknown> | null = null
  // The operator presses Mark handled right after the raiser has read the (open) row, before it writes.
  const hooked = new Proxy(w.db, {
    get(target, prop, receiver) {
      if (prop !== '$transaction') return Reflect.get(target, prop, receiver)
      return (fn: (tx: unknown) => Promise<unknown>) => target.$transaction(async (tx) => fn(new Proxy(tx, {
        get(txTarget, txProp, txReceiver) {
          if (txProp !== 'refusedAction') return Reflect.get(txTarget, txProp, txReceiver)
          return new Proxy(txTarget.refusedAction, {
            get(m, mProp) {
              if (mProp !== 'findFirst') return Reflect.get(m, mProp)
              return async (...args: unknown[]) => {
                const found = await (m.findFirst as (...a: unknown[]) => Promise<unknown>)(...args)
                handling = w.actions.markStoreCreditAllocationHandledAction(id, pageVersion).catch((e) => ({ success: false, error: String(e) }))
                await new Promise((r) => setTimeout(r, 300))
                return found
              }
            },
          })
        },
      })))
    },
  }) as typeof w.db
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(hooked)), [B])
  const result = (await handling) as unknown as { success: boolean }
  assert.equal(result.success, false, 'the row changed under the operator: refused, not closed')
  const open = await w.row()
  assert.equal(open.resolvedAt, null)
  assert.match(open.detail ?? '', new RegExp(`Sales invoice ${A} is posted`), 'A still lists as unhandled: nobody handled it')
  assert.match(open.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
})

test('[db] a reopened row keeps the older note that evidenced an invoice, so that invoice is not raised as lost', { skip }, async (t) => {
  const w = await world('so-carry')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`, X = `INV-${w.run}-X`
  // An older row on the gate (no structured list) that names X as applied but not recorded.
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT', severity: 'LOW', detail: `Sales invoice ${X}: the credit note was applied, but the record could not be written.` } })
  await w.mk(X, 3)
  await w.mk(A, 1)
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [A], 'X is evidenced by the old note')
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction((await w.row()).id, await w.version()), { success: true })
  await w.mk(B, 2)
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [B])
  assert.ok(((await w.row()).detail ?? '').includes(`Sales invoice ${X}: the credit note was applied`), 'the old note rides along on the reopened row')
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [], 'X is not raised as lost afterwards')
})

test('[db] the audit entry is written in the close: if it cannot be written, the row stays open', { skip }, async (t) => {
  const w = await world('so-audit')
  t.after(w.cleanup)
  await w.mk(`INV-${w.run}-A`, 1)
  await w.sweep.raiseLostStoreCreditAllocations(w.db)
  const id = (await w.row()).id
  const v = await w.version()
  auth.userId = `no-such-user-${w.run}` // the activity entry's user reference cannot be satisfied
  await assert.rejects(() => w.actions.markStoreCreditAllocationHandledAction(id, v))
  assert.equal((await w.row()).resolvedAt, null, 'no audit entry, no close')
  assert.equal(await w.db.activityLog.count({ where: { entityId: w.order, action: 'xero_store_credit_allocation_marked_handled' } }), 0)
  auth.userId = w.user.id
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(id, v), { success: true })
})

test('[db] a failed allocation row (apply the credit note in Xero) survives the watchdog on a shipped order and closes with Mark handled', { skip }, async (t) => {
  const w = await world('so-failed')
  t.after(w.cleanup)
  const { resolveObsoleteRefusedActions } = await import('../../lib/domain/refused-actions')
  const created = await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_FAILED', permanence: 'PERMANENT', severity: 'HIGH', detail: 'failed' } })
  // No active order of that id exists, the state in which the old code closed it. The sweep acts on every open row in the database, so it runs in a transaction that is rolled back: nothing of other tests' rows is touched.
  const rollback = new Error('rollback')
  let stillOpen: boolean | null = null
  await w.db.$transaction(async (tx) => {
    await resolveObsoleteRefusedActions(tx)
    stillOpen = (await tx.refusedAction.findUniqueOrThrow({ where: { id: created.id }, select: { resolvedAt: true } })).resolvedAt === null
    throw rollback
  }).catch((e) => { if (e !== rollback) throw e })
  assert.equal(stillOpen, true)
  assert.equal((await w.row('SC_ALLOCATION_FAILED')).resolvedAt, null)
  assert.ok((await w.actions.listStoreCreditWarnings()).rows.some((r) => r.id === created.id))
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(created.id, await w.version('SC_ALLOCATION_FAILED')), { success: true })
  assert.equal((await w.row('SC_ALLOCATION_FAILED')).resolution, 'OPERATOR_CONFIRMED')
})

test('[db] the alert for these warnings reaches active Finance users as well as admins, and points at the page Finance can open; other alerts stay admin-only', { skip }, async (t) => {
  const w = await world('so-alert')
  t.after(w.cleanup)
  const { escalateAgedRefusedActions } = await import('../../lib/domain/refused-actions')
  const { notifyActiveAdmins } = await import('../../lib/domain/wms/watchdog-sweep')
  const old = new Date(Date.now() - 3 * 3_600_000)
  const other = `${w.order}-other`
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_FAILED', permanence: 'PERMANENT', severity: 'HIGH', detail: 'failed', firstSeenAt: old } })
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: other, action: 'WMS_ORDER_AMEND', gate: 'WMS_ORDER_NOT_NEW', permanence: 'PERMANENT', severity: 'HIGH', detail: 'amend', firstSeenAt: old } })
  t.after(async () => { await w.db.refusedAction.deleteMany({ where: { entityId: other } }).catch(() => {}) })
  const admin = await w.db.user.create({ data: { email: `adm-${w.run}@example.test`, name: 'A', role: 'ADMIN', active: true, passwordHash: 'x' } })
  t.after(async () => { await w.db.notification.deleteMany({ where: { userId: admin.id } }).catch(() => {}); await w.db.user.delete({ where: { id: admin.id } }).catch(() => {}) })
  // Scoped to this test's two rows: the escalation otherwise alerts on (and stamps) every due row in the shared database.
  const scoped = Object.create(w.db, { refusedAction: { value: { ...w.db.refusedAction, findMany: (args: { where: object }) => w.db.refusedAction.findMany({ ...args, where: { ...args.where, entityId: { in: [w.order, other] } } } as never) } } })
  const result = await escalateAgedRefusedActions(scoped as never, notifyActiveAdmins as never, new Date(), () => false)
  assert.equal(result.alerts, 2)
  const finance = await w.db.notification.findMany({ where: { userId: w.user.id } })
  assert.equal(finance.length, 1, 'Finance gets the store-credit alert only')
  assert.equal(finance[0].actionUrl, '/sales/store-credit-warnings')
  const adminNotes = await w.db.notification.findMany({ where: { userId: admin.id } })
  assert.ok(adminNotes.some((n) => n.actionUrl === '/sales/store-credit-warnings'), 'admins get it too')
  assert.ok(adminNotes.some((n) => n.actionUrl === '/sync/exceptions'), 'the other alert goes to admins')
})

test('[db] a second failed allocation on the same order is appended to the row (both invoices named) and alerts again; a Mark handled from the page that showed only the first is refused', { skip }, async (t) => {
  const w = await world('so-twofail')
  t.after(w.cleanup)
  const { reportStoreCreditSettlement } = await import('../../lib/connectors/xero/sync-processor')
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  const settlement = { ok: true, fallbacks: [] } as never
  const failed = (n: string) => [{ creditNoteNumber: `SC-${n}`, amount: 5, ok: false, error: 'rejected' }]
  await reportStoreCreditSettlement(w.order, A, settlement, failed('1'))
  const id = (await w.row('SC_ALLOCATION_FAILED')).id
  const pageVersion = await w.version('SC_ALLOCATION_FAILED')
  await w.db.refusedAction.update({ where: { id }, data: { alertedAt: new Date() } })
  await new Promise((r) => setTimeout(r, 20))
  await reportStoreCreditSettlement(w.order, B, settlement, failed('2'))
  const row = await w.row('SC_ALLOCATION_FAILED')
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${A} posted`), 'the first failed invoice is still named')
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${B} posted`))
  assert.equal(row.alertedAt, null, 'the second failure alerts again')
  // The same invoice failing again does not duplicate its text.
  await reportStoreCreditSettlement(w.order, B, settlement, failed('2'))
  assert.equal(((await w.row('SC_ALLOCATION_FAILED')).detail ?? '').split(`Sales invoice ${B} posted`).length - 1, 1)
  const stale = await w.actions.markStoreCreditAllocationHandledAction(id, pageVersion)
  assert.equal(stale.success, false, 'the page that showed only A cannot close the row')
  assert.equal((await w.row('SC_ALLOCATION_FAILED')).resolvedAt, null)
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(id, await w.version('SC_ALLOCATION_FAILED')), { success: true })
})

test('[db] a failed allocation whose failure entry could not be written is kept on the unwritten-record row, so reopening the handled failed row does not make the nightly check raise it as lost', { skip }, async (t) => {
  const w = await world('so-unwritten')
  t.after(w.cleanup)
  const { reportStoreCreditSettlement } = await import('../../lib/connectors/xero/sync-processor')
  const { STORE_CREDIT_ALLOCATION_FAILED_ACTION } = await import('../../lib/domain/accounting/store-credit-settlement')
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.mk(B, 2)
  const settlement = { ok: true, fallbacks: [] } as never
  const failed = (n: string) => [{ creditNoteNumber: `SC-${n}`, amount: 5, ok: false, error: 'rejected' }]
  // A's failure entry cannot be written (a trigger refuses exactly that row, on this scratch database); B's can.
  const fn = `refuse_failed_entry_${w.run}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.action = '${STORE_CREDIT_ALLOCATION_FAILED_ACTION}' AND NEW.description LIKE '%Sales invoice ${A} %' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $f$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  t.after(async () => { await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON activity_logs`); await w.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`) })
  await reportStoreCreditSettlement(w.order, A, settlement, failed('1'))
  assert.match((await w.row('SC_ALLOCATION_RECORD_UNWRITTEN')).detail ?? '', new RegExp(`Sales invoice ${A} posted`), 'the unwritten record names the failed invoice')
  const id = (await w.row('SC_ALLOCATION_FAILED')).id
  assert.deepEqual(await w.actions.markStoreCreditAllocationHandledAction(id, await w.version('SC_ALLOCATION_FAILED')), { success: true })
  // B fails later: the handled failed row is reopened with fresh detail, losing A's text.
  await reportStoreCreditSettlement(w.order, B, settlement, failed('2'))
  assert.doesNotMatch((await w.row('SC_ALLOCATION_FAILED')).detail ?? '', new RegExp(`Sales invoice ${A} posted`))
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [], 'A is not raised as lost')
  assert.equal(await w.db.refusedAction.count({ where: { entityId: w.order, gate: 'SC_ALLOCATION_UNRECORDED' } }), 0)
  // When every write works there is no unwritten-record row.
  const ok = await world('so-written')
  t.after(ok.cleanup)
  await reportStoreCreditSettlement(ok.order, `INV-${ok.run}-A`, settlement, failed('1'))
  assert.equal(await ok.db.refusedAction.count({ where: { entityId: ok.order, gate: 'SC_ALLOCATION_RECORD_UNWRITTEN' } }), 0)
})

test('[db] when the failed-allocation row itself cannot be written, no stand-in hides the invoice: the nightly check still raises it', { skip }, async (t) => {
  const w = await world('so-highfail')
  t.after(w.cleanup)
  const { reportStoreCreditSettlement } = await import('../../lib/connectors/xero/sync-processor')
  const { STORE_CREDIT_ALLOCATION_FAILED_ACTION } = await import('../../lib/domain/accounting/store-credit-settlement')
  const A = `INV-${w.run}-A`
  await w.mk(A, 1)
  const fn = `refuse_high_${w.run}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF TG_TABLE_NAME = 'activity_logs' THEN IF NEW.action = '${STORE_CREDIT_ALLOCATION_FAILED_ACTION}' AND NEW.description LIKE '%Sales invoice ${A} %' THEN RAISE EXCEPTION 'refused'; END IF; ELSIF NEW.gate = 'SC_ALLOCATION_FAILED' AND NEW.entity_id = '${w.order}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $f$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn}_a BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn}_r BEFORE INSERT OR UPDATE ON refused_actions FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  t.after(async () => { await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn}_a ON activity_logs`); await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn}_r ON refused_actions`); await w.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`) })
  await reportStoreCreditSettlement(w.order, A, { ok: true, fallbacks: [] } as never, [{ creditNoteNumber: 'SC-1', amount: 5, ok: false, error: 'rejected' }])
  assert.equal(await w.db.refusedAction.count({ where: { entityId: w.order } }), 0, 'nothing was written, so nothing hides the invoice')
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [A], 'the nightly check raises it')
})

test('[db] an 813-fallback entry that could not be written is stood in for on the unwritten-record row, so a later invoice replacing the fallback row does not make the nightly check raise the earlier one', { skip }, async (t) => {
  const w = await world('so-fbunwritten')
  t.after(w.cleanup)
  const { reportStoreCreditSettlement } = await import('../../lib/connectors/xero/sync-processor')
  const { STORE_CREDIT_FALLBACK_ACTION } = await import('../../lib/domain/accounting/store-credit-settlement')
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.mk(B, 2)
  const settlement = { ok: true, fallbacks: [{ reason: 'the credit note is not allocatable' }] } as never
  // A's fallback entry cannot be written (a trigger refuses exactly that row, on this scratch database); B's can.
  const fn = `refuse_fallback_entry_${w.run}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.action = '${STORE_CREDIT_FALLBACK_ACTION}' AND NEW.description LIKE '%Sales invoice ${A}: %' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $f$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  t.after(async () => { await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON activity_logs`); await w.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`) })
  await reportStoreCreditSettlement(w.order, A, settlement, [])
  assert.match((await w.row('SC_ALLOCATION_RECORD_UNWRITTEN')).detail ?? '', new RegExp(`Sales invoice ${A}: store credit was booked`), 'the unwritten record names the fallback invoice')
  await reportStoreCreditSettlement(w.order, B, settlement, [])
  const main = (await w.row('SC_CREDIT_NOTE_NOT_ALLOCATABLE')).detail ?? ''
  assert.doesNotMatch(main, new RegExp(`Sales invoice ${A}: `), 'the main row now names only B')
  assert.match(main, new RegExp(`Sales invoice ${B}: `))
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [], 'A is not raised as lost')
  assert.equal(await w.db.refusedAction.count({ where: { entityId: w.order, gate: 'SC_ALLOCATION_UNRECORDED' } }), 0)
  // When every write works there is no unwritten-record row.
  const ok = await world('so-fbwritten')
  t.after(ok.cleanup)
  await reportStoreCreditSettlement(ok.order, `INV-${ok.run}-A`, settlement, [])
  assert.equal(await ok.db.refusedAction.count({ where: { entityId: ok.order, gate: 'SC_ALLOCATION_RECORD_UNWRITTEN' } }), 0)
})

test('[db] when the 813-fallback row itself cannot be written, no stand-in hides the invoice: the nightly check still raises it', { skip }, async (t) => {
  const w = await world('so-fbhighfail')
  t.after(w.cleanup)
  const { reportStoreCreditSettlement } = await import('../../lib/connectors/xero/sync-processor')
  const { STORE_CREDIT_FALLBACK_ACTION } = await import('../../lib/domain/accounting/store-credit-settlement')
  const A = `INV-${w.run}-A`
  await w.mk(A, 1)
  const fn = `refuse_fbrow_${w.run}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF TG_TABLE_NAME = 'activity_logs' THEN IF NEW.action = '${STORE_CREDIT_FALLBACK_ACTION}' THEN RAISE EXCEPTION 'refused'; END IF; ELSIF NEW.gate = 'SC_CREDIT_NOTE_NOT_ALLOCATABLE' AND NEW.entity_id = '${w.order}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $f$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn}_a BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${fn}_r BEFORE INSERT OR UPDATE ON refused_actions FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  t.after(async () => { await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn}_a ON activity_logs`); await w.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn}_r ON refused_actions`); await w.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`) })
  await reportStoreCreditSettlement(w.order, A, { ok: true, fallbacks: [{ reason: 'x' }] } as never, [])
  assert.equal(await w.db.refusedAction.count({ where: { entityId: w.order } }), 0, 'nothing was written, so nothing hides the invoice')
  assert.deepEqual(w.mine(await w.sweep.raiseLostStoreCreditAllocations(w.db)), [A], 'the nightly check raises it')
})
