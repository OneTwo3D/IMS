import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { journalRowProvesAmount, proveJournalPosting } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { dischargeRefundAccountingObligation } from '@/lib/domain/sales/refund-accounting-discharge'

// The mirror is not what these tests are about (it is exercised by its own suite): a recording stand-in.
const mirrorCalls: Array<Record<string, unknown>> = []
mock.module('@/lib/domain/accounting/accounting-event-mirror', {
  namedExports: {
    updateMirroredAccountingEventStatus: async (_tx: unknown, params: Record<string, unknown>) => { mirrorCalls.push(params); return 'updated' },
  },
})
// The release reaches the allocation reversal through the allocation service; stand-ins record what the release asks of it.
const reversalCalls: Array<{ orderId: string; orphaned: unknown[]; whole: unknown }> = []
let reversalAnswer: 'reversed' | 'nothing_open' | 'not_reversed' = 'reversed'
mock.module('@/lib/domain/sales/allocation-service', {
  namedExports: {
    lockSalesOrder: async () => undefined,
    reverseOrphanedAllocationPosting: async (_tx: unknown, orderId: string, orphaned: unknown[], whole: unknown) => {
      reversalCalls.push({ orderId, orphaned, whole })
      return reversalAnswer
    },
  },
})

// Loaded after the doubles above are installed (a static import would bind the real modules first).
type Verify = typeof import('@/lib/domain/accounting/journal-verified-in-ledger')
type Release = typeof import('@/lib/domain/sales/refund-allocation-release')
let verifyModule: Verify | null = null
let releaseModule: Release | null = null
const confirmJournalVerifiedInLedger: Verify['confirmJournalVerifiedInLedger'] = (...args) => verifyModule!.confirmJournalVerifiedInLedger(...args)
const classifyVerifiableRow: Verify['classifyVerifiableRow'] = (...args) => verifyModule!.classifyVerifiableRow(...args)
const journalTotalDebit: Verify['journalTotalDebit'] = (...args) => verifyModule!.journalTotalDebit(...args)
const releaseWithheldFullRefundAllocationReversals: Release['releaseWithheldFullRefundAllocationReversals'] = (...args) => releaseModule!.releaseWithheldFullRefundAllocationReversals(...args)
test.before(async () => {
  verifyModule = await import('@/lib/domain/accounting/journal-verified-in-ledger')
  releaseModule = await import('@/lib/domain/sales/refund-allocation-release')
})

/**
 * THE AUDITED "VERIFIED IN LEDGER" ACTION (domain). An in-memory client that honours the compare-and-swap the real write relies on.
 */
type SyncRow = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  attemptRevision: number
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  payload: unknown
  payloadAccountNets: unknown
  errorMessage?: string | null
}

type World = {
  syncs: SyncRow[]
  confirmations: Array<Record<string, unknown>>
  activity: Array<Record<string, unknown>>
  /** Runs once, right before the compare-and-swap, to simulate a row that moves between the read and the write. */
  beforeCas?: () => void
}

function journal(over: Partial<SyncRow> = {}): SyncRow {
  return {
    id: 'a2-1', connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED', referenceType: 'DailyBatch', referenceId: 'A2-2026-12-01',
    attemptRevision: 3, externalTransactionId: 'TYPED-A2', settlementBasis: 'OPERATOR_ASSERTION', abandonedBeforeRemoteCall: null,
    payload: { lines: [{ accountCode: '1400', debit: 20 }, { accountCode: '1000', credit: 20 }] }, payloadAccountNets: null, ...over,
  }
}

function fakeClient(w: World) {
  const tx = {
    $executeRaw: async () => 0,
    accountingSyncLog: {
      findUnique: async ({ where }: { where: { id: string } }) => { const hit = w.syncs.find((row) => row.id === where.id); return hit ? { ...hit } : null },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        w.beforeCas?.()
        const row = w.syncs.find((candidate) => candidate.id === where.id)
        if (!row) return { count: 0 }
        for (const key of ['status', 'attemptRevision', 'externalTransactionId', 'settlementBasis']) {
          if ((row as Record<string, unknown>)[key] !== where[key]) return { count: 0 }
        }
        Object.assign(row, data)
        return { count: 1 }
      },
    },
    accountingJournalConfirmation: {
      findUnique: async ({ where }: { where: { syncLogId: string } }) => w.confirmations.find((c) => c.syncLogId === where.syncLogId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => { w.confirmations.push(data); return data },
    },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { w.activity.push(data); return data } },
  }
  return { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as never
}

