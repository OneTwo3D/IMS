import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { DEFAULT_GL_SWEEP_LIMIT } from './account-gl-reconciliation'
import { parseAllocationDebitPasses } from './allocation-debit-passes'
import { journalNetMovement } from './journal-account-nets'
import { LEDGER_STANDING_SELECT, isShadowedObligation, ledgerStanding } from './ledger-standing'
import { Prisma } from '@/app/generated/prisma/client'
import { findDurableShadowRecords } from '@/lib/domain/outbound-shadow/durable-evidence'
import { classifyOpeningRecord, openingJournalExpectation, type OpeningRecordState } from './allocated-opening-journal'

/**
 * Allocated Inventory LEVEL reconciliation: what the ledger balance of the account should be, built from IMS's own records, from a £0 opening.
 *
 * OWNER RULING (2026-12-12): the Xero Allocated Inventory account was opened at £0 and ONLY IMS posts to it. The expected level therefore starts
 * from nothing and is made of exactly three things:
 *
 *   1. the A2 debits still open on orders with units not yet shipped (a pinned-cost debit nothing has relieved yet);
 *   2. the LIFETIME pin-vs-dispatch spread on fully shipped orders (A2 debits at the pinned layer cost, Group B relieves at the cost at
 *      dispatch, so a shipped order can legitimately leave a small positive or negative remainder: by design, not a window of 120 days);
 *   3. the hand postings an operator recorded after following IMS's own advice ("post CR Allocated / DR Inventory by hand").
 *   4. the OPENING JOURNAL posted at the Xero switch (allocated-opening-journal.ts): the debit for the open orders whose Group A2 debit was only a
 *      shadow in the P1 period and so never reached the ledger. Their A2 passes are not counted (the journals were shadows); the opening journal
 *      is, once it is visible in the balance, so the Group B reliefs that follow match a debit. After the switch, shadow debits that no opening
 *      journal covers are reported as a MISSING OPENING JOURNAL (`openingJournalMissing`), never silently left to show as a negative balance.
 *
 * Anything else in the ledger (a posting by Xeroom, Qoblex or a person that was not recorded here) is DRIFT, and it shows up as a difference.
 *
 * WHAT THE LEVEL IS COMPARED WITH. The balance the ledger reported for the balance date D, read at `fetchedAt`. It holds only what was dated on
 * or before D and had posted before it was read, so the expected level counts a journal only when it was visible in that balance:
 *
 *   - an A2 debit or Group B relief is counted per PASS / per SHIPMENT, by the journal its own record names (a pass or shipment that names no
 *     journal raised nothing and counts nothing); a journal that is not a confirmed posting visible in the balance (queued, failed, shadowed
 *     for another system, dated after D, posted after the read) is left out. A journal row the retention job has since deleted is NOT read as
 *     posted (only shadowed or never-posted rows are deleted): it is left out and counted. A journal an operator asserted as posted is not
 *     a ledger fact: the night is withheld by name.
 *   - order reversals and refund reliefs are read from their OWN journals (the order's running total counts every attempt, a refund's figure is
 *     what its journal will raise), counted only when visible in the balance; a refund whose journal row has expired is read at its recorded
 *     relief unless a retry is owed or a durable shadow record of the inventory-journal operation names it.
 *
 * Nothing here posts anything and nothing here is a window: a night that cannot be compared (a journal posted at the moment the balance was
 * read) is withheld by name, and the next night compares the whole lifetime again, so no date is ever skipped.
 */

/** The tolerance for treating a difference as rounding: the existing £1 sweep limit. */
export const ALLOCATED_LEVEL_TOLERANCE = DEFAULT_GL_SWEEP_LIMIT
const POSTING_GRACE_MS = 10 * 60_000
const REFUND_REVERSAL_TYPES = ['ALLOCATION_REVERSAL', 'COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'] as const

const round2 = (n: number) => Math.round(n * 100) / 100
const ymd = (date: Date) => date.toISOString().slice(0, 10)

export type AllocatedLevelWithheldReason = 'journal_posting_at_balance_time' | 'journals_not_readable' | 'journal_asserted_by_operator'

export type AllocatedLevelJournal = { id: string; type: string; referenceId: string; date: string | null; amount: number | null; standing: string }

