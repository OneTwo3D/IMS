import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import {
  FOLLOW_UP_IDEMPOTENCY_KEY,
  readFollowUpIdempotencyKey,
  type FollowUpPayload,
} from './followup-idempotency'
import { couldBeTheSameDocument } from './money-post-document'
import {
  partitionByPaymentIdentity,
  receiptIdOfPayload,
  setAsideRecordsOfOtherPayments,
  type LiveReceipts,
} from './payment-identity'
import {
  classifyLedgerSettlement,
  describeAttempt,
  settlementMarkerFor,
  type LedgerSettlementProbe,
  type SettlementVerdict,
} from './ledger-settlement-evidence'
import {
  classifyLedgerSettlementWithOperatorChecks,
  describeAttemptForLedgerCheck,
  describeLedgerCheckRemedy,
  ledgerCheckScopeForPost,
  type OperatorLedgerCheck,
} from './operator-ledger-check'

/**
 * o3d-0m56 — an operator action that looks safe must not be able to post a payment twice.
 *
 * o3d-h2wx routed every AUTOMATIC follow-up enqueue through `planFollowUpEnqueue`, which
 * refuses when several FAILED rows for one reference each posted under a DIFFERENT idempotency
 * token: any of them may have committed remotely, so re-posting picks a token the ledger may
 * never have seen and a second payment lands.
 *
 * The sync UI's retry action bypassed all of it — it flips a chosen FAILED row straight to
 * PENDING. The "Retry All Failed" variant is worse: it drops the id filter entirely, so it
 * re-queues every ambiguous scope at once, each row under its own distinct token.
 *
 * THREE THINGS ARE CHECKED, and a money-moving retry must pass all of them.
 *
 *  1. UNAMBIGUOUS HISTORY. More than one distinct token among the rows that could have posted
 *     this document means any one of them may be the one that committed, and no single token can
 *     be re-sent safely. Same-token rows are NOT ambiguous — whichever committed, committed under
 *     that token — and refusing them on row count alone is the mistake o3d-h2wx already corrected
 *     once in the automatic path.
 *
 *  2. ONE LIVE ROW PER DOCUMENT. A sibling that is PENDING, PROCESSING or SYNCED is either in
 *     flight or already in the ledger. Reviving beside it is a second live attempt at the same
 *     settlement — and for the types covered by `accounting_sync_logs_followup_live_unique` the
 *     database rejects the write outright, which used to abort the whole bulk update and reset
 *     NOTHING, including the unrelated scopes in the same click (Codex review).
 *
 *  3. POSITIVE SETTLEMENT EVIDENCE. This is the one that used to be missing, and the reasoning
 *     that let it be missing was wrong. Re-posting under the original token protects nothing
 *     unless the remote still REMEMBERS that token: Xero retains an Idempotency-Key for minutes,
 *     and a manual retry is minutes to days later. So a lone FAILED Xero payment whose call
 *     COMMITTED but whose response was lost — which FAILED never rules out (o3d-ju8t) — was
 *     re-posted, and nothing refused it because nothing was ambiguous. It is not enough for a
 *     retry to be unambiguous; it must be shown not to have already happened. The caller reads
 *     the target document from the ledger and passes the verdict here; anything short of a
 *     positive `clear` refuses. See ledger-settlement-evidence.ts.
 *
 * Rule 3 applies to the AUTOMATIC path too, where the identical hazard lives: both connectors'
 * `enqueueFollowUpSyncLog` revives a money-moving FAILED row under a pinned token, and now takes
 * the same evidence before it does.
 *
 * WHAT THIS STILL COSTS, stated because it is real. A payment reversed in the ledger then legitimately
 * re-posted can be refused by a settlement record that matches the amount and date of the very payment
 * being replaced. There is no per-row settlement action yet, so "resolve these rows manually" means
 * editing the ledger and leaving the row. That is the stranding direction: an operator can act on a
 * refusal they can read, and cannot act on a duplicate payment nobody told them about.
 *
 * A PART-PAYMENT HISTORY IS NOT ONE OF THEM ANY MORE. Rows of a DIFFERENT payment (payment-identity.ts)
 * are not contenders: a deposit that posted does not stop its balance being retried, and its ledger
 * record is attributed to it by mark and set aside. */

