'use server'

import { readRefundMoneyCheck, withoutRefundMoneyCheck, withRefundMoneyCheck } from '@/lib/domain/sales/refund-money-split'
import { giftCardAdvice } from '@/lib/domain/sales/gift-card-refund-rules'
import { findPostedSalesInvoiceSync } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import {
  cancelledOrderNeedsNoCreditNote, findOrderUnfinishedCancelledRefund, findUnfinishedCancelledRefund, parkPayloadWithSettlement, readParkedRefundGross, settleCancelledInvoiceTask,
  settledCreditNoteRefusal, UNFINISHED_REFUND_PARK_MARK, unfinishedRefundBlocksRecordingMessage,
} from '@/lib/domain/sales/cancelled-order-refund'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { CASE_PARK_MARK } from '@/lib/domain/sales/shop-refund-question'
import { feeRepaymentInstruction, isRefundParityHold, isVatOnlyRefundHold, settledOutsideImsNote } from '@/lib/domain/sales/refund-cn-parity'
import { XERO_SALES_CREDIT_NOTE_TYPE } from '@/lib/connectors/xero/credit-notes'
import { creditNoteBelongsTo, lookupSalesCreditNoteByNumber, readNotDuplicateAcks, readSalesCreditNoteStatus } from '@/lib/connectors/xero/order-credit-notes'
import { settleAccountingSyncRow } from '@/app/actions/accounting-settlement'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { Prisma } from '@/app/generated/prisma/client'
import { accountingPostingKeyForRow } from '@/lib/accounting/posting-key'
import { revalidatePath } from 'next/cache'
import { refundPaymentHold } from '@/lib/domain/sales/refund-payment-hold'
import { db } from '@/lib/db'
import { loadRecordLinks, outboxPayloadRef, type RecordLinks, type RecordRef } from '@/lib/domain/sync/record-links'
import { mergeStuckDispatchRows } from '@/lib/domain/wms/exception-inbox'
import {
  buildMaintenanceRecoveryState,
  claimPostMaintenanceRecheck,
  countMaintenanceRecovery,
  endMaintenanceHold,
  MAINTENANCE_RECOVERY_REFUSALS,
  type MaintenanceHoldIdentity,
  type MaintenanceRecoveryState,
} from '@/lib/domain/system/maintenance-recovery'
import {
  MAINTENANCE_ENABLED_KEY,
  MAINTENANCE_HOLD_KEY,
  WMS_BOOKED_IN_RECHECK_DUE_KEY,
} from '@/lib/maintenance-mode'
import { runPostMaintenanceRecheckForActiveConnector } from '@/lib/domain/wms/post-maintenance-recheck'
import { loadSystemicFailureIncidents, type SystemicFailureIncidentRow } from '@/lib/domain/wms/systemic-failure-store'
import { eligibleCohortDigest, isolatableLinkWhere, loadUnresolvedDriftIncidents, readRawDriftState, unresolvedDriftStateKey } from '@/lib/domain/wms/unresolved-drift'
import {
  buildBlockedWmsPushRow,
  buildOrderReconcileDriftRow,
  decideWmsMissingRepush,
} from '@/lib/domain/wms/push-recovery-affordance'
import { wmsCreateIneligibleRefusal } from '@/lib/domain/wms/create-eligibility'
import { isWmsCreateEligibleForUpdate, wmsCreateEligibleOrderIds, wmsPushOrderReference } from '@/lib/domain/wms/order-push-sweep'
import { WMS_PUSH_INBOX_WHERE } from '@/lib/domain/wms/push-recovery-affordance'
import { INTEGRATION_PLUGIN_SETTING_KEYS } from '@/lib/integration-plugins'
import {
  buildFollowUpObligationBacklogOrderBy,
  buildFollowUpObligationBacklogWhere,
  describeFollowUpObligationBacklogRow,
  readFollowUpObligationDatabaseNow,
} from '@/lib/domain/accounting/follow-up-obligation-registry'
import { wcOrderEditDriftWhere } from '@/lib/connectors/woocommerce/sync/order-edit-drift'
import { wcHandLinkedStatusWhere } from '@/lib/domain/sales/wc-sync-row-families'
import { giftCardUnsettledHoldWhere } from '@/lib/connectors/woocommerce/sync/gift-card-line-resolution'
import { withDispatchSweepLockOrSkip } from '@/lib/domain/wms/dispatch-sweep-lock'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { findOpenShopRefunds, shopRefundAmountEquals } from '@/lib/domain/sales/shop-refund-tasks'
import { confirmParkedRefundSettlement } from '@/lib/domain/sales/shop-refund-confirm'
import { STORE_CREDIT_PARK_MARK } from '@/lib/domain/sales/shop-refund-case-link'
import { shopPaidAt } from '@/lib/domain/storefront-customer-email/constants'
import { accountingSyncRowCanPostOrHasPosted, retiredUnprovenRows } from '@/lib/domain/accounting/postable-sync-statuses'
import { POSTING_REFUSAL_KINDS, POSTING_REFUSAL_NOTE_MAX_LENGTH, postingRefusalClearing, type PostingRefusalKind } from '@/lib/domain/accounting/posting-refusal-kinds'
import {
  countUnreconciledProvisionalPostingRefusals,
  listUnreconciledProvisionalPostingRefusals,
} from '@/lib/domain/accounting/posting-refusal-provisional'
import {
  ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_CLEARING_NOTE,
  ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_COMMITTED,
  ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_REASON,
  ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_REMEDY,
  UNMARKED_TOAST,
} from '@/lib/domain/accounting/posting-refusal-copy'
import {
  accountingSyncRowIsProvablyUnsent,
  accountingSyncRowPostedAnEarlierPosting,
  claimPostingForHandPosting,
  describeEarlierPostings,
  describeRetiredUnproven,
  earlierPostingOf,
  type EarlierPosting,
  retiredUnprovenNotes,
  markPostingHandled,
  unmarkAllowedForKind,
  unmarkPostingHandled,
  UNMARK_UNAVAILABLE_REASON,
  type UnmarkHandledClient,
  type UnmarkHandledResult,
  MarkHandledRaceError,
  releasePostingHandPostClaim,
  type HandPostClaimResult,
  type HandPostReleaseResult,
  type MarkHandledClient,
  type MarkHandledResult,
} from '@/lib/domain/accounting/posting-mark-handled'
import { claimLogDescription, handPostInstruction, handPostOrderFor, markLogDescription, markNotice, releaseLogDescription, releaseNotice, withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { DEAD_SHOPPING_WEBHOOK_WHERE, buildDeadShoppingWebhookReplayData, buildDeadShoppingWebhookReplayWhere } from '@/lib/domain/shopping-webhook-exception'
import { discardHeldUnknownAsnEventRow } from '@/lib/domain/wms/held-unknown-asn-discard'
import {
  closeRecordedRefundCreditNoteRefusal,
  readRefundCreditNoteRowState,
  refundCreditNoteRowText,
  refundCreditNoteAlreadyPostedText,
} from '@/lib/domain/accounting/refund-credit-note-refusal'
import { isCreditNotePostingEnabled } from '@/lib/domain/sales/refund-credit-note-evidence'
import type { RefundRowRef } from '@/lib/domain/accounting/posting-refusal-copy'
import { freshAuthFailureResult, requireFreshAdmin, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import {
  IntegrationOutboxAdminError,
  listIntegrationOutboxAdminRows,
  toAdminIntegrationOutboxRow,
  replayIntegrationOutboxAdminRow,
} from '@/lib/domain/integrations/outbox-admin'
import { INTEGRATION_OUTBOX_STATUS } from '@/lib/domain/integrations/outbox'
import { UNKNOWN_RELEASE_STATUS_ROW_WHERE } from '@/lib/domain/sales/refund-reservation-release-outbox'
import {
  DEAD_RECEIPT_EVENT_STATUS,
  buildDeadReceiptEventReplayData,
  buildDeadReceiptEventReplayWhere,
  buildHeldUnknownAsnEventWhere,
} from '@/lib/domain/wms/exception-inbox'
import { syncRefundsForOrder } from '@/lib/connectors/woocommerce/sync/refund-sync'
import { wcFetch } from '@/lib/connectors/woocommerce/api'
import {
  activeRefundParkWhere,
  buildRefundParkDismissData,
  buildRefundParkReassignData,
  describeRefundParkRecoverability,
  describeRefundReadDisagreement,
  normalizeRefundParkRecoveryAssertion,
  refundParkRecoveryNote,
  refuseDismiss,
  refuseOnLookupFailure,
  refuseReassign,
  refuseUnstableRefundList,
  type RefundParkRecoveryOutcome,
  type RefundParkRecoveryRefusal,
  type RefundParkRecoveryRefusalCode,
  type RefundParkView,
  type WcOrderRefundEvidence,
  WC_REFUND_PARK_RECOVERED_ACTION,
} from '@/lib/domain/sales/refund-park-recovery'
// o3d-w00 (Codex r7 #3): the pure payload→order-line link, imported from its own module rather than
// through the sync — the inbox needs the link, not a WooCommerce client.
import { refundedOrderLineId } from '@/lib/connectors/woocommerce/sync/refund-line-link'
import type { WcRefundLineItem } from '@/lib/connectors/woocommerce/sync/types'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { isMissingStoredFxRateError, resolveStoredFxRateToBase } from '@/lib/currencies/stored-document-rate'
import { currencyMinorUnits, roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import {
  buildTaxTypeRateIndex,
  chargedRateFromLineSnapshot,
  chargedShippingSnapshot,
  chargedRateFromShippingSnapshot,
  resolveOrderUniformTaxIdentity,
  resolvePostedRefundTaxIdentity,
  type TaxTypeRateIndex,
} from '@/lib/domain/sales/refund-posted-tax-identity'
import { postedShippingTaxType, postedTaxTypeByLineId, readPostedInvoiceTaxCodes, withPostedCodeRates } from '@/lib/domain/sales/posted-invoice-tax-codes'
import {
  findOverAllocatedRefundTarget,
  overAllocatedRefundTargetMessage,
} from '@/lib/domain/sales/refund-target-balances'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { getWmsConnector } from '@/lib/connectors/wms/registry'
import { createPrismaDispatchDeps, reconcileOneOrder } from '@/lib/domain/wms/dispatch-sweep'
import { bindWmsStatusToCandidate } from '@/lib/domain/wms/status-binding'
import { releaseWithdrawalHold } from '@/app/actions/sales'
import { getEnabledWmsConnectorId, resolveEnabledWmsConnectorSelection } from '@/lib/connectors/wms/active-connector'
import { wmsOrderCreateReArmShadow } from '@/lib/connectors/wms/producer-seam'
import {
  ambiguousWmsConnectorReason,
  enabledWmsConnectorId,
  resolveEnabledWmsConnector,
  wmsResolutionSkipReason,
} from '@/lib/connectors/wms/enabled-connector'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { loadOpenWcCompletionRefusals } from '@/lib/connectors/woocommerce/sync/completion-refusal'
import { isWcAdmissionRefusalPayload, linkHandMadeOrderToWcRefusal, previewHandLinkToWcRefusal, wcBlockedOrderQueueWhere, type WcHandLinkPreview } from '@/lib/connectors/woocommerce/sync/order-admission'
import { countConfirmedDeletedDirtyOrders } from '@/lib/connectors/woocommerce/sync/stock-dirty-orders'

// q66in.4.2: the dead-letter / exception inbox. One aggregated read model over
// every terminal failure state that previously had no (or a buried) surface:
// WMS order-push dead-letters, integration-outbox failures, DEAD receipt
// events, parked WooCommerce refund-sync rows, stuck dispatch reconciliations,
// and the advisory order-total penny-mismatch flags. Replay actions reuse the
// existing domain transitions so the original payload + idempotency key are
// preserved — a replay re-attempts the SAME work, never forges a new attempt.

const SECTION_LIMIT = 50

/** o3d-pnc8p: the open fee repayments (see isFeeRepaymentOpen). `gt: 0`: the gap is stored positive. */
const OPEN_FEE_REPAYMENT_WHERE = { easFeeGapForeign: { gt: 0 }, feeRepaymentAppliedAt: null, deletedAt: null } as const

/** #1127 R1 M6: refunds the credit-note duplicate check holds (see recordDuplicateHold in the Xero sync processor). */
const CREDIT_NOTE_DUPLICATE_HOLD_WHERE = { creditNoteDuplicateHold: { not: Prisma.AnyNull }, deletedAt: null } as const

/**
 * #1127 R2 MED-5: a duplicate hold clears itself once what it held is decided: the held sync row is settled (SYNCED) or cancelled, or (a hold on the CREATE) the
 * refund has since been given its credit note id. Run before the holds are counted or listed; it only ever removes held credit notes.
 */
async function pruneResolvedDuplicateHolds(): Promise<void> {
  const held = await db.salesOrderRefund.findMany({ where: CREDIT_NOTE_DUPLICATE_HOLD_WHERE, select: { id: true, accountingCreditNoteId: true, creditNoteDuplicateHold: true }, take: 500 })
  for (const refund of held) {
    const entries = (Array.isArray(refund.creditNoteDuplicateHold) ? refund.creditNoteDuplicateHold as unknown[] : []).filter((cn): cn is { rowId?: unknown } & Record<string, unknown> => typeof cn === 'object' && cn !== null)
    const rowIds = [...new Set(entries.map((cn) => cn.rowId).filter((id): id is string => typeof id === 'string'))]
    const rows = rowIds.length === 0 ? [] : await db.accountingSyncLog.findMany({ where: { id: { in: rowIds } }, select: { id: true, type: true, status: true } })
    const resolved = new Set(rows.filter((row) => row.status === 'SYNCED' || row.status === 'CANCELLED' || (row.type === 'CREDIT_NOTE' && refund.accountingCreditNoteId !== null)).map((row) => row.id))
    const gone = new Set(rowIds.filter((id) => !rows.some((row) => row.id === id)))
    const rest = entries.filter((cn) => !(typeof cn.rowId === 'string' && (resolved.has(cn.rowId) || gone.has(cn.rowId))))
    if (rest.length === entries.length) continue
    await db.salesOrderRefund.updateMany({ where: { id: refund.id }, data: { creditNoteDuplicateHold: rest.length > 0 ? rest as Prisma.InputJsonValue : Prisma.DbNull } })
  }
}

async function loadCreditNoteDuplicateHolds(): Promise<CreditNoteDuplicateHoldRow[]> {
  const rows = await db.salesOrderRefund.findMany({
    where: CREDIT_NOTE_DUPLICATE_HOLD_WHERE,
    select: { id: true, orderId: true, externalRefundId: true, creditNoteNumber: true, creditNoteDuplicateHold: true, order: { select: { orderNumber: true } } },
    orderBy: { createdAt: 'asc' },
    take: SECTION_LIMIT,
  })
  return rows.map((row) => ({
    refundId: row.id,
    orderId: row.orderId,
    orderNumber: row.order.orderNumber ?? null,
    externalRefundId: row.externalRefundId,
    creditNoteNumber: row.creditNoteNumber,
    candidates: (Array.isArray(row.creditNoteDuplicateHold) ? row.creditNoteDuplicateHold as unknown[] : [])
      .filter((cn): cn is Record<string, unknown> => typeof cn === 'object' && cn !== null && typeof (cn as { creditNoteId?: unknown }).creditNoteId === 'string')
      .map((cn) => ({ creditNoteId: cn.creditNoteId as string, creditNoteNumber: typeof cn.creditNoteNumber === 'string' ? cn.creditNoteNumber : null, status: typeof cn.status === 'string' ? cn.status : 'UNKNOWN', total: typeof cn.total === 'number' ? cn.total : null, date: typeof cn.date === 'string' ? cn.date : null, rowId: typeof cn.rowId === 'string' ? cn.rowId : null })),
  }))
}

async function loadOpenFeeRepayments(): Promise<OpenFeeRepaymentRow[]> {
  const rows = await db.salesOrderRefund.findMany({
    where: OPEN_FEE_REPAYMENT_WHERE,
    select: {
      id: true, orderId: true, externalRefundId: true, creditNoteNumber: true, easFeeGapForeign: true, storefrontAmountForeign: true, createdAt: true,
      order: { select: { orderNumber: true, currency: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: SECTION_LIMIT,
  })
  return rows.map((row) => ({
    refundId: row.id,
    orderId: row.orderId,
    orderNumber: row.order.orderNumber ?? null,
    externalRefundId: row.externalRefundId,
    creditNoteNumber: row.creditNoteNumber,
    currency: row.order.currency,
    gapForeign: toDecimal(row.easFeeGapForeign ?? 0).toFixed(2),
    instruction: feeRepaymentInstruction({ externalRefundId: row.externalRefundId, creditNoteNumber: row.creditNoteNumber, gapForeign: row.easFeeGapForeign?.toString() ?? '0', storefrontAmountForeign: row.storefrontAmountForeign?.toString() ?? null, currency: row.order.currency }),
    createdAt: row.createdAt.toISOString(),
  }))
}

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 * o3d-j625 r18 (Codex round 17, HIGH 2) — EVERY ACTIVE HAND-POST CLAIM IS DISCOVERABLE AND RELEASABLE
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * A hand-post claim has NO EXPIRY, and that is deliberate: r16 rejected a timer because a claim that lapsed
 * on one would re-open exactly the interval it closes (an operator would be in the ledger with IMS free to
 * queue the posting again). Round 17's finding is what that decision costs unless the claim can always be
 * FOUND: the only claim display and the only Release control rode on the outstanding-refusal list, which
 * takes the oldest {@link SECTION_LIMIT} by `firstRefusedAt` with no claim priority and no pagination. With
 * 50 older refusals standing, a holder who leaves could leave a NEWER claim outside the actionable UI
 * indefinitely — IMS goes on declining that posting and the inbox shows only an aggregate count.
 *
 * So the claims are their OWN section, with their own query and their own predicate:
 *
 *   · the predicate is the claim (`handPostClaimedAt: { not: null }`), not the debt's age;
 *   · the ordering is OLDEST CLAIM FIRST, because a claim is stale by how long it has been held and
 *     `firstRefusedAt` says nothing about when it was taken;
 *   · every row carries its holder, its AGE and a STALE flag, which is the only signal a claim without an
 *     expiry can have;
 *   · the Release control is offered on every one of them, whoever holds it. WHO MAY RELEASE ANOTHER
 *     OPERATOR'S CLAIM: ANYBODY WITH THE `sync` PERMISSION, and that is the answer rather than an omission.
 *     Restricting it to the holder would make a departed holder's claim a permanent suppression, which is the
 *     very failure this section exists to end. The release is logged at WARNING naming who released whose.
 *
 * ── o3d-j625 r20 (Codex round 19, HIGH) — AND A CAP IS A REACHABILITY LIMIT, WHATEVER ITS SIZE ──
 *
 * r18 gave the section a cap of its own — 500, against the refusal list's 50 — and argued that a number far
 * above the other section's could not hide a claim. Round 19 took that apart in one sentence: with 500 older
 * claims AND enough older refusals, a newer claim is in neither list, its holder can leave, the claim never
 * expires, and the aggregate count gives nobody a way to act on it. The defect r18 fixed at 50 was
 * reproduced at 500. RAISING THE NUMBER AGAIN IS NOT THE ANSWER — 5000 has the same shape and would be round
 * 21's finding. What was wrong is that reachability was bounded at all.
 *
 * TWO ROUTES, and both are here because they answer different questions:
 *
 *   1. PAGINATION IS THE COMPLETENESS GUARANTEE. {@link HAND_POST_CLAIM_PAGE} is now a PAGE, not a cap:
 *      every page carries a cursor to the next, so every active claim lies on exactly one page and every
 *      page is reachable by walking. That makes "no claim is unreachable" a property of the ordering rather
 *      than a claim about a number.
 *
 *      A KEYSET CURSOR OVER `(handPostClaimedAt, id)`, NOT `skip`/`take` AND NOT PRISMA'S `cursor`, and both
 *      exclusions are load-bearing:
 *        · OFFSET SHIFTS UNDER THE WALK. Release a claim on page 1 and every later row moves up one, so the
 *          first row of page 2 is never returned — a claim made unreachable by the very act this section
 *          exists to perform.
 *        · PRISMA'S `cursor` REQUIRES THE CURSOR ROW TO STILL MATCH. It is positional within the filtered
 *          result, so if the row the cursor names is RELEASED between pages it no longer satisfies
 *          `handPostClaimedAt: { not: null }`, the cursor matches nothing, and the walk ends early with
 *          every later claim unvisited. The keyset predicate compares VALUES, so it needs no surviving row.
 *        · `id` IS IN THE SORT KEY AND IN THE CURSOR because `handPostClaimedAt` is not unique — two claims
 *          taken in the same millisecond are ordered arbitrarily without it, and one of them can straddle a
 *          page boundary and be skipped. A total order is what makes "exactly one page" true.
 *
 *   2. LOOKUP IS THE USABILITY GUARANTEE, and it is not decoration. Walking 50-row pages to find one
 *      document is reachable in principle and unusable in practice, and an operator who has to release a
 *      colleague's claim knows the ORDER or BILL, not its position in a queue. A lookup also does not depend
 *      on the claim's place in ANY ordering, so it survives a re-ordering or a page-size change that
 *      pagination alone would not. It matches the reference id, the posting type, the reference type and the
 *      refusal id — {@link ACCOUNTING_POSTING_HAND_POST_CLAIM_SEARCH_HINT} says exactly that on the page,
 *      because a search box that does not say what it searches is one an operator cannot trust.
 *
 * WHAT IS STILL BOUNDED, said plainly: the number of rows rendered AT ONCE. Nothing is unreachable, which is
 * the property; the first page being 50 rather than 500 is not.
 */
const HAND_POST_CLAIM_PAGE = 50

/**
 * o3d-j625 r22 (Codex round 21, HIGH) — HOW MANY LONGEST-HELD CLAIMS THE AGE-ORDERED HEAD SHOWS.
 *
 * The walk is ordered by identity now, so its first page is no longer the oldest claims. This block is what
 * keeps a stranded claim surfacing without being hunted, and it is deliberately SHORT: it is a display aid,
 * not a route to every claim, and the complete walk is directly beneath it. Ten, because the question it
 * answers is "is anything being sat on?", which a screenful answers and a hundred rows obscure.
 */
const HAND_POST_CLAIM_LONGEST_HELD = 10

/**
 * When a held claim starts reading as STALE. Not an expiry and nothing acts on it: it is the age at which the
 * page says "this has been held a long time — is the holder still on it?", which is what makes a claim nobody
 * is going to finish findable rather than merely present. 24 hours, because a hand posting is minutes of work
 * inside one shift, so a claim that has survived a night is one nobody came back to.
 */
const HAND_POST_CLAIM_STALE_HOURS = 24

/**
 * How many of a drift cohort's orders the page RENDERS.
 *
 * Only a rendering bound — the digest Isolate is bound to always covers the
 * complete eligible set, and the page states the true count whenever this cap
 * bites, so a truncated list can never be mistaken for the blast radius.
 */
const DRIFT_COHORT_PREVIEW_LIMIT = 200

/**
 * Rolls the isolate transaction back with a message fit to show an operator.
 *
 * Thrown from INSIDE the transaction on purpose: these are the conditions that
 * must undo the quarantine rather than report alongside it, so they cannot be
 * `return`s.
 */
class DriftIsolationAborted extends Error {}

/**
 * Half a currency minor unit. Used twice in the hand-recorded refund path (o3d-w00 Codex r2 #2): the
 * allocation must add up to the parked WooCommerce refund, and no part of the order may be allocated
 * more than it has left to refund. Both are penny comparisons on figures an operator typed at 2dp, so
 * anything larger would be slack the invariant does not have, and anything smaller would trip on the
 * order's own stored rounding.
 */
const REFUND_ALLOCATION_EPSILON = 0.005

/**
 * o3d-w00 (Codex r3 #1): everything needed to work out the rate a hand-recorded allocation will
 * ACTUALLY be re-grossed at when its credit note posts — not the rate its order line nominally carries.
 * Loaded once and shared by the dialog loader and the recording action, so the figure the operator is
 * shown and the figure the conversion uses can never be two different numbers.
 */
type RefundPostingTaxContext = {
  reverseChargeSalesTaxType: string
  rateByTaxType: TaxTypeRateIndex
  /**
   * accountingTaxType of the ACTIVE TaxRate with this name — the order-default identity, resolved
   * exactly as createSalesOrderRefund resolves it (`{ name, active: true }`, no usedFor filter).
   */
  activeTaxTypeByName: Map<string, string | null>
}

async function loadRefundPostingTaxContext(): Promise<RefundPostingTaxContext> {
  const [taxRates, accountingSettings] = await Promise.all([
    db.taxRate.findMany({ select: { name: true, rate: true, accountingTaxType: true, active: true, usedFor: true } }),
    // A missing/unreadable settings row must not be read as "reverse charge is configured" — the empty
    // string is what disables the swap, and resolvePostedRefundTaxIdentity refuses on that rather than
    // guessing a rate.
    import('@/lib/accounting').then((accounting) => accounting.getAccountingSettings()).catch(() => null),
  ])
  const activeTaxTypeByName = new Map<string, string | null>()
  for (const taxRate of taxRates) {
    if (!taxRate.active || activeTaxTypeByName.has(taxRate.name)) continue
    activeTaxTypeByName.set(taxRate.name, taxRate.accountingTaxType ?? null)
  }
  return {
    reverseChargeSalesTaxType: accountingSettings?.reverseChargeSalesTaxType ?? '',
    // Only SALES-usable rates price a SALES tax code; an INPUT code sharing a string with an OUTPUT one
    // would otherwise look like an ambiguous mapping.
    rateByTaxType: buildTaxTypeRateIndex(taxRates.filter((taxRate) => taxRate.usedFor !== 'PURCHASE')),
    activeTaxTypeByName,
  }
}

export type WmsPushDeadLetterRow = {
  orderId: string
  orderNumber: string | null
  connector: string
  /** o3d-92fu: DEAD_LETTER, VALIDATION_FAILED or AMBIGUOUS_CREATE — the remedies are different. */
  state: string
  attempts: number
  lastError: string | null
  lastAttemptAt: string | null
  /** A live-link amendment notice: the row offers Acknowledge instead of Replay. */
  acknowledgeable: boolean
  /**
   * o3d-2k5r r5 — the affordance, DERIVED ON THE SERVER from `decideWmsPushReplay`: the same call
   * `replayWmsOrderPush` refuses on. The table used to render Replay for every state except
   * VALIDATION_FAILED, so an AMBIGUOUS_CREATE row on a connector whose create cannot be repeated
   * safely got a button the action refuses every time — and the docs already promised there was
   * none. A client that decides this for itself
   * is a second reader of a server-side question, which is the whole defect class.
   */
  replayable: boolean
  /** What to do instead, when `replayable` is false. Rendered in place of the button. */
  replayRefusal: string | null
  /** What this row IS — derived from the evidence, not from the state name (an AMBIGUOUS_CREATE
   *  row was labelled "Push failed", which is the one thing it is not). */
  why: string
}

/**
 * o3d-92fu — push states that mean "this order will NOT reach the warehouse without a human".
 *
 * AMBIGUOUS_CREATE belongs here for the sharpest version of the same reason (o3d-2k5r r4). A
 * create request left this system and nothing recorded what became of it, so the order may already
 * be sitting in the warehouse under an id IMS never learned. On a connector whose own create
 * refuses a duplicate the sweep re-queues it by itself; on one that does not, NOTHING will move it
 * without a person who can look at the WMS — and that is the state most in need of being seen,
 * because the order is neither fulfilled nor deletable while it sits there.
 *
 * VALIDATION_FAILED belongs here even though it is not a failed remote call. It is the state
 * the sweep parks an order in when its payload cannot be BUILT, and its whole purpose is to
 * take the order out of the create queue so malformed orders stop starving valid ones — which
 * means nothing retries it on its own except a payload rebuild that will keep failing until
 * someone fixes the data. Left out of this inbox it would be a silent, permanent non-delivery,
 * which is the same class of invisible drop the dead-letter section exists to prevent.
 *
 * The selection itself (BLOCKED_WMS_PUSH_STATES, WMS_PUSH_INBOX_WHERE) is NOT declared here: this is a `'use server'` module, where every
 * export is a server action and a non-function export fails the guard-coverage test and `next build`.
 */
// The inbox's link selection lives in lib/domain/wms/push-recovery-affordance.ts (WMS_PUSH_INBOX_WHERE) so a database test can run it.

export type PennyMismatchRow = {
  orderId: string
  orderNumber: string | null
  connector: string
  totalMismatchPence: number
  /** ISO currency of the order: totalMismatchPence is in MINOR units of THIS currency. */
  currency: string
  /** Decimal places of that currency (2 for GBP, 0 for JPY, 3 for KWD), so the page can scale the figure. */
  minorUnits: number
  externalOrderNumber: string | null
}

export type OutboxFailureRow = {
  id: string
  /** The record the queued message is about, when its payload names one. */
  reference?: RecordRef | null
  /** True when the row's status is not one this version recognises: Replay cannot work and an administrator must act. */
  unrecognisedStatus: boolean
  connector: string
  operation: string
  status: string
  attempts: number
  lastError: string | null
  updatedAt: string
}

/** A booked-in event waiting for an ASN IMS does not know while ASN creation is held (see buildHeldUnknownAsnEventWhere). */
export type HeldUnknownAsnEventRow = {
  id: string
  externalEventId: string
  externalAsnId: string | null
  receivedAt: string
  nextRetryAt: string | null
}

export type DeadReceiptEventRow = {
  id: string
  connector: string
  /** booked-in = wms_inbound_receipt_events (ASN goods-in); webhook = wms_webhook_events (order/inventory). */
  kind: 'booked-in' | 'webhook' | 'shopping-webhook'
  externalEventId: string
  /** ASN id for booked-in rows; the event type for webhook rows; resource and topic for store deliveries. */
  reference: string | null
  processingAttempts: number
  lastError: string | null
  deadLetteredAt: string | null
}

/**
 * Somewhere the refunded money can have come from, offered to the operator in the Record-manually
 * dialog. o3d-w00 (Codex r2 #3): SHIPPING is one of them. The dialog used to list order lines only, so a
 * refund that included postage could not be described at all — the operator could only leave the park
 * open or push shipping money onto a goods line, which posts to the wrong account at the wrong VAT.
 *
 * `vatRate` is the rate this target will be RE-GROSSED at when the credit note posts — resolved from the
 * accounting tax IDENTITY the refund line will carry (o3d-w00 Codex r3 #1), not from the order line's
 * nominal `TaxRate.rate`. The two diverge exactly where it costs money: a line whose TaxRate has no
 * accounting tax code posts under the ORDER-DEFAULT identity, so a nominally 0% line on a 20% order
 * posts at 20% and a "reconciled" £100 allocation would raise a £120 credit note.
 *
 * `unrecordableReason` is set when that identity cannot be established (or does not carry the rate the
 * customer was charged). The target cannot be allocated to until it is fixed, and the reason names the
 * fix — this is the same refusal the server action raises, surfaced before the operator types anything.
 */
export type RefundParkAllocationTarget = {
  /** The order line, or null for the order's shipping charge. */
  lineId: string | null
  kind: 'sale' | 'shipping'
  description: string
  sku: string | null
  taxRateName: string | null
  /** A fraction, e.g. "0.2" for 20%. The rate the credit note will post at. */
  vatRate: string
  /** Still refundable on this target, after any earlier refunds — net, and the gross that implies. */
  remainingNetForeign: string
  remainingGrossForeign: string
  /** Why this target cannot be allocated to, or null when it can. */
  unrecordableReason: string | null
}

export type RefundSyncParkRow = {
  id: string
  status: string
  externalRefundId: string | null
  orderId: string | null
  orderNumber: string | null
  /**
   * o3d-54p: the WooCommerce order this park's IMS order is linked to, or null when it has no link.
   * Shown because a cross-order park is only recognisable by comparing the refund against the order
   * it claims to belong to — and because a park whose order has NO WooCommerce link cannot be
   * dismissed (the dismissal is verified against that order's own refund list), so the control has
   * to be able to say so before it is clicked rather than after.
   */
  wcOrderId: string | null
  errorMessage: string | null
  createdAt: string
  /**
   * o3d-w00 (Codex r1 #3): everything the Record-manually completion path needs, so a QUARANTINED park
   * has a route to resolution instead of only a Retry that re-runs the decision that refused it.
   *
   * Codex r2 #2: `refundGrossForeign` is the figure the allocation is RECONCILED to, not a hint. Null
   * means the park predates the payload being retained, and then the path is closed — with a remedy that
   * opens it: Retry re-reads the refund from WooCommerce and re-parks it with the payload.
   */
  manuallyRecordable: boolean
  /** The park's order is cancelled: recording it by hand needs a confirmation that the invoice was not already credited. */
  orderCancelled: boolean
  /** A hold that may be closed as settled outside IMS with no credit note: a VAT-only hold, or a cancelled order whose invoice was never posted. */
  noCreditNoteAllowed: boolean
  /** o3d-pnc8p: a refund-parity hold or a cancelled order's refund, closable by acknowledging it as settled outside IMS (creates nothing; operator and reason recorded). */
  settledOutsideAcknowledgeable: boolean
  /** #1127 R2 MED-6: the VAT-only hold, which may be closed with no credit note. */
  vatOnlyHold: boolean
  currency: string | null
  refundGrossForeign: string | null
  allocationTargets: RefundParkAllocationTarget[]
  /** zvec.19: the IMS refunds still waiting for a WooCommerce refund whose amount equals this parked one, each of which a person may confirm this refund settles. */
  confirmableImsRefunds: Array<{ imsRefundId: string; creditNoteNumber: string | null }>
}

/** o3d-pnc8p (o3d-ioss-xero 0.2.6 `_o3d_ioss_fee_open`): a credit note that credits a landed-cost fee EAS left out of the refund amount, whose repayment is still to be applied in Xero. */
export type OpenFeeRepaymentRow = {
  refundId: string
  orderId: string
  orderNumber: string | null
  externalRefundId: number | null
  creditNoteNumber: string | null
  currency: string
  gapForeign: string
  instruction: string
  createdAt: string
}

/** #1127 R1 M6: a refund whose credit note (or its settlement) is held because Xero holds credit notes IMS did not raise that may already credit it. */
export type CreditNoteDuplicateHoldRow = {
  refundId: string
  orderId: string
  orderNumber: string | null
  externalRefundId: number | null
  creditNoteNumber: string | null
  candidates: Array<{ creditNoteId: string; creditNoteNumber: string | null; status: string; total: number | null; date: string | null; rowId: string | null }>
}

export type StuckDispatchRow = {
  orderId: string
  orderNumber: string | null
  externalOrderNumber: string | null
  connector: string
  failureCount: number
  reason: string | null
  deadLetteredAt: string | null
  /**
   * o3d-bjc.9: WHY the link left the sweep. 'dead-letter' — the reconcile kept
   * ERRORING (transport, apply). 'unresolved' — the WMS answered but its record
   * could not be turned into a dispatch state, so the link was quarantined to
   * stop it pinning the delta watermark. Different causes, same remedy here:
   * fix it in the WMS, then replay.
   */
  kind: 'dead-letter' | 'unresolved'
  /** o3d-rbyg round 2: the order's lifecycle status — which remedy applies depends on it. */
  orderStatus: string
  /** o3d-rbyg round 2: a withdrawal stands against this order, so Replay is NOT the remedy. */
  withdrawalStanding: boolean
}

/**
 * A WooCommerce order a deterministic guard refused to import (an unmapped tax rate, a coupon that
 * does not reconcile). One row per order, from the by-id admission-refusal queue: the same row the
 * fifteen-minute drain re-reads, so this list is live and needs no acknowledge action — fixing the
 * cause and letting the drain import the order is what removes it.
 */
export type BlockedWcOrderRow = {
  id: string
  externalOrderId: string
  externalOrderNumber: string
  /** `tax_rate_unmapped` or `coupon_refused`. */
  reason: string
  /** The guard's own sentence, naming what to fix. */
  detail: string | null
  attempts: number
  blockedAt: string
  /**
   * Set when the strict store-credit reconcile refused the order: it will NOT import by itself and needs a MANUAL import.
   * Carries the order's currency and the figures the refusal was decided on.
   */
  manualImport: { kind: 'credit_reconcile' | 'total_shortfall'; difference: string; tolerance: string; currency: string; orderTotal: string | null; customerName: string | null; customerEmail: string | null } | null
}

/**
 * o3d-ymgc: a WooCommerce order the store marked completed that IMS PERMANENTLY refused to turn into shipments (a coverage shortfall, or an order with no lines).
 * The delivery was acknowledged, so this row is the order's only durable record. It clears by itself once the order is fulfilled,
 * completed or cancelled, so there is nothing to acknowledge.
 */
export type WcCompletionRefusalRow = {
  id: string
  orderId: string
  orderNumber: string | null
  externalOrderId: string
  /** The refusal code (for example `coverage_shortfall`). */
  refusal: string
  /** The refusal's own sentence, naming what is short. */
  detail: string
  /** How many times the store's completion was refused for this order. */
  occurrences: number
  raisedAt: string
}

/**
 * o3d-zvec.14: an order absorbed by a warehouse merge where more than one order of the merge charged the customer postage. Listed until an
 * IMS operator clears it; IMS never refunds automatically and the warehouse is not involved.
 */
export type DoublePostageRow = {
  orderId: string
  orderNumber: string | null
  connector: string
  /** The warehouse order the orders were merged into. */
  externalOrderNumber: string | null
  detail: string
  flaggedAt: string
}

export type WcOrderEditDriftRow = {
  id: string
  orderId: string | null
  orderNumber: string | null
  externalOrderNumber: string | null
  /** What differs between the WooCommerce order and the IMS order. */
  detail: string | null
  foundAt: string
}

export type ProductStructureConflictRow = {
  id: string
  /** The IMS product the WooCommerce object was paired with. */
  productId: string | null
  sku: string | null
  productName: string | null
  productType: string | null
  /** The WooCommerce product id. */
  externalProductId: string | null
  detail: string | null
  foundAt: string
}

export type OrderReconcileDriftRow = {
  orderId: string
  orderNumber: string | null
  externalOrderNumber: string | null
  category: string
  detail: string | null
  foundAt: string | null
  /** The connector the finding belongs to — the thing its replay policy is a property of. */
  connector: string
  /**
   * o3d-2k5r r5 — MISSING_IN_WMS only, and derived on the server from `decideWmsMissingRepush`,
   * the same call `repushMissingWmsOrder` refuses on. `false` for every other category, which
   * has no Re-push control at all.
   */
  repushable: boolean
  /** The manual reconciliation to do instead, when `repushable` is false on a MISSING_IN_WMS row. */
  repushRefusal: string | null
}

/**
 * o3d-bjc.12: a CONNECTOR-level exception, not an order-level one.
 *
 * The dispatch sweep will not mass-quarantine a cohort it cannot prove is
 * record-local — with no healthy control, "these records are broken" and "this
 * connector is broken" look identical, and guessing takes a tenant out of sync
 * for a fault one fix would clear. It holds the cursor and alerts instead. This
 * row is how that decision reaches a human who CAN tell the difference.
 */
export type UnresolvedDriftRow = {
  connector: string
  /** Binds a click to the cohort the page actually showed (o3d-bjc.12). */
  version: string
  linkCount: number
  touched: number
  consecutivePasses: number
  stableFor: number
  firstSeenAt: string | null
  reason: string | null
  /**
   * The orders Isolate would quarantine, capped for rendering
   * (DRIFT_COHORT_PREVIEW_LIMIT). `eligibleCount` is the true size — when the
   * two differ the page says so, because the action takes ALL of them.
   */
  orders: { linkId: string; orderNumber: string | null; externalOrderNumber: string | null }[]
  /** Digest of the COMPLETE eligible set — what Isolate actually writes (o3d-0gzr). */
  eligibleVersion: string
  eligibleCount: number
}

/**
 * o3d-0bfh r6 — an accounting sync row that posted and still owes follow-up work, on a connector with
 * no consumer for its marker.
 *
 * READ-ONLY, and deliberately so — but NOT because the remedy is a human creation instead of an
 * automatic one (o3d-0bfh r9). There is no authorised creation here at all, by hand or otherwise:
 * the marker survives a pass in which a payment is already PENDING in the local queue, so creating
 * one on a clean read of the accounting package races it, and a second payment against an invoice
 * is not undoable. The remedy is to READ the document and ESCALATE, and the row carries that remedy
 * verbatim from lib/domain/accounting/follow-up-obligation-registry.ts rather than from any wording
 * written here. What the inbox owes the operator is that the debt is VISIBLE and says what it is —
 * which is exactly what the activity-log line could not guarantee.
 */
export type AccountingFollowUpObligationRow = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  /** Codex round 6: null for a confirmed or queued row; set when the id rests on an operator (asserted) or nothing proves it (unproven). */
  standingLabel: string | null
  owedSince: string | null
  blockedBy: string
  operatorRemedy: string
}

/**
 * o3d-j625 r4 — AN ACCOUNTING POSTING IMS REFUSED TO QUEUE, AND STILL OWES.
 *
 * The same shape every other row on this page has: what, which reference, since when, why, what to do.
 * Both connectors are carried deliberately — the chart the payload was built from AND the one active
 * when it was refused — because round 2's warning named only the first, which tells an operator what
 * went wrong and not what to switch back to.
 */
export type AccountingPostingRefusalRow = {
  /** The credit note and order behind a `SalesOrderRefund` row, read at load. */
  refundRef: RefundRowRef | null
  /** A finished refund whose credit note is recorded as posted: "Close this row" is offered. */
  closable: boolean
  /** Replaces the kind's "how it clears" sentence where that is no longer true of this row. */
  clearingNow: string | null
  /** The refund already has its credit note: nothing on this row may be posted by hand. */
  alreadyPosted: boolean
  id: string
  type: string
  referenceType: string
  referenceId: string
  chartConnector: string | null
  activeConnector: string | null
  reason: string
  committed: string
  remedy: string
  refusedCount: number
  firstRefusedAt: string
  lastRefusedAt: string
  /** o3d-j625 r6 (review H4): the site kind, and from it whether the row may be marked handled. */
  kind: string | null
  clearing: 'auto' | 'retried' | 'manual' | 'cancelled' | null
  /** What raises the posting again (auto), or why nothing does (manual) — from the kind, not the row. */
  clearingNote: string | null
  /**
   * o3d-j625 r10 (Codex round 9, HIGH) — this is a PROVISIONAL CLAIM, not an established debt.
   *
   * The refusal was decided inside a business transaction that could not take the posting key, so it was
   * persisted with that transaction and is waiting for the accounting-sync tick to settle — under the key
   * — whether the posting is owed or was queued by the job that held it. Listed once it is past its grace
   * so a reconciler that never runs is visible rather than silent, and listed with a remedy that tells the
   * operator NOT to post it by hand yet: while it is unconfirmed the posting may still be someone else's.
   * `kind` is null on these, so `clearing` is null and nothing offers Mark-as-handled.
   */
  unconfirmed: boolean
  /**
   * o3d-j625 r14 (Codex, HIGH) — IS THERE A ROW THAT CAN STILL POST THIS, RIGHT NOW?
   *
   * `null` = nothing live for this posting key, so the refusing site's own remedy stands and posting by
   * hand is safe. Otherwise the refusal is STILL LISTED (r12 keeps the debt, and a debt nobody can see is
   * the failure this table exists to end) but with a remedy that does NOT tell the operator to post:
   *
   *   'unsent'      a PENDING row nothing has claimed. `markPostingHandled` will CANCEL it, so the safe
   *                 order is MARK FIRST, THEN POST — which is the same guard, run before the ledger write
   *                 instead of after it.
   *   'may-be-sent' SYNCED / PROCESSING / claimed / carrying a document id. The mark will refuse this, and
   *                 rightly: settle the row in the accounting sync log first.
   *
   * Computed at RENDER time, deliberately, so the classification tracks the row rather than freezing at
   * the moment of refusal: when the queued row posts, the enqueue's own clear resolves the refusal and it
   * leaves this list; when it is cancelled, the next render says `null` and the ordinary remedy comes back.
   */
  queuedRow: 'unsent' | 'may-be-sent' | null
  /**
   * o3d-j625 r16 (Codex round 15, HIGH 2) — WHAT THE LEDGER ALREADY HOLDS UNDER THIS OBLIGATION.
   *
   * Only ever non-empty on the three types whose posting key successive DISTINCT postings share
   * (`postingKeyIsReusedAcrossPostings`). Those rows are COMPLETED postings of an EARLIER edit: they can
   * never post again, and they are not this refusal's posting, so they no longer make it `may-be-sent` —
   * which is what used to leave a newly refused edit with no remedy at all. They are not hidden either:
   * the operator is told which document the ledger holds, because the posting they are about to make by
   * hand REPLACES it rather than joining it.
   */
  earlierPostings: string[]
  /** Codex round 6: each earlier posting WITH ITS STANDING (confirmed by the connector, or an id an operator typed in). */
  earlierPostingDetails: EarlierPosting[]
  /** Codex round 9: 'loaded' only when the server read the posting key's rows; a dialog reads anything else as not loaded. */
  handPostState: 'loaded' | 'not-loaded'
  /**
   * o3d-1e7sl (C1) — EARLIER ATTEMPTS IMS RETIRED WITHOUT PROOF THAT THEY NEVER REACHED THE LEDGER.
   *
   * One line per CANCELLED row for this posting key that is not PROVEN_NOT_POSTED (an operator's
   * NOT_POSTED settlement, a cancellation that recorded no pre-call proof, a cancelled row still naming a
   * document), each saying whose word its standing rests on. They never block the mark - they cannot post
   * again, and hand-posting is the remedy for them - but the operator is told to look in the ledger before
   * posting by hand, because a retired row is not evidence that nothing was posted.
   */
  retiredUnproven: string[]
  /**
   * o3d-j625 r16 (Codex round 15, HIGH 1) — WHO IS SETTLING THIS BY HAND, if anybody.
   *
   * `mine` is what the page uses to decide whether to offer the confirm/release actions or to say "another
   * operator is settling this" — the server decides both again from the stored row, never from this.
   */
  handPostClaim: { at: string; by: string | null; byName: string | null; mine: boolean } | null
  /** Set on a row that was marked handled and then unmarked: who marked it, when, the reference they typed, and when it was reversed. */
  previouslyMarked: { byName: string | null; at: string | null; note: string | null; unmarkedAt: string } | null
  /**
   * o3d-j625 r16 — THE ORDER OF OPERATIONS, when this refusal is one a person can close by hand.
   *
   * `null` for a row nothing offers Mark-as-handled on (an `auto` kind, an unconfirmed claim). Otherwise it
   * is the sentence that says what to do FIRST — take the posting for hand posting, or settle a sync row,
   * or that somebody else holds it — and it is rendered ABOVE `remedy`, which stays the refusing site's own
   * words verbatim in every case. r14 rewrote `remedy` itself for a live row; round 12's property is
   * cleaner if the site's sentence is never rewritten at all, so the two sentences are now two fields.
   */
  handPostOrder: string | null
  /**
   * o3d-j625 r18 (Codex round 17, HIGH 1) — HOW MANY POSTINGS IMS HAS DECLINED TO QUEUE BEHIND A LIVE CLAIM.
   *
   * Non-zero only while a claim is held. On a REUSED posting key it is the reason this refusal will NOT close
   * when the holder marks it handled: they are posting the version they had, and IMS has since been asked to
   * post a later one. Rendered so the holder learns it before they go to the ledger, not afterwards.
   */
  handPostDeferredEdits: number
  /**
   * o3d-j625 r36 (Codex round 35, HIGH 1) — `true` when IMS declined a posting behind this refusal's claim and
   * could not count it. `handPostDeferredEdits` is 0 whenever this is set, so no count on this row can carry the
   * fact; the table renders this ABOVE the row's actions, because Take, Mark and Release are all decisions it
   * changes.
   */
  handPostDeclineUnaccounted: boolean
}

/**
 * o3d-j625 r18 (Codex round 17, HIGH 2) — ONE ACTIVE HAND-POSTING CLAIM, reachable without the refusal list.
 *
 * `refusalId` is what Release acts on, so the control works from this row alone. `heldForHours` and `stale`
 * are the age signal a claim with no expiry has instead of a timer, and `deferredEdits` says how many
 * postings IMS has already declined to queue behind this claim — a number that only grows while it is held.
 */
export type AccountingHandPostClaimRow = {
  refundRef: RefundRowRef | null
  refusalId: string
  type: string
  referenceType: string
  referenceId: string
  kind: string | null
  at: string
  by: string | null
  byName: string | null
  mine: boolean
  heldForHours: number
  stale: boolean
  deferredEdits: number
  /**
   * o3d-j625 r34 (Codex round 33, HIGH) — `true` when IMS declined a posting behind this claim and could NOT
   * count it. `deferredEdits` is then 0, so the page must not render "none": the truth is "at least one, and the
   * history here is incomplete". The holder sees it BEFORE going to the ledger, which is the point.
   */
  declineUnaccounted: boolean
}

/** o3d-j625 r6 (review H4): a recently RESOLVED refusal, so the page says how each one was closed. */
export type ResolvedAccountingPostingRefusalRow = {
  refundRef: RefundRowRef | null
  id: string
  type: string
  referenceType: string
  referenceId: string
  resolvedAt: string
  resolution: string | null
  resolvedByName: string | null
  resolutionNote: string | null
  /** False when the kind can never be unmarked (the server would refuse), so the page disables the button with `unmarkUnavailableReason`. */
  unmarkable: boolean
  unmarkUnavailableReason: string | null
}

export type ExceptionInboxSummary = {
  /**
   * o3d-hl8l r5: a held maintenance window, and/or a booked-in re-check that a closed one still
   * owes. Counted in the inbox total because a refusal nobody can see is a silent failure, and
   * these are the only surface a refused warehouse callback has.
   */
  maintenanceRecovery: number
  wmsPushDeadLetters: number
  outboxFailures: number
  deadReceiptEvents: number
  /** Booked-in events waiting because their ASN is unknown to IMS while ASN creation is held (counted in the total until an Admin discards them or the ASN is known). */
  heldUnknownAsnEvents: number
  refundSyncParks: number
  /** o3d-pnc8p: open fee repayments, a record of their own (counted in the total until a person acknowledges the repayment applied). */
  openFeeRepayments: number
  /** #1127 R1 M6: refunds held as possible credit-note duplicates (counted in the total). */
  creditNoteDuplicateHolds: number
  stuckDispatches: number
  pennyMismatches: number
  orderReconcileDrift: number
  productStructureConflicts: number
  /** WooCommerce orders whose lines or total were edited after import (IMS keeps the original content). */
  wcOrderEdits: number
  /** Hand-linked orders whose WooCommerce order was cancelled or withdrawn (counted in the total; the operator dismisses each). */
  wcHandLinkedStatusChanges: number
  /** WooCommerce orders a guard refused to import, recorded in the by-id queue. */
  blockedWcOrders: number
  /** Permanently refused WooCommerce completions still open (counted in the total). */
  wcCompletionRefusals: number
  /** Merged orders that may have charged postage twice, awaiting an operator (counted in the total). */
  doublePostageFlags: number
  /** Held invoices refused for a gift-card flag the store left unsettled: an operator answers per line (counted in the total). */
  giftCardLinesToResolve: number
  /** Open operator tasks ("raise a warehouse query"): IMS writes no warehouse comments, so each is a query a person raises by hand (counted in the total). */
  wmsOperatorTasksOpen: number
  /** Standing refusals of an action (an order change the warehouse could not take, a split order that cannot complete) that need a person: serious and medium ones (counted in the total). */
  refusedActionsOpen: number
  /** WooCommerce orders that no longer match the IMS order (WC_ORDER_DIVERGED; counted in the total). Read-only: IMS changed nothing. */
  wcOrderDivergencesOpen: number
  /** Dirty stock-guard orders WooCommerce confirmed it no longer has, awaiting an administrator (they keep holding positive stock pushes). */
  wcDeletedOrderHoldsOpen: number
  unresolvedDrift: number
  /** Open systemic-failure incidents: a sweep read a pass as a connector-wide fault and parked nothing (counted in the total). */
  systemicFailures: number
  /**
   * o3d-0bfh r6 (Codex HIGH): accounting sync rows that finished posting still owing follow-up work,
   * on a connector where NOTHING re-reads the marker. The row is the durable record of the debt; this
   * is the view that makes it visible without depending on a second write having landed.
   */
  accountingFollowUpObligations: number
  /**
   * o3d-j625 r4: postings the enqueues REFUSED — a retired chart, a document id that cannot be shown to
   * belong to the connector it would post to, a payment account belonging to another connector. Counted
   * in the total because that is the whole point of the decision: a refusal nobody is looking for is a
   * silent non-posting, and these clear only when the posting is actually made.
   */
  accountingPostingRefusals: number
  /**
   * o3d-j625 r10: how many of the number above are PROVISIONAL claims still waiting to be reconciled,
   * rather than established debts. Included in `accountingPostingRefusals` (they are listed in the same
   * section) and broken out so "the inbox total went up" can be told from "a posting is owed".
   */
  accountingPostingRefusalsUnconfirmed: number
  /**
   * o3d-j625 r18 (Codex round 17, HIGH 2): how many postings an operator is settling BY HAND right now.
   *
   * NOT added to `total`, deliberately. A claim is not new work — it is somebody already doing the work on a
   * refusal that `accountingPostingRefusals` has already counted, and adding it would double-count the same
   * debt and make the inbox badge go UP when an operator starts settling something. It is here so the claims
   * section can state its true size when its own cap bites, and so "N postings are being settled by hand" is
   * answerable without listing them.
   */
  accountingHandPostClaims: number
  total: number
}

export type ExceptionInboxData = {
  summary: ExceptionInboxSummary
  maintenanceRecovery: MaintenanceRecoveryState
  wmsPushDeadLetters: WmsPushDeadLetterRow[]
  outboxFailures: OutboxFailureRow[]
  deadReceiptEvents: DeadReceiptEventRow[]
  heldUnknownAsnEvents: HeldUnknownAsnEventRow[]
  refundSyncParks: RefundSyncParkRow[]
  openFeeRepayments: OpenFeeRepaymentRow[]
  creditNoteDuplicateHolds: CreditNoteDuplicateHoldRow[]
  stuckDispatches: StuckDispatchRow[]
  pennyMismatches: PennyMismatchRow[]
  orderReconcileDrift: OrderReconcileDriftRow[]
  productStructureConflicts: ProductStructureConflictRow[]
  wcOrderEdits: WcOrderEditDriftRow[]
  wcHandLinkedStatusChanges: WcOrderEditDriftRow[]
  blockedWcOrders: BlockedWcOrderRow[]
  wcCompletionRefusals: WcCompletionRefusalRow[]
  doublePostageFlags: DoublePostageRow[]
  unresolvedDrift: UnresolvedDriftRow[]
  /** The open connector-wide failures the sweeps declined to isolate. Read-only: they clear themselves on the first healthy pass. */
  systemicFailures: SystemicFailureIncidentRow[]
  accountingFollowUpObligations: AccountingFollowUpObligationRow[]
  accountingPostingRefusals: AccountingPostingRefusalRow[]
  accountingPostingRefusalsResolved: ResolvedAccountingPostingRefusalRow[]
  /** o3d-j625 r18 (Codex round 17, HIGH 2): every active hand-posting claim, independent of the list above. */
  accountingHandPostClaims: AccountingHandPostClaimRow[]
  /**
   * o3d-j625 r20 (Codex round 19, HIGH): the cursor to the NEXT page of claims, or `null` when this is the
   * last. Its presence is what makes the section a WALK rather than a cap — see HAND_POST_CLAIM_PAGE.
   */
  accountingHandPostClaimsNextCursor: string | null
  /**
   * o3d-j625 r22 (Codex round 21, HIGH): the claims held LONGEST, age-ordered, independent of the walk — the
   * surfacing that oldest-claim-first bought before the walk moved to identity ordering.
   */
  accountingHandPostClaimsLongestHeld: AccountingHandPostClaimRow[]
  /** The numbers and page links of the records the rows above name only by stored id, keyed `Type/id`. Display only. */
  recordLinks?: RecordLinks
}

// Codex r4: only PERMANENT_FAILED rows are actionable exceptions — a
// RETRYABLE_FAILED row is still on the processor's automatic retry ladder and
// either recovers or lands here as PERMANENT_FAILED. Listing mid-backoff rows
// would surface self-resolving noise, and "acknowledging" them (flipping to
// PERMANENT_FAILED) would not have removed them from this same list.
const KNOWN_OUTBOX_STATUS_VALUES = Object.values(INTEGRATION_OUTBOX_STATUS)
const OUTBOX_FAILURE_STATUSES = [
  INTEGRATION_OUTBOX_STATUS.PERMANENT_FAILED,
]

/**
 * WHAT COUNTS AS AN ACTIONABLE REFUND PARK — POSITIVELY (o3d-xnwu r7, Codex HIGH).
 *
 * This used to carry one more clause: every row whose payload's top-level `reason` equalled the
 * pending-FX queue marker was EXCLUDED, to keep the missing-FX queue out of the inbox. A refund park
 * persists the RAW WOOCOMMERCE REFUND, and `reason` on a WooCommerce refund is free text a human
 * types when they issue it. So an operator who happened to type `missing_fx_rate` as their refund
 * reason hid their own park from the one page that can recover it — and because a foreign park now
 * HOLDS the refund delivery (see the cross-order guard in refund-sync.ts), that was not cosmetic: it
 * was a permanent hold with no visible way to resolve it.
 *
 * The clause was also never the thing keeping FX rows out. Those rows carry no `entityId`, which
 * `entityId: { not: null }` already excludes; the exclusion was a guess added on top, and the guess
 * was the part that could be wrong. So the whole predicate now lives in one place, made of columns
 * IMS writes — see `activeRefundParkWhere`, which the refund sync's cross-order guard and the park
 * upsert use too, and which the pending-FX queue is disjoint from by construction rather than by
 * inspection of payload contents.
 *
 * QUARANTINED (o3d-w00 #2/#5 / o3d-iup) is in the set deliberately: a monetary-only refund parked
 * because the order isn't uniformly taxed has no SalesOrderRefund and the sweep skips it, so this
 * inbox is the ONLY way an operator sees and recovers it.
 */
const REFUND_PARK_WHERE = activeRefundParkWhere()

/**
 * Stuck dispatch reconciliations have no first-class entity (dispatch-sweep.ts
 * "re-errors each run"): derive them from the error logs of the most recent
 * finished DISPATCH_SYNC sweep. Anything listed here failed on the latest run
 * and will keep failing until an operator intervenes.
 */
// 6oyu.2: stuck dispatches are now first-class — the dispatch sweep dead-letters
// a link after DISPATCH_MAX_CONSECUTIVE_FAILURES consecutive reconcile errors
// (dispatchDeadLetteredAt set, link leaves the sweep's candidate set).
// Scoped to the sweep's own candidate states (Codex r4): a link that later goes
// HELD/CANCELLED/push-DEAD_LETTER is no longer a dispatch question — those
// surface through their own flows — so it must not linger here as an exception.
// o3d-bjc.9: a QUARANTINED link belongs here for the same reason a dead-lettered
// one does — it has left the sweep and only an operator can bring it back. It was
// missing, and the quarantine notification points at this page, so the advertised
// workflow simply did not exist for it.
const STUCK_DISPATCH_STATES = {
  state: { in: ['SYNCED' as const, 'MERGED' as const] },
}

const STUCK_DISPATCH_WHERE = {
  ...STUCK_DISPATCH_STATES,
  OR: [
    { dispatchDeadLetteredAt: { not: null } },
    { dispatchUnresolvedAt: { not: null } },
  ],
}

function countStuckDispatches(): Promise<number> {
  return db.wmsOrderPushLink.count({ where: STUCK_DISPATCH_WHERE })
}

async function loadStuckDispatches(): Promise<StuckDispatchRow[]> {
  // Two queries, each capped, then merged and re-capped on the EFFECTIVE held
  // timestamp. A single ordered query cannot do this: sorting by
  // dispatchDeadLetteredAt first puts every dead letter ahead of every
  // unresolved-only row (nulls last), so 50 existing dead letters would hide
  // every new quarantine from the page its own notification links to.
  const select = {
    orderId: true,
    connector: true,
    externalOrderNumber: true,
    dispatchFailureCount: true,
    dispatchLastError: true,
    dispatchDeadLetteredAt: true,
    dispatchUnresolvedCount: true,
    dispatchUnresolvedError: true,
    dispatchUnresolvedAt: true,
    order: { select: { orderNumber: true, status: true } },
  } as const

  const [deadLettered, quarantined] = await Promise.all([
    db.wmsOrderPushLink.findMany({
      where: { ...STUCK_DISPATCH_STATES, dispatchDeadLetteredAt: { not: null } },
      orderBy: { dispatchDeadLetteredAt: 'desc' },
      take: SECTION_LIMIT,
      select,
    }),
    db.wmsOrderPushLink.findMany({
      // Dead-lettered rows are reported by the query above (the dead-letter is
      // the stronger statement), so exclude them here rather than de-duplicating.
      where: { ...STUCK_DISPATCH_STATES, dispatchUnresolvedAt: { not: null }, dispatchDeadLetteredAt: null },
      orderBy: { dispatchUnresolvedAt: 'desc' },
      take: SECTION_LIMIT,
      select,
    }),
  ])

  const rows = mergeStuckDispatchRows([...deadLettered, ...quarantined], SECTION_LIMIT)

  // o3d-rbyg round 2, Codex finding 3: say WHY, and only then can the page offer the right remedy.
  //
  // A link parked by the withdrawal fence looks exactly like a link parked by five failed
  // reconciles, and the one action on offer — Replay — is the wrong one for it: the screen still
  // sees the withdrawal, so a replay re-parks it, for ever. Screened through the SAME local
  // evidence the sweep's fence reads, so the page cannot claim a reason the fence would not.
  const { screenLocalWithdrawalEvidence } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
  const standing = await screenLocalWithdrawalEvidence(rows.map((row) => row.orderId))
  return rows.map((row) => (standing.has(row.orderId) ? { ...row, withdrawalStanding: true } : row))
}

/**
 * o3d-y89x / o3d-fjqk: a WooCommerce product and its IMS twin DISAGREE about the row's shape,
 * so part of the payload could not be applied. One rule, both directions (o3d-y89x r3):
 *
 *   - WooCommerce says VARIABLE and the IMS row cannot be a parent (a KIT, a row that is
 *     itself somebody's child, a live row the editor would refuse to transform): the
 *     variations exist nowhere in IMS;
 *   - WooCommerce says SIMPLE and the IMS row is a VARIABLE parent: its type and price go
 *     unwritten and its IMS variants stay standing;
 *   - or a single variation SKU resolves to an IMS row belonging to a different parent.
 *
 * The connector refuses to flatten the IMS side in every case, because the structure it would
 * destroy is IMS-owned and WooCommerce never asked for it to go. An IMS KIT paired with a
 * WooCommerce SIMPLE product is NOT here: both sides agree the row is not a parent, so nothing
 * went unapplied and that ordinary bundle pairing stays silent.
 *
 * Written by the product sync itself, deduplicated to ONE open row per pairing, and DELETED
 * by the next sync that completes cleanly — so this list is live rather than a log, and the
 * rows need no acknowledge action: resolving the conflict is what removes them. The product
 * reconcile cursor does not advance past a conflicted product, so the retry is automatic.
 */
const PRODUCT_STRUCTURE_CONFLICT_WHERE = {
  connector: 'woocommerce',
  direction: 'FROM_CONNECTOR' as const,
  entityType: 'Product',
  status: 'QUARANTINED' as const,
}

function countProductStructureConflicts(): Promise<number> {
  return db.shoppingSyncLog.count({ where: PRODUCT_STRUCTURE_CONFLICT_WHERE })
}

async function loadProductStructureConflicts(): Promise<ProductStructureConflictRow[]> {
  const rows = await db.shoppingSyncLog.findMany({
    where: PRODUCT_STRUCTURE_CONFLICT_WHERE,
    orderBy: { createdAt: 'desc' },
    take: SECTION_LIMIT,
    select: { id: true, entityId: true, externalId: true, errorMessage: true, createdAt: true },
  })

  const productIds = rows.map((row) => row.entityId).filter((id): id is string => Boolean(id))
  const products = productIds.length > 0
    ? await db.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, sku: true, name: true, type: true },
      })
    : []
  const productById = new Map(products.map((product) => [product.id, product]))

  return rows.map((row) => {
    const product = row.entityId ? productById.get(row.entityId) : undefined
    return {
      id: row.id,
      productId: row.entityId,
      sku: product?.sku ?? null,
      productName: product?.name ?? null,
      productType: product?.type ?? null,
      externalProductId: row.externalId,
      detail: row.errorMessage,
      foundAt: row.createdAt.toISOString(),
    }
  })
}

async function countWcCompletionRefusals(): Promise<number> {
  return (await loadOpenWcCompletionRefusals()).length
}

async function loadWcCompletionRefusals(): Promise<WcCompletionRefusalRow[]> {
  return (await loadOpenWcCompletionRefusals(SECTION_LIMIT)).map((row) => ({
    id: row.id,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    externalOrderId: row.externalOrderId,
    refusal: row.refusal,
    detail: row.error,
    occurrences: row.occurrences,
    raisedAt: row.raisedAt,
  }))
}

const DOUBLE_POSTAGE_WHERE = { doublePostageAt: { not: null } } as const

function countDoublePostageFlags(): Promise<number> {
  return db.wmsOrderPushLink.count({ where: DOUBLE_POSTAGE_WHERE })
}

async function loadDoublePostageFlags(): Promise<DoublePostageRow[]> {
  const links = await db.wmsOrderPushLink.findMany({
    where: DOUBLE_POSTAGE_WHERE,
    orderBy: { doublePostageAt: 'desc' },
    take: SECTION_LIMIT,
    select: {
      orderId: true,
      connector: true,
      externalOrderNumber: true,
      doublePostageAt: true,
      doublePostageDetail: true,
      order: { select: { orderNumber: true, externalOrderNumber: true } },
    },
  })
  return links.map((link) => ({
    orderId: link.orderId,
    orderNumber: link.order.externalOrderNumber ?? link.order.orderNumber,
    connector: link.connector,
    externalOrderNumber: link.externalOrderNumber,
    detail: link.doublePostageDetail ?? '',
    flaggedAt: (link.doublePostageAt ?? new Date(0)).toISOString(),
  }))
}

function countWcOrderEdits(): Promise<number> {
  return db.shoppingSyncLog.count({ where: wcOrderEditDriftWhere() })
}

function countWcHandLinkedStatusChanges(): Promise<number> {
  return db.shoppingSyncLog.count({ where: wcHandLinkedStatusWhere() })
}

async function loadWcOrderEdits(): Promise<WcOrderEditDriftRow[]> {
  return loadWcOrderRows(wcOrderEditDriftWhere())
}

async function loadWcHandLinkedStatusChanges(): Promise<WcOrderEditDriftRow[]> {
  return loadWcOrderRows(wcHandLinkedStatusWhere())
}

async function loadWcOrderRows(where: ReturnType<typeof wcOrderEditDriftWhere> | ReturnType<typeof wcHandLinkedStatusWhere>): Promise<WcOrderEditDriftRow[]> {
  const rows = await db.shoppingSyncLog.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: SECTION_LIMIT,
    select: { id: true, entityId: true, externalId: true, errorMessage: true, createdAt: true },
  })
  const orderIds = rows.map((row) => row.entityId).filter((id): id is string => Boolean(id))
  const orders = orderIds.length > 0
    ? await db.salesOrder.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true, externalOrderNumber: true } })
    : []
  const byId = new Map(orders.map((order) => [order.id, order]))
  return rows.map((row) => {
    const order = row.entityId ? byId.get(row.entityId) : undefined
    return {
      id: row.id,
      orderId: row.entityId,
      orderNumber: order?.orderNumber ?? null,
      externalOrderNumber: order?.externalOrderNumber ?? row.externalId,
      detail: row.errorMessage,
      foundAt: row.createdAt.toISOString(),
    }
  })
}