export type AllocatedLevelBreakdown = {
  /** £ still open on orders with ordered units not yet shipped (A2 debit less every dispatch relief visible in the balance). */
  openOnUnshippedOrders: number
  unshippedOrderCount: number
  /** £ net left on fully shipped orders: the lifetime pin-vs-dispatch spread (negative when dispatch relieved more than A2 debited). */
  shippedSpread: number
  shippedSpreadOrderCount: number
  /** £ credited to the account by order reversals and refund reliefs that are in the balance (subtracted from the level). */
  reversalCredits: number
  /** £ of such credits whose journal is queued or posted after the read (informational: NOT subtracted, the ledger does not hold it yet). */
  creditsNotYetInLedger: number
  creditsNotYetInLedgerCount: number
  /** Refunds whose journal row is gone (retention) and that owe nothing and have no shadow record: their recorded relief is read as posted. */
  refundsAssumedPosted: number
  /** Which refunds (up to 50) were read at their recorded relief, so an operator can check them. */
  refundsAssumedPostedIds: string[]
  /** Net of the operator-recorded hand postings visible in the balance. */
  handPostings: number
  handPostingCount: number
  /** Debit and relief journals the order records name that were not (yet) visible in the balance, left out of the level. */
  journalsLeftOut: number
  /** Of those, journal rows that no longer exist (only a never-posted or shadowed row is ever deleted) and of those, the ones a durable shadow record names. */
  journalRowsMissing: number
  journalRowsMissingShadowed: number
  /** £ of opening journal(s) (the debit for the shadow-period allocations at the Xero switch) visible in the balance: ADDED to the level. */
  openingJournal: number
  openingJournalOrderCount: number
  /** £ of opening journal(s) recorded but not (yet) visible in the balance (queued, failed, or dated after it): informational, not added. */
  openingJournalNotYetInLedger: number
  /** After the switch: open shadow A2 debits no opening journal covers (null when none). The Group B reliefs on these orders will credit an account holding no matching debit. */
  openingJournalMissing: { orderCount: number; amount: number; recorded: boolean; /** Where the recorded opening journal stands, when one is recorded (it counts as covering only once posted). */ recordState?: OpeningRecordState; /** The journal has posted and covers these orders, but is not in the balance being checked: nothing to apply, a newer balance will hold it. */ awaitingNewerBalance?: true } | null
}

export type AllocatedLevelInputs = {
  balanceDate: string
  fetchedAt: Date
  connector: string
  accountCode: string
}

export type AllocatedLevelResult =
  | { kind: 'compared'; expected: number; breakdown: AllocatedLevelBreakdown; uncertainJournals: AllocatedLevelJournal[] }
  | { kind: 'withheld'; reason: AllocatedLevelWithheldReason; detail: string }

/** Whether a journal row's effect is in a ledger balance for `balanceDate` read at `fetchedAt`. */
export type VisibilityRow = {
  status: string
  syncedAt: Date | null
  payload: unknown
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
}

function payloadDate(payload: unknown): string | null {
  const date = (payload as { date?: unknown } | null)?.date
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null
}

type PostingStamps = { createdAt?: Date; remoteAttemptedAt?: Date | null; createDispatchedAt?: Date | null }

/** The journal is a confirmed posting, dated on or before the balance date and posted before the balance was read. Shadowed (held for another system) journals are never IMS postings. */
export function journalVisibleInBalance(row: VisibilityRow & PostingStamps, input: { balanceDate: string; fetchedAt: Date }): boolean {
  if (isShadowedObligation(row as never)) return false
  if (ledgerStanding(row as never) !== 'CONFIRMED_POSTED') return false
  // A confirmed row with no writeback instant is placed by its attempt stamp, else its creation.
  const instant = row.syncedAt ?? row.remoteAttemptedAt ?? row.createDispatchedAt ?? row.createdAt ?? null
  if (!instant || instant.getTime() > input.fetchedAt.getTime()) return false
  const date = payloadDate(row.payload)
  return date === null || date <= input.balanceDate
}

/**
 * A confirmed posting whose instant lies within ten minutes of the balance being read (or between its attempt and its writeback) may or may not be in
 * it. One dated after the balance date is in no case in that balance, so it is not ambiguous. A row with no writeback instant is placed by its stamps.
 */
export function journalPostingAmbiguous(row: VisibilityRow & PostingStamps, fetchedAt: Date, balanceDate?: string): boolean {
  if (isShadowedObligation(row as never) || ledgerStanding(row as never) !== 'CONFIRMED_POSTED') return false
  const date = payloadDate(row.payload)
  if (balanceDate && date !== null && date > balanceDate) return false
  const attemptStamp = row.remoteAttemptedAt ?? row.createDispatchedAt
  const end = row.syncedAt ?? attemptStamp ?? row.createdAt
  if (!end) return false
  const from = (attemptStamp ?? row.createdAt ?? end).getTime()
  const tCur = fetchedAt.getTime()
  return from - POSTING_GRACE_MS <= tCur && tCur <= end.getTime() + POSTING_GRACE_MS
}

type OrderLevelRow = {
  allocationBatchAmount: unknown
  allocationBatchPasses: unknown
  allocationBatchSyncLogId: string | null
  lines: ReadonlyArray<{ qty: unknown }>
  shipments: ReadonlyArray<{ allocatedReliefAmount: unknown; allocatedReliefSyncLogId: string | null; lines: ReadonlyArray<{ qty: unknown }> }>
}

const num = (value: unknown) => Number(value ?? 0) || 0

/**
 * One order's open Allocated amount as IMS records it: the A2 debit passes less the Group B reliefs, counting a pass or a shipment's relief only
 * when `visible(journalId)` says its journal was in the balance. `leftOut` counts the journals that were named and not visible. Order reversals
 * and refund reliefs are NOT read here (`allocationReversalAmount` is a running total of every ATTEMPT, including ones proven never posted, and
 * a refund's figure is what its journal WILL raise): they are read from their own journals, see scanReversalCredits. Pure.
 */
