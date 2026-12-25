import { createHash } from 'node:crypto'
import { parseAllocationDebitPasses, sumAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { isShadowedObligation, ledgerStanding, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { addMoney, roundQuantity, subtractMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/**
 * THE ALLOCATED INVENTORY OPENING JOURNAL (the Xero switch).
 *
 * WHY. While the Xero producer hold is in force (the P1 shadow period) the daily batch computes Group A2 (DR Allocated Inventory / CR Inventory, when
 * stock is set aside for a sales order) and STAMPS it on the order, but the journal is recorded as a SHADOW and never posted. After the switch Group B
 * relief credits Allocated Inventory for every order carrying that stamp, without asking whether the debit ever reached the ledger, so an order allocated
 * in the shadow period and shipped after the switch credits an account that never held its debit and the balance goes negative.
 *
 * WHAT. One journal at the switch, DR Allocated Inventory / CR Inventory, for the value still set aside on the open orders whose A2 debit was a shadow:
 *
 *   amount(order) = the order's SHADOW A2 passes  -  the Group B reliefs that were themselves only shadows (or raised no credit at all).
 *
 * The first term is what the ledger never received as a debit. The second is what Group B already "gave back" in the shadow period without the ledger
 * seeing that either (debit and relief both missing, so they cancel and need no opening). A relief that IS (or will be) in the ledger is NOT subtracted:
 * that credit needs the debit this journal supplies, which is the whole point. Orders whose debit already posted contribute nothing.
 *
 * PASS HISTORY. An order is only opened from a COMPLETE, CONSISTENT pass history (readable, summing to the recorded amount, every material pass journaled on the
 * one expected ledger and account); otherwise it is listed as `pass_history_incomplete`, never opened from a partial history.
 *
 * ORDERS THE PLAN WILL NOT DECIDE (listed, never guessed, and `apply` refuses while any is listed: there is no partial opening, because the one-time record would then block a later apply and leave them uncovered for good): a debit or relief
 * journal whose row is gone or whose standing is unproven (failed, cancelled without proof), and an order a refund or reversal touched (the refund path
 * refuses a credit against a debit it cannot prove posted, so IMS raises no credit for it). A CANCELLED order is listed as not open: nothing will relieve it.
 *
 * Pure: the database side is `allocated-opening-journal-store.ts`.
 */

/** The batch-reference prefix of the opening journal. Distinct from A2 so no A2 reader mistakes it for a batch of stamped orders. */
export const ALLOCATED_OPENING_REFERENCE_PREFIX = 'A2OPEN'

/** The command an operator runs; stated once so wording elsewhere cannot drift. */
export const ALLOCATED_OPENING_COMMAND = 'npm run allocated:opening-journal'

/** Below this an order's opening is rounding noise, not value set aside. */
export const ALLOCATED_OPENING_ORDER_EPSILON = 0.005

export function isAllocatedOpeningReference(referenceId: string | null | undefined): boolean {
  return typeof referenceId === 'string' && referenceId.startsWith(`${ALLOCATED_OPENING_REFERENCE_PREFIX}-`)
}

/**
 * `A2OPEN-<date>-<8 hex of the sorted covered order ids>`. A REPLACEMENT journal (one that supersedes a never-posted earlier one, see
 * {@link classifyOpeningRecord}) also hashes the id of the sync row it supersedes, so its reference is never the reference of the dead row.
 */
export function buildAllocatedOpeningReferenceId(date: string, orderIds: readonly string[], supersedesSyncLogId?: string | null): string {
  const digest = createHash('sha256').update([...orderIds].sort().join('|') + (supersedesSyncLogId ? `#${supersedesSyncLogId}` : '')).digest('hex').slice(0, 8)
  return `${ALLOCATED_OPENING_REFERENCE_PREFIX}-${date}-${digest}`
}

/** How the plan reads a journal row an order names. */
export type OpeningJournalClass =
  /** Recorded as a shadow: IMS never sent it. */
  | 'shadow'
  /** A confirmed posting (or one an operator asserted): in the ledger. */
  | 'posted'
  /** Queued or in flight: it will post. */
  | 'live'
  /** Failed, cancelled without proof, proven never posted, ...: not a shadow and not a posting. */
  | 'unresolved'
  /** The row no longer exists (retention). */
  | 'missing'

/** Classify one sync-log row (undefined = no such row). */
export function classifyOpeningJournal(row: LedgerStandingRow | undefined): OpeningJournalClass {
  if (!row) return 'missing'
  if (isShadowedObligation(row)) return 'shadow'
  const standing = ledgerStanding(row)
  if (standing === 'CONFIRMED_POSTED' || standing === 'ASSERTED_POSTED') return 'posted'
  if (standing === 'LIVE_WORK') return 'live'
  return 'unresolved'
}

/**
 * WHERE A RECORDED OPENING JOURNAL STANDS, read from its queued sync row (never from the record itself, which is written BEFORE the posting).
 *
 *   posted       the ledger answered (or an operator asserted the document exists): the coverage is real, the journal is in Xero.
 *   queued       PENDING or PROCESSING: owed, not yet in Xero. The coverage is NOT satisfied yet and a second apply is refused (it would be a second live journal).
 *   failed       FAILED: the daily sync retries it, so it may still post. Not proven absent; a second apply is refused.
 *   replaceable  PROVEN never posted (cancelled before any remote call, or verified absent): the one state in which a new apply supersedes it.
 *   unproven     cancelled or otherwise settled WITHOUT proof it never reached the ledger, an operator's NOT_POSTED claim, a shadow, an unreadable row,
 *                or no row at all. It may be in Xero, so a second apply is refused and the operator is told to establish the fact first.
 */
export type OpeningRecordState = 'posted' | 'queued' | 'failed' | 'replaceable' | 'unproven'

/** Classify the sync row an opening record names (undefined = no such row). One reading of the ledger standing table; nothing else decides this. */
export function classifyOpeningRecord(row: LedgerStandingRow | undefined): OpeningRecordState {
  if (!row) return 'unproven'
  const standing = ledgerStanding(row)
  if (standing === 'CONFIRMED_POSTED' || standing === 'ASSERTED_POSTED') return 'posted'
  if (standing === 'LIVE_WORK') return 'queued'
  if (standing === 'PROVEN_NOT_POSTED') return 'replaceable'
  return row.status === 'FAILED' ? 'failed' : 'unproven'
}

/** How the missing-opening finding names a record that exists but does not satisfy coverage. */
export function describeOpeningRecordState(state: OpeningRecordState): string {
  switch (state) {
    case 'posted': return 'is posted but does not cover'
    case 'queued': return 'is queued for Xero and not yet confirmed posted, so it does not yet cover'
    case 'failed': return 'failed to post (the daily sync retries it) and does not yet cover'
    case 'replaceable': return 'was cancelled and is proven never to have posted, so it does not cover'
    case 'unproven': return 'was cancelled or settled without proof it never reached Xero, so it cannot be counted as covering'
  }
}

export type OpeningOrderInput = {
  id: string
  orderRef: string
  status: string
  allocationBatchAmount: unknown
  allocationBatchPasses: unknown
  allocationBatchSyncLogId: string | null
  allocationReversalAmount: unknown
  shipments: ReadonlyArray<{ allocatedReliefAmount: unknown; allocatedReliefSyncLogId: string | null }>
  refunds: ReadonlyArray<{ allocatedReliefAmount: unknown }>
}

export type OpeningSkipReason =
  | 'cancelled'
  | 'refunded_or_reversed'
  | 'pass_history_incomplete'
  | 'debit_journal_missing'
  | 'debit_journal_unresolved'
  | 'relief_journal_missing'
  | 'relief_journal_unresolved'
  | 'relief_exceeds_shadow_debit'

/** Reasons the operator must look at (everything but a cancelled order, which is simply not open). */
export function openingSkipNeedsReview(reason: OpeningSkipReason): boolean {
  return reason !== 'cancelled'
}

export type OpeningOrderLine = {
  orderId: string
  orderRef: string
  /** Σ of the order's shadow A2 passes, 4 decimals. */
  shadowDebit: string
  /** Σ of the reliefs that were themselves shadows or raised no credit, 4 decimals. */
  shadowRelief: string
  /** shadowDebit - shadowRelief: what the journal debits for this order. */
  amount: string
}

export type OpeningSkip = { orderId: string; orderRef: string; reason: OpeningSkipReason; detail: string }

export type AllocatedOpeningPlan = {
  /** The orders the journal covers. */
  orders: OpeningOrderLine[]
  /** Σ of the per-order amounts, 4 decimals. */
  totalExact: string
  /** The journal's amount in the base currency, 2 decimals (what is posted). 0 when there is nothing to open. */
  journalAmount: number
  skipped: OpeningSkip[]
  /**
   * The opening journal already recorded for this connector and account when it is NOT yet confirmed posted, with where it stands. Its orders are
   * in `orders` (coverage counts only once posted). Set by the store, never by computeAllocatedOpening; not part of the digest.
   */
  existingRecord?: { referenceId: string; state: OpeningRecordState; orderCount: number; amount: number } | null
  /** Skipped orders an operator must look at (not counting cancelled orders). */
  needsReviewCount: number
  /** Fingerprint of everything the operator reviews (covered orders, amounts, undecided orders). `apply` recomputes the plan under lock and refuses if it differs. */
  digest: string
}

/** A stable fingerprint of a plan: every covered order with its amounts, the journal amount and every skipped order with its reason. */
export function allocatedOpeningPlanDigest(plan: Pick<AllocatedOpeningPlan, 'orders' | 'journalAmount' | 'skipped'>): string {
  const lines = [
    `amount=${plan.journalAmount.toFixed(2)}`,
    ...plan.orders.map((o) => `O|${o.orderId}|${o.shadowDebit}|${o.shadowRelief}|${o.amount}`),
    ...plan.skipped.map((s) => `S|${s.orderId}|${s.reason}`),
  ].sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

/**
 * A COMPLETE, CONSISTENT A2 PASS HISTORY, or the reason it is not. The opening amount is the sum of the shadow passes, so it is only as good as the
 * history: it must be readable, sum to the recorded cumulative amount, and every material pass must name a journal on the one expected ledger and account.
 * (Whether each named journal is a shadow is decided by the caller from the journal rows.)
 */
export function allocationPassHistoryProblem(order: Pick<OpeningOrderInput, 'allocationBatchAmount' | 'allocationBatchPasses'>, expected?: { connector: string; accountCode: string | null }): string | null {
  const passes = parseAllocationDebitPasses(order.allocationBatchPasses)
  if (!passes || passes.length === 0) return 'the order has no readable A2 pass history, so the value its shadow journals covered cannot be established'
  const recorded = num(order.allocationBatchAmount)
  const summed = sumAllocationDebitPasses(passes)
  if (Math.abs(summed - recorded) > ALLOCATED_OPENING_ORDER_EPSILON) return `the A2 passes sum to ${summed.toFixed(4)} but the order records ${recorded.toFixed(4)}`
  let connector: string | null = null
  let account: string | null = null
  for (const pass of passes) {
    if (Math.abs(pass.amount) <= 0) continue
    if (pass.syncLogId === null) return `an A2 pass of ${pass.amount.toFixed(4)} raised no journal, so its debit is not on record anywhere`
    if (pass.connector === null || pass.accountCode === null) return `the A2 pass journal ${pass.syncLogId} does not record its ledger or account`
    if (expected && (pass.connector !== expected.connector || (expected.accountCode !== null && pass.accountCode !== expected.accountCode))) return `the A2 pass journal ${pass.syncLogId} targets ${pass.connector}/${pass.accountCode}, not ${expected.connector}/${expected.accountCode ?? 'the mapped account'}`
    if ((connector !== null && connector !== pass.connector) || (account !== null && account !== pass.accountCode)) return 'the A2 passes name different ledgers or accounts'
    connector = pass.connector
    account = pass.accountCode
  }
  return null
}

const num = (value: unknown): number => {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * The opening plan from the orders and a lookup of the journal rows they name. Amounts are in the BASE currency (A2 and Group B record base-currency
 * pounds), so no currency conversion happens here; a multi-currency order is already valued in base by the batch that stamped it.
 */
export function computeAllocatedOpening(input: {
  orders: readonly OpeningOrderInput[]
  classOf: (syncLogId: string) => OpeningJournalClass
  /** The ledger and Allocated Inventory account the passes must have debited. */
  expected?: { connector: string; accountCode: string | null }
}): AllocatedOpeningPlan {
  const lines: OpeningOrderLine[] = []
  const skipped: OpeningSkip[] = []
  let total: Decimal = toDecimal(0)

  for (const order of input.orders) {
    const skip = (reason: OpeningSkipReason, detail: string) => { skipped.push({ orderId: order.id, orderRef: order.orderRef, reason, detail }) }

    // The debit side: which of the recorded A2 passes were shadows.
    let shadowDebit: Decimal = toDecimal(0)
    let sawShadow = false
    let undecided: { reason: OpeningSkipReason; detail: string } | null = null
    const historyProblem = allocationPassHistoryProblem(order, input.expected)
    if (historyProblem) {
      if (order.status === 'CANCELLED') skip('cancelled', 'the order is cancelled, so nothing will relieve its debit')
      else skip('pass_history_incomplete', historyProblem)
      continue
    }
    const debits: Array<{ id: string; amount: number }> = []
    for (const pass of parseAllocationDebitPasses(order.allocationBatchPasses) ?? []) if (pass.syncLogId !== null && Math.abs(pass.amount) > 0) debits.push({ id: pass.syncLogId, amount: pass.amount })
    for (const debit of debits) {
      const kind = input.classOf(debit.id)
      if (kind === 'shadow') { shadowDebit = addMoney(shadowDebit, debit.amount); sawShadow = true }
      else if (kind === 'missing') undecided ??= { reason: 'debit_journal_missing', detail: `the A2 journal ${debit.id} is no longer on record, so whether its debit reached the ledger cannot be established` }
      else if (kind === 'unresolved') undecided ??= { reason: 'debit_journal_unresolved', detail: `the A2 journal ${debit.id} is neither a shadow nor a posting (failed, or cancelled without proof)` }
    }
    if (!sawShadow && !undecided) continue // no shadow debit: nothing for the journal to supply (a posted debit already holds its pounds)
    if (undecided) { skip(undecided.reason, undecided.detail); continue }

    if (order.status === 'CANCELLED') { skip('cancelled', 'the order is cancelled, so nothing will relieve its debit'); continue }
    if (Math.abs(num(order.allocationReversalAmount)) > ALLOCATED_OPENING_ORDER_EPSILON || order.refunds.some((refund) => Math.abs(num(refund.allocatedReliefAmount)) > ALLOCATED_OPENING_ORDER_EPSILON)) {
      skip('refunded_or_reversed', 'a refund or an allocation reversal touched this order; its own handling owns the debit, so it is not opened here')
      continue
    }

    // The relief side: which shipment reliefs the ledger never saw either.
    let shadowRelief: Decimal = toDecimal(0)
    let reliefUndecided: { reason: OpeningSkipReason; detail: string } | null = null
    for (const shipment of order.shipments) {
      const relief = num(shipment.allocatedReliefAmount)
      if (Math.abs(relief) <= ALLOCATED_OPENING_ORDER_EPSILON) continue
      if (shipment.allocatedReliefSyncLogId === null) { shadowRelief = addMoney(shadowRelief, relief); continue } // recorded, but no credit line was ever raised
      const kind = input.classOf(shipment.allocatedReliefSyncLogId)
      if (kind === 'shadow') shadowRelief = addMoney(shadowRelief, relief)
      else if (kind === 'missing') reliefUndecided ??= { reason: 'relief_journal_missing', detail: `the Group B journal ${shipment.allocatedReliefSyncLogId} carrying a relief is no longer on record, so whether it credited the ledger cannot be established` }
      else if (kind === 'unresolved') reliefUndecided ??= { reason: 'relief_journal_unresolved', detail: `the Group B journal ${shipment.allocatedReliefSyncLogId} carrying a relief is neither a shadow nor a posting (failed, or cancelled without proof)` }
      // 'posted' and 'live': the credit is (or will be) in the ledger and needs the debit this journal supplies, so it is NOT subtracted.
    }
    if (reliefUndecided) { skip(reliefUndecided.reason, reliefUndecided.detail); continue }

    const amount = subtractMoney(shadowDebit, shadowRelief)
    if (amount.lt(-ALLOCATED_OPENING_ORDER_EPSILON)) { skip('relief_exceeds_shadow_debit', `shadow relief ${shadowRelief.toFixed(4)} exceeds the shadow debit ${shadowDebit.toFixed(4)}`); continue }
    if (amount.lte(ALLOCATED_OPENING_ORDER_EPSILON)) continue // fully relieved while both were shadows: neither reached the ledger, nothing is open
    total = addMoney(total, amount)
    lines.push({
      orderId: order.id,
      orderRef: order.orderRef,
      shadowDebit: roundQuantity(shadowDebit, 4).toFixed(4),
      shadowRelief: roundQuantity(shadowRelief, 4).toFixed(4),
      amount: roundQuantity(amount, 4).toFixed(4),
    })
  }

  const journalAmount = roundQuantity(total, 2).toNumber()
  return {
    orders: lines,
    totalExact: roundQuantity(total, 4).toFixed(4),
    journalAmount,
    skipped,
    needsReviewCount: skipped.filter((entry) => openingSkipNeedsReview(entry.reason)).length,
    digest: allocatedOpeningPlanDigest({ orders: lines, journalAmount, skipped }),
  }
}

/** The journal posted for the plan: DR Allocated Inventory / CR Inventory, dated `date`. */
export function buildAllocatedOpeningJournal(input: {
  date: string
  referenceId: string
  orderCount: number
  amount: number
  allocatedAccount: string
  inventoryAccount: string
}): { date: string; reference: string; narration: string; lines: Array<{ accountCode: string; description: string; debit?: number; credit?: number }>; batchReferenceId: string; batchDate: string; batchGroup: 'A2_OPENING'; batchEntityCount: number; _postingMode: 'submitted' } {
  const description = `Opening Allocated Inventory at the Xero switch: ${input.orderCount} order(s)`
  return {
    date: input.date,
    reference: `Allocated Inventory opening ${input.date} ${input.referenceId.slice(-8)}`,
    narration: `Opening Allocated Inventory at the Xero switch: ${input.orderCount} open order(s) whose Group A2 allocation debit was held as a shadow before the switch, £${input.amount.toFixed(2)}.`,
    lines: [
      { accountCode: input.allocatedAccount, description, debit: input.amount },
      { accountCode: input.inventoryAccount, description, credit: input.amount },
    ],
    batchReferenceId: input.referenceId,
    batchDate: input.date,
    batchGroup: 'A2_OPENING',
    batchEntityCount: input.orderCount,
    _postingMode: 'submitted',
  }
}

export type OpeningExpectation =
  /** Nothing is owed: the hold is still in force, or no uncovered shadow debit is open. */
  | { kind: 'none' }
  /** The switch is on and shadow debits are open that no opening journal covers. */
  | { kind: 'missing'; orderCount: number; amount: number; /** An opening journal exists but does not cover these orders. */ recorded: boolean; /** Where the recorded journal stands (only when one is recorded). */ recordState?: OpeningRecordState }

/**
 * Whether the level reconciliation should report an opening journal as missing: only AFTER the switch (while the hold is in force Group B credits
 * nothing, so nothing is owed), and only when the uncovered plan still has value. Pure.
 */
export function openingJournalExpectation(input: { switchOn: boolean; plan: Pick<AllocatedOpeningPlan, 'orders' | 'journalAmount'>; recorded: boolean; recordState?: OpeningRecordState }): OpeningExpectation {
  if (!input.switchOn) return { kind: 'none' }
  if (input.plan.orders.length === 0 || input.plan.journalAmount <= ALLOCATED_OPENING_ORDER_EPSILON) return { kind: 'none' }
  return { kind: 'missing', orderCount: input.plan.orders.length, amount: input.plan.journalAmount, recorded: input.recorded, ...(input.recorded && input.recordState ? { recordState: input.recordState } : {}) }
}

/** Why `apply` refuses, or null when it may proceed. Pure. */
export function openingApplyRefusal(input: {
  switchOn: boolean
  alreadyRecorded: boolean
  /** Where the recorded journal stands (read from its sync row). Only `replaceable` lets a new apply through; unset keeps the plain "already recorded" refusal. */
  recordState?: OpeningRecordState
  plan: Pick<AllocatedOpeningPlan, 'orders' | 'journalAmount' | 'skipped'> & { digest?: string }
  lockedDay: boolean
  /** The digest of the plan the operator reviewed. When given, the plan recomputed under lock must match it. */
  expectedDigest?: string
}): string | null {
  if (!input.switchOn) return 'The Xero switch is not on for this date: the producer hold still shadows the allocation journal, so a journal posted now would be recorded as another shadow. Apply it after the switch, dated on or after the live-from day.'
  if (input.alreadyRecorded && input.recordState !== 'replaceable') {
    switch (input.recordState) {
      case 'queued': return 'An opening journal is already queued for Xero for this connector and account and is not yet confirmed posted. A second one would be a second live journal; nothing was changed. Wait for it to post (or be cancelled with proof it never posted), then run the dry run again.'
      case 'failed': return 'The recorded opening journal failed to post, but the daily sync retries a failed row, so it may still reach Xero. A replacement would risk two live journals; nothing was changed. Fix the cause and let it post, or cancel the sync row before it is ever sent, then run the dry run again.'
      case 'unproven': return 'The recorded opening journal was cancelled or settled without proof that it never reached Xero (or its sync row cannot be read). It may be in the ledger, so a replacement would risk two live journals; nothing was changed. Establish in Xero whether it posted first.'
      default: return 'An opening journal is already recorded for this connector and account. It is never posted twice; nothing was changed.'
    }
  }
  if (input.lockedDay) return 'The journal date falls in a locked accounting period; choose a later date.'
  if (input.plan.orders.length === 0 || input.plan.journalAmount <= 0) return 'No open order holds an unposted (shadow) Allocated Inventory debit, so there is nothing to open.'
  // NO PARTIAL OPENING: the record is one per connector and account, so an opening posted around undecided orders would block the apply that
  // covers them later and leave them uncovered for good. Resolve every listed order first (or let them leave the plan), then apply once.
  const review = input.plan.skipped.filter((entry) => openingSkipNeedsReview(entry.reason))
  if (review.length > 0) return `${review.length} order(s) could not be decided, and a partial opening is not allowed (it could never be completed later): ${review.map((entry) => `${entry.orderRef} (${entry.orderId}) [${entry.reason}]`).join('; ')}. Resolve them and run the dry run again.`
  if (input.expectedDigest !== undefined && input.plan.digest !== input.expectedDigest) return `The plan changed since you reviewed it (reviewed digest ${input.expectedDigest}, now ${input.plan.digest ?? 'unknown'}): an order was stamped, changed or left the plan. Nothing was changed. Run the dry run again, review it, and apply with the new digest.`
  return null
}