export type RetryCandidateRow = {
  id: string
  /** The token this row's attempt actually posted under, as its own connector derives it. */
  effectiveToken: string
  payload: unknown
  /**
   * Sync status. It does NOT exclude a row from the token set (see the note above the contender
   * filter); it is what identifies a LIVE sibling for rule 2, and it names the state in refusals.
   */
  status?: string | null
}

/**
 * EVERY status in the scope counts toward ambiguity. Two attempts I made to narrow this were both
 * wrong, in the dangerous direction, and the reasoning is worth keeping because it is not obvious.
 *
 * I excluded SYNCED on the grounds that its outcome is known, and that retrying a FAILED row
 * re-posts under ITS OWN token which the remote would deduplicate. THE SECOND HALF IS FALSE FOR
 * XERO: Xero retains an Idempotency-Key only for a short, documented window (minutes), after
 * which the same key is processed as a brand-new request. A MANUAL retry is by nature minutes
 * to days after the failure, so it is essentially never inside that window. A connector that does
 * replay by request id would protect the same-token case better -- but the guard cannot be
 * correct on one connector only, and the cross-token case (A never landed, replacement B is
 * SYNCED, retrying A posts a second payment beside B) is unprotected without it.
 *
 * I also excluded CANCELLED as "proven never attempted". It is not: a row whose remote call
 * COMMITTED but whose response was lost is returned to PENDING for retry, and deleting the
 * local receipt then cancels that row. A cancelled sibling can therefore represent money that
 * is already in the ledger.
 */
export type ManualRetryPlan =
  | { action: 'allow' }
  | { action: 'refuse'; reason: string; tokenCount: number; /** Set when the refusal is only that the ledger could not be read. */ cause?: 'ledger-unknown' }

/**
 * Every sync type whose remote call MOVES MONEY.
 *
 * Deliberately BROADER than `isMoneyMovingFollowUp`, which o3d-h2wx scoped to the types its
 * enqueue helper produces. BILL_PAYMENT is not one of those — it is queued elsewhere — but both
 * processors post a real supplier payment for it, and this guard sees every FAILED row an
 * operator can click, not just follow-ups. Using the narrower set let two failed bill payments
 * with distinct tokens sail through, and "Retry All" re-queue both (Codex review).
 */
export const MONEY_MOVING_SYNC_TYPES = new Set([
  'INVOICE_PAYMENT',
  'BILL_PAYMENT',
  'PURCHASE_CREDIT_NOTE_ALLOCATION',
  'CREDIT_NOTE_ALLOCATION',
])

export { MAX_LEDGER_FETCHES_PER_RETRY, notAttemptedMessage } from './retry-not-attempted'

export function isMoneyMovingSyncType(type: string): boolean {
  return MONEY_MOVING_SYNC_TYPES.has(type)
}

/**
 * The types `accounting_sync_logs_followup_live_unique` covers: a PARTIAL UNIQUE index on
 * (connector, type, referenceType, referenceId, and the payload's accountingInvoiceId / creditNoteId /
 * paymentId) restricted to PENDING/PROCESSING/SYNCED rows.
 *
 * Mirrored here because the retry decides what to revive, and a decision that ignores the index
 * does not fail safely — it fails with a constraint error that rolls back the whole statement.
 * Kept in step with the LATEST migration that defines the index by a test that reads the SQL
 * (o3d-0lpnb L7: BILL_PAYMENT since 20260819120000, CREDIT_NOTE_ALLOCATION since 20261122000400).
 */
const LIVE_UNIQUE_FOLLOW_UP_TYPES = new Set([
  'INVOICE_PAYMENT',
  'BILL_PAYMENT',
  'BILL_ATTACHMENT',
  'INVOICE_PDF',
  'INVOICE_EMAIL',
  'WC_INVOICE_NOTE',
  'PURCHASE_CREDIT_NOTE_ALLOCATION',
  'CREDIT_NOTE_ALLOCATION',
])

