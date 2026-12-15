import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE LOST-ALLOCATION FINDER, KEYED ON THE ALLOCATION (ITS INVOICE), AGAINST A REAL POSTGRES. An order with a settled first allocation and a lost second one flags the second, once; an
 * order whose allocations are both settled flags nothing; a re-run flags nothing new and writes no second Exceptions row. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/store-credit-lost-allocation-finder.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const sweep = await import('../../lib/connectors/xero/store-credit-settlement-sweep')
  const { STORE_CREDIT_ALLOCATED_ACTION } = await import('../../lib/domain/accounting/store-credit-settlement')
  return { db, ...sweep, STORE_CREDIT_ALLOCATED_ACTION }
}

const payloadFor = (invoiceNumber: string, refundId: number) => ({ invoiceNumber, _storeCreditSettlement: { version: 1, credits: [{ code: 'c', gross: '10', origin: 'refund', refundId }] } })

test('[db] a lost second allocation on an order whose first allocation settled is flagged once; both settled flags nothing; a re-run adds nothing', { skip }, async (t) => {
  const { db, findLostStoreCreditAllocations, raiseLostStoreCreditAllocations, STORE_CREDIT_ALLOCATED_ACTION } = await load()
  const run = randomUUID().slice(0, 8)
  const mixed = `so-mixed-${run}`
  const settled = `so-settled-${run}`
  const ids: string[] = []
  const mk = async (orderId: string, invoiceNumber: string, refundId: number) => {
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: orderId, payload: payloadFor(invoiceNumber, refundId) } as never, select: { id: true } })
    ids.push(row.id)
  }
  const allocated = (orderId: string, invoiceNumber: string) => db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action: STORE_CREDIT_ALLOCATED_ACTION, tag: 'accounting', description: `Sales invoice ${invoiceNumber}: SC-1 10.00 applied to it.` } })
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId: { in: [mixed, settled] } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [mixed, settled] } } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
  })
  await mk(mixed, `INV-${run}-1`, 1)
  await mk(mixed, `INV-${run}-2`, 2)
  await mk(settled, `INV-${run}-3`, 3)
  await mk(settled, `INV-${run}-4`, 4)
  await allocated(mixed, `INV-${run}-1`)
  await allocated(settled, `INV-${run}-3`)
  await allocated(settled, `INV-${run}-4`)
  // An earlier, unrelated settlement row on the mixed order (the old order-level check would have hidden the lost allocation behind it).
  await db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: mixed, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_HELD_INVOICE_NOT_RELEASABLE', permanence: 'PERMANENT', severity: 'MEDIUM', detail: 'held', resolvedAt: new Date(), resolution: 'handled' } })

  const mine = (list: Array<{ orderId: string }>) => list.filter((l) => l.orderId === mixed || l.orderId === settled)
  const first = mine(await findLostStoreCreditAllocations(db))
  assert.deepEqual(first, [{ orderId: mixed, invoiceNumber: `INV-${run}-2`, refundIds: [2] }])

  assert.deepEqual(mine(await raiseLostStoreCreditAllocations(db)), first)
  assert.deepEqual(mine(await findLostStoreCreditAllocations(db)), [], 're-running the finder flags nothing more')
  assert.deepEqual(mine(await raiseLostStoreCreditAllocations(db)), [])
  const rows = await db.refusedAction.findMany({ where: { entityId: mixed, gate: 'SC_ALLOCATION_UNRECORDED' } })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].attempts, 1, 'raised once')
  const entries = await db.activityLog.count({ where: { entityId: mixed, action: 'xero_store_credit_allocation_flagged' } })
  assert.equal(entries, 1)
  assert.equal(await db.refusedAction.count({ where: { entityId: settled } }), 0, 'both settled: nothing flagged')

  // The operator resolves the row; the allocation stays seen (never reopened).
  await db.refusedAction.updateMany({ where: { entityId: mixed, gate: 'SC_ALLOCATION_UNRECORDED' }, data: { resolvedAt: new Date(), resolution: 'handled' } })
  assert.deepEqual(mine(await raiseLostStoreCreditAllocations(db)), [])
  assert.notEqual((await db.refusedAction.findFirstOrThrow({ where: { entityId: mixed, gate: 'SC_ALLOCATION_UNRECORDED' } })).resolvedAt, null)
})

