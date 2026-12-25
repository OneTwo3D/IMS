/**
 * o3d-i0o6 — WAS GROUP A2'S DEBIT ACTUALLY POSTED, TO THE LEDGER AND THE ACCOUNT THIS CREDIT WOULD
 * REACH? ONE ANSWER, FOR EVERY PATH THAT CREDITS ALLOCATED INVENTORY.
 *
 * Two paths reverse the Group A2 contra (DR Allocated Inventory / CR Inventory), and until this
 * module existed they answered that question differently:
 *
 *   * `refund-service.ts` resolves the three-part attribution A2 records with the amount —
 *     `allocationBatchSyncLogId`, `allocationBatchConnector`, `allocationBatchAccountCode` — back to
 *     the journal row, and REFUSES where the journal is absent, not SYNCED, on another connector, or
 *     against another account.
 *   * `allocation-service.reverseOrphanedAllocationPosting` read `postedUnitCostBase` off the
 *     allocation row's snapshot entries and treated it as proof. It is not, and o3d-o97 r3 had
 *     already established that ON THIS EXACT CONTRA about the per-order twin of that field. The
 *     reasons transfer one-for-one, because the two amounts are written by the same statement:
 *
 *       NO JOURNAL     `withPostedUnitCost` stamps every entry the A2 pass values, unconditionally,
 *                      BEFORE the `totalAllocatedValueNumber > 0` guard that decides whether a batch
 *                      log is created at all (`lib/connectors/xero/daily-sync.ts`). A window that
 *                      values at nothing stamps amounts and raises no journal.
 *       NEVER POSTED   the log is created PENDING, inside the batch transaction. The remote call is
 *                      a DIFFERENT transaction, and it can end FAILED, or CANCELLED as a
 *                      cross-connector orphan when the active connector is switched.
 *       NO DESTINATION the entry amount names no ledger and no account. A reversal is raised on the
 *                      connector active NOW, against the Allocated Inventory account configured NOW.
 *
 * The direction of that error is the bad one: it MOVES MONEY THAT WAS NEVER THERE. A credit raised
 * against a debit that never posted takes real pounds out of a real account; a credit raised on the
 * wrong ledger does that AND leaves the original debit standing in the other one.
 *
 * SO THE QUESTION IS ASKED ONCE, HERE, AND IT IS THE QUESTION THE CALLER ACTUALLY NEEDS — not the
 * neighbouring one that is easier to reach. "An amount was recorded" is reachable from the row in
 * front of you. "A journal carrying it settled, on this connector, against this account" is not, and
 * it is the only one a credit may be raised on.
 *
 * o3d-i0o6 r3 — AND THE QUESTION IS ASKED OF THE WHOLE DEBIT, NOT OF ITS LAST INSTALMENT.
 *
 * r2 asked it of the three attribution columns, which is the SAME defect one level deeper. Both A2
 * writers ACCUMULATE `allocationBatchAmount` across incremental passes — the declared allocation
 * rewrite hands a stamped order back with its debit standing and A2 posts the increment alone — and
 * REPLACE the journal id, the connector and the account code with the latest pass's. So the amount
 * was cumulative and the attribution was not, and the two were being compared:
 *
 *   a first pass debits £50 under a journal that FAILS, or settles on another ledger. A later pass
 *   debits a £5 increment into a SYNCED batch with £900 of room. The order records £55 attributed to
 *   the £5 journal, the proof resolves that journal and answers `posted` for £55 — and the refund's
 *   residue and the orphan reverser credit £55, of which £50 was never debited in these books.
 *
 * A fact about the LATEST pass is not a fact about the WHOLE debit. The rule enforced from r3 on is
 * therefore: a verdict of `posted` for an amount means EVERY pass making up that amount is proved,
 * on ONE ledger. The evidence that makes that askable is `SalesOrder.allocationBatchPasses`, written
 * by the same statement that accumulates the amount — see
 * `@/lib/domain/accounting/allocation-debit-passes`. Where the pass history cannot establish it, the
 * verdict is not `posted`, and no verdict but `posted` carries a figure anyone can credit.
 *
 * IT IS DELIBERATELY NOT {@link resolveStagedAllocationDebit}, WHICH ANSWERS THE OPPOSITE POLARITY.
 * That one asks "may pounds still be sitting in Allocated Inventory?" and answers YES whenever the
 * fact cannot be established, because its caller is deciding whether to DESTROY EVIDENCE and the
 * safe side there is to keep it. A reversal's safe side is the other one: where the fact cannot be
 * established it must NOT post. Reusing that verdict here would turn every "we cannot know" into a
 * journal, which is precisely the defect. Two questions, two functions, one file each — and neither
 * caller can reach for the other's answer by accident.
 */