/**
 * Of those, the ones whose live rows in one scope may still be DIFFERENT documents (the index keys on
 * the payload's document anchors as well): a live sibling blocks a retry only when it could be the same
 * document, which is what the rule-2 check asks for them. INVOICE_PAYMENT has its own per-receipt
 * reading (`differentIds`).
 */
const ANCHOR_KEYED_LIVE_UNIQUE_TYPES = new Set(['BILL_PAYMENT'])

export function isLiveUniqueFollowUpType(type: string): boolean {
  return LIVE_UNIQUE_FOLLOW_UP_TYPES.has(type)
}

/**
 * Types where at most ONE row per scope may be live at a time — either because the database says
 * so, or because two live money rows for one document are two payments.
 *
 * BILL_PAYMENT is in both: it moves money, and the index covers it per bill (its anchors), so two
 * failed bill payments for one bill are never both revived by "Retry All".
 */
export function revivesAtMostOnePerScope(type: string): boolean {
  return isMoneyMovingSyncType(type) || isLiveUniqueFollowUpType(type)
}

const LIVE_STATUSES = new Set(['PENDING', 'PROCESSING', 'SYNCED'])

function isLiveStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && LIVE_STATUSES.has(status)
}

/**
 * Fields each money-moving type REQUIRES before its connector will attempt a remote call. Both
 * processors reject a body missing any of these before building a request, so such a row
 * PROVABLY never posted — it carries no token worth defending.
 *
 * This is the only sound "did not post" signal available. o3d-h2wx established that the error
 * MESSAGE cannot be used, because both connectors overwrite `HTTP nnn` with the remote system's
 * own text. Structure can be.
 */
const REQUIRED_BODY_FIELDS: Record<string, readonly { field: string; kind: 'id' | 'amount' }[]> = {
  INVOICE_PAYMENT: [
    { field: 'accountingInvoiceId', kind: 'id' },
    { field: 'bankAccountId', kind: 'id' },
    { field: 'amount', kind: 'amount' },
  ],
  BILL_PAYMENT: [
    { field: 'accountingInvoiceId', kind: 'id' },
    { field: 'bankAccountId', kind: 'id' },
    { field: 'amount', kind: 'amount' },
  ],
  PURCHASE_CREDIT_NOTE_ALLOCATION: [
    { field: 'creditNoteId', kind: 'id' },
    { field: 'accountingInvoiceId', kind: 'id' },
    { field: 'amount', kind: 'amount' },
  ],
  // `amount` is decided under the claim and pinned before the call (see followup-idempotency.ts), so only the two ids are required here.
  CREDIT_NOTE_ALLOCATION: [
    { field: 'creditNoteId', kind: 'id' },
    { field: 'accountingInvoiceId', kind: 'id' },
  ],
}

/**
 * Mirrors the connectors' guards, which are NOT uniform: an id is rejected when FALSY, so an
 * empty string counts as missing, but an amount only when null/undefined, so a legitimate zero
 * does not.
 */
function couldHaveReachedTheLedger(type: string, payload: unknown): boolean {
  const required = REQUIRED_BODY_FIELDS[type]
  if (!required) return true
  const record = asPayload(payload)
  if (record === null) return true
  return required.every(({ field, kind }) => {
    const value = record[field]
    return kind === 'amount' ? value !== undefined && value !== null : Boolean(value)
  })
}

/** Exported for the registration guard, which must judge an unresolved attempt the same way. */
export function attemptCouldHaveReachedTheLedger(type: string, payload: unknown): boolean {
  return couldHaveReachedTheLedger(type, payload)
}

function asPayload(value: unknown): FollowUpPayload | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as FollowUpPayload)
    : null
}

/**
 * Whether two rows could have committed the SAME external document.
 *
 * The definition MOVED to `money-post-document.ts` (o3d-anu8 round 3) and is imported, not copied.
 * It is case-folded (Xero matches invoice numbers case-insensitively and its ids are GUIDs),
 * type-aware (`creditNoteId` identifies a credit-note allocation and nothing else) and treats an
 * unanchored row as MATCHING, because "unknown target" has to read as "possibly this one" where
 * money is concerned. It now sits beside `documentAnchorFields`, below both this module and
 * `followup-idempotency.ts`, so the ENQUEUE PLANNER can reach the same answer without an import
 * cycle — and therefore without a comparison of its own.
 */