test('[db] two lost invoices on one order found on two nights: the open row names both; a handled row is not reopened for either', { skip }, async (t) => {
  const { db, raiseLostStoreCreditAllocations } = await load()
  const run = randomUUID().slice(0, 8)
  const order = `so-two-${run}`
  const ids: string[] = []
  const mk = async (invoiceNumber: string, refundId: number) => {
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order, payload: payloadFor(invoiceNumber, refundId) } as never, select: { id: true } })
    ids.push(row.id)
  }
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: order } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
  })
  const mine = (list: Array<{ orderId: string; invoiceNumber: string }>) => list.filter((l) => l.orderId === order)
  await mk(`INV-${run}-A`, 1)
  assert.equal(mine(await raiseLostStoreCreditAllocations(db)).length, 1)
  await mk(`INV-${run}-B`, 2)
  assert.equal(mine(await raiseLostStoreCreditAllocations(db)).length, 1, 'night two flags only the new invoice')
  const row = await db.refusedAction.findFirstOrThrow({ where: { entityId: order, gate: 'SC_ALLOCATION_UNRECORDED' } })
  assert.match(row.detail ?? '', new RegExp(`Sales invoice INV-${run}-A is posted`))
  assert.match(row.detail ?? '', new RegExp(`Sales invoice INV-${run}-B is posted`))
  assert.equal(mine(await raiseLostStoreCreditAllocations(db)).length, 0)
  await db.refusedAction.updateMany({ where: { entityId: order }, data: { resolvedAt: new Date(), resolution: 'handled' } })
  assert.equal(mine(await raiseLostStoreCreditAllocations(db)).length, 0, 'handled: neither is raised again')
  assert.notEqual((await db.refusedAction.findFirstOrThrow({ where: { entityId: order } })).resolvedAt, null)
})

// ---------------------------------------------------------------------------------------------------------------------------------------
// The lost-allocation row must outlive the order's life cycle, keep its evidence, and re-alert on a new invoice.
// ---------------------------------------------------------------------------------------------------------------------------------------

async function lostWorld(prefix: string) {
  const w = await load()
  const { recordStoreCreditOutcomeFallback } = await import('../../lib/connectors/xero/sync-processor')
  const { resolveObsoleteRefusedActions } = await import('../../lib/domain/refused-actions')
  const run = randomUUID().slice(0, 8)
  const order = `${prefix}-${run}`
  const ids: string[] = []
  const mk = async (invoiceNumber: string, refundId: number) => {
    const row = await w.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order, payload: payloadFor(invoiceNumber, refundId) } as never, select: { id: true } })
    ids.push(row.id)
  }
  const cleanup = async () => {
    await w.db.refusedAction.deleteMany({ where: { entityId: order } }).catch(() => {})
    await w.db.activityLog.deleteMany({ where: { entityId: order } }).catch(() => {})
    await w.db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
    await w.db.salesOrder.deleteMany({ where: { id: order } }).catch(() => {})
  }
  const mine = (list: Array<{ orderId: string; invoiceNumber: string }>) => list.filter((l) => l.orderId === order)
  const row = (gate = 'SC_ALLOCATION_UNRECORDED') => w.db.refusedAction.findFirstOrThrow({ where: { entityId: order, gate } })
  return { ...w, run, order, mk, cleanup, mine, row, recordStoreCreditOutcomeFallback, resolveObsoleteRefusedActions }
}

