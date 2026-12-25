import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import type { Prisma } from '@/app/generated/prisma/client'
import { isUniqueConstraintViolation, uniqueConstraintFields } from '@/lib/db/prisma-unique-violation'
import { UNCLAIMED_ATTEMPT_REVISION } from '@/lib/domain/accounting/sync-log-attempt'
import type { AccountingEventStatus } from '@/lib/domain/accounting/accounting-event-types'
import type { MirroredEventWriteGuard } from '@/lib/domain/accounting/accounting-event-mirror'
// From the LEAF module, not from accounting-event-mirror: this file is imported by suites that
// replace that module with a partial mock, under which a value import of it would be `undefined`.
import { ATTEMPT_SETTLED_VOID_BASIS } from '@/lib/domain/accounting/accounting-event-void-basis'
import { CONFIRMED_POST_BASES, OPERATOR_ASSERTION_POST_BASIS } from '@/lib/domain/accounting/accounting-event-post-basis'

/**
 * o3d-nf9i + o3d-osl8 item 2 — OPERATOR SETTLEMENT of an AccountingSyncLog row the system cannot
 * resolve for itself.
 *
 * WHAT THE OPERATOR IS DOING. Asserting a fact about the OUTSIDE world that IMS has no way to
 * check, and having that assertion recorded with their name on it:
 *
 *   { outcome: 'POSTED',     externalTransactionId }  ->  SYNCED, the document id recorded
 *   { outcome: 'NOT_POSTED', reason? }                ->  CANCELLED, no document id written
 *
 * It is NEVER an automatic reclassification. Nothing in this module infers an outcome from
 * errorMessage, age or retryCount — o3d-h2wx established that errorMessage carries no provenance
 * (both connectors overwrite `HTTP nnn` with the remote system's own text), so the only sound
 * source of the fact is a human who looked in the ledger. Where the claim cannot be computed, this
 * module states what is known and prescribes nothing.
 *
 * WHY IT COULD NOT BE BUILT BEFORE, AND WHAT CHANGED.
 *
 *   Two adversarial rounds on the parked branch o3d-nf9i-settlement-action killed it on the same
 *   defect, once for PROCESSING and once for FAILED: status is not an attempt identity. Every path
 *   returns a row to a status it already held — `retryFailed*` drives FAILED -> PENDING -> FAILED,
 *   the stale-claim reclaim drives PROCESSING -> PROCESSING — so a compare-and-swap on (id, status)
 *   can land an operator's conclusion about attempt N on attempt N+1. The remedy re-opened the
 *   stranded-document hole the order delete guard exists to close.
 *
 *   o3d-e2mz is that missing identity: `AccountingSyncLog.attemptRevision`, bumped by the processor
 *   on every claim and compare-and-swapped in its writeback, with the fence itself in
 *   lib/domain/accounting/sync-log-attempt.ts. This module does NOT re-derive it — it is the
 *   caller. `applyFencedAttemptDecision` owns every refusal about WHICH ATTEMPT a decision lands on
 *   (ROW_MISSING / UNFENCED_ATTEMPT / ATTEMPT_MOVED / STATUS_MOVED); this module owns only WHAT MAY
 *   BE ASSERTED about a row — its status, its type, and the post evidence it already carries.
 *
 * WHY PROCESSING IS SETTLEABLE NOW, having twice been ruled out.
 *
 *   The objection was concrete: a worker claims the row, issues the remote call, the operator looks
 *   in the ledger, correctly sees nothing YET, asserts NOT_POSTED, the row goes CANCELLED, the
 *   delete guard stops blocking, the order is hard-deleted — and then the call lands, stranding a
 *   document nothing in IMS can explain.
 *
 *   Under o3d-e2mz the Xero processor closes that ending on its own side. When its writeback loses
 *   the fence it does not discard what it learned: `recordPostedDocumentEvidence` writes the
 *   external id onto the row anyway (its only precondition is that the row names no document yet),
 *   and the delete guard blocks on `externalTransactionId != null` WHATEVER the status — see
 *   lib/domain/sales/order-delete-guard.ts, where a row with an id ranks as "already POSTED" ahead
 *   of any status test. So the two possible endings are:
 *
 *     • nothing posted  -> the row stays CANCELLED with no id. Since o3d-1e7sl (C1) that does NOT make
 *       the order deletable: the delete guard reads an operator's NOT_POSTED as ASSERTED_NOT_POSTED, a
 *       claim and not proof, and keeps blocking (cancel the order instead); or
 *     • something posted -> the connector stamps the document id onto the CANCELLED row and raises
 *       an ERROR naming it, the order stays undeletable, and the operator's assertion is visibly
 *       contradicted by evidence rather than silently believed.
 *
 *   That is the settled rule "verified evidence outranks an unverifiable assertion", implemented on
 *   both sides. It does not make settling an in-flight attempt free — the operator can still be
 *   wrong — it makes being wrong DETECTED and non-destructive, which is the most a settlement UI
 *   can honestly offer.
 *
 * WHAT IS STILL REFUSED, and none of it is arbitrary: see SETTLEABLE_ACCOUNTING_SYNC_STATUSES
 * (PENDING, SYNCED, CANCELLED), settleableSettlementOutcomes (DAILY_BATCH_*), and the fence's own
 * UNFENCED_ATTEMPT — which is what refuses a row of a connector whose processor stamps no attempt
 * revision, because its rows therefore stay at 0.
 *
 * THAT IS A QUALIFIED STATEMENT AND IT MUST STAY ONE (round 4, Codex HIGH). It is NOT true that
 * such a row can never be settled: `unclaimable` (below) is a fact about the INSTALLATION, and
 * a row that is neither on the active connector nor reachable by any claim path becomes
 * settleable BY ADOPTION, with the stranded-rows banner rendering the control for it. Writing the
 * refusal as an absolute anywhere it is read by an operator (see
 * lib/domain/accounting/unrecorded-posted-document.ts) hides the only per-row remedy that exists.
 *
 * AND THE QUALIFICATION IS NOT "NOT THE ACTIVE CONNECTOR" (round 5, Codex HIGH #1). Round 4 wrote
 * that `describeStrandedSyncRow` passes `unclaimable` unconditionally for every row on a non-active
 * connector, and it did — which made adoption available while that connector's manual Sync button
 * could still reclaim the row, because that action gates on `<connector>_sync_enabled` alone and
 * never resolves the active connector. The precondition now lives in one place,
 * `isStrandedRowUnclaimable` (sync-row-claimability.ts): NOT the active connector AND that
 * connector's sync toggle off. Loosening it back to half of that re-opens a settled row to the very
 * next press of a button any `sync` holder can reach.
 *
 * Pure functions only, so the decision — which statuses are settleable, the data patch per outcome,
 * the mirror guard, and the refusal vocabulary — is unit-testable without a database, exactly as
 * connector-orphans.ts and stranded-sync-rows.ts are.
 */

/**
 * The statuses an operator may settle.
 *
 *   FAILED      terminal-looking but ambiguous (o3d-ju8t): both processors make the REMOTE CALL
 *               BEFORE persisting SYNCED and the externalTransactionId, so an exception in that
 *               writeback window terminalises the row FAILED with a real document in the ledger.
 *               A FAILED row is therefore NOT proof that nothing posted, which is precisely why it
 *               blocks the hard delete and why only a human who looked can resolve it.
 *
 *   PROCESSING  a claim that will never be released — its connector was retired, so no processor
 *               will ever pick it up again (o3d-osl8). Settleable because losing the race is now
 *               detected and non-destructive on the Xero side; see the module comment.
 *
 * PENDING is excluded: nothing was ever sent, so there is no ambiguity to settle, and the ordinary
 * sweeps own it — cancelPendingSalesInvoiceSyncForOrder and cancelOrphanedAccountingSyncRows both
 * retire PENDING rows without a human asserting anything. Offering it here would give an operator a
 * second way to abandon work the system abandons correctly by itself.
 *
 * SYNCED and CANCELLED are excluded because they are already recorded outcomes. Re-settling one
 * would let this action rewrite a recorded fact, which is the one thing an audited assertion must
 * never be able to do.
 *
 * NOTE THE FOOTGUN. There are two other exported constants called LIVE_ACCOUNTING_SYNC_STATUSES:
 * app/actions/accounting-sync.ts's is ['PENDING','PROCESSING'] (what a processor can still claim)
 * and lib/domain/sales/order-delete-guard.ts's is ['PENDING','PROCESSING','SYNCED','FAILED'] (what
 * blocks a hard delete). Neither is the settleable set, so this module defines its own rather than
 * importing either and silently inheriting the wrong membership.
 */
export const SETTLEABLE_ACCOUNTING_SYNC_STATUSES = ['FAILED', 'PROCESSING'] as const

export type SettleableAccountingSyncStatus = (typeof SETTLEABLE_ACCOUNTING_SYNC_STATUSES)[number]

