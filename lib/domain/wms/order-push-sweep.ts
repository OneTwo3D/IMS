import { WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX, withdrawnCancelIntentOf } from './withdrawn-cancel-text'
import { mergeHoldMaintenanceNote, runMergeHoldMaintenanceSafe, type MergeHoldMaintenanceNote } from '@/lib/domain/wms/merge-hold-port'
import { mergeCandidateNote, runMergeCandidateDetectionSafe, type MergeCandidateNote } from '@/lib/domain/wms/merge-candidates'
import { randomUUID } from 'node:crypto'
import { lineExpandsBeyondItself } from '@/lib/fulfillment/despatch-quantity-check'
import { parseFulfillmentRequirementSnapshot } from '@/lib/products/fulfillment-requirement-snapshot'
import { isOutboundWriteHeldText } from '@/lib/security/outbound-write-hold-constants'
import { isOutboundWriteHeldError } from '@/lib/security/outbound-write-grant'
import { STORE_CREDIT_PUSH_WITHHELD_REASON, storeCreditPushMustBeWithheld } from '@/lib/domain/wms/store-credit-push-guard'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { wcHandLinkedStatusWhere } from '@/lib/domain/sales/wc-sync-row-families'
import type { MixedScope } from '@/lib/domain/wms/mixed-scope'
import { checkMixedPartTotals, mixedPartTotalRefusal } from '@/lib/domain/wms/mixed-part-total-guard'
import { isMixedWarehousePushEnabled } from '@/lib/domain/wms/mixed-scope-flag'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { currencyMinorUnits, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { MAX_ADVISORY_PENCE } from './push-total-mismatch-note'
import { isMirroredFeeLine } from './mirrored-fee-line'
import { amountsCoverUnshippedGoods } from '@/lib/domain/sales/refund-remaining'
import { deriveShippingVat } from './push-shipping-vat'
import { reconcilePushTotals, withheldGoodsGross, withheldLineCount } from './push-total-guard'
import { resolveEnabledWmsConnector, wmsResolutionSkipReason } from '@/lib/connectors/wms/enabled-connector'
import { WmsAmendmentNotSentError, WmsOrderUpdatePartialError, legacyCourierFormInput } from '@/lib/connectors/wms/courier-form'
import { getWmsConnector } from '@/lib/connectors/wms/registry'
import { wmsCreateObligationFloor, wmsProducerHold, wmsProducerSeam } from '@/lib/connectors/wms/producer-seam'
import type { ProducerDecisionContext } from '@/lib/security/producer-disposition'
import { NO_DELIVERY_STREET_REASON, resolvePushRecipient } from './push-recipient'
import type { WmsConnector, WmsOrderAddress, WmsOrderItemRef, WmsOrderPushInput, WmsOrderPushLine } from '@/lib/connectors/wms/types'
import { decideWmsHeldRelease, wmsAmbiguousCreateMayBeReplayed, wmsAmbiguousCreateRefusal, wmsCreateReplayPolicy, type WmsCreateReplayPolicySource } from './create-replay-policy'
import { WMS_CREATE_ELIGIBLE_ORDER_FENCES, wmsCreateEligibleOrderWhere, wmsPaidBeforeCreateFloor } from './create-eligibility'
import { withOrderPushSweepLockOrSkip } from './dispatch-sweep-lock'
import { removalNoteKey, REMOVAL_NOTE_KEY_PREFIX, parseRemovalNote, serializeRemovalNote, type WmsRemovalNoteObligation, type RemovalNoteItem } from './removal-note-obligation'
import { scrubWmsError } from './error-scrub'
import { isSkuRenameRemapEnabled } from '@/lib/domain/wms/sku-rename-remap-flag'
import { ALL_SHIPPED_REASON, AllShippedError, PreShippedUnreadableError, preShippedByLine, requirePreShippedByLine, withPreShipped, type PreShippedRead } from '@/lib/domain/wms/pre-shipped'
import { lineSkuMissingAtWarehouse, normaliseSkuForHold, sentSkuForLine, SKU_RENAME_HOLD_REASON_PREFIX, skuRenameHoldReason, withSkuRenameHolds, parseSentLineSkus, type SentLineSkus, type SkuRemap, type SkuRenameHold } from '@/lib/domain/wms/sku-rename-hold'
import { amendmentSeverity, classifyAmendmentLineChange, recordRefusedAction, resolveRefusedActions, REFUSED_ACTION_ENTITY_SALES_ORDER, type AmendmentLineChange, type RefusedActionInput } from '@/lib/domain/refused-actions'
import { raiseRefundRemainderTasks } from './refund-remainder'
import { amendmentNotAppliedQuery, courierFallbackQuery, describeTaskLines, identityCheckQuery, INVESTIGATE_NOTICE_PREFIX, mergedLinesRemovedQuery, noticeQuery, partialRemovalCheckQuery, raiseWmsOperatorTask, warehouseOrderRef, type WmsOperatorTaskInput } from './operator-tasks'
import { proveMergeLineage } from './merge-lineage'
import { runSystemicPass, type SystemicFailureStore } from './systemic-failure'
import { createDbSystemicFailureStore } from './systemic-failure-store'
import { flagDoublePostageForMergedLink } from './double-postage'
import { recordWmsMutationEvent, type WmsMutationEventInput } from './mutation-audit'
import {
  createWmsPushStateSchemaGate,
  WMS_PUSH_STATE_COLUMN,
  WMS_PUSH_STATE_ENUM_LABELS_SQL,
  WMS_PUSH_STATE_TABLE,
} from './push-state-schema-gate'

/**
 * Connector-agnostic outbound order-push sweep (Phase 8). Pushes IMS sales
 * orders to the active WMS for fulfilment and propagates cancellations.
 *
 * Eligibility (create): ship-from warehouse bound to the active WMS connector,
 * status ready-to-fulfil (PROCESSING/ALLOCATED), and paid. Idempotent via the
 * WmsOrderPushLink (orderId unique); failed pushes retry up to MAX_ATTEMPTS then
 * dead-letter. The reverse direction — inbound dispatch→tracking — flows via the
 * connector-agnostic dispatch sweep (lib/domain/wms/dispatch-sweep.ts), which feeds
 * applyExternalFulfillmentUpdate once the WMS reports the order despatched.
 */

/** Lifecycle statuses where the WMS order is already dispatched. A (full) refund on a
 *  dispatched order is a returns/financial matter — never a WMS cancellation. Under the
 *  orthogonal refund model a fully-refunded order keeps its lifecycle status, so this set
 *  is what distinguishes "pull it from the WMS" from "goods already gone". */
const POST_DISPATCH_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED'] as const
const MAX_ATTEMPTS = 5
/** A PENDING_VERIFY link at or past this many attempts has used up its verification budget: it is parked for a person (the exception inbox lists it). */
export const WMS_VERIFY_EXHAUSTED_ATTEMPTS = MAX_ATTEMPTS

/**
 * o3d-2k5r r3 — how many warehouse-presence probes ONE sweep may spend resolving ambiguous
 * revalidation candidates.
 *
 * The revalidation pass is otherwise purely local (no connector call, no API budget), but a
 * connector implements the probe as a real remote search — Mintsoft an Order/Search — which on
 * some 3PL APIs is metered. Bounding it keeps a backlog of ambiguous claims from turning a local
 * pass into a per-sweep quota drain.
 *
 * Running out is a DELAY, never a decision: an unprobed link is re-stamped and rotates back in on
 * a later sweep, and nothing is re-queued without an answer.
 *
 * o3d-2k5r r6: the HELD release pass shares this budget, on the same terms — it spends a probe only
 * on a hold whose remote cancellation was never CONFIRMED and whose connector refuses a duplicate
 * create, which is the one shape that would otherwise be re-created on no evidence at all. A
 * confirmed cancellation, the ordinary case, costs nothing.
 */
const PRESENCE_PROBE_BUDGET = 5

/** How many sweeps an INCONCLUSIVE merge lookup is retried (after a hold/cancel 404) before a person is told. Counted on the link's attempts (unused while SYNCED). */
const MERGE_CHECK_RETRY_BUDGET = 5

/**
 * How long a create claim is exclusive (o3d-38gl).
 *
 * PENDING_CREATE is a STATE, not a claim: it cannot distinguish "I just took this" from
 * "another worker took this and is still talking to the WMS". Worker A wrote PENDING_CREATE and
 * committed; worker B then acquired the order lock, saw PENDING_CREATE, passed the check and
 * also called pushOrder. Worst on a `client-side-dedupe-only` connector, where preflight and
 * create are separate operations and the external reference is not unique — two winners can
 * create and then fulfil DUPLICATE warehouse orders.
 *
 * `lastAttemptAt` is already stamped on every claim, so it doubles as the lease with no schema
 * change: a claim is refused while another worker's stamp is still fresh. Long enough to cover
 * the slowest plausible pushOrder round trip, short enough that a crashed worker's order is
 * retried in minutes rather than stranded.
 *
 * o3d-2k5r r4 — AND EXPIRY IS NOT A HANDOVER. The lease used to GRANT the claim to the next
 * worker once it lapsed, which is what made the ordinary crash duplicate an order: a create that
 * reached the WMS before the worker died leaves nothing behind but this claim, and five minutes
 * later the claim was simply re-issued and the create repeated. The lease now decides only whether
 * a worker may STILL be inside pushOrder; a lapsed one is parked, never handed on. See
 * {@link decideCreateClaim}.
 */
const CREATE_CLAIM_LEASE_MS = 5 * 60 * 1000

/**
 * What a worker may do with the link it found under the order lock (o3d-2k5r r4).
 *
 * Three answers, because the old two were the defect. `shouldGrantCreateClaim` returned a boolean,
 * and a boolean forced "an expired claim" into the same bucket as "a link nobody has touched" —
 * so the only thing the create pass could do with a crashed worker's claim was take it and push
 * again.
 */
export type WmsCreateClaimDecision =
  /** No create has been dispatched for this order. Take the claim and call the WMS. */
  | 'CLAIM'
  /** Someone else owns this link, or is inside pushOrder right now. Do nothing at all. */
  | 'SKIP'
  /**
   * A create WAS dispatched and nothing ever recorded its outcome. Not this pass's to retry:
   * park it where the ambiguity is visible and let the reconciliation pass apply the connector's
   * replay policy.
   */
  | 'PARK_AMBIGUOUS'

/**
 * The create-claim rule, pure so it can be tested without a database — the claim itself needs the
 * order row lock, which a unit test cannot express.
 *
 * THE ONE THING THAT LICENCES A CREATE IS THE ABSENCE OF A DISPATCH STAMP. `lastAttemptAt` is
 * written by `claimForCreate` in the same transaction as the claim and IMMEDIATELY BEFORE the
 * remote call, so a PENDING_CREATE link carrying one means "a create request left this system and
 * we may never have learned what became of it". Every writer that legitimately (re-)queues an order
 * — the HELD release, the revalidation promote, the operator replay — CLEARS the stamp, and that
 * cleared stamp is the positive evidence this rule grants on. A stamp that is merely OLD is not
 * evidence of anything except elapsed time.
 *
 * `null` existing = no link at all, so no worker has claimed the order and pushOrder cannot have
 * been invoked. A non-PENDING_CREATE state means someone else owns the link (SYNCED, CANCELLED,
 * DEAD_LETTER, HELD, AMBIGUOUS_CREATE) and this pass has no business touching it.
 */
export function decideCreateClaim(
  existing: { state: string; lastAttemptAt: Date | null } | null,
  attemptedAt: Date,
  leaseMs: number = CREATE_CLAIM_LEASE_MS,
): WmsCreateClaimDecision {
  if (!existing) return 'CLAIM'
  if (existing.state !== 'PENDING_CREATE') return 'SKIP'
  // Queued and never dispatched — by the claim that has not happened yet, or by a writer that
  // cleared the stamp precisely to say so.
  if (!existing.lastAttemptAt) return 'CLAIM'
  // Inside the lease: another worker is plausibly still talking to the WMS. Touching the link now
  // would race a live push AND move its lease clock forward.
  if (attemptedAt.getTime() - existing.lastAttemptAt.getTime() < leaseMs) return 'SKIP'
  return 'PARK_AMBIGUOUS'
}

/**
 * May this worker take the create claim and call the WMS?
 *
 * Deliberately NARROWER than it used to be: an expired claim no longer qualifies. Kept as its own
 * function because it is the question the create path actually asks, and because stating it in
 * terms of {@link decideCreateClaim} is what stops the two drifting apart.
 */
export function shouldGrantCreateClaim(
  existing: { state: string; lastAttemptAt: Date | null } | null,
  attemptedAt: Date,
  leaseMs: number = CREATE_CLAIM_LEASE_MS,
): boolean {
  return decideCreateClaim(existing, attemptedAt, leaseMs) === 'CLAIM'
}

/**
 * May this worker write a DISPOSITION over the link — a state change that sends no request?
 *
 * A wider question than the claim, and a different one. `recordValidationFailure` is not going to
 * call the WMS, so an expired claim is something it may legitimately convert (that conversion is
 * how a stale claim becomes an AMBIGUOUS disposition rather than silently reading as "nothing
 * happened"). What it must never do is stamp itself over a link that has MOVED ON, or over a claim
 * whose holder is still inside pushOrder — which is exactly `SKIP`.
 */
export function mayDisposeCreateClaim(
  existing: { state: string; lastAttemptAt: Date | null } | null,
  attemptedAt: Date,
  leaseMs: number = CREATE_CLAIM_LEASE_MS,
): boolean {
  return decideCreateClaim(existing, attemptedAt, leaseMs) !== 'SKIP'
}

/**
 * o3d-2k5r — the ONE rule for "no remote WMS call was ever made for this order", written once
 * so no reader has to re-derive it from the columns and get it wrong.
 *
 * THE ONLY UNCONDITIONAL PROOF IS AN ABSENT LINK. Every other answer is a claim about a row
 * that was written by SOMETHING, and every writer of this row except one writes it either
 * side of a connector call whose outcome it may never learn.
 *
 * The single exception is a VALIDATION_FAILED disposition that `recordValidationFailure`
 * CREATED — buildPushInput threw on purely local data before anything was claimed, so
 * pushOrder was demonstrably never invoked. That is recorded as floor 0 / pushedAt null /
 * externalOrderId null, and the writer is what makes those columns mean it:
 *
 *   - It refuses outright while a PENDING_CREATE claim's lease is still fresh, so it can
 *     never stamp itself over a worker that is mid-push.
 *   - When it converts an EXPIRED PENDING_CREATE claim it raises `dispatchedCallFloor` to at least
 *     AMBIGUOUS_DISPATCHED_CALL_FLOOR. A claim exists only because a worker was about to call the WMS,
 *     and `attempts` is incremented on the remote-failure path by a write that is itself
 *     `.catch(() => {})`-swallowed and does not run at all if the process is killed — so a
 *     pre-existing claim at attempts 0 means "a call was dispatched and the outcome is
 *     unknown", NOT "nothing happened".
 *
 * `dispatchedCallFloor` therefore is a FLOOR ON REMOTE CALLS THAT MAY HAVE BEEN DISPATCHED, not a
 * count of calls known to have failed. That is the reading the hard-delete guard needs, and it is
 * the only reading that is safe when the answer is used to erase the last local record of a
 * warehouse order. It is its own column: `attempts` is the retry ladder (retries spent against
 * MAX_ATTEMPTS) and nothing about "may a call have left" is read from it any more.
 *
 * WRITER AND READER SHARE THE COLUMNS THEMSELVES (o3d-2k5r r2). The constants below are what
 * `recordValidationFailure`'s create branch WRITES and what the predicates READ, so a change to
 * one is a change to the other by construction — the previous version restated the invariant by
 * hand in the writer and tied the two together with nothing but a pair of test assertions.
 */

/** The columns that say NO WMS ORDER EXISTS for this link. */
export const NO_WMS_ORDER_COLUMNS = { pushedAt: null, externalOrderId: null } as const

/** ...and, with attempts, that no remote call was ever DISPATCHED for it. */
export const NO_REMOTE_WMS_CALL_COLUMNS = { dispatchedCallFloor: 0, ...NO_WMS_ORDER_COLUMNS } as const

/**
 * The value `dispatchedCallFloor` is raised to by a park or a conversion of a claim, so the columns
 * stop reading as proof that no call was dispatched.
 *
 * It no longer costs a retry: `attempts` (the create pass's retry ladder against MAX_ATTEMPTS) is
 * left exactly as it was, so a claim that in fact made no call still gets all MAX_ATTEMPTS real
 * attempts. (Before the column existed one counter carried both readings and a converted claim
 * dead-lettered one attempt early.)
 */
export const AMBIGUOUS_DISPATCHED_CALL_FLOOR = 1


/**
 * Does this link carry positive evidence that a WMS ORDER EXISTS for its order?
 *
 * The strongest of the three answers, and the cheapest: an id or a push stamp is a RECORD that
 * a warehouse order was minted. Nothing may re-open a create for such a link — createCandidates
 * selects on state alone, so a promote here mints a SECOND warehouse order for the same sales
 * order and overwrites the first id.
 */
export function wmsOrderMayExist(
  link: { pushedAt: Date | null; externalOrderId: string | null },
): boolean {
  return link.pushedAt !== NO_WMS_ORDER_COLUMNS.pushedAt
    || link.externalOrderId !== NO_WMS_ORDER_COLUMNS.externalOrderId
}

/**
 * o3d-2k5r r3 — the middle answer, and the one the branch previously did not have.
 *
 * NO record of a warehouse order, but a raised dispatchedCallFloor: a create MAY have been dispatched and its
 * outcome was never written back. This is exactly the shape `recordValidationFailure` mints when
 * it CONVERTS an expired PENDING_CREATE claim (dispatchedCallFloor raised to AMBIGUOUS_DISPATCHED_CALL_FLOOR, id and
 * stamp still null), and it is also every failed create on the retry ladder — a throw from
 * pushOrder can be a timeout on a request the WMS went on to honour.
 *
 * "Ambiguous" is NOT "safe to retry". A re-queue is bounded by MAX_ATTEMPTS, but the thing it
 * risks — a second physical fulfilment under an id IMS never learned — is not reversible and
 * cannot be cancelled automatically. So every writer that re-opens a create for such a link must
 * first obtain the WAREHOUSE'S OWN WORD that no such order exists (probeOrderPresence ===
 * 'MISSING'), or leave it to an operator.
 */
export function wmsCreateOutcomeIsAmbiguous(
  link: { dispatchedCallFloor: number; pushedAt: Date | null; externalOrderId: string | null },
): boolean {
  // An order that positively may EXIST is not merely ambiguous — a stronger refusal already
  // covers it, and reporting it as ambiguous would invite a probe whose answer changes nothing.
  if (wmsOrderMayExist(link)) return false
  return link.dispatchedCallFloor !== NO_REMOTE_WMS_CALL_COLUMNS.dispatchedCallFloor
}

/**
 * Does this WmsOrderPushLink prove that nothing was ever sent to the WMS for its order?
 *
 * Pure, exported, and shared by the writer (through NO_REMOTE_WMS_CALL_COLUMNS), the hard-delete
 * guard and the revalidation re-queue, so the three cannot drift. `null` (no link at all) is the
 * only unconditional yes.
 *
 * On the pushedAt / externalOrderId conjuncts: NO writer in this file can currently produce a
 * VALIDATION_FAILED link that carries either one AT floor 0 — every conversion of a
 * pre-existing link raises the floor to AMBIGUOUS_DISPATCHED_CALL_FLOOR, and the create branch mints all three
 * columns together from NO_REMOTE_WMS_CALL_COLUMNS. So for THIS reader they are unreachable
 * belt-and-braces, and the earlier comment claiming they catch a real shape ("it pushed, then its
 * payload stopped building") was wrong. They are not decoration: they are reachable and load-
 * bearing for `wmsOrderMayExist`, whose caller reads links at a floor >= 1 — a HELD link that is
 * released keeps its pushedAt, and can then be converted to VALIDATION_FAILED.
 */
export function provesNoRemoteWmsCall(
  link: { state: string; dispatchedCallFloor: number; pushedAt: Date | null; externalOrderId: string | null } | null,
): boolean {
  if (!link) return true
  if (link.state !== 'VALIDATION_FAILED') return false
  if (wmsOrderMayExist(link)) return false
  // The three answers are ONE ladder, so a reader cannot pick up "no order exists" without also
  // picking up "…and none may have been dispatched" (o3d-2k5r r3).
  return !wmsCreateOutcomeIsAmbiguous(link)
}
/**
 * Did this create DEFINITELY not reach the warehouse? Only a connector that says so counts: an error carrying `nothingSent: true` (the
 * outbound-write hold's own class, and any connector error that adopts the flag). Every other failure of a create (a timeout, a 5xx, a
 * refusal that came back from the far side) may have been honoured, so its outcome is ambiguous and is never retried blind.
 */
export function isDefiniteCreateRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { nothingSent?: unknown }).nothingSent === true
}
const DEFAULT_BATCH_SIZE = 25
/**
 * A link whose amendment the connector applied HEADER-ONLY (its items held back: a kit that is not a bundle in the warehouse yet) keeps its header digest and
 * stays due until the bundle exists. Each retry costs warehouse reads, so such a link is not re-selected for this long after its last attempt, unless the order
 * changed since or a scope writer marked it dirty, and it queues behind every amendment that is not held (see updatableLinks). The bundle appearing is only
 * observable by the retry itself, so the backoff expiry is how a bundle that now exists is picked up.
 */
export const HELD_AMEND_BACKOFF_MS = 30 * 60_000
/**
 * The link's `lastError` after an attempt that ENDED in the clean "items held back" outcome. Only such a link is backed off: any other outcome (a failed
 * re-read, a 5xx or timeout, a partial error, a refusal) overwrites `lastError` and the link is retried on the next sweep, as it always was.
 */
export const HELD_ITEMS_ERROR_PREFIX = 'Items held back in the warehouse: '
/** o3d-rbyg: shared empty result for the live withdrawal screen — "nothing withdrawn", not "unknown". */
const EMPTY_ORDER_ID_SET: ReadonlySet<string> = new Set<string>()

/** A failure that is a write the outbound-write hold refused (by class, or by the hold's authenticated text) is also counted in `outboundHeld`. */
function noteOutboundHeld(result: { outboundHeld?: number }, error: unknown): void {
  if ((isOutboundWriteHeldError(error) && error.nothingSent) || isOutboundWriteHeldText(error instanceof Error ? error.message : String(error))) {
    result.outboundHeld = (result.outboundHeld ?? 0) + 1
  }
}

export type WmsOrderPushSweepResult = {
  /** PRESENT ONLY WHEN the merge-candidate pass (flag mode) failed or skipped: best-effort, never changes this sweep's outcome. */
  mergeCandidateDetection?: MergeCandidateNote
  /** PRESENT ONLY WHEN the merge-hold maintenance threw: counted as a failure by the cron mapping. */
  mergeHoldMaintenance?: MergeHoldMaintenanceNote
  skipped?: string
  created: number
  /** o3d-bjc.8: links promoted from PENDING_VERIFY to SYNCED this sweep. */
  verified: number
  /** o3d-bjc.8: links quarantined by verification (foreign, or unresolvable past the bound). */
  verifyQuarantined: number
  /** o3d-bjc.8: links still awaiting a verdict — counted so an unknown is not silent. */
  verifyUnresolved: number
  updated: number
  cancelled: number
  held: number
  released: number
  failed: number
  deadLettered: number
  /** PRESENT ONLY WHEN NON-ZERO: orders and links that ran out of retries in a pass the systemic-failure breaker read as a connector fault, and so were NOT parked (they stay eligible). A failed run. */
  systemicSuppressed?: number
  /**
   * o3d-92fu: orders parked VALIDATION_FAILED this sweep — the payload could not be
   * BUILT from local data, so no remote call was made. Deliberately NOT folded into
   * `failed`: `failed` means "we talked to the WMS and it did not work", and a sweep
   * reporting a remote failure that never happened sends an operator to the connector.
   */
  validationFailed: number
  /** o3d-92fu: VALIDATION_FAILED links whose payload builds again — returned to the create queue. */
  revalidated: number
  /**
   * o3d-2k5r r3: VALIDATION_FAILED links whose payload builds again but which were NOT re-queued,
   * because a create may already have been dispatched and the warehouse could not confirm the
   * order is absent. Counted separately from `revalidated` because they are the opposite outcome,
   * and separately from `failed` because nothing was sent — they are waiting on a warehouse answer
   * or on an operator.
   */
  revalidateAmbiguous: number
  /**
   * o3d-2k5r r4 — expired create claims PARKED this sweep because a create was dispatched for them
   * and nothing recorded the outcome. Counted apart from `failed`: nothing failed, and apart from
   * `revalidateAmbiguous`, which is the same refusal reached from the validation-failure route.
   */
  createClaimParked: number
  /**
   * Orders whose withdrawal-fence check THREW (an unreadable storefront, a failed read): the order is skipped this sweep (fail closed) and retried
   * next one, but the sweep could not decide it, so the cron reports a failed run. NOT an ordinary fence refusal (a withdrawal the fence knows of), which is a decision.
   */
  fenceCheckErrors: number
  /** Orders whose create-claim transaction THREW: skipped this sweep and retried next one, counted so the run does not read healthy. NOT a concurrent-claim skip (another worker owns the order), which is normal. */
  claimErrors: number
  /**
   * Link writes of the recovery passes that THREW (parking a held link that has no automatic exit, releasing a held link, re-queuing a revalidated order or a parked
   * create, binding a parked create to the warehouse order): the link keeps its state and the pass retries it next sweep, but this sweep could not move it, so the cron reports a failed run.
   * NOT a concurrent write another worker won (the pass logs that and moves on).
   */
  linkWriteErrors: number
  /** ...and parked links this sweep put back in the create queue, on the connector's replay policy. */
  ambiguousCreateRequeued: number
  /** PRESENT ONLY WHEN NON-ZERO: parked creates this sweep BOUND to the order the warehouse already holds (proved by its own reference; still to be verified). */
  ambiguousCreateAdopted?: number
  /** PRESENT ONLY WHEN NON-ZERO: holds / cancellations the warehouse could not honour, left on the link as an operator notice (the link stays live). */
  operatorNotices?: number
  /** PRESENT ONLY WHEN NON-ZERO: pushes the outbound-write hold refused. Each is also counted in `failed` (it spent no attempt); the cron exit status subtracts them, so a held push alone does not read as a failure. */
  outboundHeld?: number
  /** PRESENT ONLY WHEN NON-ZERO: operator tasks ("raise a Mintsoft query") this sweep recorded. IMS writes no comment to the warehouse; a task is how the warehouse is told. */
  operatorTasksRaised?: number
  /** PRESENT ONLY WHEN NON-ZERO: operator tasks that could not be recorded this sweep (retried next sweep; nothing is lost). The cron reports a failed run for these. */
  operatorTaskErrors?: number
  /** PRESENT ONLY WHEN NON-ZERO: operator tasks open right now. A count for the run's result only: NOT a failure, the cron is not red for a task waiting on a person. */
  operatorTasksOpen?: number
  /**
   * The producer-side hold kept this many units of work as a shadow instead of producing them: an order create, an amendment, a
   * hold, a cancellation or a note. PRESENT ONLY WHEN NON-ZERO, so a sweep on an installation that does not enforce the hold
   * returns exactly the object it always did. A shadow is not `created`, not `failed` and not a retry: nothing was claimed,
   * nothing was sent and no link was touched.
   */
  shadowed?: number
  /**
   * Held creates whose shadow record could NOT be written. The order was not handled: it has no link and no record, so it stays in the candidate
   * set and is tried again on the next pass (the walk and the other orders in the batch are unaffected), and each one is logged with a closed
   * code. Never counted in `shadowed`. PRESENT ONLY WHEN NON-ZERO.
   */
  shadowUnrecorded?: number
  /**
   * Once the destination is live, a HELD, VALIDATION_FAILED or AMBIGUOUS_CREATE link whose order was paid before the live-from instant was
   * NOT re-queued: the create query excludes such an order, so a re-queue would strand it in PENDING_CREATE and lose its prior error and
   * WMS id. The link is left exactly as it was. PRESENT ONLY WHEN NON-ZERO.
   */
  recoveryRefusedPreCutoff?: number
}

type OrderForPush = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  currency: string
  customerName: string | null
  customerEmail: string | null
  customerVatNumber: string | null
  /** The order's EU VAT stamp (IOSS makes the order carry the shop IOSS number on a warehouse create); absent on callers that do not select it. */
  euVatRegime?: string | null
  /** Set once the order's personal data was erased. An erased order is never pushed or amended. */
  erasedAt?: Date | null
  shippingAddress: unknown
  /** Fallback destination and contact details when the shipping address names no recipient. */
  billingAddress?: unknown
  shippingService: string | null
  /** Language-independent courier key from the storefront; preferred over the label as the WMS courier service. */
  courierKey?: string | null
  /** The storefront shipping method id; with the label it forms the "{method_id}:{method_title}" courier name. */
  shippingMethodId?: string | null
  subtotalForeign: unknown
  shippingForeign: unknown
  taxForeign: unknown
  taxRatePercent: unknown
  pricesIncludeVat: boolean
  discountAmount: unknown
  /** Store credit, GROSS: a payment, so it is in the order total's gap but never in the pushed discount. */
  storeCreditForeign?: unknown
  /** ASSESSED only from the credit-aware import's creating write; REVIEW_REQUIRED holds the push. */
  storeCreditAssessment?: unknown
  /** Set on the FIRST IMS line edit of a shop-linked order (not by address or notes edits): the lines/money no longer match the storefront's. */
  wcLineBaseline?: unknown
  /** What discountAmount means (see OrderDiscountModel); null = not recorded. */
  discountModel?: string | null
  totalForeign: unknown
  lines: CandidateLine[]
  /** Open SKU-rename rows that apply to this order's products, for the warehouse it is sent to (set by the port; see sku-rename-hold.ts). Absent = none known. */
  skuRenameHolds?: ReadonlyArray<SkuRenameHold>
  /** Per product: the SKU the warehouse holds and the product's known earlier SKUs (see sentSkuForLine). Set only while `wms_sku_rename_remap_enabled` is on, on create AND amendment paths alike. */
  skuRemap?: SkuRemap
  /** The SKU sent for each line when the warehouse order was created/last amended (the link's record). Set on AMENDMENT paths only; see sentSkuForLine. */
  sentSkuByLine?: SentLineSkus
  refunds?: Array<{ lines: Array<{ salesOrderLineId: string | null; qty: unknown; lineKind?: string | null; totalForeign?: unknown }> }>
  /** Units of the order's lines already shipped before this build, outside the warehouse (see pre-shipped.ts): subtracted from the quantity sent. Absent = none known (a hand-built port); an unreadable read refuses the build. */
  preShipped?: PreShippedRead
  /** The business-event time of the order (paid, else created): the producer-side hold's obligation time. Read-only evidence; absent in a hand-built port. */
  paidAt?: Date | null
  createdAt?: Date | null
  /** The time of the latest change to the order: the obligation time of an AMENDMENT (see the amend pass). Present on the update port's orders only. */
  updatedAt?: Date | null
}

/** Decimal money from a stored value; anything non-numeric reads as 0, as num() does. */
function dec(value: unknown) {
  try {
    return toDecimal(value as DecimalInput)
  } catch {
    return toDecimal(0)
  }
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * G6 (vn92.5) penny-precision guard. Returns the absolute drift, in pence, between an
 * order's declared total and the total re-derived from its own component fields
 * (subtotal + tax + shipping − discount). For a VAT-inclusive order the stored discount
 * is gross, so its embedded VAT must be added back (IMS computes tax on the discounted
 * net): validated against real orders — a £12 gross discount on a 20% order reconciles
 * only once its £2 VAT is added back. The effective rate is taken from taxRatePercent,
 * falling back to tax/(total−tax) when the named rate is absent.
 *
 * This is advisory only: the caller records the drift on the push link for operator
 * review but still pushes the order (a mis-derived formula must never block fulfilment).
 */
export function orderTotalDriftPence(order: {
  subtotalForeign: unknown
  taxForeign: unknown
  taxRatePercent: unknown
  shippingForeign: unknown
  discountAmount: unknown
  /** Store credit (a payment): the order total is lower than goods + tax + shipping by exactly this. */
  storeCreditForeign?: unknown
  totalForeign: unknown
  pricesIncludeVat: boolean
}, currency = 'GBP'): number {
  const subtotal = dec(order.subtotalForeign)
  const tax = dec(order.taxForeign)
  const shipping = dec(order.shippingForeign)
  const discount = dec(order.discountAmount)
  // Store credit is a payment: the order total is lower than goods + tax + shipping by exactly this.
  const storeCredit = dec(order.storeCreditForeign)
  const total = dec(order.totalForeign)

  let discountVat = toDecimal(0)
  if (order.pricesIncludeVat && discount.gt(0)) {
    const named = dec(order.taxRatePercent)
    const rate = named.gt(0) ? named : total.gt(tax) ? tax.div(total.sub(tax)) : toDecimal(0)
    if (rate.gt(0)) discountVat = discount.mul(rate).div(rate.add(1))
  }

  const computed = subtotal.add(tax).add(shipping).sub(discount).add(discountVat).sub(storeCredit)
  // Whole MINOR UNITS of the order currency (pence for GBP), half-up, exact decimal arithmetic.
  return roundQuantity(computed.sub(total).abs().mul(toDecimal(10).pow(currencyMinorUnits(currency))), 0).toNumber()
}

/**
 * Rounded-pence drift ABOVE this is surfaced for review. orderTotalDriftPence rounds to
 * whole pence, so with `> 1` the effective trigger is ≥2p (a raw drift up to ~1.5p rounds
 * to 1 and is tolerated) — a rounded penny of slack, deliberately lenient for an advisory
 * flag so ordinary sub-penny VAT rounding never trips it.
 */
const TOTAL_DRIFT_TOLERANCE_PENCE = 1

/**
 * Advisory payload-total check for the create pass (see push-total-guard.ts). Returns the drift to
 * record on the push link, or null when the figures sent add up (or the check could not run).
 *
 * It runs AFTER the warehouse accepted the order, where an exception would be caught by the create path's
 * generic handler and put the link back in the create queue: a re-create of an order that already exists.
 * It therefore never throws; a failure to evaluate is logged and reads as "no finding".
 */
/** The push-link column is a 32-bit Int. An advisory figure must never be the reason the link write fails. */
export { MAX_ADVISORY_PENCE }
export function clampAdvisoryPence(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_ADVISORY_PENCE, Math.max(0, Math.trunc(value))) : MAX_ADVISORY_PENCE
}

/** The larger of two advisory figures (either may be absent); null when neither check found anything. */
export function largerAdvisoryPence(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

/** The stored NET of the fee lines left out of the payload, in the order currency. */
export function feeLinesNet(feeLines: Array<{ totalForeign: unknown }>) {
  return feeLines.reduce((sum, line) => sum.add(dec(line.totalForeign)), toDecimal(0))
}

/**
 * Orders a total check cannot judge exactly, so it stays silent rather than cry wolf.
 *  - COMPONENT check (the order's own stored parts against its stored total): an order whose LINES were edited in IMS
 *    (`wcLineBaseline` is set only by the first line edit; an address or notes edit leaves it null) no longer matches the
 *    storefront's figures, so a difference there is the edit, not a fault.
 *  - Both checks: a discount recorded under a model other than LINE_ALLOCATED, which the reconstruction does not assume.
 * The PAYLOAD check (what is sent against the current stored total) does not depend on the storefront's figures, so a
 * line edit does not exclude it. Returns the reason, or null when the check can run.
 */
export function totalGuardExclusion(
  order: { wcLineBaseline?: unknown; discountModel?: string | null },
  check: 'payload' | 'component',
): 'LINES_EDITED_IN_IMS' | 'DISCOUNT_MODEL_NOT_LINE_ALLOCATED' | null {
  if (check === 'component' && order.wcLineBaseline != null) return 'LINES_EDITED_IN_IMS'
  if (order.discountModel && order.discountModel !== 'LINE_ALLOCATED') return 'DISCOUNT_MODEL_NOT_LINE_ALLOCATED'
  return null
}

/** Units left out of the payload per line: refunded plus already shipped outside the warehouse (both are goods the expected total no longer carries). */
function withheldQtyByLine(order: OrderForPush): Map<string, number> {
  const map = new Map(refundedQtyByLine(order))
  for (const [lineId, units] of preShippedByLine(order.preShipped)) map.set(lineId, (map.get(lineId) ?? 0) + units)
  return map
}

export function payloadTotalMismatchPence(order: OrderForPush, input: WmsOrderPushInput): number | null {
  if (totalGuardExclusion(order, 'payload')) return null
  try {
    const goodsLines = order.lines.filter((line) => !isMirroredFeeLine(line))
    const feeLines = order.lines.filter((line) => isMirroredFeeLine(line))
    const verdict = reconcilePushTotals({
      currency: order.currency,
      orderTotal: order.totalForeign as Parameters<typeof reconcilePushTotals>[0]['orderTotal'],
      storeCreditGross: dec(order.storeCreditForeign),
      // Fee lines are not pushed (see mirrored-fee-line.ts), so the order total they are part of is balanced by
      // withholding their NET from the expected side. Their VAT is NOT withheld: it is inside `totalVat`, which the
      // payload sends in full (the plugin's TotalVat is WooCommerce's total tax), so it sits on both sides already.
      withheldGoodsGross: withheldGoodsGross(goodsLines, withheldQtyByLine(order)).add(feeLinesNet(feeLines)),
      withheldLineCount: withheldLineCount(goodsLines, withheldQtyByLine(order)),
      withheldNetOnlyLineCount: feeLines.length,
      payload: input,
      pricesIncludeVat: order.pricesIncludeVat,
    })
    if (verdict.status !== 'MISMATCH') return null
    console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} payload total mismatch (${verdict.cause}): ${verdict.reason}`)
    return clampAdvisoryPence(Math.max(1, verdict.driftMinorUnits))
  } catch (error) {
    console.error(`[wms-order-push] payload total check could not run for ${order.orderNumber ?? order.id}: ${scrubWmsError(error, 'check failed')}`)
    return null
  }
}

export function readAddress(raw: unknown, customerName: string | null): WmsOrderAddress {
  return resolvePushRecipient({ shippingAddress: raw, customerName, customerEmail: null }).address
}

type CandidateLine = {
  id?: string
  /** Fee-line recognition (see mirrored-fee-line.ts); absent on a hand-built port, where only an empty sku counts. */
  wclcFeeKind?: string | null
  productId?: string | null
  externalLineItemId?: number | null
  /** The pinned fulfilment recipe and the product (kit detection, the product's current SKU): read only to map an adopted warehouse order's lines. Absent on a hand-built port. */
  fulfillmentRequirements?: unknown
  product?: { type?: string | null; sku?: string | null } | null
  sku: string | null
  qty: unknown
  taxForeign: unknown
  totalForeign: unknown
  description: string
}

/**
 * A stored order whose every line is a mirrored fee has no goods to fulfil. Pushing it would create an item-less order at the
 * warehouse (a LIVE order), so it is refused locally like any other payload that cannot be built: parked VALIDATION_FAILED before
 * a claim, with no remote call, and re-queued by the revalidation pass if goods are ever added.
 */
export const NO_GOODS_TO_PUSH_REASON = 'Sales order has only fee lines (no goods to fulfil); cannot push to WMS'

export function buildLines(lines: CandidateLine[], refundedByLine?: Map<string, number>, skuRenameHolds?: ReadonlyArray<SkuRenameHold>, skuRemap?: SkuRemap, sentSkuByLine?: SentLineSkus, shippedByLine?: Map<string, number>): WmsOrderPushLine[] {
  const pushLines: WmsOrderPushLine[] = []
  let droppedAsShipped = false
  const heldSkus: string[] = []
  for (const line of lines) {
    // A mirrored WooCommerce FEE line is not goods: never an order item (see mirrored-fee-line.ts). Skipped BEFORE the
    // SKU check, which would otherwise fail the whole order on it.
    if (isMirroredFeeLine(line)) continue
    // A line with no SKU can't be fulfilled by the WMS — fail the whole order rather than
    // silently dropping the line. o3d-92fu: the create pass builds the payload BEFORE it
    // claims anything, so this no longer retries and dead-letters; it parks the order
    // VALIDATION_FAILED (no claim, no remote call) and the revalidation pass re-queues it
    // once the SKU is filled in.
    if (!line.sku) throw new Error('Sales order has a line with no SKU; cannot push to WMS')
    const orderedQty = num(line.qty) || 1
    // Refunded units must not be pushed to the WMS for fulfilment (refund state is
    // orthogonal to the lifecycle status now). Net by the line's refunded qty; a fully
    // refunded line is dropped from the payload entirely.
    const refunded = (line.id && refundedByLine?.get(line.id)) || 0
    // Units already shipped outside the warehouse before this build are not sent again (see pre-shipped.ts); a line left with nothing is dropped like a refunded one.
    const shipped = (line.id && shippedByLine?.get(line.id)) || 0
    const quantity = Math.max(0, orderedQty - refunded - shipped)
    // A quantity that is not whole is never put on the wire (a fractional kit count, a fractional order line).
    // Only where units shipped (a fractional line with nothing shipped is pushed as it always was; the connector skips its item reconcile on purpose).
    if (shipped > 0 && quantity > 0 && Math.abs(quantity - Math.round(quantity)) > 1e-6) throw new Error(`Not sent: line ${line.sku} would go to the WMS with a quantity of ${quantity}, which is not a whole number; a person has to correct the order or its shipments.`)
    if (quantity <= 0) {
      if (shipped > 0 && orderedQty - refunded > 0) droppedAsShipped = true
      continue
    }
    // A line that WILL be sent with a SKU the warehouse does not hold for a product with an open rename row holds the whole order (see sku-rename-hold.ts). Fee lines and fully refunded lines are skipped above.
    // The SKU on the wire is sentSkuForLine's (the same for create and amendment; identity unless the remap setting is on).
    const sku = sentSkuForLine(line, skuRemap, sentSkuByLine)
    if (skuRenameHolds?.some((hold) => hold.productId === line.productId && lineSkuMissingAtWarehouse(sku, hold))) heldSkus.push(sku)
    // IMS stores SalesOrderLine.totalForeign as NET (ex-VAT) in both tax-inclusive
    // and tax-exclusive cases; taxForeign is the line VAT. Unit prices are per the
    // ORIGINAL qty so they stay correct when the shipped quantity is reduced.
    const total = num(line.totalForeign)
    const tax = num(line.taxForeign)
    pushLines.push({
      sku,
      quantity,
      unitPriceExVat: total / orderedQty,
      unitPriceVat: tax / orderedQty,
      description: line.description || null,
    })
  }
  if (heldSkus.length > 0) throw new Error(skuRenameHoldReason(heldSkus))
  // Fee lines are skipped above, so a stored order made ONLY of them leaves nothing to send. (An order whose goods were all
  // refunded is a different, pre-existing case and keeps its behaviour: it still has goods lines.)
  if (pushLines.length === 0 && lines.length > 0 && lines.every((line) => isMirroredFeeLine(line))) {
    throw new Error(NO_GOODS_TO_PUSH_REASON)
  }
  // Nothing left to send because what was not refunded has all shipped already: never create (or amend to) an empty warehouse order.
  if (pushLines.length === 0 && droppedAsShipped) throw new AllShippedError(ALL_SHIPPED_REASON)
  return pushLines
}

// Fields the push payload needs; shared by the create and update passes.
export const ORDER_PUSH_SELECT = {
  id: true,
  orderNumber: true,
  externalOrderNumber: true,
  currency: true,
  customerName: true,
  customerEmail: true,
  customerVatNumber: true,
  euVatRegime: true,
  erasedAt: true,
  shippingAddress: true,
  billingAddress: true,
  shippingService: true,
  courierKey: true,
  shippingMethodId: true,
  shipFromWarehouseId: true,
  subtotalForeign: true,
  shippingForeign: true,
  taxForeign: true,
  taxRatePercent: true,
  pricesIncludeVat: true,
  discountAmount: true,
  storeCreditForeign: true,
  storeCreditAssessment: true,
  wcLineBaseline: true,
  discountModel: true,
  totalForeign: true,
  lines: { select: { id: true, sku: true, qty: true, taxForeign: true, totalForeign: true, description: true, wclcFeeKind: true, productId: true, externalLineItemId: true, fulfillmentRequirements: true, product: { select: { type: true, sku: true } } } },
  refunds: { where: { deletedAt: null }, select: { lines: { select: { salesOrderLineId: true, qty: true, lineKind: true, totalForeign: true } } } },
  paidAt: true,
  createdAt: true,
} as const

/**
 * The reference IMS puts on the WMS order — and therefore the ONLY string a presence probe can
 * meaningfully ask the warehouse about (o3d-2k5r r3).
 *
 * Exported so the manual dead-letter replay probes the SAME reference a create would have used.
 * A probe against a different string is not weaker evidence, it is evidence about a different
 * question, and "MISSING" from it would license the duplicate it was supposed to prevent.
 */
export function wmsPushOrderReference(
  order: { id: string; orderNumber: string | null; externalOrderNumber: string | null },
): string {
  return order.orderNumber ?? order.externalOrderNumber ?? order.id
}

/**
 * The courier names for an order, mirroring the storefront sync's `_map_courier`.
 *
 * The combined "{method_id}:{method_title}" (the title as it is when it already starts with "method_id:", the bare
 * title when the order has no stored method id or no title, else the id) is what Mintsoft's channel mapping is keyed
 * on. The storefront's language-independent courier key, when the order has one, is sent INSTEAD, verbatim.
 * The courier map is consulted against: the key, then the combined form, then the bare title, then the method id.
 */
export function courierNamesForOrder(order: { courierKey?: string | null; shippingService: string | null; shippingMethodId?: string | null }): {
  courierService: string | null
  courierServiceAlternates: string[]
  courierServiceLegacy: string | null
} {
  const title = order.shippingService ?? ''
  const methodId = order.shippingMethodId ?? ''
  const combined = methodId && title && !title.startsWith(`${methodId}:`) ? `${methodId}:${title}` : (title || methodId)
  const key = order.courierKey?.trim() ?? ''
  if (key) {
    return { courierService: key, courierServiceAlternates: [combined, title, methodId].filter(Boolean), courierServiceLegacy: combined || null }
  }
  return { courierService: combined || null, courierServiceAlternates: [title, methodId].filter(Boolean), courierServiceLegacy: null }
}

/**
 * Apply the courier form a link's create ended with to the input of an AMENDMENT, so it does not re-send a form the WMS
 * refused. Only while the order still produces the same first name the create tried; a changed shipping line computes its
 * form fresh (and the amendment applies the same one-retry rule).
 *   LEGACY      -> the "{method_id}:{method_title}" form, not the refused key.
 *   PLACEHOLDER -> no courier name at all (the create left the courier to the default; naming it again would re-send what
 *                  the WMS could not resolve).
 */
export function applyLinkCourierForm(
  input: WmsOrderPushInput,
  link: { courierForm?: string | null; courierFormName?: string | null },
): WmsOrderPushInput {
  // No recorded form (the create answered "already exists", or the link predates the form being recorded): the amendment
  // selects like a fresh create and reports the form that works.
  if (!link.courierForm) return { ...input, courierFormUnknown: true }
  // The order's first courier name is not the one the recorded form was chosen for (the shipping line changed): a fresh
  // selection, exactly as for an unknown form.
  if ((link.courierFormName ?? null) !== input.courierService) return { ...input, courierFormUnknown: true }
  if (link.courierForm === 'LEGACY') return legacyCourierFormInput(input) ?? input
  if (link.courierForm === 'PLACEHOLDER') return { ...input, courierService: null, courierServiceAlternates: [], courierServiceLegacy: null, courierPlaceholder: true }
  return input
}

/**
 * Why an erased order is not sent to the warehouse. An erasure must never become an outbound write: the
 * identity fields are placeholders (or gone), the VAT number is cleared, and a warehouse order created from them
 * would carry a placeholder recipient. Propagating an erasure to the warehouse is its own piece of work and runs
 * through the producer seam; until then this refuses, locally, before any payload exists.
 */
export const ERASED_ORDER_PUSH_REASON =
  'This order\'s personal data has been erased, so it is not sent to the warehouse. Nothing was sent.'

/** The lines a warehouse order already holds, rebuilt from the link's record (`sentSkuByLine` with a quantity per line) at the order's current unit prices: what a header-only amendment sends when the current line set cannot be built. Null when the record cannot give every line. */
export function recordedPushLines(order: OrderForPush): WmsOrderPushLine[] | null {
  const recorded = order.sentSkuByLine
  if (!recorded || Object.keys(recorded).length === 0) return null
  const out: WmsOrderPushLine[] = []
  for (const [lineId, entry] of Object.entries(recorded)) {
    const line = order.lines.find((candidate) => candidate.id === lineId)
    if (!line || typeof entry.qty !== 'number' || !Number.isFinite(entry.qty) || entry.qty <= 0) return null
    const orderedQty = num(line.qty) || 1
    out.push({ sku: entry.sent, quantity: entry.qty, unitPriceExVat: num(line.totalForeign) / orderedQty, unitPriceVat: num(line.taxForeign) / orderedQty, description: line.description || null })
  }
  return out
}

export function buildPushInput(order: OrderForPush, externalWarehouseId: string, scope?: MixedScope, opts?: { recordedLines?: boolean }): WmsOrderPushInput {
  if (order.erasedAt) throw new Error(ERASED_ORDER_PUSH_REASON)
  const recipient = resolvePushRecipient(order)
  // Refuse BEFORE anything is claimed or sent: an empty street is not a destination (builds on local data only).
  if (!recipient.address.address1) throw new Error(NO_DELIVERY_STREET_REASON)
  // Refuse too when the discount may still contain store credit (a payment, never a discount): see the guard.
  if (storeCreditPushMustBeWithheld(order)) throw new Error(STORE_CREDIT_PUSH_WITHHELD_REASON)
  // MIXED-WAREHOUSE SCOPE (only ever passed while `wms_mixed_warehouse_push_enabled` is on). A scope that cannot be sent (unallocated units, a split kit,
  // nothing allocated to this warehouse) is a local build failure like a missing SKU: nothing is claimed or sent. FULL / absent leaves the payload below untouched.
  if (scope && scope.mode !== 'FULL' && scope.mode !== 'MIXED') throw new Error(scope.reason)
  const shippingVatDerived = scope?.mode === 'MIXED' ? 0 : deriveShippingVat(order)  // 0 when the order has no shipping charge
  const input: WmsOrderPushInput = {
    orderNumber: wmsPushOrderReference(order),
    externalReference: order.id,
    externalWarehouseId,
    currency: order.currency,
    shippingAddress: recipient.address,
    email: recipient.email,
    phone: recipient.phone,
    vatNumber: order.customerVatNumber,
    ...(order.euVatRegime === 'IOSS' ? { iossStamped: true } : {}),
    comments: null,
    ...courierNamesForOrder(order),
    totalVat: num(order.taxForeign),
    shippingExVat: num(order.shippingForeign),
    shippingVat: 0,
    ...(shippingVatDerived > 0 ? { shippingVatDerived } : {}),
    discountExVat: num(order.discountAmount),
    discountVat: 0,
    // A MIXED part is already net of what was shipped from the warehouse it serves (the scope read does it), so the whole-order build is not netted again (and cannot refuse for it).
    lines: opts?.recordedLines
      ? (recordedPushLines(order) ?? (() => { throw new Error('The warehouse order\'s lines are not recorded, so a change that leaves them as they are cannot be built') })())
      : buildLines(order.lines, refundedQtyByLine(order), order.skuRenameHolds, order.skuRemap, order.sentSkuByLine, scope?.mode === 'MIXED' ? undefined : requirePreShippedByLine(order.preShipped)),
  }
  if (scope?.mode !== 'MIXED') return input
  const minorFactor = 10 ** currencyMinorUnits(order.currency)
  const part: WmsOrderPushInput = {
    ...input,
    totalVat: scope.vatMinor / minorFactor,
    shippingExVat: scope.shippingMinor / minorFactor,
    discountExVat: scope.discountMinor / minorFactor,
    lines: scope.lines.map((line) => {
      if (Math.abs(line.quantity - Math.round(line.quantity)) > 1e-6) throw new Error(`Not sent: line ${line.sku} would go to the WMS with a quantity of ${line.quantity}, which is not a whole number; a person has to correct the order's allocation or its shipments.`)
      return line
    }).map((line) => ({
      // The same per-line SKU as the whole-order build (the scope line names its order line).
      sku: sentSkuForLine({ id: line.lineId, sku: line.sku, productId: order.lines.find((l) => l.id === line.lineId)?.productId }, order.skuRemap, order.sentSkuByLine),
      quantity: line.quantity,
      unitPriceExVat: line.unitPriceExVat,
      unitPriceVat: line.unitPriceVat,
      description: line.description,
    })),
  }
  // MONEY GUARD: a part whose figures do not add up (to the penny) to the part total the scope computed, or whose split across the warehouses does not add up to the
  // order, is not sent. Fail closed, before anything is claimed: a create parks VALIDATION_FAILED (no remote call, no attempt spent), an amendment is refused.
  const verdict = checkMixedPartTotals(scope, part, minorFactor, order.currency)
  if (!verdict.ok) throw new Error(mixedPartTotalRefusal(verdict))
  return part
}

/** Every goods line has been refunded, and the order is not FULL (shipping or another amount is still open), so only this stops an empty warehouse order. */
export const ALL_REFUNDED_REASON = 'Every item of this order has been refunded, so there is nothing to send to the warehouse. Nothing was sent.'
/** Money given back without items covers the goods still to be sent. Names the ways out: "Mark as shipped" is not offered while units are outstanding. */
export const AMOUNTS_COVER_GOODS_REASON = 'The amounts refunded on this order without items cover the value of the goods still to be sent, so nothing was sent to the warehouse. If the goods should not go, refund the rest of the order and cancel it. If they should still go, send them by hand: use Create Shipments on the order, then Ship.'

/**
 * `buildPushInput` for a CREATE: an order with nothing left to send, or whose goods have been paid back as money, is not created at the warehouse. An amendment uses `buildPushInput`
 * itself, because there an empty line set takes the refunded items off the warehouse order.
 */
export function buildCreatePushInput(order: OrderForPush, externalWarehouseId: string, scope?: MixedScope): WmsOrderPushInput {
  const input = buildPushInput(order, externalWarehouseId, scope)
  if (input.lines.length === 0 && order.lines.length > 0) throw new Error(ALL_REFUNDED_REASON)
  if (amountsCoverUnshippedGoods(order, preShippedByLine(order.preShipped))) throw new Error(AMOUNTS_COVER_GOODS_REASON)
  return input
}

/**
 * The SKU actually sent for each order line, for the link's record (WmsOrderPushLink.sentLineSkus): every goods line the payload carried (a MIXED scope: the
 * lines of the scope), keyed by line id, with the quantity sent for the line (ordered less refunded and less the units already shipped outside the warehouse, as buildLines puts it on the wire). Decided by
 * sentSkuForLine, so it is exactly what buildPushInput put on the wire. Written ONLY with a create or an applied line amendment (never with a refused one).
 */
export function sentLineSkusOf(order: OrderForPush, scope?: MixedScope): Record<string, { own: string; sent: string; qty?: number }> {
  const out: Record<string, { own: string; sent: string; qty?: number }> = {}
  if (scope?.mode === 'MIXED') {
    // The record is built from the exact lines buildPushInput sent (the scope's lines, with the scope line's own SKU), not from the order's lines.
    for (const line of scope.lines) {
      if (!line.lineId || !line.sku) continue
      const qty = Number(line.quantity)
      out[line.lineId] = { own: line.sku, sent: sentSkuForLine({ id: line.lineId, sku: line.sku, productId: order.lines.find((l) => l.id === line.lineId)?.productId }, order.skuRemap, order.sentSkuByLine), ...(Number.isFinite(qty) && qty >= 0 ? { qty } : {}) }
    }
    return out
  }
  const refunded = refundedQtyByLine(order)
  // The quantity sent is net of the units already shipped outside the warehouse, as buildLines put it on the wire; a line left with nothing was not sent.
  const shipped = preShippedByLine(order.preShipped)
  for (const line of order.lines) {
    if (!line.id || !line.sku || isMirroredFeeLine(line)) continue
    const sentQty = Math.max(0, (num(line.qty) || 1) - (refunded.get(line.id) ?? 0) - (shipped.get(line.id) ?? 0))
    if (sentQty <= 0) continue
    out[line.id] = { own: line.sku, sent: sentSkuForLine(line, order.skuRemap, order.sentSkuByLine), qty: sentQty }
  }
  return out
}

/**
 * The link's record after a PARTIALLY applied amendment: the record it already holds plus the lines the failed attempt had already added (their `addedSkus`
 * are what was put on the wire), keyed by line id. Null when nothing is to be added. Lines the record already holds under the same snapshot SKU are not touched.
 */
export function addedSkuRecord(order: OrderForPush, scope: MixedScope | undefined, addedSkus: readonly string[]): Record<string, { own: string; sent: string; qty?: number }> | null {
  if (addedSkus.length === 0) return null
  const added = new Set(addedSkus.map((sku) => normaliseSkuForHold(sku)))
  const out: Record<string, { own: string; sent: string; qty?: number }> = { ...(order.sentSkuByLine ?? {}) }
  let changed = false
  for (const [lineId, entry] of Object.entries(sentLineSkusOf(order, scope))) {
    const held = out[lineId]
    if (held && normaliseSkuForHold(held.own) === normaliseSkuForHold(entry.own)) continue
    if (!added.has(normaliseSkuForHold(entry.sent))) continue
    // The quantity is NOT carried over from the plan: a partly applied amendment never proved what the warehouse holds, so the line has no recorded quantity and the close falls back (fail closed).
    out[lineId] = { own: entry.own, sent: entry.sent }
    changed = true
  }
  return changed ? out : null
}

/** Why an amendment of an order holding a kit is refused when the warehouse product id of the kit is unknown and its pinned recipe cannot be turned into component SKUs (fixed wording, SKUs only). */
export function kitRecipeUnreadableReason(sku: string): string {
  return `Not amended: kit ${sku} has no known warehouse product id and no readable pinned recipe (or its recipe names a component with no SKU, or a part-unit quantity), and the warehouse refuses a bare kit SKU on an existing order, so its lines cannot be worked out. Nothing was sent. Fix the kit's recipe or change the lines in the warehouse by hand.`
}

/** The warehouse's product ids and the component SKUs the amendment needs: `kitProductIds` are the kit products, `componentIds` their recipes' components. */
export type KitLookup = (kitProductIds: string[], componentIds: string[]) => Promise<{ skuByProduct: Map<string, string>; externalIdByKitProduct: Map<string, string> }>

/**
 * Attach to every KIT line of an AMENDMENT's payload what the connector needs to add it to an existing order (see WmsOrderPushLine.kit): the kit's warehouse
 * product id when IMS has one linked (the warehouse then explodes the kit with its own recipe, as on create), and the pinned recipe as component SKUs as the
 * fallback. Lines are matched to order lines by the SKU sent. THROWS (the amendment is refused before any write, as every other unbuildable amendment) when a
 * kit line being sent has neither a usable product id nor a usable recipe; a kit refunded to nothing is not in the payload and needs neither. Orders with no
 * kit line are returned untouched without a query. `lookup` defaults to the database (the connector's product links, the components' current SKUs).
 */
export async function attachKitRecipesForAmendment(
  order: OrderForPush,
  input: WmsOrderPushInput,
  connectorId: string,
  lookup: KitLookup = async (kitIds, componentIds) => {
    const skuByProduct = new Map<string, string>()
    const externalIdByKitProduct = new Map<string, string>()
    if (componentIds.length > 0) for (const product of await db.product.findMany({ where: { id: { in: componentIds } }, select: { id: true, sku: true } })) if (product.sku) skuByProduct.set(product.id, product.sku)
    if (kitIds.length > 0) for (const link of await db.wmsProductLink.findMany({ where: { connector: connectorId, productId: { in: kitIds } }, select: { productId: true, externalProductId: true } })) externalIdByKitProduct.set(link.productId, link.externalProductId)
    return { skuByProduct, externalIdByKitProduct }
  },
): Promise<WmsOrderPushInput> {
  type Recipe = { requirements: Array<{ productId: string; perUnit: number }> } | null
  type Entry = { kit: boolean; productId: string | null; recipe: Recipe; recipeFailed: boolean }
  const bySku = new Map<string, Entry[]>()
  for (const line of order.lines) {
    if (!line.sku || isMirroredFeeLine(line)) continue
    let kit = false
    let recipe: Recipe = null
    let recipeFailed = false
    try {
      kit = lineExpandsBeyondItself({ id: line.id, productId: line.productId ?? null, fulfillmentRequirements: line.fulfillmentRequirements, product: line.product })
      if (kit) {
        const snapshot = parseFulfillmentRequirementSnapshot(line.fulfillmentRequirements, line.id ?? null)
        if (snapshot && snapshot.requirements.length > 0) {
          const perProduct = new Map<string, number>()
          for (const requirement of snapshot.requirements) perProduct.set(requirement.productId, (perProduct.get(requirement.productId) ?? 0) + Number(requirement.factor.toString()))
          recipe = { requirements: [...perProduct].map(([productId, perUnit]) => ({ productId, perUnit })) }
        }
      }
    } catch {
      // A pin that cannot be read: a kit with no recipe (the amendment below refuses unless the kit's warehouse product id is known).
      kit = true
      recipeFailed = true
    }
    const key = normaliseSkuForHold(sentSkuForLine(line, order.skuRemap, order.sentSkuByLine))
    const list = bySku.get(key) ?? []
    list.push({ kit, productId: line.productId ?? null, recipe, recipeFailed })
    bySku.set(key, list)
  }
  const kitLines = input.lines.filter((line) => line.quantity > 0 && bySku.get(normaliseSkuForHold(line.sku))?.some((entry) => entry.kit))
  if (kitLines.length === 0) return input
  const componentIds = new Set<string>()
  const kitIds = new Set<string>()
  for (const line of kitLines) for (const entry of bySku.get(normaliseSkuForHold(line.sku)) ?? []) {
    if (entry.productId) kitIds.add(entry.productId)
    for (const requirement of entry.recipe?.requirements ?? []) componentIds.add(requirement.productId)
  }
  let found: Awaited<ReturnType<KitLookup>>
  try {
    found = await lookup([...kitIds], [...componentIds])
  } catch {
    throw new Error(kitRecipeUnreadableReason(kitLines[0].sku))
  }
  const lines = input.lines.map((line) => {
    if (!(line.quantity > 0)) return line
    const entries = bySku.get(normaliseSkuForHold(line.sku))
    if (!entries?.some((entry) => entry.kit)) return line
    // A SKU shared by a kit line and a plain line cannot be told apart: refuse rather than guess.
    if (entries.length !== 1) throw new Error(kitRecipeUnreadableReason(line.sku))
    const entry = entries[0]
    const externalId = entry.productId ? found.externalIdByKitProduct.get(entry.productId)?.trim() : undefined
    const externalProductId = externalId && /^\d+$/.test(externalId) && Number(externalId) > 0 ? externalId : undefined
    const components = entry.recipe?.requirements.map((requirement) => ({ sku: found.skuByProduct.get(requirement.productId) ?? '', perUnit: requirement.perUnit })) ?? []
    const usable = !entry.recipeFailed && components.length > 0 && components.every((component) => component.sku.trim() && component.perUnit > 0 && Number.isInteger(Math.round(component.perUnit * line.quantity * 1e6) / 1e6))
    if (!externalProductId && !usable) throw new Error(kitRecipeUnreadableReason(line.sku))
    return { ...line, kit: { ...(externalProductId ? { externalProductId } : {}), ...(usable ? { components } : {}) } }
  })
  return { ...input, lines }
}

/** The result of mapping the lines a warehouse order holds onto the IMS order's lines (see mapWarehouseItemsToOrderLines). */
export type AdoptedLinesMap = {
  /** The link's record of what the warehouse holds, keyed by IMS line id: the WAREHOUSE's SKU and quantity for every line it holds; a kit line as IMS would have sent it. */
  record: Record<string, { own: string; sent: string; qty?: number }>
  /** Warehouse items no IMS line can account for. */
  unmapped: WmsOrderItemRef[]
  /** The warehouse does not hold exactly what IMS would send now (or holds an unmapped item): the amend pass has something to correct. */
  differs: boolean
}

/**
 * MAP THE LINES A WAREHOUSE ORDER ACTUALLY HOLDS ONTO THE IMS ORDER'S LINES (the order is adopted after a create whose outcome was never recorded).
 * The record is built from the WAREHOUSE's truth, not from what IMS would send now, so the amend pass compares IMS's current lines with what is really there and
 * corrects any difference (a refund, a quantity edit, a remap or a rename after the lost create).
 *  - SKUs match case-insensitively against the line's own SKU, the SKU sentSkuForLine decides, the product's current SKU and the product's remap entry (the same
 *    spirit as the despatch quantity check). Items of one SKU are shared out over the lines carrying it, up to the quantity IMS expects for each, the rest on the last.
 *  - A KIT line (its pinned recipe expands to anything but itself) is not compared, as in the despatch quantity check: the warehouse may list the kit or its
 *    components. It is recorded as IMS would have sent it, and a warehouse item no other line accounts for is taken to belong to a kit line when the order has one.
 *  - A fee line is never an item.
 * Pure.
 */
/** The component PRODUCT ids a kit line's pinned recipe names (to look up their SKUs for mapWarehouseItemsToOrderLines). An unreadable pin names none. */
export function kitComponentProductIds(lines: ReadonlyArray<CandidateLine>): string[] {
  const ids = new Set<string>()
  for (const line of lines) {
    try {
      if (!lineExpandsBeyondItself({ id: line.id, productId: line.productId ?? null, fulfillmentRequirements: line.fulfillmentRequirements, product: line.product })) continue
      const snapshot = parseFulfillmentRequirementSnapshot(line.fulfillmentRequirements, line.id ?? null)
      for (const requirement of snapshot?.requirements ?? []) ids.add(requirement.productId)
    } catch { /* an unreadable pin names no components; the mapper then cannot say which items are the kit's */ }
  }
  return [...ids]
}

export function mapWarehouseItemsToOrderLines(order: OrderForPush, items: ReadonlyArray<WmsOrderItemRef>, options: { componentSkuByProduct?: ReadonlyMap<string, string>; componentAliasesByProduct?: ReadonlyMap<string, ReadonlyArray<string>> } = {}): AdoptedLinesMap {
  const keyOf = (sku: string | null | undefined): string => normaliseSkuForHold(sku ?? '').toLowerCase()
  const refunded = refundedQtyByLine(order)
  const shipped = preShippedByLine(order.preShipped)
  type Candidate = { id: string; own: string; sent: string; keys: Set<string>; exact: Set<string>; kit: boolean; absorbAll: boolean; recipe: Array<{ keys: Set<string>; perUnit: number }> | null; expected: number; ordered: number }
  const candidates: Candidate[] = []
  for (const line of order.lines) {
    if (!line.id || !line.sku || isMirroredFeeLine(line)) continue
    const sent = sentSkuForLine(line, order.skuRemap)
    const keys = new Set<string>()
    const exact = new Set<string>([keyOf(line.sku), keyOf(sent)])
    const remap = line.productId ? order.skuRemap?.[line.productId] : undefined
    for (const sku of [line.sku, sent, line.product?.sku, remap?.sku, ...(remap?.earlier ?? [])]) {
      const key = keyOf(sku)
      if (key) keys.add(key)
    }
    let kit = false
    let absorbAll = false
    let recipe: Array<{ keys: Set<string>; perUnit: number }> | null = null
    try {
      kit = lineExpandsBeyondItself({ id: line.id, productId: line.productId ?? null, fulfillmentRequirements: line.fulfillmentRequirements, product: line.product })
      if (kit) {
        // The kit's own SKU and the SKUs of the components its pinned recipe names. A recipe that cannot be resolved is "cannot say": every unclaimed item is taken to be the kit's.
        const snapshot = parseFulfillmentRequirementSnapshot(line.fulfillmentRequirements, line.id)
        const componentSkus = (snapshot?.requirements ?? []).map((requirement) => options.componentSkuByProduct?.get(requirement.productId))
        if (!snapshot || componentSkus.length === 0 || componentSkus.some((sku) => !sku)) absorbAll = true
        for (const sku of componentSkus) { const key = keyOf(sku); if (key) keys.add(key) }
        // A component renamed since the create (its earlier SKUs, from the rename history), (the pin already expands nested kits to their leaves).
        for (const requirement of snapshot?.requirements ?? []) for (const sku of options.componentAliasesByProduct?.get(requirement.productId) ?? []) { const key = keyOf(sku); if (key) keys.add(key) }
        // The recipe: per component, every key it is known by and the units one kit needs (to compare the component totals the warehouse lists).
        if (!absorbAll && snapshot) {
          // A component named more than once (nested-kit leaves that repeat) is one component with the factors summed.
          const perProduct = new Map<string, number>()
          for (const requirement of snapshot.requirements) perProduct.set(requirement.productId, (perProduct.get(requirement.productId) ?? 0) + Number(requirement.factor.toString()))
          recipe = [...perProduct].map(([productId, perUnit]) => {
            const componentKeys = new Set<string>()
            for (const sku of [options.componentSkuByProduct?.get(productId), ...(options.componentAliasesByProduct?.get(productId) ?? [])]) { const key = keyOf(sku); if (key) componentKeys.add(key) }
            return { keys: componentKeys, perUnit }
          })
        }
      }
    } catch {
      kit = true
      absorbAll = true // a pin that cannot be read is "cannot say": not compared
    }
    const expected = Math.max(0, (num(line.qty) || 1) - (refunded.get(line.id) ?? 0) - (shipped.get(line.id) ?? 0))
    candidates.push({ id: line.id, own: line.sku, sent, keys, exact, kit, absorbAll, recipe, expected, ordered: num(line.qty) || 1 })
  }
  const kits = candidates.filter((candidate) => candidate.kit)

  const groups = new Map<string, { label: string; qty: number; items: WmsOrderItemRef[] }>()
  const unmapped: WmsOrderItemRef[] = []
  for (const item of items) {
    if (!(item.quantity > 0)) continue
    const key = keyOf(item.sku)
    if (!key) { unmapped.push(item); continue }
    const group = groups.get(key) ?? { label: item.sku.trim(), qty: 0, items: [] }
    group.qty += item.quantity
    group.items.push(item)
    groups.set(key, group)
  }

  const record: Record<string, { own: string; sent: string; qty?: number }> = {}
  const kitHeld = new Map<string, number>()
  // Units of each key left over once the order's non-kit lines have had their own quantity (a component SKU a non-kit line also carries is not summed with it).
  const spare = new Map<string, number>()
  for (const [key, group] of groups) {
    // A line already holding another SKU's items is not given a second SKU: the line's own/sent SKU matches first, its aliases (product SKU, remap history) only as a fallback.
    const free = candidates.filter((candidate) => !candidate.kit && !record[candidate.id])
    const exact = free.filter((candidate) => candidate.exact.has(key))
    const lines = exact.length > 0 ? exact : free.filter((candidate) => candidate.keys.has(key))
    if (lines.length === 0) {
      // Accounted for only by a kit line: its own SKU, or a component its pinned recipe names (or any item, when the recipe cannot be resolved).
      if (!kits.some((kit) => kit.keys.has(key) || kit.absorbAll)) unmapped.push(...group.items)
      spare.set(key, (spare.get(key) ?? 0) + group.qty)
      // The warehouse lists the kit under its own SKU: its quantity can be compared (components cannot).
      for (const kit of kits) if (kit.exact.has(key)) kitHeld.set(kit.id, (kitHeld.get(kit.id) ?? 0) + group.qty)
      continue
    }
    let remaining = group.qty
    // NON-KIT LINES HAVE PRECEDENCE for their own quantity of a SKU a kit's recipe also names: what is left over is the kit's component units, not the line's.
    const componentOfKit = kits.some((kit) => kit.recipe?.some((component) => component.keys.has(key)))
    lines.forEach((candidate, index) => {
      const take = index === lines.length - 1 && !componentOfKit ? remaining : Math.min(remaining, candidate.expected)
      remaining -= take
      if (take > 0) record[candidate.id] = { own: candidate.own, sent: group.label, qty: take }
    })
    if (remaining > 1e-6 && componentOfKit) spare.set(key, (spare.get(key) ?? 0) + remaining)
  }
  for (const candidate of candidates) if (candidate.kit && candidate.expected > 0) record[candidate.id] = { own: candidate.own, sent: candidate.sent, qty: candidate.expected }

  // Does the warehouse hold what IMS would send now? Per line: the same SKU (case-insensitive) and quantity; a kit as described below.
  const wanted = new Map(candidates.filter((candidate) => candidate.expected > 0).map((candidate) => [candidate.id, candidate]))
  // A kit is compared where it can be: its expected quantity against the units ordered (a refund or hand shipment changed it), the quantity listed under its own SKU, or, when components are listed, each component total against the recipe times the units ordered. A kit with nothing at all on the warehouse order (added after the lost create) differs.
  let differs = unmapped.length > 0 || Object.keys(record).length !== wanted.size
  for (const kit of kits) {
    if (Math.abs(kit.expected - kit.ordered) > 1e-6) differs = true
    if (!(kit.expected > 0)) continue
    const held = kitHeld.get(kit.id)
    if (held !== undefined) {
      if (Math.abs(held - kit.expected) > 1e-6) differs = true
    } else if (kit.recipe && kit.recipe.length > 0) {
      // Listed as components (or not listed at all, a kit added after the lost create): each component's total must be the recipe times the units ordered.
      for (const component of kit.recipe) {
        let total = 0
        for (const key of component.keys) total += spare.get(key) ?? 0
        if (component.keys.size === 0 || Math.abs(total - component.perUnit * kit.expected) > 1e-6) differs = true
      }
    } else differs = true // no recipe to compare (absorbAll) and no quantity listed under the kit's own SKU: nothing proves the quantity, so the amend pass decides, not this guess
  }
  if (!differs) {
    for (const [id, entry] of Object.entries(record)) {
      const want = wanted.get(id)
      if (!want || keyOf(want.sent) !== keyOf(entry.sent) || Math.abs(want.expected - (entry.qty ?? 0)) > 1e-6) { differs = true; break }
    }
  }
  return { record, unmapped, differs }
}

/** The standing Exceptions row for warehouse items an adopted order holds that no IMS line accounts for. The link is bound regardless; this tells a person. */
export function unmappedAdoptedItemsRefusal(orderId: string, orderNumber: string | null, unmapped: ReadonlyArray<WmsOrderItemRef>, now: Date): RefusedActionInput {
  return {
    entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
    entityId: orderId,
    action: 'WMS_ORDER_ADOPT',
    gate: 'WMS_ADOPTED_ITEM_UNMAPPED',
    permanence: 'PERMANENT',
    severity: 'HIGH',
    intent: { orderNumber, items: unmapped.map((item) => ({ sku: item.sku, quantity: item.quantity })) } as unknown as Prisma.InputJsonValue,
    detail: 'IMS linked this order to the warehouse order that already held it after an unrecorded create. That warehouse order holds items IMS cannot match to a line of the order '
      + `(${unmapped.map((item) => `${item.quantity} x ${item.sku}`).join(', ')}). IMS removes them from the warehouse order with the order's next amendment (while it is still New) and closes this row once that is done; if the order has already left New they stay, so check them in the warehouse.`,
    now,
  }
}

/** A LinkWrite as Prisma takes it: a null `sentLineSkus` (clear the record) is the database NULL, which a Json column only accepts as Prisma.DbNull. */
function toDbLinkWrite<T extends LinkWrite>(data: T): Omit<T, 'sentLineSkus'> & { sentLineSkus?: Prisma.InputJsonValue | typeof Prisma.DbNull } {
  const { sentLineSkus, ...rest } = data
  if (sentLineSkus === undefined) return rest
  return { ...rest, sentLineSkus: sentLineSkus === null ? Prisma.DbNull : (sentLineSkus as Prisma.InputJsonValue) }
}

// Sum refunded quantity per sales-order line so the WMS payload can exclude it.
function refundedQtyByLine(order: { refunds?: Array<{ lines: Array<{ salesOrderLineId: string | null; qty: unknown }> }> }): Map<string, number> {
  const map = new Map<string, number>()
  for (const refund of order.refunds ?? []) {
    for (const line of refund.lines) {
      if (!line.salesOrderLineId) continue
      map.set(line.salesOrderLineId, (map.get(line.salesOrderLineId) ?? 0) + num(line.qty))
    }
  }
  return map
}

// --- Testability boundary -------------------------------------------------
// The sweep's data access is behind a port so the state machine can be unit
// tested with an in-memory fake (see tests/wms-order-push-sweep-state.test.ts),
// mirroring the repository pattern used by the shopping webhook inbox.

type PushState = 'MERGED' | 'PENDING_CREATE' | 'PENDING_VERIFY' | 'SYNCED' | 'PENDING_CANCEL' | 'CANCELLED' | 'DEAD_LETTER' | 'HELD' | 'VALIDATION_FAILED' | 'AMBIGUOUS_CREATE'
type LinkWrite = {
  connector?: string
  /** The IMS warehouse the warehouse order was created for (the order's ship-from at create time). */
  pushWarehouseId?: string | null
  externalOrderId?: string | null
  externalOrderNumber?: string | null
  state?: PushState
  /** Null on every repoint to MERGED: that merge's double-postage check is due. */
  doublePostageCheckedAt?: Date | null
  attempts?: number
  /** A floor on create calls that may have been dispatched (see WmsOrderPushLink.dispatchedCallFloor). Never a retry count. */
  dispatchedCallFloor?: number
  lastError?: string | null
  pushedAt?: Date | null
  lastAttemptAt?: Date | null
  cancelledAt?: Date | null
  courierPending?: boolean
  /** The shipping service of a courier-fallback task that is due and not yet recorded (null once recorded). */
  courierTaskService?: string | null
  /** The stable episode of the due task (written with the marker, before the warehouse call). */
  courierTaskEpisode?: Date | null
  courierForm?: string | null
  courierFormName?: string | null
  /** The SKU sent for each order line (see WmsOrderPushLink.sentLineSkus). Written with the create and with every applied line amendment; null clears it (a link bound to a warehouse order with no record of what it was sent). */
  sentLineSkus?: Record<string, { own: string; sent: string; qty?: number }> | null
  totalMismatchPence?: number | null
  dispatchFailureCount?: number
  dispatchLastError?: string | null
  dispatchDeadLetteredAt?: Date | null
  dispatchUnresolvedCount?: number
  dispatchUnresolvedError?: string | null
  dispatchUnresolvedAt?: Date | null
  dispatchScopeMismatchCount?: number
  dispatchScopeMismatchNextAt?: Date | null
  reconcileCheckedAt?: Date | null
  holdNoticeAt?: Date | null
  cancelNoticeAt?: Date | null
  /** When the warehouse-visible note for that notice was DELIVERED. Null while undelivered (retried by the sweep). */
  holdNoticeCommentAt?: Date | null
  cancelNoticeCommentAt?: Date | null
  /** An amendment of a merged warehouse order was refused and has to be applied by hand (cleared by an operator's acknowledgement). */
  amendNoticeAt?: Date | null
  /** Set while the recorded line ids cannot be trusted (an amendment of the lines may have changed them). */
  lineSnapshotUnsafeAt?: Date | null
  lineSnapshotToken?: string | null
  amendLeaseOwner?: string | null
  amendLeaseExpiresAt?: Date | null
  /** Digest of the header the warehouse order already took while its items were held back (see WmsOrderPushLink.headerAppliedDigest). */
  headerAppliedDigest?: string | null
  /** Mixed-warehouse scope bookkeeping (see WmsOrderPushLink). */
  scopeDirtyAt?: Date | null
  scopeCheckedAt?: Date | null
  scopeFrozenAt?: Date | null
  scopeFrozenReason?: string | null
}

/**
 * 6oyu.2 (Codex): whenever the link starts pointing at a NEW WMS order (release
 * re-create, create-pass success), the previous order's dispatch dead-letter
 * state must not carry over — a stale dispatchDeadLetteredAt would permanently
 * suppress dispatch polling for the fresh order.
 */
const RESET_DISPATCH_FAILURES = {
  dispatchFailureCount: 0,
  dispatchLastError: null,
  dispatchDeadLetteredAt: null,
  // o3d-bjc.9: and the unresolved-record quarantine, for exactly the same
  // reason — the record that could not be read was the PREVIOUS WMS order's.
  dispatchUnresolvedCount: 0,
  dispatchUnresolvedError: null,
  dispatchUnresolvedAt: null,
  // ...and the scope-mismatch back-off: it described the PREVIOUS warehouse order.
  dispatchScopeMismatchCount: 0,
  dispatchScopeMismatchNextAt: null,
  // Same rationale for the reconcile stamp: the recency belonged to the OLD
  // WMS order; the fresh one must rotate to the front of verification.
  reconcileCheckedAt: null,
  // A hold / cancel notice belonged to the PREVIOUS warehouse order; the fresh one has had no hold or cancel refused.
  holdNoticeAt: null,
  cancelNoticeAt: null,
  holdNoticeCommentAt: null,
  cancelNoticeCommentAt: null,
} satisfies LinkWrite

/**
 * How long a link's amendment lease lasts. The sweep is not single-flight, so a lease is what keeps two sweeps from amending one warehouse
 * order. An expired lease leaves the untrusted-ids mark set; the next owner re-reads before anything is trusted. A remote write that stalls
 * past this (several request timeouts) is the accepted limit.
 */
/** How many open serious amendment refusals one sweep re-reads from the warehouse (one read-only fetch each). */
export const AMENDMENT_VERIFY_BATCH = 10

/** The amendment gates whose intent carries lines the warehouse's own lines can be compared with. The unbuildable gate has none and is never verified here. */
const VERIFIABLE_AMEND_GATES = ['WMS_ORDER_NOT_NEW', 'WMS_ORDER_NOT_AMENDABLE'] as const

export const AMEND_LEASE_TTL_MS = 10 * 60_000

/** Where the held create pass's walk stands (a Setting). Cleared when a page comes back short. */
export const HELD_CREATE_CURSOR_KEY = 'wms_order_push_held_create_cursor'

const toRemovalNoteItem = (item: Pick<WmsOrderItemRef, 'externalItemId' | 'sku' | 'quantity'>): RemovalNoteItem => ({ externalItemId: item.externalItemId, sku: item.sku, quantity: item.quantity })

export type WmsPushCandidate = OrderForPush & { shipFromWarehouseId: string | null; pushAttempts: number; /** dispatchedCallFloor of the order's existing link (0 when none). Optional so a test double need not set it. */ pushDispatchedCallFloor?: number }
export type WmsPushUpdateLink = { id: string; externalOrderId: string | null; headerAppliedDigest?: string | null; pushWarehouseId?: string | null; scopeMode?: 'FULL' | 'MIXED' | null; scopeHash?: string | null; scopeDirtyAt?: Date | null; scopeFrozenAt?: Date | null; scopeFrozenReason?: string | null; courierTaskService?: string | null; courierTaskEpisode?: Date | null; pushedAt?: Date | null; courierForm?: string | null; courierFormName?: string | null; amendNoticeAt?: Date | null; order: OrderForPush & { shipFromWarehouseId: string | null; status?: string } }
/**
 * o3d-92fu: a VALIDATION_FAILED link plus the order data the payload is rebuilt from.
 * `lastError` is carried so a re-run that fails for the SAME reason can re-stamp the
 * rotation without re-auditing — the issue asks for the disposition to be recorded once,
 * not once per sweep forever.
 */
export type WmsPushRevalidateLink = {
  id: string
  orderId: string
  lastError: string | null
  attempts: number
  /** A floor on create calls that may have been dispatched (what `wmsCreateOutcomeIsAmbiguous` reads). */
  dispatchedCallFloor: number
  /** o3d-2k5r r2: the columns `wmsOrderMayExist` reads. Carried so the RE-QUEUE decision is made
   *  by the shared rule rather than by trusting the port's where-clause to have filtered. */
  pushedAt: Date | null
  externalOrderId: string | null
  order: OrderForPush & { shipFromWarehouseId: string | null }
}
/**
 * o3d-2k5r r4 — a link PARKED because a create was dispatched for it and its outcome was never
 * recorded. Structurally the revalidation candidate's columns, and for the same reason: the
 * re-queue decision is made from the shared `wmsOrderMayExist` rule rather than by trusting the
 * port's where-clause to have filtered.
 */
export type WmsPushAmbiguousCreateLink = WmsPushRevalidateLink

/**
 * What makes an operator task THE SAME ONE, whichever pass raises it and whatever name it uses for the warehouse order: the lines it is about
 * (so the cancel pass and the obligation pass, which can both raise the task for one removal, raise ONE), or the fact itself.
 */
export const removedLinesBasis = (kind: 'MERGED' | 'PARTIAL', items: ReadonlyArray<{ externalItemId: string }>): string =>
  `${kind === 'MERGED' ? 'lines-removed' : 'lines-partial'}:${items.map((item) => item.externalItemId).sort().join(',')}`
/**
 * A courier fallback is the same task only for the same shipping service: a later fallback for ANOTHER service (the order's method changed) is a new fact
 * and a new task, even when the earlier one is done. The text always names the service the fallback happened for.
 *
 * THE EPISODE makes a LATER fallback for the SAME service a new task too (fallback for A, the operator presses Done, the order moves to a mapped
 * courier, a later amendment falls back to A again: the insert used to match the DONE task and no new task appeared). The episode is the
 * time of the link write that recorded the fallback (`pushedAt`: the create's, or the amendment's), so retries of one episode (the due-marker
 * pass, a verify promotion, an amendment re-run after a failed clear) carry the same value and stay one task. An absent episode keeps the
 * service-only key.
 */
export const courierFallbackBasis = (service: string | null | undefined, episode?: Date | null): string =>
  `courier-fallback:${service ?? '—'}${episode ? `@${episode.toISOString()}` : ''}`

/** The episode of a notice: its timestamp. A later hold or cancel of the same order (the notice having been cleared) is a NEW episode, hence a new task. */
export const noticeEpisode = (intent: 'HOLD' | 'CANCEL', noticeAt: Date): string => `notice:${intent}:${noticeAt.toISOString()}`

/** One warehouse line as an operator reads it: quantity, SKU and the warehouse's own line id. */
export const describeWmsOrderItems = describeTaskLines

/**
 * Which ORDERS the cancel pass pulls from the warehouse: cancelled in IMS, or fully refunded and not yet despatched. ONE definition:
 * the pass selects on it and the exception inbox lists a cancel notice by it, so a link the pass has noticed is always listed.
 */
export const WMS_CANCELLABLE_ORDER_WHERE = {
  OR: [
    { status: 'CANCELLED' as const },
    // A fully-refunded order that has not yet dispatched must be pulled from the WMS too; it keeps its lifecycle status under the
    // orthogonal refund model, so refundStatus (not status) is what flags it for cancellation.
    { refundStatus: 'FULL' as const, status: { notIn: [...POST_DISPATCH_STATUSES, 'CANCELLED' as const] } },
  ],
}

export type WmsPushLinkRef = {
  id: string
  orderId: string
  externalOrderId: string | null
  /** The warehouse's own number for the order (what a merge shows up under). Optional: absent means no merge lookup. */
  externalOrderNumber?: string | null
  /** Attempts already spent on this link (the merge-check retry counter while SYNCED). */
  attempts?: number
  /** SYNCED unless the dispatch sweep re-pointed the link at a merged survivor (MERGED). Absent reads as SYNCED. */
  state?: 'SYNCED' | 'MERGED'
  /** The IMS order's own number, for the warehouse note. Optional: absent falls back to the order id. */
  orderNumber?: string | null
}

/**
 * o3d-2k5r r6 — a HELD link, carrying the evidence its release is decided on.
 *
 * A plain {@link WmsPushLinkRef} was not enough and that was the defect: the release pass could
 * see only the ids, so "was this order's warehouse order actually CANCELLED, or did the WMS merely
 * fail to find one?" was a question it had no column to ask. `cancelledAt` is that column — from
 * this revision the hold pass stamps it only on a CONFIRMED remote cancellation — and the order
 * reference is what the fallback presence probe has to be asked about.
 */
export type WmsPushReleasableLink = WmsPushLinkRef & {
  /** Non-null ONLY where `cancelOrder` answered `cancelled: true`. The affirmative evidence. */
  cancelledAt: Date | null
  order: { id: string; orderNumber: string | null; externalOrderNumber: string | null; paidAt?: Date | null }
}
/**
 * o3d-bjc.8: a PENDING_VERIFY link, carrying OUR identifiers.
 *
 * `orderNumber` and `externalReference` (the sales-order id we send as
 * ExternalOrderReference) come from the local record, never from the create
 * response — an id the WMS handed back for some OTHER order of ours would
 * otherwise verify against itself and the link would go SYNCED pointing at
 * another customer's order.
 */
export type WmsPushVerifyLink = WmsPushLinkRef & {
  orderNumber: string | null
  externalReference: string
  /** Verification attempts already spent — the bound on how long "unknown" may last. */
  verifyAttempts: number
  /** The link's last error: a withdrawn-order cancel failure is recognised by its marker, so its retries are counted apart from ownership reads. */
  lastError?: string | null
  /** A courier-fallback note held back until the id is proven ours. */
  courierPending: boolean
  shippingService: string | null
  /** A courier-fallback task already due for this link (written at create, for the service applied then). */
  courierTaskService?: string | null
  courierTaskEpisode?: Date | null
  /** The link's last push write: the episode of that task when no stable episode was persisted (a marker from before it). */
  pushedAt?: Date | null
}

/**
 * o3d-2k5r r4 — what `claimForCreate` did. A boolean could not express the third answer, and that
 * is precisely why the third answer never happened.
 */
export type WmsCreateClaimOutcome = 'CLAIMED' | 'SKIPPED' | 'PARKED_AMBIGUOUS'
  /** The order's CURRENT paid time, read under the claim lock, is before the producer floor: the bridge's order. Nothing was written. */
  | 'REFUSED_PRE_CUTOVER'

export interface WmsOrderPushPort {
  activeBindings(connector: string): Promise<Array<{ warehouseId: string; externalWarehouseId: string }>>
  /** HELD links whose order is back in a ready+paid state, with the release evidence. */
  releasableHeldOrders(connector: string, limit: number, paidNotBefore?: Date): Promise<WmsPushReleasableLink[]>
  /** Ready+paid orders for bound warehouses with no link or a PENDING_CREATE link. */
  createCandidates(connector: string, boundWarehouseIds: string[], limit: number, paidNotBefore?: Date, rotation?: { afterId: string | null }): Promise<WmsPushCandidate[]>
  /**
   * The position of the held create pass's walk (see the create pass). Optional: a port without one keeps the legacy order, which is only
   * a problem while the producer-side hold stands for the warehouse.
   */
  heldCreateCursor?: { read(): Promise<string | null>; write(afterId: string | null): Promise<void> }
  /**
   * o3d-5r8 — claim a candidate for the remote create, under the order's row lock.
   *
   * The create pass used to call the WMS with NOTHING in IMS recording that a remote
   * create was in flight: the WmsOrderPushLink was written only AFTER pushOrder returned.
   * A concurrent hard delete (deleteSalesOrder) could therefore remove the order while the
   * create was on the wire, the link write would then fail on the missing order, and the
   * WMS would be left holding an order IMS has no record of.
   *
   * Claiming writes the PENDING_CREATE link BEFORE the remote call, under the same row
   * lock deleteSalesOrder takes — so the deleter either sees the link and refuses, or
   * commits first and this claim finds the order gone and returns false.
   *
   * o3d-2k5r r4 — AND IT NEVER HANDS ON AN EXPIRED CLAIM. `'SKIPPED'` when the order is gone, the
   * link has moved on, or another worker's claim is still live. `'PARKED_AMBIGUOUS'` when the claim
   * has LAPSED: a create request left this system and nothing recorded what became of it, so the
   * link is moved to AMBIGUOUS_CREATE *inside this same transaction* — atomically with the decision
   * that it is stale, under the row lock, so no second worker can reach the same conclusion and
   * push. The caller must not call the WMS for either non-`'CLAIMED'` answer.
   */
  claimForCreate(orderId: string, connector: string, attemptedAt: Date, paidNotBefore?: Date): Promise<WmsCreateClaimOutcome>
  /**
   * o3d-92fu — record a PRE-CALL payload-validation failure, under the order's row lock.
   *
   * Deliberately NOT a plain upsert. The candidate list was read before this, so another worker
   * (or this sweep's own earlier pass) can have claimed the order and pushed it in between. An
   * unconditional write would then stamp VALIDATION_FAILED over a SYNCED link — keeping its
   * externalOrderId while dropping the order out of the update, hold, cancel and dispatch passes,
   * with a live warehouse order behind it. So the write happens under the same lock
   * claimForCreate and deleteSalesOrder take, and applies ONLY while the link is still absent or
   * PENDING_CREATE.
   *
   * o3d-2k5r — and it refuses while a PENDING_CREATE claim's LEASE IS STILL FRESH, because a
   * fresh claim is a worker that is inside pushOrder right now. Only an EXPIRED claim is
   * converted, and converting one marks the disposition AMBIGUOUS (dispatchedCallFloor >= AMBIGUOUS_DISPATCHED_CALL_FLOOR):
   * a claim exists only because a remote call was about to be made, and nothing durable records
   * whether it was. Only a disposition this method CREATED — no link existed at all — proves no
   * call was made. See provesNoRemoteWmsCall, which is what the hard-delete guard reads.
   *
   * Returns false when the order no longer exists, the link has moved on, or another worker's
   * claim is still live; the caller then simply skips it, exactly as it does for a refused claim.
   */
  recordValidationFailure(
    orderId: string,
    connector: string,
    error: string,
    attemptedAt: Date,
  ): Promise<boolean>
  /** SYNCED links for ready orders changed since the last push (updatedAt > pushedAt). */
  /**
   * o3d-bjc.8: links whose WMS order was created but never proved ours. They are
   * NOT create candidates (re-pushing would duplicate a real warehouse order)
   * and NOT updatable (we will not amend an order we cannot prove we own) —
   * only the scoped verification is retried.
   */
  verifiableLinks?(connector: string, limit: number): Promise<WmsPushVerifyLink[]>
  updatableLinks(connector: string, limit: number, changedNotBefore?: Date, now?: Date): Promise<WmsPushUpdateLink[]>
  /**
   * The part of the order the warehouse `wmsWarehouseId` serves (lib/domain/wms/mixed-scope.ts), or null while `wms_mixed_warehouse_push_enabled` is off.
   * Optional: a port without it (every test double that predates the feature) sends the whole order, exactly as before.
   */
  loadMixedScope?(orderId: string, wmsWarehouseId: string, linkIsMixed?: boolean): Promise<MixedScope | null>
  /**
   * Fail-closed guard for a NEW create while `wms_mixed_warehouse_push_enabled` is OFF: true when the order has goods (an allocation with units, a shipment with lines)
   * in a warehouse other than `wmsWarehouseId`, i.e. the whole order would put another warehouse's goods on this warehouse's order. Always false while the flag is ON
   * (the scope decides then). THROWS when it cannot be read: the caller then does not push. Optional: a port without it (test doubles that predate the guard) sends as before.
   */
  orderSpansWarehouses?(orderId: string, wmsWarehouseId: string): Promise<boolean>
  /** The scope recorded as SENT for the order's link (rebuilt with current prices), for a header-only amendment while the current scope cannot be sent. */
  loadRecordedMixedScope?(orderId: string): Promise<MixedScope | null>
  /** Freeze a scope change the warehouse refused as past NEW (the dirty mark is cleared only when set at or before `readAt`). */
  freezeMixedScope?(orderId: string, readAt: Date, at: Date): Promise<void>
  /**
   * Record the scope that was just SENT: the scope columns on the link, a new version and its line snapshot when it differs from the one recorded, and
   * clear the dirty mark only when it was set before `readAt` (a change made while the scope was being sent stays dirty).
   */
  recordMixedScope?(orderId: string, scope: MixedScope, readAt: Date): Promise<void>
  /**
   * o3d-92fu — VALIDATION_FAILED links whose order is STILL create-eligible, so the
   * sweep can re-run the (purely local, zero-API-cost) payload build and put the order
   * back in the create queue once someone fixes the data.
   *
   * Without this the disposition is a one-way door: the order leaves createCandidates —
   * which is the whole point, it is what stops batchSize malformed orders starving every
   * later valid order — and nothing would ever bring it back after the SKU is filled in.
   *
   * Eligibility is deliberately the SAME predicate as createCandidates. An order that is
   * no longer ready+paid must NOT be promoted to PENDING_CREATE: PENDING_CREATE blocks the
   * hard-delete guard and VALIDATION_FAILED (at attempts 0) does not, so promoting a
   * cancelled order would silently re-lock the very door this issue opened.
   *
   * Returns the batch AND the true total, because a bounded sweep that reports only what it
   * processed reads as "covered everything" — the overflow is logged from `total`.
   *
   * Optional so existing test ports keep compiling; when absent, the pass does not run.
   */
  revalidatableLinks?(connector: string, boundWarehouseIds: string[], limit: number, paidNotBefore?: Date): Promise<{ links: WmsPushRevalidateLink[]; total: number }>
  /**
   * o3d-2k5r r4 — AMBIGUOUS_CREATE links whose order is STILL create-eligible.
   *
   * The park has to have a door or it is a grave, and the door is the connector's replay policy:
   * on a WMS whose own create refuses a duplicate, re-dispatching cannot mint a second warehouse
   * order however the race falls, so the link goes back in the create queue and heals itself. On a
   * WMS whose create does not, nothing here re-opens it and the reconciliation is a person's.
   *
   * Eligibility is deliberately the SAME predicate as createCandidates', for the same reason the
   * revalidation pass uses it: promoting an order that is no longer ready+paid would re-queue a
   * cancelled order for fulfilment.
   *
   * Returns the batch AND the true total, because a bounded sweep that reports only what it
   * processed reads as "covered everything".
   *
   * Optional so existing test ports keep compiling; when absent, the pass does not run.
   */
  ambiguousCreateLinks?(connector: string, boundWarehouseIds: string[], limit: number, paidNotBefore?: Date): Promise<{ links: WmsPushAmbiguousCreateLink[]; total: number }>
  /**
   * The warehouse's own line ids recorded for this link's order when it was pushed (empty for an order pushed before they were
   * recorded). Optional so existing test ports keep compiling; when absent the merged-order removal does not run and the operator
   * notice is raised as before.
   */
  readOrderItems?(linkId: string): Promise<WmsOrderItemRef[]>
  /**
   * Replace the recorded line ids of an order with this set, read from warehouse order `externalOrderId`, as the AMENDMENT that holds the
   * link's generation `token` (from setLineIdsUnsafe). The `token` is REQUIRED: the write is a compare-and-set on the link still holding
   * it, and a stale owner's write is a no-op that leaves the mark set. There is deliberately NO tokenless variant: the create's snapshot is
   * written by `upsertCreatedLinkWithItems`, in the same transaction that marks the link SYNCED.
   */
  replaceOrderItems?(orderId: string, externalOrderId: string, items: WmsOrderItemRef[], token: string): Promise<void>
  /**
   * THE CREATE PATH'S ONE TRANSACTIONAL WRITE: the link upsert (the state it is SYNCED / PENDING_VERIFY under) and the order's line-id rows
   * in ONE transaction, so there is never a moment when the link is live without its create snapshot, and no later write can overwrite an
   * amendment's. `items` null or empty (the read-back failed or found nothing) writes the link with the untrusted-ids mark SET, never
   * trusted-and-empty. The generic `upsertByOrder` is untouched for every other caller.
   */
  upsertCreatedLinkWithItems?(orderId: string, create: LinkWrite & { connector: string }, update: LinkWrite, externalOrderId: string, items: WmsOrderItemRef[] | null): Promise<void>
  /**
   * `unsafe` true: take the link's AMENDMENT LEASE by compare-and-set (free, expired or already ours) and mark its recorded line ids
   * untrustworthy under a NEW generation token. Returns the token and `wasUnsafe` (whether the mark was ALREADY set before this
   * acquisition, e.g. by an interrupted earlier amendment); null when another owner's lease is live (the caller skips the link).
   * `unsafe` false: clear the mark and the lease ONLY while the link still holds `token` (a stale owner's call is a no-op). The caller
   * must not clear a mark that was already set (`wasUnsafe`): that is cleared only by a verified replacement snapshot or by deleting the
   * stored ids. `previousToken` is the snapshot token the row held before this acquisition (null for the mark a create or adoption leaves).
   * While marked or leased, readOrderItems answers none.
   */
  setLineIdsUnsafe?(linkId: string, unsafe: boolean, token?: string): Promise<{ token: string; wasUnsafe: boolean; previousToken?: string | null } | null>
  /**
   * For the merged-order removal: in ONE transaction (the link row locked), take the amendment lease and read the recorded line ids.
   * LEASED: another owner's lease is live (skip, stay due). UNTRUSTED: the ids are marked untrustworthy or none are recorded (no lease
   * taken; the caller raises the notice). CLAIMED: the lease is held under `token` (release it with releaseAmendLease) and `items` are the ids.
   */
  claimLineIdsForRemoval?(linkId: string): Promise<{ kind: 'LEASED' } | { kind: 'UNTRUSTED' } | { kind: 'CLAIMED'; token: string; items: WmsOrderItemRef[] }>
  /**
   * Release the lease held under `token` WITHOUT clearing the mark (an amendment that failed: the ids stay untrusted). With `restoreSnapshotToken`
   * (string or null) the link's snapshot token is put back to that value in the SAME compare-and-set write: used only when the amendment PROVABLY
   * changed nothing, so a create-unsafe link (token null) does not read as an amend of unknown outcome afterwards.
   */
  releaseAmendLease?(linkId: string, token: string, restoreSnapshotToken?: string | null): Promise<void>
  /** Forget these recorded line ids (lines IMS removed from a merged order). */
  dropOrderItems?(linkId: string, externalItemIds: string[]): Promise<void>
  /** SYNCED links whose order is ON_HOLD. */
  holdableLinks(connector: string, limit: number): Promise<WmsPushLinkRef[]>
  /** SYNCED links whose order is CANCELLED in IMS. */
  cancellableLinks(connector: string, limit: number): Promise<WmsPushLinkRef[]>
  upsertByOrder(orderId: string, create: LinkWrite & { connector: string }, update: LinkWrite): Promise<void>
  /** o3d-6x66: post-create withdrawal re-check, keyed by ORDER (the link id is
   *  not yet in hand at that point). Optional so existing test ports keep
   *  compiling; when absent, the compensation simply does not run. */
  readWithdrawalState?(orderId: string): Promise<{ withdrawalHoldAt: Date | null; withdrawalApprovedAt: Date | null } | null>
  /** o3d-d82p: the storefront-side withdrawal fence, checked immediately
   *  before the claim. Optional so existing test ports keep compiling; when
   *  absent the fence simply does not apply. */
  verifyWithdrawalFence?(orderId: string): Promise<boolean>
  /** o3d-rbyg: ONE batched storefront read per create batch — the subset of these orders the
   *  storefront currently reports withdrawn, whether or not IMS has ever heard of it. Optional so
   *  existing test ports keep compiling; when absent, no screening happens. */
  screenLiveWithdrawals?(orderIds: string[]): Promise<ReadonlySet<string>>
  /** o3d-rbyg: the LIVE storefront withdrawal verdict for one order. `null` means the storefront
   *  could not be read, which is NOT the same as "not withdrawn". Optional; absent = no live
   *  recheck, and the IMS markers remain the only trigger. */
  readLiveWithdrawal?(orderId: string): Promise<{ withdrawn: boolean; approved: boolean } | null>
  /** o3d-rbyg: does a STANDING withdrawal tombstone exist for this order? The durable half of the
   *  fence — a local read that an outage cannot change the answer of. It says only that a
   *  withdrawal stands, never what to do about it. Optional; absent = the tombstone is not
   *  consulted. */
  readWithdrawalTombstone?(orderId: string): Promise<{ standing: boolean } | null>
  updateLinkByOrder?(orderId: string, data: LinkWrite): Promise<void>
  updateLink(id: string, data: LinkWrite): Promise<void>
  /**
   * Apply `data` ONLY while the link is still in `state` AND still points at `externalOrderId`; false when it has moved on (re-pointed
   * at a merged survivor, released, re-created). A notice is a statement about ONE warehouse order, so it is written under that
   * predicate and a stale one can never land on a link that now means something else. Optional so existing test ports keep
   * compiling; when absent the write is the plain `updateLink`.
   */
  /**
   * Notices that no longer describe the order: the hold notice once the IMS order has left ON_HOLD, the cancel notice once it is no
   * longer cancellable. Cleared (with their note-delivery stamps) so a LATER hold or cancel of the same warehouse order is sent and
   * noticed afresh instead of being skipped behind a stale notice. Optional so existing test ports keep compiling.
   */
  clearStaleNotices?(connector: string): Promise<number>
  /**
   * The removal-note obligation store (see removal-note-obligation.ts). `recordRemovalNote` writes the 'intended' row BEFORE the first remote
   * delete and leaves an existing row exactly as it is; `updateRemovalNote` merges a patch into an existing row (false when none);
   * `removalNoteContext` reads what the obligation's link and order are NOW, so a row that no longer describes anything is never acted on.
   */
  recordRemovalNote?(connector: string, note: { linkId: string; orderId: string; externalOrderId: string; items: RemovalNoteItem[] }): Promise<WmsRemovalNoteObligation>
  readRemovalNote?(connector: string, linkId: string, externalOrderId: string): Promise<WmsRemovalNoteObligation | null>
  updateRemovalNote?(connector: string, linkId: string, externalOrderId: string, patch: Partial<Pick<WmsRemovalNoteObligation, 'state' | 'items' | 'detail' | 'verified' | 'taskRaised'>>): Promise<boolean>
  pendingRemovalNotes?(connector: string, limit: number): Promise<WmsRemovalNoteObligation[]>
  clearRemovalNote?(connector: string, linkId: string, externalOrderId: string): Promise<boolean>
  removalNoteContext?(linkId: string): Promise<{ linkState: string; externalOrderId: string | null; orderId: string; orderNumber: string | null; erased: boolean; cancellable: boolean } | null>
  /** Notices whose operator task has not been recorded (raising it failed, or the notice predates operator tasks). */
  noticesAwaitingComment?(connector: string, limit: number): Promise<Array<{ id: string; orderId: string; externalOrderId: string; state: 'SYNCED' | 'MERGED'; intent: 'HOLD' | 'CANCEL'; noticeAt: Date; orderNumber?: string | null; externalOrderNumber?: string | null; lastError?: string | null }>>
  /** Record one operator task ("raise a query"), once: true when a new row was written, false when the same task already exists. A rejection means it was NOT recorded. */
  raiseOperatorTask?(task: WmsOperatorTaskInput): Promise<boolean>
  /**
   * o3d-2q9vp: raise the "ask the warehouse to send the remaining units" tasks for orders whose shipped units were returned and refunded (the push subtracts the GROSS refund;
   * IMS demand nets only returned shipped units). Returns the number of NEW tasks. Behind `wms_refund_remainder_task_enabled`; changes no quantity at the warehouse.
   */
  raiseRefundRemainderTasks?(connector: string): Promise<{ raised: number; failed: number }>
  /**
   * Record a refused or stalled action (lib/domain/refused-actions.ts): an idempotent upsert on (entity, action, gate). THROWS when it cannot be
   * written: the caller then leaves the link due rather than advancing it over a refusal nobody can see. Absent: nothing is recorded (test doubles).
   */
  recordRefusedAction?(input: RefusedActionInput): Promise<void>
  /**
   * Open HIGH amendment refusals of this connector's linked orders, with the lines IMS wanted the warehouse order to hold, oldest first. Read by the
   * verification pass, which closes one only when the warehouse's own lines match.
   */
  openAmendmentRefusals?(connector: string, limit: number): Promise<Array<{ orderId: string; externalOrderId: string; lines: Array<{ sku: string; quantity: number }>; }>>
  /** Close this order's open refusals of one action: the action later succeeded. */
  resolveRefusedActions?(orderId: string, action: RefusedActionInput['action'], gate?: string | readonly string[], exceptGate?: string | readonly string[]): Promise<void>
  /** Live links with a courier-fallback task due and not yet recorded. */
  courierTasksDue?(connector: string, limit: number): Promise<Array<{ orderId: string; externalOrderId: string; externalOrderNumber: string | null; orderNumber: string | null; service: string; pushedAt?: Date | null; courierTaskEpisode?: Date | null }>>
  /** Persist the courier due-marker for this order and service BEFORE an amendment call, only while none is set. True when this call set it. */
  setCourierTaskDue?(orderId: string, service: string, episode?: Date): Promise<boolean>
  /** The courier task for this order and service is recorded: clear the due-marker (only while it still names this service). */
  clearCourierTaskDue?(orderId: string, service: string): Promise<void>
  /** Operator tasks still open for this connector (information for the sweep's result). */
  countOpenOperatorTasks?(connector: string): Promise<number>
  /** Test seam for the double-postage flag raised after a link is re-pointed as MERGED; production leaves it unset (the real function runs). */
  flagDoublePostage?(linkId: string): Promise<unknown>
  updateLinkIfLinked?(
    id: string,
    expect: {
      state: 'SYNCED' | 'MERGED'
      externalOrderId: string
      /** Also require the link's hold / cancel notice to still carry exactly this timestamp (the notice that was read). */
      holdNoticeAt?: Date
      cancelNoticeAt?: Date
    },
    data: LinkWrite,
  ): Promise<boolean>
  /**
   * o3d-2k5r r2 — apply `data` ONLY while the link is still in `fromState`; false when it has
   * moved on. The convention already exists in order-reconcile-sweep (its per-attempt CAS), and
   * it exists for this reason.
   *
   * `updateLink` is a bare `update({ where: { id } })`: no row lock, no predicate. Every pass in
   * this sweep reads its batch and then writes it back some milliseconds later, and the cron
   * rate-limits sweeps without serialising them — so between the read and the write another
   * worker can have claimed the link, pushed it, and settled it. An unguarded write then stamps
   * a pre-push state over a settled one, and the create pass — whose candidate query selects on
   * state alone — pushes the SAME order a second time. Two warehouse orders, goods shipped
   * twice, which is the exact failure the claim lease exists to prevent.
   *
   * The state predicate is also what makes clearing `lastAttemptAt` here safe: a claim is
   * granted only from PENDING_CREATE, so at the instant a write guarded on any OTHER state
   * applies, no create claim can be live and the column being cleared is a rotation stamp
   * rather than a lease. A claim can only be taken after this write has committed, and it is
   * taken under the order's row lock.
   */
  updateLinkIfState(id: string, fromState: PushState, data: LinkWrite): Promise<boolean>
  /**
   * Bind a parked create to the warehouse order that already holds it AND record what that order holds (see bindAdoptedCreateWithLines): one transaction, the order
   * re-read inside it. Optional: a port without it binds with updateLinkIfState and a record mapped from the sweep's own (earlier) snapshot of the order.
   */
  bindAdoptedCreate?(args: Omit<AdoptBindArgs, 'where'>): Promise<AdoptBindResult>
  /**
   * COMPARE-AND-SET ON THIS WORKER'S OWN CREATE CLAIM. Writes `data` only while the order's link is still
   * PENDING_CREATE and its `lastAttemptAt` (the create dispatch stamp) is still exactly `stamp`, the value
   * this worker wrote at claim time. A newer worker's claim carries a different stamp, so the write then
   * matches nothing and returns false: a late finisher can never erase or overwrite someone else's claim.
   * Optional: a port without it simply leaves the stamp in place (the safe direction).
   */
  updateLinkIfCreateClaimOwned?(orderId: string, stamp: Date, data: LinkWrite): Promise<boolean>
  /** The order's CURRENT paid and creation times, read fresh (never the candidate snapshot). Absent: the caller falls back to its snapshot. */
  readOrderObligationTimes?(orderId: string): Promise<{ paidAt: Date | null; createdAt: Date | null } | null>
  /**
   * The order's CURRENT push fields (the same select the candidate list uses, plus the erasure marker), read under the order
   * lock in a short transaction at the push boundary. The core builds the payload it sends from THIS, not from the earlier list
   * read, and refuses an erased order. Absent: the caller uses its snapshot (test doubles). A rejection fails closed.
   */
  reloadOrderForPush?(orderId: string, sentToWarehouseId?: string | null, connectorId?: string, forAmendment?: boolean): Promise<Partial<OrderForPush> | null>
  /**
   * The systemic-failure circuit breaker's state and incident (lib/domain/wms/systemic-failure.ts). Optional: a port without one
   * keeps the legacy behaviour (a record is parked the moment its retries run out), which is what test doubles get.
   *
   * With it, exhausted creates and verifications are not parked inline: the park is DECIDED once, at the end of the pass, because
   * that is the only point where one broken record and a broken connector can be told apart.
   */
  systemicBreaker?: SystemicFailureStore
  /** q66in.4.6: audit-grade timeline row for a connector mutation — must never throw. */
  recordEvent(event: WmsMutationEventInput): Promise<void>
}

/**
 * The push input as the connector will actually send it: a connector that derives a figure from its own settings (Mintsoft's shipping VAT) resolves it
 * HERE, before the total guard and the audit intent read the input, so what is checked and recorded is what goes on the wire. A connector with no such
 * step, leaves the input as built. A resolver that THROWS is NOT swallowed: the send would otherwise read the settings again and could put a figure on the wire that the
 * guard and the audit never saw, so the caller refuses the push for that order (nothing is sent) and it is retried on a later sweep.
 */
async function resolveConnectorPushInput(connector: { resolvePushInput?: (input: WmsOrderPushInput) => Promise<WmsOrderPushInput> }, input: WmsOrderPushInput): Promise<WmsOrderPushInput> {
  if (typeof connector.resolvePushInput !== 'function') return input
  return connector.resolvePushInput(input)
}

/** PII-free projection of a push input for the audit timeline: what IMS asked the WMS to hold. */
function pushIntentSummary(input: WmsOrderPushInput) {
  return {
    orderNumber: input.orderNumber,
    externalWarehouseId: input.externalWarehouseId,
    currency: input.currency,
    courierService: input.courierService,
    totalVat: input.totalVat,
    shippingExVat: input.shippingExVat,
    shippingVat: input.shippingVat,
    discountExVat: input.discountExVat,
    discountVat: input.discountVat,
    lines: input.lines.map((line) => ({ sku: line.sku, quantity: line.quantity, unitPriceExVat: line.unitPriceExVat, unitPriceVat: line.unitPriceVat })),
  }
}

type PushConnector = Pick<
  WmsConnector,
  // o3d-2k5r r3: `probeOrderPresence` is the connector-AUTHORITATIVE absence check the
  // revalidation pass needs before it may re-open a create whose outcome is unknown. Tri-state on
  // purpose: only MISSING means "verifiably no such order", and a merged/ambiguous match must
  // never be reported as MISSING.
  'pushOrder' | 'resolvePushInput' | 'updateOrder' | 'cancelOrder' | 'verifyPushedOrder' | 'probeOrderPresence' | 'reconcileAmbiguousCreate' | 'findMergedSurvivor' | 'removeOrderItems' | 'cancelMergedOrder' | 'fetchOrderItemRefs' | 'fetchOwnOrderItemRefs'
>

/**
 * Testable core of the order-push sweep — operates purely on the injected
 * connector + port. The production entry point (runWmsOrderPushSweep) wires the
 * active connector and the Prisma-backed port.
 */
/**
 * How long an order refused for holding goods in more than one warehouse (the create guard, flag OFF) leaves the create queue before it is read again. Without this the
 * refused orders stay the oldest-updated candidates and fill every batch, starving the sendable orders behind them. An allocation written after the refusal brings the order
 * back at once; otherwise it is read again after this long (a refusal re-stamps it, so a large mixed backlog is walked a batch at a time).
 */
export const SPAN_REFUSAL_RECHECK_MS = 30 * 60 * 1000

/** The orders to leave out of this sweep's create query: open spanning refusals seen within the recheck window with no allocation written since. */
export function spanRefusalExclusions(
  open: ReadonlyArray<{ entityId: string; lastSeenAt: Date }>,
  latestAllocationWrite: ReadonlyMap<string, Date>,
  now: Date,
): string[] {
  return open
    .filter((row) => now.getTime() - row.lastSeenAt.getTime() < SPAN_REFUSAL_RECHECK_MS)
    .filter((row) => {
      const written = latestAllocationWrite.get(row.entityId)
      return !written || written.getTime() <= row.lastSeenAt.getTime()
    })
    .map((row) => row.entityId)
}

export async function runWmsOrderPushSweepCore(
  connector: PushConnector,
  connectorId: string,
  port: WmsOrderPushPort,
  options?: {
    batchSize?: number
    now?: () => Date
    /**
     * Where the connector's create-replay policy is read from. Defaults to the shipped registry.
     *
     * This is a seam, not a hook: with one shipped connector, every refusal path below that turns
     * on `client-side-dedupe-only` would be reachable in tests only via an UNREGISTERED id, and an
     * unregistered id fails closed for a different reason (we have never heard of it). Passing a
     * registry that really contains such a connector is what separates "refused because the policy
     * says so" from "refused because nothing is known" — see tests/wms-second-connector-seam.test.ts.
     */
    registry?: WmsCreateReplayPolicySource
    /** Test seam: the environment and clock the producer-side hold reads. Defaults to the process. */
    producerContext?: ProducerDecisionContext
  },
): Promise<WmsOrderPushSweepResult> {
  const result: WmsOrderPushSweepResult = { created: 0, verified: 0, verifyQuarantined: 0, verifyUnresolved: 0, updated: 0, cancelled: 0, held: 0, released: 0, failed: 0, deadLettered: 0, validationFailed: 0, revalidated: 0, revalidateAmbiguous: 0, createClaimParked: 0, fenceCheckErrors: 0, claimErrors: 0, linkWriteErrors: 0, ambiguousCreateRequeued: 0 }
  if (!connector.pushOrder) return { ...result, skipped: 'Active WMS connector has no order-push support' }

  const batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE
  const now = options?.now ?? (() => new Date())
  const registry = options?.registry
  const producerContext = options?.producerContext
  // MIXED-WAREHOUSE SCOPE (see lib/domain/wms/mixed-scope.ts). Undefined while the feature is off or the port cannot read it: every build below is then
  // exactly what it was before the feature existed. A read that FAILS is not "off": the caller skips the order this sweep rather than send the whole of
  // what may be a mixed order.
  // `linkIsMixed`: the link was pushed as a PART. Its scope is then read whatever the flag says (the decision is driven by the link's own data, so turning the
  // flag off can never make the next amendment send the whole order).
  const loadScope = async (orderId: string, warehouseId: string | null | undefined, linkIsMixed = false): Promise<MixedScope | undefined> => {
    if (!port.loadMixedScope || !warehouseId) return undefined
    return (await port.loadMixedScope(orderId, warehouseId, linkIsMixed)) ?? undefined
  }

  // FAIL-CLOSED CREATE GUARD (flag OFF only; the port answers false while it is on). With the mixed-warehouse push off a create sends the WHOLE order, so an order
  // whose goods sit in more than one warehouse would have the warehouse pick another warehouse's goods. It is refused here: no link, no claim, no attempt. A standing HIGH
  // row tells a person (split or reallocate the order, or enable the mixed-warehouse push); the order is offered again every sweep and is sent once it is no longer mixed.
  // An order that cannot be read, or a row that cannot be written, is not pushed either, and counts as failed.
  const refuseCreateIfSpansWarehouses = async (order: { id: string; orderNumber: string | null }, warehouseId: string | null | undefined): Promise<'CLEAR' | 'REFUSED' | 'FAILED'> => {
    if (!port.orderSpansWarehouses || !warehouseId) return 'CLEAR'
    try {
      if (!(await port.orderSpansWarehouses(order.id, warehouseId))) return 'CLEAR'
    } catch (spanError) {
      console.error(`[wms-order-push] could not tell whether ${order.id} holds goods in more than one warehouse; not sent: ${scrubWmsError(spanError, 'read failed')}`)
      result.failed += 1
      return 'FAILED'
    }
    console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} has items in more than one warehouse and the mixed-warehouse push is off — NOT sent`)
    try {
      await port.recordRefusedAction?.({
        entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
        entityId: order.id,
        action: 'WMS_ORDER_CREATE',
        gate: 'WMS_ORDER_SPANS_WAREHOUSES',
        permanence: 'RETRYABLE',
        severity: 'HIGH',
        intent: { orderNumber: order.orderNumber ?? null } as unknown as Prisma.InputJsonValue,
        detail: 'This order has items in more than one warehouse, so it was not sent to the warehouse: sending it whole would have the warehouse pick goods held elsewhere. '
          + 'Split or reallocate the order so it is held in one warehouse, or enable the mixed-warehouse push. IMS offers it again on every sweep and sends it once it is no longer mixed.',
        now: now(),
      })
    } catch (recordError) {
      console.error(`[wms-order-push] could not record the refusal of mixed-warehouse order ${order.id}`, recordError)
      result.failed += 1
      return 'FAILED'
    }
    return 'REFUSED'
  }

  // THE PRODUCER-SIDE HOLD (see lib/connectors/wms/producer-seam.ts). Every operation below that writes to the warehouse asks
  // the seam BEFORE it claims, records or calls anything, and a shadow answer changes no state: no claim, no link write, no
  // attempt, no failure. Unenforced (the default) every answer is `proceed` and nothing below differs from before.
  let shadowedCount = 0
  let shadowUnrecordedCount = 0
  // THE SYSTEMIC-FAILURE BREAKER (lib/domain/wms/systemic-failure.ts). A create or verification that has run out of retries is NOT
  // parked where it fails: it is collected here and the park is decided once, at the end of the pass, when one broken order and a
  // broken connector can be told apart. Without a breaker on the port, exhaustion parks inline exactly as it always did.
  const breaker = port.systemicBreaker
  const createPass = { attempted: 0, failed: 0, lastError: null as string | null }
  const exhaustedCreates: Array<{ orderId: string; orderNumber: string | null; attempts: number; dispatchedCallFloor: number; message: string; stamp: Date; definite: boolean }> = []
  const verifyPass = { attempted: 0, failed: 0, lastError: null as string | null }
  let systemicSuppressed = 0
  const exhaustedVerifies: Array<{ linkId: string; orderId: string; externalOrderId: string; attempts: number; message: string; stamp: Date; cancelIntent?: 'order_cancel' | 'order_hold' }> = []
  let recoveryRefusedCount = 0
  /** THE SINGLE FLOOR of this sweep: the create query and every re-queue into PENDING_CREATE read it, so they cannot disagree. Null: not enforced, or not live. */
  const createFloor = wmsCreateObligationFloor(connectorId, producerContext)
  const refuseRequeue = (link: { id: string; order: { paidAt?: Date | null } }, from: string): boolean => {
    if (!wmsPaidBeforeCreateFloor(link.order.paidAt, createFloor)) return false
    recoveryRefusedCount += 1
    console.warn(`[wms-order-push] link ${link.id} (${from}) was NOT re-queued: its order was paid before the live-from instant, so IMS cannot create it; the link is left as it was`)
    return true
  }
  /** Whether this installation's warehouse is outside its live phase: the passes that only RE-OPEN creates stand down. */
  const warehouseHeld = wmsProducerHold(connectorId, producerContext).held

  // q66in.4.6 audit timeline: one event per remote mutation (attempted or
  // succeeded), best-effort — an audit failure must never fail the sweep.
  const audit = async (event: Omit<WmsMutationEventInput, 'connector' | 'direction' | 'triggeredBy'>) => {
    try {
      await port.recordEvent({ connector: connectorId, direction: 'OUTBOUND', triggeredBy: 'order-push-sweep', ...event })
    } catch (error) {
      console.error('[wms-order-push] failed to record audit event', error)
    }
  }

  // IMS WRITES NO COMMENT TO THE WAREHOUSE. The warehouse's staff do not read order comments (only a query reaches them, and the API cannot
  // raise one), so wherever IMS used to post a note it records an operator task instead: "raise a query for order X saying Y", listed on
  // Sync > Exceptions with a Done action (operator-tasks.ts). Raising a task is a local write: it needs no producer-seam clearance, is never
  // shadowed, and sends nothing.
  /** Raise one task; true when the task is recorded (new or already there), false when it could not be (logged, counted: the cron reports it). Never throws. */
  const raiseTaskBestEffort = async (task: Omit<WmsOperatorTaskInput, 'connector'>): Promise<boolean> => {
    if (!port.raiseOperatorTask) return false
    try {
      if (await port.raiseOperatorTask({ connector: connectorId, ...task })) operatorTasksRaised += 1
      return true
    } catch (error) {
      operatorTaskErrorCount += 1
      console.error('[wms-order-push] failed to raise an operator task', error)
      return false
    }
  }
  /** The same, but a failure THROWS: for the steps that must not go on without the task (closing a link whose lines were removed). */
  const raiseTaskOrThrow = async (task: Omit<WmsOperatorTaskInput, 'connector'>): Promise<void> => {
    if (!port.raiseOperatorTask) return
    if (await port.raiseOperatorTask({ connector: connectorId, ...task })) operatorTasksRaised += 1
  }

  /**
   * Record an amendment the warehouse order could not take. Severity comes from the INTENT: it is HIGH when the lines (SKU or quantity) differ from the
   * lines recorded on the warehouse order (or cannot be compared), LOW when only money, courier or other header data moved. A HIGH one also raises an
   * operator task carrying the exact lines IMS wants (the owner's ruling: warehouse-facing follow-up is a person raising a query, never an order comment).
   */
  const recordRefusedAmendment = async (link: { id: string; externalOrderId: string | null; order: { id: string; orderNumber: string | null } }, input: WmsOrderPushInput, wmsStatus: string): Promise<void> => {
    if (!port.recordRefusedAction) return
    const status = scrubWmsError(wmsStatus, 'unknown')
        const recorded = port.readOrderItems ? await port.readOrderItems(link.id).catch(() => null) : null
    const lineChange = classifyAmendmentLineChange(input.lines.map((line) => ({ sku: line.sku, quantity: Number(line.quantity) })), recorded)
    const severity = amendmentSeverity(lineChange)
    const notNew = wmsStatus === 'NOT_NEW'
    await port.recordRefusedAction({
      entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
      entityId: link.order.id,
      action: 'WMS_ORDER_AMEND',
      gate: notNew ? 'WMS_ORDER_NOT_NEW' : 'WMS_ORDER_NOT_AMENDABLE',
      permanence: 'PERMANENT',
      severity,
      intent: { ...pushIntentSummary(input), wmsStatus: status, lineChange } as unknown as Prisma.InputJsonValue,
      detail: notNew
        ? 'The warehouse order is already past NEW, so IMS could not amend it and changed nothing there.'
        : `The warehouse order could not be amended (warehouse status ${status}) and IMS changed nothing there.`,
      now: now(),
    })
    if (severity === 'HIGH' && link.externalOrderId) {
      const orderRef = link.order.orderNumber ?? link.order.id
      await raiseTaskBestEffort({
        orderId: link.order.id,
        externalOrderId: link.externalOrderId,
        reason: 'AMENDMENT_NOT_APPLIED',
        queryText: amendmentNotAppliedQuery(link.externalOrderId, orderRef, input.lines.map((line) => ({ sku: line.sku, quantity: Number(line.quantity) })), status),
        payload: { orderNumber: link.order.orderNumber ?? null },
        // The same intent is one task; a changed intent (different lines) is a new one.
        dedupeBasis: `amend:${JSON.stringify(input.lines.map((line) => [line.sku, Number(line.quantity)]).sort())}`,
      })
    }
  }

  /**
   * Record an amendment IMS could not build (see the amendment pass). Retryable: it clears itself when the order builds again. Never throws.
   * SEVERITY FOLLOWS WHAT CHANGED, not the bare fact that the order was touched:
   *   - a removed delivery street is a change to the address: HIGH.
   *   - a withheld store-credit review (or any other cause): the lines IMS would send are compared with the lines recorded on the warehouse order. Differing
   *     or unreadable lines: HIGH. Identical lines: nothing the warehouse picks has changed, so a store-credit review (an expected, separately queued state)
   *     raises NO row, and any other cause is LOW. A plain updatedAt bump with no buildable difference therefore never raises a HIGH row.
   */
  const recordUnbuildableAmendment = async (link: { id: string; order: { id: string; orderNumber: string | null; lines?: unknown } }, order: OrderForPush, error: unknown): Promise<void> => {
    if (!port.recordRefusedAction) return
    try {
      const message = error instanceof Error ? error.message : ''
      let severity: 'HIGH' | 'MEDIUM' | 'LOW' = 'HIGH'
      // A SKU-rename hold is a known, self-clearing wait (the warehouse product has to be renamed). It is MEDIUM only when it is the SOLE reason, i.e. the
      // lines IMS would send are the lines already recorded on the warehouse order; a change that also alters the lines is HIGH like any other (o3d-k6x6m).
      const renameHold = message.startsWith(SKU_RENAME_HOLD_REASON_PREFIX)
      if (message !== NO_DELIVERY_STREET_REASON) {
        let lineChange: AmendmentLineChange = 'UNKNOWN'
        try {
          // The lines are compared as they would be SENT (the same per-line SKU as the build); for a rename hold a held line is compared under the SKU the
          // warehouse order carries (the open row's wmsValue): the rename itself is not a change of lines.
          const heldAs = new Map((renameHold ? (order.skuRenameHolds ?? []) : []).flatMap((hold) => (hold.wmsValue ? [[hold.productId, hold.wmsValue] as const] : [])))
          const skuAsRecorded = new Map(order.lines.map((l) => [sentSkuForLine(l, order.skuRemap, order.sentSkuByLine), heldAs.get(l.productId ?? '') ?? sentSkuForLine(l, order.skuRemap, order.sentSkuByLine)] as const))
          const wanted = buildLines(order.lines, refundedQtyByLine(order), undefined, order.skuRemap, order.sentSkuByLine, requirePreShippedByLine(order.preShipped)).map((line) => ({ sku: skuAsRecorded.get(line.sku) ?? line.sku, quantity: Number(line.quantity) }))
          const recorded = port.readOrderItems ? await port.readOrderItems(link.id).catch(() => null) : null
          lineChange = classifyAmendmentLineChange(wanted, recorded)
        } catch {
          lineChange = 'UNKNOWN'
        }
        if (lineChange === 'UNCHANGED') {
          if (renameHold) severity = 'MEDIUM'
          else {
            if (message === STORE_CREDIT_PUSH_WITHHELD_REASON) return
            severity = 'LOW'
          }
        }
      }
      await port.recordRefusedAction({
        entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
        entityId: link.order.id,
        action: 'WMS_ORDER_AMEND',
        gate: 'WMS_AMEND_UNBUILDABLE',
        permanence: 'RETRYABLE',
        severity,
        intent: { orderNumber: link.order.orderNumber ?? null } as unknown as Prisma.InputJsonValue,
        detail: error instanceof AllShippedError
          ? `Every unit of this order has already shipped outside the warehouse, but the warehouse order still holds units: cancel the warehouse order in the warehouse system (IMS does not cancel it) so nothing ships twice. Changes to the order's address and service still reach the warehouse order.`
          : `IMS could not build this order's change for the warehouse, so nothing was sent for its lines and the warehouse order may be out of date: ${scrubWmsError(error, 'unknown reason')}`,
        now: now(),
      })
    } catch (recordError) {
      console.error('[wms-order-push] could not record an unbuildable amendment', recordError)
    }
  }

  /** The order builds again: the unbuildable row (and only that gate) is closed, whatever the connector then answers. The outcome's own row or gate takes over. Never throws. */
  const closeUnbuildableAmendment = async (orderId: string): Promise<void> => {
    try {
      await port.resolveRefusedActions?.(orderId, 'WMS_ORDER_AMEND', 'WMS_AMEND_UNBUILDABLE')
    } catch (resolveError) {
      console.error('[wms-order-push] could not close an unbuildable amendment', resolveError)
    }
  }

  /**
   * The courier-fallback task for ONE service on ONE order. When it is recorded the link's due-marker is cleared (only for this service), so a task
   * that could not be recorded stays due and is raised by the courier pass of a later sweep whether or not the order is amended.
   */
  const raiseCourierTask = async (t: { orderId: string; externalOrderId: string; warehouseRef: string; orderRef: string; orderNumber: string | null; service: string | null; episode?: Date | null }): Promise<boolean> => {
    const ok = await raiseTaskBestEffort({
      orderId: t.orderId, externalOrderId: t.externalOrderId, reason: 'COURIER_FALLBACK',
      queryText: courierFallbackQuery(t.warehouseRef, t.orderRef, t.service),
      dedupeBasis: courierFallbackBasis(t.service, t.episode),
      payload: { orderNumber: t.orderNumber },
    })
    if (ok) await port.clearCourierTaskDue?.(t.orderId, t.service ?? '—').catch((e) => console.error('[wms-order-push] could not clear the courier task marker', e))
    return ok
  }

  /** The link write that promotes a verified link to SYNCED carries the courier due-marker whenever the link is courier-pending. */
  const courierDueOnPromotion = (link: { courierPending: boolean; shippingService: string | null; courierTaskService?: string | null; courierTaskEpisode?: Date | null; pushedAt?: Date | null }): { courierTaskService?: string; courierTaskEpisode?: Date } =>
    link.courierPending
      ? { courierTaskService: link.courierTaskService ?? link.shippingService ?? '—', ...((link.courierTaskEpisode ?? link.pushedAt) ? { courierTaskEpisode: (link.courierTaskEpisode ?? link.pushedAt) as Date } : {}) }
      : {}
  /** The episode a due task is keyed on: the persisted one, else (a marker from before it) the link's push time. */
  const dueEpisode = (link: { courierTaskEpisode?: Date | null; pushedAt?: Date | null }): Date | null => link.courierTaskEpisode ?? link.pushedAt ?? null

  /**
   * A PARTIAL removal (only some of the recorded lines are gone), or one whose lines could not be read, keeps the link OPEN: the obligation
   * moves to needs_check (the cancel pass then neither closes the link nor retries the removal over it) and ONE operator task is raised,
   * "take the rest out of the merged order". Its Done action re-reads the order and closes the link only when every recorded line is gone.
   * The task is raised BEFORE the state moves, so a failure leaves the obligation as it was and the next sweep tries again. The cron is NOT
   * red for it: an open task is not a failure.
   */
  const escalatePartialRemoval = async (ob: WmsRemovalNoteObligation, detail: string, orderLabel: string, externalOrderNumber?: string | null) => {
    if (ob.taskRaised) return
    const wmsOrder = warehouseOrderRef(externalOrderNumber, ob.externalOrderId)
    await raiseTaskOrThrow({
      orderId: ob.orderId, externalOrderId: ob.externalOrderId, reason: 'PARTIAL_REMOVAL_CHECK',
      queryText: partialRemovalCheckQuery(wmsOrder, orderLabel, ob.items),
      dedupeBasis: removedLinesBasis('PARTIAL', ob.items),
      payload: { orderNumber: orderLabel, externalOrderNumber: externalOrderNumber ?? null, linkId: ob.linkId, items: ob.items },
    })
    const moved = await port.updateRemovalNote?.(connectorId, ob.linkId, ob.externalOrderId, { state: 'needs_check', detail, taskRaised: true }).catch(() => false)
    if (!moved) return
    console.error(`[wms-order-push] removal for link ${ob.linkId} on WMS order ${ob.externalOrderId} needs an operator check: ${detail}`)
    await audit({
      action: 'order_cancel', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: ob.orderId, externalId: ob.externalOrderId,
      summary: 'Part of the cancelled order\'s lines may still be on the merged WMS order — an operator task was raised and the link stays open', error: detail,
    })
  }

  /**
   * A hold or cancellation the warehouse CANNOT HONOUR is an operator matter, never a failure of the link.
   *
   * It used to dead-letter the link, which takes it out of dispatch polling: the warehouse then despatched the order and IMS never
   * recorded it (and no inbox control could put the link back). The link now stays exactly as it is, still polled for despatch, and
   * carries a NOTICE instead: the reason on `lastError`, the intent's notice timestamp set so the pass does not try again every
   * sweep, and one operator task ("raise a query"). Nothing about the IMS order, its stock or its money is touched.
   */
  /**
   * Stamp the notice's task raised ONLY while the link is still the one it was raised for: the same state and warehouse order, and
   * the same notice (its timestamp, which also fixes the intent). A worker that raised for an old order and finds the link re-pointed at
   * a merged survivor, with a new notice of its own, stamps nothing, so the new notice's task is still raised.
   */
  const stampNoteDelivered = async (
    note: { id: string; state: 'SYNCED' | 'MERGED'; externalOrderId: string; intent: 'HOLD' | 'CANCEL'; noticeAt: Date },
    deliveredAt: Date,
  ) => {
    const data = note.intent === 'HOLD' ? { holdNoticeCommentAt: deliveredAt } : { cancelNoticeCommentAt: deliveredAt }
    if (port.updateLinkIfLinked) {
      await port.updateLinkIfLinked(
        note.id,
        { state: note.state, externalOrderId: note.externalOrderId, ...(note.intent === 'HOLD' ? { holdNoticeAt: note.noticeAt } : { cancelNoticeAt: note.noticeAt }) },
        data,
      ).catch(() => false)
    } else {
      await port.updateLink(note.id, data).catch(() => {})
    }
  }

  /** The copy-ready query for a notice on this link (order numbers only), with an optional extra sentence of detail. */
  const noticeText = (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL', merged: boolean, extra?: string): string =>
    noticeQuery(intent, merged, warehouseOrderRef(link.externalOrderNumber, link.externalOrderId as string), link.orderNumber ?? link.orderId) + (extra ? ` ${extra}` : '')

  /** The investigative query for a hold or cancel whose warehouse order could not be proved to be this order. */
  const investigateText = (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL'): string =>
    identityCheckQuery(intent, warehouseOrderRef(link.externalOrderNumber, link.externalOrderId as string), link.orderNumber ?? link.orderId)

  const raiseWmsRefusalNotice = async (
    link: WmsPushLinkRef,
    intent: 'HOLD' | 'CANCEL',
    reason: string,
    spec: { wmsStatus: string; summary: string; query: string | null; investigate?: boolean },
    ts: Date,
  ) => {
    // A notice that needs no warehouse query (only a hold that finds the order already CANCELLED) is settled by definition; every other one,
    // identity and not-found refusals included, is stamped only once its task is recorded.
    const noteNotNeeded = !spec.query
    const noticeWrite = {
      ...(intent === 'HOLD'
        ? { holdNoticeAt: ts, holdNoticeCommentAt: noteNotNeeded ? ts : null }
        : { cancelNoticeAt: ts, cancelNoticeCommentAt: noteNotNeeded ? ts : null }),
      lastError: spec.investigate ? `${INVESTIGATE_NOTICE_PREFIX}${reason}` : reason,
      lastAttemptAt: ts,
    }
    if (port.updateLinkIfLinked && link.externalOrderId) {
      // The link moved on since it was read (re-pointed at a merged survivor, released, re-created): this statement is about an order it
      // no longer names, so nothing is written, counted, audited or posted. The next sweep judges the link as it now is.
      const written = await port.updateLinkIfLinked(link.id, { state: link.state ?? 'SYNCED', externalOrderId: link.externalOrderId }, noticeWrite)
      if (!written) return
    } else {
      await port.updateLink(link.id, noticeWrite)
    }
    operatorNoticeCount += 1
    await audit({
      action: intent === 'HOLD' ? 'order_hold' : 'order_cancel', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
      summary: spec.summary,
      before: { state: link.state ?? 'SYNCED', externalOrderId: link.externalOrderId },
      after: { state: link.state ?? 'SYNCED', wmsStatus: spec.wmsStatus, operatorNotice: intent },
      error: reason,
    })
    if (spec.query && link.externalOrderId) {
      // The notice stays on the link either way. Only a notice whose task was recorded is stamped; one whose task could not be written
      // is raised by the retry pass on a later sweep (the dedupe basis is the notice's episode, so it is never raised twice).
      if (await raiseTaskBestEffort({
        orderId: link.orderId, externalOrderId: link.externalOrderId, reason: intent === 'HOLD' ? 'PUSH_CONFLICT' : 'CANCEL_NOTICE',
        queryText: spec.query, dedupeBasis: noticeEpisode(intent, ts),
        payload: { orderNumber: link.orderNumber ?? null, externalOrderNumber: link.externalOrderNumber ?? null },
      })) {
        await stampNoteDelivered({ id: link.id, state: link.state ?? 'SYNCED', externalOrderId: link.externalOrderId, intent, noticeAt: ts }, ts)
      }
    }
  }

  /**
   * The MERGED notice: the link names a surviving warehouse order that also holds other orders' goods, which IMS never cancels for one
   * absorbed order. For a CANCEL the lines of this order are removed instead where that can be done whole (handleMergedCancel); this notice is what it falls back to, and what a HOLD gets.
   */
  const raiseMergedNotice = async (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL', ts: Date) => {
    const verb = intent === 'HOLD' ? 'Held' : 'Cancelled'
    await raiseWmsRefusalNotice(link, intent,
      `${verb} in IMS, but WMS order ${link.externalOrderId} is a MERGED order that also holds other orders' goods, so IMS did not cancel it. `
      + (intent === 'HOLD'
        ? 'Take this order\'s items out of it in the WMS (or cancel the merged order if that is right) — IMS has NOT recorded this order as held.'
        : 'Take this order\'s items out of it in the WMS before it ships — IMS has NOT recorded this order as cancelled in the WMS.'),
      {
        wmsStatus: 'MERGED',
        summary: intent === 'HOLD'
          ? 'IMS hold not propagated: the order was merged into another WMS order — left for an operator'
          : 'IMS cancel not propagated: the order was merged into another WMS order — left for an operator',
        query: noticeText(link, intent, true),
      }, ts)
  }

  /**
   * AN IMS ORDER THAT WAS MERGED INTO A SURVIVING WAREHOUSE ORDER IS CANCELLED (or fully refunded): take ITS lines out of the survivor.
   *
   * The survivor also holds other orders' goods, so it is NEVER cancelled for this order while it holds anything else. The warehouse
   * keeps every original line under its original id (live-confirmed), and IMS recorded this order's line ids when it pushed it, so
   * exactly those lines are deleted, each proved gone by a re-read, the others proved unchanged (the connector's removeOrderItems).
   * When these lines are ALL the survivor holds, it is cancelled normally. Anything that cannot be done whole falls back to the
   * operator notice, which now says exactly what was removed and what remains: nothing partial happens silently. A hold is never
   * handled here (only the cancel intent removes lines).
   */
  const handleMergedCancelWithItems = async (link: WmsPushLinkRef, ts: Date, items: WmsOrderItemRef[]) => {
    const survivorId = link.externalOrderId
    if (!survivorId || !connector.removeOrderItems || !connector.cancelMergedOrder || !port.readOrderItems) {
      await raiseMergedNotice(link, 'CANCEL', ts)
      return
    }
    const survivorLabel = `WMS order ${survivorId}`
    const orderLabel = link.orderNumber ?? link.orderId
    const notice = async (detail: string, summary: string, queryExtra: string = detail) => {
      await raiseWmsRefusalNotice(link, 'CANCEL',
        `Cancelled in IMS, but ${survivorLabel} is a MERGED order that also holds other orders' goods, so IMS did not cancel it. ${detail} IMS has NOT recorded this order as cancelled in the WMS.`,
        { wmsStatus: 'MERGED', summary, query: noticeText(link, 'CANCEL', true, queryExtra) }, ts)
    }
    if (items.length === 0) {
      await notice(
        'IMS holds no record of the WMS line ids of this order (it was pushed before IMS recorded them, they could not be read, or an amendment left them untrustworthy), so it cannot tell which lines are this order\'s. Take this order\'s items out of it in the WMS before it ships.',
        'IMS cancel not propagated: the order was merged into another WMS order and its line ids are not recorded — left for an operator')
      return
    }
    const seam = await wmsProducerSeam(connectorId, {
      operation: 'order.cancel',
      subjectType: 'SalesOrder',
      subjectId: link.orderId,
      payload: { externalOrderId: survivorId, action: 'remove-merged-lines', itemIds: items.map((item) => item.externalItemId) },
      context: producerContext,
    })
    if (!seam.proceed) {
      shadowedCount += 1
      return
    }
    const before = { state: link.state ?? 'MERGED', externalOrderId: survivorId }
    /** Close the link, but only while it still names this survivor; false (nothing written, nothing counted) when it has moved on. */
    const settleCancelled = async (): Promise<boolean> => {
      const done = { state: 'CANCELLED' as const, cancelledAt: ts, lastError: null, lastAttemptAt: ts, reconcileCheckedAt: null, sentLineSkus: null }
      if (port.updateLinkIfLinked) {
        if (!(await port.updateLinkIfLinked(link.id, { state: 'MERGED', externalOrderId: survivorId }, done))) {
          console.error(`[wms-order-push] link ${link.id} no longer names WMS order ${survivorId} (re-pointed meanwhile): it was NOT closed; the next sweep judges it as it now is`)
          return false
        }
      } else {
        await port.updateLink(link.id, done)
      }
      result.cancelled += 1
      return true
    }
    /**
     * The removal is VERIFIED (or the lines are confirmed gone): raise the operator task ("raise a query: these lines were removed"), close the
     * link, then drop the obligation. The task is recorded BEFORE the link is closed, in the step that used to queue the note, so a link is
     * never closed with the task unrecorded; a throw here leaves the link and the obligation as they were and the next sweep tries again.
     */
    const completeRemoval = async (removed: WmsOrderItemRef[], obligation: WmsRemovalNoteObligation | null) => {
      if (obligation && obligation.state === 'intended') {
        await port.updateRemovalNote!(connectorId, link.id, survivorId, { state: 'owed', verified: true, items: removed.map(toRemovalNoteItem) })
      }
      await raiseTaskOrThrow({
        orderId: link.orderId, externalOrderId: survivorId, reason: 'MERGED_LINES_REMOVED',
        queryText: mergedLinesRemovedQuery(warehouseOrderRef(link.externalOrderNumber, survivorId), orderLabel, removed),
        dedupeBasis: removedLinesBasis('MERGED', removed),
        payload: { orderNumber: orderLabel, externalOrderNumber: link.externalOrderNumber ?? null, items: removed.map(toRemovalNoteItem) },
      })
      // A link that moved on is not closed or audited: whatever obligation remains is judged against the link as it now is.
      if (!(await settleCancelled())) return
      await audit({
        action: 'order_cancel', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: survivorId,
        summary: `IMS-cancelled/fully-refunded order's lines removed from the merged WMS order: ${describeWmsOrderItems(removed)}`,
        before, after: { state: 'CANCELLED', removedLines: removed.map((item) => ({ line: item.externalItemId, sku: item.sku, quantity: item.quantity })) },
      })
      await port.clearRemovalNote?.(connectorId, link.id, survivorId).catch((e) => console.error('[wms-order-push] could not clear the removal obligation', e))
    }
    // CONSULT THE OBLIGATION FIRST. A removal that was interrupted after the (irreversible) deletes leaves the lines gone, and asking the
    // connector to delete them again would be refused as "lines already missing". The obligation, written before the first delete, says
    // what was being removed: when it is already owed (or needs a check) the lines were verified gone; when it is only intended, a
    // read-only look at the warehouse order decides (every line absent = the removal happened).
    let obligation: WmsRemovalNoteObligation | null = port.readRemovalNote ? await port.readRemovalNote(connectorId, link.id, survivorId) : null
    // Obligations are keyed by (link, warehouse order), so the one read here is for the warehouse order this link names NOW: an obligation
    // recorded for an earlier warehouse order (the dispatch sweep re-pointed the link) is never found here, so it can neither complete this
    // removal nor be overwritten by it; it is judged by the obligation pass, which raises the task for a VERIFIED (owed) removal against its own warehouse order.
    if (obligation && obligation.orderId !== link.orderId) obligation = null
    // A needs_check that came from a PARTIAL interrupted removal (never verified) is for an operator: it must not close the link, and the
    // removal is not retried over it. (One that came after a verified removal has `verified` and closes the link as before.)
    if (obligation && obligation.state === 'needs_check' && obligation.verified !== true) return
    // (A needs_check row that WAS verified, left by the earlier note-posting design, is a verified removal: it closes the link like owed.)
    if (obligation && (obligation.state === 'owed' || obligation.state === 'needs_check')) {
      await completeRemoval(obligation.items, obligation)
      return
    }
    if (obligation && obligation.state === 'intended' && connector.fetchOrderItemRefs) {
      const lines = await connector.fetchOrderItemRefs(survivorId).catch(() => null)
      if (lines) {
        const present = obligation.items.filter((item) => lines.some((line) => line.externalItemId === item.externalItemId)).length
        if (present === 0) {
          await completeRemoval(obligation.items, obligation)
          return
        }
        if (present < obligation.items.length) {
          // SOME of the recorded lines are gone and some are not: an earlier attempt stopped part way. The generic "a recorded line is
          // already missing" refusal would stamp a cancel notice and take the link out of the cancel pass with the cron still green; this
          // goes to needs_check instead (an operator task: take the rest out), with nothing closed.
          await escalatePartialRemoval(obligation, 'an earlier removal stopped part way: only some of the recorded lines are still on the warehouse order', orderLabel, link.externalOrderNumber)
          return
        }
      }
    }
    // Persist the obligation BEFORE the first remote delete (an existing one is left as it is). If it cannot be written, nothing is deleted.
    if (port.recordRemovalNote && !obligation) {
      obligation = await port.recordRemovalNote(connectorId, { linkId: link.id, orderId: link.orderId, externalOrderId: survivorId, items: items.map(toRemovalNoteItem) })
    }
    // A throw here happened BEFORE the first delete (the connector turns every delete failure into a REFUSED answer): the caller's
    // handler records it on the link and the next sweep tries again.
    const removal = await connector.removeOrderItems(survivorId, { orderNumber: link.externalOrderNumber ?? null }, items, seam.clearance)
    if (removal.kind === 'REMOVED') {
      await completeRemoval(removal.removed, obligation)
      return
    }
    if (removal.kind === 'ONLY_LINES_LEFT') {
      // Nothing was deleted and no note applies on this path (the survivor is cancelled instead, or a notice raised).
      await port.clearRemovalNote?.(connectorId, link.id, survivorId).catch(() => {})
      // The merged order holds nothing but this order's lines (the other order's were taken out, or it was cancelled before): it is
      // cancelled like any order, through the same clearance.
      const cancel = await connector.cancelMergedOrder!(survivorId, { orderNumber: link.externalOrderNumber ?? null }, items, seam.clearance)
      if (cancel.cancelled || cancel.status === 'ALREADY_CANCELLED') {
        if (!(await settleCancelled())) return
        await audit({
          action: 'order_cancel', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: survivorId,
          summary: 'IMS-cancelled/fully-refunded order was the only one left on the merged WMS order, which was cancelled',
          before, after: { state: 'CANCELLED', wmsCancelStatus: cancel.status },
        })
      } else if (cancel.status === 'MERGED_LINES_CHANGED') {
        await notice('When IMS was about to cancel it, the merged order held lines other than this order\'s (another line appeared after IMS checked), so IMS cancelled nothing. Take this order\'s items out of it in the WMS before it ships.',
          'IMS cancel not propagated: the merged WMS order changed while it was being cancelled — left for an operator')
      } else if (cancel.status === 'NOT_FOUND') {
        await notice(`The merged order is no longer returned by the WMS (${survivorLabel}) — find it there and make sure it does not ship.`,
          'IMS cancel could not be confirmed: the merged WMS order was not found — left for an operator')
      } else {
        await raiseWmsRefusalNotice(link, 'CANCEL',
          `Cancelled in IMS but the merged WMS order is already past NEW (status ${cancel.status}) and could not be cancelled — raise a cancellation query in the WMS. `
          + 'The link stays live; a despatch that follows is raised for a person, never applied to the cancelled order.',
          { wmsStatus: cancel.status, summary: 'IMS cancel could not cancel the merged WMS order (past NEW) — link kept live, operator notified', query: noticeText(link, 'CANCEL', false) }, ts)
      }
      return
    }
    // REFUSED: whatever was deleted is forgotten (it is no longer on the warehouse order), and the notice names both halves.
    // A partial removal is told to the operator by that notice, so no removal note is owed. A refusal that deleted nothing keeps the
    // 'intended' obligation: if the lines are later found gone it becomes owed; if the removal is no longer wanted it is dropped.
    const reason = scrubWmsError(removal.reason, 'the removal was refused')
    const removedText = removal.removed.length > 0 ? `REMOVED so far: ${describeWmsOrderItems(removal.removed)}. ` : 'Nothing was removed. '
    const remainingText = removal.remaining.length > 0 ? `STILL ON THE MERGED ORDER (take them out in the WMS before it ships): ${describeWmsOrderItems(removal.remaining)}. ` : ''
    if (removal.removed.length > 0) {
      // THE LINE DETAIL IS RECORDED BEFORE IT IS FORGOTTEN. The task (removed vs remaining) is written first, under the notice's own episode key, so the
      // notice's task below and the retry pass's are the SAME task and none can be a degraded generic one. If it cannot be recorded this THROWS: the
      // obligation and the recorded line ids stay as they are, and the next sweep finds the partial removal from them and raises its task.
      await raiseTaskOrThrow({
        orderId: link.orderId, externalOrderId: survivorId, reason: 'CANCEL_NOTICE',
        queryText: noticeText(link, 'CANCEL', true, `${removedText}${remainingText}`.trim()),
        dedupeBasis: noticeEpisode('CANCEL', ts),
        payload: { orderNumber: link.orderNumber ?? null, externalOrderNumber: link.externalOrderNumber ?? null, items: [...removal.removed, ...removal.remaining].map(toRemovalNoteItem) },
      })
      await port.clearRemovalNote?.(connectorId, link.id, survivorId).catch(() => {})
      await port.dropOrderItems?.(link.id, removal.removed.map((item) => item.externalItemId)).catch(() => {})
    }
    await notice(
      `IMS tried to remove this order's lines from it, but did not complete: ${reason}. ${removedText}${remainingText}`.trimEnd(),
      removal.removed.length > 0
        ? 'IMS removed some of the cancelled order\'s lines from the merged WMS order and could not finish — left for an operator'
        : 'IMS could not remove the cancelled order\'s lines from the merged WMS order — left for an operator',
      // The query carries the lines only (no connector error text): what was removed and what is still on the merged order.
      `${removedText}${remainingText}`.trim())
  }

  /**
   * The merged-order removal and settlement, under the link's AMENDMENT LEASE (the same lease an amendment takes, so the two are mutually
   * exclusive). The lease, the mark and the line ids are claimed in ONE transaction (the real port locks the link row), the lease is held
   * through the remote removal, the /Cancel and the link settlement, and released afterwards. While another owner's lease is live the link
   * is skipped: it stays due and nothing is written or noticed. (A lease that expires mid-removal is the documented accepted limit.)
   */
  const handleMergedCancel = async (link: WmsPushLinkRef, ts: Date) => {
    // (A connector without the removal methods is handled inside handleMergedCancelWithItems: it raises the plain notice.)
    if (!link.externalOrderId || !port.readOrderItems) {
      await raiseMergedNotice(link, 'CANCEL', ts)
      return
    }
    if (!port.claimLineIdsForRemoval) {
      await handleMergedCancelWithItems(link, ts, await port.readOrderItems(link.id))
      return
    }
    const claim = await port.claimLineIdsForRemoval(link.id)
    if (claim.kind === 'LEASED') return
    if (claim.kind === 'UNTRUSTED') {
      await handleMergedCancelWithItems(link, ts, [])
      return
    }
    try {
      await handleMergedCancelWithItems(link, ts, claim.items)
    } finally {
      await port.releaseAmendLease?.(link.id, claim.token).catch(() => {})
    }
  }

  /**
   * The warehouse answered a hold or cancel by saying the order the link names is itself a MERGED order (the ABSORBING order keeps the
   * survivor's id, so its link can still read as a plain SYNCED order until the dispatch sweep notices). Nothing was cancelled. The
   * link is re-pointed as MERGED (compare-and-set on the link as read), then a cancel removes only this order's own lines and a hold
   * raises the notice.
   */
  const handleMergedSurvivorFound = async (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL', number: string | undefined, ts: Date) => {
    if (!link.externalOrderId) return
    const repoint = { state: 'MERGED' as const, doublePostageCheckedAt: null, ...(number ? { externalOrderNumber: number } : {}), ...RESET_DISPATCH_FAILURES }
    const moved = port.updateLinkIfLinked
      ? await port.updateLinkIfLinked(link.id, { state: link.state ?? 'SYNCED', externalOrderId: link.externalOrderId }, repoint)
      : (await port.updateLink(link.id, repoint), true)
    if (!moved) return
    await (port.flagDoublePostage ?? flagDoublePostageForMergedLink)(link.id)
    const repointed = { ...link, state: 'MERGED' as const, ...(number ? { externalOrderNumber: number } : {}) }
    if (intent === 'CANCEL') await handleMergedCancel(repointed, ts)
    else await raiseMergedNotice(repointed, intent, ts)
  }

  /**
   * The warehouse's identity gate refused a hold or cancel: the order the link names could not be proved to be this order (its number is
   * missing, or is not the number IMS pushed, whether or not it contains a "+"). NOTHING was sent. The link stays live and is NOT moved to
   * MERGED; the cancel / hold notice is raised once (the passes skip a link that carries it), with no note posted on the unverified order.
   */
  const raiseIdentityNotice = async (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL', status: string, seen: string | undefined, ts: Date) => {
    const verb = intent === 'HOLD' ? 'Held' : 'Cancelled'
    const why = status === 'IDENTITY_MISMATCH'
      ? `its number is now ${scrubWmsError(seen ?? '?', 'unknown')}, not the one IMS sent`
      : 'its number or id could not be read'
    await raiseWmsRefusalNotice(link, intent,
      `${verb} in IMS, but WMS order ${link.externalOrderId} could not be verified as this order (${why}), so IMS sent nothing. `
      + 'Check the order in the WMS (it may have been merged or renamed) and ' + (intent === 'HOLD' ? 'hold' : 'cancel') + ' it there by hand if that is right — IMS has NOT recorded this order as '
      + (intent === 'HOLD' ? 'held' : 'cancelled in the WMS') + '.',
      {
        wmsStatus: status,
        summary: `IMS ${intent === 'HOLD' ? 'hold' : 'cancel'} not sent: the WMS order could not be verified as this order — left for an operator`,
        query: investigateText(link, intent), investigate: true,
      }, ts)
  }

  /**
   * A 404 on a hold or cancel is what a deletion looks like AND what an order merged away looks like (live-confirmed: the absorbed
   * order 404s, its number lives on only inside the survivor's "a+b" number). One read-only lookup tells them apart. A survivor found
   * re-points the link at it (MERGED, compare-and-set on the link as read) and raises the MERGED notice; anything else is the plain
   * not-found notice. Returns whether the link was handled as a merge.
   */
  const handleNotFound = async (link: WmsPushLinkRef, intent: 'HOLD' | 'CANCEL', notFoundReason: string, notFoundSummary: string, ts: Date, options: { inconclusiveIsFinal?: boolean } = {}) => {
    let survivor: { externalOrderId: string; externalOrderNumber: string } | null = null
    if (connector.findMergedSurvivor && link.externalOrderNumber && link.externalOrderId) {
      let lookup: Awaited<ReturnType<NonNullable<PushConnector['findMergedSurvivor']>>>
      try {
        lookup = await connector.findMergedSurvivor(link.externalOrderNumber)
      } catch (error) {
        lookup = { kind: 'INCONCLUSIVE', reason: scrubWmsError(error, 'the merge lookup failed') }
      }
      if (lookup.kind === 'FOUND') {
        // THE NUMBER IS ONLY A CANDIDATE FILTER, never proof: a survivor "A+B+C" lists B too and may be someone else's. The candidate is
        // persisted on this link only when its lines, read fresh, contain EVERY recorded line id of this order with the recorded SKU and
        // quantity. Otherwise the link is left exactly as it was and an operator is told.
        const stored = (await port.readOrderItems?.(link.id).catch(() => [])) ?? []
        const proof = await proveMergeLineage(connector, lookup.externalOrderId, stored)
        if (!proof.proven) {
          await raiseWmsRefusalNotice(link, intent,
            `${intent === 'HOLD' ? 'Held' : 'Cancelled'} in IMS, but WMS order ${link.externalOrderId} was not found, and a possible merge into WMS order ${lookup.externalOrderId} could not be proven (${scrubWmsError(proof.reason, 'not proven')}). `
            + `IMS did not re-point this order or ${intent === 'HOLD' ? 'record it as held' : 'record it as cancelled in the WMS'} — check it in the WMS.`,
            { wmsStatus: 'NOT_FOUND', summary: `IMS ${intent === 'HOLD' ? 'hold' : 'cancel'} could not be confirmed: the WMS order was not found and a possible merge could not be proven — left for an operator`, query: investigateText(link, intent), investigate: true }, ts)
          return
        }
        survivor = { externalOrderId: lookup.externalOrderId, externalOrderNumber: lookup.externalOrderNumber }
      }
      if (lookup.kind === 'INCONCLUSIVE') {
        // An INCONCLUSIVE lookup (an error, a full page, several candidates) is not "no survivor". The final not-found notice would take
        // the link out of the hold/cancel passes for good, so nothing is stamped: the link stays retryable with the transient reason on
        // it. Retried a bounded number of sweeps (counted on the link), then a person is told the check could not settle it.
        const tries = (link.attempts ?? 0) + 1
        console.warn(`[wms-order-push] merge lookup inconclusive for link ${link.id} (try ${tries}): ${lookup.reason}`)
        if (options.inconclusiveIsFinal) {
          // The verify pass promotes the link to SYNCED first, and nothing guarantees a later pass picks it up again (the hold and cancel
          // passes have their own predicates), so an inconclusive lookup here is never left silent: the operator is told at once.
          await raiseWmsRefusalNotice(link, intent,
            `${intent === 'HOLD' ? 'Held' : 'Cancelled'} in IMS, but WMS order ${link.externalOrderId} was not found and the check for a merge was inconclusive (${lookup.reason}). `
            + 'IMS has NOT recorded it as ' + (intent === 'HOLD' ? 'held' : 'cancelled in the WMS') + ' — find the order in the WMS and decide.',
            { wmsStatus: 'NOT_FOUND', summary: 'IMS ' + (intent === 'HOLD' ? 'hold' : 'cancel') + ' could not be confirmed: the WMS order was not found and the merge check was inconclusive — left for an operator', query: investigateText(link, intent), investigate: true }, ts)
          return
        }
        if (tries < MERGE_CHECK_RETRY_BUDGET) {
          await port.updateLink(link.id, {
            attempts: tries,
            lastError: `A hold or cancel found WMS order ${link.externalOrderId} missing and the check for a merge was inconclusive (${tries} of ${MERGE_CHECK_RETRY_BUDGET}); it will be retried on the next sweep.`,
            lastAttemptAt: ts,
          }).catch(() => {})
          return
        }
        await port.updateLink(link.id, { attempts: 0 }).catch(() => {})
        await raiseWmsRefusalNotice(link, intent,
          `${intent === 'HOLD' ? 'Held' : 'Cancelled'} in IMS, but WMS order ${link.externalOrderId} was not found and the check for a merge stayed inconclusive after ${MERGE_CHECK_RETRY_BUDGET} sweeps (${lookup.reason}). `
          + 'IMS has NOT recorded it as ' + (intent === 'HOLD' ? 'held' : 'cancelled in the WMS') + ' — find the order in the WMS and decide.',
          { wmsStatus: 'NOT_FOUND', summary: 'IMS ' + (intent === 'HOLD' ? 'hold' : 'cancel') + ' could not be confirmed: the WMS order was not found and the merge check was inconclusive — left for an operator', query: investigateText(link, intent), investigate: true }, ts)
        return
      }
    }
    if (survivor && survivor.externalOrderId !== link.externalOrderId && link.externalOrderId) {
      const repoint = {
        state: 'MERGED' as const, doublePostageCheckedAt: null, externalOrderId: survivor.externalOrderId, externalOrderNumber: survivor.externalOrderNumber,
        ...RESET_DISPATCH_FAILURES,
      }
      const moved = port.updateLinkIfLinked
        ? await port.updateLinkIfLinked(link.id, { state: link.state ?? 'SYNCED', externalOrderId: link.externalOrderId }, repoint)
        : (await port.updateLink(link.id, repoint), true)
      if (!moved) return
      await (port.flagDoublePostage ?? flagDoublePostageForMergedLink)(link.id)
      const repointed = { ...link, state: 'MERGED' as const, externalOrderId: survivor.externalOrderId, externalOrderNumber: survivor.externalOrderNumber }
      if (intent === 'CANCEL') await handleMergedCancel(repointed, ts)
      else await raiseMergedNotice(repointed, intent, ts)
      return
    }
    await raiseWmsRefusalNotice(link, intent, notFoundReason, { wmsStatus: 'NOT_FOUND', summary: notFoundSummary, query: investigateText(link, intent), investigate: true }, ts)
  }

  /**
   * o3d-2k5r r3 — does the WAREHOUSE ITSELF say there is no order under this reference?
   *
   * The only evidence that licenses re-opening a create for a link whose remote outcome is
   * unknown. Deliberately tri-state-derived and fail-closed: `absent` is true ONLY for a
   * connector that answered MISSING, which its own contract defines as "verifiably no trace".
   * FOUND, AMBIGUOUS, a throw, a connector with no probe and an exhausted budget are all the same
   * answer here — NOT PROVED — and differ only in what the operator is told.
   *
   * The reason text is carried on the link's `lastError`, so the sync-exceptions inbox (which
   * lists VALIDATION_FAILED in BLOCKED_WMS_PUSH_STATES) shows why an order is sitting still.
   */
  let presenceProbeBudget = PRESENCE_PROBE_BUDGET
  let ambiguousCreateAdopted = 0
  let operatorNoticeCount = 0
  let operatorTasksRaised = 0
  let operatorTaskErrorCount = 0
  const probeWarehouseAbsence = async (reference: string): Promise<{ absent: boolean; reason: string }> => {
    if (!connector.probeOrderPresence) {
      return { absent: false, reason: 'the active WMS connector cannot check whether such an order exists, so it cannot be re-queued automatically — check the WMS and resolve it by hand' }
    }
    if (presenceProbeBudget <= 0) {
      return { absent: false, reason: `this sweep's warehouse-presence check budget (${PRESENCE_PROBE_BUDGET}) is spent — it is re-checked on a later sweep` }
    }
    presenceProbeBudget -= 1
    try {
      const presence = await connector.probeOrderPresence(reference)
      if (presence === 'MISSING') return { absent: true, reason: `the WMS confirms it holds no order under reference ${reference}` }
      if (presence === 'FOUND') {
        return { absent: false, reason: `the WMS ALREADY holds an order under reference ${reference} — re-queueing would create a second one. Link it or cancel it in the WMS by hand` }
      }
      return { absent: false, reason: `the WMS returned an ambiguous match for reference ${reference}, so absence is not proved — resolve it in the WMS by hand` }
    } catch (error) {
      return { absent: false, reason: `the WMS presence check failed: ${scrubWmsError(error, 'presence probe failed')}` }
    }
  }

  const bindings = await port.activeBindings(connectorId)
  const externalWarehouseByWarehouse = new Map(bindings.map((b) => [b.warehouseId, b.externalWarehouseId]))

  // --- Release pass: a HELD order back in a ready+paid state re-enters the
  // create queue — BUT ONLY ON EVIDENCE THAT ITS WAREHOUSE ORDER IS GONE. ---
  //
  // o3d-2k5r r6. Clearing `externalOrderId` here IS a create re-open: the create pass selects on
  // state alone, so the next tick pushes the order again. The pass used to do that for every HELD
  // link, on the reasoning that "its WMS order was cancelled when it was held" — which the hold
  // pass does not actually establish. It parks a link HELD both when the WMS CONFIRMS the
  // cancellation and when the WMS merely answers NOT_FOUND, and on a `client-side-dedupe-only`
  // connector NOT_FOUND is a lookup result, not a fact about the warehouse. A lookup that missed a
  // live order, followed by a release, followed by a create the remote does not refuse, is two
  // warehouse orders and two picks.
  //
  // So the release takes the two keys the rest of this branch takes, from the one rule in
  // create-replay-policy.ts. See {@link decideWmsHeldRelease} for what each key is and why a
  // presence probe is a refusal-only signal here rather than a licence.
  //
  // THE PRODUCER-SIDE HOLD: while the warehouse is outside its live phase this pass (and the two re-queue passes below) stands
  // down. Each of them only RE-OPENS a create (a HELD, VALIDATION_FAILED or AMBIGUOUS_CREATE link goes back to PENDING_CREATE),
  // so running them would revive held work into a queue that the moment the hold lifts is drained live. They read nothing and
  // change nothing; the links stay exactly as they are.
  for (const link of warehouseHeld ? [] : await (createFloor ? port.releasableHeldOrders(connectorId, batchSize, createFloor) : port.releasableHeldOrders(connectorId, batchSize))) {
    if (refuseRequeue(link, 'HELD')) continue
    const reference = wmsPushOrderReference(link.order)
    // The persisted affirmative evidence: `cancelledAt` is stamped by the hold pass ONLY where
    // cancelOrder answered `cancelled: true`.
    const gate = decideWmsHeldRelease({
      connector: connectorId,
      registry,
      remoteCancellationConfirmed: link.cancelledAt !== null,
      reference,
    })
    if (!gate.release) {
      // PARKED FOR MANUAL RECONCILIATION, not skipped. A link left HELD with no automatic exit is
      // invisible — HELD is not one of the sync-exception inbox's blocked states — and would be
      // re-examined and re-refused every sweep for ever. DEAD_LETTER is the state this repository
      // already uses for "a person has to look at the warehouse", and the inbox lists it.
      let parked = false
      try {
        parked = await port.updateLinkIfState(link.id, 'HELD', { state: 'DEAD_LETTER', lastError: gate.guidance, lastAttemptAt: now() })
      } catch (error) {
        console.error('[wms-order-push] held-release park failed', link.id, error)
        result.linkWriteErrors += 1
        continue
      }
      if (!parked) {
        console.warn(`[wms-order-push] link ${link.id} left HELD before its park was written — another worker owns it now`)
        continue
      }
      result.deadLettered += 1
      console.warn(`[wms-order-push] link ${link.id} held with no confirmed WMS cancellation — parked for manual reconciliation`)
      await audit({
        action: 'order_release', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
        summary: 'Held order NOT re-queued — no confirmed WMS cancellation and this connector does not refuse a duplicate create',
        before: { state: 'HELD', externalOrderId: link.externalOrderId },
        after: { state: 'DEAD_LETTER', remoteCancellationConfirmed: false, createReplayPolicy: wmsCreateReplayPolicy(connectorId, registry) },
        error: gate.guidance,
      })
      continue
    }
    if (gate.probeRequired) {
      // Refusal-only. `absent` false covers FOUND, AMBIGUOUS, a throw, no probe at all and an
      // exhausted budget — every one of which means "not proved gone", and none of which is a
      // reason to write anything. The link stays HELD and is re-examined next sweep; the reason is
      // recorded so an operator is not looking at a silent stall.
      const absence = await probeWarehouseAbsence(reference)
      if (!absence.absent) {
        console.warn(`[wms-order-push] link ${link.id} not released — ${absence.reason}`)
        await port
          .updateLinkIfState(link.id, 'HELD', { lastError: `Hold not released: ${absence.reason}`, lastAttemptAt: now() })
          .catch((error) => { console.error('[wms-order-push] held-release note failed', link.id, error) })
        continue
      }
    }
    // Only a release that actually PERSISTED counts and is audited (Codex r1:
    // swallowing the write error while recording SUCCEEDED forged the timeline).
    //
    // o3d-2k5r r2: GUARDED ON 'HELD', for the same reason the revalidation promote below is
    // guarded. This write nulls externalOrderId so the order re-creates. Two overlapping sweeps
    // both read the link while it is HELD; A releases it, claims it and pushes it to SYNCED with
    // a fresh WMS id — and B's unguarded release then stamped PENDING_CREATE back over that,
    // DISCARDING the new id, so the next sweep created a second warehouse order and IMS no
    // longer held a reference to the first.
    let released = false
    try {
      // o3d-2k5r r4: `lastAttemptAt: null` is now LOAD-BEARING, not tidiness. A PENDING_CREATE link
      // carrying a dispatch stamp means "a create left and we never learned the outcome", and the
      // claim rule parks such a link instead of claiming it. A release that left the CANCELLED WMS
      // order's old stamp in place would therefore park the very order it just re-opened. The
      // release is entitled to clear it ONLY on the evidence gathered above: a confirmed remote
      // cancellation, or a connector whose create refuses a duplicate plus a warehouse that says it
      // holds no such order. A cleared stamp is this pass's positive statement that both keys
      // turned — `decideCreateClaim` grants a claim on it.
      released = await port.updateLinkIfState(link.id, 'HELD', { state: 'PENDING_CREATE', externalOrderId: null, externalOrderNumber: null, attempts: 0, dispatchedCallFloor: NO_REMOTE_WMS_CALL_COLUMNS.dispatchedCallFloor, lastError: null, lastAttemptAt: null, cancelledAt: null, sentLineSkus: null, ...RESET_DISPATCH_FAILURES })
    } catch (error) {
      console.error('[wms-order-push] release link update failed', link.id, error)
      result.linkWriteErrors += 1
      continue
    }
    if (!released) {
      console.warn(`[wms-order-push] link ${link.id} left HELD before its release was written — another worker owns it now; not released`)
      continue
    }
    result.released += 1
    await audit({
      action: 'order_release', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
      summary: 'Held order back in a ready+paid state — re-queued for WMS create',
      before: { state: 'HELD', externalOrderId: link.externalOrderId },
      // The evidence is on the audit row, so "why was this order re-created?" is answerable from
      // the timeline rather than from the code that happened to be deployed that day.
      after: { state: 'PENDING_CREATE', externalOrderId: null, releaseEvidence: gate.evidence, warehouseAbsenceProbed: gate.probeRequired },
    })
  }

  // --- Revalidation pass (o3d-92fu) ---
  //
  // VALIDATION_FAILED is a persisted disposition, not a grave. The whole reason it exists is
  // to take a malformed order OUT of createCandidates so it stops starving the queue — which
  // means something has to put it back once the data is fixed, or the order stays unpushable
  // forever after someone fills in the missing SKU.
  //
  // Rebuilding the payload is PURELY LOCAL: no connector call, no API budget, no claim. So
  // this pass is safe to run every sweep and deliberately runs BEFORE the create pass, so an
  // order fixed since the last sweep is pushed on this tick rather than the next.
  //
  // o3d-2k5r r3: ONE exception, and it is budgeted. A candidate whose remote outcome is ambiguous
  // — a converted create claim — cannot be re-queued without the warehouse's own word that no such
  // order exists, so it costs one presence probe (PRESENCE_PROBE_BUDGET per sweep, spent only on
  // candidates that would otherwise be re-queued this tick). The common case, a disposition that
  // proves no call was ever dispatched, still costs nothing.
  //
  // It rotates least-recently-checked first and reports its own overflow: a bounded sweep
  // that only reports what it processed reads as "covered everything".
  if (externalWarehouseByWarehouse.size > 0 && port.revalidatableLinks && !warehouseHeld) {
    const { links, total } = await (createFloor ? port.revalidatableLinks(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize, createFloor) : port.revalidatableLinks(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize))
    if (total > links.length) {
      console.warn(
        `[wms-order-push] ${total} orders are parked VALIDATION_FAILED and eligible for revalidation; `
        + `this sweep re-checked the ${links.length} least-recently-checked. The remaining ${total - links.length} `
        + 'rotate in on following sweeps — they are NOT dropped.',
      )
    }
    for (const link of links) {
      const externalWarehouseId = link.order.shipFromWarehouseId ? externalWarehouseByWarehouse.get(link.order.shipFromWarehouseId) : undefined
      if (!externalWarehouseId) continue
      if (refuseRequeue(link, 'VALIDATION_FAILED')) continue
      // o3d-2k5r r2/r3: THE RE-QUEUE READS THE SHARED RULE, not its own re-derivation of it.
      //
      // This pass's only outcome is "put the order back in createCandidates", and that query
      // selects on state alone — so promoting a link that already carries a WMS id or a push
      // stamp mints a SECOND warehouse order for the same sales order and overwrites the first
      // id. `wmsOrderMayExist` is the same function the hard-delete guard's rule is built from,
      // so the two readers cannot reach opposite conclusions from the same columns.
      //
      // The Prisma port ALSO filters on these columns, spread from the same constant, so
      // against THAT port this branch is unreachable. The two are not redundant: the query
      // filter is what keeps an unpromotable link out of the BOUNDED batch it would otherwise
      // sit at the head of forever, and this check is what makes the DECISION the shared rule's,
      // for any port. So the skipped link is surfaced by the sync-exceptions inbox rather than by
      // the warning below, which only fires for a port that did not filter.
      //
      // This is the FIRST of two gates. It refuses a link that positively records a warehouse
      // order. The second, below the payload rebuild, refuses one whose remote outcome is merely
      // UNKNOWN — see wmsCreateOutcomeIsAmbiguous. Between them the rule is exactly the hard-delete
      // guard's: only a disposition that proves no call was ever dispatched is re-queued on this
      // sweep's own authority.
      if (wmsOrderMayExist(link)) {
        console.warn(
          `[wms-order-push] link ${link.id} is parked VALIDATION_FAILED but carries `
          + `${link.externalOrderId ? `WMS order ${link.externalOrderId}` : 'a recorded push'} — NOT re-queued; `
          + 'a create would duplicate a warehouse order. Resolve it by hand.',
        )
        continue
      }
      const ts = now()
      let revalidateScope: MixedScope | undefined
      try {
        revalidateScope = await loadScope(link.order.id, link.order.shipFromWarehouseId)
      } catch (scopeError) {
        console.error(`[wms-order-push] could not read the mixed-warehouse scope of ${link.order.id}: ${scrubWmsError(scopeError, 'read failed')}`)
        continue
      }
      try {
        buildCreatePushInput(link.order, externalWarehouseId, revalidateScope)
      } catch (error) {
        const message = scrubWmsError(error, 'WMS order payload could not be built')
        // Re-stamp so the rotation moves on. Audited only when the REASON changed — a new
        // reason is new information for the operator; the same one repeated every sweep is
        // the noise the persisted disposition exists to remove.
        // Guarded on VALIDATION_FAILED like the promote below: if the link was promoted and
        // claimed by an overlapping sweep between the read and here, this write would move that
        // worker's lease clock and stamp a stale lastError onto a link that has left this pass's
        // jurisdiction. Nothing to re-stamp then, and nothing to audit either.
        const restamped = await port
          .updateLinkIfState(link.id, 'VALIDATION_FAILED', { lastError: message, lastAttemptAt: ts })
          .catch((e) => {
            console.error('[wms-order-push] failed to re-stamp validation disposition', link.id, e)
            return false
          })
        if (restamped && message !== link.lastError) {
          await audit({
            action: 'order_validate', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
            summary: `Order ${link.order.orderNumber ?? link.orderId} still cannot be pushed to the WMS, for a new reason: ${message}`,
            before: { state: 'VALIDATION_FAILED', lastError: link.lastError },
            after: { state: 'VALIDATION_FAILED', attempts: link.attempts, remoteCallMade: false },
            error: message,
          })
        }
        continue
      }
      // o3d-2k5r r3 — SECOND GATE: AN AMBIGUOUS CLAIM IS NOT RE-QUEUED ON THIS SWEEP'S WORD.
      //
      // The rule here used to be the opposite, and it was wrong. It held that spent attempts block
      // a hard DELETE but not a re-queue, on the argument that "a re-queue is bounded and
      // reversible where a delete is not". A re-queue is bounded — MAX_ATTEMPTS caps how many
      // times it repeats — but what it risks is not reversible: `attempts >= 1` with no id and no
      // push stamp is exactly what recordValidationFailure mints when it converts an EXPIRED
      // create claim, and a claim exists only because a worker was about to call pushOrder. If
      // that create landed before the worker died, the warehouse is holding an order whose id IMS
      // never learned; the next sweep creates a SECOND one and records only the second id. Goods
      // ship twice, and the unknown first id cannot be cancelled automatically.
      //
      // So the only disposition re-queued automatically is the one that PROVES no call was ever
      // dispatched — attempts 0, minted by recordValidationFailure's create branch from an ABSENT
      // link. For anything else this pass needs the warehouse's own word, and takes nothing else:
      // an operator assertion is not evidence (o3d-anu8), and neither is our own silence.
      //
      // A refusal here is NOT a dead end. The link stays VALIDATION_FAILED with the reason on
      // `lastError` (the sync-exceptions inbox lists it), the rotation stamp moves so it does not
      // sit at the head of the batch, and the next sweep probes again — so an order the WMS
      // genuinely never received re-queues itself as soon as the connector can say so.
      let warehouseAbsenceProved = false
      if (wmsCreateOutcomeIsAmbiguous(link)) {
        // o3d-2k5r r4 — AND A PROBE IS NOT THE WHOLE RULE EITHER.
        //
        // r3 re-queued on `probeOrderPresence === 'MISSING'` alone. MISSING says what the warehouse
        // HOLDS at the instant it is asked; it does not exclude a create that is still on the wire,
        // and on a connector whose own create does not refuse a duplicate the loser of that race is
        // a second warehouse order. So the probe is only asked for at all once the CONNECTOR's
        // create is known to be safe to repeat — see create-replay-policy.ts, which is also what
        // keeps this gate and the ambiguous-create pass answering the same question the same way.
        if (!wmsAmbiguousCreateMayBeReplayed(connectorId, registry)) {
          const message = wmsAmbiguousCreateRefusal(connectorId, wmsPushOrderReference(link.order), registry)
          console.warn(`[wms-order-push] link ${link.id} builds a valid payload again but is NOT re-queued — ${connectorId} cannot repeat a create safely`)
          const restamped = await port
            .updateLinkIfState(link.id, 'VALIDATION_FAILED', { lastError: message, lastAttemptAt: ts })
            .catch((e) => {
              console.error('[wms-order-push] failed to re-stamp an unreplayable revalidation candidate', link.id, e)
              return false
            })
          if (!restamped) continue
          result.revalidateAmbiguous += 1
          if (message !== link.lastError) {
            await audit({
              action: 'order_validate', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
              summary: `Order ${link.order.orderNumber ?? link.orderId} can be pushed again, but a previous create may already have reached the WMS and this connector's create cannot be repeated safely — held back for reconciliation`,
              before: { state: 'VALIDATION_FAILED', lastError: link.lastError },
              after: { state: 'VALIDATION_FAILED', attempts: link.attempts, remoteOutcomeAmbiguous: true, createReplayable: false },
              error: message,
            })
          }
          continue
        }
        const absence = await probeWarehouseAbsence(wmsPushOrderReference(link.order))
        if (!absence.absent) {
          const message = 'A WMS create may already have been dispatched for this order and its outcome was never '
            + `recorded, so it will not be re-queued automatically: ${absence.reason}.`
          console.warn(`[wms-order-push] link ${link.id} builds a valid payload again but is NOT re-queued — ${absence.reason}`)
          // Guarded on VALIDATION_FAILED for the same reason every other write in this pass is: an
          // overlapping sweep may have promoted and claimed the link since it was read, and this
          // write moves the rotation stamp, which doubles as that worker's claim lease.
          const restamped = await port
            .updateLinkIfState(link.id, 'VALIDATION_FAILED', { lastError: message, lastAttemptAt: ts })
            .catch((e) => {
              console.error('[wms-order-push] failed to re-stamp an ambiguous revalidation candidate', link.id, e)
              return false
            })
          if (!restamped) continue
          result.revalidateAmbiguous += 1
          // Audited on the same discipline as the build-failure branch: a NEW reason is new
          // information, the same reason every sweep is the noise the persisted disposition exists
          // to remove.
          if (message !== link.lastError) {
            await audit({
              action: 'order_validate', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
              summary: `Order ${link.order.orderNumber ?? link.orderId} can be pushed again, but a previous create may already have reached the WMS — held back for reconciliation`,
              before: { state: 'VALIDATION_FAILED', lastError: link.lastError },
              after: { state: 'VALIDATION_FAILED', attempts: link.attempts, remoteOutcomeAmbiguous: true },
              error: message,
            })
          }
          continue
        }
        warehouseAbsenceProved = true
      }

      // Builds again — back into the create queue. attempts is carried over untouched: if the
      // link had already spent remote attempts before it stopped building, those still count
      // against MAX_ATTEMPTS, so a genuinely broken order cannot loop the retry ladder by
      // failing validation in between.
      //
      // o3d-2k5r r2: STATE-GUARDED, and this is the hazard the guard closes.
      //
      // Two overlapping sweeps both read this link while it is VALIDATION_FAILED. A promotes it,
      // claims it under the order row lock and is inside pushOrder. B then reached this write —
      // an unguarded `update({ where: { id } })` that also NULLED lastAttemptAt — and so wiped
      // A's live claim lease. B's own claim check then hit `if (!existing.lastAttemptAt) return
      // true` and pushed the same order again: two warehouse orders, goods shipped twice. If A's
      // push had already landed, the same write reverted a SYNCED/PENDING_VERIFY link to
      // PENDING_CREATE while KEEPING its externalOrderId, which the create pass re-pushes.
      //
      // The predicate is what makes the lease CLEAR safe rather than merely narrower, and the
      // argument is short: the write applies only at an instant when the link is still
      // VALIDATION_FAILED, and shouldGrantCreateClaim grants a claim ONLY from PENDING_CREATE —
      // so at that instant no create claim can be live, whoever wrote the stamp (this pass's
      // rotation re-stamp above, or recordValidationFailure's own, which is equally fresh).
      // The column being cleared is therefore never a live lease. And it must be cleared: a
      // stamp written seconds ago would otherwise make claimForCreate refuse the order it has
      // just re-queued for a full CREATE_CLAIM_LEASE_MS.
      let promoted = false
      try {
        promoted = await port.updateLinkIfState(link.id, 'VALIDATION_FAILED', { state: 'PENDING_CREATE', lastError: null, lastAttemptAt: null })
      } catch (error) {
        console.error('[wms-order-push] failed to re-queue a revalidated order', link.id, error)
        result.linkWriteErrors += 1
        continue
      }
      if (!promoted) {
        console.warn(`[wms-order-push] link ${link.id} left VALIDATION_FAILED before its re-queue was written — another worker owns it now; not re-queued`)
        continue
      }
      result.revalidated += 1
      await audit({
        action: 'order_validate', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
        summary: `Order ${link.order.orderNumber ?? link.orderId} builds a valid WMS payload again — re-queued for create`
          + (warehouseAbsenceProved ? ', after the WMS confirmed it holds no such order' : ''),
        before: { state: 'VALIDATION_FAILED', lastError: link.lastError },
        // `warehouseAbsenceProved` distinguishes the two licences this promote can rest on: a
        // disposition that proved no call was ever dispatched, or a connector-authoritative
        // absence check. An auditor should never have to guess which one was relied on.
        after: { state: 'PENDING_CREATE', attempts: link.attempts, warehouseAbsenceProved },
      })
    }
  }

  // --- Ambiguous-create reconciliation pass (o3d-2k5r r4) ---
  //
  // AMBIGUOUS_CREATE is where a create claim goes when its holder vanished mid-push. The link is
  // not a create candidate any more — that is the whole point, it is what stops the next sweep
  // repeating the create — so something has to be able to let it out again, or the park is a grave
  // and the order can never be fulfilled OR deleted.
  //
  // THE DOOR NEEDS TWO KEYS, because the two risks are different risks.
  //
  //   1. THE ORDER MAY ALREADY BE THERE. Answered by the warehouse itself: probeOrderPresence
  //      === 'MISSING'. Nothing weaker — an operator's assertion is not evidence (o3d-anu8), and
  //      neither is our own silence.
  //   2. A REQUEST MAY STILL BE IN FLIGHT. A probe CANNOT answer this one: MISSING describes what
  //      the warehouse holds at the instant it is asked, and a create on the wire is neither
  //      present nor proof of absence. Elapsed time cannot answer it either — connectorFetch
  //      aborts a LIVE worker's request at its timeout, but the case this exists for is a worker
  //      that is not live, and a stopped process (SIGSTOP, a frozen VM) resumes with no bound at
  //      all. What answers it is the CONNECTOR'S OWN CONTRACT: if the remote refuses a duplicate,
  //      the loser of any race is refused by the party that owns the data, and the connector
  //      reconciles to the order that already exists.
  //
  // So both are required, and a connector that cannot supply the second is never re-dispatched
  // automatically at all — the refusal names what a person can do instead.
  //
  // Runs BEFORE the create pass, like the revalidation pass and for the same reason: a link this
  // sweep re-queues is pushed on this tick rather than the next.
  if (externalWarehouseByWarehouse.size > 0 && port.ambiguousCreateLinks && !warehouseHeld) {
    const { links, total } = await (createFloor ? port.ambiguousCreateLinks(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize, createFloor) : port.ambiguousCreateLinks(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize))
    if (total > links.length) {
      console.warn(
        `[wms-order-push] ${total} orders are parked AMBIGUOUS_CREATE and still create-eligible; `
        + `this sweep re-checked the ${links.length} least-recently-checked. The remaining ${total - links.length} `
        + 'rotate in on following sweeps — they are NOT dropped.',
      )
    }
    const replayable = wmsAmbiguousCreateMayBeReplayed(connectorId, registry)
    for (const link of links) {
      const externalWarehouseId = link.order.shipFromWarehouseId ? externalWarehouseByWarehouse.get(link.order.shipFromWarehouseId) : undefined
      if (!externalWarehouseId) continue
      if (refuseRequeue(link, 'AMBIGUOUS_CREATE')) continue
      const ts = now()
      // The same first gate the revalidation pass applies, from the same shared rule: a link that
      // positively records a warehouse order must never be re-opened, whatever the policy says.
      if (wmsOrderMayExist(link)) {
        console.warn(
          `[wms-order-push] link ${link.id} is parked AMBIGUOUS_CREATE but carries `
          + `${link.externalOrderId ? `WMS order ${link.externalOrderId}` : 'a recorded push'} — NOT re-queued; `
          + 'a create would duplicate a warehouse order. Resolve it by hand.',
        )
        continue
      }
      const reference = wmsPushOrderReference(link.order)
      // THE WAY OUT OF THE PARK WHEN THE CREATE LANDED. A create that timed out or whose link write failed may well have been
      // honoured: the warehouse then holds an order under this reference and IMS never learned its id. Parked for good, that order
      // is fulfilled and never recorded. So the connector's own READ is asked first (it writes nothing), and an order the warehouse
      // holds under THIS order's own stable reference is bound, as an UNVERIFIED id: the verify pass proves it before anything is
      // amended, cancelled or dispatched. Anything not provably ours is left parked with the reason on the link.
      if (connector.reconcileAmbiguousCreate && typeof connector.verifyPushedOrder === 'function' && presenceProbeBudget > 0) {
        presenceProbeBudget -= 1
        let resolution: Awaited<ReturnType<NonNullable<PushConnector['reconcileAmbiguousCreate']>>> | null = null
        try {
          resolution = await connector.reconcileAmbiguousCreate({ orderNumber: reference, externalReference: link.order.id })
        } catch (error) {
          // No answer is not an answer: fall through to the ordinary parked-link handling below.
          console.warn(`[wms-order-push] link ${link.id}: the warehouse could not be asked whether it holds the order: ${scrubWmsError(error, 'reconcile read failed')}`)
        }
        if (resolution?.kind === 'ADOPT') {
          // THE LINK IS ALWAYS BOUND (the reference proved the identity); WHAT THE WAREHOUSE HOLDS IS THEN RECORDED from its own lines (read only), so the amend pass
          // corrects any difference from the order as IMS has it now. Lines that cannot be read: bound with no record, as before.
          let heldItems: WmsOrderItemRef[] | null = null
          if (typeof connector.fetchOwnOrderItemRefs === 'function' || typeof connector.fetchOrderItemRefs === 'function') {
            try {
              // A read that reports the order flagged merged answers null: its lines are other orders' too, so they are not recorded.
              heldItems = connector.fetchOwnOrderItemRefs ? await connector.fetchOwnOrderItemRefs(resolution.externalOrderId) : await connector.fetchOrderItemRefs!(resolution.externalOrderId)
            } catch (error) {
              console.warn(`[wms-order-push] link ${link.id}: the lines of the adopted warehouse order could not be read: ${scrubWmsError(error, 'read failed')}`)
            }
          }
          let adopted = false
          let bind: AdoptBindResult = { bound: false, recorded: false, differs: false, unmapped: [] }
          try {
            if (port.bindAdoptedCreate) {
              bind = await port.bindAdoptedCreate({ linkId: link.id, connector: connectorId, externalOrderId: resolution.externalOrderId, externalOrderNumber: resolution.externalOrderNumber, items: heldItems, at: ts })
              adopted = bind.bound
            } else {
              // No transactional bind on this port: the record is mapped from the sweep's own snapshot of the order.
              const mapped = heldItems && heldItems.length > 0 ? mapWarehouseItemsToOrderLines(link.order, heldItems) : null
              const record = mapped && Object.keys(mapped.record).length > 0 ? mapped.record : null
              adopted = await port.updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', {
                state: 'PENDING_VERIFY', externalOrderId: resolution.externalOrderId, externalOrderNumber: resolution.externalOrderNumber,
                pushWarehouseId: link.order.shipFromWarehouseId ?? null, attempts: 0, pushedAt: ts, lastError: null, lastAttemptAt: ts, cancelledAt: null,
                sentLineSkus: record, ...RESET_DISPATCH_FAILURES,
              })
              bind = { bound: adopted, recorded: record !== null, differs: mapped?.differs ?? false, unmapped: mapped?.unmapped ?? [] }
              if (adopted && bind.unmapped.length > 0) {
                await port.recordRefusedAction?.(unmappedAdoptedItemsRefusal(link.orderId, link.order.orderNumber ?? null, bind.unmapped, ts))
                  .catch((e) => console.error('[wms-order-push] could not record the unmatched items of an adopted warehouse order', e))
              }
            }
          } catch (error) {
            console.error('[wms-order-push] failed to bind a parked create to the warehouse order', link.id, error)
            result.linkWriteErrors += 1
            continue
          }
          if (!adopted) {
            console.warn(`[wms-order-push] link ${link.id} left AMBIGUOUS_CREATE before it could be bound — another worker owns it now`)
            continue
          }
          ambiguousCreateAdopted += 1
          await audit({
            action: 'order_create', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: resolution.externalOrderId,
            summary: `Order ${link.order.orderNumber ?? link.orderId} had a WMS create with no recorded outcome — the WMS already holds it as `
              + `${resolution.externalOrderNumber} under this order's own reference, so the link was bound (pending verification) rather than re-created`,
            before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
            after: { state: 'PENDING_VERIFY', externalOrderId: resolution.externalOrderId, externalOrderNumber: resolution.externalOrderNumber, adoptedFromAmbiguousCreate: true, linesRecorded: bind.recorded, linesDifferFromIms: bind.differs, unmatchedItems: bind.unmapped.length },
          })
          continue
        }
        if (resolution?.kind === 'UNRESOLVED') {
          const message = 'A WMS create was dispatched for this order and its outcome was never recorded. The WMS holds something under this '
            + `order's number but it is not provably this order: ${resolution.reason}. Nothing was linked or re-created — check it in the WMS and resolve it by hand.`
          const restamped = await port
            .updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', { lastError: message, lastAttemptAt: ts })
            .catch((e) => {
              console.error('[wms-order-push] failed to re-stamp a parked create claim', link.id, e)
              return false
            })
          if (restamped && message !== link.lastError) {
            await audit({
              action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
              summary: `Order ${link.order.orderNumber ?? link.orderId} has a WMS create whose outcome was never recorded and the WMS holds an order that cannot be proved to be it — needs a person`,
              before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
              after: { state: 'AMBIGUOUS_CREATE', attempts: link.attempts, remoteOutcomeAmbiguous: true, adoptionRefused: true },
              error: message,
            })
          }
          continue
        }
      }
      if (!replayable) {
        const message = wmsAmbiguousCreateRefusal(connectorId, reference, registry)
        // Re-stamped so the rotation moves on, and audited only when the REASON changed — the same
        // discipline the revalidation pass uses, for the same reason: a persisted disposition exists
        // to stop the operator being told the same thing every ten minutes.
        const restamped = await port
          .updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', { lastError: message, lastAttemptAt: ts })
          .catch((e) => {
            console.error('[wms-order-push] failed to re-stamp a parked create claim', link.id, e)
            return false
          })
        if (!restamped) continue
        if (message !== link.lastError) {
          await audit({
            action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
            summary: `Order ${link.order.orderNumber ?? link.orderId} has a WMS create whose outcome was never recorded, and `
              + `${connectorId} cannot repeat a create safely — it needs a person to reconcile it in the WMS`,
            before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
            after: { state: 'AMBIGUOUS_CREATE', attempts: link.attempts, remoteOutcomeAmbiguous: true, createReplayable: false },
            error: message,
          })
        }
        continue
      }
      // Replay-safe connector — the SECOND key. The payload still has to BUILD (a re-queue whose
      // payload cannot be built would simply be parked again by the create pass's validation route
      // on the next tick) and the warehouse still has to say it holds no such order.
      let ambiguousScope: MixedScope | undefined
      try {
        ambiguousScope = await loadScope(link.order.id, link.order.shipFromWarehouseId)
      } catch (scopeError) {
        console.error(`[wms-order-push] could not read the mixed-warehouse scope of ${link.order.id}: ${scrubWmsError(scopeError, 'read failed')}`)
        continue
      }
      try {
        buildCreatePushInput(link.order, externalWarehouseId, ambiguousScope)
      } catch (error) {
        const message = `${scrubWmsError(error, 'WMS order payload could not be built')} That is this attempt: an earlier create for this order was dispatched with no recorded outcome, so check in the warehouse whether it already holds the order.`
        const restamped = await port
          .updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', { lastError: message, lastAttemptAt: ts })
          .catch((e) => {
            console.error('[wms-order-push] failed to re-stamp a parked create claim', link.id, e)
            return false
          })
        if (restamped && message !== link.lastError) {
          await audit({
            action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
            summary: `Order ${link.order.orderNumber ?? link.orderId} is parked after an unrecorded WMS create and its payload no longer builds: ${message}`,
            before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
            after: { state: 'AMBIGUOUS_CREATE', attempts: link.attempts, remoteOutcomeAmbiguous: true },
            error: message,
          })
        }
        continue
      }
      // THE FIRST KEY. The probe budget is shared with the revalidation pass above and is spent
      // only on links that would otherwise be re-queued on this tick; running out is a DELAY, never
      // a decision — an unprobed link is re-stamped and rotates back in on a later sweep.
      const absence = await probeWarehouseAbsence(reference)
      if (!absence.absent) {
        const message = 'A WMS create was dispatched for this order and its outcome was never recorded, so it will '
          + `not be re-queued automatically: ${absence.reason}.`
        console.warn(`[wms-order-push] link ${link.id} stays parked — ${absence.reason}`)
        const restamped = await port
          .updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', { lastError: message, lastAttemptAt: ts })
          .catch((e) => {
            console.error('[wms-order-push] failed to re-stamp a parked create claim', link.id, e)
            return false
          })
        if (restamped && message !== link.lastError) {
          await audit({
            action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
            summary: `Order ${link.order.orderNumber ?? link.orderId} has a WMS create whose outcome was never recorded and the warehouse cannot confirm the order is absent — held back for reconciliation`,
            before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
            after: { state: 'AMBIGUOUS_CREATE', attempts: link.attempts, remoteOutcomeAmbiguous: true, createReplayable: true },
            error: message,
          })
        }
        continue
      }

      // Both keys turned. Back into the create queue: `lastAttemptAt: null` is the positive
      // statement the claim rule grants on — "nothing is outstanding that this system knows of" —
      // and it takes BOTH the warehouse's own word and the connector's duplicate refusal to be
      // entitled to make it. `attempts` is carried over untouched, so a warehouse that keeps
      // refusing still walks the ladder to DEAD_LETTER rather than looping forever.
      let promoted = false
      try {
        promoted = await port.updateLinkIfState(link.id, 'AMBIGUOUS_CREATE', { state: 'PENDING_CREATE', lastError: null, lastAttemptAt: null })
      } catch (error) {
        console.error('[wms-order-push] failed to re-queue a parked create claim', link.id, error)
        result.linkWriteErrors += 1
        continue
      }
      if (!promoted) {
        console.warn(`[wms-order-push] link ${link.id} left AMBIGUOUS_CREATE before its re-queue was written — another worker owns it now; not re-queued`)
        continue
      }
      result.ambiguousCreateRequeued += 1
      await audit({
        action: 'order_create', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: null,
        summary: `Order ${link.order.orderNumber ?? link.orderId} had a WMS create with no recorded outcome — re-queued `
          + `after the WMS confirmed it holds no such order, and because ${connectorId} refuses a duplicate create `
          + 'and reconciles to the order it already holds',
        before: { state: 'AMBIGUOUS_CREATE', lastError: link.lastError },
        // BOTH licences are named, so an auditor never has to guess what a re-queue rested on.
        after: { state: 'PENDING_CREATE', attempts: link.attempts, warehouseAbsenceProved: true, createReplayPolicy: 'remote-refuses-duplicate' },
      })
    }
  }

  // --- Create pass ---
  if (externalWarehouseByWarehouse.size > 0) {
    // Orders paid before the live-from instant can never be created by IMS (the seam shadows them without changing their eligibility or
    // their place in the oldest-first queue), so a full batch of them would be reselected every sweep and starve the orders behind it.
    // They are left out of the query. No floor (the hold is not enforced, or not live): the legacy call, exactly.
    const paidNotBefore = createFloor
    // HELD: every candidate is a shadow that changes nothing about the order, so the oldest-updated batch would be re-shadowed on every tick
    // and the orders behind it would never get a shadow record at all. While the warehouse is held the pass walks the candidates by a
    // rotating id cursor instead (kept by the port when it supports one), so every eligible order is recorded within a few ticks. With the
    // hold off, or live, the query and its order are the legacy ones.
    const rotation = warehouseHeld && port.heldCreateCursor ? { afterId: await port.heldCreateCursor.read() } : undefined
    const candidates = rotation
      ? await port.createCandidates(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize, paidNotBefore ?? undefined, rotation)
      : paidNotBefore
        ? await port.createCandidates(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize, paidNotBefore)
        : await port.createCandidates(connectorId, [...externalWarehouseByWarehouse.keys()], batchSize)
    if (rotation && port.heldCreateCursor) {
      // A short page means the walk reached the end: start over from the beginning on the next tick.
      await port.heldCreateCursor.write(candidates.length < batchSize ? null : candidates[candidates.length - 1]!.id)
    }

    // o3d-rbyg: screen the WHOLE batch against the live storefront before pushing any of it.
    //
    // verifyWithdrawalFence below only asks about orders that already have a withdrawal history —
    // with no suppression row it passes them without reading anything. So an order whose FIRST
    // withdrawal webhook was missed carries no row and no marker, and this sweep would push it.
    // The screen is what asks about those orders, and it is BATCHED — one request for the batch,
    // filtered server-side to the withdrawal statuses — rather than a by-ID read per created
    // order on the hot path.
    //
    // A screening failure leaves the batch with exactly the fence it had before; it must not stop
    // the sweep, or an unreachable storefront would halt warehouse fulfilment shop-wide.
    let liveWithdrawn: ReadonlySet<string> = EMPTY_ORDER_ID_SET
    try {
      // Not while the warehouse is held: nothing in this batch will be pushed, so there is nothing to screen it for.
      if (!warehouseHeld) liveWithdrawn = (await port.screenLiveWithdrawals?.(candidates.map((candidate) => candidate.id))) ?? EMPTY_ORDER_ID_SET
    } catch (e) {
      console.error(`[wms-order-push] live withdrawal screen failed: ${scrubWmsError(e, 'screen failed')}`)
    }

    for (const order of candidates) {
      // Refused on the storefront's own word. The screen has already written the suppression row,
      // so this order stays fenced from here on without needing another read.
      if (liveWithdrawn.has(order.id)) {
        console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} is withdrawn on the storefront but IMS had no record of it — not pushed`)
        continue
      }
      const externalWarehouseId = order.shipFromWarehouseId ? externalWarehouseByWarehouse.get(order.shipFromWarehouseId) : undefined
      if (!externalWarehouseId) continue
      // The part of the order this warehouse serves (undefined: the whole order, as always). Read before the seam so a shadowed create records the
      // payload that WOULD have been sent. `scopeReadAt` is the instant the read began: a later allocation change marks the scope dirty after it.
      let scopeReadAt = now()
      let scope: MixedScope | undefined
      let scopeReadFailed = false
      try {
        scope = await loadScope(order.id, order.shipFromWarehouseId)
      } catch (scopeError) {
        scopeReadFailed = true
        // A new order has no link yet, so nothing says it is a part: a scope that cannot be read falls back to development's behaviour (the whole order), as if
        // the feature were off. (A link already pushed as a part fails closed in the amend pass.)
        console.error(`[wms-order-push] could not read the mixed-warehouse scope of ${order.id}; sending as development does: ${scrubWmsError(scopeError, 'read failed')}`)
        // Reported, not swallowed: the order still goes as development sends it, but a scope that cannot be read is a failure the cron must answer.
        result.failed += 1
        scope = undefined
      }

      // No scope (the flag is off): the whole order is what would go, so an order held in more than one warehouse is refused first (see refuseCreateIfSpansWarehouses).
      // Not while the warehouse is held (nothing is pushed then, and no shadow of a payload that must not go out is recorded) and not after a failed scope read (flag ON).
      if (scope === undefined && !scopeReadFailed && !warehouseHeld && (await refuseCreateIfSpansWarehouses(order, order.shipFromWarehouseId)) !== 'CLEAR') continue

      // THE PRODUCER SEAM OF THE CREATE, BEFORE ANYTHING IS BUILT, CLAIMED OR PERSISTED. A shadow is not a claim and not a
      // failure: the link is not created, not stamped and not counted, the withdrawal fence is not consulted and no attempt is
      // spent. It is kept as a record of what would have been pushed (a payload that does not build is recorded as such), and
      // the order is offered again on the next sweep, which is how the first sweep after the hold lifts finds it. The
      // business-event time is the order's paid time: an order paid before the live-from instant belongs to the writer that
      // owned it then.
      const createSeam = await wmsProducerSeam(connectorId, {
        operation: 'order.create',
        subjectType: 'SalesOrder',
        subjectId: order.id,
        payload: () => buildCreatePushInput(order, externalWarehouseId, scope),
        summary: { orderNumber: order.orderNumber ?? null, retries: order.pushAttempts },
        obligationAt: order.paidAt ?? order.createdAt ?? undefined,
        context: producerContext,
      })
      if (!createSeam.proceed) {
        // RECORD OR NOT HANDLED. The record of a held create is the only trace IMS keeps of an order it declined to push (no link is written), and
        // an order hard delete reads "no link and no record" as "nothing was called". A create whose record could not be written is therefore
        // NOT a clean held outcome: it is counted apart, logged loudly, and left exactly as it was, so the next pass offers it again and records it
        // once the store answers. It cannot starve the batch: the batch continues with the next order and the held walk's cursor advances by page.
        if (!createSeam.recorded) {
          shadowUnrecordedCount += 1
          console.error(`[wms-order-push] shadow_create_unrecorded: the held create of order ${order.id} was not recorded; it stays a candidate and is retried next pass`)
          continue
        }
        shadowedCount += 1
        continue
      }
      // The live withdrawal screen above ran (or was skipped) on the phase read at the start of the sweep. If that read said held
      // but this order's own verdict is live, the live-from instant passed mid-sweep and this batch was never screened: an order
      // whose first withdrawal webhook was missed has no suppression row, so creating it could push a withdrawn order. Nothing was
      // claimed; the order is offered again, screened, on the next tick.
      if (warehouseHeld) continue

      const ts = now()

      // o3d-92fu: BUILD THE PAYLOAD BEFORE ANYTHING IS CLAIMED OR PERSISTED.
      //
      // buildPushInput used to run inside the same try as pushOrder, AFTER the claim. A
      // purely LOCAL failure — a line with no SKU — therefore left a PENDING_CREATE claim
      // that aged into DEAD_LETTER, even though pushOrder was never invoked and no remote
      // side effect was possible. The delete guard blocks on EVERY link, so the order became
      // permanently impossible to hard-delete because of a local data error.
      //
      // Persisting NOTHING here was tried and reverted (e5b57e1a): createCandidates selects
      // `no link OR PENDING_CREATE` ordered by updatedAt ASC and takes batchSize, so an order
      // that leaves no trace is re-selected and re-rejected every sweep, and batchSize
      // malformed orders starve every later VALID order out of the warehouse queue. That is
      // worse than the bug. The failure gets a PERSISTED disposition instead: it leaves the
      // candidate set like a dead letter, and — unlike a dead letter — records that no remote
      // call was ever made, which is what lets the delete guard let it go.
      let input: WmsOrderPushInput
      try {
        input = buildCreatePushInput(order, externalWarehouseId, scope)
      } catch (error) {
        const message = scrubWmsError(error, 'WMS order payload could not be built')
        const before = { state: order.pushAttempts > 0 ? 'PENDING_CREATE' : null, attempts: order.pushAttempts }
        // Under the ORDER LOCK, and only while the link is still absent or PENDING_CREATE — the
        // candidate list was read before this, so a concurrent worker may already have pushed the
        // order, and stamping this over a SYNCED link would strand a live warehouse order outside
        // every other pass. It also refuses while a claim's lease is still fresh, and marks the
        // disposition AMBIGUOUS when it converts an expired one — `attempts` is a floor on remote
        // calls that MAY have been dispatched, and only a disposition written with NO pre-existing
        // link proves none was. That distinction is the whole licence the delete guard acts on;
        // the rule lives in provesNoRemoteWmsCall so it is stated once.
        let recorded = false
        try {
          recorded = await port.recordValidationFailure(order.id, connectorId, message, ts)
        } catch (persistError) {
          // The disposition did not stick, so the order is still a candidate and is retried next
          // sweep. Nothing remote happened either way, so this is not a push failure.
          console.error('[wms-order-push] failed to persist validation disposition', order.id, persistError)
          result.failed += 1
          continue
        }
        // The order was deleted, or another worker owns the link now. Either way this pass has
        // nothing to say about it.
        if (!recorded) continue
        result.validationFailed += 1
        // Recorded ONCE, on entry. The old behaviour audited FAILED and incremented `failed`
        // on every single sweep for the same unpushable order; the revalidation pass below
        // re-audits only when the REASON changes or the payload starts building again.
        await audit({
          action: 'order_validate', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: order.id, externalId: null,
          summary: `Order ${order.orderNumber ?? order.id} cannot be pushed to the WMS: ${message}`,
          before,
          after: { state: 'VALIDATION_FAILED', attempts: order.pushAttempts, remoteCallMade: false },
          error: message,
        })
        continue
      }

      // o3d-5r8: claim before the remote call. A claim failure means the order was
      // deleted or another worker owns it — skip WITHOUT touching the WMS. A claim
      // error is not the order's fault either, so it is logged and retried next sweep
      // rather than counted against the order's push attempts.
      // o3d-d82p: the withdrawal fence, checked immediately before the claim.
      //
      // A by-ID WooCommerce read cannot happen inside the claim transaction —
      // that would hold a row lock across an HTTP call — so it happens here and
      // vouches for the order for a short window that claimForCreate then
      // re-checks under the lock. Fails closed: an unreadable storefront, or a
      // withdrawal it knows about that no webhook delivered, skips the order.
      let fenceOk = true
      try {
        fenceOk = (await port.verifyWithdrawalFence?.(order.id)) ?? true
      } catch (e) {
        console.error(`[wms-order-push] withdrawal fence check failed for ${order.id}: ${scrubWmsError(e, 'fence check failed')}`)
        fenceOk = false
        result.fenceCheckErrors += 1
      }
      if (!fenceOk) continue

      let claim: WmsCreateClaimOutcome = 'SKIPPED'
      try {
        // The producer floor is re-proved UNDER THE CLAIM LOCK on the order's current paid time: the decision above used the value read when
        // the candidates were selected, and an import can correct paidAt in the gap. No floor: the legacy three-argument call.
        claim = createFloor ? await port.claimForCreate(order.id, connectorId, ts, createFloor) : await port.claimForCreate(order.id, connectorId, ts)
      } catch (error) {
        console.error('[wms-order-push] create claim failed', order.id, error)
        result.claimErrors += 1
      }
      // o3d-2k5r r4 — THE CRASHED-CREATE PATH, which had no guard at all.
      //
      // A lapsed claim used to be granted straight back to this pass on state and a stale timestamp
      // alone. But the claim is written IMMEDIATELY BEFORE pushOrder, so a link still sitting at
      // PENDING_CREATE with a dispatch stamp means a create request left this system and nobody
      // recorded what became of it — the ordinary shape of a worker killed mid-push, and the one
      // that leaves a live warehouse order IMS has no id for. Pushing again there is a second
      // physical fulfilment that cannot be cancelled automatically.
      //
      // The park is written by claimForCreate ITSELF, inside the transaction that holds the order
      // row lock and decided the claim was stale, so the decision and the write cannot be separated
      // by another worker reaching the same conclusion.
      if (claim === 'PARKED_AMBIGUOUS') {
        result.createClaimParked += 1
        const reference = wmsPushOrderReference(order)
        console.warn(
          `[wms-order-push] order ${order.orderNumber ?? order.id} holds a create claim that expired with no `
          + 'recorded outcome — parked for reconciliation, NOT re-pushed',
        )
        await audit({
          action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: order.id, externalId: null,
          summary: `A WMS create was dispatched for order ${order.orderNumber ?? order.id} and its outcome was never `
            + 'recorded — parked rather than re-pushed, so the warehouse is not asked to fulfil it twice',
          before: { state: 'PENDING_CREATE', attempts: order.pushAttempts },
          after: { state: 'AMBIGUOUS_CREATE', attempts: order.pushAttempts, dispatchedCallFloor: Math.max(order.pushDispatchedCallFloor ?? 0, AMBIGUOUS_DISPATCHED_CALL_FLOOR), remoteOutcomeAmbiguous: true },
          error: wmsAmbiguousCreateRefusal(connectorId, reference, registry),
        })
        continue
      }
      if (claim === 'REFUSED_PRE_CUTOVER') {
        recoveryRefusedCount += 1
        console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} is now paid before the live-from instant — NOT claimed or created; its link is untouched`)
        continue
      }
      if (claim !== 'CLAIMED') continue

      // THE CUT-OFF, RE-DERIVED IMMEDIATELY BEFORE THE SEND. `createFloor` was taken once, when the pass began, and the withdrawal screening and the
      // claim have since awaited: the floor is asked again NOW. An order that is now paid before it belongs to the bridge and must not be created:
      // the claim just taken is given back (only if it is still this worker's, and leaving no attempt stamp, exactly as a proven pre-send hold
      // does) and nothing is sent. The durable claim history stays, so a later retirement parks the link rather than calling it unsent.
      // No floor in force: nothing is read or written here.
      const floorBeforeSend = wmsCreateObligationFloor(connectorId, producerContext)
      // The same business-event time the create seam judged it on (paid time, else creation time).
      // JUDGED ON THE ORDER AS IT IS NOW: the paid time is read afresh at this hand-off (a correction can land after the claim's lock was released), not the
      // snapshot the candidate list carried. An order that can no longer be read is not created. A port that cannot read falls back to the snapshot.
      let sendObligation: Date | null | undefined = order.paidAt ?? order.createdAt
      if (floorBeforeSend && port.readOrderObligationTimes) {
        const current = await port.readOrderObligationTimes(order.id).catch(() => null)
        sendObligation = current ? (current.paidAt ?? current.createdAt) : null
      }
      if (floorBeforeSend && wmsPaidBeforeCreateFloor(sendObligation, floorBeforeSend)) {
        recoveryRefusedCount += 1
        console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} is paid before the live-from instant as it stands now — claim given back, NOT created`)
        await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
          state: 'PENDING_CREATE', attempts: order.pushAttempts,
          lastError: 'Not sent by IMS: this order was paid before writes to the warehouse went live on this installation, so it belongs to the writer that owned the warehouse then. Check the warehouse before acting.',
          lastAttemptAt: null,
        }).catch(() => false)
        continue
      }

      // THE PAYLOAD IS BUILT FROM THE ORDER AS IT IS NOW. `order` is the candidate list's read, taken before the producer seam, the
      // claim and the withdrawal fence. Immediately before the send the order is read again under its lock: an erased order is
      // not sent (the claim is given back and the next pass records the refusal), an order that cannot be read is not sent, and
      // otherwise `input` is rebuilt from the current fields. The gap between this read and the HTTP call is an inter-system race
      // that cannot be closed from inside IMS.
      // The shipping service the payload is built from: the RELOADED order's, not the candidate list's earlier read (the courier task names the service applied).
      let pushService: string | null = order.shippingService
      // The order the payload is built from (the reload when there is one): its lines and remap decide the SKUs recorded on the link below.
      let sentOrder: typeof order = order
      if (port.reloadOrderForPush) {
        let current: Partial<OrderForPush> | null = null
        let readFailed = false
        try { current = await port.reloadOrderForPush(order.id, undefined, connectorId) } catch { readFailed = true }
        if (readFailed || !current || current.erasedAt) {
          await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
            state: 'PENDING_CREATE', attempts: order.pushAttempts,
            lastError: current?.erasedAt ? ERASED_ORDER_PUSH_REASON : 'Not sent by IMS: the order could not be re-read before the send.',
            lastAttemptAt: null,
          }).catch(() => false)
          continue
        }
        // THE SCOPE IS READ AGAIN NOW: the claim has created the link, so a reallocation committed from here on marks it dirty and is seen by the amend pass,
        // while one committed between the first read and the claim (when there was no link to mark) is picked up by this read. `scopeReadAt` moves with it.
        if (port.loadMixedScope) {
          const rereadAt = now()
          try {
            const fresh = await loadScope(order.id, order.shipFromWarehouseId)
            if (fresh !== undefined || scope === undefined) { scope = fresh; scopeReadAt = rereadAt }
          } catch {
            result.failed += 1
            await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
              state: 'PENDING_CREATE', attempts: order.pushAttempts,
              lastError: 'Not sent by IMS: the order\'s allocation could not be re-read before the send.',
              lastAttemptAt: null,
            }).catch(() => false)
            continue
          }
        }
        // The order may have become mixed between the first read and the claim: asked again with the scope, and the claim is given back like any other refusal here.
        if (scope === undefined && !scopeReadFailed && (await refuseCreateIfSpansWarehouses(order, order.shipFromWarehouseId)) !== 'CLEAR') {
          await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
            state: 'PENDING_CREATE', attempts: order.pushAttempts,
            lastError: 'Not sent by IMS: the order has items in more than one warehouse and the mixed-warehouse push is off.',
            lastAttemptAt: null,
          }).catch(() => false)
          continue
        }
        try {
          sentOrder = { ...order, ...current } as typeof order
          input = buildCreatePushInput(sentOrder, externalWarehouseId, scope)
          if (current.shippingService !== undefined) pushService = current.shippingService
        } catch (buildError) {
          // This worker owns the claim and has NOT called the warehouse, so the refusal is a VALIDATION HOLD with the claim's own attempts (o3d-k6x6m),
          // exactly what the candidate build records. Writing PENDING_CREATE back made the next pass convert it, and a conversion raises dispatchedCallFloor to
          // AMBIGUOUS_DISPATCHED_CALL_FLOOR (a presence probe before any release). The revalidation pass re-queues it once it builds, like any other hold.
          const message = scrubWmsError(buildError, 'WMS order payload could not be built')
          try {
            const parked = await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
              state: 'VALIDATION_FAILED', attempts: order.pushAttempts,
              lastError: message,
              lastAttemptAt: ts,
            })
            if (parked) {
              result.validationFailed += 1
              // Recorded like the candidate-build park (the same one-time audit of the disposition).
              await audit({
                action: 'order_validate', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: order.id, externalId: null,
                summary: `Order ${order.orderNumber ?? order.id} cannot be pushed to the WMS: ${message}`,
                before: { state: 'PENDING_CREATE', attempts: order.pushAttempts },
                after: { state: 'VALIDATION_FAILED', attempts: order.pushAttempts, remoteCallMade: false },
                error: message,
              })
            }
          } catch (parkError) {
            // Reported, not swallowed: the claim stamp lapses and the order is re-selected, but this sweep answers failed.
            console.error('[wms-order-push] could not park a refused create after the post-claim reload', order.id, parkError)
            result.failed += 1
          }
          continue
        }
      }

      // The connector's own settings apply HERE, so the total guard, the audit timeline and the wire all see the same figures (shipping VAT included).
      try {
        input = await resolveConnectorPushInput(connector, input)
      } catch {
        result.failed += 1
        await port.updateLinkIfCreateClaimOwned?.(order.id, ts, {
          state: 'PENDING_CREATE', attempts: order.pushAttempts,
          lastError: 'Not sent by IMS: the warehouse connector\'s settings could not be read, so the payload could not be settled. It is retried on the next sweep.',
          lastAttemptAt: null,
        }).catch(() => false)
        continue
      }
      const beforeCreate = { state: order.pushAttempts > 0 ? 'PENDING_CREATE' : null, attempts: order.pushAttempts }
      // `push` is hoisted so the catch can tell "remote create failed" from "remote
      // create SUCCEEDED but recording the link failed" (Codex r1) — the audit
      // outcome must mirror the remote mutation, not the local bookkeeping. `input`
      // is no longer hoisted: it is built above, before the claim (o3d-92fu), so by
      // here it always exists and a build failure never reaches this handler.
      let push: Awaited<ReturnType<NonNullable<PushConnector['pushOrder']>>> | null = null
      try {
        push = await connector.pushOrder!(input, createSeam.clearance)
        createPass.attempted += 1
        const courierPending = push.courierFallback ?? false
        // o3d-bjc.8: an id the connector MINTED but has not proved is ours is
        // not SYNCED. It is also emphatically not PENDING_CREATE — the order
        // exists in the warehouse now, and re-pushing would duplicate it — so
        // it gets its own state, and only the scoped verification is retried.
        //
        // PR #680 (WMS connector removal) round 2 (Codex HIGH 4) — AND THAT IS TRUE WHETHER OR NOT THE
        // CONNECTOR CAN VERIFY. This read `push.needsVerification && connector.verifyPushedOrder`,
        // so a connector that declared the doubt and offered no resolver got SYNCED — the state
        // the update, hold, cancel and dispatch passes act on. IMS would then amend or cancel an
        // order under an id the connector had just disclaimed; at a real warehouse that is
        // somebody else's order. The missing verifier makes the doubt PERMANENT, which is a reason
        // to trust the id less, never more.
        //
        // `WmsRegistrableConnector` (lib/connectors/wms/registry.ts) now refuses that combination
        // outright, so it cannot be registered. This is the runtime half: a connector reached
        // through a cast, or written in JavaScript, can still produce the shape, and the answer
        // here must not depend on the type system having been consulted. The link parks at
        // PENDING_VERIFY — out of the create pass (it must never be re-pushed) and out of every
        // pass that mutates the remote — carrying the reason on the link.
        const canVerify = typeof connector.verifyPushedOrder === 'function'
        const createdState: PushState = push.needsVerification ? 'PENDING_VERIFY' : 'SYNCED'
        const unverifiable = push.needsVerification === true && !canVerify
        if (unverifiable) {
          console.error(
            `[wms-order-push] connector ${connectorId} returned needsVerification for order `
            + `${order.orderNumber ?? order.id} but implements no verifyPushedOrder — the link is `
            + 'held at PENDING_VERIFY and will NOT be treated as synced; verify and resolve it by hand',
          )
        }
        const unverifiableError = unverifiable
          ? `The WMS created this order as ${push.externalOrderId} but reported the id UNVERIFIED, and this `
            + 'connector provides no way to prove it. IMS will not amend, cancel or mark it despatched. '
            + 'Confirm the order in the WMS and resolve the link by hand.'
          : null
        // Penny-precision guard (G6): record (never block) when the order's own totals
        // don't reconcile to the penny, so an operator can investigate a mis-totalled order.
        // Each advisory check has its OWN catch: this runs after the warehouse accepted the order, and an
        // exception here would reach the create path's handler, which writes a failure state for an order that
        // exists. An unevaluable check reads as "no finding" and the SYNCED link write below still happens.
        let componentPence: number | null = null
        try {
          const driftPence = totalGuardExclusion(order, 'component') ? 0 : orderTotalDriftPence(order, order.currency)
          componentPence = driftPence > TOTAL_DRIFT_TOLERANCE_PENCE ? clampAdvisoryPence(driftPence) : null
        } catch (error) {
          console.error(`[wms-order-push] component total check could not run for ${order.orderNumber ?? order.id}: ${scrubWmsError(error, 'check failed')}`)
        }
        // BOTH checks always run: a small component error must not hide a larger payload discrepancy.
        // A scoped payload is a PART of the order: the whole-order total check would flag every mixed order, so it does not run for one.
        const payloadPence = scope?.mode === 'MIXED' ? null : payloadTotalMismatchPence(order, input)
        const totalMismatchPence = largerAdvisoryPence(componentPence, payloadPence)
        if (totalMismatchPence !== null) {
          console.warn(`[wms-order-push] order ${order.orderNumber ?? order.id} total mismatch: components=${componentPence ?? 'ok'} payload=${payloadPence ?? 'ok'} (recording ${totalMismatchPence}; pushed, flagged for review)`)
        }
        const createLinkData = { connector: connectorId, pushWarehouseId: order.shipFromWarehouseId ?? null, externalOrderId: push.externalOrderId, externalOrderNumber: push.externalOrderNumber, state: createdState, attempts: unverifiable ? WMS_VERIFY_EXHAUSTED_ATTEMPTS : 0, pushedAt: ts, lastAttemptAt: ts, courierPending, courierTaskService: courierPending ? (pushService ?? '—') : null, courierTaskEpisode: courierPending ? ts : null, courierForm: push.courierForm ?? null, courierFormName: push.courierFormName ?? null, sentLineSkus: sentLineSkusOf(sentOrder, scope), totalMismatchPence, ...(unverifiableError ? { lastError: unverifiableError } : {}) }
          // attempts: 0 on BOTH sides (o3d-bjc.8). claimForCreate has usually
          // created the link already, so the update side is what runs — and the
          // verification budget reads this counter. Left carrying four failed
          // create attempts, a create that finally succeeded would be
          // quarantined on its FIRST transient unknown, putting a live WMS order
          // outside the update, cancel and dispatch passes.
        const updateLinkData = { connector: connectorId, pushWarehouseId: order.shipFromWarehouseId ?? null, externalOrderId: push.externalOrderId, externalOrderNumber: push.externalOrderNumber, state: createdState, attempts: unverifiable ? WMS_VERIFY_EXHAUSTED_ATTEMPTS : 0, lastError: unverifiableError, pushedAt: ts, lastAttemptAt: ts, cancelledAt: null, courierPending, courierTaskService: courierPending ? (pushService ?? '—') : null, courierTaskEpisode: courierPending ? ts : null, courierForm: push.courierForm ?? null, courierFormName: push.courierFormName ?? null, sentLineSkus: sentLineSkusOf(sentOrder, scope), totalMismatchPence, ...RESET_DISPATCH_FAILURES,
            // A (re-)created warehouse order starts with no amendment in flight and no stale mark, written atomically with the state it is
            // SYNCED under (and with its snapshot, see upsertCreatedLinkWithItems).
            lineSnapshotUnsafeAt: null, lineSnapshotToken: null, amendLeaseOwner: null, amendLeaseExpiresAt: null }
        // THE CREATE SNAPSHOT IS WRITTEN IN THE SAME TRANSACTION AS THE SYNCED LINK (when the port can): there is never a moment when the
        // link is live without it, so no amendment can take the lease before it exists and no later write can overwrite an amendment's.
        // A failed or empty read-back writes the link with the untrusted-ids mark set.
        if (port.upsertCreatedLinkWithItems) {
          await port.upsertCreatedLinkWithItems(order.id, createLinkData, updateLinkData, push.externalOrderId, push.items ?? null)
        } else {
          await port.upsertByOrder(order.id, createLinkData, updateLinkData)
        }
        // The scope that was just sent is recorded (best effort: a failure leaves the scope dirty/unrecorded and the amend pass re-sends the same part).
        if (scope && port.recordMixedScope) {
          await port.recordMixedScope(order.id, scope, scopeReadAt).catch((e) => console.error(`[wms-order-push] could not record the scope sent for ${order.id}: ${scrubWmsError(e, 'write failed')}`))
        }
        // The warehouse order exists and the link records it: a standing "items in more than one warehouse" row from an earlier sweep is closed NOW, before the
        // raced-withdrawal compensation below (which can leave this iteration early) so the row cannot outlive a successful create.
        await port.resolveRefusedActions?.(order.id, 'WMS_ORDER_CREATE', 'WMS_ORDER_SPANS_WAREHOUSES').catch(() => {})
        // o3d-6x66: the claim's withdrawal re-check committed BEFORE this
        // remote push, so a withdrawal landing in between still gets its order
        // created in the warehouse. Usually the hold pass pulls it back, but an
        // ambiguous remote result, a verification delay or a link-persistence
        // failure can leave a live warehouse order outside holdableLinks
        // entirely. Re-read now that we know the external id.
        //
        // Isolated in its own try: this runs AFTER the external id was
        // persisted, and the create path's generic catch rewrites the link to
        // PENDING_CREATE — which for a link that already has an id means the
        // next sweep creates a DUPLICATE warehouse order, or (with a marker
        // set) drops it out of both createCandidates and holdableLinks
        // entirely. A compensation failure must never do that.
        let raced: { withdrawalHoldAt: Date | null; withdrawalApprovedAt: Date | null } | null = null
        try {
          raced = (await port.readWithdrawalState?.(order.id)) ?? null
        } catch (e) {
          console.error(`[wms-order-push] post-create withdrawal re-check failed for ${order.id}: ${scrubWmsError(e, 'read failed')}`)
          raced = { withdrawalHoldAt: new Date(), withdrawalApprovedAt: null } // fail closed
        }

        let racedWithdrawn = Boolean(raced && (raced.withdrawalHoldAt || raced.withdrawalApprovedAt))
        let racedApproved = Boolean(raced?.withdrawalApprovedAt)

        // o3d-rbyg part 2: the IMS markers describe what IMS has been TOLD. A withdrawal filed
        // during the read-to-create window arrives by webhook, and this compensation runs long
        // before that webhook is processed — so the markers can be clean for an order the customer
        // has already withdrawn. Ask the storefront directly, once, now that the order exists in
        // the warehouse and the compensation machinery is right here.
        //
        // NOT fail-closed, and that asymmetry is deliberate: unlike the pre-claim fence, acting on
        // no evidence here means CANCELLING a warehouse order that was just created. An unreadable
        // storefront (null) therefore leaves the markers as the only trigger, exactly as before —
        // the hold pass, the withdrawal sweep and the daily reconcile still cover it.
        if (!racedWithdrawn) {
          let liveWithdrawal: { withdrawn: boolean; approved: boolean } | null = null
          try {
            liveWithdrawal = (await port.readLiveWithdrawal?.(order.id)) ?? null
          } catch (e) {
            console.error(`[wms-order-push] post-create live withdrawal read failed for ${order.id}: ${scrubWmsError(e, 'read failed')}`)
          }
          if (liveWithdrawal?.withdrawn) {
            racedWithdrawn = true
            racedApproved = liveWithdrawal.approved
          }
        }

        if (racedWithdrawn) {
          const approved = racedApproved
          try {
            // NEVER cancel an id we have not proved is ours. PENDING_VERIFY
            // means exactly that, and this file already documents that a wrong
            // id can answer NOT_FOUND while the real warehouse order stays
            // live — so "cancelled" there would be a lie that lets a withdrawn
            // order dispatch. Escalate instead; the verify pass promotes the
            // link and the ordinary hold/cancel pass then acts on it.
            if (createdState === 'PENDING_VERIFY') {
              await port.updateLinkByOrder?.(order.id, {
                lastError: 'Created in the WMS just as a withdrawal request landed, and the id is not yet '
                  + 'proved ours — NOT cancelled. Verify the order in the WMS and cancel it by hand.',
                lastAttemptAt: ts,
              })
              result.failed += 1
              await audit({
                action: approved ? 'order_cancel' : 'order_hold', outcome: 'FAILED',
                entityType: 'SALES_ORDER', entityId: order.id, externalId: push.externalOrderId,
                summary: 'Order was created in the WMS just as a withdrawal request landed, but its id is '
                  + 'unverified so it was NOT cancelled — handle it in the WMS by hand',
                before: beforeCreate,
                after: { state: createdState, externalOrderId: push.externalOrderId },
                error: 'raced withdrawal on an unverified id',
              })
              continue
            }

            // The pull-back is itself a write, so it asks (an approved withdrawal is a cancellation, a submitted one a hold). A
            // shadow answer leaves the order un-pulled and says so on the link, exactly as a refused cancellation does.
            const pullBack = await wmsProducerSeam(connectorId, {
              operation: approved ? 'order.cancel' : 'order.hold',
              subjectType: 'SalesOrder',
              subjectId: order.id,
              payload: { externalOrderId: push.externalOrderId, reason: 'raced-withdrawal' },
              context: producerContext,
            })
            if (!pullBack.proceed) shadowedCount += 1
            const cancel = pullBack.proceed ? await connector.cancelOrder?.(push.externalOrderId, { orderNumber: push.externalOrderNumber ?? input.orderNumber }, pullBack.clearance) : undefined
            const // NOT_FOUND is NOT a cancellation here: ownership was proved moments ago, so a miss now is most likely the order merged away (the
            // absorbed order 404s) and the survivor still holds its goods. It is routed through handleNotFound below, like the cancel pass.
            pulled = Boolean(cancel && (cancel.cancelled || cancel.status === 'ALREADY_CANCELLED'))
            if (pulled) {
              // CANCELLED for an approved withdrawal — there is nothing to
              // release later. HELD only for a submitted one, which an
              // operator may still reject.
              const state: PushState = approved ? 'CANCELLED' : 'HELD'
              await port.updateLinkByOrder?.(order.id, {
                state, cancelledAt: ts, lastError: null, lastAttemptAt: ts, reconcileCheckedAt: null, sentLineSkus: null,
              })
              if (approved) result.cancelled += 1
              else result.held += 1
              await audit({
                action: approved ? 'order_cancel' : 'order_hold', outcome: 'SUCCEEDED',
                entityType: 'SALES_ORDER', entityId: order.id, externalId: push.externalOrderId,
                summary: `Order was created in the WMS just as a withdrawal request landed; pulled straight back and parked ${state}`,
                before: beforeCreate,
                after: { state, externalOrderId: push.externalOrderId },
              })
            } else {
              await port.updateLinkByOrder?.(order.id, {
                lastError: 'Created in the WMS just as a withdrawal request landed and could not be pulled '
                  + `back (WMS status ${cancel?.status ?? 'unknown'}) — cancel it in the WMS by hand.`,
                lastAttemptAt: ts,
              })
              result.failed += 1
              await audit({
                action: approved ? 'order_cancel' : 'order_hold', outcome: 'FAILED',
                entityType: 'SALES_ORDER', entityId: order.id, externalId: push.externalOrderId,
                summary: 'Order was created in the WMS just as a withdrawal request landed and could NOT be '
                  + 'pulled back — cancel it in the WMS by hand',
                before: beforeCreate,
                after: { state: createdState, externalOrderId: push.externalOrderId, wmsStatus: cancel?.status },
                error: 'raced withdrawal, remote cancel refused',
              })
            }
          } catch (e) {
            const message = scrubWmsError(e, 'raced-withdrawal compensation failed')
            console.error(`[wms-order-push] ${order.id}: ${message}`)
            result.failed += 1
            noteOutboundHeld(result, e)
            await port.updateLinkByOrder?.(order.id, { lastError: message, lastAttemptAt: ts }).catch(() => {})
          }
          // Deliberately NOT counted as `created`: the order existed at the
          // WMS for a moment, but this run's outcome is a hold, a cancel or a
          // failure, and counting both would misreport the sweep.
          continue
        }

        result.created += 1
        await audit({
          action: 'order_create', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: order.id, externalId: push.externalOrderId,
          summary: `Order ${order.orderNumber ?? order.id} created in WMS as ${push.externalOrderNumber ?? push.externalOrderId}`
            + (createdState === 'PENDING_VERIFY'
              ? (unverifiable
                ? ' (id reported UNVERIFIED and this connector cannot prove it — held, not synced)'
                : ' (pending ownership verification)')
              : ''),
          before: beforeCreate,
          after: { state: createdState, externalOrderId: push.externalOrderId, externalOrderNumber: push.externalOrderNumber, courierPending, totalMismatchPence, intent: pushIntentSummary(input) },
        })
        // Courier-pending (G6c): the shipping service didn't resolve and the WMS used a
        // default courier — an operator task asks for the courier to be verified before despatch (a query raised by hand: IMS writes no
        // comment to the warehouse).
        //
        // Not while the id is unproven (o3d-bjc.8): the id is not yet proven to be OUR ORDER, so a task would name a
        // warehouse order that may be someone else's. The verify pass raises it once the link is promoted.
        if (courierPending && createdState === 'SYNCED') {
          // The due-marker was written WITH the link (above), so if recording the task fails the courier pass of a later sweep records it.
          await raiseCourierTask({
            orderId: order.id, externalOrderId: push.externalOrderId, warehouseRef: warehouseOrderRef(push.externalOrderNumber, push.externalOrderId),
            orderRef: order.orderNumber ?? order.id, orderNumber: order.orderNumber ?? null, service: pushService, episode: ts,
          })
        }
      } catch (error) {
        // A held write (outbound-write hold) spends no attempt and can never dead-letter: the order did
        // not fail to push, this installation has not been granted the WMS.
        const heldByOutboundHold = push === null && isOutboundWriteHeldText(error instanceof Error ? error.message : String(error))
        const attempts = heldByOutboundHold ? order.pushAttempts : order.pushAttempts + 1
        // A failed create that was not a proven pre-send hold MAY have been honoured: the floor rises with the retry, but is its own column.
        const dispatchedCallFloor = heldByOutboundHold ? (order.pushDispatchedCallFloor ?? 0) : Math.max(order.pushDispatchedCallFloor ?? 0, AMBIGUOUS_DISPATCHED_CALL_FLOOR)
        const dead = !heldByOutboundHold && attempts >= MAX_ATTEMPTS
        const message = scrubWmsError(error, 'WMS order push failed')
        // The park of a create that failed with NO order minted waits for the end of the pass (see `breaker`). The link is written as the
        // PENDING_CREATE it would be on any other failed attempt, with its attempts already at the bound, so a crash before the decision
        // leaves it exactly where an ordinary failure would: eligible, and exhausted again on its next failure.
        const deferPark = dead && push === null && breaker !== undefined
        const heldNothingSent = heldByOutboundHold || (isOutboundWriteHeldError(error) && error.nothingSent)
        if (dead && !deferPark) result.deadLettered += 1
        else result.failed += 1
        if (heldNothingSent) result.outboundHeld = (result.outboundHeld ?? 0) + 1
        if (push === null && !heldNothingSent) {
          // A held write is not a failed attempt: nothing was asked of the warehouse.
          createPass.attempted += 1
          createPass.failed += 1
          createPass.lastError = message
        }
        if (deferPark) exhaustedCreates.push({ orderId: order.id, orderNumber: order.orderNumber ?? null, attempts, dispatchedCallFloor, message, stamp: ts, definite: isDefiniteCreateRefusal(error) })
        const state: PushState = dead && !deferPark ? 'DEAD_LETTER' : 'PENDING_CREATE'
        // `lastAttemptAt` IS the create dispatch stamp (decideCreateClaim): a stamped PENDING_CREATE link is
        // skipped until its lease expires and then parked AMBIGUOUS_CREATE ("a create may have left"). A
        // PROVEN pre-send hold sent nothing in THIS WHOLE PUSH (the connector converts a hold that follows an
        // earlier sent request into a maybe-sent text, so it is not recognised here), so it must leave NO
        // stamp - otherwise the order stops being offered for create even after the destination is granted.
        // Every other failure keeps the stamp.
        if (heldByOutboundHold) {
          // Written ONLY while the link still carries THIS worker's own claim stamp (compare-and-set): if the
          // claim lapsed and another worker has since re-claimed the order, this late finisher must not erase
          // that worker's stamp (a lost update that would let a second create go out). If it no longer owns
          // the claim, or the port cannot compare, NOTHING is written and the stamp stands.
          await port.updateLinkIfCreateClaimOwned?.(order.id, ts, { state, attempts, dispatchedCallFloor, lastError: message, lastAttemptAt: null }).catch(() => false)
        } else {
          if (push) {
            // THE CREATE LANDED AND ONLY THE RECORDING FAILED. The id the warehouse just minted must not be thrown away: writing
            // PENDING_CREATE here parked the order AMBIGUOUS_CREATE five minutes later with no id, an order the warehouse then
            // fulfilled without IMS ever recording it. It is kept as an UNVERIFIED id (PENDING_VERIFY): out of the create pass, and
            // the verify pass proves it and promotes the link.
            //
            // A connector with NO verifyPushedOrder has no verify pass, so nothing would ever promote or list the link: it is written
            // already at the verification budget, as the unverifiable create above is, so the exception inbox lists it.
            const canProve = typeof connector.verifyPushedOrder === 'function'
            const kept = {
              externalOrderId: push.externalOrderId, externalOrderNumber: push.externalOrderNumber, state: 'PENDING_VERIFY' as const,
              attempts: canProve ? 0 : WMS_VERIFY_EXHAUSTED_ATTEMPTS,
              lastError: canProve
                ? message
                : `The WMS created this order as ${push.externalOrderId} but IMS failed to record it (${message}), and this connector provides `
                  + 'no way to prove the id. The order exists in the warehouse: do not send it again. Confirm it in the WMS.',
              pushedAt: ts, lastAttemptAt: ts, sentLineSkus: sentLineSkusOf(sentOrder, scope),
            }
            await port
              .upsertByOrder(order.id, { connector: connectorId, ...kept }, { ...kept, ...RESET_DISPATCH_FAILURES })
              .catch(() => {})
          } else {
            // A create the connector PROVED was not sent leaves no dispatch stamp (so the order is offered again next sweep instead of
            // lapsing into AMBIGUOUS_CREATE); a parked or about-to-be-decided one keeps it for the compare-and-set.
            const stamp = isDefiniteCreateRefusal(error) && !dead ? null : ts
            await port
              .upsertByOrder(order.id, { connector: connectorId, state, attempts, dispatchedCallFloor, lastError: message, lastAttemptAt: stamp }, { state, attempts, dispatchedCallFloor, lastError: message, lastAttemptAt: stamp })
              .catch(() => {})
          }
        }
        await audit({
          action: 'order_create', outcome: push ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: order.id, externalId: push?.externalOrderId ?? null,
          summary: push
            ? `Order ${order.orderNumber ?? order.id} created in WMS as ${push.externalOrderNumber ?? push.externalOrderId}, but recording the link failed`
            : `WMS create failed for order ${order.orderNumber ?? order.id}${deferPark ? ' — retries exhausted, parking decided at the end of the pass' : dead ? ' — dead-lettered' : ''}`,
          before: beforeCreate,
          after: push
            ? { state: 'SYNCED', externalOrderId: push.externalOrderId, externalOrderNumber: push.externalOrderNumber, linkPersistFailed: true, intent: pushIntentSummary(input) }
            : { state, attempts, dispatchedCallFloor },
          error: message,
        })
      }
    }
  }

  // --- Verify pass: prove a created-but-unverified link before anything else ---
  //
  // FIRST, and deliberately: a PENDING_VERIFY link is excluded from the create
  // and update passes, so until it resolves the order is doing nothing. It also
  // must never be re-pushed — the order already exists in the warehouse — so
  // the only thing retried here is a scoped READ.
  if (connector.verifyPushedOrder && port.verifiableLinks) {
    for (const link of await port.verifiableLinks(connectorId, batchSize)) {
      if (!link.externalOrderId) continue
      const verifyTs = now()
      const verifyExternalId: string = link.externalOrderId
      let verdict: 'ours' | 'foreign' | 'unknown' = 'unknown'
      // The unresolved-attempt disposition, shared by an unanswered ownership read and a verified-then-withdrawn cancel that failed: the link stays
      // PENDING_VERIFY (retried by the next sweep, never SYNCED), the attempt is counted, and past the bound an operator is told (DEAD_LETTER).
      const recordUnresolvedVerify = async (verifyError: string | null, cancelIntentArg?: 'order_cancel' | 'order_hold'): Promise<void> => {
        // A link already known to be a proven-ours WITHDRAWN link (its last error carries the cancel marker) stays one: an ownership read that
        // fails in between is one more unresolved attempt on the SAME budget, keeps the marker and the manual-cancel wording, and can never end
        // as "could not be verified". The marker is what every writer on this path preserves.
        const carriedIntent: 'order_cancel' | 'order_hold' | undefined = withdrawnCancelIntentOf(link.lastError) === null
          ? undefined
          : (withdrawnCancelIntentOf(link.lastError) === 'hold' ? 'order_hold' : 'order_cancel')
        const cancelIntent = cancelIntentArg ?? carriedIntent
        // 'unknown' → still PENDING_VERIFY on purpose: guessing either way
        // duplicates a real order or orphans one. But it is COUNTED, and the
        // attempt is stamped — otherwise the batch is re-selected from the same
        // permanently-unknown head every sweep and newer links never get a turn.
        //
        // A withdrawn-order CANCEL failure has its own budget: once ownership is proved, the attempts spent on earlier ownership reads are not
        // cancel failures, so the count restarts at the first one and continues only while the last error is still a cancel failure.
        const priorAttempts = cancelIntent && !carriedIntent ? 0 : link.verifyAttempts
        const attempts = priorAttempts + 1
        const exhausted = attempts >= MAX_ATTEMPTS
        const intentWord = cancelIntent === 'order_hold' ? 'hold' : 'cancel'
        const exhaustedMessage = cancelIntent
          ? `${WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX} (${intentWord}) WMS order ${verifyExternalId} is verified as ours, and IMS ${cancelIntent === 'order_hold' ? 'asked the warehouse to HOLD it because the customer\'s withdrawal is not yet established' : 'asked the warehouse to cancel it because the customer withdrew it'}, but the ${intentWord} could not be confirmed after ${attempts} attempts`
            + `${verifyError ? ` (${verifyError})` : ''} — the order may still be live in the warehouse: ${cancelIntent === 'order_hold' ? 'check it there and hold it if it must not ship' : 'cancel it there by hand'}. NOT re-pushed`
          : `WMS order ${verifyExternalId} could not be verified after ${attempts} attempts`
            + `${verifyError ? ` (${verifyError})` : ''} — quarantined for manual check, NOT re-pushed`
        const retryError = cancelIntent
          ? `${WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX} (${intentWord}) the customer withdrew this order but the warehouse ${intentWord} could not be confirmed${verifyError ? ` (${verifyError})` : ''} — IMS will retry`
          : (verifyError ?? `WMS order ${verifyExternalId} not yet verified as ours`)
        if (exhausted && breaker) {
          // Out of retries, but whether to quarantine is decided at the end of the pass (see `breaker`). Until then the link is
          // written exactly as an unresolved attempt is, so it stays PENDING_VERIFY and keeps being verified.
          exhaustedVerifies.push({ linkId: link.id, orderId: link.orderId, externalOrderId: verifyExternalId, attempts, message: exhaustedMessage, stamp: verifyTs, ...(cancelIntent ? { cancelIntent } : {}) })
          await port.updateLink(link.id, { attempts, lastAttemptAt: verifyTs, lastError: cancelIntent ? exhaustedMessage : retryError })
          if (cancelIntent) result.failed += 1; else result.verifyUnresolved += 1
        } else if (exhausted) {
          // Still no answer after the bound. An order nobody can resolve is an
          // operator's decision, not a reason to keep quietly retrying while its
          // WMS order sits outside every other pass. Escalated, never re-pushed.
          await port.updateLink(link.id, {
            state: 'DEAD_LETTER', attempts, lastError: exhaustedMessage, lastAttemptAt: verifyTs,
          })
          if (!cancelIntent) result.verifyQuarantined += 1
          result.deadLettered += 1
          await audit({
            action: cancelIntent ?? 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId,
            externalId: verifyExternalId,
            summary: exhaustedMessage,
            before: { state: 'PENDING_VERIFY', externalOrderId: verifyExternalId, attempts: link.verifyAttempts },
            after: { state: 'DEAD_LETTER', attempts },
            error: exhaustedMessage,
          })
        } else {
          await port.updateLink(link.id, { attempts, lastAttemptAt: verifyTs, lastError: retryError })
          if (cancelIntent) result.failed += 1; else result.verifyUnresolved += 1
        }
      }
      let verifyError: string | null = null
      try {
        verdict = await connector.verifyPushedOrder(link.externalOrderId, {
          orderNumber: link.orderNumber,
          externalReference: link.externalReference,
        })
      } catch (error) {
        // No evidence is not counter-evidence: stay PENDING_VERIFY and retry.
        verifyError = scrubWmsError(error, 'WMS push verification failed')
        console.error('[wms-order-push] verification failed', link.orderId, verifyError)
      }
      // o3d-rbyg round 2: the withdrawal evidence is gathered BEFORE the promotion is decided,
      // because one of these reads can WITHDRAW the verdict rather than merely qualify it (see the
      // tombstone read below). Hoisted so the decision block below can still see what was found.
      let heldNow = false
      let heldApproved = false
      let tombstoned = false
      if (verdict === 'ours') {
        // o3d-6x66: the id is now proved ours — which is precisely the moment a
        // raced-withdrawal create was left waiting for. Do NOT just promote and
        // clear lastError: the hold and cancel passes select by LIFECYCLE
        // status (ON_HOLD / CANCELLED), and the withdrawal markers are
        // committed BEFORE those transitions, so a transition that failed
        // leaves a verified, active WMS order that neither pass picks up —
        // with the explicit warning erased. Re-read the markers first.
        const held = await port.readWithdrawalState?.(link.orderId)
        heldNow = Boolean(held && (held.withdrawalHoldAt || held.withdrawalApprovedAt))
        heldApproved = Boolean(held?.withdrawalApprovedAt)

        // o3d-rbyg: promotion to SYNCED is a fulfilment decision — a SYNCED link is what the
        // dispatch passes act on — and until now it consulted only the IMS markers. An order
        // withdrawn on the storefront while its ownership was being proved carries no marker if
        // its webhook was missed, so it was promoted and shipped. Ask the storefront too.
        //
        // Same asymmetry as the post-create recheck: an unreadable storefront (null) must not
        // cancel a warehouse order we have just proved is ours, so it falls back to the markers.
        if (!heldNow) {
          let liveWithdrawal: { withdrawn: boolean; approved: boolean } | null = null
          try {
            liveWithdrawal = (await port.readLiveWithdrawal?.(link.orderId)) ?? null
          } catch (e) {
            console.error(`[wms-order-push] verify-pass live withdrawal read failed for ${link.orderId}: ${scrubWmsError(e, 'read failed')}`)
          }
          if (liveWithdrawal?.withdrawn) {
            heldNow = true
            heldApproved = liveWithdrawal.approved
          }
        }

        // o3d-rbyg: and the DURABLE half. The live read above is the half that an outage takes
        // away — exactly when a fence is most needed — and the tombstone is what the screen and the
        // live read WRITE so the order stays fenced without it. Consulting only the two readable
        // signals meant an order with a standing tombstone was promoted to SYNCED the moment
        // WooCommerce was unreachable, and SYNCED is what the dispatch passes act on.
        //
        // It is checked even when the live read came back CLEAN, for the same reason
        // verifyWithdrawalFenceForPush refuses a standing row without asking anyone: a tombstone is
        // retired only after the storefront has reported the request rejected across a whole
        // quiescence window, re-verified by the by-ID sweep. One ad-hoc read is not that evidence.
        //
        // HOLD, never cancel. A tombstone says "this order needs checking", never WHAT to do — the
        // rule the withdrawal module states in as many words — so the reversible action is the only
        // one it can authorise. If the customer's request was in fact approved, the markers, the
        // live read or the ordinary cancel pass supply that verdict and the cancel follows.
        if (!heldNow) {
          try {
            tombstoned = Boolean((await port.readWithdrawalTombstone?.(link.orderId))?.standing)
          } catch (e) {
            // o3d-rbyg round 2, Codex finding 4: an UNREAD tombstone is not an absent one, and the
            // decision it feeds is a promotion to SYNCED — which is precisely the state the dispatch
            // sweep fulfils from. Swallowing the failure and promoting anyway meant one bad local
            // read moved the link into the dispatch set with its durable fence never consulted.
            //
            // So the VERDICT is withdrawn, not the fence: the link stays PENDING_VERIFY and is
            // retried on the next sweep by the ordinary unresolved ladder below — attempts stamped
            // so it rotates, and escalated to the exception inbox at the bound rather than retrying
            // in silence for ever. Nothing is cancelled and nothing is re-pushed, so holding here
            // costs a sweep interval and risks nothing; promoting costs a customer's withdrawn
            // order being shipped.
            //
            // Deliberately NOT the same trade as the live storefront read above. That one falls back
            // to the markers because it is a REMOTE dependency whose outage says nothing about this
            // order and would otherwise strand every verified link shop-wide. This is a local read
            // of our own database, its failure is ours, and the safe side of it is standing still.
            const message = scrubWmsError(e, 'read failed')
            console.error(`[wms-order-push] verify-pass withdrawal tombstone read failed for ${link.orderId}: ${message}`)
            verdict = 'unknown'
            verifyError = `WMS order ${link.externalOrderId} is ours, but the durable withdrawal tombstone could not be read (${message})`
              + ' — the link was NOT promoted to SYNCED, because a SYNCED link is what the dispatch sweep fulfils'
          }
          if (tombstoned) {
            heldNow = true
            heldApproved = false
          }
        }
      }

      verifyPass.attempted += 1
      if (verdict === 'unknown') {
        verifyPass.failed += 1
        verifyPass.lastError = verifyError
      }
      if (verdict === 'ours') {
        if (heldNow) {
          const approved = heldApproved
          let pulled = false
          // o3d-2k5r r6: hoisted out of the try because the DISPOSITION below turns on which of
          // the two answers `pulled` was made of — a confirmed cancellation, or a bare NOT_FOUND.
          let cancelConfirmed = false
          // The cancel's own answer, and what it threw: a THROWN cancel (transport, timeout, 5xx, a refused write) is an unknown outcome and is
          // retried; an ANSWER that is not a cancellation (past NEW, merged, identity) is final and is not.
          let cancelAnswer: Awaited<ReturnType<NonNullable<PushConnector['cancelOrder']>>> | null = null
          let cancelThrew = false
          let cancelThrown: unknown = null
          try {
            const verifiedPullBack = await wmsProducerSeam(connectorId, {
              operation: approved ? 'order.cancel' : 'order.hold',
              subjectType: 'SalesOrder',
              subjectId: link.orderId,
              payload: { externalOrderId: link.externalOrderId, reason: 'verified-then-withdrawn' },
              context: producerContext,
            })
            if (!verifiedPullBack.proceed) {
              // Shadowed: nothing is cancelled and the link is left exactly as it is (still PENDING_VERIFY, never converted to a
              // shadow state), so the next sweep proves and decides again once the warehouse may be written.
              shadowedCount += 1
              // The verify queue is bounded and rotates on lastAttemptAt (least recently attempted first). A link left byte-for-byte as it was
              // would stay at the head for ever, re-read every sweep, and crowd out the links whose verification is a read that should go on.
              // Only the rotation column moves; the state, the attempt count and the error are untouched.
              await port.updateLinkIfState(link.id, 'PENDING_VERIFY', { lastAttemptAt: now() }).catch(() => false)
              continue
            }
            const cancel = await connector.cancelOrder?.(link.externalOrderId, { orderNumber: link.externalOrderNumber ?? link.orderNumber ?? null }, verifiedPullBack.clearance)
            cancelAnswer = cancel ?? null
            // NOT_FOUND is NOT a cancellation here: ownership was proved moments ago, so a miss now is most likely the order merged away (the
            // absorbed order 404s) and the survivor still holds its goods. It is routed through handleNotFound below, like the cancel pass.
            pulled = Boolean(cancel && (cancel.cancelled || cancel.status === 'ALREADY_CANCELLED'))
            cancelConfirmed = cancel?.cancelled === true
          } catch (e) {
            cancelThrew = true
            cancelThrown = e
            console.error(`[wms-order-push] verified-then-withdrawn cancel failed for ${link.orderId}: ${scrubWmsError(e, 'cancel failed')}`)
          }
          // Which evidence fenced it, so the timeline shows whether a human still has to establish
          // what the customer actually asked for.
          const evidence = tombstoned
            ? ' (on a standing withdrawal tombstone — held, not cancelled, until the request itself is established)'
            : ''
          // o3d-2k5r r6: the same distinction the hold pass now draws. `pulled` spans a CONFIRMED
          // cancellation and a bare NOT_FOUND, and only the first is evidence. A HELD link's
          // `cancelledAt` is what the release pass reads before it re-opens a create, so stamping
          // it for a lookup miss would hand the release the very evidence it must not have. The
          // CANCELLED branch is terminal — nothing re-creates from it — so it keeps its stamp.
          if (!pulled) {
            const intent: 'HOLD' | 'CANCEL' = approved ? 'CANCEL' : 'HOLD'
            const auditAction = approved ? 'order_cancel' as const : 'order_hold' as const
            if (!cancelThrew) {
              // A DEFINITIVE refusal (the order is past NEW, merged, or cannot be proved to be this order, or the connector cannot cancel at all) is a
              // final answer: retrying it changes nothing and dead-lettering would pull a possibly despatched order out of the dispatch, merge and
              // cancel passes. The link is promoted to SYNCED (so those passes still see it) and the refusal is raised as the same operator notice
              // the cancel and hold passes raise, saying why.
              const refusalTs = now()
              // attempts restarts: the verify attempts already spent are not hold/cancel or merge-check attempts.
              await port.updateLink(link.id, { state: 'SYNCED', lastError: null, attempts: 0, ...courierDueOnPromotion(link) })
              const refusedStatus = cancelAnswer?.status ?? 'UNSUPPORTED'
              if (refusedStatus === 'IDENTITY_MISMATCH' || refusedStatus === 'IDENTITY_UNVERIFIABLE') {
                await raiseIdentityNotice(link, intent, refusedStatus, cancelAnswer?.mergedSurvivorNumber, refusalTs)
              } else if (refusedStatus === 'MERGED_SURVIVOR') {
                await handleMergedSurvivorFound(link, intent, cancelAnswer?.mergedSurvivorNumber, refusalTs)
              } else if (refusedStatus === 'NOT_FOUND') {
                // Never recorded as cancelled/held: a merge is looked for (and re-pointed), otherwise an operator is told. The link was
                // promoted just above, so the compare-and-set reads it as SYNCED.
                await handleNotFound({ ...link, state: 'SYNCED', attempts: 0 }, intent,
                  `${approved ? 'Cancelled' : 'Held'} in IMS (the customer withdrew it), but WMS order ${verifyExternalId} was not found (it may have been merged into another order or removed)${evidence}. `
                  + `IMS has NOT recorded it as ${approved ? 'cancelled' : 'held'} in the WMS — find the order in the WMS and make sure it does not ship.`,
                  `IMS ${approved ? 'cancel' : 'hold'} of a withdrawn order could not be confirmed: the WMS order was not found — left for an operator`, refusalTs, { inconclusiveIsFinal: true })
              } else {
                await raiseWmsRefusalNotice(link, intent,
                  `${approved ? 'Cancelled' : 'Held'} in IMS (the customer withdrew it), but the WMS refused to ${approved ? 'cancel' : 'hold'} order ${verifyExternalId} (${refusedStatus}): it is probably already picked or despatched${evidence}. `
                  + `Raise a ${approved ? 'cancellation' : 'hold'} query in the WMS. The link stays live; a despatch that follows is raised for a person, never applied to the withdrawn order.`,
                  {
                    wmsStatus: refusedStatus,
                    summary: `IMS ${approved ? 'cancel' : 'hold'} of a withdrawn order was refused by the WMS (${refusedStatus}) — link kept live, operator notified`,
                    query: noticeText(link, intent, false),
                  }, refusalTs)
              }
              continue
            }
            // A cancel that THREW is an unknown outcome, not a SYNCED link with a note: nothing would ever retry it. The link stays PENDING_VERIFY
            // (a hold already refused at the producer seam before this point; here the write layer or the connector failed), the next sweep
            // re-proves the order (a read) and cancels again, and the failure counts toward the systemic-failure breaker so a write-only outage
            // suppresses the quarantine instead of dead-lettering every withdrawn link. Past the bound it is an operator's.
            const failure = scrubWmsError(cancelThrown, 'cancel failed')
            verifyPass.failed += 1
            verifyPass.lastError = failure
            await recordUnresolvedVerify(`${failure}${evidence}`, auditAction)
            await audit({
              action: auditAction, outcome: 'FAILED',
              entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
              summary: `Ownership verified for an order the customer had withdrawn, but the WMS ${approved ? 'cancel' : 'hold'} could not be confirmed — left pending to retry; the order may still be live in the warehouse${evidence}`,
              error: 'verified-then-withdrawn, remote cancel failed',
            })
            continue
          }
          await port.updateLink(link.id, approved
            ? { state: 'CANCELLED', cancelledAt: new Date(), lastError: null, reconcileCheckedAt: null, sentLineSkus: null }
            : { state: 'HELD', cancelledAt: cancelConfirmed ? new Date() : null, lastError: null, reconcileCheckedAt: null, sentLineSkus: null })
          if (approved) result.cancelled += 1; else result.held += 1
          await audit({
            action: approved ? 'order_cancel' : 'order_hold', outcome: 'SUCCEEDED',
            entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
            summary: `Ownership verified for an order the customer had withdrawn in the meantime; ${approved ? 'cancelled' : 'held'} at the WMS${evidence}`,
          })
          continue
        }
        // The courier task is DUE from the moment the link is SYNCED: the marker is written in the SAME write as the promotion, so a failed insert below
        // is retried by the courier pass of a later sweep (the same rule as create).
        await port.updateLink(link.id, { state: 'SYNCED', lastError: null, ...courierDueOnPromotion(link) })
        result.verified += 1
        // The courier-pending task was held back until the id was proven.
        if (link.courierPending) {
          await raiseCourierTask({
            orderId: link.orderId, externalOrderId: link.externalOrderId, warehouseRef: link.externalOrderId,
            orderRef: link.orderNumber ?? link.orderId, orderNumber: link.orderNumber ?? null, service: (link.courierTaskService ?? link.shippingService ?? '—') === '—' ? null : (link.courierTaskService ?? link.shippingService), episode: dueEpisode(link),
          })
        }
        await audit({
          action: 'order_create', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId,
          externalId: link.externalOrderId,
          summary: `WMS order ${link.externalOrderId} verified as ours (${link.orderNumber ?? link.orderId}) — link promoted to SYNCED`,
          before: { state: 'PENDING_VERIFY', externalOrderId: link.externalOrderId },
          after: { state: 'SYNCED', externalOrderId: link.externalOrderId },
        })
      } else if (verdict === 'foreign') {
        // Quarantine, and do NOT re-push. Two facts are both true: this id is
        // not ours, and our create DID happen — so somewhere there is a real
        // order we can no longer address. Creating a second one would ship the
        // customer two parcels; that call belongs to an operator.
        const message = `WMS order ${link.externalOrderId} belongs to another tenant — link quarantined, NOT re-pushed`
        await port.updateLink(link.id, { state: 'DEAD_LETTER', lastError: message })
        result.verifyQuarantined += 1
        result.deadLettered += 1
        await audit({
          action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId,
          externalId: link.externalOrderId,
          summary: message,
          before: { state: 'PENDING_VERIFY', externalOrderId: link.externalOrderId },
          after: { state: 'DEAD_LETTER' },
          error: message,
        })
      } else {
        await recordUnresolvedVerify(verifyError)
      }
    }
  }

  // --- Update pass: amend already-pushed orders changed since the last push ---
  if (connector.updateOrder && externalWarehouseByWarehouse.size > 0) {
    // Once the destination is live, a change made before the live-from instant is shadowed by the seam on every tick without changing the
    // link, so it would sit at the head of this oldest-first bounded batch for ever. The query leaves it out (the same floor as the create
    // query). No floor (not enforced, or not live): the legacy call.
    // An amendment that NEWLY fell back to the default courier raises the same operator task a create fallback does. If raising it
    // fails, the link is kept retryable: it is not marked pushed and does not record the new form, so the order stays due and the
    // next pass finds the fallback again and raises it again (the task is deduplicated). Once raised, the form is recorded, so the
    // next pass knows the order is already on the default courier.
    /**
     * The episode of a fallback this amendment applied. When the amendment first recorded the task of an UNRECORDED earlier fallback for the SAME
     * service (its insert had failed, so the form was never recorded and this amendment falls back again), it is the same fallback seen again: it
     * keeps that earlier episode, so the pair stays one task. Otherwise it is this amendment's own time.
     */
    const courierEpisodeOf = (link: WmsPushUpdateLink, earlierRecorded: boolean, service: string | null | undefined, ts: Date): Date =>
      earlierRecorded && link.courierTaskService === (service ?? '—') && dueEpisode(link) ? dueEpisode(link) as Date : ts
    const settleAmendedCourier = async (
      link: WmsPushUpdateLink,
      applied: { courierForm?: 'NAME' | 'LEGACY' | 'PLACEHOLDER'; courierFormName?: string | null; courierFallback?: boolean },
      markerSetHere = false,
      earlierRecorded = false,
      amendedService?: string | null,
      episode?: Date,
    ) => {
      const service = amendedService !== undefined ? amendedService : link.order.shippingService
      const raised = applied.courierFallback
        ? await raiseCourierTask({
          orderId: link.order.id, externalOrderId: link.externalOrderId!, warehouseRef: link.externalOrderId!,
          orderRef: link.order.orderNumber ?? link.order.id, orderNumber: link.order.orderNumber ?? null, service, episode,
        })
        : true
      // The amendment was ACCEPTED: its form is recorded and the link advanced whether or not the task could be recorded (the due-marker, with its
      // stable episode, was persisted before the call and is written again here when it was not). A failed task is recorded by the courier pass
      // of a later sweep; the amendment is NEVER repeated for it (a second warehouse write, and a second episode).
      const retryable = !raised
      return {
        retryable,
        linkFields: {
          ...(applied.courierForm ? { courierForm: applied.courierForm, courierFormName: applied.courierFormName ?? null } : {}),
          // Courier fallback: flag it, and keep the task DUE (for this service) until it is recorded, so it is retried even if the order is never amended again.
          ...(applied.courierFallback ? { courierPending: true, ...(raised || (link.courierTaskService != null && !earlierRecorded && link.courierTaskService !== (service ?? '—')) ? {} : { courierTaskService: service ?? '—', courierTaskEpisode: episode ?? null }) } : {}),
          // The amendment did not apply the fallback: the marker this attempt persisted before the call is cleared in the normal write.
          ...(!applied.courierFallback && markerSetHere ? { courierTaskService: null, courierTaskEpisode: null } : {}),
        } as LinkWrite,
      }
    }
    // VERIFY THE UNAPPLIED AMENDMENTS (o3d-zvec.10). A serious refused amendment is closed ONLY when the warehouse's own lines (one read-only fetch,
    // never a write) equal the lines IMS wanted: a person raising the query (the task Done) proves nothing about what the warehouse will pick. An order
    // that ended is closed by the watchdog; a later successful amendment closes it above. A read that fails or finds no lines leaves the row open.
    if (port.openAmendmentRefusals && port.resolveRefusedActions && connector.fetchOrderItemRefs) {
      try {
        for (const open of await port.openAmendmentRefusals(connectorId, AMENDMENT_VERIFY_BATCH)) {
          const held = await connector.fetchOrderItemRefs(open.externalOrderId).catch(() => null)
          if (!held || held.length === 0) continue
          if (classifyAmendmentLineChange(open.lines, held.map((item) => ({ sku: item.sku, quantity: Number(item.quantity) }))) === 'UNCHANGED') await port.resolveRefusedActions(open.orderId, 'WMS_ORDER_AMEND', VERIFIABLE_AMEND_GATES)
        }
      } catch (error) {
        console.error('[wms-order-push] could not verify the unapplied amendments', error)
      }
    }
    for (const link of await port.updatableLinks(connectorId, batchSize, createFloor || undefined, now())) {
      let externalWarehouseId = link.order.shipFromWarehouseId ? externalWarehouseByWarehouse.get(link.order.shipFromWarehouseId) : undefined
      // The IMS warehouse whose mapping resolved externalWarehouseId, i.e. the warehouse the amendment is really sent to; its rename rows are the ones that hold it (o3d-k6x6m).
      let sentToWarehouseId: string | null | undefined = link.order.shipFromWarehouseId
      // MIXED-WAREHOUSE SCOPE. Only a link pushed as a PART (scopeMode MIXED) is amended in the warehouse it was pushed for and as a part; every other link
      // (single-warehouse, FULL or unscoped) amends exactly as it always has, ship-from changes included. A MIXED link keeps its scoped behaviour even if the
      // flag has since been turned off.
      const linkIsMixed = link.scopeMode === 'MIXED'
      let scope: MixedScope | undefined
      const scopeReadAt = now()
      if (port.loadMixedScope && link.externalOrderId) {
        const scopeWarehouseId = linkIsMixed ? (link.pushWarehouseId ?? link.order.shipFromWarehouseId) : link.order.shipFromWarehouseId
        try {
          scope = await loadScope(link.order.id, scopeWarehouseId, linkIsMixed)
        } catch (scopeError) {
          console.error(`[wms-order-push] could not read the mixed-warehouse scope of ${link.order.id}: ${scrubWmsError(scopeError, 'read failed')}`)
          // Only a link already pushed as a part fails closed (the whole order must never be sent to it); any other link amends as development does.
          result.failed += 1
          if (linkIsMixed) continue
          scope = undefined
        }
        if (scope && linkIsMixed && link.pushWarehouseId) {
          const pushExternal = externalWarehouseByWarehouse.get(link.pushWarehouseId)
          // An unmapped push warehouse falls back to the ship-from mapping: the order then goes to THAT warehouse, so that is the one it is held against.
          if (pushExternal) { externalWarehouseId = pushExternal; sentToWarehouseId = link.pushWarehouseId }
        }
      }
      if (!externalWarehouseId || !link.externalOrderId) continue

      const ts = now()
      let update: Awaited<ReturnType<NonNullable<PushConnector['updateOrder']>>> | null = null
      let lineToken: string | undefined
      // The order the amendment payload was built from (set once it is built): a partially applied amendment records the lines it had added from it.
      let amendedOrder: typeof link.order | undefined
      // The order built, so a standing unbuildable row is closed once the connector has answered (NOT before: a connector refusal that raises it again must keep its age).
      let amendmentBuilt = false
      let courierMarkerSetHere = false
      let earlierCourierTaskRecorded = false
      // The stable episode of any courier fallback this amendment applies: persisted with the marker BEFORE the warehouse call.
      let amendEpisode = ts
      // The service the amendment is built from: the RELOADED order's (set below), used for the marker, the task and the cleanup.
      let amendService: string | null = link.order.shippingService
      try {
        // An erased order is not amended: the pass settles it locally (no remote call, no retry loop) instead of
        // building a payload from placeholders. Propagating an erasure to the warehouse is separate work.
        if (link.order.erasedAt) {
          await port.updateLink(link.id, { lastAttemptAt: ts, pushedAt: ts, lastError: ERASED_ORDER_PUSH_REASON })
          continue
        }
        // MIXED-WAREHOUSE SCOPE DECISIONS (feature on only). The link is due either because the order changed since the push or because an allocation /
        // shipment writer marked the scope dirty; the second is settled here by comparing the part IMS would send now with the part recorded.
        let scopeChanged = false
        // A header-only amendment: the line set is gated (the current scope cannot be sent), the rest of the order still goes.
        let headerOnly = false
        if (scope) {
          // A shipped order is examined for its scope only (an EMPTY scope must still be raised while the warehouse order is New); its own later changes (the
          // shipping itself bumps updatedAt) are not amendments.
          const orderShipped = ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(String(link.order.status ?? ''))
          const dueByOrderChange = !orderShipped && (!link.scopeDirtyAt || (!!link.order.updatedAt && !!link.pushedAt && link.order.updatedAt > link.pushedAt))
          if (scope.mode === 'HOLD' || scope.mode === 'REFUSED' || scope.mode === 'EMPTY') {
            // The scope gates the LINE SET only. HOLD (Q1, a unit is unallocated), REFUSED (a split kit, Q4) and EMPTY (nothing allocated to this warehouse) are
            // recorded and shown on Exceptions, and the order's ordinary changes (address, service, notes) still reach the warehouse below, built on the
            // lines the warehouse already holds. EMPTY raises the standing HIGH row for a person; IMS never cancels the warehouse order for it.
            await port.recordRefusedAction?.({
              entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
              entityId: link.order.id,
              action: 'WMS_ORDER_AMEND',
              gate: 'WMS_SCOPE_UNSENDABLE',
              permanence: 'RETRYABLE',
              severity: scope.mode === 'HOLD' ? 'MEDIUM' : 'HIGH',
              intent: { orderNumber: link.order.orderNumber ?? null, scope: scope.mode } as unknown as Prisma.InputJsonValue,
              detail: `IMS could not work out what to send the warehouse for this mixed-warehouse order, so its lines were not changed there: ${scope.reason}.`
                + (scope.mode === 'EMPTY' ? ' IMS does not cancel the warehouse order for this: cancel it in the warehouse by hand if it must not ship (or move the units back and it is amended again).' : ''),
              now: ts,
            }).catch((e) => console.error('[wms-order-push] could not record an unsendable scope', e))
            await port.recordMixedScope?.(link.order.id, scope, scopeReadAt)
            // Settled for this sweep: the link is stamped so it is not re-selected at the head of every amend batch (the dirty mark was cleared above).
            if (scope.mode === 'EMPTY' || !dueByOrderChange) {
              if (dueByOrderChange) await port.updateLink(link.id, { lastAttemptAt: ts, pushedAt: ts })
              continue
            }
            if (linkIsMixed) {
              const recorded = await port.loadRecordedMixedScope?.(link.order.id)
              // No recorded part to rebuild from: nothing safe to send (the whole order would put the other warehouse's goods on the warehouse order).
              if (!recorded) {
                await port.updateLink(link.id, { lastAttemptAt: ts, pushedAt: ts })
                continue
              }
              scope = recorded
            } else {
              scope = undefined
            }
            headerOnly = true
          } else {
            scopeChanged = scope.mode === 'MIXED'
              ? link.scopeMode !== 'MIXED' || link.scopeHash !== scope.hash
              : link.scopeMode === 'MIXED'
            if (!dueByOrderChange && !scopeChanged) {
              // Dirty, but the part sent is the part IMS would send now: nothing to amend.
              await port.recordMixedScope?.(link.order.id, scope, scopeReadAt)
              await port.resolveRefusedActions?.(link.order.id, 'WMS_ORDER_AMEND', 'WMS_SCOPE_UNSENDABLE').catch(() => {})
              continue
            }
            await port.resolveRefusedActions?.(link.order.id, 'WMS_ORDER_AMEND', 'WMS_SCOPE_UNSENDABLE').catch(() => {})
          }
        }
        // The amendment asks before anything is built: a shadow touches no link (not even its error note), because the order
        // is amended from the same unchanged link on the sweep that may write.
        //
        // The obligation time is the time of THE CHANGE, not the order's paid time: the paid-time cut-off decides who may CREATE an
        // order (order.create), whereas an amendment of an order the bridge already created belongs to IMS from the live phase on
        // (ownership map: IMS amends orders in P2, including ones the bridge created). A link is due only because the order's
        // updatedAt is newer than its last push, so updatedAt is the time of the change awaiting propagation; a change made before the
        // live-from instant was the bridge's to propagate and stays a shadow. A port that cannot supply it leaves the time absent,
        // which the map's `required` rule shadows: the safe side.
        const amendSeam = await wmsProducerSeam(connectorId, {
          operation: 'order.amend',
          subjectType: 'SalesOrder',
          subjectId: link.order.id,
          payload: () => buildPushInput(link.order, externalWarehouseId, scope),
          summary: { orderNumber: link.order.orderNumber ?? null },
          obligationAt: link.order.updatedAt ?? undefined,
          context: producerContext,
        })
        if (!amendSeam.proceed) {
          shadowedCount += 1
          continue
        }
        // The same boundary read as the create: current fields under the order lock, an erased order settled locally, an order
        // that cannot be read left due (no pushedAt) so the next pass tries again.
        let amendOrder = link.order
        if (port.reloadOrderForPush) {
          const current = await port.reloadOrderForPush(link.order.id, sentToWarehouseId ?? null, connectorId, true).catch(() => undefined)
          if (current === undefined || current === null) {
            await port.updateLink(link.id, { lastAttemptAt: ts, lastError: 'Not sent by IMS: the order could not be re-read before the amendment.' })
            continue
          }
          if (current.erasedAt) {
            await port.updateLink(link.id, { lastAttemptAt: ts, pushedAt: ts, lastError: ERASED_ORDER_PUSH_REASON })
            continue
          }
          amendOrder = { ...link.order, ...current } as typeof link.order
        }
        amendService = amendOrder.shippingService
        amendedOrder = amendOrder
        let input: WmsOrderPushInput
        let lineGateError: unknown = null
        try {
          try {
            input = applyLinkCourierForm(buildPushInput(amendOrder, externalWarehouseId, scope), link)
          } catch (lineSetError) {
            // Only the LINE SET is gated when everything has shipped or the shipped units cannot be counted: a header change (address, service, notes) still reaches
            // the warehouse on the lines it already holds (the link's record). The standing row stays (it is raised again after the amendment is applied).
            if (!(lineSetError instanceof AllShippedError || lineSetError instanceof PreShippedUnreadableError) || (scope && scope.mode !== 'FULL')) throw lineSetError
            const held = { ...applyLinkCourierForm(buildPushInput(amendOrder, externalWarehouseId, undefined, { recordedLines: true }), link), headerOnly: true }
            await recordUnbuildableAmendment(link, amendOrder, lineSetError)
            lineGateError = lineSetError
            headerOnly = true
            input = held
          }
        } catch (buildError) {
          // THE CHANGE CANNOT EVEN BE BUILT (a store-credit review, a removed street, a line with no SKU): nothing is sent and the link stays due, so it
          // is retried every sweep. That used to leave only a lastError on a SYNCED link, which no one looks at while the warehouse works from stale
          // data. It is now a standing refused-action row on Sync > Exceptions (one row however often it repeats; it ages into an alert, and closes
          // when a later amendment is applied). Best effort: a failure to record never hides the build error, which still fails this link as before.
          await recordUnbuildableAmendment(link, amendOrder, buildError)
          throw buildError
        }
        // A kit line is amended with its components (the warehouse refuses a kit SKU on an existing order): a recipe that cannot be read refuses the
        // amendment here, before any write, like any other unbuildable amendment. Keyed on what the connector WILL do with the lines (`input.headerOnly`), not on
        // the local flag: the scope HOLD/REFUSED path sets the local flag yet still sends the real line set to be reconciled.
        if (!lineGateError && input.headerOnly !== true) {
          try {
            input = await attachKitRecipesForAmendment(amendOrder, input, connectorId)
          } catch (kitError) {
            await recordUnbuildableAmendment(link, amendOrder, kitError)
            throw kitError
          }
        }
        // It builds. Its standing unbuildable row is closed only AFTER the connector answers, and not when the connector refuses the same way (operator-visible):
        // closing it here and raising it again would restart its age every sweep, so it would never escalate.
        amendmentBuilt = !lineGateError
        input = await resolveConnectorPushInput(connector, input)
        // The header the warehouse order already took (an earlier pass applied it and held the items back) is not posted again when the header built NOW is identical (the connector compares
        // digests of the built header: scope totals, courier settings, address and notes all count); anything different posts it again, once. Decided from what the connector will do
        // (`input.headerOnly`), not the local flag: the scope HOLD/REFUSED path sets the local flag but still sends the real line set.
        if (input.headerOnly !== true && !lineGateError && link.headerAppliedDigest) input = { ...input, skipHeaderIfDigest: link.headerAppliedDigest }
        // FAIL CLOSED: the recorded line ids are marked untrustworthy BEFORE anything is sent. They are trusted again only when a verified
        // fresh snapshot is stored below (replaceOrderItems clears the mark) or the amendment provably changed nothing. A crash, a partial
        // amendment or a failed cleanup therefore always leaves them untrusted. If the mark cannot be written, nothing is sent.
        // AN OLDER WAREHOUSE QUERY IS RECORDED BEFORE THE ORDER IS CHANGED AGAIN: a courier task still due for this link (an earlier insert failed) is
        // recorded first, so a pending marker is never overwritten by this amendment's. If it still cannot be recorded the amendment is SKIPPED this sweep
        // (nothing sent, nothing written; the failure is already counted in operatorTaskErrors) and the next sweep retries.
        if (link.courierTaskService != null) {
          const recorded = await raiseCourierTask({
            orderId: link.order.id, externalOrderId: link.externalOrderId, warehouseRef: link.externalOrderId,
            orderRef: link.order.orderNumber ?? link.order.id, orderNumber: link.order.orderNumber ?? null, service: link.courierTaskService === '—' ? null : link.courierTaskService, episode: dueEpisode(link),
          })
          if (!recorded) continue
          earlierCourierTaskRecorded = true
        }
        amendEpisode = courierEpisodeOf(link, earlierCourierTaskRecorded, amendService, ts)
        const acquired = await port.setLineIdsUnsafe?.(link.id, true)
        // Another sweep holds this link's amendment lease: the link stays due and is neither amended, stamped nor noticed here.
        if (acquired === null) continue
        lineToken = acquired?.token
        const markWasAlreadySet = acquired?.wasUnsafe === true
        // THE COURIER TASK IS DUE BEFORE THE CALL: the marker (the service being applied) is persisted first, so a fallback the amendment applies can never
        // be lost to a failed task insert followed by a failed link write. It is cleared once the task is recorded, or in the normal write when no fallback
        // was applied. If it cannot be written nothing is sent. (An existing marker is left as it is.)
        if ((link.courierTaskService == null || earlierCourierTaskRecorded) && port.setCourierTaskDue) courierMarkerSetHere = await port.setCourierTaskDue(link.order.id, amendService ?? '—', amendEpisode)
        update = await connector.updateOrder(link.externalOrderId, input, amendSeam.clearance)
        // The connector answered (it did not refuse the same way): the unbuildable row, if any, is no longer true. Whatever the outcome, its own row or gate takes over.
        // (A header-only answer that held the ITEMS back raises its own row again below, so the standing row is left alone here.)
        if (amendmentBuilt && !update.itemsNotApplied) await closeUnbuildableAmendment(link.order.id)
        // A RESULT THAT PROVES NO COURIER POST HAPPENED clears the marker this attempt set: `updated: false` is the connector's answer that nothing was amended
        // (Mintsoft: NOT_FOUND, NOT_NEW, MERGED_SURVIVOR, ORDER_NUMBER_MISMATCH, ORDER_UNVERIFIABLE all return before any write). Only an applied or partially
        // applied (WmsOrderUpdatePartialError) or ambiguous (any other throw) outcome keeps it.
        if (!update.updated && courierMarkerSetHere) {
          await port.clearCourierTaskDue?.(link.order.id, amendService ?? '—').catch((e) => console.error('[wms-order-push] could not clear the courier task marker', e))
          courierMarkerSetHere = false
        }
        // Nothing was written by THIS attempt. The mark is cleared only if this acquisition set it; a mark that was already set (an earlier
        // amendment was interrupted after changing lines but before its snapshot) stays until a verified replacement or a deletion of the ids.
        if (!update.updated && lineToken) {
          if (markWasAlreadySet) await port.releaseAmendLease?.(link.id, lineToken, acquired?.previousToken).catch(() => {})
          else await port.setLineIdsUnsafe?.(link.id, false, lineToken).catch(() => {})
        }
        // NOT flagged merged, but the warehouse order no longer carries the number IMS pushed: nothing was written and the link is NOT moved
        // to MERGED (it proves nothing about a merge). A durable notice is set ONCE (only while none is set, so it does not repeat every sweep);
        // the amendment stays due, so once the number matches again or the flag appears the normal paths take over.
        if (update.status === 'ORDER_NUMBER_MISMATCH' || update.status === 'ORDER_UNVERIFIABLE') {
          if (!link.amendNoticeAt) {
            // Compare-and-set on the link still being SYNCED (a concurrent cancel / re-point must not be overwritten).
            await port.updateLinkIfState(link.id, 'SYNCED', {
              amendNoticeAt: ts, lastAttemptAt: ts,
              lastError: update.status === 'ORDER_UNVERIFIABLE'
                ? 'The warehouse order could not be verified as this order (its number or id could not be read); this order\'s change was NOT sent. Check the order in the warehouse and apply the change there by hand.'
                : `The warehouse order number no longer matches IMS (now ${scrubWmsError(update.observedOrderNumber ?? '?', 'unknown')}); this order's change was NOT sent. Check whether the warehouse order was merged or renamed and apply the change there by hand.`,
            })
            await audit({
              action: 'order_update', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.order.id, externalId: link.externalOrderId,
              summary: `Order ${link.order.orderNumber ?? link.order.id} amendment NOT propagated — the WMS order number no longer matches IMS; left for an operator`,
              before: { state: 'SYNCED', externalOrderId: link.externalOrderId }, after: { propagated: false, wmsStatus: update.status }, error: 'Amendment refused: WMS order number mismatch',
            })
          }
          continue
        }
        // The warehouse order is a MERGED order (the absorbing order keeps the survivor's id, so this link can still name it as a plain
        // order): nothing was written. The link is re-pointed as MERGED so no later pass amends it, and the change is left for a person.
        if (update.status === 'MERGED_SURVIVOR') {
          const moved = port.updateLinkIfLinked
            ? await port.updateLinkIfLinked(link.id, { state: 'SYNCED', externalOrderId: link.externalOrderId }, { state: 'MERGED', doublePostageCheckedAt: null, amendNoticeAt: ts, ...(update.mergedSurvivorNumber ? { externalOrderNumber: update.mergedSurvivorNumber } : {}), ...RESET_DISPATCH_FAILURES, lastAttemptAt: ts, lastError: 'This order\'s change was NOT sent to the WMS: the WMS order is a MERGED order that also holds other orders\' goods, so IMS did not amend it. Apply the change in the WMS by hand.' })
            : (await port.updateLink(link.id, { state: 'MERGED', doublePostageCheckedAt: null, amendNoticeAt: ts, ...RESET_DISPATCH_FAILURES, lastAttemptAt: ts, lastError: 'This order\'s change was NOT sent to the WMS: the WMS order is a MERGED order that also holds other orders\' goods, so IMS did not amend it. Apply the change in the WMS by hand.' }), true)
          // o3d-zvec.14: the link was just marked MERGED, as in the other merge paths: flag a possible double postage (best effort, never throws).
          if (moved) await (port.flagDoublePostage ?? flagDoublePostageForMergedLink)(link.id)
          await audit({
            action: 'order_update', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: link.order.id, externalId: link.externalOrderId,
            summary: `Order ${link.order.orderNumber ?? link.order.id} amendment NOT propagated — the WMS order is a merged order${moved ? '; link marked merged' : ''}`,
            before: { state: 'SYNCED', externalOrderId: link.externalOrderId }, after: { propagated: false, wmsStatus: update.status }, error: 'Amendment refused: merged WMS order',
          })
          continue
        }
        // WRITTEN BEFORE THE LINK ADVANCES (pushedAt below): a crash between the two writes then leaves the amendment still due (it is
        // re-run and the snapshot re-read), never a current-looking link over a stale snapshot.
        // The amendment may have replaced, added or consolidated lines (new warehouse line ids). The recorded ids are replaced by a verified
        // re-read, and when that cannot be had (the read-back failed, was not exactly what IMS sent, or could not be written) the OLD
        // snapshot is DELETED: a stale one would let a later merged-order removal delete the old lines and miss an added one. With no
        // snapshot the removal falls back to the operator notice.
        // The connector applied the header only and held the items back (a kit it cannot amend yet): the same as a line set that is gated here.
        const itemsHeldByConnector = update.updated && typeof update.itemsNotApplied === 'string'
        if (update.updated && (lineGateError || itemsHeldByConnector)) {
          // A header-only amendment touched no line: the recorded line ids stay as they are, and the mark this attempt set is cleared.
          if (lineToken) {
            if (markWasAlreadySet) await port.releaseAmendLease?.(link.id, lineToken, acquired?.previousToken).catch(() => {})
            else await port.setLineIdsUnsafe?.(link.id, false, lineToken).catch(() => {})
          }
        } else if (update.updated) {
          const orderId = link.order.id
          const externalOrderId = link.externalOrderId
          try {
            if (lineToken) await port.replaceOrderItems?.(orderId, externalOrderId, update.items ?? [], lineToken)
          } catch (e) {
            console.error(`[wms-order-push] could not refresh the WMS line ids for ${orderId}: ${scrubWmsError(e, 'write failed')}`)
            // If even the deletion cannot be written, this throws: the link is NOT advanced, so the amendment stays due.
            if (lineToken) await port.replaceOrderItems?.(orderId, externalOrderId, [], lineToken)
          }
        }
        // What the accepted order post did to the courier is settled here (form recorded, review flag, warehouse note); the same
        // settlement runs when the item reconcile fails AFTER the post was accepted (see the catch below).
        const settled = await settleAmendedCourier(link, update.updated ? update : {}, courierMarkerSetHere, earlierCourierTaskRecorded, amendService, amendEpisode)
        // A REFUSED AMENDMENT IS RECORDED BEFORE THE LINK ADVANCES (o3d-zvec.8 / zvec.10): pushedAt is bumped below so IMS does not hammer the warehouse, but
        // that used to erase the fact that a change was outstanding. The refusal is now a durable row with the full intent and the warehouse status, so it
        // is visible on Sync > Exceptions and ages into an alert. If it cannot be written this throws and the link stays due. NO warehouse comment is written.
        if (update.updated) {
          // An amendment whose lines stay held keeps its standing unbuildable row in place (re-recorded below), so the row's age is not reset by every order change.
          if (lineGateError || itemsHeldByConnector) await port.resolveRefusedActions?.(link.order.id, 'WMS_ORDER_AMEND', undefined, itemsHeldByConnector && headerOnly ? ['WMS_AMEND_UNBUILDABLE', 'WMS_SCOPE_UNSENDABLE'] : 'WMS_AMEND_UNBUILDABLE')
          else await port.resolveRefusedActions?.(link.order.id, 'WMS_ORDER_AMEND')
          // The connector reports that the item set was reconciled, so the items an adopted order held that no line explained are gone: close that row too (never when the reconcile was skipped).
          if (!lineGateError && !headerOnly && !itemsHeldByConnector && update.itemsReconciled === true) await port.resolveRefusedActions?.(link.order.id, 'WMS_ORDER_ADOPT')
          // The header went through but the line set is still gated: the standing row is raised again (the resolve above closes every row of the order).
          if (lineGateError) await recordUnbuildableAmendment(link, amendOrder, lineGateError)
          else if (itemsHeldByConnector) await recordUnbuildableAmendment(link, amendOrder, new WmsAmendmentNotSentError(update.itemsNotApplied as string, true))
        }
        else await recordRefusedAmendment(link, input, update.status)
        // Bump pushedAt either way so we don't re-attempt until the next change;
        // a non-NEW WMS order can no longer be amended (inbound webhooks aside).
        await port.updateLink(link.id, {
          lastAttemptAt: ts,
          // Items held back by the warehouse: the link is NOT stamped as pushed, so every sweep retries the items (an identical header is not posted again: headerAppliedDigest).
          ...(itemsHeldByConnector ? { headerAppliedDigest: update.headerDigest ?? link.headerAppliedDigest ?? null } : { pushedAt: ts, ...(link.headerAppliedDigest ? { headerAppliedDigest: null } : {}) }),
          ...(update.updated && link.amendNoticeAt ? { amendNoticeAt: null } : {}),
          // The accepted header POST carried WarehouseId, so the warehouse order now lives in the warehouse IMS built the amendment for:
          // stamped in the same write that records the outcome, or a despatch from it would read as foreign.
          // sentToWarehouseId IS that warehouse (a MIXED link's push warehouse when it is mapped, else the ship-from the amendment was sent to).
          ...(update.updated ? { pushWarehouseId: sentToWarehouseId ?? null } : {}),
          // The lines the warehouse order now holds are what this amendment sent (a header-only amendment sent none, so the record stands).
          ...(update.updated && !headerOnly && !itemsHeldByConnector ? { sentLineSkus: sentLineSkusOf(amendOrder, scope) } : {}),
          lastError: settled.retryable ? 'Courier-fallback operator task not recorded; will retry' : itemsHeldByConnector ? `${HELD_ITEMS_ERROR_PREFIX}${scrubWmsError(update.itemsNotApplied, 'The order items were not changed in the warehouse')}` : update.updated ? null : `Amendment not propagated (WMS status ${update.status})`,
          ...settled.linkFields,
        })
        if (update.updated && !(itemsHeldByConnector && update.headerPosted === false)) result.updated += 1
        // A scope change the warehouse refused because its order is past NEW (Q5, and only that status: NOT_FOUND and the rest are not a freeze): frozen and
        // escalated by the refused amendment recorded above. The scope on record stays what the warehouse holds.
        if (!update.updated && scopeChanged && update.status === 'NOT_NEW') {
          await port.freezeMixedScope?.(link.order.id, scopeReadAt, ts).catch((e) => console.error(`[wms-order-push] could not freeze the scope of ${link.order.id}: ${scrubWmsError(e, 'write failed')}`))
        }
        if (update.updated && scope && !headerOnly && !itemsHeldByConnector && port.recordMixedScope) {
          await port.recordMixedScope(link.order.id, scope, scopeReadAt).catch((e) => console.error(`[wms-order-push] could not record the scope sent for ${link.order.id}: ${scrubWmsError(e, 'write failed')}`))
        }
        // A repeated items-only retry that is still held back changed nothing: it is not audited again each sweep.
        if (!(itemsHeldByConnector && update.headerPosted === false)) await audit({
          action: 'order_update', outcome: update.updated ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: link.order.id, externalId: link.externalOrderId,
          summary: update.updated
            ? `Order ${link.order.orderNumber ?? link.order.id} amendment propagated to WMS`
            : `Order ${link.order.orderNumber ?? link.order.id} amendment NOT propagated — WMS order past NEW (status ${update.status})`,
          before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
          after: { propagated: update.updated, wmsStatus: update.status, intent: pushIntentSummary(input) },
          error: update.updated ? null : `Amendment not propagated (WMS status ${update.status})`,
        })
      } catch (error) {
        const message = scrubWmsError(error, 'WMS order update failed')
        result.failed += 1
        noteOutboundHeld(result, error)
        // The lease is released (the mark stays set: the ids remain untrusted until a verified snapshot is stored).
        if (lineToken) await port.releaseAmendLease?.(link.id, lineToken).catch(() => {})
        // The order post was accepted and the item reconcile failed: the courier on the WMS order has already changed, so its
        // form and warning are settled now, and the link stays due (no pushedAt) for the items to be redone.
        // The order post was accepted but the line amendment did not finish: the lines on the warehouse order are in an unknown state, so
        // the recorded ids no longer describe them. Forgotten (the notice path then applies to a merge).
        if (error instanceof WmsOrderUpdatePartialError && lineToken) await port.replaceOrderItems?.(link.order.id, link.externalOrderId as string, [], lineToken).catch(() => {})
        // A refusal that provably sent nothing (the outbound-write hold) applied no fallback: the marker this attempt set is withdrawn. Any other failure
        // may have been accepted, so the marker stays and the courier pass records the task.
        // An amendment the connector refused before sending ANYTHING (a recipe it needs could not be obtained) applied no fallback either: the marker is withdrawn, and
        // a refusal a retry cannot change is a standing operator row (the same one as every other unbuildable amendment), not just lastError.
        if (error instanceof WmsAmendmentNotSentError) {
          if (courierMarkerSetHere) await port.clearCourierTaskDue?.(link.order.id, amendService ?? '—').catch(() => {})
          if (error.operatorVisible) await recordUnbuildableAmendment(link, amendedOrder ?? link.order, error)
        }
        // A standing unbuildable row is closed on a throw only when the connector had got as far as writing (a partially applied amendment). Any other failure
        // (a transient read or 5xx, a timeout, a refusal that sent nothing) proves nothing about the cause of the row, so it stays open and keeps its age.
        if (amendmentBuilt && error instanceof WmsOrderUpdatePartialError) await closeUnbuildableAmendment(link.order.id)
        if (courierMarkerSetHere && !(error instanceof WmsOrderUpdatePartialError) && isOutboundWriteHeldError(error) && error.nothingSent) await port.clearCourierTaskDue?.(link.order.id, amendService ?? '—').catch(() => {})
        const partial = error instanceof WmsOrderUpdatePartialError ? await settleAmendedCourier(link, error.applied, courierMarkerSetHere, earlierCourierTaskRecorded, amendService, amendEpisode).catch(() => null) : null
        // The lines the failed line reconcile had ALREADY added keep the SKU they were sent as, so the retry does not re-derive it from the flag as it is then
        // (which would add a second SKU for the same line). Lines the record already holds are left as they were; the rest of the record stands, since
        // what the warehouse order holds for them is unknown.
        const addedRecord = error instanceof WmsOrderUpdatePartialError && amendedOrder ? addedSkuRecord(amendedOrder, scope, error.addedSkus) : null
        // pushWarehouseId: the warehouse the accepted header post was SENT to (a MIXED link's push warehouse when mapped), as on the success path.
        await port.updateLink(link.id, { lastError: message, lastAttemptAt: ts, ...(partial ? { pushWarehouseId: sentToWarehouseId ?? null } : {}), ...(addedRecord ? { sentLineSkus: addedRecord } : {}), ...(partial?.linkFields ?? {}) }).catch(() => {})
        await audit({
          action: 'order_update', outcome: update?.updated ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: link.order.id, externalId: link.externalOrderId,
          summary: update
            ? `Order ${link.order.orderNumber ?? link.order.id} amendment ${update.updated ? 'propagated to WMS' : `not propagated (WMS status ${update.status})`}, but recording the link failed`
            : `WMS update failed for order ${link.order.orderNumber ?? link.order.id}`,
          before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
          after: update ? { propagated: update.updated, wmsStatus: update.status, linkPersistFailed: true } : undefined,
          error: message,
        })
      }
    }
  }

  // --- Hold pass: an IMS-held order that was pushed is pulled back from the WMS
  // (cancelled) and parked as HELD so a later release re-pushes it. ---
  if (connector.cancelOrder) {
    // Notices describe ONE hold or cancel. Once the IMS order has left that state they are history: cleared here so a later re-hold or
    // re-cancel of the same warehouse order is attempted and noticed afresh. (A release and re-hold inside ONE sweep interval cannot be
    // told apart from the original hold; the next sweep sees the order still held and the old notice stands.)
    await port.clearStaleNotices?.(connectorId).catch((e) => console.error('[wms-order-push] failed to clear stale notices', e))
    // COURIER-FALLBACK TASKS THAT ARE DUE (the insert failed when the fallback was found, or the link predates operator tasks): recorded here for
    // every live link carrying the due-marker, whether or not the order is ever amended again. The text names the service the fallback was for.
    for (const due of (await port.courierTasksDue?.(connectorId, batchSize).catch(() => [])) ?? []) {
      await raiseCourierTask({
        orderId: due.orderId, externalOrderId: due.externalOrderId, warehouseRef: warehouseOrderRef(due.externalOrderNumber, due.externalOrderId),
        orderRef: due.orderNumber ?? due.orderId, orderNumber: due.orderNumber, service: due.service === '—' ? null : due.service, episode: dueEpisode(due),
      })
    }
    // Notices whose operator task has not been recorded (raising it failed, or the notice predates operator tasks and its note was never
    // posted) are raised here until it is. The notice itself stays until then. The task's dedupe basis is the notice's own episode, so a
    // task raised but not stamped, or two overlapping sweeps, can never raise it twice. A local write: not gated on the producer-side hold.
    for (const pending of (await port.noticesAwaitingComment?.(connectorId, batchSize).catch(() => [])) ?? []) {
      const merged = pending.state === 'MERGED'
      if (await raiseTaskBestEffort({
        orderId: pending.orderId, externalOrderId: pending.externalOrderId, reason: pending.intent === 'HOLD' ? 'PUSH_CONFLICT' : 'CANCEL_NOTICE',
        queryText: pending.lastError?.startsWith(INVESTIGATE_NOTICE_PREFIX)
          ? identityCheckQuery(pending.intent, warehouseOrderRef(pending.externalOrderNumber, pending.externalOrderId), pending.orderNumber ?? pending.orderId)
          : noticeQuery(pending.intent, merged, warehouseOrderRef(pending.externalOrderNumber, pending.externalOrderId), pending.orderNumber ?? pending.orderId),
        dedupeBasis: noticeEpisode(pending.intent, pending.noticeAt),
        payload: { orderNumber: pending.orderNumber ?? null, externalOrderNumber: pending.externalOrderNumber ?? null },
      })) {
        await stampNoteDelivered(pending, now())
      }
    }
    // MERGED-LINE REMOVAL OBLIGATIONS (their link is CANCELLED, so the notice pass above cannot see them). Every obligation is first checked
    // against what the link and order are NOW: one whose link or order is gone (a reset, a deleted order), or whose order was erased, or
    // whose link is another order's, is DROPPED and logged: no task is raised for it.
    //   intended    the removal may have been interrupted after the deletes. Lines confirmed absent in the warehouse (a read-only fetch) =
    //               the removal happened: it becomes owed. Some gone, some not: a partial-removal-check task. Lines still present: the normal
    //               cancel pass retries the removal while the order is still cancellable; once it no longer is, the removal is no longer
    //               wanted and the obligation is dropped.
    //   owed        a "lines removed" task is raised (once: the task is deduplicated) and the obligation dropped.
    //   needs_check a partial removal without its task yet (or a row left by the earlier note-posting design): the task is raised. A
    //               row that was verified is an owed removal. The link stays OPEN until an operator presses Done on the task.
    // Reads the warehouse (a read-only fetch) so it stands down while the producer-side hold is on.
    for (const ob of warehouseHeld ? [] : (await port.pendingRemovalNotes?.(connectorId, batchSize).catch(() => [])) ?? []) {
      try {
        const ctx = await port.removalNoteContext?.(ob.linkId).catch(() => undefined)
        if (ctx === undefined) continue
        // A link or order that is gone (a reset, a deletion), an erased order, or a link that is another order's is never raised for. The
        // link's CURRENT warehouse order is NOT compared for an OWED obligation: owed means the removal was verified on THIS obligation's
        // warehouse order, so its task belongs there even if the link has since been re-pointed. An INTENDED one is settled by a read of its
        // OWN warehouse order's lines (below), never dropped blind.
        const gone = ctx === null || ctx.orderId !== ob.orderId || ctx.erased
        if (gone) {
          console.error(`[wms-order-push] dropping removal obligation for link ${ob.linkId}: its link or order is gone, erased or no longer the same order (reset, deletion, erasure); no task is raised`)
          await port.clearRemovalNote?.(connectorId, ob.linkId, ob.externalOrderId).catch(() => {})
          continue
        }
        const orderLabel = ctx.orderNumber ?? ob.orderId
        if (ob.state === 'needs_check' && ob.verified !== true) {
          await escalatePartialRemoval(ob, ob.detail ?? 'an earlier removal stopped part way: only some of the recorded lines are still on the warehouse order', orderLabel)
          continue
        }
        let current = ob
        if (ob.state === 'intended') {
          // The same read-only lines-gone check, against the obligation's OWN warehouse order (the snapshot's), whether or not the link
          // still names it.
          const lines = connector.fetchOrderItemRefs ? await connector.fetchOrderItemRefs(ob.externalOrderId).catch(() => null) : null
          const present = lines === null ? null : ob.items.filter((item) => lines.some((line) => line.externalItemId === item.externalItemId)).length
          const confirmedGone = present === 0
          const repointed = ctx.externalOrderId !== ob.externalOrderId
          if (present !== null && present > 0 && present < ob.items.length) {
            // PARTIAL (an earlier removal stopped part way), re-pointed or not: never left intended, never dropped.
            await escalatePartialRemoval(ob, 'an earlier removal stopped part way: only some of the recorded lines are still on the warehouse order', orderLabel)
            continue
          }
          if (confirmedGone) {
            if (!(await port.updateRemovalNote?.(connectorId, ob.linkId, ob.externalOrderId, { state: 'owed', verified: true }).catch(() => false))) continue
            current = { ...ob, state: 'owed', verified: true }
          } else if (repointed) {
            // The link was re-pointed away from the warehouse order this obligation was recorded for. NEVER dropped blind: every line still
            // there = the removal never ran on it (stale, dropped); anything else (some gone, or the read failed / is unavailable) = it may have
            // run (a crash after the deletes), so it goes to an operator.
            if (present === ob.items.length) {
              console.error(`[wms-order-push] dropping removal obligation for link ${ob.linkId}: the link was re-pointed and every recorded line is still on WMS order ${ob.externalOrderId} (the removal never ran); no task is raised`)
              await port.clearRemovalNote?.(connectorId, ob.linkId, ob.externalOrderId).catch(() => {})
            } else {
              await escalatePartialRemoval(ob, present === null
                ? 'the link was re-pointed after an interrupted removal and the recorded warehouse order\'s lines could not be read to tell whether the removal ran'
                : 'the link was re-pointed after an interrupted removal and only some of the recorded lines are still on the warehouse order', orderLabel)
            }
            continue
          } else {
            if (lines !== null && !ctx.cancellable) await port.clearRemovalNote?.(connectorId, ob.linkId, ob.externalOrderId).catch(() => {})
            continue
          }
        }
        // A link that is still LIVE and still cancellable is closed by the cancel pass (which consults this obligation, raises the task and
        // closes the link): doing it here first would leave the link open with the obligation spent.
        if (ctx.externalOrderId === ob.externalOrderId && ctx.linkState !== 'CANCELLED' && ctx.cancellable) continue
        await raiseTaskOrThrow({
          orderId: current.orderId, externalOrderId: current.externalOrderId, reason: 'MERGED_LINES_REMOVED',
          queryText: mergedLinesRemovedQuery(warehouseOrderRef(null, current.externalOrderId), orderLabel, current.items),
          dedupeBasis: removedLinesBasis('MERGED', current.items),
          payload: { orderNumber: orderLabel, items: current.items },
        })
        await port.clearRemovalNote?.(connectorId, current.linkId, current.externalOrderId).catch(() => {})
      } catch (error) {
        // Nothing was lost: the obligation stays and the next sweep tries again. Counted, so the cron does not read healthy.
        operatorTaskErrorCount += 1
        console.error(`[wms-order-push] removal obligation for link ${ob.linkId} could not be turned into an operator task`, error)
      }
    }
    for (const link of await port.holdableLinks(connectorId, batchSize)) {
      if (!link.externalOrderId) continue
      const ts = now()
      let cancel: Awaited<ReturnType<NonNullable<PushConnector['cancelOrder']>>> | null = null
      try {
        // A MERGED link points at the SURVIVING warehouse order, which holds other orders' goods too. Cancelling it for one absorbed
        // order would cancel the others, so IMS never does: the link is left alive and a person is told which order to take out.
        if (link.state === 'MERGED') {
          await raiseMergedNotice(link, 'HOLD', ts)
          continue
        }
        const holdSeam = await wmsProducerSeam(connectorId, {
          operation: 'order.hold',
          subjectType: 'SalesOrder',
          subjectId: link.orderId,
          payload: { externalOrderId: link.externalOrderId, action: 'hold' },
          context: producerContext,
        })
        if (!holdSeam.proceed) {
          shadowedCount += 1
          continue
        }
        cancel = await connector.cancelOrder(link.externalOrderId, { orderNumber: link.externalOrderNumber ?? null }, holdSeam.clearance)
        // A 404 is NOT a cancellation. The WMS failing to return an order is also what an order MERGED AWAY (its goods now inside a
        // survivor) or removed looks like, and recording that as held let the release pass re-create the order and the goods be
        // picked twice. Only a cancellation the WMS confirmed parks the link HELD.
        if (cancel.status === 'NOT_FOUND') {
          await handleNotFound(link, 'HOLD',
            `Held in IMS, but WMS order ${link.externalOrderId} was not found (it may have been merged into another order or removed). `
            + 'IMS has NOT recorded it as held and will not re-create it — find the order in the WMS and resolve it by hand.',
            'IMS hold could not be confirmed: the WMS order was not found — left for an operator', ts)
          continue
        }
        if (cancel.status === 'IDENTITY_MISMATCH' || cancel.status === 'IDENTITY_UNVERIFIABLE') {
          await raiseIdentityNotice(link, 'HOLD', cancel.status, cancel.mergedSurvivorNumber, ts)
          continue
        }
        if (cancel.status === 'MERGED_SURVIVOR') {
          await handleMergedSurvivorFound(link, 'HOLD', cancel.mergedSurvivorNumber, ts)
          continue
        }
        // Already cancelled in Mintsoft (by the warehouse, or an earlier attempt). Not a cancellation IMS made, and a cancelled order keeps
        // its number so the release pass could never re-create it: a person has to decide.
        if (cancel.status === 'ALREADY_CANCELLED') {
          await raiseWmsRefusalNotice(link, 'HOLD',
            `Held in IMS, but WMS order ${link.externalOrderId} is already CANCELLED in the WMS and keeps its order number, so it cannot be re-created when the hold is lifted. `
            + 'IMS has NOT recorded it as held — decide with the warehouse what should happen to this order.',
            { wmsStatus: 'ALREADY_CANCELLED', summary: 'IMS hold: the WMS order was already cancelled — left for an operator', query: null }, ts)
          continue
        }
        if (cancel.cancelled) {
          // o3d-2k5r r6 — WHAT THIS WRITE RECORDS IS NOW THE DIFFERENCE BETWEEN THE TWO.
          //
          // `cancelled: true` is the warehouse saying it cancelled the order. `NOT_FOUND` is the
          // warehouse failing to return one, which on a connector with no remote duplicate
          // refusal is a lookup result and nothing more.
          // Both used to be stamped `cancelledAt: ts` — writing "cancelled at 09:04" for an order
          // nobody confirmed was cancelled — and the release pass then read that stamp (or rather,
          // read nothing at all) and re-created the order. The stamp is the persisted affirmative
          // evidence, so it is written ONLY for the confirmed case.
          //
          // And where the unconfirmed case can never be released safely, it is parked HERE rather
          // than left HELD to be refused by every future sweep: the same rule, asked at the moment
          // the ambiguity is created. See decideWmsHeldRelease.
          const confirmed = cancel.cancelled === true
          const gate = decideWmsHeldRelease({
            connector: connectorId,
            registry,
            remoteCancellationConfirmed: confirmed,
            reference: link.externalOrderId,
          })
          // reconcileCheckedAt reset (q66in.4.4): a freshly held/cancelled link
          // must rotate to the FRONT of the reconcile's safety check, not
          // inherit its pre-transition verification recency.
          await port.updateLink(link.id, gate.release
            ? { state: 'HELD', cancelledAt: confirmed ? ts : null, lastError: null, lastAttemptAt: ts, reconcileCheckedAt: null, sentLineSkus: null }
            : { state: 'DEAD_LETTER', cancelledAt: null, lastError: gate.guidance, lastAttemptAt: ts, reconcileCheckedAt: null })
          // An order on hold leaves the amendment pass (and is re-created from a fresh build on release): an unbuildable-change row can no longer be acted on.
          await closeUnbuildableAmendment(link.orderId)
          if (gate.release) result.held += 1
          else result.deadLettered += 1
          await audit({
            action: 'order_hold', outcome: gate.release ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
            summary: gate.release
              ? (confirmed
                ? 'IMS-held order pulled back from the WMS (cancellation confirmed, parked HELD)'
                : 'IMS-held order not found in the WMS (cancellation UNCONFIRMED, parked HELD — this connector refuses a duplicate create)')
              : 'IMS-held order not found in the WMS and the cancellation was never confirmed — parked for manual reconciliation',
            before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
            after: { state: gate.release ? 'HELD' : 'DEAD_LETTER', wmsCancelStatus: cancel.status, remoteCancellationConfirmed: confirmed },
            error: gate.release ? null : gate.guidance,
          })
        } else {
          // Past NEW (picking, packing or despatched) cannot be cancelled. The link stays SYNCED and in dispatch polling, so if the
          // warehouse despatches the order it is still recorded.
          await raiseWmsRefusalNotice(link, 'HOLD',
            `Held in IMS but the WMS order is already past NEW (status ${cancel.status}), so it could not be cancelled and may still be despatched. `
            + 'Ask the warehouse to pause it or raise a cancellation query. The link stays live, so a despatch is still recorded.',
            {
              wmsStatus: cancel.status,
              summary: 'IMS hold could not cancel the WMS order (past NEW) — link kept live, operator notified',
              query: noticeText(link, 'HOLD', false),
            }, ts)
        }
      } catch (error) {
        const message = scrubWmsError(error, 'WMS hold/cancel failed')
        result.failed += 1
        noteOutboundHeld(result, error)
        await port.updateLink(link.id, { lastError: message, lastAttemptAt: ts }).catch(() => {})
        const remoteCancelled = cancel?.cancelled === true
        await audit({
          action: 'order_hold', outcome: remoteCancelled ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
          summary: remoteCancelled ? 'WMS order cancelled for hold, but recording the link failed' : 'WMS hold/cancel call failed',
          before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
          after: cancel ? { wmsCancelStatus: cancel.status, linkPersistFailed: true } : undefined,
          error: message,
        })
      }
    }
  }

  // --- Cancel pass: IMS-cancelled and fully-refunded orders that were pushed (SYNCED) ---
  if (connector.cancelOrder) {
    for (const link of await port.cancellableLinks(connectorId, batchSize)) {
      if (!link.externalOrderId) continue
      const ts = now()
      let cancel: Awaited<ReturnType<NonNullable<PushConnector['cancelOrder']>>> | null = null
      try {
        // See the hold pass: a MERGED link is the survivor of several orders and is never cancelled for one of them.
        if (link.state === 'MERGED') {
          await handleMergedCancel(link, ts)
          continue
        }
        const cancelSeam = await wmsProducerSeam(connectorId, {
          operation: 'order.cancel',
          subjectType: 'SalesOrder',
          subjectId: link.orderId,
          payload: { externalOrderId: link.externalOrderId, action: 'cancel' },
          context: producerContext,
        })
        if (!cancelSeam.proceed) {
          shadowedCount += 1
          continue
        }
        cancel = await connector.cancelOrder(link.externalOrderId, { orderNumber: link.externalOrderNumber ?? null }, cancelSeam.clearance)
        // A 404 is not a cancellation (see the hold pass): the order may have been merged away, and the survivor still holds its goods.
        if (cancel.status === 'NOT_FOUND') {
          await handleNotFound(link, 'CANCEL',
            `Cancelled in IMS, but WMS order ${link.externalOrderId} was not found (it may have been merged into another order or removed). `
            + 'IMS has NOT recorded it as cancelled in the WMS — find the order in the WMS and make sure it does not ship.',
            'IMS cancel could not be confirmed: the WMS order was not found — left for an operator', ts)
          continue
        }
        if (cancel.status === 'IDENTITY_MISMATCH' || cancel.status === 'IDENTITY_UNVERIFIABLE') {
          await raiseIdentityNotice(link, 'CANCEL', cancel.status, cancel.mergedSurvivorNumber, ts)
          continue
        }
        if (cancel.status === 'MERGED_SURVIVOR') {
          await handleMergedSurvivorFound(link, 'CANCEL', cancel.mergedSurvivorNumber, ts)
          continue
        }
        if (cancel.cancelled || cancel.status === 'ALREADY_CANCELLED') {
          // ALREADY_CANCELLED: the WMS order is cancelled, which is what the cancel pass wants; the audit says it was not IMS's cancellation.
          await port.updateLink(link.id, { state: 'CANCELLED', cancelledAt: ts, lastError: null, lastAttemptAt: ts , reconcileCheckedAt: null, sentLineSkus: null })
          result.cancelled += 1
          await audit({
            action: 'order_cancel', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
            summary: cancel.status === 'ALREADY_CANCELLED' ? 'IMS-cancelled/fully-refunded order was already cancelled in the WMS' : 'IMS-cancelled/fully-refunded order cancelled in the WMS',
            before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
            after: { state: 'CANCELLED', wmsCancelStatus: cancel.status },
          })
        } else {
          // Past NEW in the WMS — already being fulfilled despite the IMS cancel/full refund. Only NEW orders auto-cancel. The link stays
          // live and polled (a despatch that follows is SEEN: IMS never applies it to a cancelled order, it surfaces it), and an
          // operator is told to raise a cancellation query in the WMS rather than IMS retrying forever.
          await raiseWmsRefusalNotice(link, 'CANCEL',
            `Cancelled in IMS but the WMS order is already past NEW (status ${cancel.status}) and could not be cancelled — raise a cancellation query in the WMS. `
            + 'The link stays live; a despatch that follows is raised for a person, never applied to the cancelled order.',
            {
              wmsStatus: cancel.status,
              summary: 'IMS cancel could not cancel the WMS order (past NEW) — link kept live, operator notified',
              query: noticeText(link, 'CANCEL', false),
            }, ts)
        }
      } catch (error) {
        const message = scrubWmsError(error, 'WMS cancel failed')
        result.failed += 1
        noteOutboundHeld(result, error)
        await port.updateLink(link.id, { lastError: message, lastAttemptAt: ts }).catch(() => {})
        const remoteCancelled = cancel?.cancelled === true
        await audit({
          action: 'order_cancel', outcome: remoteCancelled ? 'SUCCEEDED' : 'FAILED', entityType: 'SALES_ORDER', entityId: link.orderId, externalId: link.externalOrderId,
          summary: remoteCancelled ? 'WMS order cancelled, but recording the link failed' : 'WMS cancel call failed',
          before: { state: 'SYNCED', externalOrderId: link.externalOrderId },
          after: cancel ? { wmsCancelStatus: cancel.status, linkPersistFailed: true } : undefined,
          error: message,
        })
      }
    }
  }

  // --- THE SYSTEMIC VERDICT (lib/domain/wms/systemic-failure.ts) ---
  //
  // Parking is isolation, and isolation only means anything when the thing isolated is the exception. Decided ONCE here, because this
  // is the only point in the pass where one broken order and a broken connector look different:
  //   - most of what the pass tried failed at once  => a connector fault: ONE incident, NOTHING parked, every link stays eligible
  //     and recovers on its own when the dependency does;
  //   - otherwise (or once the suppression bound is spent) => the exhausted records are parked, as they always were.
  // A pass that is systemic is a FAILED run (the cron reads `systemicSuppressed`), never a quiet green one.
  if (breaker) {
    const create = await runSystemicPass(breaker, {
      sweep: 'order-push',
      connector: connectorId,
      outcomes: { attempted: createPass.attempted, failed: createPass.failed, exhausted: exhaustedCreates.length },
      now: now(),
      reason: createPass.lastError,
      onDegraded: (message) => console.error(`[wms-order-push] systemic-failure breaker (create): ${message}`),
    })
    if (create.suppress) {
      systemicSuppressed += exhaustedCreates.length
      console.warn(`[wms-order-push] ${createPass.failed}/${createPass.attempted} creates failed this pass — treated as a connector fault, ${exhaustedCreates.length} exhausted order(s) NOT parked`)
      // A suppressed order must be able to RECOVER. A link left PENDING_CREATE with its dispatch stamp is skipped until the lease
      // lapses and is then parked AMBIGUOUS_CREATE: never created again. So where the connector PROVED the create was not sent
      // (nothingSent), the claim is released here (stamp cleared, compare-and-set on the stamp this pass wrote) and the order is offered
      // for a fresh create next pass, as a held create is. An AMBIGUOUS failure keeps its stamp and its AMBIGUOUS_CREATE path untouched:
      // a create that may have landed is never retried blind, breaker or not.
      for (const exhaustedCreate of exhaustedCreates) {
        if (!exhaustedCreate.definite) continue
        try {
          await port.updateLinkIfCreateClaimOwned?.(exhaustedCreate.orderId, exhaustedCreate.stamp, { state: 'PENDING_CREATE', attempts: exhaustedCreate.attempts, dispatchedCallFloor: exhaustedCreate.dispatchedCallFloor, lastError: exhaustedCreate.message, lastAttemptAt: null })
        } catch (error) {
          console.error('[wms-order-push] failed to release the create claim of a suppressed order', exhaustedCreate.orderId, error)
          result.linkWriteErrors += 1
        }
      }
    } else {
      for (const exhaustedCreate of exhaustedCreates) {
        const parkData = { state: 'DEAD_LETTER' as const, attempts: exhaustedCreate.attempts, dispatchedCallFloor: exhaustedCreate.dispatchedCallFloor, lastError: exhaustedCreate.message, lastAttemptAt: exhaustedCreate.stamp }
        let parked = false
        try {
          // Compare-and-set on the stamp this pass wrote, so an operator's replay or another worker's claim in between is never overwritten.
          if (port.updateLinkIfCreateClaimOwned) parked = await port.updateLinkIfCreateClaimOwned(exhaustedCreate.orderId, exhaustedCreate.stamp, parkData)
          else {
            await port.upsertByOrder(exhaustedCreate.orderId, { connector: connectorId, ...parkData }, parkData)
            parked = true
          }
        } catch (error) {
          console.error('[wms-order-push] failed to park an order whose create retries are exhausted', exhaustedCreate.orderId, error)
          result.linkWriteErrors += 1
          continue
        }
        if (!parked) continue
        result.failed -= 1
        result.deadLettered += 1
        await audit({
          action: 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: exhaustedCreate.orderId, externalId: null,
          summary: `WMS create failed for order ${exhaustedCreate.orderNumber ?? exhaustedCreate.orderId} — dead-lettered`,
          before: { state: 'PENDING_CREATE', attempts: exhaustedCreate.attempts },
          after: { state: 'DEAD_LETTER', attempts: exhaustedCreate.attempts },
          error: exhaustedCreate.message,
        })
      }
    }

    const verify = await runSystemicPass(breaker, {
      sweep: 'order-push-verify',
      connector: connectorId,
      outcomes: { attempted: verifyPass.attempted, failed: verifyPass.failed, exhausted: exhaustedVerifies.length },
      now: now(),
      reason: verifyPass.lastError,
      onDegraded: (message) => console.error(`[wms-order-push] systemic-failure breaker (verify): ${message}`),
    })
    if (verify.suppress) {
      systemicSuppressed += exhaustedVerifies.length
      console.warn(`[wms-order-push] ${verifyPass.failed}/${verifyPass.attempted} verifications unresolved this pass — treated as a connector fault, ${exhaustedVerifies.length} exhausted link(s) NOT quarantined`)
    } else {
      for (const exhaustedVerify of exhaustedVerifies) {
        let quarantined = false
        try {
          quarantined = await port.updateLinkIfState(exhaustedVerify.linkId, 'PENDING_VERIFY', {
            state: 'DEAD_LETTER', attempts: exhaustedVerify.attempts, lastError: exhaustedVerify.message, lastAttemptAt: exhaustedVerify.stamp,
          })
        } catch (error) {
          console.error('[wms-order-push] failed to quarantine a link whose verification retries are exhausted', exhaustedVerify.linkId, error)
          result.linkWriteErrors += 1
          continue
        }
        if (!quarantined) continue
        if (exhaustedVerify.cancelIntent) result.failed -= 1
        else { result.verifyUnresolved -= 1; result.verifyQuarantined += 1 }
        result.deadLettered += 1
        await audit({
          action: exhaustedVerify.cancelIntent ?? 'order_create', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: exhaustedVerify.orderId,
          externalId: exhaustedVerify.externalOrderId,
          summary: exhaustedVerify.message,
          before: { state: 'PENDING_VERIFY', externalOrderId: exhaustedVerify.externalOrderId, attempts: exhaustedVerify.attempts },
          after: { state: 'DEAD_LETTER', attempts: exhaustedVerify.attempts },
          error: exhaustedVerify.message,
        })
      }
    }
  }
  if (systemicSuppressed > 0) result.systemicSuppressed = systemicSuppressed

  if (ambiguousCreateAdopted > 0) result.ambiguousCreateAdopted = ambiguousCreateAdopted
  if (operatorNoticeCount > 0) result.operatorNotices = operatorNoticeCount
  if (port.raiseRefundRemainderTasks) {
    try {
      const remainder = await port.raiseRefundRemainderTasks(connectorId)
      operatorTasksRaised += remainder.raised
      operatorTaskErrorCount += remainder.failed
    } catch (error) {
      operatorTaskErrorCount += 1
      console.error('[wms-order-push] failed to raise the refund remainder tasks', error)
    }
  }
  if (operatorTasksRaised > 0) result.operatorTasksRaised = operatorTasksRaised
  if (operatorTaskErrorCount > 0) result.operatorTaskErrors = operatorTaskErrorCount
  // How many operator tasks are open now. INFORMATION, never a failure: the cron is not red for a task waiting on a person.
  const openTasks = await port.countOpenOperatorTasks?.(connectorId).catch(() => 0) ?? 0
  if (openTasks > 0) result.operatorTasksOpen = openTasks
  if (shadowedCount > 0) result.shadowed = shadowedCount
  if (shadowUnrecordedCount > 0) result.shadowUnrecorded = shadowUnrecordedCount
  if (recoveryRefusedCount > 0) result.recoveryRefusedPreCutoff = recoveryRefusedCount
  return result
}

/**
 * The database's OWN vocabulary for the push-state enum — read from the catalogue, not from the
 * generated client, because it is precisely the disagreement between the two that this answers.
 *
 * ASKED OF THE COLUMN, NOT OF A TYPE NAME. The statement is the shared, column-anchored one: it
 * starts at `wms_order_push_links.state` and reads the labels of whatever type `pg_attribute` says
 * that column is declared as. An earlier version matched the type BY NAME instead, which unions the
 * labels of every same-named type in the database and so could be satisfied by an enum in a schema
 * nothing writes to. This runs on the Prisma pool — the same connection the create claim's
 * INSERT runs on — so `to_regclass` resolves the table through the writer's own search path.
 *
 * No such table, no such column, or a column whose type is not an enum all yield no rows, which the
 * gate treats as "every required value is missing". That is the right refusal: a database that
 * cannot even be asked is further behind than one that answers no.
 */
async function readWmsPushStateEnumValues(): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ enumlabel: string }>>(
    WMS_PUSH_STATE_ENUM_LABELS_SQL,
    WMS_PUSH_STATE_TABLE,
    WMS_PUSH_STATE_COLUMN,
  )
  return rows.map((row) => row.enumlabel)
}

/**
 * o3d-1izw — the fail-closed gate, shared by the sweep's preflight and the write site that mints
 * AMBIGUOUS_CREATE. One instance per process, so the success is cached once and the refusal is
 * announced once. See lib/domain/wms/push-state-schema-gate.ts.
 */
export const assertWmsPushStateSchemaReady = createWmsPushStateSchemaGate(readWmsPushStateEnumValues)

/** The warehouses this connector currently has an ACTIVE binding for, on an ACTIVE connection. */
function activeBoundWarehouseIds(client: Prisma.TransactionClient, connectorId: string): Promise<Array<{ warehouseId: string }>> {
  return client.externalWmsBinding.findMany({
    where: { connector: connectorId, active: true, connection: { active: true } },
    select: { warehouseId: true },
  })
}

/**
 * WOULD THE CREATE PASS SELECT THESE ORDERS? — the shared predicate, evaluated by the database,
 * for readers outside this sweep (o3d-2k5r r6).
 *
 * Exported so the sync-exceptions inbox can decide whether to render a Re-push control from the
 * SAME query the sweep selects candidates with. A hand-written copy of three of its six fences is
 * what let the inbox offer a control for an order the sweep would never pick up, and report success
 * when it was pressed.
 */
export async function wmsCreateEligibleOrderIds(connectorId: string, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set()
  const bindings = await activeBoundWarehouseIds(db, connectorId)
  // No active binding at all: nothing is create-eligible. Returning "all of them" on an empty
  // binding list would be the same absence-as-an-answer mistake in miniature.
  if (bindings.length === 0) return new Set()
  const rows = await db.salesOrder.findMany({
    where: { id: { in: [...orderIds] }, ...wmsCreateEligibleOrderWhere(bindings.map((b) => b.warehouseId), wmsCreateObligationFloor(connectorId)) },
    select: { id: true },
  })
  return new Set(rows.map((row) => row.id))
}

/**
 * The same question, asked INSIDE a write transaction, under the sales order's row lock.
 *
 * A render-time answer is a statement about the past: a binding can be disabled, or the order moved
 * to an unbound warehouse, between the page the operator is looking at and the button they press.
 * So the writer re-proves it here, holding the same `FOR UPDATE` lock `claimForCreate` and
 * `deleteSalesOrder` take — which is what makes "eligible" true at the instant the link is reset
 * rather than true when the page rendered.
 */
export async function isWmsCreateEligibleForUpdate(
  tx: Prisma.TransactionClient,
  connectorId: string,
  orderId: string,
): Promise<boolean> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
  if (locked.length === 0) return false
  const bindings = await activeBoundWarehouseIds(tx, connectorId)
  if (bindings.length === 0) return false
  const row = await tx.salesOrder.findFirst({
    where: { id: orderId, ...wmsCreateEligibleOrderWhere(bindings.map((b) => b.warehouseId), wmsCreateObligationFloor(connectorId)) },
    select: { id: true },
  })
  return row !== null
}

/** Prisma-backed port — the exact queries the sweep used before the extraction. */
export type AdoptBindArgs = {
  linkId: string
  connector: string
  /** The compare-and-set the link must still satisfy (the sweep: state AMBIGUOUS_CREATE; Replay: the four columns it inspected). */
  where: Prisma.WmsOrderPushLinkWhereInput
  externalOrderId: string
  externalOrderNumber: string | null
  /** The warehouse order's lines as just read; null when they could not be read (the link is still bound, with no record). */
  items: ReadonlyArray<WmsOrderItemRef> | null
  at: Date
}
export type AdoptBindResult = {
  bound: boolean
  /** The link now records what the warehouse holds. */
  recorded: boolean
  /** The warehouse does not hold what IMS would send now: the amend pass corrects it. */
  differs: boolean
  unmapped: WmsOrderItemRef[]
}

/** Each component product's current SKU, and every earlier SKU it was known by (the rename history). */
async function loadComponentSkus(client: Pick<typeof db, 'product' | 'wmsStockDiscrepancy'>, componentIds: string[]): Promise<{ componentSkuByProduct: Map<string, string>; componentAliasesByProduct: Map<string, string[]> }> {
  const componentSkuByProduct = new Map<string, string>()
  const componentAliasesByProduct = new Map<string, string[]>()
  if (componentIds.length === 0) return { componentSkuByProduct, componentAliasesByProduct }
  for (const product of await client.product.findMany({ where: { id: { in: componentIds } }, select: { id: true, sku: true } })) if (product.sku) componentSkuByProduct.set(product.id, product.sku)
  const past = await client.wmsStockDiscrepancy.findMany({ where: { category: 'PRODUCT_SKU_RENAMED', productId: { in: componentIds } }, select: { productId: true, imsValue: true, wmsValue: true } })
  for (const row of past) {
    if (!row.productId) continue
    const list = componentAliasesByProduct.get(row.productId) ?? []
    for (const sku of [row.imsValue, row.wmsValue]) if (sku) list.push(sku)
    componentAliasesByProduct.set(row.productId, list)
  }
  return { componentSkuByProduct, componentAliasesByProduct }
}

/**
 * BIND AN ADOPTED WAREHOUSE ORDER (identity already proved by the reference) AND RECORD WHAT IT HOLDS, in ONE transaction under the order's lock. The order is RE-READ
 * inside the transaction, so the record and the push stamp are never taken from a stale snapshot. The warehouse's own lines are mapped onto the order's lines
 * (mapWarehouseItemsToOrderLines) and written as `sentLineSkus` and as the link's item snapshot, exactly as a create's read-back would be; the push stamp is placed
 * BEFORE the order's last change whenever the warehouse differs from what IMS would send, so the amend pass picks the order up and corrects it. The link is bound
 * whatever the lines are: items nothing in IMS accounts for raise a standing Exceptions row (after the commit; best effort). Used by the sweep and by Replay.
 */
export async function bindAdoptedCreateWithLines(client: typeof db, args: AdoptBindArgs): Promise<AdoptBindResult> {
  const remap = await isSkuRenameRemapEnabled() ? { remapForConnector: args.connector } : {}
  const result = await client.$transaction(async (tx) => {
    const link = await tx.wmsOrderPushLink.findUnique({ where: { id: args.linkId }, select: { orderId: true } })
    if (!link) return null
    await lockSalesOrder(tx, link.orderId)
    const readAt = new Date()
    const fresh = await tx.salesOrder.findUnique({ where: { id: link.orderId }, select: { ...ORDER_PUSH_SELECT, updatedAt: true } })
    if (!fresh) return null
    const [heldRead] = await withSkuRenameHolds(tx, [fresh], undefined, remap)
    const [held] = await withPreShipped(tx, [heldRead!])
    const componentIds = kitComponentProductIds(held.lines)
    const { componentSkuByProduct, componentAliasesByProduct } = await loadComponentSkus(tx, componentIds)
    const mapped = args.items && args.items.length > 0 ? mapWarehouseItemsToOrderLines(held as unknown as OrderForPush, args.items, { componentSkuByProduct, componentAliasesByProduct }) : null
    const record = mapped && Object.keys(mapped.record).length > 0 ? mapped.record : null
    // THE AMEND PASS IS MADE DUE ONLY WHEN THE MAPPING SHOWS A REAL DIFFERENCE (a line that does not match, a kit whose units changed, an item nothing explains) or the
    // warehouse's lines are unknown: the push stamp is then set just before the order's last change. The amendment is built from IMS's current lines and diffed against
    // the live items. When the mapping agrees the stamp is the read time, as before (nothing is written to an order that already matches).
    // Known limit of a forced amendment: it also re-posts the order header and re-selects the courier (an adopted link has no recorded courier form), so a courier or
    // address a warehouse user corrected in the warehouse since the lost create is overwritten.
    const changedBefore = fresh.updatedAt ? new Date(fresh.updatedAt.getTime() - 1) : readAt
    const forceAmend = mapped === null || mapped.differs
    const pushedAt = forceAmend && changedBefore < readAt ? changedBefore : readAt
    // The item snapshot is trusted only when the lines were read from a non-merged order and every item was matched to a line of this order; otherwise it is left
    // untrusted (the amendment that follows rewrites it from a read-back).
    const itemsTrusted = !!args.items && args.items.length > 0 && (mapped?.unmapped.length ?? 0) === 0
    const bound = await tx.wmsOrderPushLink.updateMany({
      where: { id: args.linkId, ...args.where },
      data: {
        ...toDbLinkWrite({
          state: 'PENDING_VERIFY' as const, externalOrderId: args.externalOrderId, externalOrderNumber: args.externalOrderNumber,
          pushWarehouseId: fresh.shipFromWarehouseId ?? null, attempts: 0, pushedAt, lastError: null, lastAttemptAt: args.at, cancelledAt: null,
          // The lines are the WAREHOUSE's (mapped above); an earlier record described a different warehouse order. None readable: no record, the flag decides.
          sentLineSkus: record, ...RESET_DISPATCH_FAILURES,
        }),
        lineSnapshotUnsafeAt: itemsTrusted ? null : readAt, lineSnapshotToken: null, amendLeaseOwner: null, amendLeaseExpiresAt: null,
      },
    })
    if (bound.count === 0) return null
    await tx.wmsOrderPushItem.deleteMany({ where: { linkId: args.linkId } })
    if (itemsTrusted) {
      await tx.wmsOrderPushItem.createMany({
        data: args.items!.map((item) => ({ linkId: args.linkId, externalOrderId: args.externalOrderId, externalItemId: item.externalItemId, sku: item.sku, quantity: item.quantity })),
        skipDuplicates: true,
      })
    }
    // The standing row is written in THIS transaction: a failure to write it rolls the bind back (the link stays parked and is bound again by the next sweep).
    if ((mapped?.unmapped.length ?? 0) > 0) await recordRefusedAction(tx, unmappedAdoptedItemsRefusal(link.orderId, fresh.orderNumber ?? null, mapped!.unmapped, args.at))
    return { mapped, recorded: record !== null }
  })
  if (!result) return { bound: false, recorded: false, differs: false, unmapped: [] }
  return { bound: true, recorded: result.recorded, differs: result.mapped?.differs ?? false, unmapped: result.mapped?.unmapped ?? [] }
}

/**
 * The push sweep has recorded the real warehouse order id on a link. A hand-linked order's operator task raised while that id was unknown (a create in flight)
 * is pointed at it now, under the order lock, in its own transaction AFTER the link write: it is best effort and can never undo a recorded create.
 */
async function healHandLinkedTasksAfterIdRecorded(orderId: string, externalOrderId: string | null | undefined): Promise<void> {
  if (!externalOrderId) return
  try {
    const { healHandLinkedWarehouseIdTasks } = await import('@/lib/connectors/woocommerce/sync/hand-link')
    await healHandLinkedWarehouseIdTasks(orderId)
  } catch (error) {
    const reason = scrubWmsError(error, 'write failed')
    console.error(`[wms-order-push] could not point the hand-linked warehouse task of ${orderId} at the recorded warehouse id: ${reason}`)
    // Visible to the operator, not console only: the task is still raised (it names the order reference to search by), only its warehouse id was not updated.
    // The activity write is guarded as a whole (module load included): a failure here must not reach the caller's "could not look up link" handler, which would name the wrong cause.
    try {
      const { logActivity } = await import('@/lib/activity-log')
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'wms_hand_linked_task_heal_failed', tag: 'sync', level: 'WARNING',
        description: `The warehouse task for this hand-linked order could not be pointed at the warehouse order id that was just recorded (${reason}). The task is still open: search the warehouse system by the order reference.`,
        metadata: { externalOrderId },
        resolveUser: false,
      })
    } catch { /* the activity log is best effort too: the console line above already names the failure */ }
  }
}

async function healHandLinkedTasksAfterLinkIdRecorded(linkId: string, externalOrderId: string): Promise<void> {
  // The link write has COMMITTED by now: the order lookup is part of the best-effort heal, so a read error here (a pool timeout, a dropped connection) is logged and
  // swallowed instead of making the caller report a committed bind or compare-and-set as failed (which would lose the adoption audit).
  try {
    const link = await db.wmsOrderPushLink.findUnique({ where: { id: linkId }, select: { orderId: true } })
    if (link) await healHandLinkedTasksAfterIdRecorded(link.orderId, externalOrderId)
  } catch (error) {
    const reason = scrubWmsError(error, 'read failed')
    console.error(`[wms-order-push] could not look up link ${linkId} to point its hand-linked warehouse task at the recorded warehouse id: ${reason}`)
    // Visible to the operator too (the order is unknown here, so the entry is system-level), matching the inner heal path.
    try {
      const { logActivity } = await import('@/lib/activity-log')
      await logActivity({
        entityType: 'SYSTEM', entityId: linkId, action: 'wms_hand_linked_task_heal_failed', tag: 'sync', level: 'WARNING',
        description: `A hand-linked order's warehouse task may not have been pointed at the warehouse order id that was just recorded: the order could not be looked up (${reason}). If the task still says the warehouse id is not yet known, search the warehouse system by the order reference.`,
        metadata: { linkId, externalOrderId },
        resolveUser: false,
      })
    } catch { /* the activity log is best effort too */ }
  }
}

export function createPrismaWmsOrderPushPort(): WmsOrderPushPort {
  /** The remap option for one connector, only while the `wms_sku_rename_remap_enabled` setting is on (create and amendment loads alike). */
  const remapOptions = async (connector: string | undefined): Promise<{ remapForConnector?: string }> => (connector && await isSkuRenameRemapEnabled() ? { remapForConnector: connector } : {})
  return {
    activeBindings: (connector) =>
      db.externalWmsBinding.findMany({
        where: { connector, active: true, connection: { active: true } },
        select: { warehouseId: true, externalWarehouseId: true },
      }),
    releasableHeldOrders: (connector, limit, paidNotBefore) =>
      db.wmsOrderPushLink.findMany({
        where: {
          connector,
          state: 'HELD',
          // o3d-2k5r r6: the SHARED create fences, spread rather than restated. A release puts the
          // order straight into the create queue, so anything createCandidates would refuse must
          // not be released — including the withdrawal fences (o3d-e1yb), which are the reason a
          // rejected withdrawal returning the storefront order to a ready status must not put the
          // goods back on the pick line. The bound-warehouse half is deliberately absent: the
          // create pass re-checks it, and an unbound warehouse is a reason not to CREATE, not a
          // reason to keep a cancelled warehouse order's id on the link.
          order: paidNotBefore ? { ...WMS_CREATE_ELIGIBLE_ORDER_FENCES, paidAt: { not: null, gte: paidNotBefore } } : WMS_CREATE_ELIGIBLE_ORDER_FENCES,
        },
        // cancelledAt is the affirmative remote-cancellation evidence and the order reference is
        // what the fallback probe is asked about — see WmsPushReleasableLink.
        select: {
          id: true, orderId: true, externalOrderId: true, cancelledAt: true,
          order: { select: { id: true, orderNumber: true, externalOrderNumber: true, paidAt: true } },
        },
        take: limit,
      }),
    heldCreateCursor: {
      async read() {
        const row = await db.setting.findUnique({ where: { key: HELD_CREATE_CURSOR_KEY }, select: { value: true } })
        return row?.value ? row.value : null
      },
      async write(afterId) {
        if (afterId === null) await db.setting.deleteMany({ where: { key: HELD_CREATE_CURSOR_KEY } })
        else await db.setting.upsert({ where: { key: HELD_CREATE_CURSOR_KEY }, create: { key: HELD_CREATE_CURSOR_KEY, value: afterId }, update: { value: afterId } })
      },
    },
    async createCandidates(connector, boundWarehouseIds, limit, paidNotBefore, rotation) {
      const where = {
        // o3d-2k5r r6: THE predicate, from lib/domain/wms/create-eligibility.ts. This query is
        // the definition of "the sweep will create a warehouse order for this", and four other
        // readers have to agree with it; the last one written by hand agreed with half of it.
        ...wmsCreateEligibleOrderWhere(boundWarehouseIds, paidNotBefore),
        OR: [{ wmsOrderPush: { is: null } }, { wmsOrderPush: { state: 'PENDING_CREATE' as const } }],
      }
      const select = { ...ORDER_PUSH_SELECT, shipFromWarehouseId: true, wmsOrderPush: { select: { attempts: true, dispatchedCallFloor: true } } }
      const shape = (rows: Array<{ wmsOrderPush: { attempts: number; dispatchedCallFloor: number } | null } & Record<string, unknown>>) => (
        rows.map(({ wmsOrderPush, ...order }) => ({ ...order, pushAttempts: wmsOrderPush?.attempts ?? 0, pushDispatchedCallFloor: wmsOrderPush?.dispatchedCallFloor ?? 0 }))
      )
      if (rotation) {
        // Held walk: id order from the cursor. A short page ends the walk and the sweep clears the cursor, so the next tick starts at the head.
        const tail = await db.salesOrder.findMany({ where: { AND: [where, rotation.afterId ? { id: { gt: rotation.afterId } } : {}] }, select, take: limit, orderBy: { id: 'asc' } })
        return await withPreShipped(db, await withSkuRenameHolds(db, shape(tail as never) as unknown as Array<{ id: string; lines: CandidateLine[] }>, undefined, await remapOptions(connector))) as never
      }
      // Flag OFF only: orders the create guard refused as mixed rotate out of the queue (see SPAN_REFUSAL_RECHECK_MS), so they cannot starve the orders behind them.
      let excluded: string[] = []
      if (!(await isMixedWarehousePushEnabled())) {
        try {
          const open = await db.refusedAction.findMany({
            where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, action: 'WMS_ORDER_CREATE', gate: 'WMS_ORDER_SPANS_WAREHOUSES', resolvedAt: null },
            select: { entityId: true, lastSeenAt: true },
          })
          if (open.length > 0) {
            const writes = await db.orderAllocation.groupBy({ by: ['orderId'], where: { orderId: { in: open.map((row) => row.entityId) } }, _max: { updatedAt: true } })
            const latest = new Map(writes.flatMap((row) => (row._max.updatedAt ? [[row.orderId, row._max.updatedAt] as const] : [])))
            excluded = spanRefusalExclusions(open, latest, new Date())
          }
        } catch (exclusionError) {
          // Never stops the create pass: without the exclusion the queue is development's.
          console.error(`[wms-order-push] could not read the refused mixed-warehouse orders; not rotating them out this sweep: ${scrubWmsError(exclusionError, 'read failed')}`)
        }
      }
      const rows = await db.salesOrder.findMany({ where: excluded.length > 0 ? { AND: [where, { id: { notIn: excluded } }] } : where, select, take: limit, orderBy: { updatedAt: 'asc' } })
      return await withPreShipped(db, await withSkuRenameHolds(db, rows.map(({ wmsOrderPush, ...order }) => ({ ...order, pushAttempts: wmsOrderPush?.attempts ?? 0, pushDispatchedCallFloor: wmsOrderPush?.dispatchedCallFloor ?? 0 })), undefined, await remapOptions(connector))) as never
    },
    async claimForCreate(orderId, connector, attemptedAt, paidNotBefore) {
      // o3d-1izw — THE WRITE-SITE GUARD. This transaction is the one that mints AMBIGUOUS_CREATE,
      // and on a database without that enum value Postgres rejects it, rolls the transaction back
      // and leaves the order neither claimed nor parked — so the next sweep reaches the same link
      // and repeats the same unattributable driver error, for ever. Asked here (and not only in
      // the sweep's preflight) because this port is reachable from any composition, and a raw
      // `invalid input value for enum` is not a diagnosis.
      await assertWmsPushStateSchemaReady()
      return db.$transaction(async (tx) => {
        // Same row lock deleteSalesOrder takes — this is what makes the claim and the
        // delete mutually exclusive rather than merely racing.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
        if (locked.length === 0) return 'SKIPPED'
        // o3d-e1yb [wdraw]: re-check UNDER THE LOCK. The candidate query ran
        // earlier, and a withdrawal request can land between the two — the
        // marker is written under this same lock, so checking it here is what
        // makes the two mutually exclusive rather than merely racing.
        const fresh = await tx.salesOrder.findUnique({
          where: { id: orderId },
          // orderNumber/externalOrderNumber are read for the PARK's operator-facing refusal: it
          // names the reference a person will search the WMS for, and the sales order id is not it.
          select: { withdrawalHoldAt: true, withdrawalApprovedAt: true, orderNumber: true, externalOrderNumber: true, paidAt: true },
        })
        if (fresh?.withdrawalHoldAt || fresh?.withdrawalApprovedAt) return 'SKIPPED'
        // The ownership boundary, re-proved on the CURRENT paid time under the lock (see the sweep). Before any write.
        // The floor the caller took (when its pass began) AND the floor of this moment, the later of the two: a live-from instant that has moved
        // since is honoured here, under the lock, without the caller having to pass it again.
        const floorNow = wmsCreateObligationFloor(connector)
        const claimFloor = paidNotBefore && floorNow ? (floorNow.getTime() > paidNotBefore.getTime() ? floorNow : paidNotBefore) : (paidNotBefore ?? floorNow)
        if (claimFloor && wmsPaidBeforeCreateFloor(fresh?.paidAt, claimFloor)) return 'REFUSED_PRE_CUTOVER'
        // The shared create-eligibility fences (paid, ready, not fully refunded, no payment shortfall, withdrawal, settled-outside-IMS),
        // re-proved under the lock: selection and claim cannot drift. A shortfall UPDATE or a full payment reversal (which clears paidAt)
        // takes this row's lock, so it serialises with this claim. The floor above keeps its own refusal for orders it applies to.
        const stillEligible = await tx.salesOrder.findFirst({ where: { id: orderId, ...WMS_CREATE_ELIGIBLE_ORDER_FENCES }, select: { id: true } })
        if (!stillEligible) return 'SKIPPED'
        // A hand-linked order with an OPEN cancelled/withdrawn row is held until an operator marks it handled. The row is written under this same order lock, so a
        // row committed between the sweep's fence read and this claim is seen here: the two are mutually exclusive rather than racing.
        const handLinkedStatusHold = await tx.shoppingSyncLog.findFirst({ where: { ...wcHandLinkedStatusWhere(), entityId: orderId }, select: { id: true } })
        if (handLinkedStatusHold) return 'SKIPPED'

        // o3d-d82p: a live WooCommerce withdrawal SUPPRESSION is a fulfilment
        // fence in its own right, not just an ingestion guard.
        //
        // The IMS markers are written by the withdrawal handler, so an order
        // whose withdrawal is known to the storefront but has not yet been
        // applied here — a missed or delayed webhook, an import that raced a
        // resubmission — carries neither marker. This sweep runs every 10
        // minutes and the withdrawal sweep every 15, so checking only the
        // markers leaves a window in which a withdrawn order is pushed to the
        // warehouse. The tombstone is the durable record that the storefront
        // knows something we may not, so refuse the claim while it exists.
        //
        // Deliberately includes a RETIRED (soft-deleted) row inside its fence
        // grace. Retirement and the end of the fence must not be the same
        // instant, or a resubmission landing between the final live read and
        // the retirement — with its webhook missed — leaves the order
        // immediately pushable. The cost is that a legitimately rejected
        // withdrawal delays the WMS push by up to the grace window; that is
        // the intended trade.
        const link = await tx.shoppingOrderLink.findFirst({
          where: { orderId, connector: 'woocommerce' },
          select: { externalOrderId: true, handLinked: true },
        })
        // A hand-linked order is the operator's own: a withdrawal tombstone for the refused WooCommerce order never gates its push.
        if (link && !link.handLinked) {
          const suppressed = await tx.wcWithdrawalSuppression.findUnique({
            where: {
              connector_externalOrderId: { connector: 'woocommerce', externalOrderId: link.externalOrderId },
            },
            select: { retiredAt: true, pushProofToken: true, verifiedSafeUntil: true },
          })
          if (suppressed) {
            // A live row refuses outright. A RETIRED one is allowed only on a
            // single-use proof minted by the by-ID WooCommerce read taken
            // immediately before this claim — CONSUMED here under the lock, so
            // no other attempt can ride on it.
            if (!suppressed.retiredAt) return 'SKIPPED'
            if (!suppressed.pushProofToken) return 'SKIPPED'
            if (!suppressed.verifiedSafeUntil || suppressed.verifiedSafeUntil <= new Date()) return 'SKIPPED'
            const consumed = await tx.wcWithdrawalSuppression.updateMany({
              where: {
                connector: 'woocommerce',
                externalOrderId: link.externalOrderId,
                pushProofToken: suppressed.pushProofToken,
              },
              data: { pushProofToken: null, verifiedSafeUntil: null },
            })
            if (consumed.count === 0) return 'SKIPPED'
          }
        }

        const existing = await tx.wmsOrderPushLink.findUnique({
          where: { orderId },
          select: { state: true, dispatchedCallFloor: true, lastAttemptAt: true, firstClaimedAt: true },
        })
        // o3d-38gl: refuses while another worker's claim is still fresh. Without the lease,
        // PENDING_CREATE is merely a state that every waiting worker passes, and they all push.
        //
        // o3d-2k5r r4: and an EXPIRED claim is not granted either — it is parked, HERE, inside the
        // transaction that holds the order row lock and has just decided it is stale. Doing it in a
        // later statement would reopen the very race the lock closes: two sweeps could both read
        // PENDING_CREATE, both find it lapsed, and one of them could still be pushing while the
        // other wrote the park.
        const decision = decideCreateClaim(existing, attemptedAt)
        if (decision === 'SKIP') return 'SKIPPED'
        if (decision === 'PARK_AMBIGUOUS') {
          await tx.wmsOrderPushLink.updateMany({
            // Belt and braces under a lock that already serialises this: the park must not land on
            // a link some other writer moved between the read above and here.
            where: { orderId, state: 'PENDING_CREATE', lastAttemptAt: existing?.lastAttemptAt ?? null },
            data: {
              state: 'AMBIGUOUS_CREATE',
              // The same floor recordValidationFailure raises a converted claim to, and for exactly
              // the same reason: a claim exists only because a worker was about to call the WMS, so
              // floor 0 must stop reading as "no call was ever dispatched" the moment we accept
              // that we will never learn the outcome. `attempts` is deliberately NOT touched: it is
              // the retry ladder, and a park that proves nothing was called must not spend a retry.
              dispatchedCallFloor: Math.max(existing?.dispatchedCallFloor ?? 0, AMBIGUOUS_DISPATCHED_CALL_FLOOR),
              lastError: wmsAmbiguousCreateRefusal(connector, wmsPushOrderReference({ id: orderId, orderNumber: fresh?.orderNumber ?? null, externalOrderNumber: fresh?.externalOrderNumber ?? null })),
              lastAttemptAt: attemptedAt,
            },
          })
          return 'PARKED_AMBIGUOUS'
        }
        await tx.wmsOrderPushLink.upsert({
          where: { orderId },
          // The durable claim history: this binary stamps the first claim (before any request can leave) and marks the row tracked at creation.
          create: { orderId, connector, state: 'PENDING_CREATE', lastAttemptAt: attemptedAt, claimHistoryTracked: true, firstClaimedAt: attemptedAt },
          // ONE statement: the database forfeits the history of any claim that does not stamp itself (see the migration), so the stamp must be written
          // by the very statement that moves lastAttemptAt.
          update: { lastAttemptAt: attemptedAt, ...(existing?.firstClaimedAt ? {} : { firstClaimedAt: attemptedAt }) },
        })
        return 'CLAIMED'
      })
    },
    async recordValidationFailure(orderId, connector, error, attemptedAt) {
      return db.$transaction(async (tx) => {
        // The same row lock deleteSalesOrder and claimForCreate take — this is what makes the
        // disposition and the delete (or a concurrent claim) serialise rather than merely race.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
        if (locked.length === 0) return false
        const existing = await tx.wmsOrderPushLink.findUnique({
          where: { orderId },
          select: { state: true, dispatchedCallFloor: true, lastAttemptAt: true },
        })
        // o3d-2k5r: ONE predicate, and deliberately THE CLAIM'S OWN. It answers both questions
        // this write has to get right, and an earlier version asked them separately — a state
        // check that shouldGrantCreateClaim already subsumes, which no test could ever fail.
        //
        //  1. Has the link MOVED ON? Any state other than PENDING_CREATE (SYNCED, PENDING_VERIFY,
        //     DEAD_LETTER, HELD, CANCELLED) belongs to a worker that has already talked to the
        //     WMS. Stamping VALIDATION_FAILED over a SYNCED link keeps its externalOrderId while
        //     dropping the order out of the update, hold, cancel and dispatch passes — a live
        //     warehouse order with nothing watching it.
        //  2. Is a PENDING_CREATE claim still LIVE? The state alone cannot tell "a claim nobody is
        //     using" from "a worker is inside pushOrder right now" — which is exactly why the
        //     claim gates on a lease. This write is a full state change plus a new lastAttemptAt,
        //     so on a fresh claim it would overwrite a live push AND move its lease clock forward.
        //     The cron rate-limits sweeps but does not serialise them, so overlapping passes are
        //     the designed-for case, not a freak race.
        //
        // The caller already treats false as "another worker owns this" and simply re-checks the
        // order next sweep.
        // o3d-2k5r r4: the DISPOSITION predicate, not the claim's. They diverged when an expired
        // claim stopped being claimable: this write sends nothing, so it may still convert a lapsed
        // claim (that conversion is what marks the disposition AMBIGUOUS). What it must never do is
        // land on a link that has moved on, or on a claim whose holder is still inside pushOrder.
        if (existing && !mayDisposeCreateClaim(existing, attemptedAt)) return false
        await tx.wmsOrderPushLink.upsert({
          where: { orderId },
          // CREATED here = provably pre-call: no link existed, so no worker had claimed the order
          // and pushOrder cannot have been invoked. floor 0 is the hard-delete guard's proof,
          // and this branch is the ONLY writer entitled to mint it (see provesNoRemoteWmsCall).
          create: { orderId, connector, state: 'VALIDATION_FAILED', attempts: 0, dispatchedCallFloor: NO_REMOTE_WMS_CALL_COLUMNS.dispatchedCallFloor, lastError: error, lastAttemptAt: attemptedAt, claimHistoryTracked: true },
          // CONVERTED from an EXPIRED claim = AMBIGUOUS. The claim was written immediately before
          // a pushOrder call; the increment that would have recorded that call lives in a catch
          // whose own write is `.catch(() => {})` and which does not run at all if the worker was
          // killed. So a pre-existing claim still sitting at floor 0 means "a call was
          // dispatched and we never learned the outcome". Raising the floor to
          // AMBIGUOUS_DISPATCHED_CALL_FLOOR is what stops the guard reading that silence as proof
          // and hard-deleting an order the warehouse may be picking. `attempts` is left alone: it
          // is the retry ladder, and this conversion must not spend one.
          update: {
            state: 'VALIDATION_FAILED',
            dispatchedCallFloor: Math.max(existing?.dispatchedCallFloor ?? 0, AMBIGUOUS_DISPATCHED_CALL_FLOOR),
            lastError: error,
            lastAttemptAt: attemptedAt,
          },
        })
        return true
      })
    },
    async verifiableLinks(connector, limit) {
      const rows = await db.wmsOrderPushLink.findMany({
        where: { connector, state: 'PENDING_VERIFY', externalOrderId: { not: null } },
        select: {
          id: true, orderId: true, externalOrderId: true, attempts: true, lastError: true, courierPending: true, courierTaskService: true, courierTaskEpisode: true, pushedAt: true,
          order: { select: { orderNumber: true, externalOrderNumber: true, shippingService: true } },
        },
        take: limit,
        // Least-recently-ATTEMPTED first (o3d-bjc.8). An `unknown` verdict leaves
        // the row otherwise untouched, so a pushedAt ordering would re-select the
        // same permanently-unknown head batch every sweep and no newer link would
        // ever be verified — its live WMS order then stays out of the update,
        // dispatch and reconcile paths indefinitely.
        orderBy: [{ lastAttemptAt: { sort: 'asc', nulls: 'first' } }, { pushedAt: 'asc' }],
      })
      return rows.map((row) => ({
        id: row.id,
        orderId: row.orderId,
        externalOrderId: row.externalOrderId,
        // What buildPushInput sent as OrderNumber (wmsPushOrderReference), so the order verified is the one created.
        orderNumber: row.order ? wmsPushOrderReference({ id: row.orderId, orderNumber: row.order.orderNumber, externalOrderNumber: row.order.externalOrderNumber }) : null,
        // What buildPushInput sends as ExternalOrderReference.
        externalReference: row.orderId,
        verifyAttempts: row.attempts,
        lastError: row.lastError,
        courierPending: row.courierPending,
        courierTaskService: row.courierTaskService,
        courierTaskEpisode: row.courierTaskEpisode,
        pushedAt: row.pushedAt,
        shippingService: row.order?.shippingService ?? null,
      }))
    },
    async updatableLinks(connector, limit, changedNotBefore, clock) {
      // "order changed since push" is a two-column comparison Prisma can't express.
      const floorIso = changedNotBefore ? changedNotBefore.toISOString() : null
      const scopeOn = await isMixedWarehousePushEnabled()
      const heldRetryBeforeIso = new Date((clock ?? new Date()).getTime() - HELD_AMEND_BACKOFF_MS).toISOString()
      const dueRows = await db.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM (
        SELECT l.id, o."updatedAt" AS o_updated,
          -- HELD = the last attempt ended in the clean items-held outcome (see HELD_ITEMS_ERROR_PREFIX) and nothing has changed since it: the order not edited after
          -- that attempt, and no scope mark written after it. A held link with a newer change is an ordinary amendment and is not backed off or queued behind.
          COALESCE(l.header_applied_digest IS NOT NULL
            AND l."lastAttemptAt" IS NOT NULL
            AND left(l."lastError", ${HELD_ITEMS_ERROR_PREFIX.length}::int) = ${HELD_ITEMS_ERROR_PREFIX}
            AND o."updatedAt" <= l."lastAttemptAt"
            AND NOT ((${scopeOn}::boolean OR l.scope_mode::text = 'MIXED') AND l.scope_dirty_at IS NOT NULL AND COALESCE(l.scope_frozen_reason, '') <> 'NOT_NEW' AND l.scope_dirty_at > l."lastAttemptAt")
          , false) AS held,
          l."lastAttemptAt" AS last_attempt
        FROM wms_order_push_links l
        JOIN sales_orders o ON o.id = l."orderId"
        WHERE l.connector = ${connector}
          AND l.state::text = 'SYNCED'
          AND l."externalOrderId" IS NOT NULL
          -- A settled warehouse part (mixed-warehouse scope) is never amended: it has already left.
          AND l.despatch_settled_at IS NULL
          AND (
            o.status::text IN ('PROCESSING', 'ALLOCATED')
            -- A MIXED link whose scope a writer marked dirty is still examined once the order has shipped (the other warehouse may have shipped everything):
            -- an EMPTY scope must still be recorded and raised while the warehouse order is New. Only the scope check runs for it (see the amend pass).
            OR (l.scope_mode::text = 'MIXED' AND l.scope_dirty_at IS NOT NULL AND o.status::text IN ('SHIPPED', 'COMPLETED', 'DELIVERED'))
          )
          AND o."refundStatus"::text <> 'FULL'
          -- An order on MERGE HOLD in the warehouse is not amended: the change is shown on Exceptions as "act in" the warehouse system (merge-hold.ts).
          AND NOT EXISTS (SELECT 1 FROM wms_merge_holds h WHERE h.order_id = l."orderId" AND h.state::text IN ('HOLDING', 'HELD', 'UNKNOWN'))
          -- A transfer moved this order's stock while the warehouse holds it: a person changes it there, IMS does not amend it (moved-stock-hold.ts).
          AND NOT EXISTS (SELECT 1 FROM wms_operator_tasks t WHERE t.order_id = l."orderId" AND t.reason::text = 'STOCK_MOVED' AND t.status::text = 'OPEN')
          AND (
            o."updatedAt" > COALESCE(l."pushedAt", to_timestamp(0))
            -- An allocation / shipment writer marked the scope dirty (only read while the mixed-warehouse feature is on; a change the warehouse
            -- already refused as past NEW is frozen and not re-selected).
            OR ((${scopeOn}::boolean OR l.scope_mode::text = 'MIXED') AND l.scope_dirty_at IS NOT NULL AND COALESCE(l.scope_frozen_reason, '') <> 'NOT_NEW')
          )
          AND (${floorIso}::text IS NULL OR o."updatedAt" >= (${floorIso}::timestamptz AT TIME ZONE 'UTC'))
        ) due
        -- Amendments that are not held keep their order (oldest change first); held links queue behind them, least recently attempted first, so they can never
        -- starve the others. A held link is backed off: no warehouse reads for it until its backoff expires (the retry is how a bundle that now exists is picked up).
        WHERE NOT held OR last_attempt <= (${heldRetryBeforeIso}::timestamptz AT TIME ZONE 'UTC')
        ORDER BY held ASC,
          CASE WHEN held THEN COALESCE(last_attempt, to_timestamp(0)) END ASC NULLS FIRST,
          o_updated ASC
        LIMIT ${limit}
      `
      const dueIds = dueRows.map((row) => row.id)
      if (!dueIds.length) return []
      const links = await db.wmsOrderPushLink.findMany({
        where: { id: { in: dueIds } },
        select: { id: true, externalOrderId: true, courierTaskService: true, courierTaskEpisode: true, pushedAt: true, courierForm: true, courierFormName: true, amendNoticeAt: true, headerAppliedDigest: true, pushWarehouseId: true, sentLineSkus: true, scopeMode: true, scopeHash: true, scopeDirtyAt: true, scopeFrozenAt: true, scopeFrozenReason: true, order: { select: { ...ORDER_PUSH_SELECT, shipFromWarehouseId: true, updatedAt: true, status: true } } },
      })
      // A mixed-warehouse amendment is sent to the link's push warehouse, which is the warehouse whose rename row holds it.
      const sentTo = new Map(links.map((link) => [link.order.id, link.scopeMode === 'MIXED' ? (link.pushWarehouseId ?? link.order.shipFromWarehouseId) : link.order.shipFromWarehouseId]))
      const heldOrders = await withPreShipped(db, await withSkuRenameHolds(db, links.map((link) => link.order), (order) => sentTo.get(order.id), await remapOptions(connector)))
      // The SKUs sent are the link's record: the amendment is built from them whatever the remap setting is now.
      return links.map(({ sentLineSkus, ...link }, index) => ({ ...link, order: { ...heldOrders[index]!, sentSkuByLine: parseSentLineSkus(sentLineSkus) } }))
    },
    async revalidatableLinks(connector, boundWarehouseIds, limit, paidNotBefore) {
      // o3d-92fu. The order predicate is deliberately IDENTICAL to createCandidates', because
      // this pass's only outcome is "put it back in that queue": promoting an order that
      // createCandidates would not accept would park it in PENDING_CREATE, which the
      // hard-delete guard blocks on — silently re-closing the door this issue opened, for an
      // order that provably never reached the WMS.
      //
      // o3d-2k5r r2: AND the same columns the core's re-queue guard reads, spread from the
      // SHARED CONSTANT rather than restated — a link carrying a WMS id or a push stamp must
      // not merely be skipped in the core, it must not occupy a slot in the bounded batch at
      // all. Nothing in this pass re-stamps a skipped link, and the ordering is
      // `lastAttemptAt asc nulls first`, so a handful of permanently-unpromotable links would
      // sit at the head of the queue every sweep and starve the promotable tail behind them.
      // Such a link is not silently dropped. It stays parked as VALIDATION_FAILED and is listed
      // by the sync-exceptions inbox, whose BLOCKED_WMS_PUSH_STATES includes VALIDATION_FAILED
      // precisely so a state nothing retries on its own cannot become an invisible
      // non-delivery. And `total` then counts only what this pass can act on, which is what the
      // overflow notice claims it counts.
      const where = {
        connector,
        state: 'VALIDATION_FAILED',
        ...NO_WMS_ORDER_COLUMNS,
        order: wmsCreateEligibleOrderWhere(boundWarehouseIds, paidNotBefore),
      } satisfies Prisma.WmsOrderPushLinkWhereInput
      const [rows, total] = await Promise.all([
        db.wmsOrderPushLink.findMany({
          where,
          select: {
            id: true, orderId: true, lastError: true, attempts: true, dispatchedCallFloor: true,
            // Carried even though the where-clause already filters on them, so the core decides
            // with the shared predicate instead of trusting THIS port to have filtered.
            pushedAt: true, externalOrderId: true,
            order: { select: { ...ORDER_PUSH_SELECT, shipFromWarehouseId: true } },
          },
          take: limit,
          // Least-recently-CHECKED first, so a backlog larger than batchSize rotates through
          // instead of the same head batch being re-checked every sweep while the tail is
          // never revisited (the same failure verifiableLinks documents).
          orderBy: [{ lastAttemptAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }],
        }),
        // The TRUE total, so the sweep can say what it did not get to this tick.
        db.wmsOrderPushLink.count({ where }),
      ])
      const heldOrders = await withPreShipped(db, await withSkuRenameHolds(db, rows.map((row) => row.order), undefined, await remapOptions(connector)))
      return { links: rows.map((row, index) => ({ ...row, order: heldOrders[index]! })), total }
    },
    async ambiguousCreateLinks(connector, boundWarehouseIds, limit, paidNotBefore) {
      // o3d-2k5r r4. Same order predicate as createCandidates', for the reason revalidatableLinks
      // states: this pass's only outcome is "put it back in that queue", so anything that query
      // would refuse must not be promoted into PENDING_CREATE here.
      //
      // And the same NO_WMS_ORDER_COLUMNS filter, spread from the shared constant: a parked link
      // that somehow carries a WMS id or a push stamp can never be re-queued, so it must not occupy
      // a slot in the bounded batch either — the ordering is `lastAttemptAt asc nulls first`, and a
      // permanently-unpromotable head would starve the tail behind it every sweep. Such a link is
      // still visible: AMBIGUOUS_CREATE is one of the sync-exceptions inbox's blocked states.
      const where = {
        connector,
        state: 'AMBIGUOUS_CREATE',
        ...NO_WMS_ORDER_COLUMNS,
        order: wmsCreateEligibleOrderWhere(boundWarehouseIds, paidNotBefore),
      } satisfies Prisma.WmsOrderPushLinkWhereInput
      const [rows, total] = await Promise.all([
        db.wmsOrderPushLink.findMany({
          where,
          select: {
            id: true, orderId: true, lastError: true, attempts: true, dispatchedCallFloor: true,
            pushedAt: true, externalOrderId: true,
            order: { select: { ...ORDER_PUSH_SELECT, shipFromWarehouseId: true } },
          },
          take: limit,
          orderBy: [{ lastAttemptAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }],
        }),
        db.wmsOrderPushLink.count({ where }),
      ])
      const heldOrders = await withPreShipped(db, await withSkuRenameHolds(db, rows.map((row) => row.order), undefined, await remapOptions(connector)))
      return { links: rows.map((row, index) => ({ ...row, order: heldOrders[index]! })), total }
    },
    // o3d-bjc.8: PENDING_VERIFY is deliberately NOT cancellable or holdable.
    // The tempting argument is urgency — a cancelled order must not ship — but
    // the mechanism does not survive it: in the very case this state exists for
    // (the create landed under an id we did not record correctly) the scoped
    // lookup for that wrong id 404s, which cancelMintsoftOrder reports as
    // NOT_FOUND and the sweep records as a successful cancellation. IMS would
    // then show CANCELLED while the real order stayed live and shipped. The
    // verify pass runs FIRST, so a resolvable link is SYNCED within the same
    // tick; one that will not resolve is escalated to an operator instead.
    holdableLinks: (connector, limit) =>
      db.wmsOrderPushLink.findMany({
        // MERGED links are included (their survivor holds the goods); a link whose hold the WMS already refused carries a notice and is not retried.
        // despatchSettledAt: the warehouse's part has already left (mixed-warehouse scope; null while the feature is off): it is never held or cancelled there.
        // An order on MERGE HOLD in the warehouse is never cancelled for a withdrawal / IMS hold: a person decides (merge-hold.ts escalates it).
        where: { connector, state: { in: ['SYNCED', 'MERGED'] }, holdNoticeAt: null, despatchSettledAt: null, externalOrderId: { not: null }, order: { status: 'ON_HOLD', wmsMergeHolds: { none: { state: { in: ['HOLDING', 'HELD', 'UNKNOWN'] } } } } },
        select: { id: true, orderId: true, externalOrderId: true, externalOrderNumber: true, attempts: true, state: true },
        take: limit,
      }) as Promise<WmsPushLinkRef[]>,
    cancellableLinks: (connector, limit) =>
      db.wmsOrderPushLink.findMany({
        where: {
          connector,
          state: { in: ['SYNCED', 'MERGED'] },
          cancelNoticeAt: null,
          // The warehouse's part of a mixed-warehouse order has already despatched: a full refund or cancel of the order never cancels it there.
          despatchSettledAt: null,
          externalOrderId: { not: null },
          // ...and never cancelled while on merge hold (see the hold pass).
          AND: [{ order: { wmsMergeHolds: { none: { state: { in: ['HOLDING', 'HELD', 'UNKNOWN'] } } } } }],
          order: WMS_CANCELLABLE_ORDER_WHERE,
        },
        select: { id: true, orderId: true, externalOrderId: true, externalOrderNumber: true, attempts: true, state: true, order: { select: { orderNumber: true } } },
        take: limit,
      }).then((rows) => rows.map(({ order, ...link }) => ({ ...link, orderNumber: order.orderNumber })) as WmsPushLinkRef[]),
    async readOrderItems(linkId) {
      // A link whose ids are marked untrustworthy has no usable record: the merged-order removal then falls back to the notice.
      const mark = await db.wmsOrderPushLink.findUnique({ where: { id: linkId }, select: { lineSnapshotUnsafeAt: true, amendLeaseExpiresAt: true } })
      if (!mark || mark.lineSnapshotUnsafeAt || (mark.amendLeaseExpiresAt && mark.amendLeaseExpiresAt > new Date())) return []
      const rows = await db.wmsOrderPushItem.findMany({ where: { linkId }, orderBy: { createdAt: 'asc' } })
      return rows.map((row) => ({ externalItemId: row.externalItemId, sku: row.sku, quantity: row.quantity }))
    },
    async replaceOrderItems(orderId, externalOrderId, items, token) {
      await db.$transaction(async (tx) => {
        const link = await tx.wmsOrderPushLink.findUnique({ where: { orderId }, select: { id: true } })
        if (!link) return
        // COMPARE-AND-SET on the link still holding the token, taken FIRST so the row lock serialises overlapping amendments: a stale owner
        // (a newer amendment marked the link since) changes nothing and leaves the mark set. It also releases the lease. There is no
        // tokenless variant of this write.
        const won = await tx.wmsOrderPushLink.updateMany({
          where: { id: link.id, lineSnapshotToken: token },
          data: { lineSnapshotUnsafeAt: null, lineSnapshotToken: null, amendLeaseOwner: null, amendLeaseExpiresAt: null },
        })
        if (won.count === 0) return
        await tx.wmsOrderPushItem.deleteMany({ where: { linkId: link.id } })
        if (items.length > 0) {
          await tx.wmsOrderPushItem.createMany({
            data: items.map((item) => ({ linkId: link.id, externalOrderId, externalItemId: item.externalItemId, sku: item.sku, quantity: item.quantity })),
            skipDuplicates: true,
          })
        }
      })
    },
    async upsertCreatedLinkWithItems(orderId, create, update, externalOrderId, items) {
      await db.$transaction(async (tx) => {
        // A snapshot that is missing or empty is NOT "trusted and empty": the link is written with the untrusted-ids mark SET.
        const trusted = items !== null && items.length > 0
        const mark = { lineSnapshotUnsafeAt: trusted ? null : new Date(), lineSnapshotToken: null, amendLeaseOwner: null, amendLeaseExpiresAt: null }
        const link = await tx.wmsOrderPushLink.upsert({ where: { orderId }, create: { orderId, ...toDbLinkWrite(create), ...mark }, update: { ...toDbLinkWrite(update), ...mark }, select: { id: true } })
        await tx.wmsOrderPushItem.deleteMany({ where: { linkId: link.id } })
        if (trusted) {
          await tx.wmsOrderPushItem.createMany({
            data: items.map((item) => ({ linkId: link.id, externalOrderId, externalItemId: item.externalItemId, sku: item.sku, quantity: item.quantity })),
            skipDuplicates: true,
          })
        }
      })
      await healHandLinkedTasksAfterIdRecorded(orderId, externalOrderId)
    },
    async setLineIdsUnsafe(linkId, unsafe, token) {
      if (unsafe) {
        const fresh = randomUUID()
        const now = new Date()
        const current = await db.wmsOrderPushLink.findUnique({ where: { id: linkId }, select: { lineSnapshotUnsafeAt: true, lineSnapshotToken: true } })
        if (!current) return null
        const previousToken = current.lineSnapshotToken
        const wasUnsafe = current.lineSnapshotUnsafeAt !== null
        // The compare-and-set includes the mark as read, so `wasUnsafe` is what the row held at the instant the lease was won.
        const won = await db.wmsOrderPushLink.updateMany({
          where: {
            id: linkId,
            OR: [{ amendLeaseExpiresAt: null }, { amendLeaseExpiresAt: { lt: now } }],
            lineSnapshotUnsafeAt: wasUnsafe ? current.lineSnapshotUnsafeAt : null,
            lineSnapshotToken: previousToken,
          },
          data: { lineSnapshotUnsafeAt: wasUnsafe ? current.lineSnapshotUnsafeAt : now, lineSnapshotToken: fresh, amendLeaseOwner: fresh, amendLeaseExpiresAt: new Date(now.getTime() + AMEND_LEASE_TTL_MS) },
        })
        return won.count === 1 ? { token: fresh, wasUnsafe, previousToken } : null
      }
      await db.wmsOrderPushLink.updateMany({
        where: { id: linkId, lineSnapshotToken: token ?? '' },
        data: { lineSnapshotUnsafeAt: null, lineSnapshotToken: null, amendLeaseOwner: null, amendLeaseExpiresAt: null },
      })
      return { token: token ?? '', wasUnsafe: false }
    },
    async claimLineIdsForRemoval(linkId) {
      return db.$transaction(async (tx) => {
        // The link row is locked first, so an amendment taking the lease (a compare-and-set on the same row) is serialised with this claim.
        const rows = await tx.$queryRaw<Array<{ unsafe_at: Date | null; lease_expires_at: Date | null }>>`
          SELECT line_snapshot_unsafe_at AS unsafe_at, amend_lease_expires_at AS lease_expires_at FROM wms_order_push_links WHERE id = ${linkId} FOR UPDATE`
        const row = rows[0]
        if (!row) return { kind: 'UNTRUSTED' as const }
        const now = new Date()
        if (row.lease_expires_at && row.lease_expires_at > now) return { kind: 'LEASED' as const }
        if (row.unsafe_at) return { kind: 'UNTRUSTED' as const }
        const stored = await tx.wmsOrderPushItem.findMany({ where: { linkId }, orderBy: { createdAt: 'asc' } })
        if (stored.length === 0) return { kind: 'UNTRUSTED' as const }
        const token = randomUUID()
        await tx.wmsOrderPushLink.update({ where: { id: linkId }, data: { amendLeaseOwner: token, amendLeaseExpiresAt: new Date(now.getTime() + AMEND_LEASE_TTL_MS) } })
        return { kind: 'CLAIMED' as const, token, items: stored.map((r) => ({ externalItemId: r.externalItemId, sku: r.sku, quantity: r.quantity })) }
      })
    },
    async releaseAmendLease(linkId, token, restoreSnapshotToken) {
      // The snapshot token is restored in the SAME write as the lease release, and only while this owner still holds the lease (and the token it set).
      await db.wmsOrderPushLink.updateMany({
        where: { id: linkId, amendLeaseOwner: token },
        data: { amendLeaseOwner: null, amendLeaseExpiresAt: null, ...(restoreSnapshotToken !== undefined && { lineSnapshotToken: restoreSnapshotToken }) },
      })
    },
    async dropOrderItems(linkId, externalItemIds) {
      await db.wmsOrderPushItem.deleteMany({ where: { linkId, externalItemId: { in: externalItemIds } } })
    },
    async verifyWithdrawalFence(orderId) {
      const { verifyWithdrawalFenceForPush } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      return verifyWithdrawalFenceForPush(orderId)
    },
    async screenLiveWithdrawals(orderIds) {
      const { screenLiveWithdrawalsForPush } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      return screenLiveWithdrawalsForPush(orderIds)
    },
    async readLiveWithdrawal(orderId) {
      const { readLiveWithdrawalForOrder } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      return readLiveWithdrawalForOrder(orderId)
    },
    async readWithdrawalTombstone(orderId) {
      const { readStandingWithdrawalTombstone } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      return readStandingWithdrawalTombstone(orderId)
    },
    async readWithdrawalState(orderId) {
      return db.salesOrder.findUnique({
        where: { id: orderId },
        select: { withdrawalHoldAt: true, withdrawalApprovedAt: true },
      })
    },
    async updateLinkByOrder(orderId, data) {
      await db.wmsOrderPushLink.updateMany({ where: { orderId }, data: toDbLinkWrite(data) })
    },
    async upsertByOrder(orderId, create, update) {
      await db.wmsOrderPushLink.upsert({ where: { orderId }, create: { orderId, ...toDbLinkWrite(create) }, update: toDbLinkWrite(update) })
      await healHandLinkedTasksAfterIdRecorded(orderId, update.externalOrderId ?? create.externalOrderId)
    },
    async updateLink(id, data) {
      await db.wmsOrderPushLink.update({ where: { id }, data: toDbLinkWrite(data) })
    },
    async readOrderObligationTimes(orderId) {
      return db.salesOrder.findUnique({ where: { id: orderId }, select: { paidAt: true, createdAt: true } })
    },
    async loadMixedScope(orderId, wmsWarehouseId, linkIsMixed) {
      if (!linkIsMixed && !(await isMixedWarehousePushEnabled())) return null
      const { loadMixedScopeForOrder } = await import('@/lib/domain/wms/mixed-scope-loader')
      return loadMixedScopeForOrder(db, orderId, wmsWarehouseId)
    },
    async orderSpansWarehouses(orderId, wmsWarehouseId) {
      if (await isMixedWarehousePushEnabled()) return false
      const { orderHoldsGoodsElsewhere } = await import('@/lib/domain/wms/mixed-scope-loader')
      return orderHoldsGoodsElsewhere(db, orderId, wmsWarehouseId)
    },
    async loadRecordedMixedScope(orderId) {
      const { loadRecordedScopeForOrder } = await import('@/lib/domain/wms/mixed-scope-loader')
      return loadRecordedScopeForOrder(db, orderId)
    },
    async freezeMixedScope(orderId, readAt, at) {
      const { freezeScopeNotNew } = await import('@/lib/domain/wms/mixed-scope-record')
      await freezeScopeNotNew(db, orderId, readAt, at)
    },
    async recordMixedScope(orderId, scope, readAt) {
      const { recordMixedScopeOutcome } = await import('@/lib/domain/wms/mixed-scope-record')
      await recordMixedScopeOutcome(db, orderId, scope, readAt)
    },
    async reloadOrderForPush(orderId, sentToWarehouseId, connectorId, forAmendment) {
      const remap = await remapOptions(connectorId)
      return db.$transaction(async (tx) => {
        await lockSalesOrder(tx, orderId)
        const fresh = await tx.salesOrder.findUnique({ where: { id: orderId }, select: forAmendment ? { ...ORDER_PUSH_SELECT, updatedAt: true } : ORDER_PUSH_SELECT })
        if (!fresh) return null
        const [heldRead] = await withSkuRenameHolds(tx, [fresh], (order) => sentToWarehouseId ?? order.shipFromWarehouseId, remap)
        // The units shipped outside the warehouse, read under the same order lock as the payload's other fields.
        const [held] = await withPreShipped(tx, [heldRead!])
        // An amendment is built from the SKUs recorded as sent; a create never is (a re-created warehouse order is a fresh send). Explicit key: this
        // result is spread over the list read.
        const record = forAmendment ? await tx.wmsOrderPushLink.findUnique({ where: { orderId }, select: { sentLineSkus: true } }) : null
        return { ...held, sentSkuByLine: parseSentLineSkus(record?.sentLineSkus) } as unknown as Partial<OrderForPush>
      })
    },
    async updateLinkIfCreateClaimOwned(orderId, stamp, data) {
      const { count } = await db.wmsOrderPushLink.updateMany({
        where: { orderId, state: 'PENDING_CREATE', lastAttemptAt: stamp },
        data: toDbLinkWrite(data),
      })
      return count > 0
    },
    async clearStaleNotices(connector) {
      const hold = await db.wmsOrderPushLink.updateMany({
        where: { connector, holdNoticeAt: { not: null }, order: { status: { not: 'ON_HOLD' } } },
        data: { holdNoticeAt: null, holdNoticeCommentAt: null },
      })
      const cancel = await db.wmsOrderPushLink.updateMany({
        where: { connector, cancelNoticeAt: { not: null }, order: { NOT: WMS_CANCELLABLE_ORDER_WHERE } },
        data: { cancelNoticeAt: null, cancelNoticeCommentAt: null },
      })
      return hold.count + cancel.count
    },
    async recordRemovalNote(connector, note) {
      const key = removalNoteKey(connector, note.linkId, note.externalOrderId)
      const fresh: WmsRemovalNoteObligation = { id: randomUUID(), linkId: note.linkId, orderId: note.orderId, externalOrderId: note.externalOrderId, state: 'intended', items: note.items }
      // update: {} — an obligation already recorded (an interrupted removal retried) is left exactly as it was.
      await db.setting.upsert({ where: { key }, create: { key, value: serializeRemovalNote(fresh) }, update: {} })
      const row = await db.setting.findUnique({ where: { key }, select: { value: true } })
      const stored = row ? parseRemovalNote(row.value) : null
      if (!stored) throw new Error(`the removal note obligation for link ${note.linkId} could not be read back`)
      return stored
    },
    async readRemovalNote(connector, linkId, externalOrderId) {
      const row = await db.setting.findUnique({ where: { key: removalNoteKey(connector, linkId, externalOrderId) }, select: { value: true } })
      return row ? parseRemovalNote(row.value) : null
    },
    async updateRemovalNote(connector, linkId, externalOrderId, patch) {
      const key = removalNoteKey(connector, linkId, externalOrderId)
      return db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ value: string }>>`SELECT value FROM settings WHERE key = ${key} FOR UPDATE`
        const current = rows[0] ? parseRemovalNote(rows[0].value) : null
        if (!current) return false
        await tx.setting.update({ where: { key }, data: { value: serializeRemovalNote({ ...current, ...patch }) } })
        return true
      })
    },
    async pendingRemovalNotes(connector, limit) {
      // Rows whose operator task is already raised (a partial removal waiting on a person) are excluded IN THE QUERY (the flag is part of the
      // stored JSON, written compactly), so any number of them cannot crowd a newer obligation out of the batch. Unreadable rows are skipped by paging past them.
      const owed: WmsRemovalNoteObligation[] = []
      const pageSize = Math.max(limit, 1)
      for (let page = 0; page < 20 && owed.length < limit; page += 1) {
        const rows = await db.setting.findMany({
          where: { key: { startsWith: `${REMOVAL_NOTE_KEY_PREFIX}${connector}:` }, NOT: { value: { contains: '"taskRaised":true' } } },
          orderBy: [{ updatedAt: 'asc' }, { key: 'asc' }], skip: page * pageSize, take: pageSize, select: { value: true },
        })
        for (const row of rows) {
          const parsed = parseRemovalNote(row.value)
          if (parsed) { if (owed.length < limit) owed.push(parsed) }
          else console.error('[wms-order-push] an unreadable removal-note obligation was skipped')
        }
        if (rows.length < pageSize) break
      }
      return owed
    },
    async clearRemovalNote(connector, linkId, externalOrderId) {
      const { count } = await db.setting.deleteMany({ where: { key: removalNoteKey(connector, linkId, externalOrderId) } })
      return count > 0
    },
    async removalNoteContext(linkId) {
      const link = await db.wmsOrderPushLink.findUnique({
        where: { id: linkId },
        select: { state: true, externalOrderId: true, orderId: true, order: { select: { orderNumber: true, erasedAt: true } } },
      })
      if (!link) return null
      const cancellable = (await db.salesOrder.count({ where: { id: link.orderId, ...WMS_CANCELLABLE_ORDER_WHERE } })) > 0
      return { linkState: link.state, externalOrderId: link.externalOrderId, orderId: link.orderId, orderNumber: link.order.orderNumber, erased: link.order.erasedAt !== null, cancellable }
    },
    async raiseOperatorTask(task) {
      return raiseWmsOperatorTask(db, task)
    },
    async raiseRefundRemainderTasks(connector) {
      return raiseRefundRemainderTasks(connector)
    },
    async recordRefusedAction(input) {
      await recordRefusedAction(db, input)
    },
    async openAmendmentRefusals(connector, limit) {
      // ROTATION: the eligible rows (this connector, a live SYNCED link with a warehouse order id) are filtered BEFORE the limit, the least recently tried
      // come first (never tried first), and every row picked is stamped in the same statement, so a failed read or a persistent mismatch is retried in
      // turn and can never starve a newer refusal.
      const rows = await db.$queryRaw<Array<{ entity_id: string; intent: unknown; external_order_id: string }>>`
        WITH picked AS (
          SELECT r.id, l."externalOrderId" AS external_order_id
            FROM refused_actions r
            JOIN wms_order_push_links l ON l."orderId" = r.entity_id AND l.connector = ${connector} AND l.state::text = 'SYNCED' AND l."externalOrderId" IS NOT NULL
           WHERE r.entity_type = ${REFUSED_ACTION_ENTITY_SALES_ORDER} AND r.action = 'WMS_ORDER_AMEND' AND r.gate IN ('WMS_ORDER_NOT_NEW', 'WMS_ORDER_NOT_AMENDABLE') AND r.resolved_at IS NULL AND r.severity = 'HIGH'
           ORDER BY r.last_verified_at ASC NULLS FIRST, r.id ASC
           LIMIT ${limit}
             FOR UPDATE OF r SKIP LOCKED
        )
        UPDATE refused_actions r SET last_verified_at = (now() AT TIME ZONE 'UTC')
          FROM picked p WHERE r.id = p.id
        RETURNING r.entity_id, r.intent, p.external_order_id
      `
      return rows.flatMap((row) => {
        const intent = row.intent && typeof row.intent === 'object' && !Array.isArray(row.intent) ? (row.intent as { lines?: unknown }) : {}
        const lines = Array.isArray(intent.lines) ? intent.lines.flatMap((line) => (line && typeof (line as { sku?: unknown }).sku === 'string' ? [{ sku: (line as { sku: string }).sku, quantity: Number((line as { quantity?: unknown }).quantity) }] : [])) : []
        return lines.length > 0 ? [{ orderId: row.entity_id, externalOrderId: row.external_order_id, lines }] : []
      })
    },
    async resolveRefusedActions(orderId, action, gate, exceptGate) {
      await resolveRefusedActions(db, { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action, ...(gate ? { gate } : {}), ...(exceptGate ? { exceptGate } : {}) }, 'ACTION_SUCCEEDED')
    },
    async courierTasksDue(connector, limit) {
      const rows = await db.wmsOrderPushLink.findMany({
        where: { connector, state: 'SYNCED', externalOrderId: { not: null }, courierTaskService: { not: null } },
        select: { orderId: true, externalOrderId: true, externalOrderNumber: true, courierTaskService: true, courierTaskEpisode: true, pushedAt: true, order: { select: { orderNumber: true } } },
        orderBy: { updatedAt: 'asc' }, take: limit,
      })
      return rows.map((row) => ({ orderId: row.orderId, externalOrderId: row.externalOrderId as string, externalOrderNumber: row.externalOrderNumber, orderNumber: row.order.orderNumber, service: row.courierTaskService as string, pushedAt: row.pushedAt, courierTaskEpisode: row.courierTaskEpisode }))
    },
    async setCourierTaskDue(orderId, service, episode) {
      const { count } = await db.wmsOrderPushLink.updateMany({ where: { orderId, courierTaskService: null }, data: { courierTaskService: service, courierTaskEpisode: episode ?? null } })
      return count > 0
    },
    async clearCourierTaskDue(orderId, service) {
      await db.wmsOrderPushLink.updateMany({ where: { orderId, courierTaskService: service }, data: { courierTaskService: null, courierTaskEpisode: null } })
    },
    async countOpenOperatorTasks(connector) {
      return db.wmsOperatorTask.count({ where: { connector, status: 'OPEN' } })
    },
    async noticesAwaitingComment(connector, limit) {
      const base = { connector, state: { in: ['SYNCED', 'MERGED'] as Array<'SYNCED' | 'MERGED'> }, externalOrderId: { not: null } }
      const [holds, cancels] = await Promise.all([
        db.wmsOrderPushLink.findMany({ where: { ...base, holdNoticeAt: { not: null }, holdNoticeCommentAt: null, order: { status: 'ON_HOLD' } }, select: { id: true, orderId: true, externalOrderId: true, state: true, holdNoticeAt: true, externalOrderNumber: true, lastError: true, order: { select: { orderNumber: true } } }, take: limit, orderBy: { holdNoticeAt: 'asc' } }),
        db.wmsOrderPushLink.findMany({ where: { ...base, cancelNoticeAt: { not: null }, cancelNoticeCommentAt: null, order: WMS_CANCELLABLE_ORDER_WHERE }, select: { id: true, orderId: true, externalOrderId: true, state: true, cancelNoticeAt: true, externalOrderNumber: true, lastError: true, order: { select: { orderNumber: true } } }, take: limit, orderBy: { cancelNoticeAt: 'asc' } }),
      ])
      const shape = (intent: 'HOLD' | 'CANCEL') => (row: { id: string; orderId: string; externalOrderId: string | null; state: string; holdNoticeAt?: Date | null; cancelNoticeAt?: Date | null; externalOrderNumber: string | null; lastError: string | null; order: { orderNumber: string | null } }) =>
        ({ id: row.id, orderId: row.orderId, externalOrderId: row.externalOrderId as string, state: row.state as 'SYNCED' | 'MERGED', intent, noticeAt: (intent === 'HOLD' ? row.holdNoticeAt : row.cancelNoticeAt) as Date, orderNumber: row.order.orderNumber, externalOrderNumber: row.externalOrderNumber, lastError: row.lastError })
      return [...holds.map(shape('HOLD')), ...cancels.map(shape('CANCEL'))].slice(0, limit)
    },
    async updateLinkIfLinked(id, expect, data) {
      const { count } = await db.wmsOrderPushLink.updateMany({
        where: {
          id, state: expect.state as never, externalOrderId: expect.externalOrderId,
          ...(expect.holdNoticeAt ? { holdNoticeAt: expect.holdNoticeAt } : {}),
          ...(expect.cancelNoticeAt ? { cancelNoticeAt: expect.cancelNoticeAt } : {}),
        },
        data: toDbLinkWrite(data),
      })
      return count > 0
    },
    async bindAdoptedCreate(args) {
      const bind = await bindAdoptedCreateWithLines(db, { ...args, where: { state: 'AMBIGUOUS_CREATE' } })
      // A hand-linked task raised while this create's id was unknown is pointed at the adopted warehouse order now (best effort, after the bind committed).
      if (bind.bound) await healHandLinkedTasksAfterLinkIdRecorded(args.linkId, args.externalOrderId)
      return bind
    },
    async updateLinkIfState(id, fromState, data) {
      // updateMany, not update: `update` has no way to express a predicate beyond the unique
      // key, so the compare-and-set has to go through the many-form. Postgres takes the row
      // lock for the duration of the matching scan, so two workers racing this cannot both
      // match — the loser sees count 0 and is told the link moved on. Same shape as the
      // per-attempt CAS in order-reconcile-sweep.
      const { count } = await db.wmsOrderPushLink.updateMany({
        where: { id, state: fromState as never },
        data: toDbLinkWrite(data),
      })
      if (count > 0 && typeof data.externalOrderId === 'string' && data.externalOrderId) {
        await healHandLinkedTasksAfterLinkIdRecorded(id, data.externalOrderId)
      }
      return count > 0
    },
    recordEvent: (event) => recordWmsMutationEvent(event),
  }
}

export async function runWmsOrderPushSweep(
  options?: { batchSize?: number },
): Promise<WmsOrderPushSweepResult> {
  const empty: WmsOrderPushSweepResult = { created: 0, verified: 0, verifyQuarantined: 0, verifyUnresolved: 0, updated: 0, cancelled: 0, held: 0, released: 0, failed: 0, deadLettered: 0, validationFailed: 0, revalidated: 0, revalidateAmbiguous: 0, createClaimParked: 0, fenceCheckErrors: 0, claimErrors: 0, linkWriteErrors: 0, ambiguousCreateRequeued: 0 }

  const state = await getIntegrationPluginState()
  const resolution = resolveEnabledWmsConnector(state)
  if (resolution.kind !== 'one') return { ...empty, skipped: wmsResolutionSkipReason(resolution) }
  const connectorId = resolution.id

  const connector = getWmsConnector(connectorId)
  if (!connector.pushOrder) return { ...empty, skipped: 'Active WMS connector has no order-push support' }

  // o3d-1izw — THE PREFLIGHT. Before a candidate is read, a claim is taken or a connector is
  // called: this build writes push states an unmigrated database does not have, and a sweep that
  // discovers that half way through a claim leaves a link it cannot finish writing. Throws
  // WmsPushStateSchemaError, which names the issue and the remedy; the cron route surfaces it as a
  // failed job rather than a green run that quietly did nothing.
  await assertWmsPushStateSchemaReady()

  // One push sweep per connector at a time (o3d-hqvrp.339): creates, holds, releases, cancels and note retries all act on the same
  // links, and the per-link amend lease covers only the amendment path. Skip rather than queue: the holder is doing this work now.
  const locked = await withOrderPushSweepLockOrSkip(connectorId, () =>
    runWmsOrderPushSweepCore(connector, connectorId, { ...createPrismaWmsOrderPushPort(), systemicBreaker: createDbSystemicFailureStore(connectorId) }, options))
  if ('lockSkipped' in locked) return { ...empty, skipped: 'Another WMS order push sweep is already running' }
  // Merge candidates (flag mode, default off): after IMS created warehouse orders, look for same-customer orders still NEW. Outside the sweep lock, database only,
  // and it never throws: a detection failure cannot affect the push.
  if (locked.created > 0) {
    const mergeCandidateDetection = mergeCandidateNote(await runMergeCandidateDetectionSafe('the order push'))
    // Maintenance always runs, with or without a detection note. A maintenance that threw is folded into the result (and the cron mapping), never dropped.
    const mergeHoldMaintenance = mergeHoldMaintenanceNote(await runMergeHoldMaintenanceSafe('the order push'))
    return { ...locked, ...(mergeCandidateDetection ? { mergeCandidateDetection } : {}), ...(mergeHoldMaintenance ? { mergeHoldMaintenance } : {}) }
  }
  // Merge holds: the sweep withholds the cancel / edit / withdrawal hold of an order with an active hold row, so settle those rows or raise the escalation task
  // now (database only, never throws, returns at once with no active row), not only on the next status sweep.
  const mergeHoldMaintenance = mergeHoldMaintenanceNote(await runMergeHoldMaintenanceSafe('the order push'))
  if (mergeHoldMaintenance) return { ...locked, mergeHoldMaintenance }
  return locked
}