test('[db] the watchdog never auto-closes a lost or failed store-credit allocation row on a shipped order; other store-credit rows still close', { skip }, async (t) => {
  const w = await lostWorld('so-ship')
  t.after(w.cleanup)
  await w.db.salesOrder.create({ data: { id: w.order, orderNumber: `IMSTEST-${w.order}`, status: 'SHIPPED', currency: 'GBP', subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, customerEmail: 'x@example.test', billingAddress: {}, shippingAddress: {} } })
  await w.mk(`INV-${w.run}-A`, 1)
  assert.equal(w.mine(await w.raiseLostStoreCreditAllocations(w.db)).length, 1)
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_FAILED', permanence: 'PERMANENT', severity: 'HIGH', detail: 'failed' } })
  await w.resolveObsoleteRefusedActions(w.db)
  assert.equal((await w.row('SC_ALLOCATION_UNRECORDED')).resolvedAt, null, 'the lost-allocation row stays open on a shipped order')
  assert.equal((await w.row('SC_ALLOCATION_FAILED')).resolvedAt, null, 'a failed allocation (apply the credit note in Xero) is kept until handled, like the lost one')
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_CREDIT_NOTE_NOT_ALLOCATABLE', permanence: 'PERMANENT', severity: 'MEDIUM', detail: 'fallback' } })
  await w.resolveObsoleteRefusedActions(w.db)
  assert.notEqual((await w.row('SC_CREDIT_NOTE_NOT_ALLOCATABLE')).resolvedAt, null, 'the other gates keep the existing behaviour')
})

test('[db] the outcome fallback never overwrites or downgrades an open lost-allocation row, and keeps earlier invoices of its own record', { skip }, async (t) => {
  const w = await lostWorld('so-fb')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`, C = `INV-${w.run}-C`
  await w.mk(A, 1)
  await w.raiseLostStoreCreditAllocations(w.db)
  const before = await w.row()
  await w.recordStoreCreditOutcomeFallback(w.order, B)
  const after = await w.row()
  assert.equal(after.severity, 'HIGH')
  assert.equal(after.detail, before.detail, 'the open HIGH row for invoice A is untouched')
  await w.recordStoreCreditOutcomeFallback(w.order, C)
  const fb = await w.row('SC_ALLOCATION_RECORD_UNWRITTEN')
  assert.match(fb.detail ?? '', new RegExp(`Sales invoice ${B}:`))
  assert.match(fb.detail ?? '', new RegExp(`Sales invoice ${C}:`), 'a second invoice is appended, the first kept')
  // Both are applied, so neither is raised as lost, even once the fallback row is handled or auto-closed.
  await w.db.refusedAction.updateMany({ where: { entityId: w.order, gate: 'SC_ALLOCATION_RECORD_UNWRITTEN' }, data: { resolvedAt: new Date(), resolution: 'handled' } })
  await w.mk(B, 2)
  await w.mk(C, 3)
  assert.deepEqual(w.mine(await w.raiseLostStoreCreditAllocations(w.db)), [])
})

test('[db] after a handled row, a new lost invoice does not re-raise an invoice whose only evidence was the old row text', { skip }, async (t) => {
  const w = await lostWorld('so-ev')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.raiseLostStoreCreditAllocations(w.db)
  // A's flagged entry could not be written (best effort), so the row text is its only trace.
  await w.db.activityLog.deleteMany({ where: { entityId: w.order, action: 'xero_store_credit_allocation_flagged' } })
  await w.db.refusedAction.updateMany({ where: { entityId: w.order }, data: { resolvedAt: new Date(), resolution: 'handled' } })
  await w.mk(B, 2)
  const found = w.mine(await w.raiseLostStoreCreditAllocations(w.db))
  assert.deepEqual(found.map((l) => l.invoiceNumber), [B], 'only the new invoice is raised')
  const row = await w.row()
  assert.equal(row.resolvedAt, null)
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${A}:`), 'the earlier invoice stays named on the row')
  // Handled again, then a third invoice: both earlier ones are still recognised.
  await w.db.activityLog.deleteMany({ where: { entityId: w.order, action: 'xero_store_credit_allocation_flagged' } })
  await w.db.refusedAction.updateMany({ where: { entityId: w.order }, data: { resolvedAt: new Date(), resolution: 'handled' } })
  await w.mk(`INV-${w.run}-C`, 3)
  assert.deepEqual(w.mine(await w.raiseLostStoreCreditAllocations(w.db)).map((l) => l.invoiceNumber), [`INV-${w.run}-C`])
})