/** Terminal statuses — recorded outcomes, never re-openable from here. */
const TERMINAL_ACCOUNTING_SYNC_STATUSES = new Set(['SYNCED', 'CANCELLED'])

export function isSettleableAccountingSyncStatus(status: string): status is SettleableAccountingSyncStatus {
  return (SETTLEABLE_ACCOUNTING_SYNC_STATUSES as readonly string[]).includes(status)
}

/**
 * Whether a row carries an attempt a decision can be tied to at all.
 *
 * Delegates to the fence's own constant rather than re-stating "greater than zero": revision 0
 * means "no processor participating in the fence has ever claimed this row", and that is the fence's
 * definition to own, not this module's. Used by the UI to disable the control with a reason instead
 * of offering a button whose only possible answer is UNFENCED_ATTEMPT.
 */
export function isFencedAttemptRevision(attemptRevision: number | null | undefined): boolean {
  return typeof attemptRevision === 'number' && attemptRevision !== UNCLAIMED_ATTEMPT_REVISION
}

/**
 * A DAILY_BATCH_* row may be settled POSTED, and may NEVER be settled NOT_POSTED.
 *
 * WHY NOT_POSTED IS REFUSED. A daily-batch row is not keyed by an order: it is keyed by
 * `referenceType='DailyBatch'` and a synthetic `<group>-<date>[-digest]` referenceId covering EVERY
 * order staged into that batch. CANCELLED is read as "this batch never posted" by two readers that do
 * not coordinate:
 *
 *   1. the daily-batch RECREATORS, which take the absence of a live batch row as licence to
 *      re-derive and re-post the journal from the staged orders, and
 *   2. lib/domain/sales/order-delete-guard.ts, whose `daily_batch_staged` check selects only its
 *      LIVE_ACCOUNTING_SYNC_STATUSES, so a CANCELLED batch row blocks nothing.
 *
 * Settling one NOT_POSTED opens that race: the recreator reads the staged orders, the delete guard
 * sees only the CANCELLED row and permits the hard delete, and the recreator then posts a journal
 * containing the deleted order's amount — an amount nothing in IMS can now explain, in a journal
 * nothing can un-post. The attempt fence does not help here: it fences the ROW against a competing
 * writer, and this race is between two OTHER subsystems reading the row's status.
 *
 * WHY POSTED IS NOT THAT, AND IS SAFE (o3d-jit6, Codex r1 finding 3). Every sentence above is about
 * CANCELLED. A POSTED settlement writes SYNCED plus the document id, and SYNCED is a LIVE status to
 * both of the readers named: it is in `LIVE_DAILY_BATCH_STATUSES`, so `dailyBatchRecreateVerdict`
 * BLOCKS the recreate outright, and it is in the delete guard's live set, so the orders staged into
 * the batch stay undeletable. Refusing it does not make the system safer — it makes it stuck.
 *
 * AND THE STUCK STATE IS REAL, WHICH IS WHY THIS CHANGED. o3d-jit6's dispatch fence refuses a manual
 * journal whose create is on record with no document id, and the eighteen ManualJournal types include
 * six DAILY_BATCH ones. That refusal's remedy is "record the journal's id against this row". A FAILED
 * daily-batch row is revived to PENDING by `resetFailedDailyBatchLogs` on every daily run, so it
 * refuses, fails and revives for ever; and while it lives it BLOCKS its own batch's recreate. With no
 * POSTED settlement there was no exit at all — which is the o3d-s36z lesson (a refusal whose remedy
 * cannot be performed is not a remedy) reappearing one branch later.
 */
export const DAILY_BATCH_SYNC_TYPE_PREFIX = 'DAILY_BATCH_'

export function isDailyBatchSyncType(type: string): boolean {
  return type.startsWith(DAILY_BATCH_SYNC_TYPE_PREFIX)
}

/**
 * Which assertions this TYPE admits. Never a permission on its own — status, attempt and the row's
 * own evidence still decide — but the one place the type dimension is expressed, so the write-time
 * refusal and the UI affordance cannot disagree about it.
 */
export function settleableSettlementOutcomes(type: string): readonly SettlementOutcome[] {
  return isDailyBatchSyncType(type) ? ['POSTED'] : ['POSTED', 'NOT_POSTED']
}

/**
 * THE SETTLEMENT BASIS MARKER — how a terminal status was arrived at (o3d-nf9i r3, Codex finding 1).
 *
 * A settled POSTED row is written status=SYNCED with an externalTransactionId. So is a row the
 * connector genuinely posted and confirmed. Until this marker existed the two were the SAME ROW, and
 * every downstream reader that asks "did this post?" answered as though the ledger had confirmed it
 * — laundering an operator's BELIEF into the connector's CONFIRMATION.
 *
 * They are not the same claim, and the difference is exactly the one `exceptions` settled: a verdict
 * must return the answer PLUS its basis, because an answer reached by an unverifiable assertion is a
 * materially weaker claim than the same answer reached from a confirmation, and a caller acting on
 * the weak one must be able to name which it got.
 *
 * WHAT IS ACTUALLY UNVERIFIED, concretely, and why a number is not a substitute. The operator types
 * a document id. IMS makes no call, reads no document, and compares no figure — a settled row's
 * `payload.amount` is still only what IMS INTENDED to send. Xero accepts a payment smaller than the
 * invoice as a PART payment and returns a perfectly good payment id, so an asserted INVOICE_PAYMENT
 * can name a real document that settles a fraction of the invoice while IMS's two local numbers
 * agree with each other. `settlementStatus` compares exactly those two local numbers, so a
 * MONETARY-ONLY COMPARISON MUST FAIL CLOSED on an asserted row: see lib/domain/accounting/
 * settlement-status.ts, which refuses to return SETTLED for one whatever the amounts say.
 *
 * WHO READS IT (r2, Codex finding 2 added the last two). `settlementStatus` refuses to return a clean
 * SETTLED from a monetary-only comparison; the back-reference sweep refuses to stamp an asserted id
 * onto a sale; `dailyBatchRecreateVerdict` still blocks the recreate but REPORTS the batch instead of
 * skipping it silently; and the order delete guard still refuses the delete but under its own blocker
 * code, with a message that does not claim the document exists.
 *
 * Written on BOTH outcomes, not only POSTED. "Nothing posted because a human looked" is a weaker fact
 * than "nothing posted because the connector never got a document id", and since o3d-1e7sl no reader
 * treats the two alike: the delete guard, the enqueue's work slot, the follow-up ambiguity set and
 * retention all read the NOT_POSTED settlement as ASSERTED_NOT_POSTED (ledger-standing.ts), i.e. it may
 * have reached the ledger.
 *
 * NULL is the connector's own writeback and needs no marker: absence of an assertion IS the
 * confirmation case, and back-filling every historical row to say so would be a write with no
 * information in it.
 */
export const OPERATOR_ASSERTION_SETTLEMENT_BASIS = 'OPERATOR_ASSERTION'

/**
 * o3d-psvi r3 (Codex MEDIUM) — THE OTHER OPERATOR-DRIVEN STATUS WRITE ON THIS TABLE.
 *
 * `releaseRetiredAccountingSyncRowForLiveSale` moves a row the sweep retired back to SYNCED so the
 * repair sweep can finish it. That write is made BY AN OPERATOR, and the retirement it undoes is
 * reachable from EITHER SYNCED or FAILED without recording which — so the released row's SYNCED is
 * not, and cannot be, a restatement of what the connector said. Left unmarked it is
 * indistinguishable from a connector writeback, and this column exists precisely so that a status
 * an operator reached is never read as one the connector reached.
 *
 * IT IS NOT `OPERATOR_ASSERTION`, and the difference is what the two words mean rather than who
 * pressed the button:
 *
 *   • OPERATOR_ASSERTION means the DOCUMENT EVIDENCE came from a human — a document id typed in
 *     after looking at a screen, with no call made and no figure compared. Every reader that fails
 *     closed on this basis does so about the ID: `settlementStatus` will not call a monetary-only
 *     comparison settled, the back-reference sweep will not stamp the id onto a sale or build a
 *     PDF/PAYMENT from it, the delete guard will not claim the document exists.
 *   • OPERATOR_RELEASE means the row's STATUS was reached by an operator while the document id on
 *     it is the CONNECTOR's own. The release refuses an asserted row outright
 *     (`describeCancelledSaleRelease`), so this basis can only ever sit on connector-issued
 *     evidence.
 *
 * Folding the second into the first would therefore be a bug, not extra caution: it would make the
 * sweep refuse to repair the very row the release exists to hand it, which is the "remedy nothing
 * performs" failure this issue is named for. `isOperatorAssertedSettlement` is consequently FALSE
 * for it, and every existing reader behaves exactly as it did for NULL — what changes is that the
 * fact is now RECORDED and a reader that wants it can ask for it.
 */
