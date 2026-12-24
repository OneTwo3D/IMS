import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { ASSERTED_SETTLED_CLAUSE, BLOCKING_REASONS_END, journalRowProvesAmount, proveJournalPosting } from '@/lib/domain/accounting/allocation-debit-posting-proof'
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
let reversalThrowsFor: string | null = null
mock.module('@/lib/domain/sales/allocation-service', {
  namedExports: {
    lockSalesOrder: async () => undefined,
    reverseOrphanedAllocationPosting: async (_tx: unknown, orderId: string, orphaned: unknown[], whole: unknown) => {
      reversalCalls.push({ orderId, orphaned, whole })
      if (reversalThrowsFor === orderId) throw new Error(`lock timeout on ${orderId}`)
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
const sweepWithheldFullRefunds: Release['sweepWithheldFullRefunds'] = (...args) => releaseModule!.sweepWithheldFullRefunds(...args)
const orderIdsOfConfirmedJournal: Release['orderIdsOfConfirmedJournal'] = (...args) => releaseModule!.orderIdsOfConfirmedJournal(...args)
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
      findUnique: async ({ where }: { where: { syncLogId: string } }) => { const hit = w.confirmations.find((c) => c.syncLogId === where.syncLogId); return hit ? { ...hit } : null },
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
  const w: World = { syncs: [row], confirmations: [{ syncLogId: row.id, kind: 'ASSERTED_JOURNAL', confirmedAmount: 20, confirmedByUserId: 'user-0', confirmedAt: new Date('2026-12-01T00:00:00Z') }], activity: [] }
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
  assert.equal(w.confirmations[0].confirmedByUserId, 'user-1', 'the row records THIS confirmation: person, amount and time')
  assert.equal(w.confirmations[0].confirmedAmount, 20)
  assert.equal((w.confirmations[0].confirmedAt as Date).toISOString(), '2026-12-13T10:00:00.000Z')
  const earlier = (w.activity[0].metadata as { earlierConfirmation: { confirmedByUserId: string } }).earlierConfirmation
  assert.equal(earlier.confirmedByUserId, 'user-0', 'the earlier confirmer is kept in the activity log')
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

type RefundRow = { id: string; orderId: string; deletedAt: Date | null; allocationBasisUnresolved: string | null; order: { refundStatus: string } }
const ASSERTED_NOTE = `the A2 journal this order was staged into was ${ASSERTED_SETTLED_CLAUSE} (SYNCED on an operator's assertion)${BLOCKING_REASONS_END}. WHAT TO DO: ...`
type OrderJournal = SyncRow & { orderId?: string }
type OrderRow = { id: string; allocationBatchSyncLogId: string | null; allocationBatchPasses: unknown }
type ShipmentRow = { id: string; orderId: string; allocatedReliefSyncLogId: string | null; allocatedReliefAmount?: number; awaitingBatch?: boolean }

type ReleaseWorld = { refunds: RefundRow[]; journals: OrderJournal[]; orders: OrderRow[]; shipments: ShipmentRow[] }

/** Where-clause evaluation for the handful of operators the release uses; anything else throws (a double that ignores a filter proves nothing). */
function matchesValue(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object' || condition instanceof Date) return value === condition
  const test = condition as Record<string, unknown>
  for (const [op, expected] of Object.entries(test)) {
    if (op === 'in') { if (!(expected as unknown[]).includes(value)) return false }
    else if (op === 'not') { if (value === expected) return false }
    else if (op === 'contains') { if (typeof value !== 'string' || !value.toLowerCase().includes(String(expected).toLowerCase())) return false }
    else if (op === 'mode') continue
    else throw new Error(`double does not implement ${op}`)
  }
  return true
}
function pageOf<T extends { id: string }>(rows: T[], args: { take?: number; cursor?: { id: string }; skip?: number }): T[] {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id))
  const start = args.cursor ? sorted.findIndex((row) => row.id === args.cursor!.id) + (args.skip ?? 0) : 0
  return sorted.slice(start, args.take ? start + args.take : undefined)
}

function releaseWorld(w: ReleaseWorld) {
  const orderUpdates: Array<Record<string, unknown>> = []
  const activity: Array<Record<string, unknown>> = []
  const refundMatches = (r: RefundRow, where: Record<string, unknown>): boolean => {
    for (const [key, condition] of Object.entries(where)) {
      if (key === 'OR') { if (!(condition as Array<Record<string, unknown>>).some((alternative) => refundMatches(r, alternative))) return false; continue }
      if (key === 'order') { if (!matchesValue(r.order.refundStatus, (condition as { refundStatus: unknown }).refundStatus)) return false; continue }
      if (!matchesValue((r as unknown as Record<string, unknown>)[key], condition)) return false
    }
    return true
  }
  const tx = {
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => w.refunds.find((r) => r.id === where.id) ?? null,
      findMany: async (args: { where: Record<string, unknown>; take?: number; cursor?: { id: string }; skip?: number }) => pageOf(w.refunds.filter((r) => refundMatches(r, args.where)), args),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<RefundRow> }) => {
        const hit = w.refunds.filter((r) => refundMatches(r, where))
        for (const refund of hit) Object.assign(refund, data)
        return { count: hit.length }
      },
    },
    salesOrder: {
      findUnique: async ({ where }: { where: { id: string } }) => w.orders.find((o) => o.id === where.id) ?? { id: where.id, allocationBatchSyncLogId: null, allocationBatchPasses: null },
      findMany: async (args: { where: { allocationBatchSyncLogId: string }; take?: number; cursor?: { id: string }; skip?: number }) => pageOf(w.orders.filter((o) => o.allocationBatchSyncLogId === args.where.allocationBatchSyncLogId), args),
      update: async (args: Record<string, unknown>) => { orderUpdates.push(args); return {} },
    },
    shipment: {
      findMany: async (args: { where: { orderId?: string; allocatedReliefSyncLogId?: string }; take?: number; cursor?: { id: string }; skip?: number }) =>
        pageOf(w.shipments.filter((sh) => (args.where.orderId === undefined || sh.orderId === args.where.orderId) && (args.where.allocatedReliefSyncLogId === undefined || sh.allocatedReliefSyncLogId === args.where.allocatedReliefSyncLogId)), args),
      // Dispatched shipments the daily batch has not journaled yet: a row says so with `awaitingBatch`.
      count: async ({ where }: { where: { orderId: string; status: string; shipmentJournalDate: null } }) => {
        assert.equal(where.status, 'SHIPPED')
        assert.equal(where.shipmentJournalDate, null)
        return w.shipments.filter((sh) => sh.orderId === where.orderId && sh.awaitingBatch).length
      },
    },
    accountingSyncLog: {
      findMany: async ({ where }: { where: { type: { in: string[] }; OR: Array<{ referenceType?: string; referenceId?: string | { in: string[] }; id?: { in: string[] } }> } }) =>
        w.journals.filter((j) => where.type.in.includes(j.type) && where.OR.some((clause) => {
          if (clause.id) return clause.id.in.includes(j.id)
          return j.referenceType === clause.referenceType && matchesValue(j.referenceId, clause.referenceId)
        })),
    },
    accountingReliefDecision: { findMany: async () => [] },
    activityLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => { activity.push(data); return data },
      findMany: async () => [],
      findFirst: async () => null,
      update: async () => ({}),
      deleteMany: async () => ({ count: 0 }),
    },
  }
  const client = { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) }
  return { client: client as never, orderUpdates, activity }
}
const full = (over: Partial<RefundRow> = {}): RefundRow => ({ id: 'refund-1', orderId: 'order-1', deletedAt: null, allocationBasisUnresolved: ASSERTED_NOTE, order: { refundStatus: 'FULL' }, ...over })
const ownJournal = (over: Partial<OrderJournal> = {}): OrderJournal => journal({ settlementBasis: 'OPERATOR_CONFIRMED', referenceType: 'SalesOrder', referenceId: 'order-1', ...over })
const world = (over: Partial<ReleaseWorld> = {}): ReleaseWorld => ({ refunds: [full()], journals: [], orders: [{ id: 'order-1', allocationBatchSyncLogId: 'a2-1', allocationBatchPasses: null }], shipments: [], ...over })
const options = (orderIds: string[]) => ({ orderIds, userId: 'user-1', userLabel: 'Pat', reason: 'test' })