export function orderRecordedOpen(row: OrderLevelRow, visible: (journalId: string) => boolean): { open: number; leftOut: number; unshipped: boolean } {
  let leftOut = 0
  let debit = toDecimal(0)
  const passes = parseAllocationDebitPasses(row.allocationBatchPasses)
  if (passes) {
    for (const pass of passes) {
      if (pass.syncLogId === null) continue // a pass that raised no journal debited nothing
      if (visible(pass.syncLogId)) debit = debit.add(pass.amount)
      else leftOut += 1
    }
  } else if (row.allocationBatchSyncLogId) {
    // Before the pass history existed: the single latest-pass journal stands for the recorded amount.
    if (visible(row.allocationBatchSyncLogId)) debit = debit.add(num(row.allocationBatchAmount))
    else leftOut += 1
  }
  let open = debit
  for (const shipment of row.shipments) {
    if (Math.abs(num(shipment.allocatedReliefAmount)) <= 0.005) continue
    if (shipment.allocatedReliefSyncLogId === null) continue // the relief was recorded but no credit line was ever raised
    if (visible(shipment.allocatedReliefSyncLogId)) open = open.sub(num(shipment.allocatedReliefAmount))
    else leftOut += 1
  }
  const ordered = row.lines.reduce((sum, l) => sum + num(l.qty), 0)
  const shippedQty = row.shipments.reduce((sum, s) => sum + s.lines.reduce((n, l) => n + num(l.qty), 0), 0)
  return { open: open.toNumber(), leftOut, unshipped: ordered - shippedQty > 0.0001 }
}

type OrderScan = Pick<AllocatedLevelBreakdown, 'openOnUnshippedOrders' | 'unshippedOrderCount' | 'shippedSpread' | 'shippedSpreadOrderCount' | 'journalsLeftOut' | 'journalRowsMissing' | 'journalRowsMissingShadowed'> & { ambiguous: number; asserted: number }