const NOW = () => new Date('2026-12-13T10:00:00Z')
function deps(w: World, retired = false) {
  return { client: fakeClient(w), connectorRetired: async () => retired, now: NOW }
}
function observedOf(row: SyncRow) {
  return { status: row.status, attemptRevision: row.attemptRevision, externalTransactionId: row.externalTransactionId, settlementBasis: row.settlementBasis }
}
function input(row: SyncRow, over: Record<string, unknown> = {}) {
  return { syncLogId: row.id, observed: observedOf(row), amount: 20, userId: 'user-1', userLabel: 'Pat', ...over }
}

test('confirming an operator-asserted A2 journal moves it to a ledger fact on its own basis, with the audit row and a warning', async () => {
  const row = journal()
  const w: World = { syncs: [row], confirmations: [], activity: [] }
  assert.equal(ledgerStanding(row), 'ASSERTED_POSTED', 'PRECONDITION: the journal is asserted')
  assert.equal(journalRowProvesAmount(row), false, 'PRECONDITION: an assertion proves no amount')

  const result = await confirmJournalVerifiedInLedger(input(row, { note: 'checked' }), deps(w))
  assert.equal(result.ok, true)
  assert.equal(row.settlementBasis, 'OPERATOR_CONFIRMED', 'a distinct basis, NOT the plain OPERATOR_ASSERTION')
  assert.equal(ledgerStanding(row), 'CONFIRMED_POSTED')
  assert.equal(journalRowProvesAmount(row), true, 'the amount proof now accepts it')
  assert.deepEqual(proveJournalPosting([row], '1400', 'debit'), { kind: 'proved', amount: 20 })
  assert.equal(w.confirmations.length, 1)
  assert.equal(w.confirmations[0].kind, 'LEDGER_VERIFIED')
  assert.equal(w.confirmations[0].confirmedAmount, 20)
  assert.equal(w.confirmations[0].confirmedByUserId, 'user-1')
  assert.equal(w.confirmations[0].documentNumber, 'TYPED-A2')
  assert.equal(w.confirmations[0].priorSettlementBasis, 'OPERATOR_ASSERTION')
  assert.equal(w.activity.length, 1)
  assert.equal(w.activity[0].action, 'accounting_journal_verified_in_ledger')
  assert.equal(w.activity[0].level, 'WARNING')
})

test('no confirmation without the explicit action: an asserted journal stays asserted and proves nothing', async () => {
  const row = journal()
  assert.equal(ledgerStanding(row), 'ASSERTED_POSTED')
  assert.deepEqual(proveJournalPosting([row], '1400', 'debit').kind, 'unproved')
  // And every way of asking that is not the action refuses: a different type, a wrong amount.
  const w: World = { syncs: [row], confirmations: [], activity: [] }
  const wrong = await confirmJournalVerifiedInLedger(input(row, { amount: 19 }), deps(w))
  assert.equal(wrong.ok, false)
  assert.equal(row.settlementBasis, 'OPERATOR_ASSERTION')
  assert.equal(w.confirmations.length, 0)
  assert.equal(w.activity.length, 0)
})

test('re-confirming is idempotent: success, no second audit row, no second warning, no second write', async () => {
  const row = journal()
  const w: World = { syncs: [row], confirmations: [], activity: [] }
  const first = await confirmJournalVerifiedInLedger(input(row), deps(w))
  const second = await confirmJournalVerifiedInLedger(input(row), deps(w)) // even with the OLD observed state a double click carries
  assert.equal(first.ok && first.alreadyConfirmed, false)
  assert.equal(second.ok && second.alreadyConfirmed, true)
  assert.equal(w.confirmations.length, 1)
  assert.equal(w.activity.length, 1)
})