export const OPERATOR_RELEASE_SETTLEMENT_BASIS = 'OPERATOR_RELEASE'

/**
 * o3d-f709 (D4) - THE BASIS FOR A CANCELLATION IMS ITSELF VERIFIED AGAINST THE LEDGER.
 *
 * Written, in the same UPDATE as the CANCELLED status, by exactly the three paths that retire a
 * registration AFTER ASKING the accounting system and being told the payment is gone:
 *
 *   `buildVerifiedReversalData`          - deletePayment "Reverse in ledger and delete": Xero was
 *                                          asked and answered DELETED for the payment id.
 *   `buildAssertedReversalData`          - the same, for an UNDECIDED row whose payment id the
 *                                          operator supplied and Xero confirmed was on this invoice
 *                                          and DELETED.
 *   `retireBillPaymentRegistrationsReversedInLedger` - the payment poller, in the transaction that
 *                                          clears paidAt, having just read the bill back from the
 *                                          ledger and proved the reversal.
 *
 * It is the only way, besides the orphan sweep's `abandonedBeforeRemoteCall`, for a CANCELLED row to
 * read as PROVEN not posted (ledger-standing.ts, truth-table row 5) - and unlike the sweep's flag it
 * is valid whether or not the row names a document: a verified reversal is "the payment existed and
 * was undone", which is precisely a CANCELLED row that keeps its id.
 *
 * It is NOT an operator claim: OPERATOR_ASSERTION means a person said so; this means the connector
 * answered.
 */
export const VERIFIED_REVERSAL_SETTLEMENT_BASIS = 'VERIFIED_REVERSAL'

/**
 * THE BASIS OF A CANCELLED ROW IMS ITSELF CHECKED AGAINST THE LEDGER AND WAS TOLD THERE IS NO SUCH DOCUMENT.
 *
 * Written by exactly one writer (`verifyAbsentInAccountingSystem`, lib/domain/accounting/verify-absent.ts), over a CANCELLED row that names
 * no document and whose standing was ASSERTED_NOT_POSTED (an operator said "not posted") or UNKNOWN (retired with no pre-call proof), in the
 * SAME compare-and-swap as the stamp. The ledger was asked read-only, by the number the row's own stored request carries, and answered
 * DEFINITIVELY that no document holds it.
 *
 * It is a ledger answer, not an operator claim (OPERATOR_ASSERTION) and it is not a statement about what IMS did (HELD_SHADOW): it is the one
 * thing that turns an unproven cancelled row into PROVEN_NOT_POSTED after the fact. It is "as of the lookup instant", recorded in the audit
 * row; a request that was already on the wire and lands later is the residual window, stated in verify-absent.ts.
 *
 * Valid only on CANCELLED with no document id (ledger-standing.ts row 5b). On any other shape it reads UNKNOWN.
 */
export const VERIFIED_ABSENT_SETTLEMENT_BASIS = 'VERIFIED_ABSENT'

/**
 * THE BASIS OF A ROW THAT IS A SHADOW (lib/security/producer-disposition.ts): IMS WOULD HAVE QUEUED THIS POSTING AND DID NOT.
 *
 * Written, at CREATE, together with status CANCELLED, no document id and `abandonedBeforeRemoteCall` true, by the one
 * writer that makes such a row (`createAccountingSyncLogRow`, when the producer-side hold says SHADOW). It is a
 * statement about IMS ONLY: no outbox job ever existed for it, it was never claimable, and no transport call can have
 * been made for it. It says nothing about whether the owner of the operation (Xeroom, Qoblex's own integration, an
 * operator) posted the document.
 *
 * It is NOT an operator claim and NOT a connector confirmation, so it is its own basis: a reader that sees it reads the
 * row as SHADOW_NOT_SENT_BY_IMS (ledger-standing.ts: not sent by IMS, not proof of absence) and never as a posting. A HELD_SHADOW row with a document id, or
 * with any status other than CANCELLED, is not a shadow this build wrote and reads UNKNOWN.
 */
export const HELD_SHADOW_SETTLEMENT_BASIS = 'HELD_SHADOW'

/**
 * THE BASIS OF A JOURNAL ROW AN OPERATOR CHECKED IN THE LEDGER, ON THE RECORD (the audited "verified in ledger" action).
 *
 * Written by exactly one writer (`confirmJournalVerifiedInLedger`, lib/domain/accounting/journal-verified-in-ledger.ts), only over a
 * journal-type row (JOURNAL_PAYLOAD_SYNC_TYPES) and only together with an AccountingJournalConfirmation row that names who, when, the
 * amount the operator read off the journal and the Xero document number. It is NOT OPERATOR_ASSERTION: that is a typed id nobody has
 * checked; this is a typed id plus a stated amount that equals the journal IMS queued, recorded against a person. It is not a connector
 * confirmation either (IMS still never read the journal), which is why it has its own word. Valid only on a SYNCED row that names a
 * document (ledger-standing.ts row 3b); on any other shape it reads UNKNOWN.
 */
export const OPERATOR_CONFIRMED_SETTLEMENT_BASIS = 'OPERATOR_CONFIRMED'

export type SettlementBasis =
  | 'CONNECTOR_CONFIRMED'
  | 'OPERATOR_CONFIRMED'
  | 'OPERATOR_ASSERTION'
  | 'OPERATOR_RELEASE'
  | 'VERIFIED_REVERSAL'
  | 'VERIFIED_ABSENT'
  | 'HELD_SHADOW'
  /** A non-null value this build does not recognise. FAILS CLOSED: never read as a confirmation. */
  | 'UNKNOWN'

/**
 * The basis a row's recorded outcome rests on. Reads the column rather than the errorMessage text:
 * o3d-h2wx established that errorMessage carries no provenance — both connectors overwrite it with
 * the remote system's own words — so a settlement note is not something a reader may key on.
 *
 * o3d-f709 (D4): a non-null value that is not one of the three written bases USED TO READ AS
 * CONNECTOR_CONFIRMED - the one answer that means "the connector told us". A typo, a value from a
 * newer build or a hand-edited row would therefore have laundered itself into a confirmation. It now
 * reads UNKNOWN, which no reader treats as a confirmation. NULL is the connector's own writeback and
 * stays CONNECTOR_CONFIRMED.
 */
export function settlementBasisOf(settlementBasis: string | null | undefined): SettlementBasis {
  if (settlementBasis === null || settlementBasis === undefined) return 'CONNECTOR_CONFIRMED'
  if (settlementBasis === OPERATOR_ASSERTION_SETTLEMENT_BASIS) return 'OPERATOR_ASSERTION'
  if (settlementBasis === OPERATOR_RELEASE_SETTLEMENT_BASIS) return 'OPERATOR_RELEASE'
  if (settlementBasis === VERIFIED_REVERSAL_SETTLEMENT_BASIS) return 'VERIFIED_REVERSAL'
  if (settlementBasis === VERIFIED_ABSENT_SETTLEMENT_BASIS) return 'VERIFIED_ABSENT'
  if (settlementBasis === HELD_SHADOW_SETTLEMENT_BASIS) return 'HELD_SHADOW'
  if (settlementBasis === OPERATOR_CONFIRMED_SETTLEMENT_BASIS) return 'OPERATOR_CONFIRMED'
  return 'UNKNOWN'
}

/** Whether an operator checked this journal row in the ledger on the record (see OPERATOR_CONFIRMED_SETTLEMENT_BASIS). */
export function isOperatorConfirmedSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'OPERATOR_CONFIRMED'
}

export function isOperatorAssertedSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'OPERATOR_ASSERTION'
}

/** Whether this row's STATUS was reached by an operator release rather than by the connector. */
export function isOperatorReleasedSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'OPERATOR_RELEASE'
}

/** Whether IMS verified this row's cancellation against the ledger (see VERIFIED_REVERSAL_SETTLEMENT_BASIS). */
export function isVerifiedReversalSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'VERIFIED_REVERSAL'
}

/** Whether IMS verified this row's document ABSENT from the ledger (see VERIFIED_ABSENT_SETTLEMENT_BASIS). */
export function isVerifiedAbsentSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'VERIFIED_ABSENT'
}

/** Whether this row is a shadow IMS recorded instead of queuing the posting (see HELD_SHADOW_SETTLEMENT_BASIS). */
export function isHeldShadowSettlement(settlementBasis: string | null | undefined): boolean {
  return settlementBasisOf(settlementBasis) === 'HELD_SHADOW'
}

export type SettlementOutcome = 'POSTED' | 'NOT_POSTED'

export type SettlementAssertion =
  | { outcome: 'POSTED'; externalTransactionId: string }
  | { outcome: 'NOT_POSTED'; reason?: string }

