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
  const mine = (list: Array<{ orderId: string }>) => list.filter((l) => l.orderId === order)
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