function countBlockedWcOrders(): Promise<number> {
  return db.shoppingSyncLog.count({ where: wcBlockedOrderQueueWhere() })
}

async function loadBlockedWcOrders(): Promise<BlockedWcOrderRow[]> {
  const rows = await db.shoppingSyncLog.findMany({
    where: wcBlockedOrderQueueWhere(),
    // The drain re-stamps `createdAt` on every attempt, so this is most-recently-checked first; the
    // row reports when the block was FIRST recorded from the payload's `refusedAt`.
    orderBy: { createdAt: 'desc' },
    take: SECTION_LIMIT,
    select: { id: true, externalId: true, payload: true, errorMessage: true, createdAt: true },
  })
  return rows.map((row) => {
    const payload = isWcAdmissionRefusalPayload(row.payload) ? row.payload : null
    return {
      id: row.id,
      externalOrderId: payload?.externalOrderId ?? row.externalId ?? '',
      externalOrderNumber: payload?.externalOrderNumber ?? '',
      reason: payload?.reason ?? '',
      detail: payload?.detail ?? row.errorMessage,
      attempts: payload?.attempts ?? 0,
      blockedAt: payload?.refusedAt ?? row.createdAt.toISOString(),
      manualImport: payload?.manualImport
        ? { kind: payload.manualImport.kind, difference: payload.manualImport.difference, tolerance: payload.manualImport.tolerance, currency: payload.manualImport.currency, orderTotal: payload.manualImport.orderTotal ?? null, customerName: payload.manualImport.customerName ?? null, customerEmail: payload.manualImport.customerEmail ?? null }
        : null,
    }
  })
}

/**
 * q66in.4.4: drift findings are DURABLE wms_order_discrepancies rows — the
 * capped sweep upserts them and resolves a row only when that specific order
 * re-verifies clean, so a newer (necessarily partial) run never clears truth.
 */
const ORDER_DRIFT_WHERE = { status: 'OPEN' }

function countOrderReconcileDrift(): Promise<number> {
  return db.wmsOrderDiscrepancy.count({ where: ORDER_DRIFT_WHERE })
}

async function loadOrderReconcileDrift(): Promise<OrderReconcileDriftRow[]> {
  const rows = await db.wmsOrderDiscrepancy.findMany({
    where: ORDER_DRIFT_WHERE,
    orderBy: [{ category: 'asc' }, { firstSeenAt: 'asc' }],
    take: SECTION_LIMIT,
    select: {
      orderId: true,
      category: true,
      connector: true,
      detail: true,
      externalOrderNumber: true,
      lastSeenAt: true,
      order: { select: { id: true, orderNumber: true, externalOrderNumber: true } },
    },
  })
  // o3d-2k5r r6: the affordance needs the create predicate's own verdict, so the control cannot
  // render for an order the sweep would never select. Evaluated by the DATABASE, from the same
  // where-clause `createCandidates` selects on — one query for the whole page, and only for the
  // rows that could carry a control at all.
  //
  // A finding belonging to a connector that is not the active one gets `false` by construction: it
  // is absent from the eligibility query, which is asked of the active connector's bindings. That
  // is the right answer — its warehouse cannot be asked anything, and the action refuses it too.
  const missing = rows.filter((row) => row.category === 'MISSING_IN_WMS')
  const pluginState = await getIntegrationPluginState()
  // Round 10, Codex HIGH 1: no connector and an ambiguous enabled set both mean no control renders.
  // The affordance offers to CREATE an order in a warehouse; offering it for a guessed warehouse is
  // how the order is created in the wrong one.
  const activeConnectorId = enabledWmsConnectorId(pluginState)
  const eligible = activeConnectorId
    ? await wmsCreateEligibleOrderIds(activeConnectorId, missing.map((row) => row.orderId))
    : new Set<string>()
  return rows.map((row) => buildOrderReconcileDriftRow({ ...row, createEligible: eligible.has(row.orderId) }))
}

/**
 * o3d-hl8l r5: the maintenance-recovery state, read unlocked because this is a render. Both actions
 * re-read every one of these rows `FOR UPDATE` before acting, so a stale page can only ever cause a
 * refusal — never a wrong write.
 */
async function loadMaintenanceRecoveryState(): Promise<MaintenanceRecoveryState> {
  const rows = await db.setting.findMany({
    where: { key: { in: [MAINTENANCE_ENABLED_KEY, MAINTENANCE_HOLD_KEY, WMS_BOOKED_IN_RECHECK_DUE_KEY] } },
    select: { key: true, value: true },
  })
  return buildMaintenanceRecoveryState(new Map(rows.map((row) => [row.key, row.value])))
}

/**
 * The open systemic-failure incidents of the ACTIVE connector (a disabled connector's leftover row blocks nothing). Read-only on this
 * page: the incident is the sweep's own state and ends on the first pass that works.
 */
async function loadActiveSystemicIncidents(): Promise<SystemicFailureIncidentRow[]> {
  const connectorId = await getEnabledWmsConnectorId()
  return connectorId ? loadSystemicFailureIncidents([connectorId]) : []
}

/** True per-source totals — never capped by the display limit (Codex r3/r5). */
async function loadExceptionCounts(): Promise<ExceptionInboxSummary> {
  // o3d-0bfh r8 (Codex HIGH): the settling grace is aged against the DATABASE's clock, never this
  // host's. Read before the batch because the predicate is built from it; `null` (unreadable clock)
  // means no grace at all, which lists every marked row — noise in the safe direction.
  const followUpDatabaseNow = await readFollowUpObligationDatabaseNow(db)
  const wcHandLinkedStatusChanges = await countWcHandLinkedStatusChanges()
  const [wmsPushDeadLetters, outboxFailures, deadReceipts, heldUnknownAsnEvents, deadWebhooks, deadShoppingWebhooks, refundSyncParks, pennyMismatches, stuckDispatches, orderReconcileDrift, productStructureConflicts, wcOrderEdits, blockedWcOrders, wcCompletionRefusals, doublePostageFlags, driftIncidents, accountingFollowUpObligations, outstandingPostingRefusals, unconfirmedPostingRefusals, handPostClaims] = await Promise.all([
    // o3d-92fu / o3d-2k5r: the count is over EVERY blocked push state, not DEAD_LETTER alone — a
    // VALIDATION_FAILED or AMBIGUOUS_CREATE order reaches the warehouse only via a human, so it
    // belongs in the same total. Kept through the merge with o3d-0bfh's follow-up obligations.
    db.wmsOrderPushLink.count({ where: WMS_PUSH_INBOX_WHERE }),
    db.integrationOutbox.count({ where: { OR: [{ status: { in: OUTBOX_FAILURE_STATUSES } }, UNKNOWN_RELEASE_STATUS_ROW_WHERE] } }),
    db.wmsInboundReceiptEvent.count({ where: { processingStatus: DEAD_RECEIPT_EVENT_STATUS } }),
    db.wmsInboundReceiptEvent.count({ where: buildHeldUnknownAsnEventWhere() }),
    db.wmsWebhookEvent.count({ where: { processingStatus: DEAD_RECEIPT_EVENT_STATUS } }),
    // Store (WooCommerce) deliveries that ran out of retries, including order and refund deliveries held because
    // the sending store could not be proven: they dead-letter in shopping_webhook_events, not the WMS tables.
    db.shoppingWebhookEvent.count({ where: DEAD_SHOPPING_WEBHOOK_WHERE }),
    db.shoppingSyncLog.count({ where: REFUND_PARK_WHERE }),
    db.wmsOrderPushLink.count({ where: { totalMismatchPence: { not: null } } }),
    countStuckDispatches(),
    countOrderReconcileDrift(),
    countProductStructureConflicts(),
    countWcOrderEdits(),
    countBlockedWcOrders(),
    countWcCompletionRefusals(),
    countDoublePostageFlags(),
    // Only the ACTIVE connector: a disabled one's leftover incident is not
    // blocking anything, and showing it would invite an isolate on stale
    // evidence (o3d-bjc.12).
    getEnabledWmsConnectorId().then((id) => (id ? loadUnresolvedDriftIncidents([id]) : [])),
    // o3d-0bfh r6 (Codex HIGH). NOT scoped to the active connector: a row on a retired connector that owes a
    // payment owes it whether or not that connector is the one enabled today, and the whole reason
    // the row is here is that nothing will ever come back to it on its own.
    db.accountingSyncLog.count({ where: buildFollowUpObligationBacklogWhere({ databaseNow: followUpDatabaseNow }) }),
    // o3d-j625 r4: outstanding refusals. NOT scoped to the active connector, for the same reason the
    // follow-up obligations are not: a posting owed to the books you switched away from is still owed.
    db.accountingPostingRefusal.count({ where: { resolvedAt: null } }),
    // o3d-j625 r10: and the provisional claims past their grace — a refusal a business transaction held
    // because it could not take the posting key, which nothing has reconciled. Counted here rather than
    // left to the integration-outbox section so that a reconciler which never runs is visible as what it
    // is: a posting whose fate IMS has not established.
    countUnreconciledProvisionalPostingRefusals({ client: db }),
    // o3d-j625 r18 (Codex round 17, HIGH 2): how many postings are being settled by hand right now. Its own
    // count, so the claims section can say "showing N of M" when its cap bites — see HAND_POST_CLAIM_LIMIT
    // for why a claim must never be discoverable only through the oldest-50 refusal page.
    db.accountingPostingRefusal.count({ where: { resolvedAt: null, handPostClaimedAt: { not: null } } }),
  ])

  const giftCardLinesToResolve = await db.shoppingSyncLog.count({ where: giftCardUnsettledHoldWhere() })
  const openFeeRepayments = await db.salesOrderRefund.count({ where: OPEN_FEE_REPAYMENT_WHERE })
  await pruneResolvedDuplicateHolds()
  const creditNoteDuplicateHolds = await db.salesOrderRefund.count({ where: CREDIT_NOTE_DUPLICATE_HOLD_WHERE })
  const wmsOperatorTasksOpen = await db.wmsOperatorTask.count({ where: { status: 'OPEN' } })
  // HIGH and MEDIUM only: LOW is noise by design (listed on the page, never counted).
  const refusedActionsOpen = await db.refusedAction.count({ where: { resolvedAt: null, severity: { in: ['HIGH', 'MEDIUM'] } } })
  const wcOrderDivergencesOpen = await db.wcOrderDivergence.count({ where: { resolvedAt: null } })
  const wcDeletedOrderHoldsOpen = await countConfirmedDeletedDirtyOrders(db)
  const systemicFailures = (await loadActiveSystemicIncidents()).length
  const maintenanceRecovery = countMaintenanceRecovery(await loadMaintenanceRecoveryState())
  const deadReceiptEvents = deadReceipts + deadWebhooks + deadShoppingWebhooks
  return {
    maintenanceRecovery,
    wmsPushDeadLetters,
    outboxFailures,
    deadReceiptEvents,
    heldUnknownAsnEvents,
    refundSyncParks,
    openFeeRepayments,
    creditNoteDuplicateHolds,
    stuckDispatches,
    pennyMismatches,
    orderReconcileDrift,
    productStructureConflicts,
    wcOrderEdits,
    wcHandLinkedStatusChanges,
    blockedWcOrders,
    wcCompletionRefusals,
    doublePostageFlags,
    giftCardLinesToResolve,
    wmsOperatorTasksOpen,
    refusedActionsOpen,
    wcOrderDivergencesOpen,
    wcDeletedOrderHoldsOpen,
    unresolvedDrift: driftIncidents.length,
    systemicFailures,
    accountingFollowUpObligations,
    accountingPostingRefusals: outstandingPostingRefusals + unconfirmedPostingRefusals,
    accountingPostingRefusalsUnconfirmed: unconfirmedPostingRefusals,
    // Not in `total` — see the field's own comment: an operator settling a refusal is not a second debt.
    accountingHandPostClaims: handPostClaims,
    total: maintenanceRecovery + wmsPushDeadLetters + outboxFailures + deadReceiptEvents + heldUnknownAsnEvents + refundSyncParks + openFeeRepayments + creditNoteDuplicateHolds
      + stuckDispatches + pennyMismatches + orderReconcileDrift + productStructureConflicts + wcOrderEdits + wcHandLinkedStatusChanges + blockedWcOrders + wcCompletionRefusals + doublePostageFlags + giftCardLinesToResolve + wmsOperatorTasksOpen + refusedActionsOpen + wcOrderDivergencesOpen + wcDeletedOrderHoldsOpen + driftIncidents.length + systemicFailures
      + accountingFollowUpObligations + outstandingPostingRefusals + unconfirmedPostingRefusals,
  }
}