test('a row that changed since it was shown is refused (stale), before and at the write, and nothing is written', async () => {
  // Before the write: the page showed attempt 3, the row is now attempt 4.
  const moved = journal({ attemptRevision: 4 })
  const w1: World = { syncs: [moved], confirmations: [], activity: [] }
  const shown = { status: 'SYNCED', attemptRevision: 3, externalTransactionId: 'TYPED-A2', settlementBasis: 'OPERATOR_ASSERTION' }
  const before = await confirmJournalVerifiedInLedger({ ...input(moved), observed: shown }, deps(w1))
  assert.deepEqual([before.ok, !before.ok && before.code], [false, 'STALE_ROW'])
  assert.equal(moved.settlementBasis, 'OPERATOR_ASSERTION')

  // A different document id than the one shown.
  const retyped = journal({ externalTransactionId: 'OTHER' })
  const w2: World = { syncs: [retyped], confirmations: [], activity: [] }
  const second = await confirmJournalVerifiedInLedger({ ...input(retyped), observed: shown }, deps(w2))
  assert.deepEqual([second.ok, !second.ok && second.code], [false, 'STALE_ROW'])

  // At the write: the row moves between the read and the compare-and-swap.
  const racing = journal()
  const w3: World = { syncs: [racing], confirmations: [], activity: [], beforeCas: () => { racing.attemptRevision = 9 } }
  const during = await confirmJournalVerifiedInLedger(input(racing), deps(w3))
  assert.deepEqual([during.ok, !during.ok && during.code], [false, 'STALE_ROW'])
  assert.equal(racing.settlementBasis, 'OPERATOR_ASSERTION')
  assert.equal(w3.confirmations.length, 0)
  assert.equal(w3.activity.length, 0)

  // No observed state at all is refused: the binding cannot be skipped.
  const bare = journal()
  const none = await confirmJournalVerifiedInLedger({ ...input(bare), observed: undefined }, deps({ syncs: [bare], confirmations: [], activity: [] }))
  assert.deepEqual([none.ok, !none.ok && none.code], [false, 'OBSERVED_REQUIRED'])
})

test('a wrong amount or a different document number is refused without revealing the queued figure', async () => {
  const row = journal()
  const w: World = { syncs: [row], confirmations: [], activity: [] }
  const amount = await confirmJournalVerifiedInLedger(input(row, { amount: 25 }), deps(w))
  assert.equal(amount.ok, false)
  assert.equal(!amount.ok && amount.code, 'AMOUNT_MISMATCH')
  assert.doesNotMatch(!amount.ok ? amount.error : '', /20/, 'the error never echoes IMS\'s figure')
  const document = await confirmJournalVerifiedInLedger(input(row, { documentNumber: 'SOMETHING-ELSE' }), deps(w))
  assert.equal(!document.ok && document.code, 'DOCUMENT_MISMATCH')
  const invalid = await confirmJournalVerifiedInLedger(input(row, { amount: '' }), deps(w))
  assert.equal(!invalid.ok && invalid.code, 'AMOUNT_INVALID')
  assert.equal(w.confirmations.length, 0)
  assert.equal(row.settlementBasis, 'OPERATOR_ASSERTION')
})

test('only journal shapes the action knows are confirmable', () => {
  const connector = journal({ settlementBasis: null })
  assert.equal(classifyVerifiableRow(connector, false).ok, false, 'a connector-confirmed row needs nothing')
  const payment = journal({ type: 'INVOICE_PAYMENT' })
  const refused = classifyVerifiableRow(payment, false)
  assert.equal(!refused.ok && refused.code, 'NOT_A_JOURNAL', 'a payment is a type other readers fail closed on and know nothing of this basis')
  assert.equal(classifyVerifiableRow(journal({ status: 'CANCELLED' }), true).ok, false, 'a cancelled row is not confirmable')
  assert.equal(journalTotalDebit({ payload: { lines: [{ debit: 10.005 }, { debit: 10 }] } }), 20.01)
  assert.equal(journalTotalDebit({ payload: null, payloadAccountNets: { version: 1, accounts: { '1400': { debit: 20, credit: 0 } } } }), 20)
  assert.equal(journalTotalDebit({ payload: null, payloadAccountNets: null }), null)
})

test('an unfinished journal on a connector that can still claim it is NOT confirmable (retry it instead)', async () => {
  const live = journal({ type: 'UNEARNED_REV_REVERSAL', status: 'PENDING', externalTransactionId: null, settlementBasis: null, referenceType: 'SalesOrderRefund', referenceId: 'refund-1' })
  const w: World = { syncs: [live], confirmations: [], activity: [] }
  const result = await confirmJournalVerifiedInLedger(input(live, { documentNumber: 'JNL-1' }), deps(w, false))
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.code, 'CONNECTOR_NOT_RETIRED')
  assert.equal(live.status, 'PENDING')
  assert.equal(w.confirmations.length, 0)
})