test('[db] an open row whose flagged entry was never written keeps that invoice on the row when another is added', { skip }, async (t) => {
  const w = await lostWorld('so-open')
  t.after(w.cleanup)
  const A = `INV-${w.run}-A`, B = `INV-${w.run}-B`
  await w.mk(A, 1)
  await w.raiseLostStoreCreditAllocations(w.db)
  await w.db.activityLog.deleteMany({ where: { entityId: w.order, action: 'xero_store_credit_allocation_flagged' } })
  await w.mk(B, 2)
  await w.raiseLostStoreCreditAllocations(w.db)
  const row = await w.row()
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${A} is posted`))
  assert.match(row.detail ?? '', new RegExp(`Sales invoice ${B} is posted`))
})

test('[db] a new lost invoice added to an already-alerted open row clears alertedAt so it alerts again; a re-run with nothing new does not', { skip }, async (t) => {
  const w = await lostWorld('so-alert')
  t.after(w.cleanup)
  await w.mk(`INV-${w.run}-A`, 1)
  await w.raiseLostStoreCreditAllocations(w.db)
  await w.db.refusedAction.updateMany({ where: { entityId: w.order }, data: { alertedAt: new Date() } })
  await w.raiseLostStoreCreditAllocations(w.db)
  assert.notEqual((await w.row()).alertedAt, null, 'nothing new: the alert stands')
  await w.mk(`INV-${w.run}-B`, 2)
  await w.raiseLostStoreCreditAllocations(w.db)
  const row = await w.row()
  assert.equal(row.alertedAt, null, 'a newly lost invoice alerts again')
  assert.equal(row.resolvedAt, null)
})

test('[db] an open, alerted row keeps alertedAt when it is refused again without reAlert, and clears it with reAlert', { skip }, async (t) => {
  const w = await lostWorld('so-realert')
  t.after(w.cleanup)
  const { recordRefusedAction } = await import('../../lib/domain/refused-actions')
  const input = { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT' as const, gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT' as const, severity: 'HIGH' as const, detail: 'x' }
  await recordRefusedAction(w.db, input)
  await w.db.refusedAction.updateMany({ where: { entityId: w.order }, data: { alertedAt: new Date() } })
  await recordRefusedAction(w.db, input)
  assert.notEqual((await w.row()).alertedAt, null, 'reAlert unset: the alert stands')
  await recordRefusedAction(w.db, { ...input, reAlert: true })
  assert.equal((await w.row()).alertedAt, null)
})

test('[db] concurrent outcome fallbacks for two invoices of one order both keep their line', { skip }, async (t) => {
  const w = await lostWorld('so-conc')
  t.after(w.cleanup)
  const names = [1, 2, 3, 4, 5, 6].map((n) => `INV-${w.run}-${n}`)
  await Promise.all(names.map((n) => w.recordStoreCreditOutcomeFallback(w.order, n)))
  await Promise.all(names.map((n) => w.recordStoreCreditOutcomeFallback(w.order, n)))
  const row = await w.row('SC_ALLOCATION_RECORD_UNWRITTEN')
  for (const n of names) assert.equal((row.detail ?? '').split(`Sales invoice ${n}: `).length, 2, `${n} appears exactly once`)
})

test('[db] an older LOW "applied, no action needed" row on the lost-allocation gate still closes with a shipped order; the HIGH row does not', { skip }, async (t) => {
  const w = await lostWorld('so-legacy')
  t.after(w.cleanup)
  await w.db.salesOrder.create({ data: { id: w.order, orderNumber: `IMSTEST-${w.order}`, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, customerEmail: 'x@example.test', billingAddress: {}, shippingAddress: {} } })
  await w.db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: w.order, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT', severity: 'LOW', detail: `Sales invoice INV-${w.run}-1: the credit note was applied, but the record of it could not be written. No action is needed.` } })
  await w.resolveObsoleteRefusedActions(w.db)
  assert.notEqual((await w.row()).resolvedAt, null)
})