import {
  extractPayloadNetMovement,
  journalNetMovement,
  journalNetsReadable,
  payloadLinesLegible,
} from '@/lib/domain/accounting/journal-account-nets'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { provenCauseOf } from '@/lib/domain/accounting/ledger-standing-display'
import {
  parseAllocationDebitPasses,
  sumAllocationDebitPasses,
} from '@/lib/domain/accounting/allocation-debit-passes'
import { addMoney, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import {
  LEDGER_STANDING_SELECT,
  isShadowedObligation,
  ledgerStanding,
  rowsThatMayHaveReachedLedger,
  type LedgerStandingRow,
} from '@/lib/domain/accounting/ledger-standing'

export type JournalLedgerProof =
  | { kind: 'proved'; amount: number }
  | { kind: 'illegible' }
  /**
   * `asserted` (o3d-3la07): at least one row is SYNCED only because an OPERATOR typed a document id
   * (ASSERTED_POSTED). The journal is claimed to exist, but its `payload` lines are what was QUEUED,
   * not a figure anybody read in the ledger, so it proves no AMOUNT (D2).
   */
  | { kind: 'unproved'; statuses: string; asserted?: boolean }

/** A journal row as the amount proof reads it: the ledger-standing columns plus the payload. */
export type JournalProofRow = LedgerStandingRow & { payload: unknown; payloadAccountNets?: unknown }

// The net readers live beside the summary they read (journal-account-nets.ts); re-exported so every
// existing import of them from this module keeps working.
export { extractPayloadNetMovement, payloadLinesLegible }

/**
 * o3d-3la07 (M8/M9) - A ROW THAT CAN PROVE AN AMOUNT: SETTLED (SYNCED) AND A LEDGER FACT.
 *
 * `ledgerStanding(row) === 'CONFIRMED_POSTED'` is the module's answer to "did the connector answer?";
 * SYNCED is kept beside it because the proof reads the journal's own lines as what the ledger holds,
 * and truth-table row 6 admits a non-SYNCED row that merely carries a connector id (this proof has
 * always refused those, and the conversion does not widen it). An operator-typed id (ASSERTED_POSTED)
 * is refused: AMOUNT questions never count it (D2).
 */
export function journalRowProvesAmount(row: LedgerStandingRow): boolean {
  return journalRowIsSettled(row) && ledgerStanding(row) === 'CONFIRMED_POSTED'
}

/** SETTLED: the row reached SYNCED. Says nothing about WHO settled it - `ledgerStanding` does. */
export function journalRowIsSettled(row: { status: string }): boolean {
  return row.status === 'SYNCED'
}

/**
 * The EXACT wording the code writes for a journal that rests on an operator's assertion. Every writer builds its text from these constants, and
 * `isAssertedJournalRefusal` matches only them, so the word "operator" appearing anywhere else in a note (a remedy sentence, a figure) never counts.
 */
export const ASSERTED_STATE_SUFFIX = " on an operator's assertion"
export const ASSERTED_ID_CLAUSE = 'a document id an operator typed in'
export const ASSERTED_SETTLED_CLAUSE = 'settled as posted by an OPERATOR typing in a document id'

/**
 * True when a refund's unresolved-basis reason was produced by an operator-asserted journal: it carries one of the exact assertion clauses above, and (for the
 * multi-attempt form "CANCELLED/SYNCED on an operator's assertion (a document id an operator typed in ...)") EVERY attempt it lists is the asserted one. A reason
 * that also names an attempt that is cancelled without proof is not an operator-only reason: the release judges only slot-holding rows, so that attempt would never
 * be re-checked.
 */
export function isAssertedJournalRefusal(reason: string): boolean {
  if (reason.includes(ASSERTED_SETTLED_CLAUSE)) return true
  const at = reason.indexOf(` (${ASSERTED_ID_CLAUSE}`)
  if (at < 0) return false
  const states = reason.slice(0, at).match(/[A-Z_]+(?: on an operator's assertion)?(?:\/[A-Z_]+(?: on an operator's assertion)?)*$/)
  return states != null && states[0].split('/').every((state) => state.endsWith(ASSERTED_STATE_SUFFIX))
}

/**
 * The STABLE marker of a refusal that waits on a Group B shipment-relief journal which is not a connector-confirmed posting (cancelled without proof, a shadow,
 * queued, failed ...). Its wording names no operator, so `isAssertedJournalRefusal` cannot see it; the release selects on this marker too. The refund service builds
 * the reason from this constant, so the text and the match cannot drift apart.
 */
export const GROUP_B_RELIEF_UNPROVED_MARKER = 'Group B relief journal that was to credit'

/** The refund service ends the list of BLOCKING reasons with this, so the figures and remedy text that follow cannot be mistaken for a reason. */
export const BLOCKING_REASONS_END = ' [end of withheld reasons]'
/** The separator between blocking reasons in a note. */
export const REASON_SEPARATOR = ' | ALSO: '
/** The figure sentence the refund service writes straight after the reasons (and any assumed-relief / cap findings). */
export const RECORDED_DEBIT_SENTENCE_START = 'Recorded A2 debit £'

/** The findings the refund service may write BETWEEN the reasons and the figure sentence in a note that has no end marker; a legacy note carrying any of them is not judged releasable. */
const LEGACY_FINDING_PATTERN = /WITHOUT the journal that was to carry it|were capped to it|valued by apportioning/
/** The one sentence a refusal always adds after the reasons (nothing credited) that a legacy note may carry before the figure sentence. */
const LEGACY_NONE_CREDITED = /\. the refund's own lines valued £[\d.,]+ of allocated basis and NONE of it was credited, because the pounds still open on the account could not be established$/
/** Everything a legacy note may carry after its single reason: the figure sentence, then (optionally) the remedy text of `assertedJournalRemedy`. */
const LEGACY_TAIL = /^Recorded A2 debit £[\d.,-]+; this refund credited Allocated Inventory £[\d.,-]+\.\.?(?: (?:BEFORE acting on this: check whether the current version is already in the accounting system, and act only if it is absent\. )?WHAT TO DO: open the journal in Xero, then on the Sync page use "Confirm in ledger"[\s\S]*)?$/

/**
 * True when EVERY blocking reason in a refund's unresolved-basis note is one the withheld-refund release re-checks: it waits on an operator-asserted journal, OR on a
 * Group B relief journal that is not a confirmed posting (the gate `assessJournalsOfOrder` judges both). A note that ALSO carries a reason the gate never looks at
 * (relief on another connector or account, relief naming no journal, relief larger than its journal, a prior refund's reversal cancelled without proof ...) is NOT
 * releasable: releasing it would net that relief at face value and wipe the finding. It stays withheld with its note untouched.
 *
 * A note written BEFORE the end marker existed cannot be cut reliably, so it is judged conservatively: it must carry exactly ONE reason, and everything after that
 * reason must be the known figure sentence and remedy text; anything else (a second reason, an assumed-relief or cap finding) is not releasable.
 */
export function isReleasableWithheldRefusal(note: string): boolean {
  const releasableReason = (reason: string) => isAssertedJournalRefusal(reason) || reason.includes(GROUP_B_RELIEF_UNPROVED_MARKER)
  const end = note.indexOf(BLOCKING_REASONS_END)
  if (end >= 0) {
    const reasons = note.slice(0, end).split(REASON_SEPARATOR)
    return reasons.every(releasableReason)
  }
  if (note.includes(REASON_SEPARATOR)) return false
  const figures = note.indexOf(`. ${RECORDED_DEBIT_SENTENCE_START}`)
  if (figures < 0) return releasableReason(note) && !LEGACY_FINDING_PATTERN.test(note) && !/\.\s/.test(note)
  const head = note.slice(0, figures).replace(LEGACY_NONE_CREDITED, '')
  // A reason holds no sentence break (". "): one that does carries another finding that the gate never re-checks.
  if (LEGACY_FINDING_PATTERN.test(head) || /\.\s/.test(head)) return false
  if (!LEGACY_TAIL.test(note.slice(figures + 2))) return false
  return releasableReason(head)
}

/**
 * What stays on a refund's note once the release has re-checked and cleared its blocking reasons: the assumed-relief and cap findings written between the end marker
 * and the figure sentence (they describe pounds the release itself nets from the same record, and the gate never re-checks them). The remedy text, the figure
 * sentence and the stale "NONE of it was credited" sentence are dropped. null when nothing is left, or when what is left would be picked up as a withheld refusal again.
 */