/** Every order that ever carried an A2 debit, paged by id (no date window: the spread is lifetime). */
export async function scanOrderLevel(input: { balanceDate: string; fetchedAt: Date; connector?: string; batchSize?: number; client?: typeof db }): Promise<OrderScan> {
  const client = input.client ?? db
  const batchSize = input.batchSize ?? 500
  let unshippedTotal = toDecimal(0)
  let spreadTotal = toDecimal(0)
  let unshippedCount = 0
  let spreadCount = 0
  let leftOut = 0
  let missing = 0
  let missingShadowed = 0
  let ambiguous = 0
  let asserted = 0
  let cursor: string | undefined
  for (;;) {
    const rows = await client.salesOrder.findMany({
      where: { allocationBatchAmount: { not: null } },
      select: {
        id: true, allocationBatchAmount: true, allocationBatchPasses: true, allocationBatchSyncLogId: true,
        lines: { select: { qty: true } },
        // Journaled or shipped, as allocation-service counts them (recordedAllocatedRelief): Group B stamps a relief on a journaled shipment.
        shipments: { where: { OR: [{ status: 'SHIPPED' }, { shipmentJournalDate: { not: null } }] }, select: { allocatedReliefAmount: true, allocatedReliefSyncLogId: true, lines: { select: { qty: true } } } },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (rows.length === 0) break
    cursor = rows[rows.length - 1]!.id

    const ids = new Set<string>()
    for (const row of rows) {
      for (const pass of parseAllocationDebitPasses(row.allocationBatchPasses) ?? []) if (pass.syncLogId) ids.add(pass.syncLogId)
      if (row.allocationBatchSyncLogId) ids.add(row.allocationBatchSyncLogId)
      for (const shipment of row.shipments) if (shipment.allocatedReliefSyncLogId) ids.add(shipment.allocatedReliefSyncLogId)
    }
    const present = new Map<string, boolean>()
    if (ids.size > 0) {
      const logs = await client.accountingSyncLog.findMany({
        where: { id: { in: [...ids] } },
        select: { ...LEDGER_STANDING_SELECT, id: true, syncedAt: true, payload: true, createdAt: true, remoteAttemptedAt: true, createDispatchedAt: true },
      })
      for (const log of logs) {
        present.set(log.id, journalVisibleInBalance(log as never, input))
        if (ledgerStanding(log as never) === 'ASSERTED_POSTED') asserted += 1
        if (journalPostingAmbiguous(log as never, input.fetchedAt, input.balanceDate)) ambiguous += 1
      }
    }
    // A journal row that is GONE is not read as posted: retention deletes only terminal rows that carry no claim on the ledger (a shadowed or
    // proven-never-posted CANCELLED row), while a confirmed posting keyed to an order, shipment or batch is kept. Not in the balance, counted, and
    // the ones a durable shadow record names are counted apart.
    const gone = [...ids].filter((id) => !present.has(id))
    const shadowedGone = await shadowedSyncLogIds(client, gone)
    for (const id of gone) {
      present.set(id, false)
      missing += 1
      if (shadowedGone.has(id)) missingShadowed += 1
    }
    const visible = (id: string) => present.get(id) ?? false

    for (const row of rows) {
      const result = orderRecordedOpen(row as never, visible)
      leftOut += result.leftOut
      if (result.unshipped) { unshippedTotal = unshippedTotal.add(result.open); unshippedCount += 1 }
      else { spreadTotal = spreadTotal.add(result.open); spreadCount += 1 }
    }
    if (rows.length < batchSize) break
  }
  return {
    openOnUnshippedOrders: round2(unshippedTotal.toNumber()),
    unshippedOrderCount: unshippedCount,
    shippedSpread: round2(spreadTotal.toNumber()),
    shippedSpreadOrderCount: spreadCount,
    journalsLeftOut: leftOut,
    journalRowsMissing: missing,
    journalRowsMissingShadowed: missingShadowed,
    ambiguous,
    asserted,
  }
}

/** Which of these sync rows (already gone) a durable shadow record names, in one query per chunk. */
async function shadowedSyncLogIds(client: typeof db, ids: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const rows = await (client as never as { $queryRaw<T>(q: Prisma.Sql): Promise<T> }).$queryRaw<Array<{ accounting_sync_log_id: string }>>(Prisma.sql`SELECT accounting_sync_log_id FROM outbound_shadow_writes WHERE accounting_sync_log_id IN (${Prisma.join(chunk)})`)
    for (const row of rows) found.add(row.accounting_sync_log_id)
  }
  return found
}

type ReversalRow = VisibilityRow & { id: string; createdAt: Date; remoteAttemptedAt: Date | null; createDispatchedAt: Date | null; type: string; referenceType?: string; referenceId: string; payloadAccountNets: unknown }

export type ReversalCredits = {
  /** £ credited to the account by reversal journals that are in the balance (positive). */
  credit: number
  /** £ credited by journals that are queued or posted after the read: informational, not subtracted. */
  pendingCredit: number
  pendingCount: number
  ambiguous: number
  unreadable: number
  asserted: number
  refundsAssumedPosted: number
  assumedRefundIds: string[]
  uncertain: AllocatedLevelJournal[]
}

/**
 * The credits the order reversals and the refund reliefs raised against the account, read from THEIR OWN JOURNALS and counted only when visible
 * in the balance (a shadowed or proven-never-posted row never counts, a queued or late one is informational). The order-level reversal figure is a
 * running total of every attempt and a refund's relief figure is what its journal will raise, so neither is a fact about the ledger.
 * An order reversal journal is kept for good (it is keyed to the order). A refund's journal expires with retention; a refund with NO journal row
 * left, no retry owed and no durable shadow record is read at its recorded relief (the durable figure), and counted as assumed. Pure over the rows.
 */
export function reversalCreditsFromJournals(input: {
  orderRows: readonly ReversalRow[]
  refunds: ReadonlyArray<{ id: string; allocatedReliefAmount: unknown; accountingRetryRequired: boolean }>
  refundRows: readonly ReversalRow[]
  shadowedRefundIds: ReadonlySet<string>
  balanceDate: string
  fetchedAt: Date
  accountCode: string
}): ReversalCredits {
  let credit = toDecimal(0)
  let pending = toDecimal(0)
  let pendingCount = 0
  let ambiguous = 0
  let unreadable = 0
  let assumed = 0
  let asserted = 0
  const assumedRefundIds: string[] = []
  const uncertain: AllocatedLevelJournal[] = []
  const visibleArgs = { balanceDate: input.balanceDate, fetchedAt: input.fetchedAt }
  const read = (row: ReversalRow): void => {
    const standing = ledgerStanding(row as never)
    if (isShadowedObligation(row as never) || standing === 'PROVEN_NOT_POSTED') return // dead: never in the ledger
    if (standing === 'ASSERTED_POSTED') { asserted += 1; return } // a person's say-so, not a ledger fact
    const net = journalNetMovement(row as never, input.accountCode, 'debit')
    if (net === null) { unreadable += 1; return }
    if (net === 0) return
    if (journalPostingAmbiguous(row, input.fetchedAt, input.balanceDate)) { ambiguous += 1; return }
    if (journalVisibleInBalance(row, visibleArgs)) { credit = credit.sub(net); return }
    pending = pending.sub(net)
    pendingCount += 1
    if (standing !== 'LIVE_WORK' && standing !== 'CONFIRMED_POSTED') {
      uncertain.push({ id: row.id, type: row.type, referenceId: row.referenceId, date: payloadDate(row.payload), amount: net, standing })
    }
  }
  for (const row of input.orderRows) read(row)
  const byRefund = new Map<string, ReversalRow[]>()
  for (const row of input.refundRows) byRefund.set(row.referenceId, [...(byRefund.get(row.referenceId) ?? []), row])
  for (const refund of input.refunds) {
    const rows = byRefund.get(refund.id)
    if (rows && rows.length > 0) { for (const row of rows) read(row); continue }
    // No journal row left (retention). Still owing its accounting, or a shadow record names it: not in the ledger. Otherwise the recorded relief.
    if (refund.accountingRetryRequired || input.shadowedRefundIds.has(refund.id)) continue
    credit = credit.add(Math.abs(num(refund.allocatedReliefAmount)))
    assumed += 1
    assumedRefundIds.push(refund.id)
  }
  return { credit: round2(credit.toNumber()), pendingCredit: round2(pending.toNumber()), pendingCount, ambiguous, unreadable, asserted, refundsAssumedPosted: assumed, assumedRefundIds, uncertain }
}

const CHUNK = 500
async function scanReversalCredits(input: { client: typeof db; connector: string; accountCode: string; balanceDate: string; fetchedAt: Date }): Promise<ReversalCredits> {
  const { client } = input
  const select = { ...LEDGER_STANDING_SELECT, id: true, createdAt: true, type: true, syncedAt: true, remoteAttemptedAt: true, createDispatchedAt: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true }
  const orderRows = await client.accountingSyncLog.findMany({ where: { connector: input.connector, type: 'ALLOCATION_REVERSAL' as never, referenceType: 'SalesOrder' }, select }) as unknown as ReversalRow[]
  const refunds = await client.salesOrderRefund.findMany({ where: { allocatedReliefAmount: { not: null } }, select: { id: true, allocatedReliefAmount: true, accountingRetryRequired: true } })
    .then((rows) => rows.filter((r) => Math.abs(num(r.allocatedReliefAmount)) > 0.005))
  const refundRows: ReversalRow[] = []
  for (let i = 0; i < refunds.length; i += CHUNK) {
    const chunk = refunds.slice(i, i + CHUNK).map((r) => r.id)
    refundRows.push(...(await client.accountingSyncLog.findMany({ where: { connector: input.connector, type: { in: [...REFUND_REVERSAL_TYPES] as never }, referenceType: 'SalesOrderRefund', referenceId: { in: chunk } }, select }) as unknown as ReversalRow[]))
  }
  const withRows = new Set(refundRows.map((r) => r.referenceId))
  const missing = refunds.filter((r) => !withRows.has(r.id) && !r.accountingRetryRequired).map((r) => r.id)
  const shadowedRefundIds = new Set<string>()
  for (let i = 0; i < missing.length; i += CHUNK) {
    const found = await findDurableShadowRecords(client as never, input.connector, [{ subjectType: 'SalesOrderRefund', exactIds: missing.slice(i, i + CHUNK), operations: ['inventory.journals'] }], { onePerSubject: true })
    for (const record of found) shadowedRefundIds.add(record.subjectId)
  }
  return reversalCreditsFromJournals({ orderRows, refunds, refundRows, shadowedRefundIds, balanceDate: input.balanceDate, fetchedAt: input.fetchedAt, accountCode: input.accountCode })
}

type OpeningScan = { visible: number; visibleOrderCount: number; notYetInLedger: number; ambiguous: number; asserted: number; missing: AllocatedLevelBreakdown['openingJournalMissing'] }

/** The one recorded opening journal's state (a connector and account hold at most one): posted wins, else the first record's. */
function openingRecordStateOf(records: ReadonlyArray<{ syncLogId: string | null }>, byId: ReadonlyMap<string, unknown>): OpeningRecordState {
  const states = records.map((record) => classifyOpeningRecord(record.syncLogId ? (byId.get(record.syncLogId) as never) : undefined))
  return states.includes('posted') ? 'posted' : states[0]!
}

/**
 * The opening journal(s) of the account, counted when visible in the balance like any other journal, and (after the switch) the shadow debits no opening
 * journal covers. A journal row that is gone is not read as posted. The "missing" half plans the uncovered orders (a read of the same orders the level
 * already scans) and only matters once the producer hold is lifted for the balance date: while it is in force Group B credits nothing.
 */
async function scanOpeningJournals(input: { client: typeof db; connector: string; accountCode: string; balanceDate: string; fetchedAt: Date }): Promise<OpeningScan> {
  const { client } = input
  const records = await client.allocatedOpeningJournal.findMany({
    where: { connector: input.connector, accountCode: input.accountCode },
    select: { amountBase: true, orderCount: true, syncLogId: true },
  })
  let visible = toDecimal(0)
  let visibleOrders = 0
  let notYet = toDecimal(0)
  let ambiguous = 0
  let asserted = 0
  const ids = records.map((record) => record.syncLogId).filter((id): id is string => id !== null)
  const logs = ids.length === 0 ? [] : await client.accountingSyncLog.findMany({
    where: { id: { in: ids } },
    select: { ...LEDGER_STANDING_SELECT, id: true, syncedAt: true, payload: true, createdAt: true, remoteAttemptedAt: true, createDispatchedAt: true },
  })
  const byId = new Map(logs.map((log) => [log.id, log]))
  for (const record of records) {
    const log = record.syncLogId ? byId.get(record.syncLogId) : undefined
    if (log && ledgerStanding(log as never) === 'ASSERTED_POSTED') asserted += 1
    if (log && journalPostingAmbiguous(log as never, input.fetchedAt, input.balanceDate)) ambiguous += 1
    if (log && journalVisibleInBalance(log as never, input)) { visible = visible.add(num(record.amountBase)); visibleOrders += record.orderCount }
    else notYet = notYet.add(num(record.amountBase))
  }
  const { allocationJournalSwitchOn, planAllocatedOpening } = await import('./allocated-opening-journal-store')
  const expectation = openingJournalExpectation({
    switchOn: allocationJournalSwitchOn(input.balanceDate),
    plan: await planAllocatedOpening(client as never, undefined, { balanceDate: input.balanceDate, fetchedAt: input.fetchedAt }),
    recorded: records.length > 0,
    ...(records.length > 0 ? { recordState: openingRecordStateOf(records, byId) } : {}),
  })
  // Missing from THIS balance is not the same as missing: a confirmed journal posted after the balance was read (or dated after its date) may cover every one of these orders.
  const confirmedOutsideBalance = logs.some((log) => ledgerStanding(log as never) === 'CONFIRMED_POSTED' && !journalVisibleInBalance(log as never, input))
  const awaitingNewerBalance = expectation.kind === 'missing' && confirmedOutsideBalance
    && openingJournalExpectation({ switchOn: true, plan: await planAllocatedOpening(client as never), recorded: true }).kind === 'none'
  return {
    visible: round2(visible.toNumber()), visibleOrderCount: visibleOrders, notYetInLedger: round2(notYet.toNumber()), ambiguous, asserted,
    missing: expectation.kind === 'missing' ? { orderCount: expectation.orderCount, amount: expectation.amount, recorded: expectation.recorded, ...(expectation.recordState ? { recordState: expectation.recordState } : {}), ...(awaitingNewerBalance ? { awaitingNewerBalance: true as const } : {}) } : null,
  }
}

/** Signed hand postings (debit positive) that were dated on or before the balance date and posted before it was read. */
export function handPostingsInBalance(rows: ReadonlyArray<{ amount: unknown; postingDate: Date; postedAt: Date }>, input: { balanceDate: string; fetchedAt: Date }): { net: number; count: number } {
  let net = toDecimal(0)
  let count = 0
  for (const row of rows) {
    if (ymd(row.postingDate) > input.balanceDate) continue
    if (row.postedAt.getTime() > input.fetchedAt.getTime()) continue
    net = net.add(num(row.amount))
    count += 1
  }
  return { net: round2(net.toNumber()), count }
}

/** The expected level, from its parts. Pure. */
export function expectedAllocatedLevel(parts: Pick<AllocatedLevelBreakdown, 'openOnUnshippedOrders' | 'shippedSpread' | 'reversalCredits' | 'handPostings'> & { openingJournal?: number }): number {
  return round2(toDecimal(parts.openOnUnshippedOrders).add(parts.shippedSpread).sub(parts.reversalCredits).add(parts.handPostings).add(parts.openingJournal ?? 0).toNumber())
}

/** Read everything the level is made of and compose it. A night that cannot be placed is withheld by name (never guessed). */
export async function computeAllocatedLevel(input: AllocatedLevelInputs & { client?: typeof db; batchSize?: number }): Promise<AllocatedLevelResult> {
  const client = input.client ?? db
  const orders = await scanOrderLevel({ balanceDate: input.balanceDate, fetchedAt: input.fetchedAt, client, batchSize: input.batchSize })
  const reversals = await scanReversalCredits({ client, connector: input.connector, accountCode: input.accountCode, balanceDate: input.balanceDate, fetchedAt: input.fetchedAt })
  const opening = await scanOpeningJournals({ client, connector: input.connector, accountCode: input.accountCode, balanceDate: input.balanceDate, fetchedAt: input.fetchedAt })
  const ambiguous = orders.ambiguous + reversals.ambiguous + opening.ambiguous
  if (ambiguous > 0) return { kind: 'withheld', reason: 'journal_posting_at_balance_time', detail: `${ambiguous} journal(s) that move the account may have posted either side of the balance being read (within ten minutes of it, or recovered after the attempt)` }
  const asserted = orders.asserted + reversals.asserted + opening.asserted
  if (asserted > 0) return { kind: 'withheld', reason: 'journal_asserted_by_operator', detail: `${asserted} journal(s) were settled as posted by an operator typing in a document id: that is a claim, not a ledger fact, so the level is not compared until it is checked in the ledger` }
  if (reversals.unreadable > 0) return { kind: 'withheld', reason: 'journals_not_readable', detail: `${reversals.unreadable} reversal journal(s) could not be read (compacted without a per-account summary)` }

  const hand = await client.allocatedHandPosting.findMany({ where: { connector: input.connector, accountCode: input.accountCode }, select: { amount: true, postingDate: true, postedAt: true } })
  const handIn = handPostingsInBalance(hand, input)
  const { ambiguous: _ambiguous, asserted: _asserted, ...orderParts } = orders
  void _ambiguous
  void _asserted
  const breakdown: AllocatedLevelBreakdown = {
    ...orderParts,
    reversalCredits: reversals.credit,
    creditsNotYetInLedger: reversals.pendingCredit,
    creditsNotYetInLedgerCount: reversals.pendingCount,
    refundsAssumedPosted: reversals.refundsAssumedPosted,
    refundsAssumedPostedIds: reversals.assumedRefundIds.slice(0, 50),
    handPostings: handIn.net,
    handPostingCount: handIn.count,
    openingJournal: opening.visible,
    openingJournalOrderCount: opening.visibleOrderCount,
    openingJournalNotYetInLedger: opening.notYetInLedger,
    openingJournalMissing: opening.missing,
  }
  return { kind: 'compared', expected: expectedAllocatedLevel(breakdown), breakdown, uncertainJournals: reversals.uncertain.slice(0, 50) }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The open item: carried forward until an operator acknowledges it
// ---------------------------------------------------------------------------------------------------------------------------------

export type LevelItemState = {
  id: string
  status: 'OPEN' | 'ACKNOWLEDGED'
  firstBalanceDate: string
  lastBalanceDate: string
  difference: number
  peakAbsDifference: number
  observationCount: number
  acknowledgedDifference: number | null
  settledAt: Date | null
  glBalance: number
  expectedBalance: number
  lastSeenAt: Date | null
  details: unknown
}

export type LevelObservationDecision =
  /** Nothing is open and the difference is within the tolerance. */
  | { kind: 'clean' }
  /** The difference stands exactly as an operator acknowledged it: quiet. */
  | { kind: 'acknowledged_baseline'; itemId: string; acknowledgedDifference: number }
  /** An item is open, or a difference beyond the tolerance has no acknowledgement covering it: critical, whatever a later night looks like. */
  | { kind: 'open'; itemId: string | null; firstBalanceDate: string; observationCount: number; peakAbsDifference: number; withinToleranceNow: boolean }

/**
 * What the gate reads, from the current comparison and the stored items. An OPEN item stays open even when the difference has returned to
 * within the tolerance (only an acknowledgement closes it); a fresh difference is covered only by an acknowledged item whose difference it still
 * equals. Pure.
 */
export function decideLevelObservation(input: { difference: number; balanceDate: string; tolerance: number; open: LevelItemState | null; acknowledged: LevelItemState | null }): LevelObservationDecision {
  const within = Math.abs(input.difference) <= input.tolerance
  if (input.open) {
    return { kind: 'open', itemId: input.open.id, firstBalanceDate: input.open.firstBalanceDate, observationCount: input.open.observationCount, peakAbsDifference: Math.max(input.open.peakAbsDifference, Math.abs(input.difference)), withinToleranceNow: within }
  }
  if (within) return { kind: 'clean' }
  const ack = input.acknowledged
  if (ack && ack.acknowledgedDifference !== null && Math.abs(input.difference - ack.acknowledgedDifference) <= input.tolerance) {
    return { kind: 'acknowledged_baseline', itemId: ack.id, acknowledgedDifference: ack.acknowledgedDifference }
  }
  return { kind: 'open', itemId: null, firstBalanceDate: input.balanceDate, observationCount: 0, peakAbsDifference: Math.abs(input.difference), withinToleranceNow: false }
}

type ItemRow = {
  glBalance: unknown; expectedBalance: unknown; lastSeenAt: Date | null; details: unknown
  id: string; status: string; firstBalanceDate: Date; lastBalanceDate: Date; difference: unknown; peakAbsDifference: unknown; observationCount: number
  acknowledgedDifference: unknown; settledAt: Date | null
}
const toItemState = (row: ItemRow): LevelItemState => ({
  id: row.id,
  status: row.status === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'OPEN',
  firstBalanceDate: ymd(row.firstBalanceDate),
  lastBalanceDate: ymd(row.lastBalanceDate),
  difference: num(row.difference),
  peakAbsDifference: num(row.peakAbsDifference),
  observationCount: row.observationCount,
  acknowledgedDifference: row.acknowledgedDifference === null || row.acknowledgedDifference === undefined ? null : num(row.acknowledgedDifference),
  settledAt: row.settledAt,
  glBalance: num(row.glBalance),
  expectedBalance: num(row.expectedBalance),
  lastSeenAt: row.lastSeenAt,
  details: row.details,
})

/** The open item and the live acknowledged baseline for an account (read only). */
export async function readLevelItems(input: { connector: string; accountCode: string; client?: typeof db }): Promise<{ open: LevelItemState | null; acknowledged: LevelItemState | null }> {
  const client = input.client ?? db
  const [open, acknowledged] = await Promise.all([
    client.allocatedLevelItem.findFirst({ where: { connector: input.connector, accountCode: input.accountCode, status: 'OPEN' } }),
    client.allocatedLevelItem.findFirst({ where: { connector: input.connector, accountCode: input.accountCode, status: 'ACKNOWLEDGED', settledAt: null }, orderBy: { acknowledgedAt: 'desc' } }),
  ])
  return { open: open ? toItemState(open as never) : null, acknowledged: acknowledged ? toItemState(acknowledged as never) : null }
}

export type NightDifference = { balanceDate: string; difference: number; change: number | null }

/**
 * Record one night's comparison (a WRITE: only the scheduled check calls it). Idempotent per balance date and never moves backwards in time.
 *  - an OPEN item is updated and stays OPEN (even when the difference is back within the tolerance);
 *  - a difference beyond the tolerance with no OPEN item opens one, unless an acknowledged item's difference still stands exactly;
 *  - a difference back within the tolerance settles the acknowledged baseline (so the same figure later is news again).
 */
export async function recordAllocatedLevelObservation(input: {
  connector: string
  accountCode: string
  balanceDate: string
  glBalance: number
  expected: number
  details: Record<string, unknown>
  now?: Date
  tolerance?: number
  client?: typeof db
}): Promise<LevelObservationDecision> {
  const client = input.client ?? db
  const tolerance = input.tolerance ?? ALLOCATED_LEVEL_TOLERANCE
  const now = input.now ?? new Date()
  const difference = round2(input.glBalance - input.expected)
  const { open, acknowledged } = await readLevelItems({ connector: input.connector, accountCode: input.accountCode, client })
  const decision = decideLevelObservation({ difference, balanceDate: input.balanceDate, tolerance, open, acknowledged })
  const balanceDate = new Date(`${input.balanceDate}T00:00:00.000Z`)

  if (decision.kind === 'clean') {
    // EVERY unsettled acknowledgement of the account, not only the latest: an older one would otherwise apply again later.
    await client.allocatedLevelItem.updateMany({ where: { connector: input.connector, accountCode: input.accountCode, status: 'ACKNOWLEDGED', settledAt: null }, data: { settledAt: now } })
    return decision
  }
  if (decision.kind === 'acknowledged_baseline') return decision

  if (open) {
    if (input.balanceDate < open.lastBalanceDate) return decision // an older balance never overwrites a newer one
    const nights = await mergeNights(client, open.id, { balanceDate: input.balanceDate, difference }, open.difference)
    // Guarded: an acknowledgement that landed since the read keeps its closed state (nothing is written over it).
    await client.allocatedLevelItem.updateMany({
      where: { id: open.id, status: 'OPEN' },
      data: {
        lastBalanceDate: balanceDate, lastSeenAt: now, glBalance: input.glBalance, expectedBalance: input.expected, difference,
        peakAbsDifference: Math.max(open.peakAbsDifference, Math.abs(difference)),
        observationCount: input.balanceDate === open.lastBalanceDate ? open.observationCount : open.observationCount + 1,
        details: { ...input.details, nights } as never,
      },
    })
    return decision
  }
  // A new item supersedes every earlier acknowledgement: what was accepted before no longer describes the account.
  await client.allocatedLevelItem.updateMany({ where: { connector: input.connector, accountCode: input.accountCode, status: 'ACKNOWLEDGED', settledAt: null }, data: { settledAt: now } })
  try {
    const created = await client.allocatedLevelItem.create({
      data: {
        connector: input.connector, accountCode: input.accountCode, status: 'OPEN', firstBalanceDate: balanceDate, lastBalanceDate: balanceDate,
        firstSeenAt: now, lastSeenAt: now, glBalance: input.glBalance, expectedBalance: input.expected, difference, peakAbsDifference: Math.abs(difference),
        details: { ...input.details, nights: [{ balanceDate: input.balanceDate, difference, change: null }] } as never,
      },
      select: { id: true },
    })
    return { ...decision, itemId: created.id, observationCount: 1 }
  } catch (error) {
    // The partial unique index: another run opened it first. That run's item is the open one; this night is recorded on it next time.
    if ((error as { code?: string } | null)?.code === 'P2002') return decision
    throw error
  }
}

async function mergeNights(client: typeof db, itemId: string, tonight: { balanceDate: string; difference: number }, previousDifference: number): Promise<NightDifference[]> {
  const row = await client.allocatedLevelItem.findUnique({ where: { id: itemId }, select: { details: true } })
  const prior = ((row?.details as { nights?: unknown } | null)?.nights ?? []) as NightDifference[]
  const nights = Array.isArray(prior) ? prior.filter((n) => n && n.balanceDate !== tonight.balanceDate) : []
  nights.push({ balanceDate: tonight.balanceDate, difference: tonight.difference, change: round2(tonight.difference - previousDifference) })
  return nights.slice(-30)
}

export type AcknowledgeLevelItemResult =
  | { ok: true; itemId: string; acknowledgedDifference: number }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_OPEN' | 'DIFFERENCE_CHANGED' | 'NOTE_REQUIRED'; error: string }

/**
 * An operator accepts the difference as it stands. `expectedDifference` is the figure they were shown: if the item has moved since, nothing is
 * acknowledged (they did not see the current figure). The item becomes ACKNOWLEDGED; the same standing difference is then quiet, and a different
 * one opens a new item.
 */
export async function acknowledgeAllocatedLevelItem(input: { itemId: string; expectedDifference: number; note: string; userId: string | null; now?: Date; client?: typeof db }): Promise<AcknowledgeLevelItemResult> {
  const client = input.client ?? db
  const note = input.note.trim()
  if (note.length < 5) return { ok: false, code: 'NOTE_REQUIRED', error: 'Say what the difference is and why it is accepted (at least a few words). Nothing was acknowledged.' }
  const item = await client.allocatedLevelItem.findUnique({ where: { id: input.itemId } })
  if (!item) return { ok: false, code: 'NOT_FOUND', error: 'No such Allocated Inventory difference.' }
  if (item.status !== 'OPEN') return { ok: false, code: 'NOT_OPEN', error: 'This difference was already acknowledged.' }
  const current = num(item.difference)
  if (Math.abs(current - input.expectedDifference) > 0.005) {
    return { ok: false, code: 'DIFFERENCE_CHANGED', error: `The difference is now ${current.toFixed(2)}, not the ${input.expectedDifference.toFixed(2)} you were shown. Review it and acknowledge again.` }
  }
  const now = input.now ?? new Date()
  const updated = await client.allocatedLevelItem.updateMany({
    where: { id: item.id, status: 'OPEN', difference: item.difference as never },
    data: { status: 'ACKNOWLEDGED', acknowledgedAt: now, acknowledgedByUserId: input.userId, acknowledgedNote: note, acknowledgedDifference: item.difference as never },
  })
  if (updated.count !== 1) return { ok: false, code: 'DIFFERENCE_CHANGED', error: 'The difference changed while you were acknowledging it. Review it and acknowledge again.' }
  return { ok: true, itemId: item.id, acknowledgedDifference: current }
}

/** Record a journal an operator posted by hand to the Allocated Inventory account. Signed: a debit to the account is positive, a credit negative. */
export async function recordAllocatedHandPosting(input: {
  connector: string
  accountCode: string
  amount: number
  postingDate: string
  postedAt: Date
  orderRef?: string | null
  note?: string | null
  userId: string | null
  client?: typeof db
}): Promise<{ id: string }> {
  const client = input.client ?? db
  return client.allocatedHandPosting.create({
    data: {
      connector: input.connector, accountCode: input.accountCode, amount: round2(input.amount), postingDate: new Date(`${input.postingDate}T00:00:00.000Z`), postedAt: input.postedAt,
      orderRef: input.orderRef?.trim() || null, note: input.note?.trim() || null, recordedByUserId: input.userId,
    },
    select: { id: true },
  })
}