export async function getExceptionInboxSummary(): Promise<ExceptionInboxSummary> {
  // Codex P1: failure rows carry order ids, connector errors and refund ids —
  // gate reads on the sync permission (READONLY/SUPPLIER must not see them).
  //
  // The /sync banner loader no longer swallows this into a hidden banner: /sync now requires
  // `sync` at the page boundary, so a role without it never gets here, and a denial that DID
  // reach the page is fatal there rather than being rendered as an unavailable panel.
  await requirePermission('sync')
  return loadExceptionCounts()
}

/**
 * o3d-w00 (Codex r7 #3): the UNITS the parked WooCommerce refund returned, keyed by the ORDER line item
 * they came off.
 *
 * A quarantine stops the refund BEFORE `createRefund`, so the restock the itemised route would have
 * performed never happens — and until now the Record-manually path that resolves the quarantine sent
 * `qty: 0` for every allocation and no return warehouse, so the units were not merely un-restocked but
 * unrecorded: nothing on the refund, nothing in the activity log, no way to find them afterwards. The
 * refusal was therefore not a refusal at all for the inventory half of the refund, it was a silent
 * write-off — and it now happens on more refunds, because the posted-VAT fence quarantines itemised
 * refunds, which are exactly the ones that carry quantities.
 *
 * The payload is the refund WooCommerce sent, so the quantities are read from it rather than typed in:
 * they are the same figures the automatic route would have restocked (`refundedOrderLineId` resolves
 * the `_refunded_item_id` meta, since Woo mints a fresh item id per refund line). The operator still
 * attributes the MONEY; the units are a fact of the payload, not an opinion.
 */
function readParkedRefundedQuantities(payload: unknown): Map<number, number> {
  const quantities = new Map<number, number>()
  if (payload == null || typeof payload !== 'object') return quantities
  const lineItems = (payload as { line_items?: unknown }).line_items
  if (!Array.isArray(lineItems)) return quantities
  for (const lineItem of lineItems) {
    if (lineItem == null || typeof lineItem !== 'object') continue
    const quantity = Math.abs(Number((lineItem as { quantity?: unknown }).quantity ?? 0))
    if (!Number.isFinite(quantity) || quantity <= 0) continue
    const orderLineId = refundedOrderLineId(lineItem as WcRefundLineItem)
    if (!Number.isFinite(orderLineId) || orderLineId <= 0) continue
    quantities.set(orderLineId, (quantities.get(orderLineId) ?? 0) + quantity)
  }
  return quantities
}

export async function getExceptionInboxData(): Promise<ExceptionInboxData> {
  // o3d-j625 r16: the session is kept now — a hand-post claim has to be rendered as MINE or SOMEBODY
  // ELSE'S, and which of the two it is decides which actions the page offers. The server re-decides both
  // from the stored row when an action is submitted; this only affects what is shown.
  const viewer = await requirePermission('sync')
  const viewerId = viewer.user.id

  const counts = await loadExceptionCounts()
  // The same database-clock reading rule as the counts above (o3d-0bfh r8). Taken again rather than
  // threaded through, because the two loads are independent reads and a cutoff a few milliseconds
  // apart cannot change which side of a five-minute grace a row falls on.
  const followUpDatabaseNow = await readFollowUpObligationDatabaseNow(db)
  const wcHandLinkedStatusRows = await loadWcHandLinkedStatusChanges()
  const [pushLinks, outbox, heldUnknownAsnRows, deadReceiptRows, deadWebhookRows, deadShoppingWebhookRows, refundLogs, stuckDispatches, mismatchLinks, orderReconcileDrift, productStructureConflicts, wcOrderEditRows, blockedWcOrderRows, wcCompletionRefusalRows, doublePostageRows, driftIncidents, followUpObligationRows, postingRefusalRows] = await Promise.all([
    db.wmsOrderPushLink.findMany({
      where: WMS_PUSH_INBOX_WHERE,
      orderBy: { lastAttemptAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        holdNoticeAt: true,
        cancelNoticeAt: true,
        amendNoticeAt: true,
        orderId: true,
        connector: true,
        state: true,
        attempts: true,
        dispatchedCallFloor: true,
        // o3d-2k5r r5: every column `decideWmsPushReplay` reads, so the row's affordance is the
        // action's own answer rather than a re-derivation from `state`.
        externalOrderId: true,
        pushedAt: true,
        lastError: true,
        lastAttemptAt: true,
        order: { select: { id: true, orderNumber: true, externalOrderNumber: true, paidAt: true } },
      },
    }),
    // The admin list filter takes a single status, so query each failure status
    // and merge — filtering one mixed recent page would hide failures older
    // than the newest 50 rows of ANY status.
    // Plus release rows in a status this binary does not know: they block dispatch and no other read raises them.
    Promise.all([
      ...OUTBOX_FAILURE_STATUSES.map((status) => listIntegrationOutboxAdminRows({ status, limit: SECTION_LIMIT })),
      db.integrationOutbox.findMany({ where: UNKNOWN_RELEASE_STATUS_ROW_WHERE, orderBy: { updatedAt: 'desc' }, take: SECTION_LIMIT })
        .then((rows) => ({ rows: rows.map(toAdminIntegrationOutboxRow) })),
    ])
      .then((results) => results
        .flatMap((result) => result.rows)
        .sort((left, right) => new Date(right.updatedAt as never).getTime() - new Date(left.updatedAt as never).getTime())
        .slice(0, SECTION_LIMIT)),
    db.wmsInboundReceiptEvent.findMany({
      where: buildHeldUnknownAsnEventWhere(),
      orderBy: { receivedAt: 'asc' },
      take: SECTION_LIMIT,
      select: { id: true, externalEventId: true, externalAsnId: true, receivedAt: true, nextRetryAt: true },
    }),
    db.wmsInboundReceiptEvent.findMany({
      where: { processingStatus: DEAD_RECEIPT_EVENT_STATUS },
      orderBy: { deadLetteredAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        id: true,
        connector: true,
        externalEventId: true,
        externalAsnId: true,
        processingAttempts: true,
        lastError: true,
        deadLetteredAt: true,
      },
    }),
    // Codex r5: order/inventory webhooks dead-letter in their own table
    // (wms_webhook_events) with the same retry machinery — include them.
    db.wmsWebhookEvent.findMany({
      where: { processingStatus: DEAD_RECEIPT_EVENT_STATUS },
      orderBy: { deadLetteredAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        id: true,
        connector: true,
        eventType: true,
        externalEventId: true,
        processingAttempts: true,
        lastError: true,
        deadLetteredAt: true,
      },
    }),
    db.shoppingWebhookEvent.findMany({
      where: DEAD_SHOPPING_WEBHOOK_WHERE,
      orderBy: { updatedAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        id: true,
        connector: true,
        resource: true,
        topic: true,
        externalEventId: true,
        attempts: true,
        lastError: true,
        updatedAt: true,
      },
    }),
    db.shoppingSyncLog.findMany({
      where: REFUND_PARK_WHERE,
      orderBy: { createdAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        id: true,
        status: true,
        entityId: true,
        externalId: true,
        errorMessage: true,
        createdAt: true,
        // o3d-w00 (Codex r1 #3): the parked WcRefund. Its gross `amount` is what the operator has to
        // allocate across the order lines in the Record-manually path.
        payload: true,
      },
    }),
    loadStuckDispatches(),
    db.wmsOrderPushLink.findMany({
      where: { totalMismatchPence: { not: null } },
      orderBy: { lastAttemptAt: 'desc' },
      take: SECTION_LIMIT,
      select: {
        orderId: true,
        connector: true,
        totalMismatchPence: true,
        externalOrderNumber: true,
        order: { select: { orderNumber: true, currency: true } },
      },
    }),
    loadOrderReconcileDrift(),
    loadProductStructureConflicts(),
    loadWcOrderEdits(),
    loadBlockedWcOrders(),
    loadWcCompletionRefusals(),
    loadDoublePostageFlags(),
    // Only the ACTIVE connector: a disabled one's leftover incident is not
    // blocking anything, and showing it would invite an isolate on stale
    // evidence (o3d-bjc.12).
    getEnabledWmsConnectorId().then((id) => (id ? loadUnresolvedDriftIncidents([id]) : [])),
    // o3d-0bfh r6 (Codex HIGH) — the rows behind the count above. Capped like every other section;
    // the count is the real total, so the client renders "showing N of M".
    db.accountingSyncLog.findMany({
      where: buildFollowUpObligationBacklogWhere({ databaseNow: followUpDatabaseNow }),
      orderBy: buildFollowUpObligationBacklogOrderBy(),
      take: SECTION_LIMIT,
      select: {
        id: true,
        connector: true,
        type: true,
        status: true,
        referenceType: true,
        referenceId: true,
        externalTransactionId: true,
        settlementBasis: true,
        abandonedBeforeRemoteCall: true,
        backReferenceFollowUpsPendingAt: true,
        // r8: the AGE columns, and both are stamped by the DATABASE. `owedSince` is the claim's own
        // clock_timestamp() stamp, else createdAt (a database now() default). NOT the marker, which
        // is a generation; and NOT syncedAt, which an application host writes with new Date().
        backReferenceFollowUpsClaimedAtDatabaseClock: true,
        createdAt: true,
      },
    }),
    // o3d-j625 r4 — the refused postings behind the count above. Oldest debt first: `firstRefusedAt` is
    // when the gap opened, and a refusal that has been repeating for a week is the one to look at, not
    // the one that last happened to run.
    db.accountingPostingRefusal.findMany({
      where: { resolvedAt: null },
      orderBy: { firstRefusedAt: 'asc' },
      take: SECTION_LIMIT,
      select: {
        id: true,
        type: true,
        referenceType: true,
        referenceId: true,
        // o3d-j625 r14: the fourth part of the posting key. Without it the live-row classification below
        // would be about the DOCUMENT rather than the POSTING, and one receipt's queued row would rewrite
        // another receipt's remedy — the o3d-j625 r5 HIGH 3 mistake, in the instruction instead of the row.
        scope: true,
        chartConnector: true,
        activeConnector: true,
        reason: true,
        committed: true,
        remedy: true,
        refusedCount: true,
        firstRefusedAt: true,
        lastRefusedAt: true,
        kind: true,
        // o3d-j625 r16: who is settling this posting by hand right now. The page has to say so — an
        // operator who cannot see that somebody else holds it will post it as well.
        handPostClaimedAt: true,
        handPostClaimedBy: true,
        // o3d-j625 r18: how many postings IMS has declined to queue behind this claim.
        handPostDeferredCount: true,
        handPostDeclineUncountedAt: true,
        // The trace an unmark leaves of the mark it reversed, so the reopened row can say who marked it and with what reference.
        lastMarkedBy: true,
        lastMarkedAt: true,
        lastMarkNote: true,
        unmarkedAt: true,
      },
    }),
  ])

  const refundOrderIds = refundLogs.map((log) => log.entityId).filter((id): id is string => Boolean(id))
  // o3d-w00 (Codex r1 #3 / r2 #3): the QUARANTINED rows are the ones with no automatic route out, so they
  // carry everything the Record-manually dialog needs to describe the refund — the order's LINES and its
  // SHIPPING charge, each with the VAT rate its credit will be posted at and what is left to refund on
  // it. A refund attributed to the real parts of the order is exactly what both refusals (undeterminable
  // basis, non-uniform tax) are waiting for.
  const [refundOrders, priorRefundLines, postingTaxContext] = await Promise.all([
    refundOrderIds.length > 0
      ? db.salesOrder.findMany({
          where: { id: { in: refundOrderIds } },
          select: {
            id: true,
            orderNumber: true,
            status: true,
            currency: true,
            taxRateName: true,
            accountingInvoiceId: true,
            shippingForeign: true,
            shippingService: true,
            // Codex r6 #3: WHO wrote this order's totals. A WooCommerce-imported order is created with
            // its ShoppingOrderLink in the same write, and its taxForeign is the plain sum of the
            // component VAT figures — nothing is netted off it for an order-level discount, the way
            // createSalesOrder does. Without this the shipping derivation refused every WC order
            // carrying an unallocated coupon residual.
            shoppingLinks: { select: { connector: true, handLinked: true } },
            // o3d-w00 (Codex r5 #1): shipping's CHARGED rate is derived from the order's own money —
            // the VAT it records over and above its lines, on the net shipping charge. taxRatePercent
            // is deliberately NOT read: it is the order's header default, which is shipping's rate only
            // on a uniformly taxed order. discountAmount is read because an order-level discount's VAT
            // is netted off the same total and would otherwise be mistaken for shipping's.
            taxForeign: true,
            discountAmount: true,
            discountTaxSplit: true,
            editedInImsAt: true,
            wcLineBaseline: true,
            lines: {
              select: {
                id: true,
                productId: true,
                externalLineItemId: true,
                description: true,
                sku: true,
                // The line's own money snapshot: the NET it was sold at and the VAT taken on it. Codex
                // r4 #1 — this, not the live TaxRate.rate, is what the line was CHARGED at.
                totalForeign: true,
                taxForeign: true,
                taxRateId: true,
                // accountingTaxType (o3d-w00 Codex r3 #1): the identity the credit note posts under, and
                // therefore the rate the operator's gross is really converted at. `rate` is deliberately
                // NOT read — it is today's rate, not the one this order was billed under.
                taxRate: { select: { name: true, reverseCharge: true, accountingTaxType: true } },
              },
            },
          },
        })
      : Promise.resolve([]),
    // What each part of the order has ALREADY been credited, so the dialog offers what is left rather
    // than the original amount — and the action refuses anything above it.
    refundOrderIds.length > 0
      ? db.salesOrderRefundLine.findMany({
          where: { refund: { orderId: { in: refundOrderIds } } },
          select: { salesOrderLineId: true, lineKind: true, totalForeign: true, refund: { select: { orderId: true } } },
        })
      : Promise.resolve([]),
    loadRefundPostingTaxContext(),
  ])
  const refundOrderById = new Map(refundOrders.map((order) => [order.id, order]))
  // The codes each order's POSTED invoice carried its lines on (the targets' rates are those codes' rates, as the refund posts them).
  // Read in small batches (never one query pair per parked order at once): the page can list many parked refunds.
  const postedCodesByOrderId = new Map<string, Awaited<ReturnType<typeof readPostedInvoiceTaxCodes>>>()
  for (let i = 0; i < refundOrders.length; i += 4) {
    const batch = refundOrders.slice(i, i + 4)
    const read = await Promise.all(batch.map((order) => readPostedInvoiceTaxCodes(db, order.id, order.accountingInvoiceId)))
    batch.forEach((order, n) => postedCodesByOrderId.set(order.id, read[n]!))
  }
  // o3d-54p: which WooCommerce order each parked order is linked to. Read for the whole page in one
  // query rather than per row.
  const refundOrderLinks = refundOrderIds.length > 0
    ? await db.shoppingOrderLink.findMany({
        where: { connector: 'woocommerce', orderId: { in: refundOrderIds } },
        select: { orderId: true, externalOrderId: true },
      })
    : []
  const wcOrderIdByOrderId = new Map(refundOrderLinks.map((link) => [link.orderId, link.externalOrderId]))
  const priorRefundedByLineId = new Map<string, Decimal>()
  const priorRefundedShippingByOrderId = new Map<string, Decimal>()
  for (const refundLine of priorRefundLines) {
    if (refundLine.salesOrderLineId) {
      priorRefundedByLineId.set(
        refundLine.salesOrderLineId,
        (priorRefundedByLineId.get(refundLine.salesOrderLineId) ?? toDecimal(0)).add(toDecimal(refundLine.totalForeign)),
      )
    } else if (refundLine.lineKind === 'shipping') {
      const orderId = refundLine.refund.orderId
      priorRefundedShippingByOrderId.set(
        orderId,
        (priorRefundedShippingByOrderId.get(orderId) ?? toDecimal(0)).add(toDecimal(refundLine.totalForeign)),
      )
    }
  }
  const buildAllocationTargets = (order: typeof refundOrders[number] | undefined): RefundParkAllocationTarget[] => {
    if (!order) return []
    // The order-default identity, resolved exactly as createSalesOrderRefund resolves it: the ACTIVE
    // TaxRate named on the order. A deactivated/renamed default leaves shipping with no identity at all,
    // which is a refusal, not a zero.
    const orderDefaultTaxType = order.taxRateName
      ? postingTaxContext.activeTaxTypeByName.get(order.taxRateName) ?? null
      : null
    // The identity an UNLINKED sale amount posts under — what refund-service falls back to for a line
    // with no TaxRate row of its own (Codex r4 #2). Resolved from the whole order, once.
    const orderUniform = resolveOrderUniformTaxIdentity({
      lines: order.lines,
      reverseChargeSalesTaxType: postingTaxContext.reverseChargeSalesTaxType,
    })
    // What the ORDER says its shipping leg was charged (Codex r5 #1): the net shipping charge, and the
    // VAT the order records over and above every one of its lines. IMS has no shipping-VAT column.
    const chargedShipping = chargedShippingSnapshot(order)
    const targets: RefundParkAllocationTarget[] = order.lines.map((line) => {
      // o3d-w00 (Codex r3 #1): the rate the credit note will RE-GROSS this line at, resolved from the
      // accounting tax identity it will post under — NOT the line's nominal TaxRate.rate. Where the two
      // disagree (an unmapped line rate falling back to the order default, an unconfigured reverse-charge
      // swap) the target is refused rather than shown a rate that will not be used.
      const identity = resolvePostedRefundTaxIdentity({
        kind: 'sale',
        lineTaxRate: line.taxRate,
        postedTaxType: postedTaxTypeByLineId([line], postedCodesByOrderId.get(order.id) ?? null).get(line.id) ?? null,
        chargedLine: { currency: order.currency, netForeign: line.totalForeign, taxForeign: line.taxForeign },
        orderDefaultTaxType,
        orderUniform,
        reverseChargeSalesTaxType: postingTaxContext.reverseChargeSalesTaxType,
        rateByTaxType: withPostedCodeRates(postingTaxContext.rateByTaxType, postedCodesByOrderId.get(order.id) ?? null),
        label: line.description || `line ${line.id}`,
        giftCardAdvice: giftCardAdvice({ accountingInvoiceId: order.accountingInvoiceId, postedCodes: postedCodesByOrderId.get(order.id), lines: [line], postedTaxTypeByLineId: postedTaxTypeByLineId([line], postedCodesByOrderId.get(order.id) ?? null) }),
      })
      // Unresolvable: show what the customer was charged — read off the line's OWN money (Codex r4 #1),
      // so the row still reads truthfully — and say why it cannot be allocated to.
      const vatRate = identity.ok
        ? identity.vatRate
        : (chargedRateFromLineSnapshot({ currency: order.currency, netForeign: line.totalForeign, taxForeign: line.taxForeign }) ?? toDecimal(0))
      const remainingNet = toDecimal(line.totalForeign).sub(priorRefundedByLineId.get(line.id) ?? toDecimal(0))
      return {
        lineId: line.id,
        kind: 'sale' as const,
        description: line.description,
        sku: line.sku,
        taxRateName: line.taxRate?.name ?? null,
        vatRate: vatRate.toString(),
        remainingNetForeign: remainingNet.toFixed(2),
        remainingGrossForeign: remainingNet.mul(toDecimal(1).add(vatRate)).toFixed(2),
        unrecordableReason: identity.ok ? null : identity.reason,
      }
    })
    const shippingForeign = toDecimal(order.shippingForeign)
    if (shippingForeign.gt(0)) {
      // An unlinked shipping refund line is posted under the ORDER-DEFAULT VAT identity (refund-service
      // resolveRefundLineTaxIdentity), the same identity the invoice charged shipping under — so that is
      // the rate the operator's gross must be converted at, whatever the goods lines carry.
      const identity = resolvePostedRefundTaxIdentity({
        kind: 'shipping',
        orderDefaultTaxType: postedShippingTaxType(postedCodesByOrderId.get(order.id) ?? null) ?? orderDefaultTaxType,
        chargedShipping,
        reverseChargeSalesTaxType: postingTaxContext.reverseChargeSalesTaxType,
        rateByTaxType: withPostedCodeRates(postingTaxContext.rateByTaxType, postedCodesByOrderId.get(order.id) ?? null),
        label: 'Shipping',
      })
      // Unresolvable: show what the ORDER says shipping was charged (Codex r5 #1), not the order's
      // header default rate — a different figure whenever shipping was taxed unlike the goods.
      const vatRate = identity.ok
        ? identity.vatRate
        : (chargedRateFromShippingSnapshot(chargedShipping) ?? toDecimal(0))
      const remainingNet = shippingForeign.sub(priorRefundedShippingByOrderId.get(order.id) ?? toDecimal(0))
      targets.push({
        lineId: null,
        kind: 'shipping',
        description: order.shippingService ? `Shipping — ${order.shippingService}` : 'Shipping',
        sku: null,
        taxRateName: order.taxRateName ?? null,
        vatRate: vatRate.toString(),
        remainingNetForeign: remainingNet.toFixed(2),
        remainingGrossForeign: remainingNet.mul(toDecimal(1).add(vatRate)).toFixed(2),
        unrecordableReason: identity.ok ? null : identity.reason,
      })
    }
    return targets
  }

  // The cohort's orders, for the operator to review before isolating (o3d-51du).
  // Read through the same eligibility predicate the isolate action writes
  // through, so the list is what WOULD be quarantined rather than what the sweep
  // happened to record on an earlier pass.
  const driftCohortOrders = new Map<string, { linkId: string; orderNumber: string | null; externalOrderNumber: string | null }[]>()
  const driftCohortDigests = new Map<string, string>()
  const driftCohortEligible = new Map<string, number>()
  for (const incident of driftIncidents) {
    // The digest covers the WHOLE eligible set; the rendered list is bounded
    // (o3d-0gzr r3). These are different jobs. Binding must be complete or the
    // action is not bound to what it does; rendering must be bounded or the very
    // failure this page exists to recover from — a connector-wide outage, so
    // potentially every open order — makes the page that recovers it unusable.
    // So: ids for the digest (cheap, unbounded), rows for display (capped, and
    // the page says when it capped).
    const eligibleIds = await db.wmsOrderPushLink.findMany({
      where: isolatableLinkWhere(incident),
      select: { id: true },
      orderBy: { pushedAt: 'asc' },
    })
    driftCohortDigests.set(incident.connector, eligibleCohortDigest(eligibleIds.map((row) => row.id)))
    driftCohortEligible.set(incident.connector, eligibleIds.length)

    const links = await db.wmsOrderPushLink.findMany({
      where: { id: { in: eligibleIds.slice(0, DRIFT_COHORT_PREVIEW_LIMIT).map((row) => row.id) } },
      select: { id: true, externalOrderNumber: true, order: { select: { orderNumber: true } } },
      orderBy: { pushedAt: 'asc' },
    })
    driftCohortOrders.set(
      incident.connector,
      links.map((link) => ({
        linkId: link.id,
        orderNumber: link.order.orderNumber,
        externalOrderNumber: link.externalOrderNumber,
      })),
    )
  }

  // o3d-j625 r20 (Codex round 19, HIGH): the first page of the active hand-post claims, through the SAME
  // loader the page's "Show more" and its lookup call. Read before the object below so the object stays a
  // projection and the walk's ordering lives in exactly one place.
  const handPostClaimPage = await loadHandPostClaimPage({ viewerId })
  const data: Omit<ExceptionInboxData, 'summary' | 'maintenanceRecovery'> = {
    // o3d-2k5r r5: every field including the affordance comes from the shared rule — the client
    // receives the action's own answer rather than deriving one from `state`.
    wmsPushDeadLetters: pushLinks.map((link) => buildBlockedWmsPushRow(link)),
    outboxFailures: outbox.map((row) => ({
      id: row.id,
      unrecognisedStatus: !(KNOWN_OUTBOX_STATUS_VALUES as string[]).includes(row.status),
      connector: row.connector,
      operation: row.operation,
      reference: outboxPayloadRef(row.payloadJson),
      status: row.status,
      attempts: row.attempts,
      lastError: row.lastError,
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    })),
    heldUnknownAsnEvents: heldUnknownAsnRows.map((event) => ({
      id: event.id,
      externalEventId: event.externalEventId,
      externalAsnId: event.externalAsnId,
      receivedAt: event.receivedAt.toISOString(),
      nextRetryAt: event.nextRetryAt?.toISOString() ?? null,
    })),
    deadReceiptEvents: [
      ...deadReceiptRows.map((event) => ({
        id: event.id,
        connector: event.connector,
        kind: 'booked-in' as const,
        externalEventId: event.externalEventId,
        reference: event.externalAsnId,
        processingAttempts: event.processingAttempts,
        lastError: event.lastError,
        deadLetteredAt: event.deadLetteredAt?.toISOString() ?? null,
      })),
      ...deadWebhookRows.map((event) => ({
        id: event.id,
        connector: event.connector,
        kind: 'webhook' as const,
        externalEventId: event.externalEventId,
        reference: event.eventType,
        processingAttempts: event.processingAttempts,
        lastError: event.lastError,
        deadLetteredAt: event.deadLetteredAt?.toISOString() ?? null,
      })),
      ...deadShoppingWebhookRows.map((event) => ({
        id: event.id,
        connector: event.connector,
        kind: 'shopping-webhook' as const,
        externalEventId: event.externalEventId ?? event.id,
        reference: [event.resource, event.topic].filter(Boolean).join(' '),
        processingAttempts: event.attempts,
        lastError: event.lastError,
        deadLetteredAt: event.updatedAt.toISOString(),
      })),
    ]
      .sort((left, right) => (right.deadLetteredAt ?? '').localeCompare(left.deadLetteredAt ?? ''))
      .slice(0, SECTION_LIMIT),
    refundSyncParks: await Promise.all(refundLogs.map(async (log) => {
      const order = log.entityId ? refundOrderById.get(log.entityId) : undefined
      const held = log.status === 'QUARANTINED' && Boolean(log.entityId) && Boolean(log.externalId)
      const orderCancelled = order?.status === 'CANCELLED'
      const uncreditable = held && orderCancelled && (await cancelledOrderNeedsNoCreditNote(db, log.entityId!))
      const payloadAmount = readParkedRefundGross(log.payload)
      // zvec.19: which IMS refunds still owed to WooCommerce this parked refund could be the payment of (the same amount). A read failure offers none.
      let confirmableImsRefunds: Array<{ imsRefundId: string; creditNoteNumber: string | null }> = []
      if (log.status === 'QUARANTINED' && log.entityId && order && payloadAmount != null && !log.errorMessage?.includes(STORE_CREDIT_PARK_MARK)) {
        try {
          const amount = toDecimal(payloadAmount).abs()
          confirmableImsRefunds = (await findOpenShopRefunds(db, log.entityId))
            .filter((open) => shopRefundAmountEquals(open, order.currency, amount))
            .map((open) => ({ imsRefundId: open.refundId, creditNoteNumber: open.creditNoteNumber }))
        } catch {
          confirmableImsRefunds = []
        }
      }
      return {
        id: log.id,
        status: log.status,
        externalRefundId: log.externalId,
        orderId: log.entityId,
        orderNumber: order?.orderNumber ?? null,
        wcOrderId: log.entityId ? wcOrderIdByOrderId.get(log.entityId) ?? null : null,
        errorMessage: log.errorMessage,
        createdAt: log.createdAt.toISOString(),
        // Only a QUARANTINED park is a deliberate, non-retryable refusal. PENDING/FAILED rows are
        // ordinary retryable failures whose remedy is Retry (usually after fixing the amount in the
        // storefront) — offering a manual credit note for those would invite a duplicate.
        // o3d-k26m.17: never for a refund-parity hold, whose manual credit note would be wrong (see recordRefundParkManually).
        manuallyRecordable: held && !isRefundParityHold(log.errorMessage) && !log.errorMessage?.includes(UNFINISHED_REFUND_PARK_MARK),
        settledOutsideAcknowledgeable: held && (isRefundParityHold(log.errorMessage) || (orderCancelled && !log.errorMessage?.includes(CASE_PARK_MARK))),
        orderCancelled,
        noCreditNoteAllowed: (held && isVatOnlyRefundHold(log.errorMessage)) || uncreditable,
        vatOnlyHold: log.status === 'QUARANTINED' && isVatOnlyRefundHold(log.errorMessage),
        currency: order?.currency ?? null,
        refundGrossForeign: payloadAmount,
        allocationTargets: buildAllocationTargets(order),
        confirmableImsRefunds,
      }
    })),
    openFeeRepayments: await loadOpenFeeRepayments(),
    creditNoteDuplicateHolds: await loadCreditNoteDuplicateHolds(),
    stuckDispatches,
    pennyMismatches: mismatchLinks.map((link) => ({
      orderId: link.orderId,
      orderNumber: link.order.orderNumber,
      connector: link.connector,
      totalMismatchPence: link.totalMismatchPence ?? 0,
      currency: link.order.currency,
      minorUnits: currencyMinorUnits(link.order.currency),
      externalOrderNumber: link.externalOrderNumber,
    })),
    orderReconcileDrift,
    productStructureConflicts,
    wcOrderEdits: wcOrderEditRows,
    wcHandLinkedStatusChanges: wcHandLinkedStatusRows,
    blockedWcOrders: blockedWcOrderRows,
    wcCompletionRefusals: wcCompletionRefusalRows,
    doublePostageFlags: doublePostageRows,
    systemicFailures: await loadActiveSystemicIncidents(),
    unresolvedDrift: driftIncidents.map((incident) => ({
      connector: incident.connector,
      version: incident.version,
      linkCount: incident.linkCount,
      touched: incident.touched,
      consecutivePasses: incident.consecutivePasses,
      stableFor: incident.stableFor,
      firstSeenAt: incident.firstSeenAt,
      reason: incident.reason,
      // WHICH orders (o3d-51du). The digest guarantees the operator acts on the
      // same set the page showed them — which is worth nothing if the page
      // showed only a count. Isolate is a bulk quarantine; the orders it will
      // take have to be on screen before it is clicked.
      orders: driftCohortOrders.get(incident.connector) ?? [],
      // What Isolate is bound to. `version` still guards the stored incident;
      // this guards the actual write set.
      eligibleVersion: driftCohortDigests.get(incident.connector) ?? eligibleCohortDigest([]),
      eligibleCount: driftCohortEligible.get(incident.connector) ?? 0,
    })),
    // o3d-0bfh r6: the reason and the remedy come from the connector's OWN recovery declaration
    // (describeFollowUpObligationBacklogRow reads the registry), so what an operator reads here and
    // what the connector's log line says cannot drift into two different stories.
    accountingFollowUpObligations: followUpObligationRows.map((row) => {
      const described = describeFollowUpObligationBacklogRow(row)
      return { ...described, owedSince: described.owedSince?.toISOString() ?? null }
    }),
    // o3d-j625 r4: rendered from the columns the refusal itself wrote — the remedy an operator reads is
    // the one the refusing site stated, so the page and the accounting log cannot tell two stories.
    accountingPostingRefusals: [
      ...await (async () => {
        // o3d-j625 r14: ONE query for the whole section, then per-row. See classifyQueuedRowsForRefusals.
        const queuedRows = await classifyQueuedRowsForRefusals(postingRefusalRows)
        // o3d-j625 r16: and ONE lookup for the operators holding hand-post claims, same shape as the
        // resolved list's — a user id in an instruction is not something an operator can act on.
        const claimHolders = await namesOfUsers(postingRefusalRows.flatMap((row) => [row.handPostClaimedBy, row.lastMarkedBy]))
        const refunds = await loadRefundsOfRows(postingRefusalRows)
        const creditNoteViews = await loadRefundCreditNoteRowViews(postingRefusalRows, refunds)
        return postingRefusalRows.map((row) => {
          const clearing = postingRefusalClearing(row.kind)
          const classified = queuedRows.get(
            `${row.type}\u0000${row.referenceType}\u0000${row.referenceId}\u0000${row.scope}`,
          )
          const queuedRow = classified?.queuedRow ?? null
          const earlierPostings = classified?.earlierPostings ?? []
          const earlierPostingDetails = classified?.earlierPostingDetails ?? []
          const retiredUnproven = classified?.retiredUnproven ?? []
          const handPostClaim = row.handPostClaimedAt
            ? {
                at: row.handPostClaimedAt.toISOString(),
                by: row.handPostClaimedBy,
                byName: row.handPostClaimedBy ? (claimHolders.get(row.handPostClaimedBy) ?? row.handPostClaimedBy) : null,
                mine: row.handPostClaimedBy === viewerId,
              }
            : null
          const { lastMarkedBy, lastMarkedAt, lastMarkNote, unmarkedAt, ...rowFields } = row
          const previouslyMarked = unmarkedAt
            ? {
                byName: lastMarkedBy ? (claimHolders.get(lastMarkedBy) ?? lastMarkedBy) : null,
                at: lastMarkedAt ? lastMarkedAt.toISOString() : null,
                note: lastMarkNote,
                unmarkedAt: unmarkedAt.toISOString(),
              }
            : null
          const creditNoteView = creditNoteViews.get(row.id)
          return {
            ...rowFields,
            refundRef: refundRefOf(refunds, row),
            closable: creditNoteView?.closable === true,
            clearingNow: creditNoteView?.clearingNow ?? null,
            alreadyPosted: creditNoteView?.alreadyPosted === true,
            previouslyMarked,
            firstRefusedAt: row.firstRefusedAt.toISOString(),
            lastRefusedAt: row.lastRefusedAt.toISOString(),
            clearing,
            clearingNote: clearing ? POSTING_REFUSAL_KINDS[row.kind as PostingRefusalKind].how : null,
            unconfirmed: false,
            queuedRow,
            earlierPostings,
            earlierPostingDetails,
            // Codex round 9: the server's positive statement that it loaded this posting key's rows (classifyQueuedRowsForRefusals reads
            // EVERY row for every refusal, so no entry for a key means none exist). Anything else reads as not loaded.
            handPostState: 'loaded' as const,
            retiredUnproven,
            handPostClaim,
            handPostDeferredEdits: row.handPostDeferredCount,
            /**
             * o3d-j625 r34 (Codex round 33, HIGH) — THE ROW ITSELF CARRIES THE UNACCOUNTED STATE.
             *
             * When IMS declined a posting behind a claim and could not count it, the refusal is stamped instead,
             * and that stamp is what keeps the debt through the mark. The inbox must show it, because
             * `handPostDeferredEdits` is 0 in that case and would otherwise read as "nothing was declined" —
             * the operator would meet the truth only in an ERROR log line they had to have read earlier, which
             * is not a mitigation.
             */
            handPostDeclineUnaccounted: row.handPostDeclineUncountedAt !== null,
            // o3d-j625 r16: the site's own remedy, VERBATIM, in every case — round 12's property with the
            // exception r14 introduced removed again. What to do FIRST is its own field.
            // Codex round 17: GUARDED ON READ too. A row persisted before the sink guard existed still holds its raw remedy; the guard is idempotent,
            // so a row that already carries the preamble is returned as it is.
            remedy: withHandPostSafety(creditNoteView?.remedy ?? row.remedy),
            // A row that can be closed asks for no hand posting: the credit note is already recorded as posted.
            handPostOrder: clearing === null || clearing === 'auto' || creditNoteView?.closable === true || creditNoteView?.alreadyPosted === true
              ? null
              : handPostOrderFor({ queuedRow, state: 'loaded', earlierPostingDetails, retiredUnproven, type: row.type, claim: handPostClaim }),
          }
        })
      })(),
      // o3d-j625 r10 (Codex round 9, HIGH): the provisional claims, AFTER the established debts — they
      // are the ones an operator can act on, and an unconfirmed claim is explicitly not yet actionable.
      ...await loadUnconfirmedPostingRefusals(),
    ],
    accountingPostingRefusalsResolved: await loadResolvedPostingRefusals(),
    /**
     * o3d-j625 r18 (Codex round 17, HIGH 2) — EVERY ACTIVE CLAIM, whether or not its refusal is on the page.
     *
     * o3d-j625 r20 (Codex round 19, HIGH): the FIRST PAGE of them, through the same loader the page's own
     * "Show more" and lookup use, so the initial render and every later one cannot disagree about the
     * ordering, the age or what a row carries — one query shape, three callers.
     */
    accountingHandPostClaims: handPostClaimPage.claims,
    accountingHandPostClaimsNextCursor: handPostClaimPage.nextCursor,
    accountingHandPostClaimsLongestHeld: handPostClaimPage.longestHeld,
  }

  return {
    ...data,
    recordLinks: await loadRecordLinks(db, [
      ...refsOfRows([
        ...data.accountingPostingRefusals, ...data.accountingPostingRefusalsResolved, ...data.accountingFollowUpObligations,
        ...data.accountingHandPostClaims, ...data.accountingHandPostClaimsLongestHeld,
      ]),
      ...data.outboxFailures.map((row) => row.reference),
    ]),
    maintenanceRecovery: await loadMaintenanceRecoveryState(),
    // Codex r5: real totals, not the capped list lengths — the client renders
    // "showing N of M" when a section is capped at SECTION_LIMIT.
    summary: counts,
  }
}

