import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A purchase credit-note allocation PUT that Xero APPLIED but whose 200 does not confirm it.
 *
 * allocatePurchaseCreditNote reports that as a failure and promises the retry re-reads the credit note. The
 * ledger fence runs BEFORE that re-read and, seeing the applied allocation (requested amount and date), used to
 * classify it as an earlier attempt and refuse the retry, so the row could exhaust its retries FAILED although the
 * bill was fully allocated. The retry now treats a verified fully-allocated credit note as COMPLETION, with no
 * second PUT; everything else is judged by the fence exactly as before.
 *
 * Driven through the real postMoneyUnderLedgerFence and the real allocatePurchaseCreditNote, with a mocked Xero
 * client whose credit note CHANGES when the PUT is applied.
 */

const CN = 'cn-1'
const BILL = 'bill-1'
const DAY = '2026-12-12'
/** Xero's wire form of the allocation date, as captured from the Demo company. */
const WIRE_DATE = `/Date(${Date.UTC(2026, 11, 12)}+0000)/`

type Allocation = { AllocationID: string; Amount: number; Date: string; Invoice: { InvoiceID: string } }
const state = { allocations: [] as Allocation[], total: 5, putCount: 0, putResponse: null as unknown }
const calls: string[] = []

function creditNote() {
  const used = state.allocations.reduce((n, a) => n + a.Amount, 0)
  return { CreditNoteID: CN, Status: 'AUTHORISED', Total: state.total, RemainingCredit: state.total - used, CurrencyCode: 'GBP', Allocations: state.allocations }
}

mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async (path: string) => {
      calls.push(`GET ${path}`)
      if (path === `CreditNotes/${CN}`) return { ok: true, status: 200, data: { CreditNotes: [creditNote()] } }
      if (path === `Invoices/${BILL}`) {
        const used = state.allocations.reduce((n, a) => n + a.Amount, 0)
        return { ok: true, status: 200, data: { Invoices: [{ InvoiceID: BILL, AmountDue: state.total - used }] } }
      }
      return { ok: false, status: 404, error: 'not found' }
    },
    xeroPut: async (path: string, body: { Allocations: Array<{ Amount: number }> }) => {
      calls.push(`PUT ${path}`)
      state.putCount += 1
      // Xero applies the allocation either way; what differs is the response.
      state.allocations.push({ AllocationID: `alloc-${state.putCount}`, Amount: body.Allocations[0]!.Amount, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } })
      return { ok: true, status: 200, data: state.putResponse }
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivityPersisted: async () => true } })

const REAL_RESPONSE = () => ({
  Id: 'resp-1', Status: 'OK',
  Allocations: [{ AllocationID: 'alloc-1', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL, Payments: [], LineItems: [] }, CreditNote: { CreditNoteID: CN }, ValidationErrors: [] }],
})
/** 200 OK that does not name the invoice: applied, but not confirmable. */
const UNCONFIRMED_RESPONSE = () => ({ Id: 'resp-1', Status: 'OK', Allocations: [{ AllocationID: 'alloc-1', Date: WIRE_DATE }] })

function lockDouble() {
  return async <T>(_doc: unknown, run: (held: { assertHeld: () => void; readonly lost: boolean }) => Promise<T>) =>
    ({ locked: true as const, result: await run({ assertHeld: () => {}, lost: false }) })
}

function dbDouble(row: { id: string; remoteAttemptedAt: Date | null }) {
  return {
    payment: { findMany: async () => [] },
    accountingSyncLog: {
      findMany: async () => [],
      findUnique: async () => ({ remoteAttemptedAt: row.remoteAttemptedAt }),
      updateMany: async ({ data }: { where: { id: string }; data: { remoteAttemptedAt: Date } }) => {
        if (row.remoteAttemptedAt !== null) return { count: 0 }
        row.remoteAttemptedAt = data.remoteAttemptedAt
        return { count: 1 }
      },
    },
  }
}

const payload = { creditNoteId: CN, accountingInvoiceId: BILL, amount: 5, date: DAY }

/** One processor attempt, wired the way sync-processor.ts wires it (the completion proof gated on a prior attempt). */
async function attempt(row: { id: string; remoteAttemptedAt: Date | null }, opts: { withProof: boolean }) {
  const { postMoneyUnderLedgerFence } = await import('@/lib/connectors/accounting-settlement-probe')
  const { allocatePurchaseCreditNote, creditNoteAllocationAlreadyComplete } = await import('@/lib/connectors/xero/credit-notes')
  const db = dbDouble(row)
  return postMoneyUnderLedgerFence({
    connector: 'xero', entryId: row.id, type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', referenceType: 'SupplierCreditNote', referenceId: 'scn-1',
    payload, db, postingDate: DAY, lock: lockDouble() as never,
    ...(opts.withProof ? {
      completionProof: async () => {
        const sent = await db.accountingSyncLog.findUnique()
        if (!sent?.remoteAttemptedAt) return false
        return creditNoteAllocationAlreadyComplete({ creditNoteId: CN, invoiceId: BILL, amount: 5, date: DAY })
      },
    } : {}),
  }, async () => {
    const r = await allocatePurchaseCreditNote({ creditNoteId: CN, invoiceId: BILL, amount: 5, date: DAY }, { idempotencyKey: 'row-key' })
    return { success: r.success, error: r.error }
  })
}

