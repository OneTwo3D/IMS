import type { Prisma } from '@/app/generated/prisma/client'
import { linkedFreightOrderIds, receiveCompletedFreightForGoodsOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import { db } from '@/lib/db'
import { reconcileLandedFloorCogsForWmsTx, reportLandedFloorCogsResults, type LandedFloorCogsResult } from '@/lib/domain/purchasing/landed-floor-cogs'
import {
  WMS_INBOUND_EVENT_PROCESSING_STATUS,
  type WmsInboundEventProcessingStatus,
} from '@/lib/domain/wms/inbound-event-status'
import { logActivity } from '@/lib/activity-log'
import { mintsoftAsnCreateShadowNotice } from '@/lib/connectors/mintsoft/producer-seam'
import { recordWmsMutationEvent } from '@/lib/domain/wms/mutation-audit'
import type { WmsAsnRef } from '@/lib/connectors/wms/types'
import { recreateTransferCostLayersFromSnapshotSlice } from '@/lib/domain/inventory/transfer-cost-layer-recreation'
import {
  buildBookedInDryRun,
  bookedInDeltaIsActionable,
  bookedInLineIsComplete,
  isTransferUsableForWmsReceipt,
  reconcileBookedInQuantities,
  resolveManualReceiptPool,
  resolveRemoteBookedInQuantity,
  sliceTransferSnapshotForReceipt,
  type BookedInDryRun,
  type BookedInDryRunWarningCode,
  WMS_RECEIPT_QTY_EPSILON,
} from '@/lib/domain/wms/asn-reconciliation'
import { loadManualReceiptPools, requireManualReceiptPool } from '@/lib/domain/wms/manual-receipt-pool'
import { enqueueStockSync } from '@/lib/shopping'
import { shouldEmitWarning } from '@/lib/domain/wms/warning-throttle'
import { isWmsLoginRefusal } from '@/lib/domain/wms/no-login-scope'
import { classifyStockEnqueueFailure } from '@/lib/domain/integrations/stock-enqueue-failure'
import {
  isStockMovementIdempotencyConflict,
  wmsPurchaseReceiptMovementKey,
  wmsTransferInMovementKey,
  wmsTransferOverReceiptInMovementKey,
  wmsTransferOverReceiptOutMovementKey,
} from '@/lib/domain/inventory/stock-movement-idempotency'
import {
  buildStockMovementValueFields,
  buildStockMovementValueFieldsFromConsumed,
  buildStockMovementValueFieldsFromTotal,
} from '@/lib/domain/inventory/stock-movement-value'
import { consumeFifoLayersStrict } from '@/lib/cost-layers'
import { lockStockLevels } from '@/lib/domain/sales/allocation-service'
import {
  reviewedTransferOverReceiptExcessQty,
  transferExcessDriftReason,
  transferExcessInTransitReason,
  transferExcessSourceShortfall,
  transferLineInTransitAfterBooking,
  transferOverReceiptExcessQty,
  transferOverReceiptRefusalMessage,
  transferOverReceiptStaleReviewReason,
} from '@/lib/domain/wms/transfer-over-receipt'
import { addMoney, multiplyMoney, toDecimal } from '@/lib/domain/math/decimal'
import { validatePurchaseOrderStatusTransition } from '@/lib/domain/workflows/action-guards'
import {
  derivePurchaseOrderReceiptStatus, purchaseOrderOrderedGoodsIn,
  isPurchaseOrderUsableForWmsReceipt,
  loadPurchaseOrderLineLandedQty,
  requirePoLineLandedQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import {
  getAccountingSettingsFor,
  getActiveAccountingConnectorId,
  queueAccountingSyncTxWithOutcome,
  readStockReceiptAccountsTx,
  type StockReceiptAccounts,
} from '@/lib/accounting'
import {
  postingIsOwed,
  reportPostingNotQueued,
  type EnqueueOutcomeLike,
} from '@/lib/domain/accounting/enqueue-outcome'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import {
  computeLandedCostForPendingLines,
  CONTRIBUTING_LANDED_COST_LINK_WHERE,
} from '@/lib/domain/purchasing/landed-cost-service'
import {
  NO_PREPAYMENT_CHECKS, isTransientPurchaseFxRefusal, markPurchaseFxLockUsed, preparePurchaseReceiptFx, purchaseFxLayerColumns,
  reportPurchaseFxFallback, resolveReceiptFxValuation, type ReceiptFxValuation,
} from '@/lib/domain/purchasing/purchase-receipt-fx'
import { isPurchaseEventFxEnabled } from '@/lib/domain/purchasing/purchase-event-fx-settings'
import { headerDiscountFactorForPo, unabsorbedBaseForQty } from '@/lib/domain/purchasing/landed-cost-allocation'
import { logFlooredLandedCredit } from '@/lib/domain/purchasing/landed-cost-floor-activity'
import type { FlooredLandedCreditEntry } from '@/lib/domain/purchasing/landed-cost-floor-text'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { receiptJournalAmount } from '@/lib/domain/accounting/receipt-journal-amount'
import { recordGrirReceipt } from '@/lib/domain/accounting/grir-subledger-movement'
import { purchaseFxOrderHasHistory, reconcilePurchaseBillFx, reportPurchaseFxVarianceNotQueued, type PurchaseBillFxReconcileResult } from '@/lib/domain/purchasing/purchase-bill-fx'
import { withSavepoint } from '@/lib/db/savepoint'
import {
  isTransferLineFullyLanded,
  loadTransferLineLandedQty,
  requireLandedQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import {
  assertParentIsLocked,
  assertParentsWereLocked,
  lockPurchaseOrders,
  lockStockTransfers,
  lockWmsAsnLineMaps,
  lockWmsAsnMaps,
} from '@/lib/domain/wms/transfer-asn-lock-order'
import { businessDateYmd } from '@/lib/business-date'

// Booked-in reconciliation mutates stock levels, FIFO layers, PO lines, and sync state in one unit.
// The longer timeout avoids false rollback on large ASNs while preserving a bounded lock window.
const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }
const PENDING_ASN_FINALIZATION_REASON_PREFIX = 'PENDING_ASN_FINALIZATION:'
const MAX_PENDING_ATTEMPTS = 12
const MAX_FAILED_ATTEMPTS = 8
const PENDING_RETRY_BASE_MS = 60 * 1000
const FAILED_RETRY_BASE_MS = 5 * 60 * 1000
const MAX_PENDING_RETRY_MS = 30 * 60 * 1000
const MAX_FAILED_RETRY_MS = 60 * 60 * 1000

// The lifecycle values live in their own connector-agnostic module (see there for why); re-exported
// here because this file's own callers have always imported them from it.
export {
  WMS_INBOUND_EVENT_PROCESSING_STATUS,
  type WmsInboundEventProcessingStatus,
} from '@/lib/domain/wms/inbound-event-status'

// Approval-blocking warnings are structural mismatches that admin acknowledgement alone cannot
// resolve; the underlying IMS/Mintsoft data must be corrected. `received_over_expected` is a
// variance signal, so approval treats the over-count as accepted for processing.
const APPROVAL_BLOCKED_WARNING_CODES = new Set<BookedInDryRunWarningCode>([
  'remote_regression',
  'missing_local_line',
  'unsupported_source_type',
  'cost_layer_snapshot_missing',
  // o3d-papk: approval cannot make a cancelled or closed purchase order receivable.
  'parent_not_receivable',
  // o3d-btiw. An operator acknowledging a warning cannot supply a quantity the warehouse never
  // served, so these two must not be approvable: approval would resume with the unknown quantity
  // still unknown. The remedy is to make the WMS serve the quantity (or to correct the mapping) and
  // re-check the ASN, which is what the review message says.
  'remote_quantity_unreadable',
  'missing_remote_line',
])


type WebhookRetryKind = 'pending' | 'failed'

type WebhookRetryUpdate = {
  processingStatus: WmsInboundEventProcessingStatus
  processingAttempts: number
  nextRetryAt: Date | null
  deadLetteredAt: Date | null
  lastError: string
}

export type ProcessMintsoftBookedInResult =
  | {
    status: 'processed'
    eventId: string
    externalAsnId: string
    productIds: string[]
    /** The storefront stock enqueue after the receipt failed ('failed') or was refused by the outbound-write hold ('held'): the store keeps advertising the old quantity. */
    stockEnqueue?: 'failed' | 'held'
  }
  | {
    status: 'duplicate'
    eventId: string
    externalAsnId: string | null
  }
  | {
    status: 'pending'
    eventId: string
    externalAsnId: string | null
    reason: string
  }
  | {
    status: 'requires_review'
    eventId: string
    externalAsnId: string
    dryRun: BookedInDryRun
    /** Why an APPROVED transfer over-receipt was refused (SKU, excess, source warehouse, what it has); absent for an ordinary review. */
    refusalReasons?: string[]
  }
  | {
    status: 'failed'
    eventId: string
    externalAsnId: string | null
    error: string
    /** The unattended read declined to log in (stored key expired): not a processing fault, and not counted toward dead-lettering. */
    loginRefused?: true
    /**
     * MED-4: the purchase FX valuation could not be completed for a reason that says nothing about the event (Xero unreadable or out of request budget,
     * no fx_rates rate yet, a mapping blank): it waits and is retried, and is not counted toward dead-lettering. Real ambiguity (several prepayments, a
     * foreign currency, another supplier's) is NOT this: it fails and counts.
     */
    transientFxRefusal?: true
  }

export type ProcessMintsoftBookedInEventOptions = {
  fetchRemoteAsn: (externalAsnId: string) => Promise<WmsAsnRef | null>
  approveReview?: boolean
  /**
   * The `generatedAt` of the review the approver was shown (`reviewDetails.generatedAt`). A transfer over-receipt approval moves stock
   * out of ANOTHER warehouse, so it must name the exact review it approves: a refreshed review (a recheck re-drives an event in
   * review and overwrites `reviewDetails`) is refused back to review rather than approved blind.
   */
  reviewedGeneratedAt?: string
}

function formatReceiptReference(externalAsnId: string, poReference: string): string {
  const normalizedAsnId = externalAsnId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 32) || 'ASN'
  return `MS-${normalizedAsnId}-${poReference}`.slice(0, 100)
}

/** The event's state as this run found it, before it did any work. */
type SeenEventState = { processingStatus: string; processingAttempts: number }

/**
 * Every retry-state write goes through here, and only lands on an event that is still as this run found it: not processed, with
 * the same status and attempt count. Nothing claims an event, so the sweeper, a re-check and an approval can work one at once; a
 * write that was keyed on the id alone could mark a processed event as failed, undo a review or a dead-letter, or put a
 * discarded event back on the schedule. A LOST RACE WRITES NOTHING: whoever moved the row has recorded its own outcome, and
 * every state it can have left is terminal, waits for an operator, or is picked up again. So two runs that fail side by side
 * spend one attempt, not two.
 */
async function writeEventRetryState(
  eventId: string,
  seen: SeenEventState,
  data: Partial<WebhookRetryUpdate>,
): Promise<void> {
  const written = await db.wmsInboundReceiptEvent.updateMany({
    where: { id: eventId, processedAt: null, processingStatus: seen.processingStatus, processingAttempts: seen.processingAttempts },
    data,
  })
  if (written.count === 0) console.warn(`[mintsoft-booked-in] event ${eventId}: retry state not written, another run moved the event on`)
}

async function markEventFailed(eventId: string, seen: SeenEventState, error: string): Promise<void> {
  await scheduleWebhookRetry(eventId, seen, 'failed', error)
}

/** How long an event waits after a no-login refusal before the sweeper tries again. */
export const LOGIN_REFUSED_RETRY_DELAY_MS = 30 * 60 * 1000

/**
 * A scheduled read that declined to log in (username/password mode, stored key expired) learned nothing about
 * the event, so it must not spend the event's retry budget: eight such ticks would dead-letter a receipt that is
 * perfectly processable once a key exists. The event stays in the retry ladder at its current attempt count and
 * is tried again later; an operator-visible warning says what to do.
 */
async function markEventLoginRefused(eventId: string, seen: SeenEventState, message: string, now = new Date()): Promise<void> {
  await writeEventRetryState(eventId, seen, {
    processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.failedRetry,
    nextRetryAt: new Date(now.getTime() + LOGIN_REFUSED_RETRY_DELAY_MS),
    deadLetteredAt: null,
    lastError: message,
  })
}

/** Marks the wait of an unmapped ASN while ASN creation from IMS is held. */
import { HELD_UNKNOWN_ASN_MARKER } from '@/lib/domain/wms/inbound-event-status'
export { HELD_UNKNOWN_ASN_MARKER }

/** How long an event for an unknown ASN waits (creation held) before the sweeper looks again. It spends none of the retry ladder. */
export const HELD_UNKNOWN_ASN_RETRY_DELAY_MS = 6 * 60 * 60 * 1000

async function markEventUnknownAsnHeld(eventId: string, seen: SeenEventState, message: string, now = new Date()): Promise<void> {
  await writeEventRetryState(eventId, seen, {
    processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.pendingRetry,
    nextRetryAt: new Date(now.getTime() + HELD_UNKNOWN_ASN_RETRY_DELAY_MS),
    deadLetteredAt: null,
    lastError: message,
  })
}

/** MED-C: an episode of waits on the purchase exchange rate ends after this many waits, or this long after the first, and the event then fails. */
export const FX_WAIT_EPISODE_CAP = { waits: 10, ms: 3 * 24 * 60 * 60 * 1000 } as const

/**
 * Count one more wait of the current episode; `capped` once the episode is over its cap (the caller then fails the event, counted), `firstCapped` only
 * on the wait that crossed it (step 3b, MED-6: the capped WARNING is written once per episode, not on every counted retry after it).
 *
 * The write is a compare-and-set on the wait fields read, so overlapping runs each count their wait, and it lands only while the event may still wait:
 * not processed, no attempt counted since this run read it, and in the status this run saw or one an overlapping wait leaves it in. Returns null,
 * having written nothing, when the event has moved on.
 */
export async function recordFxWait(
  eventId: string,
  seen: SeenEventState,
  now = new Date(),
): Promise<{ capped: boolean; firstCapped: boolean; waits: number; startedAt: Date } | null> {
  const stillWaiting: Prisma.WmsInboundReceiptEventWhereInput = {
    id: eventId,
    processedAt: null,
    processingAttempts: seen.processingAttempts,
    processingStatus: {
      in: [
        seen.processingStatus,
        WMS_INBOUND_EVENT_PROCESSING_STATUS.pending,
        WMS_INBOUND_EVENT_PROCESSING_STATUS.pendingRetry,
        WMS_INBOUND_EVENT_PROCESSING_STATUS.failedRetry,
      ],
    },
  }
  // A missed compare-and-set means another wait was counted (or the event moved, which ends the loop), so each pass makes progress.
  for (;;) {
    const row = await db.wmsInboundReceiptEvent.findFirst({ where: stillWaiting, select: { fxWaitStartedAt: true, fxWaitCount: true } })
    if (!row) return null
    const startedAt = row.fxWaitStartedAt ?? now
    const previous = row.fxWaitCount
    const waits = previous + 1
    const capped = waits > FX_WAIT_EPISODE_CAP.waits || now.getTime() - startedAt.getTime() >= FX_WAIT_EPISODE_CAP.ms
    // A count over the cap marks the episode capped, so a time cap is remembered as such too and the next wait knows it is not the first over it.
    const stored = capped ? Math.max(waits, FX_WAIT_EPISODE_CAP.waits + 1) : waits
    const written = await db.wmsInboundReceiptEvent.updateMany({
      where: { ...stillWaiting, fxWaitCount: previous, fxWaitStartedAt: row.fxWaitStartedAt },
      data: { fxWaitStartedAt: startedAt, fxWaitCount: stored },
    })
    if (written.count > 0) return { capped, firstCapped: capped && previous <= FX_WAIT_EPISODE_CAP.waits, waits, startedAt }
  }
}

/**
 * Step 3b, MED-6: the episode of waits ends once the event gets past the exchange-rate step (processed) or stops for any other reason (pending, review,
 * a failure that is not a wait on the rate), so a later wait starts a new episode instead of inheriting an old count. A no-op when it is not waiting.
 */
async function endFxWaitEpisode(eventId: string): Promise<void> {
  await db.wmsInboundReceiptEvent.updateMany({
    where: { id: eventId, OR: [{ fxWaitCount: { gt: 0 } }, { fxWaitStartedAt: { not: null } }] },
    data: { fxWaitStartedAt: null, fxWaitCount: 0 },
  })
}

async function markEventPending(eventId: string, seen: SeenEventState, reason: string): Promise<void> {
  await scheduleWebhookRetry(eventId, seen, 'pending', normalizePendingReason(reason))
}

function reviewErrorMessage(dryRun: BookedInDryRun): string {
  return `Mintsoft booked-in review required: ${dryRun.warnings.join(', ')}`
}

function approvalBlockedWarnings(dryRun: BookedInDryRun): BookedInDryRunWarningCode[] {
  return dryRun.warnings.filter((warning) => APPROVAL_BLOCKED_WARNING_CODES.has(warning))
}

function approvalBlockedLineSummaries(dryRun: BookedInDryRun): string[] {
  return dryRun.lines
    .map((line) => ({
      asnLineMapId: line.asnLineMapId,
      warnings: line.warnings.filter((warning) => APPROVAL_BLOCKED_WARNING_CODES.has(warning)),
    }))
    .filter((line) => line.warnings.length > 0)
    .map((line) => `${line.asnLineMapId} (${line.warnings.join(', ')})`)
}

function lineWarningDetails(dryRun: BookedInDryRun) {
  return dryRun.lines
    .filter((line) => line.warnings.length > 0)
    .map((line) => ({
      asnLineMapId: line.asnLineMapId,
      externalAsnLineId: line.externalAsnLineId,
      sku: line.sku,
      warnings: line.warnings,
    }))
}

function approvalBlockedErrorMessage(externalAsnId: string, dryRun: BookedInDryRun): string {
  const blockedWarnings = approvalBlockedWarnings(dryRun)
  const blockedLines = approvalBlockedLineSummaries(dryRun)
  const lineDetails = blockedLines.length > 0
    ? ` Affected ASN line maps: ${blockedLines.join('; ')}.`
    : ''

  return `Mintsoft booked-in review for ASN ${externalAsnId} cannot be approved until structural warnings are corrected: ${blockedWarnings.join(', ')}.${lineDetails} Fix the source IMS or Mintsoft data, then retry approval.`
}

function normalizePendingReason(reason: string): string {
  return reason.startsWith(PENDING_ASN_FINALIZATION_REASON_PREFIX)
    ? reason
    : `${PENDING_ASN_FINALIZATION_REASON_PREFIX}${reason}`
}

export function buildNextRetryDelayMs(
  kind: WebhookRetryKind,
  attempts: number,
  random: () => number = Math.random,
): number {
  const baseMs = kind === 'pending' ? PENDING_RETRY_BASE_MS : FAILED_RETRY_BASE_MS
  const capMs = kind === 'pending' ? MAX_PENDING_RETRY_MS : MAX_FAILED_RETRY_MS
  const baseDelay = Math.min(baseMs * (2 ** Math.max(attempts - 1, 0)), capMs)
  const jitter = baseDelay * 0.2 * ((random() - 0.5) * 2)
  return Math.min(capMs, Math.max(baseMs, Math.round(baseDelay + jitter)))
}

export function buildMintsoftWebhookRetryUpdate(
  kind: WebhookRetryKind,
  message: string,
  previousAttempts: number,
  now = new Date(),
  random: () => number = Math.random,
): WebhookRetryUpdate {
  const attempts = previousAttempts + 1
  const maxAttempts = kind === 'pending' ? MAX_PENDING_ATTEMPTS : MAX_FAILED_ATTEMPTS

  if (attempts >= maxAttempts) {
    return {
      processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.dead,
      processingAttempts: attempts,
      nextRetryAt: null,
      deadLetteredAt: now,
      lastError: message,
    }
  }

  return {
    processingStatus: kind === 'pending'
      ? WMS_INBOUND_EVENT_PROCESSING_STATUS.pendingRetry
      : WMS_INBOUND_EVENT_PROCESSING_STATUS.failedRetry,
    processingAttempts: attempts,
    nextRetryAt: new Date(now.getTime() + buildNextRetryDelayMs(kind, attempts, random)),
    deadLetteredAt: null,
    lastError: message,
  }
}

export function buildMintsoftWebhookSweepWhere(now = new Date()) {
  return {
    connector: 'mintsoft',
    processedAt: null,
    OR: [
      { processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.pending },
      {
        processingStatus: {
          in: [
            WMS_INBOUND_EVENT_PROCESSING_STATUS.pendingRetry,
            WMS_INBOUND_EVENT_PROCESSING_STATUS.failedRetry,
          ],
        },
        nextRetryAt: { lte: now },
      },
    ],
  }
}

export function buildMintsoftWebhookReplayForAsnWhere(externalAsnId: string) {
  return {
    connector: 'mintsoft',
    externalAsnId,
    processedAt: null,
    // An event an operator discarded is closed for good: no re-check re-drives it.
    processingStatus: { not: WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded },
  }
}

async function scheduleWebhookRetry(
  eventId: string,
  seen: SeenEventState,
  kind: WebhookRetryKind,
  message: string,
): Promise<void> {
  await writeEventRetryState(eventId, seen, buildMintsoftWebhookRetryUpdate(kind, message, seen.processingAttempts))
}

export async function processBookedInEvent(
  eventId: string,
  options: ProcessMintsoftBookedInEventOptions,
): Promise<ProcessMintsoftBookedInResult> {
  const event = await db.wmsInboundReceiptEvent.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      externalAsnId: true,
      processedAt: true,
      processingStatus: true,
      processingAttempts: true,
    },
  })

  if (!event) {
    return {
      status: 'failed',
      eventId,
      externalAsnId: null,
      error: 'Webhook event not found',
    }
  }

  // A discarded event (an operator closed it without applying it) is never worked again, whatever path reaches it.
  if (event.processedAt || event.processingStatus === WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded) {
    return {
      status: 'duplicate',
      eventId: event.id,
      externalAsnId: event.externalAsnId,
    }
  }

  if (!event.externalAsnId) {
    const error = 'Webhook payload did not include an ASN id'
    await markEventFailed(event.id, event, error)
    return {
      status: 'failed',
      eventId: event.id,
      externalAsnId: null,
      error,
    }
  }

  try {
    const mappedAsn = await db.wmsAsnMap.findUnique({
      where: {
        connector_externalAsnId: {
          connector: 'mintsoft',
          externalAsnId: event.externalAsnId,
        },
      },
      select: { id: true },
    })
    const remoteAsn = mappedAsn
      ? await options.fetchRemoteAsn(event.externalAsnId)
      : null

    // o3d-8f0p6: WHICH LEDGER this receipt would post to, and whether it posts at all. Resolved
    // ONCE, here, and carried into the transaction as a PIN — `queueAccountingSyncTx` re-asks under
    // the plugin-selection lock and refuses outright if this connector stopped being the serviced
    // one, so a row can never be written against a ledger this decision was not about.
    //
    // o3d-8f0p6 r2: THE ACCOUNT CODES ARE DELIBERATELY NOT TAKEN FROM HERE. They are read inside the
    // transaction (`readStockReceiptAccountsTx`) and asserted again after the enqueue, because a
    // code read over the POOL before the transaction opens is a code an operator can remap before
    // that transaction commits — and the enqueue's fence locks the `plugin_*` rows only
    // (lib/integration-plugin-selection-lock.ts:66-78), which is a different question from "are
    // these still the right accounts". `syncEnabled` is read here because it only decides whether to
    // do any of this at all, and a flip of THAT is answered by the enqueue's own fence.
    const accountingConnector = await getActiveAccountingConnectorId()
    const accountingSettings = await getAccountingSettingsFor(accountingConnector)

    // o3d-ln2df: WHAT THE RECEIPT-JOURNAL ENQUEUE ANSWERED, CARRIED OUT OF THE TRANSACTION SO A DECLINE
    // CAN BE REPORTED.
    //
    // The enqueue's answer was read only to gate the transit mirror — correctly — and the decline itself
    // went nowhere: the book-in commits stock and cost layers, the mirror is skipped, and nothing states
    // what stands in IMS against what the ledger lacks. On this path nothing re-attempts the journal
    // either (the book-in event is consumed), so an unreported decline is PERMANENT, silent accounting
    // incompleteness. See the report drained after the commit below.
    //
    // ONE ENTRY PER PURCHASE ORDER, because `receiptLinesByPoId` posts one journal per order and an ASN
    // can span several — a single holder would report only the last of them.
    //
    // REPORTED AFTER THE COMMIT, NOT HERE, and for the reason the manual receipt states at
    // app/actions/purchase-orders.ts: an activity-log write uses its own connection, so logging inside
    // this transaction would leave the report standing if the transaction later rolled back — and this
    // transaction still has the transfer loop and the ASN updates to run, either of which can throw.
    // Switch landed_cost_floor_cogs_enabled: the floored-credit journal's answers, one per order, reported after the commit.
    const floorCogsResults: LandedFloorCogsResult[] = []
    const receiptPostingDeclines: Array<{
      poId: string
      poReference: string
      outcome: EnqueueOutcomeLike
    }> = []
    // A negative landed cost larger than a line's goods cost is held at zero (landed-cost-allocation.ts).
    // One entry per PO line this book-in laid a layer for at that floored cost, reported AFTER the commit for
    // the same reason as the declines above (an activity write uses its own connection).
    const creditFloorReports: Array<{ poId: string; poReference: string; entries: Map<string, FlooredLandedCreditEntry> }> = []

    // Per-event FX (o3d-hqvrp.51 step 2): the Xero supplier prepayment of every order this ASN can book against, read at most once per order and
    // BEFORE the transaction (a network call never runs inside it). An unlocked superset read is enough: the valuation inside re-reads everything
    // under the order's row lock and refuses an order it holds no evidence for. A no-op while the switch is off. A refusal fails this event (it is
    // retried) with the reason in the activity log.
    let purchaseFxChecks = NO_PREPAYMENT_CHECKS
    if (mappedAsn && await isPurchaseEventFxEnabled(db)) {
      const purchaseLineIds = (await db.wmsAsnLineMap.findMany({
        where: { asnMapId: mappedAsn.id, sourceType: 'PURCHASE_ORDER_LINE' },
        select: { sourceLineId: true },
      })).map((row) => row.sourceLineId)
      if (purchaseLineIds.length > 0) {
        const purchaseLines = await db.purchaseOrderLine.findMany({ where: { id: { in: purchaseLineIds } }, select: { poId: true } })
        // MED-3: a refusal is recorded PER ORDER; only an order this event actually receives against refuses it (inside the transaction).
        purchaseFxChecks = await preparePurchaseReceiptFx(purchaseLines.map((line) => line.poId), { collectRefusals: true })
      }
    }
    // The valuations this event laid goods at, reported after the commit (MED-5).
    const purchaseFxValuations = new Map<string, ReceiptFxValuation>()
    const purchaseBillFxResults: Array<{ poId: string; poReference: string; result: PurchaseBillFxReconcileResult }> = []
    // MED-3: every order this book-in received goods for, so an order whose bills the switch manages still reconciles after a switch-off rollback.
    const purchaseFxReceivedPoIds = new Set<string>()

    const processed = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM wms_inbound_receipt_events WHERE id = ${event.id} FOR UPDATE`

      // ─── o3d-8f0p6 r4: THE ACCOUNT MAPPING, LOCKED ONCE FOR THE WHOLE EVENT ───
      //
      // WHAT ROUND 3 FOUND. r2 read the codes inside the transaction and re-read them after the
      // enqueue, refusing if they had moved. That re-read holds NOTHING: under READ COMMITTED it sees
      // a remap that had already committed, but a remap committing AFTER it — while this transaction
      // walks on through the transfer loop and the ASN updates — still ends with a journal committed
      // on stale codes. Worse, on an ASN spanning several purchase orders the per-PO reads could
      // straddle a remap and put earlier POs on the old mapping and later ones on the new one inside
      // one event. Refusal was the wrong instrument; the fix is a lock held to COMMIT.
      //
      // IT IS THE EXISTING LOCK, NOT A NEW ONE. `lockAccountingMappingSelection` is the accounting
      // selection lock — the same advisory key `queueAccountingSyncTx` takes through
      // `pinnedLedgerIsServicedUnderLock` — with the two mapping rows added to its row set. So there
      // is one lock, one order (advisory first, then rows in one `ORDER BY key`), and the enqueue's
      // own later acquisition is a no-op re-entry inside a transaction that already holds it. See
      // that function for the exhaustive list of who takes it and why it cannot deadlock.
      //
      // MEMOISED, so the multi-PO case is structurally impossible rather than accidentally fine:
      // whichever PO first needs the codes takes the lock and reads them, and every later PO in the
      // same event reuses that one answer. And LAZY, so an event that posts nothing — a transfer-only
      // ASN, or one with no value to credit — takes no accounting lock at all.
      let lockedAccounts: StockReceiptAccounts | null = null
      const accountsForPosting = async (connector: NonNullable<typeof accountingConnector>) => {
        if (!lockedAccounts) {
          await lockAccountingMappingSelection(tx, connector)
          lockedAccounts = await readStockReceiptAccountsTx(tx, connector)
        }
        return lockedAccounts
      }

      const lockedEvent = await tx.wmsInboundReceiptEvent.findUnique({
        where: { id: event.id },
        select: {
          id: true,
          externalAsnId: true,
          processedAt: true,
          processingStatus: true,
          reviewDetails: true,
        },
      })

      if (!lockedEvent) {
        throw new Error('Webhook event disappeared during processing')
      }
      // Re-checked under the row lock: a discard that committed after the unlocked read above wins, and nothing below is applied.
      if (lockedEvent.processedAt || lockedEvent.processingStatus === WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded) {
        return {
          duplicate: true,
          productIds: [] as string[],
        }
      }
      if (!lockedEvent.externalAsnId) {
        throw new Error('Webhook payload did not include an ASN id')
      }

      const asnMap = await tx.wmsAsnMap.findUnique({
        where: {
          connector_externalAsnId: {
            connector: 'mintsoft',
            externalAsnId: lockedEvent.externalAsnId,
          },
        },
        select: {
          id: true,
          externalAsnId: true,
          warehouseId: true,
          status: true,
        },
      })

      if (!asnMap) {
        // While ASN creation is held (shadowed) the ASNs are made by hand in the warehouse's system and IMS never maps them: waiting for
        // "finalization" would run the retry ladder out and dead-letter a receipt that is perfectly real. An unmapped ASN is then reported as
        // unknown while held and waits without spending the ladder.
        const heldNotice = mintsoftAsnCreateShadowNotice()
        if (heldNotice) {
          return {
            duplicate: false,
            pending: true,
            heldUnknownAsn: true,
            pendingReason: normalizePendingReason(`${HELD_UNKNOWN_ASN_MARKER} ASN ${lockedEvent.externalAsnId} is not known to IMS and ASN creation from IMS is held (${heldNotice}), so it may have been made by hand in the warehouse's system. Its receipt is NOT processed and the event is not dead-lettered; it waits, and is re-read when ASN creation is live or the ASN is mapped.`),
            productIds: [] as string[],
          }
        }
        return {
          duplicate: false,
          pending: true,
          pendingReason: normalizePendingReason(`ASN ${lockedEvent.externalAsnId} is not mapped yet; waiting for ASN finalization`),
          productIds: [] as string[],
        }
      }

      if (!remoteAsn) {
        return {
          duplicate: false,
          pending: true,
          pendingReason: `ASN ${lockedEvent.externalAsnId} is not available from Mintsoft yet; retrying booked-in reconciliation`,
          productIds: [] as string[],
        }
      }

      // ─── THE GLOBAL TRANSFER/ASN LOCK ORDER (6oyu.19, Codex round-9 MEDIUM-1) ───
      //
      // This transaction used to begin at step 4 — `wms_asn_line_maps FOR UPDATE`
      // right here — and reach its PARENTS only inside the receipt loops far below
      // (`purchase_orders`, then `stock_transfers`). That is ASN→PARENT, and every
      // other path over the same two rows is PARENT→ASN: the two manual transfer
      // actions and both Mintsoft ASN-creation flows. Two transactions over one
      // transfer in opposite orders is a deadlock, which PostgreSQL breaks by
      // aborting one of them — losing either a manual receipt or a webhook book-in.
      //
      // The crossing became real in round 6, when `receiveTransfer` gained
      // `absorbWmsSnapshotCreditIntoQtyReceived` and stopped being a pure READER of
      // these rows. See lib/domain/wms/transfer-asn-lock-order.ts for the order
      // itself and why it is this one.
      //
      // So: discover the parents from an UNLOCKED read, lock them at their own step,
      // then the ASN header, then the line rows. The discovery read can be stale in
      // one direction only — a line row for a parent it did not see — and
      // `assertParentsWereLocked` below refuses that case from the RE-READ rather
      // than locking a parent out of order to cover it.
      const discoveredLines = await tx.wmsAsnLineMap.findMany({
        where: { asnMapId: asnMap.id },
        select: { id: true, sourceType: true, sourceLineId: true },
      })
      const discoveredTransferLineIds = discoveredLines
        .filter((line) => line.sourceType === 'STOCK_TRANSFER_LINE')
        .map((line) => line.sourceLineId)
      const discoveredPurchaseLineIds = discoveredLines
        .filter((line) => line.sourceType === 'PURCHASE_ORDER_LINE')
        .map((line) => line.sourceLineId)
      const discoveredTransferParents = discoveredTransferLineIds.length === 0
        ? []
        : await tx.stockTransferLine.findMany({
          where: { id: { in: discoveredTransferLineIds } },
          select: { transferId: true },
        })
      const discoveredPurchaseParents = discoveredPurchaseLineIds.length === 0
        ? []
        : await tx.purchaseOrderLine.findMany({
          where: { id: { in: discoveredPurchaseLineIds } },
          select: { poId: true },
        })

      // STEP 2 — the parents. EVERY parent this ASN could reach, not just the ones
      // with actionable quantity: the actionable set is computed from the locked
      // rows, so it is not knowable yet, and locking the wider set is what makes the
      // step-2 lock complete. Also fixes a second, quieter crossing — the receipt
      // loops took these locks in Map insertion (ASN-line) order, so two events over
      // the same two transfers could cross on each other.
      const lockedTransferIds = await lockStockTransfers(
        tx,
        discoveredTransferParents.map((line) => line.transferId),
      )
      // The linked freight orders are locked with them: this book-in may complete them (linked-freight-receipt.ts).
      const lockedPurchaseOrderIds = await lockPurchaseOrders(tx, [
        ...discoveredPurchaseParents.map((line) => line.poId),
        ...await linkedFreightOrderIds(tx, discoveredPurchaseParents.map((line) => line.poId)),
      ])

      // STEP 3 — the ASN header, which this transaction updates once the lines are
      // done. `finalizePendingAsn` locks the header first and updates line rows
      // after, so taking the header only at the end crossed it the same way one
      // table up.
      await lockWmsAsnMaps(tx, [asnMap.id])

      // The header as it stands UNDER its lock: what the late-booking park rule below judges. (The read above is unlocked and may be stale.)
      const lockedHeader = await tx.wmsAsnMap.findUniqueOrThrow({
        where: { id: asnMap.id },
        select: { status: true, closedAt: true, sourceType: true },
      })

      // STEP 4 — the line rows. Read again AFTER the parent locks: a row committed
      // between the discovery read and here belongs in this set, and the parent
      // assertion below is what decides whether this transaction may act on it.
      const lineIds = await tx.wmsAsnLineMap.findMany({
        where: {
          asnMapId: asnMap.id,
        },
        select: {
          id: true,
        },
      })
      await lockWmsAsnLineMaps(tx, lineIds.map((line) => line.id))

      const asnLines = await tx.wmsAsnLineMap.findMany({
        where: {
          asnMapId: asnMap.id,
        },
        select: {
          id: true,
          externalAsnLineId: true,
          sourceType: true,
          sourceLineId: true,
          productId: true,
          sku: true,
          expectedQty: true,
          qtyAccountedViaSnapshot: true,
          qtyAccountedViaReceipt: true,
          lastProcessedReceivedQty: true,
          manualQtyBaseline: true,
        },
      })

      const remoteLineByExternalId = new Map(remoteAsn.lines.map((line) => [line.externalLineId, line]))
      const remoteLineBySourceId = new Map(remoteAsn.lines.map((line) => [line.sourceLineId, line]))

      const candidateLines = asnLines
        .map((line) => {
          const remoteLine = remoteLineByExternalId.get(line.externalAsnLineId)
            ?? remoteLineBySourceId.get(line.sourceLineId)
          // o3d-btiw. This USED TO BE `Math.max(0, Number(remoteLine?.quantity ?? 0))`, which turned
          // both "no remote item at all" and "a remote quantity IMS could not read" into a measured
          // ZERO. Against the live Mintsoft ASNItem shape that was EVERY line — the normalizer read
          // `qty`/`Quantity`/`receivedQty`, the wire serves `QuantityExpected`/`QuantityReceieved`/
          // `QuantityBooked` — so a real booked-in callback applied nothing and reported itself
          // processed, and a second one reported the warehouse as having gone backwards. Unknown now
          // pins the line to what has already been accounted for and raises an approval-blocked
          // review warning instead.
          const remote = resolveRemoteBookedInQuantity(remoteLine)
          const currentRemoteReceivedQty = remote.refusal
            ? Number(line.lastProcessedReceivedQty)
            : Math.max(0, remote.bookedIntoStockQty ?? 0)
          return {
            ...line,
            currentRemoteReceivedQty,
            remoteQuantityRefusal: remote.refusal,
            remoteArrivedQty: remote.arrivedAtWarehouseQty,
            remoteQuantityBasis: remote.basis,
            // o3d-hqvrp.119. THIS WAS `Math.min(expectedQty, remote)` FOR EVERY LINE, so an APPROVED
            // over-receipt booked only the expected quantity and the ASN closed on it: the excess units
            // were in Mintsoft's stock and in no IMS stock row, cost layer, PO line or journal, and
            // nothing could absorb them afterwards. An over-receipt never reaches this point unapproved
            // (`received_over_expected` holds the event for review), so a PURCHASE-ORDER line receives
            // the full booked quantity here. The clamp stays for everything else: a transfer line has no
            // cost layers beyond what was dispatched, so its excess cannot be costed and is left to the
            // operator (stock adjustment) rather than receiving units with no cost basis.
            //
            // An APPROVED transfer over-receipt (a person has acknowledged `received_over_expected`) is the one
            // exception: its excess is costed from the SOURCE warehouse's FIFO layers further down
            // (lib/domain/wms/transfer-over-receipt.ts), or the approval is refused. Unapproved, a transfer line
            // stays clamped exactly as before.
            currentReceivedQty: line.sourceType === 'PURCHASE_ORDER_LINE' || options.approveReview
              ? currentRemoteReceivedQty
              : Math.min(Number(line.expectedQty), currentRemoteReceivedQty),
          }
        })

      // o3d-b8x0f: the delta must clear WMS_RECEIPT_QTY_EPSILON, the same threshold the dry run uses for
      // wouldCreateReceipt / wouldCreateCostLayer, so apply never writes what the review image says it won't.
      const actionableLines = candidateLines
        .filter((line) => bookedInDeltaIsActionable(line.currentReceivedQty, Number(line.lastProcessedReceivedQty)))

      // o3d-h66s — EVERY CANDIDATE LINE, NOT JUST THE ACTIONABLE ONES: THE READ'S SCOPE MUST EQUAL
      // THE JUDGEMENT'S SCOPE.
      //
      // These two reads feed `localLineExists`, which `buildBookedInDryRun` turns into
      // `missing_local_line` — an APPROVAL-BLOCKED warning rendering to the operator as "IMS line
      // missing". While they were filtered to `actionableLines` (a POSITIVE delta), a line with
      // nothing new to credit was never looked up, so `purchaseLine`/`transferLine` came back
      // undefined and the dry run said a healthy line did not exist. "I did not read this row"
      // rendered as "this row does not exist".
      //
      // AND THE WARNING IS AGGREGATE, which is what made it a P1 rather than a misnomer:
      // `dryRun.warnings` is the union over the lines, so ONE zero-delta line sent the WHOLE receipt
      // event to a review nobody could approve and its SIBLING lines — the ones with real units —
      // applied nothing. After o3d-btiw (#704) made the live Mintsoft quantities readable that is the
      // ordinary case: every partially-booked ASN, every recheck of a settled ASN (o3d-bhvu's round-8
      // recovery enqueues exactly those), and any line whose `QuantityBooked` is a readable 0.
      //
      // A ZERO-DELTA LINE IS NOT AN UNKNOWN LINE, and the distinction is kept: a `sourceLineId` that
      // names no `purchase_order_lines` / `stock_transfer_lines` row is STILL absent from these reads
      // and still raises `missing_local_line`, with or without a delta. There is no foreign key on
      // `wms_asn_line_maps.sourceLineId`, so that case is real, and
      // tests/concurrency/wms-booked-in-zero-delta-local-line.concurrent.test.ts proves it still
      // blocks — including the zero-delta shape a "do not warn when there is no delta" shortcut would
      // have waved through.
      //
      // LOCK-SAFE, and strictly MORE so than before. Step 2 above locks the parents of EVERY line this
      // ASN reaches (its discovery read is unfiltered, deliberately), so widening to the candidate set
      // cannot name a parent that step 2 did not lock — and `assertParentsWereLocked` below now
      // CHECKS the whole set rather than the actionable subset, which is what its own comment always
      // claimed.
      const purchaseCandidateLines = candidateLines.filter((line) => line.sourceType === 'PURCHASE_ORDER_LINE')
      const transferCandidateLines = candidateLines.filter((line) => line.sourceType === 'STOCK_TRANSFER_LINE')

      const purchaseOrderLines = purchaseCandidateLines.length > 0
        ? await tx.purchaseOrderLine.findMany({
            where: {
              id: {
                in: purchaseCandidateLines.map((line) => line.sourceLineId),
              },
            },
            select: {
              id: true,
              poId: true,
              productId: true,
              qty: true,
              qtyReceived: true,
              unitCostBase: true,
              landedUnitCostBase: true,
              po: {
                select: {
                  id: true,
                  reference: true,
                  status: true,
                },
              },
            },
          })
        : []

      const transferLines = transferCandidateLines.length > 0
        ? await tx.stockTransferLine.findMany({
            where: {
              id: {
                in: transferCandidateLines.map((line) => line.sourceLineId),
              },
            },
            select: {
              id: true,
              transferId: true,
              productId: true,
              qty: true,
              qtyReceived: true,
              costLayerSnapshot: true,
            },
          })
        : []

      // The step-2 locks were taken from a read that ran BEFORE them. This is the
      // re-read, and every parent it names must be one of those locks — otherwise
      // this transaction would go on to write a transfer or a PO it does not hold.
      // Since o3d-h66s the re-read covers EVERY candidate line, so this assertion now
      // spans the same set step 2 locked instead of only the actionable subset.
      // Locking it now is the one thing that must not happen: it is a step-2 lock
      // taken at step 4, which is the inversion the whole order exists to prevent
      // (6oyu.19, Codex round-9 MEDIUM-1).
      assertParentsWereLocked({
        observedParentIds: transferLines.map((line) => line.transferId),
        lockedParentIds: lockedTransferIds,
        parentTable: 'stock_transfers',
        context: `booked-in reconciliation for ASN ${lockedEvent.externalAsnId}`,
      })
      assertParentsWereLocked({
        observedParentIds: purchaseOrderLines.map((line) => line.poId),
        lockedParentIds: lockedPurchaseOrderIds,
        parentTable: 'purchase_orders',
        context: `booked-in reconciliation for ASN ${lockedEvent.externalAsnId}`,
      })

      const purchaseLineById = new Map(purchaseOrderLines.map((line) => [line.id, line]))
      const transferLineById = new Map(transferLines.map((line) => [line.id, line]))
      // o3d-papk / o3d-67kw3: THE ONE POOL, shared by the dry run below and by the applied reconciliation
      // further down. It is the line's manual receipts that no ASN has reconciled yet, less this row's
      // baseline, read here on `tx` under the parent locks asserted just above — so the review an operator
      // approves and the stock the approval adds are computed from the same number.
      const purchasePools = await loadManualReceiptPools(
        tx,
        'PURCHASE_ORDER_LINE',
        purchaseOrderLines,
        purchaseCandidateLines
          .filter((line) => purchaseLineById.has(line.sourceLineId))
          .map((line) => ({ asnLineMapId: line.id, sourceLineId: line.sourceLineId, manualQtyBaseline: line.manualQtyBaseline })),
      )
      const transferPools = await loadManualReceiptPools(
        tx,
        'STOCK_TRANSFER_LINE',
        transferLines,
        transferCandidateLines
          .filter((line) => transferLineById.has(line.sourceLineId))
          .map((line) => ({ asnLineMapId: line.id, sourceLineId: line.sourceLineId, manualQtyBaseline: line.manualQtyBaseline })),
      )
      // A row with no usable local line (unsupported source type, missing line) has no manual receipts to
      // count; the dry run reports `missing_local_line` / `unsupported_source_type` for it instead.
      const noManualReceipts = resolveManualReceiptPool({ lineQtyReceived: 0, lineReconciledAcrossAsns: 0, rowManualQtyBaseline: 0 })
      const now = new Date()
      // Keep buildBookedInDryRun pure and I/O-free: this transaction holds row locks while
      // deriving review state, so any remote/database reads must happen before this point.
      const dryRun = buildBookedInDryRun({
        externalAsnId: lockedEvent.externalAsnId,
        generatedAt: now,
        lines: candidateLines.map((line) => {
          const purchaseLine = line.sourceType === 'PURCHASE_ORDER_LINE'
            ? purchaseLineById.get(line.sourceLineId)
            : null
          const transferLine = line.sourceType === 'STOCK_TRANSFER_LINE'
            ? transferLineById.get(line.sourceLineId)
            : null
          return {
            asnLineMapId: line.id,
            externalAsnLineId: line.externalAsnLineId,
            sourceType: line.sourceType,
            sourceLineId: line.sourceLineId,
            productId: line.productId,
            sku: line.sku,
            expectedQty: Number(line.expectedQty),
            currentRemoteReceivedQty: line.currentRemoteReceivedQty,
            manualReceiptPool: purchaseLine
              ? requireManualReceiptPool(purchasePools, line.id)
              : transferLine
                ? requireManualReceiptPool(transferPools, line.id)
                : noManualReceipts,
            qtyAccountedViaSnapshot: Number(line.qtyAccountedViaSnapshot),
            qtyAccountedViaReceipt: Number(line.qtyAccountedViaReceipt),
            lastProcessedReceivedQty: Number(line.lastProcessedReceivedQty),
            parentReceivable: purchaseLine ? isPurchaseOrderUsableForWmsReceipt(purchaseLine.po.status) : undefined,
            allowOverReceipt: line.sourceType === 'PURCHASE_ORDER_LINE' || (line.sourceType === 'STOCK_TRANSFER_LINE' && options.approveReview === true),
            localLineExists: line.sourceType === 'PURCHASE_ORDER_LINE'
              ? Boolean(purchaseLine)
              : line.sourceType === 'STOCK_TRANSFER_LINE'
                ? Boolean(transferLine)
                : undefined,
            costLayerSnapshot: transferLine?.costLayerSnapshot,
            // o3d-btiw — carried into the dry run so a refusal, and the arrived-but-not-booked gap,
            // are persisted on `wms_inbound_receipt_events.reviewDetails` and visible to the operator
            // instead of being facts only the warehouse holds.
            remoteQuantityRefusal: line.remoteQuantityRefusal,
            remoteArrivedQty: line.remoteArrivedQty,
            remoteQuantityBasis: line.remoteQuantityBasis,
          }
        }),
      })

      // A booking that arrives for an ASN an operator CLOSED SHORT is neither applied silently (the operator released that remainder on the
      // PO) nor dropped (the units are in the warehouse): it is parked here, in Sync > Exceptions, until an operator approves the receipt.
      // Only a PURCHASE-ORDER ASN closed short qualifies (closedAt set while still PARTIALLY_BOOKED_IN, which only that close leaves behind for a
      // purchase order): a fully booked-in ASN also carries `closedAt`, and a transfer ASN closed by a dispatch cancel is not a short delivery.
      // The header is the one read under the lock taken above, so this cannot interleave with the close (lib/domain/wms/asn-close-short.ts).
      if (lockedHeader.sourceType === 'PURCHASE_ORDER' && lockedHeader.closedAt !== null && lockedHeader.status === 'PARTIALLY_BOOKED_IN' && actionableLines.length > 0 && !options.approveReview) {
        const lateMessage = `ASN ${lockedEvent.externalAsnId} was closed short, but the warehouse has booked in more units since (${actionableLines.map((line) => `${line.sku}: ${line.currentReceivedQty} booked, ${Number(line.lastProcessedReceivedQty)} recorded`).join('; ')}). Approve to receive them, or investigate with the warehouse.`
        await tx.wmsInboundReceiptEvent.update({
          where: { id: lockedEvent.id },
          data: {
            processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview,
            nextRetryAt: null,
            deadLetteredAt: null,
            lastError: `Mintsoft booked-in review required: ${lateMessage}`,
            reviewDetails: dryRun,
            reviewedAt: null,
            reviewedBy: null,
          },
        })
        return {
          duplicate: false,
          pending: false,
          reviewRequired: true,
          dryRun,
          productIds: [] as string[],
        }
      }

      if (dryRun.warnings.length > 0 && !options.approveReview) {
        await tx.wmsInboundReceiptEvent.update({
          where: { id: lockedEvent.id },
          data: {
            processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview,
            nextRetryAt: null,
            deadLetteredAt: null,
            lastError: reviewErrorMessage(dryRun),
            reviewDetails: dryRun,
            reviewedAt: null,
            reviewedBy: null,
          },
        })
        return {
          duplicate: false,
          pending: false,
          reviewRequired: true,
          dryRun,
          productIds: [] as string[],
        }
      }

      const blockedWarnings = approvalBlockedWarnings(dryRun)
      if (options.approveReview && blockedWarnings.length > 0) {
        const message = approvalBlockedErrorMessage(lockedEvent.externalAsnId, dryRun)
        await tx.wmsInboundReceiptEvent.update({
          where: { id: lockedEvent.id },
          data: {
            processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview,
            nextRetryAt: null,
            deadLetteredAt: null,
            lastError: message,
            reviewDetails: dryRun,
            reviewedAt: null,
            reviewedBy: null,
          },
        })
        return {
          duplicate: false,
          pending: false,
          reviewRequired: true,
          dryRun,
          productIds: [] as string[],
        }
      }

      const receiptLinesByPoId = new Map<string, Array<{
        asnLineMapId: string
        poLineId: string
        productId: string
        sku: string
        expectedQty: number
        qtyAccountedViaSnapshot: number
        qtyAccountedViaReceipt: number
        currentReceivedQty: number
        lastProcessedReceivedQty: number
      }>>()
      const receiptLinesByTransferId = new Map<string, Array<{
        asnLineMapId: string
        transferLineId: string
        productId: string
        sku: string
        expectedQty: number
        qtyAccountedViaSnapshot: number
        qtyAccountedViaReceipt: number
        currentReceivedQty: number
        lastProcessedReceivedQty: number
      }>>()

      for (const line of actionableLines) {
        if (line.sourceType === 'PURCHASE_ORDER_LINE') {
          const poLine = purchaseLineById.get(line.sourceLineId)
          if (!poLine) {
            throw new Error(`Missing purchase order line ${line.sourceLineId} for ASN ${lockedEvent.externalAsnId}`)
          }

          const entry = receiptLinesByPoId.get(poLine.poId) ?? []
          entry.push({
            asnLineMapId: line.id,
            poLineId: poLine.id,
            productId: poLine.productId,
            sku: line.sku,
            expectedQty: Number(line.expectedQty),
            qtyAccountedViaSnapshot: Number(line.qtyAccountedViaSnapshot),
            qtyAccountedViaReceipt: Number(line.qtyAccountedViaReceipt),
            currentReceivedQty: line.currentReceivedQty,
            lastProcessedReceivedQty: Number(line.lastProcessedReceivedQty),
          })
          receiptLinesByPoId.set(poLine.poId, entry)
          continue
        }

        const transferLine = transferLineById.get(line.sourceLineId)
        if (!transferLine) {
          throw new Error(`Missing transfer line ${line.sourceLineId} for ASN ${lockedEvent.externalAsnId}`)
        }

        const entry = receiptLinesByTransferId.get(transferLine.transferId) ?? []
        entry.push({
          asnLineMapId: line.id,
          transferLineId: transferLine.id,
          productId: transferLine.productId,
          sku: line.sku,
          expectedQty: Number(line.expectedQty),
          qtyAccountedViaSnapshot: Number(line.qtyAccountedViaSnapshot),
          qtyAccountedViaReceipt: Number(line.qtyAccountedViaReceipt),
          currentReceivedQty: line.currentReceivedQty,
          lastProcessedReceivedQty: Number(line.lastProcessedReceivedQty),
        })
        receiptLinesByTransferId.set(transferLine.transferId, entry)
      }

      // APPROVED TRANSFER OVER-RECEIPT, PREFLIGHT (before ANY write). The excess units (booked above the ASN's expected
      // quantity) are costed from the SOURCE warehouse's FIFO layers, so the approval is refused (event back to review,
      // nothing written, nothing invented, nothing negative) unless ALL of these hold for every line with an excess:
      //   1. the excess is no larger than the excess the operator reviewed (persisted `reviewDetails`): the warehouse may
      //      have booked more since, and the approval must not drain another warehouse by more than was shown;
      //   2. the transfer line has nothing still in transit on its other ASN rows after this booking: those units left the
      //      source already and would land from the dispatch snapshot, so costing them from the source again would charge
      //      the source twice;
      //   3. the source covers the excess in available stock (on hand less reserved) and in cost layers.
      // The refusal reasons go back in the result (and into the activity trail), not only into `lastError`.
      const transferExcessByAsnLine = new Map<string, number>()
      let overReceiptRefusal: string[] | null = null
      if (options.approveReview && receiptLinesByTransferId.size > 0) {
        const sourceTransfers = await tx.stockTransfer.findMany({
          where: { id: { in: [...receiptLinesByTransferId.keys()] } },
          select: { id: true, fromWarehouseId: true, toWarehouseId: true, fromWarehouse: { select: { code: true } } },
        })
        const transferSourceById = new Map(sourceTransfers.map((sourceTransfer) => [sourceTransfer.id, sourceTransfer]))
        const reviewedLines = (lockedEvent.reviewDetails as { lines?: unknown } | null)?.lines
        const landedForPreflight = await loadTransferLineLandedQty(tx, transferLines)
        const excessNeeds = new Map<string, { productId: string; warehouseId: string; warehouseCode: string; sku: string; qty: number }>()
        const lockProductIds = new Set<string>()
        const lockWarehouseIds = new Set<string>()
        const refusals: string[] = []
        // Pass 1: what each row of this event would book. The units a booking lands from the dispatch snapshot move the line's
        // landed figure by `stockQtyToAdd - excess` (qtyReceived less snapshot-covered and manual-covered units, less the excess),
        // and several rows of ONE line can book in the same event, so the in-transit measure below needs the sum over all of them.
        const planned: Array<{ transferId: string; line: NonNullable<ReturnType<typeof receiptLinesByTransferId.get>>[number]; excess: number }> = []
        const ordinaryLandedByTransferLine = new Map<string, number>()
        for (const [transferId, lines] of receiptLinesByTransferId) {
          if (!transferSourceById.has(transferId)) throw new Error(`Transfer ${transferId} not found for ASN ${lockedEvent.externalAsnId}`)
          for (const line of lines) {
            const reconciled = reconcileBookedInQuantities({
              expectedQty: line.expectedQty,
              currentReceivedQty: line.currentReceivedQty,
              manualReceiptPool: requireManualReceiptPool(transferPools, line.asnLineMapId),
              lastProcessedReceivedQty: line.lastProcessedReceivedQty,
              qtyAccountedViaSnapshot: line.qtyAccountedViaSnapshot,
              qtyAccountedViaReceipt: line.qtyAccountedViaReceipt,
              allowOverReceipt: true,
            })
            const excess = transferOverReceiptExcessQty({
              expectedQty: line.expectedQty,
              currentReceivedQty: line.currentReceivedQty,
              lastProcessedReceivedQty: line.lastProcessedReceivedQty,
              stockQtyToAdd: reconciled.stockQtyToAdd,
            })
            ordinaryLandedByTransferLine.set(
              line.transferLineId,
              (ordinaryLandedByTransferLine.get(line.transferLineId) ?? 0) + (reconciled.stockQtyToAdd - excess),
            )
            planned.push({ transferId, line, excess })
            // EVERY product of the event's receipt lines is locked with the source and destination rows, not only the excess
            // ones: the ordinary destination upserts of the other lines run later, while the source rows are held.
            lockProductIds.add(line.productId)
            lockWarehouseIds.add(transferSourceById.get(transferId)!.fromWarehouseId)
            lockWarehouseIds.add(transferSourceById.get(transferId)!.toWarehouseId)
          }
        }
        const reviewedGeneratedAt = (lockedEvent.reviewDetails as { generatedAt?: unknown } | null)?.generatedAt
        if (planned.some((entry) => entry.excess > 0)) {
          if (!options.reviewedGeneratedAt) refusals.push(transferOverReceiptStaleReviewReason('missing'))
          else if (options.reviewedGeneratedAt !== reviewedGeneratedAt) refusals.push(transferOverReceiptStaleReviewReason('changed'))
        }
        for (const { transferId, line, excess } of planned) {
          if (excess <= 0) continue
          const source = transferSourceById.get(transferId)!
          const reviewedExcess = reviewedTransferOverReceiptExcessQty(reviewedLines, line.asnLineMapId)
          if (excess > reviewedExcess + WMS_RECEIPT_QTY_EPSILON) {
            refusals.push(transferExcessDriftReason({ sku: line.sku, approvalExcessQty: excess, reviewedExcessQty: reviewedExcess }))
            continue
          }
          const transferLine = transferLineById.get(line.transferLineId)
          if (!transferLine) throw new Error(`Missing transfer line ${line.transferLineId} for ASN ${lockedEvent.externalAsnId}`)
          const inTransitAfter = transferLineInTransitAfterBooking({
            lineQty: Number(transferLine.qty),
            landedQty: requireLandedQty(landedForPreflight, transferLine.id).qtyNumber,
            ordinaryStockQtyAdded: ordinaryLandedByTransferLine.get(transferLine.id) ?? 0,
          })
          if (inTransitAfter > WMS_RECEIPT_QTY_EPSILON) {
            refusals.push(transferExcessInTransitReason({ sku: line.sku, excessQty: excess, inTransitQty: inTransitAfter }))
            continue
          }
          transferExcessByAsnLine.set(line.asnLineMapId, excess)
          const needKey = `${line.productId}:${source.fromWarehouseId}`
          const need = excessNeeds.get(needKey)
          if (need) need.qty += excess
          else excessNeeds.set(needKey, { productId: line.productId, warehouseId: source.fromWarehouseId, warehouseCode: source.fromWarehouse.code, sku: line.sku, qty: excess })
        }
        if (refusals.length === 0 && excessNeeds.size > 0) {
          // ONE sorted statement over products x {source, destination}: every other two-warehouse locker (reallocation,
          // allocation, refund delete) takes both rows in `ORDER BY productId, warehouseId`, and this transaction goes on
          // to write the destination rows too, so taking the source alone first could deadlock against them.
          await lockStockLevels(tx, [...lockProductIds], [...lockWarehouseIds])
          for (const need of excessNeeds.values()) {
            const level = await tx.stockLevel.findUnique({
              where: { productId_warehouseId: { productId: need.productId, warehouseId: need.warehouseId } },
              select: { quantity: true, reservedQty: true },
            })
            const layerCoverage = await tx.costLayer.aggregate({
              where: { productId: need.productId, warehouseId: need.warehouseId, remainingQty: { gt: 0 } },
              _sum: { remainingQty: true },
            })
            const shortfall = transferExcessSourceShortfall({
              sku: need.sku,
              sourceWarehouseCode: need.warehouseCode,
              requestedQty: need.qty,
              quantity: level?.quantity,
              reservedQty: level?.reservedQty,
              layerCoveredQty: layerCoverage._sum.remainingQty,
            })
            if (shortfall) refusals.push(shortfall)
          }
        }
        if (refusals.length > 0) overReceiptRefusal = refusals
      }
      if (overReceiptRefusal) {
        await tx.wmsInboundReceiptEvent.update({
          where: { id: lockedEvent.id },
          data: {
            processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview,
            nextRetryAt: null,
            deadLetteredAt: null,
            lastError: transferOverReceiptRefusalMessage(lockedEvent.externalAsnId, overReceiptRefusal),
            // The FRESH dry run, so the operator re-reviews the figures as they stand now (and a later approval is
            // measured against what they saw this time).
            reviewDetails: dryRun,
            reviewedAt: null,
            reviewedBy: null,
          },
        })
        return {
          duplicate: false,
          pending: false,
          reviewRequired: true,
          dryRun,
          refusalReasons: overReceiptRefusal,
          productIds: [] as string[],
        }
      }

      const touchedProductIds = new Set<string>()
      // q66in.4.6 audit timeline: per-line before/after images of what this
      // webhook actually changed, emitted as ONE mutation event after commit.
      const auditReceiptLines: Array<Record<string, unknown>> = []

      for (const [poId, receiptLines] of receiptLinesByPoId) {
        // Already held since step 2 (lockPurchaseOrders, above) — taking it here was
        // the out-of-order acquisition, because by now this transaction holds the ASN
        // line rows. Re-locking a row the transaction already holds is a no-op in
        // PostgreSQL, so the statement is gone rather than moved: leaving it would
        // read as though this were where the PO lock is taken (6oyu.19 Codex r9).
        assertParentIsLocked(poId, lockedPurchaseOrderIds, 'purchase_orders')

        // o3d-8f0p6: the value this book-in actually brings into inventory, accumulated in Decimal
        // so the journal's debit equals the sum of the cost-layer values rather than a float running
        // total (the same rule as the manual receipt, cogs-audit scjz.11). It counts ONLY the
        // quantity that laid a cost layer in THIS transaction — see where it is added.
        let receiptValueBase = toDecimal(0)

        const po = await tx.purchaseOrder.findUnique({
          where: { id: poId },
          select: {
            id: true,
            reference: true,
            status: true,
            receivedAt: true,
            destinationWarehouseId: true,
            subtotalBase: true,
            lines: {
              select: {
                id: true,
                productId: true,
                qty: true,
                qtyClosedShort: true,
                qtyReceived: true,
                unitCostBase: true,
                landedUnitCostBase: true,
                // o3d-8f0p6 r2: the three extra fields the SHARED gross-cost helper needs. Selected
                // here so the book-in reads the same inputs the manual receipt reads
                // (app/actions/purchase-orders.ts:1841-1871), rather than a cheaper approximation.
                totalBase: true,
                product: { select: { weight: true, sku: true } },
              },
            },
            freightCostLines: {
              select: { id: true, amountBase: true, distributionMethod: true },
            },
            landedCostLinks: {
              // o3d-8m8pe: a CANCELLED freight PO must not contribute to the cost of these units. This
              // query COPIED the manual receipt's (app/actions/purchase-orders.ts) when o3d-8f0p6 r2
              // routed the book-in through the shared gross-cost helper, so the unfiltered read travelled
              // with the fix. Cancellation leaves the link row in place, marks the freight PO CANCELLED
              // and the link unallocated, and BOTH landed-cost recalculation paths exclude it
              // (landed-cost-service.ts audit-C3 and audit-izrf) — so without this `where` the book-in's
              // cost layer, movement value and STOCK_RECEIPT journal all carry freight the business
              // cancelled. DERIVED from the single definition, never restated inline: a second literal
              // copy of the rule is how three readers came to disagree about it (o3d-6nd55 r2).
              //
              // ON THE STATUS AND NOT ON `allocated`: `allocated` records whether the uplift has been
              // written to `landedUnitCostBase` yet, and valuing a receipt whose freight is NOT yet
              // allocated is the entire purpose of `computeGrossUnitCostBaseByLine` below — filtering on
              // it would zero the ordinary case and swap an overstatement for an understatement.
              where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
              select: {
                freightPO: {
                  select: {
                    freightCostLines: {
                      select: { id: true, amountBase: true, distributionMethod: true },
                    },
                  },
                },
              },
            },
          },
        })

        if (!po) {
          throw new Error(`Purchase order ${poId} not found for ASN ${lockedEvent.externalAsnId}`)
        }

        // o3d-papk (Codex round 2, HIGH): the dry run above holds a callback for REVIEW (`parent_not_receivable`,
        // approval-blocked) before it reaches here, so this is a backstop for the same fact read again under the same
        // lock: nothing may add stock, a cost layer or a journal against a CANCELLED or CLOSED order. The same predicate
        // the alignment and the manual receipt use. INTEGRITY ABORT: rolls back on purpose.
        if (!isPurchaseOrderUsableForWmsReceipt(po.status)) {
          throw new Error(`Purchase order ${po.reference} is ${po.status} and cannot be received against for ASN ${lockedEvent.externalAsnId}`)
        }

        // Per-event FX: the goods unit cost at the locked rate, under the order's row lock (null = switch off or a base-currency order: as before).
        const fxValuation = await resolveReceiptFxValuation(tx, { poId, at: now, checks: purchaseFxChecks })

        // ─── o3d-8f0p6 r2: ONE COST FOR THE MOVEMENT, THE LAYER AND THE JOURNAL ───
        //
        // THE DEFECT THIS REPLACES was `Number(poLine.landedUnitCostBase ?? poLine.unitCostBase)`.
        // `landedUnitCostBase` is `Decimal @db.Decimal(18, 6) @default(0)` and NOT NULL
        // (prisma/schema.prisma:1319), so `??` can NEVER fall through: a purchase order created
        // through the ordinary action does not set it, the column reads 0, and the book-in laid a
        // ZERO-COST cost layer, wrote a zero-value movement and — once this branch started queueing
        // a journal — left `receiptValueBase` at zero, so a positive-cost PO posted nothing at all.
        // Only the concurrency fixture set the column by hand, which is exactly why six green arms
        // did not see it.
        //
        // WHY THE GROSS COST, AND WHY THE SHARED HELPER. `computeGrossUnitCostBaseByLine` is what the
        // MANUAL receipt uses (purchase-orders.ts:1881). It is goods `unitCostBase` plus this line's
        // share of the PO's own and its linked freight POs' cost lines; it does not read
        // `landedUnitCostBase` at all. Using it here means the two receipt writers answer "what did
        // these units cost" with ONE definition instead of two — which is the whole point of
        // o3d-8f0p6 — and it is never worse than the old expression: once landed cost HAS been
        // allocated the recalc writes `landedUnitCostBase = grossUnitCostBase`
        // (landed-cost-service.ts:1159, :1514), so the two coincide; before allocation the old
        // expression was simply 0.
        //
        // SO THERE IS NO NULL-VS-ZERO QUESTION TO SETTLE, and no migration. The column stays NOT NULL
        // with its 0 default, because receipt time stops reading it. A GENUINELY free line — a
        // free-of-charge sample, a warranty replacement — has `unitCostBase` 0 and no freight share,
        // so the gross cost is 0, `receiptValueBase` stays 0 and no journal and no transit row are
        // queued. That is correct: nothing of value entered inventory. It is distinguishable from the
        // defect above, which had a POSITIVE `unitCostBase` and still produced 0.
        //
        // (The five report/analytics readers that do consult the column use
        // `.gt(0) ? landed : goods` — purchasing-analytics.ts:413, :676 — i.e. they already treat 0 as
        // "not allocated yet". The remaining `?? ` copy of this bug is in the WMS stock-sync align-up
        // path, lib/connectors/mintsoft/sync/stock-sync.ts:1375; it is a different path in a different
        // transaction and is recorded on o3d-6nd55, which fixes that path next.)
        const headerDiscountFactor = headerDiscountFactorForPo(po)
        const landedAllocation = computeLandedCostForPendingLines({
          lines: po.lines.map((line) => ({
            id: line.id,
            qty: line.qty,
            qtyClosedShort: line.qtyClosedShort,
            unitCostBase: line.unitCostBase,
            totalBase: line.totalBase,
            landedUnitCostBase: line.landedUnitCostBase,
            weight: line.product?.weight ?? null,
            headerDiscountFactor,
            goodsUnitCostBase: fxValuation?.goodsUnitCostBaseByLine.get(line.id) ?? null,
          })),
          directCostLines: po.freightCostLines.map((costLine) => ({
            id: costLine.id,
            amountBase: costLine.amountBase,
            distributionMethod: costLine.distributionMethod,
          })),
          linkedCostLines: po.landedCostLinks.flatMap((link) => (
            link.freightPO.freightCostLines.map((costLine) => ({
              id: costLine.id,
              amountBase: costLine.amountBase,
              distributionMethod: costLine.distributionMethod,
            }))
          )),
        })
        const grossUnitCostBaseByLine = landedAllocation.grossUnitCostBaseByLine
        const floorByPoLine = new Map(landedAllocation.floors.map((floor) => [floor.lineId, floor]))
        const creditFloorEntries = new Map<string, FlooredLandedCreditEntry>()
        creditFloorReports.push({ poId, poReference: po.reference, entries: creditFloorEntries })

        const lockedLineById = new Map(po.lines.map((line) => [line.id, line]))
        const reconciledLines = receiptLines.map((receiptLine) => {
          const poLine = lockedLineById.get(receiptLine.poLineId)
          if (!poLine) {
            throw new Error(`Purchase order line ${receiptLine.poLineId} not found on locked PO ${po.reference}`)
          }

          const reconciled = reconcileBookedInQuantities({
            expectedQty: receiptLine.expectedQty,
            currentReceivedQty: receiptLine.currentReceivedQty,
            manualReceiptPool: requireManualReceiptPool(purchasePools, receiptLine.asnLineMapId),
            lastProcessedReceivedQty: receiptLine.lastProcessedReceivedQty,
            qtyAccountedViaSnapshot: receiptLine.qtyAccountedViaSnapshot,
            qtyAccountedViaReceipt: receiptLine.qtyAccountedViaReceipt,
            allowOverReceipt: true,
          })

          return {
            ...receiptLine,
            qtyReceived: reconciled.qtyReceived,
            reconciledManualQty: reconciled.reconciledManualQty,
            coveredBySnapshotQty: reconciled.coveredBySnapshotQty,
            stockQtyToAdd: reconciled.stockQtyToAdd,
            newlyProcessedQty: reconciled.newlyProcessedQty,
          }
        }).filter((receiptLine) => receiptLine.qtyReceived > 0 || receiptLine.reconciledManualQty > 0)

        const createdReceiptLines = reconciledLines.filter((receiptLine) => receiptLine.qtyReceived > 0)
        // audit-H7: the WMS books into the ASN-mapped warehouse, which can differ
        // from the PO destination. There's no operator to confirm on this
        // automated path, so record a WARNING (not a block) for reconciliation.
        if (createdReceiptLines.length > 0 && po.destinationWarehouseId && asnMap.warehouseId !== po.destinationWarehouseId) {
          await logActivity({
            entityType: 'PURCHASE_ORDER',
            entityId: poId,
            action: 'received_warehouse_divergence',
            tag: 'purchase',
            level: 'WARNING',
            description: `Mintsoft ASN ${lockedEvent.externalAsnId} booked ${createdReceiptLines.length} line(s) of PO ${po.reference} into a warehouse other than the PO destination.`,
            metadata: {
              reference: po.reference,
              externalAsnId: lockedEvent.externalAsnId,
              receivedWarehouseId: asnMap.warehouseId,
              destinationWarehouseId: po.destinationWarehouseId,
              lineCount: createdReceiptLines.length,
            },
          })
        }
        if (createdReceiptLines.length > 0) {
          await tx.purchaseReceipt.create({
            data: {
              poId,
              reference: formatReceiptReference(lockedEvent.externalAsnId, po.reference),
              externalKey: `mintsoft:po:${poId}:event:${lockedEvent.id}`,
              notes: `Mintsoft ASN booked-in webhook ${lockedEvent.externalAsnId}`,
              ...(fxValuation ? { fxRateToBase: fxValuation.storedRateToBase, fxRateSource: fxValuation.source } : {}),
              lines: {
                create: createdReceiptLines.map((receiptLine) => ({
                  poLineId: receiptLine.poLineId,
                  qtyReceived: receiptLine.qtyReceived,
                  coveredBySnapshotQty: receiptLine.coveredBySnapshotQty,
                  warehouseId: asnMap.warehouseId,
                })),
              },
            },
          })
        }

        for (const receiptLine of reconciledLines) {
          const poLine = lockedLineById.get(receiptLine.poLineId)
          if (!poLine) continue

          if (receiptLine.qtyReceived > 0) {
            // o3d-8f0p6 r2: ONE value, read once, used by all three consumers below — the movement's
            // value fields, the cost layer's unitCostBase and the journal's amount. Three consumers
            // disagreeing about the cost of the same units would be a worse defect than the missing
            // journal. See the block above the loop for why this is the gross cost.
            const unitCostBase = grossUnitCostBaseByLine.get(poLine.id) ?? toDecimal(poLine.unitCostBase)
            if (receiptLine.stockQtyToAdd > 0) {
              try {
                // The catch below keeps using `tx`, so the failing insert must not poison it
                // (o3d-slrn). Without the savepoint the P2002 aborts the transaction and the
                // `continue` runs straight into a 25P02.
                await withSavepoint(tx, () => tx.stockMovement.create({
                  data: {
                    type: 'PURCHASE_RECEIPT',
                    productId: poLine.productId,
                    toWarehouseId: asnMap.warehouseId,
                    qty: receiptLine.stockQtyToAdd,
                    ...buildStockMovementValueFields({ qty: receiptLine.stockQtyToAdd, unitCostBase }),
                    note: `Received against ${po.reference} via Mintsoft webhook ${lockedEvent.externalAsnId}`,
                    // o3d-gles. THIS USED TO BE `referenceType: 'WmsAsnMap'` / `referenceId:
                    // asnMap.id`, and that made EVERY purchase-order-backed WMS book-in with units
                    // to credit die at COMMIT on `stock_movements_reporting_evidence_guard`
                    // (SQLSTATE 23514, "requires matching cost-layer evidence"): the guard accepts a
                    // PURCHASE_RECEIPT only when the movement names the PURCHASE ORDER that vouches
                    // for the units, because that is what it joins to `cost_layers` -> its
                    // `poLineId` -> `purchase_order_lines.poId`. Pre-existing since 259e702f
                    // (PR #581); it was masked while the live ASN-item quantity was unread
                    // (o3d-btiw) and `stockQtyToAdd` was therefore always 0, so the insert was
                    // never reached.
                    //
                    // THE PO, NOT THE ASN, IS THE EVIDENCE. The guard's question is "which purchase
                    // order vouches for these units"; the ASN is the routing detail that says where
                    // they physically turned up. The SAME rule is written in THREE places and all
                    // three demand 'PurchaseOrder' — this trigger, the TypeScript invariant
                    // (lib/domain/inventory/invariants.ts hasMatchingInboundCostLayer) and the SQL
                    // invariant collector (same file, stock_movement_missing_cost_layer). Widening
                    // them instead would have to widen all three, and a WMS receipt left out of any
                    // one of them reports as a CRITICAL `stock_movement_missing_cost_layer` finding
                    // for ever.
                    //
                    // THE ASN LINK IS NOT LOST. Nothing in the tree reads
                    // `stock_movements.referenceType = 'WmsAsnMap'` (the only occurrences were this
                    // write and the TRANSFER_IN one below), and the ASN line is still carried
                    // line-granularly by `idempotencyKey` —
                    // `PURCHASE_RECEIPT:wmsAsnLine:<asnLineMapId>:receipt:<receiptEventId>` — with
                    // the external ASN id in `note`. That is the same latent-in-the-key shape
                    // SALE_DISPATCH had before `shipmentLineId` was promoted to a column; promoting
                    // this one is filed, not folded in, because no reader needs it yet.
                    referenceType: 'PurchaseOrder',
                    referenceId: poId,
                    idempotencyKey: wmsPurchaseReceiptMovementKey({
                      asnLineMapId: receiptLine.asnLineMapId,
                      receiptEventId: lockedEvent.id,
                    }),
                  },
                }))
              } catch (error) {
                if (!isStockMovementIdempotencyConflict(error)) throw error
                continue
              }

              await tx.costLayer.create({
                data: {
                  productId: poLine.productId,
                  warehouseId: asnMap.warehouseId,
                  receivedQty: receiptLine.stockQtyToAdd,
                  remainingQty: receiptLine.stockQtyToAdd,
                  unitCostBase,
                  poLineId: poLine.id,
                  isOpeningStock: false,
                  ...purchaseFxLayerColumns(fxValuation, poLine.id),
                },
              })
              // Per-event FX: the lock is used once goods are laid at its rate (LOW-11).
              await markPurchaseFxLockUsed(tx, fxValuation, now)
              if (fxValuation) purchaseFxValuations.set(poId, fxValuation)
              purchaseFxReceivedPoIds.add(poId)

              // GR/IR accrual: the same units the layer above carries, at the PO goods unit cost, keyed on the stock movement's own key so a replayed
              // book-in (which the movement's unique key already refused) records nothing. In this transaction, whether or not Xero posting is on.
              await recordGrirReceipt(tx, {
                poId,
                sourceRef: lockedEvent.id,
                keyBase: wmsPurchaseReceiptMovementKey({ asnLineMapId: receiptLine.asnLineMapId, receiptEventId: lockedEvent.id }),
                at: now,
                lines: [{ poLineId: poLine.id, qty: receiptLine.stockQtyToAdd }],
                ...(fxValuation ? { goodsUnitCostByLine: fxValuation.goodsUnitCostBaseByLine } : {}),
              })

              // o3d-8f0p6: accumulated HERE, beside the layer it is the value of, and deliberately
              // NOT from `receiptLine.qtyReceived`. `qtyReceived` includes `coveredBySnapshotQty` —
              // quantity a prior WMS stock-sync snapshot already brought into stock and already
              // layered — and `reconciledManualQty`, quantity a manual receipt already journalled.
              // Journalling either would post inventory value a second time for units whose value is
              // already in the books. `stockQtyToAdd` is exactly the quantity this statement pair
              // credited, so the debit equals the cost-layer value laid. It is also past the
              // idempotency-conflict `continue` above, so a replayed event that lays no layer adds
              // nothing here and queues no journal.
              receiptValueBase = addMoney(
                receiptValueBase,
                multiplyMoney(toDecimal(receiptLine.stockQtyToAdd), toDecimal(unitCostBase)),
              )
              const floor = floorByPoLine.get(poLine.id)
              if (floor) {
                const previous = creditFloorEntries.get(poLine.id)
                const unabsorbedBase = unabsorbedBaseForQty(floor.unflooredGrossUnitCostBase, receiptLine.stockQtyToAdd)
                creditFloorEntries.set(poLine.id, {
                  label: poLine.product?.sku ?? poLine.id,
                  unabsorbedBase: previous ? previous.unabsorbedBase.add(unabsorbedBase) : unabsorbedBase,
                  unflooredGrossUnitCostBase: floor.unflooredGrossUnitCostBase,
                })
              }

              await tx.stockLevel.upsert({
                where: {
                  productId_warehouseId: {
                    productId: poLine.productId,
                    warehouseId: asnMap.warehouseId,
                  },
                },
                create: {
                  productId: poLine.productId,
                  warehouseId: asnMap.warehouseId,
                  quantity: receiptLine.stockQtyToAdd,
                  reservedQty: 0,
                },
                update: {
                  quantity: { increment: receiptLine.stockQtyToAdd },
                },
              })
            }

            if (receiptLine.coveredBySnapshotQty > 0) {
              // Zero-qty movements are audit markers for quantities already
              // accounted by a prior snapshot; reports counting physical stock
              // movement should filter to qty > 0.
              await tx.stockMovement.create({
                data: {
                  type: 'WMS_RECEIPT_RECONCILIATION',
                  productId: poLine.productId,
                  toWarehouseId: asnMap.warehouseId,
                  qty: 0,
                  ...buildStockMovementValueFields({ qty: 0, unitCostBase: 0 }),
                  note: `Mintsoft snapshot already accounted for ${receiptLine.coveredBySnapshotQty} on ${po.reference}`,
                  referenceType: 'WmsAsnLineMap',
                  referenceId: receiptLine.asnLineMapId,
                },
              })
            }

            await tx.purchaseOrderLine.update({
              where: { id: poLine.id },
              data: {
                qtyReceived: { increment: receiptLine.qtyReceived },
              },
            })

            touchedProductIds.add(poLine.productId)
            auditReceiptLines.push({
              target: 'PURCHASE_ORDER',
              reference: po.reference,
              sku: receiptLine.sku,
              productId: poLine.productId,
              warehouseId: asnMap.warehouseId,
              qtyReceivedBefore: Number(poLine.qtyReceived),
              qtyReceivedAfter: Number(poLine.qtyReceived) + receiptLine.qtyReceived,
              stockQtyAdded: receiptLine.stockQtyToAdd,
              coveredBySnapshotQty: receiptLine.coveredBySnapshotQty,
            })
          }

          await tx.wmsAsnLineMap.update({
            where: { id: receiptLine.asnLineMapId },
            data: {
              qtyAccountedViaReceipt: { increment: receiptLine.newlyProcessedQty },
              lastProcessedReceivedQty: { increment: receiptLine.newlyProcessedQty },
              lastCallbackAt: now,
            },
          })
        }

        const updatedLines = await tx.purchaseOrderLine.findMany({
          where: { poId },
          select: {
            id: true,
            qty: true,
            qtyReceived: true,
            qtyReopened: true,
            qtyReplaced: true,
            qtyClosedShort: true,
            qtyClosedBilled: true,
          },
        })
        // o3d-papk (D1): "all received" means LANDED >= qty. A line the WMS stock-sync alignment brought in
        // has qtyReceived 0 and its units on wms_asn_line_maps, so `qtyReceived >= qty` left such an order
        // PARTIALLY_RECEIVED for ever. Read on this transaction, under the purchase_orders row lock taken
        // above, after this book-in's own qtyReceived and qtyAccountedViaReceipt writes in the loop.
        const updatedLanded = await loadPurchaseOrderLineLandedQty(tx, updatedLines)
        const receiptFacts = updatedLines.map((line) => ({
          qty: line.qty,
          qtyReopened: line.qtyReopened,
          qtyReplaced: line.qtyReplaced,
          qtyClosedShort: line.qtyClosedShort,
          qtyClosedBilled: line.qtyClosedBilled,
          landed: requirePoLineLandedQty(updatedLanded, line.id),
        }))
        const newStatus = derivePurchaseOrderReceiptStatus(receiptFacts)
        const allReceived = newStatus === 'RECEIVED'
        // o3d-papk (Codex round 2): a status is only ever WRITTEN along the purchase-order workflow, never over a status
        // the workflow does not allow it from (it used to overwrite INVOICED, RETURNED and, with no review step,
        // CANCELLED). Staying where it is is not a regression: the stock and the landed quantity are recorded either way.
        if (newStatus === po.status || validatePurchaseOrderStatusTransition(po.status, newStatus).success) {
          await tx.purchaseOrder.update({
            where: { id: poId },
            data: {
              status: newStatus,
              // As the manual receipt: the date the ordered goods were in, and the first such date stays.
              ...(((allReceived && newStatus !== po.status) || purchaseOrderOrderedGoodsIn(receiptFacts)) && !po.receivedAt ? { receivedAt: now } : {}),
            },
          })
        }

        await receiveCompletedFreightForGoodsOrders(tx, [poId])

        // ─── o3d-8f0p6: THE RECEIPT JOURNAL, IN THE SAME TRANSACTION AS THE STOCK ───
        //
        // THE DEFECT THIS CLOSES. This file credited stock_levels and laid FIFO cost layers and
        // queued NOTHING: no STOCK_RECEIPT journal and no transit subledger row. The MANUAL receipt
        // (app/actions/purchase-orders.ts:2064-2095) posts both, so the same physical event produced
        // two different sets of books depending on which route the goods arrived by. It matters
        // beyond tidiness: Qoblex posts inventory value changes to Xero today, and IMS cannot replace
        // it on a path that credits stock without telling the general ledger.
        //
        // WHY AT THE SOURCE, and not in a sweep. Settled before this was written, because the wrong
        // answer DOUBLE-POSTS. Nothing downstream derives a receipt journal from a stock movement:
        // lib/connectors/xero/daily-sync.ts does not read stock_movements at all, and its inventory
        // reconciliation posts Inventory <-> ROUNDING DIFFERENCE and only for an `action === 'sweep'`
        // gap (account-gl-reconciliation.ts:102 returns null otherwise; the limit is 1 unit, so a
        // receipt-sized gap is `flag` and is surfaced, never posted). The transit reconciliation
        // aggregates transit_subledger_movements — rows written AT POST TIME — so a posting that
        // never happened is absent from BOTH sides and that window ties out exactly, which is the
        // trap already written down at movement-cogs-relevance.ts:291-295. The invariant collectors
        // report and never remediate; no cron route reads stockMovement; back-reference-sweep only
        // repairs rows that already posted. So this is the only place it can be queued.
        //
        // AND WHY INSIDE THE TRANSACTION. A book-in that commits stock without its journal is the
        // defect; a journal without its stock is the defect in a new costume. Both live or neither —
        // the same discipline the database already enforces on this very statement sequence through
        // `assert_stock_movement_reporting_evidence`, which refuses an inbound movement with no
        // cost-layer evidence at COMMIT.
        //
        // TRANSFERS GET NOTHING, DELIBERATELY. There is no equivalent block in the transfer loop
        // below, because a transfer moves units the business already owns between its own warehouses:
        // their value never left inventory and never entered PURCHASE goods-in-transit (the sources
        // of that clearing account are listed at transit-subledger-movement.ts:20-35 and none of them
        // is a transfer). The manual transfer receipt agrees — app/actions/transfers.ts queues no
        // accounting sync at all — so posting nothing here is parity, not a second hole.
        // Gate on the ROUNDED amount: a sub-half-penny receipt value rounds to 0.00 and owes no journal.
        const receiptJournalValue = receiptJournalAmount(receiptValueBase)
        if (accountingConnector && accountingSettings.syncEnabled && receiptJournalValue != null) {
          const amount = receiptJournalValue
          // o3d-8f0p6 r2/r4: the codes come from THIS transaction, under the lock taken above, pinned
          // to the SAME connector the enqueue below is pinned to — so the mapping and the queued row
          // are one decision, and no remap can commit between this read and this transaction's COMMIT.
          const accounts = await accountsForPosting(accountingConnector)
          const payload = {
            date: businessDateYmd(now),
            reference: `Receipt: ${po.reference}`,
            narration: `Stock receipt for PO ${po.reference} via WMS ASN ${lockedEvent.externalAsnId}${fxValuation ? `; ${fxValuation.narration}` : ''}`,
            lines: [
              { accountCode: accounts.inventoryAccount, description: `Stock receipt: ${po.reference}`, debit: amount },
              { accountCode: accounts.transitAccount, description: `Stock receipt: ${po.reference}`, credit: amount },
            ],
          }
          // Keyed on the PO and the RECEIPT EVENT. What actually FENCES a replay is one line up:
          // the stock movement's own unique idempotency key refuses the second insert, the `continue`
          // skips the accumulation, and `receiptValueBase` never leaves zero — so this enqueue is not
          // reached at all. Measured, not assumed: making this key random left every arm of
          // tests/concurrency/wms-purchase-receipt-journal.concurrent.test.ts green, because no
          // reachable path enqueues twice for one receipt event. It is still keyed deterministically
          // and distinctly, because a key that COULD collide with the manual path's
          // `purchase-receipt:<poId>:<receiptRef>` would silently suppress a journal that is owed.
          // A genuinely NEW event booking a further quantity is a different receipt and correctly
          // gets its own key.
          const receiptIdempotencyKey = accountingPayloadKey(
            `wms-purchase-receipt:${poId}:${lockedEvent.id}`,
            payload,
          )
          const enqueued = await queueAccountingSyncTxWithOutcome(tx, {
            type: 'STOCK_RECEIPT',
            referenceType: 'PurchaseOrder',
            referenceId: poId,
            payload,
            idempotencyKey: receiptIdempotencyKey,
            // PIN THE LEDGER: the enqueue re-asks under the plugin-selection lock and refuses rather
            // than writing this row against a connector other than the one whose accounts are in the
            // payload above.
            connector: accountingConnector,
            // o3d-j625 r32 (merge with o3d-8f0p6 #713) — THE CHART THE CODES ABOVE CAME FROM.
            //
            // o3d-j625 r2 made `chartConnector` REQUIRED on every enqueue, so this call site had to name it
            // when the two branches met. It is `accountingConnector` because that is literally the argument
            // `accountsForPosting()` was given when this payload's account codes were read, a few lines up —
            // not a second resolution taken here, which is the divergence the requirement exists to close.
            chartConnector: accountingConnector,
          })
          // NO POST-ENQUEUE RE-READ ANY MORE, and the reason is measured rather than argued
          // (o3d-8f0p6 r4). r2 put one here and refused on a difference; r3 showed refusal was the
          // wrong instrument, and the lock above replaced it. The re-read was then kept for one round
          // as a "tripwire" that would supposedly fire if the lock were ever removed — and the
          // mutation that DELETES the re-read turned no arm red, while the mutation that deletes the
          // LOCK is caught by arm 10 on its own. So the re-read could not fail, was not what caught a
          // regression, and this repository's rule is that a check which cannot fail is not a
          // guarantee: it is deleted rather than believed. The lock is the guarantee; arm 10 is what
          // proves the lock holds.
          // 6oyu.4 (khdw): a receipt CREDITS the transit clearing account, draining goods-in-transit
          // into inventory, so the signed subledger delta is −amount. Recorded on the QUEUE'S OWN
          // decision (bcz9.4) rather than a second settings read, so the two can never disagree: a
          // journal that was not queued must not be mirrored, or the transit reconciliation would
          // report a GL/subledger gap that is really a bookkeeping artefact of this line.
          if (enqueued.queued) {
            await recordTransitSubledgerMovement(tx, {
              sourceType: 'STOCK_RECEIPT',
              sourceRef: poId,
              idempotencyKey: receiptIdempotencyKey,
              baseDelta: -amount,
              journalDate: payload.date,
            })
          } else {
            // o3d-ln2df: AND THE DECLINE IS RECORDED FOR REPORTING. `postingIsOwed` is applied where the
            // report is made, not here: a `not-configured` answer is not a debt and must stay silent, and
            // the whole ANSWER is what distinguishes it from `refused` — which is why this site takes the
            // `WithOutcome` variant of the enqueue rather than the boolean, exactly as
            // lib/domain/inventory/stock-adjustment-apply.ts and the other four reporting sites do.
            //
            // THE COMMIT/SKIP BEHAVIOUR IS UNCHANGED, deliberately: the book-in still commits (a retired
            // chart must not stop a warehouse receiving stock) and the transit mirror is still skipped (a
            // journal that was not queued must not be mirrored — o3d-bcz9.4). This only makes the refusal
            // REPORT what it did anyway, and what a human has to do about it.
            receiptPostingDeclines.push({ poId, poReference: po.reference, outcome: enqueued })
          }
        }
        // Switch landed_cost_floor_cogs_enabled: the floored supplier credit's journal follows these layers (target-state; see landed-floor-cogs.ts).
        // A book-in is never refused for it: with an account unmapped the credit stays in transit (reported after the commit) and a later receipt or
        // recalculation posts it.
        floorCogsResults.push(await reconcileLandedFloorCogsForWmsTx(tx, { poId, poReference: po.reference, at: new Date(), chart: accountingSettings }))
      }

      for (const [transferId, receiptLines] of receiptLinesByTransferId) {
        // Already held since step 2 (lockStockTransfers, above). This was the second
        // half of the cycle against `receiveTransfer`: by the time control reached
        // here the transaction held `wms_asn_line_maps`, so acquiring the transfer
        // row now is ASN→TRANSFER (6oyu.19 Codex r9).
        assertParentIsLocked(transferId, lockedTransferIds, 'stock_transfers')

        const transfer = await tx.stockTransfer.findUnique({
          where: { id: transferId },
          select: {
            id: true,
            reference: true,
            status: true,
            toWarehouseId: true,
            fromWarehouseId: true,
            completedAt: true,
            lines: {
              select: {
                id: true,
                productId: true,
                qty: true,
                qtyReceived: true,
                costLayerSnapshot: true,
              },
            },
          },
        })

        if (!transfer) {
          throw new Error(`Transfer ${transferId} not found for ASN ${lockedEvent.externalAsnId}`)
        }

        // 6oyu.19 (Codex round-7 HIGH-1): the same predicate the stock-sync
        // alignment path now uses, so the two ways an ASN brings units into stock
        // agree about which parent statuses make an ASN usable.
        if (!isTransferUsableForWmsReceipt(transfer.status)) {
          throw new Error(`Transfer ${transfer.reference} is not in transit for ASN ${lockedEvent.externalAsnId}`)
        }

        const lockedLineById = new Map(transfer.lines.map((line) => [line.id, line]))
        // 6oyu.19 (Codex r6): the snapshot offset used to be a local
        // `max(qtyReceived, qtyAccountedViaSnapshot)` computed here. Same intent,
        // but it was one of four different formulas for the same question across the
        // four paths that rebuild layers from a dispatch snapshot. It now comes from
        // the one definition, which also gets a line spanning SEVERAL ASNs right —
        // the local max silently under-counted that.
        const landedByLineId = await loadTransferLineLandedQty(tx, transfer.lines)
        const reconciledLines = receiptLines.map((receiptLine) => {
          const transferLine = lockedLineById.get(receiptLine.transferLineId)
          if (!transferLine) {
            throw new Error(`Transfer line ${receiptLine.transferLineId} not found on locked transfer ${transfer.reference}`)
          }

          const reconciled = reconcileBookedInQuantities({
            expectedQty: receiptLine.expectedQty,
            currentReceivedQty: receiptLine.currentReceivedQty,
            manualReceiptPool: requireManualReceiptPool(transferPools, receiptLine.asnLineMapId),
            lastProcessedReceivedQty: receiptLine.lastProcessedReceivedQty,
            qtyAccountedViaSnapshot: receiptLine.qtyAccountedViaSnapshot,
            qtyAccountedViaReceipt: receiptLine.qtyAccountedViaReceipt,
            allowOverReceipt: options.approveReview === true,
          })
          const excessQty = transferExcessByAsnLine.get(receiptLine.asnLineMapId) ?? 0

          return {
            ...receiptLine,
            qtyReceived: reconciled.qtyReceived,
            reconciledManualQty: reconciled.reconciledManualQty,
            coveredBySnapshotQty: reconciled.coveredBySnapshotQty,
            // The ordinary part is what the dispatch snapshot can cost; `excessQty` is costed from the source below.
            stockQtyToAdd: reconciled.stockQtyToAdd - excessQty,
            excessQty,
            newlyProcessedQty: reconciled.newlyProcessedQty,
            alreadyLanded: requireLandedQty(landedByLineId, transferLine.id),
          }
        }).filter((receiptLine) => receiptLine.qtyReceived > 0 || receiptLine.reconciledManualQty > 0)

        for (const receiptLine of reconciledLines) {
          const transferLine = lockedLineById.get(receiptLine.transferLineId)
          if (!transferLine) continue

          if (receiptLine.qtyReceived > 0) {
            if (receiptLine.stockQtyToAdd > 0) {
              const snapshotSlice = sliceTransferSnapshotForReceipt({
                snapshot: transferLine.costLayerSnapshot,
                alreadyLanded: receiptLine.alreadyLanded,
                qtyReceived: receiptLine.stockQtyToAdd,
              })
              const totalValueBase = snapshotSlice.reduce(
                (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
                toDecimal(0),
              )
              try {
                // The catch below keeps using `tx`, so the failing insert must not poison it
                // (o3d-slrn). Without the savepoint the P2002 aborts the transaction and the
                // `continue` runs straight into a 25P02.
                await withSavepoint(tx, () => tx.stockMovement.create({
                  data: {
                    type: 'TRANSFER_IN',
                    productId: transferLine.productId,
                    fromWarehouseId: null,
                    toWarehouseId: transfer.toWarehouseId,
                    qty: receiptLine.stockQtyToAdd,
                    ...buildStockMovementValueFieldsFromTotal({ qty: receiptLine.stockQtyToAdd, totalValueBase }),
                    note: `Received against ${transfer.reference} via Mintsoft webhook ${lockedEvent.externalAsnId}`,
                    referenceType: 'WmsAsnMap',
                    referenceId: asnMap.id,
                    idempotencyKey: wmsTransferInMovementKey({
                      asnLineMapId: receiptLine.asnLineMapId,
                      receiptEventId: lockedEvent.id,
                    }),
                  },
                }))
              } catch (error) {
                if (!isStockMovementIdempotencyConflict(error)) throw error
                continue
              }

              await tx.stockLevel.upsert({
                where: {
                  productId_warehouseId: {
                    productId: transferLine.productId,
                    warehouseId: transfer.toWarehouseId,
                  },
                },
                create: {
                  productId: transferLine.productId,
                  warehouseId: transfer.toWarehouseId,
                  quantity: receiptLine.stockQtyToAdd,
                  reservedQty: 0,
                },
                update: {
                  quantity: { increment: receiptLine.stockQtyToAdd },
                },
              })

              // 6oyu.19: this loop used to create the destination layer and call
              // copyCostLayerSourceLinesProportionally IGNORING its result, which is
              // 0 for an ordinary PO-derived source layer (it has no sourceLines of
              // its own). The layer was therefore left with no costLayerSourceLine,
              // so the revaluation exclusion removed these units from COGS while
              // propagation had nowhere to carry the delta. The shared helper makes
              // the link a postcondition, and the quantity too — this path increments
              // stock immediately above and has no balancing layer, so an entry the
              // helper declined would leave the booked-in units unlayered (Codex
              // round-4 HIGH).
              //
              // It REFUSES a snapshot entry whose unit cost is negative (Codex
              // round-5 HIGH, o3d-gd2f), creating nothing and aborting this
              // transaction rather than let the stock increment above commit alone.
              // Do NOT wrap this call in a try or a savepoint.
              //
              // It posts NOTHING to the ledger, by design (o3d-nrl4 PR B). A
              // landed-cost revaluation that landed while these units were in transit
              // already capitalised their share at revaluation time (DR Inventory /
              // CR Transit, capitaliseInTransitResidue); creating the layer from the
              // snapshot it rewrote owes nothing.
              //
              // `bookedQty` is `stockQtyToAdd`, the increment made immediately
              // above, and the helper's coverage postcondition is measured against
              // IT rather than against the slice (Codex round-8 HIGH-1). The two
              // differ whenever the dispatch snapshot has fewer unconsumed costed
              // units than the WMS has booked in, and this path has no balancing
              // step of its own, so the difference used to go on hand unlayered.
              // BALANCE_AT_ZERO_COST rather than REFUSE because the goods are
              // physically in the warehouse — refusing would fail a real receipt
              // that Mintsoft has already completed — and because the movement
              // written above already values them at the slice's total, i.e. it has
              // already priced the shortfall at zero.
              await recreateTransferCostLayersFromSnapshotSlice(
                tx,
                {
                  productId: transferLine.productId,
                  warehouseId: transfer.toWarehouseId,
                  transferLineId: transferLine.id,
                  contextLabel: `transfer ${transfer.reference} WMS receipt`,
                  bookedQty: receiptLine.stockQtyToAdd,
                  uncostedShortfall: 'BALANCE_AT_ZERO_COST',
                },
                snapshotSlice,
              )
            }

            if (receiptLine.excessQty > 0) {
              // APPROVED OVER-RECEIPT EXCESS: additional units moved from the SOURCE warehouse. Same writes as an
              // ordinary dispatch (TRANSFER_OUT + guarded stock decrement + strict FIFO consume) and an ordinary
              // receipt (TRANSFER_IN + stock increment + layers recreated from the consumed entries), in this one
              // transaction under the transfer and source stock-level locks taken above, so the source layer value
              // consumed equals the destination layer value created. The preflight proved the source can cover it.
              const excessQty = receiptLine.excessQty
              const outMovementKey = wmsTransferOverReceiptOutMovementKey({
                asnLineMapId: receiptLine.asnLineMapId,
                receiptEventId: lockedEvent.id,
              })
              let outMovementId: string
              try {
                const outMovement = await withSavepoint(tx, () => tx.stockMovement.create({
                  data: {
                    type: 'TRANSFER_OUT',
                    productId: transferLine.productId,
                    fromWarehouseId: transfer.fromWarehouseId,
                    toWarehouseId: null,
                    qty: excessQty,
                    note: `Over-receipt excess on ${transfer.reference} (ASN ${lockedEvent.externalAsnId}) moved from the source warehouse`,
                    referenceType: 'StockTransfer',
                    referenceId: transfer.id,
                    idempotencyKey: outMovementKey,
                  },
                  select: { id: true },
                }))
                outMovementId = outMovement.id
              } catch (error) {
                if (!isStockMovementIdempotencyConflict(error)) throw error
                continue
              }
              const decremented = await tx.stockLevel.updateMany({
                where: {
                  productId: transferLine.productId,
                  warehouseId: transfer.fromWarehouseId,
                  quantity: { gte: excessQty },
                },
                data: { quantity: { decrement: excessQty } },
              })
              if (decremented.count !== 1) {
                throw new Error(`Source warehouse no longer covers the over-receipt excess of ${excessQty} for ${receiptLine.sku} on ${transfer.reference}`)
              }
              const { consumed: excessConsumed } = await consumeFifoLayersStrict(tx, transferLine.productId, transfer.fromWarehouseId, excessQty)
              await tx.stockMovement.update({
                where: { id: outMovementId },
                data: buildStockMovementValueFieldsFromConsumed(excessConsumed, excessQty),
              })
              const excessSlice = excessConsumed.map((entry) => ({
                costLayerId: entry.costLayerId,
                qty: entry.qty,
                unitCostBase: entry.unitCostBase,
              }))
              const excessValueBase = excessSlice.reduce(
                (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
                toDecimal(0),
              )
              await tx.stockMovement.create({
                data: {
                  type: 'TRANSFER_IN',
                  productId: transferLine.productId,
                  fromWarehouseId: null,
                  toWarehouseId: transfer.toWarehouseId,
                  qty: excessQty,
                  ...buildStockMovementValueFieldsFromTotal({ qty: excessQty, totalValueBase: excessValueBase }),
                  note: `Over-receipt excess received against ${transfer.reference} via Mintsoft webhook ${lockedEvent.externalAsnId}, costed from the source warehouse`,
                  referenceType: 'WmsAsnMap',
                  referenceId: asnMap.id,
                  idempotencyKey: wmsTransferOverReceiptInMovementKey({
                    asnLineMapId: receiptLine.asnLineMapId,
                    receiptEventId: lockedEvent.id,
                  }),
                },
              })
              await tx.stockLevel.upsert({
                where: {
                  productId_warehouseId: {
                    productId: transferLine.productId,
                    warehouseId: transfer.toWarehouseId,
                  },
                },
                create: {
                  productId: transferLine.productId,
                  warehouseId: transfer.toWarehouseId,
                  quantity: excessQty,
                  reservedQty: 0,
                },
                update: {
                  quantity: { increment: excessQty },
                },
              })
              // Over-receipt excess: the slice is the source layers consumed just above, so the layers created here carry exactly that cost and the stock increment above is covered in full. REFUSE rather than BALANCE_AT_ZERO_COST: a shortfall would mean the strict consume returned fewer units than it was asked for, and the booking must then fail rather than invent zero-cost units. Do NOT wrap this call in a try or a savepoint. Like the ordinary receipt it posts NOTHING to the ledger: the units were costed from the source's own layers, so nothing is owed.
              await recreateTransferCostLayersFromSnapshotSlice(
                tx,
                {
                  productId: transferLine.productId,
                  warehouseId: transfer.toWarehouseId,
                  transferLineId: transferLine.id,
                  contextLabel: `transfer ${transfer.reference} WMS over-receipt excess`,
                  bookedQty: excessQty,
                  uncostedShortfall: 'REFUSE',
                },
                excessSlice,
              )
              touchedProductIds.add(transferLine.productId)
            }

            if (receiptLine.coveredBySnapshotQty > 0) {
              // Zero-qty movements are audit markers for quantities already
              // accounted by a prior snapshot; reports counting physical stock
              // movement should filter to qty > 0.
              await tx.stockMovement.create({
                data: {
                  type: 'WMS_RECEIPT_RECONCILIATION',
                  productId: transferLine.productId,
                  toWarehouseId: transfer.toWarehouseId,
                  qty: 0,
                  ...buildStockMovementValueFields({ qty: 0, unitCostBase: 0 }),
                  note: `Mintsoft snapshot already accounted for ${receiptLine.coveredBySnapshotQty} on ${transfer.reference}`,
                  referenceType: 'WmsAsnLineMap',
                  referenceId: receiptLine.asnLineMapId,
                },
              })
            }

            await tx.stockTransferLine.update({
              where: { id: transferLine.id },
              data: {
                // NOTE: for a transfer row with an excess the manual-receipt-pool identity (`qtyReceived - Σ lastProcessed`)
                // no longer holds exactly (lastProcessed rises by the excess, qtyReceived does not): tracked as a follow-up.
                // The excess is not part of the line's quantity (the dispatch never carried it); it is accounted on
                // the ASN line (`lastProcessedReceivedQty`) and on its own movements, which keeps the line's landed
                // quantity (the dispatch-snapshot offset) at or below `qty`.
                qtyReceived: { increment: receiptLine.qtyReceived - receiptLine.excessQty },
              },
            })

            touchedProductIds.add(transferLine.productId)
            auditReceiptLines.push({
              target: 'STOCK_TRANSFER',
              reference: transfer.reference,
              sku: receiptLine.sku,
              productId: transferLine.productId,
              warehouseId: transfer.toWarehouseId,
              qtyReceivedBefore: Number(transferLine.qtyReceived),
              qtyReceivedAfter: Number(transferLine.qtyReceived) + receiptLine.qtyReceived - receiptLine.excessQty,
              stockQtyAdded: receiptLine.stockQtyToAdd + receiptLine.excessQty,
              overReceiptExcessQty: receiptLine.excessQty,
              coveredBySnapshotQty: receiptLine.coveredBySnapshotQty,
            })
          }

          await tx.wmsAsnLineMap.update({
            where: { id: receiptLine.asnLineMapId },
            data: {
              qtyAccountedViaReceipt: { increment: receiptLine.newlyProcessedQty },
              lastProcessedReceivedQty: { increment: receiptLine.newlyProcessedQty },
              lastCallbackAt: now,
            },
          })
        }

        const updatedLines = await tx.stockTransferLine.findMany({
          where: { transferId },
          select: {
            id: true,
            qty: true,
            qtyReceived: true,
          },
        })
        // Completion is a LANDED-quantity question (6oyu.19 Codex r6): a line the
        // stock-sync alignment brought in has a qtyReceived of zero and is fully
        // accounted for all the same.
        const updatedLanded = await loadTransferLineLandedQty(tx, updatedLines)
        const allReceived = updatedLines.every((line) => isTransferLineFullyLanded(line.qty, requireLandedQty(updatedLanded, line.id)))
        if (allReceived) {
          await tx.stockTransfer.update({
            where: { id: transferId },
            data: {
              status: 'RECEIVED',
              completedAt: transfer.completedAt ?? now,
            },
          })
        }
      }

      const refreshedLines = await tx.wmsAsnLineMap.findMany({
        where: { asnMapId: asnMap.id },
        select: {
          expectedQty: true,
          lastProcessedReceivedQty: true,
        },
      })
      const asnClosed = refreshedLines.every((line) => bookedInLineIsComplete(Number(line.lastProcessedReceivedQty), Number(line.expectedQty)))
      const asnStatusAfter = asnClosed ? 'BOOKED_IN' : 'PARTIALLY_BOOKED_IN'

      await tx.wmsAsnMap.update({
        where: { id: asnMap.id },
        data: {
          status: asnClosed ? 'BOOKED_IN' : 'PARTIALLY_BOOKED_IN',
          lastCallbackAt: now,
          sloAlertedAt: null,
          ...(asnClosed ? { closedAt: now } : {}),
        },
      })

      if (actionableLines.length === 0) {
        await tx.wmsAsnLineMap.updateMany({
          where: { asnMapId: asnMap.id },
          data: { lastCallbackAt: now },
        })
      }

      // Per-event FX (step 3): goods that arrive after the order's bill settle that bill's FX difference against them (per receipt), in this
      // transaction, under the order row locks this book-in holds.
      // MED-3: and so does an order valued before a switch-off rollback, whose bills the switch still manages.
      for (const poId of [...purchaseFxReceivedPoIds].sort()) {
        const valuation = purchaseFxValuations.get(poId)
        if (!valuation && !(await purchaseFxOrderHasHistory(tx, poId))) continue
        const poReference = valuation?.poReference ?? (await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, select: { reference: true } })).reference
        purchaseBillFxResults.push({
          poId,
          poReference,
          result: await reconcilePurchaseBillFx(tx, { poId, connector: accountingConnector, syncEnabled: accountingSettings.syncEnabled, at: now }),
        })
      }

      await tx.wmsInboundReceiptEvent.update({
        where: { id: lockedEvent.id },
        data: {
          processedAt: now,
          processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.processed,
          nextRetryAt: null,
          deadLetteredAt: null,
          lastError: null,
          // MED-6: past the exchange-rate step, the episode of waits is over.
          fxWaitStartedAt: null,
          fxWaitCount: 0,
        },
      })

      return {
        duplicate: false,
        pending: false,
        productIds: Array.from(touchedProductIds),
        auditLines: auditReceiptLines,
        asnMapId: asnMap.id,
        asnStatusBefore: asnMap.status as string,
        asnStatusAfter,
        // o3d-btiw — THE OTHER QUANTITY, MADE VISIBLE RATHER THAN DISCARDED. IMS books in what the
        // warehouse has booked into ITS stock (`QuantityBooked`), because that is the figure the WMS
        // stock-sync alignment reconciles against; goods that have ARRIVED but are not yet booked in
        // are deliberately NOT credited. That is the right call, but it is not a number to throw
        // away: without this list, "the warehouse has 10 of these and IMS has 6" is a fact only
        // Mintsoft holds. A partial book-in is normal, so it is reported rather than blocking.
        arrivedNotYetBookedIn: candidateLines
          .filter((line) => line.remoteArrivedQty != null && line.remoteArrivedQty > line.currentRemoteReceivedQty)
          .map((line) => ({
            asnLineMapId: line.id,
            externalAsnLineId: line.externalAsnLineId,
            sku: line.sku,
            arrivedAtWarehouseQty: line.remoteArrivedQty,
            bookedIntoStockQty: line.currentRemoteReceivedQty,
            basis: line.remoteQuantityBasis,
          })),
      }
    }, STOCK_TX_OPTIONS)

    // ─── o3d-ln2df: A DECLINED RECEIPT JOURNAL IS REPORTED, WITH WHAT IMS COMMITTED AND THE REMEDY ───
    //
    // THE DEFECT THIS CLOSES. The enqueue's answer gated the transit mirror and was then dropped. On a
    // decline the book-in committed, the mirror was skipped, and the facade's own
    // `recordRefusalAsOutstanding` raised an inbox row — but that row carried NO `committed` and NO
    // `remedy`, because both come from the CALLER through `reportPostingNotQueued`. The operator got a
    // refusal with no statement of what IMS did anyway and no instruction, which is precisely what rule 3
    // of lib/domain/accounting/enqueue-outcome.ts exists to provide. Every other site that commits local
    // state over a declined posting reports — the manual receipt, return and bill
    // (app/actions/purchase-orders.ts), app/actions/manufacturing.ts,
    // lib/domain/inventory/stock-adjustment-apply.ts, lib/domain/purchasing/landed-cost-service.ts and
    // lib/connectors/woocommerce/sync/order-import.ts — and this one was the exception.
    //
    // AND WHY IT MATTERS MORE HERE THAN AT SOME OF THOSE SITES: on a refusal this path CONSUMES the
    // book-in event and nothing re-attempts the journal, so the posting is not merely late. Stock is
    // credited, cost layers are laid, there is no STOCK_RECEIPT journal and no transit subledger row, and
    // nothing in IMS will ever post them. It is also invisible to the transit reconciliation, because a
    // posting that never happened is absent from BOTH sides of that comparison and the window ties out
    // exactly (the trap recorded at movement-cogs-relevance.ts:291-295).
    //
    // GATED ON `postingIsOwed`, so a `not-configured` answer stays silent: with no connector that posts
    // this type there is no GL counterpart to owe. `refused` and `hand-post-deferred` are owed and are
    // reported.
    await reportLandedFloorCogsResults(floorCogsResults)
    for (const decline of receiptPostingDeclines) {
      if (!postingIsOwed(decline.outcome)) continue
      await reportPostingNotQueued({
        entityType: 'PURCHASE_ORDER',
        entityId: decline.poId,
        action: 'stock_receipt_journal_not_queued',
        // The same kind the manual receipt's STOCK_RECEIPT refusal uses: nothing re-attempts this
        // posting, so the row is closed by an operator marking it handled rather than by clearing itself.
        kind: 'stock_receipt_journal',
        posting: `the stock receipt journal for PO ${decline.poReference}`,
        // WHAT ACTUALLY STANDS IN IMS on this path, named specifically rather than borrowed from the
        // manual receipt: the goods are booked in and the stock movements and cost layers are committed.
        committed:
          'the goods are booked in from the WMS ASN and the stock movements and cost layers are committed '
          + 'in IMS',
        remedy:
          'Goods-in-transit has NOT been drained into inventory in the ledger, and nothing in IMS will '
          + 'post this journal later — the book-in event has been consumed. Post the journal by hand, then '
          + 'Mark as handled.',
        outcome: decline.outcome,
        metadata: {
          reference: decline.poReference,
          externalAsnId: event.externalAsnId,
          wmsInboundReceiptEventId: event.id,
          chartConnector: accountingConnector,
        },
      })
    }

    for (const entry of purchaseBillFxResults) await reportPurchaseFxVarianceNotQueued(entry.poId, entry.poReference, entry.result)

    // Reported only for the layers this book-in actually laid (a replay or a refused path leaves the map empty).
    for (const report of creditFloorReports) {
      if (report.entries.size === 0) continue
      await logFlooredLandedCredit({
        purchaseOrderId: report.poId,
        context: `PO ${report.poReference} Mintsoft book-in ${event.externalAsnId}`,
        entries: [...report.entries.values()],
      })
    }

    if (processed.duplicate) {
      return {
        status: 'duplicate',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
      }
    }

    if (processed.reviewRequired) {
      await endFxWaitEpisode(event.id)
      await logActivity({
        entityType: 'SYNC',
        entityId: event.id,
        tag: 'sync',
        action: 'mintsoft_booked_in_review_required',
        level: 'WARNING',
        description: `Mintsoft ASN booked-in webhook ${event.externalAsnId} requires manual review`,
        metadata: {
          externalAsnId: event.externalAsnId,
          warnings: processed.dryRun.warnings,
          lineWarnings: lineWarningDetails(processed.dryRun),
          ...(processed.refusalReasons ? { refusalReasons: processed.refusalReasons } : {}),
        },
        resolveUser: false,
      })
      return {
        status: 'requires_review',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
        dryRun: processed.dryRun,
        ...(processed.refusalReasons ? { refusalReasons: processed.refusalReasons } : {}),
      }
    }

    if (processed.pending) {
      const pendingReason = normalizePendingReason(processed.pendingReason ?? `ASN ${event.externalAsnId ?? 'unknown'} is not mapped yet`)
      await endFxWaitEpisode(event.id)
      if (processed.heldUnknownAsn) {
        await markEventUnknownAsnHeld(event.id, event, pendingReason)
        if (shouldEmitWarning(`mintsoft-booked-in-unknown-asn-held:${event.id}`)) await logActivity({
          entityType: 'SYNC',
          entityId: event.id,
          tag: 'sync',
          action: 'mintsoft_booked_in_unknown_asn_held',
          level: 'WARNING',
          description: `Mintsoft booked-in webhook for ASN ${event.externalAsnId}: the ASN is not known to IMS while ASN creation is held, so it may have been made by hand in the warehouse's system. The receipt is not processed and the event waits (it is not dead-lettered).`,
          metadata: { externalAsnId: event.externalAsnId },
          resolveUser: false,
        })
        return {
          status: 'pending',
          eventId: event.id,
          externalAsnId: event.externalAsnId,
          reason: pendingReason,
        }
      }
      await markEventPending(event.id, event, pendingReason)
      return {
        status: 'pending',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
        reason: pendingReason,
      }
    }

    let stockEnqueue: 'failed' | 'held' | undefined
    if (processed.productIds.length > 0) {
      // SO-to-PO pegging: units the book-in just landed on a purchase-order line go to the order pegged to it first.
      // Best-effort and IMS-internal; a no-op for products nothing is pegged on. The oldest-first remainder is the sweep's, as before.
      const { allocatePeggedOrdersForProducts } = await import('@/lib/fulfillment/peg-allocator')
      const pegPass = await allocatePeggedOrdersForProducts(processed.productIds, { source: 'wms_booked_in', referenceId: event.id, referenceLabel: `WMS booked-in ${event.externalAsnId}` })
      if (pegPass.errors > 0) console.error(`[peg-pass] ${pegPass.errors} pegged order(s) failed to allocate after the WMS book-in (each is in the activity log; the reallocation sweep retries)`)
      try {
        await enqueueStockSync(processed.productIds, 'IMS_CHANGE')
      } catch (error) {
        console.error(error)
        stockEnqueue = classifyStockEnqueueFailure(error)
      }
    }

    // MED-5: an order whose goods were laid at the table rate while Xero sync is on and Xero holds no prepayment with its reference.
    for (const valuation of purchaseFxValuations.values()) await reportPurchaseFxFallback(valuation, `WMS ASN ${event.externalAsnId}`)

    const arrivedNotYetBookedIn = ('arrivedNotYetBookedIn' in processed && processed.arrivedNotYetBookedIn) || []
    await logActivity({
      entityType: 'SYNC',
      entityId: event.id,
      tag: 'sync',
      action: 'mintsoft_booked_in_processed',
      // o3d-btiw: goods sitting at the warehouse that IMS has deliberately not booked in are a
      // WARNING, not a silent detail — it is the one reading this fix declines to act on.
      ...(arrivedNotYetBookedIn.length > 0 ? { level: 'WARNING' as const } : {}),
      description: arrivedNotYetBookedIn.length > 0
        ? `Processed Mintsoft ASN booked-in webhook ${event.externalAsnId} — ${arrivedNotYetBookedIn.length} line(s) have arrived at the warehouse but are not yet booked into its stock, so IMS has not booked them either`
        : `Processed Mintsoft ASN booked-in webhook ${event.externalAsnId}`,
      metadata: {
        externalAsnId: event.externalAsnId,
        productCount: processed.productIds.length,
        ...(arrivedNotYetBookedIn.length > 0 ? { arrivedNotYetBookedIn } : {}),
      },
      resolveUser: false,
    })
    if ('auditLines' in processed && processed.auditLines) {
      await recordWmsMutationEvent({
        connector: 'mintsoft', direction: 'INBOUND', action: 'booked_in_receipt', outcome: 'SUCCEEDED',
        // Keyed to the ASN map (Codex r2: the webhook event id under
        // entityType ASN broke timeline lookups by ASN id).
        entityType: 'ASN', entityId: processed.asnMapId, externalId: event.externalAsnId,
        summary: `Booked-in webhook applied for ASN ${event.externalAsnId} — ${processed.auditLines.length} line(s) received`,
        before: { asnStatus: processed.asnStatusBefore },
        after: { asnStatus: processed.asnStatusAfter, lines: processed.auditLines, webhookEventId: event.id },
        triggeredBy: 'webhook',
      })
    }

    return {
      status: 'processed',
      eventId: event.id,
      externalAsnId: event.externalAsnId,
      productIds: processed.productIds,
      ...(stockEnqueue ? { stockEnqueue } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Mintsoft booked-in processing failed'
    if (isWmsLoginRefusal(error)) {
      await markEventLoginRefused(event.id, event, message)
      // One warning per event per hour: the retry is spaced, but an operator needs to see it, not a row per try.
      if (shouldEmitWarning(`mintsoft-booked-in-key-expired:${event.id}`)) await logActivity({
        entityType: 'SYNC',
        entityId: event.id,
        tag: 'sync',
        action: 'mintsoft_booked_in_key_expired',
        level: 'WARNING',
        description: `Mintsoft key expired, run a manual sync to refresh it. Booked-in processing for ASN ${event.externalAsnId} is waiting and will retry; it has not been counted as a failed attempt.`,
        metadata: { externalAsnId: event.externalAsnId },
        resolveUser: false,
      })
      return {
        status: 'failed',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
        error: message,
        loginRefused: true,
      }
    }
    // MED-4: a purchase FX refusal that is only "the answer is not available yet" (Xero unreadable or out of request budget, no fx_rates rate, a blank
    // mapping) waits like a login refusal: it learned nothing about the event, so it must not spend the 8-attempt ladder and dead-letter a receipt that
    // is perfectly processable once Xero answers. Real ambiguity falls through to the counted failure below.
    // MED-C: an episode of such waits is CAPPED (FX_WAIT_EPISODE_CAP): past it the event fails like any other refusal, with a durable WARNING, so goods
    // never wait for ever on an answer that is not coming.
    const waitingOnFx = isTransientPurchaseFxRefusal(error)
    const fxWait = waitingOnFx ? await recordFxWait(event.id, event) : null
    // Another run finished, failed or parked the event while this one was working: that outcome stands, and this run writes nothing over it.
    if (waitingOnFx && !fxWait) {
      console.warn(`[mintsoft-booked-in] event ${event.id}: exchange-rate wait not recorded, another run moved the event on`)
      return {
        status: 'failed',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
        error: message,
        transientFxRefusal: true,
      }
    }
    // MED-6: a failure for any other reason ends the episode of waits (a capped episode stays: its retries keep counting until the event gets past).
    if (!fxWait) await endFxWaitEpisode(event.id)
    if (fxWait?.firstCapped) {
      await logActivity({
        entityType: 'SYNC',
        entityId: event.id,
        tag: 'sync',
        action: 'mintsoft_booked_in_fx_wait_capped',
        level: 'WARNING',
        description: `Booked-in processing for ASN ${event.externalAsnId} has waited on the purchase exchange rate ${fxWait.waits} times since `
          + `${fxWait.startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC and now counts as a failed attempt; the goods are NOT in stock. ${message}`,
        metadata: { externalAsnId: event.externalAsnId, waits: fxWait.waits, waitingSince: fxWait.startedAt.toISOString() },
        resolveUser: false,
      })
    }
    if (fxWait && !fxWait.capped) {
      await markEventLoginRefused(event.id, event, message)
      if (shouldEmitWarning(`mintsoft-booked-in-fx-waiting:${event.id}`)) await logActivity({
        entityType: 'SYNC',
        entityId: event.id,
        tag: 'sync',
        action: 'mintsoft_booked_in_fx_waiting',
        level: 'WARNING',
        description: `Booked-in processing for ASN ${event.externalAsnId} is waiting on the purchase exchange rate and will retry in ${LOGIN_REFUSED_RETRY_DELAY_MS / 60_000} minutes; it has not been counted as a failed attempt. ${message}`,
        metadata: { externalAsnId: event.externalAsnId },
        resolveUser: false,
      })
      return {
        status: 'failed',
        eventId: event.id,
        externalAsnId: event.externalAsnId,
        error: message,
        transientFxRefusal: true,
      }
    }
    await markEventFailed(event.id, event, message)
    await logActivity({
      entityType: 'SYNC',
      entityId: event.id,
      tag: 'sync',
      action: 'mintsoft_booked_in_failed',
      level: 'ERROR',
      description: `Mintsoft ASN booked-in processing failed: ${message}`,
      metadata: {
        externalAsnId: event.externalAsnId,
      },
      resolveUser: false,
    })
    await recordWmsMutationEvent({
      connector: 'mintsoft', direction: 'INBOUND', action: 'booked_in_receipt', outcome: 'FAILED',
      // The ASN map may not be resolvable on failure — key by external ASN id
      // only and carry the webhook event id in the payload (Codex r2).
      entityType: 'ASN', entityId: null, externalId: event.externalAsnId,
      summary: `Booked-in webhook processing failed for ASN ${event.externalAsnId}`,
      after: { webhookEventId: event.id },
      error: message,
      triggeredBy: 'webhook',
    })
    return {
      status: 'failed',
      eventId: event.id,
      externalAsnId: event.externalAsnId,
      error: message,
    }
  }
}