/**
 * o3d-j625 r18 (Codex round 17, HIGH 1) — `notice` IS WHY A SUCCESS MAY NOT SAY WHAT THE BUTTON SAID.
 *
 * "Marked as handled" is the right sentence when the debt closed. On a REUSED posting key with a later
 * version postponed behind the claim it is a false success claim: the operator's ledger write happened, but
 * the obligation is still owed and the row stays listed. A mutation that needs to say that hands back the
 * sentence rather than letting the page guess from `success: true`.
 */
type MutationResult = { success: boolean; error?: string; notice?: string } | FreshAuthFailureResult

/**
 * o3d-j625 r10 (Codex round 9, HIGH) — the PROVISIONAL claims, rendered in the refusal section's own shape.
 *
 * Every visible field comes from the claim's stored payload — the same record the refusing site wrote —
 * except the reason, the remedy and the "how it clears" note, which are this state's and live in
 * posting-refusal-copy.ts beside every other operator sentence this section shows. `kind` is deliberately
 * left null: it is what `postingRefusalClearing` reads, and a null kind is what keeps Mark-as-handled off
 * a row IMS cannot yet say is owed.
 */
async function loadUnconfirmedPostingRefusals(): Promise<AccountingPostingRefusalRow[]> {
  const claims = await listUnreconciledProvisionalPostingRefusals({ client: db, limit: SECTION_LIMIT })
  const refunds = await loadRefundsOfRows(claims.map((claim) => claim.key))
  return claims.map((claim) => ({
    refundRef: refundRefOf(refunds, claim.key),
    closable: false,
    clearingNow: null,
    alreadyPosted: false,
    id: claim.id,
    type: claim.key.type,
    referenceType: claim.key.referenceType,
    referenceId: claim.key.referenceId,
    chartConnector: claim.record.chartConnector,
    activeConnector: claim.record.activeConnector,
    reason: ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_REASON,
    committed: ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_COMMITTED,
    remedy: ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_REMEDY,
    // The claim is one refusal, however many times the drain has failed to settle it; the attempts are
    // the RECONCILIATION's, not the posting's, and calling them refusals would overstate the debt.
    refusedCount: 1,
    firstRefusedAt: claim.decidedAt.toISOString(),
    lastRefusedAt: claim.decidedAt.toISOString(),
    kind: null,
    clearing: null,
    clearingNote: ACCOUNTING_POSTING_REFUSAL_UNCONFIRMED_CLEARING_NOTE,
    unconfirmed: true,
    // o3d-j625 r14: an unconfirmed CLAIM has no established posting key state to classify — it is not yet
    // known to be owed at all, and its remedy already tells the operator not to post it by hand (which is
    // the same instruction this round adds for the established rows that have a live row). `null` here
    // means "not classified", and the remedy it ships with is the unconfirmed one, not a site remedy.
    queuedRow: null,
    // o3d-j625 r16: and for the same reason there is nothing to say about what the ledger holds, nothing to
    // claim (a provisional claim is not yet known to be owed, so it may not be settled by hand at all), and
    // therefore no order of operations. Its own remedy is the whole of what it can say.
    earlierPostings: [],
    earlierPostingDetails: [],
    retiredUnproven: [],
    // Codex round 9: NOT loaded - a provisional row has no established posting key, so these empty arrays are not a statement.
    handPostState: 'not-loaded' as const,
    handPostClaim: null,
    previouslyMarked: null,
    handPostOrder: null,
    // o3d-j625 r18: an unconfirmed claim has no established posting key and cannot be taken for hand posting
    // at all, so nothing can have been postponed behind it.
    handPostDeferredEdits: 0,
    // o3d-j625 r36: and for the same reason nothing can be UNACCOUNTED behind it — there is no claim to decline
    // behind. `false` here is a fact about provisional rows, not a default.
    handPostDeclineUnaccounted: false,
  }))
}

/**
 * ── o3d-j625 r14 (Codex, HIGH) — A KEPT DEBT WHOSE POSTING KEY HAS A LIVE ROW MUST NOT SAY "POST IT BY
 *    HAND" ──
 *
 * r12 chose to KEEP a debt it cannot prove was discharged, and defended the false-debt direction on the
 * grounds that `markPostingHandled` refuses to mark a posting that may already be in the ledger. Codex
 * accepted the guard and pointed at its POSITION: it fires when the operator comes back to MARK, which is
 * after they have posted by hand. Between the inbox saying "post this" and their return, the worker can
 * post the PENDING row. Two ledger entries, and the mark then correctly refuses — after the damage.
 *
 * So the fix is to the INSTRUCTION, not the guard. Three options were on the table:
 *   (a) do not LIST such a refusal. Rejected: it makes a kept debt invisible, which is worse than the bug
 *       and is the property r12 exists to protect. A row that then gets cancelled would be owed and unseen.
 *   (b) list it with a remedy that INVERTS THE ORDER — mark first (which runs the guard and cancels an
 *       unsent row), then post. CHOSEN, because it is the same guard moved in front of the ledger write
 *       rather than a new one, and because it keeps the debt visible and actionable.
 *   (c) classify at render and re-check at click. ALSO DONE, and not as an alternative: (b) needs the
 *       render-time classification to write the right sentence, and the click-time re-check is
 *       `markPostingHandled`'s own transaction, which already re-reads the rows under the posting key's
 *       lock. The two together are what make the instruction safe rather than merely better worded.
 *
 * Keyed on the POSTING, not the document: the indexed columns narrow it and `accountingPostingKeyForRow` —
 * the same function the row-creating primitive keys its clear on — decides whether a row belongs to this
 * refusal's posting or to a different one sharing the reference.
 */
type QueuedRowClassification = { queuedRow: 'unsent' | 'may-be-sent' | null; earlierPostings: string[]; earlierPostingDetails: EarlierPosting[]; retiredUnproven: string[] }

async function classifyQueuedRowsForRefusals(
  refusals: Array<{ type: string; referenceType: string; referenceId: string; scope: string }>,
): Promise<Map<string, QueuedRowClassification>> {
  const classification = new Map<string, QueuedRowClassification>()
  if (refusals.length === 0) return classification
  // EVERY row for these postings, whatever its status (o3d-1e7sl): the split below goes through the
  // ledger-standing module, so a CANCELLED row is neither dropped by a `status: { not: 'CANCELLED' }` nor
  // read as "nothing was posted" - it is REPORTED as retired-and-unproven unless it proved otherwise.
  const everyRow = await db.accountingSyncLog.findMany({
    where: {
      OR: refusals.map((refusal) => ({
        type: refusal.type as never,
        referenceType: refusal.referenceType,
        referenceId: refusal.referenceId,
      })),
    },
    select: {
      id: true, type: true, referenceType: true, referenceId: true, payload: true,
      status: true, attemptRevision: true, externalTransactionId: true,
      settlementBasis: true, abandonedBeforeRemoteCall: true, remoteAttemptedAt: true, attemptStampingCustodyAt: true,
    },
  })
  const live = everyRow.filter(accountingSyncRowCanPostOrHasPosted)
  const retiredUnproven = retiredUnprovenRows(everyRow)
  for (const row of retiredUnproven) {
    const key = accountingPostingKeyForRow(row)
    const id = `${key.type}\u0000${key.referenceType}\u0000${key.referenceId}\u0000${key.scope}`
    const at = classification.get(id) ?? { queuedRow: null, earlierPostings: [], earlierPostingDetails: [], retiredUnproven: [] }
    classification.set(id, at)
    at.retiredUnproven.push(...retiredUnprovenNotes([row]))
  }
  for (const row of live) {
    const key = accountingPostingKeyForRow(row)
    const id = `${key.type}\u0000${key.referenceType}\u0000${key.referenceId}\u0000${key.scope}`
    const at = classification.get(id) ?? { queuedRow: null, earlierPostings: [], earlierPostingDetails: [], retiredUnproven: [] }
    classification.set(id, at)
    /**
     * o3d-j625 r16 (Codex round 15, HIGH 2) — A COMPLETED POSTING OF AN EARLIER EDIT IS NOT A ROW THAT
     * COULD POST THIS REFUSAL, and it must stop making the remedy unreachable.
     *
     * The predicate is `accountingSyncRowPostedAnEarlierPosting`, EXPORTED from posting-mark-handled.ts
     * and shared with the mark for the r14 reason: the sentence an operator reads and the guard that runs
     * must not be two spellings of one rule. It is true only when the row can never post again AND the
     * type's key is one successive postings share, so on every other key a SYNCED row still blocks.
     *
     * NOT SILENTLY DROPPED: the document it put in the ledger is carried into `earlierPostings`, and the
     * order of operations says the hand posting REPLACES it. Dropping it would be the same mistake in the
     * other direction — an operator creating a second document for an obligation that already has one.
     */
    if (accountingSyncRowPostedAnEarlierPosting(row)) {
      at.earlierPostings.push(row.externalTransactionId ?? `${row.status} row`)
      at.earlierPostingDetails.push(earlierPostingOf(row))
      continue
    }
    // 'may-be-sent' WINS over 'unsent' when a key has both: the instruction has to be safe for the worst
    // row under it, and "mark it" would be refused by the mark anyway while the operator had been told to.
    if (at.queuedRow === 'may-be-sent') continue
    at.queuedRow = accountingSyncRowIsProvablyUnsent(row) ? 'unsent' : 'may-be-sent'
  }
  return classification
}

/**
 * o3d-j625 r16: user id → display name, for the two places a refusal names a person (who resolved it, and
 * who is settling it by hand). ONE function so the claim's holder is named the same way the resolver is —
 * a raw cuid in an instruction is not something an operator can act on.
 */
async function namesOfUsers(ids: Array<string | null>): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  if (unique.length === 0) return new Map()
  const users = await db.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } })
  return new Map(users.map((user) => [user.id, user.name]))
}

/** The same lookup on a transaction client (a failure rolls the whole transaction back, which is the point: nothing commits unaudited). */
async function namesOfUsersIn(
  tx: { user: { findMany(args: { where: { id: { in: string[] } }; select: { id: true; name: true } }): Promise<Array<{ id: string; name: string | null }>> } },
  ids: Array<string | null>,
): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  if (unique.length === 0 || !tx.user) return new Map()
  const users = await tx.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } })
  return new Map(users.map((user) => [user.id, user.name]))
}

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 * o3d-j625 r20 (Codex round 19, HIGH) — ONE PAGE OF ACTIVE HAND-POST CLAIMS, AND A WAY TO THE NEXT
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * The one query behind three callers — the inbox's first render, the page's "Show more", and the lookup —
 * so the ordering the walk depends on, the age the STALE verdict is computed from and the fields the Release
 * control needs cannot differ between them. See the block at {@link HAND_POST_CLAIM_PAGE} for why the cursor
 * is a KEYSET over `(handPostClaimedAt, id)` rather than an offset or Prisma's own `cursor`, and why `id` is
 * in the sort key.
 */
/**
 * ── o3d-j625 r22 (Codex round 21, HIGH) — THE CURSOR IS THE ROW'S IDENTITY, AND NOTHING ELSE ──
 *
 * r20's cursor was `<ISO claim time>|<refusal id>`, a keyset over `(handPostClaimedAt, id)`. Round 21 found
 * the hole, and it is in the FIRST component: `handPostClaimedAt` is REWRITTEN every time a claim is taken,
 * from the application process's own clock — and this module already knows those clocks disagree, which is
 * exactly why r18 counted deferrals with a causal counter instead of comparing `lastRefusedAt` with
 * `handPostClaimedAt`. So a claim beyond page one that is RELEASED and RE-TAKEN on a slower process gets a
 * new timestamp that can fall BEFORE the cursor page one issued, and no later page returns it. The walk then
 * ends and the page says it has shown every active claim while that one is still held. A re-take with a
 * LATER timestamp has the mirror defect and returns the claim twice. Round 19's finding, arriving through the
 * remedy for round 19's finding.
 *
 * THE FIX IS A KEY THAT CANNOT MOVE, not a reconciliation that notices it moved: the cursor is the row's
 * `id`. An id is assigned when the refusal row is created and is never rewritten by any act in this module —
 * not by taking a claim, not by releasing one, not by re-taking it, not by the mark. So a re-take cannot
 * change which side of an issued cursor a row falls on, and "every active claim lies on exactly one page" is
 * true by construction rather than by argument about clocks. It is also already unique, so the total order
 * r20 needed a tiebreak for is now the whole of the key — r20's reasoning for having `id` in the sort key at
 * all stands, and this is that reasoning taken to its conclusion.
 *
 * WHAT THE OPERATOR-VISIBLE ORDERING BECOMES, stated rather than glossed: the WALK is ordered by identity,
 * which carries no meaning an operator should read. Oldest-claim-first is NOT preserved as the walk's order,
 * so the thing it bought — a stranded claim surfacing without being hunted — is preserved another way:
 * {@link AccountingHandPostClaimPage.longestHeld} is the claims held LONGEST, by age, queried independently
 * of the walk and rendered above it, and every row in both carries its age and its stale flag. That block
 * cannot hide anything, because the complete walk is directly beneath it.
 *
 * An unparseable or unknown cursor is still treated as NO cursor — the walk restarts at the first claim
 * rather than returning nothing, because returning nothing would make every claim after a mangled cursor
 * unreachable, which is round 19's finding arriving through ITS remedy.
 */
function decodeHandPostClaimCursor(cursor: string | null | undefined): { id: string } | null {
  if (typeof cursor !== 'string' || cursor.trim() === '') return null
  return { id: cursor }
}

function encodeHandPostClaimCursor(row: { id: string }): string {
  return row.id
}

/**
 * WHAT THE LOOKUP MATCHES. Stated here, rendered on the page verbatim
 * ({@link ACCOUNTING_POSTING_HAND_POST_CLAIM_SEARCH_HINT}), and asserted by a test — a search box that does
 * not say what it searches is one an operator cannot trust, and "I searched and it was not there" must never
 * be evidence that a claim does not exist.
 *
 * Deliberately NOT the holder's NAME: the name is resolved from the user table AFTER the rows are read, so
 * matching on it here would search the ids and silently miss every claim whose holder was searched for by
 * name. A holder-scoped view is a different feature and is not pretended to exist.
 */
function handPostClaimSearchWhere(search: string): Prisma.AccountingPostingRefusalWhereInput {
  return {
    OR: [
      { id: search },
      { referenceId: { contains: search, mode: 'insensitive' } },
      { referenceType: { contains: search, mode: 'insensitive' } },
      { type: { contains: search, mode: 'insensitive' } },
    ],
  }
}

export type AccountingHandPostClaimPage = {
  claims: AccountingHandPostClaimRow[]
  /** `null` when this page is the last one. Handed back verbatim to get the next. */
  nextCursor: string | null
  /** Every active claim, unfiltered — so the section can say how many exist, not how many it drew. */
  total: number
  /** How many match the lookup, or `null` when there was none. */
  matched: number | null
  /**
   * o3d-j625 r22 (Codex round 21, HIGH) — THE CLAIMS HELD LONGEST, by age, independent of the walk.
   *
   * The walk is ordered by identity now (see {@link decodeHandPostClaimCursor}), so its first page is no
   * longer "the oldest claims" and the surfacing that ordering bought has to come from somewhere. This is it:
   * a short, bounded, age-ordered block rendered ABOVE the walk. It is a display aid and NOT the reachability
   * path — it cannot hide a claim, because the complete walk is directly beneath it — so being bounded is not
   * the defect r20 removed. Only sent for the FIRST page of an unfiltered walk; a later page or a lookup has
   * no business re-stating it.
   */
  longestHeld: AccountingHandPostClaimRow[]
  /** Names and links of the records on this page of claims (see ExceptionInboxData.recordLinks). */
  recordLinks?: RecordLinks
  /**
   * ── o3d-j625 r26 (owner decision, after Codex rounds 19/21/23/25) — NOTHING HERE SAYS THE WALK IS COMPLETE ──
   *
   * r22 sent a count for the page to compare; r24 replaced it with a strictly increasing revision of the
   * active claim set. Round 25 found two more ways the comparison was wrong (an unsynchronised revision read
   * on page one, and a filtered walk that skipped it), on top of eight HIGHs across four rounds against the
   * same property. The assertion is DELETED rather than defended a fifth time: no `totalAtEnd`, no
   * `claimSetRevision`, no sentence, and no hedged version of the sentence either.
   *
   * `total` survives for the HEADING — "Postings being settled by hand (N)" — and for the "showing N of M"
   * the section already renders. It is a number of rows, not a statement about what an operator has seen.
   */
}

async function loadHandPostClaimPage(params: {
  viewerId: string
  cursor?: string | null
  search?: string | null
  now?: Date
}): Promise<AccountingHandPostClaimPage> {
  const search = typeof params.search === 'string' ? params.search.trim() : ''
  const after = decodeHandPostClaimCursor(params.cursor)
  const active: Prisma.AccountingPostingRefusalWhereInput = { resolvedAt: null, handPostClaimedAt: { not: null } }
  const filtered: Prisma.AccountingPostingRefusalWhereInput = search === ''
    ? active
    : { AND: [active, handPostClaimSearchWhere(search)] }
  /**
   * THE KEYSET PREDICATE, over the row's IDENTITY (o3d-j625 r22). Strictly after `id` in the same total order
   * the rows are sorted by, so it names a POSITION IN THE ORDER rather than a row that has to still be there:
   * a claim released between two pages cannot end the walk, and nothing is skipped when the set shrinks under
   * it. And because `id` is never rewritten, a claim RELEASED AND RE-TAKEN mid-walk cannot move from one side
   * of this predicate to the other — which is what r20's timestamp keyset allowed, on nothing more than two
   * application clocks disagreeing.
   */
  const where: Prisma.AccountingPostingRefusalWhereInput = after === null
    ? filtered
    : { AND: [filtered, { id: { gt: after.id } }] }
  const CLAIM_SELECT = {
    id: true, type: true, referenceType: true, referenceId: true, kind: true,
    handPostClaimedAt: true, handPostClaimedBy: true, handPostDeferredCount: true, handPostDeclineUncountedAt: true,
  } as const
  const wantsLongestHeld = after === null && search === ''
  const [rows, total, matched, longest] = await Promise.all([
    db.accountingPostingRefusal.findMany({
      where,
      // IDENTITY, and only identity. r20 sorted by `[{ handPostClaimedAt }, { id }]` and needed the second key
      // because the first is not unique; round 21 showed the first is not STABLE either, and a cursor over a
      // value a re-take rewrites can place the same row on both sides of itself. One immutable unique key is
      // both a total order and a fixed one.
      orderBy: [{ id: 'asc' }],
      // One more than the page, so "is there a next page" is answered by what was read rather than by
      // comparing a count taken at another instant.
      take: HAND_POST_CLAIM_PAGE + 1,
      select: CLAIM_SELECT,
    }),
    db.accountingPostingRefusal.count({ where: active }),
    search === '' ? Promise.resolve(null) : db.accountingPostingRefusal.count({ where: filtered }),
    // The age-ordered head, on the first page of an unfiltered walk only. This is the ONE place
    // `handPostClaimedAt` still orders anything, and it is safe here precisely because nothing paginates
    // through it: it is a bounded look at the longest-held claims, not a route to all of them.
    wantsLongestHeld
      ? db.accountingPostingRefusal.findMany({
          where: active,
          orderBy: [{ handPostClaimedAt: 'asc' }, { id: 'asc' }],
          take: HAND_POST_CLAIM_LONGEST_HELD,
          select: CLAIM_SELECT,
        })
      : Promise.resolve([]),
  ])
  const page = rows.slice(0, HAND_POST_CLAIM_PAGE)
  const last = page.length > 0 ? page[page.length - 1] : null
  const holders = await namesOfUsers([...page, ...longest].map((row) => row.handPostClaimedBy))
  const refunds = await loadRefundsOfRows([...page, ...longest])
  const now = (params.now ?? new Date()).getTime()
  type ClaimRow = (typeof page)[number]
  const render = (row: ClaimRow): AccountingHandPostClaimRow[] => {
    // The predicate guarantees it; narrowed rather than asserted, so a widened query cannot ship a claim
    // row with no claim time and an age of "now".
    if (!row.handPostClaimedAt) return []
    const heldForHours = (now - row.handPostClaimedAt.getTime()) / 3_600_000
    return [{
      refundRef: refundRefOf(refunds, row),
      refusalId: row.id,
      type: row.type,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      kind: row.kind,
      at: row.handPostClaimedAt.toISOString(),
      by: row.handPostClaimedBy,
      byName: row.handPostClaimedBy ? (holders.get(row.handPostClaimedBy) ?? row.handPostClaimedBy) : null,
      mine: row.handPostClaimedBy === params.viewerId,
      heldForHours: Math.round(heldForHours * 10) / 10,
      stale: heldForHours >= HAND_POST_CLAIM_STALE_HOURS,
      deferredEdits: row.handPostDeferredCount,
      declineUnaccounted: row.handPostDeclineUncountedAt !== null,
    }]
  }
  // A next cursor EXACTLY when a row beyond this page was read. Never derived from `total`, which is counted
  // in another statement and would advertise a page that is not there (or hide one that is).
  const nextCursor = rows.length > page.length && last ? encodeHandPostClaimCursor({ id: last.id }) : null
  return {
    claims: page.flatMap(render),
    nextCursor,
    total,
    matched,
    longestHeld: longest.flatMap(render),
  }
}

/**
 * o3d-j625 r20 (Codex round 19, HIGH) — WALK THE ACTIVE CLAIMS, OR LOOK ONE UP.
 *
 * `requirePermission('sync')`, not `requireFreshPermission`: this is the same READ the page already performs
 * on load, and demanding a re-authentication to turn a page would make the far side of the walk harder to
 * reach — the opposite of what this round is for. The Release it leads to is the write, and that one is
 * fresh-gated as it always was.
 */
export async function listAccountingHandPostClaimsAction(
  params?: { cursor?: string | null; search?: string | null },
): Promise<AccountingHandPostClaimPage> {
  const viewer = await requirePermission('sync')
  const page = await loadHandPostClaimPage({
    viewerId: viewer.user.id,
    cursor: typeof params?.cursor === 'string' ? params.cursor : null,
    search: typeof params?.search === 'string' ? params.search : null,
  })
  return { ...page, recordLinks: await loadRecordLinks(db, refsOfRows([...page.claims, ...page.longestHeld])) }
}

function refsOfRows(rows: ReadonlyArray<{ referenceType: string; referenceId: string }>): RecordRef[] {
  return rows.map((row) => ({ type: row.referenceType, id: row.referenceId }))
}

/**
 * The refund behind each `SalesOrderRefund` row, read when the page loads (never from text stored with the row). A refund that no longer
 * exists simply has no entry.
 */
async function loadRefundsOfRows(rows: ReadonlyArray<{ referenceType: string; referenceId: string }>) {
  const ids = [...new Set(rows.filter((row) => row.referenceType === 'SalesOrderRefund').map((row) => row.referenceId))]
  const refunds = ids.length === 0 ? [] : await db.salesOrderRefund.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, orderId: true, creditNoteNumber: true, deletedAt: true, accountingRetryRequired: true, accountingCreditNoteId: true,
      order: { select: { orderNumber: true, externalOrderNumber: true } },
    },
  })
  return new Map(refunds.map((refund) => [refund.id, refund]))
}

type LoadedRowRefunds = Awaited<ReturnType<typeof loadRefundsOfRows>>

function refundRefOf(refunds: LoadedRowRefunds, row: { referenceType: string; referenceId: string }): RefundRowRef | null {
  const refund = row.referenceType === 'SalesOrderRefund' ? refunds.get(row.referenceId) : undefined
  return refund
    ? { creditNoteNumber: refund.creditNoteNumber, orderNumber: refund.order?.orderNumber ?? refund.order?.externalOrderNumber ?? null, orderId: refund.orderId }
    : null
}

const REFUND_CREDIT_NOTE_ROW_CLEARING_NOW =
  'It leaves the list when it is marked as handled, when it is closed with "Close this row" (offered once the credit note is recorded as '
  + 'posted), or when the refund is deleted.'

/**
 * What the refund credit-note rows say NOW. Their stored remedy was written when posting was on and the refund still showed "Retry
 * Accounting"; where either has changed, or the credit note is recorded as posted, the row is described from the current state.
 */
async function loadRefundCreditNoteRowViews(
  rows: ReadonlyArray<{ id: string; kind: string | null; referenceId: string; handPostClaimedAt: Date | null }>,
  refunds: LoadedRowRefunds,
) {
  const views = new Map<string, { remedy: string | null; closable: boolean; clearingNow: string | null; alreadyPosted?: true }>()
  const own = rows.filter((row) => row.kind === 'refund_credit_note')
  if (own.length === 0) return views
  const postingEnabled = await isCreditNotePostingEnabled()
  for (const row of own) {
    const refund = refunds.get(row.referenceId)
    if (!refund) continue
    if (refund.deletedAt) {
      views.set(row.id, {
        remedy: 'This refund has since been deleted, so there is nothing to retry. Check Xero for this credit note, then mark the row as handled.',
        closable: false,
        clearingNow: 'It leaves the list when it is marked as handled.',
      })
      continue
    }
    const state = await readRefundCreditNoteRowState(db, row.referenceId, refund.accountingCreditNoteId)
    const retryShown = refund.accountingRetryRequired
    // A credit note stored on the refund exists: whatever the row was written for, it must not ask for another one by hand.
    const alreadyPosted = state?.kind === 'posted' && refund.accountingCreditNoteId !== null
    const remedy = alreadyPosted
      ? refundCreditNoteAlreadyPostedText(refund.creditNoteNumber ?? refund.accountingCreditNoteId!, { retryShown, claimed: row.handPostClaimedAt !== null })
      : state ? refundCreditNoteRowText(state, { postingEnabled, retryShown }) : null
    const closable = !retryShown && state?.kind === 'posted' && row.handPostClaimedAt === null
    views.set(row.id, { remedy, closable, clearingNow: remedy ? REFUND_CREDIT_NOTE_ROW_CLEARING_NOW : null, ...(alreadyPosted ? { alreadyPosted } : {}) })
  }
  return views
}

async function loadResolvedPostingRefusals(): Promise<ResolvedAccountingPostingRefusalRow[]> {
  const rows = await db.accountingPostingRefusal.findMany({
    where: { resolvedAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
    orderBy: { resolvedAt: 'desc' },
    take: SECTION_LIMIT,
    select: {
      id: true, type: true, referenceType: true, referenceId: true,
      resolvedAt: true, resolution: true, resolvedBy: true, resolutionNote: true, kind: true, suppressedAt: true,
    },
  })
  const nameOf = await namesOfUsers(rows.map((row) => row.resolvedBy))
  const refunds = await loadRefundsOfRows(rows)
  return rows.map((row) => ({
    refundRef: refundRefOf(refunds, row),
    id: row.id,
    type: row.type,
    referenceType: row.referenceType,
    referenceId: row.referenceId,
    resolvedAt: (row.resolvedAt as Date).toISOString(),
    resolution: row.resolution,
    resolvedByName: row.resolvedBy ? (nameOf.get(row.resolvedBy) ?? row.resolvedBy) : null,
    resolutionNote: row.resolutionNote,
    unmarkable: unmarkAllowedForKind(row),
    unmarkUnavailableReason: unmarkAllowedForKind(row) ? null : UNMARK_UNAVAILABLE_REASON,
  }))
}

/** "Close this row": a finished refund whose credit note is recorded as posted. See `closeRecordedRefundCreditNoteRefusal`. */
export async function closeRecordedRefundCreditNoteRefusalAction(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No refused posting was named.' }
    const result = await db.$transaction(
      (tx) => closeRecordedRefundCreditNoteRefusal(tx as never, id),
      { maxWait: 5000, timeout: 20000 },
    )
    if (!result.ok) return { success: false, error: result.message }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: result.orderId,
      tag: 'accounting',
      action: 'refund_credit_note_refusal_closed_as_posted',
      level: 'INFO',
      description: 'Closed the refused credit note row of a refund: the credit note is recorded as posted. Nothing was queued.',
      metadata: { refusalId: id, refundId: result.refundId, userId: session.user.id },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    return { success: false, error: error instanceof Error ? error.message : 'Could not close the row.' }
  }
}

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 * o3d-j625 r16 (Codex round 15, HIGH 1) — TAKE A REFUSED POSTING FOR HAND POSTING, BEFORE GOING TO THE
 * LEDGER
 * ══════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * This is the act that replaces "post it by hand, then mark it handled" as the first step. Three rounds
 * tried to make that instruction safe — r12 kept the debt, r14 inverted the order and classified the live
 * rows at render time — and round 15's finding is that no instruction can be: the operator's ledger write
 * happens outside every transaction IMS holds, so between the page and the posting anything may queue the
 * same posting and the worker may send it. The mark's guard fires when they come back, after the duplicate.
 *
 * `claimPostingForHandPosting` does the cancel-or-refuse and the claim in ONE transaction under the posting
 * key's advisory lock, and the claim is read by every creation of an accounting sync row through the same
 * suppression channel a completed hand posting uses. So while it is held, nothing queues the posting: a
 * second operator is refused the claim by name rather than racing for it, and a stale page can produce a
 * refusal but never a duplicate. See the module for the window that remains (releasing it) and why there is
 * no expiry.
 */
