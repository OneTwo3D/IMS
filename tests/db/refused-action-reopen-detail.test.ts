import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A RESOLVED refusal that is refused again starts fresh detail; an OPEN one still appends. Real Postgres. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refused-action-reopen-detail.test.ts would have been skipped.')
}

test('[db] appending detail only happens while the row is open; a reopened resolved row starts fresh', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { recordRefusedAction, resolveRefusedActions } = await import('../../lib/domain/refused-actions')
  const entityId = `so-reopen-${randomUUID().slice(0, 8)}`
  t.after(async () => { await db.refusedAction.deleteMany({ where: { entityId } }).catch(() => {}) })
  const record = (invoice: string) => recordRefusedAction(db, {
    entityType: 'SALES_ORDER', entityId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_FAILED', permanence: 'PERMANENT', severity: 'LOW',
    detail: `Sales invoice ${invoice} posted at the full value.`, appendDetailUnlessContains: `Sales invoice ${invoice} posted at the full value`, resetDetailOnReopen: true,
  })
  const detail = async () => (await db.refusedAction.findFirstOrThrow({ where: { entityId } })).detail

  await record('INV-A')
  await record('INV-B')
  assert.match((await detail())!, /INV-A.*INV-B/, 'an open row appends')
  await record('INV-B')
  assert.equal(((await detail())!.match(/INV-B/g) ?? []).length, 1, 'the same invoice is not listed twice')

  await resolveRefusedActions(db, { entityType: 'SALES_ORDER', entityId }, 'OPERATOR_CONFIRMED')
  const reopened = await record('INV-C')
  assert.equal(reopened.episodeStarted, true)
  const text = (await detail())!
  assert.match(text, /INV-C/)
  assert.doesNotMatch(text, /INV-A|INV-B/, 'handled invoices are not listed again')
})

test('[db] a reopened SC_ALLOCATION_RECORD_UNWRITTEN row keeps the earlier invoice text, and the sweep does not flag it', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { recordRefusedAction, resolveRefusedActions } = await import('../../lib/domain/refused-actions')
  const { findLostStoreCreditAllocations } = await import('../../lib/connectors/xero/store-credit-settlement-sweep')
  const entityId = `so-unwritten-${randomUUID().slice(0, 8)}`
  const logIds: string[] = []
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: logIds } } }).catch(() => {})
  })
  const record = (invoice: string) => recordRefusedAction(db, {
    entityType: 'SALES_ORDER', entityId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_RECORD_UNWRITTEN', permanence: 'PERMANENT', severity: 'LOW',
    detail: `Sales invoice ${invoice}: applied.`, appendDetailUnlessContains: `Sales invoice ${invoice}: `,
  })
  const invoiceA = `INV-A-${entityId.slice(-8)}`
  const log = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: entityId, payload: { invoiceNumber: invoiceA, _storeCreditSettlement: { version: 1, credits: [{ code: 'c', gross: '10', origin: 'refund', refundId: 1 }] } } } as never, select: { id: true } })
  logIds.push(log.id)

  await record(invoiceA)
  await resolveRefusedActions(db, { entityType: 'SALES_ORDER', entityId }, 'NO_LONGER_NEEDED')
  await record(`INV-B-${entityId.slice(-8)}`)
  const row = await db.refusedAction.findFirstOrThrow({ where: { entityId } })
  assert.match(row.detail!, new RegExp(invoiceA), 'the earlier invoice text is kept')
  assert.equal(row.resolvedAt, null)
  const lost = (await findLostStoreCreditAllocations(db)).filter((l) => l.orderId === entityId)
  assert.deepEqual(lost, [], 'the sweep still sees the earlier allocation as applied')
})