test('retired connector: a PENDING reversal needs the document number, then counts as posted, and the refund discharge proceeds', async () => {
  const live = journal({ type: 'UNEARNED_REV_REVERSAL', status: 'PENDING', externalTransactionId: null, settlementBasis: null, referenceType: 'SalesOrderRefund', referenceId: 'refund-1', attemptRevision: 0,
    payload: { lines: [{ accountCode: '2100', description: 'Unearned revenue reversal: SO-1', debit: 30 }, { accountCode: '4000', credit: 30 }] } })
  const w: World = { syncs: [live], confirmations: [], activity: [] }
  assert.equal(ledgerStanding(live), 'LIVE_WORK')

  // The discharge refuses while the earlier attempt is live work, and its message names the audited action.
  const rowsForDischarge = () => [{ id: live.id, connector: live.connector, status: live.status, externalTransactionId: live.externalTransactionId, abandonedBeforeRemoteCall: live.abandonedBeforeRemoteCall, settlementBasis: live.settlementBasis, createdAt: new Date(0) }]
  const dischargeClient = (updates: Array<Record<string, unknown>>) => {
    const tx = {
      $executeRaw: async () => 0,
      $queryRaw: async () => [],
      accountingSyncLog: { findMany: async () => rowsForDischarge() },
      salesOrderRefund: { findUnique: async () => ({ orderId: 'o1', allocatedReliefAmount: null }), update: async (args: Record<string, unknown>) => { updates.push(args); return {} } },
      activityLog: { create: async () => ({}), findFirst: async () => null },
    }
    return { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as never
  }
  const settlement = { decidedNeverToPost: [{ type: 'UNEARNED_REV_REVERSAL' as const, referenceType: 'SalesOrderRefund', referenceId: 'refund-1' }], pinnedConnector: 'xero' }
  const refusedUpdates: Array<Record<string, unknown>> = []
  const before = await dischargeRefundAccountingObligation(dischargeClient(refusedUpdates), 'refund-1', settlement)
  assert.equal(before.discharged, false)
  assert.equal(refusedUpdates.length, 0)

  // No document number: refused. A number that is not the journal's amount: refused.
  const noDoc = await confirmJournalVerifiedInLedger(input(live, { amount: 30 }), deps(w, true))
  assert.equal(!noDoc.ok && noDoc.code, 'DOCUMENT_NUMBER_REQUIRED')
  assert.equal(live.status, 'PENDING')
  const wrong = await confirmJournalVerifiedInLedger(input(live, { amount: 31, documentNumber: 'MJ-55' }), deps(w, true))
  assert.equal(!wrong.ok && wrong.code, 'AMOUNT_MISMATCH')
  assert.equal(live.status, 'PENDING')

  mirrorCalls.length = 0
  const done = await confirmJournalVerifiedInLedger(input(live, { amount: 30, documentNumber: ' MJ-55 ' }), deps(w, true))
  assert.equal(done.ok, true)
  assert.equal(live.status, 'SYNCED')
  assert.equal(live.externalTransactionId, 'MJ-55')
  assert.equal(ledgerStanding(live), 'CONFIRMED_POSTED')
  assert.equal(w.confirmations[0].priorStatus, 'PENDING')
  assert.equal(mirrorCalls.length, 1, 'the mirrored event of a row that was unfinished work is terminalised with it')
  assert.equal(mirrorCalls[0].status, 'POSTED')

  // The refund's discharge now reads the earlier attempt as POSTED: the obligation is discharged and the relief is KEPT (nothing is zeroed).
  const updates: Array<Record<string, unknown>> = []
  const after = await dischargeRefundAccountingObligation(dischargeClient(updates), 'refund-1', settlement)
  assert.deepEqual(after, { discharged: true, reliefWrittenDown: false })
  const data = (updates[0] as { data: Record<string, unknown> }).data
  assert.equal(data.accountingRetryRequired, false)
  assert.equal('allocatedReliefAmount' in data, false, 'the relief is kept: the journal posted')
})

test('a work-slot collision when moving to SYNCED is refused as such, not thrown', async () => {
  const live = journal({ type: 'COGS_REVERSAL', status: 'FAILED', externalTransactionId: null, settlementBasis: null })
  const w: World = { syncs: [live], confirmations: [], activity: [] }
  const client = fakeClient(w) as unknown as { $transaction: (fn: unknown) => Promise<unknown> }
  const collide = { ...client, $transaction: async () => { throw Object.assign(new Error('unique'), { code: 'P2002' }) } }
  const result = await confirmJournalVerifiedInLedger(input(live, { documentNumber: 'J-1' }), { client: collide as never, connectorRetired: async () => true, now: NOW })
  assert.equal(!result.ok && result.code, 'SLOT_CONFLICT')
})

// ------------------------------------------------------------------------------------------------------------------------------
// Mixed journal, claims, audit kind
// ------------------------------------------------------------------------------------------------------------------------------

test('an UNEARNED_REV_REVERSAL that also carries allocation lines is confirmed on its TOTAL debit; the unearned part alone is refused, with nothing written', async () => {
  const mixed = journal({
    type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1',
    payload: { lines: [
      { accountCode: '2100', description: 'Unearned revenue reversal: SO-1', debit: 30 }, { accountCode: '4000', credit: 30 },
      { accountCode: '1000', description: 'Allocation reversal', debit: 12 }, { accountCode: '1400', credit: 12 },
    ] },
  })
  const w: World = { syncs: [mixed], confirmations: [], activity: [] }
  const unearnedOnly = await confirmJournalVerifiedInLedger(input(mixed, { amount: 30 }), deps(w))
  assert.equal(!unearnedOnly.ok && unearnedOnly.code, 'AMOUNT_MISMATCH')
  assert.equal(w.confirmations.length, 0)
  assert.equal(mixed.settlementBasis, 'OPERATOR_ASSERTION')
  const total = await confirmJournalVerifiedInLedger(input(mixed, { amount: 42 }), deps(w))
  assert.equal(total.ok, true)
  assert.equal(mixed.settlementBasis, 'OPERATOR_CONFIRMED')
})

test('an earlier unearned-revenue confirmation (kind ASSERTED_JOURNAL) is brought up to LEDGER_VERIFIED with the document and prior state', async () => {
  const row = journal({ type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1' })
  const w: World = { syncs: [row], confirmations: [{ syncLogId: row.id, kind: 'ASSERTED_JOURNAL', confirmedAmount: 20, confirmedByUserId: 'user-0' }], activity: [] }
  const client = fakeClient(w) as unknown as { accountingJournalConfirmation?: unknown }
  void client
  // The fake has no `update`: add it for this case through a wrapper world.
  const base = fakeClient(w) as unknown as { $transaction: (fn: (t: Record<string, unknown>) => Promise<unknown>) => Promise<unknown> }
  const wrapped = {
    $transaction: (fn: (t: Record<string, unknown>) => Promise<unknown>) => base.$transaction(async (tx) => {
      const conf = tx.accountingJournalConfirmation as Record<string, unknown>
      conf.update = async ({ where, data }: { where: { syncLogId: string }; data: Record<string, unknown> }) => { Object.assign(w.confirmations.find((c) => c.syncLogId === where.syncLogId)!, data); return {} }
      return fn(tx)
    }),
    accountingSyncLog: (base as unknown as Record<string, unknown>).accountingSyncLog,
  }
  const result = await confirmJournalVerifiedInLedger(input(row), { client: wrapped as never, connectorRetired: async () => false, now: NOW })
  assert.equal(result.ok, true)
  assert.equal(w.confirmations.length, 1)
  assert.equal(w.confirmations[0].kind, 'LEDGER_VERIFIED')
  assert.equal(w.confirmations[0].documentNumber, 'TYPED-A2')
  assert.equal(w.confirmations[0].priorSettlementBasis, 'OPERATOR_ASSERTION')
  assert.equal(w.confirmations[0].confirmedByUserId, 'user-0', 'who confirmed first stays; the activity log names this operator')
})

test('a PROCESSING entry is confirmable only once its claim is stale, and the write itself requires the same', async () => {
  const claimed = journal({ type: 'COGS_REVERSAL', status: 'PROCESSING', externalTransactionId: null, settlementBasis: null })
  ;(claimed as SyncRow & { processingStartedAt: Date }).processingStartedAt = new Date('2026-12-13T09:55:00Z') // 5 minutes before NOW
  const w: World = { syncs: [claimed], confirmations: [], activity: [] }
  const live = await confirmJournalVerifiedInLedger(input(claimed, { documentNumber: 'J-1' }), deps(w, true))
  assert.equal(!live.ok && live.code, 'NOT_CONFIRMABLE')
  assert.equal(claimed.status, 'PROCESSING')
  const old = journal({ id: 'a2-2', type: 'COGS_REVERSAL', status: 'PROCESSING', externalTransactionId: null, settlementBasis: null })
  ;(old as SyncRow & { processingStartedAt: Date }).processingStartedAt = new Date('2026-12-13T08:00:00Z')
  const w2: World = { syncs: [old], confirmations: [], activity: [] }
  const stale = await confirmJournalVerifiedInLedger(input(old, { documentNumber: 'J-2' }), deps(w2, true))
  assert.equal(stale.ok, true)
})

test('the retired test is asked again inside the transaction: a sync switch turned back on in between refuses', async () => {
  const live = journal({ type: 'COGS_REVERSAL', status: 'FAILED', externalTransactionId: null, settlementBasis: null })
  const w: World = { syncs: [live], confirmations: [], activity: [] }
  let calls = 0
  const result = await confirmJournalVerifiedInLedger(input(live, { documentNumber: 'J-1' }), { client: fakeClient(w), connectorRetired: async () => (++calls) === 1, now: NOW })
  assert.equal(!result.ok && result.code, 'CONNECTOR_NOT_RETIRED')
  assert.equal(live.status, 'FAILED')
})

// ------------------------------------------------------------------------------------------------------------------------------
// Releasing a withheld FULL refund after the confirmation.
// ------------------------------------------------------------------------------------------------------------------------------

type RefundRow = { id: string; orderId: string; deletedAt: Date | null; createdAt: Date; allocationBasisUnresolved: string | null; order: { refundStatus: string } }
const ASSERTED_NOTE = 'the Group A2 journal rests on an OPERATOR typing in a document id. WHAT TO DO: ...'

type OrderJournal = SyncRow & { orderId: string }
function releaseWorld(refunds: RefundRow[], journals: OrderJournal[] = []) {
  const orderUpdates: Array<Record<string, unknown>> = []
  const activity: Array<Record<string, unknown>> = []
  const tx = {
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => refunds.find((r) => r.id === where.id) ?? null,
      findMany: async ({ where }: { where: { orderId: string | { in: string[] } } }) => refunds.filter((r) => (typeof where.orderId === 'string' ? r.orderId === where.orderId : where.orderId.in.includes(r.orderId))),
      updateMany: async ({ where, data }: { where: { orderId: string }; data: Partial<RefundRow> }) => {
        const hit = refunds.filter((r) => r.orderId === where.orderId && r.deletedAt == null && r.allocationBasisUnresolved != null)
        for (const refund of hit) Object.assign(refund, data)
        return { count: hit.length }
      },
    },
    salesOrder: { findUnique: async () => ({ allocationBatchSyncLogId: null }), update: async (args: Record<string, unknown>) => { orderUpdates.push(args); return {} } },
    accountingSyncLog: {
      // The release asks for the journals of ONE order: the fake answers from the order the OR clause names.
      findMany: async ({ where }: { where: { OR: Array<{ referenceType?: string; referenceId?: string | { in: string[] } }> } }) => {
        const orderClause = where.OR.find((clause) => clause.referenceType === 'SalesOrder')
        return journals.filter((j) => j.orderId === orderClause?.referenceId)
      },
    },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { activity.push(data); return data } },
  }
  const client = { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) }
  return { client: client as never, orderUpdates, activity }
}
const full = (over: Partial<RefundRow> = {}): RefundRow => ({ id: 'refund-1', orderId: 'order-1', deletedAt: null, createdAt: new Date(0), allocationBasisUnresolved: ASSERTED_NOTE, order: { refundStatus: 'FULL' }, ...over })
const confirmedJournal = (over: Partial<OrderJournal> = {}): OrderJournal => ({ ...journal({ settlementBasis: 'OPERATOR_CONFIRMED' }), orderId: 'order-1', referenceType: 'SalesOrder', referenceId: 'order-1', ...over })
const options = (orderIds: string[]) => ({ orderIds, userId: 'user-1', userLabel: 'Pat', reason: 'test' })