export type SettlementRefusalCode =
  | 'pending_not_settleable'
  | 'already_terminal'
  /**
   * A status that is neither settleable, nor PENDING, nor terminal.
   *
   * UNREACHABLE FROM `refuseSettlement` (round 4, Codex LOW), and that is stated rather than left to
   * be discovered: that function is only ever handed a row READ FROM THE DATABASE, and
   * `AccountingSyncStatus` has exactly five members — PENDING, PROCESSING, SYNCED, FAILED,
   * CANCELLED — all five of which are answered by the three branches above it. It exists for the
   * ACTION's pre-read check, where `observedStatus` arrives from the client as a bare `string` and
   * can be anything at all, and as the arm that keeps the code total if the enum ever grows. Do not
   * write an operator-facing message that promises this code from a database row.
   */
  | 'status_not_settleable'
  | 'daily_batch_not_settleable'
  | 'missing_external_id'
  | 'external_id_conflict'
  | 'contradicts_post_evidence'
  | 'contradicts_mirrored_document'

export type SettlementRefusal = { code: SettlementRefusalCode; message: string }

/** The subset of the row the decision needs. Everything else is carried for audit only. */
export type SettlementRowView = {
  status: string
  /** DAILY_BATCH_* is refused whatever the status — see isSettleableAccountingSyncType. */
  type: string
  externalTransactionId: string | null
}

function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

const PENDING_REFUSAL_MESSAGE =
  'This row is still PENDING: nothing has been sent, so there is nothing to settle. It will be '
  + 'processed, retried, or retired by the ordinary sweeps.'

function describeDailyBatchRefusal(type: string): string {
  return withLedgerCheck(`${type} is a DAILY BATCH row and cannot be settled as NOT POSTED. A batch row is keyed by `
    + 'the batch, not by one order, and CANCELLED reads as "never posted" BOTH to the batch recreators '
    + 'and to the order delete guard. Settling it that way would let an order be hard-deleted while a '
    + 'recreate is already building a journal that still contains that order\'s value. What you CAN do '
    + 'is settle it POSTED with the journal id: that leaves the row SYNCED, which blocks both of those '
    + 'readers, so the recreate stays blocked and the orders stay protected. It is recorded as an '
    + 'ASSERTION rather than as a confirmed post — both readers say so, and the daily run keeps '
    + 'reporting the batch until the journal is confirmed. If the journal is genuinely not in the '
    + 'accounting system, post it there from this '
    + 'row\'s own lines and record that id here — a batch is a finance-level correction, and there is '
    + 'no per-row cancel for one.')
}

/**
 * The refusal an operator gets for a status they may not settle. Exported so the server action can
 * refuse on the SHOWN status — before it reads the row at all — with the same wording the post-read
 * refusal would produce, and so the UI can explain a control it has disabled.
 */
export function describeUnsettleableStatus(status: string): string {
  if (status === 'PENDING') return PENDING_REFUSAL_MESSAGE
  if (TERMINAL_ACCOUNTING_SYNC_STATUSES.has(status)) {
    return `This row is already ${status}. A recorded outcome cannot be re-settled.`
  }
  return `Status ${status} cannot be settled by hand. Only FAILED and PROCESSING rows can.`
}

/**
 * What the operator needs to know BEFORE asserting, for the row in front of them. Facts about what
 * their assertion does and what can still contradict it — deliberately not a recommendation, and
 * deliberately not silence.
 */
export function describeSettlementCaveat(status: string): string | null {
  if (status === 'PROCESSING') {
    return 'This row is PROCESSING: a worker claimed it and its remote call may never have returned. '
      + 'Your assertion is fenced to the attempt shown, so a worker that is still running will lose '
      + 'its writeback rather than overwrite you — but if it DID post, the connector records the '
      + 'document id on this row anyway and the order stays undeletable. Check the accounting system '
      + 'before asserting, and expect to be contradicted if a document turns up.'
  }
  if (status === 'FAILED') {
    return 'A FAILED row is NOT proof that nothing posted: the remote call happens before the result '
      + 'is written down, so a failure here can sit in front of a real document in the ledger. Look '
      + 'the document up before asserting either outcome.'
  }
  return null
}

/**
 * Whether the per-row settlement control applies to a row, and the reason when it does not.
 *
 * ONE implementation, shared by every surface that offers the control — the stranded-row list on a
 * retired connector (o3d-osl8) and the active connector's sync log (o3d-nf9i). Two copies of "which
 * rows get a button" would drift, and the drift would be invisible: a row offered a control it
 * cannot use looks identical to one that works until it is clicked.
 *
 * THREE INDEPENDENT GATES, checked in the order that produces the most useful message:
 *
 *  1. STATUS. Only FAILED and PROCESSING admit an operator assertion. A PENDING row has sent
 *     nothing, so there is nothing to assert about; the sweeps retire it correctly by themselves,
 *     and SYNCED/CANCELLED are already recorded outcomes.
 *  2. TYPE. DAILY_BATCH_* admits POSTED and refuses NOT_POSTED, because CANCELLED — and only
 *     CANCELLED — reads as "never posted" to both the batch recreators and the order delete guard.
 *     This NARROWS the control rather than removing it; see settleableSettlementOutcomes.
 *  3. ATTEMPT. A row at revision 0 carries no attempt an assertion could be fenced to, so
 *     applyFencedAttemptDecision would refuse it as UNFENCED_ATTEMPT. Offering a control whose only
 *     possible answer is a refusal is worse than not offering one, so it is disabled WITH the reason
 *     — permanent for a row of a connector whose processor stamps no revision, and "not claimed yet" for a Xero one.
 *
 * The type gate is a CAVEAT rather than a gate now: a DAILY_BATCH row is settleable exactly as far as
 * its status and attempt allow, for the POSTED assertion only, and the caveat says which half is
 * missing and why.
 *
 * This is a UI AFFORDANCE, not a permission and not a guarantee. Whether an assertion actually lands
 * is decided by applyFencedAttemptDecision at write time against the state then — never by this.
 */
export type SyncRowSettleability = {
  settleable: boolean
  notSettleableReason: string | null
  settlementCaveat: string | null
  /**
   * Which assertions this row admits (o3d-jit6, Codex r1 finding 3). `['POSTED']` for a DAILY_BATCH
   * row, both for everything else. Carried rather than re-derived at the call site so the control the
   * operator is offered and the refusal the server would give are one decision.
   */
  settleableOutcomes: readonly SettlementOutcome[]
  /**
   * True when the only thing letting this row be settled is ADOPTION — it carries no attempt
   * revision, and it is settleable solely because nothing can ever claim it. Carried so the operator
   * is told they are minting the attempt identity rather than naming one they were shown.
   */
  requiresAttemptAdoption: boolean
}

/**
 * ADOPTING A ROW THAT NO PROCESSOR CAN EVER CLAIM (r3, Codex finding 3).
 *
 * Every row that exists today is at revision 0, and revision 0 is `UNFENCED_ATTEMPT`. Left there,
 * this branch's remedy does not exist for a single one of the rows that motivated it: an o3d-osl8
 * stranded row sits on a RETIRED connector, so no processor will ever claim it, so its revision will
 * never leave 0, so it is refused for ever. "Wait for the fence to claim it" is a dead end, and a
 * refusal with no remedy the operator can perform is exactly what this session ruled out.
 *
 * A row on the ACTIVE connector is a different case and needs nothing new: `retryFailed*` returns it
 * to PENDING, the fence-aware processor claims it, and the claim bump makes it attempt 1. That route
 * exists, so adoption is not offered there — it would be a second way to do what the system already
 * does correctly by itself, which is the same objection that keeps PENDING unsettleable.
 *
 * WHY ADOPTING IS SOUND WHERE IT IS OFFERED, given that a compare-and-swap on (id, status) is the
 * very defect the fence was built for. That defect is a defect because ANOTHER WRITER can return the
 * row to a status it already held — `retryFailed*` driving FAILED -> PENDING -> FAILED, the
 * stale-claim reclaim driving PROCESSING -> PROCESSING — so the operator's conclusion about attempt
 * N lands on attempt N+1. Remove every such writer and there is no attempt N+1 to land on: a row
 * whose connector is retired has exactly ONE attempt, the abandoned one in front of the operator,
 * and status is a sufficient identity for a row that can only ever have had one. The adoption is
 * itself a CAS on (id, revision 0, status), so two operators racing produce one winner and one
 * ATTEMPT_MOVED, and a sweep that retires the row first moves its status and refuses the adoption.
 *
 * The caller decides `unclaimable` — it is a fact about the INSTALLATION, not about the row — and
 * it must never be passed for the active connector.
 *
 * BEING OFF THE ACTIVE CONNECTOR IS NOT THAT FACT ON ITS OWN (round 5, Codex HIGH #1). The active
 * connector is resolved from the PLUGIN flags; the manual Sync action for each connector gates on
 * `<connector>_sync_enabled` and never resolves the active connector at all, so a "stranded" row
 * whose sync toggle is still on can be reclaimed by anyone with the `sync` permission pressing that
 * button. `isStrandedRowUnclaimable` in sync-row-claimability.ts is the whole precondition, and
 * both the read model and the settlement action take it from there rather than each deciding.
 */