export function noteAfterBlockingReasonsCleared(note: string): string | null {
  const end = note.indexOf(BLOCKING_REASONS_END)
  if (end < 0) return null
  const tail = note.slice(end + BLOCKING_REASONS_END.length).replace(/^\.\s*/, '')
  const figures = tail.indexOf(RECORDED_DEBIT_SENTENCE_START)
  const findings = (figures >= 0 ? tail.slice(0, figures) : tail)
    .split(/\.\s+(?=[^\s])/)
    .map((part) => part.trim().replace(/\.$/, ''))
    .filter((part) => part.length > 0 && !part.includes('NONE of it was credited') && !part.startsWith('WHAT TO DO'))
  const kept = findings.join('. ')
  if (!kept || kept.includes(GROUP_B_RELIEF_UNPROVED_MARKER) || /operator/i.test(kept)) return null
  return kept
}

/**
 * o3d-3la07 - WHAT AN OPERATOR CAN DO about a refund withheld on an operator-asserted journal.
 *
 * The action is "Confirm in ledger" on the Sync page (`confirmJournalVerifiedInLedgerAction`): the operator opens the journal in the ledger and
 * enters the amount it carries; IMS then reads the journal as checked on the record. For a FULL refund (no later refund could resolve it) IMS
 * raises the order's whole open Allocated Inventory credit itself, capped at the open balance and once (`releaseWithheldFullRefundAllocationReversals`),
 * and clears the finding. For a PARTIAL refund IMS does not raise this refund's credit: the order's own later close, cancel, full refund or unwind
 * reverses the whole open debit, which now proves. The finding is also LOUD (a critical accounting invariant,
 * `sales_order_refund_allocation_basis_unresolved`, plus a WARNING ActivityLog row at the moment of the refusal).
 */
/**
 * THE OPEN ALLOCATED-INVENTORY BALANCE: the A2 debit that is PROVED (or, for the remedy text, RECORDED) less the
 * relief already credited, rounded to pence and floored at zero. ONE expression, used by the refund's normal
 * posting path AND by the manual remedy text, so the figure an operator is told to credit and the figure the
 * posting would have been capped at cannot diverge.
 */
export function allocationOpenBalance(debit: DecimalInput, relieved: DecimalInput): number {
  const open = subtractMoney(toDecimal(debit), toDecimal(relieved))
  return open.gt(0) ? roundQuantity(open, 2).toNumber() : 0
}

/**
 * THE OPEN ALLOCATED-INVENTORY BALANCE FROM ITS RELIEF SOURCES: the A2 debit less the three things that relieve it
 * (Group B's per-shipment relief, every earlier refund's relief, every earlier ALLOCATION_REVERSAL's credit), floored
 * at zero. PURE, and the ONE definition of how the sources combine: the refund's posting path and the allocation
 * reversal's cap both call it, so a reversal can never credit more than the refund would consider open. How each source
 * is PROVED stays with its caller (the refund proves from journals; the reversal reads the recorded figures).
 */
export function allocationOpenBalanceFromSources(sources: {
  recordedDebit: DecimalInput
  groupBRelief: DecimalInput
  refundRelief: DecimalInput
  reversalRelief: DecimalInput
}): number {
  const relieved = addMoney(addMoney(toDecimal(sources.groupBRelief), toDecimal(sources.refundRelief)), toDecimal(sources.reversalRelief))
  return allocationOpenBalance(sources.recordedDebit, relieved)
}

/** THE CAP: a credit is the LESSER of what the lines value and the open balance. Shared, as above. */
export function cappedAllocationCredit(lineBasis: Decimal, openBalance: number): Decimal {
  return lineBasis.gt(toDecimal(openBalance)) ? toDecimal(openBalance) : lineBasis
}

export type OpenBalanceFigures = { recordedDebit: number; relieved: number; open: number }

const DEDUCT = ' If you already applied a manual credit for this order, deduct it.'

export function assertedJournalRemedy(params: {
  full: boolean
  withheldAmount: number | null
  /** The recorded A2 debit, the relief already credited, and their difference; null when it cannot be established. */
  openBalance: OpenBalanceFigures | null
}): string {
  const ob = params.openBalance
  const balanceText = ob
    ? `open A2 balance £${ob.open.toFixed(2)} (recorded debit £${ob.recordedDebit.toFixed(2)} less relief already credited £${ob.relieved.toFixed(2)})`
    : null
  const confirmStep = 'open the journal in Xero, then on the Sync page use "Confirm in ledger" on that journal (its document id shows as "asserted") and enter the amount it carries'
  if (params.full) {
    // A FULL refund closes both batch windows for ever: no later refund resolves it. Confirming raises the whole open credit, once.
    return 'WHAT TO DO: ' + confirmStep + '. IMS then credits Allocated Inventory for this order itself (DR Inventory / CR Allocated Inventory'
      + (ob ? `, the ${balanceText}` : ', for the amount still open')
      + '; capped at the open balance and raised once) and clears this finding. Do NOT credit it by hand as well: it would be credited twice. '
      + 'If the journal that withheld this refund is not the only one resting on an operator\'s assertion, confirm each of them; the credit is raised when the last one is. '
      + 'The finding stays listed under the critical accounting finding sales_order_refund_allocation_basis_unresolved until then'
  }
  // A PARTIAL refund: the rest of the order's A2 debit belongs to units the customer still holds, so IMS does not raise this refund's credit itself.
  const partialTail = 'Confirming the journal ("Confirm in ledger" on the Sync page: open it in Xero and enter the amount it carries) is what lets IMS count it; IMS does not raise this partial refund\'s credit itself. '
    + 'The order\'s own later close, cancel, full refund or revenue unwind reverses the whole open debit, which then proves, and that later reversal does not know about a credit raised by hand. '
    + 'The finding stays listed under the critical accounting finding sales_order_refund_allocation_basis_unresolved until the order is resolved'
  if (ob && params.withheldAmount !== null && params.withheldAmount > 0.005) {
    const credit = Math.min(params.withheldAmount, ob.open)
    return (
      withLedgerCheck('WHAT TO DO: ' + confirmStep + '. Only if you must credit this refund\'s units before the order is resolved, raise the Allocated Inventory credit for the REFUNDED UNITS ONLY. ' +
      `Refunded units value £${params.withheldAmount.toFixed(2)}; ${balanceText}; credit the LESSER: DR Inventory / CR Allocated Inventory £${credit.toFixed(2)}. ` +
      "Do NOT credit more than the open balance and do NOT credit anything else: the rest of this order's A2 debit covers units the customer still holds and comes out when they are dispatched or refunded." +
      DEDUCT + ' ' + partialTail)
    )
  }
  return (
    withLedgerCheck('WHAT TO DO: ' + confirmStep + '. Only if you must credit this refund\'s units before the order is resolved, reconcile the Allocated Inventory for the REFUNDED UNITS ONLY in Xero. ' +
    'The IMS could not establish the figure for this refund, so none is given: work it out from the refunded lines and the order\'s open A2 balance (recorded debit less relief already credited), credit the lesser, and do NOT credit the order\'s whole A2 debit ' +
    '(the rest covers units the customer still holds).' + DEDUCT + ' ' + partialTail)
  )
}

