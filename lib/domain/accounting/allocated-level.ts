import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { DEFAULT_GL_SWEEP_LIMIT } from './account-gl-reconciliation'
import { parseAllocationDebitPasses } from './allocation-debit-passes'
import { journalNetMovement } from './journal-account-nets'
import { LEDGER_STANDING_SELECT, isShadowedObligation, ledgerStanding } from './ledger-standing'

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
 *
 * Anything else in the ledger (a posting by Xeroom, Qoblex or a person that was not recorded here) is DRIFT, and it shows up as a difference.
 *
 * WHAT THE LEVEL IS COMPARED WITH. The balance the ledger reported for the balance date D, read at `fetchedAt`. It holds only what was dated on
 * or before D and had posted before it was read, so the expected level counts a journal only when it was visible in that balance:
 *
 *   - an A2 debit or Group B relief is counted per PASS / per SHIPMENT, by the journal its own record names (a pass or shipment that names no
 *     journal raised nothing and counts nothing); a journal that is not a confirmed posting visible in the balance (queued, failed, shadowed
 *     for another system, dated after D, posted after the read) is left out. A journal row the retention job has since deleted was terminal
 *     and old, and is read as posted: the record that outlives it is the order's own.
 *   - the order-level reversal and the refund relief figures carry no journal id, so the three reversal journal types are read instead and the
 *     net of every one that was NOT yet visible is taken back out.
 *
 * Nothing here posts anything and nothing here is a window: a night that cannot be compared (a journal posted at the moment the balance was
 * read) is withheld by name, and the next night compares the whole lifetime again, so no date is ever skipped.
 */

/** The tolerance for treating a difference as rounding: the existing £1 sweep limit. */
export const ALLOCATED_LEVEL_TOLERANCE = DEFAULT_GL_SWEEP_LIMIT
const POSTING_GRACE_MS = 10 * 60_000
const REVERSAL_TYPES = ['ALLOCATION_REVERSAL', 'COGS_REVERSAL', 'UNEARNED_REV_REVERSAL'] as const

const round2 = (n: number) => Math.round(n * 100) / 100
const ymd = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (iso: string, n: number) => ymd(new Date(new Date(`${iso}T00:00:00.000Z`).getTime() + n * 86_400_000))

export type AllocatedLevelWithheldReason = 'journal_posting_at_balance_time' | 'journals_not_readable'

export type AllocatedLevelJournal = { id: string; type: string; referenceId: string; date: string | null; amount: number | null; standing: string }