export function describeAttemptAdoptionCaveat(connector: string): string {
  return `This row carries no attempt revision, so settling it MINTS one: ${connector} is neither the active `
    + `connector nor sync-enabled, so nothing — not the cron, not the manual Sync button — can claim a `
    + `${connector} row, and the attempt in front of you is the only one this row can ever have had. Your `
    + 'assertion is fenced on that — if anything moves the row before you record this, it is refused rather '
    + 'than applied.'
}

export function describeSyncRowSettleability(
  row: {
    status: string
    type: string
    attemptRevision: number | null | undefined
    /**
     * Whether NOTHING that participates in the attempt fence can ever claim this row — true for a
     * row on a retired connector. Absent/false means the ordinary rule applies and revision 0 is
     * refused. See describeAttemptAdoptionCaveat for why this is the whole precondition.
     */
    unclaimable?: boolean
    /**
     * Why adoption was WITHHELD, when the caller evaluated the precondition and it did not hold —
     * used verbatim as `notSettleableReason` instead of the generic active-connector wording
     * (round 5, Codex HIGH #1). A stranded row whose connector can still be swept by the manual
     * Sync button is refused for a reason the active-connector sentence does not describe and whose
     * remedy it does not name, and "there is nothing to do here" is the opposite of the truth for
     * a row the operator can see and cannot clear.
     */
    unclaimableRefusalReason?: string | null
    /** Only used to word the adoption caveat. */
    connector?: string
  },
): SyncRowSettleability {
  const outcomes = settleableSettlementOutcomes(row.type)
  // The type no longer removes the control, it NARROWS it: a DAILY_BATCH row admits POSTED and refuses
  // NOT_POSTED. Stated as a caveat rather than as a missing button, because "you may record the id but
  // you may not cancel it" is the fact the operator has to act on.
  const typeCaveat = outcomes.includes('NOT_POSTED') ? null : describeDailyBatchRefusal(row.type)

  if (!isSettleableAccountingSyncStatus(row.status)) {
    return {
      settleable: false,
      notSettleableReason: describeUnsettleableStatus(row.status),
      settlementCaveat: null,
      settleableOutcomes: outcomes,
      requiresAttemptAdoption: false,
    }
  }
  if (!isFencedAttemptRevision(row.attemptRevision)) {
    // ADOPTION. The row can be settled after all when nothing can ever claim it — otherwise this
    // branch's remedy does not reach the rows it was built for. See describeAttemptAdoptionCaveat.
    if (row.unclaimable) {
      return {
        settleable: true,
        notSettleableReason: null,
        requiresAttemptAdoption: true,
        settleableOutcomes: outcomes,
        settlementCaveat: [typeCaveat, describeAttemptAdoptionCaveat(row.connector ?? 'this'), describeSettlementCaveat(row.status)]
          .filter((part): part is string => !!part)
          .join(' '),
      }
    }
    return {
      settleable: false,
      settlementCaveat: null,
      settleableOutcomes: outcomes,
      requiresAttemptAdoption: false,
      notSettleableReason: row.unclaimableRefusalReason
        ?? 'This row carries no attempt revision, so a decision cannot be tied to the attempt it would be made '
        + 'about and would be refused. It is on the ACTIVE connector, so the fence-aware processor will stamp '
        + 'one the next time it claims the row: retry the row, and settle it once it shows an attempt. Rows on a '
        + 'connector that is retired AND whose sync toggle is off never get one and are settled by adoption instead.',
    }
  }
  return {
    settleable: true,
    notSettleableReason: null,
    requiresAttemptAdoption: false,
    settleableOutcomes: outcomes,
    settlementCaveat: [typeCaveat, describeSettlementCaveat(row.status)]
      .filter((part): part is string => !!part)
      .join(' ') || null,
  }
}

/**
 * Why this row + this assertion must be refused, or null when it may proceed.
 *
 * Evaluated against the row as READ, which is also the view the operator was shown. The attempt
 * fence re-asserts the status AND the attempt at write time, so a row that moves between this read
 * and the write is refused there rather than settled on a stale basis.
 */
export function refuseSettlement(row: SettlementRowView, assertion: SettlementAssertion): SettlementRefusal | null {
  if (row.status === 'PENDING') {
    return { code: 'pending_not_settleable', message: PENDING_REFUSAL_MESSAGE }
  }
  if (TERMINAL_ACCOUNTING_SYNC_STATUSES.has(row.status)) {
    return {
      code: 'already_terminal',
      message: `This row is already ${row.status}. A recorded outcome cannot be re-settled.`,
    }
  }
  if (!isSettleableAccountingSyncStatus(row.status)) {
    return { code: 'status_not_settleable', message: describeUnsettleableStatus(row.status) }
  }
  // Type check AFTER status, and scoped to the ASSERTION: a DAILY_BATCH row is refused the NOT_POSTED
  // half on its type even when its status is otherwise settleable, and the message must name the batch
  // race rather than the status. POSTED is admitted — see settleableSettlementOutcomes for why the
  // race is entirely a property of CANCELLED.
  if (!settleableSettlementOutcomes(row.type).includes(assertion.outcome)) {
    return { code: 'daily_batch_not_settleable', message: describeDailyBatchRefusal(row.type) }
  }

  const existingExternalId = trimmed(row.externalTransactionId)

  if (assertion.outcome === 'POSTED') {
    const asserted = trimmed(assertion.externalTransactionId)
    if (!asserted) {
      return {
        code: 'missing_external_id',
        message:
          'Asserting POSTED requires the external document id from the accounting system. Without it '
          + 'the row records a post that nothing can be reconciled against.',
      }
    }
    // Re-asserting the SAME id is idempotent (a retried click, a lost response). Asserting a
    // DIFFERENT one would overwrite post evidence the row already carries — the only durable
    // pointer at a document in the ledger — so it is refused rather than clobbered.
    if (existingExternalId && existingExternalId !== asserted) {
      return {
        code: 'external_id_conflict',
        message:
          withLedgerCheck(`This row already carries external id ${existingExternalId}. Settling it as ${asserted} would `
          + 'overwrite the only pointer IMS has at the existing document. Reconcile the two in the ledger first.'),
      }
    }
    return null
  }

  // NOT_POSTED against a row that ALREADY carries an external id is a contradiction: the id is post
  // evidence, and verified evidence outranks an assertion the system cannot check. It also would not
  // achieve what the operator wants — per tests/sales-order-delete-guard.test.ts a CANCELLED row
  // that still carries an external id STILL blocks the hard delete (o3d-v7sy), so the order would
  // stay undeletable anyway.
  if (existingExternalId) {
    return {
      code: 'contradicts_post_evidence',
      message:
        withLedgerCheck(`This row already carries external id ${existingExternalId}, which is evidence it DID post. `
        + 'Settle it as POSTED, or reverse the document in the accounting system first.'),
    }
  }
  return null
}

/**
 * The data patch for each outcome. `attemptRevision` is DELIBERATELY absent — the fence sets it, and
 * applyFencedAttemptDecision's parameter type forbids passing it, so a patch that tried to would not
 * compile.
 *
 * ------------------------------------------------------------------------------------------------
 * WHAT TERMINALISING ACTUALLY FREES — o3d-nf9i's own wording is misleading, so read this.
 *
 * The issue says terminalising "frees the partial unique index slot". That is TRUE ONLY OF THE
 * NOT_POSTED (CANCELLED) BRANCH. Both partial unique indexes —
 *   accounting_sync_logs_idempotency_key_uq       (migration 20260424214500)
 *   accounting_sync_logs_followup_live_unique     (migration 20260615000000)
 * carry the predicate `status IN ('PENDING','PROCESSING','SYNCED')`. SYNCED is INSIDE them. So the
 * POSTED branch frees NOTHING: the row moves from outside the index (FAILED/PROCESSING is partially
 * inside) to inside it and OCCUPIES the slot. That is correct semantics, not a bug — "it really did
 * post" means the follow-up is CLOSED, and hasExistingSyncLog counting PENDING/PROCESSING/SYNCED
 * will rightly refuse to enqueue another one.
 * ------------------------------------------------------------------------------------------------
 * WHAT THE NOT_POSTED BRANCH NO LONGER DOES (o3d-f709, C1) — this block used to be headed
 * "LOAD-BEARING SIDE EFFECT ... the intended unblock", and it described the opposite behaviour.
 *
 * Moving a FAILED row to CANCELLED used to REMOVE it from the ambiguity set `enqueueFollowUpSyncLog`
 * gathers, which turned a `refuse` into a `create`/`reuse` for a money-moving type, and it freed the
 * work slot so the same posting could be queued again. That was the settlement action's stated
 * purpose, and its premise was that the assertion was evidence. It is not: a person said "nothing
 * posted" about a ledger IMS did not check, and a lost response, a late webhook and a hand-post all
 * leave the same row. So:
 *
 *   - `planFollowUpEnqueue` REFUSES a money follow-up while a settled-NOT_POSTED row for the same
 *     document stands in the scope;
 *   - the enqueue's already-present check (`classifyPriorAttempts`) reads the row as a BLOCKED work
 *     slot and refuses, instead of raising a replacement;
 *   - `ledgerStanding` reads it ASSERTED_NOT_POSTED: it may have reached the ledger, it is never a
 *     ledger fact, and retention keeps it.
 *
 * What the assertion still does: it records, against the operator's name, that they looked and
 * believed nothing posted - which is useful evidence for the next person - and it retires the row so
 * nothing keeps retrying it. It does NOT release the order for a hard delete any more (o3d-1e7sl: the
 * delete guard reads ASSERTED_NOT_POSTED as may-have-reached-the-ledger and keeps blocking). The
 * operator's way to re-post is to hand-post in the accounting system and mark the posting handled.
 * ------------------------------------------------------------------------------------------------
 */