test('a withheld FULL refund is released once every journal of the order is confirmed: the whole open debit is reversed, the note and the A2 stamp are cleared', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const refunds = [full()]
  const { client, orderUpdates, activity } = releaseWorld(refunds, [confirmedJournal()])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.deepEqual(result.released, [{ refundId: 'refund-1', orderId: 'order-1', outcome: 'reversed' }])
  assert.equal(reversalCalls.length, 1)
  assert.deepEqual(reversalCalls[0].orphaned, [], 'the whole-open-debit mode, not a unit trim')
  assert.ok(reversalCalls[0].whole)
  assert.equal(refunds[0].allocationBasisUnresolved, null)
  assert.equal((orderUpdates[0] as { data: Record<string, unknown> }).data.inventoryAllocatedDate, null)
  assert.equal(activity[0].action, 'refund_allocation_reversal_released_after_ledger_check')
})

test('A2 confirmed but an unconfirmed asserted £30 trim reversal on the order: the refund stays withheld and nothing is queued', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const refunds = [full()]
  const trim = confirmedJournal({ id: 'trim-1', type: 'ALLOCATION_REVERSAL', settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-TRIM', payload: { lines: [{ accountCode: '1000', debit: 30 }, { accountCode: '1400', credit: 30 }] } })
  const { client, orderUpdates } = releaseWorld(refunds, [confirmedJournal({ id: 'a2-1' }), trim])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.equal(result.stillWithheld.length, 1)
  assert.match(result.stillWithheld[0].reason, /ALLOCATION_REVERSAL trim-1: ASSERTED_POSTED/)
  assert.equal(reversalCalls.length, 0, 'no credit is raised while a relief journal is only an operator\'s word')
  assert.equal(refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
  assert.equal(orderUpdates.length, 0)
  // Once the trim is confirmed as well, the same call releases.
  trim.settlementBasis = 'OPERATOR_CONFIRMED'
  const after = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(after.released.length, 1)
})

test('a prior refund\'s asserted or still-queued reversal journal also keeps the refund withheld', async () => {
  reversalCalls.length = 0
  const refunds = [full()]
  const queued = confirmedJournal({ id: 'cogs-1', type: 'COGS_REVERSAL', status: 'PENDING', externalTransactionId: null, settlementBasis: null })
  const { client } = releaseWorld(refunds, [queued])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.match(result.stillWithheld[0].reason, /LIVE_WORK/)
  assert.equal(reversalCalls.length, 0)
})

test('confirming a journal on order X never releases order Y', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const refunds = [full({ id: 'refund-x', orderId: 'order-x' }), full({ id: 'refund-y', orderId: 'order-y' })]
  const { client } = releaseWorld(refunds, [confirmedJournal({ orderId: 'order-x', referenceId: 'order-x' }), confirmedJournal({ id: 'y-1', orderId: 'order-y', referenceId: 'order-y' })])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-x']))
  assert.deepEqual(result.released.map((r) => r.orderId), ['order-x'])
  assert.equal(reversalCalls.length, 1)
  assert.equal(reversalCalls[0].orderId, 'order-x')
  assert.notEqual(refunds[1].allocationBasisUnresolved, null, 'order Y is untouched')
  const none = await releaseWithheldFullRefundAllocationReversals(client, options([]))
  assert.equal(none.released.length, 0, 'no orders in scope, no release')
})

test('no release while the reversal is still refused; a later confirm can release it', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'not_reversed'
  const refunds = [full()]
  const { client, orderUpdates } = releaseWorld(refunds, [confirmedJournal()])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.equal(result.stillWithheld.length, 1)
  assert.equal(refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
  assert.equal(orderUpdates.length, 0)
  reversalAnswer = 'reversed'
  assert.equal((await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))).released.length, 1)
})

test('the release is not repeated, and a partial refund or a refund withheld for another reason is left alone', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const refunds = [
    full({ id: 'refund-1' }),
    full({ id: 'refund-2', createdAt: new Date(1) }),
    full({ id: 'refund-3', orderId: 'order-2', order: { refundStatus: 'PARTIAL' } }),
    full({ id: 'refund-4', orderId: 'order-3', allocationBasisUnresolved: 'the A2 journal is FAILED, not SYNCED' }),
  ]
  const { client } = releaseWorld(refunds, [confirmedJournal()])
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1', 'order-2', 'order-3']))
  assert.equal(reversalCalls.length, 1, 'one whole-open-debit reversal for order-1')
  assert.deepEqual(result.released.map((r) => r.refundId), ['refund-1'])
  assert.equal(refunds[1].allocationBasisUnresolved, null, 'the second refund of the order is cleared by the same reversal')
  assert.notEqual(refunds[2].allocationBasisUnresolved, null)
  assert.notEqual(refunds[3].allocationBasisUnresolved, null)
  const again = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(again.released.length, 0)
  assert.equal(reversalCalls.length, 1)
})