/**
 * Exported for the POST fence, which judges the same rival attempts this planner does and must not
 * disagree with it about which of them could have settled the document being posted to — including
 * about WHICH FIELDS make two rows one document, which is why it takes the type.
 */
export function attemptCouldBeTheSameDocument(type: string, left: unknown, right: unknown): boolean {
  return couldBeTheSameDocument(type, left, right)
}

/**
 * Decide whether one manual retry may proceed. Pure, so the rule is testable without a
 * database and cannot drift from the automatic path's definition of ambiguity.
 *
 * `siblings` is every row in the target's scope AT ANY STATUS, including the target itself.
 * `ledger` is one read of the target document, shared by the whole scope: the planner judges the
 * row being retried AND every rival attempt against it, because "which of these committed?" cannot
 * be answered from the row alone.
 */
export function planManualRetry(params: {
  type: string
  reference: string
  target: RetryCandidateRow
  siblings: RetryCandidateRow[]
  /**
   * What the connector's ledger holds against this document, as read once for the whole scope.
   * Required rather than optional so a caller cannot reach `allow` by forgetting to ask — and it
   * is the RECORDS, not a pre-computed verdict, because the planner has to judge every contender
   * against them, not only the row being retried.
   */
  ledger: LedgerSettlementProbe
  /**
   * The order the target settles and the receipts of it that still exist. REQUIRED: this is what tells a
   * different payment's registration from a repeat of the target (payment-identity.ts), and a caller that
   * omitted it would silently keep today's refusal of every part payment — or, worse, be tempted to
   * default it the other way. An empty map is valid and means every sibling is "possibly the same".
   */
  identity: { orderId: string | null; liveReceipts: LiveReceipts }
  /**
   * The operator ledger checks recorded for the TARGET attempt (operator-ledger-check.ts), loaded by the
   * caller. The target is judged by the same rule the revival gate and the post fence use
   * (`classifyLedgerSettlementWithOperatorChecks` over `ledgerCheckScopeForPost`): scope is attempt F, the
   * receipt is F's own. Only the target's verdict reads them; the rivals are judged exactly as before.
   * Absent = no check applies, the refusing answer.
   */
  operatorLedgerChecks?: { connector: string; checks: readonly OperatorLedgerCheck[] }
}): ManualRetryPlan {
  const { type, reference, target, siblings, ledger } = params
  const moneyMoving = isMoneyMovingSyncType(type)
  // Each row is judged by ITS OWN mark: the token a row posted under is what it would have written
  // into the ledger, so a rival attempt is recognised by its own reference, not by this one's.
  // WHO IS A DIFFERENT PAYMENT. Only INVOICE_PAYMENT rows carry a receipt identity; every other type
  // reads null here and so keeps every sibling "possibly the same".
  const identityOf = (row: RetryCandidateRow) => ({ ...row, paymentId: type === 'INVOICE_PAYMENT' ? receiptIdOfPayload(row.payload) : null })
  const partition = partitionByPaymentIdentity(
    { paymentId: type === 'INVOICE_PAYMENT' ? receiptIdOfPayload(target.payload) : null, orderId: params.identity.orderId },
    siblings.filter((row) => row.id !== target.id).map(identityOf),
    params.identity.liveReceipts,
  )
  const differentIds = new Set(partition.different.map((row) => row.id))
  // The ledger as THIS payment sees it: other receipts' payments, found by their marks, set aside.
  const attributed = setAsideRecordsOfOtherPayments(
    ledger,
    partition.different.map((row) => settlementMarkerFor(row.effectiveToken)),
    settlementMarkerFor(target.effectiveToken),
  )
  if (attributed.ambiguous.length > 0) {
    return {
      action: 'refuse',
      tokenCount: 1,
      reason: `The accounting connector holds more than one payment carrying the reference of another receipt's payment `
        + `against the document for ${reference}. IMS cannot tell which belongs to which receipt. Check the ledger and resolve the duplicate by hand.`,
    }
  }
  const judgedLedger = attributed.probe
  // Each row is judged by ITS OWN mark: the token a row posted under is what it would have written
  // into the ledger, so a rival attempt is recognised by its own reference, not by this one's.
  const verdictFor = (row: RetryCandidateRow): SettlementVerdict =>
    classifyLedgerSettlement(describeAttempt(type, row.payload, settlementMarkerFor(row.effectiveToken)), judgedLedger)

  const contenders = siblings
    // A sibling missing a field its connector requires was rejected BEFORE any HTTP call, so it
    // cannot have committed anything and must not make a valid payment un-retryable. Without
    // this, one malformed row permanently strands the good one through the only manual route
    // available (Codex review).
    .filter((row) => couldHaveReachedTheLedger(type, row.payload))
    .filter((row) => couldBeTheSameDocument(type, row.payload, target.payload))
    // A PROVEN-DIFFERENT payment is not a contender: whichever token it posted under, it did not post
    // THIS payment.
    .filter((row) => !differentIds.has(row.id))
  const tokens = new Set(contenders.map((row) => row.effectiveToken))

  if (moneyMoving && tokens.size > 1) {
    // AMBIGUITY IS ABOUT WHICH ONE COMMITTED — so if the ledger positively shows that NONE of them
    // did, there is nothing to be ambiguous about and the scope is recoverable (Codex round 2).
    // Without this, two attempts that both provably failed made the document permanently
    // un-retryable, with no per-row resolution action to escape through.
    //
    // Two conditions, and the second is not obvious: a SYNCED contender is positive evidence that
    // a payment DID go out under its token. If the ledger does not show it, the payment was
    // reversed or deleted there — and re-posting the other token would restore money a human took
    // out deliberately. That is not a recovery, so it still refuses.
    const unresolved = contenders.filter((row) => verdictFor(row).outcome !== 'clear')
    const settledContender = contenders.some((row) => row.status === 'SYNCED')
    if (unresolved.length > 0 || settledContender) {
      return {
        action: 'refuse',
        tokenCount: tokens.size,
        reason: `${tokens.size} attempts for ${reference} were made under different idempotency `
          + 'keys. Any one of them may have reached the ledger, and a manual retry is too late for '
          + 'the remote to deduplicate it, so retrying could post a second payment. Check the '
          + 'ledger for an existing payment against this document before acting.',
      }
    }
  }

  // Rule 2. A live sibling is an attempt in flight or already posted. For an index-covered type
  // ANY live sibling in the scope blocks the write; for BILL_PAYMENT, which the index keys per
  // bill, only a sibling that could be the same document counts.
  if (revivesAtMostOnePerScope(type)) {
    const live = siblings.filter((row) =>
      row.id !== target.id
      && isLiveStatus(row.status)
      // The live-unique index for an INVOICE_PAYMENT is per receipt, so a live row of a different
      // payment does not occupy this one's slot.
      && !differentIds.has(row.id)
      && ((isLiveUniqueFollowUpType(type) && !ANCHOR_KEYED_LIVE_UNIQUE_TYPES.has(type)) || couldBeTheSameDocument(type, row.payload, target.payload)))
    if (live.length > 0) {
      return {
        action: 'refuse',
        tokenCount: new Set(live.map((row) => row.effectiveToken)).size,
        reason: `Another entry for ${reference} is already queued or has posted (${live
          .map((row) => `${row.id} ${row.status}`).join(', ')}). Only one live entry per document `
          + 'is allowed, so this row was left failed. Let the live one finish, then retry this if '
          + 'it is still needed.',
      }
    }
  }

  if (!moneyMoving) return { action: 'allow' }

  // Rule 3. Unambiguous is not the same as safe: the remote's deduplication window has closed by
  // the time anyone clicks retry, so the ledger itself has to say this attempt is not in it.
  //
  // A target whose own body is too incomplete for its connector to have built a request is exempt:
  // it provably never posted, so there is nothing to duplicate, and refusing it for want of
  // evidence about a call that was never made would be a refusal with no hazard behind it. It will
  // simply fail the same way again, which is visible and harmless.
  if (!couldHaveReachedTheLedger(type, target.payload)) return { action: 'allow' }

  const targetAttempt = describeAttempt(type, target.payload, settlementMarkerFor(target.effectiveToken))
  const checked = params.operatorLedgerChecks
    ? classifyLedgerSettlementWithOperatorChecks(
      targetAttempt,
      judgedLedger,
      ledgerCheckScopeForPost({ type, connector: params.operatorLedgerChecks.connector, attemptSyncLogId: target.id, postingPayload: target.payload }),
      params.operatorLedgerChecks.checks,
    )
    : null
  const settlement = checked ? checked.verdict : verdictFor(target)
  if (settlement.outcome === 'present') {
    return {
      action: 'refuse',
      tokenCount: tokens.size,
      reason: `The accounting connector already holds a settlement of ${settlement.detail} against `
        + `the document for ${reference}, which matches what this attempt sent. It may have `
        + 'committed before its response was lost, so retrying could post a second payment. Check '
        + 'the ledger and resolve this row by hand.',
    }
  }
  if (settlement.outcome === 'unknown') {
    return {
      action: 'refuse',
      cause: 'ledger-unknown',
      tokenCount: tokens.size,
      reason: `IMS could not establish whether the attempt for ${reference} already reached the `
        + `ledger (${settlement.reason}). A manual retry is too late for the remote to deduplicate `
        + 'it, so retrying could post a second payment. Check the ledger for an existing payment '
        + 'against this document before acting.'
        + (checked?.remedy
          ? ` ${describeLedgerCheckRemedy(checked.remedy, describeAttemptForLedgerCheck({
            syncLogId: target.id,
            status: 'FAILED',
            amount: targetAttempt.amount === null ? null : targetAttempt.amount.toFixed(),
            currency: targetAttempt.currency,
            date: targetAttempt.date,
            marker: settlementMarkerFor(target.effectiveToken),
          }), 'post')}`
          : ''),
    }
  }

  return { action: 'allow' }
}