export function buildSettlementData(
  assertion: SettlementAssertion,
  now: Date,
): Omit<Prisma.AccountingSyncLogUpdateManyMutationInput, 'attemptRevision'> {
  if (assertion.outcome === 'POSTED') {
    return {
      status: 'SYNCED',
      externalTransactionId: assertion.externalTransactionId.trim(),
      syncedAt: now,
      // The connector's own success write clears errorMessage; settlement REPLACES it with the
      // settlement note instead. A SYNCED row that a human vouched for reads very differently from
      // one the connector confirmed, and the sync log shows this column — leaving it blank would
      // make an asserted post indistinguishable from a verified one at a glance. The failure text it
      // replaces is preserved in the activity-log metadata (priorErrorMessage), so nothing is lost.
      errorMessage: settlementNote(assertion),
      // Clear the claim stamp. A settled row must not look claimed afterwards — otherwise the
      // stale-claim reclaim would treat it as a candidate the moment its connector came back.
      processingStartedAt: null,
      // THE BASIS, machine-readable (r3, Codex finding 1). errorMessage above is for a human and
      // carries no provenance a reader may key on; this column is what stops settlement-status.ts
      // reporting an asserted post as a ledger-confirmed settlement.
      settlementBasis: OPERATOR_ASSERTION_SETTLEMENT_BASIS,
    }
  }
  return {
    status: 'CANCELLED',
    // externalTransactionId is DELIBERATELY ABSENT from this patch — not set to null.
    //
    // The delete guard ranks a row with an external id as "already POSTED, needs explicit reversal
    // or credit note" whatever its status, and a CANCELLED row that still carries one STILL BLOCKS
    // the hard delete. So the NOT_POSTED branch must never WRITE an external id — and equally must
    // never CLEAR one, which would destroy real post evidence. refuseSettlement() has already
    // established that this row carries none, so leaving the column untouched leaves it NULL - which
    // is what `ledgerStanding` reads as ASSERTED_NOT_POSTED together with the basis below (it no longer
    // frees the order: o3d-1e7sl). It also leaves the column free for the connector's own fence-loss
    // evidence write to fill in if the call turns out to have landed.
    errorMessage: settlementNote(assertion),
    processingStartedAt: null,
    // Written on the NOT_POSTED branch too. "Nothing posted, a human looked" is a weaker fact than
    // "nothing posted, the connector never got an id", and it is the basis `ledgerStanding` reads to
    // call this row ASSERTED_NOT_POSTED instead of letting it pass as the latter.
    settlementBasis: OPERATOR_ASSERTION_SETTLEMENT_BASIS,
  }
}

/**
 * The patch for a POSTED assertion whose SALE IS CANCELLED (r3, Codex finding 4).
 *
 * The ordinary POSTED patch writes status=SYNCED + externalTransactionId, and that pair IS
 * `repairXeroBackReferences`' candidate shape (`status IN (SYNCED, FAILED) AND
 * externalTransactionId IS NOT NULL AND backReferenceCheckedAt IS NULL`). Handing the sweep that
 * shape for a cancelled order is handing it an instruction to stamp the document id onto the
 * cancelled sale and carry on with its work. o3d-e2mz closed exactly this for the connector's own
 * fence-loss recovery — twice, once for a sale cancelled before its read (r5) and once for a sale
 * cancelled just after it (r6) — and settling by hand reopens it unless settlement writes the same
 * shape the connector does.
 *
 * So the id is still RECORDED — it is real evidence, the delete guard reads
 * externalTransactionId whatever the status, and destroying it would strand the document — but the
 * row is terminalised CANCELLED with no syncedAt, which is outside the sweep's shape. Nothing
 * carries the cancelled sale's work (back-reference, PDF, email, storefront note, PAYMENT) any
 * further.
 */
export function buildCancelledSaleSettlementData(
  assertion: Extract<SettlementAssertion, { outcome: 'POSTED' }>,
  now: Date,
): Omit<Prisma.AccountingSyncLogUpdateManyMutationInput, 'attemptRevision'> {
  void now
  return {
    status: 'CANCELLED',
    externalTransactionId: assertion.externalTransactionId.trim(),
    // Deliberately NOT stamped. syncedAt is "this row reached the ledger as live work"; the document
    // exists but its work is retired, and a syncedAt would make the row read as ordinary success.
    syncedAt: null,
    processingStartedAt: null,
    errorMessage: cancelledSaleSettlementNote(assertion),
    settlementBasis: OPERATOR_ASSERTION_SETTLEMENT_BASIS,
  }
}

export function cancelledSaleSettlementNote(
  assertion: Extract<SettlementAssertion, { outcome: 'POSTED' }>,
): string {
  return `Settled by operator: verified POSTED as ${assertion.externalTransactionId.trim()}, but THE SALE THIS ROW `
    + 'BELONGS TO IS CANCELLED. The document id is recorded — the order delete guard reads it whatever the status '
    + '— and the row is left CANCELLED so no sweep carries the cancelled sale\'s remaining work (back-reference, '
    + 'PDF, email, storefront note, payment) any further. Reverse the document in the accounting system.'
}

/** The free-text note written onto a settled row, in the style of cancel-order-invoice-sync.ts. */
export function settlementNote(assertion: SettlementAssertion): string {
  if (assertion.outcome === 'POSTED') {
    return `Settled by operator: verified POSTED as ${assertion.externalTransactionId.trim()}.`
  }
  const reason = trimmed(assertion.reason)
  // C1 (o3d-1e7sl): a person's NOT_POSTED is an assertion, not proof. The note is what the operator reads
  // beside the row for ever, so it must not say "nothing reached the accounting system" in IMS's voice.
  return 'Settled by operator: recorded as NOT POSTED - an operator\'s assertion; IMS did not check the accounting '
    + `system, so whether anything reached it is UNPROVEN.${reason ? ` ${reason}` : ''}`
}

/**
 * The mirrored accounting-event status that goes with each outcome.
 *
 * Both connectors and lib/domain/accounting/cancel-order-invoice-sync.ts terminalise the mirror
 * whenever they terminalise a sync row, because a PENDING mirror left behind reads to reconciliation
 * as work still owed. Settlement is a terminalisation, so it must do the same or it just moves the
 * stranding one table across.
 *
 * VOID (not FAILED, not CANCELLED — the mirror's own enum) is the mirror's "deliberately abandoned,
 * never posted" state, matching voidMirroredAccountingEventsForOrder.
 */
export function settlementMirrorStatus(outcome: SettlementOutcome): AccountingEventStatus {
  return outcome === 'POSTED' ? 'POSTED' : 'VOID'
}

/**
 * o3d-11rf r2 — WHAT THIS VOID RETIRES, recorded on the event so the enqueue side can tell.
 *
 * ONE ATTEMPT, and only that. The operator asserted that THE ROW THEY SETTLED reached nothing; they
 * were not asked, and did not answer, whether the document is still owed. It usually is.
 *
 * o3d-f709 (C1): this used to continue "settling a row NOT_POSTED is precisely what lets a replacement
 * be enqueued, because `classifyPriorAttempts` reads a CANCELLED attempt as asserting nothing was
 * sent". It no longer does: an operator-settled attempt BLOCKS the work slot, so no replacement is
 * enqueued on it and nothing revives the mirror from it. The basis is kept because a replacement CAN
 * still arrive by another route (a row IMS retired itself, which frees the slot), and the mirror must
 * still tell a retired ATTEMPT from a retired DOCUMENT.
 *
 * That is NOT true of `voidMirroredAccountingEventsForOrder`, which retires the DOCUMENT because the
 * order is cancelled, and the two were indistinguishable on the row until this. See
 * accounting-event-void-basis.ts.
 *
 * `undefined` on the POSTED branch: nothing is being retired, and `updateMirroredAccountingEventStatus`
 * clears the column on any write that does not leave the row VOID.
 */
