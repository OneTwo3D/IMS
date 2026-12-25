import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE NIGHTLY LOST-ALLOCATION CHECK MATCHES EVIDENCE PER OUTCOME, AGAINST A REAL POSTGRES. An invoice whose credit notes had BOTH an 813 fallback and an allocation that failed (and whose failure records
 * could not be written) is still raised: the fallback record names the invoice but says nothing about the failed allocation. While the allocation-pending marker is clear, or when a failure record exists,
 * behaviour is unchanged. Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Every row is removed by recorded id.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/store-credit-mixed-outcome-sweep.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const sweep = await import('../../lib/connectors/xero/store-credit-settlement-sweep')
  const sc = await import('../../lib/domain/accounting/store-credit-settlement')
  return { db, ...sweep, ...sc }
}

const payloadFor = (invoiceNumber: string, refundId: number) => ({ invoiceNumber, _storeCreditSettlement: { version: 1, credits: [{ code: 'c', gross: '10', origin: 'refund', refundId }] } })

test('[db] fallback evidence does not hide an unconfirmed allocation; failure evidence, or a cleared marker, still does', { skip }, async (t) => {
  const { db, findLostStoreCreditAllocations, STORE_CREDIT_FALLBACK_ACTION, STORE_CREDIT_ALLOCATION_FAILED_ACTION } = await load()
  const run = randomUUID().slice(0, 8)
  const mixedLost = `so-mix-lost-${run}`    // fallback record, failed allocation, failure records NOT written
  const mixedSeen = `so-mix-seen-${run}`    // fallback record and the failure entry written
  const fallbackOnly = `so-mix-fb-${run}`   // fallback only, nothing pending (no allocation owed)
  const unwritten = `so-mix-unw-${run}`     // fallback evidence only as the unwritten-record row, allocation pending
  const orders = [mixedLost, mixedSeen, fallbackOnly, unwritten]
  const ids: string[] = []
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId: { in: orders } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: orders } } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
  })
  const mk = async (orderId: string, pending: boolean) => {
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: orderId, payload: payloadFor(`INV-${run}-${orderId.slice(-12)}`, 1), ...(pending ? { storeCreditAllocationPendingAt: new Date() } : {}) } as never, select: { id: true } })
    ids.push(row.id)
    return `INV-${run}-${orderId.slice(-12)}`
  }
  const act = (orderId: string, action: string, description: string) => db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action, tag: 'accounting', description } })
  const fallbackRow = (orderId: string, detail: string) => db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_CREDIT_NOTE_NOT_ALLOCATABLE', permanence: 'PERMANENT', severity: 'MEDIUM', detail } })

  const a = await mk(mixedLost, true)
  await act(mixedLost, STORE_CREDIT_FALLBACK_ACTION, `Sales invoice ${a}: store credit booked on the issued-credit liability (813).`)
  await fallbackRow(mixedLost, `Sales invoice ${a}: store credit booked on the issued-credit liability (813).`)

  const b = await mk(mixedSeen, true)
  await act(mixedSeen, STORE_CREDIT_FALLBACK_ACTION, `Sales invoice ${b}: store credit booked on the issued-credit liability (813).`)
  await act(mixedSeen, STORE_CREDIT_ALLOCATION_FAILED_ACTION, `Sales invoice ${b} posted at the full value, but applying credit note(s) to it did not go through.`)

  const c = await mk(fallbackOnly, false)
  await act(fallbackOnly, STORE_CREDIT_FALLBACK_ACTION, `Sales invoice ${c}: store credit booked on the issued-credit liability (813).`)

  const d = await mk(unwritten, true)
  await db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: unwritten, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_RECORD_UNWRITTEN', permanence: 'PERMANENT', severity: 'LOW', detail: `Sales invoice ${d}: store credit was booked on the issued-credit liability (813) instead of being applied to the invoice, but the record of that could not be written.` } })

  const lost = (await findLostStoreCreditAllocations(db)).filter((l) => orders.includes(l.orderId))
  assert.deepEqual(lost.map((l) => l.orderId).sort(), [mixedLost, unwritten].sort(), 'only invoices with fallback evidence alone and an unconfirmed allocation are raised')

  // A failure record written for the lost one afterwards settles it: failure evidence is per-outcome proof.
  await act(mixedLost, STORE_CREDIT_ALLOCATION_FAILED_ACTION, `Sales invoice ${a} posted at the full value, but applying credit note(s) to it did not go through.`)
  assert.deepEqual((await findLostStoreCreditAllocations(db)).filter((l) => l.orderId === mixedLost), [])
})

test('[db] an unwritten-record row whose failed line follows a fallback line for the same invoice counts as failure evidence', { skip }, async (t) => {
  const { db, findLostStoreCreditAllocations } = await load()
  const run = randomUUID().slice(0, 8)
  const both = `so-mix-both-${run}`
  const ids: string[] = []
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityId: both } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
  })
  const number = `INV-${run}-both`
  const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: both, payload: payloadFor(number, 1), storeCreditAllocationPendingAt: new Date() } as never, select: { id: true } })
  ids.push(row.id)
  const fallback = `Sales invoice ${number}: store credit was booked on the issued-credit liability (813) instead of being applied to the invoice, but the record of that could not be written.`
  const failed = `Sales invoice ${number} posted at the full value, but applying credit note(s) to it did not go through, and the record of that could not be written.`
  await db.refusedAction.create({ data: { entityType: 'SALES_ORDER', entityId: both, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_RECORD_UNWRITTEN', permanence: 'PERMANENT', severity: 'LOW', detail: `${fallback}\n${failed}` } })
  assert.deepEqual((await findLostStoreCreditAllocations(db)).filter((l) => l.orderId === both), [], 'the failed line after the fallback line is read')
})