/**
 * Split one scope's ALLOWED candidates into the row to revive and the rows that must wait.
 *
 * "Retry All" put every allowed id into a single `updateMany`. Two FAILED INVOICE_PAYMENT rows
 * sharing a token are both allowed — correctly, they are not ambiguous — but reviving both makes
 * two live rows in one scope: PostgreSQL rejects the statement on the partial unique index, and
 * because the statement is atomic NOTHING in that bulk retry is reset, including unrelated safe
 * scopes (Codex review). For BILL_PAYMENT, which the index does not cover, the same input simply
 * posts two supplier payments.
 *
 * `allowed` must arrive OLDEST FIRST. The oldest postable row is chosen for the same reason
 * `planFollowUpEnqueue` pins the oldest postable body: under a shared token the remote returns
 * the request that reached it first, so any other body would record a settlement the ledger never
 * made. A row too incomplete to post is never the canonical one — it would strand the scope
 * behind a request that can only fail.
 */
export function selectRevivableCandidates<T extends { id: string; payload: unknown }>(
  type: string,
  allowed: T[],
): { revive: T[]; deferred: T[] } {
  if (!revivesAtMostOnePerScope(type) || allowed.length <= 1) return { revive: allowed, deferred: [] }
  const canonical = allowed.find((row) => couldHaveReachedTheLedger(type, row.payload)) ?? allowed[0]!
  return { revive: [canonical], deferred: allowed.filter((row) => row.id !== canonical.id) }
}

/** The message a deferred row gets, so an operator is never left with a silent no-op. */
export function deferredRevivalReason(reference: string, kept: string): string {
  return `Only one entry for ${reference} can be queued at a time, so ${kept} was re-queued and the `
    + 'others were left failed. Retry them once it has finished if they are still needed.'
}

/**
 * The token a row actually posted under.
 *
 * Connector-specific ON PURPOSE: Xero's payment branches ignore the generic queue's
 * `_idempotencyKey` and derive from the row id, so the token is the stamped follow-up key when one
 * is present and the row id otherwise.
 */
export function effectiveTokenFor(
  connector: AccountingConnectorId,
  row: { id: string; payload: unknown },
): string {
  const stamped = readFollowUpIdempotencyKey(row.payload)
  if (stamped) return stamped
  return row.id
}

export { FOLLOW_UP_IDEMPOTENCY_KEY }