export function settlementMirrorVoidBasis(outcome: SettlementOutcome): string | undefined {
  return outcome === 'POSTED' ? undefined : ATTEMPT_SETTLED_VOID_BASIS
}

/** The external id to stamp on the mirrored event. Null for NOT_POSTED, for the reasons above. */
export function settlementMirrorExternalId(assertion: SettlementAssertion): string | null {
  return assertion.outcome === 'POSTED' ? assertion.externalTransactionId.trim() : null
}

/**
 * The compare-and-swap the mirror write itself runs under — the fix for the round-2 finding that the
 * ownership read below is not a lock.
 *
 * The ownership read tells the operator (via the audit) who else claims this mirror, but a sibling
 * can post in the window between that read and this write, and no amount of re-reading closes it.
 * Guarding the WRITE does, in both directions:
 *
 *   • settlement VOIDs, then the sibling posts -> the sibling's own unconditional success write sets
 *     POSTED + externalId. Correct final state, and the sibling wins because it has evidence.
 *   • the sibling posts, then settlement VOIDs -> this guard refuses (status is POSTED, externalId
 *     is set), the event keeps its document id, and the audit records `refused` rather than a lie.
 *
 * The POSTED branch is guarded too: an operator recording a document must not silently overwrite a
 * mirror that already names a DIFFERENT one.
 */
export function settlementMirrorGuard(): MirroredEventWriteGuard {
  return {
    statusIn: ['PENDING', 'FAILED'],
    // Post evidence on the mirror is never erased or replaced by an assertion, either way round.
    requireExternalIdNull: true,
  }
}

/**
 * WHEN A REFUSED MIRROR WRITE IS A CONTRADICTION RATHER THAN A NO-OP (r3, Codex finding 2).
 *
 * `settlementMirrorGuard` makes the mirror write a compare-and-swap, and a CAS that does not hold
 * returns `'refused'`. Round 2 treated every refusal the same way — record it in the audit, return
 * the settlement as a SUCCESS — which is how a settlement that recorded document A could come back
 * `success: true` while the mirrored event for the very same logical document names document B. The
 * operator is told their assertion was accepted; the two systems now disagree; nothing refuses.
 *
 * `taxinv` is the same shape and the same verdict: a WRONG document that REPORTED SUCCESS, where the
 * verdict half was worse than the figure. An assertion contradicted by a document IMS already holds
 * must be REFUSED, not annotated.
 *
 * THE LINE IS A DOCUMENT ID, on either side — the same line `refuseSettlement` already draws for the
 * sync row's own externalTransactionId, and for the same reason: an id is the durable pointer at
 * something that exists in the ledger, and post evidence outranks an assertion IMS cannot check.
 *
 *   • NOT_POSTED against a mirror that names ANY document, or that records a POST -> contradiction.
 *   • POSTED as A against a mirror that names B -> contradiction. Two documents for one logical
 *     posting is precisely the state nobody can reconcile afterwards.
 *   • POSTED as A against a mirror that names A -> NOT a contradiction. A retried click, or a lost
 *     response; the guard declines because there is nothing left to write.
 *   • A refusal with NO document on the mirror at all (a VOID event, a POSTED one that never
 *     recorded an id) -> NOT a contradiction. Nothing there outranks anything; the audit records
 *     that the mirror was left alone and the settlement stands.
 *
 * Returns null when the settlement may proceed, so the caller's `if (refusal) rollback` reads the
 * same way as every other refusal in this module.
 */
export type MirroredDocumentView = {
  status: string
  externalId: string | null
  /**
   * o3d-1e7sl (AE4): HOW the mirror came to be POSTED. OPTIONAL so a caller that cannot say reads as
   * UNRECORDED - the sentence then claims nothing about whose word the mirror rests on. It exists so a
   * mirror an operator's typed id made POSTED is not called evidence, or "a posting IMS has written
   * down": IMS wrote down what a person told it.
   */
  postBasis?: string | null
}

/** Whose word a mirrored POSTED event rests on, for the sentences below. */
function mirrorProvenance(mirrored: MirroredDocumentView): 'confirmed' | 'asserted' | 'unrecorded' {
  if ((CONFIRMED_POST_BASES as readonly string[]).includes(mirrored.postBasis ?? '')) return 'confirmed'
  if (mirrored.postBasis === OPERATOR_ASSERTION_POST_BASIS) return 'asserted'
  return 'unrecorded'
}

export function refuseSettlementContradictedByMirror(
  assertion: SettlementAssertion,
  mirrored: MirroredDocumentView,
): SettlementRefusal | null {
  const mirroredId = trimmed(mirrored.externalId)

  if (assertion.outcome === 'NOT_POSTED') {
    const provenance = mirrorProvenance(mirrored)
    // WHOSE WORD (AE4). "evidence it DID post" and "a posting IMS has already written down" are true of a
    // mirror the connector wrote after the ledger answered. They are not true of one an OPERATOR'S typed
    // id made POSTED, whose lines are enqueue-time intent: that is an earlier claim, still unchecked. It
    // still refuses the opposite claim (the two assertions cannot both stand) but says so.
    const basisClause = provenance === 'confirmed'
      ? 'which is evidence it DID post'
      : provenance === 'asserted'
        ? 'which an OPERATOR earlier recorded as posted (an assertion IMS did not verify against the ledger, not a confirmation)'
        : 'whose basis was never recorded (IMS cannot say whether the connector or a person made it POSTED)'
    if (mirroredId) {
      return {
        code: 'contradicts_mirrored_document',
        message:
          withLedgerCheck(`The mirrored accounting event for this row already names document ${mirroredId}, ${basisClause}. `
          + 'Nothing was settled and nothing was changed. '
          + (provenance === 'confirmed'
            ? 'Settle this row as POSTED with that id, or reverse the document in the accounting system first and settle it afterwards.'
            // Not confirmed: the document may not exist, so "reverse it" is conditional on finding it.
            : 'Check that document in the accounting system. If it exists, settle this row as POSTED with that id (or, if it is the wrong '
              + 'document, reverse it there first and settle afterwards); otherwise there is nothing to undo - the mirror\'s '
              + 'record is what is wrong.')),
      }
    }
    if (mirrored.status === 'POSTED') {
      return {
        code: 'contradicts_mirrored_document',
        message:
          'The mirrored accounting event for this row is already recorded as POSTED'
          + `${provenance === 'asserted' ? ' on an operator\'s earlier assertion' : provenance === 'unrecorded' ? ' (how it came to be posted was never recorded)' : ''}, `
          + 'so asserting that nothing posted contradicts that record. Nothing was settled and nothing was '
          + 'changed. '
          + (provenance === 'confirmed'
            ? 'Find the document in the accounting system and settle this row as POSTED with its id, or reverse it there first.'
            : 'Look for the document in the accounting system. If it exists, settle this row as POSTED with its id (or reverse it there '
              + 'first if it is wrong); if there is none, there is nothing to undo - the mirror\'s record is what is wrong.'),
      }
    }
    return null
  }

  const asserted = trimmed(assertion.externalTransactionId)
  if (mirroredId && mirroredId !== asserted) {
    return {
      code: 'contradicts_mirrored_document',
      message:
        `The mirrored accounting event for this row already names document ${mirroredId}, and this settlement `
        + `asserts ${asserted}. Two different documents cannot both be this posting, so nothing was settled and `
        + 'nothing was changed — the row still names whatever it named before. Check BOTH ids in the accounting '
        + `system. If ${mirroredId} is the real one there is nothing to settle. Reverse it there ONLY if it exists and is the wrong `
        + 'document, before recording the other.',
    }
  }
  return null
}

/**
 * THE ONE referenceType WHOSE ROW BELONGS TO A SALE THAT CAN BE CANCELLED (r3, Codex finding 4).
 *
 * Read from o3d-e2mz's SALE_SCOPED_REFERENCE_TYPE, which draws the line for the connector's own
 * fence-loss recovery, and it has to be drawn the same way here or the two disagree about the same
 * row. `referenceId` IS the sales order id for these rows, so the cancellation state is one locked
 * read away. Every other reference resolves to something a sales-order cancellation does not speak
 * for:
 *
 *  • `PurchaseInvoice` / `PurchaseOrder` — a supplier bill; no sale is involved.
 *  • `SalesOrderRefund` (the CREDIT_NOTE rows) — a refund credit note is very often the DIRECT
 *    CONSEQUENCE of the cancellation. Gating it on the order being live would strand exactly the
 *    document the cancellation created: crediting a cancelled sale is right, invoicing it is wrong.
 */
export const SALE_SCOPED_SETTLEMENT_REFERENCE_TYPE = 'SalesOrder'

export function isSaleScopedSettlementRow(referenceType: string): boolean {
  return referenceType === SALE_SCOPED_SETTLEMENT_REFERENCE_TYPE
}