/**
 * Can this journal still post? Queued, in flight or failed (retried from the sync page) with nobody's settlement recorded on it. A cancelled,
 * shadowed or operator-settled row never will, so nothing may wait for it. The caller has established that the row exists on the active connector.
 */
export function journalRowMayStillSettle(row: LedgerStandingRow): boolean {
  return row.settlementBasis === null && (row.status === 'PENDING' || row.status === 'PROCESSING' || row.status === 'FAILED')
}

/** The same for a figure several rows carry: something is still unproved, and every unproved row may still post. */
export function journalsMayStillSettle(rows: ReadonlyArray<JournalProofRow>): boolean {
  const unproved = rows.filter((row) => !journalRowProvesAmount(row))
  return unproved.length > 0 && unproved.every(journalRowMayStillSettle)
}

/** The status word for a row the amount proof refused, naming an operator assertion where there is one. */
export function describeJournalRowState(row: LedgerStandingRow): string {
  return ledgerStanding(row) === 'ASSERTED_POSTED' ? `${row.status}${ASSERTED_STATE_SUFFIX}` : row.status
}

/**
 * The tail of a refusal sentence for an unproved journal: "is FAILED, not SYNCED" for a row that did
 * not settle, and an explicit assertion wording for one that settled only on an operator's say-so.
 * (The string the refusal tests assert for the status rows is unchanged.)
 */
export function unprovedJournalClause(proof: { statuses: string; asserted?: boolean }): string {
  return proof.asserted
    ? `${proof.statuses} (${ASSERTED_ID_CLAUSE} - IMS did not verify it against the ledger, and the journal's lines are what was queued, not a ledger figure), not a connector-confirmed posting`
    : `${proof.statuses}, not SYNCED`
}

/**
 * o3d-o97 r5 — WHAT A JOURNAL ROW PROVES, WHICH IS NEVER ITS STATUS.
 *
 * SYNCED says the ROW SETTLED; it does not say which accounts the journal touched, nor with how
 * much. CANCELLED says the row was ABANDONED — by the cross-connector orphan sweep, by an order
 * cancellation, or by an operator — none of which can see whether the remote call had already
 * landed, because the processors post BEFORE persisting SYNCED. So proof is (a) every row settled,
 * (b) its lines legible, and then (c) the figure comes from the lines.
 *
 * ILLEGIBLE is its own answer and is not a refusal: `backReferenceEvidenceCompactedAt` compaction
 * drops `payload` from a row it keeps, which is the same epistemic position as a row retention has
 * deleted outright. The CALLER resolves it, to whichever side moves the least money.
 */
export function proveJournalPosting(
  rows: JournalProofRow[],
  accountCode: string,
  side: 'credit' | 'debit',
  options: { excludeProvenNotPosted?: boolean } = {},
): JournalLedgerProof {
  if (rows.length === 0) return { kind: 'unproved', statuses: 'absent' }
  // o3d-fj4m (round 3): for a posting with several ATTEMPTS, the ones PROVEN never to have reached the ledger
  // are not part of what posted (the shared predicate the refund discharge uses). If nothing else is left,
  // nothing posted: a proved zero. Opt-in: single-journal callers (Group B's per-shipment journal, the A2
  // debit) keep refusing a cancelled row, as they always have.
  if (options.excludeProvenNotPosted) {
    const counted = rowsThatMayHaveReachedLedger(rows)
    if (counted.length === 0) return { kind: 'proved', amount: 0 }
    rows = counted
  }
  // o3d-3la07 (M8/M9): an AMOUNT is proved by a CONFIRMED row only (see journalRowProvesAmount).
  if (rows.some((row) => !journalRowProvesAmount(row))) {
    return {
      kind: 'unproved',
      statuses: rows.map((row) => describeJournalRowState(row)).join('/'),
      asserted: rows.some((row) => ledgerStanding(row) === 'ASSERTED_POSTED'),
    }
  }
  // A row whose lines are gone is still readable if compaction preserved its per-account net (o3d-oyur).
  if (rows.some((row) => !journalNetsReadable(row))) return { kind: 'illegible' }
  if (!accountCode) return { kind: 'unproved', statuses: 'no Allocated Inventory account configured' }
  return {
    kind: 'proved',
    // Floored at zero because a negative net is the account moving the OTHER WAY, which is not a
    // smaller debit but none of one.
    amount: Math.max(0, rows.reduce(
      (sum, row) => sum + (journalNetMovement(row, accountCode, side) ?? 0),
      0,
    )),
  }
}

/**
 * WHAT A2 RECORDED ABOUT ITS DEBIT — the cumulative amount, the LATEST pass's three-part attribution,
 * and (o3d-i0o6 r3) THE WHOLE PASS HISTORY BEHIND THAT AMOUNT.
 *
 * The first two cannot be compared with each other and that was the defect: `allocationBatchAmount`
 * accumulates across incremental passes while the three columns beside it are replaced by the
 * latest, so proving the latest journal proved a fraction of the figure it was being read as proving.
 * `allocationBatchPasses` is the list those columns are the last element of — see
 * `@/lib/domain/accounting/allocation-debit-passes`.
 */
export type AllocationDebitAttribution = {
  /**
   * The order's id. OPTIONAL and used for one thing only: to find the order's allocated-opening coverage row (the one-time Xero-switch opening
   * journal, DR Allocated Inventory / CR Inventory) when a pass's own journal is a shadow. Absent = no coverage is ever looked for, which is the
   * stricter answer.
   */
  orderId?: string
  inventoryAllocatedDate: Date | null
  /** Prisma Decimal | number | null. CUMULATIVE across every A2 pass this order has been through. */
  allocationBatchAmount: { toString(): string } | number | null
  /** The raw `SalesOrder.allocationBatchPasses` JSON; parsed here, never trusted unparsed. */
  allocationBatchPasses: unknown
  /** The LATEST pass only. Kept for the paths that ask about it; never the basis of a verdict. */
  allocationBatchSyncLogId: string | null
  allocationBatchConnector: string | null
  allocationBatchAccountCode: string | null
}

