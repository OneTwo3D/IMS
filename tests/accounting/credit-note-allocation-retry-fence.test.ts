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
const state = { allocations: [] as Allocation[], total: 5, putCount: 0, putResponse: null as unknown, creditNoteGetFailures: 0, onPut: null as null | (() => void) }
const calls: string[] = []

function creditNote() {
  const used = state.allocations.reduce((n, a) => n + a.Amount, 0)
  return { CreditNoteID: CN, Status: 'AUTHORISED', Total: state.total, RemainingCredit: state.total - used, CurrencyCode: 'GBP', Allocations: state.allocations }
}

mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async (path: string) => {
      calls.push(`GET ${path}`)
      if (path === `CreditNotes/${CN}` && state.creditNoteGetFailures > 0) {
        state.creditNoteGetFailures -= 1
        return { ok: false, status: 429, error: 'Xero rate limit' }
      }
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
      state.onPut?.()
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

type Row = {
  id: string; connector: string; type: string; referenceType: string; referenceId: string; status: string
  remoteAttemptedAt: Date | null; allocationPutSentAt: Date | null; errorMessage: string | null; payload: Record<string, unknown>
  externalTransactionId: string | null; abandonedBeforeRemoteCall: boolean | null; settlementBasis: string | null
}
const rows: Row[] = []
type Where = {
  id?: string | { not: string }; connector?: string; type?: string; remoteAttemptedAt?: null | { not: null }
  OR?: Array<{ referenceType?: string; referenceId?: string; payload?: { path: string[]; string_contains: string; mode: string } }>
}
/** A where clause HONOURED, not ignored: the shapes the production code sends. */
function matches(row: Row, where: Where): boolean {
  if (typeof where.id === 'string' && row.id !== where.id) return false
  if (typeof where.id === 'object' && where.id !== null && row.id === where.id.not) return false
  if (where.connector !== undefined && row.connector !== where.connector) return false
  if (where.type !== undefined && row.type !== where.type) return false
  if (where.remoteAttemptedAt === null && row.remoteAttemptedAt !== null) return false
  if (where.remoteAttemptedAt && row.remoteAttemptedAt === null) return false
  if (where.OR) {
    return where.OR.some((arm) => {
      if (arm.payload) {
        const v = row.payload[arm.payload.path[0]!]
        return typeof v === 'string' && v.toLowerCase().includes(arm.payload.string_contains.toLowerCase())
      }
      return row.referenceType === arm.referenceType && row.referenceId === arm.referenceId
    })
  }
  return true
}

function dbDouble() {
  return {
    payment: { findMany: async () => [] },
    accountingSyncLog: {
      findMany: async (args: { where: Where }) => rows.filter((r) => matches(r, args.where)),
      findUnique: async (args: { where: { id: string } }) => rows.find((r) => r.id === args.where.id) ?? null,
      updateMany: async ({ where, data }: { where: Where; data: { remoteAttemptedAt: Date } }) => {
        const hit = rows.filter((r) => matches(r, where))
        for (const r of hit) r.remoteAttemptedAt = data.remoteAttemptedAt
        return { count: hit.length }
      },
    },
  }
}

const LEASE_REFUSAL = { success: false, error: 'Not sent: the lease expired', notPosted: { reason: 'lease-expired' as const, operation: 'purchase-credit-note-allocation-proof', message: 'Not sent: the lease expired' } }
const payload = { creditNoteId: CN, accountingInvoiceId: BILL, amount: 5, date: DAY }

function addRow(id: string, over: Partial<Row> = {}): Row {
  const row: Row = {
    id, connector: 'xero', type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', referenceType: 'SupplierCreditNote', referenceId: 'scn-1',
    status: 'PENDING', remoteAttemptedAt: null, allocationPutSentAt: null, errorMessage: null, payload: { ...payload },
    externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: null, ...over,
  }
  rows.push(row)
  return row
}

/**
 * One processor attempt. The proof is the EXPORTED builder the processor itself calls (same arguments), and the
 * outcome is written back the way the failure path does (the error text lands on the row).
 */
async function attempt(row: Row, opts: { withProof: boolean; fenceOk?: boolean; failAfterPut?: boolean; unreadableMarker?: boolean }) {
  const { postMoneyUnderLedgerFence } = await import('@/lib/connectors/accounting-settlement-probe')
  const { allocatePurchaseCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const { purchaseCreditNoteAllocationProofForEntry } = await import('@/lib/connectors/xero/sync-processor')
  const db = dbDouble()
  const out = await postMoneyUnderLedgerFence({
    connector: 'xero', entryId: row.id, type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', referenceType: row.referenceType, referenceId: row.referenceId,
    payload: row.payload, db, postingDate: DAY, lock: lockDouble() as never,
    ...(opts.withProof ? {
      // The processor's OWN mapping (exported), driven with a lease double.
      completionProof: purchaseCreditNoteAllocationProofForEntry({
        db: db as never, entryId: row.id, referenceType: row.referenceType, referenceId: row.referenceId,
        payload: row.payload, creditNoteId: CN, accountingInvoiceId: BILL, amount: 5, allocationDate: DAY,
        lease: { fenceBeforeRemoteWrite: async () => (opts.fenceOk !== false ? { ok: true as const } : { ok: false as const, result: LEASE_REFUSAL }) },
      }),
    } : {}),
  }, async () => {
    const r = await allocatePurchaseCreditNote({ creditNoteId: CN, invoiceId: BILL, amount: 5, date: DAY }, {
      idempotencyKey: 'row-key',
      // What the processor passes: the durable record, written immediately before the PUT.
      beforePut: async () => { row.allocationPutSentAt = new Date() },
    })
    return { success: r.success, error: r.error }
  })
  if (!out.success) row.errorMessage = out.error ?? null
  return out
}

function reset(putResponse: unknown) {
  state.allocations = []; state.total = 5; state.putCount = 0; state.putResponse = putResponse; state.creditNoteGetFailures = 0; state.onPut = null; calls.length = 0; rows.length = 0
}

test('(a) applied-but-unconfirmed 200, then the retry: COMPLETED from the re-read, no second PUT', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')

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
  const row = addRow('log-1')
  await attempt(row, { withProof: false })
  const retry = await attempt(row, { withProof: false })
  assert.equal(retry.success, false)
  assert.match(retry.error ?? '', /Not sent/)
  assert.equal(state.putCount, 1)
})

test('(b) the re-read shows no allocation: the fence judges the retry exactly as before and the PUT is made', async () => {
  reset(REAL_RESPONSE())
  const row = addRow('log-1', { remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') })
  const withProof = await attempt(row, { withProof: true })
  const putsWith = state.putCount
  reset(REAL_RESPONSE())
  const without = await attempt(addRow('log-1', { remoteAttemptedAt: new Date('2026-12-12T10:00:00Z') }), { withProof: false })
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
    const a = await attempt(addRow('log-1', { remoteAttemptedAt: new Date('2026-12-12T10:00:00Z'), allocationPutSentAt: new Date('2026-12-12T10:00:00Z'), errorMessage: 'Allocation not confirmed: x' }), { withProof: true })
    const calls1 = state.putCount
    reset(UNCONFIRMED_RESPONSE())
    state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
    mutate(state.allocations[0]!)
    const b = await attempt(addRow('log-1', { remoteAttemptedAt: new Date('2026-12-12T10:00:00Z'), allocationPutSentAt: new Date('2026-12-12T10:00:00Z'), errorMessage: 'Allocation not confirmed: x' }), { withProof: false })
    assert.deepEqual(a, b)
    assert.equal(calls1, state.putCount)
  }
})

test('a first attempt never uses the completion proof', async () => {
  reset(REAL_RESPONSE())
  state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
  const a = await attempt(addRow('log-1'), { withProof: true })
  assert.equal(a.success, false, 'an allocation recorded outside IMS on a first attempt is still refused by the fence')
  assert.equal(state.putCount, 0)
})

test('a first attempt the fence REFUSED (hand allocation) stays refused on the retry: the stamp alone is not proof of a PUT', async () => {
  reset(REAL_RESPONSE())
  state.allocations = [{ AllocationID: 'hand', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
  const row = addRow('log-1')
  const first = await attempt(row, { withProof: true })
  assert.equal(first.success, false)
  assert.ok(row.remoteAttemptedAt, 'the first attempt stamped the row')
  assert.doesNotMatch(row.errorMessage ?? '', /Allocation not confirmed/)
  const retry = await attempt(row, { withProof: true })
  assert.equal(retry.success, false, 'still refused, exactly as without the proof')
  assert.equal(state.putCount, 0)
  reset(REAL_RESPONSE())
  state.allocations = [{ AllocationID: 'hand', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
  const control = await attempt(addRow('log-1', { remoteAttemptedAt: new Date(), errorMessage: row.errorMessage }), { withProof: false })
  assert.deepEqual(retry, control)
})

test('another row that may have reached the ledger for the same credit note and bill: no completion, the fence judges it', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')
  await attempt(row, { withProof: true })
  assert.equal(state.putCount, 1)
  addRow('log-2', { remoteAttemptedAt: new Date('2026-12-12T09:00:00Z'), referenceId: 'scn-2' })
  const retry = await attempt(row, { withProof: true })
  assert.equal(retry.success, false)
  assert.match(retry.error ?? '', /Not sent/)
  assert.equal(state.putCount, 1)
})

test('a row for another bill does not block the completion', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')
  await attempt(row, { withProof: true })
  addRow('log-2', { remoteAttemptedAt: new Date(), referenceId: 'scn-2', payload: { creditNoteId: 'cn-9', accountingInvoiceId: 'bill-9', amount: 5, date: DAY } })
  assert.deepEqual(await attempt(row, { withProof: true }), { success: true })
  assert.equal(state.putCount, 1)
})

test('the claim fence runs before a proof success: a lost claim is not completed', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')
  await attempt(row, { withProof: true })
  const retry = await attempt(row, { withProof: true, fenceOk: false })
  assert.deepEqual(retry, LEASE_REFUSAL, 'the fence\'s own result comes back as it is: the row is handed back, not failed by a second ledger probe')
  assert.equal(state.putCount, 1)
  assert.doesNotMatch(row.errorMessage ?? '', /Not sent safely|earlier attempt/, 'no duplicate refusal was recorded over the unconfirmed mark')
})

test('a deleted allocation does not count, and the allocation day honours the written offset', async () => {
  const { allocationDay, readAllocatedOnDayCents } = await import('@/lib/connectors/xero/credit-notes')
  const live = { Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }
  assert.equal(readAllocatedOnDayCents([{ ...live, IsDeleted: true }], BILL, DAY), 0)
  assert.equal(readAllocatedOnDayCents([{ ...live, IsDeleted: false }], BILL, DAY), 500)
  // 2026-12-12T23:00:00Z written at +0100 is the 13th there.
  assert.equal(allocationDay(`/Date(${Date.UTC(2026, 11, 12, 23)}+0100)/`), '2026-12-13')
  assert.equal(allocationDay(`/Date(${Date.UTC(2026, 11, 12, 23)}-0500)/`), '2026-12-12')
  assert.equal(allocationDay('2026-12-12T23:00:00-05:00'), '2026-12-12')
  assert.equal(allocationDay('2026-12-12T23:00:00+05:00'), '2026-12-12')
  assert.equal(allocationDay('2026-13-45'), null)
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

test('MED: a transient failure on a later attempt (rate limit on the read-back) does not switch the proof off: the third attempt still completes', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')
  const first = await attempt(row, { withProof: true })
  assert.match(first.error ?? '', /Allocation not confirmed/)
  // Attempt 2: every Xero read of the credit note is rate limited, so neither the proof nor the post can read it.
  state.creditNoteGetFailures = 5
  const second = await attempt(row, { withProof: true })
  assert.equal(second.success, false)
  assert.doesNotMatch(row.errorMessage ?? '', /Allocation not confirmed/, 'the row\'s last error no longer carries the mark (what the old gate read)')
  assert.ok(row.allocationPutSentAt, 'the durable record survives')
  assert.equal(state.putCount, 1)
  // Attempt 3: the reads work again.
  state.creditNoteGetFailures = 0
  assert.deepEqual(await attempt(row, { withProof: true }), { success: true })
  assert.equal(state.putCount, 1, 'completion, never a second PUT')
})

test('the record is written BEFORE the PUT leaves, and a record that cannot be written means no PUT', async () => {
  reset(REAL_RESPONSE())
  const row = addRow('log-1')
  let atPut: Date | null | undefined
  state.onPut = () => { atPut = row.allocationPutSentAt }
  assert.equal(row.allocationPutSentAt, null)
  assert.equal((await attempt(row, { withProof: true })).success, true)
  assert.ok(atPut, 'already set when the request went out')

  reset(REAL_RESPONSE())
  const { allocatePurchaseCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const r = await allocatePurchaseCreditNote({ creditNoteId: CN, invoiceId: BILL, amount: 5, date: DAY }, { idempotencyKey: 'row-key', beforePut: async () => { throw new Error('db down') } })
  assert.equal(r.success, false)
  assert.match(r.error ?? '', /Nothing was sent/)
  assert.equal(state.putCount, 0)
})

test('a record refused because the claim moved sends no PUT and is returned as the failure', async () => {
  reset(REAL_RESPONSE())
  const { allocatePurchaseCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const r = await allocatePurchaseCreditNote({ creditNoteId: CN, invoiceId: BILL, amount: 5, date: DAY }, { idempotencyKey: 'row-key', beforePut: async () => ({ refused: 'claim moved' }) })
  assert.deepEqual({ success: r.success, error: r.error }, { success: false, error: 'claim moved' })
  assert.equal(state.putCount, 0)
})

test('the proof is gated on the durable record, not on the stamp or on error text that merely looks like the mark', async () => {
  reset(UNCONFIRMED_RESPONSE())
  state.allocations = [{ AllocationID: 'x', Amount: 5, Date: WIRE_DATE, Invoice: { InvoiceID: BILL } }]
  const row = addRow('log-1', { remoteAttemptedAt: new Date(), errorMessage: 'Allocation not confirmed: x' })
  const retry = await attempt(row, { withProof: true })
  assert.equal(retry.success, false, 'no record that a PUT was about to leave: still the fence\'s call')
  assert.match(retry.error ?? '', /Not sent/)
})

test('LOW3: the processor\'s own mapping: a swapped bill id is not completion, and a fence result is passed through, never collapsed to a truthy value', async () => {
  reset(UNCONFIRMED_RESPONSE())
  const row = addRow('log-1')
  await attempt(row, { withProof: true })
  const { purchaseCreditNoteAllocationProofForEntry } = await import('@/lib/connectors/xero/sync-processor')
  const make = (over: Record<string, unknown>, fence: () => Promise<unknown>) => purchaseCreditNoteAllocationProofForEntry({
    db: dbDouble() as never, entryId: row.id, referenceType: row.referenceType, referenceId: row.referenceId, payload: row.payload,
    creditNoteId: CN, accountingInvoiceId: BILL, amount: 5, allocationDate: DAY, lease: { fenceBeforeRemoteWrite: fence as never }, ...over,
  })
  const ok = async () => ({ ok: true as const })
  assert.equal(await make({}, ok)(), true, 'control: the mapping completes')
  assert.equal(await make({ accountingInvoiceId: 'other-bill' }, ok)(), false, 'a different bill id sees no allocation')
  assert.equal(await make({ amount: 6 }, ok)(), false)
  assert.equal(await make({ allocationDate: '2026-12-13' }, ok)(), false)
  assert.equal(await make({ entryId: 'no-such-row' }, ok)(), false)
  assert.deepEqual(await make({}, async () => ({ ok: false as const, result: LEASE_REFUSAL }))(), { refused: LEASE_REFUSAL })
  const asked: string[] = []
  await make({}, async () => { asked.push('fenced'); return { ok: true as const } })()
  assert.deepEqual(asked, ['fenced'])
})

test('LOW3: the PURCHASE_CREDIT_NOTE_ALLOCATION branch hands the helper the bill id, the posting date and its own lease, and writes the record before the PUT', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../../lib/connectors/xero/sync-processor.ts', import.meta.url), 'utf8')
  const start = source.indexOf("case 'PURCHASE_CREDIT_NOTE_ALLOCATION': {")
  const branch = source.slice(start, source.indexOf("case 'REALISED_FX_JOURNAL'", start))
  assert.match(branch, /purchaseCreditNoteAllocationProofForEntry\(\{\s*db, entryId, referenceType, referenceId, payload, creditNoteId, accountingInvoiceId, amount, allocationDate, lease,?\s*\}\)/)
  assert.ok(branch.indexOf('allocatePurchaseCreditNote(') > 0 && branch.indexOf('allocatePurchaseCreditNote(') < branch.indexOf('beforePut:'), 'the record is an option of the allocation call, which sends it right before the PUT')
  assert.match(branch, /beforePut: async \(\) => \{\s*if \(await recordAllocationPutSent\(db, entryId, lease\)\) return undefined/)
  // a refusal because the lease ran out is handed back as lease-expired (nothing sent), not reported as a lost claim
  assert.match(branch, /Date\.now\(\) >= lease\.deadlineAt\) \{\s*leaseExpiredBeforePut = true/)
  assert.match(branch, /if \(leaseExpiredBeforePut\) \{[\s\S]*?reason: 'lease-expired'/)
})