export async function claimAccountingPostingRefusalForHandPostingAction(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No refused posting was named.' }
    let result: HandPostClaimResult
    try {
      result = await db.$transaction(
        (tx) => claimPostingForHandPosting(tx as unknown as MarkHandledClient, { id, userId: session.user.id }),
        { maxWait: 5000, timeout: 20000 },
      )
    } catch (error) {
      if (error instanceof MarkHandledRaceError) return { success: false, error: error.message }
      throw error
    }
    if (!result.ok) return { success: false, error: result.message }
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'accounting',
      action: 'accounting_posting_refusal_claimed_for_hand_posting',
      level: 'INFO',
      description: claimLogDescription({
        cancelledCount: result.cancelledSyncRows.length,
        earlier: describeEarlierPostings(result.earlierPostingDetails),
        retired: describeRetiredUnproven(result.retiredUnproven),
        step: handPostInstruction({ type: result.type }).step,
      }),
      metadata: {
        refusalId: id, userId: session.user.id,
        cancelledSyncRows: result.cancelledSyncRows,
        earlierPostings: result.earlierPostings,
        earlierPostingDetails: result.earlierPostingDetails,
        retiredUnproven: result.retiredUnproven,
        claimedAt: result.claimedAt.toISOString(),
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-j625 r16 — GIVE THE CLAIM BACK. The refusal stays outstanding and IMS may queue the posting again
 * from here on, so this is the one act that re-opens the interval the claim closed. Logged at WARNING for
 * exactly that reason: if the holder DID post it by hand and released instead of confirming, the ledger can
 * now get it twice, and that has to be findable afterwards.
 *
 * Anybody with the permission may release anybody's claim — the alternative is an outstanding posting that
 * nobody can ever settle because the person who took it has gone.
 */
export async function releaseAccountingPostingRefusalHandPostClaimAction(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No refused posting was named.' }
    let result: HandPostReleaseResult
    try {
      result = await db.$transaction(
        (tx) => releasePostingHandPostClaim(tx as unknown as MarkHandledClient, { id }),
        { maxWait: 5000, timeout: 20000 },
      )
    } catch (error) {
      if (error instanceof MarkHandledRaceError) return { success: false, error: error.message }
      throw error
    }
    if (!result.ok) return { success: false, error: result.message }
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'accounting',
      action: 'accounting_posting_refusal_hand_post_claim_released',
      level: 'WARNING',
      description: releaseLogDescription({ unaccounted: Boolean(result.declineUnaccounted), deferredEdits: result.deferredEdits }),
      metadata: {
        refusalId: id, releasedBy: session.user.id,
        heldBy: result.releasedFrom, heldSince: result.heldSince.toISOString(),
        deferredEdits: result.deferredEdits,
        // The machine-readable half, so the log can be read without parsing prose.
        declineUnaccounted: result.declineUnaccounted,
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return {
      success: true,
      // The operator is told at the moment of releasing what IMS declined while the claim was held (a fact), then to check afterwards.
      ...(releaseNotice({ unaccounted: Boolean(result.declineUnaccounted), deferredEdits: result.deferredEdits })
        ? { notice: releaseNotice({ unaccounted: Boolean(result.declineUnaccounted), deferredEdits: result.deferredEdits }) as string }
        : {}),
    }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-j625 r6/r7 (owner decisions 2026-09-18 and 2026-09-19, "Handled + stop retry") — MARK A REFUSED
 * POSTING HANDLED: the operator asserts they posted it BY HAND, and IMS will then never post it itself.
 *
 * Offered only for kinds that are not `auto` (posting-refusal-kinds.ts), decided HERE from the stored kind,
 * never from what the page showed. The work — refusing when IMS may already have posted it, cancelling
 * any provably-unsent sync row for the key, resolving the row and setting the suppression that every
 * row-creating path reads — is one transaction in lib/domain/accounting/posting-mark-handled.ts, under the
 * per-key lock those paths take, so a retry cannot slip a row in between.
 *
 * o3d-j625 r16 (Codex round 15, HIGH 1) — AND IT IS NOW THE SECOND HALF OF AN ACT. The mark refuses unless
 * the operator holds the hand-posting claim (`claimAccountingPostingRefusalForHandPostingAction`), because
 * that claim is the only thing that establishes IMS was standing back WHILE the ledger was written. Without
 * it the ordering was an instruction an operator could read late or not at all; with it there is no path on
 * which a hand posting is recorded over an interval IMS was free to post in.
 */
export async function markAccountingPostingRefusalHandledAction(id: string, note: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No refused posting was named.' }
    const trimmed = typeof note === 'string' ? note.trim() : ''
    if (trimmed.length > POSTING_REFUSAL_NOTE_MAX_LENGTH) {
      return { success: false, error: `The note is limited to ${POSTING_REFUSAL_NOTE_MAX_LENGTH} characters.` }
    }
    let result: MarkHandledResult
    try {
      result = await db.$transaction(
        (tx) => markPostingHandled(tx as unknown as MarkHandledClient, { id, userId: session.user.id, note: trimmed === '' ? null : trimmed }),
        { maxWait: 5000, timeout: 20000 },
      )
    } catch (error) {
      if (error instanceof MarkHandledRaceError) return { success: false, error: error.message }
      throw error
    }
    if (!result.ok) return { success: false, error: result.message }
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'accounting',
      action: 'accounting_posting_refusal_marked_handled',
      level: 'INFO',
      description: markLogDescription({
        kind: result.kind,
        cancelledCount: result.cancelledSyncRows.length,
        stillOutstanding: result.stillOutstanding,
        unaccounted: Boolean(result.unaccountedDecline),
        deferredEdits: result.deferredEdits,
      }),
      metadata: {
        refusalId: id, kind: result.kind, userId: session.user.id, note: trimmed === '' ? null : trimmed,
        cancelledSyncRows: result.cancelledSyncRows,
        // The machine-readable half of the sentence above: whether a permanent suppression was written.
        suppressed: result.suppressed,
        deferredEdits: result.deferredEdits,
        stillOutstanding: result.stillOutstanding,
        // o3d-j625 r34: the machine-readable half of the sentence above — whether the debt is held by the count
        // or by the unaccounted stamp. Distinguishable in the log without parsing prose.
        unaccountedDecline: result.unaccountedDecline ?? false,
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    // See MutationResult.notice: the page must not say "marked as handled" over a debt that is still owed.
    // Spread rather than a `notice: undefined`, so a success with nothing to add is byte-for-byte the answer
    // every other mutation gives — an explicit `undefined` key is a different object to a deep-equal.
    return {
      success: true,
      ...(result.stillOutstanding
        ? { notice: markNotice({ unaccounted: Boolean(result.unaccountedDecline), deferredEdits: result.deferredEdits }) }
        : {}),
    }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * UNMARK a refused posting that was marked handled by mistake (owner ruling Q5, 2026-10-01). Same permission
 * as the mark (fresh `sync`). The work — clearing the suppression and reopening the row under the posting
 * key's lock — is lib/domain/accounting/posting-mark-handled.ts. The row is reopened HELD by the unmarking user
 * (a hand-posting claim), so IMS keeps standing back until they re-mark it or Release it. It does NOT revive
 * the queued rows the mark cancelled: they stay cancelled.
 */
export async function unmarkAccountingPostingRefusalHandledAction(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No refused posting was named.' }
    let result: UnmarkHandledResult
    try {
      // The reversal and its audit row commit or roll back TOGETHER: a reopened posting with no record of who reopened
      // it (and whose mark it reversed) is the gap an audit trail exists to prevent, so the write is not best-effort.
      result = await db.$transaction(async (tx) => {
        const done = await unmarkPostingHandled(tx as unknown as UnmarkHandledClient, { id, userId: session.user.id })
        if (!done.ok) return done
        const names = await namesOfUsersIn(tx, [session.user.id, done.markedBy])
        const who = names.get(session.user.id) ?? session.user.id
        const markedByName = done.markedBy ? (names.get(done.markedBy) ?? done.markedBy) : null
        await logActivityInTransaction(tx, {
          userId: session.user.id,
          entityType: 'SYSTEM',
          entityId: id,
          tag: 'accounting',
          action: 'accounting_posting_refusal_unmarked_handled',
          level: 'WARNING',
          description: `${who} reversed the "marked as handled" on ${done.type} ${done.referenceType}/${done.referenceId}`
            + `${markedByName ? ` (it had been marked by ${markedByName})` : ''}. The row is outstanding again and is taken for hand posting by ${who}, `
            + 'so IMS does not post it while that claim is held. Queued rows the mark cancelled remain cancelled; '
            + 'nothing was re-queued.'
            + describeRetiredUnproven(done.retiredUnproven),
          metadata: {
            refusalId: id, kind: done.kind, unmarkedBy: session.user.id,
            // The posting key and when it was marked, so the entry stands alone after the refusal row is reused or deleted.
            postingKey: { type: done.type, referenceType: done.referenceType, referenceId: done.referenceId, scope: done.scope },
            markedAt: done.markedAt.toISOString(),
            markedBy: done.markedBy, markNote: done.markNote, suppressionCleared: done.wasSuppressed,
            claimedBy: session.user.id, claimedAt: done.claimedAt.toISOString(),
            retiredUnproven: done.retiredUnproven,
          },
        })
        return done
      }, { maxWait: 5000, timeout: 20000 })
    } catch (error) {
      if (error instanceof MarkHandledRaceError) return { success: false, error: error.message }
      throw error
    }
    if (!result.ok) return { success: false, error: result.message }
    revalidatePath('/sync/exceptions')
    // The page's own toast says nothing of earlier attempts retired without proof; when the mark saw some, the server's sentence replaces it.
    return result.retiredUnproven.length > 0
      ? { success: true, notice: `${UNMARKED_TOAST}${describeRetiredUnproven(result.retiredUnproven)}` } // wms-connector-boundary-ok: 2026-12-14: joins two fixed operator sentences, spells no connector id.
      : { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Replay a failed integration-outbox row (accounting post / WC stock push /
 * booked-in / landed-cost journal). Resets to PENDING with the ORIGINAL payload
 * and idempotency key — the compare-and-set inside the domain transition 409s
 * if the row changed underneath the operator.
 */
export async function replayOutboxException(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const result = await replayIntegrationOutboxAdminRow({ id })
    await logActivity({
      entityType: 'SYNC',
      entityId: id,
      tag: 'sync',
      action: 'integration_outbox_replay',
      description: `Re-queued integration outbox row (${result.row.connector}/${result.row.operation}) from ${result.priorStatus} via the exception inbox`,
      metadata: { outboxId: id, priorStatus: result.priorStatus, priorLastError: result.priorLastError, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    if (error instanceof IntegrationOutboxAdminError) return { success: false, error: error.message }
    throw error
  }
}

/**
 * Replay a DEAD (retry-exhausted) inbound receipt event: compare-and-set back
 * to PENDING so the webhook sweeper re-processes it with the ORIGINAL payload
 * and externalEventId idempotency. Attempts reset so the retry ladder restarts.
 */
export async function replayDeadReceiptEvent(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const updated = await db.wmsInboundReceiptEvent.updateMany({
      where: buildDeadReceiptEventReplayWhere(id),
      data: buildDeadReceiptEventReplayData(),
    })
    if (updated.count === 0) {
      return { success: false, error: 'The receipt event is no longer dead-lettered (already replayed or processed).' }
    }
    await logActivity({
      entityType: 'SYNC',
      entityId: id,
      tag: 'sync',
      action: 'wms_receipt_event_replay',
      description: 'Re-queued a dead-lettered WMS receipt event via the exception inbox',
      metadata: { receiptEventId: id, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Discard (acknowledge) a booked-in event that waits because its ASN is unknown to IMS while ASN creation is held. ADMIN only, fresh sign-in, audited.
 * The event becomes DISCARDED: off the retry schedule, so it is never dead-lettered when ASN creation goes live, and a redelivery of it is a duplicate.
 * The receipt is NOT applied to IMS stock and nothing is written to the warehouse's system: the operator ties the goods out by hand (the book-in was
 * for an ASN made by hand there). Compare-and-set on the held shape, so an event that has meanwhile been processed or mapped is refused, not clobbered.
 */
export async function discardHeldUnknownAsnEvent(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshAdmin()
    // One transaction: lock the event, check the ASN is still unmapped, then compare-and-set from the held state (see discardHeldUnknownAsnEventRow).
    const outcome = await discardHeldUnknownAsnEventRow(id)
    if (outcome.kind === 'asn_known') {
      return { success: false, error: `ASN ${outcome.externalAsnId} is now known to IMS, so this event is no longer waiting for an unknown ASN. Use Re-check on the ASN (or wait for the next look) to book the receipt in.` }
    }
    if (outcome.kind === 'not_held') {
      return { success: false, error: 'The event is no longer waiting for an unknown ASN (it was processed, discarded or moved on).' }
    }
    const event = outcome
    await logActivity({
      entityType: 'SYNC',
      entityId: id,
      tag: 'sync',
      action: 'wms_held_unknown_asn_event_discarded',
      level: 'WARNING',
      description: `An Admin discarded the booked-in event for ASN ${event?.externalAsnId ?? 'unknown'} (unknown to IMS while ASN creation is held). Its receipt was NOT applied to IMS stock.`,
      metadata: { receiptEventId: id, externalEventId: event?.externalEventId ?? null, externalAsnId: event?.externalAsnId ?? null, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Replay a DEAD order/inventory webhook event (wms_webhook_events): same
 * compare-and-set reset as the booked-in replay; the webhook sweeper
 * re-processes the ORIGINAL payload under its externalEventId idempotency, and
 * the monotonic status-rank guard makes a stale replay a no-op.
 */
export async function replayDeadWebhookEvent(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const updated = await db.wmsWebhookEvent.updateMany({
      where: buildDeadReceiptEventReplayWhere(id),
      data: buildDeadReceiptEventReplayData(),
    })
    if (updated.count === 0) {
      return { success: false, error: 'The webhook event is no longer dead-lettered (already replayed or processed).' }
    }
    await logActivity({
      entityType: 'SYNC',
      entityId: id,
      tag: 'sync',
      action: 'wms_webhook_event_replay',
      description: 'Re-queued a dead-lettered WMS webhook event via the exception inbox',
      metadata: { webhookEventId: id, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Replay a DEAD store (WooCommerce) webhook delivery (shopping_webhook_events): the same
 * compare-and-set reset as the WMS replays. The inbox drain re-processes the ORIGINAL payload
 * under the origin recorded at receipt, so a delivery held for an unreadable store URL imports
 * once the URL is fixed, and one that is held again says so again.
 */
export async function replayDeadShoppingWebhookEvent(id: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const updated = await db.shoppingWebhookEvent.updateMany({
      where: buildDeadShoppingWebhookReplayWhere(id),
      data: buildDeadShoppingWebhookReplayData(),
    })
    if (updated.count === 0) {
      return { success: false, error: 'The webhook delivery is no longer dead-lettered (already replayed or processed).' }
    }
    await logActivity({
      entityType: 'SYNC',
      entityId: id,
      tag: 'sync',
      action: 'shopping_webhook_event_replay',
      description: 'Re-queued a dead-lettered store webhook delivery via the exception inbox',
      metadata: { webhookEventId: id, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Retry a parked WooCommerce refund-sync row by re-running refund sync for the
 * whole order — a FRESH fetch from WooCommerce (already-synced refunds dedupe by
 * externalRefundId), so a since-corrected refund now applies instead of
 * replaying the stale parked payload. The row is marked SYNCED only when the
 * specific refund verifiably landed.
 */
export async function retryRefundSyncPark(id: string): Promise<MutationResult & { synced?: boolean }> {
  try {
    const session = await requireFreshPermission('sync')
    const row = await db.shoppingSyncLog.findFirst({
      where: { id, ...REFUND_PARK_WHERE },
      // o3d-w00 (Codex r1 #3): status + errorMessage are read so a quarantine that this retry
      // temporarily downgraded can be RESTORED if the re-fetch never got as far as re-deciding it.
      select: { id: true, entityId: true, externalId: true, status: true, errorMessage: true },
    })
    if (!row || !row.entityId) {
      return { success: false, error: 'The sync log row is no longer pending (already resolved or removed).' }
    }

    const orderLink = await db.shoppingOrderLink.findFirst({
      where: { orderId: row.entityId, connector: 'woocommerce' },
      select: { externalOrderId: true },
    })
    if (!orderLink) {
      return { success: false, error: 'The order has no WooCommerce link, so its refunds cannot be re-fetched.' }
    }

    // o3d-w00 #2/#5 / o3d-iup: a QUARANTINED park makes the sweep dedup skip this refund. An explicit
    // operator retry must let the re-fetch re-attempt it — but we must NOT delete the park before the
    // fallible fetch, or a fetch error / a refund missing from the response would leave nothing behind and
    // strand the refund. Instead TRANSITION the quarantine to PENDING atomically: the row stays durable
    // and visible in the inbox, and PENDING is not skipped by the dedup, so the re-fetch re-attempts it.
    // The refund then lands (post-processing marks it SYNCED), or re-parks as a fresh QUARANTINED (the
    // duplicate-dedup below keeps exactly one), or — if the fetch fails — remains a visible PENDING park to
    // retry again. Scoped to this refund's externalId.
    // o3d-7yf: every refund lookup and park transition here MUST be scoped to THIS park's order
    // (entityId = row.entityId). externalRefundId is globally unique and the park index is keyed by
    // (connector, externalId), so an externalId-only query would let another order's refund resolve — and
    // erase — this order's park (and its deletion/rebind guard).
    if (row.externalId && row.entityId) {
      await db.shoppingSyncLog.updateMany({
        where: { ...REFUND_PARK_WHERE, externalId: row.externalId, entityId: row.entityId, status: 'QUARANTINED' },
        data: { status: 'PENDING' },
      })
    }

    // o3d-w00 (Codex r1 #3): put the quarantine BACK if the re-fetch never re-decided this refund.
    // The transition above is only safe because the sync normally re-parks the row (as QUARANTINED
    // again, or SYNCED); when the WooCommerce fetch itself fails, or the refund is absent from the
    // response, nothing rewrites it and the row is stranded as PENDING — carrying the original
    // deliberate-refusal message, but no longer offering the ONE action that can resolve it
    // (Record manually is scoped to QUARANTINED, because hand-recording a retryable park would race
    // its retry into a duplicate credit note). Detected by the row being untouched: still PENDING,
    // still carrying the same error text it had before the transition.
    //
    // It is a closure and not a tail-end block because EVERY route that leaves this function without
    // the sync having re-decided the refund has to run it — including the short-read refusal below,
    // which returns before any of the not-landed handling. That early return is what previously let a
    // quarantine escape as PENDING.
    const restoreQuarantineIfUntouched = async (): Promise<void> => {
      if (row.status !== 'QUARANTINED' || !row.externalId) return
      await db.shoppingSyncLog.updateMany({
        where: {
          ...REFUND_PARK_WHERE,
          externalId: row.externalId,
          entityId: row.entityId,
          status: 'PENDING',
          errorMessage: row.errorMessage,
        },
        data: { status: 'QUARANTINED' },
      })
    }

    const refundSweep = await syncRefundsForOrder(Number(orderLink.externalOrderId))

    const refundLanded = row.externalId
      // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
      ? await db.salesOrderRefund.findFirst({
          where: { externalRefundId: Number(row.externalId), orderId: row.entityId },
          select: { id: true },
        })
      : null

    // o3d-ecbj r5: "the refund did not land" is a statement about the STORE'S list, and a list read
    // only in part cannot make it. If the walk was short, the refund may simply be on a page nobody
    // read — so say the store could not be read completely rather than reporting a not-applied
    // outcome the operator would read as WooCommerce's answer. The park stays open and visible — and
    // is restored to QUARANTINED if that is what it was, since Retry is offered whatever the status
    // and a short read must not cost a quarantine the one action that can end it (o3d-w00).
    if (!refundLanded && !refundSweep.complete) {
      await restoreQuarantineIfUntouched()
      return {
        success: false,
        error: `WooCommerce's refund list for that order could not be read in full (${refundSweep.error ?? 'unknown error'}), `
          + 'so this refund cannot be confirmed missing. The park is still open — retry it once the store responds.',
      }
    }

    if (refundLanded) {
      // Codex r6: repeated webhook deliveries can have parked the SAME refund
      // several times — resolve every park row for this refund AND this order, not just the
      // clicked one, so stale duplicates don't linger as actionable exceptions.
      await db.shoppingSyncLog.updateMany({
        where: row.externalId ? { ...REFUND_PARK_WHERE, externalId: row.externalId, entityId: row.entityId } : { id: row.id },
        data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
      })
    } else if (row.externalId) {
      // o3d-7yf: the refund did not land for THIS order. If a refund with this id exists on ANOTHER order,
      // this is a cross-order anomaly — fail closed WITHOUT resolving the clicked park with a foreign refund.
      // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
      const foreignRefund = await db.salesOrderRefund.findFirst({
        where: { externalRefundId: Number(row.externalId), orderId: { not: row.entityId } },
        select: { orderId: true },
      })
      if (foreignRefund) {
        return { success: false, error: `Refund ${row.externalId} belongs to a different order (${foreignRefund.orderId}); this park cannot be resolved by it.` }
      }
      // Codex P2: a still-failing retry re-parks the SAME refund as a fresh row
      // (refund-sync always creates). Keep only the newest park per refund+order —
      // delete the older duplicates so the inbox shows one actionable row with
      // the current error instead of accumulating copies on every retry.
      const parks = await db.shoppingSyncLog.findMany({
        where: { ...REFUND_PARK_WHERE, externalId: row.externalId, entityId: row.entityId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })
      const staleIds = parks.slice(1).map((park) => park.id)
      if (staleIds.length > 0) {
        await db.shoppingSyncLog.deleteMany({ where: { id: { in: staleIds } } })
      }

      await restoreQuarantineIfUntouched()
    }

    await logActivity({
      entityType: 'SYNC',
      entityId: row.entityId,
      tag: 'sync',
      action: 'wc_refund_sync_retry',
      description: refundLanded
        ? `Retried parked WooCommerce refund ${row.externalId} via the exception inbox — refund applied`
        : `Retried parked WooCommerce refund ${row.externalId} via the exception inbox — still not applied (see the row's error)`,
      metadata: { shoppingSyncLogId: row.id, externalRefundId: row.externalId, userId: session.user.id },
      level: refundLanded ? undefined : 'WARNING',
    })
    revalidatePath('/sync/exceptions')
    return { success: true, synced: Boolean(refundLanded) }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}


/**
 * o3d-w00 (Codex r1 #3): COMPLETE a quarantined WooCommerce refund by recording it by hand.
 *
 * A QUARANTINED refund park is a deliberate, non-transient refusal: either the monetary-only gross→net
 * basis could not be established, or the order is not uniformly taxed so an unattributed monetary amount
 * could not be posted under one VAT identity. The money has ALREADY been returned in WooCommerce and no
 * credit note exists. Retry cannot help — it re-runs the identical decision against the identical order —
 * so before this action the park had no end state at all: it kept counting in the exception inbox and
 * kept blocking order deletion / store rebinding forever, and a human who reconciled it in the ledger had
 * no way to say so.
 *
 * What makes this resolvable rather than merely dismissible: the operator supplies the ONE thing IMS
 * cannot derive — which parts of the order the refunded money covered, and how much of it each took.
 * With that, the credit note is raised through the ordinary refund path, LINE-LINKED, so every refund
 * line carries its own line's VAT identity; the non-uniform-tax refusal does not apply to a line-linked
 * refund, and no header rate has to be guessed. The refund is stamped with the WooCommerce refund id, so
 * a later redelivery of the same refund dedups against it instead of raising a second credit note.
 *
 * Codex r2 #2 — the allocation is RECONCILED to the parked refund, not merely accepted. The action reads
 * the WooCommerce refund off the park, and the operator's amounts are GROSS: they must add up to the
 * gross the storefront returned, or the recording is refused. Anything else made this path a way to book
 * a figure nobody checked — £1 entered against a £100 storefront refund cleared the exception forever
 * and left the ledger £99 short, which is the same silent mis-crediting the automatic route was
 * quarantined for. Gross is also the only figure an operator HAS: it is what the storefront shows, and
 * asking for net would mean hand-dividing by each line's rate until the total happened to match.
 *
 * Codex r2 #3 — SHIPPING is an allocation target. The dialog used to offer order lines only, so a refund
 * that included postage could not be expressed at all: the operator's choices were to leave the park open
 * forever or to misattribute shipping money to a goods line (wrong account, wrong VAT). Shipping is
 * emitted as an unlinked `lineKind: 'shipping'` refund line — the same shape a chargeback uses — and is
 * grossed/posted under the ORDER-DEFAULT VAT identity, which is exactly what the invoice charged it under
 * and what createSalesOrderRefund will post it under.
 *
 * Deliberately NOT a "dismiss" button. Marking the park resolved without a credit note would leave the
 * order's ledger short by the refunded amount, which is precisely the silent over-credit this epic exists
 * to prevent. If the amounts cannot be attributed, the honest outcome is that the row stays open.
 *
 * Permissions: `sync` to act on the inbox AND fresh `sales.refund` to raise the credit note — ADMIN and
 * MANAGER hold both, so an operator who can reach this screen can complete it. (FINANCE holds
 * `sales.refund` but not `sync`, so it never sees the inbox; that separation is intentional.)
 */
export type RefundParkAllocationInput = {
  /** The order line the money came off, or null together with `lineKind: 'shipping'`. */
  lineId: string | null
  lineKind: 'sale' | 'shipping'
  /** GROSS (tax-inclusive) amount in the ORDER's currency — the figure the storefront refunded. */
  grossAmountForeign: number
}

export async function recordRefundParkManually(
  parkId: string,
  allocations: RefundParkAllocationInput[],
  reason: string,
  options?: { /** Cancelled order only: the person states that the invoice was not already credited. */ confirmNotAlreadyCredited?: boolean },
): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')

    if (!reason.trim()) {
      return { success: false, error: 'A reason is required — it is the audit record for a hand-recorded refund.' }
    }
    const cleaned = allocations
      .filter((allocation) => Number.isFinite(allocation.grossAmountForeign) && allocation.grossAmountForeign > 0)
      .map((allocation) => ({
        lineId: allocation.lineKind === 'shipping' ? null : allocation.lineId,
        lineKind: allocation.lineKind === 'shipping' ? ('shipping' as const) : ('sale' as const),
        grossAmountForeign: allocation.grossAmountForeign,
      }))
    if (cleaned.length === 0) {
      return { success: false, error: 'Allocate the refunded amount across at least one order line or the shipping charge (GROSS, tax-inclusive).' }
    }
    // Two rows for the same target would each pass their own balance check and together exceed it, and
    // the audit record would no longer say where the money went.
    const targetKeys = cleaned.map((allocation) => allocation.lineKind === 'shipping' ? 'shipping' : `line:${allocation.lineId}`)
    if (new Set(targetKeys).size !== targetKeys.length) {
      return { success: false, error: 'Each order line (and the shipping charge) may be allocated only once — combine the duplicates into a single amount.' }
    }
    if (cleaned.some((allocation) => allocation.lineKind === 'sale' && !allocation.lineId)) {
      return { success: false, error: 'An order-line allocation must name the line it covers.' }
    }

    // Scoped to a QUARANTINED park: PENDING/FAILED rows are ordinary retryable failures whose remedy is
    // Retry, and hand-recording one would race the retry into a duplicate credit note.
    const park = await db.shoppingSyncLog.findFirst({
      where: { id: parkId, ...REFUND_PARK_WHERE, status: 'QUARANTINED' },
      // The parked WooCommerce refund itself (Codex r2 #2): its gross `amount` is the figure the credit
      // note has to come to. Without it there is nothing to reconcile against.
      select: { id: true, entityId: true, externalId: true, payload: true, errorMessage: true },
    })
    if (!park?.entityId || !park.externalId) {
      return { success: false, error: 'This refund is no longer quarantined (already resolved, retried, or removed).' }
    }
    // o3d-k26m.17: a refund-parity hold (the fee repayment, a fee-gap near miss, unconfirmed store credit) is never recorded by hand: the credit note this
    // raises would credit the fee twice, credit an inflated total, or be an ordinary credit note for store credit. Refused here as well as hidden in the inbox.
    if (isRefundParityHold(park.errorMessage)) {
      return { success: false, error: withLedgerCheck('This refund was held by the storefront refund parity checks, and recording it manually would raise a wrong credit note, so nothing was recorded. Settle it in Xero, with the accountant, as the row says; the row stays here as the record of this refund.') }
    }
    const externalRefundId = Number(park.externalId)
    if (!Number.isSafeInteger(externalRefundId) || externalRefundId <= 0) {
      return { success: false, error: `The parked row has no usable WooCommerce refund id (${park.externalId}).` }
    }
    const parkedGrossText = readParkedRefundGross(park.payload)
    if (parkedGrossText == null) {
      // A park written before the payload was retained. Refusing is not a dead end: Retry re-fetches the
      // refund from WooCommerce and re-parks it WITH the payload (and restores the quarantine if the
      // fetch fails), after which this action can reconcile against it.
      return {
        success: false,
        error:
          withLedgerCheck('This park does not carry the WooCommerce refund it came from, so the amount recorded here ' +
          'could not be checked against the refund it settles. Use Retry on this row first — that ' +
          're-reads the refund from WooCommerce and stores it — then record it manually.'),
      }
    }
    const parkedGross = toDecimal(parkedGrossText).abs()
    if (!parkedGross.isFinite() || parkedGross.lte(0)) {
      return { success: false, error: `The parked WooCommerce refund has no usable amount (${parkedGrossText}).` }
    }

    // externalRefundId is GLOBALLY unique. If the refund has meanwhile landed — here or on another order
    // — raising a second credit note for it would double-credit, so fail closed instead.
    // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
    const alreadyLanded = await db.salesOrderRefund.findFirst({
      where: { externalRefundId },
      select: { orderId: true, creditNoteNumber: true },
    })
    if (alreadyLanded) {
      return {
        success: false,
        error: alreadyLanded.orderId === park.entityId
          ? `Refund ${park.externalId} has already been recorded (credit note ${alreadyLanded.creditNoteNumber ?? 'pending'}). Retry this row to close it.`
          : `Refund ${park.externalId} already exists on a different order (${alreadyLanded.orderId}); it cannot be recorded here.`,
      }
    }

    const order = await db.salesOrder.findUnique({
      where: { id: park.entityId },
      select: {
        id: true,
        status: true,
        refundStatus: true,
        currency: true,
        fxRateToBase: true,
        // The order-default VAT identity: what the invoice charged shipping under, and what
        // createSalesOrderRefund posts an unlinked shipping refund line under. taxRateName is how that
        // identity is RESOLVED (the ACTIVE TaxRate of that name); what shipping was CHARGED is derived
        // from the order's own money below, and the two must agree before a gross may be divided by
        // either (o3d-w00 Codex r3 #1 / r5 #1). taxRatePercent is deliberately NOT read: it is the
        // order's header default rate, not the shipping leg's.
        taxRateName: true,
        // The posted invoice's id: its sync record says which codes it was posted with (posted-invoice-tax-codes.ts), and the refund is converted at THOSE codes' rates, as createSalesOrderRefund posts it.
        accountingInvoiceId: true,
        shippingForeign: true,
        // Shipping's own VAT, which IMS stores in no column of its own: the VAT the order records over
        // and above its lines. discountAmount is read because an order-level discount's VAT is netted
        // off that same total and would otherwise be counted as shipping's.
        taxForeign: true,
        discountAmount: true,
        discountTaxSplit: true,
        editedInImsAt: true,
        wcLineBaseline: true,
        // Codex r6 #3: the writer's own mark — see chargedShippingSnapshot.
        shoppingLinks: { select: { connector: true, handLinked: true } },
        lines: {
          select: {
            id: true,
            productId: true,
            description: true,
            // o3d-w00 (Codex r7 #3): how the parked payload's refunded QUANTITIES are matched back to
            // IMS lines — the same link the automatic itemised route matches on.
            externalLineItemId: true,
            // The line's own money snapshot — what it was sold at and the VAT taken on it. Codex r4 #1:
            // the CHARGED rate is read from these, never from the live TaxRate row, which an admin can
            // edit at any time and which would then make the divergence check compare today's rate
            // against today's rate.
            totalForeign: true,
            taxForeign: true,
            taxRateId: true,
            taxRate: { select: { reverseCharge: true, accountingTaxType: true } },
          },
        },
      },
    })
    if (!order) {
      return { success: false, error: 'The order this refund belongs to no longer exists.' }
    }
    // A CANCELLED ORDER: its invoice may already have been credited by hand (the task on the order asks for that), which IMS cannot see.
    const cancelled = order.status === 'CANCELLED'
    if (cancelled && options?.confirmNotAlreadyCredited !== true) {
      return { success: false, error: withLedgerCheck('This order is cancelled. Check that its invoice has not already been credited in the accounting system, confirm that, and record the refund again.') }
    }
    // Said before the balance checks below, which an unfinished record would otherwise answer with a message about amounts.
    const unfinished = cancelled ? await findOrderUnfinishedCancelledRefund(db, order.id, order) : null
    if (unfinished) return { success: false, error: unfinishedRefundBlocksRecordingMessage(unfinished) }
    const orderLineById = new Map(order.lines.map((line) => [line.id, line]))
    const unknown = cleaned.find((allocation) => allocation.lineKind === 'sale' && !orderLineById.has(allocation.lineId!))
    if (unknown) {
      return { success: false, error: `Line ${unknown.lineId} is not on this order.` }
    }
    const orderShippingForeign = toDecimal(order.shippingForeign)
    if (cleaned.some((allocation) => allocation.lineKind === 'shipping') && orderShippingForeign.lte(0)) {
      return { success: false, error: 'This order carries no shipping charge, so a shipping refund cannot be recorded against it.' }
    }

    // -----------------------------------------------------------------------------------------------
    // o3d-w00 (Codex r7 #3): the UNITS the quarantined refund returned come back with it.
    //
    // Recording the money by hand used to send `qty: 0` and no return warehouse, on the reasoning that a
    // hand-recorded MONETARY refund must not invent an inventory movement. That reasoning is right for a
    // monetary-only park and wrong for an itemised one: WooCommerce stated a refunded quantity per line,
    // the automatic route would have restocked exactly those units, and the quarantine is the only
    // reason it did not. Dropping them here made the sole remedy for a quarantine a permanent, silent
    // inventory loss — and the posted-VAT fence quarantines itemised refunds, so it would have made
    // that loss commoner.
    //
    // So the units are carried through from the payload, matched to IMS lines the same way the automatic
    // route matches them, and restocked to the default return warehouse. A monetary-only park states no
    // quantities and is unaffected — it still records as money alone.
    // -----------------------------------------------------------------------------------------------
    const refundedQtyByExternalLineId = readParkedRefundedQuantities(park.payload)
    const refundedQtyByLineId = new Map<string, number>()
    for (const line of order.lines) {
      const qty = line.externalLineItemId == null ? 0 : refundedQtyByExternalLineId.get(line.externalLineItemId) ?? 0
      if (qty > 0) refundedQtyByLineId.set(line.id, qty)
    }
    // o3d-w00 (Codex r8 #2): EVERY matched quantity, not only the ones the operator put money against.
    //
    // r7 restocked only lines that also received a positive monetary allocation, on the reasoning that
    // an allocation is what says this part of the order is being refunded. It is not: the PAYLOAD says
    // what came back. WooCommerce reports a returned quantity on lines that carry no refundable money
    // at all — a fully discounted item, a free gift, a line whose value was credited on a different
    // refund — and the automatic route restocks those units regardless, because a returned unit is a
    // physical fact and its value is a separate question. Filtering by allocation therefore reproduced
    // the exact defect this block was added to end, on a narrower set of lines: the units are recorded
    // nowhere, and the park closes.
    //
    // Quantities that match NO IMS line are carried in the audit record rather than refused: the
    // automatic route cannot restock them either (there is no product to move), so refusing here would
    // be a dead end for a case that has no remedy, not a safeguard.
    const restockedLineIds = [...refundedQtyByLineId.keys()]
    const matchedExternalLineIds = new Set(
      order.lines
        .filter((line) => line.externalLineItemId != null && refundedQtyByExternalLineId.has(line.externalLineItemId))
        .map((line) => line.externalLineItemId!),
    )
    const unmatchedRefundedQty = [...refundedQtyByExternalLineId.entries()]
      .filter(([externalLineItemId]) => !matchedExternalLineIds.has(externalLineItemId))
      .map(([externalLineItemId, qty]) => ({ externalLineItemId, qty }))
    let returnWarehouseId: string | undefined
    // Nothing of a cancelled order was despatched, so there is nothing to bring back and no warehouse to ask for.
    if (restockedLineIds.length > 0 && !cancelled) {
      const returnWarehouse = await db.warehouse.findFirst({
        where: { defaultReturnWarehouse: true, active: true },
        select: { id: true },
      })
      if (!returnWarehouse) {
        // Refuse rather than record the money and drop the units — that is the data loss this block
        // exists to end, and it would be indistinguishable from a correct recording afterwards. The
        // remedy is one setting, and the park stays QUARANTINED and recordable once it is made.
        return {
          success: false,
          error:
            `This refund returned ${restockedLineIds
              .reduce((sum, lineId) => sum + (refundedQtyByLineId.get(lineId) ?? 0), 0)} unit(s), but no ` +
            'active default return warehouse is configured, so they cannot be brought back into stock. ' +
            'Set one in Settings → Warehouses, then record this refund.',
        }
      }
      returnWarehouseId = returnWarehouse.id
    }

    // What is still refundable, per target. createSalesOrderRefund caps the ORDER total; it does not stop
    // one line absorbing money that came off another, which would post the refund to the wrong account
    // and the wrong VAT even though the total reconciled.
    //
    // Codex r3 #2: this read is OUTSIDE the refund transaction, so it can only be a pre-flight — two
    // concurrent recordings against one order would both pass it. The AUTHORITATIVE cap is re-taken
    // inside createSalesOrderRefund under the order lock (enforcePerTargetBalances below), using this
    // same helper. Keeping it here as well is what gives the operator the named-target refusal
    // immediately, before anything is created.
    const [priorRefundLines, postingTaxContext] = await Promise.all([
      db.salesOrderRefundLine.findMany({
        where: { refund: { orderId: order.id } },
        select: { salesOrderLineId: true, lineKind: true, totalForeign: true },
      }),
      loadRefundPostingTaxContext(),
    ])

    // o3d-q0x56.8: the order's BOOKED rate, or a refusal that leaves the park QUARANTINED and recordable once the
    // order is corrected (nothing has been written yet). Never 1 for a missing rate; no table rate is looked up.
    let fxRate: Decimal
    try {
      fxRate = await resolveStoredFxRateToBase({
        currency: order.currency,
        baseCurrency: getBaseCurrencyCode,
        storedRate: order.fxRateToBase,
        document: `Order ${order.id}`,
      })
    } catch (error) {
      if (isMissingStoredFxRateError(error)) return { success: false, error: `This refund cannot be recorded: ${error.message}` }
      throw error
    }
    // The order-default identity, resolved exactly as createSalesOrderRefund resolves it.
    const orderDefaultTaxType = order.taxRateName
      ? postingTaxContext.activeTaxTypeByName.get(order.taxRateName) ?? null
      : null
    // The identity an UNLINKED sale amount posts under, resolved from the whole order exactly as
    // createSalesOrderRefund resolves it (Codex r4 #2) — so a line with no TaxRate row of its own is
    // priced here the same way it will be posted, rather than by a second, different rule.
    const orderUniform = resolveOrderUniformTaxIdentity({
      lines: order.lines,
      reverseChargeSalesTaxType: postingTaxContext.reverseChargeSalesTaxType,
    })
    // The code each line's POSTED invoice carried it on: a refund reverses the invoice as posted, so the gross is divided at THAT code's rate and the fence in createSalesOrderRefund agrees.
    const postedCodes = await readPostedInvoiceTaxCodes(db, order.id, order.accountingInvoiceId)
    const postedCodeByLineId = postedTaxTypeByLineId(order.lines, postedCodes)
    const postedRateIndex = withPostedCodeRates(postingTaxContext.rateByTaxType, postedCodes)
    const shippingTaxType = postedShippingTaxType(postedCodes) ?? orderDefaultTaxType
    // What the ORDER says its shipping leg was charged (Codex r5 #1) — its own money, not the header
    // default rate, which is shipping's rate only on a uniformly taxed order.
    const chargedShipping = chargedShippingSnapshot(order)
    const refundLines: {
      lineId: string | null
      productId: string | null
      description: string
      qty: number
      totalForeign: number
      totalBase: number
      lineKind: 'sale' | 'shipping'
      grossForeign: number
    }[] = []
    // Codex r4 #2: the identity every allocation was CONVERTED at, carried into the refund transaction
    // so the posting can be fenced to it. Conversion happens here (it has to — the net lines are the
    // input to the ledger call) and the posting identity is resolved again inside the transaction from
    // its own locked read. Two independent reads can disagree — an admin remapping a tax rate, renaming
    // or deactivating the order default, or setting/clearing the reverse-charge code in between — and
    // the credit note would then post under an identity the gross was never divided by. That is exactly
    // the disagreement the reconciliation exists to prevent, so the ledger refuses instead.
    const expectedTaxIdentities: {
      lineId: string | null
      lineKind: 'sale' | 'shipping'
      accountingTaxType: string
      reverseCharge: boolean
      vatRate: string
    }[] = []
    for (const allocation of cleaned) {
      const gross = toDecimal(allocation.grossAmountForeign)
      const line = allocation.lineKind === 'sale' ? orderLineById.get(allocation.lineId!)! : null
      // o3d-w00 (Codex r3 #1): the rate the credit note will RE-GROSS this line at is the rate of the
      // accounting tax IDENTITY it posts under, resolved here the same way createSalesOrderRefund
      // resolves it — NOT the line's nominal TaxRate.rate. Converting with the nominal rate let a park
      // be "reconciled" to a figure the credit note would never come to: a 0%-nominal line with no
      // accounting tax code falls back to a 20% order default, so £100 gross stored as £100 net posts a
      // £120 credit note against a £100 storefront refund. Where the identity cannot be established, or
      // does not carry the rate the customer was charged, the recording is REFUSED — with the fix named
      // — rather than reconciled against a rate that will not be used.
      const identity = resolvePostedRefundTaxIdentity({
        kind: allocation.lineKind,
        lineTaxRate: line?.taxRate ?? null,
        postedTaxType: line ? postedCodeByLineId.get(line.id) ?? null : null,
        chargedLine: line ? { currency: order.currency, netForeign: line.totalForeign, taxForeign: line.taxForeign } : null,
        chargedShipping,
        orderDefaultTaxType: allocation.lineKind === 'shipping' ? shippingTaxType : orderDefaultTaxType,
        orderUniform,
        reverseChargeSalesTaxType: postingTaxContext.reverseChargeSalesTaxType,
        rateByTaxType: postedRateIndex,
        label: line ? (line.description || `line ${line.id}`) : 'The shipping charge',
        giftCardAdvice: line ? giftCardAdvice({ accountingInvoiceId: order.accountingInvoiceId, postedCodes, lines: [line], postedTaxTypeByLineId: postedCodeByLineId }) : null,
      })
      if (!identity.ok) {
        return { success: false, error: identity.reason }
      }
      expectedTaxIdentities.push({
        lineId: line?.id ?? null,
        lineKind: allocation.lineKind,
        accountingTaxType: identity.accountingTaxType,
        reverseCharge: identity.reverseCharge,
        // The rate the gross was DIVIDED by. The fence re-prices the code under the order lock and
        // compares against this, so a rate edited between the two reads is caught as well as a remap.
        vatRate: identity.vatRate.toString(),
      })
      const net = roundQuantity(gross.div(toDecimal(1).add(identity.vatRate)), 4)
      refundLines.push({
        lineId: line?.id ?? null,
        productId: line?.productId ?? null,
        description: line?.description ?? 'Shipping refund',
        // o3d-w00 (Codex r7 #3): the units the storefront refund returned on THIS line, as WooCommerce
        // stated them. Zero for a monetary allocation — an amount that returns no goods — and
        // createSalesOrderRefund keeps amount-only lines (its filter is qty > 0 OR totalBase > 0) and
        // derives a 0 unit price for them.
        qty: line ? refundedQtyByLineId.get(line.id) ?? 0 : 0,
        totalForeign: net.toNumber(),
        totalBase: roundQuantity(net.div(fxRate), 4).toNumber(),
        lineKind: allocation.lineKind,
        grossForeign: roundQuantity(gross, 4).toNumber(),
      })
    }

    // o3d-w00 (Codex r8 #2): the returned units on lines the operator credited NOTHING against. They
    // are carried as their own zero-value refund lines — createSalesOrderRefund keeps a line on qty > 0
    // OR totalBase > 0, and its posted-VAT fence skips a line that credits nothing, so the units come
    // back into stock and appear on the refund without inventing money or a tax identity for them.
    const allocatedLineIds = new Set(
      refundLines.filter((refundLine) => refundLine.lineKind === 'sale' && refundLine.lineId).map((refundLine) => refundLine.lineId!),
    )
    for (const [lineId, qty] of refundedQtyByLineId) {
      if (allocatedLineIds.has(lineId)) continue
      const line = orderLineById.get(lineId)!
      refundLines.push({
        lineId,
        productId: line.productId,
        description: line.description,
        qty,
        totalForeign: 0,
        totalBase: 0,
        lineKind: 'sale',
        grossForeign: 0,
      })
    }

    const overAllocated = findOverAllocatedRefundTarget({
      order: { shippingForeign: order.shippingForeign, lines: order.lines },
      priorRefundLines,
      allocations: refundLines.map((refundLine) => ({
        lineId: refundLine.lineId,
        lineKind: refundLine.lineKind,
        netForeign: refundLine.totalForeign,
      })),
      epsilon: REFUND_ALLOCATION_EPSILON,
    })
    if (overAllocated) {
      return { success: false, error: overAllocatedRefundTargetMessage(overAllocated) }
    }

    // Codex r2 #2: the credit note must SETTLE the parked refund, not merely be smaller than the order.
    // Every allocation was converted at the rate its own posting will re-gross it by, so the sum of the
    // grosses IS what the credit note will come to — and it has to be what WooCommerce returned.
    const allocatedGross = cleaned.reduce((sum, allocation) => sum.add(toDecimal(allocation.grossAmountForeign)), toDecimal(0))
    if (allocatedGross.sub(parkedGross).abs().gt(REFUND_ALLOCATION_EPSILON)) {
      return {
        success: false,
        error:
          `The allocation comes to ${allocatedGross.toFixed(2)} gross but WooCommerce refunded ` +
          `${parkedGross.toFixed(2)}. Record the refund that was actually made: the amounts are GROSS ` +
          '(tax-inclusive) and must add up to the storefront figure exactly.',
      }
    }

    const restockedUnits = refundLines.reduce((sum, line) => sum + line.qty, 0)
    const { createRefund } = await import('@/app/actions/sales')
    const moneyShown = readRefundMoneyCheck(park.payload, { orderId: order.id, currency: order.currency })
    const result = await createRefund(
      order.id,
      // `grossForeign` is carried alongside for the audit record only — the ledger takes net.
      refundLines.map((line) => ({
        lineId: line.lineId,
        productId: line.productId,
        description: line.description,
        qty: line.qty,
        totalForeign: line.totalForeign,
        totalBase: line.totalBase,
        lineKind: line.lineKind,
      })),
      reason.trim(),
      // o3d-w00 (Codex r7 #3): set only when the parked refund states returned QUANTITIES on the lines
      // being credited — the units the automatic route would have restocked, which a quarantine
      // otherwise loses for good. A monetary-only park states none, so it still records with no return
      // warehouse: nothing physically came back, and a hand-recorded monetary refund must not invent an
      // inventory movement.
      returnWarehouseId,
      {
        internalBypassToken: INTERNAL_ACTION_BYPASS,
        externalRefundId,
        // IOSS credit notes: the gross WooCommerce returned (the figure the allocation was just reconciled to). A scheme credit note must total it exactly; ignored unless the Sales Invoices switch is on and the order is on a scheme.
        statedGrossForeign: parkedGross.toNumber(),
        // When the shop made it: a refund recorded here late is not e-mailed as if it were new.
        ...(shopPaidAt(park.payload) ? { shopRefundedAt: shopPaidAt(park.payload)! } : {}),
        // The writer accepts this only for an order with a posted invoice, checked under the order lock.
        ...(cancelled ? { recordOnCancelledOrder: { parkId: park.id } } : {}),
        // Codex r3 #2: re-take the per-target caps under the refund transaction's order lock, so two
        // concurrent recordings against this order cannot both pass their own pre-flight and jointly
        // over-refund one line.
        enforcePerTargetBalances: true,
        // An operator recording a parked storefront refund has looked at it: a live removal credit note on the order does not block it (the ceilings still apply).
        acknowledgeRemovalCreditNote: true,
        shopRefundAmountForeign: parkedGross.toNumber(),
        // Only what the row has already shown the person is acknowledged: the writer refuses a higher figure, and the row then shows it.
        ...(moneyShown ? { moneyAboveTotalSeenForeign: Number(moneyShown.givenBackForeign) } : {}),
        // Codex r4 #2: and fence the POSTING identity to the one the gross was converted at. The
        // ledger re-resolves and re-prices each target under the same lock and refuses the whole
        // credit note if either has moved, so the two reads can never disagree in a committed refund.
        expectedTaxIdentities,
      },
    )
    if (!result.success) {
      const figure = result.moneyBackAboveTotal
      if (figure) {
        // The row is read again under the locks the refund sync writes it under (the refund's, then the order's), so what it wrote meanwhile stays.
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${park.externalId}`}))`
          const [locked] = await tx.$queryRaw<Array<{ currency: string }>>`SELECT currency FROM "sales_orders" WHERE id = ${park.entityId} FOR UPDATE`
          if (!locked) return
          const where = { id: park.id, ...REFUND_PARK_WHERE, entityId: park.entityId, status: 'QUARANTINED' as const }
          const row = await tx.shoppingSyncLog.findFirst({ where, select: { errorMessage: true, payload: true } })
          if (!row) return
          const of = { orderId: park.entityId!, currency: locked.currency }
          const shown = readRefundMoneyCheck(row.payload, of)
          const parkedFor = shown ? shown.parkedFor : row.errorMessage ?? undefined
          await tx.shoppingSyncLog.updateMany({
            where,
            data: {
              errorMessage: `${result.error}${parkedFor ? ` It was parked because: ${parkedFor}` : ''}`,
              payload: withRefundMoneyCheck(row.payload, { ...of, givenBackForeign: figure, ...(parkedFor ? { parkedFor } : {}) }) as never,
            },
          })
        })
      }
      // The park stays QUARANTINED and visible — the operator can fix the allocation and try again.
      return { success: false, error: result.error ?? 'The refund could not be recorded.' }
    }

    // The credit note exists and owns the WooCommerce refund id, so the park's premise (an unresolved
    // storefront refund) is no longer true. Resolve EVERY actionable park for this refund + order, not
    // just the clicked one, so repeated deliveries do not leave stale rows behind.
    await db.shoppingSyncLog.updateMany({
      where: { ...REFUND_PARK_WHERE, externalId: park.externalId, entityId: park.entityId },
      data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
    })

    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: order.id,
      tag: 'sync',
      action: 'wc_refund_park_recorded_manually',
      level: 'WARNING',
      description:
        `WooCommerce refund ${park.externalId} could not be converted automatically and was recorded by hand ` +
        `against ${cleaned.length} part(s) of the order, reconciled to the ${parkedGross.toFixed(2)} ` +
        `${order.currency ?? ''} the storefront refunded: ${reason.trim()}` +
        // o3d-w00 (Codex r7 #3): say what happened to the GOODS as well as the money. A hand-recorded
        // itemised refund now brings its units back; the reader has to be able to tell that from a
        // monetary one that brought none back, without opening the metadata.
        (cancelled
          ? ' The order is cancelled and its goods never left, so no stock was booked. The person confirmed that the invoice had not already been credited.'
          : restockedUnits === 0
          ? ' No units were returned (monetary refund).'
          : result.returnStock?.notBooked && result.returnStock.waiting
            ? ` The ${restockedUnits} returned unit(s) are not in stock yet: IMS books them when it finishes the refund's accounting.`
            : result.returnStock?.notBooked
            ? ` The ${restockedUnits} returned unit(s) are NOT in stock yet: booking them failed. Use "Retry Accounting" on the order (this needs the permission to refund).`
            : (result.returnStock?.bookedUnits ?? 0) > 0
              ? ` ${result.returnStock!.bookedUnits} unit(s) were returned to stock.`
              : ` ${restockedUnits} unit(s) were refunded; this refund booked no stock itself (check the order).`) +
        (result.warning ? ` Warning: ${result.warning}` : '')
      .replace(/\s+/g, ' '),
      // The evidence: exactly which parts of the order the operator attributed the money to, gross and
      // net, the units returned against each, and the storefront figure they were checked against.
      metadata: {
        shoppingSyncLogId: park.id,
        externalRefundId,
        userId: session.user.id,
        parkedGrossForeign: parkedGross.toFixed(2),
        returnWarehouseId: returnWarehouseId ?? null,
        restockedUnits,
        ...(result.returnStock ? { returnStock: result.returnStock } : {}),
        // o3d-w00 (Codex r8 #2): units WooCommerce says came back on a line IMS cannot identify. Nobody
        // can restock these — the automatic route cannot either — so they are recorded here rather than
        // silently dropped or used to refuse a refund that has no other problem.
        unmatchedRefundedQty,
        allocations: refundLines.map((line) => ({
          lineId: line.lineId,
          lineKind: line.lineKind,
          qty: line.qty,
          grossForeign: line.grossForeign,
          totalForeign: line.totalForeign,
          totalBase: line.totalBase,
        })),
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    revalidatePath(`/sales/${order.id}`)
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * "Confirm this WooCommerce refund settles IMS refund <credit note>" (zvec.19).
 *
 * A refund recorded in IMS on a WooCommerce order writes nothing to WooCommerce; a person refunds the customer there later. IMS cannot tell that
 * refund from a separate one with the same amount (it writes no marker), so the import parks it QUARANTINED instead of linking it. This is the
 * person's answer "it IS the payment of that IMS refund": ONE transaction, under the per-refund advisory lock and the order lock, re-checks the match,
 * sets the WooCommerce refund id on the IMS refund, resolves the "Refund in WooCommerce" task and the park, and writes the audit entry. No credit
 * note is raised (the IMS refund already has it). The other answer, "it is a separate refund", is the existing Record-manually path.
 * Permission is the one recording a refund by hand needs.
 */
export async function confirmParkedRefundSettlesImsRefund(parkId: string, imsRefundId: string): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')
    const result = await confirmParkedRefundSettlement(db, { parkId, imsRefundId, userId: session.user.id })
    if (result.success) {
      revalidatePath('/sync/exceptions')
      if (result.orderId) revalidatePath(`/sales/${result.orderId}`)
    }
    return result.success ? { success: true, notice: result.notice } : { success: false, error: result.error }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-54p — OPERATOR RECOVERY for a STALE CROSS-ORDER refund park.
 *
 * WHY RETRY IS NOT ENOUGH, AND WHY THIS IS A SEPARATE ACTION.
 *
 * retryRefundSyncPark re-fetches the refunds of THE PARK'S OWN RECORDED ORDER. For a park sitting on
 * the wrong order that fetch cannot contain the refund, so the retry can never resolve it — and it
 * deliberately refuses to resolve the park with a refund belonging to another order. Meanwhile
 * createSalesOrderRefund and syncWcRefund both fail CLOSED on the foreign park (o3d-ee9/o3d-7yf), so
 * the TRUE owner's refund, credit note and restock are blocked; the park is retention-exempt; and
 * both orders are undeletable. Nothing an operator could do changed any of it.
 *
 * WHAT THIS ASSERTS, AND WHAT VERIFIES IT. WooCommerce is the authority on which order a refund
 * belongs to, so this action does not take the operator's word for the ownership fact — it takes
 * their word for WHICH ORDER TO ASK ABOUT, asks WooCommerce FRESH, and refuses when the answer
 * contradicts them. The decision (move it, or write it off) stays theirs and is recorded with their
 * name on it; the ownership is evidence, not an assertion. The decision vocabulary — every refusal
 * and every patch — lives in lib/domain/sales/refund-park-recovery.ts as pure functions.
 *
 * THE AUDIT, AND WHY IT IS NOT BEST-EFFORT (o3d-xnwu r14, Codex HIGH). The recovery note is written
 * onto the PARK ROW ITSELF in the same transaction as the status change, and so, now, is the
 * `wc_refund_park_recovered` activity entry — with logActivityInTransaction, which does not catch.
 *
 * The two are not redundant, because THE ROW'S OWN NOTE CAN BE OVERWRITTEN. The predecessor's
 * held-invoice writer takes a recovered park wholesale — payload, externalId, errorMessage, status
 * — and leaves a row indistinguishable from a legitimate hold; that is the whole reason check 7 of
 * the 20260822120000 migration's verify.sql looks at HISTORY rather than at the row. The activity
 * entry is the half of the audit a later write to the row cannot reach, so it has to be exactly as
 * durable as the recovery: written in the same transaction (this file), and exempt from
 * activity-log retention (lib/activity-log-cleanup.ts), because a check whose evidence a cleanup
 * cron deletes at 60 days is not a check.
 */
export type RecoverRefundSyncParkInput = { observedOrderId: string } & (
  | { outcome: 'REASSIGN'; wcOrderId: number }
  | { outcome: 'DISMISS'; reason?: string }
)

export type RecoverRefundSyncParkResult =
  | { success: true; outcome: RefundParkRecoveryOutcome; targetOrderId: string | null }
  | { success: false; error: string; code: RefundParkRecoveryRefusalCode }
  | FreshAuthFailureResult

/**
 * EVERY refund WooCommerce lists on an order, or a REFUSAL — never a list that might be short.
 *
 * WHY THIS READ IS HELD TO A HIGHER STANDARD THAN THE SWEEP'S. `fetchAllWcRefundsForOrder` in the
 * refund sweep may hand back a partial list with an error attached, because syncing nine of ten
 * refunds is better than syncing none and the next sweep re-reads from the start. THIS read cannot
 * do that. Its output is EVIDENCE, and specifically evidence of ABSENCE: "WooCommerce does not list
 * refund N on this order" is the whole of what authorises a dismissal, and a dismissal writes off a
 * refund whose money has already left the business. A list that merely FAILED TO INCLUDE something
 * is indistinguishable from one that PROVES it is not there — so an answer that cannot be shown to
 * be complete must refuse rather than resolve.
 *
 * WHAT "COMPLETE" MEANS HERE, and why `x-wp-totalpages` cannot supply it. `wcFetch` parses that
 * header as `parseInt(header ?? '1')`, so a store that does not send it at all is INDISTINGUISHABLE
 * from one reporting a single page — both arrive as `totalPages: 1`. Ending the walk on that number
 * would take "the store said nothing" for "the store said there is no more", which is the exact
 * shape of the defect this function exists to avoid, moved one layer out. So the header is never
 * trusted to end the walk: completeness is established from the RESPONSE BODY.
 *
 * AND ONLY ONE THING IN A BODY PROVES AN ENDING: A PAGE WITH NOTHING ON IT.
 *
 * That is Codex round 3's first finding, and it is the third and last time this rule has had to be
 * loosened. Round 1 ended the walk on "shorter than the hundred we asked for", which ended it on the
 * first page of every store that caps `per_page` lower. Round 2 ended it on "shorter than the first
 * page this store filled", which learns the size the server actually granted instead of assuming it.
 * BUT A GRANTED SIZE IS NOT A PROMISE, AND NOTHING MAKES IT STABLE ACROSS REQUESTS. A proxy trims one
 * response; a rate-limited security plugin sheds load mid-walk; a host lowers a filter between two
 * calls. Page one comes back with a hundred, page two with forty, and "shorter than a page this same
 * store filled" reads the forty as the end of the collection — a false complete, on the one code path
 * whose output authorises writing a refund off.
 *
 * So an ending is no longer INFERRED from a length at all:
 *
 *   • AN EMPTY PAGE ENDS THE WALK. Whatever size the store served on any request before it, a page
 *     with nothing on it lies past the end of the collection, so everything the collection holds has
 *     already been banked. This is the ONLY unconditional proof of an ending available to a client.
 *   • A NON-EMPTY PAGE — of ANY length, short or full — ADVANCES. A short page is exactly as
 *     consistent with a trimmed response as with the last page of a collection, and the response
 *     itself cannot tell them apart. Only the next request can.
 *
 * WHAT THAT COSTS, stated plainly because it is paid on every recovery: ONE EXTRA REQUEST for any
 * order whose refunds do not happen to fill their last page. An order with no refunds still costs
 * one request (the first page is the empty one); an order inside a single page costs two, exactly as
 * it did before, because page one could never end the walk on its own length either. Only orders
 * spanning several pages pay the difference, and they pay one request. That is the whole price of
 * not guessing, and a refusal is recoverable in a way a dismissal is not.
 *
 * AND WHAT THE STORE SAYS IT HAS IS CHECKED AGAINST WHAT IT ACTUALLY SERVED. `x-wp-total` cannot END
 * the walk — a store that omits it arrives as 0, and a header cannot prove a body — but a MISMATCH
 * is proof of the opposite, and it is the one thing that catches a page trimmed BETWEEN two full
 * ones, where no rule about lengths can help: the rows in the gap are simply never served, the walk
 * terminates cleanly on a later empty page, and the list it returns is quietly missing the refund
 * that would have contradicted the dismissal. So if the store ever states a total and fewer rows than
 * that were banked, this refuses. The SMALLEST total stated across the walk is the one used, because
 * a refund created while the walk is running raises the total on later pages and a list one row short
 * of the newest claim is not evidence of anything.
 *
 * The `x-wp-totalpages` header is still read for the one thing it CAN do: fail fast and cheaply when
 * the store says up front there is more here than this check will read.
 *
 * AND NONE OF THAT IS ABOUT THE COLLECTION — only about the pages cut out of it. That is Codex round
 * 4's first finding, and the last thing a positional pager gets wrong. `?page=N&per_page=100` asks
 * for "rows 100N to 100N+99 OF WHATEVER IS THERE WHEN YOU ASK", so a refund DELETED behind the cursor
 * shifts every later row down one place and the row that was going to open the next page is served to
 * nobody. Every page is full, the walk ends on an empty one, and the list is one row short.
 *
 * THE STATED-TOTAL GUARD CANNOT SEE THAT, and it is worth being exact about why, because it looks as
 * though it should: the list still carries the id of the row that was DELETED — banked before the
 * delete — so it is one id too long by precisely the amount it is one id too short. The count balances
 * because two errors of one cancel. Deleting two rows cancels twice. No arithmetic over a single walk
 * recovers the difference, and the walk terminates honestly the whole time.
 *
 * SO THE WALK NO LONGER CLAIMS COMPLETENESS BY ITSELF. It reports what it read and what the store
 * said, and TWO further things decide whether that may be used as evidence of ABSENCE:
 *
 *   • A REPEATED ID INSIDE ONE WALK REFUSES, here. A stable collection cannot serve one row on two
 *     pages — the offsets do not overlap — so a repeat is proof the collection moved. It is what a
 *     CREATED refund looks like (newest first, so the new row takes offset 0 and pushes a row we have
 *     read onto the next page). That direction loses nothing, but the trace it leaves is not wasted:
 *     the same motion running the other way is the one that loses a row in silence.
 *   • AND THE DISMISSAL PATH RUNS THE WHOLE WALK TWICE, requiring the two answers to agree — see
 *     `readConfirmedWcOrderRefundIds`. The row a deletion hides is hidden BECAUSE another row was
 *     deleted, and that row is still in the first list; the store cannot serve it again, so the second
 *     read comes back without it and the lists differ.
 *
 * AND AN UNREADABLE ROW REFUSES TOO. An entry whose `id` is not a usable integer used to be dropped
 * silently, which is the same error in miniature: a list with a row we cannot read cannot establish
 * that a particular refund is missing from it.
 */
const WC_REFUND_PAGE_SIZE = 100
const WC_REFUND_MAX_PAGES = 10

/** Why a read could not produce a usable list. `moved` = WooCommerce answered, but the list shifted. */
type WcRefundReadFailure = { error: string; moved?: boolean }

async function readWcOrderRefundIds(
  wcOrderId: number,
): Promise<{ evidence: WcOrderRefundEvidence; statedTotal: number | null } | WcRefundReadFailure> {
  const ids: number[] = []
  // Every id banked so far, so a REPEATED one is caught. See the note above: a repeat is not a
  // WooCommerce quirk, it is the signature of a collection that shifted under a positional read.
  const seen = new Set<number>()
  // The SMALLEST refund count the store stated anywhere in this walk, or null if it never stated one
  // (a store that omits `x-wp-total` arrives here as 0, which is not a claim about anything).
  let statedTotal: number | null = null
  for (let page = 1; page <= WC_REFUND_MAX_PAGES; page += 1) {
    const { data, totalPages: reported, totalItems, error } = await wcFetch(
      `/orders/${wcOrderId}/refunds`,
      { per_page: String(WC_REFUND_PAGE_SIZE), page: String(page) },
    )
    if (error) return { error }
    if (!Array.isArray(data)) return { error: 'WooCommerce returned an unexpected response for this order\'s refunds.' }
    // Cheap early refusal: the store itself says the collection is bigger than this walk. Checked
    // BEFORE the page is banked so an oversized order costs one request rather than ten.
    if (Number.isFinite(reported) && reported > WC_REFUND_MAX_PAGES) {
      return { error: `that order reports ${reported} pages of refunds, more than this check will read` }
    }
    if (Number.isFinite(totalItems) && totalItems > 0) {
      statedTotal = statedTotal === null ? totalItems : Math.min(statedTotal, totalItems)
    }
    for (const entry of data) {
      const candidate = (entry as { id?: unknown }).id
      if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate)) {
        return { error: 'WooCommerce listed a refund on that order with no readable id, so this check cannot say which refunds it holds' }
      }
      // THE SAME REFUND TWICE. A stable collection cannot serve one row on two pages: the offsets do
      // not overlap. It happens when a refund is CREATED mid-walk — WooCommerce lists refunds newest
      // first, so the new row takes offset 0 and pushes the row we have already read onto the next
      // page. Nothing is lost in that direction, but the same shift running the other way (a DELETE)
      // loses a row silently and leaves no trace at all, so the trace that DOES exist is not spent.
      if (seen.has(candidate)) {
        return {
          moved: true,
          error: `WooCommerce served refund ${candidate} twice, on different pages, so its refund list `
            + 'moved between two requests of this read',
        }
      }
      seen.add(candidate)
      ids.push(candidate)
    }
    // THE ONLY PROOF OF AN ENDING. Checked first, so an order with no refunds at all still costs one
    // request. A non-empty page — however short — falls through and asks for the next one.
    if (data.length === 0) {
      // The walk ended cleanly, which says nothing about whether every row was served on the way.
      if (statedTotal !== null && ids.length < statedTotal) {
        return {
          error: `WooCommerce says that order has ${statedTotal} refunds but served only ${ids.length} of them, `
            + 'so this check cannot say which refunds it holds',
        }
      }
      return { evidence: { wcOrderId, refundIds: ids, fetchedAt: new Date() }, statedTotal }
    }
  }
  // The list never ended. It is not known to be complete and must not be used to prove a refund
  // absent. Counted from what was actually read rather than from pages × requested size — under a
  // capped store those differ, and quoting the size we asked for would put a number in front of the
  // operator that never existed.
  return {
    error: `this check read ${ids.length} refunds over ${WC_REFUND_MAX_PAGES} pages of that order without `
      + 'reaching the end of the list, which is more than this check will read',
  }
}

/**
 * The read a DISMISSAL is made on: the same walk, run TWICE, with both answers required to agree.
 *
 * WHY A SECOND READ AND NOT A BETTER FIRST ONE. There is no better first one. Every property of a
 * positional page has now been used — an empty page to end the walk, no length rule at all, and the
 * store's own count against what it served — and a refund deleted behind the cursor defeats all of
 * them at once, because the id it removes was already banked and pays for the row it hides. The
 * arithmetic of a single walk simply cannot see it.
 *
 * WHAT THE SECOND READ ADDS. The row that goes missing goes missing BECAUSE some other row was
 * deleted, and that deleted row is sitting in the first read's list. The store cannot serve it
 * again, so the second read comes back without it and the two lists differ — refusing exactly the
 * case that no single walk can detect. It also catches the ordinary version of the same hazard: an
 * order being refunded WHILE an operator is deciding whether to write a refund off.
 *
 * WHAT IT COSTS. Twice the requests on the dismissal path — four for the ordinary order with a page
 * or less of refunds, where it was two. Paid because a refusal is retryable and a dismissal is not.
 *
 * WHAT IT IS NOT. It is not a snapshot and does not claim to be one. Two agreeing reads say the
 * collection was not changing across them, which is the strongest statement available to a client of
 * a collection it can only address by position.
 */
async function readConfirmedWcOrderRefundIds(
  wcOrderId: number,
): Promise<{ evidence: WcOrderRefundEvidence } | WcRefundReadFailure> {
  const first = await readWcOrderRefundIds(wcOrderId)
  if ('error' in first) return first
  const second = await readWcOrderRefundIds(wcOrderId)
  if ('error' in second) return second
  const disagreement = describeRefundReadDisagreement(
    { refundIds: first.evidence.refundIds, statedTotal: first.statedTotal },
    { refundIds: second.evidence.refundIds, statedTotal: second.statedTotal },
  )
  if (disagreement) return { moved: true, error: disagreement }
  // The SECOND read's evidence: same ids by construction, and the later `fetchedAt` is the honest
  // one to record — it is the moment the answer was last confirmed, not first guessed.
  return { evidence: second.evidence }
}

/** A read failure as the refusal an operator sees: a store that could not answer, or one that moved. */
function refuseOnRefundReadFailure(wcOrderId: number, failure: WcRefundReadFailure): RefundParkRecoveryRefusal {
  return failure.moved
    ? refuseUnstableRefundList(wcOrderId, failure.error)
    : refuseOnLookupFailure(wcOrderId, failure.error)
}

export async function recoverRefundSyncPark(
  id: string,
  input: RecoverRefundSyncParkInput,
): Promise<RecoverRefundSyncParkResult> {
  try {
    // Same guard as retryRefundSyncPark: `sync` is not held by READONLY or SUPPLIER, and a recovery
    // that moves a refund between orders is at least as ledger-affecting as a retry, so it takes the
    // FRESH variant too. A 'use server' export is a public HTTP endpoint; this is the only thing
    // between an authenticated session and a write that reassigns refund evidence.
    const session = await requireFreshPermission('sync')

    const assertion = normalizeRefundParkRecoveryAssertion(input)
    if (!assertion) {
      return {
        success: false,
        code: 'unrecognised_outcome',
        error: 'That recovery was not supplied correctly, so nothing was changed. Reload the exception '
          + 'inbox and recover from what it shows.',
      }
    }
    if (typeof input.observedOrderId !== 'string' || !input.observedOrderId) {
      return {
        success: false,
        code: 'unrecognised_outcome',
        error: 'The order this recovery was made about was not supplied, so nothing was changed. Reload '
          + 'the exception inbox and recover from what it shows.',
      }
    }

    const row = await db.shoppingSyncLog.findFirst({
      where: { id, ...REFUND_PARK_WHERE },
      select: { id: true, status: true, entityId: true, externalId: true },
    })
    const recoverability = describeRefundParkRecoverability(row ?? { status: 'SYNCED', entityId: null, externalId: null })
    if (!row || !recoverability.recoverable) {
      return {
        success: false,
        code: 'park_not_actionable',
        error: row
          ? recoverability.notRecoverableReason ?? 'This park cannot be recovered.'
          : 'That refund park no longer exists or is already resolved, so nothing was changed. Reload the '
            + 'exception inbox.',
      }
    }
    // Non-null by describeRefundParkRecoverability, which refuses a park with no order or no refund id.
    const parkedOrderId = row.entityId as string
    const externalRefundId = Number(row.externalId)
    if (!Number.isSafeInteger(externalRefundId) || externalRefundId <= 0) {
      return {
        success: false,
        code: 'park_not_actionable',
        error: `This park records "${row.externalId}" as its WooCommerce refund id, which is not a refund `
          + 'id WooCommerce can be asked about. Nothing was changed.',
      }
    }
    // The fence's first half, checked before WooCommerce is troubled: the operator judged a park
    // sitting on a particular order, and a park that has since moved is a different question.
    if (parkedOrderId !== input.observedOrderId) {
      return {
        success: false,
        code: 'park_moved',
        error: 'This park is no longer on the order it was shown against, so the recovery you asked for '
          + 'was not made. Reload the exception inbox and look again.',
      }
    }

    const park: RefundParkView = { id: row.id, status: row.status, entityId: parkedOrderId, externalId: row.externalId as string }

    // The refund as IMS currently records it, wherever it landed. Read again INSIDE the transaction
    // under the per-refund lock — this copy only lets a refusal be reported before WooCommerce is
    // asked and before any lock is taken.
    // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
    const landedBefore = await db.salesOrderRefund.findFirst({
      where: { externalRefundId },
      select: { orderId: true },
    })

    let refusal: RefundParkRecoveryRefusal | null = null
    let evidence: WcOrderRefundEvidence
    let targetOrderId: string | null = null

    if (assertion.outcome === 'REASSIGN') {
      // ONE walk, and the asymmetry is deliberate. A reassign is authorised by PRESENCE — WooCommerce
      // lists this refund on the order the operator named — and an incomplete list cannot manufacture
      // presence, only withhold it. The worst a short read does here is refuse a reassign that should
      // have been allowed, which the operator retries. A DISMISS is authorised by ABSENCE, where a
      // short list IS the wrong answer, so that path pays for a confirmed read and this one does not.
      const lookup = await readWcOrderRefundIds(assertion.wcOrderId)
      if ('error' in lookup) {
        const refused = refuseOnRefundReadFailure(assertion.wcOrderId, lookup)
        return { success: false, error: refused.message, code: refused.code }
      }
      evidence = lookup.evidence
      const targetLink = await db.shoppingOrderLink.findFirst({
        where: { connector: 'woocommerce', externalOrderId: String(assertion.wcOrderId) },
        select: { orderId: true },
      })
      targetOrderId = targetLink?.orderId ?? null
      refusal = refuseReassign({
        park,
        externalRefundId,
        targetEvidence: evidence,
        targetOrderId,
        landedOnOrderId: landedBefore?.orderId ?? null,
      })
    } else {
      const parkedLink = await db.shoppingOrderLink.findFirst({
        where: { orderId: parkedOrderId, connector: 'woocommerce' },
        select: { externalOrderId: true },
      })
      const parkedWcOrderId = parkedLink ? Number(parkedLink.externalOrderId) : NaN
      let parkedEvidence: WcOrderRefundEvidence | null = null
      if (parkedLink && Number.isSafeInteger(parkedWcOrderId) && parkedWcOrderId > 0) {
        // TWICE, and both answers must agree. This list is about to be read as EVIDENCE OF ABSENCE and
        // a dismissal writes a refund off, so it is the one place where "the collection may have moved
        // under the pager" is not an acceptable residual risk.
        const lookup = await readConfirmedWcOrderRefundIds(parkedWcOrderId)
        if ('error' in lookup) {
          const refused = refuseOnRefundReadFailure(parkedWcOrderId, lookup)
          return { success: false, error: refused.message, code: refused.code }
        }
        parkedEvidence = lookup.evidence
      }
      refusal = refuseDismiss({
        park,
        externalRefundId,
        parkedEvidence,
        landedOnOrderId: landedBefore?.orderId ?? null,
      })
      // refuseDismiss returns parked_order_not_linked when there is no evidence, so past it the
      // evidence is present.
      evidence = parkedEvidence as WcOrderRefundEvidence
    }
    if (refusal) return { success: false, error: refusal.message, code: refusal.code }

    const now = new Date()
    const note = refundParkRecoveryNote(assertion, evidence, externalRefundId)

    const applied = await db.$transaction(async (tx) => {
      // o3d-ee9's key, and its ordering: the per-refund advisory lock FIRST, then any order row lock,
      // matching createSalesOrderRefund and upsertRefundPark so none of the three can deadlock. Held
      // to commit, so a refund create for this id either happens entirely before this recovery (and
      // is seen by the re-read below) or entirely after it (and sees the recovered park).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${externalRefundId}`}))`

      // Re-read under the lock. Between the WooCommerce fetch above and this transaction the refund
      // may have landed — on this park's order (the park is then a leftover, not a foreign one) or on
      // another. Both are refusals with their own remedy, not something to write through.
      // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
      const landed = await tx.salesOrderRefund.findFirst({ where: { externalRefundId }, select: { orderId: true } })
      const lateRefusal = assertion.outcome === 'REASSIGN'
        ? refuseReassign({ park, externalRefundId, targetEvidence: evidence, targetOrderId, landedOnOrderId: landed?.orderId ?? null })
        : refuseDismiss({ park, externalRefundId, parkedEvidence: evidence, landedOnOrderId: landed?.orderId ?? null })
      if (lateRefusal) return { ok: false as const, refusal: lateRefusal }

      if (assertion.outcome === 'REASSIGN') {
        // The same FOR UPDATE re-verify upsertRefundPark does before writing a park, and for the same
        // reason: deleteSalesOrder takes this lock, so without it the target order could be deleted
        // between the link lookup and this write, leaving an orphaned park on a gone order that
        // retryRefundSyncPark could never resolve.
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "sales_orders" WHERE id = ${targetOrderId as string} FOR UPDATE`
        if (rows.length === 0) {
          return {
            ok: false as const,
            refusal: {
              code: 'target_order_missing' as const,
              message: 'The order you named was deleted while this recovery was being made, so nothing was '
                + 'changed — a park must never be written onto an order that no longer exists.',
            },
          }
        }
      }

      // The fence's second half, and the only write. Conditioned on the park still being on the order
      // the operator judged AND still actionable, so a concurrent resolve, retry or re-park is not
      // overwritten by a conclusion formed about the row as it was.
      // A money figure shown for the order the park leaves is not one for the order it goes to.
      let moved = {}
      if (assertion.outcome === 'REASSIGN') {
        const row = await tx.shoppingSyncLog.findFirst({ where: { ...activeRefundParkWhere(), id: park.id }, select: { payload: true } })
        const payload = withoutRefundMoneyCheck(row?.payload)
        if (payload !== row?.payload) moved = { payload: payload as never }
      }
      const updated = await tx.shoppingSyncLog.updateMany({
        where: {
          // o3d-272i: the shared park predicate, which is also the one REFUND_PARK_WHERE listed this
          // row by, so the re-verify asks for exactly what the read asked for. Hand-written, it left
          // out `recordKind` — and the sequence that column exists for is precisely a park being
          // rewritten as a held sales invoice between the inbox read and this write, which this
          // condition would then have failed to notice.
          ...activeRefundParkWhere(),
          id: park.id,
          externalId: park.externalId,
          entityId: park.entityId,
        },
        data: assertion.outcome === 'REASSIGN'
          ? { ...buildRefundParkReassignData(targetOrderId as string, note, now), ...moved }
          : buildRefundParkDismissData(note, now),
      })
      if (updated.count !== 1) {
        return {
          ok: false as const,
          refusal: {
            code: 'park_moved' as const,
            message: 'This park changed while the recovery was being made — it was resolved, retried or '
              + 'moved by something else — so nothing was changed. Reload the exception inbox and look again.',
          },
        }
      }

      // THE WITNESS, IN THE SAME TRANSACTION AS THE THING IT WITNESSES (o3d-xnwu r14, Codex HIGH).
      //
      // This entry is not a notification. It is the evidence check 7 of the 20260822120000
      // migration's verify.sql joins to, and check 7 exists because THIS ROW CAN AFTERWARDS BE MADE
      // TO LOOK INNOCENT: the predecessor's held-invoice writer overwrites the payload, externalId,
      // message and status of a recovered park wholesale, and every check that reads the row alone
      // then returns zero over a destroyed accounting payload.
      //
      // It used to be written with `logActivity` AFTER this transaction committed — and logActivity
      // SWALLOWS ITS OWN FAILURES, so an ordinary transient write error, not merely a crash, left
      // the recovery committed with nothing to join to and the check silently blind on that row.
      // `logActivityInTransaction` does not catch: a witness that cannot be written takes the
      // recovery down with it, the operator is told, and they retry. That is the right way round
      // for a mutation that moves refund evidence between orders and whose only later audit is this
      // entry. (Its other half — retention — is in lib/activity-log-cleanup.ts, which now exempts
      // this action: a check whose evidence a cleanup cron deletes at 60 days is not a check.)
      await logActivityInTransaction(tx, {
        entityType: 'SYNC',
        entityId: parkedOrderId,
        tag: 'sync',
        action: WC_REFUND_PARK_RECOVERED_ACTION,
        // WARNING, not INFO: a human correcting an order association on a refund whose money has
        // already left the business, on evidence the system could not act on by itself.
        level: 'WARNING',
        description: assertion.outcome === 'REASSIGN'
          ? `Reassigned parked WooCommerce refund ${externalRefundId} from order ${parkedOrderId} to order `
            + `${targetOrderId} after WooCommerce confirmed it on WC order ${evidence.wcOrderId}`
          : `Dismissed the parked WooCommerce refund ${externalRefundId} on order ${parkedOrderId} after `
            + `WooCommerce order ${evidence.wcOrderId} did not list it`,
        metadata: {
          shoppingSyncLogId: park.id,
          externalRefundId,
          outcome: assertion.outcome,
          parkedOrderId,
          targetOrderId,
          // What was asked, and what came back — so the recovery can be re-judged later against the
          // evidence it was actually made on rather than against WooCommerce as it is by then.
          wcOrderId: evidence.wcOrderId,
          wcRefundIds: [...evidence.refundIds],
          wcFetchedAt: evidence.fetchedAt.toISOString(),
          // How many complete walks the evidence had to survive. A dismissal is made on two that agreed;
          // a reassign on one, because presence cannot be produced by a short list. Recorded so the
          // recovery can be re-judged later on the standard of proof it was actually held to.
          wcEvidenceReads: assertion.outcome === 'DISMISS' ? 2 : 1,
          priorStatus: park.status,
          userId: session.user.id,
        },
        // Required by logActivityInTransaction, and deliberately so: the session lookup logActivity
        // falls back on is a React cache() read, which has no place inside a database transaction.
        userId: session.user.id,
      })

      return { ok: true as const }
    })

    if (!applied.ok) return { success: false, error: applied.refusal.message, code: applied.refusal.code }

    revalidatePath('/sync/exceptions')
    return { success: true, outcome: assertion.outcome, targetOrderId }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Replay a dispatch reconciliation the sweep gave up on: clear the marker and
 * the streak so the next sweep retries the order. Use after fixing the
 * underlying cause — typically the order's IMS stock position (dead-letter), or
 * the WMS record itself (o3d-bjc.9 quarantine).
 */
export async function replayStuckDispatch(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const updated = await db.wmsOrderPushLink.updateMany({
      where: {
        orderId,
        OR: [{ dispatchDeadLetteredAt: { not: null } }, { dispatchUnresolvedAt: { not: null } }],
      },
      // BOTH streaks: a link can hold an unresolved quarantine and a dead-letter
      // at once, and replaying one while the other still excludes it from the
      // candidate set would report success and change nothing.
      data: {
        dispatchDeadLetteredAt: null,
        dispatchFailureCount: 0,
        dispatchLastError: null,
        dispatchUnresolvedAt: null,
        dispatchUnresolvedCount: 0,
        dispatchUnresolvedError: null,
        dispatchScopeMismatchCount: 0,
        dispatchScopeMismatchNextAt: null,
      },
    })
    if (updated.count === 0) {
      return { success: false, error: 'The dispatch is no longer held back (already replayed).' }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      tag: 'sync',
      action: 'wms_dispatch_replay',
      description: 'Re-queued a dead-lettered dispatch reconciliation via the exception inbox',
      metadata: { orderId, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-rbyg round 2, Codex finding 3: THE REMEDY FOR GOODS THAT HAVE ALREADY GONE.
 *
 * Round 1 flagged this against itself: a withdrawn order the warehouse has ALREADY despatched is
 * refused by the dispatch fence and parked — goods gone, IMS showing it unshipped, stock still on
 * the shelf in the sub-ledger — "until an operator acts". The inbox then offered exactly one
 * action, Replay, which re-runs the same screen, hits the same standing withdrawal and re-parks the
 * link. A refusal whose only offered remedy cannot work is a refusal with no remedy.
 *
 * This is that remedy. It is deliberately NOT a bypass flag on the fence:
 *
 *   - THE WMS MUST SAY THE GOODS WENT. The operator's claim is verified against the warehouse
 *     before anything irreversible happens, exactly as the sweep verifies it. If the WMS does not
 *     report the order despatched, this refuses and the link stays parked.
 *   - THE HOLD IS RELEASED, NOT IGNORED. Recording a despatch against a live withdrawal hold is a
 *     decision about the customer's request — the goods have left, so it is a RETURN now, not a
 *     withheld shipment — so it goes through `releaseWithdrawalHold`, with its generation guard and
 *     its audit row, rather than around it. A hold raised again after the page was rendered fails
 *     that guard and this action stops.
 *   - THE TOMBSTONE IS NOT TOUCHED. It is retired only by the quiescence protocol, never by an
 *     ad-hoc decision. It does not need to be: once the order is SHIPPED it is outside
 *     `dispatchCandidateWhere` altogether, so a standing tombstone fences nothing that can still
 *     happen.
 *   - THE FULFILMENT IS THE SWEEP'S OWN. `reconcileOneOrder` does the work — split parts, merge
 *     repointing, tracking, the despatch email — so this action cannot drift from what a normal
 *     dispatch does, and it takes the sweep's lock so it cannot run beside one.
 *
 * An APPROVED withdrawal is refused here on purpose: that order is CANCELLED, IMS will not record a
 * shipment against a cancelled order (nor should it), and the parcel in flight is a return. That
 * case gets `dismissWithdrawnDispatch` instead.
 */
export async function recordWithdrawnDespatch(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    // THE REASON, NOT JUST THE ABSENCE (round 12, Codex MEDIUM). `null` covered both "none enabled"
    // and "more than one enabled", and this printed the "none" sentence for both — telling an
    // operator no connector is enabled while two switches are on, and pointing the remedy at the
    // wrong action. The none wording is unchanged; ambiguity gets the reason that names the rows.
    const resolution = await resolveEnabledWmsConnectorSelection()
    if (resolution.kind !== 'one') {
      return {
        success: false,
        error: wmsResolutionSkipReason(
          resolution,
          'No WMS connector is enabled, so there is no warehouse to confirm the despatch against.',
        ),
      }
    }
    const connectorId = resolution.id

    const outcome = await withDispatchSweepLockOrSkip(connectorId, async (): Promise<MutationResult> => {
      // Everything below is re-read UNDER the lock: the page may have been open for a while, and
      // the sweep itself may have resolved, replayed or re-parked this link since it rendered.
      const link = await db.wmsOrderPushLink.findUnique({
        where: { orderId },
        select: {
          id: true,
          connector: true,
          state: true,
          externalOrderId: true,
          externalOrderNumber: true,
          dispatchDeadLetteredAt: true,
          // o3d-rbyg r4: the hold GENERATION as it stands under the sweep lock, carried to
          // `releaseWithdrawalHold` so the release is guarded on the request this action decided
          // about rather than on whatever the release re-reads for itself moments later.
          order: {
            select: {
              status: true, orderNumber: true, withdrawalHoldAt: true, withdrawalApprovedAt: true,
              withdrawalHoldGeneration: true,
            },
          },
        },
      })
      if (!link || link.connector !== connectorId) {
        return { success: false, error: 'This order has no link on the enabled WMS connector.' }
      }
      if (!link.dispatchDeadLetteredAt) {
        return { success: false, error: 'This dispatch is no longer held back — the sweep has it again (already resolved).' }
      }
      if (link.state !== 'SYNCED' && link.state !== 'MERGED') {
        return { success: false, error: `This link is ${link.state}, so it is not waiting on a dispatch. Resolve it from the order instead.` }
      }
      if (!link.externalOrderNumber) {
        return { success: false, error: 'This link has no WMS order number, so its despatch cannot be confirmed.' }
      }
      if (link.order.withdrawalApprovedAt || link.order.status === 'CANCELLED') {
        return {
          success: false,
          error: 'This order’s withdrawal was APPROVED and the order cancelled, so IMS cannot record a shipment '
            + 'against it. The parcel that left is a return: book the goods back in when they arrive (or write the '
            + 'stock off if they do not), then use Dismiss to clear this row.',
        }
      }

      // This action exists for ONE situation, and it checks that the situation is real rather than
      // trusting the button that was clicked: the page decides which control to show from the same
      // local evidence, but a server action that took the client's word for it would be a general
      // "dispatch this link anyway" — and that is not a decision anyone made here.
      const { screenLocalWithdrawalEvidence } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      const standing = await screenLocalWithdrawalEvidence([orderId])
      if (!standing.has(orderId)) {
        return {
          success: false,
          error: 'No withdrawal stands against this order any more, so there is nothing for this action to decide. '
            + 'Replay it instead — the sweep will dispatch it normally.',
        }
      }

      // Confirm with the warehouse BEFORE anything is released or applied. A split order's primary
      // row can read undespatched while its parts have shipped, so a split is passed through to the
      // per-part reconcile below, which is the only thing that can answer for it.
      const connector = getWmsConnector(connectorId)
      const deps = createPrismaDispatchDeps(connectorId, connector)
      const status = await deps.fetchOrderStatus(link.externalOrderNumber)
      if (!status) {
        return { success: false, error: `The WMS did not return order ${link.externalOrderNumber}, so its despatch cannot be confirmed. Nothing was changed.` }
      }

      // o3d-rbyg r4 (Codex r3 finding 2). THE ANSWER MUST BE ABOUT *THIS* LINK'S WMS ORDER.
      // `fetchOrderStatus` takes an order NUMBER, and a number is a lookup key rather than an
      // identity — renameable at the WMS, reusable, and answered under a combined number by a merge
      // survivor. Reading "despatched" off an unbound record and then dispatching on it consumes
      // stock and sends a despatch email for a parcel that may be someone else's. The binding rule
      // is the sweep's own (`bindWmsStatusToCandidate`), called rather than copied, and the same
      // claimant count the sweep uses decides whether a merge claim can be trusted at all.
      const claimants = await deps.countLinksByOrderNumber?.([link.externalOrderNumber])
      const mergeNumberUnique = claimants
        ? (claimants.get(link.externalOrderNumber) === undefined ? undefined : claimants.get(link.externalOrderNumber) === 1)
        : undefined
      const binding = bindWmsStatusToCandidate(
        status,
        { externalOrderNumber: link.externalOrderNumber, externalOrderId: link.externalOrderId },
        mergeNumberUnique,
        // This record came from a BY-NUMBER lookup a line above, so when the link carries no stable
        // id the number is the only binding left and it has to be the same number. The sweep does
        // not pass this: its rows are preloaded by stable id, where a RENAMED order legitimately
        // answers under a number the link has never heard of.
        { lookedUpByNumber: true },
      )
      if (!binding.bound) {
        return {
          success: false,
          error: `The WMS answered for ${link.externalOrderNumber} with a record that is not this link's order — ${binding.reason}. `
            + 'Nothing was changed. Check the order at the warehouse (it may have been renamed, merged, or its number reused) '
            + 'before recording a despatch against it.',
        }
      }

      if (!status.dispatched && !status.isSplit) {
        return {
          success: false,
          error: `The WMS reports ${link.externalOrderNumber} as "${status.status || 'unknown'}", not despatched — there is nothing to record. `
            + 'Cancel it at the WMS while the withdrawal stands; this row clears itself once the order is cancelled.',
        }
      }

      // The customer's request outlives the goods: released here as an explicit operator decision,
      // audited, and only because the warehouse has just said the parcel is gone.
      if (link.order.withdrawalHoldAt) {
        const released = await releaseWithdrawalHold(
          orderId,
          // o3d-rbyg r4 (Codex r3 finding 1): the generation READ UNDER THE SWEEP LOCK, before the
          // warehouse round trip. Round 3 was careful that the release goes THROUGH the generation
          // guard rather than around it — but the guard compared the value the release had just
          // fetched for itself against itself, which is satisfied by construction. A customer who
          // files a NEW withdrawal while the WMS call is in flight had their request cleared by a
          // decision taken before it existed.
          { generation: link.order.withdrawalHoldGeneration },
          'The warehouse had already despatched this order when the withdrawal was found. The hold is released so '
          + 'the despatch can be recorded; the request is handled as a return.',
        )
        if (!released.success) {
          return { success: false, error: released.error ?? 'The withdrawal hold could not be released, so nothing was recorded.' }
        }
      }

      const candidate = {
        linkId: link.id,
        orderId,
        externalOrderNumber: link.externalOrderNumber,
        externalOrderId: link.externalOrderId,
      }
      // The stable id and the claimant count go THROUGH, so the sweep's own identity guard applies
      // to the dispatch as well as to the confirmation above. Passing neither — which is what this
      // call did — disabled that guard on the one path a person had just authorised.
      const reconciled = await reconcileOneOrder(
        deps,
        candidate,
        status,
        link.externalOrderId ?? undefined,
        false,
        mergeNumberUnique,
      )
      if (reconciled.action !== 'dispatched') {
        // The hold, if there was one, has been released and is NOT silently re-applied: re-writing
        // a customer's withdrawal marker from a failed repair would fabricate a request state
        // nobody asked for, and the release is already on the order's timeline. The link stays
        // parked, so nothing fulfils behind this failure.
        return {
          success: false,
          error: `The despatch could not be recorded: ${reconciled.reason}. The link is still held back, and the `
            + 'withdrawal hold (if there was one) has been released and logged on the order.',
        }
      }

      // Only now is the park cleared — the order is SHIPPED, so the link has left the candidate set
      // anyway and this is bookkeeping that stops the row lingering in the inbox.
      await db.wmsOrderPushLink.updateMany({
        where: { id: link.id, dispatchDeadLetteredAt: { not: null } },
        data: { dispatchDeadLetteredAt: null, dispatchFailureCount: 0, dispatchLastError: null },
      })
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        tag: 'sync',
        action: 'wms_dispatch_withdrawn_despatch_recorded',
        level: 'WARNING',
        description: `Operator recorded the despatch of ${link.order.orderNumber ?? orderId} (WMS ${link.externalOrderNumber}) `
          + 'after a withdrawal was found against it: the warehouse confirmed the goods had already gone, so the shipment, '
          + 'the stock relief and the despatch notification were applied and the request becomes a return.',
        metadata: { orderId, connector: connectorId, externalOrderNumber: link.externalOrderNumber, userId: session.user.id },
        resolveUser: false,
      })
      revalidatePath('/sync/exceptions')
      revalidatePath(`/sales/${orderId}`)
      return { success: true }
    })
    if ('lockSkipped' in outcome) {
      return { success: false, error: 'A dispatch sweep is running right now — try again in a moment.' }
    }
    return outcome
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * An order the store REOPENED after it was first seen completed (a despatch made outside IMS) is parked on the Exceptions list and stays fenced from the warehouse and from allocation:
 * the store said the goods left, and a reopen (a payment dispute hold, an edit, a mis-click) is not proof they did not. This is the only way the fence comes off. Sync permission and a
 * fresh sign-in; audited with who confirmed.
 */
export async function confirmReopenedOrderFulfillableByIms(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const { releaseReopenedOrderFence } = await import('@/lib/connectors/woocommerce/sync/outside-ims-despatch')
    const result = await releaseReopenedOrderFence(orderId, session.user.id)
    if (!result.success) return { success: false, error: result.error }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-rbyg round 2: the other half of finding 3 — clear a withheld row whose order is TERMINAL.
 *
 * When the withdrawal was approved the order is CANCELLED, and a cancelled order is outside
 * `dispatchCandidateWhere` entirely: clearing the park cannot let anything fulfil, because there is
 * nothing left for the sweep to select. That is what makes this safe here and refused everywhere
 * else — on a live order, clearing the park just hands the link back to a screen that will re-park
 * it, which is the loop this whole finding is about.
 *
 * It resolves the INBOX ROW, not the goods. Whatever left the warehouse is a return, and the
 * activity row says so, so nobody later reads a cleared exception as evidence the stock came back.
 */
export async function dismissWithdrawnDispatch(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const link = await db.wmsOrderPushLink.findUnique({
      where: { orderId },
      select: {
        id: true,
        externalOrderNumber: true,
        dispatchDeadLetteredAt: true,
        dispatchUnresolvedAt: true,
        order: { select: { status: true, orderNumber: true } },
      },
    })
    if (!link) return { success: false, error: 'This order has no WMS link.' }
    if (!link.dispatchDeadLetteredAt && !link.dispatchUnresolvedAt) {
      return { success: false, error: 'This dispatch is no longer held back (already resolved).' }
    }
    if (link.order.status !== 'CANCELLED') {
      return {
        success: false,
        error: `Dismiss only applies to a CANCELLED order — this one is ${link.order.status}, so clearing the hold-back `
          + 'would simply hand it to the same screen and it would be held back again. Record the despatch if the goods '
          + 'have gone, or resolve the withdrawal on the order and replay.',
      }
    }

    const cleared = await db.wmsOrderPushLink.updateMany({
      where: {
        id: link.id,
        OR: [{ dispatchDeadLetteredAt: { not: null } }, { dispatchUnresolvedAt: { not: null } }],
      },
      data: {
        dispatchDeadLetteredAt: null,
        dispatchFailureCount: 0,
        dispatchLastError: null,
        dispatchUnresolvedAt: null,
        dispatchUnresolvedCount: 0,
        dispatchUnresolvedError: null,
        dispatchScopeMismatchCount: 0,
        dispatchScopeMismatchNextAt: null,
      },
    })
    if (cleared.count === 0) {
      return { success: false, error: 'This dispatch is no longer held back (already resolved).' }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      tag: 'sync',
      action: 'wms_dispatch_withdrawn_dismissed',
      level: 'WARNING',
      description: `Operator dismissed the withheld dispatch for cancelled order ${link.order.orderNumber ?? orderId} `
        + `(WMS ${link.externalOrderNumber ?? '—'}). The order stays CANCELLED and IMS records no shipment for it; `
        + 'anything the warehouse despatched is handled as a return, and this clears only the exception row.',
      metadata: { orderId, userId: session.user.id },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Dismiss (mark handled) the "WooCommerce cancelled or withdrew a hand-linked order" row: the operator has decided what to do about the order (cancel or hold it
 * here, or let it ship). Resolves ONLY the inbox row (kept, with who and when, so the same status is not raised again); compare-and-set on the row still being open. It also releases the order's warehouse hold. Nothing else clears it, because IMS never acts on a hand-linked order.
 */
export async function dismissWcHandLinkedStatusChange(rowId: string): Promise<MutationResult> {
  try {
    // Releasing a cancelled or withdrawn order to the warehouse is the same decision as releasing an ordinary withdrawal hold: it also needs sales.process.
    const session = await requireFreshPermission('sync')
    await requirePermission('sales.process')
    const row = await db.shoppingSyncLog.findFirst({ where: { ...wcHandLinkedStatusWhere(), id: rowId }, select: { id: true, entityId: true, externalId: true, payload: true } })
    if (!row) return { success: false, error: 'This row is already dismissed.' }
    // RESOLVED, not deleted: the row keeps its fingerprint so a redelivery with the same status does not raise it again, and records who handled it and when.
    const cleared = await db.shoppingSyncLog.updateMany({
      where: { ...wcHandLinkedStatusWhere(), id: row.id },
      data: { status: 'SYNCED', syncedAt: new Date(), payload: { ...((row.payload as Record<string, unknown> | null) ?? {}), handledBy: session.user.id, handledAt: new Date().toISOString() } },
    })
    if (cleared.count === 0) return { success: false, error: 'This row is already dismissed.' }
    if (row.entityId) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: row.entityId, tag: 'sync', action: 'wc_hand_linked_status_change_dismissed', level: 'INFO',
        description: `Operator marked the WooCommerce cancellation or withdrawal on hand-linked WooCommerce order ${row.externalId ?? '—'} as handled. This resolves only the exception row and releases the warehouse hold; IMS did not change the order.`,
        metadata: { orderId: row.entityId, externalOrderId: row.externalId, userId: session.user.id },
        resolveUser: false,
      })
    }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Acknowledge the "change not sent to the warehouse (merged order)" notice: the operator has applied the change in the warehouse by hand
 * (or decided it does not matter). Clears ONLY the inbox row; compare-and-set on the notice still being set.
 */
export async function acknowledgeWmsAmendNotice(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const link = await db.wmsOrderPushLink.findUnique({
      where: { orderId },
      select: { id: true, externalOrderNumber: true, order: { select: { orderNumber: true } } },
    })
    if (!link) return { success: false, error: 'This order has no WMS link.' }
    const cleared = await db.wmsOrderPushLink.updateMany({
      where: { id: link.id, amendNoticeAt: { not: null } },
      data: { amendNoticeAt: null },
    })
    if (cleared.count === 0) return { success: false, error: 'This notice is already cleared.' }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      tag: 'sync',
      action: 'wms_amend_notice_acknowledged',
      level: 'INFO',
      description: `Operator acknowledged that the change to order ${link.order.orderNumber ?? orderId} was not sent to the merged WMS order ${link.externalOrderNumber ?? '—'}. This clears only the exception row.`,
      metadata: { orderId, userId: session.user.id },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Re-create a WMS order the WMS no longer knows (MISSING_IN_WMS reconcile finding): compare-and-set
 * the SYNCED/MERGED link back to PENDING_CREATE so the next push sweep re-pushes it.
 *
 * o3d-2k5r r5 — THE FIFTH WRITER THAT RE-OPENS A CREATE, and the one that was reviewed as "already
 * correct" because it probes the warehouse. It was not, and it failed in BOTH directions.
 *
 *   IT PARKED THE ORDER IT CLAIMED TO HAVE RE-QUEUED. The reset left `lastAttemptAt` — the dispatch
 *   stamp — in place. `decideCreateClaim` reads a PENDING_CREATE link carrying a stamp older than
 *   the lease as PARK_AMBIGUOUS, so the very next sweep parked the "re-queued" order as
 *   AMBIGUOUS_CREATE. Meanwhile this action had already RESOLVED the discrepancy and reported
 *   success, so the finding left the inbox and the order left the create queue in the same click.
 *   On a connector whose create cannot be repeated safely, that park has no automatic exit.
 *
 *   AND WHERE THERE WAS NO STAMP IT BYPASSED THE TWO-KEY RULE. A link with a null `lastAttemptAt`
 *   (a legacy row, a restore) reads as CLAIM, so the sweep re-dispatched the create on the strength
 *   of the presence probe ALONE — the exact reasoning create-replay-policy.ts exists to refuse,
 *   and on a connector with no remote duplicate refusal, the exact way two warehouse orders get
 *   picked under one reference.
 *
 * So it now takes BOTH KEYS, from the same rule the sweep and the dead-letter replay take:
 *
 *   1. THE CONNECTOR'S OWN CREATE MUST REFUSE A DUPLICATE (`decideWmsMissingRepush`). A lookup that
 *      came back empty is not proof the order is gone — it is the same lookup whose answer is in
 *      doubt. Only the remote's contract covers the case where it is wrong.
 *   2. THE WAREHOUSE MUST SAY IT HOLDS NO SUCH ORDER, under every reference this order could be
 *      found by: the one a re-create would use, and the one IMS recorded.
 *
 * And the write is bound to ALL of it: the compare-and-set names every column the decision was read
 * from, the dispatch stamp is cleared (so the re-queue is a real one, not a park in waiting) — and
 * the stamp is cleared only on the path where both keys turned, because refusing before the write
 * is the only place that is decided. The finding resolution and the link reset are one transaction,
 * so the discrepancy is resolved only if the safe requeue commits.
 */
export async function repushMissingWmsOrder(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')

    // Codex r17: the durable row may be STALE (order restored/recreated in the
    // WMS since the sweep ran) — a reset would then make the push sweep create
    // a DUPLICATE. Revalidate absence live, and only for the active connector.
    const pluginState = await getIntegrationPluginState()
    // Round 10, Codex HIGH 1: an ambiguous enabled set refuses with its own reason rather than being
    // reported as "belongs to a connector that is no longer active" — the finding's connector may be
    // perfectly active, just not alone, and the remedy differs.
    const resolution = resolveEnabledWmsConnector(pluginState)
    if (resolution.kind === 'ambiguous') {
      return { success: false, error: wmsResolutionSkipReason(resolution) }
    }
    const activeConnectorId = resolution.kind === 'one' ? resolution.id : null
    const openFinding = await db.wmsOrderDiscrepancy.findFirst({
      where: { orderId, category: 'MISSING_IN_WMS', status: 'OPEN' },
      select: { connector: true },
    })
    if (!openFinding) {
      return { success: false, error: 'No open missing-in-WMS finding for this order (already resolved or re-verified).' }
    }
    if (!activeConnectorId || openFinding.connector !== activeConnectorId) {
      return { success: false, error: 'This finding belongs to a connector that is no longer active — the next reconcile run retires it.' }
    }
    // Read the link BEFORE any decision, and read every column the decision rests on — the write
    // below has to require all of them back.
    const link = await db.wmsOrderPushLink.findUnique({
      where: { orderId },
      select: {
        id: true,
        connector: true,
        state: true,
        attempts: true,
        dispatchedCallFloor: true,
        externalOrderId: true,
        externalOrderNumber: true,
        pushedAt: true,
        lastAttemptAt: true,
        // o3d-2k5r r6: the eligibility columns are deliberately NOT selected here any more. Reading
        // them invites a hand-written predicate over them, which is exactly what was wrong; the
        // decision is the shared where-clause's, evaluated by the database.
        order: { select: { id: true, orderNumber: true, externalOrderNumber: true } },
      },
    })
    if (!link) {
      return { success: false, error: 'There is no WMS push link for this order, so there is nothing to re-push. The push sweep creates one on its own once the order is eligible.' }
    }
    // The finding's connector is the active one; the LINK's connector is what the replay policy is
    // a property of, and a link can outlive the connector that wrote it. All three must agree
    // before a warehouse is asked anything.
    if (link.connector !== activeConnectorId) {
      return { success: false, error: `This order's push link belongs to ${link.connector}, which is not the active WMS connector — its warehouse cannot be asked whether the order exists. Resolve it by hand.` }
    }
    if (link.state !== 'SYNCED' && link.state !== 'MERGED') {
      return { success: false, error: `This order's push link is ${link.state}, not a settled push — there is no missing warehouse order to re-create. Check the order's push state.` }
    }
    const reference = wmsPushOrderReference(link.order)
    // THE FIRST TWO REFUSALS, from the rule the inbox renders the control with — see
    // push-recovery-affordance.ts. Asked before the probe because no answer the warehouse could
    // give would change either, so spending a lookup would be spending a connector call on a
    // decision already made.
    //
    // o3d-2k5r r6: `createEligible` is the SHARED create predicate's own verdict, from the
    // database, and it replaces a hand-written check of three of its six fences. The warehouse
    // binding and the withdrawal fences were the missing three, and an order that failed them was
    // reset, resolved, reported a success — and then never selected by the sweep again.
    const createEligible = (await wmsCreateEligibleOrderIds(activeConnectorId, [orderId])).has(orderId)
    const repush = decideWmsMissingRepush({ connector: link.connector, reference, createEligible })
    if (!repush.repushable) {
      return { success: false, error: repush.guidance }
    }
    // THE PRODUCER-SIDE HOLD, before the warehouse is asked anything. Re-pushing a missing order re-arms a create: with the hold
    // enforced and the decision SHADOW it is refused with the single-sourced sentence, the finding stays open and the link is not
    // reset. Nothing is queued for later.
    const reArmShadow = await wmsOrderCreateReArmShadow(link.connector, orderId)
    if (reArmShadow) return { success: false, error: reArmShadow.notice }
    const connector = getWmsConnector(activeConnectorId)
    if (!connector.probeOrderPresence) {
      return { success: false, error: 'The active WMS connector cannot verify order absence, so a safe re-push is not possible.' }
    }
    // THE SECOND KEY. Both references are asked, and both must come back MISSING: the one a
    // re-create would push under (the duplicate risk) and the one IMS recorded (the finding's own
    // subject). They are usually the same string, and when they are not, "absent under one of them"
    // is not absence.
    const references = [...new Set([reference, link.externalOrderNumber].filter((r): r is string => !!r))]
    for (const probeReference of references) {
      let presence: 'FOUND' | 'MISSING' | 'AMBIGUOUS'
      try {
        presence = await connector.probeOrderPresence(probeReference)
      } catch (error) {
        return {
          success: false,
          error: `The WMS could not be asked whether order ${probeReference} still exists (${
            error instanceof Error ? error.message : String(error)
          }), so nothing was re-pushed. Try again once the WMS is reachable.`,
        }
      }
      if (presence === 'FOUND') {
        // The WMS knows the order again — the finding is stale; resolve it instead.
        await db.wmsOrderDiscrepancy.updateMany({
          where: { orderId, category: 'MISSING_IN_WMS', status: 'OPEN', connector: activeConnectorId },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        })
        return { success: false, error: `The WMS knows order ${probeReference} again — the finding was stale and has been resolved. No re-push needed.` }
      }
      if (presence === 'AMBIGUOUS') {
        return { success: false, error: `The WMS returned an ambiguous match for ${probeReference} — re-pushing could create a duplicate. Resolve the ambiguity in the WMS first.` }
      }
    }

    // Codex: an OPEN finding is the AUTHORIZATION for this reset, and the two
    // writes are one transaction — if the link reset doesn't apply, the finding
    // stays OPEN (it must not vanish from the inbox with the order unfixed).
    const outcome = await db.$transaction(async (tx) => {
      const finding = await tx.wmsOrderDiscrepancy.updateMany({
        where: { orderId, category: 'MISSING_IN_WMS', status: 'OPEN', connector: activeConnectorId },
        data: { status: 'RESOLVED', resolvedAt: new Date() },
      })
      if (finding.count === 0) {
        return { ok: false as const, error: 'No open missing-in-WMS finding for this order (already resolved or re-verified).' }
      }
      // o3d-2k5r r6 — THE ELIGIBILITY IS RE-PROVED HERE, under the sales order's row lock, from
      // the same where-clause `createCandidates` selects on.
      //
      // The read above is a statement about the past: a warehouse binding can be deactivated, or
      // the order moved to an unbound warehouse, between the page the operator is looking at and
      // the click. Resolving the finding on a stale answer is precisely how an order becomes
      // invisible — MISSING_IN_WMS only scans settled links and NOT_PUSHED only scans actively
      // bound warehouses, so nothing raises it again. Refusing here rolls the resolution back with
      // it, so the finding stays in the inbox.
      if (!await isWmsCreateEligibleForUpdate(tx, activeConnectorId, orderId)) {
        throw new Error('REPUSH_ORDER_NOT_ELIGIBLE')
      }
      const updated = await tx.wmsOrderPushLink.updateMany({
        // o3d-2k5r r5 — THE CAS NAMES EVERY COLUMN THE DECISION WAS READ FROM, not just the
        // reference that was probed. `connector` decided the replay policy; `state` decided that
        // this is a settled push; `externalOrderId`/`externalOrderNumber` are what the probe was
        // about; `pushedAt`/`lastAttemptAt` are what the reset CLEARS, and clearing a column whose
        // value has changed since it was read is how a dispatch stamp written by a concurrent sweep
        // gets wiped. Anything that moved and this matches nothing — reported as stale rather than
        // silently winning.
        where: {
          id: link.id,
          connector: link.connector,
          state: link.state,
          attempts: link.attempts,
          dispatchedCallFloor: link.dispatchedCallFloor,
          externalOrderId: link.externalOrderId,
          externalOrderNumber: link.externalOrderNumber,
          pushedAt: link.pushedAt,
          lastAttemptAt: link.lastAttemptAt,
        },
        data: {
          state: 'PENDING_CREATE',
          externalOrderId: null,
          externalOrderNumber: null,
          // No warehouse order any more, so no record of what one was sent.
          sentLineSkus: Prisma.DbNull,
          attempts: 0,
          dispatchedCallFloor: 0, // cleared exactly where attempts is: the two keys have turned
          lastError: null,
          // THE DISPATCH STAMP, cleared — and reached only after both keys turned.
          //
          // `decideCreateClaim` reads a PENDING_CREATE link carrying a stamp as "a create left this
          // system and we may never have learned the outcome", and parks it. Leaving the stamp on
          // meant this action re-queued nothing: the next sweep parked the order AMBIGUOUS_CREATE
          // while the finding was already resolved and the operator had been told it worked.
          //
          // Clearing it is this action's positive statement that the evidence was obtained — which
          // is why it is safe here and would not have been on the probe alone. The claim rule grants
          // on a CLEARED stamp, so whoever clears one is asserting the two-key rule was satisfied.
          lastAttemptAt: null,
          // The push that produced the now-missing warehouse order. Left in place it would make
          // `wmsOrderMayExist` true for a link that carries no warehouse order at all, which is the
          // first gate of the revalidation and ambiguous-create passes — the re-queued link would be
          // permanently unre-queueable the moment it ever failed validation.
          pushedAt: null,
          dispatchFailureCount: 0,
          dispatchLastError: null,
          dispatchDeadLetteredAt: null,
          // The recency belonged to the MISSING order — the replacement must
          // rotate to the front of verification, not inherit it (Codex r9).
          reconcileCheckedAt: null,
        },
      })
      if (updated.count === 0) {
        // Rolls back the finding resolution.
        throw new Error('REPUSH_LINK_NOT_RESETTABLE')
      }
      return { ok: true as const }
    }).catch((error) => {
      if (error instanceof Error && error.message === 'REPUSH_LINK_NOT_RESETTABLE') {
        return { ok: false as const, error: 'This push link changed while you were looking at it — it is no longer the settled link that was inspected. Reload the inbox and check the order\'s current push state.' }
      }
      if (error instanceof Error && error.message === 'REPUSH_ORDER_NOT_ELIGIBLE') {
        return { ok: false as const, error: wmsCreateIneligibleRefusal(reference) }
      }
      throw error
    })
    if (!outcome.ok) {
      return { success: false, error: outcome.error }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      tag: 'sync',
      action: 'wms_order_repush',
      description: 'Re-queued a WMS-missing order for re-push via the exception inbox',
      metadata: { orderId, userId: session.user.id },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Clear the advisory order-total penny-mismatch flag once an operator has
 * reviewed the order (the push itself already went through; the flag only
 * records that IMS and WMS totals drifted by more than a penny).
 */
export async function clearPennyMismatchFlag(orderId: string): Promise<{ success: boolean; error?: string }> {
  const session = await requirePermission('sync')
  const updated = await db.wmsOrderPushLink.updateMany({
    where: { orderId, totalMismatchPence: { not: null } },
    data: { totalMismatchPence: null },
  })
  if (updated.count === 0) {
    return { success: false, error: 'The flag was already cleared.' }
  }
  await logActivity({
    entityType: 'SYNC',
    entityId: orderId,
    tag: 'sync',
    action: 'wms_push_total_mismatch_cleared',
    description: 'Cleared the WMS push order-total mismatch flag via the exception inbox',
    metadata: { orderId, userId: session.user.id },
  })
  revalidatePath('/sync/exceptions')
  return { success: true }
}

/**
 * o3d-zvec.14: clear the double-postage flag on an order the warehouse merged. THE OPERATOR'S CALL: IMS never refunds postage on its own, so
 * clearing only records that a person has looked (and refunded by hand if it was due). Sync permission AND a fresh sign-in, because it
 * retires the only record of a possible over-charge; audited with who cleared it and what it said.
 */
export async function clearDoublePostageFlag(orderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    const link = await db.wmsOrderPushLink.findUnique({
      where: { orderId },
      select: { doublePostageAt: true, doublePostageDetail: true, externalOrderNumber: true, connector: true },
    })
    if (!link || !link.doublePostageAt) return { success: false, error: 'The flag was already cleared.' }
    // ONE transaction: the compare-and-set clear (on the very flag the operator saw, so two operators clearing at once audit one clear)
    // and its audit row commit or roll back together. logActivityInTransaction does not catch, so an audit that cannot be written
    // takes the clear with it.
    const cleared = await db.$transaction(async (tx) => {
      const updated = await tx.wmsOrderPushLink.updateMany({
        where: { orderId, doublePostageAt: link.doublePostageAt },
        data: { doublePostageAt: null, doublePostageDetail: null },
      })
      if (updated.count === 0) return false
      // Belt and braces: the operator's judgement closes the check, so nothing can re-evaluate this merge and raise the flag again.
      await tx.wmsOrderPushLink.updateMany({ where: { orderId, doublePostageCheckedAt: null }, data: { doublePostageCheckedAt: new Date() } })
      await logActivityInTransaction(tx, {
        userId: session.user.id,
        entityType: 'SALES_ORDER',
        entityId: orderId,
        tag: 'sync',
        action: 'wms_double_postage_cleared',
        description: 'Cleared the possible double-postage flag on a merged order via the exception inbox',
        metadata: {
          orderId,
          userId: session.user.id,
          connector: link.connector,
          mergedInto: link.externalOrderNumber,
          flaggedAt: link.doublePostageAt?.toISOString(),
          detail: link.doublePostageDetail,
        },
      })
      return true
    })
    if (!cleared) return { success: false, error: 'The flag was already cleared.' }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Side-by-side check before linking: the WooCommerce order (number, currency, total, customer, from the refusal row) against the chosen sales order,
 * and what would make the link refuse. Read-only. Same permissions as the link.
 */
export async function previewHandMadeOrderLink(rowId: string, salesOrderId: string): Promise<WcHandLinkPreview> {
  try {
    await requireFreshPermission('sync')
    await requirePermission('sales.create')
    return await previewHandLinkToWcRefusal({ rowId, salesOrderId })
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Link the sales order an operator created BY HAND to a WooCommerce order the exact store-credit check refused. The order is handled OUTSIDE
 * import from then on (no WooCommerce delivery changes it). Needs the sync permission AND the sales-order write permission (`sales.create`, the one
 * editing an order takes), plus a fresh sign-in. Refused when the sales order already carries a storefront link or is not the same sale
 * (currency, total within 0.01, customer email).
 */
export async function linkHandMadeOrderToBlockedWcOrder(rowId: string, salesOrderId: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    await requirePermission('sales.create')
    const result = await linkHandMadeOrderToWcRefusal({ rowId, salesOrderId, userId: session.user.id })
    if (!result.success) return { success: false, error: result.error }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-bjc.12: isolate the orders in an indeterminate drift cohort.
 *
 * THE OPERATOR'S CALL, deliberately. The sweep refuses to take it: with no
 * healthy control to compare against, "these records are broken" and "this
 * connector is broken" are indistinguishable, and guessing wrong quarantines a
 * whole tenant for a fault one fix would have cleared. A human who has looked at
 * the WMS can tell, and this is how they say so.
 *
 * It applies the SAME quarantine the sweep would have: the links leave the
 * candidate set (so the delta watermark is released for everyone else) and each
 * one appears in this inbox as an ordinary replayable row.
 */
export async function isolateUnresolvedDriftCohort(connector: string, version: string, eligibleVersion: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    // The ACTIVE connector, not merely a registered one (o3d-bjc.12). A
    // connector that has since been switched off leaves its last incident
    // behind; acting on that would quarantine dormant links on evidence nothing
    // is refreshing.
    // AMBIGUITY IS NOT DISABLEMENT (round 12, Codex MEDIUM). With two WMS connectors enabled this
    // connector may well be one of them, and "its incident is no longer being updated by any sweep"
    // is then simply false — the sweep is refusing to run, for a reason the operator can fix.
    const resolution = await resolveEnabledWmsConnectorSelection()
    if (resolution.kind === 'ambiguous') {
      return { success: false, error: ambiguousWmsConnectorReason(resolution.ids) }
    }
    if (resolution.kind !== 'one' || connector !== resolution.id) {
      return { success: false, error: 'That WMS connector is not enabled — its incident is no longer being updated by any sweep.' }
    }
    // The SAME lock the sweep takes (o3d-bjc.12). Without it this reads cohort A
    // while a sweep commits cohort B, then deletes B's incident — isolating one
    // set of orders and silently retracting the offer for another.
    const outcome = await withDispatchSweepLockOrSkip(connector, async (): Promise<MutationResult> => {
      // Re-read UNDER the lock (o3d-0gzr). The check above happened before we
      // held anything, and connector enablement is not serialized by this lock,
      // so it can flip in between. Reading it again here shrinks the window to
      // the transaction, and the transaction closes the rest.
      const stillEnabled = await resolveEnabledWmsConnectorSelection()
      if (stillEnabled.kind === 'ambiguous') {
        return { success: false, error: ambiguousWmsConnectorReason(stillEnabled.ids) }
      }
      if (stillEnabled.kind !== 'one' || stillEnabled.id !== connector) {
        return { success: false, error: 'That WMS connector was switched off while this page was open — nothing was isolated.' }
      }
      const raw = await readRawDriftState(connector)
      const [incident] = await loadUnresolvedDriftIncidents([connector])
      if (!incident || !raw) {
        return { success: false, error: 'That connector is no longer reporting an unresolved cohort — nothing to isolate.' }
      }
      // The decision was taken against what the PAGE showed. A sweep can replace
      // the cohort between render and click, and isolating whatever happens to
      // be current would quarantine orders nobody reviewed.
      if (incident.version !== version) {
        return { success: false, error: 'These orders changed since the page loaded — reload and review the current set before isolating.' }
      }
      const isolatedAt = new Date()
      const reason = `Isolated by an operator: ${incident.linkCount} order(s) unreadable on ${connector} since `
        + `${incident.firstSeenAt ?? 'an earlier pass'}${incident.reason ? ` — ${incident.reason}` : ''}`

      // ONE transaction: quarantining the links and retracting the incident are
      // the same decision. Split across two commits, a failure between them
      // leaves orders quarantined while the action reports failure and the
      // stale offer stays on screen.
      let isolated: number
      try {
        isolated = await db.$transaction(async (tx) => {
          // Enablement is part of the WRITE (o3d-0gzr), and reading it is not
          // enough (r2): under READ COMMITTED a plain SELECT takes no lock, so a
          // disable can commit between this read and our own commit and nothing
          // ever conflicts. Lock the row FOR UPDATE — a concurrent disable then
          // blocks until this transaction ends, and sees the quarantine.
          const pluginKey = INTEGRATION_PLUGIN_SETTING_KEYS[connector as keyof typeof INTEGRATION_PLUGIN_SETTING_KEYS]
          const pluginRows = await tx.$queryRaw<{ value: string }[]>`
            SELECT value FROM settings WHERE key = ${pluginKey} FOR UPDATE
          `
          if (pluginRows[0]?.value !== 'true') {
            throw new DriftIsolationAborted('That WMS connector was switched off while this page was open — nothing was isolated.')
          }
          // The set the operator reviewed must still be the set we are about to
          // write (o3d-0gzr r2). `version` guards the STORED cohort; eligibility
          // is re-evaluated here and can have moved without the store changing,
          // which would quarantine an order nobody saw.
          const eligibleNow = await tx.wmsOrderPushLink.findMany({
            where: isolatableLinkWhere(incident),
            select: { id: true },
          })
          if (eligibleCohortDigest(eligibleNow.map((row) => row.id)) !== eligibleVersion) {
            throw new DriftIsolationAborted('These orders changed since the page loaded — reload and review the current set before isolating.')
          }
          // An empty eligible set is not "isolate nothing", it is "isolate
          // whatever the predicate matches by the time the write runs"
          // (o3d-0gzr r3). The action is directly invocable, so refuse it here
          // rather than relying on the UI not to offer it.
          if (eligibleNow.length === 0) {
            throw new DriftIsolationAborted('Those orders have already resolved, shipped or been isolated — nothing left to do.')
          }
          const reviewedIds = eligibleNow.map((row) => row.id)
          // Write the ids we MATERIALISED, not the predicate again (o3d-0gzr r3).
          // Re-running the predicate looks equivalent and is not: these are two
          // statements in a READ COMMITTED transaction, so they see different
          // snapshots, and a link that becomes eligible in between would be
          // quarantined without ever appearing in the digest or on the page.
          // Naming the ids removes the second evaluation entirely.
          const updated = await tx.wmsOrderPushLink.updateMany({
            where: { ...isolatableLinkWhere(incident), id: { in: reviewedIds } },
            data: { dispatchUnresolvedAt: isolatedAt, dispatchUnresolvedError: reason },
          })
          // ...and the set must not have SHRUNK under us either: fewer rows than
          // reviewed means something changed mid-write, which is a re-review,
          // not a partial success.
          if (updated.count !== reviewedIds.length) {
            throw new DriftIsolationAborted('These orders changed while the isolation was being applied — reload and review the current set.')
          }
          {
            // Compare-and-set: only retract the incident we actually acted on. A
            // sweep that wrote a NEWER one while we worked keeps its offer.
            const retracted = await tx.setting.deleteMany({ where: { key: unresolvedDriftStateKey(connector), value: raw } })
            // ...and the CAS has to be able to FAIL the whole thing (o3d-0gzr).
            // Ignoring this count is what made "one transaction" only half true:
            // a sweep that replaced the state between our read and this delete
            // matches zero rows, and the quarantine would still commit — orders
            // isolated against an offer that no longer existed, reported as
            // success, with the newer incident still on screen. Rolling back is
            // the only outcome consistent with the claim.
            if (retracted.count !== 1) {
              throw new DriftIsolationAborted('That incident was replaced while you were deciding — reload and review the current set.')
            }
          }
          return updated.count
        })
      } catch (error) {
        // A rolled-back isolation is a normal outcome here, not a crash: the
        // operator's offer went stale mid-write. Nothing was quarantined.
        if (error instanceof DriftIsolationAborted) return { success: false, error: error.message }
        throw error
      }

      if (isolated === 0) {
        return { success: false, error: 'Those orders have already resolved, shipped or been isolated — nothing left to do.' }
      }
      await logActivity({
        entityType: 'SYSTEM',
        tag: 'sync',
        action: 'wms_dispatch_drift_isolated',
        description: `Operator isolated ${isolated} unreadable ${connector} order(s) from the dispatch sweep`,
        metadata: { connector, requested: incident.linkCount, isolated, userId: session.user.id, reason },
        level: 'WARNING',
        resolveUser: false,
      })
      revalidatePath('/sync/exceptions')
      return { success: true }
    })
    if ('lockSkipped' in outcome) {
      return { success: false, error: 'A dispatch sweep is running right now — try again in a moment.' }
    }
    return outcome
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-bjc.12: drop the drift state so the next sweep re-evaluates from scratch.
 *
 * For the other half of the decision — "I fixed the connector". It clears the
 * incident and the escalation counter WITHOUT touching any link, so nothing is
 * isolated and the next pass either finds everything readable (and the cursor
 * moves) or raises the incident again with a fresh first-seen.
 */
export async function retryUnresolvedDriftCohort(connector: string, version: string): Promise<MutationResult> {
  try {
    const session = await requireFreshPermission('sync')
    // The ACTIVE connector, not merely a registered one (o3d-bjc.12). A
    // connector that has since been switched off leaves its last incident
    // behind; acting on that would quarantine dormant links on evidence nothing
    // is refreshing.
    // AMBIGUITY IS NOT DISABLEMENT (round 12, Codex MEDIUM). With two WMS connectors enabled this
    // connector may well be one of them, and "its incident is no longer being updated by any sweep"
    // is then simply false — the sweep is refusing to run, for a reason the operator can fix.
    const resolution = await resolveEnabledWmsConnectorSelection()
    if (resolution.kind === 'ambiguous') {
      return { success: false, error: ambiguousWmsConnectorReason(resolution.ids) }
    }
    if (resolution.kind !== 'one' || connector !== resolution.id) {
      return { success: false, error: 'That WMS connector is not enabled — its incident is no longer being updated by any sweep.' }
    }
    const outcome = await withDispatchSweepLockOrSkip(connector, async (): Promise<MutationResult> => {
      const raw = await readRawDriftState(connector)
      if (!raw) {
        return { success: false, error: 'That connector is no longer reporting an unresolved cohort.' }
      }
      const [current] = await loadUnresolvedDriftIncidents([connector])
      if (!current || current.version !== version) {
        return { success: false, error: 'The incident changed since the page loaded — reload and check the new one.' }
      }
      // Compare-and-set for the same reason as isolate: a sweep that raised a
      // NEWER incident while we worked must keep it, or the operator would be
      // told "cleared" about evidence they never saw.
      const deleted = await db.setting.deleteMany({
        where: { key: unresolvedDriftStateKey(connector), value: raw },
      })
      if (deleted.count === 0) {
        return { success: false, error: 'The incident changed while you were looking at it — reload and check the new one.' }
      }
      await logActivity({
        entityType: 'SYSTEM',
        tag: 'sync',
        action: 'wms_dispatch_drift_retry',
        description: `Operator cleared the ${connector} unresolved-drift incident for re-evaluation`,
        metadata: { connector, userId: session.user.id },
        level: 'INFO',
        resolveUser: false,
      })
      revalidatePath('/sync/exceptions')
      return { success: true }
    })
    if ('lockSkipped' in outcome) {
      return { success: false, error: 'A dispatch sweep is running right now — try again in a moment.' }
    }
    return outcome
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

// -------------------------------------------------------------------------------------------------
// o3d-hl8l r5 (Codex r4 finding 1) — WHAT AN OPERATOR CAN DO ABOUT A REFUSED CALLBACK.
//
// The maintenance fence refuses inbound booked-in callbacks with a 503 and writes no row, which is
// deliberate and unavoidable: it runs before signature verification, and rows written into the
// window are being replayed over. Round 4 made the ordinary window recover itself — the close is
// stamped and a five-minute cron drains the stamp by re-checking every open ASN. But the branch the
// fence exists FOR, a restore whose backend could not be confirmed gone, never closes that way: it
// holds the flag, never calls `disableMaintenanceMode`, and so never stamps anything. The remedy was
// an UPDATE typed at a database prompt by hand, which ends the window and schedules nothing.
// (Deliberately not naming the client binary: tests/accounting/plugin-selection-lock.test.ts scans
// for that name to find files that SHELL OUT to it, and this file does not — every statement here
// runs inside an app transaction. Classifying it there would assert a database-execution path that
// does not exist.)
//
// These two actions are that branch's remedy, and neither trusts the button that invoked it: each
// re-reads the settings rows `FOR UPDATE` and refuses, by name, when the precondition it depends on
// does not hold at the moment of the click.
// -------------------------------------------------------------------------------------------------

/** Human wording for each refusal, so the operator is told what to do rather than what failed. */
const MAINTENANCE_REFUSAL_MESSAGES: Record<string, string> = {
  [MAINTENANCE_RECOVERY_REFUSALS.notInMaintenance]:
    'Maintenance mode is already off — the window has been ended already (possibly by someone else). Nothing was changed.',
  [MAINTENANCE_RECOVERY_REFUSALS.noHoldRecorded]:
    'Maintenance mode is on but no held restore was recorded, which is what a restore that is still RUNNING looks like. '
    + 'Ending it now would let scheduled jobs and webhooks write into a live restore. Nothing was changed.',
  [MAINTENANCE_RECOVERY_REFUSALS.holdUnreadable]:
    'The recorded hold does not name a database backend, so there is nothing to verify before clearing the flag. '
    + 'Confirm by hand that the restore backend is gone, then clear `system_maintenance_mode` in `settings`.',
  [MAINTENANCE_RECOVERY_REFUSALS.backendStillRunning]:
    'The restore’s database backend is STILL ATTACHED — it may still be writing. Terminate it and try again. Nothing was changed.',
  [MAINTENANCE_RECOVERY_REFUSALS.backendIndeterminate]:
    'Could not determine whether the restore’s database backend is still attached, so the hold was left in place. Nothing was changed.',
  [MAINTENANCE_RECOVERY_REFUSALS.maintenanceModeOn]:
    'Maintenance mode is still on. A re-check run now is fenced at the same gate the callbacks were, so it would do nothing. '
    + 'End the maintenance window first.',
  [MAINTENANCE_RECOVERY_REFUSALS.noRecheckDue]:
    'No maintenance window is waiting to be re-checked — either none has closed since the last run, or the re-check has already drained.',
  [MAINTENANCE_RECOVERY_REFUSALS.holdSuperseded]:
    'The held restore recorded now is NOT the one this page showed you — another restore has been recorded since. '
    + 'Nothing was changed. Reload the exception inbox and read the new hold before ending it.',
  [MAINTENANCE_RECOVERY_REFUSALS.recheckMarkerMoved]:
    'The re-check ran, but the window it was recorded against changed while it was running, so the marker was left in '
    + 'place for the newer window. Nothing was lost — the next run re-checks it.',
}

/**
 * END A HELD MAINTENANCE WINDOW.
 *
 * Refuses unless, re-read under the lock: the flag is on, a hold really was recorded, the record
 * names a backend, and that backend is GONE from `pg_stat_activity` by `(pid, backend_start)` — the
 * same pair the restore endpoint identified it by, because a pid alone is reused and
 * `application_name` is a GUC the replayed SQL can change.
 *
 * When it does clear the flag it stamps `wms_booked_in_recheck_due_since` in the SAME transaction,
 * so this window finally gets the automatic re-check every normally-closed one has had since round
 * 4. That is the half a hand-written UPDATE always missed, and it is why this action exists at all
 * rather than a line of documentation telling someone which row to edit.
 */
export async function endHeldMaintenanceWindow(
  /**
   * o3d-hl8l r6: WHICH hold the operator was looking at. Not a convenience — without it the action
   * ends whatever hold happens to be recorded at the moment of the click, which after a second
   * restore is a different window with a different backend and a different reason.
   */
  shown: MaintenanceHoldIdentity,
): Promise<MutationResult & { recheckDueSince?: string }> {
  try {
    const session = await requireFreshPermission('sync')

    // Server actions take their arguments over the wire, so the shape is checked here rather than
    // assumed from the component that renders the button.
    const expected: MaintenanceHoldIdentity | null =
      shown
        && typeof shown.backendPid === 'number'
        && Number.isInteger(shown.backendPid)
        && shown.backendPid > 0
        && typeof shown.backendStart === 'string'
        && shown.backendStart.trim() !== ''
        && typeof shown.heldAt === 'string'
        ? { backendPid: shown.backendPid, backendStart: shown.backendStart, heldAt: shown.heldAt }
        : null
    if (!expected) {
      return {
        success: false,
        error: 'The hold this page was showing could not be identified, so nothing was changed. Reload the exception inbox and try again.',
      }
    }

    const result = await db.$transaction(async (tx) => endMaintenanceHold(tx, {
      isRestoreBackendAttached: async ({ pid, backendStart }) => {
        try {
          // Matched on the pair, and on `backend_start` as TEXT: the restore endpoint captured the
          // server's own rendering of it and never parsed it into a Date, precisely so this
          // comparison cannot be lost to a timezone or a rounded microsecond.
          const rows = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pid FROM pg_stat_activity WHERE pid = ${pid} AND backend_start::text = ${backendStart}`
          return rows.length > 0
        } catch (error) {
          console.error('[maintenance-recovery] could not read pg_stat_activity:', error)
          return null
        }
      },
    }, expected))

    if (!result.ended) {
      return {
        success: false,
        error: MAINTENANCE_REFUSAL_MESSAGES[result.reason]
          ?? `The maintenance hold was not ended (${result.reason}). Nothing was changed.`,
      }
    }

    await logActivity({
      entityType: 'SYSTEM',
      tag: 'system',
      action: 'maintenance_hold_ended',
      level: 'WARNING',
      description:
        `Ended the held maintenance window from the exception inbox — restore backend pid ${result.hold.backendPid} `
        + `(started ${result.hold.backendStart}) confirmed gone; a warehouse booked-in re-check is now due`,
      metadata: {
        userId: session.user.id,
        backendPid: result.hold.backendPid,
        backendStart: result.hold.backendStart,
        applicationName: result.hold.applicationName,
        heldAt: result.hold.heldAt,
        recheckDueSince: result.recheckDueSince,
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true, recheckDueSince: result.recheckDueSince }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * RUN THE POST-MAINTENANCE BOOKED-IN RE-CHECK NOW.
 *
 * The automatic drain lives on the warehouse webhook sweeper's five-minute cron. That cron is
 * `defaultEnabled: true`, but an installation that has disabled it — or whose scheduler is down,
 * which is not a rare state on the day a restore was needed — has no other way to run it, and "wait
 * five minutes and see" is not something an operator can verify.
 *
 * Refuses while maintenance mode is on (a re-check issued into the window is stopped at the same
 * gate the callbacks were) and when no window is actually pending. The marker is NOT cleared by the
 * claim: `runPostMaintenanceBookedInRecheck` clears it only once every open ASN has been attempted,
 * so claiming it here would drop the retry a truncated page depends on.
 */
export async function runPostMaintenanceRecheckNow(): Promise<MutationResult & {
  attempted?: number
  failed?: number
  drained?: boolean
}> {
  try {
    const session = await requireFreshPermission('sync')

    const claim = await db.$transaction((tx) => claimPostMaintenanceRecheck(tx))
    if (!claim.due) {
      return {
        success: false,
        error: MAINTENANCE_REFUSAL_MESSAGES[claim.reason] ?? `The re-check did not run (${claim.reason}).`,
      }
    }

    // Resolved behind the WMS boundary: null means no enabled connector performs a booked-in
    // re-check, in which case the marker is left alone because it is still owed.
    const result = await runPostMaintenanceRecheckForActiveConnector()
    if (!result) {
      return {
        success: false,
        error: 'No enabled warehouse connector performs a booked-in re-check, so nothing was run. '
          + 'The re-check is still recorded as due.',
      }
    }

    // o3d-hl8l r6: the claim above proved a re-check was owed at the instant of the click and
    // nothing about the minutes the pass takes. The pass re-reads the gate as it goes and names why
    // it stopped; reporting "done" over that would tell an operator the window was recovered when a
    // restore had just fenced it.
    if (result.refusal === 'maintenance_mode_on' || result.refusal === 'window_reopened') {
      return {
        success: false,
        error: `A maintenance window is in force, so the re-check ${result.attempted > 0 ? `stopped after ${result.attempted} ASN(s)` : 'did not start'}. `
          + 'It is still recorded as due and will run once the window ends. Nothing was lost.',
      }
    }

    await logActivity({
      entityType: 'SYNC',
      tag: 'sync',
      action: 'wms_post_maintenance_recheck_manual',
      level: result.failed > 0 ? 'WARNING' : 'INFO',
      description:
        `Ran the post-maintenance warehouse re-check by hand for the window that ended ${claim.windowEndedAt} — `
        + `${result.attempted} open ASN(s) attempted`
        + (result.failed > 0 ? `, ${result.failed} failed and will be retried` : '')
        + (result.drained ? '' : ' — more remain and the marker was kept'),
      metadata: {
        userId: session.user.id,
        connector: result.connector,
        windowEndedAt: claim.windowEndedAt,
        attempted: result.attempted,
        failed: result.failed,
        drained: result.drained,
      },
      resolveUser: false,
    })
    revalidatePath('/sync/exceptions')
    return { success: true, attempted: result.attempted, failed: result.failed, drained: result.drained }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/** The longest reason an acknowledgement keeps (the audit record, not an essay). */
const ACKNOWLEDGEMENT_REASON_MAX = 500

/**
 * o3d-pnc8p: CLOSE A REFUND-PARITY HOLD AS SETTLED OUTSIDE IMS. A parity hold (the fee repayment, a fee-gap or fold near miss, a tax-only shipping line, unconfirmed
 * store credit, a VAT-only refund) refuses "Record manually" because the credit note it would raise is wrong; the operator settles the credit note in Xero with the
 * accountant instead. Until now nothing in IMS could close such a park while the refund still exists in WooCommerce (Dismiss refuses it), so it stayed on Sync
 * exceptions for ever and blocked deleting and rebinding the order.
 *
 * This CREATES NOTHING: no refund, no credit note, no stock movement, nothing sent to Xero or WooCommerce. It resolves the park with a note naming who and why (and the
 * hold it closed), writes an activity entry, and from then on the refund sync treats that WooCommerce refund as handled for good. Returned stock, if any, is not
 * restocked: the operator adjusts it by hand. An OPEN FEE REPAYMENT on an earlier refund is a separate record and is NOT cleared by this
 * (`acknowledgeFeeRepaymentApplied`).
 *
 * Permissions as "Record manually": `sync`, and a fresh `sales.refund` (it closes a refund's only open record in IMS).
 */
export async function acknowledgeRefundParkSettledOutsideIms(parkId: string, reason: string, creditNoteNumber: string | null, options?: { noCreditNoteNeeded?: boolean }): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')
    const number = typeof creditNoteNumber === 'string' ? creditNoteNumber.trim() : ''
    // #1127 R2 MED-6: a VAT-only refund against an invoice Xero already holds ex-VAT needs NO credit note (159049); that is the one hold closed without naming one.
    const noCreditNote = options?.noCreditNoteNeeded === true
    if (number === '' && !noCreditNote) return { success: false, error: 'Name the Xero credit note the refund was settled with (its number, for example CN-11629).' }
    const why = typeof reason === 'string' ? reason.trim() : ''
    if (why === '') return { success: false, error: withLedgerCheck('A reason is required: say how the refund was settled outside IMS (for example "CN-11629 raised in Xero by the accountant"). It is the audit record.') }
    if (why.length > ACKNOWLEDGEMENT_REASON_MAX) return { success: false, error: `Keep the reason under ${ACKNOWLEDGEMENT_REASON_MAX} characters.` }
    const park = await db.shoppingSyncLog.findFirst({
      where: { id: parkId, ...REFUND_PARK_WHERE, status: 'QUARANTINED' },
      select: { id: true, entityId: true, externalId: true, errorMessage: true, payload: true },
    })
    if (!park?.entityId || !park.externalId) return { success: false, error: 'This refund is no longer held (already resolved, retried, or removed).' }
    // A cancelled order's held refund is the other hold this closes (IMS records it only against a posted invoice, and may have been credited by hand already).
    const parity = isRefundParityHold(park.errorMessage)
    const cancelled = (!parity || noCreditNote) && !park.errorMessage?.includes(CASE_PARK_MARK)
      && (await db.salesOrder.findUnique({ where: { id: park.entityId }, select: { status: true } }))?.status === 'CANCELLED'
    if (!parity && !cancelled) {
      return { success: false, error: withLedgerCheck('Only a refund held by the storefront refund parity checks can be acknowledged as settled outside IMS. Use Retry, Record manually or Wrong order for this row.') }
    }
    if (noCreditNote && !isVatOnlyRefundHold(park.errorMessage) && !(cancelled && (await cancelledOrderNeedsNoCreditNote(db, park.entityId)))) {
      return { success: false, error: `Only a VAT-only refund${cancelled ? ', or a cancelled order whose invoice was never posted,' : ''} can be closed without naming a credit note; for this hold, name the Xero credit note it was settled with.` }
    }
    // #1127 R1 L10 / R2 L4: the credit note named is verified, read only, to exist in Xero as a live sales credit note OF THIS ORDER OR REFUND (its number or reference
    // names the WooCommerce order id or this refund id) before the park is closed.
    let verified: { creditNoteId: string; status: string; currency: string | null; total: number | null } | null = null
    if (number !== '') {
      const found = await lookupSalesCreditNoteByNumber(number)
      if (!found.ok) return { success: false, error: `IMS could not check credit note ${number} in Xero (${found.error}), so nothing was changed.` }
      if (found.found.length === 0) return { success: false, error: `Xero holds no live sales credit note numbered ${number}, so nothing was changed. Check the number (a voided or deleted one does not count).` }
      const links = await db.shoppingOrderLink.findMany({ where: { orderId: park.entityId, connector: 'woocommerce' }, select: { externalOrderId: true } })
      const keys = { orderIds: links.map((link) => link.externalOrderId), refundIds: [park.externalId] }
      const mine = found.found.find((cn) => creditNoteBelongsTo({ creditNoteId: cn.creditNoteId, creditNoteNumber: number, reference: cn.reference }, keys))
      if (!mine) return { success: false, error: `Credit note ${number} in Xero names neither this order nor refund ${park.externalId} (by its number or reference), so nothing was changed. Check the number.` }
      verified = mine
    }
    const by = session.user.name?.trim() || session.user.email || session.user.id
    const note = settledOutsideImsNote({ by, reason: noCreditNote ? `no credit note needed: ${why}` : why, hold: park.errorMessage, creditNoteNumber: number || null })
    const closed = await db.$transaction(async (tx) => {
      // The order lock "Record manually" records under, so the two cannot both succeed.
      await lockSalesOrder(tx, park.entityId!)
      const order = await tx.salesOrder.findUnique({ where: { id: park.entityId! }, select: { status: true, refundStatus: true } })
      const externalRefundId = Number(park.externalId)
      // The column is a 32-bit integer: a parked id outside it names no recorded refund.
      const live = Number.isSafeInteger(externalRefundId) && externalRefundId > 0 && externalRefundId <= 2_147_483_647
        ? await tx.salesOrderRefund.findFirst({ where: { externalRefundId, deletedAt: null }, select: { id: true, creditNoteNumber: true } })
        : null
      // An unfinished record is not a recorded refund: closing it here is its way out.
      if (live && order && !(await findUnfinishedCancelledRefund(tx, live.id, order))) {
        return withLedgerCheck(`Refund ${park.externalId} has been recorded in IMS (credit note ${live.creditNoteNumber ?? 'pending'}), so it was not settled outside IMS and nothing was changed. Retry this row to close it.`)
      }
      const orderCancelled = order?.status === 'CANCELLED'
      if (orderCancelled && number !== '') {
        const refusal = await settledCreditNoteRefusal(tx, { orderId: park.entityId!, parkId: park.id, creditNoteNumber: number, creditNote: verified, parkedGross: readParkedRefundGross(park.payload), parityHold: parity })
        if (refusal) return refusal
      }
      // Compare-and-set on the hold still standing as it was read: a Retry or another acknowledgement in between wins, and this one changes nothing.
      const updated = await tx.shoppingSyncLog.updateMany({
        where: { id: park.id, status: 'QUARANTINED', errorMessage: park.errorMessage },
        data: { status: 'SYNCED', errorMessage: note, syncedAt: new Date(), ...(number !== '' ? { payload: parkPayloadWithSettlement(park.payload, { creditNoteNumber: number, creditNoteTotal: verified?.total ?? null, status: verified?.status ?? null, currency: verified?.currency ?? null, parityHold: parity }) } : {}) },
      })
      if (updated.count !== 1) return false
      // The "credit this invoice" task must not go on asking for what this credit note already covers.
      if (orderCancelled && number !== '') await settleCancelledInvoiceTask(tx, { orderId: park.entityId! })
      await logActivityInTransaction(tx, {
        entityType: 'SALES_ORDER',
        entityId: park.entityId!,
        tag: 'sync',
        action: 'refund_park_settled_outside_ims',
        level: 'WARNING',
        description: `WooCommerce refund ${park.externalId} acknowledged as settled outside IMS by ${by}: ${why}. Nothing was created in IMS or sent to Xero; the refund is no longer synced.`,
        metadata: { parkId: park.id, externalRefundId: park.externalId, by, userId: session.user.id, reason: why, hold: park.errorMessage, creditNoteNumber: number || null, creditNoteId: verified?.creditNoteId ?? null, noCreditNoteNeeded: noCreditNote },
        userId: session.user.id,
      })
      return true
    })
    if (typeof closed === 'string') return { success: false, error: closed }
    if (!closed) return { success: false, error: 'This row changed while you were looking at it (retried or already acknowledged). Reload the page.' }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * o3d-pnc8p (IOSS case 8, o3d-ioss-xero 0.2.6 "Repayment applied"): THE ONLY WAY AN OPEN FEE REPAYMENT IS CLEARED. The refund's credit note credits a landed-cost fee
 * EAS left out of the refund amount; the fee money went back separately and the operator has applied that repayment to the credit note in Xero. Records who, when
 * and what they said; changes nothing else (no Xero call, the fee-gap figures stay as recorded).
 */
export async function acknowledgeFeeRepaymentApplied(refundId: string, note: string, creditNoteNumber?: string | null): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')
    // #1127 R1 L10: a credit note named in the acknowledgement is verified, read only, to exist in Xero.
    const number = typeof creditNoteNumber === 'string' ? creditNoteNumber.trim() : ''
    if (number !== '') {
      const found = await lookupSalesCreditNoteByNumber(number)
      if (!found.ok) return { success: false, error: `IMS could not check credit note ${number} in Xero (${found.error}), so nothing was changed.` }
      if (found.found.length === 0) return { success: false, error: `Xero holds no live sales credit note numbered ${number}, so nothing was changed.` }
      // #1127 R2 L4: and it must be this refund's or its order's.
      const owner = await db.salesOrderRefund.findUnique({ where: { id: refundId }, select: { externalRefundId: true, creditNoteNumber: true, order: { select: { shoppingLinks: { where: { connector: 'woocommerce' }, select: { externalOrderId: true } } } } } })
      const keys = { orderIds: (owner?.order.shoppingLinks ?? []).map((link) => link.externalOrderId), refundIds: owner?.externalRefundId != null ? [String(owner.externalRefundId)] : [] }
      const ims = owner?.creditNoteNumber?.trim().toLowerCase() === number.toLowerCase()
      if (!ims && !found.found.some((cn) => creditNoteBelongsTo({ creditNoteId: cn.creditNoteId, creditNoteNumber: number, reference: cn.reference }, keys))) {
        return { success: false, error: `Credit note ${number} in Xero names neither this refund nor its order, so nothing was changed.` }
      }
    }
    const why = typeof note === 'string' ? note.trim() : ''
    if (why === '') return { success: false, error: 'Say what was applied (for example "3.00 repayment applied to CN-00042 in Xero"). It is the audit record.' }
    if (why.length > ACKNOWLEDGEMENT_REASON_MAX) return { success: false, error: `Keep the note under ${ACKNOWLEDGEMENT_REASON_MAX} characters.` }
    const by = session.user.name?.trim() || session.user.email || session.user.id
    const done = await db.$transaction(async (tx) => {
      const refund = await tx.salesOrderRefund.findFirst({ where: { id: refundId, ...OPEN_FEE_REPAYMENT_WHERE }, select: { id: true, orderId: true, externalRefundId: true, creditNoteNumber: true, easFeeGapForeign: true } })
      if (!refund) return null
      const updated = await tx.salesOrderRefund.updateMany({
        where: { id: refund.id, feeRepaymentAppliedAt: null },
        data: { feeRepaymentAppliedAt: new Date(), feeRepaymentAppliedBy: session.user.id, feeRepaymentAppliedNote: `${by}: ${why}${number ? ` (credit note ${number})` : ''}` },
      })
      if (updated.count !== 1) return null
      await logActivityInTransaction(tx, {
        entityType: 'SALES_ORDER',
        entityId: refund.orderId,
        tag: 'accounting',
        action: 'refund_fee_repayment_applied',
        level: 'INFO',
        description: `Fee repayment applied, acknowledged by ${by}: ${why} (refund ${refund.externalRefundId ?? refund.id}, credit note ${refund.creditNoteNumber ?? '(no number)'}, fee ${toDecimal(refund.easFeeGapForeign ?? 0).toFixed(2)}).`,
        metadata: { refundId: refund.id, externalRefundId: refund.externalRefundId, creditNoteNumber: refund.creditNoteNumber, by, userId: session.user.id, note: why },
        userId: session.user.id,
      })
      return refund
    })
    if (!done) return { success: false, error: 'This fee repayment is no longer open (already acknowledged, or the refund was deleted). Reload the page.' }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * #1127 R1 M6: "NOT A DUPLICATE". The credit-note duplicate check held a refund on a credit note Xero holds that IMS did not raise (it names this refund, or names
 * only the order and credits exactly this total). An operator who has established with the accountant that it is NOT this refund's credit note records that here:
 * the duplicate test then skips that one credit note for this refund (its payments still count as the order's cash out), and the row is retried as usual. Nothing
 * is sent anywhere. Audited (who, why, which credit note) on the refund and in the activity log. Permissions as the other refund acknowledgements.
 */
export async function acknowledgeCreditNoteNotDuplicate(refundId: string, creditNoteId: string, reason: string): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')
    const why = typeof reason === 'string' ? reason.trim() : ''
    if (why === '') return { success: false, error: 'Say why this credit note is not this refund\'s (for example "CN-11001 is refund 158690\'s, raised by Xeroom"). It is the audit record.' }
    if (why.length > ACKNOWLEDGEMENT_REASON_MAX) return { success: false, error: `Keep the reason under ${ACKNOWLEDGEMENT_REASON_MAX} characters.` }
    const by = session.user.name?.trim() || session.user.email || session.user.id
    const done = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "sales_order_refunds" WHERE id = ${refundId} FOR UPDATE`
      const refund = await tx.salesOrderRefund.findFirst({ where: { id: refundId, deletedAt: null }, select: { id: true, orderId: true, externalRefundId: true, creditNoteDuplicateHold: true, creditNoteNotDuplicate: true } })
      if (!refund) return null
      const hold = Array.isArray(refund.creditNoteDuplicateHold) ? refund.creditNoteDuplicateHold as Array<{ creditNoteId?: unknown; creditNoteNumber?: unknown }> : []
      const candidate = hold.find((cn) => typeof cn?.creditNoteId === 'string' && cn.creditNoteId.toLowerCase() === creditNoteId.trim().toLowerCase())
      if (!candidate) return null
      const number = typeof candidate.creditNoteNumber === 'string' ? candidate.creditNoteNumber : null
      const acks = [...readNotDuplicateAcks(refund.creditNoteNotDuplicate), { creditNoteId: candidate.creditNoteId as string, creditNoteNumber: number, by, reason: why, at: new Date().toISOString() }]
      const rest = hold.filter((cn) => cn !== candidate)
      await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { creditNoteNotDuplicate: acks, creditNoteDuplicateHold: rest.length > 0 ? rest as Prisma.InputJsonValue : Prisma.DbNull } })
      await logActivityInTransaction(tx, {
        entityType: 'SALES_ORDER',
        entityId: refund.orderId,
        tag: 'accounting',
        action: 'credit_note_not_duplicate_acknowledged',
        level: 'WARNING',
        description: `Credit note ${number ?? candidate.creditNoteId} acknowledged by ${by} as NOT a duplicate of refund ${refund.externalRefundId ?? refund.id}'s credit note: ${why}. Nothing was sent; the refund's credit note or settlement is retried as usual.`,
        metadata: { refundId: refund.id, creditNoteId: candidate.creditNoteId, creditNoteNumber: number, by, userId: session.user.id, reason: why },
        userId: session.user.id,
      })
      return refund
    })
    if (!done) return { success: false, error: 'This credit note is no longer held for that refund (already acknowledged, or the refund was deleted). Reload the page.' }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * #1127 R2 MED-5: "IT IS THIS REFUND'S". The operator has established with the accountant that a credit note Xero holds (not raised by IMS) IS this refund's
 * credit note. Recorded through the one settlement action (`settleAccountingSyncRow`, fresh `sync` permission, attempt-fenced, audited):
 *   a hold on the CREATE (a CREDIT_NOTE row): the row is settled as POSTED with that credit note's id, so IMS creates no second one;
 *   a hold on the SETTLEMENT (a CREDIT_NOTE_ALLOCATION row): the row is settled as NOT POSTED, so IMS neither allocates nor pays out its own credit note on top;
 *   which credit note stands is then the accountant's to put right in Xero.
 * The hold on that credit note is then cleared.
 */
export async function confirmCreditNoteIsThisRefunds(refundId: string, creditNoteId: string, reason: string): Promise<MutationResult> {
  try {
    await requirePermission('sync')
    const session = await requireFreshPermission('sales.refund')
    const why = typeof reason === 'string' ? reason.trim() : ''
    if (why === '') return { success: false, error: 'Say how this was established (for example "CN-11573 was raised by hand for refund 162752"). It is the audit record.' }
    if (why.length > ACKNOWLEDGEMENT_REASON_MAX) return { success: false, error: `Keep the reason under ${ACKNOWLEDGEMENT_REASON_MAX} characters.` }
    const by = session.user.name?.trim() || session.user.email || session.user.id
    const refund = await db.salesOrderRefund.findFirst({ where: { id: refundId, deletedAt: null }, select: { id: true, orderId: true, externalRefundId: true, accountingCreditNoteId: true, creditNoteDuplicateHold: true } })
    const hold = Array.isArray(refund?.creditNoteDuplicateHold) ? refund!.creditNoteDuplicateHold as Array<Record<string, unknown>> : []
    const candidate = hold.find((cn) => typeof cn?.creditNoteId === 'string' && cn.creditNoteId.toLowerCase() === creditNoteId.trim().toLowerCase())
    if (!refund || !candidate || typeof candidate.rowId !== 'string') return { success: false, error: 'This credit note is no longer held for that refund. Reload the page.' }
    // A refund still waiting for its payment owes no credit note yet, so none can be adopted as its own.
    const paymentHold = await refundPaymentHold(db, refundId)
    if (paymentHold) return { success: false, error: paymentHold.message }
    const candidateId = candidate.creditNoteId as string
    const row = await db.accountingSyncLog.findUnique({ where: { id: candidate.rowId }, select: { id: true, connector: true, type: true, status: true, attemptRevision: true } })
    if (!row) return { success: false, error: 'The sync row this hold named no longer exists. Reload the page.' }
    // #1127 follow-up L3: the held credit note's status is read from Xero NOW (read only), not taken from the hold written when the row was held: a credit note voided since
    // credits nothing, so settling the refund on it would leave the customer uncredited. Unknown is a refusal.
    const standing = await readSalesCreditNoteStatus(candidateId)
    const label = (candidate.creditNoteNumber as string | null | undefined) ?? candidateId
    if (!standing.ok) return { success: false, error: `Nothing was recorded: IMS could not read credit note ${label} in Xero to confirm it still stands (${standing.error}). Try again shortly.` }
    // Only a live sales credit note credits a refund: authorised or paid. Draft, submitted, voided and deleted ones do not; a supplier credit never does.
    if (standing.type !== XERO_SALES_CREDIT_NOTE_TYPE) return { success: false, error: `Nothing was recorded: ${label} is not a sales credit note in Xero (${standing.type ?? 'no type stated'}), so it does not credit this refund.` }
    if (standing.status !== 'AUTHORISED' && standing.status !== 'PAID') return { success: false, error: `Nothing was recorded: credit note ${standing.number ?? candidateId} is ${standing.status} in Xero, so it does not credit this refund yet or any more. Reload the page; the row is retried as usual.` }
    // What the operator was shown must still be what Xero holds: the same total, and still this order's or this refund's by number or reference.
    const heldTotal = typeof candidate.total === 'number' ? candidate.total : null
    if (heldTotal !== null && (standing.total === null || Math.round(standing.total * 100) !== Math.round(heldTotal * 100))) {
      return { success: false, error: `Nothing was recorded: credit note ${standing.number ?? candidateId} now totals ${standing.total ?? 'an unreadable amount'} in Xero, not the ${heldTotal} you were shown. Reload the page and decide again.` }
    }
    const links = await db.shoppingOrderLink.findMany({ where: { orderId: refund.orderId, connector: 'woocommerce' }, select: { externalOrderId: true } })
    const siblings = await db.salesOrderRefund.findMany({ where: { orderId: refund.orderId }, select: { externalRefundId: true } })
    const keys = { orderIds: links.map((link) => link.externalOrderId), refundIds: siblings.map((r) => r.externalRefundId).filter((id): id is number => id !== null).map(String) }
    if (!creditNoteBelongsTo({ creditNoteId: candidateId, creditNoteNumber: standing.number ?? '', reference: standing.reference }, keys)) {
      return { success: false, error: `Nothing was recorded: credit note ${standing.number ?? candidateId} in Xero names neither this order nor any of its refunds any more. Reload the page.` }
    }
    // MED-1: another refund that already holds this credit note id would break the one-refund-per-credit-note rule; refused BEFORE the row is settled.
    if (row.type === 'CREDIT_NOTE') {
      const clash = await db.salesOrderRefund.findFirst({ where: { accountingCreditNoteId: candidateId, id: { not: refundId } }, select: { id: true } })
      if (clash) return { success: false, error: `Nothing was recorded: credit note ${standing.number ?? candidateId} is already recorded as another refund's credit note in IMS, so it cannot also be this refund's.` }
    }
    const settled = row.type === 'CREDIT_NOTE'
      ? await settleAccountingSyncRow(row.id, { outcome: 'POSTED', externalTransactionId: candidateId, observedStatus: row.status, observedAttemptRevision: row.attemptRevision })
      : await settleAccountingSyncRow(row.id, { outcome: 'NOT_POSTED', reason: `Credit note ${candidateId} in Xero is this refund's credit note (${why}); IMS does not settle its own as well.`, observedStatus: row.status, observedAttemptRevision: row.attemptRevision })
    if (!settled.success) return { success: false, error: settled.error ?? 'The sync row could not be settled.' }
    // #1127 follow-up L2/L3: one transaction under the refund's row lock, the hold re-read FRESH (never the pre-settlement copy), the operator's why and what they saw
    // recorded on BOTH paths, and the refund given the credit note it was settled with so nothing raises another.
    const raced = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "sales_order_refunds" WHERE id = ${refundId} FOR UPDATE`
      const fresh = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { accountingCreditNoteId: true, creditNoteDuplicateHold: true } })
      const current = Array.isArray(fresh?.creditNoteDuplicateHold) ? fresh!.creditNoteDuplicateHold as Array<Record<string, unknown>> : []
      const rest = current.filter((cn) => !(typeof cn?.creditNoteId === 'string' && cn.creditNoteId.toLowerCase() === candidateId.toLowerCase()))
      const holder = row.type === 'CREDIT_NOTE' && fresh !== null && fresh.accountingCreditNoteId === null
        ? await tx.salesOrderRefund.findFirst({ where: { accountingCreditNoteId: candidateId, id: { not: refundId } }, select: { id: true } })
        : null
      // A holder that appeared since the check above (a race) is recorded, never allowed to roll the audit back.
      const adopt = row.type === 'CREDIT_NOTE' && fresh !== null && fresh.accountingCreditNoteId === null && holder === null
      await tx.salesOrderRefund.update({
        where: { id: refundId },
        data: {
          creditNoteDuplicateHold: rest.length > 0 ? rest as Prisma.InputJsonValue : Prisma.DbNull,
          ...(adopt ? { accountingCreditNoteId: candidateId, accountingCreditNoteConnector: row.connector } : {}),
        },
      })
      await logActivityInTransaction(tx, {
        entityType: 'SALES_ORDER',
        entityId: refund.orderId,
        tag: 'accounting',
        action: 'credit_note_confirmed_this_refunds',
        level: 'WARNING',
        description: `Credit note ${standing.number ?? candidateId} (${standing.status} in Xero) confirmed by ${by} as refund ${refund.externalRefundId ?? refund.id}'s own: ${why}. ${row.type === 'CREDIT_NOTE' ? 'IMS raises no credit note of its own for it.' : 'IMS neither allocates nor pays out its own credit note on top.'}`,
        metadata: {
          refundId, creditNoteId: candidateId, creditNoteNumber: standing.number, by, userId: session.user.id, reason: why,
          syncLogId: row.id, syncType: row.type, rowStatusRead: row.status, attemptRevisionRead: row.attemptRevision,
          // what the operator was shown when they decided: the held entry as listed, and Xero's status read when they confirmed
          seen: { status: candidate.status ?? null, total: candidate.total ?? null, date: candidate.date ?? null }, xeroStatusNow: standing.status,
          adoptedAsRefundCreditNote: adopt, adoptRefusedAnotherRefundHolds: holder !== null,
        },
        userId: session.user.id,
      })
      return holder !== null
    })
    if (raced) {
      revalidatePath('/sync/exceptions')
      return { success: false, error: `The sync row was settled with credit note ${standing.number ?? candidateId}, but another refund of this order took that credit note in IMS at the same moment, so this refund did NOT take it. The decision is recorded in the activity log. Open this refund's credit note on Sync exceptions and queue it again (or settle it by hand) once the accountant has decided which refund the credit note belongs to.` }
    }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
