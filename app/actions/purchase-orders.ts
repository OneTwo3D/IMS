'use server'

import { warehouseLabel } from '@/lib/po-warehouse-labels'
import { claimDocumentNumber, mintCommittedDocumentNumber, retryWhenNumberTaken } from '@/lib/domain/numbering/mint'
import { businessDateYmd } from '@/lib/business-date'
import { supplierCreditNoteDocumentDay } from '@/lib/domain/accounting/document-date'
import { assertNoPendingDeletion, pendingDeletionError, PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { type MoneyLike, assertPoApprovedForSend, PoApprovalRequiredError, approvalSpendBase, CLEARED_APPROVAL, editInvalidatesApproval, evaluatePoApproval, PO_APPROVAL_FACTS_SELECT, PO_APPROVAL_SELF_MESSAGE, PO_APPROVAL_CREATOR_UNKNOWN_MESSAGE, PO_APPROVAL_STATUSES_OPEN_FOR_APPROVAL, PO_APPROVAL_THRESHOLD_SETTING_KEY, approverIsRequester, readApprovalThreshold, validateApprovalThresholdInput } from '@/lib/domain/purchasing/po-approval'
import { effectiveLineEta, parseLineEtaInput } from '@/lib/domain/purchasing/line-eta'
import { assertNoLiveAsnForReceipt, ManualReceiptRefusedByLiveAsnError } from '@/lib/domain/wms/po-receipt-asn-guard'
import { claimRequestId } from '@/lib/domain/inventory/request-claim'
import { manualReceiptKey, matchCommittedPoReceipt } from '@/lib/domain/purchasing/receipt-replay'
import { resolveLinesTaxRates, resolveWritableTaxRateIds } from '@/lib/tax/writable-tax-rate'
import { billTaxCodeDisagreementMessage, billTaxCodeDisagreements, inactiveBillRatesMessage, inactiveOrderRateMessage, inactiveOrderRateName, resolveOrderRateTaxCode, type OrderRateCandidate } from '@/lib/domain/purchasing/order-rate-tax-code'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { purchaseBillNotSavedRefusal, purchaseDocumentTaxTypeRefusal } from '@/lib/domain/accounting/purchase-document-tax-types'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { purchaseFxBillWriterShadowed } from '@/lib/domain/purchasing/purchase-event-fx-switch-on'
import {
  MarginBlockedError,
  assessGuardLines,
  decideGuard,
  loadMarginGuardContext,
  recordMarginOverride,
  loadMarginGuardContextUnderLock,
  type GuardLineAssessment,
} from '@/lib/domain/purchasing/margin-threshold-guard'
import { runPostCommit } from '@/lib/domain/post-commit'
import { queueEmail } from '@/lib/email-outbox'
import { getRfqQueueData, RFQ_EMAIL_KIND, RFQ_EMAIL_REFERENCE_TYPE } from '@/lib/rfq-email'
import { getPurchaseOrderQueueData, isPurchaseOrderEmailEnabled, savePurchaseOrderEmailEnabled, PURCHASE_ORDER_EMAIL_KIND, PURCHASE_ORDER_EMAIL_REFERENCE_TYPE } from '@/lib/purchase-order-email'
import { runPoSend, type PoSendResult } from '@/lib/domain/purchasing/po-document'
import { requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { withholdPoDetailCosts, withholdPoRowCosts } from '@/lib/domain/purchasing/po-cost-visibility'
import { findLiveAsnBlocks } from '@/lib/domain/wms/po-receipt-asn-guard'
import { foldRetiredAsnCreditIntoPurchaseOrder, lockRetiredAsnCreditRows } from '@/lib/domain/wms/retired-asn-credit-fold'
// o3d-6nd55 r3: parent-then-children in one call, so no writer of these tables can invert the
// order the WMS alignment relies on. See that module's census of every writer.
import {
  LandedCostScopeRacedError,
  lockLandedCostRevaluationScope,
  lockPurchaseOrders,
  lockPurchaseOrdersWithCostRows,
} from '@/lib/domain/wms/transfer-asn-lock-order'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { queueAccountingSync, queueAccountingSyncTx, readStockReceiptAccountsTx, getAccountingSettings, getAccountingSettingsFor, getActiveAccountingConnectorInfo, isAccountingSyncTypeEnabledFor, listAccountingBankAccounts, listAccountingBankAccountsWithChart, asRoutableAccountingConnector, accountingPostingVerdictForChart, type AccountingBankAccount } from '@/lib/accounting'
import { isShadowedOutcome, postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { multiComponentTaxRateNames } from '@/lib/accounting/multi-component-warning'
import { enqueueStockSync } from '@/lib/shopping'
import { returnCreditNotice } from '@/lib/domain/purchasing/return-credit-notice'
import { repeatedReturnAnswer, writePendingReturnReports } from '@/lib/domain/purchasing/return-reports'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { reconcilePegsForPoLineRewrite, recordPegsRemovedWithLines } from '@/lib/domain/sales/peg-service'
import { createCostLayer } from '@/lib/cost-layers'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
// o3d-papk: "how much of this line is still to come" is `qty - LANDED`, not `qty - qtyReceived`. The WMS
// alignment lands units by crediting wms_asn_line_maps.qtyAccountedViaSnapshot and never writes qtyReceived.
import {
  derivePurchaseOrderReceiptStatus,
  purchaseOrderOrderedGoodsIn,
  hasPoOutstandingQty,
  loadPurchaseOrderLineLandedQty,
  loadPurchaseOrderLineOutstandingQty,
  requirePoLineLandedQty,
  requirePoLineOutstandingQty,
  purchaseOrderLineRemainder,
  purchaseOrderLineRemainderNumber,
  purchaseOrderLineKeptQty,
  purchaseOrderLineOrdinaryLandedQty,
  purchaseOrderLineCreditableReturnedQty,
  type PoLineQty,
  resolvePurchaseOrderLineOutstandingQty,
  purchaseOrderLineAwaitingReplacementQty,
  type PurchaseOrderLineLandedQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { isShortNoteOver, loadCurrentShortNotes } from '@/lib/domain/purchasing/po-line-short-note'
import { isPurchasableProductStatus } from '@/lib/products/lifecycle'
import { SYSTEM_IMPORT, withSystemActor, type SystemImportContext } from '@/lib/first-load/apply/system-import-capability'
import { updatePreferredSuppliersForPlacedPurchaseOrder } from '@/lib/domain/purchasing/preferred-supplier'
import { applyHeaderOrderDiscount } from '@/lib/domain/purchasing/order-discount'
import { calcLineTotals } from '@/lib/domain/purchasing/line-totals'
import {
  resolvedTaxRateFromProfile,
  taxRateProfileSelect,
  type ResolvedTaxRate,
} from '@/lib/tax/resolve-rate'
import { getBaseCurrencyCode, resolveBaseCurrencyCode } from '@/lib/base-currency'
import { cancelPurchaseOrderAction } from '@/lib/domain/purchasing/cancel-purchase-order-action'
import { resolvePurchaseOrderFxRateToBase } from '@/lib/domain/purchasing/purchase-order-fx'
import { validateRecordSupplierCreditNote, buildSupplierCreditNoteSyncPayload, resolveSupplierCreditNoteTaxType, resolveSupplierCreditNoteTransitBase, SUPPLIER_CREDIT_NOTE_MIXED_VAT_MESSAGE, SUPPLIER_RETURN_CREDIT_MIXED_VAT_MESSAGE, SUPPLIER_CREDIT_NOTE_REVERSE_CHARGE_EXCEEDS_MESSAGE, SUPPLIER_CREDIT_NOTE_REVERSE_CHARGE_INEXACT_MESSAGE, SupplierCreditNoteEnqueueDeclined, SupplierCreditNoteChangedWhilePosting, supplierCreditDraftRemedy, planReverseChargeSupplierCredit, billNetPayable, creditedPortionLines } from '@/lib/domain/purchasing/supplier-credit-note'
import { CREDIT_CAP_BILL_SELECT, PurchaseBillBelowPostedCreditError, exceedsCreditRoom, postedSupplierCreditForeign, supplierCreditCeilingForeign } from '@/lib/domain/purchasing/supplier-credit-cap'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { receiptJournalAmount } from '@/lib/domain/accounting/receipt-journal-amount'
import { recordGrirBill, recordGrirBillEdit, recordGrirReceipt, recordGrirReplacementReceipt, recordGrirReturnCreditNote, recordGrirShortRefundCredit, returnCreditAllocation, returnCreditScope } from '@/lib/domain/accounting/grir-subledger-movement'
import { settlementStatus, type PaymentSyncRow, type SettlementVerdict } from '@/lib/domain/accounting/settlement-status'
import { readPayloadRegisteredAmount } from '@/lib/domain/accounting/registered-amount'
import {
  billPaymentEnqueueDeclinedMessage,
  billPaymentRefusalMessage,
  BillPaymentEnqueueDeclined,
  BillPaymentSupersessionRollback,
  markBillPaidSupersedingStaleRegistrations,
} from '@/lib/domain/accounting/payment-reversal'
import {
  rebasePurchaseOrderStoredBaseAmounts,
  type PurchaseOrderFxRebaseDb,
} from '@/lib/domain/purchasing/purchase-order-fx-rebase'
import {
  assertPurchaseInvoiceEditable,
  buildPurchaseInvoiceAccountingPayload,
  buildPurchaseInvoiceUpdateIdempotencyKey,
  billLineTaxTreatments,
  bookedTaxFromLine,
  calculatePurchaseInvoice,
  legacyTreatmentsReproduceBillTax,
  LEGACY_BILL_TAX_AMBIGUOUS_MESSAGE,
  PurchaseBillTaxRefusal,
  snapshotColumnsFor,
  PurchaseInvoiceInputsChangedError,
  assertPurchaseInvoiceInputsUnchanged,
  PO_BILLED_FIGURES_EDIT_MESSAGE,
  dateKey,
  hasPurchaseInvoiceEditChanges,
  optionalText,
  purchaseInvoiceLineChangeSnapshot,
  validatePurchaseInvoiceLineLimits,
  withSupplierCreditUnits,
  type PurchaseInvoiceInputLine,
} from '@/lib/domain/purchasing/purchase-invoice-edit'
import {
  assertNoDuplicateSupplierBill,
  DuplicateSupplierInvoiceNumberError,
  normalizeSupplierInvoiceNumber,
  PurchaseBillStatusRefusal,
  purchaseOrderBillStatusRefusal,
} from '@/lib/domain/purchasing/bill-guards'
import { maybeQueuePurchaseInvoiceUpdate, purchaseInvoiceUpdateIsOwed, purchaseInvoiceUpdatePostingKey } from '@/lib/domain/purchasing/purchase-invoice-update-sync'
import {
  billChangedSinceRead,
  type BillEditSnapshot,
  PurchaseBillEditedMeanwhileError,
  PurchaseBillFirstPostingInFlightError,
  refreshPendingPurchaseInvoiceCreate,
} from '@/lib/domain/purchasing/purchase-invoice-pending-create-refresh'
import { retiredTaxCodesInPayload } from '@/lib/tax/retired-tax-code-guard'
import { randomUUID } from 'node:crypto'
import {
  computeLandedCostForPendingLines,
  CONTRIBUTING_LANDED_COST_LINK_WHERE,
  freightPoContributesLandedCost,
  logLandedCostCreditFloorActivities,
  queueLandedCostAdjustmentJournals,
  readLandedCostChartBeforeTx,
  tryReadLandedCostChartBeforeTx,
  recalculateLandedCosts,
} from '@/lib/domain/purchasing/landed-cost-service'
import { headerDiscountFactorForPo, unabsorbedBaseForQty } from '@/lib/domain/purchasing/landed-cost-allocation'
import { LandedFloorCogsRefusal, readLandedFloorCogsEnabled, reconcileLandedFloorCogsTx, reportLandedFloorCogsResults, type LandedFloorCogsResult } from '@/lib/domain/purchasing/landed-floor-cogs'
import {
  isPurchaseFxRefusalError, markPurchaseFxLockUsed, preparePurchaseReceiptFx, purchaseFxLayerFields, readPurchaseOrderPrepaymentOnDemand, PURCHASE_FX_SOURCE_FX_TABLE,
  reportPurchaseFxFallback, resolveReceiptFxValuation,
  type OnDemandPrepaymentResult, type PrepaymentChecks,
} from '@/lib/domain/purchasing/purchase-receipt-fx'
import {
  billCreditRate, billIsFxManaged, markPurchaseFxLockUsedByBill, planCreditPpvSplit, returnCreditPpvByLine, purchaseFxOrderHasHistory, resolveNoBillCreditFxRate, purchasePriceVarianceAccount, reconcilePurchaseBillFx, reportPurchaseFxVarianceNotQueued, resolveBillFxRate, sameBillFxRate,
  stockUnitsForeign, NO_BILL_FX_RECONCILE, type PurchaseBillFxReconcileResult,
} from '@/lib/domain/purchasing/purchase-bill-fx'
import {
  assertFreightTotalNotNegative,
  buildFreightCostLineRows,
  FREIGHT_COST_KINDS,
  CreateFreightPoInputSchema,
  FREIGHT_NET_CREDIT_MESSAGE,
  FreightEditRefusedError,
  FreightNetCreditError,
  freightTotalIsNegative,
  planFreightCostLineEdit,
  assertFreightEditNotStale,
  freightCostLinesFingerprint,
  resolveFreightEditTaxRate,
  FreightCostLinesSchema,
  type CreateFreightPoInput as CreateFreightPoInputShape,
  type FreightCostLineInput as FreightCostLineInputShape,
} from '@/lib/domain/purchasing/freight-cost-lines'
import { linkedFreightOrderIds, receiveCompletedFreightForGoodsOrders, receiveCompletedFreightOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import { creditedUnitsOfLine, orderCreditUnits, parseReturnedUnits } from '@/lib/domain/purchasing/credited-units'
import { returnCreditAtOwnVat, returnCreditPieces } from '@/lib/domain/purchasing/return-credit-note'
import { reworkReturnDraft, returnDraftOverCredit } from '@/lib/domain/purchasing/return-credit-recalculate'
import { inFreshTransaction, lockOrderAndLinkedFreight } from '@/lib/domain/purchasing/po-line-short-closing'
import { assertOneCreditTreatment, deleteReplacedDrafts, pointPiecesAtNote, readLinkablePieces, shortCreditMismatch } from '@/lib/domain/purchasing/po-short-credit-link'
import { PoShortClosingRefusal } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { DISCARDED_NOTE_REPEAT } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { closedUnitsCreditQuestion, closedUnitsHint, isDraftedByClosing, isShortClosingCredit, unitsNetBase, shortCreditLineNets, shortClosingBillRefusal, shortCreditAllocation, shortCreditNetShares, shortPiecesFingerprint, SHORT_CLOSING_CREDIT_SELECT, SHORT_CREDIT_PIECES } from '@/lib/domain/purchasing/short-closing-credit'
import { describeFlooredLandedCredit, type FlooredLandedCreditEntry } from '@/lib/domain/purchasing/landed-cost-floor-text'
import { logFlooredLandedCredit } from '@/lib/domain/purchasing/landed-cost-floor-activity'
import type { CancelPurchaseOrderResult } from '@/lib/domain/purchasing/cancellation-service'
import {
  isPurchaseOrderEditableStatus,
  normaliseCostLinesForCompare,
  billedClosingPriceRefusal,
  headerDiscountAmendRefusal,
  planLineAmend,
  PO_COST_LINES_PART_RECEIVED_MESSAGE,
  PO_EDIT_REFUSED_STATUS_MESSAGE,
  readPoEditFacts,
  scaleLineDiscountForQty,
  unitCostMatchesStored,
  type PoEditFacts,
} from '@/lib/domain/purchasing/po-edit-plan'
import {
  describeBilledAhead,
  describeRetireOutcome,
  isClosedShort,
  retirePurchaseOrderLocked,
  settleCloseShortRevaluation,
  type RetireOutcome,
} from '@/lib/domain/purchasing/po-close-short'
import { loadReplacementRows, markReplacementRowReplaced } from '@/lib/domain/purchasing/replacement-receipt'
import { drawFromReplacementRows, openReplacementQty, splitReceiptQuantity, type ReplacementDraw } from '@/lib/domain/purchasing/replacement-value'
import { assertFinitePurchaseReceiptUnitCost } from '@/lib/domain/purchasing/purchase-receipt-cost'
import { sumReceiptQtyByPoLine } from '@/lib/domain/purchasing/receipt-quantities'
import { billNetPayableBase, billNetPayableForeign } from '@/lib/domain/purchasing/bill-net-payable'
import {
  finishPurchaseReturn,
  logPurchaseReturnBooked,
  matchPurchaseReturnSubmit,
  PURCHASE_RETURN_KEY_REUSED_MESSAGE,
  PURCHASE_RETURN_TX_OPTIONS,
  RETURNABLE_PO_STATUSES,
  repeatPurchaseReturnStockFollowUps,
  returnPurchaseOrderInTx,
  type ReturnLineInput,
} from '@/lib/domain/purchasing/purchase-return'
import { convertReplacementToCreditInTx, ReplacementConversionRefusal } from '@/lib/domain/purchasing/replacement-conversion'
import { findDivergentReceiptLines } from '@/lib/domain/purchasing/receipt-warehouse-divergence'
import { checkReceiptLocations, refuseRestrictedDestination } from '@/lib/domain/purchasing/po-warehouse-eligibility'
import {
  validateLinkedFreightReceiptStatus,
  validatePurchaseOrderStatusTransition,
  validatePurchaseReceiptStatusUpdate,
} from '@/lib/domain/workflows/action-guards'
import {
  buildRealisedFxJournal,
  computeRealisedFx,
  getRealisedFxAccounts,
  describeFxRefusal,
  resolveSettlementFxRateToBase,
  explicitSettlementInstant,
  settlementAsOfFromInput,
} from '@/lib/accounting-fx'
import { isMissingFxRateError } from '@/lib/currencies/fx-lookup'
import { fxRateChangedMessage } from '@/lib/currencies/form-fx-rate'
import { isMissingStoredFxRateError, resolveStoredFxRateToBase } from '@/lib/currencies/stored-document-rate'
import { Prisma } from '@/app/generated/prisma/client'
import {
  ORDER_LIST_PAGE_SIZE, isShortListQuery, PO_STATUSES, buildListPage, buildPurchaseOrderListWhere, buildPurchaseOrderListOrderBy, normalisePoSort, normaliseListQuery,
  normalisePage, normaliseStatuses, poListHidesArchived, type ListPage, type PoListFilter,
} from '@/lib/domain/lists/order-list-query'
import { addMoney, multiplyMoney, roundMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'
import {
  buildStockMovementValueFields,
} from '@/lib/domain/inventory/stock-movement-value'

const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PoStatus = 'DRAFT' | 'RFQ_SENT' | 'QUOTE_RECEIVED' | 'PO_SENT' | 'SHIPPED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CLOSED' | 'INVOICED' | 'PARTIALLY_RETURNED' | 'RETURNED' | 'CANCELLED'

/** The internal remark on a PO line: trimmed, blank is none, capped at the length the form allows. Never sent to the supplier. */
const PO_LINE_NOTES_MAX_LENGTH = 2000
function normalizePoLineNotes(value: string | null | undefined): string | null {
  const text = value?.trim()
  return text ? text.slice(0, PO_LINE_NOTES_MAX_LENGTH) : null
}

export type PoLineRow = {
  /** The supplier's quoted answer for this line; show it only when the order carries `supplierQuote`. */
  supplierQuoteLine?: { requestedQty: number; quotedQty: number; note: string | null } | null
  id: string
  productId: string
  sku: string
  productName: string
  imageUrl: string | null
  /** Product.barcode; null when the variant has none (the page shows an empty cell). */
  barcode: string | null
  description: string | null
  /** Internal per-line remark. Never printed on the supplier PO PDF or sent in the supplier email. */
  notes: string | null
  qty: number
  unitCostForeign: number
  unitCostBase: number
  discountStr: string | null
  discountAmount: number
  totalForeign: number
  totalBase: number
  qtyReceived: number
  qtyBilled: number
  purchaseUnitId: string | null
  purchaseUnitName: string | null
  purchaseUnitStockName: string | null
  purchaseUnitQty: number | null
  qtyReturned: number
  grossUnitCostBase: number // unitCostBase + landed cost per unit
  qtyArrived: number    // landed: qtyReceived plus units the warehouse stock sync booked in that are not on it yet
  qtyNotArrived: number // ordered less arrived, never negative, whatever the order's status
  qtyToReceive: number  // what a receipt will accept: qtyNotArrived, and 0 on a cancelled or closed order
  qtyRemaining: number  // qtyReceived - qtyReturned (net on hand)
  qtyReopened: number   // returned units the supplier is to replace
  qtyReplaced: number   // of those, how many have arrived again
  qtyClosedShort: number  // units closed as never arriving
  qtyClosedBilled: number // of those, the units the supplier had billed
  qtyKept: number       // what the supplier may bill (purchaseOrderLineKeptQty)
  qtyOrdinaryReceived: number    // received, replacements left out
  qtyCreditableReturned: number  // returned units the supplier is to credit
  qtyCredited: number            // of those, the units a POSTED supplier credit note records (no longer counted as billed)
  qtyAwaitingReplacement: number // replacements still to arrive (part of qtyToReceive); 0 on a cancelled or closed order
  qtyToAnnounce: number          // ordered units still to come: what a warehouse notice (ASN) sends, never replacements
  sortOrder: number
  /** The line's own estimated delivery (ISO), or null when it inherits the order's. */
  expectedDelivery: string | null
  /** Line date, else the order's date (lib/domain/purchasing/line-eta.ts). */
  effectiveDelivery: string | null
  /** Per-line tax rate id (the order/supplier rate, or a per-line override). */
  taxRateId: string | null
  /** Per-line effective rate percentage (0..1). Null when no per-line rate. */
  taxRatePercent: number | null
  /** Short label for the rate (e.g. "REDUCED 5%"). Null when no per-line rate. */
  taxRateName: string | null
  /** "Coming later", noted from the handheld scanner; only while something is outstanding. Set by getPurchaseOrder. */
  comingLater?: { qty: string; note: string | null; at: string; by: string } | null
}

export type PoRow = {
  supplierQuote?: { requestedDelivery: string | null; shippingMethod: string | null; notes: string | null } | null
  id: string
  reference: string
  type: 'GOODS' | 'FREIGHT'
  status: PoStatus
  /// Hidden from the default list by data retention; still searchable.
  archived: boolean
  supplierId: string
  supplierName: string
  supplierPrepaid: boolean
  currency: string
  fxRateToBase: number
  subtotalForeign: number
  subtotalBase: number
  taxRateName: string | null
  taxRatePercent: number | null
  taxForeign: number
  taxBase: number
  totalForeign: number
  totalBase: number
  directFreightForeign: number
  directFreightBase: number
  /** The VAT convention the order's prices and header discount were entered in (gross when true). */
  pricesIncludeVat: boolean
  orderDiscountStr: string | null
  orderDiscountForeign: number
  landedCostMethod: string
  destinationWarehouseId: string | null
  destinationWarehouseName: string | null
  supplierRef: string | null
  expectedDelivery: string | null
  notes: string | null
  internalNotes: string | null
  createdAt: string
  updatedAt: string
  lineCount: number
  // Derived flags for multi-status display
  isInvoiced: boolean
  invoiceCount: number
  isPartiallyReturned: boolean
  isFullyReturned: boolean
  trackingNumber: string | null
  shippingProvider: string | null
  skipPreferredSupplierUpdate: boolean
  /** The user who created the order; null for imported and older orders. */
  createdById: string | null
  /** NOT_REQUIRED: no gate applies. AWAITING: needs approval before it can be sent. APPROVED: approved and still covered. */
  approvalState: 'NOT_REQUIRED' | 'AWAITING' | 'APPROVED'
  approvedAt: string | null
  approvedById: string | null
  /** Filled by the detail read only. */
  approvedByName: string | null
  /** True when the caller lacks inventory.prices (Warehouse, Read-only): every money figure on this order was withheld on the server and reads 0. */
  costsHidden: boolean
}

export type PoReturn = {
  id: string
  reference: string | null
  reason: string | null
  notes: string | null
  returnedAt: string
  /** Null on a return booked before shipping was recorded. */
  state: 'AWAITING_SHIPMENT' | 'SHIPPED' | null
  /** Units of this return still awaited as a replacement; 0 for a credit return. */
  awaitingReplacement: number
  /** Units of this return the supplier is to credit instead of replacing. */
  creditedInstead: number
  shippedAt: string | null
  carrier: string | null
  trackingNumber: string | null
  lines: {
    id: string
    poLineId: string
    productId: string
    sku: string
    productName: string
    qtyReturned: number
    warehouseId: string | null
    warehouseName: string | null
  }[]
}

export type SupplierCreditNoteRow = {
  id: string
  creditNoteNumber: string | null
  reference: string | null
  amountForeign: number
  currency: string
  reason: string | null
  status: string
  isReturnGenerated: boolean
  /** Drafted by closing missing units: it goes away by undoing that closing, not by Discard. */
  isForClosedUnits: boolean
  /** IMS drafted it for the closing, so it cannot be discarded on its own. */
  isDraftedByClosing: boolean
  accountingCreditNoteId: string | null
  recordedAt: string
  postedAt: string | null
}

export type PoDetail = PoRow & {
  /** Dates and the creator's name for the order's timeline (display only; null when not recorded). */
  rfqSentAt: string | null
  poSentAt: string | null
  receivedAt: string | null
  createdByName: string | null
  lines: PoLineRow[]
  receipts: {
    id: string
    reference: string | null
    receivedAt: string
    notes: string | null
    lines: {
      id: string
      poLineId: string
      productId: string
      sku: string
      productName: string
      qtyReceived: number
      warehouseId: string | null
      warehouseName: string | null
    }[]
  }[]
  returns: PoReturn[]
  invoices: InvoiceRow[]
  supplierCreditNotes: SupplierCreditNoteRow[]
  freightCostLinesFingerprint: string
  freightCostLines: { id: string; description: string; amountForeign: number; amountBase: number; amountBilled: number; vatable: boolean; distributionMethod: string; kind: 'SHIPPING' | null }[]
  linkedFreightPos: {
    linkId: string
    method: string
    freightPo: {
      id: string
      reference: string
      supplierName: string
      totalForeign: number
      totalBase: number
      costLines: { description: string; amountBase: number; distributionMethod: string }[]
    }
  }[]
  totalLandedCostBase: number
  /**
   * Lines whose gross unit cost the zero floor held at 0.00 because a negative landed cost was larger than
   * the goods cost (computed for the ORDERED qty; read-only, nothing is written). `message` is the one
   * shared sentence from describeFlooredLandedCredit.
   */
  landedCostFloors: { lineId: string; sku: string; unflooredGrossUnitCostBase: number; unabsorbedBase: number; message: string }[]
  linkedPrimaryPos: { id: string; reference: string; supplierName: string; totalBase: number }[]
}

export type PoLineInput = {
  /** The id of the existing order line this row edits. Omitted for a new line. Used by an in-place amend (the order has had goods, a bill or an ASN). */
  poLineId?: string | null
  productId: string
  sku: string
  productName: string
  description?: string
  /** Internal remark on this line (never sent to the supplier). Omitted = keep the stored note on an existing line; blank clears it. */
  notes?: string | null
  qty: number // stock units
  purchaseUnitId?: string
  purchaseUnitQty?: number // qty in purchase units
  unitCostForeign: number // user-entered cost per stock unit (gross if pricesIncludeVat, else net) — pre-discount
  sortOrder?: number
  /** Optional estimated delivery for this line (YYYY-MM-DD). Blank/omitted = inherit the order's date. */
  expectedDelivery?: string | null
  /**
   * Optional manual override of the tax rate for this line. When null/omitted
   * the line takes the order/supplier rate (the PO's order-level tax rate).
   */
  taxRateId?: string | null
  /** Original user input for the per-line discount, e.g. "5%" or "2.50". */
  discountStr?: string | null
  /**
   * Per-line discount amount in the order's foreign currency, in the same
   * tax convention as `unitCostForeign` (gross when `pricesIncludeVat`, else
   * net). Stored as entered; subtracted from the line total before VAT
   * extraction on the server.
   */
  discountAmount?: number
}

export type CreatePoInput = {
  reference?: string
  supplierId: string
  currency: string
  /**
   * The instant the order's exchange rate is looked up at. Honoured ONLY for a system import (the first-load apply runner, which prices an order at the END of its created
   * day); every other caller gets "now". There is NO rate input: an order's rate is always the central fx_rates rate (lib/domain/purchasing/purchase-order-fx.ts).
   */
  fxRateAsOf?: Date
  /** A GUARD, never a source: the rate a caller already checked. If the table rate resolved at write time is not exactly this, the order is refused and nothing is written. */
  expectedFxRate?: number
  destinationWarehouseId?: string
  supplierRef?: string
  expectedDelivery?: string
  notes?: string
  internalNotes?: string
  skipPreferredSupplierUpdate?: boolean
  pricesIncludeVat: boolean
  taxRateId?: string
  taxRateName?: string
  taxRateValue?: number // e.g. 0.20 for 20%
  additionalCosts?: { description: string; amountForeign: number; vatable: boolean; distributionMethod: string; /** SHIPPING tags the buyer's shipping estimate (a supplier-quoted shipping replaces it). */ kind?: 'SHIPPING' | null }[]
  /** Original user input for the order-level discount, e.g. "10%" or "50.00". */
  orderDiscountStr?: string | null
  /**
   * Computed order-level discount in the order's foreign currency, in the
   * same tax convention as line `unitCostForeign` (gross when
   * `pricesIncludeVat`, else net). Applied after per-line discounts.
   */
  orderDiscountForeign?: number
  /** Why a line below the minimum gross margin is being saved anyway. Honoured only in block mode and only for a user holding inventory.prices; recorded on the order. */
  marginOverrideNote?: string
  lines: PoLineInput[]
}

export type ReceiptLineInput = {
  poLineId: string
  qtyReceived: number
  warehouseId: string
}

// rf0l: validate every receipt line before it can drive a cost layer / stock
// level. qtyReceived must be a finite, positive number (no NaN/Infinity, no
// negatives); the write path additionally rounds it to the 6dp engine scale.
const ReceiptLineInputSchema = z.object({
  poLineId: z.string().min(1, 'poLineId is required'),
  warehouseId: z.string().min(1, 'Warehouse is required for each line'),
  qtyReceived: z
    .number()
    .refine(Number.isFinite, 'qtyReceived must be a finite number')
    .gt(0, 'qtyReceived must be greater than 0'),
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The next purchase order reference, from the purchase order pattern (Settings → Company → Numbering). Call it inside the
 * transaction that writes the order: a counter pattern holds its row lock until that transaction ends. The configured
 * prefix is only what the default pattern starts with.
 */
async function makeReference(poPrefix: string): Promise<string> {
  return mintCommittedDocumentNumber((run) => db.$transaction(run), 'purchase_order', { fallbackPrefix: poPrefix })
}

/** The prefix the default purchase order pattern starts with. Read BEFORE a transaction opens: it takes a second connection. */
async function readPoPrefix(): Promise<string> {
  const { getNumberingFormats } = await import('./company')
  return (await getNumberingFormats()).po_prefix
}

const PO_SELECT = {
  id: true,
  archived: true,
  reference: true,
  type: true,
  status: true,
  supplierId: true,
  currency: true,
  fxRateToBase: true,
  subtotalForeign: true,
  subtotalBase: true,
  taxRateName: true,
  taxRatePercent: true,
  pricesIncludeVat: true,
  taxForeign: true,
  taxBase: true,
  totalForeign: true,
  totalBase: true,
  directFreightForeign: true,
  directFreightBase: true,
  discountStr: true,
  discountAmount: true,
  landedCostMethod: true,
  destinationWarehouseId: true,
  trackingNumber: true,
  shippingProvider: true,
  supplierRef: true,
  expectedDelivery: true,
  notes: true,
  internalNotes: true,
  supplierQuoteSupplierId: true,
  supplierQuotedAt: true,
  supplierRequestedDelivery: true,
  supplierQuoteShippingMethod: true,
  supplierQuoteNotes: true,
  skipPreferredSupplierUpdate: true,
  createdById: true,
  approvedById: true,
  approvedAt: true,
  approvedTotalBase: true,
  approvedSupplierId: true,
  approvedCurrency: true,
  createdAt: true,
  updatedAt: true,
  supplier: { select: { id: true, name: true, prepaid: true } },
  destinationWarehouse: { select: { id: true, name: true } },
  lines: {
    select: {
      id: true,
      productId: true,
      description: true,
      notes: true,
      supplierRequestedQty: true,
      supplierQuotedQty: true,
      supplierQuoteNote: true,
      qty: true,
      unitCostForeign: true,
      unitCostBase: true,
      discountStr: true,
      discountAmount: true,
      totalForeign: true,
      totalBase: true,
      purchaseUnitId: true,
      purchaseUnitQty: true,
      purchaseUnit: { select: { name: true, abbreviation: true, conversionFactor: true, stockUnitName: true } },
      qtyReceived: true,
      qtyReturned: true,
      qtyReopened: true,
      qtyReplaced: true,
      qtyClosedShort: true,
      qtyClosedBilled: true,
      sortOrder: true,
      expectedDelivery: true,
      taxRateId: true,
      taxRate: { select: { id: true, name: true, rate: true, taxCategory: true } },
      landedUnitCostBase: true,
      product: { select: { sku: true, name: true, imageUrl: true, barcode: true, weight: true, parent: { select: { imageUrl: true } } } },
    },
    orderBy: { sortOrder: 'asc' as const },
  },
  _count: { select: { invoices: true, returns: true } },
} as const

function mapPoRow(po: {
  archived: boolean
  id: string
  reference: string
  type: string
  status: string
  supplierId: string
  currency: string
  fxRateToBase: unknown
  subtotalForeign: unknown
  subtotalBase: unknown
  taxRateName: string | null
  taxRatePercent: unknown
  taxForeign: unknown
  taxBase: unknown
  totalForeign: unknown
  totalBase: unknown
  pricesIncludeVat: boolean
  directFreightForeign: unknown
  directFreightBase: unknown
  discountStr: string | null
  discountAmount: unknown
  landedCostMethod: string
  destinationWarehouseId: string | null
  supplierRef: string | null
  expectedDelivery: Date | null
  notes: string | null
  internalNotes: string | null
  supplierQuoteSupplierId?: string | null
  supplierQuotedAt?: Date | null
  supplierRequestedDelivery?: Date | null
  supplierQuoteShippingMethod?: string | null
  supplierQuoteNotes?: string | null
  skipPreferredSupplierUpdate: boolean
  createdById: string | null
  approvedById: string | null
  approvedAt: Date | null
  approvedTotalBase: unknown
  approvedSupplierId: string | null
  approvedCurrency: string | null
  createdAt: Date
  updatedAt: Date
  trackingNumber: string | null
  shippingProvider: string | null
  supplier: { name: string; prepaid: boolean }
  destinationWarehouse: { name: string } | null
  lines: { id: string; qtyReceived: unknown; qtyReturned: unknown; qtyReopened: unknown; qtyReplaced: unknown; qtyClosedShort: unknown; qtyClosedBilled: unknown }[]
  _count: { invoices: number; returns: number }
}, approvalThreshold: Prisma.Decimal | null = null): PoRow {
  const approval = evaluatePoApproval({
    type: po.type, supplierId: po.supplierId, currency: po.currency, totalBase: po.totalBase as MoneyLike, taxBase: po.taxBase as MoneyLike,
    approvedAt: po.approvedAt, approvedTotalBase: po.approvedTotalBase as MoneyLike | null, approvedSupplierId: po.approvedSupplierId, approvedCurrency: po.approvedCurrency,
  }, approvalThreshold)
  const anyReturned = po.lines.some((l) => Number(l.qtyReturned) > 0)
  // Goods awaited from the supplier mean the order is not "all returned", whatever came back.
  const allReturned = po.lines.length > 0 && po.lines.every(
    (l) => Number(l.qtyReceived) > 0 && Number(l.qtyReturned) >= Number(l.qtyReceived)
      && purchaseOrderLineAwaitingReplacementQty({ qtyReopened: Number(l.qtyReopened), qtyReplaced: Number(l.qtyReplaced) }).lte(0),
  )
  return {
    id: po.id,
    reference: po.reference,
    type: po.type as 'GOODS' | 'FREIGHT',
    status: po.status as PoStatus,
    archived: po.archived,
    supplierId: po.supplierId,
    supplierName: po.supplier.name,
    supplierPrepaid: po.supplier.prepaid,
    currency: po.currency,
    fxRateToBase: Number(po.fxRateToBase),
    subtotalForeign: Number(po.subtotalForeign),
    subtotalBase: Number(po.subtotalBase),
    taxRateName: po.taxRateName,
    taxRatePercent: po.taxRatePercent != null ? Number(po.taxRatePercent) : null,
    taxForeign: Number(po.taxForeign),
    taxBase: Number(po.taxBase),
    totalForeign: Number(po.totalForeign),
    totalBase: Number(po.totalBase),
    directFreightForeign: Number(po.directFreightForeign),
    directFreightBase: Number(po.directFreightBase),
    pricesIncludeVat: po.pricesIncludeVat,
    orderDiscountStr: po.discountStr,
    orderDiscountForeign: Number(po.discountAmount ?? 0),
    landedCostMethod: po.landedCostMethod as string,
    destinationWarehouseId: po.destinationWarehouseId,
    destinationWarehouseName: po.destinationWarehouse?.name ?? null,
    supplierRef: po.supplierRef,
    expectedDelivery: po.expectedDelivery?.toISOString() ?? null,
    notes: po.notes,
    internalNotes: po.internalNotes,
    // Only the current supplier's quote: after a reassignment the earlier supplier's answer is not this order's.
    supplierQuote: po.supplierQuotedAt && po.supplierQuoteSupplierId === po.supplierId
      ? {
          requestedDelivery: po.supplierRequestedDelivery?.toISOString() ?? null,
          shippingMethod: po.supplierQuoteShippingMethod ?? null,
          notes: po.supplierQuoteNotes ?? null,
        }
      : null,
    createdAt: po.createdAt.toISOString(),
    updatedAt: po.updatedAt.toISOString(),
    lineCount: po.lines.length,
    isInvoiced: po._count.invoices > 0,
    invoiceCount: po._count.invoices,
    isPartiallyReturned: anyReturned && !allReturned,
    isFullyReturned: allReturned,
    trackingNumber: po.trackingNumber ?? null,
    shippingProvider: po.shippingProvider ?? null,
    skipPreferredSupplierUpdate: po.skipPreferredSupplierUpdate,
    createdById: po.createdById,
    approvalState: !approval.required ? 'NOT_REQUIRED' : approval.approved ? 'APPROVED' : 'AWAITING',
    approvedAt: po.approvedAt?.toISOString() ?? null,
    approvedById: po.approvedById,
    approvedByName: null,
    costsHidden: false,
  }
}

function mapLine(l: {
  id: string
  productId: string
  description: string | null
  notes?: string | null
  supplierRequestedQty?: unknown
  supplierQuotedQty?: unknown
  supplierQuoteNote?: string | null
  qty: unknown
  unitCostForeign: unknown
  unitCostBase: unknown
  discountStr?: string | null
  discountAmount?: unknown
  totalForeign: unknown
  totalBase: unknown
  purchaseUnitId: string | null
  purchaseUnitQty: unknown
  purchaseUnit: { name: string; abbreviation: string; conversionFactor: unknown; stockUnitName: string } | null
  qtyReceived: unknown
  qtyReturned: unknown
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
  sortOrder: number
  expectedDelivery?: Date | null
  taxRateId?: string | null
  taxRate?: { id: string; name: string; rate: unknown; taxCategory?: string } | null
  product: { sku: string; name: string; imageUrl: string | null; barcode?: string | null; parent?: { imageUrl: string | null } | null }
}, landed: PurchaseOrderLineLandedQty, poStatus: string, headerEta: Date | null = null): PoLineRow {
  const qty = Number(l.qty)
  const qtyReceived = Number(l.qtyReceived)
  const qtyReturned = Number(l.qtyReturned)
  const outstanding = resolvePurchaseOrderLineOutstandingQty({ qty, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled, landed, poStatus })
  return {
    id: l.id,
    productId: l.productId,
    sku: l.product.sku,
    productName: l.product.name,
    imageUrl: l.product.imageUrl ?? l.product.parent?.imageUrl ?? null,
    barcode: l.product.barcode ?? null,
    description: l.description,
    notes: l.notes ?? null,
    supplierQuoteLine: l.supplierQuotedQty != null
      ? { requestedQty: Number(l.supplierRequestedQty ?? l.supplierQuotedQty), quotedQty: Number(l.supplierQuotedQty), note: l.supplierQuoteNote ?? null }
      : null,
    qty,
    unitCostForeign: Number(l.unitCostForeign),
    unitCostBase: Number(l.unitCostBase),
    discountStr: l.discountStr ?? null,
    discountAmount: Number(l.discountAmount ?? 0),
    totalForeign: Number(l.totalForeign),
    totalBase: Number(l.totalBase),
    purchaseUnitId: l.purchaseUnitId,
    purchaseUnitName: l.purchaseUnit ? l.purchaseUnit.abbreviation : null,
    purchaseUnitStockName: l.purchaseUnit?.stockUnitName ?? null,
    purchaseUnitQty: l.purchaseUnitQty != null ? Number(l.purchaseUnitQty) : null,
    grossUnitCostBase: Number(l.unitCostBase), // overridden by getPurchaseOrder with actual landed cost
    qtyReceived,
    qtyBilled: 0, // overridden by getPurchaseOrder with sum across invoices
    qtyCredited: 0, // overridden by getPurchaseOrder from the order's credit notes
    qtyReturned,
    qtyArrived: landed.qtyNumber,
    // Ordered units only: what a close would drop.
    qtyNotArrived: Math.max(0, purchaseOrderLineRemainderNumber({ qty, qtyReopened: Number(l.qtyReopened), qtyReplaced: Number(l.qtyReplaced), qtyClosedShort: Number(l.qtyClosedShort) }, landed.qtyNumber).ordinarySigned),
    // What a receipt takes: replacements included.
    qtyToReceive: outstanding.total.toNumber(),
    qtyAwaitingReplacement: outstanding.awaitingReplacement.toNumber(),
    qtyToAnnounce: outstanding.ordinary.toNumber(),
    qtyRemaining: Math.max(0, qtyReceived - qtyReturned),
    qtyReopened: Number(l.qtyReopened),
    qtyReplaced: Number(l.qtyReplaced),
    qtyClosedShort: Number(l.qtyClosedShort),
    qtyClosedBilled: Number(l.qtyClosedBilled),
    qtyKept: purchaseOrderLineKeptQty({ qtyReceived, qtyReturned, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedBilled: l.qtyClosedBilled }).toNumber(),
    qtyOrdinaryReceived: purchaseOrderLineOrdinaryLandedQty(l, qtyReceived).toNumber(),
    qtyCreditableReturned: purchaseOrderLineCreditableReturnedQty({ qtyReturned, qtyReopened: l.qtyReopened }).toNumber(),
    sortOrder: l.sortOrder,
    expectedDelivery: l.expectedDelivery?.toISOString() ?? null,
    effectiveDelivery: effectiveLineEta(l.expectedDelivery, headerEta)?.toISOString() ?? null,
    taxRateId: l.taxRateId ?? l.taxRate?.id ?? null,
    taxRatePercent: l.taxRate?.rate != null ? Number(l.taxRate.rate) : null,
    taxRateName: l.taxRate?.name ?? null,
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export type PoListParams = {
  q?: string
  /** Comma-separated string (from the URL) or a list. Unknown values are ignored. */
  status?: string | string[]
  page?: number | string
  /** Sort column and direction from the address. Unknown values fall back to newest first. */
  sort?: string
  dir?: string
  invoiced?: boolean
  returned?: boolean
  /** Include archived orders in the default view. Search always includes them. */
  includeArchived?: boolean
}

export type PoListResult = ListPage & {
  rows: PoRow[]
  hidesArchived: boolean
  hiddenArchivedCount: number
  /** The search text was too short for a substring search; only exact references matched. */
  queryTooShort: boolean
}

/**
 * One page of purchase orders, searched and filtered IN THE DATABASE across every order. A search
 * covers reference, supplier name, supplier reference, tracking number and line SKU, and always
 * includes archived orders.
 */
export async function getPurchaseOrders(params: PoListParams = {}): Promise<PoListResult> {
  // o3d-512h round 3 — SUPPLIER ISOLATION. `requireAuth` only asks whether someone
  // is signed in, and SUPPLIER sessions are signed in: this export enumerated EVERY
  // supplier's purchase orders — references, currencies, totals and supplier names —
  // to any supplier who POSTed to it. `getPurchaseOrder` below was the sharper half:
  // an id is all it took to read another supplier's line prices.
  //
  // 'purchasing' is the gate the rest of this surface already uses, and every
  // internal role holds it (ADMIN, MANAGER, WAREHOUSE, FINANCE, READONLY), so it
  // removes the external principal and nobody else. A supplier's own orders are
  // served by app/actions/supplier-portal.ts, where the control is a supplierId
  // scope on the query rather than a permission — because every supplier holds the
  // supplier-portal permissions, so holding one proves nothing about whose rows
  // these are.
  const session = await requirePermission('purchasing')
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const filter: PoListFilter = {
    q: normaliseListQuery(params.q),
    statuses: normaliseStatuses(params.status, PO_STATUSES),
    invoiced: params.invoiced === true,
    returned: params.returned === true,
    includeArchived: params.includeArchived === true,
  }
  const order = normalisePoSort(params.sort, params.dir)
  const where = buildPurchaseOrderListWhere(filter)
  const hidesArchived = poListHidesArchived(filter)
  const pageSize = ORDER_LIST_PAGE_SIZE
  const [total, hiddenArchivedCount] = await Promise.all([
    db.purchaseOrder.count({ where }),
    hidesArchived ? db.purchaseOrder.count({ where: { archived: true } }) : Promise.resolve(0),
  ])
  const page = Math.min(normalisePage(params.page), buildListPage(1, pageSize, total).pageCount)
  const pos = await db.purchaseOrder.findMany({
    where,
    select: PO_SELECT,
    orderBy: buildPurchaseOrderListOrderBy(order.sort, order.dir),
    skip: (page - 1) * pageSize,
    take: pageSize,
  })
  const approvalThreshold = await readApprovalThreshold(db)
  return { ...buildListPage(page, pageSize, total), rows: pos.map((p) => { const row = mapPoRow(p, approvalThreshold); return canSeeCosts ? row : withholdPoRowCosts(row) }), hidesArchived, hiddenArchivedCount, queryTooShort: isShortListQuery(filter.q) }
}

/** The newest orders of one supplier, for the supplier page. Same gate and cost withholding as the order list. */
export async function getSupplierRecentPurchaseOrders(supplierId: string): Promise<PoRow[]> {
  const session = await requirePermission('purchasing')
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const pos = await db.purchaseOrder.findMany({ where: { supplierId }, select: PO_SELECT, orderBy: { createdAt: 'desc' }, take: 20 })
  const approvalThreshold = await readApprovalThreshold(db)
  return pos.map((p) => { const row = mapPoRow(p, approvalThreshold); return canSeeCosts ? row : withholdPoRowCosts(row) })
}

/**
 * The latest BILL_PAYMENT sync row per bill — the ledger's side of "is this settled?" (o3d-lgo.15).
 *
 * Latest, not all: a retry writes a new row, and the current state is the one that decides whether the
 * ledger agrees.
 *
 * SCOPED TO THE ACTIVE CONNECTOR. Payment and invoice ids are owned by the connector and tenant that
 * issued them, and disconnecting does not delete historical sync logs — so an old Xero SYNCED payment
 * would otherwise be presented as proof that a now-active different ledger agrees, which it cannot be
 * (Codex, PR #570 round 2). With no active connector there is no ledger to agree, so nothing is
 * returned and every locally-paid bill reads NOT_SENT rather than falsely settled.
 */
async function latestBillPaymentSyncRows(
  invoiceIds: string[],
  connector: string | null,
  /**
   * o3d-4ozd — THE CURRENCY THE ROWS' AMOUNTS ARE TO BE READ IN: the PO's, which is the currency its
   * bills are stated in. Required for the same reason `loadInvoicePaymentSyncRows` requires it —
   * `readPayloadRegisteredAmount` will not read an amount without knowing what unit it is in, and a
   * registration raised in another currency settles none of this bill.
   */
  documentCurrency: string,
): Promise<Map<string, PaymentSyncRow>> {
  const out = new Map<string, PaymentSyncRow>()
  if (!invoiceIds.length || !connector) return out
  const rows = await db.accountingSyncLog.findMany({
    where: { connector, type: 'BILL_PAYMENT', referenceType: 'PurchaseInvoice', referenceId: { in: invoiceIds } },
    select: {
      referenceId: true, status: true, externalTransactionId: true, errorMessage: true, retryCount: true, payload: true,
      // o3d-nf9i r3: an operator-asserted BILL_PAYMENT must not read as a ledger confirmation.
      settlementBasis: true,
      // o3d-f709 r2: and the orphan sweep's pre-call claim, which is the OTHER way a CANCELLED row
      // comes to name a payment nothing has accounted for. `settlementBasis` alone answers only for
      // the operator's typed id; without this column the bill side could not see the sweep's at all,
      // so `settlementStatus` had nothing to weigh and every such row read NOT_SENT — "the ledger
      // was never told" over a payment the ledger issued an id for. It is OPTIONAL on
      // `PaymentSyncRow`, so omitting it was silent rather than a type error, which is why it is
      // spelt out here with the reason attached.
      abandonedBeforeRemoteCall: true,
    },
    orderBy: { createdAt: 'desc' },
  })
  for (const r of rows) {
    if (out.has(r.referenceId)) continue // desc order: the first one seen is the latest
    // The amount that was actually SENT, so a part payment is not mistaken for full settlement.
    const payload = (r.payload && typeof r.payload === 'object' ? r.payload : {}) as Record<string, unknown>
    out.set(r.referenceId, {
      status: r.status,
      externalTransactionId: r.externalTransactionId,
      errorMessage: r.errorMessage,
      retryCount: r.retryCount,
      amount: typeof payload.amount === 'number' ? payload.amount : null,
      // o3d-4ozd: and the EXACT figure, through the one reader, for the comparison the verdict is
      // taken on. The BILL_PAYMENT enqueue writes no `amountDecimal` beside the number yet, so today
      // this is the double's own exact decimal reading — identical to what the comparison made of it
      // before — and it becomes exact for nothing but free the moment that writer carries one.
      registeredAmount: readPayloadRegisteredAmount(r.payload, documentCurrency),
      settlementBasis: r.settlementBasis,
      abandonedBeforeRemoteCall: r.abandonedBeforeRemoteCall,
    })
  }
  return out
}

/** The scanner's "coming later" notes of an order's lines that still have something outstanding. */
async function loadComingLaterForDetail(
  poStatus: string,
  lines: ReadonlyArray<{ id: string; qty: Prisma.Decimal; qtyReopened: Prisma.Decimal; qtyReplaced: Prisma.Decimal; qtyClosedShort: Prisma.Decimal; qtyClosedBilled: Prisma.Decimal; qtyReceived: Prisma.Decimal }>,
): Promise<Map<string, NonNullable<PoLineRow['comingLater']>>> {
  const notes = await loadCurrentShortNotes(db, lines.map((line) => line.id))
  if (notes.size === 0) return new Map()
  const noted = lines.filter((line) => notes.has(line.id))
  const [outstanding, users] = await Promise.all([
    loadPurchaseOrderLineOutstandingQty(db, noted.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus }))),
    db.user.findMany({ where: { id: { in: [...new Set([...notes.values()].map((note) => note.createdById))] } }, select: { id: true, name: true } }),
  ])
  const names = new Map(users.map((user) => [user.id, user.name]))
  return new Map(noted.flatMap((line) => {
    const short = requirePoLineOutstandingQty(outstanding, line.id)
    const note = notes.get(line.id)!
    if (!hasPoOutstandingQty(short) || isShortNoteOver(note, short.landed.qty)) return []
    return [[line.id, { qty: note.qty.toString(), note: note.note, at: note.createdAt.toISOString(), by: names.get(note.createdById) ?? 'a former user' }] as const]
  }))
}

export async function getPurchaseOrder(id: string): Promise<PoDetail | null> {
  // o3d-512h round 3 — see getPurchaseOrders: an unscoped read by id was the
  // cross-supplier leak. SUPPLIER holds no 'purchasing'.
  const session = await requirePermission('purchasing')
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const po = await db.purchaseOrder.findUnique({
    where: { id },
    select: {
      ...PO_SELECT,
      rfqSentAt: true,
      poSentAt: true,
      receivedAt: true,
      receipts: {
        select: {
          id: true,
          reference: true,
          receivedAt: true,
          notes: true,
          lines: {
            select: {
              id: true,
              poLineId: true,
              qtyReceived: true,
              warehouseId: true,
              poLine: {
                select: {
                  productId: true,
                  product: { select: { sku: true, name: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
                },
              },
            },
          },
        },
        orderBy: { receivedAt: 'desc' },
      },
      returns: {
        select: {
          id: true,
          reference: true,
          reason: true,
          notes: true,
          returnedAt: true,
          state: true,
          shippedAt: true,
          carrier: true,
          trackingNumber: true,
          lines: {
            select: {
              id: true,
              poLineId: true,
              qtyReturned: true,
              warehouseId: true,
              replacementValues: { select: { qty: true, qtyReplaced: true, qtyCancelled: true } },
              poLine: {
                select: {
                  productId: true,
                  product: { select: { sku: true, name: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
                },
              },
            },
          },
        },
        orderBy: { returnedAt: 'desc' },
      },
      invoices: {
        select: {
          id: true,
          invoiceNumber: true,
          invoiceDate: true,
          dueDate: true,
          subtotalForeign: true,
          subtotalBase: true,
          taxForeign: true,
          taxBase: true,
          totalForeign: true,
          totalBase: true,
          notes: true,
          supplierInvoiceUrl: true,
          accountingInvoiceId: true,
          paidAt: true,
          paymentAccountId: true,
          paymentAccountName: true,
          paymentReference: true,
          createdAt: true,
          lines: {
            select: {
              id: true,
              poLineId: true,
              costLineId: true,
              description: true,
              qtyBilled: true,
              unitCostForeign: true,
              totalForeign: true,
              totalBase: true,
              taxRateValue: true,
              taxReverseCharge: true,
              poLine: {
                select: {
                  productId: true,
                  product: { select: { sku: true, name: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
                  taxRate: { select: { rate: true } },
                },
              },
              costLine: {
                select: {
                  description: true,
                  vatable: true,
                },
              },
            },
          },
        },
        orderBy: { invoiceDate: 'desc' },
      },
      // audit-g5u2.5: supplier credit notes recorded against this PO.
      supplierCreditNotes: {
        select: {
          id: true,
          creditNoteNumber: true,
          reference: true,
          amountForeign: true,
          currency: true,
          reason: true,
          status: true,
          isReturnGenerated: true,
          returnedUnits: true,
          shortClosingBills: SHORT_CLOSING_CREDIT_SELECT,
          accountingCreditNoteId: true,
          recordedAt: true,
          postedAt: true,
        },
        orderBy: { recordedAt: 'desc' },
      },
      freightCostLines: {
        select: {
          id: true,
          description: true,
          amountForeign: true,
          amountBase: true,
          vatable: true,
          distributionMethod: true,
          kind: true,
        },
        orderBy: { sortOrder: 'asc' },
      },
    },
  })
  if (!po) return null

  // Fetch linked freight POs for landed cost calculation
  const freightLinks = await loadLinkedFreightPos(id)
  let totalLandedCostBase = 0
  for (const fl of freightLinks) {
    totalLandedCostBase += fl.freightPo.totalBase
  }
  // Also add direct freight from the PO itself
  totalLandedCostBase += Number(po.directFreightBase)

  // Aggregate billed totals across all invoices — used to enforce partial-bill
  // limits on the next bill and to hide the "Create Bill" action when nothing
  // is left to bill.
  const qtyBilledByLine = new Map<string, number>()
  const amountBilledByCostLine = new Map<string, number>()
  for (const inv of po.invoices) {
    for (const il of inv.lines) {
      if (il.poLineId) {
        qtyBilledByLine.set(il.poLineId, (qtyBilledByLine.get(il.poLineId) ?? 0) + Number(il.qtyBilled))
      }
      if (il.costLineId) {
        amountBilledByCostLine.set(il.costLineId, (amountBilledByCostLine.get(il.costLineId) ?? 0) + Number(il.totalForeign))
      }
    }
  }

  // THE ONE ALLOCATION, the same one receipt and recalculation use. `freightLinks` is read unfiltered
  // because it also LISTS cancelled freight for the operator, so the COST inputs are filtered here: a
  // cancelled freight PO's lines count toward neither receipt nor recalculation.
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
    })),
    directCostLines: po.freightCostLines.map((costLine) => ({
      id: costLine.id,
      amountBase: costLine.amountBase,
      distributionMethod: costLine.distributionMethod,
    })),
    linkedCostLines: freightLinks
      .filter((link) => freightPoContributesLandedCost(link.freightPo.status))
      .flatMap((link) => (
        link.freightPo.costLines.map((costLine) => ({
          id: costLine.id,
          amountBase: costLine.amountBase,
          distributionMethod: costLine.distributionMethod,
        }))
      )),
  })
  const grossUnitCostBaseByLine = landedAllocation.grossUnitCostBaseByLine
  // RECEIVED means LANDED (o3d-papk): units a WMS alignment brought into stock sit on wms_asn_line_maps and never
  // on qtyReceived, but they were laid at the floored cost all the same.
  const landedQtyByLine = await loadPurchaseOrderLineLandedQty(db, po.lines.map((line) => ({ id: line.id, qtyReceived: line.qtyReceived })))
  // Switch landed_cost_floor_cogs_enabled: the badge says the unabsorbed amount is posted to cost of sales (read only when something is floored).
  const floorCogs = landedAllocation.floors.length > 0 && await readLandedFloorCogsEnabled(db)
  const landedCostFloors = landedAllocation.floors.map((floor) => {
    const poLine = po.lines.find((line) => line.id === floor.lineId)
    const label = poLine?.product?.sku ?? floor.lineId
    // Units already received were laid at the floored cost (past tense); units still to come will be (future).
    // The residue is split over the same two quantities, so the sentence never describes more units than it names.
    // Ordered units only: a replacement comes back at the value that left, so the floor does not apply to it.
    const replaced = poLine?.qtyReplaced ?? 0
    const received = Prisma.Decimal.min(purchaseOrderLineOrdinaryLandedQty(
      { qtyReplaced: replaced },
      landedQtyByLine.get(floor.lineId)?.qty ?? poLine?.qtyReceived ?? 0,
    ), floor.qty)
    const outstanding = purchaseOrderLineRemainder({ qty: floor.qty, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }, received).ordinarySigned
    const entryFor = (qty: Prisma.Decimal): FlooredLandedCreditEntry => ({
      label,
      unabsorbedBase: unabsorbedBaseForQty(floor.unflooredGrossUnitCostBase, qty),
      unflooredGrossUnitCostBase: floor.unflooredGrossUnitCostBase,
    })
    const parts: string[] = []
    if (received.gt(0)) {
      parts.push(describeFlooredLandedCredit({ context: `PO ${po.reference} (${received.toString()} received)`, entries: [entryFor(received)], tense: 'applied', floorCogs }))
    }
    if (outstanding.gt(0)) {
      parts.push(describeFlooredLandedCredit({ context: `PO ${po.reference} (${outstanding.toString()} not yet received)`, entries: [entryFor(outstanding)], tense: 'pending', floorCogs }))
    }
    return {
      lineId: floor.lineId,
      sku: label,
      unflooredGrossUnitCostBase: floor.unflooredGrossUnitCostBase.toNumber(),
      unabsorbedBase: entryFor(floor.qty).unabsorbedBase.toNumber(),
      message: parts.join(' '),
    }
  })

  const comingLater = await loadComingLaterForDetail(po.status, po.lines)
  const creditUnits = orderCreditUnits(po.supplierCreditNotes)
  const mappedLines = po.lines.map((line) => mapLine(line, requirePoLineLandedQty(landedQtyByLine, line.id), po.status, po.expectedDelivery)).map((line) => {
    return {
      ...line,
      comingLater: comingLater.get(line.id) ?? null,
      grossUnitCostBase: grossUnitCostBaseByLine.get(line.id)?.toNumber() ?? line.unitCostBase,
      qtyBilled: qtyBilledByLine.get(line.id) ?? 0,
      qtyCredited: creditedUnitsOfLine(creditUnits.posted.get(line.id), line),
    }
  })

  // THE LEDGER'S OWN VIEW of each bill's payment (o3d-lgo.15). paidAt says IMS was told the bill was
  // paid; the BILL_PAYMENT sync is what makes the ledger agree, and it can fail, be cancelled, or never
  // have been queued at all. Read once for the whole PO rather than per bill.
  const activeConnector = await getActiveAccountingConnectorInfo().catch(() => null)
  const [accountingSyncEnabled, billPaymentByInvoice] = await Promise.all([
    // The TYPE's own posting mode, not just the connector flag: an installation with bill-payment sync
    // switched off expects no payment to post, and calling that a discrepancy would paint every paid
    // bill permanently red for a setting someone chose on purpose.
    // o3d-j625 r4 (SWEEP 1): asked OF the connector read on the line above, not re-resolved — otherwise the
    // verdict and the rows it is judged against could be two different connectors'.
    (activeConnector ? isAccountingSyncTypeEnabledFor(activeConnector.id, 'BILL_PAYMENT') : Promise.resolve(false)).catch(() => false),
    latestBillPaymentSyncRows(po.invoices.map((inv) => inv.id), activeConnector?.id ?? null, po.currency),
  ])

  const approvalThreshold = await readApprovalThreshold(db)
  const row = mapPoRow(po, approvalThreshold)
  if (po.approvedById) {
    const approver = await db.user.findUnique({ where: { id: po.approvedById }, select: { name: true, email: true } })
    row.approvedByName = approver ? (approver.name || approver.email) : 'a former user'
  }
  const creator = po.createdById ? await db.user.findUnique({ where: { id: po.createdById }, select: { name: true, email: true } }) : null
  const historyWarehouseIds = [...new Set(
    [...po.receipts.flatMap((r) => r.lines), ...po.returns.flatMap((r) => r.lines)]
      .map((l) => l.warehouseId)
      .filter((w): w is string => Boolean(w)),
  )]
  const historyWarehouses = historyWarehouseIds.length
    ? await db.warehouse.findMany({ where: { id: { in: historyWarehouseIds } }, select: { id: true, name: true } })
    : []
  const warehouseNamesById = new Map(historyWarehouses.map((w) => [w.id, w.name]))
  const detail: PoDetail = {
    ...row,
    rfqSentAt: po.rfqSentAt?.toISOString() ?? null,
    poSentAt: po.poSentAt?.toISOString() ?? null,
    receivedAt: po.receivedAt?.toISOString() ?? null,
    createdByName: po.createdById ? (creator ? creator.name || creator.email : 'a former user') : null,
    lines: mappedLines,
    receipts: po.receipts.map((r) => ({
      id: r.id,
      reference: r.reference,
      receivedAt: r.receivedAt.toISOString(),
      notes: r.notes,
      lines: r.lines.map((rl) => ({
        id: rl.id,
        poLineId: rl.poLineId,
        productId: rl.poLine.productId,
        sku: rl.poLine.product.sku,
        productName: rl.poLine.product.name,
        qtyReceived: Number(rl.qtyReceived),
        warehouseId: rl.warehouseId,
        warehouseName: warehouseLabel(rl.warehouseId, warehouseNamesById),
      })),
    })),
    returns: po.returns.map((r) => ({
      id: r.id,
      reference: r.reference,
      reason: r.reason,
      notes: r.notes,
      returnedAt: r.returnedAt.toISOString(),
      state: r.state,
      shippedAt: r.shippedAt?.toISOString() ?? null,
      carrier: r.carrier,
      trackingNumber: r.trackingNumber,
      // Of a return the supplier is to replace: the units still awaited, and those changed to a credit.
      awaitingReplacement: roundQuantity(r.lines.reduce((sum, rl) => (rl.replacementValues ?? []).reduce((s2, row) => s2.add(openReplacementQty(row)), sum), toDecimal(0)), 4).toNumber(),
      creditedInstead: roundQuantity(r.lines.reduce((sum, rl) => (rl.replacementValues ?? []).reduce((s2, row) => s2.add(row.qtyCancelled), sum), toDecimal(0)), 4).toNumber(),
      lines: r.lines.map((rl) => ({
        id: rl.id,
        poLineId: rl.poLineId,
        productId: rl.poLine.productId,
        sku: rl.poLine.product.sku,
        productName: rl.poLine.product.name,
        qtyReturned: Number(rl.qtyReturned),
        warehouseId: rl.warehouseId,
        warehouseName: warehouseLabel(rl.warehouseId, warehouseNamesById),
      })),
    })),
    invoices: po.invoices.map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate.toISOString(),
      dueDate: inv.dueDate?.toISOString() ?? null,
      subtotalForeign: Number(inv.subtotalForeign),
      subtotalBase: Number(inv.subtotalBase),
      taxForeign: Number(inv.taxForeign),
      taxBase: Number(inv.taxBase),
      totalForeign: Number(inv.totalForeign),
      totalBase: Number(inv.totalBase),
      // What is owed to the supplier: the stored total less the VAT the bill accounts for itself on reverse-charge lines (equal to the total when it has none).
      netPayableForeign: billNetPayableForeign(inv, po.currency).toNumber(),
      notes: inv.notes,
      supplierInvoiceUrl: inv.supplierInvoiceUrl,
      accountingInvoiceId: inv.accountingInvoiceId ?? null,
      paidAt: inv.paidAt?.toISOString() ?? null,
      paymentAccountId: inv.paymentAccountId ?? null,
      paymentAccountName: inv.paymentAccountName ?? null,
      paymentReference: inv.paymentReference ?? null,
      settlement: settlementStatus({
        paidLocally: !!inv.paidAt,
        syncEnabled: accountingSyncEnabled,
        documentPosted: !!inv.accountingInvoiceId,
        payment: billPaymentByInvoice.get(inv.id) ?? null,
        // o3d-4ozd: the STORED total, not a `Number` of it. `PurchaseInvoice.totalForeign` is
        // `Decimal(18, 4)`, and converting it here collapsed the very difference the band below is
        // meant to measure — an exact tolerance over two doubles that already agree decides nothing.
        totalForeign: billNetPayableForeign(inv, po.currency),
        // o3d-6yho (3 of 3): the part/over settlement band is half one minor unit of the PO's own
        // currency — a bill stated in a three- or four-decimal currency was being judged against a
        // half-penny, which reads several whole minor units of shortfall as fully settled.
        currency: po.currency,
      }),
      createdAt: inv.createdAt.toISOString(),
      lines: inv.lines.map((il) => {
        const isProduct = il.poLineId != null && il.poLine != null
        const productName = isProduct
          ? il.poLine!.product.name
          : il.description ?? il.costLine?.description ?? '—'
        const sku = isProduct ? il.poLine!.product.sku : '—'
        const productId = isProduct ? il.poLine!.productId : ''
        return {
          id: il.id,
          poLineId: il.poLineId,
          costLineId: il.costLineId,
          productId,
          sku,
          productName,
          description: productName,
          qtyBilled: Number(il.qtyBilled),
          unitCostForeign: Number(il.unitCostForeign),
          totalForeign: Number(il.totalForeign),
          totalBase: Number(il.totalBase),
          taxRatePercent: isProduct ? Number(il.poLine?.taxRate?.rate ?? po.taxRatePercent ?? 0) : null,
          vatable: !isProduct ? !!il.costLine?.vatable : null,
        }
      }),
    })),
    supplierCreditNotes: po.supplierCreditNotes.map((cn) => ({
      id: cn.id,
      creditNoteNumber: cn.creditNoteNumber,
      reference: cn.reference,
      amountForeign: Number(cn.amountForeign),
      currency: cn.currency,
      reason: cn.reason,
      status: cn.status,
      isReturnGenerated: cn.isReturnGenerated,
      isForClosedUnits: isShortClosingCredit(cn),
      isDraftedByClosing: isDraftedByClosing(cn),
      accountingCreditNoteId: cn.accountingCreditNoteId ?? null,
      recordedAt: cn.recordedAt.toISOString(),
      postedAt: cn.postedAt?.toISOString() ?? null,
    })),
    freightCostLinesFingerprint: freightCostLinesFingerprint(po.freightCostLines ?? [], { taxRatePercent: po.taxRatePercent != null ? Number(po.taxRatePercent) : null, taxForeign: Number(po.taxForeign ?? 0) }),
    freightCostLines: (po.freightCostLines ?? []).map((cl) => ({
      id: cl.id,
      description: cl.description,
      amountForeign: Number(cl.amountForeign),
      amountBase: Number(cl.amountBase),
      amountBilled: amountBilledByCostLine.get(cl.id) ?? 0,
      vatable: cl.vatable,
      distributionMethod: cl.distributionMethod as string,
      kind: cl.kind ?? null,
    })),
    linkedFreightPos: freightLinks.map((fl) => ({
      linkId: fl.linkId,
      method: fl.method,
      freightPo: {
        id: fl.freightPo.id,
        reference: fl.freightPo.reference,
        supplierName: fl.freightPo.supplierName,
        totalForeign: fl.freightPo.totalForeign,
        totalBase: fl.freightPo.totalBase,
        costLines: fl.freightPo.costLines.map((cl) => ({
          description: cl.description,
          amountBase: cl.amountBase,
          distributionMethod: cl.distributionMethod,
        })),
      },
    })),
    totalLandedCostBase,
    landedCostFloors,
    linkedPrimaryPos: await (async () => {
      // For FREIGHT POs: show which primary POs this is linked to
      const primaryLinks = await db.landedCostLink.findMany({
        where: { freightPoId: id },
        select: {
          primaryPO: { select: { id: true, reference: true, totalBase: true, supplier: { select: { name: true } } } },
        },
      })
      return primaryLinks.map((l) => ({
        id: l.primaryPO.id,
        reference: l.primaryPO.reference,
        supplierName: l.primaryPO.supplier.name,
        totalBase: Number(l.primaryPO.totalBase),
      }))
    })(),
  }
  return canSeeCosts ? detail : withholdPoDetailCosts(detail)
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

type OrderTaxRow = Prisma.TaxRateGetPayload<{ select: typeof taxRateProfileSelect }>

/** A tax name as compared: trimmed, runs of white space collapsed, case ignored (stored names are not trimmed, so both sides are normalised). */
function normalisedTaxName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * The order-level tax rate a purchase order names. An id wins outright. A name alone is looked up the way the purchase-order importer
 * does it: among ACTIVE rates usable for purchases (PURCHASE or BOTH), comparing the normalised names in code (so a stored `VAT ` matches
 * `vat`). Names are not unique: one eligible match is taken; several are narrowed to the one that spells the name exactly (trimmed); if
 * that still leaves more than one the order is refused and the caller must choose by id, because picking one silently would book the order
 * at the wrong rate. A line's own rate is an override of the order default, so it is never evidence of which default was meant, and an
 * order stores no default rate id, so an edit has nothing further to prefer. A name that matches nothing takes no rate, exactly as before:
 * callers send a bare header name with `taxRateValue` (a "No VAT" supplier, a hand-typed label), and refusing it would break them.
 */
async function resolveOrderDefaultTaxRate(
  client: Pick<typeof db, 'taxRate'>,
  input: { taxRateId?: string | null; taxRateName?: string | null },
): Promise<{ rate: OrderTaxRow | null } | { error: string }> {
  if (input.taxRateId) {
    return { rate: await client.taxRate.findUnique({ where: { id: input.taxRateId }, select: taxRateProfileSelect }) }
  }
  const name = input.taxRateName?.trim()
  if (!name) return { rate: null }
  const wanted = normalisedTaxName(name)
  const eligible = await client.taxRate.findMany({
    where: { active: true, usedFor: { in: ['PURCHASE', 'BOTH'] } },
    orderBy: { id: 'asc' },
    select: taxRateProfileSelect,
  })
  let matches = eligible.filter((rate) => normalisedTaxName(rate.name) === wanted)
  if (matches.length > 1) {
    const exact = matches.filter((rate) => rate.name.trim() === name)
    if (exact.length === 1) matches = exact
  }
  if (matches.length > 1) {
    return { error: `The tax rate name "${name}" matches ${matches.length} active purchase tax rates (${matches.map((m) => `"${m.name.trim()}"`).join(', ')}); choose the rate by id` }
  }
  return { rate: matches[0] ?? null }
}

/** Order-level tax context — the supplier's Default VAT Rate (or a per-PO override of it). */
type OrderDefaultTaxCtx = {
  id: ResolvedTaxRate['taxRateId']
  name: ResolvedTaxRate['taxRateName']
  rate: ResolvedTaxRate['taxRateValue']
  accountingTaxType: ResolvedTaxRate['accountingTaxType']
  isCompound: ResolvedTaxRate['isCompound']
  reverseCharge: ResolvedTaxRate['reverseCharge']
  reportingCategory: ResolvedTaxRate['reportingCategory']
  components: ResolvedTaxRate['components']
}

/**
 * Resolve the tax rate for each purchase-order line.
 *
 * Purchases follow the supplier's Default VAT Rate (carried here as the
 * order-level `orderDefault`): every non-overridden line takes that rate, so a
 * "No VAT" supplier (id null, rate 0) yields 0% on every line. There is
 * intentionally NO destination-country/category auto-resolution for POs — that
 * is sales-only. A per-line manual override (`line.taxRateId`) still wins and is
 * looked up from the DB.
 */
async function resolvePurchaseLineTaxRates(
  lines: Array<{ taxRateId?: string | null }>,
  orderDefault: OrderDefaultTaxCtx,
  // o3d-fgu3 (Codex HIGH): a caller INSIDE a transaction must pass its `tx`. Reading through the global
  // pooled client from inside a transaction needs a SECOND connection while the first is held, so
  // pool-size concurrent callers exhaust the pool and fail on the acquisition timeout after taking locks.
  client: Pick<typeof db, 'taxRate'> = db,
  // Ids the PO being EDITED already carries (an inactive one with no replacement is kept, not rejected).
  keepTaxRateIds?: ReadonlySet<string | null | undefined>,
): Promise<ResolvedTaxRate[]> {
  const overrideIds = Array.from(
    new Set(
      lines
        .map((l) => l.taxRateId)
        .filter((x): x is string => typeof x === 'string' && x.length > 0),
    ),
  )
  // A supplied rate id that a tax re-key retired is resolved to its replacement; a plainly inactive one is refused (lib/tax/writable-tax-rate.ts).
  const effective = await resolveWritableTaxRateIds(client, overrideIds, { keep: keepTaxRateIds })
  const effectiveIds = [...new Set(overrideIds.map((id) => effective.get(id) ?? id))]
  const overrideRows = effectiveIds.length
    ? await client.taxRate.findMany({ where: { id: { in: effectiveIds } }, select: taxRateProfileSelect })
    : []
  const overrideById = new Map(overrideRows.map((r) => [r.id, r]))

  return lines.map((l) => {
    if (l.taxRateId) {
      const row = overrideById.get(effective.get(l.taxRateId) ?? l.taxRateId)
      if (row) {
        return resolvedTaxRateFromProfile(row, 'exact')
      }
    }
    return {
      taxRateId: orderDefault.id,
      taxRateName: orderDefault.name,
      taxRateValue: orderDefault.rate,
      accountingTaxType: orderDefault.accountingTaxType,
      isCompound: orderDefault.isCompound,
      reverseCharge: orderDefault.reverseCharge,
      reportingCategory: orderDefault.reportingCategory,
      components: orderDefault.components,
      matched: 'fallback' as const,
      warning: null,
    }
  })
}

/**
 * `success: true` + `po` means the purchase order is COMMITTED. The work after the commit (supplier last-price rows, cache refresh) can fail without un-creating it; each failure is named in
 * `postCommitWarnings` (the order is still reported with its id) and no caller may treat a warning as a failed create. The supplier-price upsert is idempotent: it is redone by the next PO for
 * the same supplier and product. Callers MUST surface the warnings.
 */
export type CreatePurchaseOrderResult = { success: boolean; po?: PoRow; error?: string; postCommitWarnings?: string[] }

/** What a SYSTEM actor (the Qoblex delta sync) may ask of a new order beyond the operator form. Honoured ONLY under the real system-import capability. */
export type CreatePurchaseOrderSystemOptions = {
  /** Runs inside the create transaction once the order and its lines are written: what it writes commits with the order or not at all. */
  withinCreate?: (tx: Prisma.TransactionClient, poId: string) => Promise<void>
}

export async function createPurchaseOrder(input: CreatePoInput, system?: SystemImportContext, systemOptions?: CreatePurchaseOrderSystemOptions): Promise<CreatePurchaseOrderResult> {
  try {
    // A system-actor context (the first-load apply runner) replaces the session check; anything that is not the real
    // capability takes the permission check, so a forged argument fails closed.
    let creatorId: string | null = null
    // The acting user for the minimum-margin guard (null for a system import, which is not assessed): the session the permission check returns.
    let session: Awaited<ReturnType<typeof requirePermission>> | null = null
    if (system?.systemImportToken !== SYSTEM_IMPORT) {
      session = await requirePermission('purchasing.create')
      creatorId = session.user.id
    }
    if (!input.lines.length) return { success: false, error: 'At least one line is required' }
    const badCostKind = invalidCostLineKind(input.additionalCosts)
    if (badCostKind) return { success: false, error: badCostKind }
    if (input.reference?.trim()) {
      const existing = await db.purchaseOrder.findUnique({
        where: { reference: input.reference.trim() },
        select: { id: true },
      })
      if (existing) return { success: false, error: `Purchase order ${input.reference.trim()} already exists` }
    }
    // Validate line inputs
    for (const l of input.lines) {
      if (l.qty <= 0) return { success: false, error: `Invalid qty for ${l.sku}` }
      if (l.unitCostForeign < 0) return { success: false, error: `Negative cost for ${l.sku}` }
    }
    // A warehouse with "Available in purchase orders" off cannot be a new order's destination.
    const restrictedDestination = await refuseRestrictedDestination(db, input.destinationWarehouseId)
    if (restrictedDestination) return { success: false, error: restrictedDestination }

    const baseCurrency = await getBaseCurrencyCode()
    const fxRate = await resolvePurchaseOrderFxRateToBase(db, {
      currency: input.currency,
      baseCurrency,
      asOf: system?.systemImportToken === SYSTEM_IMPORT && input.fxRateAsOf ? input.fxRateAsOf : new Date(),
    })
    if (input.expectedFxRate !== undefined && input.expectedFxRate !== fxRate) return { success: false, error: `FX_RATE_CHANGED: the ${input.currency} table rate moved from ${input.expectedFxRate} to ${fxRate} since it was checked; nothing was written` }
    const vatRate = input.taxRateValue ?? 0
    const inclVat = !!input.pricesIncludeVat
    let subtotalForeign = 0
    let subtotalBase = 0
    let totalTaxForeign = 0
    let totalTaxBase = 0

    // --- Tax rate resolution -------------------------------------------
    // Each line either has a manual override (`l.taxRateId`) or takes the
    // order/supplier rate (see resolvePurchaseLineTaxRates).

    // Order-level rate = the supplier's Default VAT Rate (or a per-PO override
    // of it). Applied to every non-override line + additional costs / discount.
    const orderDefaultLookup = await resolveOrderDefaultTaxRate(db, input)
    if ('error' in orderDefaultLookup) return { success: false, error: orderDefaultLookup.error }
    const orderDefaultRate = orderDefaultLookup.rate
    const orderDefaultProfile = orderDefaultRate ? resolvedTaxRateFromProfile(orderDefaultRate, 'fallback') : null
    const orderDefaultCtx = {
      id: orderDefaultProfile?.taxRateId ?? null,
      name: orderDefaultProfile?.taxRateName ?? input.taxRateName ?? null,
      rate: orderDefaultProfile?.taxRateValue ?? vatRate,
      accountingTaxType: orderDefaultProfile?.accountingTaxType ?? null,
      isCompound: orderDefaultProfile?.isCompound ?? false,
      reverseCharge: orderDefaultProfile?.reverseCharge ?? false,
      reportingCategory: orderDefaultProfile?.reportingCategory ?? null,
      components: orderDefaultProfile?.components ?? [],
    }

    // Validate every line's product is purchasable.
    const productIdsForTax = Array.from(new Set(input.lines.map((l) => l.productId).filter(Boolean)))
    if (productIdsForTax.length) {
      const productRows = await db.product.findMany({
        where: { id: { in: productIdsForTax } },
        select: { id: true, lifecycleStatus: true },
      })
      const nonPurchasableProduct = productRows.find((p) => !isPurchasableProductStatus(p.lifecycleStatus))
      if (nonPurchasableProduct) {
        return { success: false, error: 'Only active and draft products can be added to new purchase orders' }
      }
    }

    // Supplier's Default VAT Rate is authoritative for every line (per-line manual override still wins).
    const lineResolved = await resolvePurchaseLineTaxRates(input.lines, orderDefaultCtx)

    const lineData = input.lines.map((l, i) => {
      const resolved = lineResolved[i]
      const lineRate = resolved.taxRateValue
      const lineInclVat = inclVat && lineRate > 0
      // `discountAmount` is in the same tax convention as the user-entered
      // `unitCostForeign` (gross when inclVat, else net).
      const discAmt = l.discountAmount ?? 0
      const grossAfterDisc = Math.max(0, l.qty * l.unitCostForeign - discAmt)
      // If prices include VAT, extract net; otherwise use as-is
      const netLineForeign = lineInclVat ? grossAfterDisc / (1 + lineRate) : grossAfterDisc
      const netUnitForeign = l.qty > 0 ? netLineForeign / l.qty : 0
      const { unitCostBase, totalForeign, totalBase } = calcLineTotals(netUnitForeign, l.qty, fxRate)
      const lineTaxForeign = lineInclVat
        ? Math.round((grossAfterDisc - totalForeign) * 10000) / 10000
        : Math.round(totalForeign * lineRate * 10000) / 10000
      const lineTaxBase = Math.round((lineTaxForeign / fxRate) * 10000) / 10000
      subtotalForeign += totalForeign
      subtotalBase += totalBase
      totalTaxForeign += lineTaxForeign
      totalTaxBase += lineTaxBase
      return {
        productId: l.productId,
        description: l.description || null,
        notes: normalizePoLineNotes(l.notes),
        qty: l.qty,
        purchaseUnitId: l.purchaseUnitId || null,
        purchaseUnitQty: l.purchaseUnitQty ?? null,
        unitCostForeign: netUnitForeign,
        unitCostBase,
        discountStr: l.discountStr || null,
        discountAmount: discAmt,
        expectedDelivery: parseLineEtaInput(l.expectedDelivery),
        taxRateId: resolved.taxRateId,
        taxForeign: lineTaxForeign,
        taxBase: lineTaxBase,
        totalForeign,
        totalBase,
        sortOrder: l.sortOrder ?? i,
      }
    })

    // Order-level discount (applied after per-line discounts, before
    // additional costs). It's provided in the same tax convention as the
    // line costs (gross when `pricesIncludeVat`, else net). To keep the
    // books consistent we split it proportionally across net subtotal and
    // line tax, so the per-line taxRate totals each drop by the same
    // percentage. The user input string is stored for re-display only.
    // Order-level discount, split proportionally across net subtotal and line tax (shared with
    // submitSupplierQuote via applyHeaderOrderDiscount so a requote reduces the totals the same way).
    const orderDiscountForeignInput = Math.max(0, input.orderDiscountForeign ?? 0)
    const discounted = applyHeaderOrderDiscount({
      subtotalForeign,
      subtotalBase,
      taxForeign: totalTaxForeign,
      taxBase: totalTaxBase,
      orderDiscountForeign: orderDiscountForeignInput,
      inclVat,
      fxRate,
    })
    subtotalForeign = discounted.subtotalForeign
    subtotalBase = discounted.subtotalBase
    totalTaxForeign = discounted.taxForeign
    totalTaxBase = discounted.taxBase

    // Additional costs (shipping, fees, etc.) → directFreight fields
    let directFreightForeign = 0
    let directFreightBase = 0
    let additionalCostVatForeign = 0
    let additionalCostVatBase = 0
    if (input.additionalCosts?.length) {
      for (const ac of input.additionalCosts) {
        if (!(ac.amountForeign > 0)) continue // only the lines stored below count towards the header
        directFreightForeign += ac.amountForeign
        if (ac.vatable && vatRate > 0) {
          additionalCostVatForeign += Math.round(ac.amountForeign * vatRate * 10000) / 10000
        }
      }
      directFreightBase = Math.round((directFreightForeign / fxRate) * 10000) / 10000
      additionalCostVatBase = Math.round((additionalCostVatForeign / fxRate) * 10000) / 10000
      totalTaxForeign += additionalCostVatForeign
      totalTaxBase += additionalCostVatBase
    }

    // Use the first additional cost's distribution method, or BY_VALUE as default
    const firstMethod = input.additionalCosts?.find((ac) => ac.amountForeign > 0)?.distributionMethod
    const lcMethod = (['BY_VALUE', 'BY_WEIGHT', 'BY_QUANTITY', 'EQUAL_SPLIT'].includes(firstMethod ?? '')
      ? firstMethod!
      : 'BY_VALUE') as 'BY_VALUE' | 'BY_WEIGHT' | 'BY_QUANTITY' | 'EQUAL_SPLIT'

    const grandTotalForeign = subtotalForeign + totalTaxForeign + directFreightForeign
    const grandTotalBase = subtotalBase + totalTaxBase + directFreightBase

    // Persist each additional cost as its own freightCostLine so the edit
    // form can prefill and modify them. The aggregate directFreight fields
    // above are kept in sync for downstream landed-cost math that reads them
    // directly.
    const freightCostLineData = (input.additionalCosts ?? [])
      .filter((ac) => ac.amountForeign > 0)
      .map((ac, i) => ({
        description: ac.description || 'Additional cost',
        amountForeign: ac.amountForeign,
        amountBase: Math.round((ac.amountForeign / fxRate) * 10000) / 10000,
        vatable: ac.vatable,
        distributionMethod: ac.distributionMethod as 'BY_VALUE' | 'BY_WEIGHT' | 'BY_QUANTITY' | 'EQUAL_SPLIT',
        sortOrder: i,
        ...(ac.kind ? { kind: ac.kind } : {}),
      }))

    // Minimum gross margin (o3d-hqvrp.380), recomputed here from the costs about to be stored. A system import (historical
    // data) is not a purchasing decision and is not assessed. No threshold configured: `ctx` is null and nothing changes.
    let marginOverride: { note: string; below: GuardLineAssessment[] } | null = null
    if (session) {
      const ctx = await loadMarginGuardContext(lineData.map((l) => l.productId))
      const outcome = decideGuard(
        ctx,
        ctx ? assessGuardLines(ctx, lineData.map((l) => ({ productId: l.productId, unitCostBase: l.unitCostBase }))) : [],
        { role: session.user.role, overrideNote: input.marginOverrideNote, verb: 'save' },
      )
      if (outcome.kind === 'refused') return { success: false, error: outcome.message }
      marginOverride = outcome.override
    }

    const poPrefix = input.reference ? '' : await readPoPrefix()
    // A reference the numbering pattern gives is minted in a transaction of its own, committed first, so the numbering lock is never held across this order's transaction (a failed create leaves a gap in the sequence).
    const po = await retryWhenNumberTaken(async () => {
    const poReference = input.reference || await makeReference(poPrefix)
    return db.$transaction(async (tx) => {
    if (!input.reference) await claimDocumentNumber(tx, 'purchase_order', poReference)
    // A line's supplied rate id that a tax re-key retired is resolved to its replacement; a plainly inactive one is refused, under the row share lock the apply waits on (lib/tax/writable-tax-rate.ts).
    await resolveLinesTaxRates(tx, lineData)
    const created = await tx.purchaseOrder.create({
      data: {
        reference: poReference,
        type: 'GOODS',
        createdById: creatorId,
        supplierId: input.supplierId,
        currency: input.currency,
        fxRateToBase: fxRate,
        subtotalForeign,
        subtotalBase,
        taxRateName: input.taxRateName || null,
        taxRatePercent: vatRate > 0 ? vatRate : null,
        pricesIncludeVat: inclVat,
        taxForeign: totalTaxForeign,
        taxBase: totalTaxBase,
        totalForeign: grandTotalForeign,
        totalBase: grandTotalBase,
        directFreightForeign,
        directFreightBase,
        discountStr: input.orderDiscountStr ?? null,
        discountAmount: orderDiscountForeignInput,
        landedCostMethod: lcMethod,
        destinationWarehouseId: input.destinationWarehouseId || null,
        supplierRef: input.supplierRef || null,
        expectedDelivery: input.expectedDelivery ? new Date(input.expectedDelivery) : null,
        notes: input.notes || null,
        internalNotes: input.internalNotes || null,
        skipPreferredSupplierUpdate: input.skipPreferredSupplierUpdate ?? false,
        lines: { create: lineData },
        ...(freightCostLineData.length > 0 && {
          freightCostLines: { create: freightCostLineData },
        }),
      },
      select: PO_SELECT,
    })
    if (marginOverride && session) {
      await recordMarginOverride(tx, { poId: created.id, reference: poReference, userId: session.user.id ?? null, verb: 'save', note: marginOverride.note, below: marginOverride.below })
    }
    if (system?.systemImportToken === SYSTEM_IMPORT) await systemOptions?.withinCreate?.(tx, created.id)
    return created
    })
    })

    const postCommitWarnings: string[] = []
    // Update SupplierProduct last prices (in supplier's currency, net of VAT)
    for (const ld of lineData) {
      try {
      await db.supplierProduct.upsert({
        where: { supplierId_productId: { supplierId: input.supplierId, productId: ld.productId } },
        create: {
          supplierId: input.supplierId,
          productId: ld.productId,
          supplierSku: null,
          lastUnitCost: ld.unitCostForeign,
          currency: input.currency,
        },
        update: {
          lastUnitCost: ld.unitCostForeign,
          currency: input.currency,
        },
      })
      } catch (priceError) {
        postCommitWarnings.push(`supplier last price NOT updated for product ${ld.productId} (${String(priceError)})`)
      }
    }

    if (system?.systemImportToken !== SYSTEM_IMPORT) { try { revalidatePath('/purchase-orders') } catch { /* cache refresh only */ } }
    const mapped = mapPoRow(po)
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: mapped.id,
      action: 'created',
      tag: 'purchase',
      level: 'INFO',
      description: `Created PO ${mapped.reference} for ${mapped.supplierName}`,
      metadata: { reference: mapped.reference, supplierId: input.supplierId, currency: input.currency, lineCount: input.lines.length },
    }, system))

    return postCommitWarnings.length > 0 ? { success: true, po: mapped, postCommitWarnings } : { success: true, po: mapped }
  } catch (e) {
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: null,
      action: 'created',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to create PO: ${String(e)}`,
      metadata: null,
    }, system))
    return { success: false, error: String(e) }
  }
}

/**
 * A draft edit. There is no rate input: the stored rate is kept, and re-read from fx_rates (at "now") only when the currency changes or `refreshFxRate` is true.
 * `fxRateAsOf` is not an edit field.
 */
const AMEND_HEADER_FROZEN_MESSAGE =
  'This order has been received against, billed or booked with a warehouse, so its supplier, currency, exchange rate and VAT cannot be changed. '
  + 'Return or close it and raise a new order.'

const AMEND_PRICES_INCLUDE_VAT_FROZEN_MESSAGE =
  'This order has been received against, billed or booked with a warehouse, so "Prices incl. VAT" cannot be changed. '
  + 'Set it back to how the order was saved, or return or close the order and raise a new one.'

/**
 * AMEND mode (lib/domain/purchasing/po-edit-plan.ts): the header money of an order that goods, a bill or an ASN have touched is
 * frozen — receipts, bills and ASNs were costed and posted in them. A field that is sent unchanged passes. Returns the refusal, or null.
 */
function checkAmendHeader(
  input: UpdatePoInput,
  locked: {
    supplierId: string
    currency: string
    taxRateName: string | null
    taxRatePercent: unknown
    discountAmount: unknown
    destinationWarehouseId: string | null
    pricesIncludeVat: boolean
  },
  facts: PoEditFacts,
): string | null {
  const billed = facts.billCount > 0
  if (input.supplierId !== undefined && input.supplierId !== locked.supplierId) return AMEND_HEADER_FROZEN_MESSAGE
  if (input.currency !== undefined && input.currency !== locked.currency) return AMEND_HEADER_FROZEN_MESSAGE
  if (input.refreshFxRate === true) return AMEND_HEADER_FROZEN_MESSAGE
  // Refused, not stored: kept lines and the header discount hold amounts entered in the stored VAT convention, and an amend recomputes neither.
  if (input.pricesIncludeVat !== undefined && input.pricesIncludeVat !== locked.pricesIncludeVat) return AMEND_PRICES_INCLUDE_VAT_FROZEN_MESSAGE
  const nameDiffers = input.taxRateName !== undefined && (input.taxRateName || null) !== (locked.taxRateName || null)
  const valueDiffers = input.taxRateValue !== undefined && Math.abs(input.taxRateValue - Number(locked.taxRatePercent ?? 0)) > 1e-6
  if (nameDiffers || valueDiffers) return billed ? PO_BILLED_FIGURES_EDIT_MESSAGE : AMEND_HEADER_FROZEN_MESSAGE
  // Frozen as soon as anything has landed or been billed: the header discount moves the order totals while the received cost
  // layers and the bills stay put. Compared on the amount (a % discount recomputes when quantities change, which is a change).
  if ((billed || facts.anyLanded) && input.orderDiscountForeign !== undefined
    && Math.abs(input.orderDiscountForeign - Number(locked.discountAmount ?? 0)) > 0.005) {
    return billed
      ? PO_BILLED_FIGURES_EDIT_MESSAGE
      : 'Goods have already been received, so the order discount cannot be changed. Use a fixed amount rather than a percentage if quantities on the order still need to change.'
  }
  if (input.additionalCosts !== undefined && (billed || facts.anyLanded)) {
    const requested = normaliseCostLinesForCompare(input.additionalCosts)
    const stored = normaliseCostLinesForCompare(facts.costLines)
    if (requested.length !== stored.length || requested.some((entry, i) => entry !== stored[i])) {
      return billed
        ? PO_BILLED_FIGURES_EDIT_MESSAGE
        : 'Goods have already been received, so the order\'s freight and other cost lines are part of the cost of the stock and cannot be changed.'
    }
  }
  if (
    input.destinationWarehouseId !== undefined
    && (input.destinationWarehouseId || null) !== (locked.destinationWarehouseId || null)
    && facts.anyLiveAsn
  ) {
    const asn = facts.lines.flatMap((l) => l.liveAsn).map((b) => `${b.externalAsnId}, ${b.status}`)
    return `The destination warehouse cannot be changed while a warehouse ASN is open (${[...new Set(asn)].join('; ')}). Book the goods in through the ASN or retire it first.`
  }
  return null
}

/** The refusal for a cost line carrying a `kind` other than SHIPPING (the only tag there is), or null. */
function invalidCostLineKind(costs: ReadonlyArray<{ kind?: unknown }> | undefined): string | null {
  const bad = costs?.find((c) => c.kind != null && !(FREIGHT_COST_KINDS as readonly unknown[]).includes(c.kind))
  return bad ? 'A cost line can only be tagged "Shipping" or left untagged.' : null
}

export type UpdatePoInput = Partial<Omit<CreatePoInput, 'fxRateAsOf'>> & { refreshFxRate?: boolean }

export async function updatePurchaseOrder(
  id: string,
  requestedEdit: UpdatePoInput,
): Promise<{ success: boolean; po?: PoRow; error?: string }> {
  try {
    const session = await requirePermission('purchasing.create')
    const badCostKind = invalidCostLineKind(requestedEdit.additionalCosts)
    if (badCostKind) return { success: false, error: badCostKind }
    const existing = await db.purchaseOrder.findUnique({
      where: { id },
      select: {
        status: true,
        currency: true,
        fxRateToBase: true,
        subtotalForeign: true,
        taxForeign: true,
        totalForeign: true,
        directFreightForeign: true,
        directFreightBase: true,
      },
    })
    if (!existing) return { success: false, error: 'PO not found' }
    if (!isPurchaseOrderEditableStatus(existing.status)) return { success: false, error: PO_EDIT_REFUSED_STATUS_MESSAGE }

    // Minimum gross margin (o3d-hqvrp.380): the setting and the price facts are read HERE, before the transaction, because the
    // price/VAT read uses the pooled client. Null when no threshold is configured, and then the save is unchanged.
    const marginCtx = requestedEdit.lines ? await loadMarginGuardContext(requestedEdit.lines.map((l) => l.productId)) : null

    // ─── o3d-fgu3: THE WHOLE DRAFT EDIT IS ONE TRANSACTION, PARENT FIRST ───
    //
    // This action used to run on the POOLED client: every delete and create below autocommitted, so a
    // failure between `purchaseOrderLine.deleteMany` and `createMany` lost the order's lines for good, and
    // a status change (send, approve) landing between the DRAFT check above and the writes was edited
    // anyway. The edit now runs in ONE transaction that takes `purchase_orders` FIRST — then
    // `purchase_order_lines` and `freight_cost_lines`, in `lockPurchaseOrdersWithCostRows`'s single fixed
    // order, exactly as `updateFreightPoCosts` and the fx rebase do — and re-reads the status UNDER that
    // lock. EVERY read inside the closure goes through `tx` (base currency, tax rates, products, fx): a call on
    // the global pooled client from in here would need a SECOND connection while this one is held, and
    // pool-size concurrent edits would exhaust the pool and time out holding locks (Codex HIGH, o3d-fgu3).
    // lock. It touches no cost layer and no stock row, so it is not a participant in the cost_layers vs
    // stock_levels order (o3d-chs1h). A refusal returns before any write; any throw rolls the lot back.
    // A HOLDER, not a bare `let`: assigned inside the transaction callback (the idiom this file uses for the same reason).
    const amendOutcome: { amended?: boolean; summary?: { changed: number; added: number; removed: number } } = {}
    const edit = await db.$transaction(async (tx) => {
      await lockPurchaseOrdersWithCostRows(tx, [id])
      const locked = await tx.purchaseOrder.findUnique({
        where: { id },
        select: {
          reference: true,
          status: true,
          type: true,
          supplierId: true,
          currency: true,
          fxRateToBase: true,
          taxRateName: true,
          taxRatePercent: true,
          pricesIncludeVat: true,
          subtotalBase: true,
          taxBase: true,
          totalBase: true,
          discountStr: true,
          discountAmount: true,
          destinationWarehouseId: true,
          subtotalForeign: true,
          taxForeign: true,
          totalForeign: true,
          directFreightForeign: true,
          directFreightBase: true,
        },
      })
      if (!locked) return { refused: 'PO not found' }
      if (!isPurchaseOrderEditableStatus(locked.status)) return { refused: PO_EDIT_REFUSED_STATUS_MESSAGE }
      // A freight order is edited through its own cost editor once it has left Draft (it has no goods lines to amend).
      if (locked.type === 'FREIGHT' && locked.status !== 'DRAFT') return { refused: PO_EDIT_REFUSED_STATUS_MESSAGE }
      // Changing the destination to a warehouse that is not available for purchase orders is refused; an order that
      // already points at one keeps it (the unchanged value passes).
      const restrictedDestination = await refuseRestrictedDestination(tx, requestedEdit.destinationWarehouseId, locked.destinationWarehouseId)
      if (restrictedDestination) return { refused: restrictedDestination }

      // WHICH EDIT THIS IS, decided from facts read under the lock (lib/domain/purchasing/po-edit-plan.ts). A PRISTINE order
      // — no receipt, bill, return, landed quantity or ASN row of any state — gets the full edit below in every editable
      // status. Anything else is AMENDED IN PLACE: line ids are kept, touched lines keep their price, header money is frozen.
      const editFacts = await readPoEditFacts(tx, id)
      if (!editFacts) return { refused: 'PO not found' }
      const amend = !editFacts.pristine
      amendOutcome.amended = amend
      // In AMEND mode the header VAT is frozen at the stored values: a request that omits it (or sends the same) keeps it.
      const input: UpdatePoInput = amend
        ? {
            ...requestedEdit,
            // An omitted flag means the stored one: the line maths below must not read a VAT-inclusive order's prices as net.
            pricesIncludeVat: requestedEdit.pricesIncludeVat ?? locked.pricesIncludeVat,
            taxRateName: requestedEdit.taxRateName ?? locked.taxRateName ?? undefined,
            taxRateValue: requestedEdit.taxRateValue ?? Number(locked.taxRatePercent ?? 0),
            // A line save that omits the order discount keeps the stored one; it never defaults to zero.
            orderDiscountForeign: requestedEdit.orderDiscountForeign ?? Number(locked.discountAmount ?? 0),
            orderDiscountStr: requestedEdit.orderDiscountStr !== undefined ? requestedEdit.orderDiscountStr : locked.discountStr,
          }
        : requestedEdit

      if (amend) {
        const frozen = checkAmendHeader(requestedEdit, locked, editFacts)
        if (frozen) return { refused: frozen }
      } else {
        // A bill already exists: this edit would recompute the order's totals, VAT or exchange rate and leave the bill
        // on the old figures. Header-only edits (notes, delivery date, references) are unaffected. (A pristine order has
        // no bill; the guard stays as the backstop for the full edit.)
        const changesBilledFigures = input.lines !== undefined || input.additionalCosts !== undefined || input.taxRateId !== undefined
          || input.taxRateName !== undefined || input.taxRateValue !== undefined || input.currency !== undefined || input.refreshFxRate === true
        if (changesBilledFigures && (await tx.purchaseInvoice.count({ where: { poId: id } })) > 0) {
          return { refused: PO_BILLED_FIGURES_EDIT_MESSAGE }
        }
      }
      const shouldRefreshFxRate = (input.currency !== undefined && input.currency !== locked.currency) || input.refreshFxRate === true
      const rateOnlyFxRefresh = shouldRefreshFxRate && input.lines === undefined && input.additionalCosts === undefined
      const baseCurrency = shouldRefreshFxRate ? await resolveBaseCurrencyCode(tx) : null
      const fxRate = shouldRefreshFxRate && !rateOnlyFxRefresh
        ? await resolvePurchaseOrderFxRateToBase(tx, {
            currency: input.currency ?? locked.currency,
            baseCurrency: baseCurrency!,
            asOf: new Date(),
          })
        : Number(locked.fxRateToBase)
      // The rate the form displayed must be the rate this save uses (the stored rate when the currency is unchanged, the table rate when it changed): a mismatch is refused, nothing written.
      if (input.expectedFxRate !== undefined && !rateOnlyFxRefresh && input.expectedFxRate !== fxRate) {
        return { refused: fxRateChangedMessage(input.currency ?? locked.currency, input.expectedFxRate, fxRate) }
      }
      const inclVat = !!input.pricesIncludeVat
      const vatRate = input.taxRateValue ?? 0

      const updates: Record<string, unknown> = {
        ...(input.supplierId !== undefined && { supplierId: input.supplierId }),
        ...(input.currency !== undefined && { currency: input.currency }),
        ...(shouldRefreshFxRate && !rateOnlyFxRefresh && { fxRateToBase: fxRate }),
        ...(input.destinationWarehouseId !== undefined && { destinationWarehouseId: input.destinationWarehouseId || null }),
        ...(input.supplierRef !== undefined && { supplierRef: input.supplierRef || null }),
        ...(input.expectedDelivery !== undefined && { expectedDelivery: input.expectedDelivery ? new Date(input.expectedDelivery) : null }),
        ...(input.notes !== undefined && { notes: input.notes || null }),
        ...(input.internalNotes !== undefined && { internalNotes: input.internalNotes || null }),
        ...(input.skipPreferredSupplierUpdate !== undefined && { skipPreferredSupplierUpdate: input.skipPreferredSupplierUpdate }),
      }

      // Order-level tax rate update (always apply when lines are being saved,
      // because line VAT has to be recomputed in the same pass).
      if (input.lines || input.taxRateId !== undefined || input.taxRateName !== undefined) {
        updates.taxRateName = input.taxRateName || null
        updates.taxRatePercent = vatRate > 0 ? vatRate : null
      }

      if (input.lines) {
        // --- Tax rate resolution (mirror createPurchaseOrder) -------------
        const orderDefaultLookup = await resolveOrderDefaultTaxRate(tx, input)
        if ('error' in orderDefaultLookup) return { refused: orderDefaultLookup.error }
        const orderDefaultRate = orderDefaultLookup.rate
        const orderDefaultProfile = orderDefaultRate ? resolvedTaxRateFromProfile(orderDefaultRate, 'fallback') : null
        const orderDefaultCtx = {
          id: orderDefaultProfile?.taxRateId ?? null,
          name: orderDefaultProfile?.taxRateName ?? input.taxRateName ?? null,
          rate: orderDefaultProfile?.taxRateValue ?? vatRate,
          accountingTaxType: orderDefaultProfile?.accountingTaxType ?? null,
          isCompound: orderDefaultProfile?.isCompound ?? false,
          reverseCharge: orderDefaultProfile?.reverseCharge ?? false,
          reportingCategory: orderDefaultProfile?.reportingCategory ?? null,
          components: orderDefaultProfile?.components ?? [],
        }

        // Validate every line's product is purchasable.
        // (An amend checks only lines that are NEW to the order: an existing line keeps its product, and a product archived since
        // it was ordered must not block editing the rest of the order.)
        const productIdsForTax = Array.from(new Set(
          input.lines.filter((l) => !amend || !l.poLineId || !editFacts.lines.some((f) => f.id === l.poLineId && f.productId === l.productId))
            .map((l) => l.productId).filter(Boolean),
        ))
        if (productIdsForTax.length) {
          const productRows = await tx.product.findMany({
            where: { id: { in: productIdsForTax } },
            select: { id: true, lifecycleStatus: true },
          })
          const nonPurchasableProduct = productRows.find((p) => !isPurchasableProductStatus(p.lifecycleStatus))
          if (nonPurchasableProduct) {
            return { refused: 'Only active and draft products can be added to purchase orders' }
          }
        }

        // Supplier's Default VAT Rate is authoritative for every line (per-line manual override still wins).
        const priorLineRates = new Set((await tx.purchaseOrderLine.findMany({ where: { poId: id }, select: { taxRateId: true } })).map((l) => l.taxRateId))
        const lineResolved = await resolvePurchaseLineTaxRates(input.lines, orderDefaultCtx, tx, priorLineRates)
        // A line whose `expectedDelivery` is ABSENT keeps its stored date (a caller that predates the field must not erase it); an explicit null or blank clears it.
        const storedLineRows = await tx.purchaseOrderLine.findMany({ where: { poId: id }, select: { id: true, expectedDelivery: true, notes: true, productId: true, supplierRequestedQty: true, supplierQuotedQty: true, supplierQuoteNote: true } })
        const storedLineEta = new Map(storedLineRows.map((l) => [l.id, l.expectedDelivery]))
        // Same rule for the internal note: an ABSENT `notes` keeps the stored one (a caller that predates the field must not erase it); an explicit null or blank clears it.
        const storedLineNotes = new Map(storedLineRows.map((l) => [l.id, l.notes]))
        // A full edit recreates the lines: the supplier's quoted quantity and note follow their line (while it is the same product).
        const storedLineQuote = new Map(storedLineRows.map((l) => [l.id, l]))
        const carriedQuote = (l: { poLineId?: string | null; productId: string }) => {
          const stored = l.poLineId ? storedLineQuote.get(l.poLineId) : undefined
          if (!stored || stored.productId !== l.productId || stored.supplierQuotedQty == null) return {}
          return { supplierRequestedQty: stored.supplierRequestedQty, supplierQuotedQty: stored.supplierQuotedQty, supplierQuoteNote: stored.supplierQuoteNote }
        }

        // Minimum gross margin: refuses by THROWING, which rolls this whole transaction back (a return after the line delete below
        // would commit it). Goods orders only. An accepted override is recorded in this same transaction.
        const enforceMargin = async (rows: Array<{ productId: string; unitCostBase: number }>) => {
          if (!marginCtx || locked.type !== 'GOODS' || rows.length === 0) return
          const outcome = decideGuard(marginCtx, assessGuardLines(marginCtx, rows), { role: session.user.role, overrideNote: requestedEdit.marginOverrideNote, verb: 'save' })
          if (outcome.kind === 'refused') throw new MarginBlockedError(outcome.message)
          if (outcome.override) await recordMarginOverride(tx, { poId: id, reference: locked.reference, userId: session.user.id ?? null, verb: 'save', note: outcome.override.note, below: outcome.override.below })
        }
        // A FULL edit rewrites every line, so every line is assessed (before the delete). An AMEND assesses only lines it adds or reprices (below).
        // The cost is computed below; the full edit's check runs right after the line data is built.
        // FULL edit: delete existing lines and recreate. AMEND: lines are reconciled in place further down (ids are kept).
        // SO-to-PO pegging: lines a live peg still applies to are kept (updated in place below) so the stock promise survives
        // the edit; every other peg is ended with a reason and an activity row before its line goes.
        const pegKeptLineIds = !amend
          ? await reconcilePegsForPoLineRewrite(tx, id, input.lines.map((l) => ({ poLineId: l.poLineId, productId: l.productId, qty: l.qty })), session.user.id ?? null)
          : new Set<string>()
        if (!amend) await tx.purchaseOrderLine.deleteMany({ where: { poId: id, ...(pegKeptLineIds.size > 0 ? { id: { notIn: [...pegKeptLineIds] } } : {}) } })
        // Also clear any pre-existing purchase-unit aggregate data on the PO
        // line level — the edit form currently operates in stock-unit terms
        // (purchaseUnitId is not edited inline), so we preserve only what
        // the form sends.
        let subtotalForeign = 0
        let subtotalBase = 0
        let totalTaxForeign = 0
        let totalTaxBase = 0
        let lineMoneyChanged = false

        const lineData = input.lines.map((l, i) => {
          const resolved = lineResolved[i]
          const resolvedId = resolved.taxRateId
          const lineRate = resolved.taxRateValue
          const lineInclVat = inclVat && lineRate > 0

          // `unitCostForeign` is the user-entered pre-discount price per unit
          // (gross when `pricesIncludeVat`, else net). `discountAmount` is in
          // the same tax convention. Mirrors `createPurchaseOrder` exactly.
          const discAmt = l.discountAmount ?? 0
          const grossAfterDisc = Math.max(0, l.qty * l.unitCostForeign - discAmt)
          const netLineForeign = lineInclVat ? grossAfterDisc / (1 + lineRate) : grossAfterDisc
          const netUnitForeign = l.qty > 0 ? netLineForeign / l.qty : 0
          const { unitCostBase, totalForeign, totalBase } = calcLineTotals(netUnitForeign, l.qty, fxRate)
          const lineTaxForeign = lineInclVat
            ? Math.round((grossAfterDisc - totalForeign) * 10000) / 10000
            : Math.round(totalForeign * lineRate * 10000) / 10000
          const lineTaxBase = Math.round((lineTaxForeign / fxRate) * 10000) / 10000
          subtotalForeign += totalForeign
          subtotalBase += totalBase
          totalTaxForeign += lineTaxForeign
          totalTaxBase += lineTaxBase
          return {
            poId: id,
            productId: l.productId,
            description: l.description || null,
            notes: l.notes === undefined
              ? (l.poLineId ? storedLineNotes.get(l.poLineId) ?? null : null)
              : normalizePoLineNotes(l.notes),
            ...carriedQuote(l),
            qty: l.qty,
            purchaseUnitId: l.purchaseUnitId || null,
            purchaseUnitQty: l.purchaseUnitQty ?? null,
            unitCostForeign: netUnitForeign,
            unitCostBase,
            discountStr: l.discountStr ?? null,
            discountAmount: discAmt,
            expectedDelivery: l.expectedDelivery === undefined
              ? (l.poLineId ? storedLineEta.get(l.poLineId) ?? null : null)
              : parseLineEtaInput(l.expectedDelivery),
            taxRateId: resolvedId,
            taxForeign: lineTaxForeign,
            taxBase: lineTaxBase,
            totalForeign,
            totalBase,
            sortOrder: l.sortOrder ?? i,
          }
        })
        if (!amend) {
          await enforceMargin(lineData)
          const keptRequestIndexes = new Map<number, string>()
          for (const [index, line] of input.lines.entries()) {
            if (line.poLineId && pegKeptLineIds.has(line.poLineId) && ![...keptRequestIndexes.values()].includes(line.poLineId)) keptRequestIndexes.set(index, line.poLineId)
          }
          for (const [index, lineId] of keptRequestIndexes) {
            const { poId: _poId, ...rowData } = lineData[index]!
            await tx.purchaseOrderLine.update({ where: { id: lineId }, data: rowData })
          }
          await tx.purchaseOrderLine.createMany({ data: lineData.filter((_, index) => !keptRequestIndexes.has(index)) })
        } else {
          const plan = planLineAmend(editFacts, input.lines.map((l) => ({ poLineId: l.poLineId, productId: l.productId, qty: l.qty })))
          if (!plan.ok) return { refused: plan.error }
          const round4 = (n: number) => Math.round(n * 10000) / 10000
          const finalRows: Array<{ totalForeign: number; totalBase: number; taxForeign: number; taxBase: number }> = []
          const lineUpdates: Array<{ id: string; data: Record<string, unknown> }> = []
          const amendMarginRows: Array<{ productId: string; unitCostBase: number }> = []
          for (const k of plan.keep) {
            const req = input.lines[k.requestIndex]!
            const row = lineData[k.requestIndex]!
            if (k.touched) {
              // Received, billed or returned: the cost layers and the bill carry this price, so it is not editable here.
              if (k.qtyChanged) lineMoneyChanged = true
              // More units bought at the stored price are a new purchasing decision: a raised quantity on a received, billed or returned line is assessed too.
              if (k.qtyChanged && req.qty > k.fact.qty) amendMarginRows.push({ productId: row.productId, unitCostBase: k.fact.unitCostBase })
              if (!unitCostMatchesStored(row.unitCostForeign, k.fact.unitCostForeign)) {
                return { refused: `${k.fact.sku ?? k.fact.id}: the price is locked because this line has been received, billed or returned. Correct it on the supplier bill or with a credit note.` }
              }
              const scaled = k.qtyChanged
                ? {
                    totalForeign: round4(req.qty * k.fact.unitCostForeign),
                    totalBase: round4(req.qty * k.fact.unitCostBase),
                    taxForeign: round4(k.fact.qty > 0 ? (k.fact.taxForeign / k.fact.qty) * req.qty : 0),
                    taxBase: round4(k.fact.qty > 0 ? (k.fact.taxBase / k.fact.qty) * req.qty : 0),
                  }
                : { totalForeign: k.fact.totalForeign, totalBase: k.fact.totalBase, taxForeign: k.fact.taxForeign, taxBase: k.fact.taxBase }
              lineUpdates.push({
                id: k.fact.id,
                data: {
                  qty: req.qty,
                  ...scaled,
                  ...(k.qtyChanged ? { purchaseUnitQty: row.purchaseUnitQty, ...scaleLineDiscountForQty(k.fact, req.qty) } : {}),
                  description: row.description,
                  notes: row.notes,
                  sortOrder: row.sortOrder,
                  expectedDelivery: row.expectedDelivery,
                },
              })
              finalRows.push(scaled)
            } else {
              // A price or discount change moves this line's value, which is the allocation basis of BY_VALUE freight. Once any
              // quantity has landed and the order carries contributing costs, that would change the cost of goods already in
              // stock (nothing revalues them), exactly as a quantity or line-set change would.
              const closingRefusal = billedClosingPriceRefusal(editFacts.lines, !unitCostMatchesStored(row.unitCostForeign, k.fact.unitCostForeign))
              if (closingRefusal) return { refused: closingRefusal }
              if (editFacts.anyLanded && editFacts.hasCostLines && !unitCostMatchesStored(row.unitCostForeign, k.fact.unitCostForeign)) {
                return { refused: PO_COST_LINES_PART_RECEIVED_MESSAGE }
              }
              if (!k.qtyChanged && unitCostMatchesStored(row.unitCostForeign, k.fact.unitCostForeign)) {
                // Unchanged: the stored figures stand. Recomputing under the request's VAT convention can differ by rounding (and
                // the form sends net prices), and an unchanged save must not move a stored money field.
                const stored = { totalForeign: k.fact.totalForeign, totalBase: k.fact.totalBase, taxForeign: k.fact.taxForeign, taxBase: k.fact.taxBase }
                lineUpdates.push({ id: k.fact.id, data: { description: row.description, notes: row.notes, sortOrder: row.sortOrder, expectedDelivery: row.expectedDelivery } })
                finalRows.push(stored)
              } else {
                lineMoneyChanged = true
                amendMarginRows.push(row)
                const { poId: _poId, ...rowData } = row
                lineUpdates.push({ id: k.fact.id, data: rowData })
                finalRows.push(row)
              }
            }
          }
          if (plan.create.length > 0 || plan.remove.length > 0) lineMoneyChanged = true
          // The header discount is spread over the lines (headerDiscountFactorForPo) and the layers laid for received units carry
          // that spread. Changing a line's value after something has landed changes the spread and nothing revalues the layers
          // already in stock, so it is refused (the discount amount itself is already frozen by checkAmendHeader).
          const discountRefusal = headerDiscountAmendRefusal({
            anyLanded: editFacts.anyLanded,
            headerDiscountForeign: Number(locked.discountAmount ?? 0),
            lineMoneyChanged,
          })
          if (discountRefusal) return { refused: discountRefusal }
          for (const index of plan.create) finalRows.push(lineData[index]!)
          // Only lines this amend adds or reprices are assessed; a line left as it was is not held to a minimum set after it was ordered.
          await enforceMargin([...amendMarginRows, ...plan.create.map((index) => lineData[index]!)])
          if (plan.remove.length > 0) {
            // SO-to-PO pegging: the pegs on a removed line go with it (FK cascade); record their end first.
            await recordPegsRemovedWithLines(tx, { purchaseOrderLineIds: plan.remove.map((l) => l.id) }, session.user.id ?? null)
            await tx.purchaseOrderLine.deleteMany({ where: { poId: id, id: { in: plan.remove.map((l) => l.id) } } })
          }
          for (const u of lineUpdates) await tx.purchaseOrderLine.update({ where: { id: u.id }, data: u.data })
          if (plan.create.length > 0) await tx.purchaseOrderLine.createMany({ data: plan.create.map((index) => lineData[index]!) })
          // The totals are those of the lines that remain, with untouched-and-unchanged lines at their stored figures.
          subtotalForeign = finalRows.reduce((sum, r) => sum + r.totalForeign, 0)
          subtotalBase = finalRows.reduce((sum, r) => sum + r.totalBase, 0)
          totalTaxForeign = finalRows.reduce((sum, r) => sum + r.taxForeign, 0)
          totalTaxBase = finalRows.reduce((sum, r) => sum + r.taxBase, 0)
          amendOutcome.summary = { changed: plan.keep.filter((k) => k.qtyChanged || !k.touched).length, added: plan.create.length, removed: plan.remove.length }
        }

        // Order-level discount (mirrors createPurchaseOrder exactly). Split
        // proportionally across net subtotal and line VAT using the pre-
        // discount blend so per-rate totals each drop by the same %. Runs
        // BEFORE additional-cost VAT is folded in so the discount only
        // scales the line portion of the order.
        const orderDiscountForeignInput = Math.max(0, input.orderDiscountForeign ?? 0)
        const editDiscounted = applyHeaderOrderDiscount({
          subtotalForeign,
          subtotalBase,
          taxForeign: totalTaxForeign,
          taxBase: totalTaxBase,
          orderDiscountForeign: orderDiscountForeignInput,
          // The discount amount was entered in the order's STORED convention (gross when prices include VAT). An amend keeps that
          // convention for the discount even though the form sends net line prices, so the net/VAT split is the one first stored.
          inclVat: amend ? !!locked.pricesIncludeVat : inclVat,
          fxRate,
        })
        subtotalForeign = editDiscounted.subtotalForeign
        subtotalBase = editDiscounted.subtotalBase
        totalTaxForeign = editDiscounted.taxForeign
        totalTaxBase = editDiscounted.taxBase
        updates.discountStr = input.orderDiscountStr ?? null
        updates.discountAmount = orderDiscountForeignInput

        // Additional costs (shipping, customs, handling, etc.) — mirror
        // createPurchaseOrder exactly: replace all freightCostLines, rebuild
        // directFreight aggregates, and fold VAT on vatable costs into the
        // order tax totals.
        const costsFrozen = amend && (editFacts.billCount > 0 || editFacts.anyLanded)
        const costsRewritten = input.additionalCosts !== undefined && !costsFrozen
        if (amend && !costsRewritten) {
          // The stored cost lines stay (a billed or received-against cost line is referenced by id); their VAT is folded in
          // from the stored rows so the header tax does not lose it.
          const storedVatBase = editFacts.costLines
            .filter((c) => c.vatable && vatRate > 0)
            .reduce((sum, c) => sum + Math.round(c.amountForeign * vatRate * 10000) / 10000, 0)
          totalTaxForeign += storedVatBase
          totalTaxBase += Math.round((storedVatBase / fxRate) * 10000) / 10000
        }
        if (costsRewritten) {
          await tx.freightCostLine.deleteMany({ where: { poId: id } })
          let directFreightForeign = 0
          let additionalCostVatForeign = 0
          const costLineData = (input.additionalCosts ?? [])
            .filter((ac) => ac.amountForeign > 0)
            .map((ac, i) => {
              directFreightForeign += ac.amountForeign
              if (ac.vatable && vatRate > 0) {
                additionalCostVatForeign += Math.round(ac.amountForeign * vatRate * 10000) / 10000
              }
              return {
                poId: id,
                description: ac.description || 'Additional cost',
                amountForeign: ac.amountForeign,
                amountBase: Math.round((ac.amountForeign / fxRate) * 10000) / 10000,
                vatable: ac.vatable,
                distributionMethod: ac.distributionMethod as 'BY_VALUE' | 'BY_WEIGHT' | 'BY_QUANTITY' | 'EQUAL_SPLIT',
                sortOrder: i,
                ...(ac.kind ? { kind: ac.kind } : {}),
              }
            })
          if (costLineData.length > 0) {
            await tx.freightCostLine.createMany({ data: costLineData })
          }
          const directFreightBase = Math.round((directFreightForeign / fxRate) * 10000) / 10000
          const additionalCostVatBase = Math.round((additionalCostVatForeign / fxRate) * 10000) / 10000
          totalTaxForeign += additionalCostVatForeign
          totalTaxBase += additionalCostVatBase
          updates.directFreightForeign = directFreightForeign
          updates.directFreightBase = directFreightBase
          // Preserve the first cost's distribution method as the PO-level
          // landedCostMethod (matches createPurchaseOrder behaviour).
          const firstMethod = (input.additionalCosts ?? []).find((ac) => ac.amountForeign > 0)?.distributionMethod
          if (firstMethod && ['BY_VALUE', 'BY_WEIGHT', 'BY_QUANTITY', 'EQUAL_SPLIT'].includes(firstMethod)) {
            updates.landedCostMethod = firstMethod
          }
        }

        // directFreight may have been updated above; use the new values
        // when present, otherwise preserve the existing amounts from the PO.
        const currentDirectFreightForeign =
          (updates.directFreightForeign as number | undefined) ?? Number(locked.directFreightForeign)
        const currentDirectFreightBase =
          (updates.directFreightBase as number | undefined) ?? Number(locked.directFreightBase)
        updates.subtotalForeign = subtotalForeign
        updates.subtotalBase = subtotalBase
        updates.taxForeign = totalTaxForeign
        updates.taxBase = totalTaxBase
        updates.totalForeign = subtotalForeign + totalTaxForeign + currentDirectFreightForeign
        updates.totalBase = subtotalBase + totalTaxBase + currentDirectFreightBase
        // An amend that changes no line's money (no quantity, price, added or removed line) and no cost line must reproduce the
        // stored header figures exactly. If it does not, the recalculation disagrees with how the order was first stored (a
        // convention, discount split or rounding difference), and saving would move money fields under received stock and bills.
        if (amend && !lineMoneyChanged && (editFacts.anyLanded || editFacts.billCount > 0)) {
          const close = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) <= 0.005
          const drift = (
            [['subtotalForeign', 'subtotalForeign'], ['subtotalBase', 'subtotalBase'], ['taxForeign', 'taxForeign'], ['taxBase', 'taxBase'], ['totalForeign', 'totalForeign'], ['totalBase', 'totalBase']] as const
          ).filter(([field, stored]) => !close(updates[field], locked[stored]))
          if (drift.length > 0) {
            return { refused: `Saving would change the order's stored figures (${drift.map(([f]) => f).join(', ')}) although no line, price or quantity changed. Nothing was saved; reload the order and try again.` }
          }
        }
        // Persist the VAT convention actually used to recompute these totals + the header discount, so a
        // later supplier requote reapplies the discount in the same convention (o3d-lx1). Kept aligned with
        // the recalculation: an edit that recomputes as net stores false, inclusive stores true.
        // An amend keeps the stored VAT convention: the receipts, bills and ASNs were costed under it.
        if (!amend) updates.pricesIncludeVat = inclVat
      }

      const po = rateOnlyFxRefresh
        ? await (async () => {
            // A rate-only edit rebases every stored base amount. It is done HERE, on the locked transaction,
            // rather than through updatePurchaseOrderFxRateOnly: that helper opens its own transaction,
            // which cannot nest, and its `existing` snapshot would have been read before the lock.
            const fxRateToBase = await resolvePurchaseOrderFxRateToBase(tx, {
              currency: input.currency ?? locked.currency,
              baseCurrency: baseCurrency!,
              asOf: new Date(),
            })
            const rebasedPurchaseOrder = await rebasePurchaseOrderStoredBaseAmounts(
              tx as unknown as PurchaseOrderFxRebaseDb,
              id,
              {
                subtotalForeign: locked.subtotalForeign,
                taxForeign: locked.taxForeign,
                totalForeign: locked.totalForeign,
                directFreightForeign: locked.directFreightForeign,
              },
              fxRateToBase,
            )
            return tx.purchaseOrder.update({
              where: { id },
              data: {
                ...updates,
                ...rebasedPurchaseOrder,
                ...(input.currency !== undefined && { currency: input.currency }),
                fxRateToBase,
              },
              select: PO_SELECT,
            })
          })()
        : await tx.purchaseOrder.update({
            where: { id },
            data: updates,
            select: PO_SELECT,
          })
      // An approved order that this edit made dearer, or moved to another supplier or currency, is no longer the order that was approved. Judged
      // here, under the same row lock, against the total the edit started from, so an approval racing this edit either lands before it (and is
      // cleared by it) or after it (and approves the edited order).
      const approvalAfter = await tx.purchaseOrder.findUnique({ where: { id }, select: PO_APPROVAL_FACTS_SELECT })
      let approvalCleared = false
      if (approvalAfter && editInvalidatesApproval(locked, approvalAfter)) {
        await tx.purchaseOrder.update({ where: { id }, data: CLEARED_APPROVAL })
        approvalCleared = true
      }
      // An order whose creator was never recorded takes the editor as its recorded maker, which is what lets approval proceed (by someone else).
      await tx.purchaseOrder.updateMany({ where: { id, createdById: null }, data: { createdById: session.user.id } })
      return { po: approvalCleared ? { ...po, ...CLEARED_APPROVAL } : po, approvalCleared }
    }, STOCK_TX_OPTIONS)
    if ('refused' in edit) return { success: false, error: edit.refused }
    const po = edit.po
    if (!['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED'].includes(existing.status)) {
      // The supplier may already hold the earlier version (or an email for it may be in flight): say so on the order.
      try {
        await logActivity({
          entityType: 'PURCHASE_ORDER', entityId: id, action: 'edited_after_send', tag: 'purchase', level: 'WARNING',
          description: `PO ${po.reference} was edited after it was sent to the supplier (status ${existing.status}): the supplier's copy may differ from this version`,
          metadata: { reference: po.reference, status: existing.status },
        })
      } catch (logError) {
        console.error('Failed to log PO edit after send:', logError)
      }
    }
    if (edit.approvalCleared) {
      try {
        await logActivity({
          entityType: 'PURCHASE_ORDER', entityId: id, action: 'approval_cleared', tag: 'purchase', level: 'INFO',
          description: `Approval of PO ${po.reference} cleared: the edit raised the total or changed the supplier or currency, so it needs approving again`,
          metadata: { reference: po.reference },
        })
      } catch (logError) {
        console.error('Failed to log PO approval clearing:', logError)
      }
    }

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${id}`)
    const mapped = mapPoRow(po)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'purchase',
      level: 'INFO',
      description: amendOutcome.amended
        ? `Amended PO ${mapped.reference} in place${amendOutcome.summary ? ` (${amendOutcome.summary.changed} line(s) changed, ${amendOutcome.summary.added} added, ${amendOutcome.summary.removed} removed)` : ''}`
        : `Updated PO ${mapped.reference}`,
      metadata: { reference: mapped.reference, status: existing.status, ...(amendOutcome.amended ? { amended: true, ...amendOutcome.summary } : {}) },
    })
    return { success: true, po: mapped }
  } catch (e) {
    if (e instanceof MarginBlockedError) return { success: false, error: e.message }
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to update PO ${id}: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/**
 * Operator-side reconcile for a purchase order whose warehouse stock credit sits on an ALREADY-RETIRED ASN (o3d-98hnd). Close, cancel
 * and the supplier-return flow all wait for that credit to be folded into the line's received quantity; for an open ASN the Recheck
 * booked-in action does it, but a retired ASN is never re-driven. This folds the credit in (no stock, cost layer or journal is added:
 * the alignment already did that). Refused while a live ASN exists, because a live ASN's manual-receipt pool reads `qtyReceived`.
 */
export async function reconcileRetiredAsnCredit(poId: string): Promise<{ success: boolean; error?: string; foldedQty?: number; message?: string }> {
  try {
    await requirePermission('purchasing.receive')
    const result = await db.$transaction(async (tx) => {
      const probe = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: { type: true } })
      if (!probe) throw new Error('PO not found')
      // The fold writes wms_asn_line_maps (steps 3/4), and a goods order's scope lock holds cost layers (step 6), so the ASN rows
      // are taken inside the scope lock, before its layers; a non-goods order takes them in the fold itself, after the order row.
      if (probe.type === 'GOODS') {
        await lockLandedCostRevaluationScope(tx, { primaryPoIds: [poId] }, {
          beforeCostLayerLocks: async () => {
            const lines = await tx.purchaseOrderLine.findMany({ where: { poId }, select: { id: true } })
            await lockRetiredAsnCreditRows(tx, lines.map((l) => l.id))
          },
        })
      } else await lockPurchaseOrders(tx, [poId])
      const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: { reference: true, lines: { select: { id: true } } } })
      if (!po) throw new Error('PO not found')
      const lineIds = po.lines.map((l) => l.id)
      const blocks = await findLiveAsnBlocks(tx, lineIds)
      if (blocks.length > 0) {
        throw new Error(`${po.reference} still has an open warehouse ASN (${[...new Set(blocks.map((b) => b.externalAsnId))].join(', ')}). Use Recheck booked-in on it instead.`)
      }
      const folded = await foldRetiredAsnCreditIntoPurchaseOrder(tx, { poId, reference: po.reference, poLineIds: lineIds })
      return { reference: po.reference, folded }
    }, STOCK_TX_OPTIONS)
    if (result.folded.lines.length > 0) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: poId,
        action: 'retired_asn_credit_reconciled',
        tag: 'purchase',
        level: 'INFO',
        description: `Folded ${result.folded.foldedQty} unit(s) of warehouse stock credit on retired ASN(s) into the received quantity of ${result.reference}`,
        metadata: { reference: result.reference, foldedQty: result.folded.foldedQty, lines: result.folded.lines },
      })
    }
    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${poId}`)
    return {
      success: true,
      foldedQty: result.folded.foldedQty,
      message: result.folded.lines.length > 0
        ? `Reconciled ${result.folded.foldedQty} unit(s) from retired warehouse ASNs into the received quantity.`
        : 'Nothing to reconcile: no retired warehouse ASN holds unreconciled stock credit on this order.',
    }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function advancePoStatus(
  id: string,
  targetStatus: 'PO_SENT' | 'RFQ_SENT' | 'QUOTE_RECEIVED' | 'SHIPPED' | 'CLOSED',
  payload?: { trackingNumber?: string; shippingProvider?: string; marginOverrideNote?: string },
  system?: SystemImportContext,
  /** System actor only: when the order was really placed with the supplier (a copied order). Ignored for a signed-in caller. */
  sentAt?: Date,
): Promise<{ success: boolean; error?: string; notice?: string; warnings?: string[]; closedShort?: boolean }> {
  try {
    // A system-actor context (the Qoblex delta sync) replaces the session check; anything that is not the real capability takes the permission check, so a forged argument fails closed.
    let session: Awaited<ReturnType<typeof requirePermission>> | null = null
    if (system?.systemImportToken !== SYSTEM_IMPORT) session = await requirePermission('purchasing.create')
    // Minimum gross margin (o3d-hqvrp.380): placing the order is the commitment, so it is checked inside the transaction below, under the
    // PO row lock, from the stored line costs and values read through that transaction.
    // o3d-d0gog: the close-short revaluation inside the transaction needs the chart; read it first, over the pool.
    const closeChart = targetStatus === 'CLOSED' ? await tryReadLandedCostChartBeforeTx() : undefined
    const result = await db.$transaction(async (tx) => {
      // Closing a GOODS order may reallocate the unreceived freight share onto the received units (close-short), which revalues
      // cost layers: it takes the whole revaluation scope first, which includes the order row.
      const typeProbe = targetStatus === 'CLOSED' ? await tx.purchaseOrder.findUnique({ where: { id }, select: { type: true } }) : null
      // The linked freight orders are locked with it: closing may complete them (linked-freight-receipt.ts).
      if (typeProbe?.type === 'GOODS') await lockLandedCostRevaluationScope(tx, { primaryPoIds: [id, ...await linkedFreightOrderIds(tx, [id])] })
      else await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`
      const existing = await tx.purchaseOrder.findUnique({ where: { id }, select: { status: true, reference: true, type: true } })
      if (!existing) throw new Error('PO not found')
      if (existing.status === targetStatus) {
        return { existing, changed: false, preferredSupplierUpdate: { productIds: [], updatedCount: 0 }, retired: null as RetireOutcome | null }
      }
      const transition = validatePurchaseOrderStatusTransition(existing.status, targetStatus)
      if (!transition.success) throw new Error(transition.error)
      // The approval gate, under the row lock taken above: an approval, an edit or a threshold change cannot slip between this check and the status write.
      // The approval gate does not judge a system actor: the order was placed with the supplier in the incumbent system, and this only mirrors it.
      if (targetStatus === 'PO_SENT' && system?.systemImportToken !== SYSTEM_IMPORT) await assertPoApprovedForSend(tx, id)

      // Close: one operation at every stage. Nothing landed -> the order is retired; something landed -> close-short (the
      // received stock and its cost stay, the unreceived balance is dropped). A live warehouse ASN refuses. Read and written
      // under the row lock taken above, so a receipt cannot land between the facts and the status write.
      if (targetStatus === 'CLOSED') {
        const retired = await retirePurchaseOrderLocked(tx, id, 'close', undefined, closeChart)
        return { existing, changed: true, preferredSupplierUpdate: { productIds: [], updatedCount: 0 }, retired }
      }

      const now = new Date()
      const data: Record<string, unknown> = { status: targetStatus }
      if (targetStatus === 'RFQ_SENT') data.rfqSentAt = now
      if (targetStatus === 'PO_SENT') data.poSentAt = system?.systemImportToken === SYSTEM_IMPORT && sentAt && !Number.isNaN(sentAt.getTime()) ? sentAt : now
      if (targetStatus === 'SHIPPED') {
        if (payload?.trackingNumber) data.trackingNumber = payload.trackingNumber
        if (payload?.shippingProvider) data.shippingProvider = payload.shippingProvider
      }

      // The minimum-margin guard is not applied to a system actor either (the order is already placed; the first-load import is not assessed for the same reason).
      if (targetStatus === 'PO_SENT' && existing.type === 'GOODS' && session) {
        const stored = await tx.purchaseOrderLine.findMany({ where: { poId: id }, select: { productId: true, unitCostBase: true } })
        // Threshold, prices, categories and sales VAT all read through the transaction now that the PO row is locked: a price cut, a raised or removed
        // minimum or a tax change that committed earlier is seen, and nothing from before the lock is trusted.
        const lockedCtx = await loadMarginGuardContextUnderLock(tx, stored.map((l) => l.productId))
        const outcome = decideGuard(lockedCtx, lockedCtx ? assessGuardLines(lockedCtx, stored) : [], { role: session.user.role, overrideNote: payload?.marginOverrideNote, verb: 'send' })
        if (outcome.kind === 'refused') throw new MarginBlockedError(outcome.message)
        if (outcome.override) await recordMarginOverride(tx, { poId: id, reference: existing.reference, userId: session.user.id ?? null, verb: 'send', note: outcome.override.note, below: outcome.override.below })
      }

      await tx.purchaseOrder.update({ where: { id }, data })
      // A freight order placed after its goods are already all in has nothing left to wait for.
      if (existing.type === 'FREIGHT' && (targetStatus === 'PO_SENT' || targetStatus === 'SHIPPED')) await receiveCompletedFreightOrders(tx, [id])
      const preferredSupplierUpdate = targetStatus === 'PO_SENT' && session
        ? await updatePreferredSuppliersForPlacedPurchaseOrder(tx, id, now)
        : { productIds: [], updatedCount: 0 }
      return { existing, changed: true, preferredSupplierUpdate, retired: null as RetireOutcome | null }
    }, STOCK_TX_OPTIONS)
    if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath('/purchase-orders')
    if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath(`/purchase-orders/${id}`)
    const warnings: string[] = []
    if (result.changed && result.retired) {
      warnings.push(...await settleCloseShortRevaluation(result.retired.landedCostRecalc, result.retired, id))
    }
    if (result.changed) {
      await logActivity(withSystemActor({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: result.retired && isClosedShort(result.retired) ? 'closed_short' : 'status_changed',
        tag: 'purchase',
        level: 'INFO',
        description: result.retired
          ? describeRetireOutcome(result.retired, 'close')
          : `Advanced PO ${result.existing.reference} to ${targetStatus}`,
        metadata: {
          reference: result.existing.reference,
          previousStatus: result.existing.status,
          newStatus: targetStatus,
          preferredSupplierUpdatedCount: result.preferredSupplierUpdate.updatedCount,
          preferredSupplierCandidateCount: result.preferredSupplierUpdate.productIds.length,
          ...(result.retired ? { keptReceivedStock: result.retired.keptReceivedStock, receivedQty: result.retired.landedQty, droppedQty: result.retired.droppedQty } : {}),
        },
      }, system))
      const billedAheadWarning = result.retired ? describeBilledAhead(result.retired.billedAhead) : null
      if (billedAheadWarning && result.retired) {
        warnings.push(billedAheadWarning)
        try {
          await logActivity(withSystemActor({
            entityType: 'PURCHASE_ORDER',
            entityId: id,
            action: 'closed_billed_ahead_of_receipt',
            tag: 'purchase',
            level: 'WARNING',
            description: `${result.retired.reference}: ${billedAheadWarning}`,
            metadata: { reference: result.retired.reference, lines: result.retired.billedAhead },
          }, system))
        } catch (logError) {
          console.error('Failed to log billed-ahead warning:', logError)
        }
      }
    }

    return {
      success: true,
      ...(result.retired ? { notice: describeRetireOutcome(result.retired, 'close') } : {}),
      ...(result.retired && isClosedShort(result.retired) ? { closedShort: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  } catch (e) {
    if (e instanceof MarginBlockedError) return { success: false, error: e.message }
    if (e instanceof PoApprovalRequiredError) {
      await logActivity(withSystemActor({
        entityType: 'PURCHASE_ORDER', entityId: id, action: 'send_refused_unapproved', tag: 'purchase', level: 'WARNING',
        description: `PO ${id} was not advanced to ${targetStatus}: it needs approval first`, metadata: { targetStatus },
      }, system)).catch(() => undefined)
      return { success: false, error: e.message }
    }
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'status_changed',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to advance PO ${id} status: ${String(e)}`,
      metadata: null,
    }, system))
    return { success: false, error: String(e) }
  }
}

/**
 * Queue the PO PDF email for the supplier on the email outbox and log the outcome on the PO. Never throws: the outcome is the result.
 * Nothing is sent from here: the outbox drain delivers it under the installation's SMTP settings, suppression list and maintenance
 * mode, exactly as order confirmations are, so a stage with no SMTP configured keeps it queued/failed rather than mailing anyone.
 */
async function queuePurchaseOrderEmail(id: string, reference: string, supplierEmail: string | null): Promise<PoSendResult> {
  // Defence in depth: the one place an email is queued refuses an order that needs approval it does not have, whichever caller got here.
  try {
    await assertPoApprovedForSend(db, id)
  } catch (e) {
    if (e instanceof PoApprovalRequiredError) return { status: 'failed', message: e.message }
    throw e
  }
  const result = await runPoSend(supplierEmail, {
    isEnabled: isPurchaseOrderEmailEnabled,
    queue: async (to) => {
      const queued = await getPurchaseOrderQueueData(id)
      return queueEmail({
        kind: PURCHASE_ORDER_EMAIL_KIND,
        to,
        subject: queued.subject,
        html: 'queued',
        referenceType: PURCHASE_ORDER_EMAIL_REFERENCE_TYPE,
        referenceId: id,
      })
    },
  })
  try {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: result.status === 'queued' ? 'email_queued' : 'email_not_queued',
      tag: 'purchase',
      level: result.status === 'failed' ? 'WARNING' : 'INFO',
      description: `PO ${reference}: ${result.message}`,
      metadata: { reference, sendStatus: result.status },
    })
  } catch (logError) {
    console.error('Failed to log PO email outcome:', logError)
  }
  return result
}

/**
 * "Confirm & Send PO": confirm the order (PO_SENT) and then email the PO PDF to the supplier. The two steps are separate: the
 * confirmation commits first, and a supplier with no address or a failed enqueue leaves the order confirmed and says so in `send`.
 */
export async function confirmAndSendPurchaseOrder(
  id: string,
  options?: { marginOverrideNote?: string },
): Promise<{ success: boolean; error?: string; warnings?: string[]; send?: PoSendResult }> {
  const advanced = await advancePoStatus(id, 'PO_SENT', options?.marginOverrideNote ? { marginOverrideNote: options.marginOverrideNote } : undefined)
  if (!advanced.success) return { success: false, error: advanced.error }
  let send: PoSendResult
  try {
    // An order that is already PO_SENT is a no-op for the advance above, so the email half checks the gate itself.
    await assertPoApprovedForSend(db, id)
    const po = await getPurchaseOrderQueueData(id)
    send = await queuePurchaseOrderEmail(id, po.reference, po.supplierEmail)
  } catch (e) {
    if (e instanceof PoApprovalRequiredError) return { success: false, error: e.message }
    send = { status: 'failed', message: `The order is confirmed, but the email could not be queued (${e instanceof Error ? e.message : String(e)}). Use "Email PO" to retry.` }
  }
  return { success: true, ...(advanced.warnings ? { warnings: advanced.warnings } : {}), send }
}

/** Email (or re-email) the PO PDF of an already confirmed order. */
export async function sendPurchaseOrderEmail(id: string): Promise<{ success: boolean; error?: string; send?: PoSendResult }> {
  try {
    await requirePermission('purchasing.create')
    const po = await getPurchaseOrderQueueData(id)
    if (['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED', 'CANCELLED'].includes(po.status)) {
      return { success: false, error: 'Confirm the purchase order before emailing it to the supplier.' }
    }
    await assertPoApprovedForSend(db, id)
    const send = await queuePurchaseOrderEmail(id, po.reference, po.supplierEmail)
    return { success: send.status === 'queued' || send.status === 'already_queued', ...(send.status === 'queued' || send.status === 'already_queued' ? {} : { error: send.message }), send }
  } catch (e) {
    if (e instanceof PoApprovalRequiredError) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

/**
 * Email the RFQ PDF of an order still at the quotation stage to the supplier. Queued on the outbox like the PO email (same switch, same
 * SMTP, same suppression list); nothing is sent from here. The result says what happened, including "switched off".
 */
export async function sendRfqEmail(id: string): Promise<{ success: boolean; error?: string; send?: PoSendResult }> {
  try {
    await requirePermission('purchasing.create')
    const po = await getRfqQueueData(id)
    if (!['DRAFT', 'RFQ_SENT'].includes(po.status)) {
      return { success: false, error: 'An RFQ can only be emailed while the order is a draft or RFQ sent.' }
    }
    const send = await runPoSend(po.supplierEmail, {
      isEnabled: isPurchaseOrderEmailEnabled,
      queue: async (to) => queueEmail({
        kind: RFQ_EMAIL_KIND,
        to,
        subject: po.subject,
        html: 'queued',
        referenceType: RFQ_EMAIL_REFERENCE_TYPE,
        referenceId: id,
      }),
    })
    const ok = send.status === 'queued' || send.status === 'already_queued'
    const message = rfqSendMessage(send)
    try {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: ok ? 'rfq_email_queued' : 'rfq_email_not_queued',
        tag: 'purchase',
        level: send.status === 'failed' ? 'WARNING' : 'INFO',
        description: `RFQ ${po.reference}: ${message}`,
        metadata: { reference: po.reference, sendStatus: send.status },
      })
    } catch (logError) {
      console.error('Failed to log RFQ email outcome:', logError)
    }
    return { success: ok, ...(ok ? {} : { error: message }), send: { ...send, message } }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/** The PO send messages talk about a confirmed order; an RFQ's own wording. */
function rfqSendMessage(send: PoSendResult): string {
  switch (send.status) {
    case 'queued': return `The RFQ PDF is queued to be emailed to ${send.to}.`
    case 'already_queued': return `An RFQ email to ${send.to} is already queued and not yet delivered, so no second one was added.`
    case 'disabled': return 'Emailing suppliers is switched off (Settings > Documents), so nothing was sent. The RFQ PDF can still be downloaded and emailed to the supplier by hand.'
    case 'no_supplier_email': return 'The supplier has no email address, so nothing was sent. An address on the supplier record, or the downloaded RFQ PDF sent by hand, is needed.'
    case 'invalid_supplier_email': return 'The supplier\'s email address is not valid, so nothing was sent.'
    default: return `The RFQ email could not be queued (${send.message.replace(/^.*\(([^)]*)\).*$/, '$1')}).`
  }
}

/** The Settings > Documents switch for emailing POs to suppliers (admin only). Coordinates with sends in flight: see the send lock. */
export async function setPurchaseOrderEmailEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('settings.company')
    await savePurchaseOrderEmailEnabled(enabled === true)
    await logActivity({
      entityType: 'SETTING', entityId: 'purchase_order_email_enabled', action: 'setting_changed', tag: 'settings', level: 'INFO',
      description: `Emailing purchase orders to suppliers switched ${enabled ? 'ON' : 'OFF'}`,
    })
    revalidatePath('/settings/company')
    revalidatePath('/purchase-orders')
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/** The Settings > Purchasing approval threshold, as the stored text ('' = no gate) with the base currency it is measured in. */
export async function getPoApprovalThresholdSetting(): Promise<{ value: string; baseCurrency: string }> {
  await requirePermission('settings.company')
  const [row, baseCurrency] = await Promise.all([
    db.setting.findUnique({ where: { key: PO_APPROVAL_THRESHOLD_SETTING_KEY }, select: { value: true } }),
    getBaseCurrencyCode(),
  ])
  const threshold = await readApprovalThreshold({ setting: { findUnique: async () => row } })
  return { value: threshold ? threshold.toFixed() : '', baseCurrency }
}

/** Set (or, blank / 0, clear) the approval threshold: goods POs at or above it, ex VAT in base currency, need approval before they are sent. */
export async function setPoApprovalThreshold(raw: string): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('settings.company')
    const parsed = validateApprovalThresholdInput(String(raw ?? ''))
    if (!parsed.ok) return { success: false, error: parsed.error }
    await db.setting.upsert({
      where: { key: PO_APPROVAL_THRESHOLD_SETTING_KEY },
      create: { key: PO_APPROVAL_THRESHOLD_SETTING_KEY, value: parsed.stored },
      update: { value: parsed.stored },
    })
    await logActivity({
      entityType: 'SETTING', entityId: PO_APPROVAL_THRESHOLD_SETTING_KEY, action: 'setting_changed', tag: 'settings', level: 'INFO',
      description: parsed.stored === '' ? 'Purchase order approval switched OFF (no threshold)' : `Purchase order approval threshold set to ${parsed.stored} (base currency, ex VAT)`,
    })
    revalidatePath('/settings/company')
    revalidatePath('/purchase-orders')
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/**
 * Approve a purchase order that needs approval (goods, ex-VAT base total at or above the threshold). Needs `purchasing.approve`, and the
 * approver must not be the order's creator. Done under the order's row lock so it serialises with an edit and with the send paths: it
 * snapshots the total, supplier and currency it is approving, and an edit that lands later and raises the total clears it.
 */
export async function approvePurchaseOrder(id: string): Promise<{ success: boolean; error?: string; alreadyApproved?: boolean }> {
  try {
    const session = await requirePermission('purchasing.approve')
    const outcome = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`
      const po = await tx.purchaseOrder.findUnique({ where: { id }, select: { ...PO_APPROVAL_FACTS_SELECT, status: true, reference: true, createdById: true } })
      if (!po) return { refused: 'PO not found' }
      if (po.type !== 'GOODS') return { refused: 'Only goods purchase orders are approved.' }
      if (!PO_APPROVAL_STATUSES_OPEN_FOR_APPROVAL.includes(po.status)) return { refused: `A ${po.status} purchase order cannot be approved.` }
      const threshold = await readApprovalThreshold(tx)
      const state = evaluatePoApproval(po, threshold)
      if (!state.required) return { refused: 'This purchase order does not need approval.' }
      if (state.approved) return { alreadyApproved: true as const, reference: po.reference }
      // An order with no stored creator (imported, or created before the column existed) is attributed from the activity log's create entry. If the
      // creator still cannot be established, self-approval cannot be ruled out, so the order is refused until someone re-saves it (see below).
      const creatorId = po.createdById ?? (await tx.activityLog.findFirst({ where: { entityType: 'PURCHASE_ORDER', entityId: id, action: 'created', userId: { not: null } }, orderBy: { createdAt: 'asc' }, select: { userId: true } }))?.userId ?? null
      if (!creatorId) return { refused: PO_APPROVAL_CREATOR_UNKNOWN_MESSAGE }
      if (approverIsRequester(creatorId, session.user.id)) return { refused: PO_APPROVAL_SELF_MESSAGE }
      const approvedTotalBase = approvalSpendBase(po)
      await tx.purchaseOrder.update({
        where: { id },
        data: { approvedById: session.user.id, approvedAt: new Date(), approvedTotalBase, approvedSupplierId: po.supplierId, approvedCurrency: po.currency },
      })
      return { approved: true as const, reference: po.reference, approvedTotalBase: approvedTotalBase.toFixed(4) }
    }, STOCK_TX_OPTIONS)
    if ('refused' in outcome) return { success: false, error: outcome.refused }
    if ('alreadyApproved' in outcome) return { success: true, alreadyApproved: true }
    try {
      await logActivity({
        entityType: 'PURCHASE_ORDER', entityId: id, action: 'approved', tag: 'purchase', level: 'INFO',
        description: `Approved PO ${outcome.reference} (${outcome.approvedTotalBase} base, ex VAT)`,
        metadata: { reference: outcome.reference, approvedTotalBase: outcome.approvedTotalBase, approvedById: session.user.id },
      })
    } catch (logError) {
      console.error('Failed to log PO approval:', logError)
    }
    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${id}`)
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

export async function updatePoTracking(
  id: string,
  payload: { trackingNumber?: string; shippingProvider?: string },
): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('purchasing.create')
    const existing = await db.purchaseOrder.findUnique({ where: { id }, select: { status: true, reference: true } })
    if (!existing) return { success: false, error: 'PO not found' }

    await db.purchaseOrder.update({
      where: { id },
      data: {
        trackingNumber: payload.trackingNumber ?? null,
        shippingProvider: payload.shippingProvider ?? null,
      },
    })
    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${id}`)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'tracking_updated',
      tag: 'purchase',
      level: 'INFO',
      description: `Updated tracking for PO ${existing.reference}: ${payload.shippingProvider ?? '—'} / ${payload.trackingNumber ?? '—'}`,
      metadata: { reference: existing.reference, ...payload },
    })
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/**
 * Save the internal note on one PO line, on any order status (it is a remark, not a money or stock field, so it does not wait for a draft).
 * The note is never printed on the supplier PO PDF or sent in the supplier email. Blank clears it.
 */
export async function updatePoLineNote(
  poLineId: string,
  notes: string | null,
): Promise<{ success: boolean; notes?: string | null; error?: string }> {
  try {
    await requirePermission('purchasing.create')
    const line = await db.purchaseOrderLine.findUnique({ where: { id: poLineId }, select: { id: true, poId: true, po: { select: { reference: true } } } })
    if (!line) return { success: false, error: 'PO line not found' }
    const saved = normalizePoLineNotes(notes)
    await db.purchaseOrderLine.update({ where: { id: poLineId }, data: { notes: saved } })
    const postCommit = await runPostCommit(async () => {
      revalidatePath(`/purchase-orders/${line.poId}`)
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: line.poId,
        action: 'line_note_updated',
        tag: 'purchase',
        level: 'INFO',
        description: `${saved ? 'Updated' : 'Cleared'} the internal note on a line of PO ${line.po.reference}`,
        metadata: { reference: line.po.reference, poLineId },
      })
    }, 'Failed to record the line note change')
    void postCommit // the note is saved either way; a failed audit entry must not report it as unsaved
    return { success: true, notes: saved }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

const PO_RECEIPT_TOKEN_CONFLICT = 'This request was already used for a different receipt. Nothing was booked.'

export async function receivePurchaseOrder(
  id: string,
  receiptLines: ReceiptLineInput[],
  notes?: string,
  options?: {
    confirmWarehouseDivergence?: boolean
    idempotencyToken?: string
    /** The instant of the receipt EVENT, whose exchange rate values the goods (the same as-of lookup an operator receipt dated then gets). Honoured ONLY for a system actor (the Qoblex delta sync, which copies a receipt Qoblex booked earlier); every other caller gets "now". */
    receiptAt?: Date
    /** Value the goods from the IMS's own exchange-rate table at the receipt instant ONLY: no Xero prepayment read, no prepayment lock read or written (the held-outbound rule). Honoured ONLY for a system actor; every other caller gets the full per-event FX behaviour. */
    fxFromRateTableOnly?: boolean
    /** A token already used for a DIFFERENT receipt (another order, other lines or quantities) is refused as a conflict instead of answered as booked. */
    bindTokenToPayload?: boolean
    /** Leave amounts out of the warnings whatever the caller's role (the scanner API never carries costs). */
    withholdCosts?: boolean
  },
  system?: SystemImportContext,
): Promise<{ success: boolean; error?: string; warnings?: string[]; code?: 'conflict' }> {
  try {
    // A system-actor context (the Qoblex delta sync) replaces the session check; anything that is not the real capability takes the permission check, so a forged argument fails closed.
    let receiveSession: Awaited<ReturnType<typeof requirePermission>> | null = null
    if (system?.systemImportToken !== SYSTEM_IMPORT) receiveSession = await requirePermission('purchasing.receive')
    const po = await db.purchaseOrder.findUnique({
      where: { id },
      select: {
        id: true,
        reference: true,
        status: true,
        fxRateToBase: true,
        destinationWarehouseId: true,
        lines: {
          select: {
            id: true,
            productId: true,
            qty: true,
            qtyReceived: true,
            qtyReopened: true,
            qtyReplaced: true,
            qtyClosedShort: true,
            qtyClosedBilled: true,
            unitCostBase: true,
            landedUnitCostBase: true,
            totalBase: true,
            product: { select: { weight: true, sku: true } },
          },
        },
        freightCostLines: {
          select: { id: true, amountBase: true, distributionMethod: true },
        },
        landedCostLinks: {
          // o3d-8m8pe: this pre-transaction read is not consumed for cost (the in-transaction `currentPo`
          // read below is), but a reader of this relation that skips cancelled freight is the invariant;
          // derived from the shared predicate so a later use of `po.landedCostLinks` cannot reintroduce it.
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
    if (!po) return { success: false, error: 'PO not found' }

    // opys: duplicate submission of a receipt that already committed. Skip the DB write and the (duplicate) activity log, but still
    // run the best-effort, idempotent catch-up effects: if the first submission crashed AFTER commit but before these ran, the
    // retry self-heals them (they're also covered by the daily reconcile, so a miss is transient either way).
    const answerAlreadyApplied = async (lines: ReceiptLineInput[]): Promise<{ success: true }> => {
      if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath('/purchase-orders')
      if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath(`/purchase-orders/${id}`)
      const replayProductIds = [
        ...new Set(
          lines
            .map((rl) => po.lines.find((line) => line.id === rl.poLineId)?.productId)
            .filter((value): value is string => !!value),
        ),
      ]
      try {
        await allocateBackordersForProducts(replayProductIds, {
          source: 'purchase_receipt',
          referenceId: id,
          referenceLabel: `PO receipt ${po.reference}`,
        })
      } catch (allocError) {
        console.error(allocError)
      }
      // A system actor (the Qoblex delta sync) queues no outbound stock push: the stores stay as the held settings leave them.
      if (system?.systemImportToken !== SYSTEM_IMPORT) try {
        await enqueueStockSync(replayProductIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
      return { success: true }
    }
    // A committed token is answered BEFORE any refusal that depends on state: the first submission may have completed the order
    // or taken the outstanding quantity, and its retry must still be told it was booked.
    if (options?.idempotencyToken) {
      const earlier = z.array(ReceiptLineInputSchema).safeParse(receiptLines)
      if (earlier.success) {
        const lines = earlier.data.filter((rl) => rl.qtyReceived > 0)
        if (options.bindTokenToPayload) {
          const match = await matchCommittedPoReceipt(db, { token: options.idempotencyToken, poId: id, lines })
          if (match === 'same') return await answerAlreadyApplied(lines)
          if (match === 'conflict') return { success: false, code: 'conflict', error: PO_RECEIPT_TOKEN_CONFLICT }
        } else {
          const committed = await db.stockMovement.findFirst({
            where: { idempotencyKey: { startsWith: `purchase-receipt:${options.idempotencyToken}:` }, referenceId: id },
            select: { id: true },
          })
          if (committed) return await answerAlreadyApplied(lines)
        }
      }
    }

    if (!['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED'].includes(po.status)) {
      return { success: false, error: 'PO cannot be received in its current status' }
    }

    // rf0l: reject malformed receipt input (NaN/Infinity/negative qty, missing
    // ids) before it reaches the cost-layer/stock-level write path.
    const parsed = z.array(ReceiptLineInputSchema).safeParse(receiptLines)
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid receipt line' }
    }

    const linesWithQty = parsed.data.filter((rl) => rl.qtyReceived > 0)
    if (!linesWithQty.length) return { success: false, error: 'No quantities to receive' }
    const [accountingSettings, receiptWarehouseNames] = await Promise.all([
      getAccountingSettings(),
      db.warehouse.findMany({
        where: { id: { in: linesWithQty.map((rl) => rl.warehouseId) } },
        select: { id: true, name: true },
      }),
    ])
    const whNameMap = Object.fromEntries(receiptWarehouseNames.map((w) => [w.id, w.name]))
    const warehouseNamesList = [...new Set(linesWithQty.map((rl) => whNameMap[rl.warehouseId] ?? rl.warehouseId))].join(', ')

    // "Available in purchase orders": a restricted warehouse is refused as a receipt location unless it is this order's own
    // destination (an order placed before the flag was turned off still receives, with a warning). WMS-driven receipts
    // (ASN / book-in) never come through here.
    const receiptLocations = await checkReceiptLocations(db, po.destinationWarehouseId, linesWithQty.map((rl) => rl.warehouseId))
    if (receiptLocations.refusal) return { success: false, error: receiptLocations.refusal }

    // Per-row sanity: warehouse present, PO line exists.
    for (const rl of linesWithQty) {
      if (!rl.warehouseId) return { success: false, error: 'Warehouse is required for each line' }
      if (!po.lines.find((l) => l.id === rl.poLineId)) return { success: false, error: 'Invalid PO line' }
    }
    // o3d-papk follow-up: a line with a live warehouse ASN is booked in through the ASN, not by hand. This unlocked read
    // only gives the operator the answer early; the authoritative check is in the transaction below, under the PO lock.
    // Skipped when the call carries an idempotency token: a retry of a receipt that already committed must reach the
    // in-transaction idempotency check and report success, and the in-transaction refusal still covers a fresh receipt.
    if (!options?.idempotencyToken) {
      try {
        await assertNoLiveAsnForReceipt(db, po.reference, linesWithQty.map((rl) => rl.poLineId))
      } catch (refusal) {
        if (refusal instanceof ManualReceiptRefusedByLiveAsnError) return { success: false, error: refusal.message }
        throw refusal
      }
    }
    // mgyk: validate SUMMED qty per PO line against outstanding, not per row. A single
    // receipt may legitimately split one line across warehouses, but the TOTAL must not
    // over-receive it — the old per-row check let two rows for the same line each pass
    // (each ≤ outstanding) while their sum exceeded it.
    //
    // o3d-papk: OUTSTANDING means `qty - LANDED`, where landed counts the units the WMS alignment has already
    // brought into stock (they sit on wms_asn_line_maps, never on qtyReceived). This pre-transaction read is
    // only an early, UNLOCKED refusal; the authoritative check is the in-transaction one below, read under
    // the purchase_orders row lock.
    const receiveByPoLine = sumReceiptQtyByPoLine(linesWithQty)
    const earlyOutstanding = await loadPurchaseOrderLineOutstandingQty(
      db,
      po.lines.map((l) => ({ id: l.id, qty: l.qty, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled, qtyReceived: l.qtyReceived, poStatus: po.status })),
    )
    for (const [poLineId, totalQty] of receiveByPoLine) {
      const outstanding = requirePoLineOutstandingQty(earlyOutstanding, poLineId).total
      if (roundQuantity(totalQty, 6).greaterThan(roundQuantity(outstanding, 6))) {
        return { success: false, error: `Cannot receive more than outstanding qty (${roundQuantity(outstanding, 6).toNumber()})${closedUnitsHint(po.lines.find((l) => l.id === poLineId))}` }
      }
    }

    // audit-H7: lines received into a warehouse other than the PO destination
    // send stock + cost layers to the wrong site (and landed-cost distribution
    // assumed the planned location). Require explicit confirmation, and record
    // the divergence on the receipt log.
    const divergentLines = findDivergentReceiptLines({
      destinationWarehouseId: po.destinationWarehouseId,
      lines: linesWithQty.map((rl) => ({ poLineId: rl.poLineId, warehouseId: rl.warehouseId })),
    })
    if (divergentLines.length > 0 && !options?.confirmWarehouseDivergence) {
      return {
        success: false,
        error: `${divergentLines.length} line(s) are being received into a warehouse other than the PO destination. Confirm the divergence to proceed.`,
      }
    }

    const receiptRef = `RCP-${po.reference}-${Date.now().toString(36).toUpperCase()}`
    const idempotencyToken = options?.idempotencyToken
    // o3d-j625 r3 (Codex HIGH 1 family): what the accounting enqueue inside the transaction answered,
    // so a decline is reported after the commit instead of disappearing. `null` = the enqueue never ran.
    // A HOLDER, NOT A BARE `let` (the idiom lib/accounting.ts uses for the same reason). TypeScript
    // narrows a `let` by the assignments it can SEE, and the assignment here happens inside a callback
    // it cannot — so the variable collapses to its initialiser's type and every later read of it is
    // type-checked against a value the compiler believes is the only one possible. The runtime is
    // unaffected, which is exactly what makes it dangerous: the guard still works and the types stop
    // being able to say so. A property of an object is re-widened by the intervening call.
    const receiptPostingOutcome: { outcome?: EnqueueOutcomeLike } = {}
    // Switch landed_cost_floor_cogs_enabled: the floored-credit journal's answer, reported after the commit (a holder, for the reason above).
    const floorCogsOutcome: { result?: LandedFloorCogsResult } = {}
    // Per-event FX (o3d-hqvrp.51 step 2): ask Xero for the order's supplier prepayment where the answer is not already known (a used lock, a recent read,
    // a "no prepayment" answer inside its cache window), BEFORE the transaction (a network call never runs inside it). A no-op while the switch is off or
    // for a base-currency order. A refusal (ambiguous prepayment, failed read) returns here, unwritten, and is logged (LOW-8). A retry that carries an
    // idempotency token for a receipt that already committed asks Xero nothing: the transaction reports it applied (LOW-8).
    let purchaseFxChecks: PrepaymentChecks = new Map()
    const alreadyCommitted = idempotencyToken
      ? await db.stockMovement.findFirst({ where: { idempotencyKey: { startsWith: `purchase-receipt:${idempotencyToken}:` } }, select: { id: true } })
      : null
    const fxFromRateTableOnly = system?.systemImportToken === SYSTEM_IMPORT && options?.fxFromRateTableOnly === true
    // A receipt of replacement units only needs no exchange rate: they come back at the value that left. Decided from the unlocked read, and
    // checked again under the lock below.
    const replacementOnly = [...receiveByPoLine.keys()].every((poLineId) => requirePoLineOutstandingQty(earlyOutstanding, poLineId).ordinary.lte(0))
    if (!alreadyCommitted && !fxFromRateTableOnly && !replacementOnly) {
      try {
        // MED-A: a manual receipt always asks Xero (an operator is waiting, and a prepayment may have been recorded a moment ago).
        purchaseFxChecks = await preparePurchaseReceiptFx([id], { cache: 'manual' })
      } catch (refusal) {
        if (!isPurchaseFxRefusalError(refusal)) throw refusal
        await logActivity(withSystemActor({
          entityType: 'PURCHASE_ORDER',
          entityId: id,
          action: 'purchase_receipt_fx_refused',
          tag: 'purchase',
          level: 'WARNING',
          description: `Receipt of ${po.reference} refused before it started: ${refusal.message}`,
          metadata: { transient: refusal.transient },
        }, system))
        return { success: false, error: refusal.message }
      }
    }
    const receiptInstant = system?.systemImportToken === SYSTEM_IMPORT && options?.receiptAt instanceof Date && !Number.isNaN(options.receiptAt.getTime()) ? options.receiptAt : new Date()
    const receiptResult = await db.$transaction(async (tx) => {
      // A scanner requestId may name only one kind of stock write. Before the PO row lock: the claim is the first lock.
      if (idempotencyToken && options?.bindTokenToPayload) await claimRequestId(tx, idempotencyToken, 'receipt')

      // Lock the PO row to prevent concurrent receipts from over-receiving, and with it the freight orders this receipt may complete
      // (one statement, ascending id: see linked-freight-receipt.ts).
      await lockPurchaseOrders(tx, [id, ...await linkedFreightOrderIds(tx, [id])])

      // opys: idempotent receipt. The receiptRef carries Date.now() (unique per
      // submit), so a network retry / double-click would otherwise double-book a
      // partial receipt under the outstanding-qty ceiling. With the PO row locked,
      // detect a prior submission that already FULLY committed its PURCHASE_RECEIPT
      // movements under the same client token and skip — the receipt tx is atomic, so
      // those movements exist only if a prior submission committed in full.
      if (idempotencyToken) {
        const priorReceipt = await tx.stockMovement.findFirst({
          where: { idempotencyKey: { startsWith: `purchase-receipt:${idempotencyToken}:` } },
          select: { id: true },
        })
        if (priorReceipt) {
          if (options?.bindTokenToPayload
            && await matchCommittedPoReceipt(tx, { token: idempotencyToken, poId: id, lines: linesWithQty }) !== 'same') {
            return { tokenConflict: true as const }
          }
          return { alreadyApplied: true as const }
        }
      }

      // AUTHORITATIVE live-ASN refusal, read under the purchase_orders row lock taken above (ASN creation and the booked-in
      // service take the PO first too, so this read cannot race them). After the idempotency check, so a retry of a receipt
      // that already committed still reports success. See lib/domain/wms/po-receipt-asn-guard.ts.
      await assertNoLiveAsnForReceipt(tx, po.reference, linesWithQty.map((rl) => rl.poLineId))

      const currentPo = await tx.purchaseOrder.findUnique({
        where: { id },
        select: {
          reference: true,
          status: true,
          receivedAt: true,
          subtotalBase: true,
          lines: {
            select: {
              id: true,
              productId: true,
              qty: true,
              qtyReceived: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
              unitCostBase: true,
              landedUnitCostBase: true,
              totalBase: true,
              product: { select: { weight: true, sku: true } },
            },
          },
          freightCostLines: {
            select: { id: true, amountBase: true, distributionMethod: true },
          },
          landedCostLinks: {
            // o3d-8m8pe: a CANCELLED freight PO must not contribute to the cost of these units.
            // Cancellation leaves the link row in place, marks the freight PO CANCELLED and the link
            // unallocated, and BOTH landed-cost recalculation paths exclude it
            // (landed-cost-service.ts audit-C3 and audit-izrf). Without this `where` the receipt laid a
            // cost layer, a movement value and a STOCK_RECEIPT journal that INCLUDE freight the business
            // cancelled — overstating inventory and disagreeing with what recalculation computes for the
            // very same units. DERIVED from the single definition, never restated: a second literal copy
            // of the rule is how three readers came to disagree about it in the first place (o3d-6nd55 r2).
            //
            // ON THE STATUS AND NOT ON `allocated`: `allocated` records whether the uplift has been
            // written to `landedUnitCostBase` yet, and valuing a receipt whose freight is NOT yet
            // allocated is the entire purpose of `computeGrossUnitCostBaseByLine` below — filtering on it
            // would zero the ordinary case and replace an overstatement with an understatement.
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
      if (!currentPo) throw new Error('PO not found')
      const canPartiallyReceive = validatePurchaseOrderStatusTransition(currentPo.status, 'PARTIALLY_RECEIVED')
      const canFullyReceive = validatePurchaseOrderStatusTransition(currentPo.status, 'RECEIVED')
      if (!canPartiallyReceive.success && !canFullyReceive.success) {
        throw new Error(canFullyReceive.error)
      }

      // Re-validate outstanding qty under lock — the pre-tx check used a
      // stale snapshot that concurrent receipts could have advanced past. mgyk:
      // validate the SUMMED qty per PO line (a line may be split across warehouses).
      //
      // o3d-papk: read under the purchase_orders row lock taken above, on the TRANSACTION client. Every
      // writer of a PO line's credit columns (alignment, the book-in, the retirement disposal) holds this
      // same row first, so no line lock is needed and none is added.
      const lockedLineMap = new Map(currentPo.lines.map((line) => [line.id, line]))
      const lockedOutstanding = await loadPurchaseOrderLineOutstandingQty(
        tx,
        currentPo.lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: currentPo.status })),
      )
      for (const [poLineId, totalQty] of sumReceiptQtyByPoLine(linesWithQty)) {
        const poLine = lockedLineMap.get(poLineId)
        // An edit that committed between the page load and this lock can have rebuilt the line set (an edit before the first
        // receipt does): the receipt is refused plainly, with nothing written.
        if (!poLine) throw new Error('Invalid PO line: this order was changed while you were receiving. Reload the page and try again.')
        const outstanding = requirePoLineOutstandingQty(lockedOutstanding, poLineId).total
        if (roundQuantity(totalQty, 6).greaterThan(roundQuantity(outstanding, 6))) {
          throw new Error(`Cannot receive more than outstanding qty (${roundQuantity(outstanding, 6).toNumber()}) for line ${poLineId}${closedUnitsHint(poLine)}`)
        }
      }

      // Which units these are: the ordered ones first, then the replacements (oldest return first). Split per receipt row, in row order.
      const unsplit = new Map([...lockedOutstanding].map(([poLineId, o]) => [poLineId, { ordinary: o.ordinary, awaiting: o.awaitingReplacement }]))
      const splits = linesWithQty.map((rl) => {
        const outstanding = unsplit.get(rl.poLineId)
        const qty = roundQuantity(rl.qtyReceived, 6)
        if (!outstanding) return { ordinary: qty, replacement: toDecimal(0) }
        const split = splitReceiptQuantity(outstanding, qty)
        outstanding.ordinary = outstanding.ordinary.sub(split.ordinary)
        outstanding.awaiting = outstanding.awaiting.sub(split.replacement)
        if (split.replacement.gt(0) && qty.decimalPlaces() > 4) throw new Error('A quantity that includes replacements can have at most 4 decimal places')
        return split
      })
      const receivesOrdinary = splits.some((split) => split.ordinary.gt(0))
      // The exchange-rate preparation was skipped for a replacement-only receipt; ordered units are never valued without it.
      if (replacementOnly && receivesOrdinary) throw new Error('This order was changed while you were receiving. Reload the page and try again.')
      const replacementRows = await loadReplacementRows(tx, [...new Set(linesWithQty.filter((_, i) => splits[i]!.replacement.gt(0)).map((rl) => rl.poLineId))])

      // Per-event FX: the goods unit cost at the locked rate, under the PO row lock (null = switch off or a base-currency order: the PO rate, as
      // before). Refuses (rolls back, nothing written) on a missing fx_rates rate, an unmapped variance account or a prepayment not read.
      // Replacement units alone are not valued at any rate of today: they carry the value that left.
      const fxValuation = receivesOrdinary
        ? await resolveReceiptFxValuation(tx, { poId: id, at: receiptInstant, checks: purchaseFxChecks, tableRateOnly: fxFromRateTableOnly })
        : null

      // THE ONE ALLOCATION (landed-cost-allocation.ts): the same cost recalculation will compute for these
      // units, so a receipt followed by a recalculation with unchanged cost lines posts nothing. A negative
      // landed cost is applied, and the zero floor's footprint comes back in `floors`.
      const headerDiscountFactor = headerDiscountFactorForPo(currentPo)
      const landedAllocation = computeLandedCostForPendingLines({
        lines: currentPo.lines.map((line) => ({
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
        directCostLines: currentPo.freightCostLines.map((costLine) => ({
          id: costLine.id,
          amountBase: costLine.amountBase,
          distributionMethod: costLine.distributionMethod,
        })),
        linkedCostLines: currentPo.landedCostLinks.flatMap((link) => (
          link.freightPO.freightCostLines.map((costLine) => ({
            id: costLine.id,
            amountBase: costLine.amountBase,
            distributionMethod: costLine.distributionMethod,
          }))
        )),
      })
      const grossUnitCostBaseByLine = landedAllocation.grossUnitCostBaseByLine
      const floorByPoLine = new Map(landedAllocation.floors.map((floor) => [floor.lineId, floor]))
      // What the floor could not absorb, per PO line, over the quantity THIS receipt lays. Reported after the
      // commit (an activity write uses its own connection) and returned to the operator.
      const creditFloorByPoLine = new Map<string, FlooredLandedCreditEntry>()

      const createdReceipt = await tx.purchaseReceipt.create({
        select: { id: true },
        data: {
          poId: id,
          reference: receiptRef,
          notes: notes || null,
          // A copied receipt is booked after the goods arrived: the arrival instant is kept beside the booking date, for reports.
          ...(system?.systemImportToken === SYSTEM_IMPORT && options?.receiptAt && receiptInstant === options.receiptAt ? { arrivedAt: receiptInstant } : {}),
          // Ties the receipt to the request that booked it, so a repeat is matched against this receipt and no other.
          ...(idempotencyToken ? { externalKey: manualReceiptKey(idempotencyToken) } : {}),
          ...(fxValuation ? { fxRateToBase: fxValuation.storedRateToBase, fxRateSource: fxValuation.source } : {}),
          lines: {
            create: linesWithQty.map((rl, i) => ({
              poLineId: rl.poLineId,
              qtyReceived: rl.qtyReceived,
              warehouseId: rl.warehouseId || null,
              ...(splits[i]!.replacement.gt(0) ? { qtyReplacement: splits[i]!.replacement.toFixed(4) } : {}),
            })),
          },
        },
      })
      // Per-event FX: this receipt lays goods at the lock's rate, so the lock is now used and is never replaced (LOW-11: only here, not when a valuation is merely computed).
      await markPurchaseFxLockUsed(tx, fxValuation, receiptInstant)
      // GR/IR accrual: the goods quantity this receipt lays (the same rounded quantity the layer, the movement and the stock level take), valued at
      // the PO goods unit cost. Recorded below with the stock, in this transaction, whether or not the Xero posting is on.
      const grirReceiptLines: Array<{ poLineId: string; qty: Prisma.Decimal }> = []

      // Accumulate the receipt value in Decimal so the STOCK_RECEIPT journal
      // debit equals the sum of the cost-layer values (qty * Decimal unitCostBase)
      // rather than a float running total (cogs-audit scjz.11).
      let totalReceiptValue = toDecimal(0)
      // Replacement units: the journal amount and sub-ledger amounts are the drawn shares of what their return posted, not a valuation.
      let replacementValue = toDecimal(0)
      const grirReplacementLines: Array<{ poLineId: string; qty: Prisma.Decimal; value: Prisma.Decimal }> = []
      for (const [receiptLineIndex, rl] of linesWithQty.entries()) {
        const poLine = currentPo.lines.find((l) => l.id === rl.poLineId)
        if (!poLine) continue

        // rf0l: round the received qty to the 6dp engine scale ONCE and reuse it
        // everywhere (movement, cost layer, stock level, PO line) so the cost
        // layer never drifts from the stock level. The shared createCostLayer
        // helper applies the same rounding; the direct writes here mirror it.
        const qtyReceived = roundQuantity(rl.qtyReceived, 6)
        // rf0l (Codex): a sub-µ positive qty (e.g. 1e-7) passes the >0 filter but
        // rounds to 0 at the 6dp scale — skip it rather than write a zero-qty
        // movement/layer/stock row.
        if (qtyReceived.lte(0)) continue
        const qtyReceivedStr = qtyReceived.toFixed(6)
        const split = splits[receiptLineIndex]!

        // One movement and one cost layer per part: the ordered units at this receipt's cost, then each drawn value row of the replacements.
        const parts: Array<{ qty: Prisma.Decimal; unitCostBase: Prisma.Decimal; draw: ReplacementDraw | null }> = []
        if (split.ordinary.gt(0)) {
          const unitCostBaseInput = grossUnitCostBaseByLine.get(poLine.id) ?? poLine.unitCostBase
          assertFinitePurchaseReceiptUnitCost(unitCostBaseInput, {
            poLineId: poLine.id,
            poRef: currentPo.reference,
          })
          const unitCostBase = toDecimal(unitCostBaseInput)
          parts.push({ qty: split.ordinary, unitCostBase, draw: null })
          totalReceiptValue = addMoney(totalReceiptValue, multiplyMoney(split.ordinary, unitCostBase))
          const floor = floorByPoLine.get(poLine.id)
          if (floor) {
            const previous = creditFloorByPoLine.get(poLine.id)
            const unabsorbedBase = unabsorbedBaseForQty(floor.unflooredGrossUnitCostBase, split.ordinary)
            creditFloorByPoLine.set(poLine.id, {
              label: poLine.product?.sku ?? poLine.id,
              unabsorbedBase: previous ? previous.unabsorbedBase.add(unabsorbedBase) : unabsorbedBase,
              unflooredGrossUnitCostBase: floor.unflooredGrossUnitCostBase,
            })
          }
        }
        if (split.replacement.gt(0)) {
          const rows = replacementRows.get(poLine.id) ?? []
          for (const draw of drawFromReplacementRows(rows, split.replacement)) {
            // The next receipt row of this line starts where this one stopped.
            const row = rows.find((candidate) => candidate.id === draw.rowId)!
            row.qtyReplaced = row.qtyReplaced.add(draw.qty)
            parts.push({ qty: draw.qty, unitCostBase: draw.unitCostBase, draw })
            replacementValue = addMoney(replacementValue, draw.postedAmount)
            grirReplacementLines.push({ poLineId: poLine.id, qty: draw.qty, value: draw.grirAmount })
          }
        }

        for (const [partIndex, part] of parts.entries()) {
          await tx.stockMovement.create({
            data: {
              type: 'PURCHASE_RECEIPT',
              productId: poLine.productId,
              toWarehouseId: rl.warehouseId,
              qty: part.qty.toFixed(6),
              ...buildStockMovementValueFields({ qty: part.qty, unitCostBase: part.unitCostBase }),
              note: part.draw ? `Replacement received against ${currentPo.reference}` : `Received against ${currentPo.reference}`,
              referenceType: 'PurchaseOrder',
              referenceId: id,
              // opys: dedup anchor for double-submit. Deterministic per (token, line
              // index, part): the same submission retried with the same lines collides on the
              // unique idempotencyKey and is caught by the pre-check above. Stable across
              // retries because the parsed line order is stable for the same input.
              idempotencyKey: idempotencyToken
                ? `purchase-receipt:${idempotencyToken}:${receiptLineIndex}${partIndex > 0 ? `:r${partIndex}` : ''}`
                : null,
            },
          })

          // o3d-chs1h: the stock row is taken BEFORE the cost layer is written, the same direction the supplier return
          // (stock_levels, then cost_layers) and the WMS alignment take them in, so a receipt of one PO and a return of
          // another for the same product and warehouse cannot cycle. The reporting-evidence trigger checks at COMMIT, so
          // the order inside the transaction does not matter to it.
          if (partIndex === 0) {
            await tx.stockLevel.upsert({
              where: {
                productId_warehouseId: {
                  productId: poLine.productId,
                  warehouseId: rl.warehouseId,
                },
              },
              create: {
                productId: poLine.productId,
                warehouseId: rl.warehouseId,
                quantity: qtyReceivedStr,
                reservedQty: 0,
              },
              update: {
                quantity: { increment: qtyReceivedStr },
              },
            })
          }

          await createCostLayer(tx, {
            productId: poLine.productId,
            warehouseId: rl.warehouseId,
            qty: part.qty,
            unitCostBase: part.unitCostBase,
            poLineId: poLine.id,
            isOpeningStock: false,
            ...(part.draw
              ? {
                replacementValueId: part.draw.rowId,
                ...(part.draw.goodsUnitCostBase !== null && part.draw.fxRateToBase !== null
                  ? { purchaseFx: { goodsUnitCostBase: part.draw.goodsUnitCostBase, fxRateToBase: part.draw.fxRateToBase, ...(part.draw.fxRateSource ? { fxRateSource: part.draw.fxRateSource } : {}) } }
                  : {}),
              }
              : purchaseFxLayerFields(fxValuation, poLine.id)),
          })
          if (part.draw) await markReplacementRowReplaced(tx, part.draw.rowId, part.qty)
        }

        await tx.purchaseOrderLine.update({
          where: { id: rl.poLineId },
          data: {
            qtyReceived: { increment: qtyReceivedStr },
            ...(split.replacement.gt(0) ? { qtyReplaced: { increment: split.replacement.toFixed(6) } } : {}),
          },
        })
        if (split.ordinary.gt(0)) grirReceiptLines.push({ poLineId: poLine.id, qty: split.ordinary })
      }
      await recordGrirReceipt(tx, {
        poId: id, sourceRef: createdReceipt.id, keyBase: createdReceipt.id, at: new Date(), lines: grirReceiptLines,
        ...(fxValuation ? { goodsUnitCostByLine: fxValuation.goodsUnitCostBaseByLine } : {}),
      })
      await recordGrirReplacementReceipt(tx, { poId: id, receiptId: createdReceipt.id, at: new Date(), lines: grirReplacementLines })

      const updatedLines = await tx.purchaseOrderLine.findMany({
        where: { poId: id },
        select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true },
      })
      // o3d-papk (D1): "all received" means LANDED >= qty. A line the WMS alignment brought in has a
      // qtyReceived of 0, so the old `qtyReceived >= qty` left such an order PARTIALLY_RECEIVED for ever.
      // Read under the same purchase_orders row lock, after this receipt's own qtyReceived increments.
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
      const receiptTransition = validatePurchaseReceiptStatusUpdate(currentPo.status, newStatus)
      if (!receiptTransition.success) throw new Error(receiptTransition.error)
      const orderedGoodsIn = purchaseOrderOrderedGoodsIn(receiptFacts)
      await tx.purchaseOrder.update({
        where: { id },
        data: {
          status: newStatus,
          // The first date stays: an order reopened for a replacement was received when it first completed.
          ...((allReceived || orderedGoodsIn) && !currentPo.receivedAt && { receivedAt: new Date() }),
        },
      })

      if (allReceived) {
        // o3d-8m8pe (adversarial review HIGH, o3d-c1qdi): the SAME defect as the cost read above, in the
        // full-receipt path. Cancelling a freight order leaves its link row, so an unfiltered read
        // here included the CANCELLED freight PO; the loop below then rejected its status and rolled
        // back the whole receipt (the goods could not be received in full), and `allocated: true`
        // would have marked a cancelled order's cost as applied. Derived from the one shared predicate
        // so allocation, auto-receive and cost cannot disagree about which links count. A cancelled
        // freight PO is SKIPPED, not rejected. Every other state is handled exactly as before.
        const freightLinks = await tx.landedCostLink.findMany({
          where: { primaryPoId: id, ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
          select: { freightPoId: true },
        })
        if (freightLinks.length > 0) {
          await tx.landedCostLink.updateMany({
            where: { primaryPoId: id, ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
            data: { allocated: true },
          })
        }
        // A manual receipt that completes every linked order still refuses freight that was never placed, as before.
        for (const fl of freightLinks) {
          const allLinks = await tx.landedCostLink.findMany({
            where: { freightPoId: fl.freightPoId },
            select: { primaryPO: { select: { status: true } } },
          })
          if (!allLinks.every((link) => link.primaryPO.status === 'RECEIVED')) continue
          const freightPo = await tx.purchaseOrder.findUnique({
            where: { id: fl.freightPoId },
            select: { status: true, type: true },
          })
          if (!freightPo) throw new Error('Linked freight PO not found')
          // Already received, billed or closed: it completed when this order first did (a reopened order completes again), or on its own.
          if (freightPo.status === 'RECEIVED' || freightPo.status === 'INVOICED' || freightPo.status === 'CLOSED') continue
          const freightTransition = freightPo.type === 'FREIGHT'
            ? validateLinkedFreightReceiptStatus(freightPo.status)
            : validatePurchaseOrderStatusTransition(freightPo.status, 'RECEIVED')
          if (!freightTransition.success) throw new Error(freightTransition.error)
        }
      }
      const freightPoIds = await receiveCompletedFreightForGoodsOrders(tx, [id])

      // Gate on the ROUNDED amount: a sub-half-penny receipt value rounds to 0.00 and owes no journal. The replacement part is added after the
      // rounding: it is already the pennies its return posted.
      const receiptJournalValue = receiptJournalAmount(
        addMoney(toDecimal(receiptJournalAmount(totalReceiptValue) ?? 0), replacementValue),
      )
      if (accountingSettings.syncEnabled && receiptJournalValue != null) {
        const amount = receiptJournalValue
        // o3d-nne7i: the two account codes are read HERE, inside the transaction, under the accounting mapping lock (the
        // same lock and reader the WMS book-in uses), not from the pooled read above. A remap committed after that read
        // is therefore posted on the NEW codes, and one that arrives later waits for this commit. Owner decision Q12:
        // re-read in the transaction rather than refuse; the operator's intent is "receive these goods". The connector
        // stays the one `accountingSettings` resolved, which is also the enqueue's chart pin below.
        let inventoryAccount = accountingSettings.inventoryAccount
        let transitAccount = accountingSettings.transitAccount
        if (accountingSettings.connector) {
          await lockAccountingMappingSelection(tx, accountingSettings.connector)
          const lockedAccounts = await readStockReceiptAccountsTx(tx, accountingSettings.connector)
          inventoryAccount = lockedAccounts.inventoryAccount
          transitAccount = lockedAccounts.transitAccount
        }
        const payload = {
          date: businessDateYmd(new Date()),
          reference: `Receipt: ${po.reference}`,
          narration: `Stock receipt for PO ${po.reference} — ${linesWithQty.length} lines into ${warehouseNamesList}${fxValuation ? `; ${fxValuation.narration}` : ''}`,
          lines: [
            { accountCode: inventoryAccount, description: `Stock receipt: ${po.reference}`, debit: amount },
            { accountCode: transitAccount, description: `Stock receipt: ${po.reference}`, credit: amount },
          ],
        }
        const receiptIdempotencyKey = accountingPayloadKey(`purchase-receipt:${id}:${receiptRef}`, payload)
        // o3d-j625 r3 (Codex HIGH 1 family) — WHAT THE ENQUEUE ANSWERED, CAPTURED FOR REPORTING AFTER
        // THE COMMIT.
        //
        // `queued` was read only to gate the subledger row — correctly — and the decline itself went
        // nowhere: the stock receipt commits and the action returns success with no GL posting and no warning.
        // `reportOutcome` is used rather than the `WithOutcome` adapter because the whole ANSWER is
        // wanted (a `not-configured` must not be reported as owed) while the boolean the gate below
        // reads stays exactly as it is.
        //
        // Captured, not logged here: an activity-log write uses its own connection, so logging inside
        // this transaction would leave the report standing if the transaction later rolled back.
        const queued = await queueAccountingSyncTx(tx, {
          type: 'STOCK_RECEIPT',
          referenceType: 'PurchaseOrder',
          referenceId: id,
          payload,
          idempotencyKey: receiptIdempotencyKey,
          // o3d-j625 r2: the row is routed by the SAME `accountingSettings` object whose
          // `inventoryAccount` and `transitAccount` are the two lines of `payload` above. That read
          // happens before the receipt transaction opens and the transaction posts stock, updates
          // freight POs and recomputes landed cost in between, so the window is wide; routing by the
          // chart means a connector switch inside it refuses the enqueue instead of writing the new
          // connector's row with the old connector's codes.
          chartConnector: accountingSettings.connector,
          reportOutcome: (outcome) => { receiptPostingOutcome.outcome = outcome },
        })
        // 6oyu.4 (khdw): receipt DR inventory / CR transit → CREDITS the transit
        // clearing account (drains goods-in-transit into inventory). Record the transit
        // subledger row (−amount) atomically with the queued journal, keyed the same —
        // only when actually queued (record on the queue's OWN decision, bcz9.4).
        if (queued) {
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'STOCK_RECEIPT',
            sourceRef: id,
            idempotencyKey: receiptIdempotencyKey,
            baseDelta: -amount,
            journalDate: payload.date,
          })
        }
      }

      // Switch landed_cost_floor_cogs_enabled: the part of a supplier credit these units' zero floor could not absorb is cleared from Stock in
      // Transit to COGS (target-state; with the switch off: the switch and one indexed lookup of the order's own rows).
      floorCogsOutcome.result = await reconcileLandedFloorCogsTx(tx, { poId: id, poReference: po.reference, at: new Date(), chart: accountingSettings })

      // Per-event FX (step 3): a receipt that arrives after the order's bill settles that bill's FX difference against it (per receipt).
      // MED-3: also after a switch-off rollback, for an order whose bills the switch still manages (its receipts are then at the PO rate).
      const billFx = fxValuation || await purchaseFxOrderHasHistory(tx, id)
        ? await reconcilePurchaseBillFx(tx, { poId: id, connector: accountingSettings.connector, syncEnabled: accountingSettings.syncEnabled, at: receiptInstant })
        : NO_BILL_FX_RECONCILE

      return {
        allReceived,
        newStatus,
        freightPoIds,
        totalReceiptValue: addMoney(totalReceiptValue, replacementValue).toNumber(),
        creditFloorEntries: [...creditFloorByPoLine.values()],
        fxValuation,
        billFx,
      }
    }, STOCK_TX_OPTIONS)
    if ('billFx' in receiptResult && receiptResult.billFx) await reportPurchaseFxVarianceNotQueued(id, po.reference, receiptResult.billFx)
    await reportLandedFloorCogsResults([floorCogsOutcome.result])

    // o3d-j625 r3 (Codex HIGH 1 family): the enqueue declined and the local state committed anyway.
    if (receiptPostingOutcome.outcome && postingIsOwed(receiptPostingOutcome.outcome)) {
      await reportPostingNotQueued({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: 'stock_receipt_journal_not_queued',
        // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
        kind: 'stock_receipt_journal',
        posting: `the stock receipt journal for PO ${po.reference}`,
        committed: 'the stock was received into inventory in IMS',
        remedy:
          'Goods-in-transit has NOT been drained into inventory in the ledger. Post the journal by hand.',
        outcome: receiptPostingOutcome.outcome,
        metadata: { reference: po.reference, chartConnector: accountingSettings.connector },
      })
    }

    if ('tokenConflict' in receiptResult) return { success: false, code: 'conflict', error: PO_RECEIPT_TOKEN_CONFLICT }
    // opys: duplicate submission detected under the lock — the receipt was already booked by the first submission.
    if ('alreadyApplied' in receiptResult) return await answerAlreadyApplied(linesWithQty)

    if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath('/purchase-orders')
    if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath(`/purchase-orders/${id}`)
    for (const freightPoId of receiptResult.freightPoIds) {
      if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath(`/purchase-orders/${freightPoId}`)
    }
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'received',
      tag: 'purchase',
      level: 'INFO',
      description: divergentLines.length > 0
        ? `Received PO ${po.reference} (${linesWithQty.length} lines; ${divergentLines.length} into a non-destination warehouse)`
        : `Received PO ${po.reference} (${linesWithQty.length} lines)`,
      metadata: {
        reference: po.reference,
        lineCount: linesWithQty.length,
        newStatus: receiptResult.newStatus,
        ...(divergentLines.length > 0 ? { warehouseDivergence: divergentLines } : {}),
      },
    }, system))

    // Log stock movement for the receipt
    await logActivity(withSystemActor({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'purchase_receipt',
      tag: 'stock',
      level: 'INFO',
      description: `Received ${linesWithQty.length} lines for PO ${po.reference} into ${warehouseNamesList}`,
      metadata: { reference: po.reference, lineCount: linesWithQty.length },
    }, system))

    const receivedProductIds = [
      ...new Set(
        linesWithQty
          .map((rl) => po.lines.find((line) => line.id === rl.poLineId)?.productId)
          .filter((value): value is string => !!value),
      ),
    ]

    try {
      await allocateBackordersForProducts(receivedProductIds, {
        source: 'purchase_receipt',
        referenceId: id,
        referenceLabel: `PO receipt ${po.reference}`,
      })
    } catch (allocError) {
      console.error(allocError)
    }

    // A system actor (the Qoblex delta sync) queues no outbound stock push: the stores stay as the held settings leave them.

    if (system?.systemImportToken !== SYSTEM_IMPORT) try {
      await enqueueStockSync(receivedProductIds, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }

    // A negative landed cost larger than the goods cost was held at zero (see allocateLandedCost). The
    // operator is told in the result and the durable WARNING is written now, AFTER the commit.
    const warnings: string[] = [...receiptLocations.warnings]
    if (receiptResult.creditFloorEntries.length > 0) {
      const floorMessage = await logFlooredLandedCredit({
        purchaseOrderId: id,
        context: `PO ${po.reference} receipt`,
        entries: receiptResult.creditFloorEntries,
      })
      // The full text states amounts (the credit and the unabsorbed cost): the activity log keeps it, but a caller without inventory.prices
      // (Warehouse) is told only that it happened.
      warnings.push(!options?.withholdCosts && (!receiveSession || hasPermission(receiveSession.user.role, 'inventory.prices'))
        ? floorMessage
        : `PO ${po.reference}: a negative landed cost on this receipt was larger than the goods cost, so some lines were costed at zero. Ask a purchasing user to review the order.`)
    }
    // MED-5: a foreign receipt that fell back to the table rate while Xero sync is on (Xero holds no prepayment with the PO number as its Reference).
    const fxFallbackWarning = await reportPurchaseFxFallback(receiptResult.fxValuation, 'manual receipt')
    if (fxFallbackWarning) warnings.push(fxFallbackWarning)
    return warnings.length > 0 ? { success: true, warnings } : { success: true }
  } catch (e) {
    if (e instanceof ManualReceiptRefusedByLiveAsnError) return { success: false, error: e.message }
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'received',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to receive PO ${id}: ${String(e)}`,
      metadata: null,
    }, system))
    // Per-event FX refusals carry an operator remedy: return the message itself, not the error's class name.
    if (isPurchaseFxRefusalError(e) || isMissingFxRateError(e) || e instanceof LandedFloorCogsRefusal) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

/**
 * Per-event FX rates for purchasing (o3d-hqvrp.51 step 2): read this order's supplier prepayment from Xero NOW (Purchase order > Xero prepayment >
 * Read from Xero), READ-ONLY, and lock the order's goods at its rate. The rules (one prepayment, the supplier's contact, the order's currency; a lock
 * a receipt has used is never replaced) are lib/domain/purchasing/purchase-receipt-fx.ts `readPurchaseOrderPrepaymentOnDemand`. Refused while the
 * switch is off. Finance permission: it fixes what the order's stock will cost.
 */
export async function readPurchaseOrderXeroPrepayment(poId: string): Promise<{ success: boolean; error?: string; result?: OnDemandPrepaymentResult }> {
  try {
    const session = await requirePermission('purchasing.invoice')
    const parsed = z.string().trim().min(1).max(64).safeParse(poId)
    if (!parsed.success) return { success: false, error: 'Invalid purchase order id' }
    const result = await readPurchaseOrderPrepaymentOnDemand(parsed.data, session.user.id)
    if (result.status === 'refused') return { success: false, error: result.reason, result }
    const changed = result.status === 'locked' ? result.changed : result.removedUnusedLock
    if (changed) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: parsed.data,
        action: result.status === 'locked' ? 'xero_prepayment_rate_locked' : 'xero_prepayment_rate_lock_removed',
        tag: 'purchase',
        level: 'INFO',
        description: result.status === 'locked'
          ? `Locked the goods exchange rate at ${result.rateToBase} from Xero prepayment ${result.xeroPrepaymentId} (${result.prepaymentDate})`
            + (result.earlierTableRateReceipts > 0 ? `; ${result.earlierTableRateReceipts} earlier receipt(s) keep the exchange-rate table rate, the lock applies to later receipts` : '')
          : 'Removed an unused exchange-rate lock: Xero no longer holds a live prepayment for this order',
        metadata: { ...result },
      })
      revalidatePath(`/purchase-orders/${parsed.data}`)
    }
    return { success: true, result }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

export async function cancelPurchaseOrder(id: string): Promise<CancelPurchaseOrderResult> {
  // o3d-512h round 3 — this endpoint carries its own gate now.
  //
  // It used to be credited as a "delegating facade": a one-line `return
  // cancelPurchaseOrderAction(id)`, which the old detector accepted on SHAPE, having
  // never looked at the delegate. Resolution looks. The delegate takes its guard as
  // an INJECTED DEPENDENCY (`deps.requirePermission`, defaulted to the real one), so
  // "the delegate is guarded" is true of the default binding and of nothing else —
  // precisely the kind of claim an allowlist reason cannot keep. The permission is
  // the delegate's own, so this changes no principal's reach; it moves the boundary
  // to the endpoint, where the endpoint is.
  await requirePermission('purchasing.create')
  return cancelPurchaseOrderAction(id)
}

export async function getSupplierLastPrices(
  supplierId: string,
): Promise<Record<string, { lastUnitCost: number; currency: string; supplierSku: string | null }>> {
  // see getPurchaseOrders
  // o3d-512h round 3: last agreed unit costs per supplier — a competitor's prices
  // to any other supplier under requireAuth.
  const session = await requirePermission('purchasing')
  // Cost figures: without inventory.prices (Warehouse, Read-only) the price reads 0 and only the SKU mapping is served.
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const rows = await db.supplierProduct.findMany({
    where: { supplierId },
    select: { productId: true, ...(canSeeCosts ? { lastUnitCost: true } : {}), currency: true, supplierSku: true },
  })
  const result: Record<string, { lastUnitCost: number; currency: string; supplierSku: string | null }> = {}
  for (const r of rows) {
    result[r.productId] = {
      lastUnitCost: canSeeCosts && 'lastUnitCost' in r ? Number(r.lastUnitCost) : 0,
      currency: r.currency,
      supplierSku: r.supplierSku,
    }
  }
  return result
}

export async function returnPurchaseOrder(
  id: string,
  returnLines: ReturnLineInput[],
  reason: string,
  notes?: string,
  idempotencyKey?: string,
  /** What the supplier is asked for. A credit is the default, and is stored as NULL. */
  outcome?: 'CREDIT' | 'REPLACEMENT',
): Promise<{ success: boolean; error?: string; notice?: string }> {
  const storedOutcome = outcome === 'REPLACEMENT' ? outcome : undefined
  try {
    const session = await requirePermission('purchasing.receive')
    if (outcome !== undefined && outcome !== 'CREDIT' && outcome !== 'REPLACEMENT') return { success: false, error: 'Choose a credit or a replacement' }

    // Idempotency: a duplicate submit/retry carrying the same client-generated
    // key is a no-op (the original return already processed the stock + credit).
    // The same key with OTHER content is refused: answering success would say
    // something was booked that was not.
    const content = { poId: id, lines: returnLines.filter((rl) => rl.qtyReturned > 0), reason, notes, outcome: storedOutcome }
    if (idempotencyKey) {
      const earlier = await matchPurchaseReturnSubmit(db, idempotencyKey, content)
      if (earlier === 'same') {
        await repeatPurchaseReturnStockFollowUps(db, idempotencyKey)
        // What the first attempt did not get to say, if it stopped after its commit.
        return repeatedReturnAnswer(await writePendingReturnReports({ idempotencyKey }))
      }
      if (earlier === 'other') return { success: false, error: PURCHASE_RETURN_KEY_REUSED_MESSAGE }
    }
    const po = await db.purchaseOrder.findUnique({
      where: { id },
      select: {
        id: true,
        reference: true,
        status: true,
        supplierId: true,
        currency: true,
        lines: {
          select: {
            id: true,
            productId: true,
            qtyReceived: true,
            qtyReturned: true,
          },
        },
      },
    })
    if (!po) return { success: false, error: 'PO not found' }

    if (!RETURNABLE_PO_STATUSES.includes(po.status)) {
      return { success: false, error: 'Cannot return from a PO in this status' }
    }

    const linesWithQty = returnLines.filter((rl) => rl.qtyReturned > 0)
    if (!linesWithQty.length) return { success: false, error: 'Enter at least one quantity to return' }
    const accountingSettings = await getAccountingSettings()

    // Validate: can't return more than net received (received - already returned)
    for (const rl of linesWithQty) {
      const poLine = po.lines.find((l) => l.id === rl.poLineId)
      if (!poLine) return { success: false, error: 'Invalid PO line' }
      const netReceived = Number(poLine.qtyReceived) - Number(poLine.qtyReturned)
      if (rl.qtyReturned > netReceived) {
        return { success: false, error: `Cannot return more than net received quantity` }
      }
      // Check stock level won't go negative
      const stockLevel = await db.stockLevel.findUnique({
        where: { productId_warehouseId: { productId: poLine.productId, warehouseId: rl.warehouseId } },
      })
      if (stockLevel && Number(stockLevel.quantity) < rl.qtyReturned) {
        return { success: false, error: `Insufficient stock to return (only ${Number(stockLevel.quantity)} available)` }
      }
    }

    const booked = await db.$transaction(async (tx) => {
      const done = await returnPurchaseOrderInTx(tx, {
        po, lines: linesWithQty, reason, notes, idempotencyKey, outcome: storedOutcome, userId: session.user.id, accountingSettings,
      })
      await logPurchaseReturnBooked(tx, { po, lineCount: linesWithQty.length, reason, userId: session.user.id, outcome: storedOutcome })
      return done
    }, PURCHASE_RETURN_TX_OPTIONS)

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${id}`)
    await finishPurchaseReturn({ po, lines: linesWithQty, booked })

    return { success: true, notice: returnCreditNotice(booked) ?? undefined }
  } catch (e) {
    // Idempotency race: two submits with the same key reach the create
    // concurrently; the unique index rejects the loser. The winner did the work,
    // so report success rather than a confusing constraint error.
    if (
      idempotencyKey &&
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      const earlier = await matchPurchaseReturnSubmit(db, idempotencyKey, { poId: id, lines: returnLines.filter((rl) => rl.qtyReturned > 0), reason, notes, outcome: storedOutcome })
      if (earlier === 'same') {
        await repeatPurchaseReturnStockFollowUps(db, idempotencyKey)
        return repeatedReturnAnswer(await writePendingReturnReports({ idempotencyKey }))
      }
      if (earlier === 'other') return { success: false, error: PURCHASE_RETURN_KEY_REUSED_MESSAGE }
    }
    const message = toInventoryConstraintMessage(e, 'Failed to return purchase order stock.')
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'returned',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to return PO ${id}: ${message}`,
      metadata: null,
    })
    return { success: false, error: message }
  }
}

/**
 * "Supplier will credit instead": the units of a replacement return that have not arrived stop being awaited and are treated as
 * returned for credit (lib/domain/purchasing/replacement-conversion.ts). Same permission as booking a return. A repeat answers
 * success and changes nothing.
 */
export async function convertReplacementToCredit(poId: string, returnId: string, requestId: string, units: number): Promise<{ success: boolean; error?: string; notice?: string }> {
  try {
    const session = await requirePermission('purchasing.receive')
    const input = z.object({ poId: z.string().min(1), returnId: z.string().min(1), requestId: z.string().min(1).max(100), units: z.number().positive() }).parse({ poId, returnId, requestId, units })
    const accountingSettings = await getAccountingSettings()
    const done = await db.$transaction(
      async (tx) => convertReplacementToCreditInTx(tx, { ...input, userId: session.user.id, accountingSettings }),
      PURCHASE_RETURN_TX_OPTIONS,
    )
    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${input.poId}`)
    // What this conversion has to report; on a repeat, what the first attempt did not get to.
    const reported = await writePendingReturnReports({ id: input.returnId })
    // What is still coming changed, which the shop's stock figures follow. A repeat asks again: the first request may have
    // stopped before it did.
    try {
      await enqueueStockSync(done.productIds, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }
    if (!done.converted) return repeatedReturnAnswer(reported)
    return { success: true, notice: returnCreditNotice(done.credit) ?? undefined }
  } catch (e) {
    if (e instanceof ReplacementConversionRefusal || e instanceof PendingDocumentDeletionError) return { success: false, error: e.message }
    const message = toInventoryConstraintMessage(e, 'Failed to change the replacement to a credit.')
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: poId,
      action: 'replacement_converted_to_credit',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to change a replacement to a credit on PO ${poId}: ${message}`,
      metadata: null,
    })
    return { success: false, error: message }
  }
}

// ---------------------------------------------------------------------------
// Billing / Invoicing
// ---------------------------------------------------------------------------

export type InvoiceLineInput =
  | { kind: 'product'; poLineId: string; qtyBilled: number; unitCostForeign: number }
  | { kind: 'cost'; costLineId: string; description: string; amountForeign: number }

export type CreateInvoiceInput = {
  invoiceNumber?: string
  invoiceDate: string
  dueDate?: string
  notes?: string
  supplierInvoiceUrl?: string
  lines: InvoiceLineInput[]
  /** Bill again although this supplier already has a bill under the same supplier invoice number. */
  allowDuplicateInvoiceNumber?: boolean
}

export type UpdateInvoiceLineInput = {
  id: string
  qtyBilled?: number
  unitCostForeign?: number
  description?: string
  amountForeign?: number
}

export type UpdateInvoiceInput = {
  invoiceNumber?: string
  invoiceDate: string
  dueDate?: string
  notes?: string
  supplierInvoiceUrl?: string
  lines: UpdateInvoiceLineInput[]
}

export type InvoiceRow = {
  id: string
  invoiceNumber: string | null
  invoiceDate: string
  dueDate: string | null
  subtotalForeign: number
  subtotalBase: number
  taxForeign: number
  taxBase: number
  totalForeign: number
  totalBase: number
  /** What is owed to the supplier: the stored total less the VAT a reverse-charge line accounts for itself (equal to `totalForeign` when none does). The figure markBillPaid registers; `totalForeign` is the gross, shown as secondary. */
  netPayableForeign: number
  notes: string | null
  supplierInvoiceUrl: string | null
  accountingInvoiceId: string | null
  paidAt: string | null
  paymentAccountId: string | null
  paymentAccountName: string | null
  paymentReference: string | null
  /**
   * Whether the LEDGER agrees this bill is settled (o3d-lgo.15). paidAt alone only says IMS was told
   * so; the payment is a separate sync that can fail, be cancelled, or never be queued — and the UI
   * showed an unconditional green "Paid" over all three.
   */
  settlement: SettlementVerdict
  createdAt: string
  lines: {
    id: string
    poLineId: string | null
    costLineId: string | null
    productId: string
    sku: string
    productName: string
    description: string
    qtyBilled: number
    unitCostForeign: number
    totalForeign: number
    totalBase: number
    taxRatePercent: number | null
    vatable: boolean | null
  }[]
}

/**
 * The code (and its rate id) of the rate an order was charged at, never the supplier's current default (lib/domain/purchasing/order-rate-tax-code.ts), and, when no
 * active rate carries the order's recorded rate but an INACTIVE one does, that rate's name: the bill is then refused (the purchase side's inactive-rate floor).
 */
async function orderRateTaxCodeFor(
  po: { taxRatePercent: unknown; taxRateName: string | null },
  supplierDefault: Parameters<typeof resolveOrderRateTaxCode>[0]['supplierDefault'],
): Promise<{ code: ReturnType<typeof resolveOrderRateTaxCode>; inactiveName: string | null; candidates: ReadonlyArray<OrderRateCandidate> }> {
  const candidates = await db.taxRate.findMany({
    where: { usedFor: { in: ['PURCHASE', 'BOTH'] }, isCompound: false, reverseCharge: false },
    select: { id: true, name: true, rate: true, accountingTaxType: true, active: true, usedFor: true, isCompound: true, reverseCharge: true },
  })
  const code = resolveOrderRateTaxCode({ recordedRate: po.taxRatePercent, recordedName: po.taxRateName, candidates, supplierDefault })
  return { candidates, code, inactiveName: code ? null : inactiveOrderRateName({ recordedRate: po.taxRatePercent, recordedName: po.taxRateName, candidates }) }
}

/**
 * The refusal, or null: is any of these IMS rates INACTIVE? A bill or supplier credit is not priced on a rate that has been switched off. A rate a tax re-key RETIRED
 * (it names its replacement) is not "inactive" here: the re-key replaced it, the booked code stays valid and the retired-code guard decides whether it may still be sent.
 */
async function inactiveRatesRefusal(rateIds: ReadonlyArray<string | null | undefined>): Promise<string | null> {
  const ids = [...new Set(rateIds.filter((id): id is string => typeof id === 'string' && id !== ''))]
  if (ids.length === 0) return null
  const rows = await db.taxRate.findMany({ where: { id: { in: ids }, active: false, replacedById: null }, select: { name: true } })
  return rows.length > 0 ? inactiveBillRatesMessage(rows.map((r) => r.name)) : null
}

/**
 * The refusal, or null: does every billed line's tax code charge, in the ledger, the rate IMS taxed that line at? Reads the stored Xero tax-rate list of the
 * connected organisation (no live call); a code whose rate is not stored is not checked. Only asked when bills are being sent to the ledger.
 */
async function billTaxCodeRefusal(lineTaxRates: ReadonlyArray<{ description: string; taxType: string | undefined; rate: number; checkable: boolean }>, subject: 'bill' | 'credit note' = 'bill'): Promise<string | null> {
  const codes = [...new Set(lineTaxRates.filter((l) => l.checkable && l.taxType).map((l) => l.taxType as string))]
  if (codes.length === 0) return null
  const token = await db.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })
  if (!token) return null
  const rows = await db.xeroTaxRate.findMany({
    where: { connector: 'xero', tenantId: token.tenantId, status: 'ACTIVE', taxType: { in: codes } },
    select: { taxType: true, effectiveRate: true },
  })
  const ledgerRates = new Map(rows.map((row) => [row.taxType, row.effectiveRate == null ? null : Number(row.effectiveRate)] as const))
  const disagreements = billTaxCodeDisagreements(lineTaxRates, ledgerRates)
  return disagreements.length > 0 ? billTaxCodeDisagreementMessage(disagreements, subject) : null
}

export async function createInvoice(
  poId: string,
  input: CreateInvoiceInput,
): Promise<{ success: boolean; error?: string; duplicateInvoiceNumber?: boolean; warning?: string }> {
  try {
    await requirePermission('purchasing.invoice')
    const po = await db.purchaseOrder.findUnique({
      where: { id: poId },
      select: {
        id: true,
        reference: true,
        status: true,
        currency: true,
        fxRateToBase: true,
        type: true,
        taxRatePercent: true,
        taxRateName: true,
        taxForeign: true,
        subtotalForeign: true,
        lines: {
          select: {
            id: true,
            qty: true,
            qtyReceived: true,
            qtyReturned: true,
            qtyReopened: true,
            qtyReplaced: true,
            qtyClosedShort: true,
            qtyClosedBilled: true,
            // What the order line recorded when it was priced: a new bill bills at the RECORDED rate, not the linked rate's current value.
            taxForeign: true,
            totalForeign: true,
            // Per-event FX: the PO goods unit cost a bill's stock part is billed at (the rest of the line is price variance).
            unitCostForeign: true,
            product: { select: { sku: true } },
            taxRate: {
              select: {
                id: true,
                accountingTaxType: true,
                reverseCharge: true,
                rate: true,
                name: true,
                isCompound: true,
                components: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { rate: true, compoundOnPrevious: true } },
              },
            },
          },
        },
        freightCostLines: {
          select: {
            id: true,
            description: true,
            amountForeign: true,
            vatable: true,
          },
        },
      },
    })
    if (!po) return { success: false, error: 'PO not found' }
    // Only an order that has been placed and not cancelled is billed (CLOSED stays billable: a late supplier invoice for goods received before the close).
    const statusRefusal = purchaseOrderBillStatusRefusal(po.status, po.reference)
    if (statusRefusal) return { success: false, error: statusRefusal }

    // Split inputs into product vs cost lines.
    const productInputs = input.lines.filter(
      (l): l is Extract<InvoiceLineInput, { kind: 'product' }> =>
        l.kind === 'product' && l.qtyBilled > 0,
    )
    const costInputs = input.lines.filter(
      (l): l is Extract<InvoiceLineInput, { kind: 'cost' }> =>
        l.kind === 'cost' && l.amountForeign > 0,
    )
    if (!productInputs.length && !costInputs.length) {
      return { success: false, error: 'Select at least one line to bill' }
    }

    // Enforce limits + build maps to the underlying PO line rows.
    const poLineById = new Map(po.lines.map((l) => [l.id, l]))
    const costLineById = new Map(po.freightCostLines.map((c) => [c.id, c]))

    for (const l of productInputs) {
      const poLine = poLineById.get(l.poLineId)
      if (!poLine) return { success: false, error: `Unknown PO line ${l.poLineId}` }
    }
    for (const l of costInputs) {
      const costLine = costLineById.get(l.costLineId)
      if (!costLine) return { success: false, error: `Unknown cost line ${l.costLineId}` }
    }

    const invoiceDate = new Date(input.invoiceDate)
    const baseCurrency = await getBaseCurrencyCode()
    // Per-event FX (switch `purchase_event_fx_rates_enabled`, lib/domain/purchasing/purchase-bill-fx.ts): a foreign bill is valued and posted at the
    // order's Xero prepayment lock rate, or with none at the exchange-rate table rate on the bill date (refused if missing), resolved PER BILL. The
    // prepayment is asked for first, before the transaction (never inside it). Null (switch off, base currency): the PO rate, exactly as before.
    let purchaseFxChecks: PrepaymentChecks = new Map()
    let billFx: Awaited<ReturnType<typeof resolveBillFxRate>> = null
    try {
      purchaseFxChecks = await preparePurchaseReceiptFx([poId], { cache: 'manual' })
      billFx = await resolveBillFxRate(db, { poId, invoiceDate: input.invoiceDate, checks: purchaseFxChecks })
    } catch (refusal) {
      if (!isPurchaseFxRefusalError(refusal)) throw refusal
      return { success: false, error: refusal.message.replace('Nothing was received.', 'The bill was not saved.') }
    }
    // FIFO layers are valued from the PO's booked base cost at receipt time.
    // Keep supplier bills on that same FX basis so AP, transit, and inventory
    // reconcile instead of letting invoice-date rates reprice the layer.
    const fxRate = billFx ? billFx.rateToBase.toNumber() : Number(po.fxRateToBase)
    if (!Number.isFinite(fxRate) || fxRate <= 0) {
      return { success: false, error: `Invalid FX rate on PO ${po.reference}` }
    }
    // Per-event FX: every goods line's stock part at the PO goods unit cost, the rest on its own price-variance line (PPV account).
    const ppvSplit = billFx
      ? { stockUnitForeignByPoLine: stockUnitsForeign(po), ppvAccount: await purchasePriceVarianceAccount(db) }
      : undefined
    const [accountingSettings, supplierData] = await Promise.all([
      getAccountingSettings(),
      db.purchaseOrder.findUnique({
        where: { id: poId },
        select: { supplier: { select: { name: true, taxRate: { select: { id: true, name: true, rate: true, accountingTaxType: true, active: true, usedFor: true, isCompound: true, reverseCharge: true } } } }, currency: true },
      }),
    ])
    // The code of the rate the ORDER was charged at, never the supplier's current default (which may be another rate).
    const orderRate = await orderRateTaxCodeFor(po, supplierData?.supplier?.taxRate)
    const fallbackTaxType = orderRate.code?.taxType
    const fallbackTaxRateId = orderRate.code?.taxRateId
    let invoiceCalculation: ReturnType<typeof calculatePurchaseInvoice>
    try {
      invoiceCalculation = calculatePurchaseInvoice({
      lines: [
        ...productInputs.map((l): PurchaseInvoiceInputLine => ({
          kind: 'product',
          poLineId: l.poLineId,
          qtyBilled: l.qtyBilled,
          unitCostForeign: l.unitCostForeign,
        })),
        ...costInputs.map((l): PurchaseInvoiceInputLine => ({
          kind: 'cost',
          costLineId: l.costLineId,
          description: l.description,
          amountForeign: l.amountForeign,
        })),
      ],
      fxRateToBase: fxRate,
      currency: supplierData?.currency ?? baseCurrency,
      poReference: po.reference,
      poType: po.type,
      poTaxRatePercent: po.taxRatePercent != null ? po.taxRatePercent.toString() : null,
      transitAccount: accountingSettings.transitAccount,
      fallbackTaxType,
      fallbackTaxRateId,
      orderRateProblem: orderRate.inactiveName ? inactiveOrderRateMessage(orderRate.inactiveName) : undefined,
      rateCandidates: orderRate.candidates,
      reverseChargeTaxType: accountingSettings.reverseChargePurchaseTaxType || undefined,
      poLineById,
      costLineById,
      ...(ppvSplit ? { ppvSplit } : {}),
    })
    } catch (error) {
      if (error instanceof PurchaseBillTaxRefusal) return { success: false, error: error.message }
      throw error
    }
    // A bill is not priced on an INACTIVE rate (the sales side refuses an order on one).
    const inactiveRate = await inactiveRatesRefusal(invoiceCalculation.lineTaxRates.map((l) => l.taxRateId))
    if (inactiveRate) return { success: false, error: inactiveRate }
    // A bill that is going to the ledger is not SAVED with an undecided tax type (the poster would refuse it, and its booked treatment would freeze the blank): nothing is written.
    if (accountingSettings.syncEnabled) {
      const undecided = purchaseBillNotSavedRefusal(invoiceCalculation.accountingLines)
      if (undecided) return { success: false, error: undecided }
    }
    if (accountingSettings.syncEnabled) {
      const disagreement = await billTaxCodeRefusal(invoiceCalculation.lineTaxRates)
      if (disagreement) return { success: false, error: disagreement }
    }
    // The tax treatment each line is BOOKED with, stored on the line: later edits and supplier credits reproduce it instead of re-deriving it from the order's then-current rate.
    const bookedAt = new Date()
    const accountingPayload = buildPurchaseInvoiceAccountingPayload({
      poReference: po.reference,
      contactName: supplierData?.supplier?.name,
      date: input.invoiceDate,
      dueDate: input.dueDate,
      currency: supplierData?.currency ?? baseCurrency,
      fxRateToBase: fxRate,
      reference: input.invoiceNumber,
      lines: invoiceCalculation.accountingLines,
      supplierInvoicePath: input.supplierInvoiceUrl,
    })

    // o3d-j625 r3 (Codex HIGH 1 family): what the accounting enqueue inside the transaction answered,
    // so a decline is reported after the commit instead of disappearing. `null` = the enqueue never ran.
    // A HOLDER, NOT A BARE `let` (the idiom lib/accounting.ts uses for the same reason). TypeScript
    // narrows a `let` by the assignments it can SEE, and the assignment here happens inside a callback
    // it cannot — so the variable collapses to its initialiser's type and every later read of it is
    // type-checked against a value the compiler believes is the only one possible. The runtime is
    // unaffected, which is exactly what makes it dangerous: the guard still works and the types stop
    // being able to say so. A property of an object is re-widened by the intervening call.
    const billPostingOutcome: { outcome?: EnqueueOutcomeLike } = {}
    const billFxReconcile: { result: PurchaseBillFxReconcileResult } = { result: NO_BILL_FX_RECONCILE }
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${poId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM purchase_order_lines WHERE "poId" = ${poId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM freight_cost_lines WHERE "poId" = ${poId} FOR UPDATE`
      // Per-event FX: the bill's rate again, under the order's row lock (the lock row is only written under it). A change since the pricing above
      // (a lock stored or replaced, the switch flipped) refuses: the bill was priced at another rate.
      const lockedBillFx = await resolveBillFxRate(tx, { poId, invoiceDate: input.invoiceDate, checks: purchaseFxChecks })
      if (!sameBillFxRate(billFx, lockedBillFx)) throw new PurchaseInvoiceInputsChangedError()

      const existing = await tx.purchaseInvoiceLine.findMany({
        where: { invoice: { poId } },
        select: { poLineId: true, costLineId: true, qtyBilled: true, totalForeign: true },
      })
      // Re-read quantities + supplier policy UNDER the locks just acquired.
      // The pre-transaction reads above feed pricing/tax; the three-way match
      // must validate against locked rows or a return / receipt / prepaid
      // toggle committed between the pre-read and the lock could let a bill
      // through against stale quantities.
      const lockedPo = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: poId },
        select: {
          status: true,
          reference: true,
          supplierId: true,
          fxRateToBase: true,
          type: true,
          taxRatePercent: true,
          taxForeign: true,
          subtotalForeign: true,
          supplier: { select: { prepaid: true } },
          supplierCreditNotes: { select: { status: true, isReturnGenerated: true, returnedUnits: true, shortClosingBills: SHORT_CLOSING_CREDIT_SELECT } },
          lines: {
            select: {
              id: true,
              qty: true,
              qtyReceived: true,
              qtyReturned: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
              product: { select: { sku: true } },
            },
          },
          freightCostLines: {
            select: { id: true, description: true, amountForeign: true, vatable: true },
          },
        },
      })
      // The status was read before the lock: a cancel that committed in between must refuse the bill too.
      const lockedStatusRefusal = purchaseOrderBillStatusRefusal(lockedPo.status, lockedPo.reference)
      if (lockedStatusRefusal) throw new PurchaseBillStatusRefusal(lockedStatusRefusal)
      await assertNoDuplicateSupplierBill(tx, {
        supplierId: lockedPo.supplierId,
        invoiceNumber: normalizeSupplierInvoiceNumber(input.invoiceNumber),
        override: input.allowDuplicateInvoiceNumber === true,
      })
      // The tax and the accounting payload above were computed BEFORE this lock from the order and its cost lines as
      // they were then. A freight edit that committed in between keeps the cost-line ids, so the id checks alone pass
      // while the VAT is the old order's. Re-validate what the calculation consumed against the locked rows and abort.
      assertPurchaseInvoiceInputsUnchanged(
        {
          fxRateToBase: po.fxRateToBase,
          type: po.type,
          taxRatePercent: po.taxRatePercent,
          taxForeign: po.taxForeign,
          subtotalForeign: po.subtotalForeign,
          costLines: po.freightCostLines,
        },
        {
          fxRateToBase: lockedPo.fxRateToBase,
          type: lockedPo.type,
          taxRatePercent: lockedPo.taxRatePercent,
          taxForeign: lockedPo.taxForeign,
          subtotalForeign: lockedPo.subtotalForeign,
          costLines: lockedPo.freightCostLines,
        },
      )
      validatePurchaseInvoiceLineLimits({
        lineData: invoiceCalculation.lineData,
        alreadyBilledLines: existing,
        poLineById: withSupplierCreditUnits(lockedPo.lines, lockedPo.supplierCreditNotes),
        costLineById: new Map(lockedPo.freightCostLines.map((c) => [c.id, c])),
        allowBillBeforeReceipt: lockedPo.supplier.prepaid,
      })

      const createdInvoice = await tx.purchaseInvoice.create({
        select: { id: true },
        data: {
          poId,
          invoiceNumber: normalizeSupplierInvoiceNumber(input.invoiceNumber),
          invoiceDate,
          dueDate: input.dueDate ? new Date(input.dueDate) : null,
          subtotalForeign: invoiceCalculation.subtotalForeign,
          subtotalBase: invoiceCalculation.subtotalBase,
          taxForeign: invoiceCalculation.taxForeign,
          taxBase: invoiceCalculation.taxBase,
          totalForeign: invoiceCalculation.totalForeign,
          totalBase: invoiceCalculation.totalBase,
          fxRateToBase: billFx ? billFx.storedRateToBase : fxRate,
          ...(billFx ? { fxRateSource: billFx.source, fxEventRateToBase: billFx.rateToBase, ppvBase: invoiceCalculation.ppvBase } : {}),
          notes: input.notes || null,
          supplierInvoiceUrl: input.supplierInvoiceUrl || null,
          lines: {
            create: invoiceCalculation.lineData.map((line, index) => ({
              poLineId: line.poLineId,
              costLineId: line.costLineId,
              description: line.description,
              qtyBilled: line.qtyBilled,
              unitCostForeign: line.unitCostForeign,
              totalForeign: line.totalForeign,
              totalBase: line.totalBase,
              ...(line.stockUnitForeign !== undefined ? { stockUnitForeign: line.stockUnitForeign } : {}),
              ...snapshotColumnsFor(invoiceCalculation.lineTaxRates[index], bookedAt),
            })),
          },
        },
      })
      // Per-event FX: the bill now posts at the lock's rate, so the lock is final.
      await markPurchaseFxLockUsedByBill(tx, billFx, new Date())

      // GR/IR accrual: the goods lines of this bill debit GR/IR at the PO goods unit cost; the price difference is its own movement. In this transaction,
      // whether or not the Xero posting is on. A freight cost line has no order line and stays on the transit path. Per-event FX: a bill valued under
      // the switch is accrued by `reconcilePurchaseBillFx` below instead (at the receipts' value, with its FX and price variance rows).
      if (!billFx) await recordGrirBill(tx, {
        poId,
        invoiceId: createdInvoice.id,
        invoiceDate: input.invoiceDate,
        at: invoiceDate,
        lines: invoiceCalculation.lineData.flatMap((line) => (
          line.poLineId ? [{ poLineId: line.poLineId, qtyBilled: line.qtyBilled, billedBase: line.totalBase }] : []
        )),
      })

      // Mark invoicedAt (don't change primary status — it's shown as a secondary badge)
      await tx.purchaseOrder.update({
        where: { id: poId },
        data: { invoicedAt: new Date() },
      })

      if (accountingSettings.syncEnabled) {
        // KEYED ON THE BILL, NOT THE PO (o3d-9oq).
        //
        // This used to queue as PurchaseOrder/poId, which left the sync log unable to say WHICH
        // bill it was for. applyBackReference then fell back to guessing — "the newest bill on
        // this PO with no external id yet" (back-reference.ts:87) — and the guess is wrong the
        // moment two bills are in flight together, which the 5-minute sweep makes ordinary:
        //   bill A posts, Xero returns XA -> write-back picks the NEWEST null bill, which is B
        //   bill B posts, Xero returns XB -> write-back picks A
        // The ids end up SWAPPED, and since PURCHASE_INVOICE_UPDATE posts to
        // /Invoices/{accountingInvoiceId}, every later correction to A silently rewrites B's
        // document in Xero, and vice versa.
        //
        // back-reference already had the exact branch (PurchaseInvoice/invoiceId, :82 and :121);
        // nothing was using it. Naming the bill removes the guess entirely rather than making it
        // cleverer — no ordering heuristic can be correct while several bills share a PO.
        //
        // The idempotency key moves with it: two bills that happen to produce identical payloads
        // (same amount, same typo'd supplier ref) used to hash to one key under the PO and the
        // second would dedupe away. Per-bill, they cannot collide.
        const billIdempotencyKey = accountingPayloadKey(`purchase-invoice:${createdInvoice.id}`, accountingPayload)
        // o3d-j625 r3 (Codex HIGH 1 family) — WHAT THE ENQUEUE ANSWERED, CAPTURED FOR REPORTING AFTER
        // THE COMMIT.
        //
        // `queued` was read only to gate the subledger row — correctly — and the decline itself went
        // nowhere: the bill commits and the action returns success with no GL posting and no warning.
        // `reportOutcome` is used rather than the `WithOutcome` adapter because the whole ANSWER is
        // wanted (a `not-configured` must not be reported as owed) while the boolean the gate below
        // reads stays exactly as it is.
        //
        // Captured, not logged here: an activity-log write uses its own connection, so logging inside
        // this transaction would leave the report standing if the transaction later rolled back.
        const queued = await queueAccountingSyncTx(tx, {
          type: 'PURCHASE_INVOICE',
          referenceType: 'PurchaseInvoice',
          referenceId: createdInvoice.id,
          payload: accountingPayload,
          idempotencyKey: billIdempotencyKey,
          // o3d-j625 r2: `accountingPayload` is built by `buildPurchaseInvoiceAccountingPayload` from
          // `accountingSettings.transitAccount` and `accountingSettings.reverseChargePurchaseTaxType`
          // — one connector's clearing account and one connector's tax-type code. A bill posted to the
          // other connector's books against a transit account that does not exist there is rejected or,
          // worse, matched to an unrelated account of the same number.
          chartConnector: accountingSettings.connector,
          reportOutcome: (outcome) => { billPostingOutcome.outcome = outcome },
        })
        // 6oyu.4 (khdw): the bill DEBITS the transit clearing account by its NET
        // subtotal (the ACCPAY bill posts EXCLUSIVE — all product + cost lines are
        // coded to transit, tax goes to the VAT account). Record the transit subledger
        // row (+subtotalBase) atomically with the queued bill, keyed the same — but
        // ONLY when the journal actually queued (bcz9.4: record on the queue's OWN
        // decision, so a disabled type / flipped connector can't write a row with no GL).
        if (queued) {
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'PURCHASE_BILL',
            sourceRef: poId,
            idempotencyKey: billIdempotencyKey,
            // Per-event FX: only the part coded to transit (the PPV lines go to their own account).
            baseDelta: billFx ? invoiceCalculation.transitBase : invoiceCalculation.subtotalBase,
            journalDate: input.invoiceDate,
          })
        }
      }
      // Per-event FX: the bill's GR/IR rows and, where its rate differs from its receipts', the FX-difference journal (after the bill, in its transaction).
      // #1157 MED-2: also after a switch-off rollback, for an order whose bills or receipts the switch still manages (this bill is then at the PO rate).
      if (billFx || await purchaseFxOrderHasHistory(tx, poId)) {
        billFxReconcile.result = await reconcilePurchaseBillFx(tx, { poId, connector: accountingSettings.connector, syncEnabled: accountingSettings.syncEnabled, at: new Date(), billEventInvoiceId: createdInvoice.id })
      }
    }, STOCK_TX_OPTIONS)
    await reportPurchaseFxVarianceNotQueued(poId, po.reference, billFxReconcile.result)

    // o3d-j625 r3 (Codex HIGH 1 family): the enqueue declined and the local state committed anyway.
    if (billPostingOutcome.outcome && postingIsOwed(billPostingOutcome.outcome)) {
      await reportPostingNotQueued({
        entityType: 'PURCHASE_ORDER',
        entityId: poId,
        action: 'purchase_invoice_not_queued',
        // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
        kind: 'purchase_invoice',
        posting: `the purchase bill for PO ${po.reference}`,
        committed: 'the bill is recorded in IMS',
        remedy:
          // o3d-j625 r6 (review H4): "re-create the bill" would make a SECOND bill in IMS; nothing raises this one again.
          'The bill is NOT in the ledger, so payables understate it and goods-in-transit is not cleared. Enter it by hand in the books it belongs to.',
        outcome: billPostingOutcome.outcome,
        metadata: { reference: po.reference, invoiceNumber: input.invoiceNumber ?? null, chartConnector: accountingSettings.connector },
      })
    }

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${poId}`)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: poId,
      action: 'invoiced',
      tag: 'purchase',
      level: 'INFO',
      description: `Created invoice for PO ${po.reference}`,
      metadata: {
        reference: po.reference,
        invoiceNumber: input.invoiceNumber ?? null,
        lineCount: productInputs.length + costInputs.length,
      },
    })
    if (accountingSettings.syncEnabled) {
      const multiComponentRateNames = multiComponentTaxRateNames(po.lines)
      if (multiComponentRateNames.length > 0) {
        await logActivity({
          entityType: 'PURCHASE_ORDER',
          entityId: poId,
          action: 'purchase_invoice_tax_components_not_pushed',
          tag: 'accounting',
          level: 'WARNING',
          description: `Multi-component tax rates on this bill will post to the accounting system as a single TaxType: ${multiComponentRateNames.join(', ')}. Configure the equivalent TaxComponents on the accounting side or the per-component breakdown will not appear on the VAT return.`,
          metadata: { taxRateNames: multiComponentRateNames },
        })
      }
    }
    // Per-event FX (step 3b, LOW): a bill valued at the exchange-rate TABLE rate while Xero sync is on means Xero held no prepayment for the order when
    // the bill was saved (the owner's workflow records one first). The bill stands; the operator is told, and the activity log keeps it, as for a receipt.
    if (billFx?.source === PURCHASE_FX_SOURCE_FX_TABLE && accountingSettings.syncEnabled) {
      const warning = `Bill for ${po.reference} valued at the exchange-rate table rate ${billFx.rateToBase.toString()} on ${input.invoiceDate.slice(0, 10)}: `
        + `Xero holds no supplier prepayment whose Reference is ${po.reference}. If the order was prepaid, check the prepayment's Reference in Xero.`
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: poId,
        action: 'purchase_bill_fx_table_rate',
        tag: 'purchase',
        level: 'WARNING',
        description: warning,
        metadata: { reference: po.reference, rateToBase: billFx.rateToBase.toString(), currency: billFx.currency, invoiceDate: input.invoiceDate.slice(0, 10) },
      })
      return { success: true, warning }
    }

    return { success: true }
  } catch (e) {
    if (e instanceof PurchaseBillStatusRefusal) return { success: false, error: e.message }
    if (e instanceof DuplicateSupplierInvoiceNumberError) return { success: false, error: e.message, duplicateInvoiceNumber: true }
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: poId,
      action: 'invoiced',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to create invoice for PO ${poId}: ${String(e)}`,
      metadata: null,
    })
    if (e instanceof PurchaseInvoiceInputsChangedError) return { success: false, error: e.message }
    if (isPurchaseFxRefusalError(e)) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

export async function updateInvoice(
  invoiceId: string,
  input: UpdateInvoiceInput,
): Promise<{ success: boolean; error?: string; notice?: string }> {
  try {
    await requirePermission('purchasing.invoice')
    if (!input.invoiceDate) return { success: false, error: 'Invoice date is required' }
    if (!input.lines.length) return { success: false, error: 'Bill must have at least one line' }

    const invoice = await db.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        poId: true,
        invoiceNumber: true,
        invoiceDate: true,
        dueDate: true,
        subtotalForeign: true,
        subtotalBase: true,
        taxForeign: true,
        taxBase: true,
        totalForeign: true,
        totalBase: true,
        fxRateToBase: true,
        fxRateSource: true,
        fxEventRateToBase: true,
        ppvBase: true,
        notes: true,
        supplierInvoiceUrl: true,
        accountingInvoiceId: true,
        // o3d-j625 r3 (Codex HIGH 2): and whose bill it is — the UPDATE payload carries the id.
        accountingInvoiceConnector: true,
        paidAt: true,
        po: {
          select: {
            id: true,
            reference: true,
            currency: true,
            fxRateToBase: true,
            type: true,
            taxRatePercent: true,
            taxRateName: true,
            taxForeign: true,
            subtotalForeign: true,
            supplier: {
              select: {
                name: true,
                email: true,
                prepaid: true,
                taxRate: { select: { id: true, name: true, rate: true, accountingTaxType: true, active: true, usedFor: true, isCompound: true, reverseCharge: true } },
              },
            },
            lines: {
              select: {
                id: true,
                qty: true,
                qtyReceived: true,
                qtyReturned: true,
                qtyReopened: true,
                qtyReplaced: true,
                qtyClosedShort: true,
                qtyClosedBilled: true,
                taxForeign: true,
                totalForeign: true,
                unitCostForeign: true,
                product: { select: { sku: true } },
                taxRate: {
                  select: {
                    id: true,
                    accountingTaxType: true,
                    reverseCharge: true,
                    rate: true,
                    name: true,
                    isCompound: true,
                    components: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { rate: true, compoundOnPrevious: true } },
                  },
                },
              },
            },
            freightCostLines: {
              select: {
                id: true,
                description: true,
                amountForeign: true,
                vatable: true,
              },
            },
          },
        },
        lines: {
          select: {
            id: true,
            poLineId: true,
            costLineId: true,
            description: true,
            qtyBilled: true,
            unitCostForeign: true,
            totalForeign: true,
            totalBase: true,
            stockUnitForeign: true,
            taxType: true,
            taxRateValue: true,
            taxRateId: true,
            taxReverseCharge: true,
            taxBookedAt: true,
          },
        },
      },
    })
    if (!invoice) return { success: false, error: 'Bill not found' }
    // o3d-ngmt.21: no edit of a bill whose delete is pending.
    const deletePendingForEdit = await pendingDeletionError(invoice.id)
    if (deletePendingForEdit) return { success: false, error: deletePendingForEdit }
    const closedRefusal = await shortClosingBillRefusal(db, invoice.id)
    if (closedRefusal) return { success: false, error: closedRefusal }
    try {
      assertPurchaseInvoiceEditable(invoice)
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }

    const lineInputById = new Map(input.lines.map((line) => [line.id, line]))
    if (lineInputById.size !== input.lines.length) {
      return { success: false, error: 'Duplicate bill line in edit request' }
    }
    for (const line of invoice.lines) {
      if (!lineInputById.has(line.id)) {
        return { success: false, error: 'All existing bill lines must be included when editing a bill' }
      }
    }
    for (const line of input.lines) {
      if (!invoice.lines.some((existing) => existing.id === line.id)) {
        return { success: false, error: `Unknown bill line ${line.id}` }
      }
    }

    const invoiceDate = new Date(input.invoiceDate)
    const dueDate = input.dueDate ? new Date(input.dueDate) : null
    // Per-event FX: a bill valued under the switch keeps ITS OWN exact rate and its price-variance split on every edit (the rate is the bill's, fixed
    // when it was created); each line's stock part stays at the PO goods unit cost it was billed at. Its GR/IR rows and FX-difference journal are
    // brought to the edited bill by `reconcilePurchaseBillFx` in the transaction below.
    const billFxManaged = Boolean(invoice.fxRateSource && invoice.fxEventRateToBase)
    // The bill-writer check, on the edited bill's date: while the producer-side hold shadows supplier bills (a rollback to P1, a date before the cut-over)
    // a bill valued under the switch is not edited, since Xero holds another system's bill (lib/domain/purchasing/purchase-event-fx-switch-on.ts).
    // #1164 MED-2: judged on the bill's stored date and on the new one, as the producer judges them (the start of the day).
    const storedBillDay = invoice.invoiceDate.toISOString().slice(0, 10)
    const shadowedDay = [storedBillDay, input.invoiceDate.slice(0, 10)].find((day) => purchaseFxBillWriterShadowed(day))
    if (billFxManaged && shadowedDay) {
      return {
        success: false,
        error: withLedgerCheck(`Bill ${invoice.invoiceNumber ?? invoice.id} is IMS's own bill in Xero, valued under per-event FX rates, but supplier bills dated ${shadowedDay} are now shadowed `
          + 'by the producer-side hold (another system is the bill writer again), so IMS cannot send the edit and does not make it. Nothing was changed. Edit it once IMS writes the bills '
          + 'again; until then leave it unchanged here and in Xero (Xero Accounting Sync > Per-event FX rates explains why).'),
      }
    }
    const fxRate = billFxManaged ? Number(invoice.fxEventRateToBase) : Number(invoice.fxRateToBase)
    if (!Number.isFinite(fxRate) || fxRate <= 0) {
      return { success: false, error: `Invalid FX rate on bill ${invoice.invoiceNumber ?? invoice.id}` }
    }
    let editPpvSplit: { stockUnitForeignByPoLine: Map<string, Prisma.Decimal>; ppvAccount: string } | undefined
    if (billFxManaged) {
      const fromOrder = stockUnitsForeign(invoice.po)
      for (const line of invoice.lines) if (line.poLineId && line.stockUnitForeign !== null) fromOrder.set(line.poLineId, new Prisma.Decimal(line.stockUnitForeign))
      editPpvSplit = { stockUnitForeignByPoLine: fromOrder, ppvAccount: await purchasePriceVarianceAccount(db) }
    }
    const baseCurrency = await getBaseCurrencyCode()
    const poLineById = new Map(invoice.po.lines.map((line) => [line.id, line]))
    const costLineById = new Map(invoice.po.freightCostLines.map((line) => [line.id, line]))
    // The code of the rate the ORDER was charged at, never the supplier's current default (which may be another rate).
    const orderRate = await orderRateTaxCodeFor(invoice.po, invoice.po.supplier.taxRate)
    const fallbackTaxType = orderRate.code?.taxType
    const fallbackTaxRateId = orderRate.code?.taxRateId
    const accountingSettings = await getAccountingSettings()
    const invoiceInputLines: PurchaseInvoiceInputLine[] = []
    for (const existingLine of invoice.lines) {
      const lineInput = lineInputById.get(existingLine.id)!
      if (existingLine.poLineId) {
        const poLine = poLineById.get(existingLine.poLineId)
        if (!poLine) return { success: false, error: `Unknown PO line ${existingLine.poLineId}` }
        invoiceInputLines.push({
          kind: 'product',
          id: existingLine.id,
          poLineId: existingLine.poLineId,
          qtyBilled: Number(lineInput.qtyBilled ?? existingLine.qtyBilled),
          unitCostForeign: Number(lineInput.unitCostForeign ?? existingLine.unitCostForeign),
          // An edit does not change the tax: a line that was booked keeps its booked treatment however the order's rate has changed since. A line booked before the
          // snapshot existed is re-derived at the order's current rates, and this save records them (that save is the explicit re-pricing).
          booked: bookedTaxFromLine(existingLine),
        })
      } else if (existingLine.costLineId) {
        const costLine = costLineById.get(existingLine.costLineId)
        if (!costLine) return { success: false, error: `Unknown cost line ${existingLine.costLineId}` }
        invoiceInputLines.push({
          kind: 'cost',
          id: existingLine.id,
          costLineId: existingLine.costLineId,
          description: optionalText(lineInput.description ?? existingLine.description ?? costLine.description) ?? costLine.description,
          amountForeign: Number(lineInput.amountForeign ?? lineInput.unitCostForeign ?? existingLine.totalForeign),
          booked: bookedTaxFromLine(existingLine),
        })
      } else {
        return { success: false, error: `Bill line ${existingLine.id} is not linked to a PO or cost line` }
      }
    }

    let invoiceCalculation
    try {
      invoiceCalculation = calculatePurchaseInvoice({
        lines: invoiceInputLines,
        fxRateToBase: fxRate,
        currency: invoice.po.currency ?? baseCurrency,
        poReference: invoice.po.reference,
        poType: invoice.po.type,
        poTaxRatePercent: invoice.po.taxRatePercent != null ? invoice.po.taxRatePercent.toString() : null,
        transitAccount: accountingSettings.transitAccount,
        fallbackTaxType,
        fallbackTaxRateId,
        orderRateProblem: orderRate.inactiveName ? inactiveOrderRateMessage(orderRate.inactiveName) : undefined,
        rateCandidates: orderRate.candidates,
        reverseChargeTaxType: accountingSettings.reverseChargePurchaseTaxType || undefined,
        poLineById,
        costLineById,
        ...(editPpvSplit ? { ppvSplit: editPpvSplit } : {}),
      })
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    const inactiveRate = await inactiveRatesRefusal(invoiceCalculation.lineTaxRates.map((l) => l.taxRateId))
    if (inactiveRate) return { success: false, error: inactiveRate }
    if (accountingSettings.syncEnabled) {
      const undecided = purchaseBillNotSavedRefusal(invoiceCalculation.accountingLines)
      if (undecided) return { success: false, error: undecided }
    }
    const bookedAt = new Date()
    if (accountingSettings.syncEnabled) {
      const disagreement = await billTaxCodeRefusal(invoiceCalculation.lineTaxRates)
      if (disagreement) return { success: false, error: disagreement }
    }
    const lineUpdates = invoiceCalculation.lineData

    const normalizedHeader = {
      invoiceNumber: optionalText(input.invoiceNumber),
      invoiceDate: dateKey(invoiceDate),
      dueDate: dateKey(dueDate),
      notes: optionalText(input.notes),
      supplierInvoiceUrl: optionalText(input.supplierInvoiceUrl),
    }
    const existingHeader = {
      invoiceNumber: optionalText(invoice.invoiceNumber),
      invoiceDate: dateKey(invoice.invoiceDate),
      dueDate: dateKey(invoice.dueDate),
      notes: optionalText(invoice.notes),
      supplierInvoiceUrl: optionalText(invoice.supplierInvoiceUrl),
    }
    const existingLines = invoice.lines.map((line) => ({
      id: line.id,
      description: optionalText(line.description),
      qtyBilled: Number(line.qtyBilled),
      unitCostForeign: Number(line.unitCostForeign),
      totalForeign: Number(line.totalForeign),
    })).sort((a, b) => a.id.localeCompare(b.id))
    const nextLines = lineUpdates.map((line) => purchaseInvoiceLineChangeSnapshot(line)).sort((a, b) => a.id.localeCompare(b.id))
    const hasChanges = hasPurchaseInvoiceEditChanges({
      existingHeader,
      nextHeader: normalizedHeader,
      existingLines,
      nextLines,
    })
    // An unchanged save is NOT a no-op for a bill with a line that has no booked tax treatment (a legacy line, or one that froze a blank): it re-derives the treatment from the
    // current mapping, records it and re-queues the corrected posting.
    const hasUnbookedLine = invoice.lines.some((line) => !bookedTaxFromLine(line))
    if (!hasChanges && !hasUnbookedLine) {
      return { success: true, notice: 'No bill changes to save' }
    }

    const accountingPayload = buildPurchaseInvoiceAccountingPayload({
      accountingInvoiceId: invoice.accountingInvoiceId,
      poReference: invoice.po.reference,
      contactName: invoice.po.supplier.name,
      date: input.invoiceDate,
      dueDate: input.dueDate,
      currency: invoice.po.currency ?? baseCurrency,
      fxRateToBase: fxRate,
      reference: normalizedHeader.invoiceNumber,
      lines: invoiceCalculation.accountingLines,
      supplierInvoicePath: normalizedHeader.supplierInvoiceUrl,
    })
    const idempotencyKey = invoice.accountingInvoiceId
      ? buildPurchaseInvoiceUpdateIdempotencyKey({
          invoiceId: invoice.id,
          accountingInvoiceId: invoice.accountingInvoiceId,
          payload: accountingPayload,
        })
      : null

    // o3d-j625 r3 (Codex HIGH 1 family) — WHAT THE ENQUEUE ACTUALLY DID, CARRIED OUT OF THE
    // TRANSACTION. The activity log below used to report `queuedAccountingUpdate` from a boolean derived
    // from the bill's own columns (`accountingInvoiceId && idempotencyKey`), which consults the enqueue
    // not at all — so a refused update was recorded as a queued one.
    const billUpdateSync: { outcome: Awaited<ReturnType<typeof maybeQueuePurchaseInvoiceUpdate>> } = { outcome: 'skipped-no-external-id' }
    const billFxReconcile: { result: PurchaseBillFxReconcileResult } = { result: NO_BILL_FX_RECONCILE }
    // True when the edit was written into the bill's still-unsent first posting instead of being queued as an update.
    let firstPostingRefreshed = false
    await db.$transaction(async (tx) => {
      // The purchase order FIRST, then the bill: the order every other writer of a bill's PO takes (the supplier return, the bill delete's request
      // and its completion). Bill-then-order here would deadlock against them.
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${invoice.poId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoice.id} FOR UPDATE`
      // o3d-ngmt.21: the binding pending-delete check, under the locks the delete request takes (the read before the transaction is only an early answer).
      await assertNoPendingDeletion(invoice.id, tx)
      // The binding check for closed missing units, under the order lock closing takes.
      const lockedClosedRefusal = await shortClosingBillRefusal(tx, invoice.id)
      if (lockedClosedRefusal) throw new Error(lockedClosedRefusal)
      await tx.$queryRaw`SELECT id FROM purchase_invoice_lines WHERE "invoiceId" = ${invoice.id} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM purchase_order_lines WHERE "poId" = ${invoice.poId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM freight_cost_lines WHERE "poId" = ${invoice.poId} FOR UPDATE`

      const lockedInvoice = await tx.purchaseInvoice.findUnique({
        where: { id: invoice.id },
        select: {
          paidAt: true,
          // 6oyu.4 (khdw): the pre-edit NET subtotal, to record the transit delta.
          subtotalBase: true,
          // Per-event FX: the pre-edit price-variance total (the part of the subtotal NOT on transit).
          ppvBase: true,
          // The bill as it stands under the lock, to refuse an edit made from a copy another edit has since replaced.
          invoiceNumber: true,
          invoiceDate: true,
          dueDate: true,
          notes: true,
          supplierInvoiceUrl: true,
          subtotalForeign: true,
          totalForeign: true,
          taxForeign: true,
          // The id the edit's payload was built against, re-read under the lock: a first posting that was written back since the unlocked read
          // makes a payload built without it the wrong kind (a refresh of a create that no longer exists, rather than an update).
          accountingInvoiceId: true,
          lines: { select: { id: true, poLineId: true, qtyBilled: true, description: true, unitCostForeign: true, totalForeign: true, totalBase: true, taxRateValue: true, taxReverseCharge: true } },
        },
      })
      if (!lockedInvoice) throw new Error('Bill not found')
      assertPurchaseInvoiceEditable(lockedInvoice)
      // LOST UPDATE: every figure of this edit (totals, tax, the payload, the transit delta) was calculated from the bill as it was READ, before
      // the lock. Another edit that committed in between has replaced that bill; saving this one over it would silently drop the other. The bill
      // under the lock must still be the bill that was read.
      const asSnapshot = (header: BillEditSnapshot['header'], lines: BillEditSnapshot['lines'], bill: { subtotalForeign: unknown; taxForeign: unknown; totalForeign: unknown }): BillEditSnapshot => ({
        header, lines, subtotalForeign: Number(bill.subtotalForeign), taxForeign: Number(bill.taxForeign), totalForeign: Number(bill.totalForeign),
      })
      const readSnapshot = asSnapshot(existingHeader, existingLines, invoice)
      const lockedSnapshot = asSnapshot(
        {
          invoiceNumber: optionalText(lockedInvoice.invoiceNumber),
          invoiceDate: dateKey(lockedInvoice.invoiceDate),
          dueDate: dateKey(lockedInvoice.dueDate),
          notes: optionalText(lockedInvoice.notes),
          supplierInvoiceUrl: optionalText(lockedInvoice.supplierInvoiceUrl),
        },
        lockedInvoice.lines.map((line) => ({
          id: line.id,
          description: optionalText(line.description),
          qtyBilled: Number(line.qtyBilled),
          unitCostForeign: Number(line.unitCostForeign),
          totalForeign: Number(line.totalForeign),
        })),
        lockedInvoice,
      )
      if (billChangedSinceRead(readSnapshot, lockedSnapshot)) throw new PurchaseBillEditedMeanwhileError()
      if ((lockedInvoice.accountingInvoiceId ?? null) !== (invoice.accountingInvoiceId ?? null)) {
        throw new Error('This bill was posted to the accounting system while it was being edited, so the edit was not saved. Reload the bill and edit it again.')
      }

      const otherLines = await tx.purchaseInvoiceLine.findMany({
        where: { invoice: { poId: invoice.poId, id: { not: invoice.id } } },
        select: { poLineId: true, costLineId: true, qtyBilled: true, totalForeign: true },
      })
      // Re-read quantities + supplier policy UNDER the locks (the pre-tx reads
      // feed pricing/tax only) so a return / receipt / prepaid toggle committed
      // between the pre-read and the lock cannot let stale quantities through.
      const lockedPo = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: invoice.poId },
        select: {
          fxRateToBase: true,
          type: true,
          taxRatePercent: true,
          taxForeign: true,
          subtotalForeign: true,
          supplier: { select: { prepaid: true } },
          supplierCreditNotes: { select: { status: true, isReturnGenerated: true, returnedUnits: true, shortClosingBills: SHORT_CLOSING_CREDIT_SELECT } },
          lines: {
            select: {
              id: true,
              qty: true,
              qtyReceived: true,
              qtyReturned: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
              product: { select: { sku: true } },
            },
          },
          freightCostLines: {
            select: { id: true, description: true, amountForeign: true, vatable: true },
          },
        },
      })
      // The tax above was calculated from the order read BEFORE these locks: the same re-read-and-compare as
      // createInvoice (one shared check), or a freight edit committed in between leaves a bill with the old VAT.
      assertPurchaseInvoiceInputsUnchanged(
        {
          fxRateToBase: invoice.po.fxRateToBase,
          type: invoice.po.type,
          taxRatePercent: invoice.po.taxRatePercent,
          taxForeign: invoice.po.taxForeign,
          subtotalForeign: invoice.po.subtotalForeign,
          costLines: invoice.po.freightCostLines,
        },
        {
          fxRateToBase: lockedPo.fxRateToBase,
          type: lockedPo.type,
          taxRatePercent: lockedPo.taxRatePercent,
          taxForeign: lockedPo.taxForeign,
          subtotalForeign: lockedPo.subtotalForeign,
          costLines: lockedPo.freightCostLines,
        },
      )
      // Grandfather this invoice's current quantities: lines billed under the
      // policy in force at creation (prepaid then, or returns landed after
      // billing) stay editable at their existing level; only increases must
      // satisfy today's cap.
      const grandfatheredQtyByPoLineId = new Map<string, number>()
      for (const line of lockedInvoice.lines) {
        if (!line.poLineId) continue
        grandfatheredQtyByPoLineId.set(
          line.poLineId,
          (grandfatheredQtyByPoLineId.get(line.poLineId) ?? 0) + Number(line.qtyBilled),
        )
      }
      validatePurchaseInvoiceLineLimits({
        lineData: lineUpdates,
        alreadyBilledLines: otherLines,
        poLineById: withSupplierCreditUnits(lockedPo.lines, lockedPo.supplierCreditNotes),
        costLineById: new Map(lockedPo.freightCostLines.map((c) => [c.id, c])),
        // Prepaid suppliers bill up to ordered qty; others up to received qty.
        allowBillBeforeReceipt: lockedPo.supplier.prepaid,
        grandfatheredQtyByPoLineId,
      })

      await tx.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          invoiceNumber: normalizedHeader.invoiceNumber,
          invoiceDate,
          dueDate,
          subtotalForeign: invoiceCalculation.subtotalForeign,
          subtotalBase: invoiceCalculation.subtotalBase,
          taxForeign: invoiceCalculation.taxForeign,
          taxBase: invoiceCalculation.taxBase,
          totalForeign: invoiceCalculation.totalForeign,
          totalBase: invoiceCalculation.totalBase,
          ...(billFxManaged ? { ppvBase: invoiceCalculation.ppvBase } : {}),
          notes: normalizedHeader.notes,
          supplierInvoiceUrl: normalizedHeader.supplierInvoiceUrl,
        },
      })
      // Interactive Prisma transactions run on one connection; keep these
      // small line updates sequential so errors surface at the exact row.
      for (const [index, line] of lineUpdates.entries()) {
        if (!line.id) throw new Error('Bill line update is missing an id')
        const booked = invoice.lines.find((existing) => existing.id === line.id)
        await tx.purchaseInvoiceLine.update({
          where: { id: line.id },
          data: {
            description: line.description,
            qtyBilled: line.qtyBilled,
            unitCostForeign: line.unitCostForeign,
            totalForeign: line.totalForeign,
            totalBase: line.totalBase,
            ...(line.stockUnitForeign !== undefined ? { stockUnitForeign: line.stockUnitForeign } : {}),
            // Booked lines keep their snapshot (and its booking time); a legacy line is booked now.
            ...(booked && bookedTaxFromLine(booked) ? {} : snapshotColumnsFor(invoiceCalculation.lineTaxRates[index], bookedAt)),
          },
        })
      }

      // An edit may not take the bill below what has already been POSTED against it as supplier credit (both figures under the locks, so no
      // credit can post in between). Only a LOWERING edit is judged: a bill already over-credited can still have its header corrected. A
      // draft above the new ceiling is refused when it is posted.
      const postedCredit = await postedSupplierCreditForeign(tx, invoice.id)
      if (postedCredit > 0) {
        const currency = invoice.po.currency ?? baseCurrency
        const editedBill = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id }, select: CREDIT_CAP_BILL_SELECT })
        const ceiling = supplierCreditCeilingForeign(editedBill, currency)
        if (ceiling < supplierCreditCeilingForeign(lockedInvoice, currency) && exceedsCreditRoom(postedCredit, ceiling, 0)) {
          throw new PurchaseBillBelowPostedCreditError(postedCredit, ceiling)
        }
      }

      // GR/IR accrual: the signed delta of each goods line against the bill as it stood under the lock (a freight cost line is the transit path's).
      // Per-event FX: a bill valued under the switch is re-accrued by `reconcilePurchaseBillFx` below instead.
      if (!billFxManaged) await recordGrirBillEdit(tx, {
        poId: invoice.poId,
        invoiceId: invoice.id,
        editId: randomUUID(),
        at: new Date(),
        lines: lineUpdates.flatMap((line) => {
          if (!line.poLineId) return []
          const before = lockedInvoice.lines.find((existing) => existing.id === line.id)
          if (!before) return []
          return [{
            poLineId: line.poLineId,
            qtyBilledDelta: toDecimal(line.qtyBilled).sub(toDecimal(before.qtyBilled)),
            billedBaseDelta: toDecimal(line.totalBase).sub(toDecimal(before.totalBase)),
          }]
        }),
      })

      // A bill that has no ledger document yet has nothing to update: its first posting is still to go out (or has gone out and is not linked
      // back), so the edit has to ride on that posting instead of being dropped. See purchase-invoice-pending-create-refresh.ts.
      if (!invoice.accountingInvoiceId) {
        const retired = await retiredTaxCodesInPayload(tx, { type: 'PURCHASE_INVOICE', payload: accountingPayload })
        if (retired.length > 0) {
          throw new Error(`The edited bill carries a tax code the accounting system no longer accepts (${retired.map((f) => f.code).join(', ')}), so the edit was not saved. Check the tax rates on the purchase order and the supplier.`)
        }
        const refresh = await refreshPendingPurchaseInvoiceCreate({
          tx,
          invoiceId: invoice.id,
          poId: invoice.poId,
          currentInvoiceNumber: invoice.invoiceNumber ?? null,
          chartConnector: accountingSettings.connector,
          accountingPayload,
        })
        if (refresh.kind === 'refreshed') {
          firstPostingRefreshed = true
          // The queued create recorded the transit debit at the OLD net subtotal; the posting now carries the new one, so the subledger takes the
          // signed difference. A fresh key per edit: the row commits or rolls back with this transaction, so there is no retry to deduplicate.
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'PURCHASE_BILL_UPDATE',
            sourceRef: invoice.poId,
            idempotencyKey: `purchase-invoice-refresh:${invoice.id}:${randomUUID()}`,
            // Per-event FX: only the part coded to transit moves it (the PPV lines are on their own account).
            baseDelta: billFxManaged
              ? Number(invoiceCalculation.transitBase) - (Number(lockedInvoice.subtotalBase) - Number(lockedInvoice.ppvBase ?? 0))
              : Number(invoiceCalculation.subtotalBase) - Number(lockedInvoice.subtotalBase),
            journalDate: String(accountingPayload.date),
          })
        }
      }
      billUpdateSync.outcome = await maybeQueuePurchaseInvoiceUpdate({
        tx,
        syncEnabled: accountingSettings.syncEnabled,
        invoiceId: invoice.id,
        poId: invoice.poId,
        poReference: invoice.po.reference,
        accountingInvoiceId: invoice.accountingInvoiceId,
        // o3d-j625 r3 (Codex HIGH 2): `accountingPayload` carries `accountingInvoiceId` — the document
        // the UPDATE is posted AGAINST — so the update must also name whose document that is. The chart
        // read beside it cannot: the id is retained across a switch.
        documentConnector: asRoutableAccountingConnector(invoice.accountingInvoiceConnector),
        accountingPayload,
        // o3d-j625 r2: `accountingPayload` above carries `accountingSettings.transitAccount` on every
        // line and `accountingSettings.reverseChargePurchaseTaxType` on its tax code, so the update is
        // routed by THAT chart's connector — and `maybeQueuePurchaseInvoiceUpdate` now takes its
        // Xero-only verdict from this value instead of resolving the connector for itself.
        chartConnector: accountingSettings.connector,
        idempotencyKey,
        // Per-event FX: the transit-coded part only (the PPV lines are on their own account); without the split this is the net subtotal.
        previousSubtotalBase: billFxManaged ? Number(lockedInvoice.subtotalBase) - Number(lockedInvoice.ppvBase ?? 0) : Number(lockedInvoice.subtotalBase),
        newSubtotalBase: billFxManaged ? Number(invoiceCalculation.transitBase) : Number(invoiceCalculation.subtotalBase),
        deps: {
          // o3d-j625 r4 (Codex HIGH 3): the chart-scoped verdict, not the active-connector boolean.
          postingVerdictForChart: accountingPostingVerdictForChart,
          queueAccountingSyncTx,
          recordTransitSubledgerMovement,
          // #1132 MED-4: asked again by the producer itself, in this transaction and under the same locks, right before the update is queued.
          assertNoPendingDeletion: (tx, billId) => assertNoPendingDeletion(billId, tx),
        },
      })
      // Per-event FX: the edited bill's GR/IR rows and FX-difference journal, adjusted to what the bill now is.
      // #1157 MED-2: also an unmanaged bill's edit on an order the switch manages (a switch-off rollback, or a bill from before the switch).
      if (billFxManaged || await purchaseFxOrderHasHistory(tx, invoice.poId)) {
        billFxReconcile.result = await reconcilePurchaseBillFx(tx, { poId: invoice.poId, connector: accountingSettings.connector, syncEnabled: accountingSettings.syncEnabled, at: new Date(), billEventInvoiceId: invoice.id })
      }
    }, STOCK_TX_OPTIONS)
    await reportPurchaseFxVarianceNotQueued(invoice.poId, invoice.po.reference, billFxReconcile.result)

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${invoice.poId}`)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: invoice.poId,
      action: 'bill_updated',
      tag: 'purchase',
      level: 'INFO',
      description: `Updated bill ${normalizedHeader.invoiceNumber ?? invoice.invoiceNumber ?? invoice.id} for PO ${invoice.po.reference}`,
      metadata: {
        reference: invoice.po.reference,
        invoiceId: invoice.id,
        accountingInvoiceId: invoice.accountingInvoiceId,
        // o3d-j625 r3: the enqueue's OWN answer.
        queuedAccountingUpdate: billUpdateSync.outcome === 'queued',
        accountingUpdateOutcome: billUpdateSync.outcome,
        // The edit rode on the not-yet-sent first posting (no update was needed, none was queued).
        firstPostingRefreshed,
      },
    })
    // o3d-j625 r3 (Codex HIGH 1 family) — A REFUSED UPDATE IS REPORTED, NOT SWALLOWED.
    //
    // The bill edit itself is kept: it is a local change an operator made, and rolling it back because
    // the accounting connector selection moved would make a retired chart block bill editing. What must
    // not happen is the operator being told the edit was pushed. The ledger still holds the PREVIOUS
    // version of this bill and nothing retries on its own.
    // o3d-j625 r4: BOTH refusals — the enqueue's own and a chart retired before it was reached.
    if (purchaseInvoiceUpdateIsOwed(billUpdateSync.outcome)) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: invoice.poId,
        action: 'purchase_invoice_update_not_queued',
        tag: 'accounting',
        level: 'ERROR',
        description:
          withLedgerCheck(`The bill edit was SAVED IN IMS but NOT queued to the accounting connector: the accounting `
          + `queue ${billUpdateSync.outcome === 'refused-chart-retired' ? 'REFUSED (the accounting connector this edit was built for is no longer the active one)' : 'declined'} a PURCHASE_INVOICE_UPDATE for bill `
          + `${normalizedHeader.invoiceNumber ?? invoice.invoiceNumber ?? invoice.id}. The ledger still `
          + `holds the PREVIOUS version of this bill and nothing will retry on its own — either re-save `
          + `the bill once the accounting connector selection has settled, or correct the bill by hand in `
          + `the ledger.`),
        metadata: {
          reference: invoice.po.reference,
          invoiceId: invoice.id,
          accountingInvoiceId: invoice.accountingInvoiceId,
          accountingInvoiceConnector: invoice.accountingInvoiceConnector,
          chartConnector: accountingSettings.connector,
          idempotencyKey,
        },
      }).catch(() => { /* the save already happened; logging must not turn it into a failure */ })
      // o3d-j625 r4: the ledger holds the PREVIOUS version of this bill and nothing retries — outstanding.
      // o3d-j625 r6 (review H2): the key `maybeQueuePurchaseInvoiceUpdate`'s own enqueue uses, from the SAME
      // identity function — which tells this PO's bills apart by the payload's bill id. r5 re-typed the
      // three reference fields here and keyed on the PURCHASE ORDER alone, so bill B's successful update
      // cleared bill A's refusal.
      await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, purchaseInvoiceUpdatePostingKey({
        poId: invoice.poId,
        accountingPayload,
        idempotencyKey: idempotencyKey ?? '',
      }), {
        kind: 'purchase_invoice_update',
        chartConnector: accountingSettings.connector,
        activeConnector: (await getActiveAccountingConnectorInfo().catch(() => null))?.id ?? null,
        reason: billUpdateSync.outcome === 'refused-chart-retired' ? 'retired_chart' : 'enqueue_refused',
        committed: `the bill edit for ${invoice.invoiceNumber ?? invoice.id} is saved in IMS`,
        remedy:
          'The accounting connector still holds the PREVIOUS version of this bill. Re-save the bill once the '
          + 'accounting connector selection has settled, or correct it by hand in the ledger.',
        detail: { invoiceId: invoice.id, accountingInvoiceId: invoice.accountingInvoiceId, outcome: billUpdateSync.outcome },
      })
    }
    if (accountingSettings.syncEnabled) {
      const multiComponentRateNames = multiComponentTaxRateNames(invoice.po.lines)
      if (multiComponentRateNames.length > 0) {
        await logActivity({
          entityType: 'PURCHASE_ORDER',
          entityId: invoice.poId,
          action: 'purchase_invoice_tax_components_not_pushed',
          tag: 'accounting',
          level: 'WARNING',
          description: `Multi-component tax rates on this bill will post to the accounting system as a single TaxType: ${multiComponentRateNames.join(', ')}. Configure the equivalent TaxComponents on the accounting side or the per-component breakdown will not appear on the VAT return.`,
          metadata: { taxRateNames: multiComponentRateNames },
        })
      }
    }

    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: null,
      action: 'bill_updated',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to update bill ${invoiceId}: ${String(e)}`,
      metadata: { invoiceId },
    })
    if (e instanceof PurchaseInvoiceInputsChangedError || e instanceof PurchaseBillFirstPostingInFlightError || e instanceof PurchaseBillEditedMeanwhileError || e instanceof PurchaseBillBelowPostedCreditError || e instanceof PendingDocumentDeletionError) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Bill payment (mark a supplier bill as paid + push payment to accounting)
// ---------------------------------------------------------------------------

export async function getBillPaymentAccounts(): Promise<AccountingBankAccount[]> {
  // o3d-512h round 2 — same class as settings.ts:getAccountCodes. This reaches
  // listStoredBankAccounts → db.accountingAccount (type BANK), i.e. the connector
  // chart of accounts again, and under requireAuth it listed the organisation's
  // bank accounts to every authenticated principal including SUPPLIER.
  //
  // Gated on 'purchasing.invoice' — the permission on markBillPaid, the mutation
  // this list exists to feed — NOT on 'sync' like its sibling reads of the same
  // table: FINANCE holds 'purchasing.invoice' and not 'sync', and copying the
  // neighbouring gate would lock the role that actually pays bills out of the
  // account picker.
  await requirePermission('purchasing.invoice')
  return listAccountingBankAccounts()
}

export type MarkBillPaidInput = {
  bankAccountId: string            // connector account id (Xero AccountID)
  paymentDate: string              // YYYY-MM-DD
  reference?: string
  amountForeign?: number           // optional partial payment; defaults to full bill total
}

export async function markBillPaid(
  invoiceId: string,
  input: MarkBillPaidInput,
): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('purchasing.invoice')

    const invoice = await db.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        poId: true,
        invoiceNumber: true,
        totalForeign: true,
        totalBase: true,
        fxRateToBase: true,
        paidAt: true,
        accountingInvoiceId: true,
        // The reverse-charge lines decide the NET PAYABLE (lib/domain/purchasing/bill-net-payable.ts): the stored total carries VAT the bill accounts for itself.
        lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
        // o3d-j625 r3 (Codex HIGH 2): AND WHOSE BILL THAT ID IS. The id survives a connector switch and
        // carries no provenance of its own, so the bank account's chart cannot speak for it.
        accountingInvoiceConnector: true,
        po: { select: { reference: true, currency: true } },
      },
    })
    if (!invoice) return { success: false, error: 'Bill not found' }
    // o3d-ngmt.21: no payment against a bill whose delete is pending.
    const deletePendingForPayment = await pendingDeletionError(invoice.id)
    if (deletePendingForPayment) return { success: false, error: deletePendingForPayment }
    if (invoice.paidAt) return { success: false, error: 'Bill is already marked as paid' }
    if (!input.bankAccountId) return { success: false, error: 'Select a bank account' }
    if (!input.paymentDate) return { success: false, error: 'Payment date is required' }

    // Resolve bank account name for snapshot (connector-agnostic).
    // o3d-j625 r2: AND WHOSE ACCOUNTS THESE ARE, from the same read. `input.bankAccountId` is validated
    // against this list and then goes into the BILL_PAYMENT payload verbatim — it is the CONNECTOR'S OWN
    // account id, not a chart code, so it is meaningless in the other connector's books. `chartConnector`
    // below is this connector, so the enqueue cannot write the payment under the other one.
    const { connector: bankAccountChartConnector, accounts } = await listAccountingBankAccountsWithChart()
    const account = accounts.find((a) => a.id === input.bankAccountId)
    if (!account) return { success: false, error: 'Unknown bank account' }

    // A full payment is what is OWED to the supplier (the net payable), not the stored total, which includes any reverse-charge VAT the bill accounts for itself.
    const netPayableForeign = billNetPayableForeign(invoice, invoice.po.currency)
    const netPayableBase = billNetPayableBase(invoice, invoice.po.currency)
    const paymentAmount = input.amountForeign ?? netPayableForeign.toNumber()
    const paymentDate = new Date(input.paymentDate)
    const baseCurrency = await getBaseCurrencyCode()
    // o3d-q0x56.4 / .16 - THE SETTLEMENT RATE IS RESOLVED BEFORE THE FIRST WRITE, AND A MISSING ONE REFUSES.
    // Nothing has been written when this runs (the only statements so far are reads), so the refusal leaves the
    // bill unpaid, with no sync row and no activity beyond the warning, which is what lets the operator add the
    // rate and press Pay again. `paymentDate` (midnight, what is stored as `paidAt`) is NOT the lookup instant:
    // `input.paymentDate` is a business day, so the rate is as of the END of that day, and a rate fetched at 09:00
    // that day counts.
    let settlementRateToBase: number
    try {
      settlementRateToBase = await db.$transaction(
        (tx) => resolveSettlementFxRateToBase(tx, {
          currency: invoice.po.currency,
          baseCurrency,
          asOf: settlementAsOfFromInput(input.paymentDate, paymentDate),
        }),
        STOCK_TX_OPTIONS,
      )
    } catch (error) {
      if (!isMissingFxRateError(error)) throw error
      const message = `Bill not marked as paid: ${describeFxRefusal(error)}`
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: invoice.poId,
        action: 'bill_payment_refused_missing_fx_rate',
        tag: 'purchase',
        level: 'WARNING',
        description: `Bill ${invoice.invoiceNumber ?? '(no number)'} was NOT marked paid: ${error.message}`,
        metadata: { invoiceId: invoice.id, currency: invoice.po.currency, baseCurrency, paymentDate: input.paymentDate, reason: error.reason },
      }).catch(() => { /* logging must never block the refusal */ })
      return { success: false, error: message }
    }

    // MARK PAID, RETIRE THE PRE-CALL REGISTRATIONS, AND QUEUE THE REPLACEMENT — ALL THREE, OR NONE
    // (o3d-a3wx; Codex round 3 #4).
    //
    // Winning the `paidAt: null -> paid` transition means IMS held this bill as UNSETTLED, so a live
    // BILL_PAYMENT row contradicts it. A PENDING row is provably pre-call and is retired here to free
    // the accounting_sync_logs_followup_live_unique slot the replacement needs — without that, the
    // constraint meant to stop a DOUBLE payment would strand a real one. A CLAIMED or POSTED row is
    // not stale evidence and is refused instead; see payment-reversal.ts for why a status alone can
    // never establish what the ledger holds.
    //
    // WHY THE ENQUEUE IS NOW INSIDE THE TRANSACTION. Round 2 committed the paid transition and the
    // retirement together and then queued the replacement afterwards, so a crash — or any throw from
    // the queue — in between left a bill marked PAID in IMS with NOTHING queued and no FAILED row to
    // notice: the ledger goes on showing the full amount outstanding and nothing ever retries. That is
    // the quietest way the two systems can disagree, and it was being handled by writing an ERROR to
    // the activity log and returning success. It is not an unavoidable gap: `queueAccountingSyncTx`
    // exists precisely to write the sync row inside a caller's transaction, and BILL_PAYMENT is
    // PurchaseInvoice-scoped, so the o3d-3zgy sales-order lock assertion does not apply to it. Queued
    // in the same transaction, the three writes share one fate.
    //
    // The remote call is still made later by the worker, which is the point: what commits here is the
    // INTENT to pay, durably, next to the state that claims it has been paid.
    let settlement: { requestedIds: string[]; retiredCount: number; queued: boolean }
    // o3d-j625 r3 (Codex HIGH 2): the enqueue's whole answer, captured so the rollback handler can tell a
    // refusal from an unconfigured connector.
    // A HOLDER, NOT A BARE `let` (the idiom lib/accounting.ts uses for the same reason). TypeScript
    // narrows a `let` by the assignments it can SEE, and the assignment here happens inside a callback
    // it cannot — so the variable collapses to its initialiser's type and every later read of it is
    // type-checked against a value the compiler believes is the only one possible. The runtime is
    // unaffected, which is exactly what makes it dangerous: the guard still works and the types stop
    // being able to say so. A property of an object is re-widened by the intervening call.
    const billPaymentOutcome: { outcome?: EnqueueOutcomeLike } = {}
    try {
      settlement = await db.$transaction(async (tx) => {
        // o3d-ngmt.21: the binding pending-delete check, under the bill's row lock (the delete request holds it while it records the delete), so a
        // request committed first is seen and a later one waits for this payment and then refuses on it.
        await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`
        await assertNoPendingDeletion(invoiceId, tx)
        const result = await markBillPaidSupersedingStaleRegistrations(tx, {
          invoiceId,
          paidAt: paymentDate,
          paidAtExplicitInstant: explicitSettlementInstant(input.paymentDate, paymentDate),
          paymentAccountId: input.bankAccountId,
          paymentAccountName: account.name,
          paymentReference: input.reference || null,
        })
        // Anything but `paid` must undo the paidAt write as well, which only a rollback can do.
        if (result.outcome !== 'paid') throw new BillPaymentSupersessionRollback(result)

        // Only if the bill has actually been pushed to the accounting connector already (has an
        // external id) — otherwise the payment would have nothing to attach to.
        //
        // Ordering invariant (audit-68cv): accountingInvoiceId is written back ONLY after the
        // PURCHASE_INVOICE CREATE posts, so this guard means a BILL_PAYMENT can never be queued ahead
        // of its bill's CREATE. Unlike SALES_INVOICE_UPDATE / PURCHASE_INVOICE_UPDATE (which CAN be
        // queued before their CREATE and so need findInvoiceUpdatesBlockedByPendingCreate deferral,
        // audit-H5), BILL_PAYMENT needs no CREATE-ordering deferral — it is safe by construction,
        // exactly like INVOICE_PAYMENT.
        //
        // A FALSY RETURN IS A NON-EVENT, AND ROUND 3 COMMITTED ON IT ANYWAY (Codex round 4 #4).
        //
        // Moving the enqueue inside the transaction made the two writes share a fate only against a
        // THROW. `queueAccountingSyncTx` does not throw when it declines: it RETURNS FALSE — no
        // posting context (the connector or BILL_PAYMENT posting is switched off), or the suppression
        // rule. Round 3 stored that in `queued`, never read it, and committed. The result is exactly
        // the state the round-3 comment describes as "the quietest way the two systems can disagree":
        // the bill marked PAID in IMS, nothing queued, no FAILED row, and the ledger showing the full
        // amount outstanding for as long as anyone cares to look.
        //
        // THE DISTINCTION THAT MAKES THIS SAFE TO ENFORCE is the bill's own external id, not the
        // connector's settings:
        //
        //   no accountingInvoiceId  this bill was never posted to a ledger. There is no second system
        //                           to keep in step, so paid-in-IMS-only is COMPLETE, not partial.
        //                           This is the escape valve for a tenant running without accounting
        //                           sync, and it is untouched.
        //   accountingInvoiceId set the ledger holds this bill. Marking it paid here while the ledger
        //                           is not told is a divergence, whatever the reason the queue gave.
        //
        // So the declined enqueue is refused rather than absorbed, and the refusal names the cause an
        // operator can act on.
        let queued = false
        if (invoice.accountingInvoiceId) {
          queued = await queueAccountingSyncTx(tx, {
            type: 'BILL_PAYMENT',
            referenceType: 'PurchaseInvoice',
            referenceId: invoice.id,
            payload: {
              accountingInvoiceId: invoice.accountingInvoiceId,
              bankAccountId: input.bankAccountId,
              paymentDate: input.paymentDate,
              amount: paymentAmount,
              currency: invoice.po.currency,
              // o3d-q0x56.2: the settlement rate IMS resolved for THIS payment above (1 base = X bill currency; 1 for a base-currency bill),
              // carried on the queued work so Xero books the realised FX at IMS's rate. The processor posts exactly this; no lookup at send time.
              settlementRateToBase,
              reference: input.reference ?? undefined,
            },
            // o3d-j625 r2: the connector that answered the bank-account list this payment's
            // `bankAccountId` was validated against. `accountingInvoiceId` is likewise that connector's
            // own document id. Neither is a chart CODE, which makes the mis-attribution worse rather
            // than better: a payment queued to the other ledger names two primary keys it does not hold.
            // A refusal here rolls the whole transaction back through `BillPaymentEnqueueDeclined`, so
            // the bill is not left marked PAID with nothing queued — which is the invariant this
            // in-transaction enqueue exists to hold.
            chartConnector: bankAccountChartConnector,
            // o3d-j625 r3 (Codex HIGH 2) — AND WHOSE INVOICE ID THIS PAYLOAD CARRIES, WHICH THE CHART
            // ABOVE DOES NOT ESTABLISH.
            //
            // r2 named `bankAccountChartConnector` and argued that both ids in this payload are that
            // connector's primary keys. The bank half is proved: `input.bankAccountId` was looked up in
            // `listAccountingBankAccountsWithChart()`'s own list, which is where
            // `bankAccountChartConnector` came from, so the account provably exists in those books. The
            // INVOICE half was not, and cannot be from a chart read: `accountingInvoiceId` is retained
            // across a connector switch precisely because the document it names still exists in the old
            // ledger. After a switch the chart check passes and this payment would be queued to the new
            // connector naming the old one's bill.
            //
            // So the bill's own recorded provenance is passed, and the enqueue refuses when it is
            // absent (a link predating the column) or disagrees. A refusal rolls this transaction back
            // through `BillPaymentEnqueueDeclined`, so the bill is NOT left marked paid.
            documentConnector: asRoutableAccountingConnector(invoice.accountingInvoiceConnector),
            // o3d-j625 r3 (Codex HIGH 2): the REASON, so the operator message is the right one of the
            // two. r2 read the boolean alone and reported every decline as "posting is switched off",
            // which for a refusal names a remedy that cannot work.
            reportOutcome: (outcome) => { billPaymentOutcome.outcome = outcome },
          })
          // A SHADOW IS NEITHER A QUEUE NOR A DECLINE: the hold recorded the payment registration as a shadow, so no
          // BILL_PAYMENT is on the queue (`queued` is false and `paymentQueued` below says so) and nothing is owed, so
          // the paid status is not rolled back. It commits as a local fact, and the activity log says the ledger was not told.
          if (!queued && !(billPaymentOutcome.outcome && isShadowedOutcome(billPaymentOutcome.outcome))) {
            throw new BillPaymentEnqueueDeclined(invoice.accountingInvoiceId, billPaymentOutcome.outcome?.reason ?? null)
          }
        }
        return { requestedIds: result.requestedIds, retiredCount: result.retiredCount, queued }
      }, STOCK_TX_OPTIONS)
    } catch (rollback) {
      if (rollback instanceof PendingDocumentDeletionError) return { success: false, error: rollback.message }
      if (rollback instanceof BillPaymentSupersessionRollback) {
        if (rollback.result.outcome === 'already-paid') {
          return { success: false, error: 'Bill is already marked as paid' }
        }
        if (rollback.result.outcome !== 'refused') throw rollback
        const { refusal, blockingIds } = rollback.result
        const error = billPaymentRefusalMessage(refusal)
        await logActivity({
          entityType: 'PURCHASE_ORDER',
          entityId: invoice.poId,
          action: 'bill_payment_not_marked_paid',
          tag: 'purchase',
          level: 'WARNING',
          description:
            `Bill ${invoice.invoiceNumber ?? '(no number)'} was NOT marked paid (${refusal}): ${error}`,
          metadata: {
            invoiceId: invoice.id,
            reference: invoice.po.reference,
            blockingSyncLogIds: blockingIds,
            refusal,
          },
        }).catch(() => { /* logging must never block the refusal */ })
        return { success: false, error }
      }
      // The enqueue did not happen — it either threw, or DECLINED by returning false — so the whole
      // transaction rolled back: the bill is NOT marked paid and no row was written. Both systems
      // still agree, which is the point of moving the enqueue inside — but the operator must be told,
      // because the action they took did not happen.
      //
      // The two are logged apart because they are different problems with different fixes: a throw is
      // a fault to retry, a decline is a SETTING to change (round 4 #4). Telling an operator to
      // "retry" a switched-off connector would send them round the same loop indefinitely.
      const declined = rollback instanceof BillPaymentEnqueueDeclined
      // o3d-j625 r3 (Codex HIGH 2): and WHICH decline it was.
      const declineReason = declined ? rollback.reason : null
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: invoice.poId,
        action: declined ? 'bill_payment_enqueue_declined' : 'bill_payment_not_queued',
        tag: 'purchase',
        level: 'ERROR',
        description: declined
          ? declineReason === 'refused'
            ? `Bill ${invoice.invoiceNumber ?? '(no number)'} was NOT marked paid: the accounting queue ` +
              `REFUSED a BILL_PAYMENT for a bill the ledger already holds, because the bill's accounting ` +
              `invoice id cannot be shown to belong to the connector this payment would post to (the id ` +
              `is kept across a connector switch and carries no provenance of its own). The paid status ` +
              `was rolled back rather than left standing with a payment queued against another ledger's ` +
              `document.`
            : `Bill ${invoice.invoiceNumber ?? '(no number)'} was NOT marked paid: the accounting queue ` +
              `declined a BILL_PAYMENT for a bill the ledger already holds (posting for this sync type ` +
              `is switched off), so the paid status was rolled back rather than left standing with ` +
              `nothing queued.`
          : withLedgerCheck(`Bill ${invoice.invoiceNumber ?? '(no number)'} was NOT marked paid: the payment could not be ` +
            `queued for the accounting connector, so the paid status was rolled back rather than left ` +
            `standing with nothing queued. Retry, or record the payment in the ledger by hand.`),
        metadata: {
          invoiceId: invoice.id,
          reference: invoice.po.reference,
          accountingInvoiceId: invoice.accountingInvoiceId,
          // o3d-j625 r3 (Codex HIGH 2): the two halves an operator needs to see the disagreement.
          accountingInvoiceConnector: invoice.accountingInvoiceConnector,
          bankAccountChartConnector,
          declineReason,
          amountForeign: paymentAmount,
          error: rollback instanceof Error ? rollback.message : String(rollback),
        },
      }).catch(() => { /* logging must never swallow the real error */ })
      return {
        success: false,
        error: declined
          ? billPaymentEnqueueDeclinedMessage(declineReason)
          : withLedgerCheck('The payment could not be queued for the accounting connector, so the bill was not marked ' +
            'paid. Nothing was changed — try again, or record the payment in the ledger by hand.'),
      }
    }

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${invoice.poId}`)

    const billPaymentShadowed = billPaymentOutcome.outcome !== undefined && isShadowedOutcome(billPaymentOutcome.outcome)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: invoice.poId,
      action: 'bill_paid',
      tag: 'purchase',
      level: 'INFO',
      description: billPaymentShadowed
        ? `Marked bill ${invoice.invoiceNumber ?? '(no number)'} as paid from ${account.name} in IMS ONLY: the producer-side hold `
          + 'recorded the payment registration as a shadow, so NO payment was queued or sent to the accounting connector.'
        : `Marked bill ${invoice.invoiceNumber ?? '(no number)'} as paid from ${account.name}`,
      metadata: {
        reference: invoice.po.reference,
        invoiceId: invoice.id,
        bankAccountName: account.name,
        paymentDate: input.paymentDate,
        amountForeign: paymentAmount,
        // Which pre-call registrations were retired to free the live-follow-up slot for this payment.
        supersededSyncLogIds: settlement.requestedIds,
        supersededSyncLogCount: settlement.retiredCount,
        paymentQueued: settlement.queued,
        paymentShadowed: billPaymentShadowed,
      },
    })

    // When the bill HAS posted there is nothing more to do here: its BILL_PAYMENT row committed with
    // the paid transition above.
    if (!invoice.accountingInvoiceId) {
      // Paid in IMS against a bill the ledger has never seen. Not a settlement fault — a payment cannot
      // attach to an invoice that does not exist there — but it does mean the payment is nobody's job
      // once the bill finally posts, so say so rather than leaving it to be discovered by reconciliation.
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: invoice.poId,
        action: 'bill_paid_before_posting',
        tag: 'purchase',
        level: 'WARNING',
        description:
          withLedgerCheck(`Bill ${invoice.invoiceNumber ?? '(no number)'} was marked PAID before it posted to the ` +
          `accounting connector, so no payment was queued. Once the bill posts, record the payment ` +
          `again (or in the ledger directly) — posting the bill does not settle it.`),
        metadata: { invoiceId: invoice.id, reference: invoice.po.reference, amountForeign: paymentAmount },
      }).catch(() => {})
    }

    try {
      // o3d-j625 r4 (SWEEP 1): THE BANK ACCOUNT'S CHART, not a fresh resolution. The BILL_PAYMENT above was
      // committed under `bankAccountChartConnector`; the realised gain/loss on that settlement belongs in
      // the same books. `getAccountingSettings()` re-resolved the active connector here, so a switch after
      // the payment either silently skipped the FX journal (the new connector's sync off) or built it from
      // the other ledger's AP/FX accounts. Read FOR the payment's connector, a retired chart now reaches the
      // enqueue and is refused and reported there.
      const accountingSettings = await getAccountingSettingsFor(bankAccountChartConnector)
      const accounts = getRealisedFxAccounts(accountingSettings, 'payable')
      if (accountingSettings.syncEnabled && accounts && invoice.po.currency !== baseCurrency) {
        const realised = computeRealisedFx({
          side: 'payable',
          amountForeign: paymentAmount,
          bookedRateToBase: Number(invoice.fxRateToBase),
          settlementRateToBase,
          // Booked base for the settled portion = stored totalBase prorated by the
          // settled foreign share, so realised FX measures against the real AP
          // carrying value rather than a re-derived figure (cogs-audit scjz.55).
          bookedBase: netPayableForeign.gt(0)
            ? multiplyMoney(netPayableBase, paymentAmount).div(netPayableForeign).toNumber()
            : undefined,
        })
        const lines = buildRealisedFxJournal({
          side: 'payable',
          gainLossBase: realised.gainLossBase,
          controlAccount: accounts.controlAccount,
          fxGainLossAccount: accounts.fxGainLossAccount,
          description: `Realised FX ${realised.outcome} on payment for bill ${invoice.invoiceNumber ?? invoice.po.reference}`,
        })
        if (lines.length > 0) {
          const fxEnqueued = await queueAccountingSync({
            type: 'REALISED_FX_JOURNAL',
            referenceType: 'PurchaseInvoice',
            referenceId: invoice.id,
            payload: {
              date: businessDateYmd(paymentDate),
              reference: invoice.invoiceNumber ?? invoice.po.reference,
              narration: `Realised FX ${realised.outcome} on supplier payment ${invoice.invoiceNumber ?? invoice.po.reference}`,
              lines,
              side: 'payable',
              amountForeign: paymentAmount,
              currency: invoice.po.currency,
              bookedRateToBase: Number(invoice.fxRateToBase),
              settlementRateToBase,
              bookedBase: realised.bookedBase,
              settlementBase: realised.settlementBase,
              gainLossBase: realised.gainLossBase,
            },
            idempotencyKey: `realised-fx:bill-payment:${invoice.id}:${paymentDate.toISOString().slice(0, 10)}:${paymentAmount}`,
            // o3d-j625: `lines` carries `accounts.controlAccount` (AP) and `accounts.fxGainLossAccount`,
            // both read off the `accountingSettings` above — so the row is routed by the same resolution
            // those codes came from instead of a second one taken at the enqueue. Same shape as the
            // receivable side in app/actions/sales.ts; not named by o3d-j625, found by sweeping every
            // queueAccountingSync caller.
            chartConnector: accountingSettings.connector,
          })
          // o3d-j625 r3 (Codex HIGH 1 family): the `catch` below swallows THROWS so a journal cannot
          // block a captured bill payment. It never saw the RETURNED refusal, so a refused AP realised-FX
          // journal produced no throw, no warning and no row — the gain or loss on the settlement simply
          // left the books.
          if (postingIsOwed(fxEnqueued)) {
            await reportPostingNotQueued({
              entityType: 'PURCHASE_ORDER',
              entityId: invoice.poId,
              action: 'realised_fx_journal_not_queued',
              // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
              kind: 'realised_fx_bill_payment',
              posting: `the realised FX journal for the payment on bill ${invoice.invoiceNumber ?? invoice.po.reference}`,
              committed: 'the bill is marked paid in IMS',
              remedy:
                'The realised gain/loss on this settlement is NOT in the ledger. Raise it by hand.',
              outcome: fxEnqueued,
              metadata: { invoiceId: invoice.id, chartConnector: accountingSettings.connector },
            })
          }
        }
      }
    } catch (fxError) {
      // FX journal queueing must not block bill payment capture — but a THROWN failure used to vanish here with no row and no
      // warning. A RETURNED decline is reported through the inbox above; a throw has no enqueue answer to key an inbox row on, so
      // it is recorded at ERROR in the activity log (see addPayment in app/actions/sales.ts). It cannot throw.
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: invoice.poId,
        action: 'realised_fx_journal_enqueue_failed',
        tag: 'accounting',
        level: 'ERROR',
        description: withLedgerCheck(
          `NOTHING WAS QUEUED for the realised FX journal on the payment for bill ${invoice.invoiceNumber ?? invoice.po.reference}: building or queueing it threw (${fxError instanceof Error ? fxError.message : String(fxError)}). `
          + 'The bill is marked paid in IMS, but the realised gain/loss on this settlement is NOT in the ledger and nothing retries it. Raise it by hand.'),
        metadata: { invoiceId: invoice.id, error: fxError instanceof Error ? fxError.message : String(fxError) },
      }).catch(() => { /* reporting must not turn a captured payment into a failure */ })
    }

    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: invoiceId,
      action: 'bill_paid',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to mark bill ${invoiceId} as paid: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Freight / Landed Cost POs
// ---------------------------------------------------------------------------

// The input shapes are DERIVED from the boundary schema (lib/domain/purchasing/freight-cost-lines.ts), so
// the type the UIs compile against and the validation the actions run cannot drift apart. Declared as type
// ALIASES, not `export type { ... }` re-exports: Turbopack treats a re-export in a 'use server' file as a
// runtime export and the build fails ("Export ... doesn't exist in target module"), which tsc cannot see.
export type FreightCostLineInput = FreightCostLineInputShape
export type CreateFreightPoInput = CreateFreightPoInputShape

// audit-g5u2.3: record a supplier credit note (DRAFT) against a billed (freight)
// PO — e.g. crediting a duplicate freight bill. POSTED later via
// postSupplierCreditNote, which pushes it to the accounting connector.
export async function recordSupplierFreightCreditNote(input: {
  poId: string
  amountForeign: number
  reason?: string
  creditNoteNumber?: string
  notes?: string
  purchaseInvoiceId?: string
  /** The person has said this credit is not the refund of closed missing units that the bill is waiting for. */
  notForClosedUnits?: boolean
  /** The waiting closed units of the bill this credit note pays for: it is linked to them, in place of IMS's draft. Needs `requestId`. */
  pieceIds?: string[]
  /** One per dialog opening: the same request again records nothing. */
  requestId?: string
}): Promise<{ success: boolean; id?: string; error?: string; needsConfirmation?: boolean }> {
  try {
    const session = await requirePermission('purchasing.invoice')
    const po = await db.purchaseOrder.findUnique({
      where: { id: input.poId },
      select: {
        id: true,
        reference: true,
        currency: true,
        fxRateToBase: true,
        supplierId: true,
        invoices: { select: { id: true, fxRateToBase: true, fxRateSource: true, fxEventRateToBase: true, totalForeign: true, lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } } }, orderBy: { createdAt: 'desc' } },
      },
    })
    if (!po) return { success: false, error: 'Purchase order not found' }

    const shape = z.object({ pieceIds: z.array(z.string().min(1).max(100)).max(500).optional(), requestId: z.string().min(1).max(100).optional() }).safeParse(input)
    if (!shape.success) return { success: false, error: 'The request did not arrive complete, so nothing was saved. Reload the page and try again.' }
    const pieceIds = [...new Set(shape.data.pieceIds ?? [])]
    if (pieceIds.length > 0 && !input.requestId) return { success: false, error: 'A request id is required.' }
    const fingerprint = JSON.stringify([
      'record', input.poId, input.purchaseInvoiceId ?? null, input.amountForeign, input.creditNoteNumber ?? '', input.reason ?? '',
      [...pieceIds].sort(), Boolean(input.notForClosedUnits),
    ])
    // Before any check that the saved note itself would now fail.
    const savedRequest = async (client: Pick<Prisma.TransactionClient, 'poShortCreditRequest' | 'supplierCreditNote'>) => {
      if (!input.requestId) return null
      const saved = await client.poShortCreditRequest.findUnique({ where: { requestId: input.requestId } })
      if (!saved) return null
      if (saved.fingerprint !== fingerprint || !saved.creditNoteId) return { refusal: new RequestIdClaimedError().message }
      return await client.supplierCreditNote.count({ where: { id: saved.creditNoteId } }) === 0
        ? { refusal: DISCARDED_NOTE_REPEAT }
        : { replayed: saved.creditNoteId }
    }
    const before = await savedRequest(db)
    if (before) return 'replayed' in before ? { success: true, id: before.replayed } : { success: false, error: before.refusal }

    // With several bills the person says which one the credit is for: it is never assumed to be the last one entered.
    const WHICH_BILL = 'This order has more than one bill. Choose which bill this credit note is for.'
    if (!input.purchaseInvoiceId && po.invoices.length > 1) return { success: false, error: WHICH_BILL }

    const selectedInvoice = input.purchaseInvoiceId
      ? po.invoices.find((inv) => inv.id === input.purchaseInvoiceId) ?? null
      : po.invoices[0] ?? null

    // o3d-ngmt.21: no supplier credit note against a bill whose delete is pending.
    if (selectedInvoice) {
      const deletePendingForRecord = await pendingDeletionError(selectedInvoice.id)
      if (deletePendingForRecord) return { success: false, error: deletePendingForRecord }
    }

    // Remaining creditable = the bill's ceiling minus every credit note already recorded against it, so a PO can't be over-credited. Read here
    // for an early answer, and again under the purchase order's lock below, which is the binding one (two people may record at once).
    const recordingRefusal = async (client: Pick<Prisma.TransactionClient, 'supplierCreditNote'>, bill: typeof selectedInvoice) => {
      let remainingCreditableForeign: number | null = null
      if (bill && selectedInvoice) {
        const existing = await client.supplierCreditNote.aggregate({
          where: { purchaseInvoiceId: selectedInvoice.id },
          _sum: { amountForeign: true },
        })
        remainingCreditableForeign = supplierCreditCeilingForeign(bill, po.currency) - Number(existing._sum.amountForeign ?? 0)
      }
      return validateRecordSupplierCreditNote({
        amountForeign: input.amountForeign,
        hasInvoice: po.invoices.length > 0,
        selectedInvoiceBelongsToPo: input.purchaseInvoiceId ? Boolean(selectedInvoice) : null,
        remainingCreditableForeign,
      })
    }
    // With closed units ticked, IMS's draft for them still counts here and is about to go: only the check under the locks is asked.
    const validationError = pieceIds.length > 0 ? null : await recordingRefusal(db, selectedInvoice)
    if (validationError) return { success: false, error: validationError }
    if (pieceIds.length > 0 && !selectedInvoice) return { success: false, error: 'Choose the bill the closed units are on.' }

    // o3d-q0x56.8: the credit note reverses the bill it is recorded against, so it takes THAT bill's booked rate
    // (the PO's when no bill is selected). A foreign document with no usable stored rate REFUSES here, before the
    // credit note row exists; it never becomes 1 and no table rate is looked up in its place.
    let fxRateToBase: number
    // Per-event FX (step 3b, owner ruling 4): a credit reverses its bill at the BILL's rate (the exact rate of a bill valued under the switch), and a
    // credit with no bill takes the fx_rates rate on its own date (refused if missing), never the PO's planning rate. Null = as before.
    let creditFxColumns: { fxRateSource?: string; fxEventRateToBase?: Prisma.Decimal } = {}
    try {
      const managedBill = selectedInvoice && billIsFxManaged(selectedInvoice) ? billCreditRate(selectedInvoice) : null
      const noBillRate = selectedInvoice ? null : await resolveNoBillCreditFxRate(db, { poId: po.id, creditDate: businessDateYmd(new Date()) })
      if (managedBill) creditFxColumns = managedBill.columns
      else if (noBillRate) creditFxColumns = noBillRate.columns
      fxRateToBase = managedBill ? managedBill.rateToBase.toNumber() : noBillRate ? noBillRate.rateToBase.toNumber() : (await resolveStoredFxRateToBase({
        currency: po.currency,
        baseCurrency: getBaseCurrencyCode,
        // A selected bill is converted at ITS OWN booked rate and nothing else: if that is unusable the credit note is
        // refused, never silently taken at the purchase order's rate (the bill's booked rate is then unknown). The PO's
        // rate is used only when no bill is selected.
        storedRate: selectedInvoice ? selectedInvoice.fxRateToBase : po.fxRateToBase,
        document: selectedInvoice ? `Bill for purchase order ${po.reference}` : `Purchase order ${po.reference}`,
      })).toNumber()
    } catch (error) {
      if (isMissingStoredFxRateError(error)) return { success: false, error: `Credit note not recorded: ${error.message}` }
      if (isPurchaseFxRefusalError(error)) return { success: false, error: `Credit note not recorded: ${error.message}` }
      throw error
    }
    // fxRateToBase is foreign units per ONE base unit: DIVIDE, as every purchase-order conversion does.
    const amountBase = supplierCreditNoteAmountBase(roundQuantity(input.amountForeign, 4).toString(), fxRateToBase).toNumber()

    // o3d-ngmt.21: the binding pending-delete check, under the purchase order's lock (the bill delete's request takes it before it records the
    // delete), so a request committed first is seen and a later one waits for this credit note and then refuses on it. A refusal after anything
    // was written is thrown (PoShortClosingRefusal), so nothing of it stays.
    const creditNote = await inFreshTransaction(async (tx) => {
      if (input.requestId) await claimRequestId(tx, input.requestId, 'short_credit')
      const saved = await savedRequest(tx)
      if (saved) return saved
      // The same locks as closing and undoing: a piece cannot change while it is being linked.
      if (pieceIds.length > 0) await lockOrderAndLinkedFreight(tx, po.id)
      else await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.id} FOR UPDATE`
      let pieces: Awaited<ReturnType<typeof readLinkablePieces>> = []
      if (selectedInvoice) {
        await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${selectedInvoice.id} FOR UPDATE`
        await assertNoPendingDeletion(selectedInvoice.id, tx)
        const lockedBill = await tx.purchaseInvoice.findUnique({ where: { id: selectedInvoice.id }, select: CREDIT_CAP_BILL_SELECT })
        if (!lockedBill) return { refusal: 'The bill this credit note is against no longer exists. Reload the page.' }
        if (pieceIds.length > 0) {
          pieces = await readLinkablePieces(tx, { poId: po.id, billId: selectedInvoice.id, pieceIds })
          const mismatch = shortCreditMismatch(toDecimal(input.amountForeign), pieces)
          if (mismatch) return { refusal: mismatch }
          assertOneCreditTreatment(pieces)
          await deleteReplacedDrafts(tx, pieces)
        }
        const refusal = await recordingRefusal(tx, { ...selectedInvoice, ...lockedBill })
        if (refusal) throw new PoShortClosingRefusal(refusal)
      }
      if (!input.purchaseInvoiceId && await tx.purchaseInvoice.count({ where: { poId: po.id } }) > 1) return { refusal: WHICH_BILL }
      // A credit recorded with nothing ticked carries no link to closed units, so the refund they wait for could be counted twice.
      const question = input.notForClosedUnits || pieceIds.length > 0
        ? null
        : await closedUnitsCreditQuestion(tx, { poId: po.id, amountForeign: input.amountForeign, currency: po.currency })
      if (question) return { refusal: question, needsConfirmation: true }
      const created = await tx.supplierCreditNote.create({
        data: {
          poId: po.id,
          purchaseInvoiceId: selectedInvoice?.id ?? null,
          supplierId: po.supplierId,
          reference: input.creditNoteNumber || po.reference,
          creditNoteNumber: input.creditNoteNumber || null,
          amountForeign: roundQuantity(input.amountForeign, 4).toNumber(),
          amountBase,
          currency: po.currency,
          fxRateToBase,
          ...creditFxColumns,
          reason: input.reason || null,
          notes: input.notes || null,
          status: 'DRAFT',
          createdBy: session.user.id,
        },
        select: { id: true },
      })
      if (pieces.length > 0) await pointPiecesAtNote(tx, created.id, pieces)
      if (input.requestId) {
        await tx.poShortCreditRequest.create({
          data: { requestId: input.requestId, kind: 'short_credit', fingerprint, creditNoteId: created.id, createdById: session.user.id },
        })
      }
      return created
    })
    if ('replayed' in creditNote) return { success: true, id: creditNote.replayed }
    if ('refusal' in creditNote) return { success: false, error: creditNote.refusal, ...('needsConfirmation' in creditNote ? { needsConfirmation: true } : {}) }

    revalidatePath(`/purchase-orders/${po.id}`)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      action: 'supplier_credit_note_recorded',
      tag: 'purchase',
      level: 'INFO',
      description: `Recorded supplier credit note of ${po.currency} ${input.amountForeign.toFixed(2)} against ${po.reference}`,
      metadata: { creditNoteId: creditNote.id, amountForeign: input.amountForeign, currency: po.currency, reason: input.reason ?? null, ...(pieceIds.length > 0 ? { closedUnitPieceIds: pieceIds } : {}) },
    })
    return { success: true, id: creditNote.id }
  } catch (e) {
    if (e instanceof PendingDocumentDeletionError || e instanceof PoShortClosingRefusal || e instanceof RequestIdClaimedError) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

// audit-g5u2.3: post a DRAFT supplier credit note — mark POSTED and (Xero only)
// queue the ACCPAYCREDIT push so the GL is credited.
export async function postSupplierCreditNote(
  id: string,
  options: {
    /** The answer to the question below: the figure the person saw as still over-billed. The post goes ahead only while it is that figure. */
    confirmedStillOverBilled?: number
  } = {},
): Promise<{ success: boolean; error?: string; needsConfirmation?: boolean; stillOverBilled?: number }> {
  try {
    await requirePermission('purchasing.invoice')
    const cn = await db.supplierCreditNote.findUnique({
      where: { id },
      select: {
        id: true, poId: true, supplierId: true, currency: true, fxRateToBase: true, fxRateSource: true, fxEventRateToBase: true, purchaseInvoiceId: true,
        amountForeign: true, creditNoteNumber: true, reference: true, reason: true, status: true, isReturnGenerated: true, returnedUnits: true,
        // The closed missing units this note was drafted for, if any.
        shortClosingBills: SHORT_CREDIT_PIECES,
        // audit-oy5p: the offset bill's tax + supplier tax type, to mirror the bill's tax treatment.
        // audit-v08m: + the bill's external (Xero) id, to allocate the credit to it.
        // o3d-j625 r3 (Codex HIGH 2): `accountingInvoiceId` goes into the payload as
        // `allocateToInvoiceId` — the BILL the credit is allocated against in the ledger — so whose
        // bill it is has to come with it.
        // The selected bill's booked lines: the credit mirrors THEIR tax treatment, not the supplier's current default.
        purchaseInvoice: {
          select: {
            subtotalForeign: true, taxForeign: true, totalForeign: true, accountingInvoiceId: true, accountingInvoiceConnector: true, fxRateToBase: true, fxRateSource: true, fxEventRateToBase: true,
            lines: { select: { poLineId: true, costLineId: true, qtyBilled: true, totalForeign: true, stockUnitForeign: true, taxType: true, taxRateValue: true, taxRateId: true, taxReverseCharge: true, taxBookedAt: true } },
          },
        },
        po: {
          select: {
            reference: true, type: true, taxRatePercent: true, taxRateName: true,
            supplier: { select: { name: true, taxRate: { select: { id: true, name: true, rate: true, accountingTaxType: true, reverseCharge: true, active: true, usedFor: true, isCompound: true } } } },
            // Per-line tax rates drive the bill's per-line tax choice. A null line
            // rate means the line follows the order/supplier default rate.
            lines: {
              select: {
                id: true,
                // What the order line recorded when it was priced: checks a reconstruction of a bill line booked before the snapshot existed.
                taxForeign: true,
                totalForeign: true,
                taxRate: {
                  select: {
                    id: true, accountingTaxType: true, reverseCharge: true, rate: true, isCompound: true,
                    components: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { rate: true, compoundOnPrevious: true } },
                  },
                },
              },
            },
            freightCostLines: { select: { id: true, vatable: true } },
          },
        },
      },
    })
    if (!cn) return { success: false, error: 'Credit note not found' }
    if (cn.status !== 'DRAFT') return { success: false, error: 'Credit note is already posted' }
    // o3d-ngmt.21: no supplier credit note against a bill whose delete is pending.
    if (cn.purchaseInvoiceId) {
      const deletePendingForCredit = await pendingDeletionError(cn.purchaseInvoiceId)
      if (deletePendingForCredit) return { success: false, error: deletePendingForCredit }
    }

    // Resolve connector/settings BEFORE the transaction (Codex review: a lookup
    // failure must not occur after the row is already POSTED).
    //
    // o3d-j625 r2: ONE resolution, not two. This used to call `getActiveAccountingConnectorInfo()`
    // beside `getAccountingSettings()`, which resolves the active connector for itself — so the
    // Xero-only gate below and the account codes in the payload were two independent answers to the
    // same question, and the enqueue made it three. `settings.connector` is the connector the chart
    // came from, and it is now what the gate reads and what routes the row.
    const settings = await getAccountingSettings()

    // THE SELECTED BILL'S BOOKED TAX TREATMENT, line by line: the code, rate, rate id and reverse-charge flag each of its lines was booked with (stored on the line
    // when the bill was created or edited), never re-derived from the order's CURRENT rate and never the supplier's default. A line booked before the snapshot existed
    // is reconstructed from the order's current rates, accepted only when that reproduces the VAT the bill recorded (else the credit is refused, below).
    const supplierRate = cn.po.supplier.taxRate
    const billLinesBooked = cn.purchaseInvoice?.lines ?? []
    const anyLegacyLine = billLinesBooked.some((l) => !l.taxBookedAt)
    const orderRate = anyLegacyLine ? await orderRateTaxCodeFor(cn.po, supplierRate) : { code: null, inactiveName: null }
    const billTreatments = billLineTaxTreatments({
      billLines: billLinesBooked,
      poLineById: new Map(cn.po.lines.map((l) => [l.id, { id: l.id, qty: 0, product: { sku: '' }, taxRate: l.taxRate, taxForeign: l.taxForeign, totalForeign: l.totalForeign }])),
      costLineById: new Map(cn.po.freightCostLines.map((c) => [c.id, c])),
      poType: cn.po.type,
      poTaxRatePercent: cn.po.taxRatePercent != null ? cn.po.taxRatePercent.toString() : null,
      orderRateTaxType: orderRate.code?.taxType,
      orderRateTaxRateId: orderRate.code?.taxRateId,
      reverseChargeTaxType: settings.reverseChargePurchaseTaxType || null,
    })
    const legacyTreatmentsAmbiguous = anyLegacyLine
      && !legacyTreatmentsReproduceBillTax({ treatments: billTreatments, billTaxForeign: cn.purchaseInvoice?.taxForeign ?? 0, currency: cn.currency })
    // A credit for closed missing units, or for returned units, on a bill with more than one tax treatment reverses THE UNITS' OWN bill lines, so only those decide
    // its tax treatment and its net (where their VAT is stored; otherwise as for any credit). `creditLineIndexes` are the bill lines it is taken from: every line for any other credit.
    // A return credit qualifies only when it records its units and its amount is what they come to at their own lines' VAT.
    const forClosedUnits = isShortClosingCredit(cn)
    const returnPieces = cn.isReturnGenerated && !forClosedUnits ? returnCreditPieces(billLinesBooked, parseReturnedUnits(cn.returnedUnits)) : null
    const returnAtOwnVat = returnPieces !== null && cn.purchaseInvoice !== null && returnCreditAtOwnVat(cn.purchaseInvoice, returnPieces, cn.amountForeign, cn.currency)
    const unitPieces = forClosedUnits
      ? cn.shortClosingBills.map((piece) => ({ poLineId: piece.closing.poLineId, netForeign: piece.netForeign }))
      : returnPieces ?? []
    const unitLineIndexes = billTreatments.map((_, i) => i)
      .filter((i) => unitPieces.some((piece) => piece.poLineId === billLinesBooked[i]?.poLineId))
    const storesVat = (line: (typeof billLinesBooked)[number]) => line.taxReverseCharge === true || line.taxRateValue != null
    const treatmentsDiffer = new Set(billTreatments.map((t) => `${t.reverseCharge}|${t.rate}|${t.taxType?.trim().toUpperCase()}`)).size > 1
    // A line that does not store its VAT leaves the drafted amount at the bill's average, so it cannot be sent on the units' own code. Reverse-charge
    // closed units owe no VAT of their own, so nothing about another line changes theirs.
    const billStoresVat = billLinesBooked.every(storesVat)
    const unitsOwnLines = (forClosedUnits || returnAtOwnVat) && treatmentsDiffer && unitLineIndexes.length > 0
      && unitLineIndexes.every((i) => storesVat(billLinesBooked[i]!))
      && (billStoresVat || (forClosedUnits && unitLineIndexes.every((i) => billLinesBooked[i]!.taxReverseCharge === true)))
    const creditLineIndexes = unitsOwnLines ? unitLineIndexes : billTreatments.map((_, i) => i)
    const creditTreatments = creditLineIndexes.map((i) => billTreatments[i]!)
    const creditNoteTreatment = resolveSupplierCreditNoteTaxType({
      // Of the units' own lines, their rates say whether there was tax; the bill's total is of other lines too.
      billHadTax: !unitsOwnLines && Number(cn.purchaseInvoice?.taxForeign ?? 0) > 0,
      billLines: creditTreatments,
    })
    const isReverseCharge = creditNoteTreatment.reverseCharge === true
    const creditNoteTaxType = creditNoteTreatment.taxType
    // Xero-only: the ACCPAYCREDIT poster exists for Xero. For other connectors the
    // credit note still records as POSTED in IMS (consistent with sync being off).
    //
    // o3d-j625 r4 (Codex HIGH 2) — THE POSTING VERDICT IS ASKED OF `settings.connector`, AND A RETIRED
    // CHART REFUSES INSTEAD OF FALLING THROUGH TO "POST LOCALLY".
    //
    // This read `isAccountingSyncTypeEnabled('PURCHASE_CREDIT_NOTE')`, which resolves the ACTIVE connector
    // again after `settings` had fixed one. A switch between the two made it `false`, `shouldQueueXero`
    // became `false`, the enqueue — and its chart/document guard — was never called, and the transaction
    // below still claimed DRAFT→POSTED: a posted supplier credit with no ledger entry, which is the state
    // the comment on that transaction says cannot happen. "Posting is switched off" is the escape valve
    // that legitimately posts locally; "the connector this credit was built for is no longer active" is
    // not, and it now stops before anything is claimed.
    const creditNotePosting = await accountingPostingVerdictForChart(settings.connector, 'PURCHASE_CREDIT_NOTE')
    if (creditNotePosting.verdict === 'chart-retired') {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: cn.poId,
        action: 'supplier_credit_note_not_posted',
        tag: 'accounting',
        level: 'ERROR',
        description:
          withLedgerCheck(`Supplier credit note ${cn.creditNoteNumber ?? cn.id} for ${cn.po.reference} was NOT posted: it was `
          + `prepared against ${creditNotePosting.chartConnector}'s chart of accounts and the active accounting `
          + `connector is now ${creditNotePosting.activeConnector ?? 'none'}. The credit note is still a draft.`),
        metadata: {
          creditNoteId: cn.id,
          reference: cn.po.reference,
          declineReason: 'chart-retired',
          chartConnector: creditNotePosting.chartConnector,
          activeConnector: creditNotePosting.activeConnector,
        },
      }).catch(() => { /* nothing was changed; logging must not turn the refusal into a throw */ })
      return {
        success: false,
        error:
          withLedgerCheck('The credit note was NOT posted: the accounting connector changed while it was being prepared, so its '
          + 'account codes no longer describe the ledger it would be sent to. It is still a draft — post it again '
          + 'once the accounting connector selection has settled.'),
      }
    }
    const shouldQueueXero =
      settings.connector === 'xero' && settings.syncEnabled && creditNotePosting.verdict === 'post'
    // o3d-j625 r5 (review M-8) — AND THE ONE CASE THAT POSTS LOCALLY WITH NOTHING RECORDED IS RECORDED.
    //
    // When the chart's connector is not Xero (none active, or one this build has no ACCPAYCREDIT poster
    // for) the verdict can still be `post` while `shouldQueueXero` is false — the credit note commits
    // DRAFT→POSTED and NOTHING is queued and nothing said. That is pre-existing and the new verdict
    // function did not close it. It is not an outstanding DEBT — there is no poster for that connector,
    // so no posting is ever coming — so it is not an inbox row; it is a WARNING that says plainly what
    // the ledger will not receive.
    // One credit amount cannot mirror a bill that mixes VAT treatments: refused BEFORE anything is claimed (the credit stays a draft). Per-line credits are a follow-up.
    // A bill with a reverse-charge line is credited by its own lines against its NET PAYABLE (below), so mixing reverse-charge with standard lines is supported there; any other mix is still refused.
    const billHasReverseCharge = creditTreatments.some((t) => t.reverseCharge)
    // Checked here as well as through `mixed`: two lines on one code at different rates, or a reverse-charge plan, would otherwise send it.
    if (shouldQueueXero && treatmentsDiffer && !billStoresVat && !unitsOwnLines) {
      if (cn.isReturnGenerated && !forClosedUnits) return { success: false, error: SUPPLIER_RETURN_CREDIT_MIXED_VAT_MESSAGE('vat_not_recorded') }
      if (forClosedUnits && !billHasReverseCharge) return { success: false, error: SUPPLIER_CREDIT_NOTE_MIXED_VAT_MESSAGE }
    }
    // A return's draft cannot be discarded or split, so it says why it cannot be sent instead.
    if (shouldQueueXero && creditNoteTreatment.mixed && !billHasReverseCharge && cn.isReturnGenerated && !forClosedUnits) {
      const why = unitsOwnLines ? 'units_mixed' : returnPieces === null ? 'no_units' : !returnAtOwnVat ? 'not_own_vat' : 'vat_not_recorded'
      return { success: false, error: SUPPLIER_RETURN_CREDIT_MIXED_VAT_MESSAGE(why) }
    }
    if (shouldQueueXero && creditNoteTreatment.mixed && !billHasReverseCharge) return { success: false, error: SUPPLIER_CREDIT_NOTE_MIXED_VAT_MESSAGE }
    // A credit that would be sent to the ledger is not priced on an inactive rate, and not on a treatment that cannot be told: refused before anything is claimed.
    if (shouldQueueXero) {
      if (legacyTreatmentsAmbiguous) return { success: false, error: LEGACY_BILL_TAX_AMBIGUOUS_MESSAGE }
      const inactiveRate = await inactiveRatesRefusal(billTreatments.map((t) => t.taxRateId))
      if (inactiveRate) return { success: false, error: inactiveRate }
      // The code the credit would post on is the bill's BOOKED code: it must still charge, in the ledger, the rate the line was booked at (the same agreement check as a bill's).
      const disagreement = await billTaxCodeRefusal(billTreatments.map((t, i) => ({ description: `bill line ${i + 1}`, taxType: t.taxType, rate: t.rate, checkable: !t.reverseCharge })), 'credit note')
      if (disagreement) return { success: false, error: disagreement }
    }
    // REVERSE-CHARGE BILL: the credit is an amount against the bill's NET PAYABLE (what is owed to the supplier, without the VAT the bill accounts for itself), capped there together with
    // the credits already posted against the bill. That ONE amount is split across the bill's lines and is the Xero credit lines (exclusive net, each line's booked code, so Xero self-accounts the
    // VAT the way the bill did), the allocation to the bill and the transit movement. Local-only credits are not Xero figures and are left alone.
    let reverseChargePlan: Exclude<ReturnType<typeof planReverseChargeSupplierCredit>, string> | null = null
    if (shouldQueueXero && billHasReverseCharge) {
      const payableForeign = billNetPayable(billTreatments, cn.currency)
      const others = cn.purchaseInvoiceId ? await postedSupplierCreditForeign(db, cn.purchaseInvoiceId, cn.id) : 0
      const availableForeign = Math.max(0, payableForeign - others)
      const creditForeign = Number(cn.amountForeign)
      if (creditForeign > availableForeign + 0.0001) return { success: false, error: SUPPLIER_CREDIT_NOTE_REVERSE_CHARGE_EXCEEDS_MESSAGE(payableForeign.toFixed(2), availableForeign.toFixed(2), cn.isReturnGenerated, isDraftedByClosing(cn)) }
      // Of closed or returned units, what is credited of each of their lines, so reverse-charge and other units each keep their own value.
      const unitNets = unitsOwnLines ? shortCreditLineNets(billLinesBooked, unitPieces) : null
      const planLines = unitNets
        ? creditedPortionLines({ lines: creditTreatments, nets: creditLineIndexes.map((i) => unitNets[i]!.toNumber()), amount: creditForeign, currency: cn.currency })
        : creditTreatments
      const planned = planReverseChargeSupplierCredit({ amount: creditForeign, lines: planLines, currency: cn.currency })
      if (planned === 'exceeds') return { success: false, error: SUPPLIER_CREDIT_NOTE_REVERSE_CHARGE_EXCEEDS_MESSAGE(payableForeign.toFixed(2), availableForeign.toFixed(2), cn.isReturnGenerated, isDraftedByClosing(cn)) }
      if (planned === 'inexact') return { success: false, error: SUPPLIER_CREDIT_NOTE_REVERSE_CHARGE_INEXACT_MESSAGE }
      // The plan names the lines it was given: back to the bill's own.
      reverseChargePlan = { ...planned, lines: planned.lines.map((line) => ({ ...line, billLineIndex: creditLineIndexes[line.billLineIndex]! })) }
    }
    // The credit's payload is built BEFORE the claim so an undecided tax type is refused while the credit is still a DRAFT: claiming first would leave it POSTED, refused by the poster with
    // no Xero credit and no way back (posting requires DRAFT). A legacy bill line can reconstruct the right VAT and still have no mapped tax type.
    // Single date for both the journal and its subledger row (they must share the GL date dimension the reconciliation windows on).
    // ONE clock read: the date sent and `postedAt` cannot straddle London midnight.
    const creditNotePostedAt = new Date()
    const creditNoteDate = supplierCreditNoteDocumentDay(creditNotePostedAt)
    // Per-event FX (step 3b, owner ruling 4). THE RATE: a credit reverses its bill at the bill's rate (the exact one recorded on the credit for a bill
    // valued under the switch); a credit with NO bill (none was selected, or its bill has since been deleted) is valued at the fx_rates rate on its own
    // date, the date it is posted with, refused if missing. Otherwise the stored rate, exactly as before.
    let creditRate = new Prisma.Decimal(cn.fxEventRateToBase ?? cn.fxRateToBase)
    let creditRateColumns: { fxRateToBase?: Prisma.Decimal; fxRateSource?: string; fxEventRateToBase?: Prisma.Decimal; amountBase?: Prisma.Decimal } = {}
    if (!cn.purchaseInvoiceId) {
      try {
        const noBill = await resolveNoBillCreditFxRate(db, { poId: cn.poId, creditDate: creditNoteDate })
        if (noBill) {
          creditRate = noBill.rateToBase
          creditRateColumns = { fxRateToBase: noBill.storedRateToBase, ...noBill.columns, amountBase: supplierCreditNoteAmountBase(cn.amountForeign, noBill.rateToBase) }
        }
      } catch (error) {
        if (isPurchaseFxRefusalError(error)) return { success: false, error: error.message.replace('The credit note was not saved', 'The credit note was NOT posted (it is still a draft)') }
        throw error
      }
    }
    // THE PRICE-VARIANCE PART. A bill valued under the switch put each goods line's stock part on transit and the rest on the PPV account; its RETURN
    // credit (the supplier taking back billed goods) is split the same way, so transit and the PPV account each get back what the bill put there; a
    // credit against a reverse-charge bill is split inside its per-line plan. A manual credit (an allowance, a freight credit) is coded to transit as before.
    const creditBill = cn.purchaseInvoice
    // The credit's NET in base currency: ONE computation, the figure the transit row carries as well as the GR/IR row (worked out before the
    // transaction because the price-variance split below is derived from the GR/IR allocation of exactly this figure).
    const creditGrossBase = supplierCreditNoteAmountBase(cn.amountForeign, creditRate)
    // On the units' own lines the net is at their own charged rate, never the bill's average.
    const ownRateNetBase = unitsOwnLines && cn.purchaseInvoice
      ? unitsNetBase(cn.purchaseInvoice, unitPieces, creditGrossBase, cn.currency)
      : null
    // With no plan (nothing is sent) a bill that is reverse charge throughout still has no VAT in what was credited: the bill's VAT total is the
    // self-accounted one, so its average would take VAT out of an amount that carries none.
    const allReverseCharge = billTreatments.length > 0 && billTreatments.every((t) => t.reverseCharge)
    const creditNetBase = reverseChargePlan ? supplierCreditNoteAmountBase(reverseChargePlan.netTotal, creditRate).toNumber() : ownRateNetBase ? ownRateNetBase.toNumber() : allReverseCharge ? creditGrossBase.toNumber() : resolveSupplierCreditNoteTransitBase({
      grossBase: creditGrossBase.toNumber(),
      billSubtotalForeign: Number(cn.purchaseInvoice?.subtotalForeign ?? 0),
      billTaxForeign: Number(cn.purchaseInvoice?.taxForeign ?? 0),
    })
    // #1157 HIGH-1 / MED-1: the price-variance part is worked out PER CREDITED LINE (the quantity the GR/IR allocation clears on it x the bill's price
    // difference on it), never from the bill's overall proportion. A one-line credit becomes a stock line and a PPV line with exact amounts and tax; a
    // reverse-charge plan has the price-variance part of each credited line split off its own plan line. Re-checked under the locks (below).
    // A credit for closed missing units is split the same way, over exactly the units its closing names.
    const creditSplitApplies = (cn.isReturnGenerated || forClosedUnits) && Boolean(creditBill && billIsFxManaged(creditBill))
    // o3d-ygc2x: the credit clears only the lines of the return that raised it (its reference), on its own bill, at most what that return took back.
    const creditScope = creditSplitApplies && creditBill && !forClosedUnits
      ? await returnCreditScope(db, { poId: cn.poId, creditReference: cn.reference, billLineIds: creditBill.lines.flatMap((l) => (l.poLineId ? [l.poLineId] : [])) })
      : undefined
    // The units the credit was drafted for, written once with the draft: GR/IR clears exactly those, however much has arrived since.
    const creditUnits = (cn.isReturnGenerated ? parseReturnedUnits(cn.returnedUnits) : null) ?? undefined
    const creditAllocation = !creditSplitApplies
      ? new Map<string, Prisma.Decimal>()
      : forClosedUnits ? shortCreditAllocation(cn.shortClosingBills) : await returnCreditAllocation(db, cn.poId, creditNetBase, creditScope, creditUnits)
    const creditPpvByLine = creditSplitApplies && creditBill ? returnCreditPpvByLine({ allocation: creditAllocation, billLines: creditBill.lines, currency: cn.currency }) : new Map<string, Prisma.Decimal>()
    const creditPpvNetForeign = [...creditPpvByLine.values()].reduce((sum, v) => sum.add(v), new Prisma.Decimal(0))
    const splitCreditPpv = shouldQueueXero && !creditPpvNetForeign.isZero()
    const creditPpvAccount = splitCreditPpv ? await purchasePriceVarianceAccount(db) : ''
    if (splitCreditPpv && !creditPpvAccount) {
      return { success: false, error: withLedgerCheck('The credit note was NOT posted (it is still a draft): it reverses a bill whose price difference went to the purchase price variance account, and that account (xero_purchase_price_variance_account) is not mapped. Map it under Sync > Accounting settings, then post again.') }
    }
    let creditPpvSplit: Parameters<typeof buildSupplierCreditNoteSyncPayload>[0]['ppvSplit'] | undefined
    // What the PPV lines actually carry (a reverse-charge plan may leave a residue on transit, o3d-tqs3o).
    let creditPpvPlacedForeign = creditPpvNetForeign
    // o3d-tqs3o: a residue no plan line could take; its WARNING is written inside the post's transaction (only a post that commits reports it).
    let creditPpvResidueForeign = new Prisma.Decimal(0)
    if (splitCreditPpv && creditBill) {
      if (reverseChargePlan) {
        // o3d-tqs3o: the plan spreads the credit over the bill's lines pro rata, so the returned line's plan line can carry less than its price variance.
        // Each credited line's PPV goes on its own plan line FIRST, at most that line's net (never a negative stock part or VAT), and what does not fit
        // on the plan lines of the bill's other goods lines, each again at most its net; a residue no line can take (the credit is smaller than its
        // price variance) stays on transit and is reported. So the post is never refused for this.
        const placed = reverseChargePlan.lines.map(() => new Prisma.Decimal(0))
        let residue = new Prisma.Decimal(0)
        const place = (at: number, amount: Prisma.Decimal): Prisma.Decimal => {
          const net = toDecimal(reverseChargePlan.lines[at]!.net)
          if (amount.lte(0)) { placed[at] = placed[at]!.add(amount); return new Prisma.Decimal(0) }
          const room = Prisma.Decimal.max(0, net.sub(placed[at]!))
          const take = Prisma.Decimal.min(room, amount)
          placed[at] = placed[at]!.add(take)
          return amount.sub(take)
        }
        const goodsPlanLines = reverseChargePlan.lines.map((l, at) => ({ at, poLineId: creditBill.lines[l.billLineIndex]?.poLineId ?? null })).filter((l) => l.poLineId)
        for (const [poLineId, ppv] of creditPpvByLine) {
          let left = ppv
          for (const own of goodsPlanLines.filter((l) => l.poLineId === poLineId)) left = place(own.at, left)
          for (const other of goodsPlanLines.filter((l) => l.poLineId !== poLineId)) { if (left.isZero()) break; left = place(other.at, left) }
          residue = residue.add(left)
        }
        const plan: Array<{ ppvNet: number; stockVat: number; ppvVat: number } | null> = reverseChargePlan.lines.map((line, at) => {
          const ppvNet = placed[at]!
          if (ppvNet.isZero()) return null
          const rate = toDecimal(billTreatments[line.billLineIndex]?.rate ?? 0)
          const ppvVat = line.reverseCharge ? new Prisma.Decimal(0) : roundMoney(ppvNet.mul(rate), cn.currency)
          return { ppvNet: ppvNet.toNumber(), ppvVat: ppvVat.toNumber(), stockVat: toDecimal(line.vat).sub(ppvVat).toNumber() }
        })
        creditPpvPlacedForeign = placed.reduce((sum, v) => sum.add(v), new Prisma.Decimal(0))
        creditPpvResidueForeign = residue
        creditPpvSplit = { account: creditPpvAccount, plan }
      } else {
        const goodsRate = creditLineIndexes.map((i) => (creditBill.lines[i]?.poLineId ? billTreatments[i] : undefined)).find(Boolean)?.rate ?? 0
        const single = planCreditPpvSplit({ grossForeign: cn.amountForeign, taxRate: goodsRate, ppvNetForeign: creditPpvNetForeign, currency: cn.currency })
        creditPpvSplit = { account: creditPpvAccount, single: { stockNet: single.stockNet.toNumber(), stockTax: single.stockTax.toNumber(), ppvNet: single.ppvNet.toNumber(), ppvTax: single.ppvTax.toNumber() } }
      }
    }
    // o3d-j8fer: everything the payload and the split were built from (the credit's own amount and rate, the bill's totals, rate, ledger document and every
    // line's amounts and tax treatment, and, for a split credit, the other credits on the bill), compared again under the locks for every credit with a
    // bill; any change refuses the post (it stays a draft). The "before" side is the SAME read (`cn`) the payload is built from, never a later one.
    const creditInputsFingerprint = (credit: { status: string; amountForeign: unknown; fxRateToBase: unknown; fxEventRateToBase: unknown } | null, bill: {
      subtotalForeign: unknown; taxForeign: unknown; fxRateToBase: unknown; fxRateSource: string | null; fxEventRateToBase: unknown
      accountingInvoiceId: string | null; accountingInvoiceConnector: string | null
      lines: ReadonlyArray<{ poLineId: string | null; costLineId: string | null; qtyBilled: unknown; totalForeign: unknown; stockUnitForeign: unknown; taxType: string | null; taxRateValue: unknown; taxRateId: string | null; taxReverseCharge: boolean | null }>
    } | null, othersForeign: unknown): string => JSON.stringify({
      credit: credit ? [credit.status, String(credit.amountForeign), String(credit.fxRateToBase), String(credit.fxEventRateToBase)] : null,
      bill: bill ? [String(bill.subtotalForeign), String(bill.taxForeign), String(bill.fxRateToBase), bill.fxRateSource, String(bill.fxEventRateToBase),
        bill.accountingInvoiceId, bill.accountingInvoiceConnector,
        bill.lines.map((l) => [l.poLineId, l.costLineId, String(l.qtyBilled), String(l.totalForeign), String(l.stockUnitForeign), l.taxType, String(l.taxRateValue), l.taxRateId, l.taxReverseCharge]).map((l) => JSON.stringify(l)).sort()] : null,
      others: String(othersForeign ?? 0),
    })
    // An input only of the split (another person's new draft must not refuse any other credit; the cap under the locks covers posted ones).
    const otherCreditsForeign = async (client: Pick<Prisma.TransactionClient, 'supplierCreditNote'>) => (creditSplitApplies && cn.purchaseInvoiceId
      ? (await client.supplierCreditNote.aggregate({ where: { purchaseInvoiceId: cn.purchaseInvoiceId, id: { not: cn.id } }, _sum: { amountForeign: true } }))._sum.amountForeign
      : null)
    const creditFingerprintBefore = cn.purchaseInvoiceId ? creditInputsFingerprint(cn, cn.purchaseInvoice, await otherCreditsForeign(db)) : null
    // The price-variance part in base (what the PPV line takes off transit).
    const creditPpvBase = splitCreditPpv && !creditPpvPlacedForeign.isZero() ? roundQuantity(creditPpvPlacedForeign.div(creditRate), 4) : null
    const creditNotePayload = shouldQueueXero ? buildSupplierCreditNoteSyncPayload({
      creditNoteId: cn.id,
      creditNoteNumber: cn.creditNoteNumber,
      reference: cn.reference,
      reason: cn.reason,
      supplierName: cn.po.supplier.name,
      supplierId: cn.supplierId,
      currency: cn.currency,
      fxRateToBase: creditRate.toNumber(),
      amountForeign: Number(cn.amountForeign),
      transitAccount: settings.transitAccount,
      ...(creditPpvSplit ? { ppvSplit: creditPpvSplit } : {}),
      taxType: creditNoteTaxType,
      // The rate that code was read from and how (lib/accounting/reverse-charge.ts): bound only when the type IS that rate's derivation (a purchase goods line, else its own code); a NONE or mixed-bill type that is neither stays unbound.
      // The rate the code was read from (the bill line's booked rate id): bound on the goods-line basis for a reverse-charge credit, plain otherwise.
      taxRateId: creditNoteTreatment.taxRateId,
      taxRateBasis: creditNoteTreatment.taxRateId ? (isReverseCharge ? 'purchase_line' : 'plain') : undefined,
      // Reverse-charge credits carry a NET amount → post EXCLUSIVE so Xero
      // adds the notional VAT (mirroring the net/exclusive RC bill); all
      // others carry a GROSS amount → INCLUSIVE.
      lineAmountsIncludeTax: !isReverseCharge,
      date: creditNoteDate,
      // audit-v08m: allocate the credit to the bill once both have posted to
      // Xero. Skipped when the bill has no external id yet (allocation needs it).
      allocateToInvoiceId: cn.purchaseInvoice?.accountingInvoiceId ?? null,
      // The allocation is what Xero will hold the credit as, so it can never exceed the bill's outstanding amount.
      allocateAmount: reverseChargePlan ? reverseChargePlan.xeroTotal : Number(cn.amountForeign),
      reverseChargePlan: reverseChargePlan ?? undefined,
    }) : null
    if (shouldQueueXero && creditNotePayload) {
      const undecidedType = purchaseDocumentTaxTypeRefusal(`Supplier credit note ${cn.creditNoteNumber ?? cn.id}`, creditNotePayload as { lines?: ReadonlyArray<{ taxType?: unknown }> })
      if (undecidedType) return { success: false, error: undecidedType }
    }
    const postsLocallyOnly = creditNotePosting.verdict === 'post' && !shouldQueueXero && settings.syncEnabled
    if (postsLocallyOnly) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: cn.poId,
        action: 'supplier_credit_note_not_pushed_unsupported_connector',
        tag: 'accounting',
        level: 'WARNING',
        description:
          withLedgerCheck(`Supplier credit note ${cn.creditNoteNumber ?? cn.id} for ${cn.po.reference} is recorded as POSTED in `
          + `IMS but was NOT sent to ${settings.connector ?? 'the accounting connector'}: IMS has no supplier `
          + 'credit-note poster for it. Payables in the ledger do NOT reflect this credit — enter it there by '
          + 'hand if the ledger should show it.'),
        metadata: { creditNoteId: cn.id, reference: cn.po.reference, chartConnector: settings.connector },
      }).catch(() => { /* the post itself is unaffected */ })
    }

    // CRITICAL (Codex review): claim DRAFT->POSTED and enqueue the sync in ONE
    // transaction. If the queue insert fails, the whole tx rolls back and the row
    // stays DRAFT (retryable) — never "POSTED in IMS but never sent to Xero".
    // o3d-j625 r3 (Codex HIGH 1 family): the enqueue's whole answer, for the rollback message.
    // A HOLDER, NOT A BARE `let` (the idiom lib/accounting.ts uses for the same reason). TypeScript
    // narrows a `let` by the assignments it can SEE, and the assignment here happens inside a callback
    // it cannot — so the variable collapses to its initialiser's type and every later read of it is
    // type-checked against a value the compiler believes is the only one possible. The runtime is
    // unaffected, which is exactly what makes it dangerous: the guard still works and the types stop
    // being able to say so. A property of an object is re-widened by the intervening call.
    const creditNoteOutcome: { outcome?: EnqueueOutcomeLike } = {}
    // o3d-j625 r3 (Codex HIGH 1 family): the decline is caught HERE, where the credit note and its chart
    // are still in scope, rather than in the outer catch — which sees neither and would report a
    // stack-trace string.
    const postSupplierCreditNoteTransaction = () => db.$transaction(async (tx) => {
      // #1132 MED-4: the binding pending-delete check, under the locks the bill delete request takes (the purchase order, then the bill); the read
      // before the transaction is only an early answer.
      if (cn.purchaseInvoiceId) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${cn.poId} FOR UPDATE`
        await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${cn.purchaseInvoiceId} FOR UPDATE`
        await assertNoPendingDeletion(cn.purchaseInvoiceId, tx)
        // THE CAP, AGAIN, UNDER THE LOCKS AND BEFORE ANYTHING IS CLAIMED. Recording counts every note, but a draft reaches no ledger, so
        // posting counts the notes already POSTED (never this one): an unposted draft must not block another, or two that together
        // exceed the bill would both be refused. A reverse-charge credit is also held to the net
        // payable of the booked lines it is sent on.
        const lockedCapBill = await tx.purchaseInvoice.findUnique({ where: { id: cn.purchaseInvoiceId }, select: CREDIT_CAP_BILL_SELECT })
        if (!lockedCapBill) return { overCap: 'The bill this credit note is against no longer exists, so it was not posted. It is still a draft.' }
        const stored = supplierCreditCeilingForeign(lockedCapBill, cn.currency)
        const ceiling = reverseChargePlan ? Math.min(stored, billNetPayable(billTreatments, cn.currency)) : stored
        const posted = await postedSupplierCreditForeign(tx, cn.purchaseInvoiceId, cn.id)
        if (exceedsCreditRoom(cn.amountForeign, ceiling, posted)) {
          return {
            overCap: `This bill can be credited up to ${ceiling.toFixed(2)} and ${posted.toFixed(2)} is already posted, so at most `
              + `${Math.max(0, ceiling - posted).toFixed(2)} more can be posted. This credit note of ${Number(cn.amountForeign).toFixed(2)} was not posted and is still a draft. ${supplierCreditDraftRemedy(cn.isReturnGenerated, isDraftedByClosing(cn))}`,
          }
        }
      }
      const claimed = await tx.supplierCreditNote.updateMany({
        where: { id, status: 'DRAFT' },
        data: { status: 'POSTED', postedAt: creditNotePostedAt, ...creditRateColumns },
      })
      if (claimed.count === 0) return false
      // GR/IR accrual: a return-generated credit note is the supplier crediting back goods that were billed and then returned, which lifts the
      // debit the return left on GR/IR. Its NET is the figure its transit row carries. Recorded with the claim, whether or not the Xero posting is on.
      // The credit's NET in base currency: ONE computation, the figure the transit row below carries as well as the GR/IR row.
      // #1157 LOW-4: the bill (and, for a split credit, the allocation the split was worked out from) is read again under the locks; a bill edited, or
      // another credit or return the split depends on committed, in between refuses the post (the throw rolls the claim back: the credit stays a draft,
      // and posting again works it out afresh).
      if (cn.purchaseInvoiceId) {
        const lockedBill = await tx.purchaseInvoice.findUnique({
          where: { id: cn.purchaseInvoiceId },
          select: {
            subtotalForeign: true, taxForeign: true, totalForeign: true, accountingInvoiceId: true, accountingInvoiceConnector: true, fxRateToBase: true, fxRateSource: true, fxEventRateToBase: true,
            lines: { select: { poLineId: true, costLineId: true, qtyBilled: true, totalForeign: true, stockUnitForeign: true, taxType: true, taxRateValue: true, taxRateId: true, taxReverseCharge: true } },
          },
        })
        const lockedCredit = await tx.supplierCreditNote.findUnique({ where: { id: cn.id }, select: { status: true, amountForeign: true, fxRateToBase: true, fxEventRateToBase: true, purchaseInvoiceId: true, returnedUnits: true } })
        // The claim above already set POSTED (and a no-bill rate): compare the credit as it was read, before the claim's own change.
        const sameBill = creditInputsFingerprint(lockedCredit ? { ...lockedCredit, status: cn.status, fxRateToBase: cn.fxRateToBase, fxEventRateToBase: cn.fxEventRateToBase } : null, lockedBill, await otherCreditsForeign(tx)) === creditFingerprintBefore
          && lockedCredit !== null && String(lockedCredit.amountForeign) === String(cn.amountForeign)
          // Recalculate can change the bill or the units without changing the amount.
          && lockedCredit.purchaseInvoiceId === cn.purchaseInvoiceId
          && JSON.stringify(lockedCredit.returnedUnits) === JSON.stringify(cn.returnedUnits)
        let sameAllocation = true
        if (!cn.isReturnGenerated) {
          // Also a note with no link when it was read: one linked since would post without its GR/IR rows.
          const lockedPieces = await tx.purchaseOrderLineShortClosingBill.findMany({ ...SHORT_CREDIT_PIECES, where: { ...SHORT_CREDIT_PIECES.where, creditNoteId: cn.id } })
          sameAllocation = shortPiecesFingerprint(lockedPieces) === shortPiecesFingerprint(cn.shortClosingBills)
        } else if (creditSplitApplies) {
          const lockedScope = creditBill
            ? await returnCreditScope(tx, { poId: cn.poId, creditReference: cn.reference, billLineIds: (lockedBill?.lines ?? []).flatMap((l) => (l.poLineId ? [l.poLineId] : [])) })
            : undefined
          const lockedAllocation = await returnCreditAllocation(tx, cn.poId, creditNetBase, lockedScope, creditUnits)
          sameAllocation = JSON.stringify([...lockedAllocation].map(([k, v]) => [k, v.toString()]).sort()) === JSON.stringify([...creditAllocation].map(([k, v]) => [k, v.toString()]).sort())
        }
        if (!sameBill || !sameAllocation) throw new SupplierCreditNoteChangedWhilePosting(cn.id)
      }
      // A return's draft that credits more than the order is still over-billed by (the bill was lowered since it was drafted, say) is
      // asked about, not refused: units received again and not yet billed give the same figures, and there the credit is right.
      if (cn.isReturnGenerated && !forClosedUnits) {
        const stillOverBilled = await returnDraftOverCredit(tx, { po: { id: cn.poId, currency: cn.currency }, note: cn, amountForeign: cn.amountForeign })
        const confirmed = options.confirmedStillOverBilled
        if (stillOverBilled !== null && (confirmed === undefined || !(Math.abs(confirmed - stillOverBilled) < 0.00005))) {
          throw new SupplierCreditOverCreditQuestion(stillOverBilled)
        }
      }
      if (creditPpvBase) await tx.supplierCreditNote.update({ where: { id: cn.id }, data: { ppvBase: creditPpvBase } })
      if (!creditPpvResidueForeign.isZero()) {
        await logActivityInTransaction(tx, {
          userId: null,
          entityType: 'PURCHASE_ORDER',
          entityId: cn.poId,
          action: 'supplier_credit_note_ppv_residue',
          tag: 'accounting',
          level: 'WARNING',
          description: `Supplier credit note ${cn.creditNoteNumber ?? cn.id} for ${cn.po.reference}: ${cn.currency} ${creditPpvResidueForeign.toFixed(2)} of the price variance it reverses `
            + 'is larger than the credit\'s share of the bill\'s lines, so it stays on Stock in Transit (the GR/IR report shows it). Review it with the accountant.',
          metadata: { creditNoteId: cn.id, reference: cn.po.reference, residueForeign: creditPpvResidueForeign.toString() },
        })
      }
      // The supplier crediting units closed as missing: their GR/IR is cleared now, under its own type, as the units' closing valued it.
      if (forClosedUnits) {
        await recordGrirShortRefundCredit(tx, {
          creditNoteId: cn.id, poId: cn.poId, supplierId: cn.supplierId, journalDate: creditNoteDate, at: new Date(),
          pieces: shortCreditNetShares(cn.shortClosingBills, creditNetBase).map((piece) => ({
            pieceId: piece.id, poLineId: piece.closing.poLineId, qty: piece.qty, grirBase: piece.grirBase, netBase: piece.netBase,
          })),
        })
      }
      if (cn.isReturnGenerated) {
        // Per-event FX (step 3b): a credit reversing a bill valued under the switch clears GR/IR at THAT bill's stock value per unit (what the bill
        // accrued its unreceived quantity at), not at the PO valuation; the rest of its net is the price-variance reversal, as before.
        const unitBaseByLine = creditBill && billIsFxManaged(creditBill)
          ? new Map(creditBill.lines.flatMap((line) => (line.poLineId && line.stockUnitForeign !== null
            ? [[line.poLineId, roundQuantity(toDecimal(line.stockUnitForeign).div(toDecimal(creditBill.fxEventRateToBase!)), 6)] as const]
            : [])))
          : undefined
        await recordGrirReturnCreditNote(tx, {
          poId: cn.poId,
          supplierId: cn.supplierId,
          creditNoteId: cn.id,
          netBase: creditNetBase,
          journalDate: creditNoteDate,
          at: new Date(),
          ...(unitBaseByLine ? { unitBaseByLine } : {}),
          ...(creditScope ? { scope: creditScope } : {}),
          ...(creditUnits ? { units: creditUnits } : {}),
        })
      }
      if (shouldQueueXero) {
        const queued = await queueAccountingSyncTx(tx, {
          type: 'PURCHASE_CREDIT_NOTE',
          referenceType: 'SupplierCreditNote',
          referenceId: cn.id,
          payload: creditNotePayload as Record<string, unknown>,
          idempotencyKey: `supplier-credit-note:${cn.id}`,
          // o3d-j625 r2: `settings.transitAccount` is on every line of the payload above and
          // `settings.reverseChargePurchaseTaxType` decides its tax code, so the row is routed by that
          // chart's own connector. The gate above already requires it to be Xero; naming it here is what
          // makes the row and the codes ONE read rather than two that happen to agree.
          chartConnector: settings.connector,
          // o3d-j625 r3 (Codex HIGH 2) — AND WHOSE BILL `allocateToInvoiceId` NAMES.
          //
          // Consulted only when the payload actually carries it (it is omitted when the bill has no
          // external id yet), and then it must agree with the chart. A bill linked under Xero and then
          // allocated against after a switch to a different connector would otherwise hand that connector a
          // Xero InvoiceID to allocate a credit note to. `null` — a link predating the provenance column —
          // refuses, which rolls this transaction back and leaves the credit note DRAFT and retryable.
          documentConnector: asRoutableAccountingConnector(cn.purchaseInvoice?.accountingInvoiceConnector),
          // o3d-j625 r3: the reason, so the rollback message names the right remedy.
          reportOutcome: (outcome) => { creditNoteOutcome.outcome = outcome },
        })
        // 6oyu.4 (khdw): the ACCPAYCREDIT CREDITS the transit clearing account by its
        // NET (the credit posts INCLUSIVE, so Xero splits net→transit + VAT→tax) —
        // record the transit subledger row (−net) atomically with the queued journal,
        // keyed the same, only when actually queued (record on the queue's OWN
        // decision, bcz9.4). Net is derived from the offset bill's VAT ratio.
        if (queued) {
          // Per-event FX (step 3b): only the part coded to transit (a split credit's price-variance line is on the PPV account).
          const transitNetBase = creditPpvBase ? toDecimal(creditNetBase).sub(creditPpvBase).toNumber() : creditNetBase
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'SUPPLIER_CREDIT_NOTE',
            sourceRef: cn.id,
            idempotencyKey: `supplier-credit-note:${cn.id}`,
            baseDelta: -transitNetBase,
            journalDate: creditNoteDate,
          })
        }
        // o3d-j625 r3 (Codex HIGH 1 family) — A DECLINE ROLLS THE CLAIM BACK, WHICH IS WHAT THIS
        // TRANSACTION WAS ALREADY CLAIMING IT DID.
        //
        // The comment above this transaction says, verbatim, "never POSTED in IMS but never sent to
        // Xero" — and that held only against a THROW. `queueAccountingSyncTx` does not throw when it
        // declines: it returns false. So DRAFT→POSTED was claimed one statement earlier, the enqueue
        // declined, `queued` gated the subledger row (correctly) and nothing else, and the function
        // returned `true`: the credit note stood POSTED in IMS with no ACCPAYCREDIT, no transit row, no
        // failure, and an INFO activity log saying it had been posted. Payables overstate by the credit
        // for as long as anyone cares to look.
        //
        // Throwing here is the same remedy the bill payment takes: roll back, leave the credit note
        // DRAFT — which is the retryable state — and tell the operator. It costs nothing that the
        // `shouldQueueXero` escape valve above does not already cover: a tenant with no Xero connector
        // never reaches this branch and still posts credit notes locally.
        //
        // A SHADOW IS NEITHER: the producer-side hold recorded the ACCPAYCREDIT as a shadow, so nothing is queued (the
        // `queued` above is false and the transit row was correctly NOT written) and nothing is owed, so the
        // credit note is not rolled back to DRAFT either - it stands POSTED in IMS and the activity log below says
        // the ledger was not told. Anything else that is not queued is a decline.
        if (!queued && !(creditNoteOutcome.outcome && isShadowedOutcome(creditNoteOutcome.outcome))) {
          throw new SupplierCreditNoteEnqueueDeclined(cn.id, creditNoteOutcome.outcome?.reason ?? null)
        }
      }
      return true
    }, STOCK_TX_OPTIONS)
    let posted: boolean | { overCap: string }
    try {
      posted = await postSupplierCreditNoteTransaction()
    } catch (declined) {
      if (declined instanceof PendingDocumentDeletionError) return { success: false, error: declined.message }
      if (declined instanceof SupplierCreditOverCreditQuestion) {
        return {
          success: false,
          needsConfirmation: true,
          stillOverBilled: declined.stillOverBilled,
          error: `This draft credits ${cn.currency} ${Number(cn.amountForeign).toFixed(2)}, but the order is now billed for only ${cn.currency} ${declined.stillOverBilled.toFixed(2)} more than it keeps. `
            + 'If the bill was lowered for the returned goods, posting would credit them twice: use Recalculate on the draft instead. '
            + 'Post anyway only if the supplier still owes this amount, for example because goods received since the return are not billed yet.',
        }
      }
      if (declined instanceof SupplierCreditNoteChangedWhilePosting) return { success: false, error: declined.message }
      if (!(declined instanceof SupplierCreditNoteEnqueueDeclined)) throw declined
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: cn.poId,
        action: 'supplier_credit_note_not_posted',
        tag: 'accounting',
        level: 'ERROR',
        description:
          withLedgerCheck(`Supplier credit note ${cn.creditNoteNumber ?? cn.id} for ${cn.po.reference} was NOT posted: the `
          + `accounting queue ${declined.reason === 'refused' ? 'REFUSED' : 'declined'} the ACCPAYCREDIT, so `
          + `the credit note was left DRAFT rather than marked POSTED in IMS with nothing in the ledger.`),
        metadata: {
          creditNoteId: cn.id,
          reference: cn.po.reference,
          declineReason: declined.reason,
          chartConnector: settings.connector,
          allocateToInvoiceConnector: cn.purchaseInvoice?.accountingInvoiceConnector ?? null,
        },
      }).catch(() => { /* the rollback already happened; logging must not mask it */ })
      return { success: false, error: declined.operatorMessage }
    }
    if (!posted) return { success: false, error: 'Credit note is already posted, or has been discarded. Reload the page.' }
    if (typeof posted === 'object') return { success: false, error: posted.overCap }
    const creditNoteShadowed = creditNoteOutcome.outcome !== undefined && isShadowedOutcome(creditNoteOutcome.outcome)

    revalidatePath(`/purchase-orders/${cn.poId}`)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: cn.poId,
      action: 'supplier_credit_note_posted',
      tag: 'purchase',
      level: 'INFO',
      description: creditNoteShadowed
        ? `Posted supplier credit note of ${cn.currency} ${Number(cn.amountForeign).toFixed(2)} for ${cn.po.reference} in IMS ONLY: `
          + 'the producer-side hold recorded the accounting credit as a shadow, so it was NOT queued or sent and no transit '
          + 'subledger row was written. The ledger does not hold it from IMS.'
        : `Posted supplier credit note of ${cn.currency} ${Number(cn.amountForeign).toFixed(2)} for ${cn.po.reference}`,
      metadata: { creditNoteId: cn.id, amountForeign: Number(cn.amountForeign), currency: cn.currency, accountingShadowed: creditNoteShadowed },
    })
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/** Thrown inside the posting transaction to undo the claim and put the question to the person. */
class SupplierCreditOverCreditQuestion extends Error {
  constructor(readonly stillOverBilled: number) {
    super('The return credit is more than the order is still over-billed by')
  }
}

/**
 * Discard a DRAFT supplier credit note that never left IMS. The row is deleted (there is no void status), so it stops counting against its
 * bill. The checks run under the purchase order's lock, which posting takes too; a draft with no bill is posted without it, and there the
 * `status: 'DRAFT'` condition on the delete and on the post's claim lets only one of them have the row.
 */
export async function discardSupplierCreditNote(poId: string, creditNoteId: string): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await requirePermission('purchasing.invoice')
    const input = z.object({ poId: z.string().min(1), creditNoteId: z.string().min(1) }).parse({ poId, creditNoteId })
    const refusal = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${input.poId} FOR UPDATE`
      const cn = await tx.supplierCreditNote.findFirst({
        where: { id: input.creditNoteId, poId: input.poId },
        select: {
          status: true, postedAt: true, accountingCreditNoteId: true, isReturnGenerated: true, creditNoteNumber: true, reference: true,
          amountForeign: true, currency: true, purchaseInvoiceId: true,
          purchaseInvoice: { select: { invoiceNumber: true } },
          po: { select: { reference: true } },
          shortClosingBills: SHORT_CREDIT_PIECES,
        },
      })
      if (!cn) return 'Credit note not found on this purchase order. Reload the page.'
      const alreadyPosted = 'This credit note has been posted, so it cannot be discarded.'
      if (cn.status !== 'DRAFT' || cn.postedAt || cn.accountingCreditNoteId) return alreadyPosted
      const queued = await tx.accountingSyncLog.count({ where: { referenceType: 'SupplierCreditNote', referenceId: input.creditNoteId } })
      if (queued > 0) return 'This credit note has been queued to accounting, so it cannot be discarded.'
      // The return's GR/IR debit is cleared only by the credit the return itself drafted, and only a further return on the bill would draft it again.
      if (cn.isReturnGenerated) {
        return 'This credit note was drafted by a supplier return, so it cannot be discarded: IMS does not draft it again for the same return. If it no longer fits the bill, use Recalculate.'
      }
      // A linked note a person entered may go: its units wait for a credit note again.
      const closed = cn.shortClosingBills.find((piece) => !piece.creditNoteByHand)
      if (closed) return `This draft belongs to missing units closed on ${closed.closing.poLine.product.sku}. Undo that closing instead.`
      const deleted = await tx.supplierCreditNote.deleteMany({ where: { id: input.creditNoteId, poId: input.poId, status: 'DRAFT' } })
      if (deleted.count === 0) return alreadyPosted
      const note = cn.creditNoteNumber ?? cn.reference ?? input.creditNoteId
      const bill = cn.purchaseInvoiceId ? `bill ${cn.purchaseInvoice?.invoiceNumber ?? cn.purchaseInvoiceId}` : 'no bill'
      await logActivityInTransaction(tx, {
        userId: session.user.id,
        entityType: 'PURCHASE_ORDER',
        entityId: input.poId,
        action: 'supplier_credit_note_discarded',
        tag: 'purchase',
        level: 'INFO',
        description: `Discarded draft supplier credit note ${note} of ${cn.currency} ${Number(cn.amountForeign).toFixed(2)} (${bill}) on ${cn.po.reference}`,
        metadata: {
          creditNoteId: input.creditNoteId, creditNoteNumber: cn.creditNoteNumber, amountForeign: Number(cn.amountForeign), currency: cn.currency,
          purchaseInvoiceId: cn.purchaseInvoiceId, billNumber: cn.purchaseInvoice?.invoiceNumber ?? null,
        },
      })
      return null
    })
    if (refusal) return { success: false, error: refusal }
    revalidatePath(`/purchase-orders/${input.poId}`)
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/** What Recalculate would do to a supplier return's draft credit note. Shown before it is done. */
export type ReturnCreditRecalculation = {
  currentAmount: number
  /** 0 = the draft would be removed. */
  newAmount: number
  unchanged: boolean
  /** The whole of it in plain words. */
  message: string
}

const SEVERAL_BILLS_RECALCULATE_MESSAGE = 'The returned units are now billed on more than one supplier bill, so IMS cannot work this draft out again. The draft was not changed: check the credit against the supplier\'s own credit note.'

/**
 * RECALCULATE A SUPPLIER RETURN'S DRAFT CREDIT NOTE: what would be drafted for the same returned units now, with every other credit
 * note left as it is. Without `confirmedAmount` nothing is written and the plan comes back. With it (the new amount the person saw,
 * 0 = removed) the plan is worked out again under the order's lock and applied only if it is still that amount. The row is changed
 * in place, never replaced, so its id, who drafted it and when, and its reference, reason and notes all stay.
 */
export async function recalculateReturnCreditNote(
  poId: string,
  creditNoteId: string,
  options: { confirmedAmount?: number } = {},
): Promise<{ success: boolean; error?: string; plan?: ReturnCreditRecalculation }> {
  try {
    const session = await requirePermission('purchasing.invoice')
    const input = z.object({ poId: z.string().min(1), creditNoteId: z.string().min(1), confirmedAmount: z.number().min(0).optional() })
      .parse({ poId, creditNoteId, confirmedAmount: options.confirmedAmount })
    const result = await db.$transaction(async (tx): Promise<{ success: boolean; error?: string; plan?: ReturnCreditRecalculation; written?: boolean }> => {
      // The purchase order first, as posting, discarding, a bill edit, a bill delete and a return all do.
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${input.poId} FOR UPDATE`
      const cn = await tx.supplierCreditNote.findFirst({
        where: { id: input.creditNoteId, poId: input.poId },
        select: {
          id: true, poId: true, reference: true, returnedUnits: true, status: true, postedAt: true, accountingCreditNoteId: true, isReturnGenerated: true,
          creditNoteNumber: true, amountForeign: true, amountBase: true, currency: true, purchaseInvoiceId: true, fxRateToBase: true,
          po: { select: { reference: true, currency: true } },
        },
      })
      const refuse = (error: string) => ({ success: false, error })
      if (!cn) return refuse('Credit note not found on this purchase order. Reload the page.')
      const alreadyPosted = 'This credit note has been posted, so it cannot be recalculated.'
      if (cn.status !== 'DRAFT' || cn.postedAt || cn.accountingCreditNoteId) return refuse(alreadyPosted)
      const queued = await tx.accountingSyncLog.count({ where: { referenceType: 'SupplierCreditNote', referenceId: cn.id } })
      if (queued > 0) return refuse('This credit note has been queued to accounting, so it cannot be recalculated.')
      if (!cn.isReturnGenerated) return refuse('Only a credit note drafted by a supplier return can be recalculated.')
      if (cn.purchaseInvoiceId) await assertNoPendingDeletion(cn.purchaseInvoiceId, tx)

      const rework = await reworkReturnDraft(tx, { po: { id: cn.poId, currency: cn.po.currency }, note: cn })
      if (!rework) return refuse('This draft does not say which returned units it is for, and no return has its reference, so IMS cannot work it out again. The draft was not changed.')
      const { computation, columns } = rework
      if (computation.severalBills) return refuse(SEVERAL_BILLS_RECALCULATE_MESSAGE)
      const money = (value: number | string | Prisma.Decimal) => `${cn.currency} ${Number(value).toFixed(2)}`
      const doesNotFit = computation.suppressedForeign
      if (!columns && doesNotFit > 0) {
        return refuse(`Other credit notes on the bill leave no room for this credit: ${money(doesNotFit)} of it does not fit. The draft was not changed. Check the other credit notes on this order.`)
      }
      if (columns) await assertNoPendingDeletion(columns.purchaseInvoiceId, tx)

      const currentAmount = Number(cn.amountForeign)
      const newAmount = columns?.amountForeign ?? 0
      const unitsKey = (units: unknown) => JSON.stringify([...(parseReturnedUnits(units) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1)))
      const unchanged = columns !== null
        && columns.purchaseInvoiceId === cn.purchaseInvoiceId
        && toDecimal(columns.amountForeign).eq(toDecimal(cn.amountForeign))
        && toDecimal(columns.amountBase).eq(toDecimal(cn.amountBase))
        && unitsKey(columns.returnedUnits) === unitsKey(cn.returnedUnits)
      const notes = [
        doesNotFit > 0 ? `Other credit notes on the bill leave no room for ${money(doesNotFit)} of it.` : null,
        computation.earlierUnitsUnpaid ? 'Units returned earlier that no return credit records are not included.' : null,
        computation.earlierCreditCounted ? 'An earlier return credit already covers part of it.' : null,
      ]
      const headline = unchanged
        ? `Nothing to change: the draft of ${money(currentAmount)} is still right.`
        : !columns
          ? `The draft of ${money(currentAmount)} would be removed: the order is no longer billed for more of the returned units than it keeps. `
            + 'Units received again but not yet billed can be the reason: if the supplier still has to bill them, keep this draft.'
          : toDecimal(newAmount).eq(toDecimal(cn.amountForeign))
            ? `The amount stays ${money(currentAmount)}; the record of which units it is for is brought up to date.`
            : `The draft would change from ${money(currentAmount)} to ${money(newAmount)}.`
      const plan: ReturnCreditRecalculation = { currentAmount, newAmount, unchanged, message: [headline, ...notes].filter(Boolean).join(' ') }
      if (input.confirmedAmount === undefined) return { success: true, plan }
      if (!toDecimal(input.confirmedAmount).sub(newAmount).abs().lt('0.00005')) {
        return { success: false, error: `The figures have changed since you looked, so nothing was done. ${plan.message}`, plan }
      }
      if (unchanged) return { success: true, plan }

      const where = { id: cn.id, poId: cn.poId, status: 'DRAFT' as const }
      const changed = columns
        ? await tx.supplierCreditNote.updateMany({
          where,
          data: { fxRateSource: null, fxEventRateToBase: null, ...columns, returnedUnits: columns.returnedUnits ?? Prisma.DbNull },
        })
        : await tx.supplierCreditNote.deleteMany({ where })
      if (changed.count === 0) return refuse(alreadyPosted)
      const note = cn.creditNoteNumber ?? cn.reference ?? cn.id
      await logActivityInTransaction(tx, {
        userId: session.user.id,
        entityType: 'PURCHASE_ORDER',
        entityId: cn.poId,
        action: 'supplier_credit_note_recalculated',
        tag: 'purchase',
        level: 'INFO',
        description: columns
          ? `Recalculated draft supplier credit note ${note} on ${cn.po.reference}: ${money(currentAmount)} to ${money(newAmount)}`
          : `Recalculated draft supplier credit note ${note} on ${cn.po.reference}: ${money(currentAmount)} removed, nothing is left to credit`,
        metadata: {
          creditNoteId: cn.id, currency: cn.currency, previousAmountForeign: currentAmount, amountForeign: newAmount,
          previousPurchaseInvoiceId: cn.purchaseInvoiceId, purchaseInvoiceId: columns?.purchaseInvoiceId ?? null,
        },
      })
      return { success: true, plan, written: true }
    }, STOCK_TX_OPTIONS)
    const { written, ...answer } = result
    if (written) revalidatePath(`/purchase-orders/${input.poId}`)
    return answer
  } catch (e) {
    if (e instanceof PendingDocumentDeletionError) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

/**
 * What a SYSTEM actor (the Qoblex delta sync) may ask of a freight order beyond the operator form. Honoured ONLY under the real system-import capability: a
 * caller without it has these ignored, so a forged argument cannot change the reference or the rate.
 *   reference           the order's own reference (a copied order keeps its Qoblex number) instead of a minted one; refused if it exists
 *   fxRateAsOf          price the order at the table rate of that instant (the Qoblex created time), like a copied goods order
 */
export type CreateFreightPoSystemOptions = { reference?: string; fxRateAsOf?: Date }

export async function createFreightPo(rawInput: CreateFreightPoInput, system?: SystemImportContext, systemOptions?: CreateFreightPoSystemOptions): Promise<{ success: boolean; po?: PoRow; error?: string }> {
  try {
    // A system-actor context replaces the session check; anything that is not the real capability takes the permission check, so a forged argument fails closed.
    let session: Awaited<ReturnType<typeof requirePermission>> | null = null
    if (system?.systemImportToken !== SYSTEM_IMPORT) session = await requirePermission('purchasing.create')
    const sys = session === null ? systemOptions : undefined
    // The boundary: shape, finiteness, the four distribution methods, an exchange rate above zero, and the
    // net-subtotal rule. See lib/domain/purchasing/freight-cost-lines.ts for what is accepted and why.
    const parsedInput = CreateFreightPoInputSchema.safeParse(rawInput)
    if (!parsedInput.success) {
      return { success: false, error: parsedInput.error.issues[0]?.message ?? 'Invalid freight order' }
    }
    const input = parsedInput.data

    // the table rate (a missing rate refuses; the base currency is 1), never a typed one
    const fxRate = await resolvePurchaseOrderFxRateToBase(db, { currency: input.currency, baseCurrency: await getBaseCurrencyCode(), asOf: sys?.fxRateAsOf ?? new Date() })
    // The ONE row builder, shared with updateFreightPoCosts: the same input persists the same rows.
    const built = buildFreightCostLineRows(input.costLines, fxRate, input.taxRateValue ?? 0)
    // The payable TOTAL (net plus VAT), not only the sum of the lines, must not be negative.
    if (freightTotalIsNegative(built)) return { success: false, error: FREIGHT_NET_CREDIT_MESSAGE }
    const { subtotalForeign, taxForeign, subtotalBase, taxBase, totalForeign, totalBase } = built
    const costLineData = built.rows

    // Create the freight PO + landed-cost links AND run the initial recalc in ONE
    // transaction: if the recalc fails (e.g. a linked primary is CLOSED ->
    // throws, or a lock timeout), the freight PO and its LandedCostLinks roll back
    // too, so we never leave 'linked but unapplied' freight with no retry path
    // (scjz.15). The cancellation path already recalcs in-tx; this matches it.
    const freightPrefix = sys?.reference ? '' : await readPoPrefix()
    if (sys?.reference && await db.purchaseOrder.findUnique({ where: { reference: sys.reference }, select: { id: true } })) return { success: false, error: `Purchase order ${sys.reference} already exists` }
    // o3d-d0gog: the chart for the revaluation inside the transaction, read before any transaction connection is held.
    const landedChart = await readLandedCostChartBeforeTx()
    // The reference is minted in a transaction of its own, committed first, so the numbering lock is never held across the landed-cost recalculation below (a failed create leaves a gap in the sequence).
    const { po, landedResult } = await retryWhenNumberTaken(async () => {
    const freightReference = sys?.reference ?? await makeReference(freightPrefix)
    return db.$transaction(
      async (tx) => {
        if (!sys?.reference) await claimDocumentNumber(tx, 'purchase_order', freightReference)
        // o3d-nrl4 PR A (closes o3d-t3mbr for this caller): this transaction used to lock NOTHING before
        // `recalculateLandedCosts` rewrote the primaries' lines, their cost layers and every snapshot
        // naming them. Lock the scope FIRST — before the freight order and its links are inserted, so
        // the link insert's KEY SHARE on each primary is taken after, not before, our FOR UPDATE.
        await lockLandedCostRevaluationScope(tx, { primaryPoIds: input.primaryPoIds })
        const po = await tx.purchaseOrder.create({
          data: {
            reference: freightReference,
            type: 'FREIGHT',
            supplierId: input.supplierId,
            currency: input.currency,
            fxRateToBase: fxRate,
            subtotalForeign,
            subtotalBase,
            taxForeign,
            taxBase,
            totalForeign,
            totalBase,
            directFreightForeign: subtotalForeign,
            directFreightBase: subtotalBase,
            // The VAT rate the order was charged at (a fraction), so a later edit keeps it and a change is an edit.
            taxRatePercent: (input.taxRateValue ?? 0) > 0 ? input.taxRateValue : null,
            supplierRef: input.supplierRef || null,
            notes: input.notes || null,
            freightCostLines: { create: costLineData },
            asFreightFor: {
              create: input.primaryPoIds.map((pid) => ({
                primaryPoId: pid,
                method: costLineData[0]?.distributionMethod ?? 'BY_VALUE',
              })),
            },
          },
          select: PO_SELECT,
        })
        const landedResult = await recalculateLandedCosts(tx, po.id, undefined, {
          triggeredById: session?.user.id ?? null,
          reason: 'freight_purchase_order_created',
          scheduleAdjustmentJournals: true, // audit-grob durable backstop
          accountingSettings: landedChart,
        })
        return { po, landedResult }
      },
      STOCK_TX_OPTIONS,
    )
    })

    // Revalidate linked primary POs
    if (system?.systemImportToken !== SYSTEM_IMPORT) {
      for (const pid of landedResult?.revalidatePoIds ?? []) {
        revalidatePath(`/purchase-orders/${pid}`)
      }
      revalidatePath('/purchase-orders')
    }
    // The zero floor held a layer at 0.00 (a negative landed cost larger than the goods cost): the durable
    // WARNING is written now, AFTER the commit.
    if (landedResult) await logLandedCostCreditFloorActivities(landedResult)
    const mapped = mapPoRow(po)
    try {
      if (landedResult) await queueLandedCostAdjustmentJournals(landedResult)
    } catch { /* Accounting queue errors should not block the main flow */ }
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: mapped.id,
      action: 'created',
      tag: 'purchase',
      level: 'INFO',
      description: `Created freight PO ${mapped.reference}`,
      metadata: {
        reference: mapped.reference,
        supplierId: input.supplierId,
        primaryPoIds: input.primaryPoIds,
        costLineCount: input.costLines.length,
        landedCostAuditRunIds: landedResult?.auditRunIds ?? [],
      },
    }, system))
    return { success: true, po: mapped }
  } catch (e) {
    await logActivity(withSystemActor({
      entityType: 'PURCHASE_ORDER',
      entityId: null,
      action: 'created',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to create freight PO: ${String(e)}`,
      metadata: null,
    }, system))
    // o3d-nrl4 PR A: a scope race rolled the whole creation back; the message tells the operator to retry.
    return { success: false, error: e instanceof LandedCostScopeRacedError ? e.message : String(e) }
  }
}

/** Get linked freight POs for a primary PO, with their cost lines. Freight amounts are withheld (0, no cost lines) without inventory.prices. */
export async function getLinkedFreightPos(primaryPoId: string) {
  // see getPurchaseOrders
  // o3d-512h round 3: freight POs and their suppliers; supplier-reachable under requireAuth.
  const session = await requirePermission('purchasing')
  const links = await loadLinkedFreightPos(primaryPoId)
  if (hasPermission(session.user.role, 'inventory.prices')) return links
  return links.map((l) => ({ ...l, freightPo: { ...l.freightPo, totalForeign: 0, totalBase: 0, costLines: [] } }))
}

/** The unfiltered read. NOT exported: it carries freight amounts, so only a caller that has applied the cost-visibility rule may use it. */
async function loadLinkedFreightPos(primaryPoId: string) {
  const links = await db.landedCostLink.findMany({
    where: { primaryPoId },
    select: {
      id: true,
      method: true,
      freightPO: {
        select: {
          id: true,
          reference: true,
          status: true,
          currency: true,
          fxRateToBase: true,
          totalForeign: true,
          totalBase: true,
          supplier: { select: { name: true } },
          freightCostLines: {
            select: {
              id: true,
              description: true,
              amountForeign: true,
              amountBase: true,
              distributionMethod: true,
              vatable: true,
            },
            orderBy: { sortOrder: 'asc' },
          },
        },
      },
    },
  })
  return links.map((l) => ({
    linkId: l.id,
    method: l.method,
    freightPo: {
      id: l.freightPO.id,
      reference: l.freightPO.reference,
      status: l.freightPO.status,
      currency: l.freightPO.currency,
      supplierName: l.freightPO.supplier.name,
      totalForeign: Number(l.freightPO.totalForeign),
      totalBase: Number(l.freightPO.totalBase),
      costLines: l.freightPO.freightCostLines.map((cl) => ({
        id: cl.id,
        description: cl.description,
        amountForeign: Number(cl.amountForeign),
        amountBase: Number(cl.amountBase),
        distributionMethod: cl.distributionMethod,
        vatable: cl.vatable,
      })),
    },
  }))
}

/** Get all GOODS-type POs for linking (for the freight PO form) */
export async function getGoodsPosForLinking(): Promise<{ id: string; reference: string; supplierName: string; totalForeign: number; currency: string }[]> {
  // see getPurchaseOrders
  // o3d-512h round 3: every open goods PO with its supplier name and total.
  const session = await requirePermission('purchasing')
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const pos = await db.purchaseOrder.findMany({
    where: { type: 'GOODS', status: { notIn: ['DRAFT', 'CANCELLED'] } },
    select: {
      id: true,
      reference: true,
      currency: true,
      totalForeign: true,
      supplier: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return pos.map((p) => ({
    id: p.id,
    reference: p.reference,
    supplierName: p.supplier.name,
    totalForeign: canSeeCosts ? Number(p.totalForeign) : 0,
    currency: p.currency,
  }))
}

/** Update a freight PO's cost lines and recalculate landed costs on linked primary POs */
export async function updateFreightPoCosts(
  freightPoId: string,
  rawCostLines: FreightCostLineInput[],
  rawTaxRateValue?: number,
  expectedCostLinesFingerprint?: string,
): Promise<{ success: boolean; error?: string; /** The fingerprint of the lines and VAT as now stored, for the dialog's next save. */ costLinesFingerprint?: string }> {
  try {
    const session = await requirePermission('purchasing.create')
    // The same boundary createFreightPo applies (shape, finiteness, the four methods, the net-subtotal
    // rule). An empty list stays valid here: it clears the order's cost lines, as it always has.
    const parsedLines = FreightCostLinesSchema.safeParse(rawCostLines)
    if (!parsedLines.success) {
      return { success: false, error: parsedLines.error.issues[0]?.message ?? 'Invalid cost lines' }
    }
    const taxRateParse = z.number().refine(Number.isFinite, 'Tax rate must be a finite number').min(0, 'Tax rate cannot be negative').optional().safeParse(rawTaxRateValue)
    if (!taxRateParse.success) {
      return { success: false, error: taxRateParse.error.issues[0]?.message ?? 'Invalid tax rate' }
    }
    const costLines = parsedLines.data
    const taxRateValue = taxRateParse.data
    // o3d-d0gog: the chart for the revaluation inside the transaction, read before any transaction connection is held.
    const landedChart = await readLandedCostChartBeforeTx()
    const { reference, landedResult, costLinesFingerprint } = await db.$transaction(async (tx) => {
      // ─── o3d-6nd55 r3 (Codex round-3 HIGH): THE PARENT ORDERS BEFORE THEIR COST ROWS ───
      //
      // THE DEADLOCK THIS CLOSES. This transaction used to delete `freight_cost_lines` and only THEN
      // update the freight `purchase_orders` row — children before parent. The WMS stock-sync
      // alignment takes the opposite order (parent at step 2b, then the cost rows it reads to value a
      // receipt), which it must, because it has to hold the parent before it can trust what its cost
      // rows say. Two orders over one pair of tables is a cycle: each transaction waits for the other
      // and PostgreSQL aborts one, failing either this operator's edit or that SKU's alignment.
      //
      // AND IT LOCKS THE LINKED PRIMARIES TOO, not just the freight order. `recalculateLandedCosts`
      // below rewrites `purchase_order_lines.landedUnitCostBase` on every primary order linked to this
      // freight order, so those primaries' children are this transaction's children as well — locking
      // only the freight order would leave the identical cycle one order over. The link rows are read
      // first, unlocked, purely to discover WHICH orders to lock; the lock is what makes the reads
      // after it trustworthy.
      //
      // `lockPurchaseOrdersWithCostRows` takes parent-then-children in one call, so this call site
      // cannot express the order that caused the defect.
      //
      // o3d-nrl4 PR A (closes o3d-t3mbr for this caller): the same lock, now taken through
      // `lockLandedCostRevaluationScope`, which ALSO takes the stock transfers and cost layers the
      // recalculation will rewrite (step 2a before the orders, step 6 after them) and refuses with
      // `LandedCostScopeRacedError` if the scope grew while it was locking. See that function.
      await lockLandedCostRevaluationScope(tx, { freightPoId })

      const po = await tx.purchaseOrder.findUnique({
        where: { id: freightPoId },
        select: { id: true, reference: true, type: true, fxRateToBase: true, taxRatePercent: true, taxForeign: true },
      })
      if (!po) throw new Error('PO not found')
      if (po.type !== 'FREIGHT') throw new Error('Not a freight PO')

      const storedLines = await tx.freightCostLine.findMany({
        where: { poId: freightPoId },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          id: true, description: true, amountForeign: true, vatable: true, distributionMethod: true,
          invoiceLines: { select: { id: true }, take: 1 },
        },
      })
      // o3d-aks9m: a dialog opened before another operator's edit would replace their lines. The lines read here are
      // under the order lock, so comparing them with what the dialog loaded is race-free.
      assertFreightEditNotStale(storedLines, { taxRatePercent: po.taxRatePercent, taxForeign: po.taxForeign }, expectedCostLinesFingerprint)
      // THE TAX RATE (a fraction, 0.2). Not passing one means KEEP the stored rate, never zero it. An order that
      // never recorded a rate is NOT inferred from what was charged: if it was charged VAT the caller must say
      // the rate (see resolveFreightEditTaxRate).
      const { effectiveRate, taxChanged } = resolveFreightEditTaxRate({
        requested: taxRateValue,
        storedRate: po.taxRatePercent,
        storedTaxForeign: po.taxForeign,
      })

      // The ONE row builder, shared with createFreightPo: the same input persists the same rows.
      const built = buildFreightCostLineRows(costLines, new Prisma.Decimal(po.fxRateToBase), effectiveRate)
      // The payable total (net plus VAT), computed from the SAME rounded amounts that are persisted, must not
      // be negative: refused before anything is written.
      assertFreightTotalNotNegative(built)
      const { subtotalForeign, taxForeign, subtotalBase, taxBase, totalForeign, totalBase } = built

      // See planFreightCostLineEdit: rows are matched by id, billed rows are never touched, and an edit that
      // changes no cost line (and not the tax rate) is a 'noop': no row is deleted, recreated or renumbered.
      const plan = planFreightCostLineEdit(
        storedLines.map((row) => ({
          id: row.id,
          description: row.description,
          amountForeign: new Prisma.Decimal(row.amountForeign),
          vatable: row.vatable,
          distributionMethod: row.distributionMethod,
          billed: row.invoiceLines.length > 0,
        })),
        costLines,
        built.rows,
        taxChanged,
      )
      // A 'noop' plan changes no cost line (same ids, same amounts); the order's totals and the recalculation below
      // still run, exactly as a re-save always did, but no row is deleted, recreated or renumbered.
      const edits = plan.kind === 'apply' ? plan : { updates: [], deletes: [] as string[], creates: [] }

      for (const update of edits.updates) {
        await tx.freightCostLine.update({
          where: { id: update.id },
          data: {
            description: update.row.description,
            amountForeign: update.row.amountForeign,
            amountBase: update.row.amountBase,
            vatable: update.row.vatable,
            distributionMethod: update.row.distributionMethod,
            sortOrder: update.row.sortOrder,
          },
        })
      }
      if (edits.deletes.length > 0) await tx.freightCostLine.deleteMany({ where: { id: { in: edits.deletes } } })
      if (edits.creates.length > 0) {
        await tx.freightCostLine.createMany({ data: edits.creates.map((row) => ({ ...row, poId: freightPoId })) })
      }

      await tx.purchaseOrder.update({
        where: { id: freightPoId },
        data: {
          subtotalForeign,
          subtotalBase,
          taxForeign,
          taxBase,
          totalForeign,
          totalBase,
          directFreightForeign: subtotalForeign,
          directFreightBase: subtotalBase,
          taxRatePercent: effectiveRate.gt(0) ? effectiveRate : null,
        },
      })

      const landedResult = await recalculateLandedCosts(tx, freightPoId, undefined, {
        triggeredById: session.user.id,
        reason: 'freight_purchase_order_costs_updated',
        scheduleAdjustmentJournals: true, // audit-grob durable backstop
        accountingSettings: landedChart,
      })
      const finalLines = await tx.freightCostLine.findMany({
        where: { poId: freightPoId },
        select: { id: true, description: true, amountForeign: true, vatable: true, distributionMethod: true },
      })
      const costLinesFingerprint = freightCostLinesFingerprint(finalLines, {
        taxRatePercent: effectiveRate.gt(0) ? effectiveRate : null,
        taxForeign,
      })
      return { reference: po.reference, landedResult, costLinesFingerprint }
    }, STOCK_TX_OPTIONS)

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${freightPoId}`)
    for (const primaryPoId of landedResult.revalidatePoIds) {
      revalidatePath(`/purchase-orders/${primaryPoId}`)
    }
    // The zero floor held a layer at 0.00: the durable WARNING is written now, AFTER the commit.
    await logLandedCostCreditFloorActivities(landedResult)
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: freightPoId,
      action: 'updated',
      tag: 'purchase',
      level: 'INFO',
      description: `Updated freight costs for PO ${reference}`,
      metadata: { reference, costLineCount: costLines.length, landedCostAuditRunIds: landedResult.auditRunIds },
    })

    try {
      await queueLandedCostAdjustmentJournals(landedResult)
    } catch { /* Accounting queue errors should not block the main flow */ }
    for (const adj of landedResult.cogsAdjustments) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: adj.primaryPoId,
        action: 'cogs_adjusted',
        tag: 'purchase',
        level: 'INFO',
        description: `Retrospective COGS adjustment of £${adj.totalDelta.toFixed(2)} for ${adj.primaryPoRef} due to landed cost change`,
        metadata: { totalDelta: adj.totalDelta, freightPoId, landedCostAuditRunIds: landedResult.auditRunIds },
      })
    }

    return { success: true, costLinesFingerprint }
  } catch (e) {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: freightPoId,
      action: 'updated',
      tag: 'purchase',
      level: 'ERROR',
      description: `Failed to update freight costs for PO ${freightPoId}: ${String(e)}`,
      metadata: null,
    })
    // o3d-nrl4 PR A: a scope race is an instruction to retry, not a crash: nothing was written.
    if (e instanceof FreightNetCreditError || e instanceof FreightEditRefusedError) return { success: false, error: e.message }
    return { success: false, error: e instanceof LandedCostScopeRacedError ? e.message : String(e) }
  }
}