function reset(putResponse: unknown) {
  state.allocations = []; state.total = 5; state.putCount = 0; state.putResponse = putResponse; calls.length = 0
}

test('(a) applied-but-unconfirmed 200, then the retry: COMPLETED from the re-read, no second PUT', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = { id: 'log-1', remoteAttemptedAt: null as Date | null }

  const first = await attempt(row, { withProof: true })
  assert.equal(first.success, false)
  assert.match(first.error ?? '', /Allocation not confirmed/)
  assert.equal(state.putCount, 1)
  assert.equal(state.allocations.length, 1, 'Xero applied it')

  const retry = await attempt(row, { withProof: true })
  assert.deepEqual(retry, { success: true })
  assert.equal(state.putCount, 1, 'completion is not a second PUT')
})

test('(a) control: without the completion proof the fence refuses that same retry (the defect)', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = { id: 'log-1', remoteAttemptedAt: null as Date | null }
  await attempt(row, { withProof: false })
  const retry = await attempt(row, { withProof: false })
  assert.equal(retry.success, false)
  assert.match(retry.error ?? '', /Not sent/)
  assert.equal(state.putCount, 1)
})

test('(b) the re-read shows no allocation: the fence judges the retry exactly as before and the PUT is made', async () => {
  reset(REAL_RESPONSE())
  const row = { id: 'log-1', remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') }
  const withProof = await attempt(row, { withProof: true })
  const putsWith = state.putCount
  reset(REAL_RESPONSE())
  const without = await attempt({ id: 'log-1', remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') }, { withProof: false })
  assert.deepEqual(withProof, without)
  assert.equal(putsWith, state.putCount)
  assert.equal(withProof.success, true)
  assert.equal(putsWith, 1, 'nothing was allocated, so the retry still sends its PUT')
})

test('(b) a short or differently dated allocation is not completion, and the fence still refuses as before', async () => {
  for (const mutate of [
    (a: Allocation) => { a.Amount = 2 },
    (a: Allocation) => { a.Date = `/Date(${Date.UTC(2026, 10, 1)}+0000)/` },
  ]) {
    reset(UNCONFIRMED_RESPONSE())
    state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
    mutate(state.allocations[0]!)
    const a = await attempt({ id: 'log-1', remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') }, { withProof: true })
    const calls1 = state.putCount
    reset(UNCONFIRMED_RESPONSE())
    state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
    mutate(state.allocations[0]!)
    const b = await attempt({ id: 'log-1', remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') }, { withProof: false })
    assert.deepEqual(a, b)
    assert.equal(calls1, state.putCount)
  }
})

test('a first attempt never uses the completion proof', async () => {
  reset(REAL_RESPONSE())
  state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
  const a = await attempt({ id: 'log-1', remoteAttemptedAt: null }, { withProof: true })
  assert.equal(a.success, false, 'an allocation recorded outside IMS on a first attempt is still refused by the fence')
  assert.equal(state.putCount, 0)
})

test('(c) the real captured response shape confirms: Amount a JSON number, Date in /Date()/ form', async () => {
  const { allocationConfirmedByResponse, allocationDay, readAllocatedOnDayCents } = await import('@/lib/connectors/xero/credit-notes')
  const real = REAL_RESPONSE()
  assert.equal(allocationConfirmedByResponse(real.Allocations, BILL, 500), true)
  assert.equal(allocationConfirmedByResponse(real.Allocations, BILL.toUpperCase(), 500), true)
  assert.equal(allocationConfirmedByResponse(real.Allocations, BILL, 50), false)
  assert.equal(allocationConfirmedByResponse(UNCONFIRMED_RESPONSE().Allocations, BILL, 500), false)
  assert.equal(allocationConfirmedByResponse([{ ...real.Allocations[0], Amount: '5' }], BILL, 500), false, 'a string amount is not a number')
  assert.equal(allocationDay(WIRE_DATE), DAY)
  assert.equal(allocationDay('2026-12-12T00:00:00'), DAY)
  assert.equal(allocationDay('nonsense'), null)
  assert.equal(readAllocatedOnDayCents(real.Allocations, BILL, DAY), 500)
  assert.equal(readAllocatedOnDayCents(real.Allocations, BILL, '2026-12-13'), 0)
  assert.equal(readAllocatedOnDayCents('nope', BILL, DAY), null)
})