// ---------------------------------------------------------------------------
// MIRROR OWNERSHIP — whose accounting event is it, actually?
// ---------------------------------------------------------------------------

/**
 * MIRROR IDENTITY IS LOGICAL, NOT PER-ROW.
 *
 * buildMirroredAccountingEventIdempotencyKey prefers the payload's own `_idempotencyKey` over the
 * sync-log id, so every ATTEMPT at the same logical document maps to the SAME AccountingEvent; and
 * the legacy `accounting-sync:<connector>:<type>:<ref>:<date>` fallback key is shared across
 * attempts too. Meanwhile a FAILED row can legitimately coexist with a LIVE replacement, because
 * both partial unique indexes on AccountingSyncLog carry `status IN ('PENDING','PROCESSING',
 * 'SYNCED')` — FAILED is OUTSIDE them, so nothing stops a fresh attempt being enqueued alongside it.
 *
 * So settlement resolves ownership first and SKIPS the mirror write when another row owns it. The
 * row's own status change still proceeds — the row IS genuinely settled, and that is the fact the
 * operator asserted. Only the shared mirror is left to its owner, and the skip is recorded in the
 * audit so it is visible rather than silent.
 *
 * THE READ IS SERIALISED BY THE CALLER (o3d-11rf). settleAccountingSyncRow takes the follow-up
 * scope lock on (connector, type, referenceType, referenceId) — the tuple this read filters on —
 * before running it, so a sibling cannot be inserted between the read and the write that follows.
 *
 * This comment used to say the read was "an EXPLANATION, not a fence", with settlementMirrorGuard
 * making a stale answer harmless. That was only ever half true. The guard refuses a VOID against an
 * event that is already POSTED, which covers a sibling that BEATS the settlement; it cannot cover a
 * replacement enqueued AFTER the read, because such a row is PENDING with no external id and so
 * satisfies the guard exactly. The guard is still here and still wanted — it is what keeps the two
 * writes safe in either order — but it is no longer the only thing standing between a live
 * replacement and a VOIDed mirror.
 */
// o3d-1e7sl: WHICH ROWS OWN A MIRROR is `ownsMirroredEvent` in lib/domain/accounting/ledger-standing.ts
// (work slot OR names a document), asked by the caller. This module is the settlement LEAF and must not
// import the standing module (it imports THIS one for its basis constants), so the candidate carries the
// answer rather than the columns it is derived from.

/** Another sync row that may map onto the same mirrored accounting event. */
export type MirrorClaimCandidate = {
  id: string
  status: string
  /** `ownsMirroredEvent(row)`, computed by the caller from the ledger-standing module. */
  ownsMirror: boolean
  /** `namesADocument(row)`: whether the other row carries post evidence of its own. */
  posted: boolean
  /**
   * o3d-1e7sl (D11): the caller's `ledgerStanding(row) === 'ASSERTED_POSTED'` - the document the other row names
   * was TYPED IN by an operator, not verified against the ledger. Optional: absent reads false (the connector's own).
   */
  assertedDocument?: boolean
  /** Every idempotency key the mirror updater would try for that row. */
  mirrorKeys: readonly string[]
}

export type MirrorOwnershipConflict = {
  syncLogId: string
  status: string
  /** Whether the other row is merely live, or carries post evidence of its own. */
  posted: boolean
  /** Whether that post evidence is an operator's typed id (D11) rather than the connector's own. */
  assertedDocument: boolean
  sharedKey: string
}

/**
 * The other row that owns this mirrored event, or null when nothing else claims it.
 *
 * "Owns" = shares a mirror key AND `ownsMirror` (the caller's `ownsMirroredEvent`: holds the work slot -
 * PENDING / PROCESSING / SYNCED - or names a document in any status; a FAILED row with an id is a
 * document that exists, per o3d-ju8t, and an operator-typed id is a claim that one does).
 */
export function findMirrorOwnershipConflict(
  selfMirrorKeys: readonly string[],
  candidates: readonly MirrorClaimCandidate[],
): MirrorOwnershipConflict | null {
  if (selfMirrorKeys.length === 0) return null
  const mine = new Set(selfMirrorKeys)
  for (const candidate of candidates) {
    if (!candidate.ownsMirror) continue
    const sharedKey = candidate.mirrorKeys.find((key) => mine.has(key))
    if (sharedKey) {
      return {
        syncLogId: candidate.id, status: candidate.status, posted: candidate.posted,
        assertedDocument: candidate.assertedDocument === true, sharedKey,
      }
    }
  }
  return null
}

/** The note recorded on the audit row when the mirror write is skipped. */
export function describeMirrorOwnershipSkip(conflict: MirrorOwnershipConflict): string {
  return `Mirrored accounting event left untouched: sync row ${conflict.syncLogId} (${conflict.status}`
    // o3d-1e7sl (D11): "carries post evidence" is true of an id the connector issued. An operator-typed one is
    // a claim that a document exists, not evidence anyone read - say which.
    + `${conflict.posted
      ? (conflict.assertedDocument
        ? ', names a document an operator typed in - an assertion, not verified against the ledger'
        : ', carries post evidence')
      : ''}) maps to the same mirrored event and still owns it. `
    + 'Settling this row does not terminalise a document another attempt is responsible for.'
}

// ---------------------------------------------------------------------------
// Unique-index collisions
// ---------------------------------------------------------------------------

/**
 * The two AccountingSyncLog partial unique indexes a settled row can re-enter.
 * Their predicate is `status IN ('PENDING','PROCESSING','SYNCED')`, so ONLY the POSTED branch can
 * collide with them: NOT_POSTED moves the row to CANCELLED, which leaves both indexes.
 */
const ACCOUNTING_SYNC_LOG_UNIQUE_INDEXES = [
  'accounting_sync_logs_idempotency_key_uq',
  'accounting_sync_logs_followup_live_unique',
]

/**
 * The accounting_events unique constraint on (externalSystem, externalId). A DIFFERENT failure with
 * a DIFFERENT remedy — see below.
 */
const ACCOUNTING_EVENT_EXTERNAL_ID_FIELDS = ['externalSystem', 'externalId', 'accounting_events_externalSystem_externalId_key']

export type SettlementUniqueConflictKind = 'live_row_conflict' | 'external_id_already_mirrored'

export type SettlementUniqueConflict = { kind: SettlementUniqueConflictKind; message: string }

/**
 * Translate a P2002 raised by a settlement into something an operator can act on — or return null,
 * which means "this is not a collision this action understands" and the caller must rethrow.
 *
 * ROUND 2, FINDING 3 — WHY THIS IS TWO CASES AND NOT ONE. The previous attempt caught P2002 around
 * the whole POSTED transaction and reported ONE message: "another LIVE sync row already holds this
 * row's identity". But that transaction also contains the MIRROR write, and AccountingEvent uniquely
 * constrains (externalSystem, externalId). An operator asserting a document id that is already
 * mapped to another event therefore hit the same catch and was told a live SYNC ROW held their
 * identity — the wrong cause, with a remedy ("resolve that live row") that cannot fix a duplicate
 * event mapping. The two are distinguished by the constraint the database actually named:
 *
 *   • an AccountingSyncLog partial index -> a live sibling row holds this row's identity;
 *   • accounting_events (externalSystem, externalId) -> that DOCUMENT ID is already recorded against
 *     another accounting event, which usually means it is the wrong id, or that the document has
 *     already been reconciled against a different row.
 *
 * Anything else returns null and is rethrown rather than dressed up as either.
 */
export function describeSettlementUniqueConflict(error: unknown): SettlementUniqueConflict | null {
  if (!isUniqueConstraintViolation(error)) return null
  const fields = uniqueConstraintFields(error)
  if (!fields) return null

  if (fields.some((field) => ACCOUNTING_EVENT_EXTERNAL_ID_FIELDS.includes(field))) {
    return {
      kind: 'external_id_already_mirrored',
      message:
        'That document id is already recorded against a DIFFERENT accounting event, so this row was not '
        + 'settled and nothing was changed. Either the id belongs to another document, or this document '
        + 'has already been reconciled against another sync row — check which in the accounting system '
        + 'before asserting it here.',
    }
  }

  if (fields.some((field) => ACCOUNTING_SYNC_LOG_UNIQUE_INDEXES.includes(field))) {
    return {
      kind: 'live_row_conflict',
      message:
        'Another LIVE sync row already holds this row\'s identity, so recording this one as SYNCED '
        + `collided with it (${fields.join(', ')}). Nothing was changed — the whole settlement rolled back. `
        + 'Resolve that live row first (let it finish, or settle it), then settle this one. IMS will not '
        + 'cancel it for you: it may be a real attempt that is still running.',
    }
  }

  // A unique violation this action does not recognise. Reporting it as either of the above would be
  // a guess about a money path; the caller rethrows so it surfaces as the fault it is.
  return null
}