/**
 * WHERE THIS CREDIT WOULD LAND. Both fields are REQUIRED, and `activeConnector` is `string | null`
 * rather than optional on purpose (o3d-i0o6).
 *
 * An OPTIONAL connector reads as the permissive answer when absent: `if (active && recorded &&
 * active !== recorded)` skips the whole cross-ledger refusal the moment the caller forgets to pass
 * it, and a money decision is silently weakened by an omission the type system was happy with. A
 * caller that cannot say which ledger it is about to post into has not established the one fact this
 * proof is for, so `null` is a REFUSAL and not a pass.
 */
export type AllocationDebitCreditTarget<C extends string = string> = {
  /**
   * The connector the credit would be raised on, or null when that cannot be established.
   *
   * o3d-i0o6: parameterised so a caller whose connector is a UNION (a union of connector ids) gets
   * that union back out of a `posted` verdict, and can hand it straight to an enqueue that demands
   * one. Widening it to `string` here would force a cast at the pin site, and a cast is exactly the
   * place a re-resolution creeps back in.
   */
  activeConnector: C | null
  /** The Allocated Inventory account the credit would be raised against, as configured NOW. */
  allocatedInventoryAccount: string
  /**
   * Count a journal that is still queued or in flight (PENDING/PROCESSING, nobody's settlement on it) as carrying its pounds, where its own lines do.
   * ONLY for closing Allocated Inventory on a last shipment, whose journal is raised in the same nightly run as a second A2 pass and already credits
   * the account against that queued debit. A FAILED, cancelled or shadowed journal is still refused.
   */
  acceptQueuedJournals?: boolean
}

export type AllocationDebitPostingProof<C extends string = string> =
  /**
   * POSITIVE evidence that no A2 debit stands: A2 never staged this order, or staged it and
   * recorded a debit of exactly £0.00. "Nothing to reverse" is a different fact from "we do not
   * know", and this is the one that is known.
   */
  | { kind: 'none'; reason: string }
  /**
   * THE PASSES MAKING UP THIS AMOUNT ARE NOT ON RECORD — the order was staged before the attribution
   * columns existed, or before the pass history did, so there is an amount and nothing that can say
   * which journals carried it.
   *
   * o3d-i0o6 r3 — AND IT CARRIES NO FIGURE, WHICH IS THE POINT. It used to hand back `recordedDebit`
   * "under its own name" so each caller could decide whether the old amount-implies-posting
   * inference was good enough. One of them then used it as a CEILING: a verdict whose own definition
   * is "the posting and the ledger cannot be established" authorised a positive credit, while a
   * plain refusal authorised nothing. Two unprovable states, two different ceilings, and the more
   * ignorant one was the more permissive.
   *
   * A number nobody may act on has no business being in the type, so it is not: the union now gives
   * a figure to `posted` and to nothing else, and a caller that tries to cap on an unprovable
   * verdict does not compile. The recorded amount is still NAMED IN `reason`, for the operator who
   * has to repair it by hand — which is the only reader it was ever safe for.
   */
  | { kind: 'unattributed'; reason: string }
  /**
   * EVERY pass making up the cumulative debit is on record, named a journal, and that journal is
   * settled, on this connector, against this account, with its own lines carrying the pounds.
   *
   * `provedOnConnector` is THE LEDGER THIS VERDICT IS ABOUT (o3d-i0o6), carried out of the proof so
   * a caller cannot go and resolve "the active connector" a second time to act on it. It is
   * non-nullable because the proof refuses outright on a null target, so a `posted` verdict always
   * names one — which is what lets the type system, rather than a comment, stop the credit being
   * queued against a connector the proof was never made on. `connector` beside it is a DIFFERENT
   * fact: what A2's own record says it debited, which is null on a pre-attribution row.
   *
   * `journalIds` is PLURAL (o3d-i0o6 r3) because a cumulative debit is carried by as many journals
   * as there were passes. A singular field here would be the same falsehood the three columns told:
   * one journal's identity standing for a figure several journals carry.
   */
  | {
      kind: 'posted'
      recordedDebit: number
      journalIds: readonly string[]
      provedOnConnector: C
      connector: string | null
      accountCode: string | null
      reason: string
    }
  /**
   * The fact cannot be established. `reason` is written for an operator who has to repair it by hand.
   * `maySettle`: refused only because of journals that can still post ({@link journalRowMayStillSettle}), so asking again later may answer differently.
   */
  | { kind: 'refused'; reason: string; maySettle?: true }

export type AllocationDebitPostingProofClient = {
  /** Optional: a client without it never finds coverage, so a shadow pass keeps its refusal. */
  allocatedOpeningCoverage?: {
    findUnique(args: {
      where: { orderId: string }
      select: {
        shadowDebit: true
        journal: { select: { connector: true; accountCode: true; syncLogId: true; amountBase: true } }
      }
    }): Promise<{
      shadowDebit: { toString(): string } | number
      journal: { connector: string; accountCode: string; syncLogId: string | null; amountBase: { toString(): string } | number }
    } | null>
  }
  accountingSyncLog: {
    findUnique(args: {
      where: { id: string }
      select: { status: true; connector: true; payload: true; payloadAccountNets: true } & typeof LEDGER_STANDING_SELECT
    }): Promise<(JournalProofRow & { connector: string | null }) | null>
  }
}

function recordedAmount(value: AllocationDebitAttribution['allocationBatchAmount']): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value.toString())
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * The posted debit an ALLOCATED OPENING JOURNAL stands in for, for ONE order, or null when there is none to rely on.
 *
 * The one-time opening (DR Allocated Inventory / CR Inventory, posted at the Xero switch) debits, per covered order, the value its shadow A2 passes
 * never put in the ledger. Those passes stay shadow forever, so without this the proof refuses every later refund or reversal of a covered order
 * and the opening's debit is stranded. It counts ONLY when the opening journal is CONFIRMED posted (not queued, failed, shadow, cancelled or merely
 * operator-asserted), on the connector and the account this credit would land in, and its own lines debit that account for at least its amount.
 */