test('a withheld FULL refund is not released while a dispatched shipment is waiting for the daily batch', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const w = world({
    journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' })],
    shipments: [{ id: 'sh-1', orderId: 'order-1', allocatedReliefSyncLogId: null, awaitingBatch: true }],
  })
  const { client, orderUpdates } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.deepEqual(result.released, [])
  assert.deepEqual(result.failed, [])
  assert.match(result.stillWithheld[0]?.reason ?? '', /waiting for the daily batch/)
  assert.equal(reversalCalls.length, 0)
  assert.equal(orderUpdates.length, 0)
  assert.equal(w.refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
})

test('a withheld FULL refund is released once every journal of the order is confirmed: the whole open debit is reversed, the asserted note and the A2 stamp are cleared', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const w = world({ journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' })] })
  const { client, orderUpdates, activity } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.deepEqual(result.released, [{ refundId: 'refund-1', orderId: 'order-1', outcome: 'reversed' }])
  assert.equal(reversalCalls.length, 1)
  assert.deepEqual(reversalCalls[0].orphaned, [], 'the whole-open-debit mode, not a unit trim')
  assert.equal(w.refunds[0].allocationBasisUnresolved, null)
  assert.equal((orderUpdates[0] as { data: Record<string, unknown> }).data.inventoryAllocatedDate, null)
  assert.equal(activity[0].action, 'refund_allocation_reversal_released_after_ledger_check')
})

test('A2 confirmed but an asserted £30 trim reversal on the order (found through the A2 row clause and the order clause): withheld, nothing queued, released once confirmed', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const trim = ownJournal({ id: 'trim-1', type: 'ALLOCATION_REVERSAL', settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'TYPED-TRIM' })
  const w = world({ journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' }), trim] })
  const { client, orderUpdates } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.match(result.stillWithheld[0].reason, /ALLOCATION_REVERSAL trim-1: ASSERTED_POSTED/)
  assert.match(result.stillWithheld[0].reason, /raised automatically/)
  assert.doesNotMatch(result.stillWithheld[0].reason, /confirm again/i)
  assert.equal(reversalCalls.length, 0)
  assert.equal(w.refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
  assert.equal(orderUpdates.length, 0)
  trim.settlementBasis = 'OPERATOR_CONFIRMED'
  assert.equal((await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))).released.length, 1)
})

test('an asserted A2 pass that is NOT the latest, found only through allocationBatchPasses, also holds the refund', async () => {
  reversalCalls.length = 0
  const earlier = ownJournal({ id: 'a2-0', referenceType: 'DailyBatch', referenceId: 'A2-0', settlementBasis: 'OPERATOR_ASSERTION' })
  const w = world({
    journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' }), earlier],
    orders: [{ id: 'order-1', allocationBatchSyncLogId: 'a2-1', allocationBatchPasses: [{ amount: 5, syncLogId: 'a2-0', connector: 'xero', accountCode: '1400', batchRef: 'A2-0', at: '2026-12-01T00:00:00Z' }, { amount: 15, syncLogId: 'a2-1', connector: 'xero', accountCode: '1400', batchRef: 'A2-1', at: '2026-12-02T00:00:00Z' }] }],
  })
  const { client } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.match(result.stillWithheld[0].reason, /a2-0/)
  assert.equal(reversalCalls.length, 0)
})

test('an asserted Group B shipment-relief row linked through Shipment.allocatedReliefSyncLogId keeps the refund withheld, and releases it once confirmed', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const groupB = ownJournal({ id: 'gb-1', type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', referenceId: 'GB-1', settlementBasis: 'OPERATOR_ASSERTION' })
  const w = world({ journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' }), groupB], shipments: [{ id: 'sh-1', orderId: 'order-1', allocatedReliefSyncLogId: 'gb-1' }] })
  const { client } = releaseWorld(w)
  const held = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(held.released.length, 0)
  assert.match(held.stillWithheld[0].reason, /DAILY_BATCH_GROUP_B gb-1: ASSERTED_POSTED/)
  assert.equal(reversalCalls.length, 0, 'no credit is raised against relief nobody checked')
  // The confirmed row maps back to the order through the shipment, so the confirmation itself triggers the check.
  assert.deepEqual(await orderIdsOfConfirmedJournal(client, { id: 'gb-1', referenceType: 'DailyBatch', referenceId: 'GB-1' }), ['order-1'])
  groupB.settlementBasis = 'OPERATOR_CONFIRMED'
  assert.equal((await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))).released.length, 1)
})

test('PENDING reversal first, then posted: the scheduled re-check releases the refund with nobody confirming again', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const queued = ownJournal({ id: 'cogs-1', type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-1', status: 'PENDING', externalTransactionId: null, settlementBasis: null })
  const w = world({ journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' }), queued] })
  const { client } = releaseWorld(w)
  const first = await sweepWithheldFullRefunds(client)
  assert.deepEqual(first, { orders: 1, released: 0, stillWithheld: 1, failed: [] })
  assert.equal(reversalCalls.length, 0)
  Object.assign(queued, { status: 'SYNCED', externalTransactionId: 'XERO-J1' }) // the queue drained: a connector-confirmed posting
  const second = await sweepWithheldFullRefunds(client)
  assert.deepEqual(second, { orders: 1, released: 1, stillWithheld: 0, failed: [] })
  assert.equal(w.refunds[0].allocationBasisUnresolved, null)
  const third = await sweepWithheldFullRefunds(client)
  assert.deepEqual(third, { orders: 0, released: 0, stillWithheld: 0, failed: [] }, 'idempotent: nothing left to find')
  assert.equal(reversalCalls.length, 1)
})

test('an A2 batch covering more than 50 orders maps to every one of them, and the re-check releases them all', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const count = 130
  const ids = Array.from({ length: count }, (_, i) => `order-${String(i).padStart(3, '0')}`)
  const w: ReleaseWorld = {
    refunds: ids.map((orderId) => full({ id: `refund-${orderId}`, orderId })),
    journals: ids.map((orderId) => ownJournal({ id: `own-${orderId}`, referenceId: orderId })),
    orders: ids.map((id) => ({ id, allocationBatchSyncLogId: 'a2-big', allocationBatchPasses: null })),
    shipments: [],
  }
  w.journals.push(ownJournal({ id: 'a2-big', referenceType: 'DailyBatch', referenceId: 'A2-BIG' }))
  const { client } = releaseWorld(w)
  const mapped = await orderIdsOfConfirmedJournal(client, { id: 'a2-big', referenceType: 'DailyBatch', referenceId: 'A2-BIG' })
  assert.equal(mapped.length, count)
  const swept = await sweepWithheldFullRefunds(client)
  assert.equal(swept.orders, count)
  assert.equal(swept.released, count)
  assert.equal(reversalCalls.length, count)
})

test('confirming a journal on order X never releases order Y; a partial refund and a refund withheld for another reason are left alone, and only asserted notes are cleared', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const w = world({
    refunds: [
      full({ id: 'refund-x', orderId: 'order-x' }),
      full({ id: 'refund-x2', orderId: 'order-x', allocationBasisUnresolved: 'cross-connector relief could not be read' }),
      full({ id: 'refund-y', orderId: 'order-y' }),
      full({ id: 'refund-p', orderId: 'order-p', order: { refundStatus: 'PARTIAL' } }),
    ],
    journals: [ownJournal({ id: 'jx', referenceId: 'order-x' }), ownJournal({ id: 'jy', referenceId: 'order-y' })],
    orders: [],
  })
  const { client } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-x', 'order-p']))
  assert.deepEqual(result.released.map((r) => r.orderId), ['order-x'])
  assert.equal(reversalCalls.length, 1)
  assert.notEqual(w.refunds[2].allocationBasisUnresolved, null, 'order Y is untouched')
  assert.notEqual(w.refunds[3].allocationBasisUnresolved, null, 'a partial refund is not released here')
  assert.equal(w.refunds[0].allocationBasisUnresolved, null)
  assert.notEqual(w.refunds[1].allocationBasisUnresolved, null, 'a note withheld for another reason keeps its own remedy')
  assert.equal((await releaseWithheldFullRefundAllocationReversals(client, options([]))).released.length, 0)
})

test('no release while the reversal is still refused; the re-check releases it once it can run', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'not_reversed'
  const w = world({ journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' })] })
  const { client, orderUpdates } = releaseWorld(w)
  const first = await sweepWithheldFullRefunds(client)
  assert.equal(first.released, 0)
  assert.equal(w.refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
  assert.equal(orderUpdates.length, 0)
  reversalAnswer = 'reversed'
  assert.equal((await sweepWithheldFullRefunds(client)).released, 1)
})

test('one order whose release throws is isolated: the others still release, and the failure is reported with its order id', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  reversalThrowsFor = 'order-bad'
  try {
    const w = world({
      refunds: [full({ id: 'refund-bad', orderId: 'order-bad' }), full({ id: 'refund-ok', orderId: 'order-ok' })],
      journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' })],
      orders: [{ id: 'order-bad', allocationBatchSyncLogId: null, allocationBatchPasses: null }, { id: 'order-ok', allocationBatchSyncLogId: 'a2-1', allocationBatchPasses: null }],
    })
    const { client } = releaseWorld(w)
    const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-bad', 'order-ok']))
    assert.deepEqual(result.released.map((r) => r.orderId), ['order-ok'])
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].orderId, 'order-bad')
    assert.match(result.failed[0].error, /lock timeout on order-bad/)
  } finally {
    reversalThrowsFor = null
  }
})

test('a CANCELLED Group B relief journal the shipment names holds no work slot and still keeps the refund withheld', async () => {
  reversalCalls.length = 0
  reversalAnswer = 'reversed'
  const w = world({
    journals: [ownJournal({ id: 'a2-1', referenceType: 'DailyBatch', referenceId: 'A2-1' }), journal({ id: 'gb-1', type: 'DAILY_BATCH_GROUP_B', status: 'CANCELLED', externalTransactionId: null, settlementBasis: null, referenceType: 'DailyBatch', referenceId: 'GB-1' })],
    shipments: [{ id: 'ship-1', orderId: 'order-1', allocatedReliefSyncLogId: 'gb-1', allocatedReliefAmount: 40 }],
  })
  const { client } = releaseWorld(w)
  const result = await releaseWithheldFullRefundAllocationReversals(client, options(['order-1']))
  assert.equal(result.released.length, 0)
  assert.match(result.stillWithheld[0].reason, /DAILY_BATCH_GROUP_B gb-1/)
  assert.equal(reversalCalls.length, 0)
  assert.equal(w.refunds[0].allocationBasisUnresolved, ASSERTED_NOTE)
})
