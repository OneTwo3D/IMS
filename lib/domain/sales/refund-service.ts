import { logActivity } from '@/lib/activity-log'
import { readLiveCaseReceipts } from '@/lib/domain/returns/case-receipts'
import { operatorRefundBesideCases, recordRefundBesideCases } from '@/lib/domain/returns/outside-refunds'
import { restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { loadFreeCaseReturnedUnits } from '@/lib/domain/returns/case-returned-units'
import { businessDateYmd } from '@/lib/business-date'
import { ordersWithOrderLevelUnearnedReversal, reportAllocatedBelowZero } from '@/lib/domain/accounting/allocated-close'
import { shareLockOrderTaxRates } from '@/lib/tax/writable-tax-rate'
import { mintRequiredDocumentNumber } from '@/lib/domain/numbering/mint'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { giftCardAdvice, giftCardAdviceText, giftCardDiscountRefusal } from '@/lib/domain/sales/gift-card-refund-rules'
import { liveRemovalCreditNotes, shortfallFreeForNewRemovalCredit } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { resolveWarrantyCostAccount } from '@/lib/domain/accounting/warranty-coupons'
import { isRegisteredAccountingConnector, type AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { Prisma, type AccountingSyncType } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import type { AccountingSettings } from '@/lib/accounting'
import { resolveSalesLineTaxType } from '@/lib/accounting/reverse-charge'
import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { isMissingStoredFxRateError, resolveStoredFxRateToBase } from '@/lib/currencies/stored-document-rate'
import { copyCostLayerSourceLinesProportionally } from '@/lib/cost-layers'
import {
  parseCostLayerSnapshot,
  recordedPostedBasis,
  reduceSnapshotByCostLayer,
  reduceSnapshotByQty,
  reduceSnapshotTailByQty,
  refundRelievedEntriesByAllocation,
  splitSnapshotByRefunds,
  serializeCostLayerSnapshot,
  sumCostLayerSnapshot,
  sumCostLayerSnapshotQty,
  sumPostedCostLayerSnapshot,
  takeFromSnapshotEntries,
  type CostLayerSnapshotEntry,
} from '@/lib/cost-layer-snapshots'
import { eas182RefundFigures } from '@/lib/domain/accounting/eu-vat-credit-note'
import { readPaidUnits } from '@/lib/domain/returns/case-paid-units'
import { manualRefundStatusRefusal } from '@/lib/domain/sales/refund-status-rule'
import { findPostedSalesInvoiceSync } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { CANCELLED_ORDER_CREDIT_NOTES_OFF_REFUSAL, CANCELLED_ORDER_NO_INVOICE_REFUSAL, CANCELLED_ORDER_PARK_GONE_REFUSAL, findOrderUnfinishedCancelledRefund, overCreditRefusal, readParkedRefundGross, CANCELLED_ORDER_PARK_NO_AMOUNT_REFUSAL, unfinishedRefundBlocksRecordingMessage, CANCELLED_ORDER_REFUND_REFUSAL, findUnfinishedCancelledRefund, settleCancelledInvoiceTask, unfinishedCancelledRefundMessage } from '@/lib/domain/sales/cancelled-order-refund'
import { priorRefundedTax } from '@/lib/domain/sales/refund-182-prior-tax'
import { addMoney, currencyMinorUnits, multiplyMoney, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { parseLateCostShares } from '@/lib/domain/accounting/group-b-late-cost-transit'
import { groupBWillCostDispatched } from '@/lib/domain/accounting/daily-batch-group-b-lock'
import { isDeferralMarkCleared } from '@/lib/domain/accounting/revenue-deferral-state'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { resolveUnearnedReversal } from '@/lib/domain/sales/refund-unearned-remainder'
import { refundDispositionForStatus } from '@/lib/domain/sales/refund-disposition'
import {
  REVERSAL_STAGING_NOT_STAGED,
  REVERSAL_STAGING_STAGED,
  reversalRecordVerdict,
} from '@/lib/domain/sales/refund-reversal-record'
import { WAITING_REFUND_JOURNAL_UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { isWaitingRefund } from '@/lib/domain/sales/refund-staging-pending'
import { REFUND_ROOM_ORDER_SELECT, refundLimits, refundLimitsOfOrder } from '@/lib/domain/sales/refund-limits'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING, isRefundAwaitingPayment, wasRefundHeldForPayment } from '@/lib/domain/sales/refund-payment-hold'
import { REFUND_ORDER_STAMP_SELECT, heldUnearnedReversalKey, keepOrderStampsForWaitingRefunds, markRefundSettledTx, parseRefundHeldEntries, refundHeldEntries } from '@/lib/domain/sales/refund-held-entries'
import { REFUND_PARK_MANUAL_RESOLUTION_HINT } from '@/lib/domain/sales/refund-manual-resolution'
import { exceedsNetPaidForeign, findGrossOverPaidBalance, findOverAllocatedRefundTarget, invalidQuantityRefusal, nonSaleRowRefusal, overAllocatedRefundTargetMessage, publicRefundLineRefusal, refundAllowancePart, refundRoundingAllowance } from '@/lib/domain/sales/refund-target-balances'
import { orderDiscountReversal, refundableBase, refundableNet } from '@/lib/domain/sales/refund-line-net'
import { discountSplitEntryTaxType, parseDiscountTaxSplit } from '@/lib/domain/sales/discount-tax-split'
import { refreshedDiscountSplit } from '@/lib/domain/sales/discount-tax-split-codes'
import { couponShapeUnresolvedRefusal, resolveOrderCouponShape } from '@/lib/domain/accounting/coupon-discount-shape'
import { postedAwareRateIndex, postedCodesAmbiguityRefusal, postedDiscountTaxType, postedHeaderDiscountTaxType, postedShippingTaxType, postedTaxTypeByLineId, readPostedInvoiceRecord, readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { planSplitDiscountReversal } from '@/lib/domain/sales/discount-tax-split-plan'
import { hasImportedWooLink, type ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'
import { resolveRefundScheme } from '@/lib/domain/sales/refund-scheme-posting'
import {
  RATE_EPSILON,
  chargedShippingMoney,
  chargedShippingSnapshot,
  creditNoteLineTaxTypeResolver,
  creditNotePostedNet,
  postedCreditNoteAggregateCheck,
  postedCreditNoteTotalCheck,
  priceRefundTaxIdentity,
  priceSnapshottedTaxIdentity,
  orderDiscountReversalRateRefusal,
  type PostedCreditNoteLeg,
} from '@/lib/domain/sales/refund-posted-tax-identity'
import { scheduleRefundReservationReleaseOutbox, scheduleRefundUnmatchedWarningOutbox, isRefundReleaseEligible, hasUnmatchedSaleRefund } from '@/lib/domain/sales/refund-reservation-release-outbox'
import { calculateCoverageByLine, type FulfillmentRequirement } from '@/lib/products/fulfillment-coverage'
import {
  FulfillmentGraphDepthError,
  FulfillmentGraphExpansionError,
  FulfillmentGraphSnapshotError,
  loadFulfillmentProductGraph,
} from '@/lib/products/kit-fulfillment'
import {
  FulfillmentRequirementSnapshotError,
  hasFulfillmentRequirementSnapshot,
  lineFulfillmentRequirements,
} from '@/lib/products/fulfillment-requirement-snapshot'
import {
  isStockMovementIdempotencyConflict,
  refundInboundMovementKey,
  saleDispatchMovementKey,
} from '@/lib/domain/inventory/stock-movement-idempotency'
import { buildStockMovementValueFields } from '@/lib/domain/inventory/stock-movement-value'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import {
  createReturnExpectationTx,
  readReturnsInTransitEnabled,
  settleReturnExpectationTx,
  type ReturnExpectationTransitLink,
} from '@/lib/domain/sales/return-expectation'
import {
  allocationOpenBalance,
  allocationOpenBalanceFromSources,
  assertedJournalRemedy,
  cappedAllocationCredit,
  describeJournalRowState,
  isAssertedJournalRefusal,
  GROUP_B_RELIEF_UNPROVED_MARKER,
  BLOCKING_REASONS_END,
  REASON_SEPARATOR,
  ASSERTED_SETTLED_CLAUSE,
  journalRowProvesAmount,
  journalRowMayStillSettle,
  journalsMayStillSettle,
  proveAllocationDebitPosting,
  proveJournalPosting,
  unprovedJournalClause,
} from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { journalNetMovement, journalNetsReadable, unearnedReversalDebit } from '@/lib/domain/accounting/journal-account-nets'
import { LEDGER_STANDING_SELECT, ledgerStanding, rowsThatMayHaveReachedLedger, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { findDurableShadowRecords, shadowRecordNamesSyncLog } from '@/lib/domain/outbound-shadow/durable-evidence'
import { withSavepoint } from '@/lib/db/savepoint'
import { clearOrderAllocatedReversalRefusals, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { lockSalesOrder, lockStockLevels } from '@/lib/domain/sales/allocation-service'

export const REFUND_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }
export { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { activeRefundParkWhere } from '@/lib/domain/sales/refund-park-recovery'
import { isShopRefundSettledOutside } from '@/lib/domain/sales/refund-settled-outside'
import { preShippedByLine, readPreShippedUnits } from '@/lib/domain/wms/pre-shipped'
import { amountsCoverUnshippedGoods, closingGross, countedStoreCredit, grossRoundingShortfall, netRoundingShortfall, orderRefundTotals, ownRoundingGross, uncountedStoreCreditReason } from '@/lib/domain/sales/refund-remaining'
import { readRefundClosingFacts, refundLineRates } from '@/lib/domain/sales/refund-closing-facts'
import { schemeClosingGross } from '@/lib/domain/sales/refund-scheme-closing'
import { readRefundMoneyPaidBack } from '@/lib/domain/sales/refund-money-split'
import { raiseWmsOperatorTask, refundCoversGoodsQuery, refundNoteQuery, warehouseOrderRef } from '@/lib/domain/wms/operator-tasks'
import { SHOP_REFUND_CONNECTOR, raiseShopRefundTask, refreshShopRefundSplits } from '@/lib/domain/sales/shop-refund-tasks'
import { returnExchangeRefusals } from '@/lib/domain/sales/return-exchange'
import { storeCreditCreditNoteNumber, type RefundParityFactsInput } from '@/lib/domain/sales/refund-cn-parity'
import { findRestockedInboxesToAdopt, loadFreeLoggedReturnUnits, raiseAdoptionReclassTask, type InboxAdoption } from '@/lib/domain/sales/return-restock-cost'
import { pendingDeletionError } from '@/lib/domain/accounting/document-delete-pending'

/**
 * Deliberate call-site boundary for this number-shaped refund service contract.
 * Do not treat this as Decimal-internal arithmetic.
 */
function refundBoundaryNumber(value: DecimalInput): number {
  return toDecimal(value).toNumber()
}

const REFUND_RETURN_SOURCE_ERROR_TAG = 'RefundReturnSourceError'

class RefundReturnSourceError extends Error {
  readonly _tag = REFUND_RETURN_SOURCE_ERROR_TAG

  constructor(message: string) {
    super(message)
    this.name = REFUND_RETURN_SOURCE_ERROR_TAG
  }
}

function isRefundReturnSourceError(error: unknown): error is Error {
  const seen = new WeakSet<object>()
  let current = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const candidate = current as { _tag?: unknown; name?: unknown; cause?: unknown }
    if (candidate._tag === REFUND_RETURN_SOURCE_ERROR_TAG || candidate.name === REFUND_RETURN_SOURCE_ERROR_TAG) {
      return true
    }
    current = candidate.cause
  }
  return false
}

function refundReturnSourceErrorMessage(error: unknown): string {
  const seen = new WeakSet<object>()
  let current = error
  let fallbackMessage: string | null = null
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const candidate = current as { _tag?: unknown; name?: unknown; message?: unknown; cause?: unknown }
    const message = typeof candidate.message === 'string' && candidate.message.trim()
      ? candidate.message
      : null
    if ((candidate._tag === REFUND_RETURN_SOURCE_ERROR_TAG || candidate.name === REFUND_RETURN_SOURCE_ERROR_TAG) && message) {
      return message
    }
    fallbackMessage ??= message
    current = candidate.cause
  }
  return fallbackMessage ?? 'Refund return source validation failed'
}

export type RefundServiceClient = Prisma.TransactionClient | typeof db

type ShipmentLineCostSnapshotSource = {
  id: string
  costLayerSnapshot: Prisma.JsonValue | null
}

export type RefundReturnRow = {
  productId: string
  qty: number
  refundLineId?: string | null
  unitCostBase?: DecimalInput
  poLineId?: string | null
  sourceCostLayerId?: string | null
  /** The shipment the unit shipped on (set by the fallback builder), so its value can be booked per shipment. */
  shipmentId?: string | null
  /** The order line the unit shipped on was a warranty replacement line (decided from the line, not the refund line). */
  warranty?: boolean
}

export type RefundRequestLine = {
  lineId?: string | null
  productId: string | null
  description: string
  qty: number
  totalForeign?: number | null
  totalBase: number
  lineKind?: 'sale' | 'shipping' | 'discount'
  /**
   * Set by the SERVER only, on the discount reversal of an order whose discount tax was apportioned across its line rates (SalesOrder.discountTaxSplit): the rate whose share this line reverses
   * and the code it posts under (its rate's own, the reverse-charge swap already applied by the line it mirrors). A caller's discount line is refused before this is ever read.
   */
  discountTaxIdentity?: { taxRateId: string; accountingTaxType: string | null; reverseCharge: boolean; /** The rate the order's discount share was charged at (a fraction). */ rate: number }
  /**
   * o3d-w00 (Codex r7 #1): the VAT the SOURCE OF THIS REFUND states it returned on this very line, in
   * the order's currency, against `totalForeign` as its net.
   *
   * WooCommerce states it on every refunded line — `line_items[].total_tax` and
   * `shipping_lines[].total_tax` — so a refund arriving from a storefront does not have to derive what
   * this money bore from anything: it is stated, and restating it is what the credit note has to do.
   * That statement is what the posted-VAT fence checks the posting identity's price against, and it
   * needs no accounting-tax-code mapping of its own to produce.
   *
   * Absent, the fence falls back to the ORDER's own snapshot for this target (the linked line's
   * net/VAT, or the shipping residue). Never inferred from a rate — a rate is what is being checked.
   *
   * PROVENANCE-BEARING: it can only ever WEAKEN the fence (it replaces the order's own figure), so the
   * server-action layer accepts it from internal sync callers only.
   */
  chargedTaxForeign?: number | null
}

/**
 * o3d-w00 (Codex r4 #2): what a caller that CONVERTED a gross figure believes each target will post
 * under. `vatRate` is the rate the gross was divided by, as a fraction string; the identity and its
 * price are both re-checked under the order lock before anything is created.
 */
export type RefundExpectedTaxIdentity = {
  /** The order line this covers, or null for the unlinked shipping target. */
  lineId: string | null
  lineKind: 'sale' | 'shipping'
  accountingTaxType: string
  reverseCharge: boolean
  vatRate: string
}

export type ChargebackOrderLine = {
  lineId: string
  productId: string | null
  description: string
  qty: number
  totalBase: number
}

/**
 * Full-order chargeback refund lines (scjz.70 / .42a foundation): every sale line
 * at its REMAINING (un-refunded) quantity and proportional remaining value, PLUS
 * any remaining shipping charge as a shipping-kind line (null product) so the
 * whole order's recognised revenue — goods AND shipping — is unwound. A chargeback
 * refunds everything not already refunded. Lines/shipping fully refunded already are
 * dropped; a zero-qty order line contributes nothing.
 *
 * Values are kept at 4dp to match the Decimal(18,4) sales/refund columns — rounding
 * to cents here would understate the credit-note total and could zero out small
 * lines while still consuming their quantity (Codex). Pure (no IO) so the line
 * selection is unit-testable; the caller passes the result to createSalesOrderRefund
 * with `chargeback: true`.
 */
export function buildChargebackRefundLines(input: {
  lines: readonly ChargebackOrderLine[]
  priorRefundedQtyByLineId?: Record<string, number>
  priorRefundedBaseByLineId?: Record<string, number>
  shipping?: { totalBase: number; priorRefundedBase?: number; description?: string }
  // scjz.71: the order-level discount to MIRROR. The original invoice never scales the
  // product lines for an order discount — it posts each line at full value and adds the
  // discount as a SEPARATE negative line to the discount account at the order-default
  // tax type (see invoices.ts). To reverse the invoice exactly, emit the same: full
  // goods + a negative discount line. The caller passes this only when a discount
  // account is configured (otherwise the invoice posted no discount line at all).
  discount?: { totalBase: number; description?: string }
}): RefundRequestLine[] {
  const priorQty = input.priorRefundedQtyByLineId ?? {}
  const priorBase = input.priorRefundedBaseByLineId ?? {}
  const saleLines = input.lines.flatMap((line): RefundRequestLine[] => {
    const remainingQty = Math.max(0, line.qty - (priorQty[line.lineId] ?? 0))
    // Remaining VALUE is tracked independently of quantity (Codex): prior refunds may
    // be non-proportional — e.g. a price-only (qty:0) adjustment or 1/4 units refunded
    // for ≠25% of the line value — so derive it from the prior refunded base, not a
    // qty fraction, or the chargeback under-reverses / trips the order-total guard.
    const remainingBase = roundQuantity(subtractMoney(line.totalBase, priorBase[line.lineId] ?? 0), 4)
    // Mirror createSalesOrderRefund's line filter (qty > 0 OR totalBase > 0).
    if (remainingQty <= 0 && remainingBase.lte(0)) return []
    return [{
      lineId: line.lineId,
      productId: line.productId,
      description: line.description,
      qty: remainingQty,
      totalBase: Math.max(0, remainingBase.toNumber()),
      lineKind: 'sale',
    }]
  })

  // Clamp to >= 0: an amount-only/ad-hoc prior refund (no sales line) can push
  // priorRefundedBase above the order's shipping, making the raw difference
  // negative. Left unclamped it would *inflate* targetGoodsTotal below (subtracting
  // a negative) and over-credit the customer. targetNetTotalBase already nets out
  // every prior refund, so a fully-refunded shipping leg simply contributes 0 here.
  const remainingShipping = input.shipping
    ? roundQuantity(subtractMoney(input.shipping.totalBase, input.shipping.priorRefundedBase ?? 0), 4)
    : toDecimal(0)
  const remainingShippingClamped = remainingShipping.lt(0) ? toDecimal(0) : remainingShipping

  if (remainingShippingClamped.gt(0)) {
    saleLines.push({
      lineId: null,
      productId: null,
      description: input.shipping?.description ?? 'Shipping',
      qty: 0,
      totalBase: remainingShippingClamped.toNumber(),
      lineKind: 'shipping',
    })
  }

  // Mirror the invoice's separate order-discount line: a NEGATIVE line that the
  // credit-note staging posts to the discount account at the order-default tax type.
  // This reverses the discount account exactly (rather than spreading the discount
  // across the goods), so standard + zero-rated goods with any order discount tie out.
  const discountBase = input.discount ? roundQuantity(toDecimal(input.discount.totalBase), 4) : toDecimal(0)
  if (discountBase.gt(0)) {
    saleLines.push({
      lineId: null,
      productId: null,
      description: input.discount?.description ?? 'Order discount',
      qty: 0,
      totalBase: discountBase.neg().toNumber(),
      lineKind: 'discount',
    })
  }

  return saleLines
}

export type CreatedRefundLine = {
  id: string
  lineId: string | null
  productId: string | null
  description: string
  qty: number
  unitPriceForeign: number
  unitPriceBase: number
  totalForeign: number
  totalBase: number
  lineKind: 'sale' | 'shipping' | 'discount'
  // The VAT identity resolved at refund creation (o3d-w00). NULL for legacy rows created before the
  // snapshot existed; the credit-note poster falls back to its prior prediction only then.
  accountingTaxType?: string | null
  reverseCharge?: boolean | null
}

// Reconstruct a CreatedRefundLine from a PERSISTED refund line for an idempotent replay (o3d-w00 #4).
// Prefer the persisted lineKind + tax snapshot so a duplicate delivery posts identically to the first
// attempt, instead of re-inferring the kind (which turned a monetary-only 'sale' line into 'shipping')
// and re-predicting the tax type. Fall back to the historical inference ONLY for legacy rows whose
// lineKind is NULL, keeping the same base (salesOrderLineId) the replay sites used before.
function reconstructReplayLine(line: {
  id: string
  salesOrderLineId: string | null
  productId: string | null
  description: string
  qty: Prisma.Decimal
  unitPriceForeign: Prisma.Decimal
  unitPriceBase: Prisma.Decimal
  totalForeign: Prisma.Decimal
  totalBase: Prisma.Decimal
  lineKind: string | null
  accountingTaxType: string | null
  reverseCharge: boolean | null
}): CreatedRefundLine {
  const totalBase = refundBoundaryNumber(line.totalBase)
  return {
    id: line.id,
    lineId: line.salesOrderLineId ?? null,
    productId: line.productId,
    description: line.description,
    qty: refundBoundaryNumber(line.qty),
    unitPriceForeign: refundBoundaryNumber(line.unitPriceForeign),
    unitPriceBase: refundBoundaryNumber(line.unitPriceBase),
    totalForeign: refundBoundaryNumber(line.totalForeign),
    totalBase,
    lineKind: (line.lineKind as 'sale' | 'shipping' | 'discount' | null)
      ?? (line.salesOrderLineId != null ? 'sale' : (totalBase < 0 ? 'discount' : 'shipping')),
    accountingTaxType: line.accountingTaxType,
    reverseCharge: line.reverseCharge,
  }
}

export type RefundAccountingSyncRequest = {
  type: AccountingSyncType
  referenceType: string
  referenceId: string
  payload: Record<string, unknown>
  idempotencyKey?: string
  /**
   * o3d-i0o6 r3 (Codex HIGH 1) — THE LEDGER THIS POSTING WAS RECKONED AGAINST, IF ONE WAS.
   *
   * Staging can establish a fact about a SPECIFIC connector — that the A2 debit this credit reverses
   * posted there, against that connector's account codes — and the hand-off that queues the request
   * runs later, outside that transaction, through an enqueue that resolves "the active connector"
   * for itself. Between the two, a switch makes the proof and the write about two different ledgers:
   * the credit is queued where the debit never stood, using the account codes of where it did.
   *
   * Carrying the connector ON THE REQUEST is what closes that, because the request is the only thing
   * that crosses the gap — it is persisted to `accountingRetrySyncs` and replayed by the retry, so
   * the pin has to live here rather than in a variable the retry path never sees.
   *
   * Absent means UNPINNED, which is the right answer for every posting whose staging proved nothing
   * about a connector (the credit note, the COGS reversal): those keep the active-connector
   * resolution they have always had.
   */
  connector?: AccountingConnectorId
  /**
   * o3d-j625 — THE CONNECTOR WHOSE CHART THE ACCOUNT CODES IN `payload` CAME FROM.
   *
   * A DIFFERENT FACT FROM `connector` ABOVE, and the two are not interchangeable. `connector` is a
   * PROOF: this credit reverses a debit that was established to stand in those books, and it buys the
   * o3d-i0o6 r8 lock-held fence. This is a statement about the PAYLOAD: `settings.inventoryAccount`,
   * `settings.cogsAccount`, `settings.unearnedRevenueAccount` and `settings.allocatedInventoryAccount`
   * on the journal lines below are ONE connector's codes, read once at staging.
   *
   * Carried on the request for the same reason the pin is: the request is the only thing that crosses
   * the gap to the hand-off, and it is persisted to `accountingRetrySyncs` and replayed by the retry —
   * so a journal staged against one chart and retried a week later must still be routed to that
   * connector's queue, or refused, rather than written into whatever is active when someone presses
   * retry.
   *
   * THREE STATES, AND ALL THREE ARE DISTINCT (o3d-j625 r2, Codex HIGH 2):
   *
   *   an `AccountingConnectorId`  the chart these codes came from. Route the row through that
   *                          connector. (One id is registered today — o3d-remove-parked-connectors —
   *                          and a request persisted before that names an archived one, which is
   *                          exactly why this is a stored value and not a re-resolution.)
   *   `null`                 NOTHING WAS SWITCHED ON WHEN THE CODES WERE READ, so they are the
   *                          empty-string defaults. Write nothing — `not-configured`. This is a
   *                          POSITIVE STATEMENT and must survive the round trip through
   *                          `accountingRetrySyncs` as itself; collapsing it into the case below is
   *                          exactly the bug Codex HIGH 2 found, and its consequence is a row of empty
   *                          account codes queued to a connector that came on afterwards, with the
   *                          obligation ledger free to settle over it.
   *   absent                 a request PERSISTED BEFORE THIS FIELD EXISTED. Nothing here knows which
   *                          chart it was staged from, and both alternatives are wrong — resolving the
   *                          active connector is the original defect, and `null` claims the codes were
   *                          empty when they were not. The hand-off therefore REFUSES it, leaves the
   *                          obligation unmet, and says why (see `queueRefundAccountingActions`). It is
   *                          the only state that does not reach an enqueue at all.
   */
  chartConnector?: AccountingConnectorId | null
}

/**
 * o3d-6oyu.18: which of the two credit-note-raising paths already owns this order's
 * reversal, when the OTHER one is refused under the refund transaction's locks.
 *
 *  - `prior-refund`     a chargeback was refused because the order already carries a
 *                       refund (typically the WooCommerce refund webhook winning the
 *                       race). The remaining balance is ambiguous → manual handling.
 *  - `prior-chargeback` an ordinary refund was refused because the payment poller had
 *                       already charged the whole order back → a second credit note
 *                       would double-reverse it.
 *
 *  - `prior-removal-credit-note` (o3d-hqvrp.395) an ordinary or WooCommerce refund was refused because IMS had
 *                       already raised the credit note for a partial payment REMOVAL on this order: the
 *                       same money would be credited twice. The reverse case, a removal credit note
 *                       refused because the order already carries any other refund, is `prior-refund`.
 *  - `removal-already-credited` the removal record already has its credit note (the claim is taken under
 *                       this transaction's order lock, so a poller and a server action cannot both win).
 *
 * A conflict is NOT a failure to retry: the reversal is already recorded. Callers map
 * it to a clean no-op plus an operator-visible warning.
 */
export type RefundCreationConflict = 'prior-refund' | 'prior-chargeback' | 'prior-removal-credit-note' | 'removal-already-credited'

function removalConflict(conflict: RefundCreationConflict, conflictError: string): { conflict: RefundCreationConflict; conflictError: string } {
  return { conflict, conflictError }
}

/**
 * THE EXCHANGE HOOK OF A REFUND (Return exchanges). The refund transaction calls it twice, both under the order's row lock:
 *   check  - before anything is written: whether replacement lines may be added to the order now (null) or the operator-wording refusal (nothing is created).
 *   apply  - once the refund row exists: add the replacement lines linked to it, move the order's totals, queue the posted invoice's update. It returns the NET (ex-VAT) value it added to the order in the BASE currency,
 *            because the refund is classified full or partial against the order total AFTER the replacement lines are on it: a return that is refunded in full but replaced is a partial refund of a larger order,
 *            which keeps the order's demand, allocation and shipping alive (a fully refunded order holds none).
 * A throw from either rolls the whole refund back.
 */
export type ReturnExchangeHook = {
  check(tx: Prisma.TransactionClient): Promise<string | null>
  apply(tx: Prisma.TransactionClient, context: { refundId: string; creditNoteNumber: string }): Promise<{ addedNetBase: number }>
}

export const REFUND_UNRESOLVED_ACCOUNTING_REFUSAL = 'A previous refund on this order has unresolved accounting and must be retried before another refund can be created.'
export const STORE_CREDIT_SHOP_ORDER_REFUSAL = 'Store credit for a WooCommerce order is given in WooCommerce, not in IMS.'

/** Thrown inside the refund transaction to roll it back when a cancelled order's refund is refused after its rows were written. */
class CancelledOrderRefundError extends Error {}

/** Thrown inside the refund transaction to roll it back with an operator-wording message (the exchange would leave the order fully refunded). */
class ReturnExchangeRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReturnExchangeRefusedError'
  }
}

/**
 * The refunded sale units, in order-line units. `cancelledUnits` had not shipped; `returnedUnits` came back, or are booked as coming
 * back, and `adoptedUnits` of those the returns inbox had already booked into stock (the rest it had not). `unmatchedUnits` are on
 * lines with no product in IMS, so nothing is known about them.
 */
export type RefundUnitSplit = { cancelledUnits: number; returnedUnits: number; adoptedUnits: number; unmatchedUnits: number }

async function adoptedUnitsByProduct(tx: Prisma.TransactionClient, adoptions: readonly InboxAdoption[]): Promise<Map<string, number>> {
  const rows = await tx.wmsReturnsInbox.findMany({ where: { id: { in: adoptions.map((a) => a.inboxId) } }, select: { id: true, productId: true } })
  const byId = new Map(rows.map((row) => [row.id, row.productId]))
  const out = new Map<string, number>()
  for (const adoption of adoptions) {
    const productId = byId.get(adoption.inboxId)
    if (productId) out.set(productId, (out.get(productId) ?? 0) + adoption.qty)
  }
  return out
}

function refundUnitSplit(refundLines: readonly RefundRequestLine[], bookedUnshipped: readonly number[], adopted: readonly number[]): RefundUnitSplit {
  const split = { cancelledUnits: 0, returnedUnits: 0, adoptedUnits: 0, unmatchedUnits: 0 }
  for (const [index, line] of refundLines.entries()) {
    if (line.qty <= 0 || (line.lineKind ?? 'sale') !== 'sale') continue
    const cancelled = bookedUnshipped[index] ?? 0
    split.cancelledUnits += cancelled
    if (!line.productId) { split.unmatchedUnits += line.qty - cancelled; continue }
    split.returnedUnits += line.qty - cancelled
    split.adoptedUnits += adopted[index] ?? 0
  }
  const round = (value: number) => Math.max(0, Math.round(value * 1e4) / 1e4)
  return { cancelledUnits: round(split.cancelledUnits), returnedUnits: round(split.returnedUnits), adoptedUnits: round(split.adoptedUnits), unmatchedUnits: round(split.unmatchedUnits) }
}

export type CreateSalesOrderRefundResult =
  | { success: false; error: string; conflict?: RefundCreationConflict; quarantine?: true; /** Refused because more money would have been paid back than was paid for the order: that figure. */ moneyBackAboveTotal?: string; /** Refused because the order is cancelled (see cancelled-order-refund.ts). */ cancelledOrder?: true }
  | {
      success: true
      orderId: string
      totalBase: number
      refundFxRate: number
      createdRefund: { id: string }
      createdRefundLines: CreatedRefundLine[]
      /** Null for a refund that waits for its payment: it is numbered when the money is paid. */
      creditNoteNumber: string | null
      newStatus: 'REFUNDED' | 'PARTIALLY_REFUNDED'
      refundOrderRef: string
      so: {
        id: string
        externalOrderNumber: string | null
        orderNumber: string | null
        status: string
      }
      accountingSyncs: RefundAccountingSyncRequest[]
      accountingWarning?: string
      returnedRows: Array<{ productId: string; sku: string; qty: number }>
      /** A restock-at-once refund whose stock could not be booked: the goods are NOT in stock until the accounting retry books them. */
      returnStockNotBooked?: boolean
      /** Set where this refund took the last of the order and its figure with VAT is what was left of the order's total (`closingGross`). Stored nowhere. */
      closing?: { grossForeign: number; adjustmentForeign: number }
      /** What became of the refunded product units, in order-line units. Absent on a replay. */
      unitSplit?: RefundUnitSplit
      /** Returned units the returns inbox had already put into stock although this refund did not adopt them. */
      alreadyInStock?: Array<{ sku: string; qty: number }>
      /** A retry staged this refund before its own first attempt could: that retry owns the accounting flag and booked the stock. */
      stagedElsewhere?: true
      /** The refund waits for a journal of the order to post: `accountingWarning` is the waiting text, and nothing failed. */
      accountingWaiting?: true
      /** True when this is an idempotent replay of an already-recorded refund (duplicate
       *  external delivery), not a newly created one — callers skip one-time side effects. */
      replayed?: boolean
      /** o3d-67y: true when the order held stock reservations (OrderAllocation rows) at refund time, so the
       *  caller should run the immediate post-refund reservation release. Derived under the order lock from
       *  actual allocations, not lifecycle status. Undefined on a replay (the original refund scheduled it). */
      releaseEligible?: boolean
      /** o3d-67y: true when a positive-quantity sale refund line has no persisted sales-order-line link and a
       *  live residual reservation exists on a partial refund — the reservation cannot be safely released and
       *  the caller must surface it (a later shipment could include the refunded quantity). */
      releaseUnmatchedAnomaly?: boolean
    }

export type RetrySalesOrderRefundAccountingResult =
  /** `notWaiting`: there was nothing for this run to do (gone, discharged, or no longer waiting). */
  | { success: false; error: string; notWaiting?: true; waiting?: true }
  | {
      success: true
      orderId: string
      refundId: string
      refundOrderRef: string
      accountingSyncs: RefundAccountingSyncRequest[]
      returnedRows: Array<{ productId: string; sku: string; qty: number }>
    }

function canRunTransaction(
  client: RefundServiceClient,
): client is typeof db {
  return typeof (client as typeof db).$transaction === 'function'
}

async function runInTransaction<T>(
  client: RefundServiceClient,
  callback: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  // o3d-fpzhm: A COPY, NEVER THE SHARED OBJECT. A Prisma transaction client exposes `$transaction` at
  // runtime, so this takes the NESTED path when `client` is already a transaction (the staging transaction
  // calls it that way), and Prisma's `_transactionWithCallback` stamps `options.newTxId` ONTO THE OBJECT IT IS
  // GIVEN. Handed the module-level constant, every later top-level call in the process started with the id of
  // a transaction that had long since committed and failed with P2028 ("A start cannot be executed on a
  // committed transaction") - refund #2, a storefront replay and an accounting retry alike.
  return canRunTransaction(client)
    ? client.$transaction(callback, { ...REFUND_TX_OPTIONS })
    : callback(client)
}

async function lockCostLayers(
  tx: Prisma.TransactionClient,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM "cost_layers" WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`,
  )
}

/**
 * The return warehouse's stock rows are locked BEFORE any cost layer, in productId order: the order dispatch and transfers use (order, then
 * stock levels, then layers). A product the refund restocks gets its row created so it can be locked; another of the order's products is
 * only locked where it already has one.
 */
async function lockReturnStockLevels(
  tx: Prisma.TransactionClient,
  warehouseId: string,
  restockRows: ReadonlyArray<RefundReturnRow>,
  orderProductIds: ReadonlyArray<string>,
): Promise<void> {
  const restocked = new Set(restockRows.map((row) => row.productId))
  for (const productId of [...new Set([...restocked, ...orderProductIds])].sort()) {
    if (restocked.has(productId)) await tx.stockLevel.upsert({ where: { productId_warehouseId: { productId, warehouseId } }, create: { productId, warehouseId, quantity: 0, reservedQty: 0 }, update: { quantity: { increment: 0 } } })
    await lockStockLevels(tx, [productId], [warehouseId])
  }
}

function aggregateRefundReturnRows(
  rows: RefundReturnRow[],
): RefundReturnRow[] {
  const aggregated = new Map<string, RefundReturnRow>()

  for (const row of rows) {
    if (!row.productId || !Number.isFinite(row.qty) || row.qty <= 0) continue
    // Key by refundLineId when present so same-product refund lines keep
    // distinct movement keys; legacy callers without line ids retain the old
    // product-level aggregation behavior.
    const aggregateKey = refundReturnAggregateKey(row)
    const existing = aggregated.get(aggregateKey)
    if (existing) {
      if (existing.unitCostBase != null && row.unitCostBase != null) {
        const combinedQty = existing.qty + row.qty
        existing.unitCostBase = combinedQty > 0
          ? roundQuantity(
              toDecimal(existing.unitCostBase)
                .mul(existing.qty)
                .add(toDecimal(row.unitCostBase).mul(row.qty))
                .div(combinedQty),
              6,
            ).toFixed(6)
          : existing.unitCostBase
      } else if (existing.unitCostBase == null && row.unitCostBase != null) {
        existing.unitCostBase = row.unitCostBase
      }
      existing.qty += row.qty
      continue
    }
    aggregated.set(aggregateKey, { ...row })
  }

  return [...aggregated.values()]
}

// This key feeds SalesOrderRefund RETURN_INBOUND idempotency keys. Changing it
// requires considering existing stock_movements.idempotencyKey values.
function refundReturnAggregateKey(row: Pick<RefundReturnRow, 'productId' | 'refundLineId'>): string {
  return row.refundLineId ? `${row.productId}:${row.refundLineId}` : row.productId
}

export type ReturnCostSplit = Array<{ shipmentId: string; valueBase: string; /** The part of valueBase that came from warranty replacement lines (absent = none). */ warrantyValueBase?: string }>

/** The per-shipment value of returned units, with the warranty lines' part named. */
export function returnCostSplitOf(rows: ReadonlyArray<RefundReturnRow>): ReturnCostSplit {
  const byShipment = new Map<string, { value: Decimal; warranty: Decimal }>()
  for (const row of rows) {
    if (!row.shipmentId || row.unitCostBase == null) continue
    const cur = byShipment.get(row.shipmentId) ?? { value: toDecimal(0), warranty: toDecimal(0) }
    const v = multiplyMoney(row.qty, row.unitCostBase)
    cur.value = addMoney(cur.value, v)
    if (row.warranty === true) cur.warranty = addMoney(cur.warranty, v)
    byShipment.set(row.shipmentId, cur)
  }
  return [...byShipment].map(([shipmentId, v]) => ({ shipmentId, valueBase: roundQuantity(v.value, 6).toFixed(6), ...(v.warranty.gt(0) ? { warrantyValueBase: roundQuantity(v.warranty, 6).toFixed(6) } : {}) }))
}

/** Replaces the refund's return cost split (the per-shipment shares Group B still has to book). */
async function persistReturnCostSplit(
  tx: Prisma.TransactionClient,
  refundId: string,
  split: ReturnCostSplit,
): Promise<void> {
  await tx.salesOrderRefund.update({ where: { id: refundId }, data: { returnCostSplit: split as never } })
}

/**
 * Records, on the refund, which shipments the units it actually returned to stock (or, in transit, the units its return
 * expectation values) came from. Later refunds replay it (`buildRefundFallbackReturnRows`), so a unit staging took from
 * one shipment is never priced again from that shipment.
 *
 * It records what was CLAIMED, not what is later received: an in-transit return that arrives short or long is cleared
 * against the expectation by the receipt/write-off flow, and the per-line caps already count the refund's quantity, so
 * the shipment record stays the refund's claim. Re-pricing it on receipt would move cost between refunds that have
 * already been valued and journaled.
 */
async function persistReturnShipmentQty(
  tx: Prisma.TransactionClient,
  refundId: string,
  rows: ReadonlyArray<RefundReturnRow>,
): Promise<void> {
  const byKey = new Map<string, { shipmentId: string; productId: string; qty: number }>()
  for (const row of rows) {
    if (!row.shipmentId || !(row.qty > 0)) continue
    const key = `${row.shipmentId}|${row.productId}`
    const entry = byKey.get(key) ?? { shipmentId: row.shipmentId, productId: row.productId, qty: 0 }
    entry.qty += row.qty
    byKey.set(key, entry)
  }
  await tx.salesOrderRefund.update({ where: { id: refundId }, data: { returnShipmentQty: [...byKey.values()] as never } })
}

/**
 * Books a refund's inbound stock from the staged rows reconciled with the fallback rows. It runs in the CALLER's transaction, the one that
 * creates the refund or records its staged journals, so a failed restock never leaves accounting to release for stock that was not booked.
 */
async function restockRefundReturnTx(
  tx: Prisma.TransactionClient,
  params: { refundId: string; warehouseId: string; stagedRows: ReadonlyArray<RefundReturnRow>; fallbackRows: ReadonlyArray<RefundReturnRow> },
): Promise<Array<{ productId: string; sku: string; qty: number }>> {
  // Staged (journaled shipments) and fallback (the rest) rows are reconciled per source shipment, so a refund
  // spanning both restocks every unit once; the Group B split keeps only the fallback-restocked shares.
  const reconciled = reconcileStagedAndFallbackReturnRows(params.stagedRows, params.fallbackRows)
  if (params.stagedRows.length > 0) await persistReturnCostSplit(tx, params.refundId, reconciled.split)
  await persistReturnShipmentQty(tx, params.refundId, reconciled.rows)
  return applyReturnInboundStockTx(tx, {
    referenceType: 'SalesOrderRefund',
    referenceId: params.refundId,
    warehouseId: params.warehouseId,
    rows: reconciled.rows,
    note: 'Refund return',
  })
}

/** Takes the order lock. True while a refund that restocks at once has neither a return movement nor a record of what it restocked. */
async function refundRestockIsOwed(
  tx: Prisma.TransactionClient,
  refund: { id: string; orderId: string; returnWarehouseId: string | null; returnInTransit: boolean; chargeback: boolean; returnShipmentQty: Prisma.JsonValue },
): Promise<boolean> {
  if (!refund.returnWarehouseId || refund.chargeback || refund.returnInTransit || refund.returnShipmentQty != null) return false
  await lockSalesOrder(tx, refund.orderId)
  const booked = await tx.stockMovement.findMany({
    where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: refund.id },
    select: { id: true },
    take: 1,
  })
  return booked.length === 0
}

/** Whether the returns inbox (or a return scan) has put any unit of these products back for this order that no refund or document has claimed. */
async function warehouseRestockedAny(tx: Prisma.TransactionClient, orderId: string, rows: ReadonlyArray<RefundReturnRow>, restockedSince: Date): Promise<boolean> {
  for (const productId of new Set(rows.map((row) => row.productId))) {
    if (await findRestockedInboxesToAdopt(tx, { orderId, restockedSince, lines: [{ productId, qty: 0.000001 }] })) return true
  }
  return false
}

/** The refund's rows split into the units it takes over from returns-inbox arrivals (first rows first) and those it books in itself. */
function splitRowsByAdoption(rows: ReadonlyArray<RefundReturnRow>, adoptedByProduct: ReadonlyMap<string, number>): { adopted: RefundReturnRow[]; rest: RefundReturnRow[] } {
  const left = new Map(adoptedByProduct)
  const adopted: RefundReturnRow[] = []
  const rest: RefundReturnRow[] = []
  for (const row of rows) {
    const take = Math.min(left.get(row.productId) ?? 0, row.qty)
    if (take > 1e-6) {
      left.set(row.productId, (left.get(row.productId) ?? 0) - take)
      adopted.push({ ...row, qty: take })
    }
    const remaining = Math.round((row.qty - Math.max(0, take)) * 1e6) / 1e6
    if (remaining > 0) rest.push({ ...row, qty: remaining })
  }
  return { adopted, rest }
}

type ArrivalsBeforeRestock =
  | { kind: 'none' }
  /** The arrivals cover every unit: the refund books no stock and no COGS reversal of its own. */
  | { kind: 'adopted'; raiseReclass: () => Promise<unknown> }
  /** They cover some: the refund keeps its return warehouse, takes `adopted` over and books `rest` itself. */
  | { kind: 'partial'; adopted: RefundReturnRow[]; rest: RefundReturnRow[]; raiseReclass: () => Promise<unknown> }

/**
 * For a restock made after the refund committed: the warehouse may have put some or all of the goods back since. The refund adopts
 * those arrivals as creation does (no second stock-in, and staging posts no reversal for them) and books in only the rest.
 * Only arrivals restocked since the refund was created count: creation already decided about the earlier ones.
 * The caller raises the reclass task (`raiseReclass`) as the LAST step of its transaction: its activity-log entry is written
 * outside the transaction, so raised earlier it would outlive a retry that is then refused and rolled back.
 */
async function adoptArrivalsBeforeRestock(
  tx: Prisma.TransactionClient,
  params: { refundId: string; orderId: string; orderRef: string; creditNoteNumber: string | null; rows: ReadonlyArray<RefundReturnRow>; refundCreatedAt: Date },
): Promise<ArrivalsBeforeRestock> {
  const adoptions = await findRestockedInboxesToAdopt(tx, { orderId: params.orderId, lines: params.rows, restockedSince: params.refundCreatedAt, allowPartial: true })
  if (!adoptions?.length) return { kind: 'none' }
  await tx.salesOrderRefundInboxAdoption.createMany({ data: adoptions.map((a) => ({ refundId: params.refundId, inboxId: a.inboxId, qty: a.qty })) })
  const { adopted, rest } = splitRowsByAdoption(params.rows, await adoptedUnitsByProduct(tx, adoptions))
  if (rest.length === 0) {
    await tx.salesOrderRefund.update({ where: { id: params.refundId }, data: { returnWarehouseId: null, returnCostSplit: Prisma.DbNull } })
    await logAdoptedReturnsInbox(tx, { ...params, adoptions })
  } else {
    // The daily batch credits the returned cost of shipments it has not journaled from this split: the taken-over units must leave it.
    const split = returnCostSplitOf(rest)
    await tx.salesOrderRefund.update({ where: { id: params.refundId }, data: { returnCostSplit: split.length > 0 ? split as never : Prisma.DbNull } })
    await logAdoptedReturnsInbox(tx, { ...params, adoptions, bookedByRefund: rest.reduce((sum, row) => sum + row.qty, 0) })
  }
  const raiseReclass = () => raiseAdoptionReclassTask(tx, { refundId: params.refundId, orderId: params.orderId, orderRef: params.orderRef, adoptions, rows: adopted })
  return rest.length === 0 ? { kind: 'adopted', raiseReclass } : { kind: 'partial', adopted, rest, raiseReclass }
}

async function logAdoptedReturnsInbox(
  tx: Prisma.TransactionClient,
  params: { refundId: string; orderId: string; creditNoteNumber: string | null; adoptions: readonly InboxAdoption[]; /** Units the refund books in itself, when the arrivals cover only some. */ bookedByRefund?: number },
): Promise<void> {
  const units = (value: number) => Math.round(value * 1e4) / 1e4
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER', entityId: params.orderId, action: 'refund_adopted_returns_inbox', tag: 'sales', level: 'INFO',
      description: params.bookedByRefund
        ? `Refund ${params.creditNoteNumber ?? params.refundId} took over ${units(params.adoptions.reduce((sum, a) => sum + a.qty, 0))} unit(s) the warehouse had already restocked and booked in the remaining ${units(params.bookedByRefund)} unit(s) itself.`
        : `Refund ${params.creditNoteNumber ?? params.refundId} adopted ${params.adoptions.length} returns-inbox arrival(s) the warehouse had already restocked: no new stock, return expectation or stock-in-transit entry was created for those units.`,
      metadata: { refundId: params.refundId, adoptions: [...params.adoptions] },
    },
  })
}

class UnsettledJournalError extends Error {
  constructor() {
    super(WAITING_REFUND_JOURNAL_UNSETTLED)
  }
}

const LATE_ARRIVAL_PREFIX = 'The warehouse has restocked returned units of this order since the refund was recorded, '
/** The batch will journal the dispatch, and the retry that follows can take the arrivals over (see `adoptArrivalsBeforeRestock`). */
const LATE_ARRIVAL_WAITS_FOR_BATCH = withLedgerCheck(LATE_ARRIVAL_PREFIX
  + 'and the dispatch has not been through the nightly accounting batch yet. Nothing was booked, so no unit is counted twice. IMS finishes the refund by itself after the next batch; nothing needs doing.')
const LATE_ARRIVAL_UNMATCHED = withLedgerCheck(LATE_ARRIVAL_PREFIX
  + 'and IMS cannot match them to this refund. Nothing was booked, so no unit is counted twice. This cannot be finished in the app: check the order\'s return movements and contact support.')

/**
 * A refund whose journals were recorded while its restock failed (an earlier build ran them in separate transactions): books the missing stock
 * from the refund's own cost snapshot (what staging valued) before those journals are released.
 */
async function restockOwedRefundReturnTx(
  tx: Prisma.TransactionClient,
  refund: Parameters<typeof refundRestockIsOwed>[1] & { createdAt: Date; externalRefundId: number | null; lines: ReadonlyArray<{ id: string; costLayerSnapshot: Prisma.JsonValue | null }> },
  replayLines: CreatedRefundLine[],
  /** Set where no reversal is recorded yet: the order, to say whether the nightly batch will let a later retry finish. */
  waitingOrder?: { revenueDeferredDate: Date | null; inventoryAllocatedDate: Date | null; accountingInvoiceId: string | null },
): Promise<{ ok: true; returnedRows: Array<{ productId: string; sku: string; qty: number }> } | { ok: false; error: string }> {
  if (!(await refundRestockIsOwed(tx, refund))) return { ok: true, returnedRows: [] }
  const entries = refund.lines.flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot)
    .filter((entry) => entry.source === 'shipment')
    .map((entry) => ({ refundLineId: line.id, entry })))
  const layers = await tx.costLayer.findMany({ where: { id: { in: entries.map(({ entry }) => entry.costLayerId) } }, select: { id: true, productId: true, poLineId: true } })
  const layerById = new Map(layers.map((layer) => [layer.id, layer]))
  const shipmentLines = await tx.shipmentLine.findMany({ where: { id: { in: entries.flatMap(({ entry }) => entry.shipmentLineId ? [entry.shipmentLineId] : []) } }, select: { id: true, shipmentId: true } })
  const shipmentByLine = new Map(shipmentLines.map((line) => [line.id, line.shipmentId]))
  const stagedRows: RefundReturnRow[] = entries.flatMap(({ refundLineId, entry }) => {
    const layer = layerById.get(entry.costLayerId)
    if (!layer) return []
    return [{
      productId: layer.productId,
      qty: refundBoundaryNumber(entry.qty),
      refundLineId,
      unitCostBase: entry.unitCostBase,
      poLineId: layer.poLineId ?? null,
      sourceCostLayerId: entry.costLayerId,
      shipmentId: entry.shipmentLineId ? shipmentByLine.get(entry.shipmentLineId) ?? null : null,
    }]
  })
  if (stagedRows.length !== entries.length) throw new Error('A cost layer named by the refund\'s own cost snapshot no longer exists, so its returned stock cannot be booked')
  let fallbackRows: RefundReturnRow[] = []
  try {
    fallbackRows = await buildRefundFallbackReturnRows(tx, refund.orderId, replayLines, refund.id, { skipUnshipped: refund.externalRefundId != null })
  } catch (error) {
    if (stagedRows.length === 0 || !isRefundReturnSourceError(error)) throw error
  }
  if (await warehouseRestockedAny(tx, refund.orderId, [...stagedRows, ...fallbackRows], refund.createdAt)) {
    const batchToCome = waitingOrder != null && groupBWillCostDispatched(waitingOrder)
      && (await tx.shipment.count({ where: { orderId: refund.orderId, status: 'SHIPPED', shipmentJournalDate: null } })) > 0
    return { ok: false, error: batchToCome ? LATE_ARRIVAL_WAITS_FOR_BATCH : LATE_ARRIVAL_UNMATCHED }
  }
  return { ok: true, returnedRows: await restockRefundReturnTx(tx, { refundId: refund.id, warehouseId: refund.returnWarehouseId!, stagedRows, fallbackRows }) }
}

/**
 * Reconciles the STAGED return rows (the dispatch cost of JOURNALED shipments, from accounting staging) with the
 * FALLBACK rows (every returned unit, from the issued cost of each shipment) per source shipment, so a refund that
 * spans a journaled and a not-yet-journaled shipment restocks every unit once.
 *
 * Staged rows come first and carry their shipment's COGS reversal. For each (refund line, product) the fallback
 * rows add only what staging did not cover: the units of shipments the staged rows do not cover, capped by what
 * the fallback says was returned in total, so a unit is never restocked twice. Each fallback row keeps its own
 * shipment's issued cost. `split` is the cost of exactly those fallback-restocked units per shipment: the
 * shares Group B must still book, because no staged reversal covers them.
 */
export function reconcileStagedAndFallbackReturnRows(
  stagedRows: ReadonlyArray<RefundReturnRow>,
  fallbackRows: ReadonlyArray<RefundReturnRow>,
): { rows: RefundReturnRow[]; split: ReturnCostSplit } {
  const splitOf = returnCostSplitOf
  if (stagedRows.length === 0) return { rows: [...fallbackRows], split: splitOf(fallbackRows) }

  const lineKey = (row: RefundReturnRow) => `${row.refundLineId ?? ''}|${row.productId}`
  const stagedByLine = new Map<string, number>()
  const covered = new Map<string, number>()
  for (const row of stagedRows) {
    stagedByLine.set(lineKey(row), (stagedByLine.get(lineKey(row)) ?? 0) + row.qty)
    if (row.shipmentId) covered.set(`${lineKey(row)}|${row.shipmentId}`, (covered.get(`${lineKey(row)}|${row.shipmentId}`) ?? 0) + row.qty)
  }
  const fallbackByLine = new Map<string, number>()
  for (const row of fallbackRows) fallbackByLine.set(lineKey(row), (fallbackByLine.get(lineKey(row)) ?? 0) + row.qty)
  // What each line still owes after the staged units.
  const owed = new Map<string, number>()
  for (const [key, qty] of fallbackByLine) owed.set(key, Math.max(0, qty - (stagedByLine.get(key) ?? 0)))

  const added: RefundReturnRow[] = []
  for (const row of fallbackRows) {
    const key = lineKey(row)
    let take = row.qty
    if (row.shipmentId) {
      // Units of this shipment that staging already restocked are not restocked again (`owed` is already net of
      // them, so they do not draw it down).
      const shipmentKey = `${key}|${row.shipmentId}`
      const alreadyCovered = covered.get(shipmentKey) ?? 0
      const used = Math.min(alreadyCovered, take)
      covered.set(shipmentKey, alreadyCovered - used)
      take -= used
    }
    take = Math.min(take, owed.get(key) ?? 0)
    if (take <= 0.0000001) continue
    owed.set(key, (owed.get(key) ?? 0) - take)
    added.push({ ...row, qty: take })
  }
  return { rows: [...stagedRows, ...added], split: splitOf(added) }
}

/**
 * 6oyu.5: composite key for the ORIGINALLY-POSTED per-layer COGS of a shipment
 * line. Keyed by shipment line AND cost layer because the same cost layer can be
 * consumed by more than one shipment line and each carries its own dispatch-time
 * posted cost.
 */
export function postedShipmentUnitCostKey(shipmentLineId: string, costLayerId: string): string {
  return `${shipmentLineId}::${costLayerId}`
}

/**
 * 6oyu.5: value shipment-source refund snapshot entries at the ORIGINALLY-POSTED
 * COGS unit cost (from the immutable CogsEntry dispatch rows) instead of the
 * current cost-layer cost. Entries with no posted basis (legacy dispatches that
 * pre-date FIFO snapshots / CogsEntry rows) keep their existing unitCostBase so
 * the reversal degrades to the prior carrying-value behaviour rather than
 * dropping to zero. Pure so the reversal basis is unit-testable in isolation.
 */
export function applyPostedShipmentUnitCosts(
  entries: CostLayerSnapshotEntry[],
  postedUnitCostByKey: ReadonlyMap<string, number>,
): CostLayerSnapshotEntry[] {
  return entries.map((entry) => {
    if (!entry.shipmentLineId) return entry
    const posted = postedUnitCostByKey.get(postedShipmentUnitCostKey(entry.shipmentLineId, entry.costLayerId))
    return posted == null ? entry : { ...entry, unitCostBase: posted }
  })
}

/**
 * 6oyu.5: load the ORIGINALLY-POSTED per-layer COGS unit cost for each shipment
 * line, keyed by {@link postedShipmentUnitCostKey}. The source of truth is the
 * immutable CogsEntry rows written at dispatch (shipment-service.ts) — NOT the
 * shipment cost-layer snapshot NOR Shipment.cogsBatchAmount, both of which
 * landed-cost revaluation MUTATES in place to the CURRENT layer cost
 * (cost-layers.ts refreshShipmentCogsForCostLayerChange +
 * updateSnapshotsForCostLayerChange). Reversing a refund at this posted basis
 * leaves any post-dispatch revaluation delta in COGS for the refunded units, per
 * the 2026-07-12 finance decision (bd onetwo3d-ims-6oyu.5); the returned stock's
 * new inventory layer is valued on the same posted basis so the GL inventory leg
 * of the single-amount COGS_REVERSAL journal stays equal to the cost-layer
 * subledger (inventory GL/subledger reconciliation, invariants.ts).
 */
async function loadPostedShipmentUnitCosts(
  tx: Prisma.TransactionClient,
  shipmentLineIds: string[],
): Promise<Map<string, number>> {
  const totalsByKey = new Map<string, { qtyTotal: ReturnType<typeof toDecimal>; costTotal: ReturnType<typeof toDecimal> }>()
  for (const shipmentLineId of shipmentLineIds) {
    const movement = await tx.stockMovement.findUnique({
      where: { idempotencyKey: saleDispatchMovementKey(shipmentLineId) },
      select: {
        cogsEntries: {
          select: { costLayerId: true, qty: true, unitCostBase: true },
        },
      },
    })
    for (const entry of movement?.cogsEntries ?? []) {
      const key = postedShipmentUnitCostKey(shipmentLineId, entry.costLayerId)
      const totals = totalsByKey.get(key) ?? { qtyTotal: toDecimal(0), costTotal: toDecimal(0) }
      const qty = toDecimal(entry.qty)
      totals.qtyTotal = addMoney(totals.qtyTotal, qty)
      totals.costTotal = addMoney(totals.costTotal, multiplyMoney(qty, toDecimal(entry.unitCostBase)))
      totalsByKey.set(key, totals)
    }
  }
  const postedUnitCostByKey = new Map<string, number>()
  for (const [key, { qtyTotal, costTotal }] of totalsByKey) {
    // Qty-weighted mean posted unit cost; robust to a layer split across rows.
    if (qtyTotal.gt(0)) postedUnitCostByKey.set(key, refundBoundaryNumber(costTotal.div(qtyTotal)))
  }
  return postedUnitCostByKey
}

async function getShipmentLineCostSnapshot(
  tx: Prisma.TransactionClient,
  shipmentLine: ShipmentLineCostSnapshotSource,
): Promise<CostLayerSnapshotEntry[]> {
  const explicitSnapshot = parseCostLayerSnapshot(shipmentLine.costLayerSnapshot)
  if (explicitSnapshot.length > 0) return explicitSnapshot

  const movement = await tx.stockMovement.findUnique({
    where: { idempotencyKey: saleDispatchMovementKey(shipmentLine.id) },
    select: {
      cogsEntries: {
        orderBy: { createdAt: 'asc' },
        select: {
          costLayerId: true,
          qty: true,
          unitCostBase: true,
        },
      },
    },
  })
  return serializeCostLayerSnapshot(
    (movement?.cogsEntries ?? []).map((entry) => ({
      costLayerId: entry.costLayerId,
      qty: entry.qty,
      unitCostBase: entry.unitCostBase,
    })),
  )
}

/** A line's recipe cannot be read: its pin is unreadable, or the live kit graph it falls back to cannot be expanded. */
function isUnreadableRecipeError(error: unknown): boolean {
  return error instanceof FulfillmentRequirementSnapshotError
    || error instanceof FulfillmentGraphExpansionError
    || error instanceof FulfillmentGraphDepthError
    || error instanceof FulfillmentGraphSnapshotError
    || (error instanceof Error && error.message.startsWith('Circular kit structure'))
}

/** What one unit of a line is made of, or null when its recipe cannot be read. */
async function readLineRequirements(client: RefundServiceClient, line: Parameters<typeof lineFulfillmentRequirements>[0]) {
  if (!line.productId) return null
  try {
    const graph: Awaited<ReturnType<typeof loadFulfillmentProductGraph>> = hasFulfillmentRequirementSnapshot(line)
      ? new Map()
      : await loadFulfillmentProductGraph(client, [line.productId])
    return lineFulfillmentRequirements(line, graph)
  } catch (error) {
    if (!isUnreadableRecipeError(error)) throw error
    return null
  }
}

/**
 * o3d-zvec.21: build the stock rows a refund returns, from what SHIPPED.
 *
 * THE PER-LINE SPLIT (storefront refunds, `skipUnshipped`). A refunded quantity is split shipped-first,
 * the same order `consumeRefundLineQuantity` uses for the COGS/allocation reversal, so the stock side and
 * the accounting side can never disagree about which units are which:
 *
 *   restockable = min(refunded, shipped on that line and not already returned by an earlier refund)
 *   remainder   = refunded - restockable   -> UNSHIPPED: demand/reservation is released (post-commit,
 *                                              post-refund-release.ts via the in-tx outbox row) and NOTHING
 *                                              is restocked — those units never left, so nothing came back.
 *
 * A line with no shipped quantity at all therefore contributes NO row instead of throwing
 * "no shipment line exists" (which used to fail the whole refund, credit note included). The throw is kept
 * for the operator-recorded path: there the operator explicitly asked for stock to be returned, and a
 * refusal that names the remedy ("process as cash-only") is the right answer.
 *
 * This function does not decide WHEN shipped units come back; it only never invents units that did not
 * ship. Nothing here is read outside the order lock: callers build rows inside the refund transaction.
 */
export async function buildRefundFallbackReturnRows(
  client: RefundServiceClient,
  orderId: string,
  lines: Array<RefundRequestLine | CreatedRefundLine>,
  excludeRefundId?: string,
  options: {
    skipUnshipped?: boolean
    /**
     * Receives every part of a row that was NOT returned because the cost of the shipped units is unknown
     * (o3d-hqvrp.32). Only a storefront refund (`skipUnshipped`) parks: it is already issued in the
     * storefront, so it cannot be refused. The caller records the parked units visibly. An operator-recorded
     * refund never parks, it is refused.
     */
    parked?: Array<{ productId: string; qty: number; refundLineId: string | null }>
    /** Of a shop refund being recorded (not inserted yet): each line's units booked as unshipped, by index. Else the stored numbers are read. */
    bookedUnshipped?: readonly number[]
  } = {},
): Promise<RefundReturnRow[]> {
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      lines: {
        select: {
          id: true,
          productId: true,
          description: true,
          qty: true,
          totalBase: true,
          warrantyReplacement: true,
          fulfillmentRequirements: true,
        },
      },
      allocations: {
        select: {
          lineId: true,
          productId: true,
          qty: true,
        },
      },
      shipments: {
        where: { status: 'SHIPPED' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          lines: {
            select: {
              id: true,
              lineId: true,
              productId: true,
              qty: true,
              costLayerSnapshot: true,
            },
          },
        },
      },
      // EVERY earlier refund, in creation order (Codex r5): the allocation walk must replay each earlier
      // QUANTITY refund — including one that restocked nothing and so carries no return warehouse — or it
      // would hand that refund's units to the next one. `returnWarehouseId` says only whether stock came
      // back, and is used to debit stock, never to decide whether the refund consumed line quantity.
      refunds: {
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          returnWarehouseId: true,
          externalRefundId: true,
          chargeback: true,
          returnShipmentQty: true,
          // Units this refund took from returns-inbox arrivals: they came back, though the refund keeps no return warehouse.
          inboxAdoptions: { select: { qty: true, inbox: { select: { productId: true } } } },
          lines: {
            select: { id: true, productId: true, description: true, qty: true, totalBase: true, unitPriceBase: true, salesOrderLineId: true, bookedUnshippedQty: true },
          },
          // o3d-lqcjv: an in-transit refund writes no RETURN_INBOUND movement until its goods arrive; its return document is the record
          // of what it expects back, per refund line and component product.
          returnExpectation: { select: { lines: { select: { refundLineId: true, productId: true, qty: true } } } },
        },
      },
    },
  })
  if (!order) return []

  // Only refunds created BEFORE the one being built (the walk replays history; a later refund must not
  // consume the units this one is entitled to — the accounting retry rebuilds an OLD refund's rows).
  const priorRefunds: typeof order.refunds = []
  for (const refund of order.refunds) {
    if (excludeRefundId && refund.id === excludeRefundId) break
    priorRefunds.push(refund)
  }

  const lineById = new Map(order.lines.map((line) => [line.id, line]))
  const lineCandidatesByProduct = new Map<string, typeof order.lines>()
  for (const line of order.lines) {
    if (!line.productId) continue
    const existing = lineCandidatesByProduct.get(line.productId) ?? []
    existing.push(line)
    lineCandidatesByProduct.set(line.productId, existing)
  }

  const sourceRowsByLine = new Map<string, Map<string, number>>()
  const addSourceQty = (lineId: string, productId: string, qty: number) => {
    if (!Number.isFinite(qty) || qty <= 0) return
    const byProduct = sourceRowsByLine.get(lineId) ?? new Map<string, number>()
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + qty)
    sourceRowsByLine.set(lineId, byProduct)
  }

  for (const shipment of order.shipments) {
    for (const line of shipment.lines) {
      addSourceQty(line.lineId, line.productId, refundBoundaryNumber(line.qty))
    }
  }

  // HOW MANY COMPONENT UNITS ONE ORDERED UNIT OF A LINE IS: 1 for a plain line, else the line's pinned recipe. NEVER
  // shipped / ordered: on a partly shipped line that is the fraction shipped, so a refund of one unit returned 0.6 of one.
  // A component the recipe does not name (the line was shipped from a different one) keeps that ratio, having no factor.
  const isPlainSource = (line: { productId: string | null }, rows: ReadonlyMap<string, number>) =>
    rows.size === 1 && line.productId != null && rows.has(line.productId)
  // Resolved line by line, so that one line's unreadable recipe (a bad pin, a circular or too deep kit graph) never
  // fails a refund of another: such a line simply has no factors and keeps the shipped ratio.
  const requirementsByLine = new Map<string, ReturnType<typeof lineFulfillmentRequirements>>()
  for (const line of order.lines) {
    const rows = sourceRowsByLine.get(line.id)
    if (!line.productId || !rows || isPlainSource(line, rows)) continue
    const requirements = await readLineRequirements(client, line)
    if (requirements) requirementsByLine.set(line.id, requirements)
  }
  const unitsPerLineUnit = (line: (typeof order.lines)[number], rows: ReadonlyMap<string, number>, productId: string): number => {
    if (isPlainSource(line, rows)) return 1
    const factor = requirementsByLine.get(line.id)?.find((r) => r.productId === productId)?.factor.toNumber()
    return factor != null && factor > 0 ? factor : (rows.get(productId) ?? 0) / refundBoundaryNumber(line.qty)
  }

  // A SHOP refund cancelled its recorded units before they shipped: they are not returned goods, although the refund may also
  // return others. (A refund made in IMS with a warehouse returns everything it names, so its number is not taken off.)
  const cancelledByRefundLine = new Map<string, number>()
  for (const refund of order.refunds) {
    if (refund.externalRefundId == null || refund.chargeback) continue
    for (const refundLine of refund.lines) cancelledByRefundLine.set(refundLine.id, refundBoundaryNumber(refundLine.bookedUnshippedQty ?? 0))
  }

  const adoptedRowsOf = (refund: (typeof priorRefunds)[number]) => (refund.inboxAdoptions ?? []).flatMap((adoption) => (
    adoption.inbox.productId ? [{ productId: adoption.inbox.productId, qty: refundBoundaryNumber(adoption.qty) }] : []
  ))
  const priorReturnedByProduct = new Map<string, number>()
  for (const refund of priorRefunds) {
    for (const row of adoptedRowsOf(refund)) {
      // A refund that adopted SOME units and restocked the rest counts them all through its lines below.
      if (refund.returnWarehouseId && refund.lines.some((refundLine) => refundLine.productId === row.productId)) continue
      priorReturnedByProduct.set(row.productId, (priorReturnedByProduct.get(row.productId) ?? 0) + row.qty)
    }
    if (!refund.returnWarehouseId) continue // only refunds that actually returned stock debit the product cap
    for (const refundLine of refund.lines) {
      if (!refundLine.productId) continue
      priorReturnedByProduct.set(
        refundLine.productId,
        (priorReturnedByProduct.get(refundLine.productId) ?? 0) + Math.max(0, refundBoundaryNumber(refundLine.qty) - (cancelledByRefundLine.get(refundLine.id) ?? 0)),
      )
    }
  }

  const totalDispatchedByProduct = new Map<string, number>()
  for (const [, sourceRows] of sourceRowsByLine) {
    for (const [productId, qty] of sourceRows) {
      totalDispatchedByProduct.set(productId, (totalDispatchedByProduct.get(productId) ?? 0) + qty)
    }
  }

  const remainingReturnable = new Map<string, number>()
  for (const [productId, dispatched] of totalDispatchedByProduct) {
    const priorReturned = priorReturnedByProduct.get(productId) ?? 0
    remainingReturnable.set(productId, Math.max(0, dispatched - priorReturned))
  }

  // o3d-zvec.21 (Codex r1 #1): the product-wide cap above lets one line's refund consume ANOTHER line's
  // shipped units when two lines share a product (A orders 2 / ships 1, B ships 1: A's second refund took
  // B's unit although accounting books A's second unit as unshipped). So every row is ALSO capped against
  // the remaining shipped quantity of ITS OWN order line: dispatched on (line, component product) minus
  // what earlier refunds already returned against that line, converted to component units. A prior refund
  // line with no line link is attributed the way a new one without a link is: to the first line of that
  // product.
  const lineProductKey = (lineId: string, productId: string) => `${lineId}|${productId}`
  const remainingByLineProduct = new Map<string, number>()
  for (const [lineId, rows] of sourceRowsByLine) {
    for (const [productId, qty] of rows) remainingByLineProduct.set(lineProductKey(lineId, productId), qty)
  }
  // THE SAME LINE-CHOICE RULE as the return builder below and as the COGS split: `sortLinesForRefundLine`
  // (link, else price, else description, else first), walked line by line by `allocateRefundQtyAcrossLines`.
  // Attributing a prior refund anywhere else debits the wrong line's cap.
  const sortedCandidatesFor = (candidate: {
    lineId?: string | null
    productId: string
    description: string
    qty: DecimalInput
    totalBase: DecimalInput
    unitPriceBase?: DecimalInput | null
  }) => sortLinesForRefundLine(lineCandidatesByProduct.get(candidate.productId) ?? [], candidate)
  // What each line still has to refund, in LINE units: ordered minus what earlier refunds (replayed in
  // order through the same allocation) already took from it.
  const lineUnitsLeft = new Map<string, number>(order.lines.map((l) => [l.id, refundBoundaryNumber(l.qty)]))
  const priorAllocations = new Map<string, Array<{ line: (typeof order.lines)[number]; take: number }>>()
  for (const refund of priorRefunds) {
    for (const refundLine of refund.lines) {
      if (!refundLine.productId) continue
      priorAllocations.set(refundLine.id, allocateRefundQtyAcrossLines(
        sortedCandidatesFor({ ...refundLine, lineId: refundLine.salesOrderLineId, productId: refundLine.productId }),
        refundBoundaryNumber(refundLine.qty),
        lineUnitsLeft,
      ))
    }
  }
  // Units of each order line that have not been despatched: where cancelled units come from. Any despatched component holds its unit back.
  const unshippedRoom = new Map<string, number>(order.lines.map((line) => {
    const rows = sourceRowsByLine.get(line.id)
    const despatched = rows ? Math.max(0, ...[...rows].map(([productId, qty]) => {
      const perUnit = unitsPerLineUnit(line, rows, productId)
      return perUnit > 0 ? qty / perUnit : 0
    })) : 0
    return [line.id, Math.max(0, refundBoundaryNumber(line.qty) - despatched)]
  }))
  /** Takes a refund line's cancelled units off its share of each order line first; what is left of each share is what may come back. */
  const takeCancelled = (allocations: ReadonlyArray<{ line: (typeof order.lines)[number]; take: number }>, cancelled: number) => {
    let left = cancelled
    return allocations.map(({ line, take }) => {
      const cancelledHere = Math.max(0, Math.min(left, take, unshippedRoom.get(line.id) ?? 0))
      left -= cancelledHere
      unshippedRoom.set(line.id, (unshippedRoom.get(line.id) ?? 0) - cancelledHere)
      return { line, take: take - cancelledHere }
    })
  }
  for (const refund of priorRefunds) {
    for (const refundLine of refund.lines) {
      const allocations = priorAllocations.get(refundLine.id)
      if (allocations) priorAllocations.set(refundLine.id, takeCancelled(allocations, cancelledByRefundLine.get(refundLine.id) ?? 0))
    }
  }
  const debitAcross = (sortedLines: ReadonlyArray<{ id: string }>, productId: string, qty: number) => {
    let left = qty
    for (const line of sortedLines) {
      if (left <= 0) break
      const key = lineProductKey(line.id, productId)
      const available = remainingByLineProduct.get(key)
      if (available == null) continue
      const d = Math.min(left, available)
      remainingByLineProduct.set(key, available - d)
      left -= d
    }
  }
  const REFUND_MOVEMENT_LINE = /:line:([^:]+):warehouse:/
  for (const refund of priorRefunds) {
    // Adopted units are taken from the lines this refund's quantity was allocated to.
    const adoptedRows = adoptedRowsOf(refund)
    if (adoptedRows.length > 0) {
      const allocatedLines = refund.lines.flatMap((refundLine) => (priorAllocations.get(refundLine.id) ?? []).map((a) => a.line))
      for (const row of adoptedRows) debitAcross(allocatedLines, row.productId, row.qty)
    }
    if (!refund.returnWarehouseId) continue // restocked nothing: no stock to debit (its line units were replayed above)
    const refundLineById = new Map(refund.lines.map((refundLine) => [refundLine.id, refundLine]))

    // WHAT WAS ACTUALLY RETURNED is on record: one inbound movement per (refund line, COMPONENT product),
    // in component units, keyed with the refund line id. Subtracting that — not a conversion from the
    // refund line's own quantity — is what keeps a part-shipped KIT honest (Codex r2 HIGH B).
    //
    // DOCUMENTED RESIDUAL (Codex r4 HIGH 2, o3d-zvec.27): that record is a stock movement, and movement
    // retention can delete it. A refund line with no movement on record falls back to the estimate below (refund qty x
    // the line's recipe factor), which assumes every refunded unit came back. That can over-debit (the safe direction)
    // where a refunded unit had not shipped. The durable fix is to persist returned component quantities per refund
    // line outside retention.
    // o3d-lqcjv: an IN-TRANSIT refund's record is its return document (arrivals book against it, so its quantity already includes what
    // came in): read it instead of the movements, or a later partial refund of a part-shipped kit builds a second expectation for
    // components already on the first document.
    const recordRows: Array<{ refundLineId: string | undefined; productId: string; qty: number }> = refund.returnExpectation
      ? refund.returnExpectation.lines.map((l) => ({ refundLineId: l.refundLineId, productId: l.productId, qty: refundBoundaryNumber(l.qty) }))
      : (await client.stockMovement.findMany({
          where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: refund.id },
          select: { productId: true, qty: true, idempotencyKey: true },
        })).map((m) => ({ refundLineId: m.idempotencyKey?.match(REFUND_MOVEMENT_LINE)?.[1], productId: m.productId, qty: refundBoundaryNumber(m.qty) }))
    const attributedLineIds = new Set<string>()
    for (const movement of recordRows) {
      const refundLine = movement.refundLineId ? refundLineById.get(movement.refundLineId) : undefined
      if (!refundLine || !refundLine.productId) continue
      debitAcross(
        sortedCandidatesFor({ ...refundLine, lineId: refundLine.salesOrderLineId, productId: refundLine.productId }),
        movement.productId,
        movement.qty,
      )
      attributedLineIds.add(refundLine.id)
    }

    // A refund line with NO movement on record (a legacy refund, or one whose stock step has not run) is
    // estimated from the lines its quantity was allocated to, the conservative direction. Units this refund
    // adopted were debited above, so a line with no movement because its units were adopted is not debited twice.
    const adoptedUndebited = new Map<string, number>()
    for (const row of adoptedRows) adoptedUndebited.set(row.productId, (adoptedUndebited.get(row.productId) ?? 0) + row.qty)
    for (const refundLine of refund.lines) {
      if (!refundLine.productId || attributedLineIds.has(refundLine.id)) continue
      for (const { line: attributed, take } of priorAllocations.get(refundLine.id) ?? []) {
        const rows = sourceRowsByLine.get(attributed.id)
        const attributedLineQty = refundBoundaryNumber(attributed.qty)
        if (!rows || attributedLineQty <= 0) continue
        for (const productId of rows.keys()) {
          const estimate = take * unitsPerLineUnit(attributed, rows, productId)
          const adopted = Math.min(adoptedUndebited.get(productId) ?? 0, estimate)
          adoptedUndebited.set(productId, (adoptedUndebited.get(productId) ?? 0) - adopted)
          debitAcross([attributed], productId, estimate - adopted)
        }
      }
    }
  }

  // o3d-hqvrp.32: THE COST OF A RETURNED UNIT. A restocked unit must carry a cost layer, so each row below is
  // priced from the ISSUED cost of the units that shipped on its own order line: the dispatch snapshot (or, for
  // an older line, its dispatch CogsEntry rows) valued at the originally posted unit cost, in dispatch order,
  // after the units earlier refunds already took back. This does not depend on the shipment having been
  // journaled, the order being paid or accounting being on, which is what the staged snapshot does depend on.
  const costPool = await loadReturnCostPool(client, order.shipments)
  const consumedBeforeThisBuild = new Map<string, number>()
  for (const [lineId, rows] of sourceRowsByLine) {
    for (const [productId, dispatched] of rows) {
      const key = lineProductKey(lineId, productId)
      consumedBeforeThisBuild.set(key, Math.max(0, dispatched - (remainingByLineProduct.get(key) ?? 0)))
    }
  }

  const builtRows = lines.flatMap((line, lineIndex): Array<RefundReturnRow & { sourceLineId: string }> => {
    // Only a SALE line returns stock (a shipping or discount row is money only).
    if (!line.productId || line.qty <= 0 || (line.lineKind ?? 'sale') !== 'sale') return []
    const refundLineId = 'id' in line ? line.id : null

    const candidate = {
      lineId: line.lineId,
      productId: line.productId,
      description: line.description,
      qty: line.qty,
      totalBase: line.totalBase,
      unitPriceBase: 'unitPriceBase' in line ? line.unitPriceBase : null,
    }
    const sortedLines = sortedCandidatesFor(candidate)
    const sourceLine = line.lineId ? lineById.get(line.lineId) ?? null : sortedLines[0] ?? null

    if (!sourceLine) {
      throw new RefundReturnSourceError(
        `Cannot restock product ${line.productId} for refund: no matching sales order line exists on the original order.`,
      )
    }

    // o3d-zvec.21 (Codex r4 HIGH 1): a STOREFRONT refund is spread over the product's lines exactly as the
    // COGS split spreads it — sorted by the shared rule, line by line, each line absorbing at most what it
    // still has to refund, shipped-first within the line — and only the SHIPPED part of each line's share
    // becomes a return row, capped by that line's own remaining shipped quantity. A quantity-2 refund over
    // two shipped quantity-1 lines therefore returns both units, and a line's unshipped share is consumed
    // (released, not returned) before the walk moves on to the next line.
    if (options.skipUnshipped) {
      const walk = sortedLines.includes(sourceLine) ? sortedLines : [sourceLine, ...sortedLines]
      const rows: Array<RefundReturnRow & { sourceLineId: string }> = []
      const cancelled = options.bookedUnshipped?.[lineIndex] ?? (refundLineId ? cancelledByRefundLine.get(refundLineId) : undefined) ?? 0
      for (const { line: allocated, take } of takeCancelled(allocateRefundQtyAcrossLines(walk, line.qty, lineUnitsLeft), cancelled)) {
        const allocatedRows = sourceRowsByLine.get(allocated.id)
        const allocatedQty = refundBoundaryNumber(allocated.qty)
        if (!allocatedRows || allocatedRows.size === 0 || allocatedQty <= 0) continue
        // Shipped line units this line can still return: its remaining shipped components / per-unit factor.
        let shippedLineUnits = take
        for (const productId of allocatedRows.keys()) {
          const perUnit = unitsPerLineUnit(allocated, allocatedRows, productId)
          if (!Number.isFinite(perUnit) || perUnit <= 0) continue
          shippedLineUnits = Math.min(shippedLineUnits, Math.max(0, remainingByLineProduct.get(lineProductKey(allocated.id, productId)) ?? 0) / perUnit)
        }
        for (const productId of allocatedRows.keys()) {
          const perUnit = unitsPerLineUnit(allocated, allocatedRows, productId)
          if (!Number.isFinite(perUnit) || perUnit <= 0) continue
          const available = Math.max(0, remainingReturnable.get(productId) ?? 0)
          const lineKey = lineProductKey(allocated.id, productId)
          const lineAvailable = Math.max(0, remainingByLineProduct.get(lineKey) ?? 0)
          const cappedQty = Math.min(shippedLineUnits * perUnit, available, lineAvailable)
          if (cappedQty <= 0) continue
          remainingReturnable.set(productId, available - cappedQty)
          remainingByLineProduct.set(lineKey, lineAvailable - cappedQty)
          rows.push({ productId, qty: cappedQty, refundLineId, sourceLineId: allocated.id })
        }
      }
      return rows
    }

    const sourceRows = sourceRowsByLine.get(sourceLine.id)
    const sourceLineQty = refundBoundaryNumber(sourceLine.qty)
    if (!sourceRows || sourceRows.size === 0 || !Number.isFinite(sourceLineQty) || sourceLineQty <= 0) {
      throw new RefundReturnSourceError(
        `Cannot restock product ${sourceLine.productId ?? line.productId} for refund: no shipment line exists on the original order. Process as cash-only or refund a shipped line.`,
      )
    }

    return [...sourceRows.keys()].flatMap((productId) => {
      const perUnitQty = unitsPerLineUnit(sourceLine, sourceRows, productId)
      if (!Number.isFinite(perUnitQty) || perUnitQty <= 0) return []
      const rawReturnQty = perUnitQty * line.qty
      const available = Math.max(0, remainingReturnable.get(productId) ?? 0)
      const lineKey = lineProductKey(sourceLine.id, productId)
      const lineAvailable = Math.max(0, remainingByLineProduct.get(lineKey) ?? 0)
      const cappedQty = Math.min(rawReturnQty, available, lineAvailable)
      remainingReturnable.set(productId, available - cappedQty)
      remainingByLineProduct.set(lineKey, lineAvailable - cappedQty)

      if (cappedQty <= 0) return []
      return [{ productId, qty: cappedQty, refundLineId, sourceLineId: sourceLine.id }]
    })
  })

  // Price the rows. The pool of each (line, component) is consumed once across this build, so two refund
  // lines on one order line never price the same issued unit twice. Which units earlier refunds took back, per cost-pool entry. A refund that recorded the shipments it actually returned
  // (`returnShipmentQty`) debits exactly those shipments' entries, whichever of staging or the fallback chose them; the
  // rest of what a line gave back (older refunds, or units whose shipment was not recorded) comes off in dispatch order.
  const recordedLeft = new Map<string, number>()
  for (const refund of priorRefunds) {
    if (!refund.returnWarehouseId || !Array.isArray(refund.returnShipmentQty)) continue
    for (const entry of refund.returnShipmentQty as Array<{ shipmentId?: string; productId?: string; qty?: number }>) {
      if (!entry?.shipmentId || !entry.productId || !(Number(entry.qty) > 0)) continue
      const k = `${entry.shipmentId}|${entry.productId}`
      recordedLeft.set(k, (recordedLeft.get(k) ?? 0) + Number(entry.qty))
    }
  }
  const usedByKey = new Map<string, number[]>()
  for (const [key, pool] of costPool) {
    const productId = key.slice(key.indexOf('|') + 1)
    const used = pool.map(() => 0)
    let toSkip = consumedBeforeThisBuild.get(key) ?? 0
    pool.forEach((entry, i) => {
      const k = `${entry.shipmentId}|${productId}`
      const take = Math.min(recordedLeft.get(k) ?? 0, entry.qty, toSkip)
      if (take <= 0) return
      used[i] += take
      toSkip -= take
      recordedLeft.set(k, (recordedLeft.get(k) ?? 0) - take)
    })
    pool.forEach((entry, i) => {
      if (toSkip <= 0.0000001) return
      const take = Math.min(toSkip, entry.qty - used[i])
      used[i] += take
      toSkip -= take
    })
    usedByKey.set(key, used)
  }
  const warrantyLineIds = new Set(order.lines.filter((l) => (l as { warrantyReplacement?: boolean }).warrantyReplacement === true).map((l) => l.id))
  const pricedRows: RefundReturnRow[] = []
  for (const row of builtRows) {
    const key = lineProductKey(row.sourceLineId, row.productId)
    const pool = costPool.get(key) ?? []
    const used = usedByKey.get(key) ?? []
    let remaining = row.qty
    for (let i = 0; i < pool.length && remaining > 0.0000001; i++) {
      const entry = pool[i]
      const step = Math.min(remaining, entry.qty - used[i])
      if (step <= 0.0000001) continue
      pricedRows.push({
        productId: row.productId,
        qty: step,
        refundLineId: row.refundLineId,
        unitCostBase: entry.unitCostBase,
        poLineId: entry.poLineId,
        sourceCostLayerId: entry.costLayerId,
        shipmentId: entry.shipmentId,
        warranty: warrantyLineIds.has(row.sourceLineId),
      })
      remaining -= step
      used[i] += step
    }
    if (remaining > 0.0000001) {
      // The issued cost of these units is not on record (a dispatch with neither a snapshot nor CogsEntry rows).
      // A costless unit must never enter stock, so the rest of the row is refused or parked, never restocked.
      if (!options.skipUnshipped) {
        throw new RefundReturnSourceError(
          `Cannot restock product ${row.productId} for refund: the cost of the shipped units is not on record, and returned stock must carry a cost. Process as cash-only, or fix the shipment's cost snapshot first.`,
        )
      }
      options.parked?.push({ productId: row.productId, qty: remaining, refundLineId: row.refundLineId ?? null })
    }
  }
  return pricedRows
}

type ReturnCostPoolEntry = { shipmentId: string; costLayerId: string; qty: number; unitCostBase: number; poLineId: string | null }

/**
 * The issued cost of every shipped unit, per (order line, component product): the dispatch snapshot of each
 * shipment line (falling back to its dispatch CogsEntry rows), valued at the originally posted unit cost.
 */
export async function loadReturnCostPool(
  client: RefundServiceClient,
  shipments: ReadonlyArray<{ id: string; lines: ReadonlyArray<{ id: string; lineId: string; productId: string; costLayerSnapshot: Prisma.JsonValue | null }> }>,
): Promise<Map<string, ReturnCostPoolEntry[]>> {
  const tx = client as Prisma.TransactionClient
  const shipmentLines = shipments.flatMap((shipment) => shipment.lines.map((line) => ({ ...line, shipmentId: shipment.id })))
  const pool = new Map<string, ReturnCostPoolEntry[]>()
  if (shipmentLines.length === 0) return pool
  const posted = await loadPostedShipmentUnitCosts(tx, shipmentLines.map((line) => line.id))
  const snapshots = new Map<string, CostLayerSnapshotEntry[]>()
  for (const line of shipmentLines) {
    snapshots.set(line.id, applyPostedShipmentUnitCosts(
      (await getShipmentLineCostSnapshot(tx, line)).map((entry) => ({ ...entry, shipmentLineId: line.id })),
      posted,
    ))
  }
  const layerIds = [...new Set([...snapshots.values()].flatMap((entries) => entries.map((entry) => entry.costLayerId)))]
  const layers = layerIds.length === 0
    ? []
    : await tx.costLayer.findMany({ where: { id: { in: layerIds } }, select: { id: true, poLineId: true } })
  const poLineByLayer = new Map(layers.map((layer) => [layer.id, layer.poLineId]))
  for (const line of shipmentLines) {
    const key = `${line.lineId}|${line.productId}`
    const entries = pool.get(key) ?? []
    for (const entry of snapshots.get(line.id) ?? []) {
      const qty = refundBoundaryNumber(entry.qty)
      if (qty <= 0) continue
      entries.push({
        shipmentId: line.shipmentId,
        costLayerId: entry.costLayerId,
        qty,
        unitCostBase: refundBoundaryNumber(entry.unitCostBase),
        poLineId: poLineByLayer.get(entry.costLayerId) ?? null,
      })
    }
    pool.set(key, entries)
  }
  return pool
}

/**
 * Applies inbound stock for refund/restock rows.
 *
 * The returned rows describe the requested final returned state for the
 * aggregate, not necessarily writes performed by this call. If an idempotency
 * conflict proves a concurrent/replayed call already created the stock
 * movement, the row is still returned so callers can keep their existing
 * final-state contract. Downstream accounting must keep its own idempotency
 * guard and must not infer "new work was performed" from this return value.
 */
export async function applyReturnInboundStockTx(
  tx: Prisma.TransactionClient,
  params: {
    referenceType: string
    referenceId: string
    warehouseId: string
    rows: RefundReturnRow[]
    note: string
  },
): Promise<Array<{ productId: string; sku: string; qty: number }>> {
  const aggregatedRows = aggregateRefundReturnRows(params.rows)
  if (aggregatedRows.length === 0) return []

  const existingMovements = await tx.stockMovement.findMany({
    where: {
      type: 'RETURN_INBOUND',
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      toWarehouseId: params.warehouseId,
    },
    select: { productId: true, qty: true },
  })
  if (existingMovements.length > 0) {
    const productIds = [...new Set(existingMovements.map((movement) => movement.productId))]
    const products = await tx.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, sku: true },
    })
    const skuByProductId = new Map(products.map((product) => [product.id, product.sku]))
    return existingMovements.map((movement) => ({
      productId: movement.productId,
      sku: skuByProductId.get(movement.productId) ?? movement.productId,
      qty: refundBoundaryNumber(movement.qty),
    }))
  }

  const rowsByAggregateKey = new Map<string, RefundReturnRow[]>()
  for (const row of params.rows) {
    if (!row.productId || !Number.isFinite(row.qty) || row.qty <= 0) continue
    const key = refundReturnAggregateKey(row)
    const rows = rowsByAggregateKey.get(key) ?? []
    rows.push(row)
    rowsByAggregateKey.set(key, rows)
  }

  // Stock rows are locked as they are written, so book in lockStockLevels' order (productId): two returns of the same
  // components listed in opposite order would otherwise deadlock.
  for (const row of [...aggregatedRows].sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0))) {
    const idempotencyKey = row.refundLineId && params.referenceType === 'SalesOrderRefund'
      ? refundInboundMovementKey({
          refundId: params.referenceId,
          refundLineId: row.refundLineId,
          warehouseId: params.warehouseId,
          productId: row.productId,
        })
      : undefined
    const result = await createReturnInboundMovementAndCostLayersTx(tx, {
      movementRow: row,
      costLayerRows: rowsByAggregateKey.get(refundReturnAggregateKey(row)) ?? [],
      warehouseId: params.warehouseId,
      note: params.note,
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      idempotencyKey,
    })
    if (result === 'duplicate') {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: params.referenceId,
          action: 'refund_return_deduped',
          tag: 'sales',
          level: 'INFO',
          description: `Skipped duplicate refund return for product ${row.productId}`,
          metadata: {
            idempotencyKey,
            productId: row.productId,
            refundLineId: row.refundLineId ?? null,
            referenceType: params.referenceType,
            referenceId: params.referenceId,
          },
        },
      })
      continue
    }
  }

  const returnedProducts = await tx.product.findMany({
    where: { id: { in: aggregatedRows.map((row) => row.productId) } },
    select: { id: true, sku: true },
  })
  const skuByProductId = new Map(returnedProducts.map((product) => [product.id, product.sku]))

  return aggregatedRows.map((row) => ({
    productId: row.productId,
    sku: skuByProductId.get(row.productId) ?? row.productId,
    qty: row.qty,
  }))
}

async function createReturnInboundMovementAndCostLayersTx(
  tx: Prisma.TransactionClient,
  params: {
    movementRow: RefundReturnRow
    costLayerRows: RefundReturnRow[]
    warehouseId: string
    note: string
    referenceType: string
    referenceId: string
    idempotencyKey?: string
  },
): Promise<'created' | 'duplicate'> {
  let createdMovement: { id: string } | undefined
  try {
    // o3d-slrn: returning 'duplicate' leaves the CALLER continuing on this same tx, so the
    // failing insert must be savepointed or everything after it hits a 25P02.
    createdMovement = await withSavepoint(tx, () => tx.stockMovement.create({
      select: { id: true },
      data: {
        type: 'RETURN_INBOUND',
        // The writer's clock after its order lock, not the transaction's start: what "restocked after the refund" compares.
        createdAt: new Date(),
        productId: params.movementRow.productId,
        toWarehouseId: params.warehouseId,
        qty: params.movementRow.qty,
        ...buildStockMovementValueFields({
          qty: params.movementRow.qty,
          unitCostBase: params.movementRow.unitCostBase ?? 0,
        }),
        note: params.note,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      },
    }))
  } catch (error) {
    if (!isStockMovementIdempotencyConflict(error)) throw error
    return 'duplicate'
  }

  await tx.stockLevel.upsert({
    where: {
      productId_warehouseId: {
        productId: params.movementRow.productId,
        warehouseId: params.warehouseId,
      },
    },
    create: {
      productId: params.movementRow.productId,
      warehouseId: params.warehouseId,
      quantity: params.movementRow.qty,
      reservedQty: 0,
    },
    update: { quantity: { increment: params.movementRow.qty } },
  })

  for (const row of params.costLayerRows) {
    if (row.unitCostBase == null || row.qty <= 0) continue
    const unitCostBase = roundQuantity(row.unitCostBase, 6)
    if (unitCostBase.lt(0)) continue
    // A replacement unit stays a replacement unit when a customer sends it back: without the mark, a later landed-cost recalculation would add
    // freight to the value that left the supplier return.
    const replacementValueId = row.sourceCostLayerId
      ? (await tx.costLayer.findUnique({ where: { id: row.sourceCostLayerId }, select: { replacementValueId: true } }))?.replacementValueId
      : null
    const newLayer = await tx.costLayer.create({
      data: {
        ...(replacementValueId ? { replacementValueId } : {}),
        productId: row.productId,
        warehouseId: params.warehouseId,
        receivedQty: row.qty,
        remainingQty: row.qty,
        unitCostBase: unitCostBase.toFixed(6),
        poLineId: row.poLineId ?? null,
        // o3d-ngmt.22: which movement created this layer, so deleting the refund removes exactly the layers its own return made.
        returnMovementId: createdMovement?.id ?? null,
      },
      select: { id: true },
    })
    if (row.sourceCostLayerId) {
      await copyCostLayerSourceLinesProportionally(tx, row.sourceCostLayerId, newLayer.id, row.qty)
    }
  }
  return 'created'
}

/**
 * THE ONE LINE-CHOICE RULE for a refund line against the order's lines of the same product (Codex r3 HIGH).
 *
 * Stock (the return builder), the per-line cap (the prior-return attribution) and COGS
 * (`consumeRefundLineQuantity`) all ask "which order line does this refund line belong to?". They used to
 * answer it three ways, so an unlinked refund priced for line B could reverse B's COGS and return B's stock
 * while the cap debited A. They now all call this, so they cannot disagree by construction:
 *   1. the line the refund line is LINKED to,
 *   2. else the line whose unit price matches the refund's unit price,
 *   3. else the line whose description matches,
 *   4. else the first (stable order).
 * Lines indistinguishable by all of these (same product, price and description) are genuinely ambiguous;
 * the first is chosen, in every consumer alike.
 */
function sortLinesForRefundLine<T extends { id: string; qty: DecimalInput; totalBase: DecimalInput; description: string }>(
  candidates: readonly T[],
  refundLine: {
    lineId?: string | null
    description: string
    qty: DecimalInput
    totalBase: DecimalInput
    unitPriceBase?: DecimalInput | null
  },
): T[] {
  const refundQty = refundBoundaryNumber(refundLine.qty)
  const refundUnitPrice = refundLine.unitPriceBase != null
    ? refundBoundaryNumber(refundLine.unitPriceBase)
    : (refundQty > 0 ? refundBoundaryNumber(refundLine.totalBase) / refundQty : null)
  const priceMatches = (unitRevenue: number): boolean =>
    refundUnitPrice != null && Math.abs(unitRevenue - refundUnitPrice) < 0.0001
  return [...candidates].sort((a, b) => {
    const aLineMatch = refundLine.lineId != null && a.id === refundLine.lineId
    const bLineMatch = refundLine.lineId != null && b.id === refundLine.lineId
    if (aLineMatch !== bLineMatch) return aLineMatch ? -1 : 1

    const unitOf = (line: T) => {
      const qty = refundBoundaryNumber(line.qty)
      return qty > 0 ? refundBoundaryNumber(line.totalBase) / qty : 0
    }
    // (aUnitRevenue/bUnitRevenue keep the names the refund-figure inventory pins for this comparator.)
    const aUnitRevenue = unitOf(a)
    const bUnitRevenue = unitOf(b)
    const aPriceMatch = priceMatches(aUnitRevenue)
    const bPriceMatch = priceMatches(bUnitRevenue)
    if (aPriceMatch !== bPriceMatch) return aPriceMatch ? -1 : 1

    const aDescMatch = a.description === refundLine.description
    const bDescMatch = b.description === refundLine.description
    if (aDescMatch !== bDescMatch) return aDescMatch ? -1 : 1

    return 0
  })
}

/**
 * Spread a refund quantity over the (already sorted) lines of one product, line by line, each line
 * absorbing at most what it still has to refund, until the quantity is used up — the same walk
 * `consumeRefundLineQuantity` makes for the COGS split (Codex r4 HIGH). `unitsLeft` is mutated.
 * The return builder and the replay of earlier refunds both use it, so the lines a refund is charged to
 * are the same lines whichever of them is asking.
 */
function allocateRefundQtyAcrossLines<T extends { id: string }>(
  sortedLines: readonly T[],
  qty: number,
  unitsLeft: Map<string, number>,
): Array<{ line: T; take: number }> {
  const taken: Array<{ line: T; take: number }> = []
  let remaining = qty
  for (const line of sortedLines) {
    if (remaining <= 0) break
    const take = Math.min(remaining, Math.max(0, unitsLeft.get(line.id) ?? 0))
    if (take <= 1e-9) continue
    unitsLeft.set(line.id, (unitsLeft.get(line.id) ?? 0) - take)
    remaining -= take
    taken.push({ line, take })
  }
  return taken
}

function hasRecordedReturn(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value != null
}

function consumeRefundLineQuantity(
  lineStates: Array<{
    id: string
    productId: string | null
    description: string
    qty: number
    totalBase: number
  }>,
  remainingShipped: Map<string, number>,
  remainingUnshipped: Map<string, number>,
  refundLine: {
    lineId?: string | null
    productId: string | null
    description: string
    qty: number
    totalBase: number
    unitPriceBase?: number | null
  },
  /**
   * How many of this refund line's units are taken from the UNSHIPPED part before the shipped-first rule applies to the
   * rest: 0 is shipped-first, Infinity is unshipped-first. A booked refund replays with the number it was booked with
   * (`SalesOrderRefundLine.bookedUnshippedQty`).
   */
  unshippedFirst = 0,
): {
  shippedRevenue: number
  unshippedRevenue: number
  assignedRevenue: number
  lineAllocations: Array<{ lineId: string; shippedQty: number; unshippedQty: number }>
} {
  if (!refundLine.productId || refundLine.qty <= 0) {
    return {
      shippedRevenue: 0,
      unshippedRevenue: 0,
      assignedRevenue: 0,
      lineAllocations: [],
    }
  }

  let remainingQty = refundLine.qty
  let unshippedFirstLeft = unshippedFirst
  let shippedRevenue = 0
  let unshippedRevenue = 0
  let assignedRevenue = 0
  const lineAllocations: Array<{ lineId: string; shippedQty: number; unshippedQty: number }> = []
  const matchingLines = sortLinesForRefundLine(
    lineStates.filter((line) => line.productId === refundLine.productId),
    refundLine,
  )

  for (const line of matchingLines) {
    if (remainingQty <= 0 || line.qty <= 0) break

    const unitRevenue = line.totalBase / line.qty
    const takeShipped = (): void => {
      const shippedQtyAvailable = remainingShipped.get(line.id) ?? 0
      const shippedTake = Math.min(remainingQty, shippedQtyAvailable)
      if (shippedTake > 0) {
        const shippedValue = unitRevenue * shippedTake
        shippedRevenue += shippedValue
        assignedRevenue += shippedValue
        remainingQty -= shippedTake
        remainingShipped.set(line.id, shippedQtyAvailable - shippedTake)
        lineAllocations.push({ lineId: line.id, shippedQty: shippedTake, unshippedQty: 0 })
      }
    }
    const takeUnshipped = (limit: number): void => {
      const unshippedQtyAvailable = remainingUnshipped.get(line.id) ?? 0
      const unshippedTake = Math.min(remainingQty, unshippedQtyAvailable, limit)
      if (unshippedTake > 0) {
        const unshippedValue = unitRevenue * unshippedTake
        unshippedRevenue += unshippedValue
        assignedRevenue += unshippedValue
        remainingQty -= unshippedTake
        unshippedFirstLeft -= Math.min(unshippedFirstLeft, unshippedTake)
        remainingUnshipped.set(line.id, unshippedQtyAvailable - unshippedTake)
        lineAllocations.push({ lineId: line.id, shippedQty: 0, unshippedQty: unshippedTake })
      }
    }
    if (unshippedFirstLeft > 0) takeUnshipped(unshippedFirstLeft)
    takeShipped()
    takeUnshipped(Number.POSITIVE_INFINITY)
  }

  return { shippedRevenue, unshippedRevenue, assignedRevenue, lineAllocations }
}

/**
 * DID THIS REFUND BRING NOTHING BACK, so that its units are the ones that will never ship? Read from the refund's own row,
 * the same way for the refund being booked and for every earlier one. A storefront refund is not one (it keeps the
 * shipped-first booking), nor a chargeback (the customer keeps the goods), nor a refund that named a return warehouse,
 * even with no returned rows. A returns-inbox adoption clears the warehouse although the goods DID come back.
 */
function refundBookedNothingCameBack(refund: {
  chargeback?: boolean | null
  externalRefundId?: number | null
  returnWarehouseId?: string | null
  inboxAdoptions?: ReadonlyArray<unknown> | null
}): boolean {
  return !refund.chargeback && refund.externalRefundId == null && !refund.returnWarehouseId && !(refund.inboxAdoptions?.length)
}

/** A storefront (shop) refund: its quantity says nothing about whether the units had shipped, so IMS splits it and records the split. */
function isShopRefund(refund: { externalRefundId?: number | null; chargeback?: boolean | null }): boolean {
  return refund.externalRefundId != null && !refund.chargeback
}

/** A shop refund that returns goods (into a warehouse, or adopted from the returns inbox). */
function isShopRefundWithGoods(refund: Parameters<typeof refundBookedNothingCameBack>[0]): boolean {
  return isShopRefund(refund) && Boolean(refund.returnWarehouseId || refund.inboxAdoptions?.length)
}

/**
 * How many units of a recorded refund line CANCELLED units still to ship, against everything dispatched: the recorded
 * number for a refund made here that brought nothing back (NULL, a refund older than the column: whatever was left), the
 * recorded number for a shop refund that returns goods (NULL: none), everything for a shop refund with no return warehouse
 * (and nothing adopted), else none (the goods came back, or the customer keeps shipped ones).
 */
function cancelledUnshippedFirst(
  refund: { chargeback?: boolean | null; externalRefundId?: number | null; returnWarehouseId?: string | null; inboxAdoptions?: ReadonlyArray<unknown> | null },
  recorded: number | null,
): number {
  // A shop refund that returned goods cancelled the units recorded for it, and no others.
  if (isShopRefundWithGoods(refund)) return recorded ?? 0
  if (refundBookedNothingCameBack(refund)) return recorded ?? Number.POSITIVE_INFINITY
  const storefrontNothingBack = !refund.chargeback && refund.externalRefundId != null && !refund.returnWarehouseId && !(refund.inboxAdoptions?.length)
  return storefrontNothingBack ? Number.POSITIVE_INFINITY : 0
}

/**
 * The same for the remainder sweep's question, "is anything still to ship": a refund that brought nothing back counts
 * against what has not been journaled, however much of it was recorded as unshipped (a unit on a pick that is later
 * cancelled never ships either).
 */
function toShipUnshippedFirst(
  refund: Parameters<typeof cancelledUnshippedFirst>[0],
  recorded: number | null,
): number {
  return cancelledUnshippedFirst(refund, isShopRefundWithGoods(refund) ? recorded : null)
}

/**
 * The units of each refund line that returned component units cover (logged returns, or adopted parcels), by index, in line units.
 * The component units are used up line by line, and a kit counts only as whole kits, like demand netting. Under the order lock.
 */
async function lineUnitsCoveredBy(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string
    refundLines: readonly RefundRequestLine[]
    /** The most each line can take, by index, in line units. */
    caps: readonly number[]
    loadFree: (productIds: string[]) => Promise<Map<string, number>>
  },
): Promise<number[]> {
  const covered = params.refundLines.map(() => 0)
  const wanted = [...params.refundLines.entries()].filter(([index, line]) => line.productId && (params.caps[index] ?? 0) > 0 && (line.lineKind ?? 'sale') === 'sale')
  if (wanted.length === 0) return covered
  const order = await tx.salesOrder.findUnique({
    where: { id: params.orderId },
    select: { lines: { select: { id: true, productId: true, description: true, qty: true, totalBase: true, fulfillmentRequirements: true } } },
  })
  const perLine: Array<{ index: number; qty: number; requirements: Array<{ productId: string; factor: number }> }> = []
  for (const [index, refundLine] of wanted) {
    const sourceLine = refundLine.lineId
      ? order?.lines?.find((line) => line.id === refundLine.lineId)
      : sortLinesForRefundLine((order?.lines ?? []).filter((line) => line.productId === refundLine.productId), refundLine)[0]
    const requirements = sourceLine?.productId ? await readLineRequirements(tx, sourceLine) : null
    const positive = (requirements ?? []).map((r) => ({ productId: r.productId, factor: r.factor.toNumber() })).filter((r) => r.factor > 0)
    if (positive.length > 0) perLine.push({ index, qty: params.caps[index]!, requirements: positive })
  }
  if (perLine.length === 0) return covered
  const free = await params.loadFree(perLine.flatMap((line) => line.requirements.map((r) => r.productId)))
  for (const { index, qty, requirements } of perLine) {
    let units = Math.min(qty, ...requirements.map((r) => (free.get(r.productId) ?? 0) / r.factor))
    if (requirements.length > 1 || requirements.some((r) => r.factor !== 1)) units = Math.floor(units + 1e-9)
    units = Math.max(0, units)
    for (const r of requirements) free.set(r.productId, (free.get(r.productId) ?? 0) - units * r.factor)
    covered[index] = units
  }
  return covered
}

/** For each line of a refund being recorded, how many of its units came back on a return case (case-returned-units.ts). */
async function caseReturnedUnitsByRefundLine(
  tx: Prisma.TransactionClient,
  params: { orderId: string; refundLines: readonly RefundRequestLine[] },
): Promise<number[]> {
  const covered = params.refundLines.map(() => 0)
  if (!params.refundLines.some((line) => line.qty > 0 && (line.lineKind ?? 'sale') === 'sale')) return covered
  if ((await tx.returnCaseReceipt.count({ where: { reversedAt: null, caseLine: { returnCase: { orderId: params.orderId } } } })) === 0) return covered
  const order = await tx.salesOrder.findUnique({
    where: { id: params.orderId },
    select: { lines: { select: { id: true, productId: true, description: true, qty: true, totalBase: true, fulfillmentRequirements: true } } },
  })
  const free = await loadFreeCaseReturnedUnits(tx, params.orderId, async (lineId) => {
    const line = order?.lines.find((row) => row.id === lineId)
    const requirements = line?.productId ? await readLineRequirements(tx, line) : null
    return (requirements ?? []).map((r) => ({ productId: r.productId, factor: r.factor.toNumber() }))
  })
  for (const [index, refundLine] of params.refundLines.entries()) {
    if (!(refundLine.qty > 0) || (refundLine.lineKind ?? 'sale') !== 'sale') continue
    const lineId = refundLine.lineId
      ?? sortLinesForRefundLine((order?.lines ?? []).filter((line) => line.productId === refundLine.productId && (free.get(line.id) ?? 0) > 0), refundLine)[0]?.id
    const units = lineId ? Math.min(refundLine.qty, free.get(lineId) ?? 0) : 0
    if (units > 0) {
      covered[index] = units
      free.set(lineId!, free.get(lineId!)! - units)
    }
  }
  return covered
}

/**
 * How many units of each line of a refund being recorded are booked as unshipped: one number per refund line, by index, written
 * with the line (`bookedUnshippedQty`). Every refund line gets a figure (0 when none), whether or not accounting staging follows:
 * a refund made before the order is deferred, or with accounting off, is replayed by later refunds too. Staging, where it runs,
 * restates it with what it actually booked. Runs under the order lock, BEFORE the refund is inserted.
 *
 * `unshippedFirst` (by index) is how many of the line's units are taken from the units still to send before shipped units are:
 * Infinity takes unshipped first, 0 takes shipped first. A unit counts as shipped once a shipment has COMMITTED to it (any status
 * but PENDING: the same floor the reservation trim keeps); with `dispatchedOnly`, only once it has been despatched.
 */
async function splitUnshippedQtyTx(
  tx: Prisma.TransactionClient,
  params: { orderId: string; refundLines: readonly RefundRequestLine[]; unshippedFirst: readonly number[]; dispatchedOnly: boolean },
): Promise<number[]> {
  const booked = params.refundLines.map(() => 0)
  const splits = (line: RefundRequestLine) => Boolean(line.productId) && line.qty > 0
  if (!params.refundLines.some(splits)) return booked
  const order = await tx.salesOrder.findUnique({
    where: { id: params.orderId },
    select: {
      lines: { select: { id: true, productId: true, description: true, qty: true, totalBase: true, fulfillmentRequirements: true } },
      shipments: { where: { status: params.dispatchedOnly ? 'SHIPPED' : { not: 'PENDING' } }, select: { lines: { select: { lineId: true, productId: true, qty: true } } } },
      refunds: {
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          returnWarehouseId: true,
          externalRefundId: true,
          chargeback: true,
          inboxAdoptions: { select: { id: true } },
          lines: { select: { salesOrderLineId: true, productId: true, description: true, qty: true, totalBase: true, unitPriceBase: true, bookedUnshippedQty: true } },
        },
      },
    },
  })
  const lines = (order?.lines ?? []).map((line) => ({
    ...line,
    qty: refundBoundaryNumber(line.qty),
    totalBase: refundBoundaryNumber(line.totalBase),
  }))
  const committedRows = (order?.shipments ?? []).flatMap((shipment) => shipment.lines)
  const remainingShipped = new Map<string, number>()
  const remainingUnshipped = new Map<string, number>()
  for (const line of lines) {
    // ANY committed component holds the unit back: a kit with one component picked is not free to be cancelled.
    // A committed line whose recipe cannot be read counts as wholly committed (booked shipped-first).
    const lineRows = committedRows.filter((row) => row.lineId === line.id)
    const requirements = lineRows.length > 0 ? await readLineRequirements(tx, line) : null
    const committed = lineRows.length === 0
      ? 0
      : requirements == null
        ? line.qty
        : Math.max(0, ...requirements.map((requirement) => {
            const factor = requirement.factor.toNumber()
            if (!(factor > 0)) return 0
            return lineRows
              .filter((row) => row.productId === requirement.productId)
              .reduce((sum, row) => sum + refundBoundaryNumber(row.qty), 0) / factor
          }))
    remainingShipped.set(line.id, Math.min(line.qty, committed))
    remainingUnshipped.set(line.id, Math.max(0, line.qty - committed))
  }
  for (const prior of order?.refunds ?? []) {
    // Goods that came back cancelled nothing still to ship, even where the booking (made before their shipment was
    // journaled) recorded unshipped units. A shop refund is split, so its recorded number stands even when goods came back.
    const cameBack = !isShopRefund(prior) && (Boolean(prior.returnWarehouseId) || Boolean(prior.inboxAdoptions?.length))
    for (const priorLine of prior.lines) {
      consumeRefundLineQuantity(lines, remainingShipped, remainingUnshipped, {
        lineId: priorLine.salesOrderLineId,
        productId: priorLine.productId,
        description: priorLine.description,
        qty: refundBoundaryNumber(priorLine.qty),
        totalBase: refundBoundaryNumber(priorLine.totalBase),
        unitPriceBase: refundBoundaryNumber(priorLine.unitPriceBase),
      }, cameBack || priorLine.bookedUnshippedQty == null ? 0 : refundBoundaryNumber(priorLine.bookedUnshippedQty))
    }
  }
  for (const [index, refundLine] of params.refundLines.entries()) {
    if (!splits(refundLine)) continue
    const unshippedBefore = [...remainingUnshipped.values()].reduce((sum, qty) => sum + qty, 0)
    // To the precision the line is stored at.
    const stored = { ...refundLine, qty: Math.round(refundLine.qty * 1e4) / 1e4, totalBase: Math.round(refundLine.totalBase * 1e4) / 1e4 }
    consumeRefundLineQuantity(lines, remainingShipped, remainingUnshipped, stored, params.unshippedFirst[index] ?? 0)
    booked[index] = unshippedBefore - [...remainingUnshipped.values()].reduce((sum, qty) => sum + qty, 0)
  }
  return booked
}

/**
 * RETURNED UNITS OF A DISPATCHED SHIPMENT THE BATCH HAS NOT JOURNALED, FOR A REFUND WHOSE GOODS ARE IN TRANSIT.
 *
 * Staging reads journaled shipments only, so these units would get no COGS reversal, and Group B's own return credit skips
 * in-transit refunds (nothing is back on the shelf to debit Inventory with). They are reversed here instead, DR Stock in
 * Transit / CR COGS, ahead of the Group B journal that debits COGS for them: COGS reads low until the next batch.
 *
 * Each unit is valued at the issued cost on the shipment line, which is what Group B debits for it (a later landed-cost
 * revaluation stays in COGS, as for a journaled unit). Only units Group B will cost are returned: see
 * `groupBWillCostDispatched`. A shipment line with no cost snapshot is costed by the batch from the allocation instead, so
 * its figure is not known here: it is left out and reported.
 */
async function unjournaledInTransitReturnUnits(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string
    refundId: string
    refundLines: CreatedRefundLine[]
    shipments: ReadonlyArray<{ id: string; lines: ReadonlyArray<{ id: string; lineId: string; productId: string; costLayerSnapshot: Prisma.JsonValue | null }> }>
    /** The units staging took from journaled shipments. */
    journaledRows: RefundReturnRow[]
    /** A fully refunded, never deferred order: the batch leaves such a shipment uncosted (`loadFullOrdersWithUnrecordedReturns`). */
    neverJournaled: boolean
  },
): Promise<Array<{ row: RefundReturnRow & { sourceCostLayerId: string }; shipmentLineId: string }>> {
  if (params.shipments.length === 0) return []
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: params.refundId }, select: { externalRefundId: true } })
  let fallbackRows: RefundReturnRow[]
  try {
    fallbackRows = await buildRefundFallbackReturnRows(tx, params.orderId, params.refundLines, params.refundId, { skipUnshipped: refund?.externalRefundId != null })
  } catch (error) {
    if (!isRefundReturnSourceError(error)) throw error
    return []
  }
  const added = reconcileStagedAndFallbackReturnRows(params.journaledRows, fallbackRows).rows.slice(params.journaledRows.length)
  const units: Array<{ row: RefundReturnRow & { sourceCostLayerId: string }; shipmentLineId: string }> = []
  const uncosted: Array<{ productId: string; qty: number; shipmentId: string }> = []
  for (const row of added) {
    const shipment = params.shipments.find((candidate) => candidate.id === row.shipmentId)
    if (!shipment || !row.sourceCostLayerId) continue
    // The shipment line of the refunded order line: two lines can share a product and a cost layer and book to different accounts.
    const orderLineId = params.refundLines.find((refundLine) => refundLine.id === row.refundLineId)?.lineId
    const line = shipment.lines.find((candidate) => (!orderLineId || candidate.lineId === orderLineId) && candidate.productId === row.productId
      && parseCostLayerSnapshot(candidate.costLayerSnapshot).some((entry) => entry.costLayerId === row.sourceCostLayerId))
    if (line) units.push({ row: { ...row, sourceCostLayerId: row.sourceCostLayerId }, shipmentLineId: line.id })
    else uncosted.push({ productId: row.productId, qty: row.qty, shipmentId: shipment.id })
  }
  if (uncosted.length > 0) {
    await tx.activityLog.create({
      data: {
        entityType: 'SALES_ORDER',
        entityId: params.orderId,
        action: 'refund_in_transit_cogs_not_reversed',
        tag: 'accounting',
        level: 'WARNING',
        description: withLedgerCheck(`Refund ${params.refundId} did not reverse the COGS of ${uncosted.map((u) => `${u.qty} x product ${u.productId}`).join(', ')}: the shipment carries no cost snapshot. ${params.neverJournaled
          ? 'The order is fully refunded and was never deferred, so the daily batch will not journal this shipment and there is nothing to reverse for the returned goods. If some dispatched goods did not come back, book their cost to COGS by hand.'
          : 'What the daily batch will book for it is not known yet. Once the batch has journaled it, move the returned cost from COGS to Stock in Transit (or Inventory, if it has arrived) by hand; the batch then logs the amount.'}`),
        metadata: { orderId: params.orderId, refundId: params.refundId, uncosted },
      },
    })
  }
  return units
}

/** The journaled shipments of an order with no deferral mark whose cost is in the books (see `wasRevenueDeferred`). */
function costPostedShipmentWhere(order: { revenueDeferredDate: Date | null; unearnedRevenueAmount: unknown }): Prisma.ShipmentWhereInput {
  return isDeferralMarkCleared(order)
    ? { shipmentJournalDate: { not: null } }
    : { shipmentJournalDate: { not: null }, cogsRelievedFromInventoryAt: { not: null } }
}

async function stageRefundAccountingReversals(
  client: RefundServiceClient,
  params: {
    orderId: string
    orderRef: string
    refundId: string
    refundLines: CreatedRefundLine[]
    returnWarehouseId?: string
    /** The rows the restock that follows in this transaction is expected to book: their return-warehouse stock rows are locked first. */
    restockRows?: ReadonlyArray<RefundReturnRow>
    /** Units the refund took over from returns-inbox arrivals while keeping its return warehouse: back already, so no reversal for them. */
    adoptedRows?: ReadonlyArray<RefundReturnRow>
    accountingSettings: AccountingSettings
    so: {
      unearnedRevenueAmount: Prisma.Decimal | number | string | null
      /** Unpaid-invoice deferral: what an unwind (its invoice deleted or voided) already took back out of Unearned Revenue. */
      revenueDeferralUnwoundAmount?: Prisma.Decimal | number | string | null
    }
    newStatus: 'REFUNDED' | 'PARTIALLY_REFUNDED'
    /** scjz.70: revenue-only chargeback — suppress the COGS reversal (cost kept as a loss). */
    chargeback?: boolean
    /**
     * ACC-H12: the order has NOT been deferred (not paid, or paid and waiting for Group A1) but shipments of it
     * were costed straight out of Inventory when they shipped. The refund then owes the COGS reversal for the
     * returned shipped units (DR Inventory / CR COGS, from the shipment snapshots) and nothing else: Group A2 never
     * ran, so there is no Allocated Inventory pin to consume or reverse and no Unearned Revenue deferral to
     * unwind. Unshipped quantity is left to the ordinary restock path.
     */
    costedShipmentsOnly?: boolean
    /**
     * The refund's returned units are IN TRANSIT (a return expectation), not restocked: the COGS reversal then
     * debits Stock in Transit instead of Inventory. Read from the refund row (decided once at creation), never
     * from the live setting, so a retry stages the same treatment the first attempt did.
     */
    returnInTransit?: boolean
    /**
     * The active accounting connector that will receive the new reversal syncs. Scopes
     * the prior-reversal double-counting guard to that connector so a post-connector-
     * switch org doesn't subtract reversals posted to a different ledger. Resolved by the
     * server-action layer. REQUIRED, and `null` is the statement "no connector could be named" — the
     * relief gates below read it as a ledger that cannot be tied to the relief's own, and refuse, instead
     * of skipping the cross-ledger check the way an omitted optional did.
     */
    activeConnector: AccountingConnectorId | null
    /**
     * Accounting on: where everything that would leave this refund's Allocated Inventory basis unresolved is a journal of
     * the order that can still post, throw (rolling everything back) instead of staging without it. The refund waits.
     */
    waitForUnsettledJournals?: boolean
    /** A refund that waits for its payment: the DR Unearned Revenue / CR Sales pair is returned in `heldSyncs` instead of `accountingSyncs`. */
    holdUnearned?: boolean
  },
): Promise<{
  accountingSyncs: RefundAccountingSyncRequest[]
  snapshotReturnRows: RefundReturnRow[] | null
  heldSyncs: RefundAccountingSyncRequest[]
}> {
  let snapshotReturnRows: RefundReturnRow[] | null = null
  const accountingSyncs: RefundAccountingSyncRequest[] = []
  const settings = params.accountingSettings
  const toNetRevenue = (amountBase: number): number => Math.round(amountBase * 100) / 100

  const reversalAmounts = await runInTransaction(client, async (tx) => {
    // The order row lock Group B takes on every order it journals (lockSalesOrders in daily-sync). Staging reads
    // shipment recognition and writes an unearned reversal that can sweep the WHOLE remaining deferral; without a
    // shared lock Group B could be recognising that same deferral in an uncommitted transaction, and both would
    // debit Unearned for it. Taken first, before any cost-layer lock, like every other writer in this domain.
    await lockSalesOrder(tx, params.orderId)
    const orderAccounting = await tx.salesOrder.findUnique({
      where: { id: params.orderId },
      select: {
        // o3d-o97 r4: the ORDER-level A2 record, read here as well as at the un-stage below,
        // because valuing an allocation row that carries no posted basis of its own needs the
        // order's recorded debit BEFORE the consume loop runs. Same transaction, same read-only
        // point, no write between the two.
        allocationBatchAmount: true,
        // o3d-0i5y r12 / o3d-xlk7: the pounds ALLOCATION_REVERSAL journals have already credited
        // back out of Allocated Inventory for this order — the THIRD relief source, and the one
        // that did not exist when the open balance below was written. See the netting there.
        allocationReversalAmount: true,
        revenueDeferredDate: true,
        inventoryAllocatedDate: true,
        accountingInvoiceId: true,
        allocations: {
          // A refund of unshipped units takes its cost from the first row that still has some, so the order is fixed.
          orderBy: [{ lineId: 'asc' }, { warehouseId: 'asc' }, { productId: 'asc' }],
          select: {
            id: true,
            lineId: true,
            productId: true,
            warehouseId: true,
            qty: true,
            costLayerSnapshot: true,
            // o3d-o97 r3: the pounds A2 DEBITED for this row. `costLayerSnapshot` beside it is
            // re-priced in place by landed-cost revaluation; this is not.
            allocationBatchAmount: true,
          },
        },
        lines: {
          select: {
            id: true,
            productId: true,
            description: true,
            qty: true,
            totalBase: true,
            // The warranty replacement stamp: the cost this line's return reverses goes to the warranty account.
            warrantyReplacement: true,
            // A gift card line's refund takes nothing out of the deferral (gift-card-sold-account.ts).
            giftCard: true,
            // o3d-kouj: the recipe this line was ALLOCATED from. The component factors below convert
            // a refund expressed in kit units into the component units its cost basis is denominated
            // in, so they must be the same factors dispatch and A2 used — not whatever the catalogue
            // says today.
            fulfillmentRequirements: true,
          },
        },
        shipments: {
          where: { shipmentJournalDate: { not: null } },
          select: {
            id: true,
            warehouseId: true,
            revenueRecognizedAmount: true,
            cogsBatchAmount: true,
            // ACC-H12: shipments the batch costed straight out of Inventory. Their units never drew on an allocation
            // pin, so they must not relieve one below, and their cost always reverses to Inventory.
            cogsRelievedFromInventoryAt: true,
            // o3d-o97 r3: the CR Allocated Inventory Group B raised for this shipment, recorded by
            // Group B itself. The CogsEntry-derived fallback below it is HARD-DELETED by
            // `retention_stock_movements_months`.
            allocatedReliefAmount: true,
            // o3d-o97 r4: and WHETHER that credit was ever raised, on which ledger, against which
            // account. The amount alone is written for every stamped shipment; these three are
            // written only when the Group B journal actually carried a CR Allocated line, and the
            // id resolves to that row's STATUS.
            allocatedReliefSyncLogId: true,
            allocatedReliefConnector: true,
            allocatedReliefAccountCode: true,
            lines: {
              select: {
                id: true,
                lineId: true,
                productId: true,
                qty: true,
                costLayerSnapshot: true,
              },
            },
          },
        },
        refunds: {
          where: { id: { not: params.refundId }, deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            externalRefundId: true,
            returnWarehouseId: true,
            inboxAdoptions: { select: { id: true } },
            // o3d-o97 r3: the CR Allocated Inventory this earlier refund's own reversal raised,
            // recorded on the refund row. Its sync log — the only previous source — is deleted by
            // `retention_sync_logs_months` once it terminalises.
            allocatedReliefAmount: true,
            // o3d-fj4m: whether this earlier refund STILL OWES its accounting. The amount above is written
            // at staging, BEFORE any enqueue; while the flag stands, the journal it describes may never
            // have been queued, and an absent journal must not be read as "retention deleted it".
            accountingRetryRequired: true,
            // The unearned this earlier refund's reversal debited (durable; its sync row is not) and the
            // witness that says whether it staged at all: the remainder sweep nets them.
            unearnedReversedAmount: true,
            reversalStagingState: true,
            // Whether it brought stock back. A refund that did not cannot have been a return of shipped goods.
            returnShipmentQty: true,
            returnCostSplit: true,
            chargeback: true,
            lines: {
              select: {
                id: true,
                salesOrderLineId: true,
                productId: true,
                description: true,
                qty: true,
                totalBase: true,
                unitPriceBase: true,
                costLayerSnapshot: true,
                bookedUnshippedQty: true,
              },
            },
          },
        },
      },
    })

    // Connector-agnostic: scope to the connector that will receive the NEW reversal
    // syncs (resolved by the caller), not a hardcoded 'xero'. This keeps the double-
    // reversal guard correct after a connector switch, where accountingSyncLog still
    // holds the old connector's reversal rows. Undefined (unit-test path) → no filter.
    // o3d-o97 r3: NO STATUS FILTER, and the reference columns are selected. The status IN-list
    // used to be part of the query, which made a CANCELLED reversal indistinguishable from a row
    // that was never written at all — and those are opposite facts. A terminal row is positive
    // evidence that the reversal DID NOT post; an ABSENT row is evidence of nothing, because
    // `retention_sync_logs_months` hard-deletes these rows once they terminalise. The status is
    // applied per consumer below instead.
    const priorReversals = await tx.accountingSyncLog.findMany({
      where: {
        ...(params.activeConnector ? { connector: params.activeConnector } : {}),
        OR: [
          { referenceType: 'SalesOrder', referenceId: params.orderId },
          {
            referenceType: 'SalesOrderRefund',
            referenceId: { in: (orderAccounting?.refunds ?? []).map((refund) => refund.id) },
          },
        ],
        // o3d-0i5y r12 / o3d-xlk7: ALLOCATION_REVERSAL joins the list. It is order-scoped, it
        // credits the same Allocated Inventory account, and until it was read here the open balance
        // below could not see it — so a cancelled-then-refunded order credited the same units twice.
        type: { in: ['COGS_REVERSAL', 'UNEARNED_REV_REVERSAL', 'ALLOCATION_REVERSAL'] },
      },
      // o3d-3la07 (M7/M8): the ledger-standing columns ride with every row, so no consumer below can
      // read a status or an id as a statement about the ledger without asking `ledgerStanding`.
      select: {
        id: true,
        type: true,
        referenceType: true,
        referenceId: true,
        payload: true,
        payloadAccountNets: true,
        ...LEDGER_STANDING_SELECT,
      },
    })
    /**
     * Rows whose journal is queued, in flight or in the ledger — i.e. pounds that will move. The
     * OCCUPIED slot is the module's own statement of that set (PENDING / PROCESSING / SYNCED).
     * An OCCUPIED row can still be an operator's assertion (`asserted`): what each consumer does with
     * that is stated where it consumes it.
     */
    const livePriorReversals = priorReversals.filter((row) => workSlotStanding(row).slot === 'OCCUPIED')

    const shipmentLineSnapshots = new Map<string, CostLayerSnapshotEntry[]>()
    for (const shipment of orderAccounting?.shipments ?? []) {
      for (const shipmentLine of shipment.lines) {
        shipmentLineSnapshots.set(
          shipmentLine.id,
          await getShipmentLineCostSnapshot(tx, shipmentLine),
        )
      }
    }

    // 6oyu.5: the ORIGINALLY-POSTED per-layer COGS for every shipment line, used to
    // reverse the refund at the cost that was actually posted at dispatch rather than
    // the current (possibly revalued) layer cost. See loadPostedShipmentUnitCosts.
    const postedShipmentUnitCostByKey = await loadPostedShipmentUnitCosts(
      tx,
      (orderAccounting?.shipments ?? []).flatMap((shipment) => shipment.lines.map((line) => line.id)),
    )

    const referencedCostLayerIds = Array.from(new Set([
      ...(orderAccounting?.allocations ?? []).flatMap((allocation) => (
        parseCostLayerSnapshot(allocation.costLayerSnapshot).map((entry) => entry.costLayerId)
      )),
      ...(orderAccounting?.shipments ?? []).flatMap((shipment) => (
        shipment.lines.flatMap((line) => (
          (shipmentLineSnapshots.get(line.id) ?? []).map((entry) => entry.costLayerId)
        ))
      )),
      ...(orderAccounting?.refunds ?? []).flatMap((refund) => (
        refund.lines.flatMap((line) => (
          parseCostLayerSnapshot(line.costLayerSnapshot).map((entry) => entry.costLayerId)
        ))
      )),
    ]))
    if (params.returnWarehouseId && !params.returnInTransit) {
      await lockReturnStockLevels(tx, params.returnWarehouseId, params.restockRows ?? [], (orderAccounting?.shipments ?? []).flatMap((shipment) => shipment.lines.map((line) => line.productId)))
    }
    await lockCostLayers(tx, referencedCostLayerIds)
    const referencedCostLayers = referencedCostLayerIds.length > 0
      ? await tx.costLayer.findMany({
          where: { id: { in: referencedCostLayerIds } },
          select: { id: true, productId: true, poLineId: true, unitCostBase: true },
        })
      : []
    const productIdByCostLayerId = new Map(referencedCostLayers.map((layer) => [layer.id, layer.productId]))
    const poLineIdByCostLayerId = new Map(referencedCostLayers.map((layer) => [layer.id, layer.poLineId]))
    // o3d-o97 r3 — THE POSTED UNIT BASIS OF AN ALLOCATION ROW: the pounds A2 debited for the row,
    // divided by the units it debited them for. `OrderAllocation.allocationBatchAmount` is written
    // by A2 in the same transaction as the order's stamp, and nothing revalues it.
    //
    // o3d-o97 r4: NULL and ZERO are different facts here too. A recorded £0 is A2 saying it debited
    // nothing for this row — a KNOWN basis of zero — and it is mapped as such, so the row is not
    // pushed into the no-record branch below and counted as evidence of a missing basis.
    const postedAllocationUnitCostByAllocationId = new Map<string, number>()
    // ACC-H12: units a shipment costed straight out of Inventory were never reclassified by Group A2, so the debit
    // recorded on an allocation row covers only the rest of its quantity: dividing it by the whole row would price
    // the units A2 DID debit at a fraction of their posted cost.
    const costedShippedQtyByAllocationScope = new Map<string, number>()
    for (const shipment of orderAccounting?.shipments ?? []) {
      if (!shipment.cogsRelievedFromInventoryAt) continue
      for (const line of shipment.lines) {
        if (!line.productId) continue
        const key = `${line.lineId}|${shipment.warehouseId}|${line.productId}`
        costedShippedQtyByAllocationScope.set(key, (costedShippedQtyByAllocationScope.get(key) ?? 0) + refundBoundaryNumber(line.qty))
      }
    }
    const aReclassifiedRowQty = (allocation: { lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal | number | string }): number => (
      refundBoundaryNumber(allocation.qty) - (costedShippedQtyByAllocationScope.get(`${allocation.lineId}|${allocation.warehouseId}|${allocation.productId}`) ?? 0)
    )
    for (const allocation of orderAccounting?.allocations ?? []) {
      if (allocation.allocationBatchAmount == null) continue
      let postedAmount = refundBoundaryNumber(allocation.allocationBatchAmount)
      let pricedQty = aReclassifiedRowQty(allocation)
      // The amount is what the row's PINS were debited at, and the row's quantity has lost the units refunds took
      // off it, so it is never divided by that. This price is for the pins that carry none: the amount less the pins
      // that do, per unit of the rest. A row with no pins at all has only its quantity.
      const pins = parseCostLayerSnapshot(allocation.costLayerSnapshot)
      if (pins.length > 0) {
        const { posted, unevidenced } = sumPostedCostLayerSnapshot(pins)
        postedAmount -= refundBoundaryNumber(posted)
        pricedQty = refundBoundaryNumber(sumCostLayerSnapshotQty(unevidenced))
      }
      if (pricedQty <= 0) continue
      postedAllocationUnitCostByAllocationId.set(
        allocation.id,
        postedAmount > 0 ? postedAmount / pricedQty : 0,
      )
    }

    // o3d-o97 r3: value an allocation-source reversal at the basis A2 POSTED for its row.
    //
    // r2 valued it at the CURRENT layer cost — read straight off `CostLayer.unitCostBase`, which is what
    // landed-cost revaluation rewrites — so a partial refund of units A2 debited at £10 reversed
    // them at whatever they are worth today. r2 flagged this itself and argued a full refund
    // self-corrects, because the residue below is the recorded debit less what the lines took. It
    // does not: the residue is floored at zero, so an over-valued line reversal is not clawed back
    // by a negative residue, and a PARTIAL refund never reaches the residue at all. Both are
    // handled — this values at the posted basis, and the cap further down bounds the total by the
    // debit that is actually still open.
    //
    // o3d-o97 r4 — AND WHERE NO POSTED BASIS SURVIVES, THE UNITS ARE STILL NOT PRICED FROM A LAYER.
    //
    // r3 left the old current-cost refresh as the fallback for rows the rebalancer re-pinned after
    // A2 stamped the order and for rows staged before the per-row basis existed — which is EVERY
    // allocation row in the database on the day this ships. That fallback is the defect r3 had just
    // removed, still reachable: the CAP below only bounds the reversal when the ORDER-level record
    // resolved, and even then only when the line total EXCEEDS the open balance, so a PARTIAL
    // refund under that ceiling goes out at whatever the layer is worth today.
    //
    // Worked, at the ceiling and under it. A2 debits four units at £10 — order record £40 — the row
    // is re-created by the rebalancer so it carries no posted amount, and a landed-cost correction
    // rewrites the layer to £18.
    //   THREE units refunded: r3 valued them 3 x £18 = £54 and clamped to £40. Still £10 more than
    //     the £30 those units were debited at, and it leaves the fourth unit £0 of balance instead
    //     of its £10.
    //   TWO units refunded:   r3 sent 2 x £18 = £36 with nothing capping it — £36 is under the £40
    //     balance — against a £20 posted basis. £16 of Inventory conjured from a price A2 never
    //     posted, and the remaining two units, worth £20, left with £4.
    //
    // The answer is not zero, which was tried and is worse than the bug for the existing backlog: a
    // partial refund of never-shipped allocated units is the ONLY thing that ever relieves their
    // share of the contra (Group B relieves only what ships), so reversing nothing strands it
    // permanently on every legacy order rather than temporarily.
    //
    // So the units are valued from A2's OWN RECORDED FIGURE and nothing else: the order's recorded
    // debit, less every row that DID record its share, spread over the units of the rows that did
    // not. Exact whenever the order's rows are all basis-less (the legacy shape: £40/4 = £10, the
    // number A2 actually posted), exact in aggregate always — the parts sum to the recorded debit
    // by construction — and it cannot move with a layer, because no layer is read.
    //
    // o3d-o97 r5 — AND THE BLEND IS ONLY *SAFE* WHERE THOSE TWO GUARANTEES ARE THE ONES BEING USED.
    //
    // r4 named the imprecision itself — "a blend across products, bounded by the recorded debit and
    // closed exactly by the residue" — and then relied on both of those on a PARTIAL refund, where
    // NEITHER IS AVAILABLE. The cap only bites when the line total exceeds the open balance, and the
    // residue only runs on a full refund; under both, a partial takes whatever the blended rate
    // says and nothing corrects it. Where the apportionment pool spans MORE THAN ONE PRODUCT, that
    // rate is no product's rate, so the pounds it credits are fabricated per line.
    //
    // WORKED. A2 debits £40 for an order of 2 units of an expensive product X (a £15 layer, £30) and
    // 2 units of a cheap product Y (a £5 layer, £10). The rebalancer re-created both allocation rows
    // after A2 stamped the order, so neither records its own share; only the order's £40 survives.
    // The pool is 4 units across 2 products, so the blended rate is £10 a unit.
    //   r4, PARTIAL refund of the two Y units: 2 x £10 = £20 credited to Allocated Inventory and £20
    //     debited to Inventory, for units A2 debited £10 for. £10 of inventory conjured; X's real £30
    //     share is left with £20 of balance; the residue never runs, so nothing claws either back.
    //     Refund the two X units instead and the same rate strands £10 the other way.
    //   r5: REFUSED. Nothing is credited, the reason is recorded on the refund row, the order stays
    //     inside both batch windows, and the standing invariant reports it — the pounds stay open
    //     and visible instead of being moved wrongly and silently.
    //
    // o3d-o97 r6 — AND ONE PRODUCT ID IS NOT THE PROPERTY THAT MADE IT SAFE.
    //
    // r5 kept the blend for a single-product pool on the reasoning that "there the rate IS that
    // product's own average across the pool and k units of it are exactly k/n of its debit". That
    // holds only if EVERY UNIT IN THE POOL WAS DEBITED AT THE SAME RATE, and a product is not a
    // rate: two allocation rows of the same product, pinned to different cost layers, were debited
    // at different rates by the same A2 pass. `unrecordedRowProductIds.size === 1` says nothing
    // about that, and the pool is built precisely FROM the rows that record no rate of their own.
    //
    // WORKED, one product. A2 debits £40 for 4 units of product X: row R1 is 3 units pinned to a £5
    // layer (£15) and row R2 is 1 unit pinned to a £25 layer (£25). The rebalancer re-created both
    // rows after A2 stamped the order, so neither records its share and only the order's £40
    // survives. The pool is 4 units of ONE product, so r5 blends at £10 a unit.
    //   r5, PARTIAL refund of R2's single unit: £10 credited to Allocated Inventory for a unit A2
    //     debited £25. £15 of that unit's debit is stranded, while the 3 units left can still claim
    //     £30 against a real £15 — so the next refund conjures £15 of Inventory. Refund R1's 3 units
    //     instead and it is £30 credited against £15 debited, immediately.
    //   r6: REFUSED. Nothing is credited, the reason is recorded on the refund row, the order stays
    //     inside both batch windows and the standing invariant reports it.
    //
    // WHAT THE SAFETY ARGUMENT ACTUALLY NEEDS IS THE THING A2 VALUED, WHICH IS THE ROW. A2 values
    // each allocation ROW and records a figure for it; the order's total is the sum of those. So a
    // rate obtained by spreading the residual is that row's OWN AVERAGE exactly when the residual
    // belongs to ONE row, and is a cross-row blend — a rate A2 never applied to anything — the
    // moment it belongs to two. Products are the wrong unit of account for this: two rows of one
    // product were valued separately (the example above), and one row of one product was valued as
    // a whole however many layers it spanned. So the gate moves from products to ROWS.
    //
    // And there is a second, stronger exemption that needs no uniformity at all: the residual IS the
    // pool's debit BY CONSTRUCTION (the order's recorded figure less every row that recorded its own
    // share), so a refund taking EVERY UNIT of the pool credits exactly that residual whatever the
    // per-row split was — the split cancels in the sum. That covers a many-row pool being wound down
    // completely by a refund that is not (yet) the order's last.
    //
    //   ONE unrecorded row          the rate is that row's own average across the units A2 valued
    //                               together. Allowed, and this is the legacy shape r4 exists for:
    //                               every allocation row in the database is basis-less on the day
    //                               this ships, and refusing them all would strand the backlog
    //                               permanently, which r4 already established is worse than the bug.
    //   k === n over the pool       the apportioned pounds sum to the recorded debit exactly.
    //                               Allowed.
    //   two or more rows, k < n     a share of a pool whose rows A2 priced separately and nothing on
    //                               record can tell apart. Refused on a partial.
    //
    // A FULL refund keeps the blend for every pool, unchanged: the residue closes the order to
    // precisely the open balance whatever the per-line split was.
    const orderRecordedDebit = orderAccounting?.allocationBatchAmount != null
      ? refundBoundaryNumber(orderAccounting.allocationBatchAmount)
      : null
    let recordedRowDebitTotal = 0
    let unrecordedRowQtyTotal = 0
    // o3d-o97 r6: the rows A2 priced SEPARATELY and that record no price. Two or more of them is
    // what makes the apportioned rate a rate A2 never applied — see above. Counted, not just
    // flagged, so the refusal can say how big the pool it could not split actually is.
    let unrecordedRowCount = 0
    const unrecordedRowProductIds = new Set<string>()
    for (const allocation of orderAccounting?.allocations ?? []) {
      const rowQty = Math.max(0, aReclassifiedRowQty(allocation))
      if (allocation.allocationBatchAmount != null) {
        recordedRowDebitTotal += Math.max(0, refundBoundaryNumber(allocation.allocationBatchAmount))
      } else if (rowQty > 0) {
        unrecordedRowQtyTotal += rowQty
        unrecordedRowCount += 1
        if (allocation.productId) unrecordedRowProductIds.add(allocation.productId)
      }
    }
    // Floored at zero: recorded rows summing past the order's own figure is a contradiction, and
    // the residual is not the place to resolve it — the cap below is.
    const residualDebitForUnrecordedRows = orderRecordedDebit == null
      ? 0
      : Math.max(0, orderRecordedDebit - recordedRowDebitTotal)
    const unrecordedRowUnitCost = unrecordedRowQtyTotal > 0
      ? residualDebitForUnrecordedRows / unrecordedRowQtyTotal
      : 0
    // o3d-o97 r5: true only when a rate was actually apportioned (a zero residual prices the rows at
    // zero, which is an under-reversal the residue closes, not a fabrication) AND that rate belongs
    // to no single product. This is what makes a PARTIAL refund refuse below.

    // Set whenever a refunded unit was priced from that residual rather than from its own row's
    // record. Named in the refusal note, because it is an apportionment rather than a posting.
    let allocationRowBasisMissing = false
    // o3d-o97 r6: how many of the pool's units this refund is actually reversing — the `k` above.
    // Accumulated here because this is the one place a unit is priced from the residual, so it
    // cannot drift from `allocationRowBasisMissing`.
    let unrecordedQtyRefunded = 0
    // What A2 debited for a pinned unit: the price on the pin itself (A2 stamps it, and its own fresh pins name no
    // allocation row), else the row's recorded price. Undefined = neither is on record.
    const recordedAllocationUnitCost = (entry: CostLayerSnapshotEntry, allocationId = entry.orderAllocationId): DecimalInput | undefined => (
      entry.postedUnitCostBase ?? (allocationId ? postedAllocationUnitCostByAllocationId.get(allocationId) : undefined)
    )
    const applyPostedAllocationUnitCosts = (entries: CostLayerSnapshotEntry[]): CostLayerSnapshotEntry[] => (
      entries.map((entry) => {
        const posted = recordedAllocationUnitCost(entry)
        if (posted != null) return { ...entry, unitCostBase: posted }
        const entryQty = refundBoundaryNumber(entry.qty)
        if (entryQty > 0) {
          allocationRowBasisMissing = true
          unrecordedQtyRefunded += entryQty
        }
        return { ...entry, unitCostBase: unrecordedRowUnitCost }
      })
    )

    // o3d-o97 r6 — WHAT AN ACCOUNT MOVED, WHICH IS NOT THE GROSS OF ONE SIDE.
    //
    // r2 read the CREDIT side of a journal's lines for the Allocated Inventory contra and r5 read
    // the DEBIT side for the A2 posting, each summing only the matching lines on the side it cared
    // about. A JOURNAL CAN TOUCH ONE ACCOUNT ON BOTH SIDES, and every reader of these figures is
    // asking what the account MOVED — how much relief it received, how much debit it is carrying —
    // which is the net, never one side's gross.
    //
    // It is not hypothetical for these journals in particular. Group B's is a WHOLE DAY's batch,
    // built line by line, and the reconciliation sweeps add their own rounding lines to it; A2's is
    // likewise a day's window; and both take their account codes from settings, so two roles
    // (Allocated Inventory and, say, the inventory-rounding-difference account) mapped to the SAME
    // code put both sides of a pair on one account.
    //
    // WORKED, on the A2 bound. A day's A2 journal debits Allocated Inventory £1,000 and — because
    // the rounding-difference account is mapped to the same code — credits it £700 in the same
    // journal. The account moved £300. An order records a £500 share of that batch.
    //   gross: 500 <= 1,000, so the share is "inside its batch", the basis resolves, and a full
    //     refund credits Allocated Inventory £500 against a journal that put £300 into it.
    //   net:   500 > 300, so the share cannot have come from this journal, the basis is UNRESOLVED,
    //     nothing is credited and the refund says why. The £300 stays open and visible.
    // The relief side fails the same way in the opposite direction: a batch crediting Allocated
    // £500 and debiting it £120 has relieved £380, and bounding a shipment's £400 recorded share by
    // the £500 gross lets a figure the journal did not deliver be subtracted from the open balance.
    //
    // An empty account code is not a match — an unconfigured account would otherwise sum every line
    // whose own accountCode is blank (o3d-o97 r2).
    // o3d-i0o6: moved to `@/lib/domain/accounting/allocation-debit-posting-proof` beside the proof it
    // feeds, unchanged, so the reverser on the other side of this contra reads the same lines the
    // same way.

    const priorUnearnedReversedRows = livePriorReversals
      .filter((row) => row.type === 'UNEARNED_REV_REVERSAL')
    // o3d-oyur (Codex r1 HIGH): a reversal whose lines are gone AND whose compaction summary is missing
    // (a legacy compacted row, no backfill) moved an UNKNOWN amount, which is not a zero one. Counting it as
    // zero raised the open unearned balance by whatever that reversal took and let this refund debit
    // Unearned Revenue again. Unknown withholds this refund's unearned reversal altogether (the safe
    // direction: it can only under-reverse, leaving a visible liability) and the refund says so.
    const unreadableUnearnedReversalRows = priorUnearnedReversedRows
      .filter((row) => unearnedReversalDebit(row, settings.unearnedRevenueAccount) == null)
    const priorUnearnedReversed = priorUnearnedReversedRows
      .reduce((sum, row) => sum + (unearnedReversalDebit(row, settings.unearnedRevenueAccount) ?? 0), 0)
    if (unreadableUnearnedReversalRows.length > 0) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: params.orderId,
          action: 'refund_unearned_reversal_withheld_unreadable_prior',
          tag: 'accounting',
          level: 'WARNING',
          description: `${unreadableUnearnedReversalRows.length} earlier UNEARNED_REV_REVERSAL journal(s) for this order have no readable lines and no preserved account summary (compacted before summaries existed), so how much unearned revenue they already reversed cannot be established. This refund reversed NO unearned revenue rather than risk reversing it twice: the unearned revenue account for this order needs reviewing.`,
          metadata: {
            orderId: params.orderId,
            refundId: params.refundId,
            unreadableReversalCount: unreadableUnearnedReversalRows.length,
          },
        },
      })
    }
    // o3d-3la07 (M7) + owner decision C. An UNEARNED_REV_REVERSAL that an operator settled as posted still counts in the
    // arithmetic above (the reversal is claimed to exist), but its figure is the QUEUED payload's, not a ledger read. A refund whose
    // reversal would DEPEND on such a row therefore does not stage its unearned-revenue reversal: it PARKS it (see `unearnedParked`
    // below) until an operator confirms the journal in the ledger (confirmAssertedUnearnedReversal). Nothing else about the refund
    // is held: its credit note, COGS reversal and allocation reversal do not read this figure, and staging them now is safe.
    const assertedUnearnedReversalRows = priorUnearnedReversedRows
      .filter((row) => ledgerStanding(row) === 'ASSERTED_POSTED')
    const confirmedAssertedIds = await loadConfirmedJournalIds(tx, assertedUnearnedReversalRows.map((row) => row.id))
    const unconfirmedAssertedUnearnedRows = assertedUnearnedReversalRows.filter((row) => {
      if (confirmedAssertedIds.has(row.id)) return false
      const debit = unearnedReversalDebit(row, settings.unearnedRevenueAccount)
      return debit != null && debit > 0.005
    })

    // o3d-o97 r5 — WHAT A JOURNAL ROW PROVES, WHICH IS NEVER ITS STATUS.
    //
    // r4 did the hard half of this: it made every relief record NAME the journal that was to carry
    // it, so a figure could be resolved back to a row instead of taken on trust. Then it read the
    // ANSWER off `status` — SYNCED counted the recorded pounds as relief, CANCELLED counted them as
    // a relief of zero — and a status is not an answer:
    //
    //   SYNCED      says THE ROW SETTLED. It does not say which accounts the journal touched, nor
    //               with how much. r3 established exactly this for the A2 amount ("the amount names
    //               no ledger") and r4 lost it one field along: a Group B journal is a WHOLE DAY's
    //               batch, its account codes come from settings that can be re-mapped between the
    //               posting and the refund, and the per-shipment figure beside it is a share of a
    //               total nobody re-checked.
    //   CANCELLED   says THE ROW WAS ABANDONED — by the cross-connector orphan sweep, by an order
    //               cancellation, or by an operator — none of which can see whether the remote call
    //               had already landed, because the processors post BEFORE persisting SYNCED. It is
    //               the same class of fact as FAILED (o3d-ju8t), and reading it as "credited
    //               nothing" over-states the open balance and over-credits the account.
    //
    // What a journal DID is written in the journal: its own payload lines, one of which names this
    // account and carries the pounds. So proof is (a) EVERY row settled, and (b) its lines legible,
    // and then (c) the figure comes from the lines. Anything else is UNPROVED and refuses.
    //
    // ILLEGIBLE is its own answer and is not a refusal. `backReferenceEvidenceCompactedAt`
    // compaction drops `payload` from a row it keeps, so a settled row can be present with nothing
    // readable on it. That is the same epistemic position as a row retention has deleted outright —
    // "finished, outcome no longer legible" — and it is resolved the same way, by the caller, to
    // whichever side moves the least money.
    // o3d-i0o6: the rule this block spells out is now STATED ONCE, in
    // `lib/domain/accounting/allocation-debit-posting-proof.ts`, and imported by both readers of it —
    // this path and `allocation-service.reverseOrphanedAllocationPosting`, which used to answer the
    // same question off a different field and get a different answer. Nothing about the rule changed
    // here; it moved so there is one copy of it to be right.

    // o3d-o97 r4 — WHAT MAKES A RELIEF FIGURE *POSTED* RATHER THAN *QUEUED*.
    //
    // r3 proved, on the A2 side, that an amount written beside a stamp implies no journal: the log
    // is raised only when the window's ROUNDED total is positive, the queued-to-posted step is a
    // DIFFERENT transaction, and the amount names no ledger. It then wrote the two RELIEF records
    // — `Shipment.allocatedReliefAmount` and `SalesOrderRefund.allocatedReliefAmount` — and trusted
    // them exactly the way it had just stopped trusting the A2 amount: recorded, therefore relieved.
    //
    // The direction of that error is what makes it a money bug rather than an untidiness. Relief is
    // SUBTRACTED from the debit, so counting relief that never posted SHRINKS the open balance, the
    // refund credits less than the account holds, and on a FULL refund — which closes both daily
    // batch windows for ever — the difference is stranded permanently with nothing left to notice
    // it. Reading a CANCELLED journal as relief does the same.
    //
    // So a recorded figure is resolved against the journal that was to carry it, answering r3's own
    // three reasons in the same order:
    //
    //   NO JOURNAL RAISED   a relief record that names no journal. Group B stamps the id whenever
    //                       its journal carried a CR Allocated line, so this means the window's
    //                       ROUNDED COGS total was zero and the figure is necessarily sub-penny:
    //                       zero relief, right to within half a penny. A LARGER amount with no id
    //                       cannot have come from that writer and is refused.
    //   NOT SETTLED         PENDING/PROCESSING — queued. The pounds have not moved and may never.
    //                       Not counted as relief, and not counted as zero either: REFUSED, because
    //                       either guess moves real money on a coin flip. FAILED is refused too
    //                       (o3d-ju8t: a FAILED row does not prove nothing was posted). o3d-o97 r5:
    //                       AND SO IS CANCELLED, which r4 read as the one terminal answer that WAS
    //                       evidence. It is not — see `proveJournalPosting` above: cancelling is an
    //                       abandonment written by a sweep or an operator who cannot see whether the
    //                       call had already landed. Reading it as a relief of zero over-states the
    //                       open balance and credits the account pounds it never held.
    //   ANOTHER LEDGER      a relief raised on a connector that is not the one this reversal would
    //                       be raised on, or against an account that is not the one configured as
    //                       Allocated Inventory today, cannot be netted against this credit. r5
    //                       checks the JOURNAL ROW's connector as well as the stamp beside the
    //                       amount, because only the row is the ledger's own record of the fact.
    //   NOT WHAT IT SAYS    o3d-o97 r5, and the finding r4 was still open to: a settled journal
    //                       whose OWN LINES do not carry the credit the record claims. SYNCED says
    //                       the row settled, never what it credited — so the lines are read, the
    //                       account is matched, and a record claiming more relief than the journal
    //                       credited in total, or naming a journal that credits that account
    //                       nothing at all, is refused rather than netted.
    //
    // WHAT IS *NOT* REFUSED, and why: a recorded relief whose journal row has been DELETED. That is
    // the case r3 added these columns for, and it is not the queued case. `data-retention` deletes
    // an accounting sync row only once it is out of POSTABLE_ACCOUNTING_SYNC_STATUSES — i.e. SYNCED
    // or CANCELLED — and past the cutoff, so an absent row is not a queued one; it is a finished
    // one whose outcome is no longer legible. Between the two readings left, counting the recorded
    // amount is the one that MOVES THE LEAST MONEY: if it had in fact been cancelled the refund
    // under-reverses and leaves part of a debit standing (visible, repairable), while reading zero
    // over-credits an account for pounds it never held (silent, and wrong in the ledger). Absence is
    // still not treated as positive evidence of relief — it is treated as no evidence, resolved to
    // the least destructive side, and it is the reason the amount is recorded on a row retention
    // never deletes in the first place.
    //
    // o3d-o97 r6 — AND AN ABSENCE RESOLVED THE LEAST-DESTRUCTIVE WAY IS STILL AN ABSENCE, SO IT HAS
    // TO SAY SO. The reading above is right about the pounds and was silent about the reasoning,
    // and that silence is a defect on its own: the relief record is COUNTED, the open balance
    // shrinks, the refund credits less, and nothing on the refund row or in the invariant report
    // distinguishes it from a relief proved out of a journal's own lines.
    //
    // The combination that makes it a repair signal rather than a footnote: a relief journal that
    // was CANCELLED and never posted refuses while its row survives (r5 — `proveJournalPosting`
    // rejects any non-SYNCED row), and then `retention_sync_logs_months` DELETES that row, because
    // CANCELLED is terminal. From that moment the same record resolves to "posted" at the recorded
    // amount. RETENTION HAS MANUFACTURED A RESOLUTION: the refusal that was standing yesterday is
    // gone today, the invariant stops reporting the order, and the under-reversal — a debit left
    // standing in Allocated Inventory that nothing points at — becomes permanent on a FULL refund.
    //
    // So the third verdict, ASSUMED: the pounds are counted exactly as before (the reading that
    // moves the least money is unchanged), and the reason is recorded on the refund row alongside
    // any refusal, so the finding stands until a human resolves it. It does NOT withhold the
    // reversal — an assumption is not a refusal, and treating it as one would strand the very
    // pre-column and post-retention cases these columns were added to survive.
    type AllocatedReliefVerdict =
      | { kind: 'posted' }
      | { kind: 'none' }
      | { kind: 'assumed'; reason: string }
      | { kind: 'unresolved'; reason: string; maySettle?: true }


    // Resolves a relief record that names its own journal — Group B stamps the row's id, connector
    // and account on the shipment. `recorded` is the pounds the record claims.
    const resolveAllocatedReliefPosting = async (record: {
      syncLogId: string | null
      connector: string | null
      accountCode: string | null
      subject: string
      recorded: number
    }): Promise<AllocatedReliefVerdict> => {
      if (record.recorded <= 0) return { kind: 'none' }
      if (!record.syncLogId) {
        if (record.recorded < 0.005) return { kind: 'none' }
        return {
          kind: 'unresolved',
          reason: `${record.subject} records £${record.recorded.toFixed(2)} of Allocated Inventory relief but names no journal, so whether that credit was ever raised — and in which ledger — cannot be established`,
        }
      }
      if (record.connector && record.connector !== params.activeConnector) {
        return {
          kind: 'unresolved',
          reason: `${record.subject} credited Allocated Inventory on ${record.connector}, but this reversal would be raised on ${params.activeConnector ?? 'a ledger that cannot be named (no accounting connector is active)'} — relief in one ledger cannot be netted against a debit in another`,
        }
      }
      if (record.accountCode && record.accountCode !== settings.allocatedInventoryAccount) {
        return {
          kind: 'unresolved',
          reason: `${record.subject} credited account ${record.accountCode}, but Allocated Inventory is configured as ${settings.allocatedInventoryAccount} today, so that relief did not touch the account this reversal would credit`,
        }
      }
      const journal = await tx.accountingSyncLog.findUnique({
        where: { id: record.syncLogId },
        select: { connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
      })
      // Deleted by retention once terminal: read as the recorded amount, the least destructive of
      // the two readings left — but ASSUMED, not proved (o3d-o97 r6). Retention deletes SYNCED and
      // CANCELLED rows alike, so this absence is equally consistent with a relief that never
      // posted; counting it silently is how a refusal that was standing becomes a resolution.
      if (!journal) {
        // A journal that WAS a shadow also expires with retention, but the durable shadow record keeps naming it: that absence is not "settled or
        // abandoned, counted from the record", it is a posting IMS never sent, so the refusal that stood while the row existed must go on standing.
        if (await shadowRecordNamesSyncLog(tx, record.syncLogId)) {
          return {
            kind: 'unresolved',
            reason: `the ${GROUP_B_RELIEF_UNPROVED_MARKER} Allocated Inventory £${record.recorded.toFixed(2)} for ${record.subject} is a SHADOW IMS recorded instead of sending (the row has since expired, the shadow record has not), so whether that credit reached any ledger cannot be established`,
          }
        }
        return {
          kind: 'assumed',
          reason: `${record.subject}'s £${record.recorded.toFixed(2)} of Allocated Inventory relief was counted from its own record because the journal it names is no longer on record (retention) — retention deletes cancelled journals as well as settled ones, so whether those pounds ever reached the account is not established`,
        }
      }
      // o3d-o97 r5: the ROW's own connector, not just the stamp beside the amount. The stamp is
      // written by the same statement as the figure and can only be as right as that writer was;
      // the row is the ledger's own record of which books it was raised into.
      if (journal.connector && journal.connector !== params.activeConnector) {
        return {
          kind: 'unresolved',
          reason: `the journal that was to credit Allocated Inventory £${record.recorded.toFixed(2)} for ${record.subject} was raised on ${journal.connector}, but this reversal would be raised on ${params.activeConnector ?? 'a ledger that cannot be named (no accounting connector is active)'} — a credit in one set of books cannot be netted against a debit in another`,
        }
      }
      // o3d-o97 r5 — AND NOW WHAT IT CREDITED, from its own lines. Group B's journal covers a WHOLE
      // DAY, so the lines give the batch's total CR to Allocated Inventory, not this shipment's
      // share; the share is the recorded figure, and the journal BOUNDS it. Two ways to fail:
      const proof = proveJournalPosting([journal], settings.allocatedInventoryAccount, 'credit')
      // Payload compacted off a settled row (backReferenceEvidenceCompactedAt): the same position
      // as a row retention deleted, resolved the same way — the recorded amount stands, and says
      // that it stands on the record rather than on the journal (o3d-o97 r6).
      if (proof.kind === 'illegible') {
        return {
          kind: 'assumed',
          reason: `${record.subject}'s £${record.recorded.toFixed(2)} of Allocated Inventory relief was counted from its own record because its journal has settled but its lines have been compacted off the row, so what that journal actually credited to ${settings.allocatedInventoryAccount} cannot be read`,
        }
      }
      if (proof.kind === 'unproved') {
        return {
          kind: 'unresolved',
          ...(journalsMayStillSettle([journal]) ? { maySettle: true as const } : {}),
          reason: `the ${GROUP_B_RELIEF_UNPROVED_MARKER} Allocated Inventory £${record.recorded.toFixed(2)} for ${record.subject} is ${unprovedJournalClause(proof)} — whether those pounds moved is not established, and guessing either way moves real money`,
        }
      }
      if (proof.amount <= 0) {
        return {
          kind: 'unresolved',
          reason: `${record.subject} records £${record.recorded.toFixed(2)} of Allocated Inventory relief, but the journal it names credits nothing to ${settings.allocatedInventoryAccount} — the record and the journal disagree about what was relieved, so how much of the A2 debit is open cannot be established`,
        }
      }
      if (record.recorded > proof.amount + 0.005) {
        return {
          kind: 'unresolved',
          reason: `${record.subject} records £${record.recorded.toFixed(2)} of Allocated Inventory relief, more than the £${proof.amount.toFixed(2)} its journal credited to ${settings.allocatedInventoryAccount} in total — a share cannot exceed the batch it came from, so that figure cannot be netted against the A2 debit`,
        }
      }
      return { kind: 'posted' }
    }

    // o3d-o97 r3 — THE ALLOCATED CONTRA THIS ORDER'S PRIOR REFUNDS RELIEVED, and — separately —
    // whether that is KNOWN at all.
    //
    // r2 read it off the live reversal journals alone. That is neither FINAL nor DURABLE:
    //
    //   not final    the query counted PENDING and PROCESSING rows as relief. Those are pounds
    //                that have not moved yet. Kept, deliberately — the refund is blocked while an
    //                earlier one still owes a retry (scjz.22), so a queued reversal is work that
    //                completes, and counting it errs towards UNDER-reversing (a debit left
    //                standing) rather than crediting an account twice.
    //   not durable  the row is HARD-DELETED by `retention_sync_logs_months` the moment it is
    //                terminal and past the cutoff. With the row gone the relief read ZERO and the
    //                residue below reversed the WHOLE A2 debit a second time. A record that
    //                survives the crash and then expires is not evidence.
    //
    // So the relief now comes from a record on the REFUND ROW, which retention never deletes, and
    // the sync log is only the fallback for refunds written before that column existed. Four
    // outcomes per prior refund, and the fourth REFUSES rather than assuming zero:
    let priorRefundAllocationRelief = 0
    // EVERY reason is kept (one per prior refund / order-level reversal), never last-wins: a reason the release does not re-check must stay in the note even when a later one names an operator.
    const priorRefundReliefUnresolved: string[] = []
    // o3d-o97 r6: relief counted from a record because its journal could not be read — deleted by
    // retention, or compacted. Not a refusal (the pounds are counted, the reversal is not withheld),
    // but it MUST reach the refund row, or retention silently turns an unproved relief into a
    // resolved one and the standing invariant stops reporting the order.
    const assumedReliefNotes: string[] = []
    let assumedReliefTotal = 0
    // Which of the blocking reasons collected below rest only on journals that can still post (journalRowMayStillSettle).
    const reasonsThatMaySettle = new Set<string>()
    // Order-scoped reversal rows (referenceType 'SalesOrder') belong to no refund in particular,
    // so they are counted whole. There is no per-order row to record them on.
    for (const row of livePriorReversals) {
      if (row.type !== 'UNEARNED_REV_REVERSAL' || row.referenceType !== 'SalesOrder') continue
      // o3d-3la07 (M7, AMOUNT): an operator-asserted reversal's lines are what was QUEUED, not a ledger
      // figure, so it is not counted as relief: the order's open balance is UNRESOLVED and the refund
      // says why (the existing `priorRefundReliefUnresolved` branch), exactly as for a prior refund's
      // own journal below. Queued (PENDING/PROCESSING) rows keep counting, as they always have.
      if (ledgerStanding(row) === 'ASSERTED_POSTED') {
        priorRefundReliefUnresolved.push(`an order-level Allocated Inventory reversal journal was ${ASSERTED_SETTLED_CLAUSE} (${describeJournalRowState(row)}) - IMS did not verify it against the ledger, and its lines are what was queued, so how much it credited Allocated Inventory cannot be established`)
        continue
      }
      // o3d-oyur (Codex r1 HIGH): null is UNKNOWN (lines compacted away, no summary), never zero relief.
      const orderLevelRelief = journalNetMovement(row, settings.allocatedInventoryAccount, 'credit')
      if (orderLevelRelief == null) {
        priorRefundReliefUnresolved.push(`an order-level Allocated Inventory reversal journal (${describeJournalRowState(row)}) has no readable lines and no preserved account summary, so how much it already credited Allocated Inventory cannot be established`)
        continue
      }
      priorRefundAllocationRelief += orderLevelRelief
    }
    for (const priorRefund of orderAccounting?.refunds ?? []) {
      // (1) THE RECORD the refund wrote when it decided its own reversal — RESOLVED, not trusted.
      //
      // o3d-o97 r4: r3 added this column and read it as posted relief on sight. It is written
      // inside the reversal transaction, BEFORE the UNEARNED_REV_REVERSAL sync exists at all: that
      // sync is queued afterwards, in a different transaction (queueRefundAccountingActions), and
      // the remote call is later still. So the recorded amount says what the earlier refund DECIDED
      // to credit, never what reached a ledger — the same distinction r3 drew for A2 and then lost
      // one field along.
      //
      // The refund carries no journal id of its own (the row does not exist when the amount is
      // written), so the journal is found the way the double-reversal guard already finds it: by
      // reference, on the active connector. That is the SAME three-part identity A2 stamps and
      // nothing weaker — the row's existence proves it was created, `referenceType`/`referenceId`
      // tie it to this refund and nothing else, and the query is scoped to the connector this
      // reversal would be raised on — so no extra column is owed here.
      //
      // o3d-o97 r5: AND THE FIGURE NOW COMES FROM THE JOURNAL'S OWN LINES, not from the column.
      // r4 took the amount from the column and only the verdict from the row, which is the same
      // "SYNCED means it credited what I say it credited" inference in a smaller place. Unlike
      // Group B's, this journal is raised for ONE REFUND, so its CR to the Allocated Inventory
      // account IS exactly what that refund relieved — no share, no apportionment, no bound needed.
      // The column stays the fallback for the case it was added for: the row deleted by
      // `retention_sync_logs_months`, or its payload compacted off it.
      if (priorRefund.allocatedReliefAmount != null) {
        const recordedRelief = refundBoundaryNumber(priorRefund.allocatedReliefAmount)
        // A recorded ZERO is the refund saying it raised no CR Allocated line at all — there is no
        // journal to look for, and no pounds either way.
        if (recordedRelief <= 0) continue
        const ownReversalRows = priorReversals.filter((row) => (
          row.type === 'UNEARNED_REV_REVERSAL' &&
          row.referenceType === 'SalesOrderRefund' &&
          row.referenceId === priorRefund.id
        ))
        // No row at all: retention has taken a TERMINAL row (only SYNCED and CANCELLED rows are
        // ever deleted), which is precisely what this column exists to survive. Count it — the
        // reading that moves the least money — exactly as r3 does, and SAY that it was counted on
        // the record rather than on a journal (o3d-o97 r6): "only SYNCED and CANCELLED are deleted"
        // includes CANCELLED, so this absence is exactly as consistent with a relief that never
        // reached the ledger, and counting it silently retires the refusal that stood yesterday.
        if (ownReversalRows.length === 0 && priorRefund.accountingRetryRequired) {
          // o3d-fj4m: NOT retention. A refund that still owes its accounting has had nothing queued (or its
          // queue never answered), so the absence of its journal is the ordinary state of an unfinished hand-off
          // - counting the recorded amount would credit Allocated Inventory against relief that was never
          // raised. Refused rather than counted: whether the retry will ever post it is not established.
          // (A new refund is normally blocked while this flag stands - scjz.22 - so this is the net under it
          // for a flag set after the later refund was created, or a path that bypasses that check.)
          priorRefundReliefUnresolved.push(`prior refund ${priorRefund.id} recorded £${recordedRelief.toFixed(2)} of Allocated Inventory relief and STILL OWES its accounting, and its reversal journal has not been queued - nothing was credited to ${settings.allocatedInventoryAccount} for it, so how much of the A2 debit is still open cannot be established until that refund's accounting is retried`)
          continue
        }
        if (ownReversalRows.length === 0 && (await findDurableShadowRecords(tx, 'xero', [{ subjectType: 'SalesOrderRefund', exactIds: [priorRefund.id], operations: ['inventory.journals'] }])).length > 0) {
          // The reversal journal was recorded as a shadow and its row has expired with retention; the record persists. Not "counted from the record".
          priorRefundReliefUnresolved.push(`prior refund ${priorRefund.id} recorded £${recordedRelief.toFixed(2)} of Allocated Inventory relief under a reversal journal IMS recorded as a SHADOW instead of sending (the row has since expired, the shadow record has not), so whether that credit reached any ledger cannot be established`)
          continue
        }
        if (ownReversalRows.length === 0) {
          priorRefundAllocationRelief += recordedRelief
          assumedReliefTotal += recordedRelief
          assumedReliefNotes.push(`prior refund ${priorRefund.id}'s £${recordedRelief.toFixed(2)} of Allocated Inventory relief was counted from its own record because its reversal journal is no longer on record (retention) — retention deletes cancelled journals as well as settled ones, so whether those pounds ever reached the account is not established`)
          continue
        }
        const proof = proveJournalPosting(ownReversalRows, settings.allocatedInventoryAccount, 'credit', { excludeProvenNotPosted: true })
        if (proof.kind === 'illegible') {
          // A settled row whose payload was compacted away. Same position as no row at all, and
          // recorded as an assumption for the same reason (o3d-o97 r6).
          priorRefundAllocationRelief += recordedRelief
          assumedReliefTotal += recordedRelief
          assumedReliefNotes.push(`prior refund ${priorRefund.id}'s £${recordedRelief.toFixed(2)} of Allocated Inventory relief was counted from its own record because its reversal journal has settled but its lines have been compacted off the row, so what it actually credited to ${settings.allocatedInventoryAccount} cannot be read`)
        } else if (proof.kind === 'unproved') {
          const reason = `prior refund ${priorRefund.id} recorded £${recordedRelief.toFixed(2)} of Allocated Inventory relief but its reversal journal is ${unprovedJournalClause(proof)} — whether that credit reached the ledger is not established, so how much of the A2 debit is still open cannot be either`
          priorRefundReliefUnresolved.push(reason)
          if (journalsMayStillSettle(rowsThatMayHaveReachedLedger(ownReversalRows))) reasonsThatMaySettle.add(reason)
        } else {
          // PROVED. The pounds are the journal's own CR to this account — which may legitimately be
          // ZERO (a settled reversal that credited a different account, or none), and a proved zero
          // is a fact: none of that part of the debit was relieved, so this refund may take it all.
          priorRefundAllocationRelief += proof.amount
        }
        continue
      }
      // (2) It claimed no ALLOCATION-source units, so it cannot have relieved the allocated
      // contra at all — whatever became of its journal. A monetary-only or shipped-only refund
      // is the common case, and this is durable: the snapshot is written for every line.
      const claimedAllocationUnits = priorRefund.lines.some((line) => (
        parseCostLayerSnapshot(line.costLayerSnapshot).some((entry) => entry.source === 'allocation')
      ))
      if (!claimedAllocationUnits) continue
      // (3) Its reversal sync still exists, so what it credited can be read off the journal itself.
      const ownRows = priorReversals.filter((row) => (
        row.type === 'UNEARNED_REV_REVERSAL' &&
        row.referenceType === 'SalesOrderRefund' &&
        row.referenceId === priorRefund.id
      ))
      if (ownRows.length > 0) {
        // o3d-o97 r4: r3 counted PENDING/PROCESSING as relief and read FAILED as zero; both are
        // guesses in the direction that moves money — o3d-ju8t established that a FAILED row does
        // NOT prove nothing was posted, so zero relief there can over-credit the account.
        //
        // o3d-o97 r5: and the same now goes for CANCELLED, which r4 still read as a proved zero.
        // With no recorded column behind this branch there is nothing to fall back on either, so an
        // ILLEGIBLE payload on a settled row refuses here rather than resolving to a figure.
        const proof = proveJournalPosting(ownRows, settings.allocatedInventoryAccount, 'credit', { excludeProvenNotPosted: true })
        if (proof.kind === 'proved') {
          priorRefundAllocationRelief += proof.amount
        } else if (proof.kind === 'illegible') {
          priorRefundReliefUnresolved.push(`prior refund ${priorRefund.id} claimed allocated units and its reversal journal has settled, but the journal's lines are no longer on the row, so how much it credited Allocated Inventory cannot be established`)
        } else {
          const reason = `prior refund ${priorRefund.id} claimed allocated units and its reversal journal is ${unprovedJournalClause(proof)} — how much it has already credited Allocated Inventory cannot be established`
          priorRefundReliefUnresolved.push(reason)
          if (journalsMayStillSettle(rowsThatMayHaveReachedLedger(ownRows))) reasonsThatMaySettle.add(reason)
        }
        continue
      }
      // (4) It claimed allocated units and NOTHING says what it did with them. Reading that as
      // zero relief is what double-credits the account.
      priorRefundReliefUnresolved.push(`prior refund ${priorRefund.id} claimed allocated units but its reversal journal is no longer on record (retention), so how much it already credited Allocated Inventory cannot be established`)
    }

    // o3d-0i5y r12 / o3d-xlk7 — THE THIRD RELIEF SOURCE: WHAT AN ALLOCATION_REVERSAL ALREADY
    // CREDITED BACK OUT OF ALLOCATED INVENTORY.
    //
    // THE DEFECT THIS CLOSES, measured on both branches rather than guessed. Group A2 debits
    // Allocated Inventory for an order's allocated units. o3d-o97 (merged as #635) says how many of
    // those pounds are still open — `allocationBatchAmount` less relief it can PROVE — and it knows
    // exactly two relief sources: Group B's per-shipment `allocatedReliefAmount`, and each earlier
    // refund's `allocatedReliefAmount`. o3d-batch-shiporder raises ALLOCATION_REVERSAL journals from
    // four callers (the allocator's re-file, the deallocation teardown, the manual editor, the
    // over-allocation rebalancer) for units ORPHANED off an order — units that will not ship and
    // were not refunded, so NEITHER of those two sources will ever describe them.
    //
    // An ALLOCATION_REVERSAL is neither, so it was invisible to the subtraction. Reverse £30 of
    // orphaned units in March, refund the order in full in June, and the residue credits the SAME
    // £30 a second time: Allocated Inventory ends £30 to the good with nothing in IMS saying so.
    // Nothing double-counts on either branch alone — this only becomes reachable when both are
    // present, which is why it is fixed here, on the side that arrived second.
    //
    // WHY COUNTING IT HERE, RATHER THAN REMOVING THE REVERSAL. The reversal is not redundant with
    // anything merged: o3d-o97 states in `allocated-inventory-debit.ts` that reversing an orphaned
    // debit is deliberately NOT attempted there ("there is no credit note to carry that reversal and
    // it needs a sync type of its own"), and it is the refund side of the contra that it owns. The
    // two halves are complementary, and the only thing they disagreed about is this arithmetic.
    //
    // AND IT IS PROVED THE SAME WAY EVERY OTHER RELIEF HERE IS PROVED — from the journal's OWN
    // LINES, netted (`proveJournalPosting`), never from a status and never from a recorded figure
    // taken on trust. Four outcomes, matching the prior-refund block above exactly:
    //
    //   PROVED       every reversal row settled and legible: the relief is what those journals
    //                actually credited to the configured Allocated Inventory account, netted, so a
    //                journal that touches the account on both sides counts only its net movement.
    //   ASSUMED      the order records reversals whose journals can no longer be read — deleted by
    //                `retention_sync_logs_months` (it deletes CANCELLED rows as well as SYNCED
    //                ones), or with their payload compacted off a settled row. The recorded figure
    //                is counted, because that is the reading that MOVES THE LEAST MONEY: counting
    //                it can only UNDER-reverse, leaving a visible standing debit, while ignoring it
    //                credits the account pounds it does not hold. The assumption is recorded on the
    //                refund row so retention cannot quietly turn it into a resolution.
    //   UNRESOLVED   a reversal row that is present and NOT SYNCED — PENDING, PROCESSING, FAILED or
    //                CANCELLED. None of those says what reached the ledger (o3d-ju8t for FAILED,
    //                o3d-o97 r5 for CANCELLED: a status is not a posting), and guessing either way
    //                moves real money, so the refund refuses and says which journal.
    //   NONE         the order has never had a reversal raised for it, which is every order until
    //                one is.
    //
    // The RECORDED figure is the durable half and the journals are the provable half, and both are
    // needed: `retention_sync_logs_months` hard-deletes these rows once terminal, and an orphaning
    // can precede its order's refund by many months.
    let allocationReversalRelief = 0
    let allocationReversalReliefUnresolved: string | null = null
    {
      const reversalRows = priorReversals.filter((row) => (
        row.type === 'ALLOCATION_REVERSAL' && row.referenceType === 'SalesOrder'
      ))
      const recordedReversalTotalAllAttempts = orderAccounting?.allocationReversalAmount != null
        ? refundBoundaryNumber(orderAccounting.allocationReversalAmount)
        : 0
      // PER-ATTEMPT RELIEF. `allocationReversalAmount` is a running total that counted each attempt the moment it was
      // enqueued, so an attempt PROVEN never to have posted (a cancelled row whose standing proves it, e.g. after the
      // connector was switched away and back) is still inside it. Its pounds are NOT relief - the debit they would
      // have credited is still open - so they come off the recorded total here, at the attempt's own journal amount
      // (payload lines, or the compacted per-account nets). Only a legible row can be subtracted: a proven-never-posted
      // row whose amount cannot be read stays in `unsettled` and the refund stays UNRESOLVED.
      // Rows on another connector are not read (the query is scoped to the active connector, as the double-reversal
      // guard requires); their pounds stay in the recorded total and count as assumed relief below, the direction
      // that moves the least money. The trim path reads the same recorded total without rows and is unchanged.
      // The amount is read on the CURRENTLY configured Allocated Inventory account. A row that credits nothing there
      // (the account was re-mapped after the attempt, or the row has no allocation credit line) cannot be subtracted:
      // reading it as 0 would leave its pounds in assumed relief and under-credit silently, so it stays in
      // `unsettled` and the refund stays UNRESOLVED.
      const neverPostedAmount = (row: typeof reversalRows[number]): number => (
        ledgerStanding(row) === 'PROVEN_NOT_POSTED' && journalNetsReadable(row)
          ? (journalNetMovement(row, settings.allocatedInventoryAccount, 'credit') ?? 0)
          : 0
      )
      const neverPostedRows = reversalRows.filter((row) => neverPostedAmount(row) > 0.005)
      const neverPostedTotal = neverPostedRows.reduce((sum, row) => addMoney(sum, toDecimal(neverPostedAmount(row))), toDecimal(0))
      const recordedReversalTotal = Math.max(0, roundQuantity(
        subtractMoney(toDecimal(recordedReversalTotalAllAttempts), neverPostedTotal),
        2,
      ).toNumber())
      // o3d-3la07 (M8): "settled" for an AMOUNT is a CONFIRMED, SYNCED row. An operator-asserted
      // reversal is unsettled here - it lands in the existing UNRESOLVED branch below. A proven-never-posted
      // attempt with a readable amount is already netted off the recorded total above, so it is not a gap.
      const unsettled = reversalRows.filter((row) => !journalRowProvesAmount(row) && !neverPostedRows.includes(row))
      // Read only when `unsettled` is empty (below), i.e. when EVERY remaining row proves an amount.
      const legible = reversalRows.filter((row) => journalRowProvesAmount(row) && journalNetsReadable(row))
      if (unsettled.length > 0) {
        // Deliberately BEFORE the arithmetic, and a refusal rather than a partial figure: an
        // in-flight or abandoned reversal is pounds that may or may not have moved, and either
        // guess is wrong in the ledger. The refusal names the statuses so an operator can see which.
        allocationReversalReliefUnresolved = `this order has ${unsettled.length} Allocated Inventory reversal journal(s) recorded ${unprovedJournalClause({
          statuses: [...new Set(unsettled.map((row) => describeJournalRowState(row)))].join('/'),
          asserted: unsettled.some((row) => ledgerStanding(row) === 'ASSERTED_POSTED'),
        })} — whether those pounds have left Allocated Inventory is not established, so how much of the A2 debit is still open cannot be either`
        if (unsettled.every(journalRowMayStillSettle)) reasonsThatMaySettle.add(allocationReversalReliefUnresolved)
      } else {
        const proof = proveJournalPosting(legible, settings.allocatedInventoryAccount, 'credit')
        // `proveJournalPosting` answers 'unproved'/'absent' for an EMPTY list, which here means only
        // that no legible reversal survives — not that none was raised. The recorded total is what
        // answers that, below.
        const provedRelief = legible.length > 0 && proof.kind === 'proved' ? proof.amount : 0
        allocationReversalRelief = provedRelief
        // Whatever the record claims beyond what the surviving journals can account for belongs to
        // a reversal retention has taken or compacted. Counted, and SAID to be counted on the
        // record rather than on a journal (the o3d-o97 r6 'assumed' verdict, same wording, same
        // reason).
        const unreadable = roundQuantity(
          subtractMoney(toDecimal(recordedReversalTotal), toDecimal(provedRelief)),
          2,
        ).toNumber()
        if (unreadable > 0.005) {
          allocationReversalRelief += unreadable
          assumedReliefTotal += unreadable
          assumedReliefNotes.push(`£${unreadable.toFixed(2)} of this order's recorded Allocated Inventory reversal relief was counted from its own record because the journal(s) that raised it can no longer be read — deleted by retention, or compacted off a settled row — and retention deletes cancelled journals as well as settled ones, so whether those pounds ever left the account is not established`)
        }
      }
    }

    // o3d-o97 r2: THE RECORD of the Allocated Inventory contra Group B relieved — its CR Allocated
    // equals the dispatch COGS it debited, per journaled shipment. Valued at the ORIGINALLY-POSTED
    // basis (immutable CogsEntry rows, 6oyu.5), never at the current layer cost: a later landed-cost
    // revaluation rewrites the snapshot and Shipment.cogsBatchAmount in place while posting only to
    // COGS/Inventory, so the Allocated relief stays exactly what Group B credited.
    // `orderAccounting.shipments` is already filtered to journaled shipments, so an un-journaled
    // dispatch contributes nothing here — its allocated contra is still open, which is what lets
    // consumeAllocationCostForLine reverse it.
    //
    // o3d-o97 r3: FROM THE RECORD GROUP B WROTE, not from the CogsEntry rows. r2 valued this at the
    // "immutable posted basis" — but `retention_stock_movements_months` HARD-DELETES the
    // StockMovement rows and their CogsEntry children outright (data-retention.ts), and once they
    // are gone the derivation below silently degrades: it re-values the stored line snapshot at the
    // CURRENT (revalued) layer cost, or — for a shipment whose lines carry no stored snapshot at
    // all — returns ZERO, which reads as "Group B relieved nothing" and reverses its relief a
    // second time. So `Shipment.allocatedReliefAmount`, written in the same UPDATE as
    // `shipmentJournalDate`, is the source; the derivation is only for shipments journaled before
    // that column existed, and it REFUSES when its own basis has expired.
    let postedGroupBAllocationRelief = toDecimal(0)
    const groupBReliefUnresolved: string[] = []
    for (const shipment of orderAccounting?.shipments ?? []) {
      if (shipment.allocatedReliefAmount != null) {
        // o3d-o97 r4: RESOLVED through the journal Group B named, not taken on the amount alone.
        // `shipmentJournalDate` says the shipment passed through the Group B window; it does not
        // say the window raised a CR Allocated Inventory line (a window whose ROUNDED COGS total is
        // zero raises a revenue-only journal), nor that the journal reached a ledger.
        const recordedRelief = refundBoundaryNumber(shipment.allocatedReliefAmount)
        const verdict = await resolveAllocatedReliefPosting({
          syncLogId: shipment.allocatedReliefSyncLogId,
          connector: shipment.allocatedReliefConnector,
          accountCode: shipment.allocatedReliefAccountCode,
          subject: `shipment ${shipment.id}`,
          recorded: recordedRelief,
        })
        if (verdict.kind === 'unresolved') {
          groupBReliefUnresolved.push(verdict.reason)
          if (verdict.maySettle) reasonsThatMaySettle.add(verdict.reason)
          continue
        }
        if (verdict.kind === 'assumed') {
          // o3d-o97 r6: counted, and reported as counted-on-the-record. Not a refusal.
          assumedReliefTotal += recordedRelief
          assumedReliefNotes.push(verdict.reason)
        }
        if (verdict.kind === 'posted' || verdict.kind === 'assumed') {
          postedGroupBAllocationRelief = addMoney(postedGroupBAllocationRelief, toDecimal(recordedRelief))
        }
        // 'none' contributes zero relief, which is a FACT and not a gap: the contra never received
        // this shipment's credit, so the whole of it is still open for the reversal to take.
        continue
      }
      let derived = toDecimal(0)
      let basisIntact = true
      for (const shipmentLine of shipment.lines) {
        // The stored snapshot does not name its own shipment line — the consume path stamps that
        // on at take time (takeFromSnapshotEntries), and the posted-cost lookup is keyed by it —
        // so stamp it here the same way before valuing.
        const entries = (shipmentLineSnapshots.get(shipmentLine.id) ?? []).map((entry) => ({
          ...entry,
          shipmentLineId: shipmentLine.id,
        }))
        if (entries.length === 0) {
          // A journaled line that dispatched units and can show no basis for them: its movement
          // and CogsEntry rows have been swept. Zero here is a wrong answer, not a small one.
          if (refundBoundaryNumber(shipmentLine.qty) > 0) basisIntact = false
          continue
        }
        for (const entry of entries) {
          if (!postedShipmentUnitCostByKey.has(postedShipmentUnitCostKey(shipmentLine.id, entry.costLayerId))) {
            // The snapshot survived but the posted unit cost behind it did not, so the only
            // valuation left is the CURRENT layer cost — the exact revaluation 6oyu.5 forbids.
            basisIntact = false
          }
        }
        derived = addMoney(
          derived,
          sumCostLayerSnapshot(applyPostedShipmentUnitCosts(entries, postedShipmentUnitCostByKey)),
        )
      }
      if (!basisIntact) {
        groupBReliefUnresolved.push(`shipment ${shipment.id} was journaled but the dispatch cost rows behind its Allocated Inventory relief have been swept by stock-movement retention, so how much Group B already credited cannot be established`)
        continue
      }
      postedGroupBAllocationRelief = addMoney(postedGroupBAllocationRelief, derived)
    }

    const lineContexts = (orderAccounting?.lines ?? []).map((line) => ({
      id: line.id,
      productId: line.productId,
      description: line.description,
      qty: refundBoundaryNumber(line.qty),
      totalBase: refundBoundaryNumber(line.totalBase),
      fulfillmentRequirements: line.fulfillmentRequirements,
    }))

    // scjz.20: refund quantities are in SALES-LINE (kit) units, but shipment lines
    // and cost-layer snapshots are in COMPONENT units (a KIT ships its expanded
    // components). Build per-line component requirements (component productId ->
    // units per 1 sales-line unit) so the cost consume can convert kit qty to the
    // component qty its snapshot is denominated in, and measure shipped qty as
    // kit-equivalent COVERAGE rather than a raw component-unit sum.
    //
    // o3d-kouj: FROM THE LINE'S PINNED RECIPE. This is the money end of the snapshot. These factors
    // decide how much cost basis a refund reverses, and the basis being relieved was recorded — by
    // dispatch onto the shipment line, and by Group A2 onto the allocation row — in the component
    // units of the recipe the order was ALLOCATED from. Re-deriving them from the current graph is
    // what made a kit re-composed after dispatch reverse the wrong quantity of the right layers:
    // too little and COGS never reconciles, too much and the reversal eats another line's basis and
    // the whole refund fails closed on "only M available across recorded shipments".
    const fulfillmentGraph = await loadFulfillmentProductGraph(
      tx,
      (orderAccounting?.lines ?? []).map((line) => line.productId).filter((id): id is string => !!id),
    )
    const componentFactorsByLine = new Map<string, Map<string, number>>()
    const requirementsByLine = new Map<string, FulfillmentRequirement[]>()
    for (const line of lineContexts) {
      if (!line.productId) continue
      const requirements = lineFulfillmentRequirements(line, fulfillmentGraph)
      componentFactorsByLine.set(line.id, new Map(requirements.map((requirement) => [requirement.productId, requirement.factor.toNumber()])))
      requirementsByLine.set(line.id, requirements.map((requirement) => ({
        productId: requirement.productId,
        factor: requirement.factor.toNumber(),
      })))
    }

    const shipmentComponentRows = (orderAccounting?.shipments ?? []).flatMap((shipment) =>
      shipment.lines.map((line) => ({ lineId: line.lineId, productId: line.productId, qty: refundBoundaryNumber(line.qty) })),
    )
    const shippedQtyByLine = calculateCoverageByLine(requirementsByLine, shipmentComponentRows)
    let totalRecognized = 0
    for (const shipment of orderAccounting?.shipments ?? []) {
      totalRecognized += refundBoundaryNumber(shipment.revenueRecognizedAmount)
    }

    const remainingShippedQtyByLine = new Map<string, number>()
    const remainingUnshippedQtyByLine = new Map<string, number>()

    for (const line of lineContexts) {
      const shippedQty = Math.min(line.qty, shippedQtyByLine.get(line.id) ?? 0)
      const unshippedQty = Math.max(0, line.qty - shippedQty)
      remainingShippedQtyByLine.set(line.id, shippedQty)
      remainingUnshippedQtyByLine.set(line.id, unshippedQty)
    }

    // "Is anything still to ship" is decided from a SECOND pair of maps: shipped coverage, ordered qty and refunded
    // qty per line. The pair above replays each earlier refund as it was BOOKED (`bookedUnshippedQty`, NULL = shipped-first).
    // This pair follows it, except where a refund counts against what is still to ship without having been booked so
    // (`toShipUnshippedFirst`; for a refund booked before the column, one that recorded no returned stock).
    const toShipShippedQtyByLine = new Map(remainingShippedQtyByLine)
    const toShipUnshippedQtyByLine = new Map(remainingUnshippedQtyByLine)

    // A THIRD VIEW, FOR ALLOCATED INVENTORY: what has LEFT, journaled or not. Staging above reads journaled shipments only,
    // but a unit on a dispatched shipment is Group B's to relieve, so no refund takes its allocation basis.
    const unjournaledDispatched = (await tx.shipment.findMany({
      where: { orderId: params.orderId, status: 'SHIPPED', shipmentJournalDate: null },
      select: {
        id: true,
        status: true,
        shipmentJournalDate: true,
        warehouseId: true,
        cogsRelievedFromInventoryAt: true,
        lateCostShares: true,
        lines: { select: { id: true, lineId: true, productId: true, qty: true, costLayerSnapshot: true } },
      },
    })).filter((shipment) => shipment.status === 'SHIPPED' && !shipment.shipmentJournalDate)
    const unjournaledRows = unjournaledDispatched.flatMap((shipment) =>
      shipment.lines.map((line) => ({ lineId: line.lineId, productId: line.productId, qty: refundBoundaryNumber(line.qty) })),
    )
    const dispatchedComponentRows = [...shipmentComponentRows, ...unjournaledRows]
    const dispatchedCoverage = calculateCoverageByLine(requirementsByLine, dispatchedComponentRows)
    const dispatchedShippedQtyByLine = new Map(lineContexts.map((line) => [line.id, Math.min(line.qty, dispatchedCoverage.get(line.id) ?? 0)]))
    const dispatchedUnshippedQtyByLine = new Map(lineContexts.map((line) => [line.id, Math.max(0, line.qty - (dispatchedShippedQtyByLine.get(line.id) ?? 0))]))
    const unshippedAtStart = new Map(dispatchedUnshippedQtyByLine)

    for (const priorRefund of orderAccounting?.refunds ?? []) {
      // A chargeback takes the money back for goods the customer keeps: shipped units first, like the booking.
      const priorNothingCameBack = !priorRefund.chargeback
        && !hasRecordedReturn(priorRefund.returnShipmentQty) && priorRefund.returnCostSplit == null
      for (const priorRefundLine of priorRefund.lines) {
        const consumed = {
          lineId: priorRefundLine.salesOrderLineId,
          productId: priorRefundLine.productId,
          description: priorRefundLine.description,
          qty: refundBoundaryNumber(priorRefundLine.qty),
          totalBase: refundBoundaryNumber(priorRefundLine.totalBase),
          unitPriceBase: refundBoundaryNumber(priorRefundLine.unitPriceBase),
        }
        const booked = priorRefundLine.bookedUnshippedQty == null ? null : refundBoundaryNumber(priorRefundLine.bookedUnshippedQty)
        consumeRefundLineQuantity(
          lineContexts,
          remainingShippedQtyByLine,
          remainingUnshippedQtyByLine,
          consumed,
          booked ?? 0,
        )
        consumeRefundLineQuantity(
          lineContexts,
          toShipShippedQtyByLine,
          toShipUnshippedQtyByLine,
          consumed,
          booked != null ? toShipUnshippedFirst(priorRefund, booked) : priorNothingCameBack ? Number.POSITIVE_INFINITY : 0,
        )
        consumeRefundLineQuantity(
          lineContexts,
          dispatchedShippedQtyByLine,
          dispatchedUnshippedQtyByLine,
          consumed,
          booked != null ? cancelledUnshippedFirst(priorRefund, booked) : priorNothingCameBack ? Number.POSITIVE_INFINITY : 0,
        )
      }
    }

    let shippedQtyRevenue = 0
    let unshippedQtyRevenue = 0
    let nonQtyRevenue = 0
    const refundLayerSnapshots = new Map<string, CostLayerSnapshotEntry[]>()
    const shipmentLineAvailability = new Map<string, CostLayerSnapshotEntry[]>()
    const allocationAvailability = new Map<string, CostLayerSnapshotEntry[]>()

    for (const shipment of orderAccounting?.shipments ?? []) {
      for (const shipmentLine of shipment.lines) {
        shipmentLineAvailability.set(
          shipmentLine.id,
          shipmentLineSnapshots.get(shipmentLine.id) ?? [],
        )
      }
    }

    for (const allocation of orderAccounting?.allocations ?? []) {
      allocationAvailability.set(
        allocation.id,
        parseCostLayerSnapshot(allocation.costLayerSnapshot),
      )
    }

    for (const shipment of orderAccounting?.shipments ?? []) {
      // ACC-H12: Group A2 pinned only the units still to ship when it ran for an order shipped before payment, so
      // a costed shipment's units have nothing to relieve on the allocation row. Reducing the pin by them would
      // consume units that are still allocated and strand their Allocated Inventory debit.
      if (shipment.cogsRelievedFromInventoryAt) continue
      for (const shipmentLine of shipment.lines) {
        for (const entry of shipmentLineSnapshots.get(shipmentLine.id) ?? []) {
          if (!entry.orderAllocationId) continue
          const available = allocationAvailability.get(entry.orderAllocationId) ?? []
          // Relieve the allocation by QTY, not exact costLayerId: dispatch consumes
          // FIFO-oldest layers that can differ from the allocation's pinned ones, so
          // a costLayerId match would leave the shipped qty available for an unshipped
          // refund to wrongly reverse allocation cost for already-shipped units
          // (cogs-audit scjz.21; mirrors the daily-sync relief).
          allocationAvailability.set(
            entry.orderAllocationId,
            reduceSnapshotByQty(available, entry.qty),
          )
        }
      }
    }

    // What Group B will still credit to Allocated Inventory for those shipments: their recorded cost, or (no snapshot yet,
    // or a late landed cost that goes to Transit) the allocation basis their units hold.
    let dispatchedAwaitingRelief = toDecimal(0)
    for (const shipment of unjournaledDispatched) {
      if (shipment.cogsRelievedFromInventoryAt) continue
      const snapshots = shipment.lines.map((line) => parseCostLayerSnapshot(line.costLayerSnapshot))
      const costed = parseLateCostShares(shipment.lateCostShares).length === 0
        && shipment.lines.every((line, index) => !(refundBoundaryNumber(line.qty) > 0) || snapshots[index].length > 0)
      if (costed) for (const entries of snapshots) dispatchedAwaitingRelief = addMoney(dispatchedAwaitingRelief, sumCostLayerSnapshot(entries))
      for (const shipmentLine of shipment.lines) {
        // By quantity, from the rows the snapshot names; a line with no snapshot yet (or units it does not cover) comes off
        // this line's rows for the component, the shipment's warehouse first.
        let left = refundBoundaryNumber(shipmentLine.qty)
        const relieve = (allocationId: string, wanted: number) => {
          const available = allocationAvailability.get(allocationId)
          if (!available) return
          const taken = Math.min(wanted, left, available.reduce((sum, entry) => sum + refundBoundaryNumber(entry.qty), 0))
          if (!(taken > 0)) return
          const reduced = reduceSnapshotByQty(available, taken)
          if (!costed) {
            // Valued only: these units are not being refunded here, so they say nothing about the refund's own basis.
            const debit = (entries: CostLayerSnapshotEntry[]) => sumCostLayerSnapshot(entries.map((entry) => ({ ...entry, unitCostBase: recordedAllocationUnitCost(entry, allocationId) ?? unrecordedRowUnitCost })))
            dispatchedAwaitingRelief = addMoney(dispatchedAwaitingRelief, subtractMoney(debit(available), debit(reduced)))
          }
          allocationAvailability.set(allocationId, reduced)
          left -= taken
        }
        for (const entry of parseCostLayerSnapshot(shipmentLine.costLayerSnapshot)) {
          if (entry.orderAllocationId) relieve(entry.orderAllocationId, refundBoundaryNumber(entry.qty))
        }
        const rows = (orderAccounting?.allocations ?? [])
          .filter((allocation) => allocation.lineId === shipmentLine.lineId && allocation.productId === shipmentLine.productId)
          .sort((a, b) => Number(b.warehouseId === shipment.warehouseId) - Number(a.warehouseId === shipment.warehouseId))
        for (const allocation of rows) relieve(allocation.id, left)
      }
    }

    for (const priorRefund of orderAccounting?.refunds ?? []) {
      for (const priorRefundLine of priorRefund.lines) {
        for (const entry of parseCostLayerSnapshot(priorRefundLine.costLayerSnapshot)) {
          if (entry.source === 'shipment' && entry.shipmentLineId) {
            const available = shipmentLineAvailability.get(entry.shipmentLineId) ?? []
            shipmentLineAvailability.set(
              entry.shipmentLineId,
              reduceSnapshotByCostLayer(available, [{ costLayerId: entry.costLayerId, qty: entry.qty }]),
            )
          }
        }
      }
    }

    // What earlier refunds took off each row, netted as every reader of the pins nets it.
    const priorRefundLinesOfOrder = (orderAccounting?.refunds ?? []).flatMap((refund) => refund.lines)
    for (const [allocationId, relieved] of refundRelievedEntriesByAllocation(priorRefundLinesOfOrder)) {
      allocationAvailability.set(allocationId, splitSnapshotByRefunds(allocationAvailability.get(allocationId) ?? [], relieved).rest)
    }

    // Taken-over units still to be passed over, per refund line, shipment and component: the same rows the restock leaves out.
    const adoptedKey = (refundLineId: string, shipmentId: string, productId: string) => `${refundLineId}|${shipmentId}|${productId}`
    const adoptedLeft = new Map<string, number>()
    for (const row of params.adoptedRows ?? []) {
      if (!row.refundLineId || !row.shipmentId) continue
      const key = adoptedKey(row.refundLineId, row.shipmentId, row.productId)
      adoptedLeft.set(key, (adoptedLeft.get(key) ?? 0) + row.qty)
    }

    const consumeShipmentCostForLine = (lineId: string, qty: number, refundLineId: string): CostLayerSnapshotEntry[] => {
      const matchingShipmentLines = (orderAccounting?.shipments ?? [])
        .flatMap((shipment) => shipment.lines)
        .filter((line) => line.lineId === lineId)
      if (matchingShipmentLines.length === 0) return []
      // scjz.20: `qty` is in SALES-LINE (kit) units, but each shipment line's
      // cost-layer snapshot is denominated in COMPONENT units. A KIT line ships every
      // component, so reverse `qty * componentFactor` of each component's basis
      // (componentFactor === 1 for SIMPLE products, leaving them unchanged). Without
      // this conversion a kit refund reverses only `qty` component units instead of
      // `qty * factor`, under-reversing COGS so inventory/GL can never reconcile.
      const factors = componentFactorsByLine.get(lineId)
      const componentProductIds = new Set(
        matchingShipmentLines.map((line) => line.productId).filter((id): id is string => !!id),
      )
      const consumed: CostLayerSnapshotEntry[] = []
      for (const componentProductId of componentProductIds) {
        const factor = factors?.get(componentProductId) ?? 1
        let remainingQty = qty * factor
        // First use up, without reversing it, the cost of the units the refund took over.
        for (const shipment of orderAccounting?.shipments ?? []) {
          for (const shipmentLine of shipment.lines) {
            if (shipmentLine.lineId !== lineId || shipmentLine.productId !== componentProductId) continue
            const key = adoptedKey(refundLineId, shipment.id, componentProductId)
            const skip = Math.min(adoptedLeft.get(key) ?? 0, remainingQty)
            if (!(skip > 0)) continue
            const available = shipmentLineAvailability.get(shipmentLine.id) ?? []
            const passed = takeFromSnapshotEntries(available, skip, { shipmentLineId: shipmentLine.id, source: 'shipment' })
            const passedQty = skip - passed.remainingQty
            adoptedLeft.set(key, (adoptedLeft.get(key) ?? 0) - passedQty)
            remainingQty -= passedQty
            shipmentLineAvailability.set(shipmentLine.id, reduceSnapshotByCostLayer(available, passed.taken.map((entry) => ({ costLayerId: entry.costLayerId, qty: entry.qty }))))
          }
        }
        for (const shipment of orderAccounting?.shipments ?? []) {
          for (const shipmentLine of shipment.lines) {
            if (
              shipmentLine.lineId !== lineId ||
              shipmentLine.productId !== componentProductId ||
              remainingQty <= 0
            )
              continue
            const available = shipmentLineAvailability.get(shipmentLine.id) ?? []
            const taken = takeFromSnapshotEntries(available, remainingQty, {
              shipmentLineId: shipmentLine.id,
              source: 'shipment',
            })
            // 6oyu.5: value the reversed shipment units at the ORIGINALLY-POSTED
            // COGS, not the current (possibly revalued) layer cost.
            consumed.push(...applyPostedShipmentUnitCosts(taken.taken, postedShipmentUnitCostByKey))
            remainingQty = taken.remainingQty
            shipmentLineAvailability.set(
              shipmentLine.id,
              reduceSnapshotByCostLayer(
                available,
                taken.taken.map((entry) => ({ costLayerId: entry.costLayerId, qty: entry.qty })),
              ),
            )
          }
        }
        if (remainingQty > 0.0000001) {
          throw new Error(
            `Cannot reverse COGS for refunded line ${lineId} component ${componentProductId}: requested ` +
            `${(qty * factor).toFixed(4)} unit(s) of shipment cost basis but only ` +
            `${(qty * factor - remainingQty).toFixed(4)} available across recorded shipments. ` +
            `This usually means the cost-layer snapshot is stale or was cleared between batch runs.`,
          )
        }
      }
      return consumed
    }

    // Every take is limited to the pinned basis the line does not still need: each component keeps what is still to ship,
    // (ordered less cancelled units) x factor less what has already left. Units with NO basis (backordered when A2 ran, or
    // A2 not run yet) are booked with no Allocated Inventory relief instead of failing the refund. Units A2 DID debit
    // but whose pin is gone are still asked for, so the loss is reported below. The evidence is MONEY: the pins are worth
    // less than A2 debited. A row quantity above its pin proves nothing (a backorder filled after A2 grows the row in place).
    const lostBasisByScope = new Map<string, number>()
    const consumeAllocationCostForLine = (lineId: string, qty: number, cancelledUnits: number): CostLayerSnapshotEntry[] => {
      const matchingAllocations = (orderAccounting?.allocations ?? [])
        .filter((allocation) => allocation.lineId === lineId)
      if (matchingAllocations.length === 0) return []
      // scjz.20: allocations are COMPONENT-level (a KIT allocates each component), so
      // mirror the shipment consume and reverse `qty * componentFactor` per component.
      const factors = componentFactorsByLine.get(lineId)
      const componentProductIds = new Set(
        matchingAllocations.map((allocation) => allocation.productId).filter((id): id is string => !!id),
      )
      const consumed: CostLayerSnapshotEntry[] = []
      for (const componentProductId of componentProductIds) {
        const factor = factors?.get(componentProductId) ?? 1
        const rows = (orderAccounting?.allocations ?? [])
          .filter((allocation) => allocation.lineId === lineId && allocation.productId === componentProductId)
        const pinned = rows
          .flatMap((allocation) => allocationAvailability.get(allocation.id) ?? [])
          .reduce((sum, entry) => sum + refundBoundaryNumber(entry.qty), 0)
        const ordered = lineContexts.find((line) => line.id === lineId)?.qty ?? 0
        const gone = dispatchedComponentRows
          .filter((row) => row.lineId === lineId && row.productId === componentProductId)
          .reduce((sum, row) => sum + row.qty, 0)
        const scope = `${lineId}|${componentProductId}`
        if (!lostBasisByScope.has(scope)) {
          // Read once, before this refund takes anything from the scope.
          const debitedRows = rows.filter((row) => row.allocationBatchAmount != null)
          const debited = debitedRows.reduce((sum, row) => sum + refundBoundaryNumber(row.qty), 0)
          const takenBefore = (orderAccounting?.refunds ?? [])
            .flatMap((refund) => refund.lines)
            .flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot))
            .filter((entry) => entry.source === 'allocation' && debitedRows.some((row) => row.id === entry.orderAllocationId))
            .reduce((sum, entry) => sum + refundBoundaryNumber(entry.qty), 0)
          // Over the scope as a whole, so a pin carried to another row is not read as lost. A penny covers rounding.
          const debitedValue = debitedRows.reduce((sum, row) => sum + refundBoundaryNumber(row.allocationBatchAmount ?? 0), 0)
          const pinnedValue = rows.reduce((sum, row) => sum + refundBoundaryNumber(recordedPostedBasis(parseCostLayerSnapshot(row.costLayerSnapshot))), 0)
          // Pins with no price of their own are worth whatever their layer costs TODAY, so a revaluation alone would read
          // as a loss: the test answers only where every pin carries what was posted for it.
          const everyPinPriced = rows.every((row) => parseCostLayerSnapshot(row.costLayerSnapshot).every((entry) => entry.postedUnitCostBase != null))
          lostBasisByScope.set(scope, everyPinPriced && debitedValue - pinnedValue > 0.01 ? Math.max(0, debited - gone - takenBefore - pinned) : 0)
        }
        const stillToShip = Math.max(0, (ordered - cancelledUnits) * factor - gone)
        const requestedQty = Math.min(qty * factor, Math.max(0, pinned + (lostBasisByScope.get(scope) ?? 0) - stillToShip))
        let remainingQty = requestedQty
        for (const allocation of orderAccounting?.allocations ?? []) {
          if (
            allocation.lineId !== lineId ||
            allocation.productId !== componentProductId ||
            remainingQty <= 0
          )
            continue
          const available = allocationAvailability.get(allocation.id) ?? []
          // Unshipped units: the newest pins, since dispatch will consume from the oldest.
          const taken = takeFromSnapshotEntries([...available].reverse(), remainingQty, {
            orderAllocationId: allocation.id,
            source: 'allocation',
          })
          consumed.push(...applyPostedAllocationUnitCosts(taken.taken))
          const takenQty = remainingQty - taken.remainingQty
          remainingQty = taken.remainingQty
          allocationAvailability.set(allocation.id, reduceSnapshotTailByQty(available, takenQty))
        }
        if (remainingQty > 0.0000001) {
          throw new Error(
            `Cannot reverse COGS for refunded line ${lineId} component ${componentProductId}: requested ` +
            `${requestedQty.toFixed(4)} unit(s) of allocation cost basis but only ` +
            `${(requestedQty - remainingQty).toFixed(4)} available across recorded allocations. ` +
            `This usually means the cost-layer snapshot is stale or was cleared between batch runs.`,
          )
        }
      }
      return consumed
    }

    // o3d-hqvrp.26: a refund that returns no stock reverses NO shipped COGS. COGS is the cost of goods that
    // left; if the goods do not come back (no return warehouse), that cost stays expensed, exactly as for a
    // chargeback. A reversal would debit Inventory (or Stock in Transit) for units no cost layer backs. The
    // shipped cost is therefore not consumed either, so a later refund that does return those units still has
    // it. Unshipped allocation is still released below: those units never left stock.
    // A GIFT CARD WAS NEVER REVENUE (it posted to the liability account and was never deferred), so what a refund pays back on one reverses no Unearned Revenue. Its quantities and stock are booked as any line's.
    const orderedLines = orderAccounting?.lines ?? []
    const giftCardLineIds = new Set(orderedLines.filter((line) => line.giftCard === true).map((line) => line.id))
    const onlyGiftCards = orderedLines.length > 0 && giftCardLineIds.size === orderedLines.length
    const isGiftCardRefund = (line: CreatedRefundLine): boolean =>
      line.lineId ? giftCardLineIds.has(line.lineId) : onlyGiftCards && line.lineKind === 'sale'
    const refundRevenue = Math.round(params.refundLines.reduce((sum, line) => sum + (isGiftCardRefund(line) ? 0 : toNetRevenue(line.totalBase)), 0) * 100) / 100
    const stockReturned = Boolean(params.returnWarehouseId)
    // How this refund was recorded when it was created: what decides which units it is booked against.
    const bookedRefund = await tx.salesOrderRefund.findUnique({
      where: { id: params.refundId },
      select: {
        chargeback: true,
        externalRefundId: true,
        returnWarehouseId: true,
        inboxAdoptions: { select: { id: true } },
        lines: { select: { id: true, bookedUnshippedQty: true } },
      },
    })
    const recordedByLine = new Map((bookedRefund?.lines ?? []).map((line) => [line.id, line.bookedUnshippedQty]))
    const bookedUnshippedByLine = new Map<string, number>()
    for (const refundLine of params.refundLines) {
      const isCard = isGiftCardRefund(refundLine)
      const refundLineNet = isCard ? 0 : toNetRevenue(refundLine.totalBase)
      if (!refundLine.productId || refundLine.qty <= 0) {
        nonQtyRevenue += refundLineNet
        continue
      }

      // Unshipped units first, up to the number recorded at creation, when nothing came back. A line with nothing
      // recorded (created before the column) is booked shipped-first, as it always was.
      // A shop refund is booked with the number recorded at creation, which decided what was cancelled and what came back.
      const recorded = recordedByLine.get(refundLine.id)
      const bookedAsRecorded = recorded != null && bookedRefund != null && (isShopRefund(bookedRefund) || refundBookedNothingCameBack(bookedRefund))
      const unshippedFirst = bookedAsRecorded ? refundBoundaryNumber(recorded) : 0
      const allocation = consumeRefundLineQuantity(
        lineContexts,
        remainingShippedQtyByLine,
        remainingUnshippedQtyByLine,
        refundLine,
        unshippedFirst,
      )
      bookedUnshippedByLine.set(refundLine.id, allocation.lineAllocations.reduce((sum, taken) => sum + taken.unshippedQty, 0))
      shippedQtyRevenue += isCard ? 0 : allocation.shippedRevenue
      unshippedQtyRevenue += isCard ? 0 : allocation.unshippedRevenue
      consumeRefundLineQuantity(
        lineContexts,
        toShipShippedQtyByLine,
        toShipUnshippedQtyByLine,
        refundLine,
        bookedRefund ? toShipUnshippedFirst(bookedRefund, unshippedFirst) : unshippedFirst,
      )
      const dispatchedBefore = [...dispatchedUnshippedQtyByLine.values()].reduce((sum, qty) => sum + qty, 0)
      consumeRefundLineQuantity(
        lineContexts,
        dispatchedShippedQtyByLine,
        dispatchedUnshippedQtyByLine,
        refundLine,
        bookedRefund ? cancelledUnshippedFirst(bookedRefund, unshippedFirst) : unshippedFirst,
      )
      // WHAT IS RECORDED is what really had not shipped: the number fixed at creation for a refund that brought nothing
      // back, else never more than the units it cancelled. The booking may take more from its own unshipped pool (a
      // dispatched shipment not yet journaled), which is no reason to count those as cancelled.
      const cancelledNow = dispatchedBefore - [...dispatchedUnshippedQtyByLine.values()].reduce((sum, qty) => sum + qty, 0)
      const taken = bookedUnshippedByLine.get(refundLine.id) ?? 0
      bookedUnshippedByLine.set(refundLine.id, bookedAsRecorded ? unshippedFirst : Math.min(taken, cancelledNow))

      const costSnapshot: CostLayerSnapshotEntry[] = []
      for (const lineAllocation of allocation.lineAllocations) {
        // scjz.70: a chargeback keeps SHIPPED COGS as a loss (skip the shipment
        // consume — no COGS reversal, no restock; the customer keeps the goods), and
        // skipping it also avoids "Cannot reverse COGS…" failures on stale shipment
        // snapshots stranding the chargeback in retry (Codex). But UNSHIPPED allocated
        // qty is still in stock — not a loss — so its allocated-inventory contra MUST
        // still be reversed, or the A2 allocation journal stays unreversed while a
        // full refund clears inventoryAllocatedDate (Codex).
        if (lineAllocation.shippedQty > 0 && !params.chargeback && stockReturned) {
          costSnapshot.push(...consumeShipmentCostForLine(lineAllocation.lineId, lineAllocation.shippedQty, refundLine.id))
        }
        if (lineAllocation.unshippedQty > 0 && !params.costedShipmentsOnly) {
          const lineId = lineAllocation.lineId
          costSnapshot.push(...consumeAllocationCostForLine(
            lineId,
            lineAllocation.unshippedQty,
            Math.max(0, (unshippedAtStart.get(lineId) ?? 0) - (dispatchedUnshippedQtyByLine.get(lineId) ?? 0)),
          ))
        }
      }
      refundLayerSnapshots.set(refundLine.id, costSnapshot)
      nonQtyRevenue += isCard ? 0 : Math.max(0, refundLineNet - allocation.assignedRevenue)
    }

    const componentTotal = shippedQtyRevenue + unshippedQtyRevenue + nonQtyRevenue
    const roundingDelta = Math.round((refundRevenue - componentTotal) * 100) / 100
    if (roundingDelta > 0) {
      nonQtyRevenue += roundingDelta
    }

    // The shipment lines of the units taken from shipments not journaled yet (in-transit returns only).
    const unjournaledLines = new Map<string, { shipmentId: string; lineId: string }>()
    if (params.returnInTransit && params.returnWarehouseId && !params.chargeback && orderAccounting && groupBWillCostDispatched(orderAccounting)) {
      const journaledShipmentByLine = new Map((orderAccounting.shipments ?? []).flatMap((shipment) => shipment.lines.map((line) => [line.id, shipment.id] as const)))
      const journaledRows = [...refundLayerSnapshots].flatMap(([refundLineId, entries]) => entries.flatMap((entry): RefundReturnRow[] => {
        const productId = productIdByCostLayerId.get(entry.costLayerId)
        if (entry.source !== 'shipment' || !productId) return []
        return [{ productId, qty: refundBoundaryNumber(entry.qty), refundLineId, shipmentId: entry.shipmentLineId ? journaledShipmentByLine.get(entry.shipmentLineId) ?? null : null }]
      }))
      const units = await unjournaledInTransitReturnUnits(tx, {
        orderId: params.orderId,
        refundId: params.refundId,
        refundLines: params.refundLines,
        shipments: unjournaledDispatched.filter((shipment) => !shipment.cogsRelievedFromInventoryAt),
        journaledRows,
        neverJournaled: params.newStatus === 'REFUNDED' && !orderAccounting?.revenueDeferredDate && params.so.unearnedRevenueAmount == null,
      })
      for (const { row, shipmentLineId } of units) {
        if (!row.refundLineId || row.unitCostBase == null) continue
        const line = unjournaledDispatched.flatMap((shipment) => shipment.lines).find((candidate) => candidate.id === shipmentLineId)
        unjournaledLines.set(shipmentLineId, { shipmentId: row.shipmentId!, lineId: line?.lineId ?? '' })
        productIdByCostLayerId.set(row.sourceCostLayerId, row.productId)
        poLineIdByCostLayerId.set(row.sourceCostLayerId, row.poLineId ?? null)
        const entries = refundLayerSnapshots.get(row.refundLineId) ?? []
        entries.push(...serializeCostLayerSnapshot([{ costLayerId: row.sourceCostLayerId, qty: row.qty, unitCostBase: row.unitCostBase, shipmentLineId, source: 'shipment' }]))
        refundLayerSnapshots.set(row.refundLineId, entries)
      }
    }

    for (const refundLine of params.refundLines) {
      const costSnapshot = refundLayerSnapshots.get(refundLine.id) ?? []
      await tx.salesOrderRefundLine.update({
        where: { id: refundLine.id },
        data: {
          costLayerSnapshot: serializeCostLayerSnapshot(costSnapshot) as never,
          bookedUnshippedQty: (bookedUnshippedByLine.get(refundLine.id) ?? 0).toFixed(4),
        },
      })
    }

    if (params.returnWarehouseId) {
      // The shipment each staged unit came from (staging reads JOURNALED shipments only), so the return can be
      // reconciled with the fallback rows per source shipment.
      const shipmentIdByShipmentLineId = new Map<string, string>()
      for (const shipment of orderAccounting?.shipments ?? []) {
        for (const shipmentLine of shipment.lines) shipmentIdByShipmentLineId.set(shipmentLine.id, shipment.id)
      }
      for (const [shipmentLineId, from] of unjournaledLines) shipmentIdByShipmentLineId.set(shipmentLineId, from.shipmentId)
      snapshotReturnRows = params.refundLines.flatMap((refundLine) => (
        (refundLayerSnapshots.get(refundLine.id) ?? []).flatMap((entry) => {
          if (entry.source !== 'shipment') return []
          const productId = productIdByCostLayerId.get(entry.costLayerId)
          if (!productId) return []
          return [{
            productId,
            qty: refundBoundaryNumber(entry.qty),
            refundLineId: refundLine.id,
            unitCostBase: entry.unitCostBase,
            poLineId: poLineIdByCostLayerId.get(entry.costLayerId) ?? null,
            sourceCostLayerId: entry.costLayerId,
            shipmentId: entry.shipmentLineId ? shipmentIdByShipmentLineId.get(entry.shipmentLineId) ?? null : null,
          }]
        })
      ))
      // What is restocked is the staged rows plus the rest: a staged unit the refund took over would be put into stock twice.
      if (params.adoptedRows?.length) {
        const unitsOf = (rows: ReadonlyArray<RefundReturnRow>) => rows.reduce((units, row) => units.set(`${row.refundLineId}|${row.productId}`, (units.get(`${row.refundLineId}|${row.productId}`) ?? 0) + row.qty), new Map<string, number>())
        const rest = unitsOf(params.restockRows ?? [])
        for (const [key, units] of unitsOf(snapshotReturnRows)) {
          if (units > (rest.get(key) ?? 0) + 1e-6) throw new Error('The units taken over from the returns inbox could not be matched to the dispatched units yet, so nothing was booked. This happens while one shipment of the order has been through the nightly accounting batch and another has not; IMS then finishes the refund by itself after the next batch')
        }
      }
    }

    // THE REMAINDER SWEEP RESTS ON DURABLE FACTS ONLY. `priorUnearnedReversed` sums sync rows that
    // `retention_sync_logs_months` hard-deletes, so on its own it under-counts what earlier refunds already took and
    // the sweep would debit Unearned below zero. The sweep's prior-reversal figure therefore comes from each earlier
    // refund's own `unearnedReversedAmount` (refund rows are never deleted); a refund written before the column (NULL)
    // counts only through a sync row that is still readable, or the witness that it never staged. Any earlier refund
    // that is none of those makes the figure unprovable, and then the sweep does not run at all.
    let sweepPriorReversed = 0
    const sweepUnprovenRefundIds: string[] = []
    for (const row of priorUnearnedReversedRows) {
      if (row.referenceType === 'SalesOrderRefund') continue
      sweepPriorReversed += unearnedReversalDebit(row, settings.unearnedRevenueAccount) ?? 0
    }
    for (const priorRefund of orderAccounting?.refunds ?? []) {
      const rowsTotal = priorUnearnedReversedRows
        .filter((row) => row.referenceType === 'SalesOrderRefund' && row.referenceId === priorRefund.id)
        .reduce((sum, row) => sum + (unearnedReversalDebit(row, settings.unearnedRevenueAccount) ?? 0), 0)
      const rowCount = priorUnearnedReversedRows
        .filter((row) => row.referenceType === 'SalesOrderRefund' && row.referenceId === priorRefund.id).length
      if (priorRefund.unearnedReversedAmount != null) {
        sweepPriorReversed += Math.max(refundBoundaryNumber(priorRefund.unearnedReversedAmount), rowsTotal)
      } else if (rowCount > 0) {
        sweepPriorReversed += rowsTotal
      } else if (priorRefund.reversalStagingState === REVERSAL_STAGING_NOT_STAGED) {
        // never staged: owes and took nothing
      } else {
        sweepUnprovenRefundIds.push(priorRefund.id)
      }
    }
    // Open deferral after shipment recognition and every reversal known to have been taken: the larger of what the
    // readable journals say and what the refunds recorded durably, because retention only ever erodes the former.
    // It caps the line-driven reversal too, so a compacted journal cannot make an ordinary refund debit Unearned
    // below zero either.
    const remainingUnearned = unreadableUnearnedReversalRows.length > 0
      ? 0
      : Math.round(Math.max(
        0,
        refundBoundaryNumber(params.so.unearnedRevenueAmount) - totalRecognized
          - Math.max(sweepPriorReversed, priorUnearnedReversed)
          - refundBoundaryNumber(params.so.revenueDeferralUnwoundAmount ?? 0),
      ) * 100) / 100
    const sweepTrusted = unreadableUnearnedReversalRows.length === 0 && sweepUnprovenRefundIds.length === 0
    // Never more than the deferral stamped on the order less the recognition stamped on its shipments less every
    // reversal known to have been taken; and nothing at all when an earlier refund's reversal cannot be established.
    const sweepableUnearned = sweepTrusted ? remainingUnearned : 0

    // Shipped coverage, ordered and refunded qty per line, over lines that actually ship. A line that never ships
    // (no product, or a NON_INVENTORY product: a service or fee line) has nothing to wait for.
    // With no shippable line at all nothing proves the order is done shipping, so that stays outstanding.
    const shippableLines = lineContexts.filter((line) => (
      !!line.productId && fulfillmentGraph.get(line.productId)?.type !== 'NON_INVENTORY'
    ))
    const hasOutstandingUnshippedQty = shippableLines.length === 0
      || shippableLines.some((line) => (toShipUnshippedQtyByLine.get(line.id) ?? 0) > 0.0000001)
    const sweepWouldApply = params.newStatus === 'REFUNDED' || !hasOutstandingUnshippedQty
    if (sweepWouldApply && !sweepTrusted && unreadableUnearnedReversalRows.length === 0) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: params.orderId,
          action: 'refund_unearned_sweep_withheld_unproven_prior',
          tag: 'accounting',
          level: 'WARNING',
          description: `Refund ${params.refundId} did not sweep the order's remaining unearned revenue: ${sweepUnprovenRefundIds.length} earlier refund(s) have no recorded unearned reversal and no readable journal (retention deletes them), so how much of the deferral is still open cannot be established. Only the refund's own line value was reversed. Check the unearned revenue account for this order.`,
          metadata: {
            orderId: params.orderId,
            refundId: params.refundId,
            unprovenRefundIds: sweepUnprovenRefundIds,
          },
        },
      })
    }
    // 6oyu.5: shipment-source entries are valued at the ORIGINALLY-POSTED COGS
    // (applyPostedShipmentUnitCosts), so both the COGS reversal below and the
    // returned-stock new inventory layer (snapshotReturnRows, shipment-source only)
    // reverse/re-enter on the posted basis. Any post-dispatch landed-cost
    // revaluation delta therefore stays in COGS for the refunded units.
    const shipmentRefundSnapshot = params.refundLines.flatMap((line) => (
      (refundLayerSnapshots.get(line.id) ?? []).filter((entry) => entry.source === 'shipment')
    ))
    const allocationRefundSnapshot = params.refundLines.flatMap((line) => (
      (refundLayerSnapshots.get(line.id) ?? []).filter((entry) => entry.source === 'allocation')
    ))

    // o3d-o97 — THE ALLOCATED CONTRA THIS REFUND'S LINES DID NOT REACH.
    //
    // Group A2 (DAILY_BATCH_INVENTORY_ALLOC) posted DR Allocated Inventory / CR Inventory for this
    // order's allocated cost. Exactly three things relieve that contra and there is no fourth: a
    // Group B shipment journal (DR COGS / CR Allocated), a refund's allocation reversal (DR
    // Inventory / CR Allocated), and nothing else. Once refundStatus is FULL, Group A2 excludes this
    // order permanently (`refundStatus: { not: 'FULL' }`), and Group B only still relieves the units
    // already dispatched and waiting to be journaled. For everything else, the un-stage immediately
    // below is the last moment anything in IMS will look at this order's A2 posting.
    //
    // The line-driven reversal (`allocationRefundSnapshot`) only covers allocation cost the refund
    // LINES consumed, but `newStatus` is decided by AMOUNT (isFullRefundAmount), not by line
    // coverage. A monetary-only full refund — the WooCommerce shape carrying no productId and no
    // qty (o3d-w00) — consumes NO allocation cost at all, so today it reaches this un-stage with an
    // empty allocation snapshot: the stamp is cleared, and the whole A2 debit is stranded in
    // Allocated Inventory with nothing left in IMS that knows it is owed. The same happens, in
    // part, to any full-by-amount refund whose lines cover fewer units than the order allocated.
    //
    // WHAT HAS BEEN POSTED IS A RECORD, NOT A QUANTITY RE-DERIVED EACH PASS (o3d-o97 r2, the rule
    // o3d-0i5y round 8 established on the A2 side of the same contra). Round 1 answered "what is
    // still owed?" with `allocationAvailability` — the allocation rows' pinned layers as they stand
    // NOW, netted by whatever snapshots happen to sit on the shipment and refund rows NOW. That is a
    // re-derivation from mutable current state, and it was wrong three separate ways:
    //
    //   * IT REVALUED A HISTORICAL POSTING. A2 debited Allocated Inventory a fixed number of pounds.
    //     Landed-cost revaluation rewrites the pinned layers' unitCostBase in place
    //     (updateSnapshotsForCostLayerChange), and a transfer re-source rewrites which layers are
    //     pinned at all — so a £30 debit was reversed as £12 once the layers behind it fell to £4,
    //     stranding £18, and as £42 when they rose, moving £12 that was never in the account.
    //   * IT READ A PRIOR REFUND'S SNAPSHOT AS PROOF THAT REFUND'S REVERSAL POSTED. A refund line's
    //     costLayerSnapshot is written for EVERY line, unconditionally, in this same transaction,
    //     before any journal decision — and it long outlives the journal's fate. The reversal sync
    //     it belongs to can be CANCELLED as a cross-connector orphan when the active connector is
    //     switched (audit-46ry), or end FAILED against a locked period or an archived account, and
    //     a refund old enough to predate the allocation-reversal journal never had one at all. In
    //     every one of those the snapshot still says the units were relieved. (The one route that
    //     is NOT reachable is staging failing outright: scjz.22 blocks a further refund while a
    //     prior one still has accountingRetryRequired.) The snapshot says which units a refund
    //     CLAIMED; only a live sync log says which pounds it POSTED.
    //   * IT TREATED THE A2 STAMP AS EVIDENCE A2 POSTED. The stamp only says the order passed
    //     through the A2 window. A2 stamps EVERY order it selects, including ones it valued at
    //     zero — the batch journal is raised only when the window's total is positive, and it
    //     names no order individually — so a stamp on its own is consistent with this order having
    //     contributed nothing to any journal. A reversal posted wrongly is as bad as the original,
    //     so this path needs POSITIVE evidence of the original, not the absence of evidence
    //     against it.
    //
    // So all three inputs are RECORDS written BY the postings they stand for — and r3 makes each of
    // them survive the sweep whose entire job is deleting old rows:
    //
    //   posted    `SalesOrder.allocationBatchAmount` — the DR Allocated Inventory A2 wrote for THIS
    //             order, in the same UPDATE as the stamp. It is the same record
    //             `recreateMissingDailyBatchLogs` rebuilds the A2 journal from, so the two paths can
    //             never disagree about what A2 posted, and it is per-ORDER, so it survives
    //             allocation rows being deleted, re-created or re-pinned. r3 adds what the amount
    //             alone never said: WHICH JOURNAL carried it, whether that journal POSTED, and to
    //             WHICH LEDGER AND ACCOUNT (see the block below the narrative).
    //   relieved  every JOURNALED shipment's own `Shipment.allocatedReliefAmount`, written by Group
    //             B in the same UPDATE as `shipmentJournalDate`. r2 derived this from the CogsEntry
    //             dispatch rows instead, calling them immutable — they are, right up until
    //             `retention_stock_movements_months` HARD-DELETES them, after which the derivation
    //             re-values at the CURRENT layer cost or returns zero. It is still the fallback for
    //             shipments journaled before the column existed, and it now REFUSES rather than
    //             returning a number it cannot stand behind.
    //   relieved  every PRIOR refund's own `SalesOrderRefund.allocatedReliefAmount`, written by that
    //             refund when it decided its reversal. Its UNEARNED_REV_REVERSAL sync — r2's only
    //             source — is deleted by `retention_sync_logs_months` once terminal, and a missing
    //             row read as zero relief credits the same pounds twice. The sync is still consulted
    //             for pre-column refunds, and where it says nothing at all this refuses too.
    //
    //   relieved  o3d-0i5y r12 / o3d-xlk7 — every ALLOCATION_REVERSAL raised for this order, for
    //             units ORPHANED off it (re-allocated away, deallocated, edited out, rebalanced)
    //             that will therefore never reach either of the two sources above. This source did
    //             not exist when the list was written and an allocation reversal is NEITHER of the
    //             other two, so omitting it credited the same units a second time on the residue.
    //             Proved from those journals' own lines, netted; recorded durably on
    //             `SalesOrder.allocationReversalAmount` because retention hard-deletes the journals.
    //
    // The open balance is the arithmetic on those records — posted, less relieved — and it both
    // CAPS what this refund's lines may reverse and, on a full refund, supplies the residue no line
    // reached. No layer cost is consulted, so nothing downstream of A2 can revalue it.
    //
    // NOT a fix for the other un-stage sites — and o3d-0i5y r12 now IS, which is worth saying here
    // because this paragraph used to describe the gap as open. `resetAllocationAccountingIfStaged`
    // and `releaseOverallocations` un-stage an order that is NOT refunded; o3d-o97 r4 stopped them
    // nulling `allocationBatchAmount` where the debit stands, and o3d-batch-shiporder added the
    // sync type this note said was missing (`ALLOCATION_REVERSAL`) so those sites credit the
    // orphaned units instead of stranding them. What that costs is the netting above: a reversal is
    // relief, and relief this arithmetic cannot see is a debit reversed twice.

    // Read BEFORE the update at the bottom of this block clears the stamp. Read on EVERY refund,
    // not only a full one: the open balance it yields is what caps a PARTIAL line-driven reversal.
    const stagedA2 = await tx.salesOrder.findUnique({
      where: { id: params.orderId },
      select: {
        inventoryAllocatedDate: true,
        allocationBatchAmount: true,
        // o3d-i0o6 r3: the PASSES behind that cumulative figure. Without them the three columns
        // below describe the latest instalment and the amount describes all of them, and proving
        // the first against the second is how a credit was raised for pounds no journal carried.
        allocationBatchPasses: true,
        allocationBatchSyncLogId: true,
        allocationBatchConnector: true,
        allocationBatchAccountCode: true,
      },
    })
    // NULL and ZERO are different facts and must not collapse into one. A recorded £0 is A2
    // saying it valued this order at nothing — a KNOWN debit of zero, nothing to reverse and
    // nothing to refuse over. A NULL is A2 having recorded no figure at all.
    //
    // o3d-i0o6 r2: that distinction is drawn inside `proveAllocationDebitPosting` now, and the
    // `hasRecordedAllocationAmount` flag that used to draw it here is GONE rather than merely
    // unused — it was one of the three conditions guarding the open balance, and a second copy of a
    // rule the proof already applies is how the two came to disagree. What stays is the raw recorded
    // figure, used only to TELL AN OPERATOR what A2 put on the row; nothing decides on it.
    const postedAllocationDebit = refundBoundaryNumber(stagedA2?.allocationBatchAmount ?? 0)

    // o3d-o97 r3 — WHAT THE A2 AMOUNT PROVES, AND ABOUT WHICH LEDGER.
    //
    // r2 argued the amount is positive evidence A2 posted, because it is written in the SAME
    // UPDATE as the stamp. That establishes only that the A2 PASS RAN and valued this order. It
    // does not establish that a journal was created, that the journal reached a ledger, or WHICH
    // ledger — and the residue below credits an account off the back of all three:
    //
    //   no journal      the batch log is created only when the window's ROUNDED total is positive
    //                   (`totalAllocatedValueNumber > 0`), while the per-order amount is written
    //                   unconditionally. A window whose only member values at £0.004 stamps an
    //                   amount and raises nothing.
    //   never posted    the log is created PENDING inside the batch transaction. Everything after
    //                   that — the remote call — is a different transaction that can end FAILED,
    //                   or CANCELLED as a cross-connector orphan when the connector is switched.
    //   another ledger  the reversal is raised on the connector active NOW, against the Allocated
    //                   Inventory account configured NOW. A2 may have debited a different ledger,
    //                   or a different account in the same one.
    //
    // A2 now records all three with the amount: the sync log's OWN ID (a value that cannot exist
    // unless `createPendingSyncLog` created the row — see o3d-batch-billpay: a stamp nothing minted
    // can be trusted by nobody), the CONNECTOR, and the ACCOUNT CODE it debited (o3d-batch-realm: a
    // record must name which ledger it was raised against). The id is resolved back to the row to
    // read its status, so "queued" is not read as "posted".
    //
    // Rows staged BEFORE those columns existed carry null and keep the older amount-implies-posting
    // inference, unchanged. Nothing can retroactively prove a 2025 batch posted; what is available
    // is that every batch from here on says so itself.
    let allocationBasisUnresolved: string | null = null
    //
    // o3d-i0o6 — AND THE SIX REFUSALS ABOVE ARE NOW A FUNCTION, NOT A BLOCK, BECAUSE THIS WAS NEVER
    // THE ONLY READER. `allocation-service.reverseOrphanedAllocationPosting` credits this same
    // account, for units ORPHANED off an order rather than refunded, and it was deciding whether A2
    // had posted by reading `postedUnitCostBase` off the allocation snapshot — the per-entry twin of
    // `allocationBatchAmount`, written by the same statement, and disproved as evidence by the very
    // paragraphs above. One rule with two readers is one rule that gets fixed once and stays wrong
    // in the other place, so the rule moved to
    // `@/lib/domain/accounting/allocation-debit-posting-proof` and both readers import it. The
    // refusals, their order and their wording are unchanged.
    //
    // The one thing that IS different is that the connector is no longer optional. `if
    // (params.activeConnector && ...)` silently deleted the whole cross-ledger check whenever the
    // caller could not name the active connector, which is the permissive-default shape twice over
    // — so `null` now refuses on its own terms instead of waving the rest of the gate through.
    //
    // o3d-i0o6 r2 — AND IT IS ASKED UNCONDITIONALLY, BECAUSE THE STAMP IS NOT WHAT SAYS A DEBIT
    // POSTED.
    //
    // r1 ran the proof only `if (stagedA2?.inventoryAllocatedDate)`. That is the stamp deciding
    // whether the question about the ATTRIBUTION gets asked at all — the proof module's own opening
    // paragraph says the stamp must not be the discriminator, and the caller put it back one level
    // out. `inventoryAllocatedDate` is a lifecycle marker meaning "A2 still has work to do here",
    // and `resetAllocationAccountingIfStaged` CLEARS IT ON PURPOSE, on the declared-rewrite path,
    // while DELIBERATELY PRESERVING `allocationBatchAmount` and the whole journal attribution — so
    // that A2 comes back and posts the increment. That state is ordinary, reachable by any
    // allocation edit that adds quantity, and in it r1 skipped the proof entirely: a FAILED, a
    // CANCELLED or a CROSS-LEDGER A2 journal produced a full-value credit against a debit that never
    // posted in these books.
    //
    // So the question is asked of the attribution, always, and the stamp is left to the one job it
    // is evidence for — inside the proof, telling "A2 never ran" from "A2 ran and recorded no
    // figure" when there is no amount to read.
    const basis = await proveAllocationDebitPosting(tx, stagedA2 ? { ...stagedA2, orderId: params.orderId } : {
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
      allocationBatchPasses: null,
      allocationBatchSyncLogId: null,
      allocationBatchConnector: null,
      allocationBatchAccountCode: null,
    }, {
      activeConnector: params.activeConnector,
      allocatedInventoryAccount: settings.allocatedInventoryAccount,
    })
    // o3d-i0o6 r3 — `unattributed` IS A REFUSAL HERE TOO, AND SAYING SO IS THE HONEST HALF OF
    // CAPPING IT AT ZERO.
    //
    // r2 let it through as "not a refusal": a refund can fire years after the fact and legitimately
    // meets orders staged before the attribution columns existed, and for those the recorded amount
    // was the only evidence there was — so it kept the older amount-implies-posting inference and
    // credited the figure. r3 stops crediting it (the verdict carries no figure to credit), which
    // leaves the question of what an operator is TOLD.
    //
    // Left out of `allocationBasisUnresolved`, the answer would be: nothing true. The cap note below
    // would fire instead and print "an open balance of £0.00" — a FABRICATED FIGURE for a state
    // whose whole content is that the balance cannot be established, which is precisely the defect
    // o3d-o97 r6 removed from the refusal path. Worse, the un-stage at the bottom of this block is
    // conditional on this variable, so a silent `unattributed` would clear the A2 stamp and its
    // attribution on a full refund and destroy the evidence of the very debit it declined to credit.
    //
    // So an unprovable basis is reported as one, in the proof's own words, which name the recorded
    // figure for the human who has to go and post it by hand. `none` (a recorded £0.00) stays a
    // non-refusal: that is POSITIVE evidence there is nothing to reverse, not an absence of evidence.
    // EVERY blocking reason is recorded, not only the first: a note that kept just the A2 reason hid a Group B / prior-refund / reversal relief that
    // also refused, so the release (which re-reads this note) could pass on the A2 confirmation alone and net the unproved relief.
    const blockingReasons = [
      basis.kind === 'refused' || basis.kind === 'unattributed' ? basis.reason : null,
      ...groupBReliefUnresolved,
      ...priorRefundReliefUnresolved,
      allocationReversalReliefUnresolved,
    ].filter((reason): reason is string => !!reason)
    allocationBasisUnresolved = blockingReasons.length > 0 ? [...new Set(blockingReasons)].join(REASON_SEPARATOR) : null
    if (basis.kind === 'refused' && basis.maySettle) reasonsThatMaySettle.add(basis.reason)
    // o3d-3la07: a reversal withheld because a journal rests on an operator's assertion has no supported
    // resolving action yet; the note below carries the exact manual steps (assertedJournalRemedy), worded
    // for a FULL refund (the whole open balance) or a PARTIAL one (only what this refund withheld).
    const withheldOnAssertedJournal = allocationBasisUnresolved != null && isAssertedJournalRefusal(allocationBasisUnresolved)
    // o3d-o97 r6: the apportionment prices only SOME of the pool's unrecorded units and this refund
    // is PARTIAL, so neither of the two things that make the blend safe applies — the cap only bites
    // above the open balance and the residue only runs on a full refund, and a strict subset of a
    // pool whose internal rates are unknown is a guess whichever products it spans. See the worked
    // example beside `unrecordedRowUnitCost`.
    const apportionmentIsInexact = unrecordedRowUnitCost > 0
      && unrecordedRowCount > 1
      && unrecordedQtyRefunded < unrecordedRowQtyTotal - 0.0000001
    if (!allocationBasisUnresolved && allocationRowBasisMissing && apportionmentIsInexact && params.newStatus !== 'REFUNDED') {
      allocationBasisUnresolved = `some refunded units came from allocation rows carrying no posted A2 basis of their own, and this refund reverses ${unrecordedQtyRefunded} of the ${unrecordedRowQtyTotal} such unit(s) spread across ${unrecordedRowCount} separately-valued allocation rows (${unrecordedRowProductIds.size} product(s)) that share this order's remaining A2 debit of £${residualDebitForUnrecordedRows.toFixed(2)} — apportioning that debit by unit prices them at a blended rate A2 applied to no row, and a partial refund has neither the open-balance cap nor the full refund's residue to correct it`
    }
    // THE LEDGER BALANCE: what A2 debited, less every relief already credited against it. This
    // is a per-order figure derived from records the postings wrote — not a pool of entries
    // netted to choose units, which is the sibling's rule and would be the wrong shape here.
    // o3d-0i5y r12 / o3d-xlk7: THREE relief sources now, not two — Group B for what dispatched,
    // earlier refunds for what they took back, and ALLOCATION_REVERSAL for what was ORPHANED off
    // the order and will never reach either of the first two. Omitting the third is what credited
    // the same units twice on a cancelled-then-refunded order.
    //
    // o3d-i0o6 r2 — AND IT IS A NUMBER, ALWAYS, WHICH IS THE WHOLE POINT.
    //
    // It used to be `number | null`, computed only under the stamp, and the cap below read `null` as
    // NO CEILING. So every state that skipped this block did not merely lose the balance — it
    // removed the bound on what the refund's own lines could credit, which is the opposite of what a
    // missing fact should buy. Three conditions guarded it and any one of them failing un-capped the
    // reversal; the cleared-stamp rewrite above failed the first.
    //
    // The debit now comes from the PROOF rather than from the row, so there is nothing left to gate
    // on: `posted` carries the proved figure, `none` means A2 debited nothing, and every other
    // answer means nothing may be credited. All four answers are a number, the cap below can no
    // longer be absent, and the largest an unproved state can authorise is £0.00.
    //
    // o3d-i0o6 r3 — AND `unattributed` IS NO LONGER ONE OF THE TWO THAT CARRY A FIGURE. r2 wrote
    // this as `posted || unattributed`, which let the verdict whose own definition is "the posting
    // and the ledger CANNOT be established" set a POSITIVE ceiling while a plain refusal set none —
    // two unprovable states, two ceilings, and the more ignorant one the more permissive. The union
    // itself now gives `recordedDebit` to `posted` alone, so this reads the only field there is and
    // the old shape does not compile.
    const provedAllocationDebit = basis.kind === 'posted' ? basis.recordedDebit : 0
    const relieved = addMoney(
      addMoney(postedGroupBAllocationRelief, toDecimal(priorRefundAllocationRelief)),
      toDecimal(allocationReversalRelief),
    )
    const openAllocatedContra: number = allocationBasisUnresolved != null
      ? 0
      : allocationOpenBalanceFromSources({
        recordedDebit: provedAllocationDebit,
        groupBRelief: postedGroupBAllocationRelief,
        refundRelief: priorRefundAllocationRelief,
        reversalRelief: allocationReversalRelief,
      })

    // o3d-o97 r3 — THE DEBIT CAP. The line-driven reversal reverses whatever the refund's lines
    // consumed; nothing bounded it by what the account actually holds. Even at the posted basis a
    // partial refund can exceed it — units re-pinned after A2, a kit re-composed, a row created by
    // the rebalancer with no posted amount of its own. The reversal can never credit more than is
    // open, so it is clamped here; on a FULL refund the residue below then tops it back up to
    // exactly the open balance, which is the whole point of the residue.
    // Kept in Decimal until the single 2dp round below, so the capped line value and the residue
    // cannot each shed half a penny (o3d-o97 r2).
    //
    // o3d-o97 r4 — AND A REFUSAL MUST NOT LET *MORE* OUT THAN AN ACCEPTANCE DOES. `openAllocatedContra`
    // is computed only when the basis resolved, and it is the cap — so under r3 a refusal did not
    // withhold the line reversal at all, it removed its ceiling and sent the whole uncapped figure.
    // The refusal now means what it says: nothing is credited to an account whose open balance this
    // refund could not establish.
    //
    // o3d-i0o6 r2: and there is no longer a THIRD arm. `openAllocatedContra != null` was the
    // remaining escape — an absent balance clamped nothing — and it cannot be written now, because a
    // balance is always a number. A refusal and an unprovable state both cap at £0.00 rather than at
    // infinity.
    const lineAllocationBasis = sumCostLayerSnapshot(allocationRefundSnapshot)
    const cappedLineBasis = allocationBasisUnresolved != null
      ? toDecimal(0)
      : cappedAllocationCredit(lineAllocationBasis, openAllocatedContra)
    const lineAllocationReversal = roundQuantity(lineAllocationBasis, 2).toNumber()
    const cappedLineAllocationReversal = roundQuantity(cappedLineBasis, 2).toNumber()
    // A full refund closes the Group A2 window for ever and leaves Group B only the dispatched units waiting to be journaled,
    // so this is the last moment anything will look at the rest of the order's A2 posting: the part of the open balance no line
    // reached has to come out now or never.
    // Except what a dispatched shipment still has to be journaled for: those goods left, and Group B relieves their debit
    // (DR COGS). That needs the order's stamps, which the update below therefore keeps.
    const awaitsGroupB = params.newStatus === 'REFUNDED' && stagedA2?.inventoryAllocatedDate != null
      && unjournaledDispatched.some((shipment) => !shipment.cogsRelievedFromInventoryAt && shipment.lines.some((line) => refundBoundaryNumber(line.qty) > 0))
    // A refund can also be what FINISHES an order: nothing left to ship, every dispatched shipment journaled, no refund
    // still waiting. Then nothing else will ever look at the balance, so what is left of it comes out here, as Group B
    // does on a last shipment. Where any of that cannot be shown, nothing extra.
    const closesAllocatedBalance = allocationBasisUnresolved == null
      && basis.kind === 'posted'
      && stagedA2?.inventoryAllocatedDate != null
      && !hasOutstandingUnshippedQty
      && unjournaledDispatched.length === 0
      && !(orderAccounting?.shipments ?? []).some((shipment) => shipment.cogsRelievedFromInventoryAt)
      && !(orderAccounting?.refunds ?? []).some((refund) => refund.accountingRetryRequired)
      // The same gate as Group B's: an order-level reversal from before per-refund ones.
      && !(await ordersWithOrderLevelUnearnedReversal(tx, [params.orderId])).has(params.orderId)
    // A balance already below zero is never written back: said out loud and left for a person.
    const signedOpenBalance = subtractMoney(toDecimal(provedAllocationDebit), relieved).toDecimalPlaces(2)
    if (closesAllocatedBalance && signedOpenBalance.lt(-0.005)) {
      await reportAllocatedBelowZero(tx, params.orderId, signedOpenBalance.toNumber())
    }
    const residualAllocationBasis = params.newStatus === 'REFUNDED' || closesAllocatedBalance
      ? subtractMoney(
          subtractMoney(toDecimal(openAllocatedContra), cappedLineBasis),
          awaitsGroupB ? dispatchedAwaitingRelief : toDecimal(0),
        )
      : toDecimal(0)
    const allocationReversal = roundQuantity(
      addMoney(cappedLineBasis, residualAllocationBasis.gt(0) ? residualAllocationBasis : toDecimal(0)),
      2,
    ).toNumber()

    // o3d-o97 r3 — THE REMEDY, and why it has to be this one.
    //
    // r2 refused on a null amount and named the remedy as the standing accounting invariant
    // `sales_order_inventory_allocation_missing_amount`, which reports every STAMPED order with no
    // allocation amount. The very next statement nulled `inventoryAllocatedDate` — so the refusal
    // destroyed its own remedy: the invariant reads `hasA2 = !!order.inventoryAllocatedDate`, and
    // from that update onwards the order was not stamped, would never be reported again, and the
    // stranded debit had nothing anywhere pointing at it.
    //
    // So the un-stage is now CONDITIONAL. If this refund could not account for the A2 debit, the
    // A2 stamp and its attribution SURVIVE — the standing invariants keep reporting the order,
    // exactly as claimed — and the reason is recorded on the refund row, which outlives every
    // stamp on the order. Keeping the stamp does not reopen Group A2, which selects only
    // `inventoryAllocatedDate: null` and excludes `refundStatus: FULL`. Group B still takes a dispatched, unjournaled
    // shipment of such an order and relieves that shipment's own cost, nothing more.
    // o3d-o97 r6: a REFUSAL is not a cap. Under r5 both were reported for the same refund, because a
    // refusal zeroes `cappedLineBasis` and so trivially "bit into" the line value — and the cap's
    // sentence then printed `openAllocatedContra ?? 0`, telling an operator the balance was £0.00
    // when the truth is that it could not be established at all. Two contradictory explanations of
    // the same withheld pounds, one of them a fabricated figure. The cap now speaks only where the
    // basis RESOLVED and the ceiling genuinely bound the reversal.
    const capBitInto = allocationBasisUnresolved == null
      && cappedLineAllocationReversal < lineAllocationReversal - 0.005
    // Recorded only when the refusal COST something: a full refund is the last chance to take the
    // residue out, so an unresolved basis there strands pounds and must be reported. On a partial
    // the order stays inside both batch windows and no residue was owed yet, so an unresolved
    // basis withheld nothing — flagging it would be noise, and the full refund that follows will
    // raise it for real.
    // o3d-o97 r4: a line whose allocation row carries no posted basis reverses ZERO for those units
    // (see applyPostedAllocationUnitCosts). On a partial that is a deliberate under-reversal the
    // full refund's residue closes out, but it is still a figure an operator may be reconciling
    // against, so it is named whenever it happened.
    //
    // o3d-o97 r5 — AND A REFUSAL ON A *PARTIAL* NOW COUNTS AS COSTING SOMETHING WHEN IT DID. r4's
    // "on a partial nothing was withheld" argument was true only while a refusal left the cap off
    // and let the whole uncapped figure out; the same round made a refusal WITHHOLD the line
    // reversal, so a partial refund whose lines valued real allocated basis and then credited none
    // of it has withheld exactly that much — and said nothing, on the row the invariant report
    // reads. That is the "refusal an operator cannot see" defect for the third time in this area,
    // so the test is now what the refusal COST rather than which status the refund reached: a full
    // refund always (the residue is owed and lost), a partial only when a non-zero line reversal was
    // actually withheld, which keeps a monetary-only partial from generating noise.
    //
    // o3d-o97 r6 — AND AN ASSUMPTION COUNTS AS COSTING SOMETHING TOO, because it is subtracted from
    // the open balance. Relief counted from a record whose journal retention has deleted (or
    // compacted) SHRINKS what this refund credits, by exactly those pounds, on evidence nobody can
    // read. Silently, that is how a refusal standing yesterday becomes a resolution today: the
    // cancelled journal is deleted, the record resolves, the invariant stops reporting the order and
    // the under-reversal is permanent on a FULL refund. So it is reported whenever it moved money.
    const refusalWithheldLineReversal = allocationBasisUnresolved != null && lineAllocationReversal > 0.005
    // Only where this refusal would cost something, by the same two tests that record it below.
    // One reason that can never settle is enough not to wait: waiting would not end.
    if (params.waitForUnsettledJournals && blockingReasons.length > 0
      && blockingReasons.every((reason) => reasonsThatMaySettle.has(reason))
      && (params.newStatus === 'REFUNDED' || refusalWithheldLineReversal)) {
      throw new UnsettledJournalError()
    }
    const assumedReliefCounted = assumedReliefTotal > 0.005 && assumedReliefNotes.length > 0
    const withheldSomething = (allocationBasisUnresolved != null && params.newStatus === 'REFUNDED')
      || refusalWithheldLineReversal
      || capBitInto
      || assumedReliefCounted
      || (allocationRowBasisMissing && params.newStatus === 'REFUNDED')
    const unresolvedNote = withheldSomething
      ? [
          allocationBasisUnresolved != null ? `${allocationBasisUnresolved}${BLOCKING_REASONS_END}` : null,
          // The pounds this refund did NOT credit because a relief it could not read was counted
          // against the debit. Listed per record, so an operator knows which journal to go and find.
          assumedReliefCounted
            ? `£${assumedReliefTotal.toFixed(2)} of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal that was to carry it being legible, so the open balance may be overstated as relieved by up to that much: ${assumedReliefNotes.join('; ')}`
            : null,
          capBitInto
            ? `the refund's own lines valued £${lineAllocationReversal.toFixed(2)} of allocated basis against an open balance of £${openAllocatedContra.toFixed(2)} and were capped to it`
            : null,
          // o3d-o97 r5: what the refusal actually cost, in pounds, on the row an operator reads.
          refusalWithheldLineReversal
            ? `the refund's own lines valued £${lineAllocationReversal.toFixed(2)} of allocated basis and NONE of it was credited, because the pounds still open on the account could not be established`
            : null,
          // Only where the apportioned rate was actually used to value a credit — under a refusal
          // nothing was credited at all, and saying "valued by apportioning" there would describe a
          // posting that did not happen.
          allocationRowBasisMissing && allocationBasisUnresolved == null
            ? 'some refunded units came from allocation rows carrying no posted A2 basis of their own (re-pinned after the order was staged, or staged before the per-row basis was recorded), so they were valued by apportioning the order\'s recorded debit rather than from any posted figure of their own'
            : null,
          `Recorded A2 debit £${postedAllocationDebit.toFixed(2)}; this refund credited Allocated Inventory £${allocationReversal.toFixed(2)}.`,
          // o3d-3la07: the manual steps, for an asserted journal only. FULL: the whole open balance. PARTIAL:
          // ONLY the figure this refund itself withheld (its lines' allocated basis), never the order's
          // whole open A2 debit, which also covers units the customer still holds.
          withheldOnAssertedJournal
            ? assertedJournalRemedy({
                full: params.newStatus === 'REFUNDED',
                withheldAmount: refusalWithheldLineReversal ? lineAllocationReversal : null,
                // The open balance by the SAME expression the posting path caps at, from the RECORDED debit (the
                // proved one is zero under a refusal). Only when no relief reader is itself unresolved: an
                // unresolved relief means the figure cannot be established, and none is given.
                openBalance: groupBReliefUnresolved.length === 0 && priorRefundReliefUnresolved.length === 0
                  && allocationReversalReliefUnresolved == null && postedAllocationDebit > 0.005
                  ? {
                      recordedDebit: postedAllocationDebit,
                      relieved: roundQuantity(relieved, 2).toNumber(),
                      open: allocationOpenBalance(postedAllocationDebit, relieved),
                    }
                  : null,
              })
            : null,
        ].filter((part): part is string => !!part).join('. ')
      : null

    // o3d-3la07: LOUD AT THE MOMENT IT IS WITHHELD. The standing critical invariant lists it later; this
    // row says so now, naming the refund, the order and the reason.
    if (withheldOnAssertedJournal && withheldSomething) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: params.orderId,
          action: 'refund_allocation_reversal_withheld_asserted_journal',
          tag: 'accounting',
          level: 'WARNING',
          description: `Refund ${params.refundId} withheld its Allocated Inventory reversal because a journal it depends on was settled as posted by an operator: ${unresolvedNote}`,
          metadata: { orderId: params.orderId, refundId: params.refundId, newStatus: params.newStatus },
        },
      })
    }

    // o3d-o97 r3: written on EVERY pass, so a retry that now resolves clears a stale refusal.
    //  * `allocatedReliefAmount` — THIS REFUND'S OWN RELIEF, recorded inside the same transaction
    //    that decides it, so a later refund on this order can subtract it without depending on a
    //    sync log retention will delete. It records what the journal this refund is about to queue
    //    WILL RAISE — which is why a later refund resolves it against that journal's status before
    //    subtracting it (o3d-o97 r4) rather than treating the figure as money already moved.
    //  * `allocationBasisUnresolved` — the refusal, on a row that outlives every stamp on the
    //    order, naming which record was missing and how many pounds are still sitting in the
    //    account. Surfaced by `sales_order_refund_allocation_basis_unresolved` in the accounting
    //    invariants.
    const unearnedIfAssertedJournalsExist = resolveUnearnedReversal({
      remainingUnearned,
      sweepableUnearned,
      lineDrivenRevenue: unshippedQtyRevenue + nonQtyRevenue,
      isFullRefund: params.newStatus === 'REFUNDED',
      hasOutstandingUnshippedQty,
    })
    // OWNER DECISION C: PARK, do not count. `unearnedIfAssertedJournalsExist` is the figure with every asserted journal counted as
    // posted (the arithmetic IMS always used). While any of them is unconfirmed the refund reverses NONE of it and records what it
    // would have, on the refund row, for the release. A figure of zero depends on nothing worth holding.
    const unearnedParked = unconfirmedAssertedUnearnedRows.length > 0 && unearnedIfAssertedJournalsExist > 0.005
    const unearnedReversal = unearnedParked ? 0 : unearnedIfAssertedJournalsExist
    const unearnedReversalParkedAmount = unearnedParked ? unearnedIfAssertedJournalsExist : null
    if (unearnedParked) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: params.orderId,
          action: 'refund_unearned_reversal_parked_operator_asserted',
          tag: 'accounting',
          level: 'WARNING',
          description: `Refund ${params.refundId} PARKED its unearned revenue reversal of £${unearnedIfAssertedJournalsExist.toFixed(2)} because ${unconfirmedAssertedUnearnedRows.length} earlier UNEARNED_REV_REVERSAL journal(s) for this order (sync log ${unconfirmedAssertedUnearnedRows.map((row) => row.id).join(', ')}) were settled as posted by an OPERATOR typing in a document id, and the figure depends on them. Nothing was reversed twice and nothing was reversed yet: open the journal(s) in Xero and use "Confirm in Xero" on the sync page to release it.`,
          metadata: {
            orderId: params.orderId,
            refundId: params.refundId,
            parkedAmount: unearnedIfAssertedJournalsExist,
            assertedSyncLogIds: unconfirmedAssertedUnearnedRows.map((row) => row.id),
          },
        },
      })
    }
    await tx.salesOrderRefund.update({
      where: { id: params.refundId },
      data: {
        // Durable, so a later refund's remainder sweep can net it after retention deletes this refund's journal.
        unearnedReversedAmount: unearnedReversal,
        unearnedReversalParkedAmount,
        allocatedReliefAmount: allocationReversal,
        allocationBasisUnresolved: unresolvedNote,
        // o3d-2sm1 (Codex r1): THE WITNESS. Written here — one statement before the un-stage below,
        // inside this transaction — so it commits with the un-stage or rolls back with it. It is
        // what lets a later reader tell "this refund's staging committed" from "the column did not
        // exist when this row was written", which no nullable amount on this row can say: NULL is
        // the same on both. This statement and the INSERT in `createSalesOrderRefund` are the ONLY
        // writers of the column — the migration adds it and nothing else; a build that does not
        // know it leaves NULL, which reads as undecidable rather than being guessed at.
        // See lib/domain/sales/refund-reversal-record.ts.
        reversalStagingState: REVERSAL_STAGING_STAGED,
      },
    })

    if (params.newStatus === 'REFUNDED' && !awaitsGroupB) {
      // o3d-0qoo: each batch ref is cleared IN THE SAME UPDATE as the stamp it pairs with. A row
      // left holding a ref with no stamp would make the delete guard match a batch the row is no
      // longer part of, and block that order forever. The A1 ref is still discarded with nothing
      // checking that the deferral reversal below covers what A1 posted.
      await keepOrderStampsForWaitingRefunds(tx, params.orderId)
      await tx.salesOrder.update({
        where: { id: params.orderId },
        data: {
          revenueDeferredDate: null,
          revenueDeferredBatchRef: null,
          // unpaid-invoice deferral: the basis and its day go with the stamp they describe (NULL on every order deferred with the switch off).
          revenueDeferralBasis: null,
          revenueDeferralEventAt: null,
          ...(allocationBasisUnresolved ? {} : {
            inventoryAllocatedDate: null,
            inventoryAllocatedBatchRef: null,
            allocationBatchSyncLogId: null,
            allocationBatchConnector: null,
            allocationBatchAccountCode: null,
          }),
        },
      })
    }
    // A FULL refund whose basis resolved credits the whole open Allocated residue (above), which is every earlier trim's pounds too: their refused
    // reversal rows are discharged. An unresolved basis credits nothing, so they stand.
    if (params.newStatus === 'REFUNDED' && !allocationBasisUnresolved) {
      await clearOrderAllocatedReversalRefusals(tx as unknown as PostingRefusalClient, params.orderId, { resolution: 'refund_staged', withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) })
    }

    // WARRANTY REPLACEMENT lines (lib/domain/accounting/warranty-coupons.ts): the part of the reversal that returns a warranty line's shipped cost credits the warranty account, not COGS.
    // Attributed by the order line each consumed shipment entry actually came from (its shipment line), not by the refund line's own lineId: a refund line draws on every line of its product.
    const warrantyOrderLineIds = new Set((orderAccounting?.lines ?? []).filter((l) => (l as { warrantyReplacement?: boolean }).warrantyReplacement === true).map((l) => l.id))
    const orderLineByShipmentLine = new Map<string, string>()
    for (const shipment of orderAccounting?.shipments ?? []) for (const sl of shipment.lines) orderLineByShipmentLine.set(sl.id, (sl as { lineId?: string }).lineId ?? '')
    for (const [shipmentLineId, from] of unjournaledLines) orderLineByShipmentLine.set(shipmentLineId, from.lineId)
    const warrantyRefundSnapshot = warrantyOrderLineIds.size === 0
      ? []
      : shipmentRefundSnapshot.filter((entry) => entry.shipmentLineId && warrantyOrderLineIds.has(orderLineByShipmentLine.get(entry.shipmentLineId) ?? ''))
    return {
      cogsReversalWarranty: roundQuantity(sumCostLayerSnapshot(warrantyRefundSnapshot), 2).toNumber(),
      cogsReversalWarrantyBase: roundQuantity(sumCostLayerSnapshot(warrantyRefundSnapshot), 6).toNumber(),
      cogsReversal: roundQuantity(sumCostLayerSnapshot(shipmentRefundSnapshot), 2).toNumber(),
      // khdw: pre-round 6dp basis behind the COGS reversal, captured so the daily-batch
      // COGS reconciliation has an independent subledger source (the GL gets the 2dp
      // value above; the 6dp-vs-2dp residue is what the reconciliation sweeps).
      cogsReversalBase: roundQuantity(sumCostLayerSnapshot(shipmentRefundSnapshot), 6).toNumber(),
      // o3d-hqvrp.37/.38: sweep the remainder no later posting can recognise (a FULL refund short of 100%, or the
      // shipping/discount share once the unshipped remainder has been refunded).
      unearnedReversal,
      // o3d-o97: the lines' own allocation cost, capped by the open balance, PLUS — on a full
      // refund — the part of that balance no line reached. On a resolved full refund the two sum
      // to exactly the open balance.
      allocationReversal,
      // o3d-i0o6 r3 (Codex HIGH 1) — THE LEDGER THE ALLOCATION CREDIT WAS PROVED AGAINST, CARRIED
      // OUT OF THE TRANSACTION THAT PROVED IT.
      //
      // r2 pinned `queueAccountingSyncTx` and left this value inside the staging transaction, which
      // made the pin unreachable from the route that matters: the UNEARNED_REV_REVERSAL this staging
      // produces is queued through the UNPINNED facade (`queueAccountingSync`, in
      // `queueRefundAccountingActions`), which resolves the active connector all over again. A
      // connector switch between staging and the hand-off therefore queued the allocation CREDIT on
      // one ledger using the account codes and the proof of ANOTHER — and the obligation ledger, whose
      // own pin is taken at the start of the hand-off, saw two agreeing reads of the NEW connector and
      // cleared the retry flag over it.
      //
      // So the connector travels with the request. `null` where nothing was proved, which is every
      // path that credits no allocation at all — the journal below is then an unearned-revenue
      // reversal, about which this proof says nothing and must not pin anything.
      allocationProvedOnConnector: basis.kind === 'posted' ? basis.provedOnConnector : null,
    }
  })

  // scjz.70: a chargeback is a revenue-only unwind — the credit note reverses
  // recognised revenue against AR, but COGS is intentionally KEPT (booked as a
  // loss), so suppress the COGS reversal. Restock is suppressed separately in
  // createSalesOrderRefund (the goods are not returned in a chargeback).
  // khdw: capture the COGS reversal's GL posting date once so it both drives the
  // journal payload and is persisted on the refund for the daily-batch reconciliation.
  if (reversalAmounts.cogsReversal > 0 && !params.chargeback) {
    const cogsReversalJournalDate = businessDateYmd(new Date())
    // Goods in transit are not in Inventory: the debit goes to Stock in Transit until they arrive (the inventory
    // sub-ledger is cost layers, and none exists for units that are not back). Only a refund that actually
    // returns stock is in transit (`returnWarehouseId`). A refund with nothing to return has no shipped cost
    // consumed above (o3d-hqvrp.26), so it reaches here with a zero reversal and posts no journal.
    const returnsInTransit = params.returnInTransit === true && Boolean(params.returnWarehouseId)
    const cogsReversalDebitAccount = returnsInTransit ? settings.transitAccount?.trim() : settings.inventoryAccount
    // Fail closed: no Stock in Transit account configured means the journal cannot be coded. Falling back to
    // Inventory would put value in the GL that no cost layer backs. The throw rolls back the staging
    // transaction and leaves the refund flagged for accounting retry, to be re-run once the account is set.
    if (!cogsReversalDebitAccount) throw new Error('refund_in_transit_account_not_configured')
    accountingSyncs.push({
      type: 'COGS_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: params.refundId,
      idempotencyKey: `sales-order-refund:${params.refundId}:cogs-reversal`,
      // o3d-j625: the two `accountCode`s below are `settings.*` — this staging's own chart read. Named
      // here so the hand-off (and a retry days later) writes the row under the same connector.
      chartConnector: settings.connector,
      payload: {
        date: cogsReversalJournalDate,
        reference: `COGS reversal: ${params.orderRef}`,
        narration: returnsInTransit
          ? `COGS reversal — refund on order ${params.orderRef} (goods in transit)`
          : `COGS reversal — refund on order ${params.orderRef}`,
        // bcz9.4: carry the 6dp cost-layer base so the subledger row, recorded at
        // queue time (queueRefundAccountingActions) atomically with the COGS_REVERSAL
        // sync, preserves the residue the GL's 2dp posting drops — without re-deriving
        // it from the journal's 2dp credit lines. Ignored by the connectors (like the
        // other private `_`-prefixed payload fields).
        // The FULL reversal (what the journal debits to Inventory or Stock in Transit, warranty share included): the transit row and the return document read it. The COGS sub-ledger subtracts the warranty share below.
        _cogsReversalBase: reversalAmounts.cogsReversalBase,
        ...(reversalAmounts.cogsReversalWarrantyBase > 0 ? { _cogsReversalWarrantyBase: reversalAmounts.cogsReversalWarrantyBase } : {}),
        // The debit is Stock in Transit, not Inventory: the queue-time recorder reads this to add the matching
        // transit sub-ledger row. Absent on every legacy payload, which reads as "not in transit".
        ...(returnsInTransit ? { _returnInTransit: true } : {}),
        lines: [
          { accountCode: cogsReversalDebitAccount, description: `COGS reversal: ${params.orderRef}`, debit: reversalAmounts.cogsReversal },
          ...(Math.min(reversalAmounts.cogsReversalWarranty, reversalAmounts.cogsReversal) > 0
            ? [
                ...(reversalAmounts.cogsReversal - Math.min(reversalAmounts.cogsReversalWarranty, reversalAmounts.cogsReversal) > 0
                  ? [{ accountCode: settings.cogsAccount, description: `COGS reversal: ${params.orderRef}`, credit: roundQuantity(reversalAmounts.cogsReversal - Math.min(reversalAmounts.cogsReversalWarranty, reversalAmounts.cogsReversal), 2).toNumber() }]
                  : []),
                { accountCode: resolveWarrantyCostAccount(settings.warrantyCostAccount), description: `Warranty replacement cost reversal: ${params.orderRef}`, credit: Math.min(reversalAmounts.cogsReversalWarranty, reversalAmounts.cogsReversal), _warranty: true },
              ]
            : [{ accountCode: settings.cogsAccount, description: `COGS reversal: ${params.orderRef}`, credit: reversalAmounts.cogsReversal }]),
        ],
      },
    })
  }

  const journalLines: Array<{ accountCode: string; description: string; debit?: number; credit?: number }> = []
  // A refund that waits keeps the revenue pair back, as a journal of its own that is queued when the money is paid.
  const heldSyncs: RefundAccountingSyncRequest[] = []
  if (params.holdUnearned && reversalAmounts.unearnedReversal > 0) {
    heldSyncs.push({
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: params.refundId,
      idempotencyKey: heldUnearnedReversalKey(params.refundId),
      chartConnector: settings.connector,
      payload: {
        date: businessDateYmd(new Date()),
        reference: `Unearned reversal: ${params.orderRef}`,
        narration: `Unearned revenue reversal — refund on order ${params.orderRef}`,
        lines: [
          { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${params.orderRef}`, debit: reversalAmounts.unearnedReversal },
          { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${params.orderRef}`, credit: reversalAmounts.unearnedReversal },
        ],
      },
    })
  } else if (reversalAmounts.unearnedReversal > 0) {
    journalLines.push(
      { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${params.orderRef}`, debit: reversalAmounts.unearnedReversal },
      { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${params.orderRef}`, credit: reversalAmounts.unearnedReversal },
    )
  }
  if (reversalAmounts.allocationReversal > 0) {
    journalLines.push(
      { accountCode: settings.inventoryAccount, description: `Allocation reversal: ${params.orderRef}`, debit: reversalAmounts.allocationReversal },
      { accountCode: settings.allocatedInventoryAccount, description: `Allocation reversal: ${params.orderRef}`, credit: reversalAmounts.allocationReversal },
    )
  }

  if (journalLines.length > 0) {
    // o3d-o97: this journal now has an ALLOCATION-ONLY shape. It is reached when a full refund
    // un-stages A2 on an order whose deferral is already fully recognised (remainingUnearned 0)
    // but whose allocation pin is not fully relieved — allocate 3, ship and journal 2, refund in
    // full. Naming it "Unearned revenue + allocation reversal" would describe a debit to the
    // unearned account that this journal does not contain, so the label follows the lines.
    const hasInventoryReversal = reversalAmounts.allocationReversal > 0
    const hasUnearnedReversal = reversalAmounts.unearnedReversal > 0 && !params.holdUnearned
    const subject = hasUnearnedReversal && hasInventoryReversal
      ? 'Unearned revenue + allocation reversal'
      : hasUnearnedReversal
        ? 'Unearned revenue reversal'
        : 'Allocation reversal'
    accountingSyncs.push({
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: params.refundId,
      idempotencyKey: `sales-order-refund:${params.refundId}:unearned-reversal`,
      // o3d-i0o6 r3 (Codex HIGH 1) — PINNED TO THE LEDGER THE ALLOCATION DEBIT WAS PROVED ON.
      //
      // This one journal carries BOTH reversals, and only one of them has a proof behind it. Where
      // it credits Allocated Inventory, the pounds it is taking back were proved to be standing on
      // `allocationProvedOnConnector` and nowhere else, and the account codes on those lines came
      // from that connector's settings — so queueing it against whatever is active at hand-off time
      // credits a ledger the debit was never in. Pinned, the enqueue answers for THAT connector: if
      // it is no longer the one posting this type, nothing is written and the obligation ledger
      // leaves `accountingRetryRequired` standing for a human, which is the outcome a refund that
      // cannot post where it proved actually wants.
      //
      // Unpinned when no allocation credit is in the journal: an unearned-revenue-only reversal was
      // reckoned against no particular ledger, and pinning it to a connector this proof happens to
      // name would refuse postings that have nothing to do with the allocation contra.
      //
      // o3d-i0o6 r6 — AND THE PIN SAYS NOTHING ABOUT THE GROUP A1 HALF BESIDE IT, WHICH IS WHY IT
      // IS SAFE TO CARRY IT.
      //
      // Round 4 read this as an assumption about the unearned-revenue lines: A1 defers when the
      // order is PAID and A2 reclassifies when it is ALLOCATED, so a connector switch between the
      // two would make one pin speak for two provenances, and the A1 debit would land in books that
      // never credited the liability. r5 answered that by establishing A1's ledger independently.
      // It is withdrawn, because the premise is false:
      //
      //   `proveAllocationDebitPosting` REFUSES any pass or journal whose connector is not
      //   `target.activeConnector`, and returns `provedOnConnector: target.activeConnector` — the
      //   target, never a re-read of A2's own record. So `allocationProvedOnConnector` is either
      //   the connector this refund is being staged against or null. It can never be a historical
      //   ledger, and a pin to the active connector routes the A1 lines to exactly the connector an
      //   UNPINNED enqueue would resolve for them.
      //
      // The pin therefore cannot move the A1 half anywhere; the only behaviour it can add to that
      // half is to WITHHOLD it when the active connector changes between this staging and the
      // hand-off, and a reversal that is withheld with `accountingRetryRequired` standing is the
      // fail-closed direction. Which ledger actually holds an A1 liability raised before a switch
      // is a real and separate defect — it is answered the same wrong way with or without this pin,
      // and on `development` too — and it is tracked as its own issue rather than carried here.
      // See the invariant test `proveAllocationDebitPosting` never pins a historical ledger.
      ...(reversalAmounts.allocationReversal > 0 && reversalAmounts.allocationProvedOnConnector
        ? { connector: reversalAmounts.allocationProvedOnConnector }
        : {}),
      // o3d-j625: and, separately from the pin above, whose chart `journalLines` was built from —
      // `settings.unearnedRevenueAccount`, `settings.salesAccount`, `settings.inventoryAccount`,
      // `settings.allocatedInventoryAccount`. The pin is about where the DEBIT stood; this is about
      // whose account numbers are on the page. An unpinned unearned-only reversal has no proof behind
      // it and previously had nothing at all naming its chart.
      chartConnector: settings.connector,
      payload: {
        date: businessDateYmd(new Date()),
        reference: hasUnearnedReversal
          ? `Unearned reversal: ${params.orderRef}`
          : `Allocation reversal: ${params.orderRef}`,
        narration: `${subject} — refund on order ${params.orderRef}`,
        lines: journalLines,
      },
    })
  }

  return { accountingSyncs, snapshotReturnRows, heldSyncs }
}

/**
 * bcz9.4: resolve the COGS-reversal base (for the subledger ledger) from a
 * COGS_REVERSAL sync payload. Prefers the structured 6dp `_cogsReversalBase`
 * embedded at staging; falls back to summing the journal's 2dp credit lines for
 * reversals persisted before that field existed. Returns null when no positive
 * base is present (nothing to record).
 */
export function resolveRefundCogsReversalBase(payload: unknown): number | null {
  if (!isRecord(payload)) return null
  const structured = payload._cogsReversalBase
  if (typeof structured === 'number' && Number.isFinite(structured) && structured > 0) return structured
  const lines = Array.isArray(payload.lines) ? payload.lines : null
  if (!lines) return null
  // The COGS_REVERSAL journal credits the COGS account (debits inventory); that
  // credit is the reversal amount, so the net COGS movement is its negation.
  let credit = 0
  for (const line of lines) {
    if (isRecord(line) && typeof line.credit === 'number' && Number.isFinite(line.credit)) credit += line.credit
  }
  return credit > 0 ? credit : null
}

/**
 * bcz9.4: record the refund's COGS reversal into the cogs_subledger_movements ledger
 * (negative: a refund credits/decreases COGS) ATOMICALLY with queuing the
 * COGS_REVERSAL sync — call this from queueRefundAccountingActions inside the same
 * db.$transaction that queues the journal. Recording at queue time (not at refund
 * staging) guarantees the negative ledger row exists only once the GL reversal is
 * durably queued, so the daily-batch COGS reconciliation can't sweep a not-yet-queued
 * reversal as rounding and then double-count it when a retry posts the real journal
 * (Codex PR #353 F5). Idempotent on the sync's key, so initial + retry record exactly
 * once. No-op when the journal won't post, for a non-COGS_REVERSAL sync, or when the
 * payload carries no positive base / date.
 */
export async function recordRefundCogsReversalFromSync(
  client: RefundServiceClient,
  sync: RefundAccountingSyncRequest,
  cogsReversalSyncEnabled: boolean,
): Promise<void> {
  if (sync.type !== 'COGS_REVERSAL' || !cogsReversalSyncEnabled) return
  if (!isRecord(sync.payload)) return
  const date = typeof sync.payload.date === 'string' ? sync.payload.date : null
  const full = resolveRefundCogsReversalBase(sync.payload)
  const warrantyBase = typeof sync.payload._cogsReversalWarrantyBase === 'number' ? sync.payload._cogsReversalWarrantyBase : 0
  // The COGS sub-ledger tracks the COGS account only: the warranty share is credited to the warranty account.
  const base = full === null ? null : roundQuantity(full - warrantyBase, 6).toNumber()
  if (!date || base === null || base <= 0) return
  await recordCogsSubledgerMovement(client, {
    sourceType: 'REFUND_REVERSAL',
    sourceRef: sync.referenceId,
    idempotencyKey: sync.idempotencyKey ?? refundCogsReversalKey(sync.referenceId),
    baseDelta: -base,
    journalDate: date,
  })
}

/**
 * The refund's COGS reversal debited Stock in Transit: record that movement in the transit sub-ledger
 * (positive: transit debited), ATOMICALLY with queuing the journal, exactly as the COGS row above is. Recorded on
 * the queue's own decision, so the row exists only for a journal that is durably queued (not one the producer seam
 * recorded as a shadow, which posts nothing), and idempotent on the
 * journal's key, so the first queue and every retry record it once. The payload marker is what says the journal
 * debits transit; a payload without it (every legacy one) records nothing here.
 */
export async function recordRefundTransitFromSync(
  client: RefundServiceClient,
  sync: RefundAccountingSyncRequest,
  outcome: { queued: boolean; reason?: string },
): Promise<void> {
  if (sync.type !== 'COGS_REVERSAL' || !outcome.queued) return
  // A SHADOWED journal is recorded but never sent: the ledger will not contain its debit, so a sub-ledger row for it
  // would be a movement the GL never makes and the daily transit reconciliation would flag the gap for ever.
  if (outcome.reason === 'shadowed') return
  if (!isRecord(sync.payload) || sync.payload._returnInTransit !== true) return
  const date = typeof sync.payload.date === 'string' ? sync.payload.date : null
  const base = resolveRefundCogsReversalBase(sync.payload)
  if (!date || base === null) return
  await recordTransitSubledgerMovement(client, {
    sourceType: 'CUSTOMER_RETURN_IN_TRANSIT',
    sourceRef: sync.referenceId,
    idempotencyKey: sync.idempotencyKey ?? refundCogsReversalKey(sync.referenceId),
    baseDelta: base,
    journalDate: date,
  })
}

function refundCogsReversalKey(refundId: string): string {
  return `sales-order-refund:${refundId}:cogs-reversal`
}

/**
 * The ledger link for a refund's expectation: the staged COGS reversal that carries the transit marker, or null
 * when none was staged (accounting off, or nothing shipped to reverse). Built from the staged request itself, so
 * the document records the journal that was actually staged and not one re-derived from settings.
 */
export function returnExpectationTransitLinkFromSyncs(
  syncs: readonly RefundAccountingSyncRequest[],
): ReturnExpectationTransitLink | null {
  for (const sync of syncs) {
    if (sync.type !== 'COGS_REVERSAL' || !isRecord(sync.payload) || sync.payload._returnInTransit !== true) continue
    const base = resolveRefundCogsReversalBase(sync.payload)
    if (base === null) return null
    return { journalKey: sync.idempotencyKey ?? refundCogsReversalKey(sync.referenceId), debitBase: base }
  }
  return null
}

function formatRefundAccountingError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function accountingWarningMessage(error: unknown): string {
  const detail = formatRefundAccountingError(error).trim().replace(/\.$/, '')
  return `Refund was created, but accounting reversal staging failed: ${detail}. The refunded units stay reserved until this is finished. IMS retries by itself every 15 minutes while accounting sync is on.`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseRefundAccountingRetrySyncs(
  value: Prisma.JsonValue | null | undefined,
): RefundAccountingSyncRequest[] {
  if (!Array.isArray(value)) return []

  return value.flatMap((entry) => {
    if (!isRecord(entry) || !isRecord(entry.payload)) return []
    if (
      typeof entry.type !== 'string' ||
      typeof entry.referenceType !== 'string' ||
      typeof entry.referenceId !== 'string'
    ) {
      return []
    }
    return [{
      type: entry.type as AccountingSyncType,
      referenceType: entry.referenceType,
      referenceId: entry.referenceId,
      payload: entry.payload,
      idempotencyKey: typeof entry.idempotencyKey === 'string' ? entry.idempotencyKey : undefined,
      // o3d-i0o6 r3: THE PIN SURVIVES THE ROUND TRIP. This parser rebuilds the request field by
      // field and silently drops anything it does not name, so a `connector` written at staging and
      // not read back here would leave the RETRY queueing the allocation credit unpinned — the same
      // credit on the same order, against whatever ledger happens to be active when someone presses
      // retry. Narrowed to the two known ids rather than passed through as a string: a value this
      // build cannot route is not a pin, and treating it as one would refuse every retry for ever.
      // SPREAD, so an unpinned sync comes back without the key at all rather than with an explicit
      // `undefined` — `{...}` and `{connector: undefined}` are the same request to every consumer
      // but not to a structural comparison, and one of those consumers is the persisted JSON this
      // very function round-trips.
      // REGISTRY-CHECKED (o3d-remove-parked-connectors); it was the two literals this build happened
      // to ship, so checking the registry means a connector registered later is honoured without an
      // edit here.
      //
      // o3d-r5uk: DROPPING AN UNREGISTERED PIN IS NOT SAFE, and it is not what this line is for.
      // `AccountingSyncLog`/`accountingRetrySyncs` can still hold pins naming a retired connector —
      // retiring a connector deletes no rows — and an ABSENT `connector` means "resolve the active connector"
      // (see the field's own doc at RefundAccountingSyncRequest). So dropping the key here would
      // re-queue a reversal that was proved against a retired connector into XERO'S BOOKS, silently. The
      // correct answer is `refused` — the posting left owed and visible — never a re-route.
      //
      // The pin is therefore still only carried when this build can route it, AND
      // `unserviceableRefundAccountingRetryPins` below refuses the whole retry when any entry names
      // one it cannot. The two together are what keeps "drop the key" from meaning "post it
      // somewhere else".
      ...(isRegisteredAccountingConnector(entry.connector)
        ? { connector: entry.connector }
        : {}),
      // o3d-j625: AND THE CHART SURVIVES THE ROUND TRIP, for exactly the reason above — this parser
      // rebuilds the request field by field and drops anything it does not name, so a `chartConnector`
      // written at staging and not read back here would leave the RETRY routing the journal by a fresh
      // resolution while its account codes stayed the staged connector's.
      //
      // o3d-j625 r2 (Codex HIGH 2) — AND `null` SURVIVES AS `null`, BECAUSE `null` AND ABSENT MEAN
      // DIFFERENT THINGS HERE.
      //
      // r1 narrowed to the two known ids only, on the argument that "a request staged with no connector
      // at all staged no account codes worth routing". That reasoning is right about the CODES and wrong
      // about the ROUND TRIP: staging with no active connector persists `chartConnector: null`, r1's
      // parser turned that into an absent property, and absent was "unchartered" — the original defect.
      // So if the first hand-off failed and a connector was switched ON before the retry, the replay
      // resolved that new connector and queued the stored EMPTY account codes into its books; the
      // obligation ledger then had a real queued row to settle against, and `accountingRetryRequired`
      // was cleared over a document that can never post. `null` is a statement ("nothing was on when I
      // read the chart") and it is carried as one, where it answers `not-configured` and writes nothing.
      //
      // Still a SPREAD, and the third state is still meaningful: a key MISSING from the stored JSON is a
      // request staged before this field existed, which nothing here can attribute. It stays absent and
      // the hand-off refuses it rather than inventing either of the other two answers.
      // REGISTRY-CHECKED (o3d-j625 r12, merging o3d-remove-parked-connectors), and the direction is
      // the opposite of the `connector` pin above for a reason. A pin this build cannot route must be
      // KEPT, because dropping it means "resolve the active connector" and would post a reversal proved
      // against a retired connector into Xero's books. An unroutable CHART must be DROPPED, because absent means "staged
      // before this field existed", which the hand-off REFUSES — leaving the obligation owed and saying
      // so, which is the right answer for account codes this build cannot attribute to a routable ledger.
      ...(isRegisteredAccountingConnector(entry.chartConnector) || entry.chartConnector === null
        ? { chartConnector: entry.chartConnector }
        : {}),
    }]
  })
}

/**
 * The connector pins in a persisted retry stage that THIS BUILD CANNOT ROUTE (o3d-r5uk).
 *
 * Read from the raw JSON rather than from the parsed requests, because the parser's job is to build
 * a request this build can act on and it necessarily drops what it cannot — which is exactly the
 * information needed here. Distinct, sorted, so the refusal names each ledger once.
 *
 * WHY NOT DROP THE ENTRY INSTEAD: an entry that parses to nothing makes `persistedSyncs` empty, and
 * an empty persisted stage is a DIFFERENT event on the retry path — one whose success writes
 * `accountingRetryRequired: false` and `accountingRetrySyncs: DbNull`, erasing the only durable mark
 * that this refund's accounting was ever unfinished. Refusing keeps the mark, the affordance and the
 * evidence; see the o3d-2sm1 note at the retry's `revenueDeferredDate` branch, which argues the same
 * asymmetry for a different undecidable.
 */
export function unserviceableRefundAccountingRetryPins(
  value: Prisma.JsonValue | null | undefined,
): string[] {
  if (!Array.isArray(value)) return []
  const pins = new Set<string>()
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const pin = entry.connector
    if (typeof pin !== 'string') continue
    const trimmed = pin.trim()
    if (trimmed.length === 0) continue
    if (!isRegisteredAccountingConnector(trimmed)) pins.add(trimmed)
  }
  return [...pins].sort()
}

/** The refusal an unserviceable pin produces, named so an operator knows which ledger and why. */
export function unserviceableRefundAccountingRetryError(pins: readonly string[]): string {
  return withLedgerCheck('This refund\'s staged accounting reversals are pinned to '
    + `${pins.join(', ')}, which this build no longer ships. They are NOT re-queued: an unpinned `
    + 'retry would post them to the active ledger instead, crediting one set of books for a '
    + 'reversal that was proved against another. The refund keeps its retry flag and its staged '
    + 'reversals, so nothing is lost — reconnect that ledger, or raise the reversals against it by '
    + 'hand and clear the flag.')
}

/**
 * o3d-2sm1: AN EMPTY STAGE IS A WRITTEN VALUE, NOT AN ABSENCE.
 *
 * This used to return `DbNull` for an empty list, which made the column say the same thing about two
 * opposite events: "staging committed and staged no reversal" (a fully-shipped chargeback — scjz.70
 * suppresses the COGS reversal, and there is no unearned or allocated residue left to reverse) and
 * "the write that records what staging produced never happened at all". No reader can tell those
 * apart from a NULL, and one of them means a reversal is still owed by a row that says it owes
 * nothing — the o3d-clxw shape: an empty field is not a zero.
 *
 * An empty array is therefore stored as an empty array. `parseRefundAccountingRetrySyncs` and every
 * `retrySyncTypes` reader already treat `[]` and `null` identically, so nothing downstream changes;
 * what changes is that `accountingRetrySyncs IS NULL` now means the persist did not run.
 *
 * NOT BACKFILLED — a row written before this change is NULL whichever event produced it, and
 * promoting those to `[]` would be the database vouching for a write it never saw. Such rows stay
 * undecidable, and the retry treats them exactly as it did before.
 */
export function refundAccountingSyncsJson(
  syncs: RefundAccountingSyncRequest[],
): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(syncs)) as Prisma.InputJsonValue
}

/**
 * scjz.71: did the refund stage a COGS/unearned reversal? The UNEARNED_REV_REVERSAL
 * sync also carries the allocation reversal, so these two types cover every
 * reversal a refund posts. Persisted on the refund (`reversalStaged`) so the
 * accounting evidence checks can distinguish a credit-note-only chargeback from one
 * that still owes reversal evidence.
 */
/** Writes the staged revenue pair of a waiting refund into its held entries, keeping the order marks recorded at its creation. */
async function storeHeldUnearnedTx(tx: Prisma.TransactionClient, refundId: string, heldSyncs: RefundAccountingSyncRequest[]): Promise<void> {
  const row = await tx.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { heldEntries: true } })
  const held = parseRefundHeldEntries(row.heldEntries)
  if (!held) throw new Error(`Refund ${refundId} is waiting for payment but holds no readable entries`)
  await tx.salesOrderRefund.update({ where: { id: refundId }, data: { heldEntries: refundHeldEntries({ unearned: heldSyncs, stampsBefore: held.stampsBefore }) } })
}

function stagedAReversal(syncs: RefundAccountingSyncRequest[]): boolean {
  return syncs.some((sync) => sync.type === 'COGS_REVERSAL' || sync.type === 'UNEARNED_REV_REVERSAL')
}

export { manualRefundStatusRefusal }

/** The first refund line whose order-line id is not one of the order's own lines, or null. */
export function refundLinesNotOnOrder<T extends { lineId?: string | null; description?: string | null }>(
  refundLines: ReadonlyArray<T>,
  orderLines: ReadonlyArray<{ id: string }>,
): T | null {
  const ids = new Set(orderLines.map((l) => l.id))
  return refundLines.find((l) => l.lineId != null && !ids.has(l.lineId)) ?? null
}

type DiscountedOrder = {
  discountAmount: DecimalInput
  discountTaxSplit: unknown
  discountRestatement: unknown
  taxRatePercent: DecimalInput | null
  currency: string
  pricesIncludeVat?: boolean | null
  lines: ReadonlyArray<{ id: string; taxRateId: string | null; totalForeign: DecimalInput }>
}

/** The net still refundable on an order, without `exceptRefundId`. */
async function stillRefundableOnOrderTx(tx: Prisma.TransactionClient, orderId: string, exceptRefundId?: string): Promise<number> {
  if ((await tx.returnCase.count({ where: { orderId } })) === 0) return 0 // not read: there is no case to compare with
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: { ...REFUND_ROOM_ORDER_SELECT, refunds: { where: { deletedAt: null, ...(exceptRefundId ? { id: { not: exceptRefundId } } : {}) }, select: { totalBase: true, totalsBasis: true } } },
  })
  return refundLimitsOfOrder(order, order.refunds).stillRefundableToCeiling
}

/**
 * THE SHARE OF THE ORDER DISCOUNT a refund of these sale amounts reverses, under the caller's order lock: -(order discount, net) x (refunded
 * sale net / the order's sale net), less what earlier refunds already reversed; the refund that completes the order's sale lines takes exactly
 * the remainder. Per rate where the discount was taxed per rate (`entry`). Amounts are positive. ONE rule, for the refund writer and for the
 * proposal of a refund from a return case.
 */
export async function orderDiscountReversalParts(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string
    order: DiscountedOrder
    fxRate: number
    refundedNetByLine: ReadonlyMap<string, number>
    postedInvoiceCodes: Parameters<typeof postedCodesAmbiguityRefusal>[0]
    /** A refund from a return case: earlier case rows that took no discount (goodwill, an agreed amount) do not count as sale lines already refunded. */
    caseRefund?: boolean
  },
): Promise<{ error: string } | { parts: Array<{ foreign: number; base: number; entry?: NonNullable<ReturnType<typeof parseDiscountTaxSplit>>[number] }> }> {
  const { order, fxRate } = params
  const rawDiscount = refundBoundaryNumber(order.discountAmount)
  const refundedSaleNet = [...params.refundedNetByLine.values()].reduce((sum, net) => sum + net, 0)
  if (!(rawDiscount > 0 && refundedSaleNet > 0)) return { parts: [] }
  if (order.discountRestatement != null) {
    return { error: 'This order\'s discount was restated after it was invoiced, so its reversal cannot be worked out automatically, and no refund was created.' }
  }
  const minorUnits = currencyMinorUnits(order.currency)
  const discountSplit = parseDiscountTaxSplit(order.discountTaxSplit)
  // Counted as refunded sale lines, such a row would have the discount of its amount taken off the units claimed after it.
  const priorRows = (await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId: params.orderId } },
    select: {
      salesOrderLineId: true, lineKind: true, totalForeign: true, totalBase: true, discountTaxRateId: true,
      ...(params.caseRefund ? { returnCaseLineId: true, returnCaseLine: { select: { agreedNet: true } }, refund: { select: { returnCaseId: true } } } : {}),
    },
  })).filter((row) => !(params.caseRefund && row.lineKind === 'sale' && row.refund?.returnCaseId && (!row.returnCaseLineId || row.returnCaseLine?.agreedNet != null)))
  if (discountSplit) {
    // The discount was taxed at its lines' rates and posted as one negative line per rate: it is reversed per rate too, each share under its own rate's code, so the credit note credits the right VAT per rate.
    const ambiguousSplit = postedCodesAmbiguityRefusal(params.postedInvoiceCodes, discountSplit.map((entry) => entry.taxRateId))
    if (ambiguousSplit) return { error: ambiguousSplit }
    // Each group's code is the one the posted invoice carried its discount part on (postedDiscountTaxType); only a group the posted record does not state (no posted invoice yet, or an invoice with no readable
    // record) is read from its rate NOW, as the invoice build does (refreshedDiscountSplit), not from the snapshot the draft was saved with.
    const plan = planSplitDiscountReversal({
      split: await refreshedDiscountSplit(tx, discountSplit),
      lines: order.lines.map((l) => ({ id: l.id, taxRateId: l.taxRateId, totalForeign: refundBoundaryNumber(l.totalForeign) })),
      refundedNetByLine: new Map(params.refundedNetByLine),
      prior: priorRows.map((row) => ({ lineKind: row.lineKind, salesOrderLineId: row.salesOrderLineId, discountTaxRateId: row.discountTaxRateId, totalForeign: refundBoundaryNumber(row.totalForeign), totalBase: refundBoundaryNumber(row.totalBase) })),
      fxRateToBase: fxRate,
      minorUnits,
      reversal: (r) => orderDiscountReversal({
        discountAmount: r.discountNet,
        amountsIncludeVat: false,
        vatRate: 0,
        orderSaleNet: r.orderSaleNet,
        priorSaleNet: r.priorSaleNet,
        priorDiscountForeign: r.priorDiscountForeign,
        priorDiscountBase: r.priorDiscountBase,
        refundedSaleNet: r.refundedSaleNet,
        fxRateToBase: fxRate,
        minorUnits,
      }),
    })
    return { parts: plan.map((part) => ({ foreign: part.foreign, base: part.base, entry: part.entry })) }
  }
  let priorSaleNet = 0
  let priorDiscountForeign = 0
  let priorDiscountBase = 0
  for (const row of priorRows) {
    if (row.lineKind === 'discount') {
      priorDiscountForeign -= refundBoundaryNumber(row.totalForeign)
      priorDiscountBase -= refundBoundaryNumber(row.totalBase)
    } else if (row.lineKind !== 'shipping' && row.salesOrderLineId) {
      priorSaleNet += refundBoundaryNumber(row.totalForeign)
    }
  }
  const { foreign, base } = orderDiscountReversal({
    discountAmount: rawDiscount,
    amountsIncludeVat: storedAmountsIncludeVat(order as Parameters<typeof storedAmountsIncludeVat>[0]),
    vatRate: Number(order.taxRatePercent ?? 0),
    orderSaleNet: order.lines.reduce((sum, l) => sum + refundBoundaryNumber(l.totalForeign), 0),
    priorSaleNet,
    priorDiscountForeign,
    priorDiscountBase,
    refundedSaleNet,
    fxRateToBase: fxRate,
    minorUnits,
  })
  return { parts: foreign > 0 || base > 0 ? [{ foreign, base }] : [] }
}

/**
 * A refund asked for from a return case (lib/domain/returns/case-refund.ts). `check` runs under the order lock before anything is written and
 * may refuse; `apply` runs after the refund and its lines are written, in the same transaction, with the line ids in the order the rows were
 * given. `discountable` says, row by row, which rows are the sale of a line, whose share of the order discount is reversed.
 */
export type ReturnCaseRefundRequest = {
  discountable: readonly boolean[]
  /** Given: the order discount this refund reverses (positive figures), instead of the share worked out from its rows. */
  discountParts?: ReadonlyArray<{ taxRateId: string | null; foreign: number; base: number; entry?: NonNullable<ReturnType<typeof parseDiscountTaxSplit>>[number] }>
  check: (tx: Prisma.TransactionClient) => Promise<string | null>
  apply: (tx: Prisma.TransactionClient, created: { refundId: string; lineIds: readonly string[] }) => Promise<void>
}

/** o3d-k26m.17: the storefront facts the refund sync hands the writer (see `createSalesOrderRefund`'s `refundParity`). */
export type RefundParityFacts = RefundParityFactsInput

/** `amountsCoverUnshippedGoods` for a stored order, inside the refund's transaction (the refund just written is included). */
async function refundedAmountsCoverGoods(tx: Prisma.TransactionClient, orderId: string): Promise<boolean> {
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      totalForeign: true, storeCreditForeign: true, taxForeign: true, shippingForeign: true,
      lines: { select: { id: true, sku: true, qty: true, totalForeign: true, wclcFeeKind: true, productId: true, externalLineItemId: true } },
      refunds: { where: { deletedAt: null }, select: { lines: { select: { salesOrderLineId: true, qty: true, lineKind: true, totalForeign: true } } } },
    },
  })
  if (!order) return false
  return amountsCoverUnshippedGoods(order, preShippedByLine((await readPreShippedUnits(tx, [orderId])).get(orderId)))
}

export async function createSalesOrderRefund(
  client: RefundServiceClient,
  input: {
    orderId: string
    lines: RefundRequestLine[]
    reason: string
    /** The structured reason (a configured ReturnReason id), validated by the caller. Optional; the free-text `reason` above is separate. */
    returnReasonId?: string | null
    returnWarehouseId?: string
    externalRefundId?: number
    /** WooCommerce `refunded_payment` of a storefront refund: stored on the refund (SalesOrderRefund.refundedViaGateway). */
    refundedViaGateway?: boolean
    /** When the storefront made the refund. Stored for reports only; `refundedAt` stays the time IMS recorded it. */
    shopRefundedAt?: Date
    /**
     * o3d-k26m.17 (switch `wc_refund_credit_note_parity_enabled`, read by the storefront refund sync): what the storefront plugins established about this refund.
     * Honoured only for a storefront refund (an `externalRefundId`). `storeCreditRefund` numbers the credit note SC-<externalRefundId> instead of minting one and
     * marks it never-allocated; `easFeeGapForeign` / `storefrontAmountForeign` record the EAS fee gap (see SalesOrderRefund).
     */
    refundParity?: RefundParityFacts
    creditNotePrefix: string
    accountingSettings?: AccountingSettings | null
    /**
     * THE MONEY IS NOT PAID BACK YET (lib/domain/sales/refund-payment-hold.ts). Off by default. The refund is recorded, its cancelled units are freed
     * and DR Inventory / CR Allocated Inventory goes out as always; the credit note (not numbered) and DR Unearned Revenue / CR Sales wait until
     * `settleRefund`. Only for a refund that is money and cancelled units: no returned stock, no storefront, chargeback, exchange or removal refund.
     */
    waitForPayment?: boolean
    /** The customer is paid by store credit, made with this refund: nothing waits, the refund is marked paid and never allocated or paid out. Refused for a WooCommerce order. */
    paidByStoreCredit?: boolean
    /**
     * scjz.70: revenue-only chargeback. The credit note still reverses recognised
     * revenue against AR, but COGS reversal and inventory restock are suppressed —
     * the customer keeps the goods and the cost is booked as a loss. Used by the
     * payment-poller when a payment reversal (chargeback) is detected.
     */
    chargeback?: boolean
    /**
     * o3d-hqvrp.395: this refund IS the credit note for the partial payment removal with this record id (internal caller only). The refund transaction claims the
     * record under the order lock (a record that already has a credit note is refused as `removal-already-credited`), refuses the credit note when the order carries
     * any refund that is not itself a removal credit note (`prior-refund`: the money may already be credited), and links the record to the refund it creates in the
     * same transaction. Every OTHER refund on an order that carries a removal credit note is refused as `prior-removal-credit-note`.
     */
    paymentRemovalRecordId?: string
    /**
     * The operator (or the operator's "record this refund" completion of a parked WooCommerce refund) confirms that THIS refund is not the money removed from the payment, so
     * the live removal credit note on the order does not block it. The ceilings are unchanged: the order total less every refund, the removal credit note included, still caps it.
     */
    acknowledgeRemovalCreditNote?: boolean
    /** The money the storefront refund states, order currency. Internal callers only: every storefront refund carries it, whatever switches are on. */
    shopRefundAmountForeign?: number
    /** A shop refund typed with its VAT included: the amount, stored as `storefrontAmountForeign` so the credit note can total it. */
    typedGrossForeign?: number
    /** The figure of money paid back that the person recording a parked storefront refund was shown (see `RefundMoneyCheck`). Internal callers only. */
    moneyAboveTotalSeenForeign?: number
    /** Active accounting connector (scopes the prior-reversal guard); resolved by the caller. */
    activeAccountingConnector?: AccountingConnectorId
    /**
     * o3d-w00 (Codex r8 #6): will a CREDIT NOTE actually be posted for this refund? That — not "is an
     * accounting plugin enabled" — is what gates the posted-VAT fence below.
     *
     * r7 gated on `activeAccountingConnector`, which only says a plugin is switched on. Both connector
     * queues no-op when the connector's own sync is disabled or its CREDIT_NOTE type is set to `off`,
     * so a store that has deliberately turned credit-note posting off could still have refunds refused
     * — or quarantined for an unmapped tax code — over a ledger entry that was never going to be
     * written. The caller resolves the real posting decision (isAccountingSyncTypeEnabled('CREDIT_NOTE'))
     * and passes it here; `retrySalesOrderRefundAccounting` asks the same question again at retry time,
     * so a store that enables posting later gets the fence then rather than a stale, unfenced credit note.
     */
    creditNotePostingEnabled?: boolean
    /**
     * o3d-w00 (Codex r3 #2): also cap each TARGET — every order line, and the shipping charge — at what
     * it still has left to refund, under this transaction's order lock. The order-wide ceiling lets one
     * line absorb money that came off another (right total, wrong account, wrong VAT), and a caller that
     * checks the balances itself beforehand cannot serialise two concurrent recordings against the same
     * order. Set by the hand-recording path, whose whole contract is that the operator attributed the
     * money to specific parts of the order.
     */
    enforcePerTargetBalances?: boolean
    /** Per group of order lines: refunded so far plus this refund may not exceed `maxQty` (checked under the order row lock). See createRefund. */
    maxRefundedQtyByLines?: Array<{ lineIds: string[]; maxQty: number }>
    /** Internal-only: marks the refund as one the WooCommerce order-amendment step created (stored in `wcAmendment`), so a later run recognises it by this field and not by the reason text. */
    wcAmendment?: boolean
    /**
     * Cut every itemised SALE line (a line with an order-line id and a quantity) from that order line's REMAINING stored value, under this
     * transaction's order lock, instead of trusting the amount the caller states: the stated amount is only a preview of it. Each refund takes
     * the share of what is left for its units and the refund that takes the last remaining unit takes exactly the remainder, so partial
     * refunds of one line can never add up to more than the line's stored net (lib/domain/sales/refund-line-net.ts). Set for every
     * operator-typed refund; storefront and chargeback refunds state their own amounts and are not re-cut.
     */
    deriveSaleLineNetsFromStoredBalance?: boolean
    /** A person records a parked storefront refund on a CANCELLED order (internal callers only). Accepted only when the order has a posted invoice. */
    recordOnCancelledOrder?: { parkId: string }
    /**
     * o3d-w00 (Codex r4 #2): the accounting tax identity each target was CONVERTED at by the caller,
     * re-checked here against the identity this transaction will actually post it under.
     *
     * The hand-recording path takes an operator's GROSS figure and divides it by the rate of the
     * identity the refund line will carry, then submits the NET. That resolution and this one are two
     * independent reads of the tax table and the accounting settings, so they can disagree — an admin
     * remapping a tax rate's accounting code, editing its rate, renaming or deactivating the order's
     * default rate, or setting/clearing the reverse-charge sales code in between is enough. The credit
     * note would then post a net figure under an identity nobody divided by, and the total it settles
     * would not be the total that was reconciled — the exact failure the reconciliation exists to
     * prevent. Refusing the whole credit note is the only safe answer; the park stays open and the
     * operator records it again against the configuration that now holds.
     */
    expectedTaxIdentities?: RefundExpectedTaxIdentity[]
    /**
     * IOSS credit notes: set by the caller ONLY while the Sales Invoices switch is on for the Xero chart. The writer then snapshots, under the order lock, the scheme posting type of
     * each refund line (`postingTaxType`) and the gross the source stated (`statedGrossForeign`) when the order's write-once stamp is on a scheme. Unset (the default, and always with the switch off) writes neither.
     */
    euVatSchemeSnapshot?: boolean
    /** The gross (tax included) the source of the refund states it returned, in the order currency: the WooCommerce refund `amount`. Honoured only with `euVatSchemeSnapshot`, and only from an internal caller. */
    statedGrossForeign?: number
    /** IOSS credit notes, rate 182: the tax the WooCommerce refund states across ALL its rate ids, set only when the refund carried tax on the EAS plugin's rate 182. Honoured only with `euVatSchemeSnapshot`, and only from an internal caller. */
    eas182StatedTaxForeign?: number
    /** This refund is asked for from a return case (see ReturnCaseRefundRequest). */
    returnCaseRequest?: ReturnCaseRefundRequest
    /** An exchange recorded with this return: replacement lines added to the SAME order, in this transaction, linked to this refund. Set only by the operator's refund action (never by an internal caller). */
    exchange?: ReturnExchangeHook
  },
): Promise<CreateSalesOrderRefundResult> {
  // THE ROW-SHAPE CHECKS RUN ON THE REQUEST AS SENT, before any filtering: a row the filter below would drop (a negative quantity with no money)
  // must refuse the whole request, never be silently discarded while the valid rows beside it are recorded.
  // No caller may write a negative or non-numeric quantity.
  {
    const refusal = invalidQuantityRefusal(input.lines)
    if (refusal) return { success: false, error: refusal }
  }
  // Shipping and discount rows are money only, for EVERY caller: nothing but a sale line may return stock or move a quantity.
  {
    const refusal = nonSaleRowRefusal(input.lines)
    if (refusal) return { success: false, error: refusal }
  }
  // An operator-typed refund carries order lines only: no discount line and no amount attributed to no order line (see publicRefundLineRefusal).
  if (input.deriveSaleLineNetsFromStoredBalance) {
    const refusal = publicRefundLineRefusal(input.lines)
    if (refusal) return { success: false, error: refusal }
  }
  // Keep discount lines (negative totalBase, qty 0) which the qty>0/totalBase>0 filter
  // would otherwise drop — a chargeback mirrors the invoice's order-discount line.
  // (A return case links its claims to the lines by their place, so none of its rows is dropped: one that pays no money still records its units.)
  const refundLines = input.lines.filter((line) => Boolean(input.returnCaseRequest) || line.qty > 0 || line.totalBase > 0 || line.lineKind === 'discount')
  if (!refundLines.length) return { success: false, error: 'Select at least one line to refund' }

  // scjz.70: a chargeback never restocks (customer keeps the goods), so neutralise
  // the return warehouse entirely — this skips the pre-shipment return guard, the
  // fallback return-row build, the snapshot return rows AND the inbound movement, so
  // a chargeback can't fail on a restock path even if a warehouse was supplied (Codex).
  const effectiveReturnWarehouseId = input.chargeback ? undefined : input.returnWarehouseId
  // o3d-zvec.21: a STOREFRONT refund (a WooCommerce refund, or one hand-recorded from its park — both carry
  // the external refund id and are persisted with source WOO_SYNC) states a refunded QUANTITY but cannot
  // say whether those units ever left the warehouse. Units that did not ship are released (demand and
  // reservation, post-refund-release.ts) and never restocked; only shipped units are restocked. An
  // operator-entered refund keeps its explicit "return this stock" contract and its refusals.
  const storefrontRefund = input.externalRefundId != null && !input.chargeback

  const waits = input.waitForPayment === true
  if (waits && input.paidByStoreCredit) return { success: false, error: 'A refund paid in store credit does not wait for a payment.' }
  if (waits && (input.chargeback || input.externalRefundId != null || input.returnWarehouseId || input.exchange || input.paymentRemovalRecordId)) {
    return { success: false, error: 'Only a refund of money and unshipped units can wait for its payment: not one with returned stock, an exchange, a chargeback, a storefront refund or a removed payment.' }
  }
  // Goods booked in on a return case are already back: this refund must not bring them back a second time.
  let caseGoodsAlreadyBooked: string[] = []

  let totalBase = refundLines.reduce((sum, line) => sum + line.totalBase, 0)
  const txResult = await runInTransaction(client, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    // o3d-ee9: serialize this refund CREATE against the park CREATE for the SAME external refund id
    // (upsertRefundPark takes the same per-refund advisory lock). The global lock above + the order row lock
    // below do NOT cover the cross-order case — a refund committing on order A while a park commits on order B
    // take different order locks and would not conflict, leaving a refund on A and a stale actionable park on
    // B. This per-refund key closes that window; held until commit, so the park path re-reads the committed
    // refund. Taken BEFORE the order row lock, matching upsertRefundPark's order, so the two cannot deadlock.
    if (input.externalRefundId != null) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${input.externalRefundId}`}))`

      // o3d-ee9 (park-first ordering): under the per-refund lock, refuse to create a refund whose external id
      // is already parked as an actionable WooCommerce refund for a DIFFERENT order. Otherwise order B could
      // win the lock, write its park, and commit; then order A creates its refund here without noticing —
      // leaving order A's refund AND order B's stale actionable park (which blocks B's deletion/rebind and
      // shows a phantom exception). A WC refund id maps to one order, so a foreign park is a genuine anomaly:
      // fail closed and surface it rather than silently create contradictory state. (Same-order actionable
      // parks are resolved atomically after the refund row is created, below.)
      const foreignPark = await tx.shoppingSyncLog.findFirst({
        where: {
          // o3d-272i: the shared park predicate. Hand-written, this had no `recordKind`, so a HELD
          // SALES INVOICE (o3d-k26m.6) on another order whose external ORDER id happened to equal
          // this refund's id read as a foreign park — and this branch THROWS, refusing to create a
          // legitimate refund over a row that is not a park at all. Two different WooCommerce id
          // spaces, both small integers, compared as strings; the collision needs no coincidence
          // worth calling one.
          ...activeRefundParkWhere(),
          externalId: String(input.externalRefundId),
          entityId: { not: input.orderId }, // Prisma `not` also excludes NULL, so this is "another order".
        },
        select: { entityId: true },
      })
      if (foreignPark) {
        throw new Error(`WooCommerce refund ${input.externalRefundId} is already parked for a different order (${foreignPark.entityId}); refusing to create it here.`)
      }
    }
    await lockSalesOrder(tx, input.orderId)
    // THE REFUND'S TAX IDENTITY IS READ FROM RATE ROWS (each line's rate, the order-default rate by name) and snapshotted onto the refund lines below. A tax re-key (lib/tax/tax-rekey.ts) must not
    // commit between that read and the insert, or the snapshot would carry a retired code the apply never saw. So the rows are share-locked BEFORE the read and held to commit: the apply's UPDATE
    // of a rate row waits for this transaction, then re-counts the pending snapshots and migrates them (or rolls back); and an apply that committed first is simply read as committed.
    await shareLockOrderTaxRates(tx, input.orderId)

    const so = await tx.salesOrder.findUnique({
      where: { id: input.orderId },
      select: {
        id: true,
        externalOrderNumber: true,
        orderNumber: true,
        status: true,
        paidAt: true,
        invoiceNumber: true,
        // The posted invoice's id: its sync record says which codes the invoice was posted with, and a refund reverses it on those (posted-invoice-tax-codes.ts).
        accountingInvoiceId: true,
        refundStatus: true,
        fxRateToBase: true,
        totalBase: true,
        taxBase: true,
        totalForeign: true,
        // Store credit that counts is part of what can be refunded (`orderRefundTotals`).
        storeCreditForeign: true,
        storeCreditAssessment: true,
        taxRatePercent: true,
        pricesIncludeVat: true,
        discountRestatement: true,
        discountTaxSplit: true,
        editedInImsAt: true,
        wcLineBaseline: true,
        revenueDeferredDate: true,
        unearnedRevenueAmount: true,
        revenueDeferralUnwoundAmount: true,
        inventoryAllocatedDate: true,
        allocationBatchAmount: true,
        // taxRateName -> the order-default tax type; per-line taxRate -> each line's own identity. Both
        // are needed to snapshot the SAME tax type the invoice resolved, at creation time (o3d-w00).
        taxRateName: true,
        // o3d-w00 (Codex r3 #2): the per-target refundable balances are computed HERE, under the order
        // lock, so shippingForeign and each line's net foreign total are part of the locked read.
        shippingForeign: true,
        // o3d-w00 (Codex r7 #1/#2/#5): the order's own money snapshot, in the currency it was taxed in
        // — what every part of this order was CHARGED. It is the only historical record of that (the
        // TaxRate rows are live and mutable), and it is read under the same lock as the identity the
        // credit note will post under, so the posted-VAT fence below compares two figures that cannot
        // move relative to one another. currency sizes the rounding a derived rate inherits;
        // discountAmount + shoppingLinks say whether the shipping-VAT residue is separable.
        currency: true,
        taxForeign: true,
        discountAmount: true,
        // The destination, for the code an export's shipping and discount will be invoiced on (lib/tax/export-order-zero-rate.ts).
        shippingAddress: true,
        billingAddress: true,
        shoppingLinks: { select: { connector: true, handLinked: true } },
        lines: {
          select: {
            id: true,
            productId: true,
            externalLineItemId: true,
            description: true,
            qty: true,
            totalForeign: true,
            totalBase: true,
            // The VAT this line actually bore, as the order recorded it once at creation/import.
            taxForeign: true,
            taxRateId: true,
            giftCard: true,
            taxRate: { select: { accountingTaxType: true, reverseCharge: true, rate: true } },
          },
        },
        shipments: {
          where: { status: 'SHIPPED' },
          select: { id: true },
        },
      },
    })
    if (!so) return { error: 'Order not found' } as const
    // o3d-ngmt.21 fence, read UNDER the order lock the invoice delete request also takes: a request that committed first is seen here, and one
    // that arrives later waits for this refund and then refuses on it. Read before the lock, a request could commit in between and the refund
    // would land on an invoice Xero is about to remove.
    const deletePending = await pendingDeletionError(input.orderId, tx)
    if (deletePending) return { error: deletePending } as const

    // Every refund line that names an order line must name one of THIS order's lines: a foreign id would be stored as-is and pollute per-line refunded quantities. Pure tightening for every caller.
    const foreignLine = refundLinesNotOnOrder(refundLines, so.lines)
    if (foreignLine) return { error: `Refund line "${foreignLine.description ?? foreignLine.lineId}" names an order line that does not belong to this order.` } as const
    // An operator-typed (manual) refund needs a booked sale: a draft or an order still waiting for payment has nothing to return and no invoice to credit. Internal callers (storefront, chargeback) are unchanged.
    if (input.deriveSaleLineNetsFromStoredBalance) {
      const paymentRows = await tx.payment.count({ where: { orderId: input.orderId, refundId: null } })
      const stateRefusal = manualRefundStatusRefusal(so.status, { hasPayment: paymentRows > 0, hasInvoice: !!so.invoiceNumber, paidAt: so.paidAt })
      if (stateRefusal) return { error: stateRefusal } as const
    }

    // o3d-q0x56.8 - THE ORDER'S BOOKED RATE, OR A REFUSAL. Never 1 for a missing one: a foreign order with no usable
    // stored rate would have had every refund line converted one-for-one. A credit note reverses what was booked, so
    // no table rate is looked up in its place either. A base-currency order is 1 because `currency === base`.
    // Nothing has been written in this transaction yet (advisory/row locks and reads only), so returning here
    // creates no refund; `quarantine` parks a WooCommerce refund for an operator instead of dropping it.
    let fxRate: number
    try {
      fxRate = (await resolveStoredFxRateToBase({
        currency: so.currency,
        baseCurrency: () => resolveBaseCurrencyCode(tx),
        storedRate: so.fxRateToBase,
        document: `Order ${so.orderNumber ?? so.externalOrderNumber ?? so.id}`,
      })).toNumber()
    } catch (error) {
      if (isMissingStoredFxRateError(error)) {
        return { error: `Refund not created: ${error.message}`, quarantine: true as const }
      }
      throw error
    }

    // The order default rate's accounting tax code: the ACTIVE rate the order names (the invoice's own lookup). ONE read, used by the per-rate discount reversal and by every refund line's tax identity below.
    const orderDefaultTaxType = so.taxRateName
      ? (await tx.taxRate.findFirst({
          where: { name: so.taxRateName, active: true },
          select: { accountingTaxType: true },
        }))?.accountingTaxType ?? null
      : null

    // THE CODES THE ORDER'S POSTED INVOICE WAS SENT WITH (null: no posted invoice, or no readable record of it, and then every derivation below reads the rates' current codes, as before). Owner ruling: after posting, a refund
    // reverses the invoice's goods lines and discount on the codes it posted with; a rate remapped since only affects invoices not yet posted.
    const postedInvoiceRecord = await readPostedInvoiceRecord(tx, so.id, so.accountingInvoiceId, { reverseChargeSalesTaxType: input.accountingSettings?.reverseChargeSalesTaxType })
    const postedInvoiceCodes = postedInvoiceRecord.codes
    const postedCodeByLineId = postedTaxTypeByLineId(so.lines, postedInvoiceCodes)
    // The shipping line and the single (header-rate) discount line were posted on the order default rate's code as it was THEN, which the record states when it names the rate it was read from; else the current default.
    // Before the invoice has posted, an export with no order VAT takes the code the invoice will (lib/tax/export-order-zero-rate.ts).
    const extrasTaxType = (so.accountingInvoiceId ? null : (await loadExportOrderZeroRate(tx, so, {
      orderDefaultTaxType,
      lineTaxType: (l) => resolveSalesLineTaxType({ baseTaxType: l.taxRate?.accountingTaxType ?? orderDefaultTaxType, reverseCharge: l.taxRate?.reverseCharge, reverseChargeSalesTaxType: input.accountingSettings?.reverseChargeSalesTaxType }),
    }))?.accountingTaxType) ?? orderDefaultTaxType
    const shippingTaxType = postedShippingTaxType(postedInvoiceCodes) ?? extrasTaxType
    const headerDiscountTaxType = postedHeaderDiscountTaxType(postedInvoiceCodes) ?? extrasTaxType
    // A rate the posted record gives two different codes is REFUSED, not read on its current code (that would be a guess): the refund lines' rates here, the split's rates where the discount is cut.
    const ambiguousPosted = postedCodesAmbiguityRefusal(postedInvoiceCodes, refundLines.map((l) => (l.lineId ? so.lines.find((x) => x.id === l.lineId)?.taxRateId : null)))
    if (ambiguousPosted) return { error: ambiguousPosted } as const

    // The store credit of a WooCommerce order is given in WooCommerce: its import would book a second credit beside this one.
    if (input.paidByStoreCredit && so.shoppingLinks.some((link) => link.connector === SHOP_REFUND_CONNECTOR)) return { error: STORE_CREDIT_SHOP_ORDER_REFUSAL } as const

    // A refund asked for from a return case is decided again here, on what the case and the order say under the lock.
    if (input.returnCaseRequest) {
      const refusal = await input.returnCaseRequest.check(tx)
      if (refusal) return { error: refusal } as const
    }

    // AN EXCHANGE IS CHECKED BEFORE ANYTHING IS WRITTEN: under the order lock, the replacement lines may be added now, or the whole refund is refused (nothing created).
    if (input.exchange) {
      const refusal = await input.exchange.check(tx)
      if (refusal) return { error: refusal } as const
    }

    // The itemised sale lines are cut from what each order line has LEFT, here, under the order lock (see deriveSaleLineNetsFromStoredBalance).
    // Done before anything reads a line's amount or the refund's total. The caller's own figures are not read again: re-running on a
    // transaction retry re-derives the same cut from the same inputs.
    if (input.deriveSaleLineNetsFromStoredBalance) {
      // The product a refund line names is the LOCKED order line's own: stock return and COGS key on it, so a caller cannot send null (or another
      // product) to take a line's money and quantity without its stock. Any supplied value that differs is refused.
      for (const [index, refundLine] of refundLines.entries()) {
        if (!refundLine.lineId || (refundLine.lineKind ?? 'sale') !== 'sale') continue
        const orderLine = so.lines.find((l) => l.id === refundLine.lineId)
        if (!orderLine) continue // refused below / by the per-target check
        if ((refundLine.productId ?? null) !== (orderLine.productId ?? null)) {
          return { error: `Refund line "${refundLine.description}" names a different product from the order line it refunds.` } as const
        }
        refundLines[index] = { ...refundLine, productId: orderLine.productId ?? null }
      }
      // A shipping row's BASE column is derived from its foreign net at the order's booked rate (the same rate as the sale-line cut), never taken from the
      // caller: the order ceiling sums base while the credit note posts foreign, so a forged base would pass the ceiling and credit more than was paid.
      for (const [index, refundLine] of refundLines.entries()) {
        if (refundLine.lineKind !== 'shipping') continue
        const foreign = refundLine.totalForeign ?? Math.round(refundLine.totalBase * fxRate * 10000) / 10000
        const derivedBase = fxRate === 1 ? foreign : Math.round((foreign / (fxRate || 1)) * 10000) / 10000
        if (Math.abs(refundLine.totalBase - derivedBase) > 0.01 + 1e-9) {
          return { error: `The base amount stated for the ${refundLine.description || 'shipping'} refund does not match its amount in the order currency at the order's rate.` } as const
        }
        refundLines[index] = { ...refundLine, totalForeign: foreign, totalBase: derivedBase }
      }
      totalBase = refundLines.reduce((sum, line) => sum + line.totalBase, 0)
      const linkedIds = [...new Set(refundLines.filter((l) => l.lineId && l.qty > 0 && (l.lineKind ?? 'sale') === 'sale').map((l) => l.lineId as string))]
      if (linkedIds.length) {
        const priorRows = await tx.salesOrderRefundLine.findMany({
          where: { refund: { orderId: input.orderId }, salesOrderLineId: { in: linkedIds } },
          select: { salesOrderLineId: true, qty: true, totalForeign: true, totalBase: true },
        })
        const takenQty = new Map<string, number>()
        const takenForeign = new Map<string, number>()
        const takenBase = new Map<string, number>()
        for (const row of priorRows) {
          const id = row.salesOrderLineId as string
          takenQty.set(id, (takenQty.get(id) ?? 0) + Math.max(0, refundBoundaryNumber(row.qty))) // (a legacy negative quantity never counts as a credit)
          takenForeign.set(id, (takenForeign.get(id) ?? 0) + refundBoundaryNumber(row.totalForeign))
          takenBase.set(id, (takenBase.get(id) ?? 0) + refundBoundaryNumber(row.totalBase))
        }
        for (const paid of await readPaidUnits(tx, input.orderId)) {
          if (paid.salesOrderLineId) takenQty.set(paid.salesOrderLineId, (takenQty.get(paid.salesOrderLineId) ?? 0) + paid.units)
        }
        const minorUnits = currencyMinorUnits(so.currency)
        for (const [index, refundLine] of refundLines.entries()) {
          if (!refundLine.lineId || !(refundLine.qty > 0) || (refundLine.lineKind ?? 'sale') !== 'sale') continue
          const orderLine = so.lines.find((l) => l.id === refundLine.lineId)
          if (!orderLine) return { error: `Refund line "${refundLine.description}" is not a line of this order.` } as const
          const id = orderLine.id
          const qty = refundBoundaryNumber(orderLine.qty)
          // THIS line's own remaining quantity (sold less earlier refunds of it, and earlier rows of this request): the product-level quantity
          // check cannot tell two lines of one product apart, so a line is never refunded above its own units.
          const remainingQty = qty - (takenQty.get(id) ?? 0)
          if (refundLine.qty > remainingQty + 1e-9) {
            return { error: `Refund qty ${refundLine.qty} for "${orderLine.description}" exceeds the ${Math.max(0, remainingQty)} still refundable on that line.`, quarantine: true as const } as const
          }
          const foreign = refundableNet({
            line: { qty, net: refundBoundaryNumber(orderLine.totalForeign) },
            prior: { qty: takenQty.get(id) ?? 0, net: takenForeign.get(id) ?? 0 },
            qty: refundLine.qty,
            minorUnits,
          })
          const base = refundableBase({
            line: { qty, net: refundBoundaryNumber(orderLine.totalBase) },
            prior: { qty: takenQty.get(id) ?? 0, net: takenBase.get(id) ?? 0 },
            qty: refundLine.qty,
            foreignNet: foreign,
            fxRateToBase: fxRate,
            minorUnits,
          })
          takenQty.set(id, (takenQty.get(id) ?? 0) + refundLine.qty)
          takenForeign.set(id, (takenForeign.get(id) ?? 0) + foreign)
          takenBase.set(id, (takenBase.get(id) ?? 0) + base)
          refundLines[index] = { ...refundLine, totalForeign: foreign, totalBase: base }
        }
        totalBase = refundLines.reduce((sum, line) => sum + line.totalBase, 0)
      }

    }

    // THE ORDER DISCOUNT, REVERSED BY THE SERVER. The invoice posts an order-level discount as its own negative line (discount account, order
    // default tax type) and the sale lines at their pre-discount nets, so a full refund must reverse the refunded share of that discount or it
    // credits more than was paid. Never caller-supplied (a caller's discount line is refused above). It is the same mirrored 'discount' line a
    // chargeback raises, so it posts under the same identity.
    if (input.deriveSaleLineNetsFromStoredBalance || input.returnCaseRequest) {
      for (let i = refundLines.length - 1; i >= 0; i -= 1) if (refundLines[i].lineKind === 'discount') refundLines.splice(i, 1) // (a transaction retry re-derives it)
      // A refund asked for from a return case also pays for units it records no quantity of: the request says which rows are the sale itself.
      const sold = refundLines.filter((l, index) => l.lineId && (l.lineKind ?? 'sale') === 'sale'
        && (input.returnCaseRequest ? input.returnCaseRequest.discountable[index] === true : l.qty > 0))
      const refundedNetByLine = new Map<string, number>()
      for (const l of sold) refundedNetByLine.set(l.lineId!, (refundedNetByLine.get(l.lineId!) ?? 0) + (l.totalForeign ?? 0))
      const given = input.returnCaseRequest?.discountParts
      const split = given ? parseDiscountTaxSplit(so.discountTaxSplit) : null
      const reversal = given
        ? { parts: given.map((part) => ({ foreign: part.foreign, base: part.base, entry: part.entry ?? split?.find((entry) => (entry.taxRateId ?? '') === part.taxRateId) })) }
        : await orderDiscountReversalParts(tx, {
          orderId: input.orderId, order: so, fxRate, refundedNetByLine, caseRefund: Boolean(input.returnCaseRequest),
          postedInvoiceCodes: postedInvoiceCodes,
        })
      if ('error' in reversal) return { error: reversal.error } as const
      const cardRule = { reversalParts: reversal.parts.length, refundedNetByLine, lines: so.lines, giftCardLineIds: postedInvoiceCodes?.giftCardLineIds }
      let cardRefusal = giftCardDiscountRefusal({ ...cardRule, alreadyRefunded: false })
      // Where an earlier refund already took part of a line, the advice to refund every line at once is dropped.
      if (cardRefusal && await tx.salesOrderRefundLine.findFirst({ where: { refund: { orderId: input.orderId, deletedAt: null }, salesOrderLineId: { not: null } }, select: { id: true } })) cardRefusal = giftCardDiscountRefusal({ ...cardRule, alreadyRefunded: true })
      if (cardRefusal) return { error: cardRefusal } as const
      // Each share posts on the code the INVOICE posted that rate's discount part on (discountSplitEntryTaxType, the one derivation): the group's own code, else the order default rate's (the same
      // active-rate-by-name lookup the invoice and the snapshot below make), so a group with no code of its own (the no-rate lines) is reversed on the code its sale was discounted on.
      for (const part of reversal.parts) {
        refundLines.push({
          lineId: null,
          productId: null,
          description: 'Order discount',
          qty: 0,
          totalForeign: -part.foreign,
          totalBase: -part.base,
          lineKind: 'discount',
          ...(part.entry ? {
            discountTaxIdentity: {
              taxRateId: part.entry.taxRateId ?? '',
              accountingTaxType: postedDiscountTaxType(postedInvoiceCodes, part.entry)
                ?? discountSplitEntryTaxType(part.entry, { orderDefaultTaxType, reverseChargeSalesTaxType: input.accountingSettings?.reverseChargeSalesTaxType }),
              reverseCharge: part.entry.reverseCharge,
              rate: part.entry.rate,
            },
          } : {}),
        })
      }
      totalBase = refundLines.reduce((sum, line) => sum + line.totalBase, 0)
    }

    // Snapshot each refund line's VAT identity at creation, resolved EXACTLY as the invoice did
    // (o3d-w00). Store the resolved connector tax type so the credit note posts under the rate that was
    // actually validated, instead of re-predicting it from the order default at post time — which
    // mis-taxed deactivated-rate, reverse-charged and mixed-rate refunds.
    // (`orderDefaultTaxType`, read once above.)
    const salesLineTaxById = new Map(so.lines.map((line) => [line.id, line.taxRate]))
    // What a refusal below may say about gift cards: nothing where the order cannot hold one.
    const cardAdvice = giftCardAdvice({ accountingInvoiceId: so.accountingInvoiceId, postedCodes: postedInvoiceCodes, lines: so.lines, postedTaxTypeByLineId: postedCodeByLineId })
    const reverseChargeSalesTaxType = input.accountingSettings?.reverseChargeSalesTaxType

    // A public refund's credit note, GROSSED UP at the rate it posts under, must stay within what the customer paid for each line.
    let publicGrossRateOf: ((lineId: string | null, net: number, discountCode?: string | null) => number) | null = null
    // The rate an EARLIER refund line was actually posted at: its persisted tax code (else the code the credit note falls back to), priced like the payload; null when it cannot be.
    let publicPriorRateOf: ((row: { salesOrderLineId: string | null; accountingTaxType: string | null }) => number | null) | null = null
    if (input.deriveSaleLineNetsFromStoredBalance) {
      const salesRates = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), postedInvoiceCodes)
      const taxTypeOfLine = creditNoteLineTaxTypeResolver({ orderLines: so.lines, reverseChargeSalesTaxType, orderDefaultTaxType, postedTaxTypeByLineId: postedCodeByLineId })
      const findPostedRate = (lineId: string): number | null => {
        const taxType = taxTypeOfLine({ accountingTaxType: null, lineId })
        const priced = taxType ? priceSnapshottedTaxIdentity({ accountingTaxType: taxType, rateByTaxType: salesRates, label: 'refund line' }) : null
        return priced?.ok ? priced.rate.toNumber() : null
      }
      const priorForGross = await tx.salesOrderRefundLine.findMany({
        where: { refund: { orderId: input.orderId } },
        select: { salesOrderLineId: true, lineKind: true, totalForeign: true },
      })
      const overGross = findGrossOverPaidBalance({
        orderLines: so.lines,
        priorRefundLines: priorForGross,
        allocations: refundLines.map((refundLine) => ({
          lineId: refundLine.lineId ?? null,
          lineKind: refundLine.lineKind ?? (refundLine.lineId ? 'sale' : null),
          netForeign: refundLine.totalForeign ?? Math.round(refundLine.totalBase * fxRate * 10000) / 10000,
        })),
        postedRate: findPostedRate,
        minorUnits: currencyMinorUnits(so.currency),
      })
      if (overGross) {
        // A line charged no VAT, with no rate and no posted code, is priced at the order default's: for a gift card, say what works (never a VAT rate on the card).
        const unrated = so.lines.some((l) => (l.description || `line ${l.id}`) === overGross.label && !l.taxRate && refundBoundaryNumber(l.taxForeign) === 0 && !postedCodeByLineId.has(l.id))
        const advice = unrated && cardAdvice ? ` ${giftCardAdviceText(cardAdvice)}` : ''
        return { error: `The credit note for ${overGross.label} would be ${overGross.refundedGross.toFixed(2)} including VAT, more than the ${overGross.paidGross.toFixed(2)} it was paid.${advice}` } as const
      }
      // The rate each row is grossed up at in the cumulative foreign check below: a sale row at the higher of its charged and posted rate;
      // shipping at the order default's posted rate, else the order's own rate.
      const orderRate = Number(so.taxRatePercent ?? 0)
      publicPriorRateOf = (row) => {
        const type = taxTypeOfLine({ accountingTaxType: row.accountingTaxType, lineId: row.salesOrderLineId })
        const priced = type ? priceSnapshottedTaxIdentity({ accountingTaxType: type, rateByTaxType: salesRates, label: 'earlier refund line' }) : null
        return priced?.ok ? priced.rate.toNumber() : null
      }
      // Each NEW row is valued at the rate it will actually POST at: the tax code the credit note payload resolves for it (a line's own code, else the order
      // default), priced from the sales tax table. Only when that cannot be priced is a conservative stand-in used, and its direction depends on the sign: a
      // credit counts at the higher of the line's charged rate and the order's rate, a reversal (negative net, e.g. the discount) at no VAT, so neither is understated.
      publicGrossRateOf = (lineId, net, discountCode) => {
        // A discount reversal of an apportioned order posts under its own rate's code, so that is the rate it is valued at (not the order default's).
        const type = lineId ? taxTypeOfLine({ accountingTaxType: null, lineId }) : (discountCode ?? (net < 0 ? headerDiscountTaxType : shippingTaxType))
        const priced = type ? priceSnapshottedTaxIdentity({ accountingTaxType: type, rateByTaxType: salesRates, label: 'refund line' }) : null
        if (priced?.ok) return priced.rate.toNumber()
        if (net < 0) return 0
        if (!lineId) return orderRate
        const line = so.lines.find((l) => l.id === lineId)
        const lineNet = line ? refundBoundaryNumber(line.totalForeign) : 0
        const own = line && lineNet > 0 ? refundBoundaryNumber(line.taxForeign) / lineNet : 0
        return Math.max(own, orderRate)
      }
    }

    // Order tax uniformity, resolved from the LINES via the relation (active-independent, so a rate
    // deactivated after the sale still counts) — o3d-w00 #5. Only a uniformly taxed order can carry a
    // monetary-only (unlinked, un-attributable) SALE amount under a single identity without
    // mis-allocating it.
    //
    // Codex r3 #4: uniformity is a property of the EFFECTIVE, post-swap identity each line posts under,
    // not of its raw accountingTaxType. Forcing it false whenever ANY line was reverse-charged made a
    // FULLY reverse-charged order — every line carrying the one reverse-charge identity, zero seller VAT
    // throughout — "not uniformly taxed", quarantining a refund that is trivially convertible (gross IS
    // net) and telling the operator its VAT could not be determined when there was none to determine.
    // Computing the swap first accepts that order and still refuses every genuine mixture: an RC line
    // beside a VAT-bearing one resolves to two identities, as do two different VAT rates.
    //
    // The one case the swap cannot speak for is a reverse-charged line with NO reverse-charge sales tax
    // code configured: resolveSalesLineTaxType then leaves it on its base code, which may be VAT-bearing,
    // so an RC line and a standard-rated one would collapse to one "identity" and the monetary amount
    // would post at a rate the customer was never charged. Keep refusing that (it is what happens today),
    // and say which of the two reasons it was.
    const reverseChargedLineCount = so.lines.filter((line) => line.taxRate?.reverseCharge).length
    const orderHasReverseCharge = reverseChargedLineCount > 0
    const reverseChargeSwapUnavailable = orderHasReverseCharge && !reverseChargeSalesTaxType
    const orderEffectiveTaxTypes = new Set(so.lines.map((line) => postedInvoiceCodes?.giftCardLineIds?.has(line.id) ? 'NONE' : resolveSalesLineTaxType({
      baseTaxType: line.taxRate?.accountingTaxType ?? null,
      reverseCharge: line.taxRate?.reverseCharge,
      reverseChargeSalesTaxType,
    }) ?? null))
    const orderUniformlyTaxed = orderEffectiveTaxTypes.size === 1 &&
      !orderEffectiveTaxTypes.has(null) &&
      !reverseChargeSwapUnavailable
    const orderSingleSafeTaxType = orderUniformlyTaxed ? ([...orderEffectiveTaxTypes][0] as string) : null
    // A uniformly taxed all-reverse-charge order posts its unlinked sale line under the RC identity, so
    // the snapshot must say so — `reverseCharge: false` would misdescribe the very line it created.
    const orderUniformlyReverseCharged = orderUniformlyTaxed && reverseChargedLineCount === so.lines.length &&
      orderHasReverseCharge

    const resolveRefundLineTaxIdentity = (
      lineId: string | null | undefined,
      lineKind: 'sale' | 'shipping' | 'discount',
      discountTaxIdentity?: RefundRequestLine['discountTaxIdentity'],
    ) => {
      // A discount reversal of an apportioned order posts under the code of the rate whose share it reverses, never the order default.
      if (lineKind === 'discount' && discountTaxIdentity) {
        return { accountingTaxType: discountTaxIdentity.accountingTaxType, reverseCharge: discountTaxIdentity.reverseCharge }
      }
      // A fee or a gift card the invoice posted as No VAT keeps that identity, whatever the rest of the order is taxed at.
      if (lineKind === 'sale' && lineId && postedCodeByLineId.get(lineId) === 'NONE' && !salesLineTaxById.get(lineId)) return { accountingTaxType: 'NONE', reverseCharge: false }
      // A line-linked refund carries its OWN rate (read via the relation, so a rate deactivated after the
      // sale still resolves).
      const linked = lineId ? salesLineTaxById.get(lineId) : undefined
      if (linked) {
        return {
          // The code the posted invoice carried this line on, else (no posted record) the rate's code now.
          accountingTaxType: (lineId ? postedCodeByLineId.get(lineId) : undefined) ?? resolveSalesLineTaxType({
            baseTaxType: linked.accountingTaxType ?? orderDefaultTaxType,
            reverseCharge: linked.reverseCharge,
            reverseChargeSalesTaxType,
          }) ?? null,
          reverseCharge: linked.reverseCharge ?? null,
        }
      }
      // Unlinked. A monetary-only SALE line uses the order's single safe identity — guaranteed present,
      // since a non-uniform order with such a line is REFUSED below (o3d-w00 #2/#5). Shipping/discount
      // lines keep the order-default treatment, consistent with how the invoice posts them (even on a
      // mixed-rate order the invoice posts shipping under the order default), so they are not gated.
      if (lineKind === 'sale') {
        return { accountingTaxType: orderSingleSafeTaxType, reverseCharge: orderUniformlyReverseCharged }
      }
      return { accountingTaxType: lineKind === 'shipping' ? shippingTaxType : lineKind === 'discount' ? headerDiscountTaxType : orderDefaultTaxType, reverseCharge: null }
    }

    // External refund deliveries provide a stable replay key. Manual refunds
    // intentionally rely on the operator UI's double-submit guard instead of
    // inventing a synthetic service-level idempotency key.
    if (input.externalRefundId != null) {
      // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
      const existingExternalRefund = await tx.salesOrderRefund.findFirst({
        where: {
          orderId: input.orderId,
          externalRefundId: input.externalRefundId,
        },
        select: {
          id: true,
          creditNoteNumber: true,
          totalBase: true,
          lines: {
            select: {
              id: true,
              salesOrderLineId: true,
              productId: true,
              description: true,
              qty: true,
              unitPriceForeign: true,
              unitPriceBase: true,
              totalForeign: true,
              totalBase: true,
              // The persisted kind + tax snapshot (o3d-w00 #4) so a duplicate external delivery replays
              // the SAME posting the first attempt did, not a re-inferred one.
              lineKind: true,
              accountingTaxType: true,
              reverseCharge: true,
            },
          },
        },
      })
      if (existingExternalRefund) {
        const unfinished = await findUnfinishedCancelledRefund(tx, existingExternalRefund.id, so)
        if (unfinished) return { error: unfinishedCancelledRefundMessage(unfinished.creditNoteNumber), quarantine: true as const, cancelledOrder: true as const } as const
        return {
          replay: true as const,
          so,
          fxRate,
          replayTotalBase: refundBoundaryNumber(existingExternalRefund.totalBase),
          createdRefund: { id: existingExternalRefund.id },
          createdRefundLines: existingExternalRefund.lines.map(reconstructReplayLine),
          creditNoteNumber: existingExternalRefund.creditNoteNumber ?? '',
          newStatus: so.refundStatus === 'FULL' ? 'REFUNDED' as const : 'PARTIALLY_REFUNDED' as const,
        }
      }
      // A person settled this shop refund's parked row (under the same per-refund lock): it is never recorded after that.
      if (await isShopRefundSettledOutside(tx, input.orderId, String(input.externalRefundId))) {
        return { error: `WooCommerce refund ${input.externalRefundId} has already been settled outside IMS, so nothing is recorded for it.` } as const
      }
    }

    // -----------------------------------------------------------------------------------------------
    // o3d-w00 (Codex r4 #2): FENCE the posting identity to the one the caller converted at.
    //
    // Everything above resolved the identity from THIS transaction's reads, under the order lock. The
    // caller resolved it earlier, from its own reads, and divided the operator's gross by the rate it
    // found. Nothing has been tying those two together: between them an admin can remap a tax rate's
    // accounting code, edit that code's rate, rename or deactivate the order's default rate, or set /
    // clear the reverse-charge sales code — and the credit note then posts a net figure under an
    // identity nobody divided by. The total the operator reconciled and the total the credit note comes
    // to are then different numbers, which is the one thing this whole path exists to make impossible.
    //
    // Both halves of the identity are checked: the CODE (and its reverse-charge flag), and the PRICE
    // the code now carries — a rate edited in place leaves the code identical and would otherwise slip
    // straight through. The price is read here, inside the transaction, with the same SALES-only scope
    // the caller priced it with.
    //
    // Placed AFTER the external-refund replay short-circuit on purpose: the fence guards a NEW credit
    // note. A redelivery of one that already exists replays the posting it was actually created with
    // (from the persisted per-line snapshot), and must not be turned into an error by a tax
    // configuration that has moved since.
    // -----------------------------------------------------------------------------------------------
    if (input.expectedTaxIdentities?.length) {
      const salesTaxRates = await tx.taxRate.findMany({
        where: { usedFor: { not: 'PURCHASE' } },
        select: { accountingTaxType: true, rate: true },
      })
      const rateByTaxType = postedAwareRateIndex(salesTaxRates, postedInvoiceCodes)
      const identityMoved = (target: string, was: string, now: string) => ({
        error:
          withLedgerCheck(`The VAT identity of ${target} changed while this refund was being recorded — it was ${was} ` +
          `when the amount was converted and is ${now} now, so the credit note would not come to the ` +
          'figure that was reconciled. Nothing has been credited. Re-open the refund and record it ' +
          'again against the tax settings that now apply.'),
      } as const)
      for (const expected of input.expectedTaxIdentities) {
        const target = expected.lineKind === 'shipping'
          ? 'the shipping charge'
          : `order line ${expected.lineId ?? '(unlinked)'}`
        const resolved = resolveRefundLineTaxIdentity(expected.lineId, expected.lineKind)
        if ((resolved.accountingTaxType ?? null) !== expected.accountingTaxType ||
            Boolean(resolved.reverseCharge) !== expected.reverseCharge) {
          return identityMoved(
            target,
            `${expected.accountingTaxType}${expected.reverseCharge ? ' (reverse-charged)' : ''}`,
            `${resolved.accountingTaxType ?? 'unmapped'}${resolved.reverseCharge ? ' (reverse-charged)' : ''}`,
          )
        }
        // Priced the same way the caller priced it: exactly one sales rate may map to the code, and it
        // must still be the rate the gross was divided by.
        const rates = rateByTaxType.get(expected.accountingTaxType)
        const nowRate = rates && rates.size === 1 ? toDecimal([...rates][0]) : null
        if (!nowRate || nowRate.sub(toDecimal(expected.vatRate)).abs().gt(RATE_EPSILON)) {
          return identityMoved(
            target,
            `${expected.accountingTaxType} at ${toDecimal(expected.vatRate).mul(100).toString()}%`,
            nowRate
              ? `${expected.accountingTaxType} at ${nowRate.mul(100).toString()}%`
              : `${expected.accountingTaxType}, which IMS can no longer price`,
          )
        }
      }
    }

    // scjz.71: chargeback idempotency must be atomic. The pre-check in
    // raiseChargebackForReversedOrder runs OUTSIDE this lock, so two overlapping
    // payment-poller runs can both pass it before either commits. Re-check here
    // under the advisory + row lock so a second run replays the first chargeback
    // (one credit note per order) instead of posting a duplicate.
    if (input.chargeback) {
      const existingChargeback = await tx.salesOrderRefund.findFirst({
        where: { orderId: input.orderId, chargeback: true, deletedAt: null }, // a soft-deleted chargeback is not replayed
        select: {
          id: true,
          creditNoteNumber: true,
          totalBase: true,
          accountingRetryRequired: true,
          lines: {
            select: {
              id: true,
              salesOrderLineId: true,
              productId: true,
              description: true,
              qty: true,
              unitPriceForeign: true,
              unitPriceBase: true,
              totalForeign: true,
              totalBase: true,
              // Persisted kind + tax snapshot (o3d-w00 #4) so a chargeback replay posts identically.
              lineKind: true,
              accountingTaxType: true,
              reverseCharge: true,
            },
          },
        },
      })
      if (existingChargeback) {
        const unfinished = await findUnfinishedCancelledRefund(tx, existingChargeback.id, so)
        if (unfinished) return { error: unfinishedCancelledRefundMessage(unfinished.creditNoteNumber), quarantine: true as const, cancelledOrder: true as const } as const
        // If the first run's reversal staging hasn't completed (accountingRetryRequired),
        // the financial reversal is incomplete — a pending/deferred chargeback may still
        // owe its UNEARNED/allocation reversal. Fail closed so the caller (poller) holds
        // paidAt and re-surfaces it, rather than replaying a clean success that clears
        // the retry state. The refund-accounting retry sweep completes the staging.
        if (existingChargeback.accountingRetryRequired) {
          return { error: 'chargeback exists but its accounting reversal is still pending retry' } as const
        }
        return {
          replay: true as const,
          so,
          fxRate,
          replayTotalBase: refundBoundaryNumber(existingChargeback.totalBase),
          createdRefund: { id: existingChargeback.id },
          createdRefundLines: existingChargeback.lines.map(reconstructReplayLine),
          creditNoteNumber: existingChargeback.creditNoteNumber ?? '',
          newStatus: so.refundStatus === 'FULL' ? 'REFUNDED' as const : 'PARTIALLY_REFUNDED' as const,
        }
      }
    }

    // A CANCELLED ORDER IS NOT REFUNDED, except by a person who records a parked shop refund against its posted invoice. Decided here: after
    // the replays (a refund recorded before the cancel still answers) and before any write, with the status read under the order lock.
    if (so.status === 'CANCELLED') {
      const byHand = input.recordOnCancelledOrder != null && input.externalRefundId != null && !input.chargeback && !input.paymentRemovalRecordId && !input.exchange
      const refusal = !byHand ? CANCELLED_ORDER_REFUND_REFUSAL
        : !(await findPostedSalesInvoiceSync(tx, input.orderId)) ? CANCELLED_ORDER_NO_INVOICE_REFUSAL
        : input.creditNotePostingEnabled === false ? CANCELLED_ORDER_CREDIT_NOTES_OFF_REFUSAL
        : null
      if (refusal) return { error: refusal, quarantine: true as const, cancelledOrder: true as const } as const
      // The held refund, re-read under the order lock "Settled outside IMS" also takes: it may have been closed since the person opened it.
      const park = await tx.shoppingSyncLog.findFirst({
        where: { ...activeRefundParkWhere(), id: input.recordOnCancelledOrder!.parkId, status: 'QUARANTINED', entityId: input.orderId, externalId: String(input.externalRefundId) },
        select: { id: true, payload: true },
      })
      if (!park) return { error: CANCELLED_ORDER_PARK_GONE_REFUSAL, quarantine: true as const, cancelledOrder: true as const } as const
      const unfinished = await findOrderUnfinishedCancelledRefund(tx, input.orderId, so)
      if (unfinished) return { error: unfinishedRefundBlocksRecordingMessage(unfinished), quarantine: true as const, cancelledOrder: true as const } as const
      // What would be credited is read from the held refund itself: the action states a gross only while IMS posts the sales invoices.
      const parkedGross = Math.abs(Number(readParkedRefundGross(park.payload) ?? Number.NaN))
      if (!Number.isFinite(parkedGross)) return { error: CANCELLED_ORDER_PARK_NO_AMOUNT_REFUSAL, quarantine: true as const, cancelledOrder: true as const } as const
      const overCredit = await overCreditRefusal(tx, input.orderId, parkedGross)
      if (overCredit) return { error: overCredit, quarantine: true as const, cancelledOrder: true as const } as const
    }

    // -----------------------------------------------------------------------
    // o3d-6oyu.18: CROSS-PATH double-reversal guard.
    //
    // Two independent paths raise credit notes for one order: the WooCommerce refund
    // webhook (createRefund with an externalRefundId) and the Xero payment poller's
    // chargeback (createRefund with chargeback: true). Each decides "is a credit note
    // owed?" from a read taken OUTSIDE this transaction — raiseChargebackForReversedOrder's
    // prior-refund pre-check and the poller's window-scoped wasHandledByRecentWcRefund.
    // Neither can see the other path's UNCOMMITTED row, so when a Xero payment removal and
    // a WC refund land in the same poll cycle both pre-checks pass and BOTH post a credit
    // note. (The refund-total cap below does not catch it: chargeback lines are NET while
    // so.totalBase is the order's gross, so on a VAT-inclusive order a full chargeback plus
    // a partial WC refund can still sit under the gross total.)
    //
    // So the decision is re-taken HERE, inside the transaction that already holds
    // pg_advisory_xact_lock(REFUND_ACCOUNTING_LOCK_KEY) and the sales_orders row lock. Both
    // locks are held to COMMIT, so the second path BLOCKS on the first and then — under
    // READ COMMITTED, where every statement takes a fresh snapshot — reads the row the
    // first path just committed. That visibility is exactly what an application-level
    // pre-check cannot buy at any distance.
    //
    // Deliberately NOT a unique index: SalesOrderRefund is legitimately many-per-order
    // (partial refunds), and the two racing rows differ in `chargeback` / `externalRefundId`
    // so no uniqueness key collides. The invariant is "an order carrying any refund must not
    // also be charged back, and vice versa" — a cross-row CONDITIONAL predicate, which a
    // unique index cannot express.
    //
    // The loser is a clean no-op, not an error: `conflict` tells the caller which path won,
    // so the poller records a manual-handling warning and still reconciles paidAt, and the
    // WC refund sync marks the delivery handled instead of dead-lettering it.
    // -----------------------------------------------------------------------
    const conflictingRefund = await tx.salesOrderRefund.findFirst({
      // A chargeback is refused by ANY prior refund; an ordinary refund only by a chargeback
      // (partial refunds may legitimately stack). An existing chargeback replayed above, so a
      // hit here on the chargeback branch is always the other path's row.
      where: input.chargeback ? { orderId: input.orderId, deletedAt: null } : { orderId: input.orderId, chargeback: true, deletedAt: null },
      select: { id: true, creditNoteNumber: true },
    })
    // o3d-hqvrp.395: a REMOVAL CREDIT NOTE is a first-class conflict, decided here under the same two locks as the chargeback guard above.
    //  - the removal credit note itself is refused when the record already has one, or when the order carries any refund that is not itself a removal credit note
    //    (a WooCommerce refund may already cover this money, and what remains to credit is ambiguous);
    //  - any other (ordinary or WooCommerce) refund is refused once the order carries a removal credit note, because it can be the same money again.
    // Not a unique index: the invariant is a cross-row conditional one, as above.
    // LIVE STATE ONLY: a removal credit note counts while its refund still exists (not soft-deleted) and its credit note was not cancelled. A withdrawn, deleted or
    // cancelled one never blocks anything, so the operator is never stuck behind a pointer to a credit note that is gone.
    const liveRemovalNotes = await liveRemovalCreditNotes(tx, input.orderId)
    const removalRefundIds = new Set(liveRemovalNotes.map((link) => link.refundId))
    if (input.paymentRemovalRecordId) {
      const record = await tx.paymentRemovalReconciliation.findUnique({ where: { id: input.paymentRemovalRecordId }, select: { id: true, orderId: true, kind: true, refundId: true, ledgerAction: true, amountForeign: true } })
      if (!record || record.orderId !== input.orderId || record.kind !== 'REMOVED') {
        return removalConflict('removal-already-credited', 'There is no such payment removal record on this order, so no credit note was raised.')
      }
      if (record.refundId || record.ledgerAction !== 'OPERATOR_DECISION') {
        return removalConflict('removal-already-credited', 'A credit note was already raised for this payment removal, or it is no longer awaiting one.')
      }
      // The missing money must not be credited twice: what the order still records as not received, less every live removal credit note, must hold this one.
      const free = await shortfallFreeForNewRemovalCredit(tx, input.orderId)
      if (free.lt(record.amountForeign)) {
        return removalConflict('removal-already-credited', 'The order no longer records this amount as not received, or live removal credit notes already cover it, so no credit note was raised.')
      }
      const others = (await tx.salesOrderRefund.findMany({ where: { orderId: input.orderId, deletedAt: null }, select: { id: true, creditNoteNumber: true } })).filter((row) => !removalRefundIds.has(row.id))
      if (others.length > 0) {
        return removalConflict('prior-refund', withLedgerCheck(`Order already carries refund ${others[0]!.creditNoteNumber ?? others[0]!.id} — the removed payment may already be credited by it, so no credit note was raised for the removal; raise it manually if it is still owed.`))
      }
    } else if (removalRefundIds.size > 0 && !input.chargeback && !input.acknowledgeRemovalCreditNote) {
      const first = liveRemovalNotes[0]!
      return removalConflict('prior-removal-credit-note', withLedgerCheck(`Order already carries a credit note for a partial payment removal (${first.creditNoteNumber ?? first.refundId}) — this refund could credit the same money twice. If it is NOT the money that was removed from the payment (for example goods returned later), confirm that and record it again; the order's total less every refund is still the ceiling.`))
    }

    if (conflictingRefund) {
      const conflictRef = conflictingRefund.creditNoteNumber ?? conflictingRefund.id
      const conflictResult: { conflict: RefundCreationConflict; conflictError: string } = input.chargeback
        ? {
            conflict: 'prior-refund',
            conflictError: withLedgerCheck(`Order already carries refund ${conflictRef} — auto-chargeback skipped because the remaining balance is ambiguous; raise the credit note manually.`),
          }
        : {
            conflict: 'prior-chargeback',
            conflictError: withLedgerCheck(`Order was already charged back (credit note ${conflictRef}) — a second credit note would double-reverse it; reconcile this refund manually.`),
          }
      return conflictResult
    }

    if (
      effectiveReturnWarehouseId &&
      !storefrontRefund &&
      refundLines.some((refundLine) => refundLine.productId && refundLine.qty > 0) &&
      so.shipments.length === 0
    ) {
      return { error: 'Cannot return refunded stock before the order has shipped' } as const
    }
    // Under the order lock, which a booking on a return case takes too. An operator's refund that asks for the stock back
    // is refused; a shop refund has already happened, so it is recorded without a restock.
    const bookedOnCases = effectiveReturnWarehouseId
      ? (await readLiveCaseReceipts(tx, input.orderId)).filter((receipt) => refundLines.some((line) => line.qty > 0
        && (line.lineId === receipt.salesOrderLineId || (!line.lineId && line.productId === receipt.productId))))
      : []
    if (bookedOnCases.length > 0) {
      const cases = [...new Set(bookedOnCases.map((receipt) => receipt.caseNumber))]
      if (!storefrontRefund) {
        // A refund that returns no stock cancels units not yet sent first, so it is not the way out while some are still to go.
        const refunded = so.lines.filter((line) => refundLines.some((refundLine) => refundLine.qty > 0 && (refundLine.lineId === line.id || (!refundLine.lineId && refundLine.productId === line.productId))))
        const sent = await tx.shipmentLine.findMany({ where: { lineId: { in: refunded.map((line) => line.id) }, shipment: { orderId: input.orderId, status: 'SHIPPED' } }, select: { lineId: true, productId: true, qty: true } })
        const partUnsent = refunded.some((line) => sent.filter((row) => row.lineId === line.id && row.productId === line.productId).reduce((total, row) => total + Number(row.qty), 0) < Number(line.qty))
        const remedy = partUnsent
          ? 'Part of what you are refunding has not been sent yet, and a refund without returning stock cancels those units first. Make this refund after they have been sent, or only if you mean to cancel them.'
          : 'Refund without returning stock; book any further goods in on the case.'
        return { error: `Goods of this order are already booked in on return case ${cases.join(', ')}. ${remedy}` } as const
      }
      caseGoodsAlreadyBooked = cases
    }

    // o3d-zvec.21: the restock decision for a storefront refund is taken HERE, under the order lock taken
    // above and from shipment rows read in this same transaction — a shipment of the last unit racing this
    // refund is serialised by that lock (the shipment commits first and is seen as shipped, or this refund
    // commits first and the unit is released), and shipped quantity is never read before the lock. If no
    // shipped quantity is left to restock, no return warehouse is recorded at all, so nothing downstream
    // (staging, inbound stock, the accounting retry) can restock what never shipped.
    // HOW MANY UNITS OF EACH LINE ARE BOOKED AS UNSHIPPED, decided before the refund is inserted. A refund recorded here that
    // names no return warehouse brought nothing back, so it takes units still to send first; with one it takes shipped units
    // first. Judged by the warehouse the REQUEST named (a returns-inbox adoption clears the recorded one although the goods came
    // back). A SHOP refund cancels units that have not been DESPATCHED first, except those a logged return covers.
    const nothingCameBack = !input.chargeback && input.externalRefundId == null && !effectiveReturnWarehouseId
    const logged = storefrontRefund
      ? await lineUnitsCoveredBy(tx, {
        orderId: input.orderId,
        refundLines,
        caps: refundLines.map((line) => line.qty),
        loadFree: (productIds) => loadFreeLoggedReturnUnits(tx, { orderId: input.orderId, productIds, includeOpen: Boolean(effectiveReturnWarehouseId) }),
      })
      : null
    // Units booked in on a return case are back too, for an operator's money refund as for a shop refund.
    // A refund asked for from a case says itself which units it cancels: goods booked in elsewhere do not change that.
    const onCases = input.chargeback || input.returnCaseRequest || (effectiveReturnWarehouseId && !storefrontRefund)
      ? refundLines.map(() => 0)
      : await caseReturnedUnitsByRefundLine(tx, { orderId: input.orderId, refundLines })
    const bookedUnshipped = await splitUnshippedQtyTx(tx, {
      orderId: input.orderId,
      refundLines,
      unshippedFirst: refundLines.map((line, index) => logged
        ? Math.max(0, line.qty - (logged[index] ?? 0) - (onCases[index] ?? 0))
        : nothingCameBack ? (onCases[index] ? Math.max(0, line.qty - onCases[index]!) : Number.POSITIVE_INFINITY) : 0),
      dispatchedOnly: storefrontRefund,
    })
    // ONE UNIT IS PAID BACK ONCE: an operator's refund takes nothing a return case claims. A refund that already happened elsewhere is
    // recorded whatever cases claim, and the case is asked about it below.
    const happenedElsewhere = Boolean(input.chargeback || input.externalRefundId != null || input.wcAmendment || input.paymentRemovalRecordId)
    if (!happenedElsewhere && !input.returnCaseRequest) {
      const claimed = await operatorRefundBesideCases(tx, input.orderId, refundLines.map((line, index) => ({ ...line, bookedUnshippedQty: bookedUnshipped[index] ?? 0 })), await stillRefundableOnOrderTx(tx, input.orderId))
      if (claimed) return { error: claimed } as const
    }

    let restockWarehouseId = caseGoodsAlreadyBooked.length > 0 ? undefined : effectiveReturnWarehouseId
    // o3d-hqvrp.32: shipped units whose issued cost is not on record are NOT restocked (a costless unit must
    // never enter stock) and are not silently dropped either: they are listed in a WARNING on the order below.
    const parkedForUnknownCost: Array<{ productId: string; qty: number; refundLineId: string | null }> = []
    // The rows this refund would actually return (shipped units with a known cost): also the quantity an adoption is sized from, so a unit that
    // never shipped, or that is parked for an unknown cost, is not asked of the returns inbox.
    let restockableRows: RefundReturnRow[] | null = null
    // A shop refund's returned rows are built even with no warehouse: they say what came back, for the returns inbox and the operator.
    if (storefrontRefund && (effectiveReturnWarehouseId || so.shipments.length > 0)) {
      try {
        restockableRows = await buildRefundFallbackReturnRows(tx, input.orderId, refundLines, undefined, {
          skipUnshipped: true, bookedUnshipped, ...(effectiveReturnWarehouseId ? { parked: parkedForUnknownCost } : {}),
        })
      } catch (error) {
        // With no warehouse nothing is booked, so an unmatched line does not refuse the refund.
        if (effectiveReturnWarehouseId || !isRefundReturnSourceError(error)) throw error
        restockableRows = []
      }
      if (restockableRows.length === 0) restockWarehouseId = undefined
    }

    // Returned units in transit: decided HERE, once, under the order lock, from the switch as it reads in this
    // transaction, and persisted on the refund below. Only a refund that returns stock can be in transit
    // (a chargeback already has no return warehouse). Nothing later re-reads the switch for this refund.
    // o3d-iil0b: with returns-in-transit ON, a refund whose returned units the warehouse ALREADY restocked (returns inbox, same order and
    // product) adopts that arrival: it links to it and books no new expectation or transit debit (and no second stock-in).
    // Decided under the order lock taken above; the claim on each arrival is recorded per inbox row and quantity in the refund's own transaction (below).
    // A shop refund adopts such an arrival whatever the switch says: it counts that unit as a logged return, so booking it again would count it twice.
    let inboxAdoptions: InboxAdoption[] = []
    if (storefrontRefund ? (restockableRows?.length ?? 0) > 0 : Boolean(restockWarehouseId) && await readReturnsInTransitEnabled(tx)) {
      // A storefront refund is sized from the rows it would return (the same quantity the return-expectation path creates); an operator-recorded
      // refund returns every itemised unit it names (it never skips or parks), so its own lines are that quantity.
      // Beside goods booked in on a return case this refund books nothing, so it takes over whatever the returns inbox did restock.
      inboxAdoptions = (await findRestockedInboxesToAdopt(tx, { orderId: input.orderId, lines: restockableRows ?? refundLines, allowPartial: caseGoodsAlreadyBooked.length > 0 })) ?? []
      if (inboxAdoptions.length > 0) restockWarehouseId = undefined
    }
    const returnInTransit = Boolean(restockWarehouseId) && await readReturnsInTransitEnabled(tx)
    // Adoption is all or nothing. Where restocked arrivals cover only some of the returned units of a shop refund, say which are already in
    // stock: the refund books them again, or (with no return warehouse) a person adding stock for it must not.
    const possiblyCountedTwice: Array<{ productId: string; qty: number }> = []
    if (storefrontRefund && inboxAdoptions.length === 0 && (restockWarehouseId || !effectiveReturnWarehouseId) && restockableRows?.length) {
      const free = await loadFreeLoggedReturnUnits(tx, { orderId: input.orderId, productIds: restockableRows.map((row) => row.productId), includeOpen: false })
      for (const [productId, units] of free) {
        const returned = restockableRows.filter((row) => row.productId === productId).reduce((sum, row) => sum + row.qty, 0)
        const qty = Math.round(Math.min(units, returned) * 1e4) / 1e4
        if (qty > 0) possiblyCountedTwice.push({ productId, qty })
      }
    }
    let alreadyInStock: Array<{ sku: string; qty: number }> = []

    // o3d-w00 #2/#5 + o3d-iup: fail closed on a monetary-only (unlinked) SALE line the order can't tax
    // uniformly. Such a line is an un-attributable goods amount; posting it under one header rate would
    // mis-allocate the credit note on a mixed-rate / reverse-charged / deactivated-rate order (e.g.
    // £100@20% + £100@0% posted entirely at 20%). Refuse and PARK it (the caller quarantines) rather than
    // silently mis-tax it. Shipping/discount unlinked lines are exempt — the invoice posts them under the
    // order default too, so a refund matching that is consistent.
    const hasUnlinkedSaleLine = refundLines.some(
      (refundLine) => refundLine.lineId == null && refundLine.lineKind !== 'shipping' && refundLine.lineKind !== 'discount',
    )
    if (hasUnlinkedSaleLine && !orderUniformlyTaxed) {
      // o3d-w00 (Codex r1 #3): name a remedy the operator can actually carry out. For a refund that
      // arrived from a storefront (externalRefundId set) that is the exception inbox's Record-manually
      // action, which allocates the amount across the order's own lines — line-linked, so this very
      // refusal no longer applies — and stamps the external id so a redelivery dedups. For a refund an
      // operator is typing in by hand there is no park to resolve: they simply pick the lines in the
      // refund dialog instead of leaving the amount unattributed.
      // Codex r3 #4: say WHICH of the two things went wrong. "Not uniformly taxed" on an order whose
      // only problem is an unconfigured reverse-charge code sends the operator looking for a storefront
      // tax breakdown that would not have helped — the fix is one setting.
      const nonUniformCause = reverseChargeSwapUnavailable
        ? 'the order carries reverse-charged lines but no reverse-charge sales tax code is configured ' +
          '(Settings → Accounting), so IMS cannot tell which VAT identity those lines post under'
        : 'the order is not uniformly taxed, so its VAT cannot be determined automatically'
      return {
        error:
          `This refund is monetary-only (not itemised) but ${nonUniformCause} ` +
          'and no credit note has been raised. ' +
          (input.externalRefundId != null
            ? `The money has ALREADY been returned in the storefront (refund ${input.externalRefundId}) — do NOT ` +
              'issue another storefront refund. ' + REFUND_PARK_MANUAL_RESOLUTION_HINT
            : 'Record it against the specific order lines it covers instead of as an unattributed amount, ' +
              'so each line carries its own VAT rate.'),
        quarantine: true as const,
      } as const
    }

    const existingRefunds = await tx.salesOrderRefund.findMany({
      where: { orderId: input.orderId, deletedAt: null },
      select: { totalBase: true, accountingRetryRequired: true, totalsBasis: true },
    })
    // scjz.22: block a NEW refund while a prior refund on this order still has
    // unresolved accounting (accountingRetryRequired). A refund whose accounting
    // staging failed may not have written its cost-layer snapshot, so its quantity
    // counts toward the refund qty cap while NOT reducing shipment cost availability —
    // a second refund can then be under qty-budget yet over-draw the cost basis and
    // throw spuriously (the refund qty cap and the COGS-basis reduction read divergent
    // state). Requiring the prior refund's accounting to be retried first (manually via
    // retryRefundAccounting, or automatically by the accounting-sync sweep) keeps the
    // two sources consistent. Idempotent replays of an existing refund returned earlier,
    // so this only blocks genuinely-new refunds.
    if (existingRefunds.some((refund) => refund.accountingRetryRequired)) {
      return { error: REFUND_UNRESOLVED_ACCOUNTING_REFUSAL } as const
    }
    // o3d-w00 / o3d-n8p (Codex): the NET ceiling is only sound when EVERY existing refund on this order
    // stores NET totals (totalsBasis='NET'). A NULL-basis row is legacy/unknown — its stored total may be
    // GROSS, and it can't be summed with new NET totals safely: a gross ceiling would let the grossed-up
    // new credit note over-refund (e.g. a legacy £60 gross + a new £60 net passes 60+60=120 on a £120
    // order, yet the new line grosses to £72 -> £132 of credit), and converting a legacy mixed-rate gross
    // refund to net is undecidable. So FAIL CLOSED: block a further automated refund and require manual
    // reconciliation rather than risk an over-refund or a premature FULL. Orders with no prior refunds, or
    // only NET ones, take the correct net ceiling below.
    const allExistingRefundsNet = existingRefunds.every((refund) => refund.totalsBasis === 'NET')
    if (!allExistingRefundsNet) {
      return {
        error:
          withLedgerCheck('This order has an earlier refund recorded on a legacy/unknown amount basis, which cannot be ' +
          'safely reconciled with a new refund automatically. Reconcile the order manually before creating ' +
          'another refund.'),
        quarantine: true as const,
      } as const
    }
    // An order whose total is a rounding penny below its own parts may be refunded up to the parts (netRoundingShortfall).
    const netShortfall = netRoundingShortfall(so)
    const limits = refundLimits({ ...so, fxRateToBase: fxRate, netShortfallForeign: netShortfall }, existingRefunds)
    // Store credit IMS cannot vouch for is not counted: a refusal says so, or the lower ceiling reads as a fault.
    const uncounted = uncountedStoreCreditReason(so, so.currency)
    const creditNotCounted = uncounted ? ` ${uncounted}` : ''
    // audit-M-o2c: cumulative refunded must not exceed the order total, with a
    // fixed rounding epsilon (not a 0.1% relative slack, which on a large order
    // is pounds of headroom) so N partial refunds can't creep over.
    if (limits.wouldExceed(totalBase)) {
      return { error: `Refund total would exceed order total${creditNotCounted ? `.${creditNotCounted}` : ''}`, quarantine: true as const } as const
    }
    // AN ORDER PAID PARTLY WITH STORE CREDIT: the ceiling above counts the credit, so it no longer stops a shop refund that pays back more MONEY than
    // was paid for the order. Such a one is parked for a person, who records it from the inbox once they have looked.
    if (input.externalRefundId != null && !input.chargeback && !input.paidByStoreCredit && !input.refundParity?.storeCreditRefund && countedStoreCredit(so).gt(0)) {
      const amount = input.shopRefundAmountForeign
      if (amount === undefined || !Number.isFinite(amount)) {
        return { error: withLedgerCheck('This WooCommerce refund states no amount, so IMS cannot check how much money was paid back on an order partly paid with store credit. Retry it under Sync > Exceptions, or use "Record manually" on its row.'), quarantine: true as const } as const
      }
      const givenBack = (await readRefundMoneyPaidBack(tx, input.orderId)).plus(Math.abs(amount))
      const seen = input.moneyAboveTotalSeenForeign
      if (amount !== 0 && givenBack.gt(toDecimal(so.totalForeign).plus('0.005')) && !(seen !== undefined && givenBack.lte(toDecimal(seen).plus('0.005')))) {
        const digits = currencyMinorUnits(so.currency)
        return { error: withLedgerCheck(`With this WooCommerce refund ${givenBack.toFixed(digits)} ${so.currency} in money would have been paid back on this order, where only ${toDecimal(so.totalForeign).toFixed(digits)} ${so.currency} was paid in money (the rest was store credit). Check in WooCommerce what was really paid back. If this refund is right, use "Record manually" on this row: that records it, having shown you these figures.`), quarantine: true as const, moneyBackAboveTotal: givenBack.toFixed(digits) } as const
      }
    }

    const existingRefundLines = await tx.salesOrderRefundLine.findMany({
      where: { refund: { orderId: input.orderId } },
      select: { productId: true, qty: true, salesOrderLineId: true, lineKind: true, totalForeign: true, accountingTaxType: true, chargedTaxForeign: true },
    })

    // A CALLER'S OWN CEILING ON REFUNDED UNITS (the WooCommerce amendment step), re-read here under the order row lock: a run that planned its refund before another committed one is refused.
    for (const cap of input.maxRefundedQtyByLines ?? []) {
      const ids = new Set(cap.lineIds)
      const already = existingRefundLines.filter((l) => l.salesOrderLineId && ids.has(l.salesOrderLineId)).reduce((sum, l) => sum + Math.max(0, refundBoundaryNumber(l.qty)), 0)
      const now = refundLines.filter((l) => l.lineId && ids.has(l.lineId)).reduce((sum, l) => sum + Math.max(0, l.qty), 0)
      if (now > 0 && already + now > cap.maxQty + 0.0001) {
        return { error: `Refund not created: the order's lines already have ${already} unit(s) refunded and this refund adds ${now}, which is more than the ${cap.maxQty} unit(s) WooCommerce shows removed.` } as const
      }
    }

    // THE CURRENCY THE CREDIT NOTE POSTS IN. The ceiling above sums BASE; a foreign-currency credit note posts the FOREIGN column. So a public refund's
    // cumulative foreign net, and that net grossed up at the rate each row posts under, are each held to what the order was paid in its own currency.
    if (input.deriveSaleLineNetsFromStoredBalance && publicGrossRateOf && publicPriorRateOf) {
      // What was paid for the order, as money and as counted store credit: the ceiling of its credit notes.
      const paid = orderRefundTotals({ total: so.totalForeign, tax: so.taxForeign, storeCredit: countedStoreCredit(so) })
      const paidForeign = paid.gross.toNumber()
      const netPaidForeign = paid.net.toNumber()
      const storedForeign = (line: RefundRequestLine) => line.totalForeign ?? Math.round(line.totalBase * fxRate * 10000) / 10000
      const priorNetForeign = existingRefundLines.reduce((sum, line) => sum + refundBoundaryNumber(line.totalForeign), 0)
      const newNetForeign = refundLines.reduce((sum, line) => sum + storedForeign(line), 0)
      if (exceedsNetPaidForeign({ ...so, netShortfallForeign: netShortfall }, priorNetForeign, newNetForeign)) {
        return { error: `Refund total would exceed what the order was paid in its own currency.${creditNotCounted}`, quarantine: true as const } as const
      }
      // Earlier refunds are valued line by line at the rate each was posted at. A line whose rate cannot be established is valued conservatively:
      // a positive credit at the HIGHER of the blended rate and the order's highest line rate, a reversal (negative) at no VAT at all.
      const blendedRate = netPaidForeign > 0 ? refundBoundaryNumber(so.taxForeign) / netPaidForeign : 0
      const maxLineRate = so.lines.reduce((m, l) => {
        const net = refundBoundaryNumber(l.totalForeign)
        return Math.max(m, net > 0 ? refundBoundaryNumber(l.taxForeign) / net : 0)
      }, Number(so.taxRatePercent ?? 0))
      let usedFallbackRate = false
      // The distinct parts refunded so far and now, with the rate each is grossed up at: what the rounding allowance below is made of.
      const partRates = new Map<string, number>()
      const grossUp = (row: { lineId: string | null; lineKind?: string | null }, net: number, rate: number) => {
        if (net !== 0) {
          const part = refundAllowancePart(row.lineId, row.lineKind, rate)
          partRates.set(part, Math.max(rate, partRates.get(part) ?? 0))
        }
        return net * (1 + rate)
      }
      const priorGrossForeign = existingRefundLines.reduce((sum, line) => {
        const net = refundBoundaryNumber(line.totalForeign)
        const posted = publicPriorRateOf!({ salesOrderLineId: line.salesOrderLineId ?? null, accountingTaxType: line.accountingTaxType ?? null })
        const part = { lineId: line.salesOrderLineId ?? null, lineKind: line.lineKind }
        if (posted != null) return sum + grossUp(part, net, posted)
        usedFallbackRate = true
        return sum + grossUp(part, net, net >= 0 ? Math.max(blendedRate, maxLineRate) : 0)
      }, 0)
      const newGrossForeign = refundLines.reduce((sum, line) => sum + grossUp(
        { lineId: line.lineId ?? null, lineKind: line.lineKind },
        storedForeign(line),
        publicGrossRateOf!(line.lineId ?? null, storedForeign(line), line.discountTaxIdentity?.accountingTaxType),
      ), 0)
      // The order's total adds up figures rounded part by part, so that rounding is not money the customer never paid. (1e-6: binary float.)
      const allowance = refundRoundingAllowance(partRates.values(), currencyMinorUnits(so.currency))
      // An order whose total is short of its own parts with VAT, by rounding, may be refunded up to them.
      if (priorGrossForeign + newGrossForeign > paidForeign + allowance + grossRoundingShortfall(so).toNumber() + 1e-6) {
        return { error: `The credit note, including VAT, would exceed what the order was paid in its own currency.${usedFallbackRate ? ' (An earlier refund\'s VAT rate could not be established, so it was counted at the highest rate on the order.)' : ''}${creditNotCounted}`, quarantine: true as const } as const
      }
    }

    // -----------------------------------------------------------------------
    // o3d-w00 (Codex r3 #2): PER-TARGET refundable balances, enforced HERE.
    //
    // The ceiling above is order-wide, so it cannot stop one line absorbing money that came off another:
    // the total reconciles while the credit posts to the wrong account under the wrong VAT identity. The
    // hand-recording path (exception inbox) computes the same balances before it calls in, but that read
    // happens outside this transaction — two concurrent recordings against one order each see the same
    // £10 line as fully refundable, each allocate £10, and both then serialise successfully because the
    // only locked check was the order total. Re-taking the decision inside the transaction that already
    // holds the order row lock is what actually serialises them: the second reader blocks on the first
    // and, under READ COMMITTED, sees the refund lines it committed.
    //
    // Opt-in (`enforcePerTargetBalances`) because it is the LINE-LINKED, operator-attributed path this
    // invariant belongs to. Storefront-mapped refunds carry their own per-line reconciliation upstream
    // and are not re-scoped here.
    // -----------------------------------------------------------------------
    if (input.enforcePerTargetBalances) {
      const overAllocated = findOverAllocatedRefundTarget({
        order: { shippingForeign: so.shippingForeign, lines: so.lines },
        priorRefundLines: existingRefundLines,
        allocations: refundLines.map((refundLine) => ({
          lineId: refundLine.lineId ?? null,
          lineKind: refundLine.lineKind ?? (refundLine.lineId ? 'sale' : null),
          // The stored NET foreign amount — the same basis the order's line totals and any prior refund
          // lines are held in. Derived from base only when the caller did not supply it.
          netForeign: refundLine.totalForeign ?? Math.round(refundLine.totalBase * fxRate * 10000) / 10000,
          taxForeign: refundLine.chargedTaxForeign ?? null,
        })),
        // A FEE line's cumulative refunded VAT is held to the VAT the fee bore, as its net is held to its net (a rate-182 refund skips the per-line VAT fence below, and its order-wide bound cannot see one fee's share). A fee is an order line with no product and no storefront item id (the importer's shape).
        taxCappedLineIds: new Set(so.lines.filter((line) => line.productId === null && line.externalLineItemId === null).map((line) => line.id)),
      })
      if (overAllocated) {
        // `quarantine`: a storefront refund that over-credits a fee (or any capped target) is parked for an operator, never retried blindly.
        return {
          error: overAllocatedRefundTargetMessage(overAllocated)
            + (input.externalRefundId != null ? ` The money has ALREADY been returned in the storefront (refund ${input.externalRefundId}) — do NOT issue another storefront refund. ${REFUND_PARK_MANUAL_RESOLUTION_HINT}` : ''),
          quarantine: true as const,
        } as const
      }
    }

    const refundedQtyByProduct = new Map<string, number>()
    for (const refundLine of existingRefundLines) {
      if (!refundLine.productId) continue
      refundedQtyByProduct.set(
        refundLine.productId,
        (refundedQtyByProduct.get(refundLine.productId) ?? 0) + Math.max(0, refundBoundaryNumber(refundLine.qty)),
      )
    }
    // Returned units a return case has paid back are taken too, though their rows carry no quantity (case-paid-units.ts).
    for (const paid of refundLines.some((line) => line.qty > 0) ? await readPaidUnits(tx, input.orderId) : []) {
      if (paid.productId) refundedQtyByProduct.set(paid.productId, (refundedQtyByProduct.get(paid.productId) ?? 0) + paid.units)
    }
    const originalQtyByProduct = new Map<string, number>()
    for (const salesLine of so.lines) {
      if (!salesLine.productId) continue
      originalQtyByProduct.set(
        salesLine.productId,
        (originalQtyByProduct.get(salesLine.productId) ?? 0) + refundBoundaryNumber(salesLine.qty),
      )
    }
    const soLineProductIds = new Set(
      so.lines.map((salesLine) => salesLine.productId).filter((productId): productId is string => productId != null),
    )
    for (const refundLine of refundLines) {
      if (!refundLine.productId || refundLine.qty <= 0) continue
      if (!input.externalRefundId && !soLineProductIds.has(refundLine.productId)) {
        return {
          error: `Product ${refundLine.productId} is a kit component, not a sales line product. ` +
            'Refund the kit product instead — component stock will be returned proportionally.',
        } as const
      }
      const originalQty = originalQtyByProduct.get(refundLine.productId) ?? 0
      const alreadyRefunded = refundedQtyByProduct.get(refundLine.productId) ?? 0
      const remainingRefundable = originalQty - alreadyRefunded
      if (refundLine.qty > remainingRefundable + 0.001) {
        return { error: `Refund qty ${refundLine.qty} for product ${refundLine.productId} exceeds remaining refundable qty ${remainingRefundable.toFixed(2)}`, quarantine: true as const } as const
      }
    }

    // ---------------------------------------------------------------------------------------------
    // o3d-w00 (Codex r7 #1/#2/#4/#5): THE POSTED-VAT FENCE, AT THE WRITER.
    //
    // Every refund line is stored NET and the credit note posts it under the tax identity snapshotted
    // three blocks below, with `lineAmountsIncludeTax: false` — so the ledger re-grosses it at whatever
    // rate THAT accounting tax code is worth. When that rate is not the rate the money was actually
    // charged at, the credit note's TOTAL silently disagrees with the refund it settles: zero-rated
    // postage on a 20%-default order credits 12.00 against a 10.00 refund that reconciled to the penny.
    //
    // r6 checked exactly one caller (the WooCommerce sync's itemised SHIPPING route) for exactly that.
    // Three things were wrong with checking it there:
    //
    //   #5  it guarded a CALLER, not the operation. A check outside the transaction that resolves the
    //       identity is a pre-flight by construction: it reads the tax table in one snapshot and the
    //       posting reads it in another.
    //   #4  the route enumeration it was sized against was derived from a call graph rather than from
    //       the exports, and came up one short — `createRefund` (app/actions/sales.ts) is an entry
    //       point in its own right, not merely the sync's callee.
    //   #1  it covered SHIPPING and left the itemised SALE route beside it discarding the same stated
    //       figure. A sale line whose TaxRate carries no accounting code falls back to the ORDER
    //       DEFAULT, which is the identical substitution one column over.
    //
    // So the check belongs HERE: one place, inside the transaction that holds the order row lock, on
    // the operation every entry point funnels through — createRefund, the chargeback poller, the
    // exception inbox's Record-manually, the refund dialog, and every WooCommerce route.
    //
    // #2 — WHY THE CHARGEBACK IS NOT EXEMPT. It was argued to be symmetric by construction: the invoice
    // posted shipping under the order default and the reversal unwinds it under the order default, so
    // whatever that code is worth, the two cancel. That holds only while the tax configuration is
    // unchanged between the two moments. An admin editing the rate of the TaxRate mapped to that code,
    // remapping the code, or deactivating/renaming the order's default rate breaks it — and this branch
    // has already established (Codex r4 #1) that tax rates are mutable and must never be read as a
    // historical fact. The invoice's rate is only recoverable from the ORDER's own money, which is what
    // this compares against, so a chargeback raised after such an edit is refused rather than posted at
    // the new rate. The payment poller holds paidAt and re-attempts, so restoring the mapping completes
    // it (raiseChargebackForReversedOrder returns the message verbatim).
    //
    // Placed LAST among the transaction's refusals — after the conflict guards, the refund ceiling, the
    // per-target caps and the quantity caps — so a refund that has nothing left to refund is still told
    // so, rather than being quarantined for a tax question about money it was never going to credit.
    //
    // Gated on the CREDIT NOTE actually being posted (Codex r8 #6). r7 gated on an accounting plugin
    // being enabled, which is not the same question: `queueRefundAccountingActions` posts nothing when
    // the connector's sync is switched off, or when its CREDIT_NOTE type is set to `off`. A store that
    // has deliberately disabled credit-note posting has no ledger to re-gross anything, so refusing its
    // refunds — or quarantining them for a tax mapping it has no reason to keep — is a refusal with
    // nothing for anyone to fix. The caller resolves the posting decision (isAccountingSyncTypeEnabled)
    // and passes it; the RETRY path re-asks the same question at retry time, so enabling posting later
    // does not slip a stale, unfenced credit note through.
    // ---------------------------------------------------------------------------------------------
    // THE COUPON DISCOUNT SHAPE (lib/domain/accounting/coupon-discount-shape.ts): a credit note takes the shape of the order's invoice, read from the order's own invoice rows and its hold (never from "the posted record",
    // which reads null while an update is in flight or nothing has posted). The credit note is built in that shape at hand-off, and the poster checks it again before it sends. Only an order whose invoice rows disagree, or
    // state no usable discount account, is refused here (parked for the operator, not retried in a loop): nothing could say which shape the refund must take.
    if (input.creditNotePostingEnabled) {
      const couponShape = await resolveOrderCouponShape(tx, so.id)
      if (couponShape.shape === 'unresolved') {
        return {
          error: couponShapeUnresolvedRefusal('The refund', couponShape.reason)
            + (input.externalRefundId != null ? ` The money has ALREADY been returned in the storefront (refund ${input.externalRefundId}) — do NOT issue another storefront refund. ${REFUND_PARK_MANUAL_RESOLUTION_HINT}` : ''),
          quarantine: true as const,
        }
      }
    }
    if (input.creditNotePostingEnabled) {
      const postingRates = postedAwareRateIndex(
        await tx.taxRate.findMany({
          // Priced from SALES-usable rates only: a PURCHASE-only rate sharing an accountingTaxType with
          // an output code would otherwise read as an ambiguous mapping (mirrors the inbox's context).
          where: { usedFor: { not: 'PURCHASE' } },
          select: { accountingTaxType: true, rate: true },
        }),
        postedInvoiceCodes,
      )
      // The order's shipping leg, from its own money. IMS stores no shipping-VAT column, so the VAT half
      // is the money on the order that is on none of its lines — see chargedShippingSnapshot.
      const chargedShipping = chargedShippingSnapshot(so)
      const { orderTaxIsSumOfComponents } = chargedShipping
      const salesLineMoneyById = new Map(so.lines.map((salesLine) => [salesLine.id, salesLine]))
      // An UNLINKED sale amount (a monetary-only storefront refund, an itemised line that matched no
      // IMS line) posts under the order's SINGLE SAFE identity — which exists only because every line
      // resolves to it, and which the block above has already refused to proceed without. The money
      // that identity describes is therefore the order's GOODS AS A WHOLE, so that aggregate is the
      // honest record of what such an amount was charged at. Using the refund's own small amount
      // instead would refuse ordinary sub-£3 zero-rated refunds for carrying too little information to
      // pin a rate down, with nothing for anyone to fix.
      const orderGoodsAggregate = {
        currency: so.currency,
        netForeign: so.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.totalForeign)), toDecimal(0)),
        taxForeign: so.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.taxForeign)), toDecimal(0)),
        // Codex r10 #4: n line nets and n line VATs, each quantised on its own, so this pair carries n
        // roundings and is allowed n of them — not the one a line-linked pair carries.
        sourceCount: so.lines.length,
      }
      // o3d-w00 (Codex r10 #3): resolved from THIS transaction, by the same rule the credit-note
      // payload builder resolves it with (resolveBaseCurrencyCode) — it is what decides whether the
      // credit note posts each line's base column or its foreign one, and therefore what "the net this
      // refund posts" even means. See creditNotePostedNet.
      const baseCurrency = await resolveBaseCurrencyCode(tx)
      const refuse = (reason: string) => ({
        error:
          `No credit note has been raised: ${reason}` +
          (input.externalRefundId != null
            ? ` The money has ALREADY been returned in the storefront (refund ${input.externalRefundId}) — ` +
              'do NOT issue another storefront refund. ' + REFUND_PARK_MANUAL_RESOLUTION_HINT
            : ''),
        // Deliberate and non-transient: a retry re-runs the identical decision against the identical
        // order, so the WooCommerce sync parks it QUARANTINED for an operator rather than FAILED.
        quarantine: true as const,
      } as const)
      // The line's FOREIGN column as it will be stored — the same expression the writer below uses.
      const storedForeignOf = (refundLine: RefundRequestLine) => (refundLine.totalForeign != null
        ? Math.round(refundLine.totalForeign * 10000) / 10000
        : Math.round(refundLine.totalBase * fxRate * 10000) / 10000)
      // o3d-w00 (Codex r10 #3): what the credit note is actually POSTED for, which is the base column on
      // a base-currency order and the foreign one otherwise. Reading the foreign column unconditionally
      // weighed a base-only row as nothing — its per-leg check passed on a zero net and the aggregate
      // dropped it — while the ledger credited its base money in full.
      const netForeignOf = (refundLine: RefundRequestLine) => refundBoundaryNumber(creditNotePostedNet({
        totalForeign: storedForeignOf(refundLine),
        totalBase: Math.round(refundLine.totalBase * 10000) / 10000,
        orderCurrency: so.currency,
        baseCurrency,
      }))
      // o3d-w00 (Codex r9 #3): "credits nothing" is a fact about the LINE, not about one currency's
      // column on it. A refund line carries BOTH a foreign and a base amount and they are written
      // independently: totalForeign is `Decimal @default(0)` and legacy rows (and any caller that
      // states only base money) carry a real totalBase against a zero totalForeign, while the
      // hand-recording path can state a foreign figure on a line whose base amount is zero. Testing
      // one column skips a line that is crediting real money in the other — the credit note is raised
      // for it, and its tax code was never priced.
      //
      // Codex r10 #3: measured on the two RAW columns, exactly as r9 wrote it — not on the posted net.
      // The posted net is one column or the other, so testing it would re-open r9 #3 from the other
      // side; a line is left unpriced only when there is no money in either place.
      const creditsNothing = (refundLine: RefundRequestLine) =>
        !(Math.abs(storedForeignOf(refundLine)) > 0) &&
        !(Math.abs(Math.round(refundLine.totalBase * 10000) / 10000) > 0)
      // o3d-w00 (Codex r8 #1): every leg the fence priced, kept so the refund can be checked AS A WHOLE
      // once each part has been checked on its own — see postedCreditNoteAggregateCheck.
      const legs: PostedCreditNoteLeg[] = []

      // IOSS credit notes, rate 182 (internal callers only, behind the Sales Invoices switch, scheme-stamped order): the EAS compliance plugin RE-PRICES a refund's tax under its own rate, so each line's stated VAT is not the VAT of the order line's ORIGINAL rate and the per-line posted-VAT
      // fence below would refuse exactly the refunds this exists for. For that refund ONLY the fence is replaced by (a) the source-stated tax, summed over the lines, which must equal the tax the refund states in all (within the per-refund tolerance), and (b) the aggregate order bound (`eas182RefundFigures`): the VAT
      // credited across the order's refunds may not exceed the order's collected VAT by more than one fixed allowance. Every other refund keeps the per-line fence unchanged.
      const rate182 = input.euVatSchemeSnapshot === true && input.eas182StatedTaxForeign != null && Number.isFinite(input.eas182StatedTaxForeign) && input.statedGrossForeign != null && Number.isFinite(input.statedGrossForeign)
      if (rate182) {
        // The net is that of EVERY line that will be persisted and that the credit note will be built from, a server-generated (negative) order-discount line included if there is one: the treatment sums every persisted line, so this must too or the writer would accept what the credit note then refuses.
        // (Only a public caller's refund gets the server-derived discount line, and the rate-182 classification is internal-only, so today none is present; the sum is over refundLines either way.)
        const taxedLines = refundLines.filter((refundLine) => refundLine.lineKind !== 'discount')
        const hasDiscountLine = taxedLines.length !== refundLines.length
        let net182 = toDecimal(0)
        for (const refundLine of refundLines) net182 = net182.add(toDecimal(netForeignOf(refundLine)))
        let statedLineTax = toDecimal(0)
        let everyLineStates = true
        for (const refundLine of taxedLines) {
          if (refundLine.chargedTaxForeign == null) everyLineStates = false
          else statedLineTax = statedLineTax.add(toDecimal(refundLine.chargedTaxForeign))
        }
        const minor182 = toDecimal(1).div(toDecimal(10).pow(currencyMinorUnits(so.currency)))
        if (everyLineStates && !hasDiscountLine && statedLineTax.sub(toDecimal(input.eas182StatedTaxForeign!)).abs().gt(minor182.mul(taxedLines.length + 1))) {
          return refuse(`the VAT its lines state (${statedLineTax.toString()} ${so.currency}) does not match the VAT the refund states in all (${toDecimal(input.eas182StatedTaxForeign!).toString()} ${so.currency}).`)
        }
        const priorTax = await priorRefundedTax(tx, input.orderId, null, toDecimal(so.taxForeign))
        const bound = eas182RefundFigures({
          net: net182, statedGross: toDecimal(input.statedGrossForeign!), statedTax: toDecimal(input.eas182StatedTaxForeign!), orderTax: toDecimal(so.taxForeign), priorRefundedTax: priorTax, currency: so.currency,
          toleranceMinorUnits: taxedLines.length + 1, orderAllowanceMinorUnits: so.lines.length + 1,
        })
        if (!bound.ok) return refuse(`${bound.reason}.`)
      }
      const fenceLines = rate182 ? [] : refundLines

      for (const refundLine of fenceLines) {
        const lineKind: 'sale' | 'shipping' | 'discount' =
          refundLine.lineKind === 'shipping' ? 'shipping' : refundLine.lineKind === 'discount' ? 'discount' : 'sale'
        // A mirrored order-level discount has no VAT figure of its OWN anywhere in IMS — its VAT is
        // netted into the same order total the shipping residue is read out of — so it cannot be
        // checked one leg at a time. On a chargeback it is checked together with shipping below
        // (Codex r8 #5), which is the one shape where IMS holds the pair's combined VAT.
        if (lineKind === 'discount') {
          // o3d-hqvrp.323: the server-derived order-discount reversal of a PUBLIC refund (priced as 'shipping': both post under the order default's code; never caller-supplied, and not the chargeback pair, which is checked together with shipping below): its posting rate must be the rate the order's discount was charged at.
          if (input.deriveSaleLineNetsFromStoredBalance && !input.chargeback && !creditsNothing(refundLine)) {
            const discountLabel = 'The order discount reversal'
            // An apportioned order's reversal posts under its own rate's code; that code must still price at the rate the discount share was charged at, which the stored split records.
            if (refundLine.discountTaxIdentity) {
              const code = refundLine.discountTaxIdentity.accountingTaxType
              const priced = code ? priceSnapshottedTaxIdentity({ accountingTaxType: code, rateByTaxType: postingRates, label: discountLabel }) : null
              if (priced && !priced.ok) return refuse(priced.reason)
              // A reverse-charged share posts under the swap code, which prices at no VAT, as its share was charged.
              const chargedRate = refundLine.discountTaxIdentity.reverseCharge ? 0 : refundLine.discountTaxIdentity.rate
              if (priced?.ok) {
                const rateRefusal = orderDiscountReversalRateRefusal({ postedRate: priced.rate, chargedRate: chargedRate > 0 ? chargedRate : null, label: discountLabel })
                if (rateRefusal) return refuse(rateRefusal)
              }
              continue
            }
            const pricedDiscount = priceRefundTaxIdentity({ kind: 'shipping', orderDefaultTaxType: headerDiscountTaxType, reverseChargeSalesTaxType, rateByTaxType: postingRates, label: discountLabel })
            // A default code that cannot be priced is not refused here: the leg is left to the cumulative ceiling and the post-time refusal, as before.
            if (pricedDiscount.ok) {
              const rateRefusal = orderDiscountReversalRateRefusal({ postedRate: pricedDiscount.vatRate, chargedRate: so.taxRatePercent, label: discountLabel })
              if (rateRefusal) return refuse(rateRefusal)
            }
          }
          continue
        }
        const linkedLine = refundLine.lineId ? salesLineMoneyById.get(refundLine.lineId) : undefined
        // The net THIS money came off, in the order's currency — the same figure the refund line is
        // stored at, so a stated VAT is priced against the amount it was stated for.
        const refundNetForeign = netForeignOf(refundLine)
        // o3d-w00 (Codex r8 #2): a line that credits NOTHING — an itemised park's returned units on a
        // fully-discounted line, which the hand-recording path now carries through so the stock comes
        // back — posts a zero-value credit-note line. Zero cannot be re-grossed into a wrong total, and
        // pricing its identity would refuse a refund over a tax code nobody is posting money under.
        //
        // Codex r9 #3: BOTH columns have to be nothing. A line with a zero base amount and a foreign
        // one (or the reverse) is credited, so its identity is priced like any other; only the
        // aggregate leg below is skipped, because a zero posted net contributes no drift to weigh.
        if (creditsNothing(refundLine)) continue
        // What the SOURCE says this money bore, when it says anything (Codex r7 #1). A WooCommerce
        // refund states it per refunded line; restating it needs no tax-code mapping at all, and it is
        // the only record of what an itemised line that matched no IMS order line was charged.
        const stated = refundLine.chargedTaxForeign
        const label = lineKind === 'shipping'
          ? 'The refunded shipping'
          : (refundLine.description || linkedLine?.description || 'The refunded line')

        const priced = priceRefundTaxIdentity({
          kind: lineKind,
          // Resolved from the SAME map resolveRefundLineTaxIdentity resolves from, so the identity
          // checked here and the identity snapshotted below cannot differ by construction.
          lineTaxRate: refundLine.lineId ? salesLineTaxById.get(refundLine.lineId) ?? null : null,
          postedTaxType: refundLine.lineId ? postedCodeByLineId.get(refundLine.lineId) ?? null : null,
          orderDefaultTaxType: lineKind === 'shipping' ? shippingTaxType : orderDefaultTaxType,
          orderUniform: {
            singleSafeTaxType: orderSingleSafeTaxType,
            uniformlyReverseCharged: orderUniformlyReverseCharged,
          },
          reverseChargeSalesTaxType,
          rateByTaxType: postingRates,
          label,
          giftCardAdvice: cardAdvice,
        })
        // An identity that cannot be established or priced is refused whatever the money says: an
        // unmapped accounting tax code is not a 0% one, it is a code IMS cannot say the value of.
        if (!priced.ok) return refuse(priced.reason)

        // What the ORDER (or the storefront) says THIS money bore, against the net it came off.
        // `sourceCount` travels with the pair (Codex r10 #4): it is a property of where the figures
        // came from, so it is set here and never re-guessed at either check below.
        const chargedMoney: { netForeign: DecimalInput; taxForeign: DecimalInput; sourceCount: number } | null =
          stated != null
            ? { netForeign: refundNetForeign, taxForeign: stated, sourceCount: 1 }
            : lineKind === 'sale'
              ? (linkedLine
                  ? { netForeign: linkedLine.totalForeign, taxForeign: linkedLine.taxForeign, sourceCount: 1 }
                  : orderGoodsAggregate)
              : (() => {
                  const shippingMoney = chargedShippingMoney(chargedShipping)
                  // Not derivable (an order-level discount netted off the same total, a negative
                  // remainder): IMS has no record of what shipping bore, so there is nothing to check
                  // the posting against. Left unchecked rather than refused — refusing here would name
                  // no remedy anyone could carry out.
                  return shippingMoney.ok
                    ? {
                        netForeign: shippingMoney.netForeign,
                        taxForeign: shippingMoney.taxForeign,
                        sourceCount: shippingMoney.sourceCount,
                      }
                    : null
                })()
        const total = postedCreditNoteTotalCheck({
          currency: so.currency,
          netForeign: chargedMoney?.netForeign,
          taxForeign: chargedMoney?.taxForeign,
          postedRate: priced.vatRate,
          kind: lineKind,
          label,
          // The Woo sync stated zero VAT on a line whose OWN rate is positive (a typed price): say so, rather than send the operator to map a tax code.
          taxStatedBySource: stated != null && lineKind === 'sale' && toDecimal(refundLine.lineId ? salesLineTaxById.get(refundLine.lineId)?.rate ?? 0 : 0).gt(0),
          chargedSourceCount: chargedMoney?.sourceCount ?? 1,
        })
        if (!total.ok) return refuse(total.reason)
        if (chargedMoney != null) {
          legs.push({
            label,
            postedNetForeign: refundNetForeign,
            chargedNetForeign: chargedMoney.netForeign,
            chargedTaxForeign: chargedMoney.taxForeign,
            postedRate: priced.vatRate,
            chargedSourceCount: chargedMoney.sourceCount,
          })
        }
      }

      // -------------------------------------------------------------------------------------------
      // o3d-w00 (Codex r8 #5): A CHARGEBACK'S SHIPPING AND DISCOUNT LEGS ARE ONE FIGURE, AND IMS HAS IT.
      //
      // r7 skipped the discount leg (no VAT figure of its own) and, on an order carrying one, skipped
      // the shipping leg too (its residue is `shipping VAT − discount VAT`, and neither can be read out
      // of the mixture). On an AUTOMATIC full chargeback those are not two unknowns: the reversal emits
      // BOTH legs — the whole remaining shipping charge, and the mirrored negative discount line — and
      // both post under the order's default identity. Their combined net is exactly the amount that
      // residue is the VAT of, so the pair can be checked as one leg even though neither can alone.
      //
      // Scoped to `chargeback`, which is the only shape that guarantees it: raiseChargebackForReversedOrder
      // refuses any order with a prior refund, so the shipping and discount legs here are the WHOLE of
      // both and the residue is the WHOLE of their VAT. Scoped to a writer that nets the discount's VAT
      // off the order total (createSalesOrder): where the total is the plain sum of its components the
      // residue is shipping's VAT alone, the shipping leg is already checked on its own above, and the
      // discount leg's VAT was never in the order's total to be checked against.
      // -------------------------------------------------------------------------------------------
      const discountLegs = fenceLines.filter((refundLine) => refundLine.lineKind === 'discount')
      if (input.chargeback && discountLegs.length > 0 && !orderTaxIsSumOfComponents) {
        const combinedNet = refundLines
          .filter((refundLine) => refundLine.lineKind === 'discount' || refundLine.lineKind === 'shipping')
          .reduce((sum, refundLine) => sum.add(toDecimal(netForeignOf(refundLine))), toDecimal(0))
        const lineTaxTotal = so.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.taxForeign)), toDecimal(0))
        // The money the order records over and above its lines — here, shipping's VAT less the order
        // discount's, which is precisely the VAT of the combined net above.
        const combinedTax = toDecimal(so.taxForeign).sub(lineTaxTotal)
        const label = 'The reversed shipping and order discount together'
        const pricedDefault = priceRefundTaxIdentity({
          kind: 'shipping',
          orderDefaultTaxType: shippingTaxType,
          reverseChargeSalesTaxType,
          rateByTaxType: postingRates,
          label,
        })
        if (!pricedDefault.ok) return refuse(pricedDefault.reason)
        const combined = postedCreditNoteTotalCheck({
          currency: so.currency,
          netForeign: combinedNet,
          taxForeign: combinedTax,
          postedRate: pricedDefault.vatRate,
          kind: 'shipping',
          label,
          // The discount leg is negative by construction, so the pair's net can be either sign.
          allowNonPositiveNet: true,
          // Codex r10 #4: TWO. The line terms cancel exactly (see chargedShippingMoney), so what is
          // left is shipping's own recorded VAT less the order discount's — two figures, each
          // quantised once by the writer that produced it.
          chargedSourceCount: 2,
        })
        if (!combined.ok) return refuse(combined.reason)
      }

      // o3d-w00 (Codex r8 #1): and now the refund AS A WHOLE. Each leg above passed a one-minor-unit
      // tolerance that a small enough rate error fits inside every time; a hundred of them add up to
      // real money the credit note would be out by, and nothing was looking at the sum.
      const aggregate = postedCreditNoteAggregateCheck({ currency: so.currency, legs })
      if (!aggregate.ok) return refuse(aggregate.reason)
    }

    // The header carries what its LINES carry, in each column: the credit note posts every line's persisted foreign amount, so converting the base
    // sum back at the rate would drift by the per-line base rounding (100 lines of 0.01 at rate 3 give 0.99 against lines totalling 1.00).
    const round4Sum = (n: number) => Math.round(n * 10000) / 10000
    const totalForeign = round4Sum(refundLines.reduce(
      (sum, line) => sum + (line.totalForeign != null ? round4Sum(line.totalForeign) : round4Sum(line.totalBase * fxRate)),
      0,
    ))
    const headerTotalBase = round4Sum(refundLines.reduce((sum, line) => sum + round4Sum(line.totalBase), 0))
    // The credit note pattern (Settings → Company → Numbering) decides the number; the prefix passed in is only what the default pattern starts with. The value minted here is stored on the refund and is the one the accounting payload carries.
    // o3d-k26m.17: a store-credit refund's credit note is numbered in its own series, SC-<storefront refund id>, as the o3d-store-credit-refund plugin numbers
    // Xeroom's, so it is never mistaken for a cash refund awaiting a bank payment. Nothing is minted for it, so the credit note sequence is not advanced.
    const parity = input.externalRefundId != null ? input.refundParity : undefined
    // A refund that waits has no number yet, so a request that is withdrawn leaves no gap.
    const creditNoteNumber = waits
      ? null
      : parity?.storeCreditRefund === true
      ? storeCreditCreditNoteNumber(input.externalRefundId!)
      : await mintRequiredDocumentNumber(tx, 'credit_note', {
        fallbackPrefix: input.creditNotePrefix,
      })

    // o3d-n8p: the WRITER stamps what the stored totals mean and where the refund came from — derived from
    // the call context here, not taken from a caller option. Every refund created on this path stores NET
    // totals. source lets the audit/classification be a lookup instead of a reconstruction.
    const refundSource = input.chargeback
      ? 'CHARGEBACK_POLLER'
      : input.externalRefundId != null
        ? 'WOO_SYNC'
        : 'MANUAL_UI'
    // Whether the accounting staging (and so the reversal journals) follows this transaction. ONE evaluation, used
    // both to arm the refund's accounting obligation and to decide whether its return document waits to be valued.
    // ACC-H12: an order that is not deferred still owes a COGS reversal for stock that comes back from a shipment the
    // batch costed on shipment, so staging follows for it too (the staging itself reverses only that cost).
    // On an order whose full refund cleared the mark, every journaled shipment's cost was posted, by either pass.
    const costedShipmentCount = so.revenueDeferredDate ? 0 : await tx.shipment.count({ where: { orderId: input.orderId, ...costPostedShipmentWhere(so) } })
    // An in-transit return of a dispatched unit the batch has still to journal is reversed by staging too, deferred or not.
    const awaitingCostedReturn = !so.revenueDeferredDate && returnInTransit && groupBWillCostDispatched(so)
      && (await tx.shipment.count({ where: { orderId: input.orderId, status: 'SHIPPED', shipmentJournalDate: null } })) > 0
    const costedShipmentsOnlyStaging = costedShipmentCount > 0 || awaitingCostedReturn
    const accountingStagingFollows = Boolean((so.revenueDeferredDate || costedShipmentsOnlyStaging) && input.accountingSettings)
    // Under the order lock this transaction holds: the stamp it reads cannot change before the lines are written. Not read at all unless the caller says the switch is on.
    // THE SCHEME DECISION, RECORDED EXPLICITLY: whenever the refund is created under the scheme path (the switch is on and the order is scheme-stamped, or it is unstamped and classified a scheme order on immutable evidence), regardless of whether any pricing field below could be filled, so a later switch-off
    // cannot make the refund look ordinary. Never written with the switch off (`euVatSchemeSnapshot` unset) or for an order outside the scheme.
    const { snapshot: schemeSnapshot, treated: schemeTreated } = await resolveRefundScheme(tx, input.orderId, input.euVatSchemeSnapshot === true)
    // SCHEME REFUNDS FREEZE THEIR PRICING HERE, under the order lock: each line's VAT rate (the rate of the code it is priced under) and the gross the refund comes to. The credit note is built from these only, never from a TaxRate read later,
    // so an accounting retry after a rate changed posts what this refund was. The gross is the source's own figure when it states one, else the lines' unrounded totals with their tax, rounded once.
    let frozenRates: Array<string | null> | null = null
    let frozenGross: number | null = null
    if (schemeSnapshot?.scheme === true) {
      const index = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), postedInvoiceCodes)
      let gross = toDecimal(0)
      let complete = true
      frozenRates = refundLines.map((refundLine) => {
        const kind: 'sale' | 'shipping' | 'discount' = refundLine.lineKind === 'shipping' ? 'shipping' : refundLine.lineKind === 'discount' ? 'discount' : 'sale'
        const code = resolveRefundLineTaxIdentity(refundLine.lineId, kind, refundLine.discountTaxIdentity).accountingTaxType
        const priced = code ? priceSnapshottedTaxIdentity({ accountingTaxType: code, rateByTaxType: index, label: 'refund line' }) : null
        const lineTotal = toDecimal(refundLine.totalForeign != null ? Math.round(refundLine.totalForeign * 10000) / 10000 : Math.round(refundLine.totalBase * fxRate * 10000) / 10000)
        if (priced === null || !priced.ok) { complete = false; return null }
        gross = gross.plus(lineTotal.times(toDecimal(1).plus(priced.rate)))
        return priced.rate.toString()
      })
      if (input.statedGrossForeign != null && Number.isFinite(input.statedGrossForeign)) frozenGross = input.statedGrossForeign
      else if (complete) frozenGross = gross.toDecimalPlaces(currencyMinorUnits(so.currency), 4).toNumber()
    }
    // THE SCHEME REFUND THAT TAKES THE LAST OF THE ORDER is frozen at what is left of the order's total, so the credit notes add up to the
    // invoice (refund-scheme-closing.ts). Decided once, here, under the order lock; never where the source stated its own figure.
    let schemeClosing: { grossForeign: number; adjustmentForeign: number } | null = null
    // Not a return case's refund: its case page works the figure out and shows it before the request, by its own lines on a scheme order.
    if (frozenRates !== null && frozenGross !== null && input.statedGrossForeign == null && !input.returnCaseRequest) {
      const priors = await tx.salesOrderRefund.findMany({
        where: { orderId: input.orderId, deletedAt: null },
        select: { totalForeign: true, totalsBasis: true, statedGrossForeign: true, lines: { select: { salesOrderLineId: true, totalForeign: true } } },
      })
      schemeClosing = schemeClosingGross({
        order: so,
        priors: priors.map((prior) => ({ totalForeign: prior.totalForeign, totalsBasis: prior.totalsBasis, statedGrossForeign: prior.statedGrossForeign, parts: prior.lines.length, lines: prior.lines })),
        noVatLines: so.lines.filter((line) => toDecimal(line.taxForeign ?? 0).isZero() && (line.giftCard === true || postedCodeByLineId.get(line.id) === 'NONE')),
        own: {
          gross: frozenGross,
          manualRefund: !input.chargeback && input.externalRefundId == null,
          lines: refundLines.map((refundLine, index) => ({
            lineId: refundLine.lineId,
            qty: refundLine.qty,
            totalForeign: refundLine.totalForeign ?? Math.round(refundLine.totalBase * fxRate * 10000) / 10000,
            rate: frozenRates[index]!,
          })),
        },
      })
      if (schemeClosing) frozenGross = schemeClosing.grossForeign
    }
    // o3d-hqvrp.321: EVERY refund records the rate of each line's tax code as of now (the scheme freeze above is the same figure where it ran), so the credit-note history never re-prices a posted line from a tax table edited since.
    // The rate each line's tax code carries now. A line whose code cannot be priced stores none (the history then says estimated); the table read itself is allowed to fail normally, as every other read in this transaction.
    let postedLineRates: Array<string | null>
    if (frozenRates !== null) postedLineRates = frozenRates
    else {
      const postedIndex = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), postedInvoiceCodes)
      postedLineRates = refundLines.map((refundLine) => {
        const kind: 'sale' | 'shipping' | 'discount' = refundLine.lineKind === 'shipping' ? 'shipping' : refundLine.lineKind === 'discount' ? 'discount' : 'sale'
        const code = resolveRefundLineTaxIdentity(refundLine.lineId, kind, refundLine.discountTaxIdentity).accountingTaxType
        const priced = code ? priceSnapshottedTaxIdentity({ accountingTaxType: code, rateByTaxType: postedIndex, label: 'refund line' }) : null
        return priced !== null && priced.ok ? priced.rate.toString() : null
      })
    }
    // WHAT THE LAST REFUND OF THE ORDER COMES TO WITH VAT (closingGross): read here, under the order lock, before this refund's own row. Operator
    // refunds only: a shop refund or a chargeback states its own money, a scheme refund its own gross. Derived, stored on no column, and the credit note is unchanged.
    let closing: { grossForeign: number; adjustmentForeign: number } | null = schemeClosing
    // Nor with an exchange: its difference is worked out from the credit note's own figure.
    if (input.deriveSaleLineNetsFromStoredBalance && !input.returnCaseRequest && !input.exchange && !schemeTreated) {
      const facts = await readRefundClosingFacts(tx, input.orderId, so)
      const minorUnits = currencyMinorUnits(so.currency)
      const own = refundLineRates(refundLines.map((refundLine, index) => ({
        totalForeign: refundLine.totalForeign ?? Math.round(refundLine.totalBase * fxRate * 10000) / 10000,
        reverseCharge: resolveRefundLineTaxIdentity(refundLine.lineId, refundLine.lineKind ?? 'sale', refundLine.discountTaxIdentity).reverseCharge,
        postedTaxRate: postedLineRates[index] ?? null,
      })))
      if (facts && own) {
        const figure = closingGross({ ...facts, thisNet: totalForeign, thisGross: ownRoundingGross(own, minorUnits), thisParts: refundLines.length, minorUnits })
        if (figure.applies) closing = { grossForeign: figure.gross, adjustmentForeign: figure.adjustment }
      }
    }
    // The order's marks as they are before this refund's staging: a full refund clears them, and a smaller payment has to put them back.
    const stampsBefore = waits
      ? await tx.salesOrder.findUniqueOrThrow({ where: { id: input.orderId }, select: REFUND_ORDER_STAMP_SELECT })
      : null
    const createdRefund = await tx.salesOrderRefund.create({
      data: {
        orderId: input.orderId,
        creditNoteNumber,
        externalRefundId: input.externalRefundId ?? null,
        ...(input.externalRefundId != null && input.shopRefundedAt ? { shopRefundedAt: input.shopRefundedAt } : {}),
        refundedViaGateway: input.externalRefundId != null && typeof input.refundedViaGateway === 'boolean' ? input.refundedViaGateway : null,
        // o3d-k26m.17: written only from a storefront refund the parity switch examined; every other refund keeps the defaults.
        ...(parity?.storeCreditRefund === true || input.paidByStoreCredit ? { storeCreditRefund: true } : {}),
        ...(parity?.easFeeGapForeign != null && Number.isFinite(parity.easFeeGapForeign) && parity.easFeeGapForeign > 0 ? { easFeeGapForeign: parity.easFeeGapForeign } : {}),
        ...(parity?.storefrontAmountForeign != null && Number.isFinite(parity.storefrontAmountForeign) && parity.easFeeGapForeign != null && parity.easFeeGapForeign > 0 ? { storefrontAmountForeign: parity.storefrontAmountForeign } : {}),
        // A storefront refund that returns quantity owes the storefront a stock correction (it raised its own stock first).
        // Written here, in the refund's own transaction: the obligation exists exactly when the refund does. Cleared (queued)
        // by lib/connectors/woocommerce/sync/refund-stock-correction.ts once the stock job is durably recorded.
        stockCorrectionRequired: storefrontRefund && refundLines.some((line) => line.qty > 0 && Boolean(line.productId)),
        // What the credit note has to total (typedRefundGross); never given beside a fee gap.
        ...(Number.isFinite(input.typedGrossForeign) ? { storefrontAmountForeign: input.typedGrossForeign } : {}),
        reason: input.reason || null,
        // Written at INSERT: a refund that waits never exists without its state.
        ...(stampsBefore ? { paymentState: REFUND_PAYMENT_WAITING, heldEntries: refundHeldEntries({ unearned: [], stampsBefore }) } : {}),
        returnReasonId: input.returnReasonId ?? null,
        totalForeign,
        totalBase: headerTotalBase,
        totalsBasis: 'NET',
        source: refundSource,
        wcAmendment: input.wcAmendment === true,
        returnWarehouseId: restockWarehouseId || null,
        returnInTransit,
        // Stamped under the order lock, on the same clock as a returns-inbox restock's movement (see findRestockedInboxesToAdopt).
        createdAt: new Date(),
        // scjz.70: persist so a later accounting retry that RE-STAGES (vs replays
        // the stored syncs) reproduces the revenue-only treatment.
        chargeback: input.chargeback ?? false,
        // o3d-mrwu: born OWING its accounting, cleared only once staging has actually
        // succeeded. This transaction commits before stageRefundAccountingReversals runs,
        // so defaulting the flag to false meant a crash in that window left a committed
        // refund/chargeback row with no queued reversal AND nothing marking it unfinished.
        // The concurrency guard then reads that row as a completed reversal and refuses the
        // other source, and the poller reads the false flag as completion and advances —
        // both acknowledged, no reversal recoverable anywhere.
        //
        // Same shape as the defects the o3d-bjc.9 rounds converged on: absent data treated
        // as a positive fact on an irreversible path. Fail closed instead: a crash leaves
        // accountingRetryRequired true, which the replay path at `existingChargeback` and
        // the unresolved-accounting guard both already know how to act on.
        accountingRetryRequired: accountingStagingFollows,
        // o3d-2sm1 (Codex r1): the OTHER half of the witness. This transaction sees the row come
        // into existence, so it can attest that as of now nothing has been staged for it — and,
        // more importantly, that this row was born under code that keeps the column at all. That
        // is what makes a NULL here mean "no writer ever spoke for this row" rather than "nothing
        // was staged", and it is only true because it is written at INSERT and never backfilled.
        // A binary that does not write it leaves NULL, and NULL is undecidable — never exonerated
        // by a default and never minted for it by the database.
        reversalStagingState: REVERSAL_STAGING_NOT_STAGED,
        ...(schemeSnapshot?.scheme === true && frozenGross !== null ? { statedGrossForeign: frozenGross } : {}),
        ...(schemeTreated ? { schemeTreatedAt: new Date() } : {}),
        ...(schemeSnapshot?.scheme === true && input.eas182StatedTaxForeign != null && Number.isFinite(input.eas182StatedTaxForeign) ? { eas182StatedTaxForeign: input.eas182StatedTaxForeign } : {}),
      },
      select: { id: true },
    })
    // Store credit: the money is back with the customer in this very transaction, so nothing waits.
    if (input.paidByStoreCredit) await markRefundSettledTx(tx, { refundId: createdRefund.id, how: 'STORE_CREDIT', at: new Date() })
    // o3d-hqvrp.395: the removal record is linked to the credit note in the SAME transaction (compare-and-set on the claim read above), so a second caller can never create another.
    if (input.paymentRemovalRecordId) {
      const linked = await tx.paymentRemovalReconciliation.updateMany({
        where: { id: input.paymentRemovalRecordId, refundId: null },
        data: { refundId: createdRefund.id, ledgerAction: 'CREDIT_NOTE' },
      })
      if (linked.count !== 1) throw new Error('The payment removal record changed while its credit note was being created; nothing was recorded.')
    }

    // o3d-ee9: the refund has now landed for THIS order, so resolve any actionable same-order WooCommerce
    // park for the same external id atomically (in the same tx, under the per-refund + order locks). Without
    // this, a park written by an earlier refused delivery of this refund could linger as an exception even
    // though the refund succeeded. Cross-order parks were already refused above; QUARANTINED is operator-gated.
    if (input.externalRefundId != null) {
      await tx.shoppingSyncLog.updateMany({
        where: {
          // o3d-272i: the shared park predicate. As in `resolveActionableParks`, this is an UPDATE,
          // and without `recordKind` it could settle a held sales invoice to SYNCED on an externalId
          // collision — releasing a hold on an invoice nothing then posts.
          ...activeRefundParkWhere(),
          externalId: String(input.externalRefundId),
          entityId: input.orderId,
          // QUARANTINED is operator-gated (see above), so the status set is narrowed deliberately.
          status: { in: ['PENDING', 'FAILED'] },
        },
        data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
      })
    }

    const createdRefundLines: CreatedRefundLine[] = []
    for (const [refundLineIndex, refundLine] of refundLines.entries()) {
      const lineTotalForeign = refundLine.totalForeign != null
        ? Math.round(refundLine.totalForeign * 10000) / 10000
        : Math.round(refundLine.totalBase * fxRate * 10000) / 10000
      // Normalize once and PERSIST it (o3d-w00 #4) so an accounting retry posts to the same account
      // without re-inferring the kind from productId/amount sign. Kind also drives the unlinked tax
      // identity (a monetary SALE line uses the order's single safe type; shipping/discount the default).
      const lineKind: 'sale' | 'shipping' | 'discount' =
        refundLine.lineKind === 'shipping' ? 'shipping' : refundLine.lineKind === 'discount' ? 'discount' : 'sale'
      const taxIdentity = resolveRefundLineTaxIdentity(refundLine.lineId, lineKind, refundLine.discountTaxIdentity)
      const createdLine = await tx.salesOrderRefundLine.create({
        data: {
          refundId: createdRefund.id,
          salesOrderLineId: refundLine.lineId ?? null,
          productId: refundLine.productId,
          description: refundLine.description,
          qty: refundLine.qty,
          unitPriceForeign: refundLine.qty > 0 ? lineTotalForeign / refundLine.qty : 0,
          unitPriceBase: refundLine.qty > 0 ? refundLine.totalBase / refundLine.qty : 0,
          totalForeign: lineTotalForeign,
          totalBase: refundLine.totalBase,
          accountingTaxType: taxIdentity.accountingTaxType,
          reverseCharge: taxIdentity.reverseCharge,
          lineKind,
          bookedUnshippedQty: (bookedUnshipped[refundLineIndex] ?? 0).toFixed(4),
          ...(lineKind === 'discount' && refundLine.discountTaxIdentity ? { discountTaxRateId: refundLine.discountTaxIdentity.taxRateId } : {}),
          postedTaxRate: postedLineRates[refundLineIndex] ?? null,
          ...(refundLine.chargedTaxForeign != null && Number.isFinite(refundLine.chargedTaxForeign) ? { chargedTaxForeign: Math.round(Math.abs(refundLine.chargedTaxForeign) * 10000) / 10000 } : {}),
          ...(schemeSnapshot?.scheme === true ? { postingTaxType: schemeSnapshot.postingTaxType, schemeTaxRateValue: frozenRates?.[refundLineIndex] ?? null } : {}),
        },
        select: {
          id: true,
          salesOrderLineId: true,
          productId: true,
          description: true,
          qty: true,
          unitPriceForeign: true,
          unitPriceBase: true,
          totalForeign: true,
          totalBase: true,
          accountingTaxType: true,
          reverseCharge: true,
        },
      })
      createdRefundLines.push({
        id: createdLine.id,
        lineId: createdLine.salesOrderLineId ?? null,
        productId: createdLine.productId,
        description: createdLine.description,
        qty: refundBoundaryNumber(createdLine.qty),
        unitPriceForeign: refundBoundaryNumber(createdLine.unitPriceForeign),
        unitPriceBase: refundBoundaryNumber(createdLine.unitPriceBase),
        totalForeign: refundBoundaryNumber(createdLine.totalForeign),
        totalBase: refundBoundaryNumber(createdLine.totalBase),
        lineKind,
        accountingTaxType: createdLine.accountingTaxType,
        reverseCharge: createdLine.reverseCharge,
      })
    }

    if (happenedElsewhere && !input.returnCaseRequest) {
      await recordRefundBesideCases(tx, {
        orderId: input.orderId,
        refundId: createdRefund.id,
        stillRefundableBase: await stillRefundableOnOrderTx(tx, input.orderId, createdRefund.id),
        lines: createdRefundLines.map((line, index) => ({ ...line, bookedUnshippedQty: bookedUnshipped[index] ?? 0 })),
      })
    }
    await input.returnCaseRequest?.apply(tx, { refundId: createdRefund.id, lineIds: createdRefundLines.map((line) => line.id) })
    // What is left on the order changed: a case that asked for more than that must not stay waiting, nor hold the order.
    await restageReturnCasesOfOrder(tx, input.orderId, { code: 'order_refunded', now: new Date() }, { onlyIfChanged: true })

    // THE REPLACEMENT LINES GO ON THE ORDER NOW, before the refund is classified: a return that is replaced is a refund of a LARGER order. They are added (and the posted invoice's update queued) in this
    // transaction, so the refund, its credit note and the exchange commit together or not at all.
    const exchangeApplied = input.exchange
      // Never a refund that waits (refused above), so it is numbered.
      ? await input.exchange.apply(tx, { refundId: createdRefund.id, creditNoteNumber: creditNoteNumber! })
      : null

    // Chargebacks unwind recognised revenue on the NET (ex-VAT) basis: the refund
    // lines are stored net and the credit note grosses them back up via taxType to
    // reverse the full gross AR. Refund totals (here and in priorRefunded) are net,
    // so a full chargeback sums to (totalBase − taxBase). Compare against that net
    // order total — comparing against the gross so.totalBase would leave a full
    // revenue unwind stuck at PARTIALLY_REFUNDED on taxable orders. Non-taxable
    // orders have taxBase 0, so this is identical to the gross basis for them.
    // Refund totals are NET for every caller (o3d-w00 gave the WooCommerce monetary-only refund a net
    // contract like the others), so compare against the NET order total. Using the gross so.totalBase
    // left a full refund of a taxable order stuck at PARTIALLY_REFUNDED. Non-taxable orders have taxBase
    // 0, so this is identical to the gross basis for them. Safe to use the net total unconditionally here:
    // an order with any legacy/unknown-basis refund was already blocked above (o3d-n8p), so at this point
    // every refund on the order is NET-basis.
    // `newStatus` is the refund *classification* (drives the accounting reversal
    // treatment), NOT the order's lifecycle status — refund state is now the
    // orthogonal refundStatus dimension.
    const newStatus: 'REFUNDED' | 'PARTIALLY_REFUNDED' = limits.wouldBeFull(totalBase, exchangeApplied?.addedNetBase ?? 0)
      ? 'REFUNDED'
      : 'PARTIALLY_REFUNDED'
    // Safety net for the refusal above. THROWN, never returned: the refund rows are written by now, and a return would commit them.
    if (so.status === 'CANCELLED' && !input.recordOnCancelledOrder) throw new CancelledOrderRefundError(CANCELLED_ORDER_REFUND_REFUSAL)
    // A replaced return that STILL refunds the whole order (replacement worth nothing) would leave the order fully refunded: it would hold no demand and the replacement lines could not be shipped.
    if (exchangeApplied && newStatus === 'REFUNDED') {
      throw new ReturnExchangeRefusedError(returnExchangeRefusals.wouldFullyRefund)
    }
    // The lifecycle status is left untouched; only the refund disposition is written,
    // so an order can be e.g. Delivered + Fully refunded and keep flowing through
    // fulfilment for any unrefunded remainder.
    await tx.salesOrder.update({
      where: { id: input.orderId },
      data: { refundStatus: refundDispositionForStatus(newStatus) },
    })
    if (so.status === 'CANCELLED') {
      // The held refund is closed with the refund itself, so it can never be settled outside IMS as well.
      await tx.shoppingSyncLog.updateMany({
        where: { ...activeRefundParkWhere(), entityId: input.orderId, externalId: String(input.externalRefundId) },
        data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
      })
      await settleCancelledInvoiceTask(tx, { orderId: input.orderId, full: newStatus === 'REFUNDED' })
    }

    // THE WAREHOUSE MUST ACT: a refund of an order already pushed to a warehouse is an operator task ("raise a query"; IMS writes no comment
    // to the warehouse). It is recorded HERE, in the refund's own transaction, so the refund and its task commit together and a failure of
    // either rolls back both: a committed refund can never be left without its task, and a replay (which finds the refund already there)
    // needs none. An amount-only partial (shipping / discount / goodwill) leaves fulfilment unchanged and needs none, unless the amounts
    // given back without items now cover the goods still to be sent (`amountsCoverUnshippedGoods`). Deduplicated on the credit note.
    const wmsLink = await tx.wmsOrderPushLink.findUnique({
      where: { orderId: input.orderId },
      select: { state: true, connector: true, externalOrderId: true, externalOrderNumber: true },
    })
    const synced = wmsLink?.state === 'SYNCED' && wmsLink.externalOrderId
    const coversGoods = Boolean(synced) && newStatus !== 'REFUNDED' && !['SHIPPED', 'DELIVERED', 'COMPLETED'].includes(so.status)
      && createdRefundLines.some((line) => line.lineKind === 'sale')
      && await refundedAmountsCoverGoods(tx, input.orderId)
    const unitsRefunded = createdRefundLines.some((line) => line.lineKind === 'sale' && line.qty > 0)
    if (wmsLink?.state === 'SYNCED' && wmsLink.externalOrderId && (coversGoods || newStatus === 'REFUNDED' || unitsRefunded)) {
      const orderRef = so.orderNumber ?? input.orderId
      await raiseWmsOperatorTask(tx, {
        connector: wmsLink.connector,
        orderId: input.orderId,
        externalOrderId: wmsLink.externalOrderId,
        reason: 'REFUND_NOTE',
        queryText: coversGoods
          ? refundCoversGoodsQuery(warehouseOrderRef(wmsLink.externalOrderNumber, wmsLink.externalOrderId), orderRef, creditNoteNumber, unitsRefunded)
          : refundNoteQuery(warehouseOrderRef(wmsLink.externalOrderNumber, wmsLink.externalOrderId), orderRef, creditNoteNumber, newStatus === 'REFUNDED'),
        dedupeBasis: `refund:${creditNoteNumber || createdRefund.id}:${newStatus === 'REFUNDED' ? 'full' : 'partial'}`,
        payload: { orderNumber: orderRef, externalOrderNumber: wmsLink.externalOrderNumber ?? null },
      })
    }

    // THE SHOP MUST PAY THE CUSTOMER BACK: a refund recorded in IMS on an order that came from WooCommerce is money the shop still owes the customer.
    // IMS writes NOTHING to WooCommerce for it (no refund, no status, no note); it raises ONE operator task ("Refund in WooCommerce"), here, in the
    // refund's own transaction, so a committed refund always has its task. When the person's WooCommerce refund is imported it is matched to this
    // refund instead of raising a second credit note (lib/domain/sales/shop-refund-tasks.ts). Only a refund a person recorded here: a storefront
    // refund (WOO_SYNC) is already paid and a chargeback was taken by the payment provider.
    // A return case's refund of nothing (a free line, an amount set to 0) is settled at once: there is nothing for the shop to pay.
    if (refundSource === 'MANUAL_UI' && so.shoppingLinks.some((link) => link.connector === SHOP_REFUND_CONNECTOR)
      && !(input.returnCaseRequest && createdRefundLines.reduce((sum, line) => sum + line.totalForeign, 0) === 0)) {
      await raiseShopRefundTask(tx, {
        ...(schemeSnapshot?.scheme === true ? { statedGrossForeign: frozenGross } : {}),
        caseRefund: Boolean(input.returnCaseRequest),
        orderId: input.orderId,
        orderNumber: so.orderNumber ?? input.orderId,
        refundId: createdRefund.id,
        creditNoteNumber,
        currency: so.currency,
        postedCodes: postedInvoiceCodes,
        lines: createdRefundLines,
      })
    }

    // A shop refund is money already paid: what the order's open tasks still ask for in money follows.
    if (input.externalRefundId != null && countedStoreCredit(so).gt(0)) await refreshShopRefundSplits(tx, input.orderId)

    // Build fallback rows inside the refund transaction so source-stock errors
    // roll back the refund and its lines. With accounting staging to follow, stock is
    // applied in the staging transaction (it may provide a fresher cost-layer snapshot);
    // with none, here: either way a failed restock commits nothing that depends on it.
    // A refund of an order whose invoice WAS posted that had to read the rates' CURRENT codes for some line (no readable record of the posted codes, an update still in flight, a line with no rate or an unbound
    // shipping / discount): the credit note may then sit on another code than the invoice. Flagged once for the refund, naming the lines and the codes used; the refund itself is not refused.
    if (so.accountingInvoiceId) {
      const fellBack = createdRefundLines.flatMap((createdLine, index) => {
        const requested = refundLines[index]
        let usedPosted: boolean
        if (createdLine.lineKind === 'shipping') usedPosted = postedShippingTaxType(postedInvoiceCodes) !== null
        else if (createdLine.lineKind === 'discount') {
          usedPosted = requested?.discountTaxIdentity
            ? postedDiscountTaxType(postedInvoiceCodes, { taxRateId: requested.discountTaxIdentity.taxRateId || null }) !== null
            : postedHeaderDiscountTaxType(postedInvoiceCodes) !== null
        } else usedPosted = createdLine.lineId != null && postedCodeByLineId.has(createdLine.lineId)
        const reason = postedInvoiceRecord.reason === 'in-flight' ? 'newest invoice update in flight' : postedInvoiceRecord.reason === 'unusable' ? 'newest invoice record not usable' : postedInvoiceRecord.reason === 'no-record' ? 'no record of the posted invoice' : 'line not bound to a posted code'
        return usedPosted ? [] : [{ lineId: createdLine.lineId, lineKind: createdLine.lineKind, description: createdLine.description, accountingTaxType: createdLine.accountingTaxType, reason }]
      })
      if (fellBack.length > 0) {
        await tx.activityLog.create({
          data: {
            entityType: 'SALES_ORDER',
            entityId: input.orderId,
            action: 'refund_used_current_tax_codes',
            tag: 'sales',
            level: 'WARNING',
            description: `Refund ${creditNoteNumber ?? createdRefund.id} of an invoiced order used the tax rates' CURRENT codes, not the codes the invoice was posted with, for: ${fellBack.map((l) => `${l.description || l.lineKind} (${l.accountingTaxType ?? 'no code'})`).join(', ')}. IMS holds no usable record of the posted codes for those lines (no record, an invoice update still in flight, or a line that names no tax rate). If a tax rate was re-mapped since the invoice was posted, check the credit note's VAT against the invoice.`,
            metadata: { orderId: input.orderId, refundId: createdRefund.id, accountingInvoiceId: so.accountingInvoiceId, lines: fellBack },
          },
        })
      }
    }
    if (possiblyCountedTwice.length > 0) {
      const products = await tx.product.findMany({ where: { id: { in: possiblyCountedTwice.map((p) => p.productId) } }, select: { id: true, sku: true } })
      alreadyInStock = possiblyCountedTwice.map((p) => ({ sku: products.find((product) => product.id === p.productId)?.sku ?? p.productId, qty: p.qty }))
      const units = alreadyInStock.map((p) => `${p.qty} x ${p.sku}`).join(', ')
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: input.orderId,
          action: 'refund_return_possibly_counted_twice',
          tag: 'sales',
          level: 'WARNING',
          description: restockWarehouseId
            ? `Refund ${creditNoteNumber ?? createdRefund.id} books returned stock. Some returned units of this order had already been restocked from the returns inbox, so these units may now be in stock twice: ${units}. Count the stock and record a stock adjustment if it is too high.`
            : `Refund ${creditNoteNumber ?? createdRefund.id} booked no stock because no return warehouse is set. Some returned units of this order are already in stock from the returns inbox: ${units}. Do not add these again.`,
          metadata: { orderId: input.orderId, refundId: createdRefund.id, units: possiblyCountedTwice },
        },
      })
    }
    if (parkedForUnknownCost.length > 0) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: input.orderId,
          action: 'refund_return_parked_unknown_cost',
          tag: 'sales',
          level: 'WARNING',
          description: `Refund ${createdRefund.id} did not restock ${parkedForUnknownCost.map((p) => `${p.qty} x product ${p.productId}`).join(', ')}: the issued cost of those shipped units is not on record, and returned stock must carry a cost. Restock them by hand once the cost is known.`,
          metadata: { orderId: input.orderId, refundId: createdRefund.id, parked: parkedForUnknownCost },
        },
      })
    }
    const fallbackReturnRows = restockWarehouseId
      ? await buildRefundFallbackReturnRows(tx, input.orderId, createdRefundLines, createdRefund.id, { skipUnshipped: storefrontRefund })
      : []

    // o3d-hqvrp.32: which shipments the returned units came from, and what they cost, so the daily batch can book
    // the COGS reversal for stock returned before its shipment was journaled one shipment at a time.
    const splitByShipment = returnCostSplitOf(fallbackReturnRows)
    if (splitByShipment.length > 0) {
      await tx.salesOrderRefund.update({
        where: { id: createdRefund.id },
        data: { returnCostSplit: splitByShipment as never },
      })
    }

    // No staging will follow, so nothing would ever bring a failed restock back: it commits with the refund or not at all.
    const returnedRows = restockWarehouseId && !returnInTransit && !accountingStagingFollows
      ? await restockRefundReturnTx(tx, { refundId: createdRefund.id, warehouseId: restockWarehouseId, stagedRows: [], fallbackRows: fallbackReturnRows })
      : []

    // Returned units in transit: the DOCUMENT is written here, in the refund's own transaction, so a refund that
    // routes its goods in transit can never commit without it (a crash, a failed write or a replay cannot leave
    // returned goods with no expectation). It is built from the refund's quantities; when accounting staging
    // follows (the same condition that arms `accountingRetryRequired` above), it is left unvalued and the staging
    // transaction values it in the same commit that persists the staged syncs. With no staging to come it is
    // valued now, there being nothing later to price it.
    if (inboxAdoptions.length > 0) {
      await tx.salesOrderRefundInboxAdoption.createMany({ data: inboxAdoptions.map((a) => ({ refundId: createdRefund.id, inboxId: a.inboxId, qty: a.qty })) })
      await logAdoptedReturnsInbox(tx, { refundId: createdRefund.id, orderId: input.orderId, creditNoteNumber, adoptions: inboxAdoptions })
      // The restock may already have booked Dr Inventory / Cr the stock-gain reason; this refund returns no stock of its own. IMS posts nothing for the margin:
      // it raises ONE owed-posting record naming the refund, rows and quantities for a person to reclass by hand.
      const adoptedRows = restockableRows ?? await buildRefundFallbackReturnRows(tx, input.orderId, createdRefundLines, createdRefund.id, { skipUnshipped: storefrontRefund })
      await raiseAdoptionReclassTask(tx, {
        refundId: createdRefund.id, orderId: input.orderId, orderRef: so.orderNumber ?? input.orderId, adoptions: inboxAdoptions,
        // Beside a return case only part of the refund's units may be the inbox's.
        rows: caseGoodsAlreadyBooked.length > 0 ? splitRowsByAdoption(adoptedRows, await adoptedUnitsByProduct(tx, inboxAdoptions)).adopted : adoptedRows,
      })
    }
    if (returnInTransit) {
      await createReturnExpectationTx(tx, {
        refundId: createdRefund.id,
        orderId: input.orderId,
        creditNoteNumber,
        expectedWarehouseId: restockWarehouseId,
        rows: fallbackReturnRows,
        valued: !accountingStagingFollows,
      })
      // The shipments the document expects, recorded in the same transaction so a later refund replays them. Staging may
      // restate the document from its own rows (below), which re-records them.
      await persistReturnShipmentQty(tx, createdRefund.id, fallbackReturnRows)
    }

    // o3d-67y: eligibility is derived from RESIDUAL reserved quantity under this order lock, not lifecycle
    // status and not raw allocation-row count. Dispatch decrements stockLevel.reservedQty but RETAINS the
    // OrderAllocation rows for accounting snapshots (Codex review r5), so a fully-dispatched order still has
    // rows yet nothing to release — counting rows would enqueue a job that refuses and becomes a false
    // dead-letter. Residual = allocated qty − already-shipped qty; only a positive residual is a live
    // reservation a refund can strand.
    const [allocatedAgg, shippedAgg] = await Promise.all([
      tx.orderAllocation.aggregate({ where: { orderId: input.orderId }, _sum: { qty: true } }),
      tx.shipmentLine.aggregate({
        where: { shipment: { orderId: input.orderId, status: 'SHIPPED' } },
        _sum: { qty: true },
      }),
    ])
    const residualReserved =
      refundBoundaryNumber(allocatedAgg._sum.qty ?? 0) - refundBoundaryNumber(shippedAgg._sum.qty ?? 0)
    const releaseEligible = isRefundReleaseEligible({ residualReserved, newStatus, refundLines: createdRefundLines })
    // o3d-67y (Codex r8/r9): a positive-qty sale refund line with no persisted sales-order-line link (an
    // unmatched external WooCommerce line) can't reduce a tracked line's demand and is not a safe release
    // target — but with a live residual reservation on a partial refund it is a data-quality anomaly the
    // operator must see (the reservation stays held and a later shipment could include the refunded quantity).
    // Computed INDEPENDENTLY of releaseEligible so a MIXED refund (one matched + one unmatched line) still
    // surfaces it (a matched line makes the release eligible but does not resolve the unmatched line).
    const releaseUnmatchedAnomaly =
      residualReserved > 0 && newStatus !== 'REFUNDED' && hasUnmatchedSaleRefund(createdRefundLines)

    // Enqueue the durable reservation-release backstop INSIDE this tx so it commits atomically with the refund.
    // The immediate post-commit release (in the caller) stays for timeliness; this row guarantees the release
    // still happens if that call is bypassed by a post-commit throw or lost to a crash. No-op when the order
    // holds no allocations.
    await scheduleRefundReservationReleaseOutbox(tx, {
      orderId: input.orderId,
      refundId: createdRefund.id,
      eligible: releaseEligible,
    })
    // Separate durable row (Codex r10): delivering the unmatched-line WARNING must never re-run allocation, so
    // it does not share the release row's lifecycle.
    await scheduleRefundUnmatchedWarningOutbox(tx, {
      orderId: input.orderId,
      refundId: createdRefund.id,
      refundOrderRef: getSalesOrderReference(so),
      unmatched: releaseUnmatchedAnomaly,
    })

    return {
      so,
      fxRate,
      createdRefund,
      createdRefundLines,
      creditNoteNumber,
      newStatus,
      releaseEligible,
      releaseUnmatchedAnomaly,
      fallbackReturnRows,
      restockWarehouseId,
      returnInTransit,
      unitSplit: refundUnitSplit(refundLines, bookedUnshipped, inboxAdoptions.length === 0 ? [] : await lineUnitsCoveredBy(tx, {
        orderId: input.orderId,
        refundLines,
        caps: refundLines.map((line, index) => line.qty - (bookedUnshipped[index] ?? 0)),
        loadFree: () => adoptedUnitsByProduct(tx, inboxAdoptions),
      })),
      alreadyInStock,
      closing,
      costedShipmentsOnlyStaging,
      returnedRows,
    }
  }).catch((error) => {
    if (isRefundReturnSourceError(error)) {
      return { error: refundReturnSourceErrorMessage(error) } as const
    }
    if (error instanceof ReturnExchangeRefusedError || error instanceof CancelledOrderRefundError) return { error: error.message } as const
    throw error
  })

  // Two INDEPENDENT discriminators ride on the failure result, and a caller may see either:
  //
  //   `conflict`   (o3d-6oyu.18) — the other path already reversed this order. A no-op the caller
  //                must never retry. Reported BEFORE the generic error path.
  //   `quarantine` (o3d-w00 #2/#5) — the refund is monetary-only and the order cannot be taxed
  //                uniformly, so it is parked for a human rather than posted on a guess.
  //
  // They are not mutually exclusive in principle, so the conflict branch is checked first (it is
  // the stronger statement: there is nothing left to refund) and quarantine is carried through on
  // the generic path.
  if ('conflict' in txResult) {
    return { success: false, error: txResult.conflictError, conflict: txResult.conflict }
  }
  if ('error' in txResult) {
    return {
      success: false,
      error: txResult.error ?? 'Refund failed',
      ...('quarantine' in txResult && txResult.quarantine ? { quarantine: true as const } : {}),
      ...('moneyBackAboveTotal' in txResult && txResult.moneyBackAboveTotal ? { moneyBackAboveTotal: txResult.moneyBackAboveTotal } : {}),
      ...('cancelledOrder' in txResult && txResult.cancelledOrder ? { cancelledOrder: true as const } : {}),
    }
  }
  if (caseGoodsAlreadyBooked.length > 0) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action: 'refund_restock_skipped_case_receipts',
      tag: 'sales',
      level: 'WARNING',
      description: `The shop refund was recorded without returning stock: goods of this order are already booked in on return case ${caseGoodsAlreadyBooked.join(', ')}. Book any other goods that came back in on the case.`,
    }).catch(() => { /* the refund is committed; its report must not fail it */ })
  }

  const refundOrderRef = getSalesOrderReference(txResult.so)
  if ('replay' in txResult) {
    if (txResult.replayTotalBase == null) throw new Error('Refund replay result missing persisted total')
    return {
      success: true,
      orderId: input.orderId,
      totalBase: txResult.replayTotalBase,
      refundFxRate: txResult.fxRate,
      createdRefund: txResult.createdRefund,
      createdRefundLines: txResult.createdRefundLines,
      creditNoteNumber: txResult.creditNoteNumber,
      newStatus: txResult.newStatus,
      refundOrderRef,
      so: txResult.so,
      accountingSyncs: [],
      returnedRows: [],
      replayed: true,
    }
  }

  let accountingSyncs: RefundAccountingSyncRequest[] = []
  let accountingWarning: string | undefined
  let returnedRows = txResult.returnedRows
  let returnStockNotBooked = false
  let stagedElsewhere = false
  let accountingWaiting = false
  if ((txResult.so.revenueDeferredDate || txResult.costedShipmentsOnlyStaging) && input.accountingSettings) {
    try {
      // ---------------------------------------------------------------------------------------
      // o3d-2sm1 — THE UN-STAGE AND THE RECORD OF WHAT IT STAGED ARE ONE COMMIT.
      //
      // `stageRefundAccountingReversals` runs a transaction that, on a FULL refund, NULLS
      // `revenueDeferredDate`, `revenueDeferredBatchRef` and the whole A2 attribution. That is the
      // event which destroys the evidence a reversal is still owed: after it, nothing on the order
      // says this refund ever had one to raise. The syncs it produced were then persisted by a
      // SECOND, separate statement.
      //
      // A crash, timeout or lost connection between the two left the refund `accountingRetryRequired`
      // with nothing recorded for a retry to re-queue — and `retrySalesOrderRefundAccounting` read the now-null
      // deferral as "this order never owed a reversal" and reported SUCCESS having queued nothing.
      // The COGS reversal, the unearned reversal and the allocation reversal were dropped in silence,
      // and the flag was cleared behind them, so no later sweep would look again.
      //
      // Both writes are therefore ONE transaction. `runInTransaction` hands the same client straight
      // through when it is already a transaction client, so the staging transaction below is this
      // one — exactly the shape `retrySalesOrderRefundAccounting` already uses, where the un-stage
      // and the persist have always shared a commit. Either the deferral is still standing and the
      // reversal is re-derivable, or the syncs are on the row; there is no third state.
      //
      // The catch stays OUTSIDE, on `client`, because it has to record a warning on a row whose
      // transaction has just rolled back.
      // ---------------------------------------------------------------------------------------
      const staged = await runInTransaction(client, async (tx) => {
        // A "Retry Accounting" may have run between the refund's commit and this transaction: read what it did under the order lock.
        await lockSalesOrder(tx, input.orderId)
        const current = await tx.salesOrderRefund.findUnique({
          where: { id: txResult.createdRefund.id },
          select: { createdAt: true, deletedAt: true, accountingRetryRequired: true, accountingRetrySyncs: true, reversalStagingState: true },
        })
        if (!current || current.deletedAt || current.accountingRetryRequired === false || current.accountingRetrySyncs != null
          || current.reversalStagingState === REVERSAL_STAGING_STAGED) return null
        // Goods scanned in since the refund committed: the same check the retry makes, before anything is staged or restocked.
        let restockWarehouseId = txResult.returnInTransit ? undefined : txResult.restockWarehouseId
        let restockRows = txResult.fallbackReturnRows
        let adoptedRows: RefundReturnRow[] = []
        let raiseReclass: (() => Promise<unknown>) | undefined
        if (restockWarehouseId) {
          const arrivals = await adoptArrivalsBeforeRestock(tx, {
            refundId: txResult.createdRefund.id, orderId: input.orderId, orderRef: refundOrderRef,
            creditNoteNumber: txResult.creditNoteNumber, rows: txResult.fallbackReturnRows, refundCreatedAt: current.createdAt,
          })
          if (arrivals.kind !== 'none') raiseReclass = arrivals.raiseReclass
          if (arrivals.kind === 'adopted') restockWarehouseId = undefined
          if (arrivals.kind === 'partial') ({ rest: restockRows, adopted: adoptedRows } = arrivals)
        }
        const result = await stageRefundAccountingReversals(tx, {
          restockRows,
          adoptedRows,
          orderId: input.orderId,
          orderRef: refundOrderRef,
          refundId: txResult.createdRefund.id,
          refundLines: txResult.createdRefundLines,
          returnWarehouseId: txResult.returnInTransit ? txResult.restockWarehouseId : restockWarehouseId,
          returnInTransit: txResult.returnInTransit,
          accountingSettings: input.accountingSettings!,
          so: txResult.so,
          costedShipmentsOnly: !txResult.so.revenueDeferredDate && txResult.costedShipmentsOnlyStaging,
          newStatus: txResult.newStatus,
          chargeback: input.chargeback,
          activeConnector: input.activeAccountingConnector ?? null,
          holdUnearned: waits,
          // As on the retry: a journal of the order still on its way leaves the refund WAITING (the catch below), not finished short.
          waitForUnsettledJournals: Boolean(input.accountingSettings!.connector),
        })
        // In transit: value the refund's document from the staged snapshot and record the journal that debited
        // Stock in Transit for it, in THIS commit (the one that persists the staged syncs below). If either
        // fails, both roll back and the refund stays owing its accounting.
        if (txResult.returnInTransit) {
          // Every returned unit: the staged ones, then any that staging could not price (they carry no transit debit).
          const documentRows = reconcileStagedAndFallbackReturnRows(result.snapshotReturnRows ?? [], txResult.fallbackReturnRows).rows
          await settleReturnExpectationTx(tx, {
            refundId: txResult.createdRefund.id,
            orderId: input.orderId,
            creditNoteNumber: txResult.creditNoteNumber,
            expectedWarehouseId: txResult.restockWarehouseId,
            rows: documentRows,
            transit: returnExpectationTransitLinkFromSyncs(result.accountingSyncs),
          })
          await persistReturnShipmentQty(tx, txResult.createdRefund.id, documentRows)
        }
        // A refund that waits: the revenue pair is kept with it, in the commit that records the rest.
        if (waits) await storeHeldUnearnedTx(tx, txResult.createdRefund.id, result.heldSyncs)
        await tx.salesOrderRefund.update({
          where: { id: txResult.createdRefund.id },
          data: {
            accountingRetrySyncs: refundAccountingSyncsJson(result.accountingSyncs),
            // -------------------------------------------------------------------------------------
            // o3d-2sm1 r6 (Codex HIGH) — THE FLAG IS DELIBERATELY *NOT* CLEARED HERE.
            //
            // THE DEFECT, ONE SEAM ALONG. r5 closed the gap between staging and RECORDING the sync
            // list by putting both writes in this transaction. But this transaction also wrote
            // `accountingRetryRequired: false`, and the caller does not QUEUE those syncs until
            // later, outside it (`queueRefundAccountingActions` in app/actions/sales.ts). So a crash
            // after this commit and before the queueing landed left a refund that OWED ACCOUNTING,
            // HAD NO QUEUED WORK, AND NO LONGER CARRIED THE FLAG THAT WOULD BRING ANYONE BACK:
            //
            //   • `retrySalesOrderRefundAccounting` refuses outright on `!accountingRetryRequired`
            //     ("no failed refund accounting action is pending"), so the one recovery route is
            //     shut;
            //   • `reversalRecordVerdict` answers `nothing-lost` from the cleared flag alone, before
            //     it ever looks at the witness;
            //   • the accounting invariant's reversal query is bounded by
            //     `where: { accountingRetryRequired: true }`, so the row is outside the report;
            //   • and the credit note, the COGS reversal, the unearned reversal and the allocation
            //     reversal are all still unqueued.
            //
            // That is the same shape this whole branch exists to end — an obligation discharged
            // before the thing that discharges it has happened — fixed at one seam and left standing
            // at the next.
            //
            // SO THE OBLIGATION STAYS DURABLE THROUGH THE CALLER'S QUEUEING PHASE. The flag is set at
            // INSERT (`Boolean(so.revenueDeferredDate && input.accountingSettings)`) and is now
            // cleared in exactly one place: `clearRefundAccountingRetryState`, which `createRefund`
            // runs only after `queueRefundAccountingActions` has RETURNED WITHOUT THROWING and no
            // accounting warning was raised. Every path that fails between here and there leaves it
            // set, which is what makes the crash recoverable.
            //
            // WHAT "PERSISTED" MEANS AT THAT POINT, PRECISELY — because if the queueing were not
            // durable when it returned, moving the clear would only relocate the window. It is
            // durable: `queueAccountingSync` -> `queueXeroSync` commits its `AccountingSyncLog` row
            // in its own `db.$transaction`, and the COGS_REVERSAL arm commits the sync row and its
            // COGS subledger row together in one. Each returns only after its commit, and
            // `queueRefundAccountingActions` awaits them in sequence, so when it returns every sync
            // it queued is committed in Postgres. A crash PART WAY through it therefore leaves some
            // rows queued, the rest not, and the flag still set — and every queue write is
            // idempotent on its key, so the retry re-queues the remainder and adds no duplicate.
            //
            // r7 CLOSED THE HOLE IN "EVERY SYNC IT QUEUED". A clean return used to be compatible with
            // NOTHING having been written: `queueAccountingSync` returned `void` and returned early
            // on a missing connector, a switched-off type, an order deleted under it or a superseded
            // payload. It now reports what it did, and `queueRefundAccountingActions` throws unless
            // every recorded obligation was queued, already standing, or decided by the pinned
            // configuration to be one that will never post — so a clean return is proof again.
            //
            // THE RESIDUAL, STATED EXACTLY, BECAUSE IT IS NOT ZERO. Between the last queue commit and
            // the caller's clearing UPDATE there is still one window, and it cannot be closed from
            // here: the clear is a different transaction from the last queue write by construction,
            // since the queueing is many transactions and not one. A crash inside it leaves the flag
            // SET on a refund that owes nothing. That is a stale flag, not a lost reversal, and the
            // asymmetry is the whole point — it is LOUD (the refund keeps its retry affordance and
            // the accounting inbox keeps naming it) and RECOVERABLE (re-running the retry re-queues
            // nothing new while every prior row is still PENDING/PROCESSING/SYNCED, and then clears
            // the flag). The window this replaces was silent and unrecoverable.
            //
            // WITH ONE CORRECTION r7 OWES THAT SENTENCE: the already-present check reads STATUS, so a
            // prior row that has since reached FAILED is invisible to it and the retry enqueues a
            // second reversal. A status is not a posting — a FAILED row can name a real document.
            // That defect is in the enqueue's dedupe, predates this branch (which changes neither
            // queue module nor the retry path), and is filed as o3d-d0pd; this window makes it easier
            // to reach, which is why it is named here rather than left to be rediscovered. See the note on
            // `reversalRecordVerdict` for what such a row reads as: `accountingRetrySyncs` is
            // recorded, so the verdict is `nothing-lost` and it is never accused of having lost a
            // staged reversal.
            //
            // AND THE GUARDS THAT READ THE FLAG GET MORE CONSERVATIVE, NOT LESS: the prior-refund
            // block at `existingRefunds` and the chargeback replay guard at `existingChargeback`
            // both refuse while it is set, so the widened window can only refuse a concurrent second
            // refund that would previously have been admitted mid-queue. Both already fail closed.
            // -------------------------------------------------------------------------------------
            // scjz.71: durably record whether any COGS/unearned reversal was staged
            // (the UNEARNED_REV_REVERSAL sync also carries allocation reversal) so the
            // invariant/reconciliation evidence checks can tell a credit-note-only
            // chargeback from one that owes reversal evidence — independent of
            // accountingRetrySyncs, which is cleared once the syncs queue.
            reversalStaged: stagedAReversal([...result.accountingSyncs, ...result.heldSyncs]),
          },
        })
        // The restock commits with the staged journals: if it fails, none of them is recorded and the retry redoes both.
        // restockWarehouseId is undefined for a chargeback, so no inbound movement (the customer keeps the goods).
        const restocked = restockWarehouseId
          ? await restockRefundReturnTx(tx, {
            refundId: txResult.createdRefund.id,
            warehouseId: restockWarehouseId,
            stagedRows: result.snapshotReturnRows ?? [],
            fallbackRows: restockRows,
          })
          : []
        await raiseReclass?.()
        return { ...result, returnedRows: restocked }
      })
      if (staged) {
        accountingSyncs = staged.accountingSyncs
        returnedRows = staged.returnedRows
      } else {
        stagedElsewhere = true
      }
      // bcz9.4: the COGS subledger row is recorded later, atomically with queuing the
      // COGS_REVERSAL sync (queueRefundAccountingActions), not here at staging.
    } catch (error) {
      returnStockNotBooked = Boolean(txResult.restockWarehouseId) && !txResult.returnInTransit
      if (error instanceof UnsettledJournalError) {
        // Not a failure: everything the staging wrote has rolled back, and the refund stays as it was committed, which is WAITING.
        accountingWaiting = true
        accountingWarning = error.message
        const marked = await client.salesOrderRefund.updateMany({
          where: { id: txResult.createdRefund.id, accountingRetryRequired: true, accountingRetrySyncs: { equals: Prisma.DbNull } },
          data: { accountingWarning },
        })
        // A retry got there first and staged it: it hands off and discharges what it staged.
        if (marked.count === 0) { stagedElsewhere = true; accountingWaiting = false; accountingWarning = undefined; returnStockNotBooked = false }
      } else {
        accountingWarning = accountingWarningMessage(error)
        if (returnStockNotBooked) accountingWarning += ' The returned goods are NOT in stock yet: use "Retry Accounting" on the order to book them (this needs the permission to refund).'
        await client.salesOrderRefund.update({
          where: { id: txResult.createdRefund.id },
          data: {
            accountingRetryRequired: true,
            accountingWarning,
          },
        })
      }
    }
  }

  return {
    success: true,
    orderId: input.orderId,
    totalBase,
    refundFxRate: txResult.fxRate,
    createdRefund: txResult.createdRefund,
    createdRefundLines: txResult.createdRefundLines,
    creditNoteNumber: txResult.creditNoteNumber,
    newStatus: txResult.newStatus,
    refundOrderRef,
    so: txResult.so,
    accountingSyncs,
    accountingWarning,
    ...(accountingWaiting ? { accountingWaiting: true as const } : {}),
    returnedRows,
    returnStockNotBooked,
    unitSplit: txResult.unitSplit,
    ...(txResult.closing ? { closing: txResult.closing } : {}),
    ...(txResult.alreadyInStock?.length ? { alreadyInStock: txResult.alreadyInStock } : {}),
    ...(stagedElsewhere ? { stagedElsewhere: true as const } : {}),
    releaseEligible: txResult.releaseEligible,
    releaseUnmatchedAnomaly: txResult.releaseUnmatchedAnomaly,
  }
}

/**
 * o3d-w00 (Codex r8 #4): the creation fence, re-run against a refund that already exists.
 *
 * Same two questions as `createSalesOrderRefund`'s fence and the same money model — what is the code
 * each line posts under worth, and does the credit note that produces come to what the refund settles,
 * per leg and in aggregate. What differs is only where the identity comes from: at creation it is
 * resolved from the order, here it is already snapshotted on the line.
 *
 * o3d-w00 (Codex r10 #2): AND WHERE THERE IS NO SNAPSHOT, FROM WHEREVER THE POSTER TAKES IT.
 *
 * r8/r9 skipped a line with no snapshot on the stated ground that "the credit-note poster refuses those
 * on its own rather than guessing". It does not: `queueRefundAccountingActions` falls back to the line's
 * re-derived sales tax type, then to the order's default, and finally posts the line with no tax code at
 * all — which Xero reads as its zero-rated `NONE`. So the fence saw less than the poster did, and the
 * blind spot was exactly the rows it could not see: every legacy line written before the snapshot column
 * existed, and every line created while credit-note posting was switched off. Both scopes now come from
 * ONE function, `creditNoteLineTaxTypeResolver`, so they cannot drift apart again — the snapshot still
 * wins wherever there is one, because what was posted is what the credit note has to settle.
 *
 * Returns the refusal, or null when the posting still agrees with the money.
 */
export async function fenceRetryPostedTax(
  tx: Prisma.TransactionClient,
  orderId: string,
  order: {
    currency: string
    taxForeign: DecimalInput
    shippingForeign: DecimalInput
    discountAmount: DecimalInput
    discountTaxSplit: unknown
    editedInImsAt: Date | string | null
    wcLineBaseline: unknown
    /** The order's default rate BY NAME — the poster's last fallback, resolved the same way here. */
    taxRateName: string | null
    /** The posted invoice's id: the retry prices and resolves a line with no snapshot on the codes that invoice was posted with. */
    accountingInvoiceId?: string | null
    shoppingLinks: readonly ShoppingLinkBasis[]
    lines: readonly {
      id: string
      productId: string | null
      totalForeign: DecimalInput
      taxForeign: DecimalInput
      externalLineItemId: unknown
      taxRateId?: string | null
      /** The line's own TaxRate, for the re-derivation the poster does on a line with no snapshot. */
      taxRate: { accountingTaxType: string | null; reverseCharge: boolean | null } | null
    }[]
  },
  refundLines: readonly CreatedRefundLine[],
  /**
   * o3d-w00 (Codex r9 #2): whether this refund is the CHARGEBACK reversal, which is what makes the
   * shipping and order-discount legs one checkable figure — see the combined check below and the
   * creation fence's own.
   */
  chargeback: boolean,
  /** Settings → Accounting, for the per-line reverse-charge swap the poster's fallback applies. */
  reverseChargeSalesTaxType: string | null | undefined,
): Promise<string | null> {
  // The codes the order's posted invoice carried (null: none), the same read the creation fence and the credit-note builder make: a snapshotted refund line's old code is priced at the rate it was posted at.
  const postedCodes = await readPostedInvoiceTaxCodes(tx, orderId, order.accountingInvoiceId)
  const rateByTaxType = postedAwareRateIndex(
    await tx.taxRate.findMany({
      where: { usedFor: { not: 'PURCHASE' } },
      select: { accountingTaxType: true, rate: true },
    }),
    postedCodes,
  )
  const chargedShipping = chargedShippingSnapshot(order)
  const { orderTaxIsSumOfComponents } = chargedShipping
  const salesLineMoneyById = new Map(order.lines.map((salesLine) => [salesLine.id, salesLine]))
  const orderGoodsAggregate = {
    netForeign: order.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.totalForeign)), toDecimal(0)),
    taxForeign: order.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.taxForeign)), toDecimal(0)),
    // Codex r10 #4: n line pairs summed, so n roundings — see the creation fence's own aggregate.
    sourceCount: order.lines.length,
  }
  // Codex r10 #2/#3: the two things the POSTER decides about a line — which tax code it carries and
  // which money column it is posted for — resolved here from the same definitions the poster uses, so
  // the fence's scope and the poster's scope are the same set of lines valued the same way.
  const postedTaxTypeOf = creditNoteLineTaxTypeResolver({
    orderLines: order.lines,
    reverseChargeSalesTaxType,
    orderDefaultTaxType: order.taxRateName
      ? (await tx.taxRate.findFirst({
          where: { name: order.taxRateName, active: true },
          select: { accountingTaxType: true },
        }))?.accountingTaxType ?? null
      : null,
    shippingTaxType: postedShippingTaxType(postedCodes),
    headerDiscountTaxType: postedHeaderDiscountTaxType(postedCodes),
    postedTaxTypeByLineId: postedTaxTypeByLineId(order.lines, postedCodes),
  })
  const baseCurrency = await resolveBaseCurrencyCode(tx)
  const legs: PostedCreditNoteLeg[] = []
  for (const refundLine of refundLines) {
    // A discount leg has no VAT figure of its own anywhere in IMS — see the creation fence.
    if (refundLine.lineKind === 'discount') continue
    // Codex r10 #3: the net the credit note is POSTED for — the base column on a base-currency order,
    // the foreign one otherwise. Reading the foreign column unconditionally weighed a base-only row as
    // nothing at both checks while the ledger credited its base money in full.
    const net = refundBoundaryNumber(creditNotePostedNet({
      totalForeign: refundLine.totalForeign,
      totalBase: refundLine.totalBase,
      orderCurrency: order.currency,
      baseCurrency,
    }))
    // Codex r9 #3: a line credits nothing only when BOTH its columns are nothing. SalesOrderRefundLine
    // .totalForeign is `Decimal @default(0)`, so a legacy row — or one written by a caller that stated
    // only base money — reaches this retry with a real totalBase and a zero foreign figure. Testing the
    // foreign column alone left every such line unpriced while the retry re-staged its credit note.
    if (!(Math.abs(Math.round(refundLine.totalForeign * 10000) / 10000) > 0) &&
        !(Math.abs(Math.round(refundLine.totalBase * 10000) / 10000) > 0)) continue
    const label = refundLine.lineKind === 'shipping'
      ? 'The refunded shipping'
      : (refundLine.description || 'The refunded line')
    // Codex r10 #2: the snapshot where there is one, and otherwise whatever the poster will fall back
    // to. A null here is not "unchecked": it is the line posting with NO tax code, which the ledger
    // takes as zero-rated, so it is priced at 0 and the money check below decides whether that settles
    // the refund. An unmapped or doubly-mapped CODE is still refused, as at creation.
    const postedTaxType = postedTaxTypeOf(refundLine)
    let postedRate = toDecimal(0)
    if (postedTaxType) {
      const priced = priceSnapshottedTaxIdentity({ accountingTaxType: postedTaxType, rateByTaxType, label })
      if (!priced.ok) return refusalPrefixForRetry(priced.reason)
      postedRate = priced.rate
    }
    const linkedLine = refundLine.lineId ? salesLineMoneyById.get(refundLine.lineId) : undefined
    const chargedMoney: { netForeign: DecimalInput; taxForeign: DecimalInput; sourceCount: number } | null =
      refundLine.lineKind === 'shipping'
        ? (() => {
            const shippingMoney = chargedShippingMoney(chargedShipping)
            return shippingMoney.ok
              ? {
                  netForeign: shippingMoney.netForeign,
                  taxForeign: shippingMoney.taxForeign,
                  sourceCount: shippingMoney.sourceCount,
                }
              : null
          })()
        : (linkedLine
            ? { netForeign: linkedLine.totalForeign, taxForeign: linkedLine.taxForeign, sourceCount: 1 }
            : orderGoodsAggregate)
    const total = postedCreditNoteTotalCheck({
      currency: order.currency,
      netForeign: chargedMoney?.netForeign,
      taxForeign: chargedMoney?.taxForeign,
      postedRate,
      kind: refundLine.lineKind === 'shipping' ? 'shipping' : 'sale',
      label,
      chargedSourceCount: chargedMoney?.sourceCount ?? 1,
    })
    if (!total.ok) return refusalPrefixForRetry(total.reason)
    if (chargedMoney != null) {
      legs.push({
        label,
        postedNetForeign: net,
        chargedNetForeign: chargedMoney.netForeign,
        chargedTaxForeign: chargedMoney.taxForeign,
        postedRate,
        chargedSourceCount: chargedMoney.sourceCount,
      })
    }
  }
  // -------------------------------------------------------------------------------------------
  // o3d-w00 (Codex r9 #2): THE COMBINED SHIPPING-AND-DISCOUNT LEG, ON THIS ROUTE TOO.
  //
  // r8 #5 added this check at the WRITER and r8 #4 fenced the retry — separately, and the retry never
  // got the combined leg. That left the posting route that raises a credit note WITHOUT creating a
  // refund missing a check the creating route has, on the one figure neither leg can be checked
  // against alone: a chargeback's shipping and mirrored order-discount legs share a single recorded
  // VAT (the order total's residue over its lines) whenever the writer netted the discount's VAT off
  // that total. The credit note is per-refund and attached to POSTING, not to creation, so both
  // posting routes have to ask it.
  //
  // Same scoping as the writer's, for the same reasons: only a chargeback (raiseChargebackForReversedOrder
  // refuses any order with a prior refund, so these legs are the WHOLE of both and the residue is the
  // WHOLE of their VAT), and only where the order total is NOT the plain sum of its components.
  // -------------------------------------------------------------------------------------------
  const combinedLegs = refundLines.filter(
    (refundLine) => refundLine.lineKind === 'discount' || refundLine.lineKind === 'shipping',
  )
  const hasDiscountLeg = combinedLegs.some((refundLine) => refundLine.lineKind === 'discount')
  if (chargeback && hasDiscountLeg && !orderTaxIsSumOfComponents) {
    // Both legs post under the ORDER's default identity. Which code that is comes from the same
    // resolver the poster uses (Codex r10 #2), so a pair with no snapshot — which the poster posts
    // under the order default, exactly as the creation fence assumes — is checked here rather than
    // skipped. Two DIFFERENT codes mean the pair does not post as one identity, and IMS holds no
    // separate VAT for either half, so there is nothing a refusal could name a remedy for.
    const combinedTaxTypes = new Set(combinedLegs.map((refundLine) => postedTaxTypeOf(refundLine) ?? ''))
    if (combinedTaxTypes.size === 1) {
      const label = 'The reversed shipping and order discount together'
      const combinedTaxType = [...combinedTaxTypes][0]
      // '' is the pair posting with NO tax code at all, which the ledger takes as zero-rated.
      let combinedRate = toDecimal(0)
      if (combinedTaxType) {
        const pricedDefault = priceSnapshottedTaxIdentity({
          accountingTaxType: combinedTaxType,
          rateByTaxType,
          label,
        })
        if (!pricedDefault.ok) return refusalPrefixForRetry(pricedDefault.reason)
        combinedRate = pricedDefault.rate
      }
      const combinedNet = combinedLegs.reduce(
        (sum, refundLine) => sum.add(creditNotePostedNet({
          totalForeign: refundLine.totalForeign,
          totalBase: refundLine.totalBase,
          orderCurrency: order.currency,
          baseCurrency,
        })),
        toDecimal(0),
      )
      const lineTaxTotal = order.lines.reduce((sum, salesLine) => sum.add(toDecimal(salesLine.taxForeign)), toDecimal(0))
      // The money the order records over and above its lines — here, shipping's VAT less the order
      // discount's, which is precisely the VAT of the combined net above.
      const combinedTax = toDecimal(order.taxForeign).sub(lineTaxTotal)
      const combined = postedCreditNoteTotalCheck({
        currency: order.currency,
        netForeign: combinedNet,
        taxForeign: combinedTax,
        postedRate: combinedRate,
        kind: 'shipping',
        label,
        // The discount leg is negative by construction, so the pair's net can be either sign.
        allowNonPositiveNet: true,
        // Codex r10 #4: shipping's own recorded VAT less the order discount's — two quantised
        // figures, the line terms having cancelled exactly. See the writer fence's own.
        chargedSourceCount: 2,
      })
      if (!combined.ok) return refusalPrefixForRetry(combined.reason)
    }
  }

  const aggregate = postedCreditNoteAggregateCheck({ currency: order.currency, legs })
  if (!aggregate.ok) return refusalPrefixForRetry(aggregate.reason)
  return null
}

/**
 * The refund row already exists here — only its credit note is outstanding — so the refusal must not
 * read as though the refund itself was rejected, and it must say what makes it clear again.
 */
function refusalPrefixForRetry(reason: string): string {
  return `This refund is recorded, but its credit note has NOT been raised: ${reason} ` +
    'The refund stays on the accounting retry list; retry it once the tax mapping is restored.'
}

/**
 * Before persisted journals of an IN-TRANSIT refund are replayed: the refund must have a VALUED return expectation
 * whose ledger link is the persisted journal. Present: the link is reconciled (a different one refuses). Missing or
 * unvalued (a refund written by a build that created the document after the refund committed, or whose valuing never
 * ran): rebuilt from the refund's own stored cost snapshot, and valued against the persisted journal's amount. Fails
 * closed, with a closed code, when the rows cannot be rebuilt or do not add up to what the journal debited.
 */
async function ensureReturnExpectationBeforeReplay(
  tx: Prisma.TransactionClient,
  params: {
    refundId: string
    orderId: string
    creditNoteNumber: string | null
    returnWarehouseId: string
    skipUnshipped: boolean
    lines: ReadonlyArray<{ id: string; costLayerSnapshot: Prisma.JsonValue | null }>
    fallbackLines: CreatedRefundLine[]
    syncs: readonly RefundAccountingSyncRequest[]
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const refuse = (code: string) => ({ ok: false as const, error: withLedgerCheck(`This in-transit refund's return document cannot be established (${code}), so its Stock in Transit journal was not replayed. Check the refund's cost snapshot and raise the document by hand.`) })
  const link = returnExpectationTransitLinkFromSyncs(params.syncs)
  const existing = await tx.returnExpectation.findUnique({ where: { refundId: params.refundId }, select: { valuedAt: true } })
  if (existing?.valuedAt) {
    // Settled already: only the ledger link is checked (a conflicting one throws and the retry reports it).
    await settleReturnExpectationTx(tx, { refundId: params.refundId, orderId: params.orderId, rows: [], transit: link })
    return { ok: true }
  }

  const entries = params.lines.flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot)
    .filter((entry) => entry.source === 'shipment')
    .map((entry) => ({ refundLineId: line.id, entry })))
  const layerIds = [...new Set(entries.map(({ entry }) => entry.costLayerId))]
  const layers = layerIds.length === 0 ? [] : await tx.costLayer.findMany({ where: { id: { in: layerIds } }, select: { id: true, productId: true, poLineId: true } })
  const layerById = new Map(layers.map((layer) => [layer.id, layer]))
  let rows: RefundReturnRow[] = entries.flatMap(({ refundLineId, entry }) => {
    const layer = layerById.get(entry.costLayerId)
    if (!layer) return []
    return [{ productId: layer.productId, qty: refundBoundaryNumber(entry.qty), refundLineId, unitCostBase: entry.unitCostBase, poLineId: layer.poLineId ?? null, sourceCostLayerId: entry.costLayerId }]
  })
  // A stored entry whose layer is gone cannot be priced: rebuilding without it would understate the document.
  if (rows.length !== entries.length) return refuse('snapshot_layer_missing')

  if (rows.length === 0) {
    // Nothing was priced, so no journal can have been staged for a value: the refund's own quantities stand.
    if (link) return refuse('snapshot_missing')
    rows = await buildRefundFallbackReturnRows(tx, params.orderId, params.fallbackLines, params.refundId, { skipUnshipped: params.skipUnshipped })
  } else if (link) {
    let priced = toDecimal(0)
    for (const row of rows) priced = addMoney(priced, multiplyMoney(row.qty, row.unitCostBase ?? 0))
    if (!roundQuantity(priced, 6).eq(roundQuantity(link.debitBase, 6))) return refuse('snapshot_does_not_match_journal')
  }
  await settleReturnExpectationTx(tx, {
    refundId: params.refundId,
    orderId: params.orderId,
    creditNoteNumber: params.creditNoteNumber,
    expectedWarehouseId: params.returnWarehouseId,
    rows,
    transit: link,
  })
  return { ok: true }
}

export async function retrySalesOrderRefundAccounting(
  client: RefundServiceClient,
  input: {
    refundId: string
    accountingSettings: AccountingSettings
    /** Active accounting connector (scopes the prior-reversal guard); resolved by the caller. */
    activeAccountingConnector?: AccountingConnectorId
    /**
     * o3d-w00 (Codex r8 #4): whether a CREDIT NOTE will actually post, asked AGAIN here.
     *
     * This is the ninth route into a credit note and the only one that reaches the ledger without
     * creating a refund, so the fence createSalesOrderRefund runs at creation has to run here too —
     * against the tax table as it stands NOW. Between creation and retry an admin can edit the rate a
     * snapshotted code carries, remap it, or map a second rate to it, and the retry would otherwise
     * re-stage the identical stored identity and report success while the credit note comes to a
     * different figure from the refund it settles.
     */
    creditNotePostingEnabled?: boolean
    /**
     * The automatic retry: act only on a refund that is still WAITING (findWaitingRefund's test), decided here under the
     * order lock, so it can never re-queue one that a concurrent run has staged (a held credit note included).
     */
    onlyIfWaiting?: boolean
  },
): Promise<RetrySalesOrderRefundAccountingResult> {
  try {
    return await runInTransaction(client, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
      // The order lock BEFORE the refund is read: its first attempt stages under that lock without the one above, and must be seen.
      const owner = await tx.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true } })
      if (owner) await lockSalesOrder(tx, owner.orderId)

      const refund = await tx.salesOrderRefund.findUnique({
        where: { id: input.refundId },
        select: {
          id: true,
          deletedAt: true,
          orderId: true,
          createdAt: true,
          returnWarehouseId: true,
          // Decided once at creation: the retry stages the same treatment even if the switch has moved.
          returnInTransit: true,
          returnShipmentQty: true,
          creditNoteNumber: true,
          externalRefundId: true,
          chargeback: true,
          eas182StatedTaxForeign: true,
          accountingRetryRequired: true,
          accountingRetrySyncs: true,
          paymentState: true,
          heldEntries: true,
          // o3d-2sm1: the witness `stageRefundAccountingReversals` writes in the same transaction as
          // the un-stage, and `createSalesOrderRefund` writes at INSERT. Read here so the
          // short-circuit below can tell a refund whose staging committed from one that never
          // staged — and can tell BOTH from a row too old to carry the column at all.
          reversalStagingState: true,
          order: {
            select: {
              id: true,
              externalOrderNumber: true,
              orderNumber: true,
              status: true,
              refundStatus: true,
              revenueDeferredDate: true,
              inventoryAllocatedDate: true,
              unearnedRevenueAmount: true,
              revenueDeferralUnwoundAmount: true,
              // o3d-w00 (Codex r8 #4): the order's own money snapshot, so the retry can re-run the
              // creation fence against what every part of this order was CHARGED. Same figures, same
              // reasons as the createSalesOrderRefund read — see the fence there.
              currency: true,
              taxForeign: true,
              shippingForeign: true,
              discountAmount: true,
              discountTaxSplit: true,
              editedInImsAt: true,
              wcLineBaseline: true,
              shoppingLinks: { select: { connector: true, handLinked: true } },
              // o3d-w00 (Codex r10 #2): the order's default rate name and each line's own TaxRate — the
              // two things the credit-note payload builder falls back to for a line with no snapshot.
              // The fence has to read them or it cannot see the lines the poster will post.
              taxRateName: true,
              accountingInvoiceId: true,
              lines: {
                select: {
                  id: true,
                  productId: true,
                  totalForeign: true,
                  taxForeign: true,
                  externalLineItemId: true,
                  taxRateId: true,
                  taxRate: { select: { accountingTaxType: true, reverseCharge: true } },
                },
              },
            },
          },
          lines: {
            select: {
              id: true,
              salesOrderLineId: true,
              productId: true,
              description: true,
              qty: true,
              unitPriceForeign: true,
              unitPriceBase: true,
              totalForeign: true,
              totalBase: true,
              accountingTaxType: true,
              reverseCharge: true,
              // o3d-w00 #4: the kind resolved AT CREATION. The retry used to re-infer it from
              // productId, which reconstructs a monetary-only 'sale' line as 'shipping' — the exact
              // mis-posting reconstructReplayLine exists to prevent, still open on this path.
              lineKind: true,
              // The staged cost snapshot: what an in-transit refund's missing document is rebuilt from.
              costLayerSnapshot: true,
            },
          },
        },
      })
      // SOFT DELETE: a deleted refund is closed; a retry would re-stage its credit note and journals.
      if (!refund || refund.deletedAt) return { success: false, error: 'Refund not found', notWaiting: true }
      // A refund row on a cancelled order whose refund status was never written is what an earlier fault left of a REFUSED refund (a refund
      // recorded properly writes it in its own transaction): completing its accounting would credit a refund IMS says it did not record.
      if (refund.order.status === 'CANCELLED' && refund.order.refundStatus === 'NONE') {
        return { success: false, error: withLedgerCheck('This order is cancelled and this refund was never completed: IMS will not post anything for it. If its invoice is in the accounting system and nobody has credited it, credit it there by hand.') }
      }
      if (!refund.accountingRetryRequired) {
        return { success: false, error: 'No failed refund accounting action is pending for this refund', notWaiting: true }
      }
      if (input.onlyIfWaiting && !isWaitingRefund(refund)) {
        return { success: false, error: 'This refund is no longer waiting for its accounting', notWaiting: true }
      }

      // -------------------------------------------------------------------------------------------
      // o3d-w00 (Codex r8 #4): THE NINTH ROUTE INTO A CREDIT NOTE, FENCED LIKE THE OTHER EIGHT.
      //
      // Every other entry point funnels through createSalesOrderRefund, whose posted-VAT fence runs
      // inside the transaction that resolves the identity. This one does not: it re-queues (or
      // re-stages) a credit note for a refund that ALREADY EXISTS, using the identity snapshotted on
      // each line at creation. That snapshot fixes WHICH accounting tax code posts; it fixes nothing
      // about what that code is WORTH, and the tax table is mutable — the premise this branch has
      // rested on since Codex r4 #1. An admin editing the rate mapped to the code, mapping a second
      // rate to it, or unmapping it entirely between the failure and the retry turns a valid 12.00
      // credit into a 10.50 one, and the retry reports success.
      //
      // So the same two questions are asked again, here, under the same advisory lock: what is each
      // snapshotted code worth NOW, and does the credit note that produces still come to what the
      // refund settles — per leg and in aggregate. A divergence is durable, not transient: the retry
      // returns the reason, the caller records it on the refund (accountingWarning) and in the activity
      // log, and accountingRetryRequired stays set so the row stays visible in the accounting inbox
      // until the mapping is restored. Retrying is then what completes it.
      // -------------------------------------------------------------------------------------------
      const replayLines = refund.lines.map(reconstructReplayLine)
      // A rate-182 refund (the EAS plugin re-priced its tax; recorded under the creation fence's rate-182 replacement) is not re-fenced per line either: its VAT was confirmed against its own stated figures and the order's aggregate bound when it was created, and the credit-note treatment checks both again.
      // The same question on the retry: a staged credit note is never replayed against an order whose invoice shape cannot be established.
      const retryShape = input.creditNotePostingEnabled ? await resolveOrderCouponShape(tx, refund.order.id) : null
      const couponShapeRefusal = retryShape?.shape === 'unresolved' ? couponShapeUnresolvedRefusal('The credit note', retryShape.reason) : null
      // A refund still waiting for its payment queues no credit note now, so nothing is fenced now: settling it comes back here and is fenced then.
      const postedTaxRefusal = isRefundAwaitingPayment(refund) ? null : couponShapeRefusal ?? (input.creditNotePostingEnabled && refund.eas182StatedTaxForeign == null
        ? await fenceRetryPostedTax(
            tx,
            refund.order.id,
            refund.order,
            replayLines,
            refund.chargeback,
            input.accountingSettings.reverseChargeSalesTaxType,
          )
        : null)

      // o3d-r5uk: asked BEFORE the parse, because the parse is what makes an unroutable pin
      // invisible. Refusing leaves `accountingRetryRequired` set and the staged syncs on the row.
      const unserviceablePins = unserviceableRefundAccountingRetryPins(refund.accountingRetrySyncs)
      if (unserviceablePins.length > 0) {
        return { success: false, error: unserviceableRefundAccountingRetryError(unserviceablePins) }
      }

      const persistedSyncs = parseRefundAccountingRetrySyncs(refund.accountingRetrySyncs)
      // A REFUND THAT WAITED, OR STILL WAITS, IS NEVER STAGED TWICE. What is recorded on it is what is owed, even when that is nothing: an empty list
      // is not "staging was lost" (which the branches below would answer by staging the reversals again).
      if (wasRefundHeldForPayment(refund) && (refund.paymentState === REFUND_PAYMENT_SETTLED || (refund.accountingRetrySyncs != null && refund.reversalStagingState !== REVERSAL_STAGING_NOT_STAGED))) {
        if (postedTaxRefusal) return { success: false, error: postedTaxRefusal }
        return {
          success: true,
          orderId: refund.orderId,
          refundId: refund.id,
          refundOrderRef: getSalesOrderReference(refund.order),
          accountingSyncs: persistedSyncs,
          returnedRows: [],
        }
      }
      if (persistedSyncs.length > 0) {
        // Only a CREDIT NOTE can be re-grossed into the wrong total; a COGS/unearned reversal carries
        // no tax identity at all, so a retry that re-queues only those is not held up by the fence.
        if (postedTaxRefusal && persistedSyncs.some((sync) => sync.type === 'CREDIT_NOTE')) {
          return { success: false, error: postedTaxRefusal }
        }
        // An in-transit refund's persisted journal debits Stock in Transit FOR a return expectation. Replaying it
        // with no valued document behind it would put value in transit that nothing can ever clear, so the
        // document is verified (and, if an earlier build never wrote it, rebuilt from the refund's own stored
        // cost snapshot and journal) BEFORE the journals are handed back; if it cannot be, the replay refuses.
        if (refund.returnInTransit && refund.returnWarehouseId && !refund.chargeback) {
          const repaired = await ensureReturnExpectationBeforeReplay(tx, {
            refundId: refund.id,
            orderId: refund.orderId,
            creditNoteNumber: refund.creditNoteNumber,
            returnWarehouseId: refund.returnWarehouseId,
            skipUnshipped: refund.externalRefundId != null,
            lines: refund.lines,
            fallbackLines: replayLines,
            syncs: persistedSyncs,
          })
          if (!repaired.ok) return { success: false, error: repaired.error }
        }
        // A restock an earlier build lost is made good BEFORE the journals are released, in this transaction.
        const owed = await restockOwedRefundReturnTx(tx, refund, replayLines)
        if (!owed.ok) return { success: false, error: owed.error }
        // bcz9.4: the COGS subledger row is recorded by queueRefundAccountingActions
        // when it re-queues these persisted syncs, atomically with the COGS_REVERSAL.
        return {
          success: true,
          orderId: refund.orderId,
          refundId: refund.id,
          refundOrderRef: getSalesOrderReference(refund.order),
          accountingSyncs: persistedSyncs,
          returnedRows: owed.returnedRows,
        }
      }
      // o3d-2sm1: THE ORDER'S DEFERRAL BEING GONE IS NOT PROOF THAT NOTHING WAS OWED — it is
      // equally what a full refund's OWN un-stage leaves behind. Which of the two this row is, is
      // decided by `reversalRecordVerdict`, never by the missing date on its own.
      // ACC-H12: A COSTED-ON-SHIPMENT REFUND WHOSE STAGING NEVER COMMITTED IS RE-STAGED, NOT DISMISSED.
      //
      // Such a refund owes its accounting (the flag is set at creation) while the order has no deferral stamp, so the
      // branch below would read "no deferral" as "nothing owed" and return success with no syncs, and the caller would
      // clear the flag over a COGS reversal that was never queued. The row's own witness tells the two apart exactly:
      // `NOT_STAGED` is written at INSERT and the staging transaction flips it to `STAGED` in the same commit that records
      // the syncs, so NOT_STAGED with no recorded syncs means staging demonstrably never committed; and an order with
      // no deferral stamp that still has a costed shipment can only have armed the flag for that reason (a full
      // refund's own un-stage writes STAGED). The reversal of a costed shipment is derived from the shipment's own
      // snapshots, which a deferral stamp is not needed for, so it is re-derived here, once, in this transaction.
      const costedOnlyRestage = !refund.order.revenueDeferredDate
        && refund.accountingRetrySyncs == null
        && refund.reversalStagingState === REVERSAL_STAGING_NOT_STAGED
        && ((await tx.shipment.count({ where: { orderId: refund.orderId, ...costPostedShipmentWhere(refund.order) } })) > 0
          || (refund.returnInTransit && !!refund.returnWarehouseId && !refund.chargeback && groupBWillCostDispatched(refund.order)
            && (await tx.shipment.count({ where: { orderId: refund.orderId, status: 'SHIPPED', shipmentJournalDate: null } })) > 0))
      if (!refund.order.revenueDeferredDate && !costedOnlyRestage) {
        // Re-staging is not the alternative on either branch below, and the omission is worth
        // stating: every reversal amount is derived from the stamps the un-stage removed. A re-stage
        // here would take no residue and record no refusal — a fabricated figure in place of a
        // missing one. (o3d-i0o6 r2: it would no longer also credit the lines' basis UNCAPPED, which
        // is what this note used to warn about — the cap is now derived from the proof and cannot be
        // absent — but a re-staged stamp is still an assertion nothing here can support.) Failing instead leaves
        // `accountingRetryRequired` set (nothing on this path clears it), so the refund keeps its
        // retry affordance and its standing reversal-evidence findings, and a human raises the
        // reversal from records that still exist.
        const recordVerdict = reversalRecordVerdict(refund)
        if (recordVerdict === 'staged-never-recorded') {
          return {
            success: false,
            error: withLedgerCheck('This refund\'s accounting reversals were staged but the record of them was never '
              + 'written, and the same staging cleared the order\'s revenue deferral — so no retry can '
              + 'derive them again. Raise the COGS/unearned/allocated-inventory reversals manually against '
              + 'the refund\'s own cost snapshots and reconcile the order, then clear this flag by hand.'),
          }
        }
        // -----------------------------------------------------------------------------------------
        // o3d-2sm1 (Codex r1): UNDECIDABLE REFUSES TOO, AND THE RISK THAT BUYS IS THE CHEAP ONE.
        //
        // Nothing spoke for this row's staging — it predates `reversalStagingState`, or it was
        // written by a binary that does not set it — so the database cannot say whether that
        // staging committed. The two errors available are not comparable:
        //
        //   Proceeding wrongly is IRREVERSIBLE. "Proceed" here does not re-derive anything — it
        //   returns success with an empty sync list, and `retryRefundAccounting` then writes
        //   `accountingRetryRequired: false` and `accountingRetrySyncs: DbNull`. That erases the
        //   only durable mark that this refund's accounting was ever unfinished, AND the bound of
        //   the invariant query that reports it. If the staging had in fact committed, the reversal
        //   is dropped exactly as it was dropped the first time, and nothing can find the row again.
        //
        //   Refusing wrongly is RECOVERABLE and cheap. It costs one operator the automatic clearing
        //   of a flag on a refund that owed nothing; the flag is still clearable by hand once the
        //   ledger has been checked, which is what the message asks for, and "nothing was owed" is
        //   named in it as a legitimate answer so the check is short.
        //
        // Asymmetric and irreversible against recoverable and cheap: fail closed, the standing
        // choice on this path since o3d-mrwu (absent data must not be read as a positive fact on an
        // irreversible path).
        //
        // THE SET IS NOT EMPTY, AND SAYING SO HONESTLY IS THE POINT. Every refund THIS build creates
        // carries a witness from birth, so it does not grow in normal operation. It does grow across
        // a release: the predecessor writes refunds into the migrated schema without the column, and
        // those rows arrive here. Worse, the predecessor's own retry never reaches this branch at
        // all — it reports success on the same row and its caller clears the flag, so a row it just
        // lost becomes unfindable. No rule on this table can stop that: three attempts at one are
        // recorded in the migration, and each needed a guarantee that spans a deploy window. Closing
        // it means stopping the predecessor before migrating, which is o3d-2sm1.1, not this file.
        if (recordVerdict === 'undecidable') {
          return {
            success: false,
            error: withLedgerCheck('This refund predates the record of whether its accounting reversals were staged, so '
              + 'nothing here can tell a reversal that was staged and lost from one that was never owed — '
              + 'and the order\'s revenue deferral is already gone either way, so no retry can derive it. '
              + 'Check whether a COGS/unearned/allocated-inventory reversal was posted for this refund: if '
              + 'it was not and one was due, raise it manually from the refund\'s own cost snapshots; if '
              + 'nothing was owed, clear this flag by hand. Retrying cannot decide it.'),
          }
        }
        const owed = await restockOwedRefundReturnTx(tx, refund, replayLines, isWaitingRefund(refund) ? refund.order : undefined)
        if (!owed.ok) return { success: false, error: owed.error }
        return {
          success: true,
          orderId: refund.orderId,
          refundId: refund.id,
          refundOrderRef: getSalesOrderReference(refund.order),
          accountingSyncs: [],
          returnedRows: owed.returnedRows,
        }
      }
      // Re-staging builds a fresh credit note from the same stored lines, so the fence applies
      // unconditionally here.
      if (postedTaxRefusal) return { success: false, error: postedTaxRefusal }

      const refundOrderRef = getSalesOrderReference(refund.order)
      // o3d-w00 #4: the persisted lineKind + tax snapshot, not a re-inference from productId — that
      // inference posts a monetary-only 'sale' line to the SHIPPING account on retry.
      const refundLines: CreatedRefundLine[] = replayLines
      // Refund classification comes from the orthogonal refundStatus now (the lifecycle
      // status is no longer set to REFUNDED on a full refund).
      const newStatus = refund.order.refundStatus === 'FULL' ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
      // A restock made late: the warehouse may have put some or all of the goods back since. Those arrivals are adopted (no second
      // stock-in, no COGS reversal of our own for them) and only the rest is booked in.
      let returnWarehouseId = refund.returnWarehouseId ?? undefined
      let restockRows: RefundReturnRow[] = []
      let adoptedRows: RefundReturnRow[] = []
      let partlyAdopted = false
      let raiseReclass: (() => Promise<unknown>) | undefined
      if (await refundRestockIsOwed(tx, refund)) {
        let owedRows: RefundReturnRow[] = []
        try {
          owedRows = await buildRefundFallbackReturnRows(tx, refund.orderId, refundLines, refund.id, { skipUnshipped: refund.externalRefundId != null })
        } catch (error) {
          if (!isRefundReturnSourceError(error)) throw error
        }
        const arrivals = await adoptArrivalsBeforeRestock(tx, {
          refundId: refund.id, orderId: refund.orderId, orderRef: refundOrderRef, creditNoteNumber: refund.creditNoteNumber, rows: owedRows, refundCreatedAt: refund.createdAt,
        })
        if (arrivals.kind !== 'none') raiseReclass = arrivals.raiseReclass
        if (arrivals.kind === 'adopted') returnWarehouseId = undefined
        else if (arrivals.kind === 'partial') {
          partlyAdopted = true
          restockRows = arrivals.rest
          adoptedRows = arrivals.adopted
        } else restockRows = owedRows
      }
      const staged = await stageRefundAccountingReversals(tx, {
        orderId: refund.orderId,
        orderRef: refundOrderRef,
        refundId: refund.id,
        refundLines,
        returnWarehouseId,
        restockRows,
        adoptedRows,
        returnInTransit: refund.returnInTransit,
        accountingSettings: input.accountingSettings,
        so: refund.order,
        newStatus,
        chargeback: refund.chargeback,
        activeConnector: input.activeAccountingConnector ?? null,
        ...(costedOnlyRestage ? { costedShipmentsOnly: true } : {}),
        holdUnearned: isRefundAwaitingPayment(refund),
        // Accounting off: nothing will ever post, so there is nothing to wait for. Sync merely switched off is not that:
        // the journal posts once it is on again.
        waitForUnsettledJournals: Boolean(input.accountingSettings.connector),
      })

      let returnedRows: Array<{ productId: string; sku: string; qty: number }> = []
      if (returnWarehouseId && !refund.chargeback) {
        const snapshotRows = staged.snapshotReturnRows ?? []
        let fallbackRows: RefundReturnRow[] = []
        if (partlyAdopted) fallbackRows = restockRows
        else {
          try {
            fallbackRows = await buildRefundFallbackReturnRows(tx, refund.orderId, refundLines, refund.id, {
              // o3d-zvec.21: the same rule the creation applied — a storefront refund never restocks (or
              // throws on) a line that did not ship. Its persisted external id is how creation chose it.
              skipUnshipped: refund.externalRefundId != null,
            })
          } catch (error) {
            // Staged rows alone restock exactly as before; only a refund with nothing staged needs the fallback.
            if (snapshotRows.length === 0 || !isRefundReturnSourceError(error)) throw error
          }
        }
        const reconciled = reconcileStagedAndFallbackReturnRows(snapshotRows, fallbackRows)
        if (snapshotRows.length > 0 && fallbackRows.length > 0 && !refund.returnInTransit) {
          await persistReturnCostSplit(tx, refund.id, reconciled.split)
        }
        // An in-transit refund's document lists the same reconciled rows a restock would book.
        const returnRows = reconciled.rows
        await persistReturnShipmentQty(tx, refund.id, returnRows)
        if (refund.returnInTransit) {
          // Value (or, for a refund this build created before the document moved into the refund transaction,
          // create) the document in THIS transaction, which also persists the re-staged syncs below. Idempotent
          // on the refund: a retry never creates a second document and never restocks.
          await settleReturnExpectationTx(tx, {
            refundId: refund.id,
            orderId: refund.orderId,
            creditNoteNumber: refund.creditNoteNumber,
            expectedWarehouseId: returnWarehouseId,
            rows: returnRows,
            transit: returnExpectationTransitLinkFromSyncs(staged.accountingSyncs),
          })
        } else {
          returnedRows = await applyReturnInboundStockTx(tx, {
            referenceType: 'SalesOrderRefund',
            referenceId: refund.id,
            warehouseId: returnWarehouseId,
            rows: returnRows,
            note: 'Refund return',
          })
        }
      }
      if (isRefundAwaitingPayment(refund)) await storeHeldUnearnedTx(tx, refund.id, staged.heldSyncs)
      await tx.salesOrderRefund.update({
        where: { id: refund.id },
        data: {
          accountingRetrySyncs: refundAccountingSyncsJson(staged.accountingSyncs),
          reversalStaged: stagedAReversal([...staged.accountingSyncs, ...staged.heldSyncs]),
        },
      })
      // bcz9.4: the COGS subledger row is recorded by queueRefundAccountingActions when
      // it queues these staged syncs, atomically with the COGS_REVERSAL sync.
      await raiseReclass?.()

      return {
        success: true,
        orderId: refund.orderId,
        refundId: refund.id,
        refundOrderRef,
        accountingSyncs: staged.accountingSyncs,
        returnedRows,
      }
    })
  } catch (error) {
    // Not a failure of the staging: it is waiting, and says so in its own words.
    const warning = error instanceof UnsettledJournalError ? error.message : accountingWarningMessage(error)
    // Only while the retry is still required: a second retry that lost the race must not flag a finished refund again.
    await client.salesOrderRefund.updateMany({
      where: { id: input.refundId, accountingRetryRequired: true },
      data: {
        accountingRetryRequired: true,
        accountingWarning: warning,
      },
    })
    return { success: false, error: warning, ...(error instanceof UnsettledJournalError ? { waiting: true as const } : {}) }
  }
}