async function openingCoveredShadowDebit(
  client: AllocationDebitPostingProofClient,
  orderId: string | undefined,
  target: { activeConnector: string; allocatedInventoryAccount: string },
): Promise<{ shadowDebit: number; syncLogId: string } | null> {
  if (!orderId || !client.allocatedOpeningCoverage) return null
  const coverage = await client.allocatedOpeningCoverage.findUnique({
    where: { orderId },
    select: { shadowDebit: true, journal: { select: { connector: true, accountCode: true, syncLogId: true, amountBase: true } } },
  })
  if (!coverage || !coverage.journal.syncLogId) return null
  if (coverage.journal.connector !== target.activeConnector || coverage.journal.accountCode !== target.allocatedInventoryAccount) return null
  const row = await client.accountingSyncLog.findUnique({
    where: { id: coverage.journal.syncLogId },
    select: { connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })
  if (!row || row.connector !== target.activeConnector || !journalRowProvesAmount(row)) return null
  const proof = proveJournalPosting([row], target.allocatedInventoryAccount, 'debit')
  const openingAmount = Number(coverage.journal.amountBase.toString())
  if (proof.kind !== 'proved' || !Number.isFinite(openingAmount) || proof.amount + 0.005 < openingAmount) return null
  const shadowDebit = Number(coverage.shadowDebit.toString())
  if (!Number.isFinite(shadowDebit) || shadowDebit <= 0) return null
  return { shadowDebit, syncLogId: coverage.journal.syncLogId }
}

/** A pass moved pounds if it is more than half a penny either side of zero. */
function passContributes(amount: number): boolean {
  return Math.abs(amount) > 0.005
}

/**
 * Answers, for ONE order: is the Group A2 debit proved to have posted where this credit would land?
 *
 * The refusals are the ones o3d-o97 r3/r5 established on the refund side of this same contra, in the
 * same order and in the same words, because they are the same refusals — a second wording would be a
 * second rule.
 *
 * o3d-i0o6 r3 — AND EVERY ONE OF THEM IS NOW ASKED OF EVERY PASS, NOT OF THE LATEST ONE.
 *
 * `allocationBatchAmount` is the sum of what every A2 pass debited for this order; the three
 * attribution columns describe only the pass that wrote them last. Resolving that one journal and
 * returning the cumulative figure was a fact about one pass read as a fact about the whole debit —
 * the same defect class this module exists to close, one level deeper. So the question is asked of
 * `allocationBatchPasses`: the passes must SUM to the recorded amount, every pass that moved pounds
 * must name a journal, every one of those journals must be SYNCED on the ONE connector this credit
 * would land in and against the ONE account it would credit, and each journal's own lines must carry
 * at least the pounds this order's passes attributed to it. Anything less is not `posted`.
 */
export async function proveAllocationDebitPosting<C extends string = string>(
  client: AllocationDebitPostingProofClient,
  order: AllocationDebitAttribution,
  target: AllocationDebitCreditTarget<C>,
): Promise<AllocationDebitPostingProof<C>> {
  // THE STAMP IS NOT THE DISCRIMINATOR, and this is the one place the two questions could have been
  // confused again. `inventoryAllocatedDate` is a claim about work A2 still has TO DO — the DECLARED
  // un-stage in `resetAllocationAccountingIfStaged` clears it, on an order whose debit is standing,
  // precisely so A2 comes back and posts the INCREMENT — and it deliberately leaves the recorded
  // amount and the journal attribution behind when it does. Gating on the stamp would therefore read
  // a real, proved, still-open A2 debit as "never posted" on every order that has been edited once.
  // What proves a posting is the attribution A2 wrote WITH the amount; the stamp is only consulted to
  // tell "A2 recorded nothing because it never ran" from "A2 ran and recorded no figure".
  const recorded = recordedAmount(order.allocationBatchAmount)
  if (recorded === null) {
    if (!order.inventoryAllocatedDate) {
      return { kind: 'none', reason: 'Group A2 never staged this order, so nothing was debited to Allocated Inventory' }
    }
    return {
      kind: 'refused',
      reason: 'the order carries an A2 stamp with no recorded allocation amount, so the pounds A2 debited to Allocated Inventory are not on record and cannot be reversed automatically',
    }
  }
  if (recorded <= 0) {
    return { kind: 'none', reason: 'Group A2 recorded a debit of £0.00 for this order, so there is nothing in Allocated Inventory to reverse' }
  }
  // THE HISTORY, OR NOTHING. A missing or illegible list is the same position as a pre-column row:
  // an amount with nothing that can say which journals carried it. It is NOT a licence to fall back
  // on the latest pass — that fallback is the defect — so it ends here, with a verdict that carries
  // no figure for anyone to cap on.
  const passes = parseAllocationDebitPasses(order.allocationBatchPasses)
  if (!passes) {
    return {
      kind: 'unattributed',
      reason: order.allocationBatchSyncLogId
        ? `Group A2 staged this order for £${recorded.toFixed(2)} across an unrecorded number of passes — the row names journal ${order.allocationBatchSyncLogId}, but that is the LATEST pass only and the amount is the cumulative total of all of them, so how much of it that journal carried cannot be established`
        : `Group A2 staged this order for £${recorded.toFixed(2)} and named no journal, so whether that debit reached a ledger — and which ledger — cannot be established`,
    }
  }
  if (!target.activeConnector) {
    return {
      kind: 'refused',
      reason: 'the accounting connector this reversal would be raised on cannot be established, so there is no way to tell whether it is the ledger A2 debited',
    }
  }
  // THE HISTORY MUST ACCOUNT FOR THE FIGURE. A list that sums to less than the recorded amount has
  // pounds in it that no pass claims — a pass that was never recorded, or an amount written by
  // something that did not go through `buildAllocationDebitOrderUpdate` — and proving the passes
  // present would prove a strict subset of the debit while returning the whole of it.
  const passTotal = sumAllocationDebitPasses(passes)
  if (Math.abs(passTotal - recorded) > 0.005) {
    return {
      kind: 'refused',
      reason: passes.length === 0
        ? `this order records an A2 debit of £${recorded.toFixed(2)} and a pass history containing no passes at all, so nothing on record says which journals carried those pounds`
        : `this order records an A2 debit of £${recorded.toFixed(2)} but its ${passes.length} recorded A2 pass(es) account for £${passTotal.toFixed(2)} — the difference was debited by something that recorded no pass, so the whole figure is unproved`,
    }
  }
  const contributing = passes.filter((pass) => passContributes(pass.amount))
  // AND THE PASSES THAT ARE CHECKED MUST BE THE PASSES THAT MADE THE FIGURE. Everything below
  // examines only passes that moved more than half a penny, so a debit assembled out of passes
  // BELOW that threshold — four of £0.004, no journal between them — would otherwise walk past every
  // check and come out `posted` naming no journal at all. The sub-threshold tail may not be ignored
  // unless it is genuinely a rounding tail.
  const contributingTotal = sumAllocationDebitPasses(contributing)
  if (Math.abs(contributingTotal - recorded) > 0.005) {
    return {
      kind: 'refused',
      reason: `this order's £${recorded.toFixed(2)} A2 debit is made up of passes of which only £${contributingTotal.toFixed(2)} is in passes large enough to carry a journal — the rest was debited in amounts too small to have been posted individually, so the figure cannot be proved`,
    }
  }
  for (const pass of contributing) {
    // A NEGATIVE PASS IS NOT A SMALLER DEBIT. Nothing writes one today; if something starts to, it is
    // a credit hiding inside a figure this proof hands out as a debit, and it must not be netted
    // silently against the passes either side of it.
    if (pass.amount < 0) {
      return {
        kind: 'refused',
        reason: `one of the A2 passes recorded against this order carries a NEGATIVE £${pass.amount.toFixed(2)}, which is a credit and not a debit — the pounds standing in Allocated Inventory for this order cannot be established from a history that nets one against the other`,
      }
    }
    if (!pass.syncLogId) {
      return {
        kind: 'refused',
        reason: `one of the A2 passes making up this order's £${recorded.toFixed(2)} debit valued it at £${pass.amount.toFixed(2)} and raised NO journal, so those pounds reached no ledger and the cumulative figure cannot be reversed as if they had`,
      }
    }
    if (pass.connector && pass.connector !== target.activeConnector) {
      return {
        kind: 'refused',
        reason: `A2 debited Allocated Inventory on ${pass.connector}, but this reversal would be raised on ${target.activeConnector} — crediting it there would leave the ${pass.connector} debit standing and move pounds a ${target.activeConnector} ledger never held`,
      }
    }
    if (!pass.connector) {
      return {
        kind: 'refused',
        reason: `one of the A2 passes making up this order's £${recorded.toFixed(2)} debit names journal ${pass.syncLogId} but no ledger, so whether those pounds are in the books this reversal would credit cannot be established`,
      }
    }
    if (pass.accountCode && pass.accountCode !== target.allocatedInventoryAccount) {
      return {
        kind: 'refused',
        reason: `A2 debited account ${pass.accountCode}, but Allocated Inventory is configured as ${target.allocatedInventoryAccount} today — the reversal would credit an account that was never debited for this order`,
      }
    }
    if (!pass.accountCode) {
      return {
        kind: 'refused',
        reason: `one of the A2 passes making up this order's £${recorded.toFixed(2)} debit names journal ${pass.syncLogId} but no account, so whether the account this reversal would credit is the one that was debited cannot be established`,
      }
    }
  }
  // ONE READ PER JOURNAL, AND EACH JOURNAL ANSWERS FOR THE PASSES THAT NAMED IT. Several passes can
  // share one batch (two increments on the same day), so the share checked against a journal's own
  // lines is the SUM of this order's passes into it — not one pass, and not the cumulative total,
  // which is what made a small increment inside a large batch vouch for everything before it.
  const byJournal = new Map<string, number>()
  for (const pass of contributing) {
    const journalId = pass.syncLogId as string
    byJournal.set(journalId, (byJournal.get(journalId) ?? 0) + pass.amount)
  }
  // A shadow pass is satisfied by this order's CONFIRMED opening-journal coverage, up to the shadow debit that coverage recorded, and by nothing else.
  let opening: { shadowDebit: number; syncLogId: string } | null | undefined
  let openingShare = 0
  const openingJournalIds: string[] = []
  for (const [journalId, share] of byJournal) {
    const journal = await client.accountingSyncLog.findUnique({
      where: { id: journalId },
      select: { connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
    })
    if (!journal) {
      return {
        kind: 'refused',
        reason: 'the A2 journal this order was staged into is no longer on record (retention), so whether it reached the ledger cannot be established',
      }
    }
    if (journal.connector !== target.activeConnector) {
      // o3d-o97 r5: the ROW's connector, not only the stamp beside the amount. The stamp is written by
      // the batch in the same statement as the figure; the row is the ledger's own record of which
      // books it was raised into, and they are two different assertions.
      //
      // o3d-i0o6 r4: `journal.connector &&` used to guard this, so a row whose connector was ABSENT
      // skipped the comparison entirely and read as a match — an unknown ledger taken as the right
      // one. The column is non-nullable in the schema and both writers set it explicitly, so nothing
      // reaches this arm today; it is written as an equality anyway, because "nobody writes null"
      // is a fact about today's writers and this is a money decision.
      return {
        kind: 'refused',
        reason: journal.connector
          ? `the A2 journal this order was staged into was raised on ${journal.connector}, but this reversal would be raised on ${target.activeConnector} — a credit there would move pounds that ledger never held`
          : `the A2 journal this order was staged into names no ledger, so whether its pounds are in the books this ${target.activeConnector} reversal would credit cannot be established`,
      }
    }
    if (isShadowedObligation(journal)) {
      if (opening === undefined) opening = await openingCoveredShadowDebit(client, order.orderId, { activeConnector: target.activeConnector, allocatedInventoryAccount: target.allocatedInventoryAccount })
      if (opening) {
        openingShare += share
        continue
      }
      // No confirmed coverage: fall through to the shadow refusal below.
    }
    if (target.acceptQueuedJournals && ledgerStanding(journal) === 'LIVE_WORK'
      && journalNetsReadable(journal) && (journalNetMovement(journal, target.allocatedInventoryAccount, 'debit') ?? 0) + 0.005 >= share) {
      continue
    }
    // o3d-3la07 (M9): THIS IS THE EXISTENCE QUESTION ("is there a journal at all?") and an
    // operator-asserted one answers it (D2): the journal is claimed to exist, so the refusal below is
    // not "nothing was debited" - it is the AMOUNT proof's, which never counts an assertion. Anything
    // else that did not settle keeps the original refusal.
    const standing = ledgerStanding(journal)
    if (standing !== 'ASSERTED_POSTED' && !journalRowProvesAmount(journal)) {
      // The journals before this one are proved; the ones after it are asked too, so one that never can post is not waited for.
      let maySettle = journalRowMayStillSettle(journal)
      const ids = [...byJournal.keys()]
      for (const laterId of ids.slice(ids.indexOf(journalId) + 1)) {
        if (!maySettle) break
        const later = await client.accountingSyncLog.findUnique({
          where: { id: laterId },
          select: { connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
        })
        maySettle = later?.connector === target.activeConnector && (journalRowProvesAmount(later) || journalRowMayStillSettle(later)
          || (isShadowedObligation(later) && await openingCoveredShadowDebit(client, order.orderId, { activeConnector: target.activeConnector, allocatedInventoryAccount: target.allocatedInventoryAccount }) != null))
      }
      return {
        kind: 'refused',
        ...(maySettle ? { maySettle: true as const } : {}),
        reason: journalRowIsSettled(journal)
          ? 'the A2 journal this order was staged into is SYNCED but its settlement basis is not one this build recognises, so whether it reached the ledger cannot be established'
          : standing === 'PROVEN_NOT_POSTED' && provenCauseOf(journal) === 'VERIFIED_REVERSAL'
            // A verified reversal is proof the document is no longer in the ledger, NOT that it never was: it can keep
            // the id of a journal that posted and was later reversed (Codex round 1, o3d-1e7sl). Say that.
            ? `the A2 journal this order was staged into is ${journal.status}, not SYNCED: it was verified reversed in the ledger and is no longer present there. It may have been posted earlier, so check whether a debit to Allocated Inventory still stands before reconciling`
          : standing === 'PROVEN_NOT_POSTED'
            ? `the A2 journal this order was staged into is ${journal.status}, not SYNCED, and it is PROVEN never to have posted — nothing has been debited to Allocated Inventory for this order to reverse`
            : standing === 'SHADOW_NOT_SENT_BY_IMS'
              // A shadow is the producer-side hold's record: IMS did not send this journal, and whether the ledger's owner posted it is not known.
              // Same refusal as every other unproven journal (nothing is credited), in words that do not call it a cancelled or failed row.
              ? 'the A2 journal this order was staged into was recorded as a SHADOW (IMS did not send it: writes to the ledger are held on this installation), so whether a debit to Allocated Inventory stands is UNPROVEN: the ledger\'s owner may have posted it. Check the accounting system for that journal before reconciling'
            : standing === 'LIVE_WORK'
              ? `the A2 journal this order was staged into is ${journal.status}, not SYNCED — it is still queued or in flight, so nothing has been confirmed as debited yet`
              // ASSERTED_NOT_POSTED, UNKNOWN, or a row naming a connector id that never settled: UNPROVEN either way
              // (C1: a person's "did not post", a cancellation or a failure does not prove the ledger was untouched).
              : `the A2 journal this order was staged into is ${journal.status}, not SYNCED — whether it reached the ledger is UNPROVEN (a cancelled row, a failed row or a settled "did not post" can still have posted). CHECK Xero for that journal before reconciling. If it exists there, the debit to Allocated Inventory stands and has to be reversed by hand. If it does not exist, there is nothing to undo`,
      }
    }
    // o3d-o97 r5 — AND SYNCED IS STILL NOT A STATEMENT ABOUT POUNDS. The batch journal covers a whole
    // day, so its DR to Allocated Inventory is the window's total and this order's recorded share must
    // fit inside it.
    //
    // o3d-i0o6 r4 (Codex round 3, HIGH 2) — AND AN UNREADABLE JOURNAL IS NOT A JOURNAL THAT CHECKS
    // OUT. r3 ran both figure checks under `proof.kind === 'proved'`, so an `illegible` verdict —
    // `backReferenceEvidenceCompactedAt` compaction drops `payload` from a row it keeps — performed
    // NO account check and NO amount check and walked straight on to `posted`. Compaction therefore
    // turned a journal whose readable lines would CONTRADICT the recorded pass (wrong account, zero
    // debit, a debit smaller than this order's share) into authority to credit the whole recorded
    // amount. That is the defect class this module exists for, in its purest form: the absent answer
    // taken as the permissive one.
    //
    // So the verdict is destructured the other way round — anything that is not a PROVED figure ends
    // here. `posted` is now unreachable without a number that came off the journal's own lines,
    // which is what the rule "every journal's own lines cover the passes attributed to it" says.
    // Failing closed caps the caller at £0.00, the same ceiling `unattributed` already carries.
    const proof = proveJournalPosting([journal], target.allocatedInventoryAccount, 'debit')
    if (proof.kind !== 'proved') {
      return {
        kind: 'refused',
        reason: proof.kind === 'illegible'
          ? `the A2 journal this order was staged into has settled but its lines are no longer readable (evidence compaction), so whether it debited Allocated Inventory (${target.allocatedInventoryAccount}) at all — let alone the £${share.toFixed(2)} recorded against this order — cannot be established`
          : proof.asserted
            ? `the A2 journal this order was staged into was settled as posted by an OPERATOR typing in a document id (${proof.statuses}), so it is claimed to exist but its lines were not verified against the ledger: the £${share.toFixed(2)} recorded against this order is not proved to have reached Allocated Inventory (${target.allocatedInventoryAccount}) and nothing is credited against it — confirm the journal in the accounting system`
            : `the A2 journal this order was staged into cannot be read as evidence (${proof.statuses}), so the £${share.toFixed(2)} recorded against this order is not proved to have reached Allocated Inventory (${target.allocatedInventoryAccount})`,
      }
    }
    if (proof.amount <= 0) {
      return {
        kind: 'refused',
        reason: `the A2 journal this order was staged into has settled, but its lines debit nothing to Allocated Inventory (${target.allocatedInventoryAccount}) — the £${share.toFixed(2)} recorded against this order is contradicted by the journal that was to carry it`,
      }
    }
    if (share > proof.amount + 0.005) {
      return {
        kind: 'refused',
        reason: `this order records a £${share.toFixed(2)} share of an A2 journal that debited Allocated Inventory only £${proof.amount.toFixed(2)} in total — a share cannot exceed its batch, so the pounds standing against this order cannot be established`,
      }
    }
  }
  if (opening && openingShare > 0) {
    if (openingShare > opening.shadowDebit + 0.005) {
      return {
        kind: 'refused',
        reason: `this order's shadow A2 passes total £${openingShare.toFixed(2)} but the posted opening journal covered only £${opening.shadowDebit.toFixed(2)} of shadow debit for it, so the rest is not proved to have reached Allocated Inventory (${target.allocatedInventoryAccount})`,
      }
    }
    openingJournalIds.push(opening.syncLogId)
  }
  const journalIds = [...byJournal.keys(), ...openingJournalIds]
  return {
    kind: 'posted',
    recordedDebit: recorded,
    journalIds,
    // The target, not a re-resolution of it: every refusal above compared A2's record against THIS
    // value, so this is the only connector the verdict says anything about.
    provedOnConnector: target.activeConnector,
    connector: contributing[0]?.connector ?? null,
    accountCode: contributing[0]?.accountCode ?? null,
    reason: journalIds.length === 1
      ? `Group A2 debited Allocated Inventory £${recorded.toFixed(2)} for this order under journal ${journalIds[0]} (${target.acceptQueuedJournals ? 'SYNCED or queued' : 'SYNCED'})`
      : `Group A2 debited Allocated Inventory £${recorded.toFixed(2)} for this order across ${journalIds.length} passes, under journals ${journalIds.join(', ')} (all ${target.acceptQueuedJournals ? 'SYNCED or queued' : 'SYNCED'})`,
  }
}
