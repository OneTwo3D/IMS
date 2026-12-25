import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * BILL PAYMENT LEDGER GUARD, THE ROW STATE AGAINST A REAL POSTGRES. A claimed BILL_PAYMENT row whose bill the ledger already shows as settled is
 * retired (CANCELLED, never SYNCED, no external id, reason on the row, claim released) and an ERROR activity names it; a row for a bill that is still
 * due is left PROCESSING and untouched; a stale claim retires nothing. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/bill-payment-ledger-guard.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { billPaymentLedgerRefusal } = await import('../../lib/connectors/xero/sync-processor')
  const { claimHeldFrom } = await import('../../lib/domain/accounting/sync-claim-fence')
  return { db, billPaymentLedgerRefusal, claimHeldFrom }
}

const BILL = 'bill-db-1'
const getWith = (due: number) => async () => ({ ok: true, status: 200, data: { Invoices: [{ InvoiceID: BILL, InvoiceNumber: 'BILL-DB', CurrencyCode: 'GBP', AmountDue: due }] } as never })

test('[db] a claimed BILL_PAYMENT row is retired when the ledger shows the bill paid, and left alone when it is still due', { skip }, async (t) => {
  const { db, billPaymentLedgerRefusal, claimHeldFrom } = await load()
  const claimedAt = new Date()
  const mk = (poId: string) => db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'BILL_PAYMENT', status: 'PROCESSING', processingStartedAt: claimedAt, referenceType: 'PurchaseInvoice', referenceId: poId, payload: { accountingInvoiceId: BILL, bankAccountId: 'b', amount: 100, currency: 'GBP' } } as never,
    select: { id: true },
  })
  const paid = await mk(`inv-${randomUUID()}`)
  const due = await mk(`inv-${randomUUID()}`)
  const stale = await mk(`inv-${randomUUID()}`)
  t.after(async () => {
    await db.accountingPostingRefusal.deleteMany({ where: { type: 'BILL_PAYMENT', referenceId: { in: ['x', 'y', 'z'] } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [paid.id, due.id, stale.id] } } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { id: { in: [paid.id, due.id, stale.id] } } }).catch(() => {})
  })
  const run = (id: string, referenceId: string, amountDue: number, at = claimedAt) => billPaymentLedgerRefusal(
    { entryId: id, lease: claimHeldFrom(at), referenceType: 'PurchaseInvoice', referenceId, accountingInvoiceId: BILL, amount: 100 },
    { get: getWith(amountDue) },
  )

  assert.deepEqual(await run(paid.id, 'x', 0), { success: true, skipped: true })
  const retired = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: paid.id } })
  assert.equal(retired.status, 'CANCELLED', 'never SYNCED/posted: the operator decides')
  assert.equal(retired.externalTransactionId, null)
  assert.equal(retired.processingStartedAt, null)
  assert.match(retired.errorMessage ?? '', /BILL-DB/)
  assert.match(retired.errorMessage ?? '', /already fully paid/)
  const inbox = await db.accountingPostingRefusal.findFirst({ where: { type: 'BILL_PAYMENT', referenceType: 'PurchaseInvoice', referenceId: 'x' } })
  assert.equal(inbox?.kind, 'bill_payment_ledger_settled', 'an OUTSTANDING exception-inbox item stands for the retired row')
  assert.equal(inbox?.resolvedAt, null)
  assert.match(String(inbox?.committed), /bill-db-1/)
  const logged = await db.activityLog.findFirst({ where: { entityId: paid.id, action: 'bill_payment_refused_ledger_settled' } })
  assert.equal(logged?.level, 'ERROR')

  assert.equal(await run(due.id, 'y', 100), null)
  const untouched = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: due.id } })
  assert.equal(untouched.status, 'PROCESSING')
  assert.equal(untouched.errorMessage, null)

  await run(stale.id, 'z', 0, new Date(claimedAt.getTime() - 60_000))
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: stale.id } })).status, 'PROCESSING', 'a stale claim retires nothing')
})