export type AllocatedLevelBreakdown = {
  /** £ still open on orders with ordered units not yet shipped (A2 debit less every credit recorded and visible). */
  openOnUnshippedOrders: number
  unshippedOrderCount: number
  /** £ net left on fully shipped orders: the lifetime pin-vs-dispatch spread (negative when dispatch relieved more than A2 debited). */
  shippedSpread: number
  shippedSpreadOrderCount: number
  /** Order-level reversal and refund relief figures whose journal was not yet visible in the balance, taken back out (a positive figure raises the expected level). */
  creditsNotYetInLedger: number
  creditsNotYetInLedgerCount: number
  /** Net of the operator-recorded hand postings visible in the balance. */
  handPostings: number
  handPostingCount: number
  /** Debit and relief journals the order records name that were not (yet) visible in the balance, left out of the level. */
  journalsLeftOut: number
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

/** The journal is a confirmed posting, dated on or before the balance date and posted before the balance was read. Shadowed (held for another system) journals are never IMS postings. */
export function journalVisibleInBalance(row: VisibilityRow, input: { balanceDate: string; fetchedAt: Date }): boolean {
  if (isShadowedObligation(row as never)) return false
  if (ledgerStanding(row as never) !== 'CONFIRMED_POSTED') return false
  if (!row.syncedAt || row.syncedAt.getTime() > input.fetchedAt.getTime()) return false
  const date = payloadDate(row.payload)
  return date === null || date <= input.balanceDate
}

type OrderLevelRow = {
  allocationBatchAmount: unknown
  allocationBatchPasses: unknown
  allocationBatchSyncLogId: string | null
  allocationReversalAmount: unknown
  lines: ReadonlyArray<{ qty: unknown }>
  shipments: ReadonlyArray<{ allocatedReliefAmount: unknown; allocatedReliefSyncLogId: string | null; lines: ReadonlyArray<{ qty: unknown }> }>
  refunds: ReadonlyArray<{ allocatedReliefAmount: unknown }>
}

const num = (value: unknown) => Number(value ?? 0) || 0

/**
 * One order's open Allocated amount as IMS records it, counting an A2 pass or a shipment's relief only when `visible(journalId)` says its journal
 * was in the balance. `leftOut` counts the journals that were named and not visible. Pure.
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
  let open = debit.sub(num(row.allocationReversalAmount)).sub(row.refunds.reduce((sum, r) => sum + num(r.allocatedReliefAmount), 0))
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

/** Every order that ever carried an A2 debit, paged by id (no date window: the spread is lifetime). */
export async function scanOrderLevel(input: { balanceDate: string; fetchedAt: Date; batchSize?: number; client?: typeof db }): Promise<Pick<AllocatedLevelBreakdown, 'openOnUnshippedOrders' | 'unshippedOrderCount' | 'shippedSpread' | 'shippedSpreadOrderCount' | 'journalsLeftOut'>> {
  const client = input.client ?? db
  const batchSize = input.batchSize ?? 500
  let unshippedTotal = toDecimal(0)
  let spreadTotal = toDecimal(0)
  let unshippedCount = 0
  let spreadCount = 0
  let leftOut = 0
  let cursor: string | undefined
  for (;;) {
    const rows = await client.salesOrder.findMany({
      where: { allocationBatchAmount: { not: null } },
      select: {
        id: true, allocationBatchAmount: true, allocationBatchPasses: true, allocationBatchSyncLogId: true, allocationReversalAmount: true,
        lines: { select: { qty: true } },
        shipments: { where: { status: 'SHIPPED' }, select: { allocatedReliefAmount: true, allocatedReliefSyncLogId: true, lines: { select: { qty: true } } } },
        // A shipment that is not SHIPPED carries no relief (Group B stamps dispatched shipments only).
        refunds: { select: { allocatedReliefAmount: true } },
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
        select: { ...LEDGER_STANDING_SELECT, id: true, syncedAt: true, payload: true },
      })
      for (const log of logs) present.set(log.id, journalVisibleInBalance(log as never, input))
    }
    // A journal row that is gone (the retention job deletes terminal rows once old) is read as posted: only an old, terminal journal is ever deleted.
    const visible = (id: string) => present.get(id) ?? true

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
  }
}

type ReversalRow = VisibilityRow & { id: string; createdAt: Date; remoteAttemptedAt: Date | null; createDispatchedAt: Date | null; type: string; referenceId: string; payloadAccountNets: unknown }

/**
 * The net the reversal journals that moved the account contribute that is NOT in the balance (queued, failed, held for another system, posted
 * after the read, dated after the balance date), taken from the order-level figures the level counted in full; plus the journals that cannot be
 * placed at all. Pure over the rows.
 */
export function reversalsNotInBalance(rows: readonly ReversalRow[], input: { balanceDate: string; fetchedAt: Date; accountCode: string }): {
  /** Σ of the credits the order records carry whose journal is not in the balance, as a positive figure to ADD to the expected level. */
  addBack: number
  count: number
  ambiguous: number
  unreadable: number
  uncertain: AllocatedLevelJournal[]
} {
  const tCur = input.fetchedAt.getTime()
  let addBack = toDecimal(0)
  let count = 0
  let ambiguous = 0
  let unreadable = 0
  const uncertain: AllocatedLevelJournal[] = []
  for (const row of rows) {
    const net = journalNetMovement(row as never, input.accountCode, 'debit')
    const standing = ledgerStanding(row as never)
    const date = payloadDate(row.payload)
    if (net === null) {
      // Cannot say whether it moved the account: only a row that may have reached the ledger or is still owed matters.
      if (standing !== 'PROVEN_NOT_POSTED' && !isShadowedObligation(row as never)) unreadable += 1
      continue
    }
    if (net === 0) continue
    // A confirmed posting whose instant lies within ten minutes of the balance being read (or between its attempt and its writeback) may or may not be in it.
    if (!isShadowedObligation(row as never) && standing === 'CONFIRMED_POSTED' && row.syncedAt) {
      const attemptStamp = row.remoteAttemptedAt ?? row.createDispatchedAt
      const from = (attemptStamp ?? row.createdAt).getTime()
      const at = row.syncedAt.getTime()
      if (from - POSTING_GRACE_MS <= tCur && tCur <= at + POSTING_GRACE_MS) { ambiguous += 1; continue }
    }
    if (journalVisibleInBalance(row, input)) continue
    // A dead row (held for another system, or abandoned with proof that nothing was sent) is not owed by anything: a re-raised journal carries the amount.
    if (isShadowedObligation(row as never) || standing === 'PROVEN_NOT_POSTED') continue
    // Not in the balance: the figure on the order counts it, the ledger does not yet (queued, failed and being retried, or posted after the read).
    addBack = addBack.sub(net)
    count += 1
    if (standing !== 'LIVE_WORK' && standing !== 'CONFIRMED_POSTED') {
      uncertain.push({ id: row.id, type: row.type, referenceId: row.referenceId, date, amount: net, standing })
    }
  }
  return { addBack: round2(addBack.toNumber()), count, ambiguous, unreadable, uncertain }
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
export function expectedAllocatedLevel(parts: Pick<AllocatedLevelBreakdown, 'openOnUnshippedOrders' | 'shippedSpread' | 'creditsNotYetInLedger' | 'handPostings'>): number {
  return round2(toDecimal(parts.openOnUnshippedOrders).add(parts.shippedSpread).add(parts.creditsNotYetInLedger).add(parts.handPostings).toNumber())
}

/** Read everything the level is made of and compose it. A night that cannot be placed is withheld by name (never guessed). */
export async function computeAllocatedLevel(input: AllocatedLevelInputs & { client?: typeof db; batchSize?: number }): Promise<AllocatedLevelResult> {
  const client = input.client ?? db
  const orders = await scanOrderLevel({ balanceDate: input.balanceDate, fetchedAt: input.fetchedAt, client, batchSize: input.batchSize })
  const rows = await client.accountingSyncLog.findMany({
    where: {
      connector: input.connector,
      type: { in: [...REVERSAL_TYPES] as never },
      // Lifetime, but only what could be missing from the balance: not a confirmed posting, posted since just before the read, or created lately.
      OR: [{ status: { not: 'SYNCED' } }, { syncedAt: null }, { syncedAt: { gt: new Date(input.fetchedAt.getTime() - POSTING_GRACE_MS) } }, { createdAt: { gte: new Date(`${addDays(input.balanceDate, -3)}T00:00:00.000Z`) } }],
    },
    select: { ...LEDGER_STANDING_SELECT, id: true, createdAt: true, type: true, syncedAt: true, remoteAttemptedAt: true, createDispatchedAt: true, referenceId: true, payload: true, payloadAccountNets: true },
  }) as unknown as ReversalRow[]
  const reversals = reversalsNotInBalance(rows, { balanceDate: input.balanceDate, fetchedAt: input.fetchedAt, accountCode: input.accountCode })
  if (reversals.ambiguous > 0) return { kind: 'withheld', reason: 'journal_posting_at_balance_time', detail: `${reversals.ambiguous} reversal journal(s) that move the account may have posted either side of the balance being read (within ten minutes of it, or recovered after the attempt)` }
  if (reversals.unreadable > 0) return { kind: 'withheld', reason: 'journals_not_readable', detail: `${reversals.unreadable} reversal journal(s) could not be read (compacted without a per-account summary)` }

  const hand = await client.allocatedHandPosting.findMany({ where: { connector: input.connector, accountCode: input.accountCode }, select: { amount: true, postingDate: true, postedAt: true } })
  const handIn = handPostingsInBalance(hand, input)
  const breakdown: AllocatedLevelBreakdown = {
    ...orders,
    creditsNotYetInLedger: reversals.addBack,
    creditsNotYetInLedgerCount: reversals.count,
    handPostings: handIn.net,
    handPostingCount: handIn.count,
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
    if (acknowledged) await client.allocatedLevelItem.updateMany({ where: { id: acknowledged.id, settledAt: null }, data: { settledAt: now } })
    return decision
  }
  if (decision.kind === 'acknowledged_baseline') return decision

  if (open) {
    if (input.balanceDate < open.lastBalanceDate) return decision // an older balance never overwrites a newer one
    const nights = await mergeNights(client, open.id, { balanceDate: input.balanceDate, difference }, open.difference)
    await client.allocatedLevelItem.update({
      where: { id: open.id },
      data: {
        lastBalanceDate: balanceDate, lastSeenAt: now, glBalance: input.glBalance, expectedBalance: input.expected, difference,
        peakAbsDifference: Math.max(open.peakAbsDifference, Math.abs(difference)),
        observationCount: input.balanceDate === open.lastBalanceDate ? open.observationCount : open.observationCount + 1,
        details: { ...input.details, nights } as never,
      },
    })
    return decision
  }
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
