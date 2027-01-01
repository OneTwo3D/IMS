'use server'

import { orderMarginPercent } from '@/lib/domain/sales/order-margin'
import type { FigureOrder } from '@/lib/domain/sales/order-figures'
import { carriedCustomerWording, withCarriedWording } from '@/lib/domain/sales/line-wording'
import { countedStoreCredit } from '@/lib/domain/sales/refund-remaining'
import { refreshShopRefundSplits } from '@/lib/domain/sales/shop-refund-tasks'
import { readOrderStoreCredit, readRefundMoneyPaidBack } from '@/lib/domain/sales/refund-money-split'
import { CANCELLED_ORDER_CHARGEBACK_MESSAGE, findUnfinishedCancelledRefund } from '@/lib/domain/sales/cancelled-order-refund'
import { awaitingShopPaymentRefusal, isAwaitingShopPayment } from '@/lib/domain/sales/awaiting-payment'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { wasRevenueDeferred } from '@/lib/domain/accounting/revenue-deferral-state'
import { groupBWillCostDispatched } from '@/lib/domain/accounting/daily-batch-group-b-lock'
import { warrantyStampAfterEdit } from '@/lib/domain/accounting/warranty-coupons'
import { findDurableShadowRecords } from '@/lib/domain/outbound-shadow/durable-evidence'
import { HELD_SHADOW_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'
import { businessDateYmd } from '@/lib/business-date'
import { REFUND_AWAITING_PAYMENT_MESSAGE, isRefundAwaitingPayment, refundPaymentHold, wasRefundHeldForPayment } from '@/lib/domain/sales/refund-payment-hold'
import { creditNoteDocumentDay, originalSalesInvoiceDay, readCreditNoteDocumentDay, salesInvoiceUpdateDateDecision } from '@/lib/domain/accounting/document-date'
import { readPostedSalesInvoiceDate } from '@/lib/domain/accounting/posted-invoice-date'
import { assertNoPendingDeletion, pendingDeletionError, PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import type { InvoicingState } from '@/lib/domain/sales/invoicing-state-labels'
import { appendShortfallCleared } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { recordPaidStateChange } from '@/lib/domain/sales/paid-history'
import { markWcOrderDirtyForStockGuard } from '@/lib/connectors/woocommerce/sync/stock-dirty-orders'
import { wcLinesAtEdit } from '@/lib/connectors/woocommerce/sync/wc-seen-lines'
import { lockOrderNamedTaxRate, resolveLinesTaxRates, resolveWritableTaxRateIds } from '@/lib/tax/writable-tax-rate'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { isRegisteredAccountingConnector, type AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { wcHandLinkedStatusWhere } from '@/lib/domain/sales/wc-sync-row-families'
import { allocateBackordersForRefundReturn } from '@/lib/fulfillment/return-backorder-allocation'
import { getSettingValue } from '@/lib/settings-store'
import { liveRemovalCreditNotes, orderHasRemovalPendingChargeback, shortfallFreeForNewRemovalCredit } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { REMOVAL_LEDGER_ACTION_SUPERSEDED, PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY, PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY, REMOVAL_LEDGER_ACTION_MANUAL, partialRemovalCreditReason, planRemovalCreditNoteLines } from '@/lib/domain/accounting/partial-payment-removal-credit-note'
import { fullReversalOrderTotal } from '@/lib/domain/accounting/invoice-order-total'
import type { ClosingCreditNoteReader, TypedRefundCreditNoteReader } from '@/lib/domain/accounting/closing-credit-note-total'
import type { WmsOrderStatusView } from '@/app/actions/wms-order-status'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { enabledWmsConnectorId } from '@/lib/connectors/wms/enabled-connector'
import { findNothingToShipOrderIds } from '@/lib/domain/accounting/no-shipment-release'
import { findOrderShipmentShortfall } from '@/lib/domain/sales/shipment-service'
import { FINISH_THROUGH_ALLOCATED_STATUSES, FINISH_WITHDRAWAL_REFUSAL, owedUnitsRefusal, parcelCompletionFields } from '@/lib/domain/sales/fulfilment-summary'
import { findWaitingRefund, isWaitingRefund } from '@/lib/domain/sales/refund-staging-pending'
import { WAITING_REFUND_JOURNAL_UNSETTLED, WAITING_REFUND_REFUSAL } from '@/lib/domain/sales/waiting-refund-text'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { entersFulfilment, reconcileAllocationBeforeFulfilment, recordShortfallUnderLock } from '@/lib/fulfillment/pre-fulfilment-reallocation'
import { freshAuthFailureResult, requireFreshPermission, requireInternalUser, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { xeroGet } from '@/lib/connectors/xero/api'
import {
  HOLD_MOVED_REFUSAL,
  NO_LEDGER_HOLD_REFUSAL,
  PAYMENT_REGISTRATION_TYPE,
  READABLE_REGISTRATION_STATUSES,
  REGISTRATION_IN_FLIGHT_REFUSAL,
  RETIRABLE_REGISTRATION_STATUSES,
  UNDECIDED_ATTEMPTS_AMBIGUOUS_REFUSAL,
  UNDECIDED_ATTEMPT_REVERSAL_REFUSAL,
  UNVERIFIABLE_IN_FLIGHT_REFUSAL,
  VERIFIABLE_REVERSAL_CONNECTORS,
  assertedReversalNote,
  buildAssertedReversalData,
  buildVerifiedReversalData,
  describeAttemptUndecidedRefusal,
  describeLedgerHoldRefusal,
  hasPostEvidence,
  isReversedInLedger,
  ledgerReversalNote,
  normalizeAssertedPaymentReference,
  canonicalCurrencyCode,
  canonicalLedgerAmount,
  refuseAssertedPaymentAmountMismatch,
  refuseAssertedPaymentCurrencyMismatch,
  refuseAssertedPaymentNotOnInvoice,
  refuseAssertedPaymentStillOnInvoice,
  refuseAssertedPaymentUnattributable,
  refuseLedgerLookupFailure,
  refuseLedgerStillHolds,
  refuseUnverifiableConnector,
  sameLedgerIdentifier,
  splitPaymentRegistrations,
  type LedgerReversalRefusalCode,
  type PaymentDeleteRefusalCode,
  type PaymentRegistrationRow,
} from '@/lib/domain/accounting/payment-ledger-hold'
import { UNCLAIMED_ATTEMPT_REVISION } from '@/lib/domain/accounting/sync-log-attempt'
import { ATTEMPT_PROVEN_NEVER_MADE_WHERE } from '@/lib/domain/accounting/money-attempt-provenance'
import { LEDGER_STANDING_SELECT, UNPROVEN_CANCELLED_WHERE, WORK_SLOT_OCCUPIED_WHERE, isShadowedObligation } from '@/lib/domain/accounting/ledger-standing'
import { isCreditNotePostingEnabled, refundCreditNoteExists, refundCreditNoteHandedOff } from '@/lib/domain/sales/refund-credit-note-evidence'
import { xeroBeforeCutoffRefusal } from '@/lib/domain/accounting/xero-producer-seam'
import {
  queueAccountingSync,
  queueAccountingSyncTxWithOutcome,
  getAccountingSettings,
  getAccountingSettingsFor,
  getActiveAccountingConnectorInfo,
  isAccountingSyncTypeEnabledFor,
  type AccountingEnqueueOutcome,
  type AccountingSettings,
  asRoutableAccountingConnector,
} from '@/lib/accounting'
import { postingIsOwed, reportPostingNotQueued } from '@/lib/domain/accounting/enqueue-outcome'
import { recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { readRefundCreditNoteBlocker, readRefundCreditNoteMarkedHandled, refundCreditNoteProblemText, reviewWaitingRefundCreditNote, closeRefundCreditNoteRowOfExistingNote } from '@/lib/domain/accounting/refund-credit-note-refusal'
import {
  openRefundAccountingObligationLedger,
  type RefundAccountingObligation,
  type RefundAccountingSettlement,
} from '@/lib/domain/sales/refund-accounting-obligations'
import { dischargeRefundAccountingObligation } from '@/lib/domain/sales/refund-accounting-discharge'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { rateBinding, resolveSalesLineTaxType, taxTypeForBasis } from '@/lib/accounting/reverse-charge'
import { creditNoteLineTaxTypeResolver, priceSnapshottedTaxIdentity } from '@/lib/domain/sales/refund-posted-tax-identity'
import { refusedCreditNotePayload } from '@/lib/domain/accounting/eu-vat-credit-note'
import { COUPON_DISCOUNT_PAYLOAD_KEY, clampCouponDiscountAmount, couponShapeUnresolvedRefusal, resolveOrderCouponShape } from '@/lib/domain/accounting/coupon-discount-shape'
import { creditNoteLinePricing, planAndStoreRefundCouponShares } from '@/lib/domain/sales/refund-coupon-shares'
import { recordCreditNoteTreatmentRefusal, treatCreditNotePayload, type TreatedCreditNoteOutcome } from '@/lib/domain/sales/eu-vat-credit-note-treatment'
import { multiComponentTaxRateNames } from '@/lib/accounting/multi-component-warning'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { enqueueStockSync } from '@/lib/shopping'
import { pushShipmentCompletionToShopping, scheduleManualShipCompletion } from '@/lib/fulfillment/shipment-completion-push'
import { warnShopStatusAfterApprovedWithdrawal } from '@/lib/domain/sales/withdrawal-shop-warning'
import { attemptShoppingStatusPushAfterCommit, scheduleManualStatusPush, type ShoppingStatusPushRef } from '@/lib/fulfillment/order-status-push'
import { isSellableProductStatus } from '@/lib/products/lifecycle'
import {
  resolveLineTaxRateBatch,
  resolvedTaxRateFromProfile,
  taxRateProfileSelect,
  type ResolvedTaxRate,
} from '@/lib/tax/resolve-rate'
import { INTERNAL_STATUS_TRANSITION_BYPASS, INTERNAL_STATUS_TRANSITION_AUTH_ONLY } from '@/lib/sales/status-transition-bypass'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { creditNoteLineFacts } from '@/lib/domain/sales/credit-note-display'
import { refundSafeguards } from '@/lib/domain/sales/refund-target-balances'
import { euVatSchemeSnapshotOn, readRefundWriterInputs } from '@/lib/domain/sales/refund-writer-inputs'
import { isStoredUntaxedFee } from '@/lib/domain/accounting/eu-vat-treatment'
import { decimalToNumber } from '@/lib/decimal'
import { addMoney, compareDecimal, currencyMinorUnits, ledgerAmountEpsilon, multiplyMoney, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { validateManualSalesOrderStatusTransition } from '@/lib/domain/workflows/action-guards'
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
import { isMissingStoredFxRateError, resolveStoredFxRateToBase, usableStoredFxRate } from '@/lib/currencies/stored-document-rate'
import { toIsoCountryCode } from '@/lib/countries'
import { loadExportOrderZeroRate, salesOrderDestinationCountry } from '@/lib/tax/export-order-zero-rate'
import { decideManualShippingRate } from '@/lib/tax/manual-order-shipping-rate'
import { hasImportedWooLink } from '@/lib/domain/sales/imported-woo-link'
import { treatImportedOrderUpdate } from '@/lib/domain/sales/imported-order-invoice-treatment'
import { editedLinesKeptWithoutVat, invoicedGiftCardsOnUpdate } from '@/lib/domain/sales/invoiced-gift-card-update'
import type { TreatablePayload } from '@/lib/domain/accounting/eu-vat-treatment'
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, takesExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
import {
  buildChargebackRefundLines,
  createSalesOrderRefund,
  type CreateSalesOrderRefundResult,
  type ReturnExchangeHook,
  recordRefundCogsReversalFromSync,
  recordRefundTransitFromSync,
  retrySalesOrderRefundAccounting,
  type CreatedRefundLine,
  type RefundAccountingSyncRequest,
  type RefundCreationConflict,
  type ReturnCaseRefundRequest, type RefundExpectedTaxIdentity,
  type RefundParityFacts,
  type RefundRequestLine,
  type RefundUnitSplit,
} from '@/lib/domain/sales/refund-service'
import { PAID_UNITS_SELECT, paidUnitsOf } from '@/lib/domain/returns/case-paid-units'
import {
  validateSalesOrderLineTaxInputs,
} from '@/lib/domain/sales/sales-order-tax-validation'
import { NO_TAX_TYPE, connectorEmitsDiscount, connectorEmitsShipping, droppedExtraMapping, findSalesDocumentTaxTypeProblems, isNoTaxType } from '@/lib/domain/accounting/sales-document-tax-types'
import { describeAllocationAttempt } from '@/lib/domain/sales/allocation-activity'
import { matchContinuedOrderLines } from '@/lib/domain/sales/order-edit-lines'
import { draftLinesKeptForEndedCases, returnCaseOrderEditRefusal } from '@/lib/domain/returns/order-edit-guard'
import { restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { readRefundBeforeCancel } from '@/lib/domain/sales/refund-before-cancel'
import { refundLeftToOffer } from '@/lib/domain/sales/refund-left-to-offer'
import { readRefundClosingFacts } from '@/lib/domain/sales/refund-closing-facts'
import { resolveRefundScheme } from '@/lib/domain/sales/refund-scheme-posting'
import type { RefundClosingFacts } from '@/lib/domain/sales/refund-closing'
import { resolveOrderEditWmsGate } from '@/lib/domain/sales/order-edit-wms-gate'
import { giftCardLinesProblem, giftCardSoldAccountCode, refundedGiftCardAccount } from '@/lib/domain/accounting/gift-card-sold-account'
import { withProductGiftCardMark } from '@/lib/domain/sales/gift-card-product'
import { findNoVatRate } from '@/lib/tax/gift-card-no-vat-rate'
import { withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { SalesInvoiceDoesNotReconcileError, SalesInvoiceOriginalDateUnknownError, SalesInvoiceExtraNotMappedError, SalesInvoiceDiscountSplitError, SalesInvoiceDiscountSplitTaxCodeError, SalesInvoicePostedCodesAmbiguousError, SalesInvoiceNotQueuedError, SalesInvoiceReverseChargeSwapNotSetError, SalesInvoiceExtraWithoutTaxCodeError, SalesInvoiceUncertainGiftCardError, SalesInvoiceEuTreatmentError, SalesInvoiceGiftCardError, reverseChargeSwapMissing, assertInvoiceQueuedOrNotOwed, invoiceReconciliationProblem } from '@/lib/domain/sales/sales-invoice-reconciliation'
import {
  INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE,
  STORED_INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE,
  inclusivePricesWithoutOrderRate,
  storedAmountsIncludeVat,
} from '@/lib/domain/sales/sales-order-vat-basis'
import { coversDocumentTotal } from '@/lib/domain/accounting/paid-coverage'
import { refreshedDiscountSplit } from '@/lib/domain/sales/discount-tax-split-codes'
import { parseRetiredCodes, RETIRED_CODES_SETTING, validLiveCodes } from '@/lib/tax/retired-tax-code-guard'
import { postedAwareRateIndex, postedCodesAmbiguityRefusal, postedDiscountTaxType, postedHeaderDiscountTaxType, postedLineTaxType, readPostedInvoiceRecord, giftCardAccountsOf, updateLineTaxType, postedShippingTaxType, postedNoVatFeeAccounts, postedTaxTypeByLineId, readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { discountSplitEntryTaxType, discountSplitTaxCodeRefusal, invoiceDiscountParts, parseDiscountTaxSplit, type DiscountTaxSplitEntry } from '@/lib/domain/sales/discount-tax-split'
import { decideChargebackOrderDiscount, resolvePostedOrderDiscount } from '@/lib/domain/accounting/posted-order-discount'
import { claimDocumentNumber, mintCommittedDocumentNumber, retryWhenNumberTaken } from '@/lib/domain/numbering/mint'
import { nonHandLinkedConnectors } from '@/lib/domain/sales/imported-woo-link'
import { otherOrdersHoldingInvoiceNumber } from '@/lib/domain/invoice-documents/number-uniqueness'
import { isOrderPartlyShipped } from '@/lib/domain/sales/refund-partly-shipped'
import { returnQuestionRefusal } from '@/lib/domain/sales/refund-return-question'
import { invoiceNumberIsExternallySupplied, resolveInvoiceNumberToRecord, resolveSalesInvoiceNumberForPost } from '@/lib/domain/accounting/sales-invoice-number'
import { decideChargebackDiscountLine, readPostedSalesInvoiceDiscountForOrder } from '@/lib/domain/accounting/posted-document-discount'
import {
  loadInvoicePaymentSyncRows,
  payloadPaymentId,
  registerInvoicePaymentWithLedger,
} from '@/lib/domain/accounting/invoice-payment-enqueue'
import {
  aggregatePaymentSyncRows,
  effectivePaymentSyncRows,
  ledgerSalesInvoiceTotalForeign,
  settlementStatus,
  type SettlementVerdict,
} from '@/lib/domain/accounting/settlement-status'
import { isExternalRefundIdUniqueConflict } from '@/lib/domain/sales/refund-idempotency'
import { releaseReservationsAfterRefund } from '@/lib/domain/sales/post-refund-release'
import { shouldWarnPaidWithoutInvoice, shouldWarnPaidOrderCancelledWithoutInvoice } from '@/lib/domain/sales/paid-without-invoice'
import { PermanentStatusTransitionError, isPermanentStatusTransitionError } from '@/lib/domain/sales/status-transition-errors'
import { headerTaxRateMismatch, resolveHeaderTaxRate, salesOrderMoneyRefusal } from '@/lib/domain/sales/sales-order-input-validation'
import { markPaidRefusal } from '@/lib/domain/sales/mark-paid-guard'
import { canTransitionSalesOrder } from '@/lib/domain/workflows/sales-order-state'
import { NO_REFUND_CLOSE_FROM_STATUSES, assessNoRefundClose } from '@/lib/domain/sales/no-refund-close'
import { readSingleXeroDocument } from '@/lib/connectors/xero/single-document'
import { isPaymentStatusMismatch } from '@/lib/domain/sales/o2c-guards'
import { CustomerAnonymisedError, lockCustomerForOrderLink } from '@/lib/domain/erasure/customer-link'
import { paymentNotesForOrder } from '@/lib/domain/erasure/order-state'
import { erasureInFlight, lockCrmForErasureRead } from '@/lib/domain/erasure/cluster-erasure-control'
import { emailKey } from '@/lib/domain/erasure/spared-identity'
import {
  allocateSalesOrder,
  NO_REFUND_CLOSE_ORDER_SELECT,
  cancelSalesOrderFulfillmentState,
  closeOrderWithoutRefundInTx,
  lockSalesOrder,
  noRefundCloseFacts,
  wmsSentScopeDespatched,
  releaseOrderAllocationsForDeallocationInTx,
  releaseOrderAllocationsInTx,
  updateSalesOrderStatusUnderLock,
} from '@/lib/domain/sales/allocation-service'
import { wmsCreateObligationFloor } from '@/lib/connectors/wms/producer-seam'
import { WMS_PRE_CUTOVER_NOTICE, WMS_PRE_CUTOVER_PUSH_STATE, wmsPushIsPreCutover } from '@/lib/domain/wms/create-eligibility'
import { findSalesOrderDeleteBlocker } from '@/lib/domain/sales/order-delete-guard'
import { queueSalesInvoiceUpdateForExistingAccountingInvoice } from '@/lib/domain/sales/sales-invoice-update-sync'
import { Prisma, type ProductType, type TaxCategory } from '@/app/generated/prisma/client'
import {
  ORDER_LIST_PAGE_SIZE, isShortListQuery, SO_COMPLETED_STATUSES, SO_INVOICING_FILTERS, SO_STATUSES, buildListPage, buildSalesOrderListOrderBy, normaliseSoSort, buildSalesOrderListWhere,
  normaliseListQuery, normalisePage, normaliseStatuses, soListHides,
  type ListPage, type SoListFilter, type SoListHidden,
} from '@/lib/domain/lists/order-list-query'
import { resolveFxRateToBase } from '@/lib/domain/sales/draft-fx-rate'
import { deleteSalesOrderAttachmentsInTx, drainOrderAttachmentFileDeletions } from '@/lib/domain/order-attachments'
import { recordPegsRemovedWithLines } from '@/lib/domain/sales/peg-service'
import { SHOP_DESYNC_WARNING, paidOrderTotalChangeRefusal, resolveSalesOrderAddressEditBlock, resolveSalesOrderEditBlock, shopDesyncAcknowledgementRefusal, type SalesOrderEditInput } from '@/lib/domain/sales/order-edit-affordance'
import { RETURN_EXCHANGE_OFF_REFUSAL, RETURN_EXCHANGE_SETTING_KEY, exchangeRequestRefusal, resolveReturnExchangeBlock, returnExchangeEnabledFromSetting, returnExchangeRefusals } from '@/lib/domain/sales/return-exchange'
import { readReturnsInTransitEnabled } from '@/lib/domain/sales/return-expectation'
import { loadWmsWriteOffRoute } from '@/lib/domain/inventory/wms-write-off-route'
import { isQuarantineWarehouseType, parseReturnCondition, QUARANTINE_IN_TRANSIT_EXPECTED_REFUSAL, readReturnConditionCheckEnabled, refundReturnsToWmsWarehouse, returnConditionRestockRefusal, wmsUnsellableRefundRefusal, type ReturnCondition } from '@/lib/domain/inventory/quarantine-warehouse'
import { hasPermission } from '@/lib/permissions'
import { buildSalesOrderWriteModel, type SalesOrderWriteModel } from '@/lib/domain/sales/sales-order-write-model'
import { isQuoteExpired, quoteDateToYmd, quoteStatusMoveRefused, quoteYmdToDate, validateQuoteInput } from '@/lib/domain/sales/sales-quote'
import { quoteTodayYmd } from '@/lib/sales-quote-clock'
import { QUOTE_ACTION_REFUSAL, assertNotQuoteUnderLock } from '@/lib/domain/sales/sales-quote-guard'
import { filterableCustomFields, resolveCustomFieldListFilter, type FilterableCustomField } from '@/lib/custom-fields/filter'
import { loadActiveDefinitions } from '@/lib/custom-fields/values-service'

const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

function roundDecimalNumber(value: DecimalInput, precision: number): number {
  return roundQuantity(value, precision).toNumber()
}

function divideRoundedNumber(value: DecimalInput, divisor: DecimalInput, precision: number): number {
  return roundDecimalNumber(toDecimal(value).div(toDecimal(divisor)), precision)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SoStatus =
  | 'DRAFT' | 'PENDING_PAYMENT' | 'ON_HOLD'
  | 'PROCESSING' | 'ALLOCATED' | 'PICKING' | 'PACKING'
  | 'SHIPPED' | 'COMPLETED' | 'DELIVERED'
  | 'CANCELLED'

export type SoLineRow = {
  id: string
  /** The line sold a gift card (null: nobody said). */
  giftCard?: boolean | null
  /** Per-unit customs value override mirrored from WooCommerce (`_wc_label_customs_unit_value`), order currency, as a decimal string; null when none. Read-only. */
  wcCustomsUnitValue?: string | null
  productId: string | null
  sku: string
  imageUrl: string | null
  description: string
  /** The customer's own wording, only where it differs from `description` (an order not in English). */
  customerDescription?: string | null
  productType: ProductType | null
  oversellAllowed: boolean
  qty: number
  unitPriceForeign: number  // original price before discount
  unitPriceBase: number
  discountStr: string | null
  discountAmount: number
  taxForeign: number
  taxBase: number
  totalForeign: number
  totalBase: number
  cogsBase: number | null
  /** Per-line tax rate id (resolved from product category + destination). */
  taxRateId: string | null
  /** Per-line effective rate percentage (0..1). Falls back to null if no per-line rate. */
  taxRatePercent: number | null
  /** Short label for the rate (e.g. "REDUCED 5%"). Null when no per-line rate. */
  taxRateName: string | null
  /** The refund this line is the replacement for (an exchange recorded during a return), or null for an ordinary line. */
  exchangeForRefundId: string | null
}

export type SoRow = {
  id: string
  externalOrderId: string | null
  externalOrderNumber: string | null
  orderNumber: string | null
  displayOrderNumber: string
  sourceLabel: string
  hasExternalSource: boolean
  externalOrderDate: string | null
  status: SoStatus
  /// Hidden from the default operational list by data retention; still searchable and still counted by reports.
  archived: boolean
  /// o3d-ngmt.16: a quotation (a draft with the flag). Never true for a storefront order.
  isQuote: boolean
  /// The last day the quote's prices stand (YYYY-MM-DD); kept after the quote is converted.
  quoteValidUntil: string | null
  /// When the quote was last queued to the customer by email.
  quoteSentAt: string | null
  /// Set by the list / detail reads: the quote's validity date has passed. Always false for an order that is not a quote.
  quoteExpired: boolean
  refundStatus: 'NONE' | 'PARTIAL' | 'FULL'
  /// Whether an invoice exists for the order (orthogonal to `status`; a cancelled order keeps it). lib/domain/sales/invoicing-state.ts.
  invoicingState: InvoicingState
  /// o3d-e1yb [wdraw]: set while an EU withdrawal request holds this order.
  withdrawalHoldAt: string | null
  /// The withdrawal request was approved (the hold marker above can outlive the approval when the order could not be cancelled).
  withdrawalApproved: boolean
  /// o3d-rbyg r4: WHICH request the hold is — carried to the release so the button cannot clear a
  /// newer one filed since this page was drawn. Advances per new submission.
  withdrawalHoldGeneration: number
  currency: string
  fxRateToBase: number
  customerName: string | null
  customerEmail: string | null
  subtotalForeign: number
  storeCreditForeign: number
  shippingService: string | null
  shippingForeign: number
  taxRateName: string | null
  taxRatePercent: number | null
  taxForeign: number
  pricesIncludeVat: boolean
  /** Whether the stored unit prices and discounts include VAT (storedAmountsIncludeVat): a WooCommerce order is net whatever `pricesIncludeVat` says. */
  amountsIncludeVat: boolean
  /** Decimal places of the order's currency (the refund dialog's rounding unit). */
  currencyMinorUnits: number
  totalForeign: number
  totalBase: number
  shipFromWarehouseId: string | null
  shipFromWarehouseName: string | null
  expectedDelivery: string | null
  salesRep: string | null
  trackingNumber: string | null
  shippedAt: string | null
  discountStr: string | null
  discountAmount: number
  invoiceNumber: string | null
  invoicedAt: string | null
  accountingInvoiceId: string | null
  paidAt: string | null
  /** An imported shop order with no payment recorded yet: reserved but not ready to fulfil (lib/domain/sales/awaiting-payment.ts). Shown as "Awaiting payment". */
  awaitingPayment: boolean
  /** o3d-cdhl: the part of the payment the accounting ledger no longer holds (order currency), or null. */
  paymentRemovedForeign: number | null
  notes: string | null
  internalNotes: string | null
  shippingCountryCode: string | null
  paymentMethodTitle: string | null
  externalCreatedAt: string | null
  createdAt: string
  lineCount: number
  cogsBase: number | null
  profitMarginPercent: number | null
  /** True when the caller lacks inventory.prices (Warehouse, Read-only): COGS and margin (order and lines) are withheld (null) on the server. */
  costsHidden: boolean
  /** Cached live WMS order status (sales-list chip); null when none/disabled. */
  wmsStatus: WmsOrderStatusView | null
  /** Outbound WMS dispatch-push state (sales-list chip); null when never pushed. */
  wmsPush: { state: string; lastError: string | null } | null
  /** Statuses of the order's shipments, oldest first (drives the fulfilment summary on the status badge). */
  shipmentStatuses: string[]
  /** Units still owed (ordered - refunded - shipped); computed only when every parcel is SHIPPED on an order still in ALLOCATED/PICKING/PACKING, else null. */
  shipmentOutstandingQty: number | null
}

/** What WooCommerce reported for duty and tax on this order, mirrored as stored and shown read-only. Decimal amounts are strings in the ORDER currency. */
export type WooDutyTaxMirror = {
  iossNumber: string | null
  deliveryTerm: string | null
  dutyComponent: string | null
  taxComponent: string | null
  handlingComponent: string | null
}

export type SoDetail = SoRow & {
  /** The order's language from the shop ("de"); null or "en" reads as English. */
  language?: string | null
  /** True for an order that came from a storefront: it has a link that was not joined by hand. */
  shopOrder: boolean
  /** Something is dispatched and units are still to send: the refund dialog asks whether the goods came back (see refund-partly-shipped.ts). */
  partlyShipped?: boolean
  /** Unshipped, invoice posted, and only a refund made in IMS lets it be cancelled (see `readRefundBeforeCancel`). */
  refundBeforeCancel?: boolean
  /** For the refund dialog's figure with VAT on a refund that takes the last of the order (`closingGross`); null where nothing is absorbed. */
  refundClosing?: RefundClosingFacts | null
  /** The NET shipping charge still left to refund (order currency), which the refund dialog offers (see `refundLeftToOffer`). */
  refundShippingLeft?: number
  /** Marked fully refunded with this much NET still left (order currency); 0 otherwise. */
  refundAmountLeft?: number
  /** An order paid partly with store credit: what a refund may still pay in money, and why the credit is not counted where it is not. */
  refundMoney?: { creditForeign: number; moneyLeftForeign: number; notCounted: string | null } | null
  /** A refund on the order is saved but its accounting is not booked yet: the order cannot be marked as shipped. */
  refundWaitingAccounting?: boolean
  /** Set while a WooCommerce cancellation or withdrawal on this hand-linked order is open: the order is held from the warehouse until an operator marks it handled. */
  handLinkedStatusHold?: { detail: string; kind: string; inWarehouse: boolean } | null
  /** The duty/tax results mirrored from WooCommerce; null when the order carries none of them. */
  wooDutyTax?: WooDutyTaxMirror | null
  /** The linked customer, so the edit form can pre-select it. */
  customerId: string | null
  /** The order's version as loaded: the edit form sends it back and the edit is refused if the order moved since. */
  updatedAt: string
  /** The discount's tax by line rate when the order was priced with the apportionment on; null otherwise (the header-rate treatment). */
  discountTaxSplit: DiscountTaxSplitEntry[] | null
  billingAddress: unknown
  shippingAddress: unknown
  lines: SoLineRow[]
  refunds: {
    id: string
    creditNoteNumber: string | null
    reason: string | null
    /** The structured return reason's name (Settings), when one was picked or mapped. */
    returnReasonName: string | null
    totalForeign: number
    totalBase: number
    accountingRetryRequired: boolean
    refundedAt: string
    payments: PaymentRow[]
    lines: {
      id: string
      salesOrderLineId: string | null
      productId: string | null
      description: string
      qty: number
      /** Returned units a return case paid back with this row: not its quantity, but no longer refundable. */
      paidUnits?: number
      unitPriceForeign: number
      totalForeign: number
      totalBase: number
      lineKind: string | null
      /** On a discount reversal of an apportioned order: the rate whose share it reverses ('' = a line with no rate id). */
      discountTaxRateId: string | null
      /** The net the credit note carries for this line (its base column on a base-currency order, else its foreign one). */
      postedNet: number
      /** The rate of the tax code the line posts under (its persisted snapshot), or null when that code cannot be priced. */
      vatRate: number | null
      /** True when no rate was stored with the refund line (an older refund) and `vatRate` was priced from the current tax table. */
      vatRateEstimated: boolean
    }[]
  }[]
  payments: PaymentRow[]
  /**
   * Whether the LEDGER agrees this order is settled (o3d-lgo.15). paidAt and the local payment rows only
   * say IMS was told money arrived; registering it against the ledger invoice is a separate sync that can
   * fail, be cancelled, or never have been queued — and the UI showed an unconditional green "Paid" over
   * all three.
   */
  settlement: SettlementVerdict
  /**
   * True when the order may be closed WITHOUT a refund (partly shipped, its accounting invoice voided or deleted; see
   * lib/domain/sales/no-refund-close.ts). Decided from an unlocked read to show the button; the action decides again under the lock.
   */
  noRefundClose?: boolean
}

export type SoLineInput = {
  productId: string
  sku: string
  description: string
  qty: number
  unitPriceForeign: number
  /**
   * Optional caller-supplied tax assertion used by import/API boundaries. The
   * action still computes persisted tax itself; when present, this value must
   * match the resolved tax rate and inclusive/exclusive pricing mode.
   */
  taxForeign?: number | null
  /**
   * Optional manual override of the tax rate for this line. When null/omitted
   * the server resolves a rate from the product's tax category + destination
   * country. When set, this rate is used verbatim.
   */
  taxRateId?: string | null
  /**
   * An EDIT only: the id of the saved order line this line continues. A continued line keeps its row (so the WooCommerce line item id a later storefront refund names, and every other link to it, survive the edit); a line
   * without one is matched to a saved line of the same product that nothing else claimed, and otherwise is a new line with no storefront id. Ignored by create.
   */
  orderLineId?: string
}

export type CreateSoInput = {
  externalOrderNumber?: string
  customerId?: string
  customerName: string
  customerEmail?: string
  billingAddress?: unknown
  shippingAddress?: unknown
  currency: string
  /** A GUARD, never a source: the rate a caller already checked. If the table rate resolved at write time is not exactly this, the order is refused and nothing is written. */
  expectedFxRate?: number
  shipFromWarehouseId?: string
  expectedDelivery?: string
  salesRep?: string
  notes?: string
  internalNotes?: string
  shippingService?: string
  shippingForeign?: number
  taxRateName?: string
  taxRateValue?: number
  /** "From the products" was PICKED in this edit (no `taxRateName`), as against nothing being picked. Only an edit of an order whose stored rate is no longer available asks. */
  shippingRateFromProducts?: boolean
  pricesIncludeVat?: boolean
  fees?: { description: string; amount: number }[]
  orderDiscountForeign?: number
  orderDiscountStr?: string
  lines: (SoLineInput & { discountStr?: string; discountAmount?: number })[]
  /**
   * When true, the order is saved as a DRAFT and is NOT queued for accounting
   * sync. Drafts remain editable until finalised (moved to PENDING_PAYMENT,
   * PROCESSING, etc.) at which point the accounting invoice is queued.
   */
  isDraft?: boolean
  /**
   * o3d-ngmt.16: save the draft as a QUOTATION. A quote is a draft with a flag, so it reserves nothing, is not allocated, invoiced or sent to the warehouse. Requires `isDraft` and a validity date (YYYY-MM-DD).
   * Editing a quote must repeat `isQuote: true`; an order cannot be turned into a quote.
   */
  isQuote?: boolean
  quoteValidUntil?: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function nextDocumentNumber(
  tx: Prisma.TransactionClient,
  params: { key: string; prefix: string; date?: Date },
): Promise<string> {
  const date = params.date ?? new Date()
  const year = date.getFullYear()
  const counterKey = `document_counter:${params.key}:${year}`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${counterKey}))`
  const row = await tx.setting.findUnique({
    where: { key: counterKey },
    select: { value: true },
  })
  const current = row?.value
    ? Number.parseInt(row.value, 10)
    : await getExistingDocumentNumberMax(tx, params.key, `${params.prefix}${year}-`)
  const next = Number.isFinite(current) && current >= 0 ? current + 1 : 1
  await tx.setting.upsert({
    where: { key: counterKey },
    create: { key: counterKey, value: String(next) },
    update: { value: String(next) },
  })
  return `${params.prefix}${year}-${String(next).padStart(5, '0')}`
}

async function getExistingDocumentNumberMax(
  tx: Prisma.TransactionClient,
  key: string,
  prefix: string,
): Promise<number> {
  const parseSuffix = (value: string | null): number => {
    if (!value?.startsWith(prefix)) return 0
    const suffix = value.slice(prefix.length)
    return /^\d+$/.test(suffix) ? Number.parseInt(suffix, 10) : 0
  }
  if (key === 'invoice') {
    const rows = await tx.salesOrder.findMany({
      where: { invoiceNumber: { startsWith: prefix } },
      select: { invoiceNumber: true },
    })
    return rows.reduce((max, row) => Math.max(max, parseSuffix(row.invoiceNumber)), 0)
  }
  if (key === 'credit_note') {
    // Numbering: deliberately includes soft-deleted refunds, so a deleted credit note's number is never reused.
    const rows = await tx.salesOrderRefund.findMany({
      where: { creditNoteNumber: { startsWith: prefix } },
      select: { creditNoteNumber: true },
    })
    return rows.reduce((max, row) => Math.max(max, parseSuffix(row.creditNoteNumber)), 0)
  }
  return 0
}

async function refreshDraftOrderFxAtFinalization(
  orderId: string,
  asOf: Date,
): Promise<void> {
  const baseCurrency = await getBaseCurrencyCode()
  await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const order = await tx.salesOrder.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        currency: true,
        subtotalForeign: true,
        shippingForeign: true,
        taxForeign: true,
        totalForeign: true,
        lines: {
          select: {
            id: true,
            unitPriceForeign: true,
            totalForeign: true,
            taxForeign: true,
          },
        },
      },
    })
    if (!order || order.status !== 'DRAFT') return
    const fxRate = await resolveFxRateToBase(tx, order.currency, baseCurrency, asOf)
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        fxRateToBase: fxRate,
        subtotalBase: divideRoundedNumber(order.subtotalForeign, fxRate, 4),
        shippingBase: divideRoundedNumber(order.shippingForeign, fxRate, 4),
        taxBase: divideRoundedNumber(order.taxForeign, fxRate, 4),
        totalBase: divideRoundedNumber(order.totalForeign, fxRate, 4),
      },
    })
    for (const line of order.lines) {
      await tx.salesOrderLine.update({
        where: { id: line.id },
        data: {
          unitPriceBase: divideRoundedNumber(line.unitPriceForeign, fxRate, 6),
          taxBase: divideRoundedNumber(line.taxForeign, fxRate, 4),
          totalBase: divideRoundedNumber(line.totalForeign, fxRate, 4),
        },
      })
    }
  }, STOCK_TX_OPTIONS)
}

const SO_SELECT = {
  id: true,
  archived: true,
  isQuote: true,
  quoteValidUntil: true,
  quoteSentAt: true,
  externalOrderNumber: true,
  shoppingLinks: {
    select: { connector: true, externalOrderId: true, handLinked: true },
    orderBy: { createdAt: 'asc' },
    take: 1,
  },
  orderNumber: true,
  status: true,
  refundStatus: true,
  invoicingState: true,
  withdrawalHoldAt: true,
  withdrawalApprovedAt: true,
  withdrawalHoldGeneration: true,
  currency: true,
  fxRateToBase: true,
  customerName: true,
  customerEmail: true,
  subtotalForeign: true,
  storeCreditForeign: true,
  shippingService: true,
  shippingForeign: true,
  taxRateName: true,
  taxRatePercent: true,
  taxForeign: true,
  pricesIncludeVat: true,
  totalForeign: true,
  totalBase: true,
  shipFromWarehouseId: true,
  shipFromWarehouse: { select: { name: true } },
  expectedDelivery: true,
  salesRep: true,
  trackingNumber: true,
  shippedAt: true,
  discountStr: true,
  discountAmount: true,
  invoiceNumber: true,
  invoicedAt: true,
  accountingInvoiceId: true,
  paidAt: true,
  paymentRemovedForeign: true,
  notes: true,
  internalNotes: true,
  shippingAddress: true,
  paymentMethodTitle: true,
  externalCreatedAt: true,
  createdAt: true,
  wmsOrderStatus: {
    select: {
      connector: true,
      connectorLabel: true,
      externalOrderId: true,
      externalOrderNumber: true,
      status: true,
      statusLabel: true,
      isSplit: true,
      partCount: true,
      isMerged: true,
      mergedOrderNumbers: true,
      deepLinkUrl: true,
      trackingNumber: true,
      carrier: true,
    },
  },
  wmsOrderPush: { select: { state: true, lastError: true, connector: true, attempts: true, dispatchedCallFloor: true, externalOrderId: true } },
  // Fulfilment summary (status badge): statuses only, no new state.
  shipments: { where: { releaseOnly: false }, select: { status: true }, orderBy: { createdAt: 'asc' } },
  // `shoppingLinks` above is only the oldest link; any later imported one still makes the order a shop order (awaiting-payment.ts).
  _count: { select: { lines: true, shoppingLinks: { where: { handLinked: false } } } },
  // What the margin's revenue basis reads (order-margin.ts).
  taxBase: true,
  shippingBase: true,
  storeCreditAssessment: true,
  lines: { select: { cogsBase: true, totalBase: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true } },
} as const

function mapSoRow(so: {
  id: string
  archived: boolean
  isQuote: boolean
  quoteValidUntil: Date | null
  quoteSentAt: Date | null
  externalOrderNumber: string | null
  shoppingLinks: { connector: string; externalOrderId: string; handLinked: boolean }[]
  orderNumber: string | null
  status: string
  refundStatus: string
  invoicingState: string
  withdrawalHoldAt: Date | null
  withdrawalApprovedAt: Date | null
  withdrawalHoldGeneration: number
  currency: string
  fxRateToBase: DecimalInput
  customerName: string | null
  customerEmail: string | null
  subtotalForeign: unknown
  storeCreditForeign: unknown
  shippingService: string | null
  shippingForeign: unknown
  taxRateName: string | null
  taxRatePercent: unknown
  taxForeign: unknown
  pricesIncludeVat: boolean
  totalForeign: unknown
  totalBase: DecimalInput
  shipFromWarehouseId: string | null
  shipFromWarehouse: { name: string } | null
  expectedDelivery: Date | null
  salesRep: string | null
  trackingNumber: string | null
  shippedAt: Date | null
  discountStr: string | null
  discountAmount: unknown
  invoiceNumber: string | null
  invoicedAt: Date | null
  accountingInvoiceId: string | null
  paidAt: Date | null
  paymentRemovedForeign?: unknown
  notes: string | null
  internalNotes: string | null
  shippingAddress: unknown
  paymentMethodTitle: string | null
  externalCreatedAt: Date | null
  createdAt: Date
  _count: { lines: number; shoppingLinks: number }
  taxBase: DecimalInput
  shippingBase: DecimalInput | null
  storeCreditAssessment: unknown
  lines: Array<FigureOrder['lines'][number] & { cogsBase: unknown }>
  wmsOrderStatus: {
    connector: string
    connectorLabel: string
    externalOrderId: string
    externalOrderNumber: string
    status: string
    statusLabel: string
    isSplit: boolean
    partCount: number | null
    isMerged: boolean
    mergedOrderNumbers: string[]
    deepLinkUrl: string | null
    trackingNumber: string | null
    carrier: string | null
  } | null
  wmsOrderPush: { state: string; lastError: string | null; connector?: string; attempts?: number; dispatchedCallFloor?: number; externalOrderId?: string | null } | null
  shipments?: { status: string }[]
}): SoRow {
  const lineCogs = so.lines.map((l) => l.cogsBase != null ? Number(l.cogsBase) : null)
  const hasAnyCogs = lineCogs.some((c) => c !== null)
  const cogsBase = hasAnyCogs ? lineCogs.reduce((s: number, c) => s + (c ?? 0), 0) : null
  const profitMarginPercent = orderMarginPercent(so, cogsBase)
  const externalLink = so.shoppingLinks[0] ?? null
  const hasExternalSource = !!externalLink
  const wms = so.wmsOrderStatus
  return {
    id: so.id,
    shipmentStatuses: (so.shipments ?? []).map((sh) => sh.status),
    shipmentOutstandingQty: null,
    wmsPush: so.wmsOrderPush
      ? (so.wmsOrderPush.connector !== undefined && wmsPushIsPreCutover(
        { state: so.wmsOrderPush.state, attempts: so.wmsOrderPush.attempts ?? 0, dispatchedCallFloor: so.wmsOrderPush.dispatchedCallFloor ?? 0, externalOrderId: so.wmsOrderPush.externalOrderId ?? null },
        { paidAt: so.paidAt },
        wmsCreateObligationFloor(so.wmsOrderPush.connector),
      )
        ? { state: WMS_PRE_CUTOVER_PUSH_STATE, lastError: WMS_PRE_CUTOVER_NOTICE }
        : { state: so.wmsOrderPush.state, lastError: so.wmsOrderPush.lastError })
      : null,
    wmsStatus: wms
      ? {
          connectorLabel: wms.connectorLabel,
          externalOrderId: wms.externalOrderId,
          externalOrderNumber: wms.externalOrderNumber,
          status: wms.status,
          statusLabel: wms.statusLabel,
          isSplit: wms.isSplit,
          partCount: wms.partCount,
          isMerged: wms.isMerged,
          mergedOrderNumbers: wms.mergedOrderNumbers,
          deepLinkUrl: wms.deepLinkUrl,
          tracking: wms.trackingNumber || wms.carrier
            ? [{ trackingNumber: wms.trackingNumber, carrier: wms.carrier, despatchedAt: null }]
            : [],
        }
      : null,
    externalOrderId: externalLink?.externalOrderId ?? null,
    externalOrderNumber: so.externalOrderNumber,
    orderNumber: so.orderNumber,
    displayOrderNumber: so.orderNumber ?? so.externalOrderNumber ?? so.id.slice(0, 8),
    sourceLabel: hasExternalSource ? 'Store' : 'Manual',
    hasExternalSource,
    externalOrderDate: so.externalCreatedAt?.toISOString() ?? null,
    status: so.status as SoStatus,
    archived: so.archived,
    isQuote: so.isQuote,
    quoteValidUntil: quoteDateToYmd(so.quoteValidUntil),
    quoteSentAt: so.quoteSentAt?.toISOString() ?? null,
    quoteExpired: false,
    refundStatus: so.refundStatus as 'NONE' | 'PARTIAL' | 'FULL',
    invoicingState: so.invoicingState as InvoicingState,
    withdrawalHoldAt: so.withdrawalHoldAt ? so.withdrawalHoldAt.toISOString() : null,
    withdrawalApproved: Boolean(so.withdrawalApprovedAt),
    withdrawalHoldGeneration: so.withdrawalHoldGeneration,
    currency: so.currency,
    fxRateToBase: Number(so.fxRateToBase),
    customerName: so.customerName,
    customerEmail: so.customerEmail,
    subtotalForeign: Number(so.subtotalForeign),
    storeCreditForeign: Number(so.storeCreditForeign ?? 0),
    shippingService: so.shippingService,
    shippingForeign: Number(so.shippingForeign),
    taxRateName: so.taxRateName,
    taxRatePercent: so.taxRatePercent != null ? Number(so.taxRatePercent) : null,
    taxForeign: Number(so.taxForeign),
    pricesIncludeVat: !!so.pricesIncludeVat,
    // The basis the STORED amounts (unit prices, discount) are in: what the order page, the PDFs and the refund dialog read, never the display flag above.
    amountsIncludeVat: storedAmountsIncludeVat(so),
    currencyMinorUnits: currencyMinorUnits(so.currency),
    totalForeign: Number(so.totalForeign),
    totalBase: Number(so.totalBase),
    shipFromWarehouseId: so.shipFromWarehouseId,
    shipFromWarehouseName: so.shipFromWarehouse?.name ?? null,
    expectedDelivery: so.expectedDelivery?.toISOString() ?? null,
    salesRep: so.salesRep,
    trackingNumber: so.trackingNumber,
    shippedAt: so.shippedAt?.toISOString() ?? null,
    discountStr: so.discountStr,
    discountAmount: Number(so.discountAmount),
    invoiceNumber: so.invoiceNumber,
    invoicedAt: so.invoicedAt?.toISOString() ?? null,
    accountingInvoiceId: so.accountingInvoiceId,
    paidAt: so.paidAt?.toISOString() ?? null,
    awaitingPayment: isAwaitingShopPayment({ paidAt: so.paidAt, status: so.status, shopImported: so._count.shoppingLinks > 0 }),
    paymentRemovedForeign: so.paymentRemovedForeign == null ? null : Number(so.paymentRemovedForeign),
    notes: so.notes,
    internalNotes: so.internalNotes,
    shippingCountryCode: toIsoCountryCode((so.shippingAddress as Record<string, string> | null)?.country) ?? null,
    paymentMethodTitle: so.paymentMethodTitle,
    externalCreatedAt: so.externalCreatedAt?.toISOString() ?? null,
    createdAt: so.createdAt.toISOString(),
    lineCount: so._count.lines,
    cogsBase,
    profitMarginPercent,
    costsHidden: false,
  }
}

function mapLine(l: {
  id: string
  wcCustomsUnitValue?: { toString(): string } | null
  productId: string | null
  sku: string | null
  description: string
  customerDescription?: string | null
  qty: unknown
  unitPriceForeign: unknown
  unitPriceBase: unknown
  discountStr: string | null
  discountAmount: unknown
  taxForeign: unknown
  taxBase: unknown
  totalForeign: unknown
  totalBase: unknown
  cogsBase: unknown
  taxRateId?: string | null
  exchangeForRefundId?: string | null
  giftCard?: boolean | null
  taxRate?: { id: string; name: string; rate: unknown; taxCategory?: string } | null
  product?: { imageUrl: string | null; type?: ProductType; oversellAllowed?: boolean; parent?: { imageUrl: string | null } | null } | null
}): SoLineRow {
  return {
    id: l.id,
    wcCustomsUnitValue: l.wcCustomsUnitValue == null ? null : l.wcCustomsUnitValue.toString(),
    productId: l.productId,
    sku: l.sku ?? '',
    imageUrl: l.product?.imageUrl ?? l.product?.parent?.imageUrl ?? null,
    description: l.description,
    ...(l.customerDescription ? { customerDescription: l.customerDescription } : {}),
    productType: l.product?.type ?? null,
    oversellAllowed: l.product?.oversellAllowed ?? false,
    qty: Number(l.qty),
    unitPriceForeign: Number(l.unitPriceForeign),
    unitPriceBase: Number(l.unitPriceBase),
    discountStr: l.discountStr ?? null,
    discountAmount: Number(l.discountAmount ?? 0),
    taxForeign: Number(l.taxForeign),
    taxBase: Number(l.taxBase),
    totalForeign: Number(l.totalForeign),
    totalBase: Number(l.totalBase),
    cogsBase: l.cogsBase != null ? Number(l.cogsBase) : null,
    taxRateId: l.taxRateId ?? l.taxRate?.id ?? null,
    taxRatePercent: l.taxRate?.rate != null ? Number(l.taxRate.rate) : null,
    taxRateName: l.taxRate?.name ?? null,
    exchangeForRefundId: l.exchangeForRefundId ?? null,
    giftCard: l.giftCard ?? null,
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export type SoListParams = {
  q?: string
  /** Comma-separated string (from the URL) or a list. Unknown values are ignored. */
  status?: string | string[]
  /** Invoicing state picks, comma-separated or a list (NOT_INVOICED, PARTIALLY_INVOICED, FULLY_INVOICED). Unknown values are ignored. */
  invoicing?: string | string[]
  page?: number | string
  /** Include COMPLETED / DELIVERED in the default view. */
  showCompleted?: boolean
  /** Include archived orders in the default view. */
  includeArchived?: boolean
  /** The Quotes tab: only quotations (drafts carrying the quote flag). */
  quotes?: boolean
  /** Filter by a custom field (a dropdown or yes / no field): its key and the chosen value. Unknown keys and values are ignored. */
  customFieldKey?: string
  customFieldValue?: string
  /** Sort column and direction from the address (SO_SORT_FIELDS); anything else means newest first. */
  sort?: string
  dir?: string
}

export type SoListResult = ListPage & {
  /** The custom fields the list can be filtered by (dropdown and yes / no fields), and the filter currently applied. */
  customFieldFilters: FilterableCustomField[]
  appliedCustomField: { key: string; value: string } | null
  rows: SoRow[]
  /** What the current view is hiding by default; search and explicit status picks lift it. */
  hides: SoListHidden
  /** How many orders those hidden groups hold, so the page can say "N completed orders hidden". */
  hiddenCompletedCount: number
  hiddenArchivedCount: number
  /** The search text was too short for a substring search; only exact order numbers matched. */
  queryTooShort: boolean
}

/**
 * One page of sales orders, searched and filtered IN THE DATABASE across every order.
 * A search covers order number, external order number, customer name and email, tracking number
 * and line SKU, and always includes completed and archived orders.
 */
/** No margin while an order is partly shipped, as on the order page: its cost is that of the units sent, its revenue the whole order's. */
async function withholdPartlyShippedMargin(row: SoRow): Promise<void> {
  if (row.profitMarginPercent === null || !row.shipmentStatuses.includes('SHIPPED')) return
  if (await isOrderPartlyShipped(db, row.id)) row.profitMarginPercent = null
}

/** The fulfilment chip needs the order's remaining quantity only when every parcel has left yet the order has not advanced. */
async function attachShipmentOutstanding(row: SoRow): Promise<void> {
  if (!['ALLOCATED', 'PICKING', 'PACKING'].includes(row.status) && !FINISH_THROUGH_ALLOCATED_STATUSES.has(row.status)) return
  if (row.shipmentStatuses.some((st) => st !== 'SHIPPED')) return
  if (row.shipmentStatuses.length === 0) {
    // No parcel at all: nothing is owed only where the refunds took every unit that could ship.
    if (row.refundStatus === 'PARTIAL' && (await findNothingToShipOrderIds(db, { id: row.id })).length > 0) row.shipmentOutstandingQty = 0
    return
  }
  const shortfall = await findOrderShipmentShortfall(db, row.id)
  row.shipmentOutstandingQty = (shortfall ?? []).reduce((sum, l) => sum + l.outstandingQty, 0)
}

/** COGS and margin are the landed supplier cost in disguise (line COGS / qty = unit cost): withheld from roles without inventory.prices. */
function withholdSoRowCosts<T extends SoRow>(row: T): T {
  return { ...row, cogsBase: null, profitMarginPercent: null, costsHidden: true }
}

export async function getSalesOrders(params: SoListParams = {}): Promise<SoListResult> {
  const session = await requireInternalUser()
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const customFieldDefinitions = await loadActiveDefinitions(db, 'SALES_ORDER')
  const customFieldFilter = resolveCustomFieldListFilter(customFieldDefinitions, params.customFieldKey, params.customFieldValue)
  const filter: SoListFilter = {
    q: normaliseListQuery(params.q),
    statuses: normaliseStatuses(params.status, SO_STATUSES),
    invoicing: normaliseStatuses(params.invoicing, SO_INVOICING_FILTERS),
    showCompleted: params.showCompleted === true,
    includeArchived: params.includeArchived === true,
    quotesOnly: params.quotes === true,
    ...(customFieldFilter ? { customField: customFieldFilter } : {}),
  }
  const where = buildSalesOrderListWhere(filter)
  const hides = soListHides(filter)
  const pageSize = ORDER_LIST_PAGE_SIZE
  const requestedPage = normalisePage(params.page)
  const [total, hiddenCompletedCount, hiddenArchivedCount] = await Promise.all([
    db.salesOrder.count({ where }),
    // Disjoint groups: archived orders are counted as archived, everything else hidden as completed.
    hides.completed
      ? db.salesOrder.count({
          where: { status: { in: [...SO_COMPLETED_STATUSES] }, ...(hides.archived ? { archived: { not: true } } : {}) },
        })
      : Promise.resolve(0),
    hides.archived ? db.salesOrder.count({ where: { archived: true } }) : Promise.resolve(0),
  ])
  const page = Math.min(requestedPage, buildListPage(1, pageSize, total).pageCount)
  const [orders, pluginState] = await Promise.all([
    db.salesOrder.findMany({
      where,
      select: SO_SELECT,
      orderBy: buildSalesOrderListOrderBy(normaliseSoSort(params.sort, params.dir)),
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    getIntegrationPluginState(),
  ])
  // Round 10, Codex HIGH 1 — `null` on a contradictory enabled set too, which clears every cached
  // chip. Showing a chip attributed to a guessed connector is worse than showing none.
  const activeWmsConnector = enabledWmsConnectorId(pluginState)
  const rows = orders.map((order) => {
    const row = canSeeCosts ? mapSoRow(order) : withholdSoRowCosts(mapSoRow(order))
    // Only surface a cached chip from the currently-active WMS connector, so
    // disabling/switching the connector clears stale chips (matching the live
    // detail view, which returns null when no WMS connector is enabled).
    if (row.wmsStatus && order.wmsOrderStatus?.connector !== activeWmsConnector) {
      row.wmsStatus = null
    }
    return row
  })
  await Promise.all(rows.map(attachShipmentOutstanding))
  await Promise.all(rows.map(withholdPartlyShippedMargin))
  const quoteToday = await quoteTodayYmd()
  for (const row of rows) row.quoteExpired = isQuoteExpired(row, quoteToday)
  return {
    ...buildListPage(page, pageSize, total), rows, hides, hiddenCompletedCount, hiddenArchivedCount, queryTooShort: isShortListQuery(filter.q),
    customFieldFilters: filterableCustomFields(customFieldDefinitions),
    appliedCustomField: customFieldFilter ? { key: params.customFieldKey!, value: params.customFieldValue! } : null,
  }
}

/**
 * What IMS claims has been RECEIVED against the order invoice, in the order currency — the figure the
 * ledger has to match.
 *
 * Not simply the order total: an order can be part-paid, and a part payment the ledger registered in
 * full is perfectly consistent. Refund payments are excluded — they settle a credit note, not this
 * invoice — as are payments in some other currency, which cannot be summed with these.
 */
/** `Math.min` for two money figures, without the conversion `Math.min` would force (o3d-4ozd). */
function lesserOf(a: Decimal, b: Decimal): Decimal {
  return compareDecimal(a, b) <= 0 ? a : b
}

/**
 * WHAT IMS CLAIMS IT RECEIVED, EXACTLY (o3d-4ozd, Codex HIGH).
 *
 * This figure is one of the two operands of the settlement comparison — `settlementStatus` measures
 * the ledger's registrations against it, through a band derived from the order's own minor unit —
 * and it was built by summing `Payment.amount` as doubles and taking `Math.max` against a `Number`
 * of the stored total. `Payment.amount` and `SalesOrder.totalForeign` are both `Decimal(18, 4)`, and
 * above about 4.5e13 the spacing between neighbouring doubles exceeds the band: two figures a whole
 * minor unit apart arrive as one, and the exactness of the band decides nothing.
 *
 * So the sum stays in `Decimal` from the column to the comparison, and the caller converts nothing.
 */
function claimedReceivedForeign(so: {
  currency: string
  totalForeign: DecimalInput
  paidAt: Date | null
  payments: { refundId: string | null; amount: DecimalInput; currency: string }[]
}): Decimal {
  const local = so.payments
    .filter((p) => !p.refundId && p.currency === so.currency)
    .reduce<Decimal>((sum, p) => addMoney(sum, p.amount), toDecimal(0))
  // An imported paid order (WooCommerce) has paidAt but NO local payment rows — its receipt was never
  // recorded as a Payment. Paid-in-full is then the claim, and the order total is its size.
  if (!so.paidAt) return local
  const stated = toDecimal(so.totalForeign)
  return compareDecimal(local, stated) >= 0 ? local : stated
}

export async function getSalesOrder(id: string): Promise<SoDetail | null> {
  const session = await requireInternalUser()
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  const so = await db.salesOrder.findUnique({
    where: { id },
    select: {
      ...SO_SELECT,
      // What is left to refund is measured without VAT (refundLeftToOffer).
      taxBase: true,
      storeCreditAssessment: true,
      customerId: true,
      updatedAt: true,
      discountTaxSplit: true,
      billingAddress: true,
      shippingAddress: true,
      iossNumber: true,
      deliveryTerm: true,
      language: true,
      wclcDutyComponent: true,
      wclcTaxComponent: true,
      wclcHandlingComponent: true,
      lines: {
        select: {
          wcCustomsUnitValue: true,
          id: true, productId: true, sku: true, description: true, customerDescription: true,
          qty: true, unitPriceForeign: true, unitPriceBase: true, discountStr: true, discountAmount: true,
          taxForeign: true, taxBase: true, totalForeign: true, totalBase: true,
          cogsBase: true,
          taxRateId: true,
          giftCard: true,
          externalLineItemId: true,
          wclcFeeKind: true,
          exchangeForRefundId: true,
          taxRate: { select: { id: true, name: true, rate: true, taxCategory: true, accountingTaxType: true, reverseCharge: true } },
          product: { select: { imageUrl: true, type: true, oversellAllowed: true, parent: { select: { imageUrl: true } } } },
        },
      },
      refunds: {
        where: { deletedAt: null },
        select: {
          id: true, creditNoteNumber: true, reason: true, returnReason: { select: { name: true } }, totalForeign: true, totalBase: true, refundedAt: true,
          accountingRetryRequired: true,
          totalsBasis: true,
          lines: {
            select: { id: true, salesOrderLineId: true, productId: true, description: true, qty: true, unitPriceForeign: true, totalForeign: true, totalBase: true, accountingTaxType: true, postedTaxRate: true, lineKind: true, discountTaxRateId: true, ...PAID_UNITS_SELECT },
          },
          payments: {
            select: { id: true, amount: true, currency: true, method: true, reference: true, notes: true, paidAt: true },
            orderBy: { paidAt: 'desc' },
          },
        },
        orderBy: { refundedAt: 'desc' },
      },
      payments: {
        select: { id: true, refundId: true, amount: true, currency: true, method: true, reference: true, notes: true, paidAt: true },
        orderBy: { paidAt: 'desc' },
      },
    },
  })
  if (!so) return null

  // THE LEDGER'S OWN VIEW of this order's receipts (o3d-lgo.15). Read alongside the order rather than
  // per payment row: the verdict is about the order's settlement as a whole, and one rejected payment
  // among several means the ledger still shows a balance.
  const activeConnector = await getActiveAccountingConnectorInfo().catch(() => null)
  const [paymentSyncEnabled, paymentSyncRows] = await Promise.all([
    // The TYPE's own posting mode, not just the connector flag: an installation that has payment sync
    // switched off expects no payment to post, and calling that a discrepancy would paint every paid
    // order permanently red for a setting someone chose on purpose.
    // o3d-j625 r4 (SWEEP 1): asked OF the connector read on the line above, not re-resolved — otherwise the
    // verdict and the rows it is judged against could be two different connectors'.
    (activeConnector ? isAccountingSyncTypeEnabledFor(activeConnector.id, 'INVOICE_PAYMENT') : Promise.resolve(false)).catch(() => false),
    loadInvoicePaymentSyncRows(so.id, activeConnector?.id ?? null, so.currency),
  ])
  const claimedForeign = claimedReceivedForeign(so)
  const settlement = settlementStatus({
    paidLocally: !!so.paidAt || claimedForeign.gt(0),
    syncEnabled: paymentSyncEnabled,
    documentPosted: !!so.accountingInvoiceId,
    // History first: a registration whose receipt was deleted, or one a later success overtook, describes
    // nothing that is still true — and worst-first would let it alarm over a settled invoice for ever.
    payment: aggregatePaymentSyncRows(
      effectivePaymentSyncRows(paymentSyncRows, {
        livePaymentIds: new Set(so.payments.map((p) => p.id)),
      }),
    ),
    // Compared against what the ledger's copy of the invoice was built at, capped by what IMS actually
    // claims to have received — a part payment fully registered is settled for its size.
    // o3d-4ozd: BOTH OPERANDS OF THE CAP ARE `Decimal`, and so is what leaves it.
    // `ledgerSalesInvoiceTotalForeign` has answered a `Decimal` since o3d-6abj and this call site was
    // still spending it on a `.toNumber()` so it could meet `claimedReceivedForeign` in `Math.min` —
    // which put the whole comparison back on doubles one line before the classifier's exact band.
    totalForeign: lesserOf(
      claimedForeign,
      ledgerSalesInvoiceTotalForeign({
        totalForeign: so.totalForeign,
        taxForeign: so.taxForeign,
        pricesIncludeVat: so.pricesIncludeVat,
        importedFromShop: so.shoppingLinks.length > 0,
      }),
    ),
    // o3d-6yho (3 of 3): the band that separates a part settlement from a full one is half one
    // minor unit of THIS order's currency, not a hard-coded half-penny.
    currency: so.currency,
  })

  // What each credit note line POSTS, from what is persisted and by the definitions the credit-note payload uses (credit-note-display.ts).
  const [baseCurrencyCode, accountingSettingsForCn, salesTaxRates, orderDefaultCn] = await Promise.all([
    getBaseCurrencyCode(),
    getAccountingSettings().catch(() => null),
    db.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }),
    so.taxRateName ? db.taxRate.findFirst({ where: { name: so.taxRateName, active: true }, select: { accountingTaxType: true } }) : Promise.resolve(null),
  ])
  const postedCodesForCn = await readPostedInvoiceTaxCodes(db, so.id, so.accountingInvoiceId)
  const creditFactsByRefund = new Map(so.refunds.map((r) => [r.id, creditNoteLineFacts({
    postedCodes: postedCodesForCn,
    orderCurrency: so.currency,
    baseCurrency: baseCurrencyCode,
    orderLines: so.lines,
    reverseChargeSalesTaxType: accountingSettingsForCn?.reverseChargeSalesTaxType,
    orderDefaultTaxType: orderDefaultCn?.accountingTaxType ?? null,
    taxRates: salesTaxRates,
    refundLines: r.lines,
  })]))

  const detailRow = mapSoRow(so)
  await attachShipmentOutstanding(detailRow)
  detailRow.quoteExpired = isQuoteExpired(detailRow, await quoteTodayYmd())

  const decimalText = (value: { toString(): string } | null | undefined) => (value == null ? null : value.toString())
  const wooDutyTax: WooDutyTaxMirror = {
    iossNumber: so.iossNumber,
    deliveryTerm: so.deliveryTerm,
    dutyComponent: decimalText(so.wclcDutyComponent),
    taxComponent: decimalText(so.wclcTaxComponent),
    handlingComponent: decimalText(so.wclcHandlingComponent),
  }
  const hasWooDutyTax = Object.values(wooDutyTax).some((v) => v !== null) || so.lines.some((l) => l.wcCustomsUnitValue != null)

  const closeRow = NO_REFUND_CLOSE_FROM_STATUSES.has(so.status)
    ? await db.salesOrder.findUnique({ where: { id }, select: NO_REFUND_CLOSE_ORDER_SELECT })
    : null
  const closeScopeDespatched = closeRow?.wmsOrderPush ? await wmsSentScopeDespatched(db, closeRow.wmsOrderPush, id) : false
  const noRefundClose = closeRow ? assessNoRefundClose(noRefundCloseFacts(closeRow, closeScopeDespatched)).eligible : false

  const handLinkedStatusHoldRow = await db.shoppingSyncLog.findFirst({ where: { ...wcHandLinkedStatusWhere(), entityId: so.id }, select: { errorMessage: true, payload: true } })
  const partlyShipped = await isOrderPartlyShipped(db, id)
  const refundBeforeCancel = await readRefundBeforeCancel(db, id)
  const refundLeft = refundLeftToOffer(so, so.refunds)
  // What the dialog needs to show the same figure with VAT as the writer for a refund that takes the last of the order. A scheme refund states its own, decided as the writer decides it.
  const refundClosing = (await resolveRefundScheme(db, id, await euVatSchemeSnapshotOn(accountingSettingsForCn))).treated ? null : await readRefundClosingFacts(db, id, so)
  const storeCredit = await readOrderStoreCredit(db, id)
  const refundWaitingAccounting = (await findWaitingRefund(db, id)) !== null

  return {
    shopOrder: so._count.shoppingLinks > 0,
    partlyShipped,
    refundBeforeCancel,
    refundShippingLeft: refundLeft.shipping,
    refundAmountLeft: refundLeft.amountLeft,
    refundClosing,
    refundMoney: storeCredit ? { creditForeign: storeCredit.credit.toNumber(), moneyLeftForeign: storeCredit.moneyLeft.toNumber(), notCounted: storeCredit.notCounted } : null,
    refundWaitingAccounting,
    ...(canSeeCosts ? detailRow : withholdSoRowCosts(detailRow)),
    handLinkedStatusHold: handLinkedStatusHoldRow
      ? { detail: handLinkedStatusHoldRow.errorMessage ?? '', kind: String((handLinkedStatusHoldRow.payload as { kind?: string } | null)?.kind ?? 'cancelled'), inWarehouse: (handLinkedStatusHoldRow.payload as { inWarehouse?: boolean } | null)?.inWarehouse === true }
      : null,
    wooDutyTax: hasWooDutyTax ? wooDutyTax : null,
    settlement,
    noRefundClose,
    customerId: so.customerId,
    language: so.language ?? null,
    updatedAt: so.updatedAt.toISOString(),
    discountTaxSplit: parseDiscountTaxSplit(so.discountTaxSplit),
    billingAddress: so.billingAddress,
    shippingAddress: so.shippingAddress,
    lines: so.lines.map((l) => (canSeeCosts ? mapLine(l) : { ...mapLine(l), cogsBase: null })),
    refunds: so.refunds.map((r) => ({
      id: r.id,
      creditNoteNumber: r.creditNoteNumber,
      reason: r.reason,
      returnReasonName: r.returnReason?.name ?? null,
      totalForeign: Number(r.totalForeign),
      totalBase: Number(r.totalBase),
      accountingRetryRequired: r.accountingRetryRequired,
      refundedAt: r.refundedAt.toISOString(),
      payments: (r.payments ?? []).map((p) => ({
        id: p.id, refundId: r.id, creditNoteNumber: r.creditNoteNumber,
        amount: Number(p.amount), currency: p.currency, method: p.method, reference: p.reference, notes: p.notes, paidAt: p.paidAt.toISOString(),
      })),
      lines: r.lines.map((rl, index) => ({
        id: rl.id,
        salesOrderLineId: rl.salesOrderLineId,
        productId: rl.productId,
        description: rl.description,
        qty: Number(rl.qty),
        paidUnits: paidUnitsOf(rl),
        unitPriceForeign: Number(rl.unitPriceForeign),
        totalForeign: Number(rl.totalForeign),
        totalBase: Number(rl.totalBase),
        lineKind: rl.lineKind,
        discountTaxRateId: rl.discountTaxRateId ?? null,
        postedNet: creditFactsByRefund.get(r.id)![index].postedNet,
        vatRate: creditFactsByRefund.get(r.id)![index].vatRate,
        vatRateEstimated: creditFactsByRefund.get(r.id)![index].vatRateEstimated,
      })),
    })),
    payments: so.payments.map((p) => ({
      id: p.id, refundId: p.refundId, creditNoteNumber: null,
      amount: Number(p.amount), currency: p.currency, method: p.method, reference: p.reference, notes: p.notes, paidAt: p.paidAt.toISOString(),
    })),
  }
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * `success: true` + `order` means the order is COMMITTED. Work that runs after the commit (stock allocation, the accounting queue, bookkeeping) can fail without un-creating it; each such failure
 * is named in `postCommitWarnings` (the order is still reported with its id) and no caller may treat a warning as a failed create. Callers MUST surface the warnings.
 */
export type CreateSalesOrderResult = { success: boolean; order?: SoRow; error?: string; postCommitWarnings?: string[] }

/**
 * THE SAVE / FINALISE TWIN OF THE INVOICE'S DISCOUNT PART CODES: whether a discounted order's per-rate split has a group the invoice could post on no tax code (discountSplitTaxCodeRefusal), read the way
 * queueSalesInvoiceForOrder reads it: each group's code is read from its rate NOW (refreshedDiscountSplit, so a rate mapped since the draft was saved counts), the order default code is the ACTIVE rate the
 * order names (the same lookup, or `known` when the caller already holds it), the reverse-charge swap is the accounting settings' one, and each group's code is discountSplitEntryTaxType, the function the
 * invoice's parts use. Null for an order with no split or no discount the invoice would post (a header-rate order asks nothing and reads nothing), and while accounting sync is off (no invoice is queued
 * then, so there is nothing to refuse; the same early return queueSalesInvoiceForOrder makes).
 */
async function discountSplitTaxCodeRefusalFor(
  reader: Pick<typeof db, 'taxRate'>,
  order: { discountAmount: DecimalInput | null; discountTaxSplit: unknown; taxRateName: string | null },
  context: 'live-save' | 'finalise',
  known?: { orderDefaultTaxType: string | null },
): Promise<string | null> {
  if (!(roundDecimalNumber(order.discountAmount ?? 0, 2) > 0)) return null
  const split = parseDiscountTaxSplit(order.discountTaxSplit)
  if (!split) return null
  const { syncEnabled, reverseChargeSalesTaxType } = await getAccountingSettings()
  if (!syncEnabled) return null
  const orderDefaultTaxType = known
    ? known.orderDefaultTaxType
    : order.taxRateName
      ? (await reader.taxRate.findFirst({ where: { name: order.taxRateName, active: true }, select: { accountingTaxType: true } }))?.accountingTaxType ?? null
      : null
  return discountSplitTaxCodeRefusal(await refreshedDiscountSplit(reader, split), { orderDefaultTaxType, reverseChargeSalesTaxType }, context)
}

/**
 * Everything a sales order's write needs that is READ rather than computed, then the pure builder: the table FX rate (a missing rate refuses), the lines' products (sellable only), each line's tax rate
 * (manual override, else the category / destination resolver, else the order default), the inclusive-prices-without-a-rate refusal and the caller's tax assertions. Shared by createSalesOrder and
 * updateSalesOrder so an edited draft is priced by the same path as a fresh one (no second pricing path). Writes nothing.
 */
async function prepareSalesOrderWrite(input: CreateSoInput, options?: { pinnedFxRate?: number; liveOrder?: boolean; manualOrder?: boolean; sentLineTaxType?: (taxRateId: string | null, current: string | null) => string | null; linesWithoutVat?: ReadonlySet<number>; continuedLines?: ReadonlyArray<{ giftCard: boolean | null; taxForeign: DecimalInput } | undefined> }) {
  // THE ORDER'S RATE IS THE TABLE RATE (owner ruling 2026-10-25, one rate). There is no typed rate: a foreign order is priced by the central lookup at the moment it is created
  // (end-of-day rule inside getFxRateToBase), and a missing rate REFUSES the order ("Missing <base> FX rate for <cur> on or before <date>"); it is never read as 1:1. The base currency is 1.
  // A CONFIRMED order's edit pins the rate the order was booked at (its invoice, its payment and its base-currency figures were made at it): `pinnedFxRate` replaces the lookup and the form's expected-rate check.
  const fxRate = options?.pinnedFxRate ?? await resolveFxRateToBase(db, input.currency, await getBaseCurrencyCode(), new Date())
  if (options?.pinnedFxRate === undefined && input.expectedFxRate !== undefined && input.expectedFxRate !== fxRate) return { ok: false as const, error: `FX_RATE_CHANGED: the ${input.currency} table rate moved from ${input.expectedFxRate} to ${fxRate} since it was checked; nothing was written` }
  const inclVat = !!input.pricesIncludeVat
  // --- Tax category resolution ---------------------------------------
  // Load each line's product category + the order default rate so we can
  // resolve a per-line VAT rate via `(destCountry, category, SALES)`.
  // Manual overrides (input.lines[i].taxRateId) skip the resolver and use
  // the rate row directly.
  const destCountry = await salesOrderDestinationCountry(input.shippingAddress, input.billingAddress)

  const productIds = Array.from(new Set(input.lines.map((l) => l.productId).filter(Boolean)))
  const productRows = productIds.length
    ? await db.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, taxCategory: true, lifecycleStatus: true, giftCard: true },
      })
    : []
  const invalidSalesProduct = productRows.find((p) => !isSellableProductStatus(p.lifecycleStatus))
  if (invalidSalesProduct) {
    return { ok: false as const, error: 'Only active products can be sold on sales orders' }
  }
  const productCategoryById = new Map<string, TaxCategory>(
    productRows.map((p) => [p.id, p.taxCategory]),
  )

  // Order-level default for the resolver fallback step
  const orderDefaultRate = input.taxRateName
    ? await db.taxRate.findFirst({
        where: { name: input.taxRateName, active: true },
        select: taxRateProfileSelect,
      })
    : null
  const orderDefaultProfile = orderDefaultRate ? resolvedTaxRateFromProfile(orderDefaultRate, 'fallback') : null
  // THE NAMED RATE'S VALUE WINS: the header rate prices shipping, fees and the order discount, and the invoice posts those under the named rate's tax type, so a typed or stale value must not differ from it.
  // Only when the name no longer resolves (renamed or deactivated since the form loaded) is the caller's own value kept, so an existing order stays editable.
  const taxRateMismatch = headerTaxRateMismatch(orderDefaultProfile?.taxRateValue, input.taxRateValue)
  if (taxRateMismatch) return { ok: false as const, error: taxRateMismatch }
  const statedVatRate = resolveHeaderTaxRate(orderDefaultProfile?.taxRateValue, input.taxRateValue)
  const orderDefaultCtx = {
    id: orderDefaultProfile?.taxRateId ?? null,
    name: orderDefaultProfile?.taxRateName ?? input.taxRateName ?? null,
    rate: orderDefaultProfile?.taxRateValue ?? statedVatRate,
    accountingTaxType: orderDefaultProfile?.accountingTaxType ?? null,
    isCompound: orderDefaultProfile?.isCompound ?? false,
    reverseCharge: orderDefaultProfile?.reverseCharge ?? false,
    reportingCategory: orderDefaultProfile?.reportingCategory ?? null,
    components: orderDefaultProfile?.components ?? [],
  }

  // Batch-resolve all lines that don't already carry a manual taxRateId.
  const autoLines = input.lines
    .map((l, idx) => ({
      id: String(idx),
      productCategory: (l.productId && productCategoryById.get(l.productId)) || ('STANDARD' as TaxCategory),
      override: l.taxRateId ?? null,
    }))
    .filter((l) => !l.override)
  const resolvedMap = await resolveLineTaxRateBatch(autoLines, {
    destinationCountry: destCountry,
    usedFor: 'SALES',
    orderDefault: orderDefaultCtx,
  })

  // Load any manual override tax rates in one query.
  const overrideIds = Array.from(
    new Set(
      input.lines
        .map((l) => l.taxRateId)
        .filter((x): x is string => typeof x === 'string' && x.length > 0),
    ),
  )
  const overrideRows = overrideIds.length
    ? await db.taxRate.findMany({
        where: { id: { in: overrideIds } },
        select: taxRateProfileSelect,
      })
    : []
  const overrideById = new Map(overrideRows.map((r) => [r.id, r]))

  // A GIFT CARD LINE NOBODY CHOSE A RATE FOR TAKES THE NO VAT RATE (lib/tax/gift-card-no-vat-rate.ts). What the line it continues says comes first, else the product.
  // Left as it was: a line the caller asserts VAT for, and a shop order's line that already carries the shop's VAT.
  const giftCardProducts = new Set(productRows.filter((p) => p.giftCard === true).map((p) => p.id))
  const giftCardLine = input.lines.map((l, idx) => (options?.continuedLines?.[idx]?.giftCard ?? giftCardProducts.has(l.productId)) === true)
  const takesNoVat = input.lines.map((l, idx) => giftCardLine[idx] === true && !l.taxRateId && !(Number(l.taxForeign ?? 0) > 0)
    && !(!options?.manualOrder && Number(options?.continuedLines?.[idx]?.taxForeign ?? 0) > 0))
  const noVat = takesNoVat.includes(true)
    ? findNoVatRate((await db.taxRate.findMany({ where: { active: true }, select: { ...taxRateProfileSelect, usedFor: true, active: true } }))
      .map((row) => ({ ...row, row, rate: Number(row.rate), components: row.components.map((c) => ({ ...c, rate: Number(c.rate) })) })))
    : null

  const lineResolved: ResolvedTaxRate[] = input.lines.map((l, idx) => {
    // A gift card of the posted invoice (updateSalesOrder): no rate is chosen for it and it carries no VAT.
    if (options?.linesWithoutVat?.has(idx)) return { taxRateId: null, taxRateName: null, taxRateValue: 0, accountingTaxType: null, isCompound: false, reverseCharge: false, reportingCategory: null, components: [], matched: 'exact', warning: null }
    if (l.taxRateId) {
      const row = overrideById.get(l.taxRateId)
      if (row) {
        return resolvedTaxRateFromProfile(row, 'exact')
      }
    }
    if (takesNoVat[idx] && noVat?.rate) return resolvedTaxRateFromProfile(noVat.rate.row, 'exact')
    return (
      resolvedMap.get(String(idx)) ?? {
        taxRateId: orderDefaultCtx.id,
        taxRateName: orderDefaultCtx.name,
        taxRateValue: orderDefaultCtx.rate,
        accountingTaxType: orderDefaultCtx.accountingTaxType,
        isCompound: orderDefaultCtx.isCompound,
        reverseCharge: orderDefaultCtx.reverseCharge,
        reportingCategory: orderDefaultCtx.reportingCategory,
        components: orderDefaultCtx.components,
        matched: 'fallback',
        warning: null,
      }
    )
  })

  // THE ORDER'S OWN VAT RATE, which shipping, fees and the order discount are taxed at and posted under. The operator's choice where there is one; else, on a MANUAL order with shipping, the goods' one rate
  // (lib/tax/manual-order-shipping-rate.ts, which the form's preview calls too). A shop order's rates come from the shop and are never derived.
  let vatRate = statedVatRate
  let taxRateName = input.taxRateName || null
  let headerRateRow = orderDefaultRate
  let headerTaxType = orderDefaultCtx.accountingTaxType
  let shippingRateFromGoods: { name: string; rate: number } | null = null
  if (options?.manualOrder) {
    const charged = input.lines.map((l) => toDecimal(l.qty).mul(l.unitPriceForeign).sub(l.discountAmount ?? 0).gt(0))
    const shippingAmount = (input.fees ?? []).reduce((sum, f) => sum.add(f.amount), toDecimal(input.shippingForeign ?? 0)).toNumber()
    if (!taxRateName && shippingAmount > 0) {
      const rates = await db.taxRate.findMany({
        where: { active: true },
        select: { id: true, name: true, rate: true, accountingTaxType: true, reverseCharge: true, countryCode: true, usedFor: true, active: true, components: { where: { active: true }, select: { name: true, rate: true, compoundOnPrevious: true, sortOrder: true } } },
      })
      const decision = decideManualShippingRate({
        orderRateChosen: false,
        shippingAmount,
        destinationCountry: destCountry,
        lines: lineResolved.map((r, idx) => ({ giftCard: giftCardLine[idx]! && r.taxRateValue === 0, charged: charged[idx]!, taxRateId: r.taxRateId, rate: r.taxRateValue, accountingTaxType: options.sentLineTaxType ? options.sentLineTaxType(r.taxRateId, r.accountingTaxType) : r.accountingTaxType, reverseCharge: r.reverseCharge })),
        rates: rates.map((r) => ({ ...r, rate: Number(r.rate), components: r.components.map((c) => ({ ...c, rate: Number(c.rate) })) })),
      })
      if (decision.kind === 'refused') return { ok: false as const, error: decision.message }
      if (decision.kind === 'goods-rate') {
        const mismatch = input.taxRateValue ? headerTaxRateMismatch(decision.rate, input.taxRateValue) : null
        if (mismatch) return { ok: false as const, error: mismatch }
        vatRate = decision.rate
        taxRateName = decision.name
        headerRateRow = await db.taxRate.findUniqueOrThrow({ where: { id: decision.taxRateId }, select: taxRateProfileSelect })
        headerTaxType = headerRateRow.accountingTaxType
        shippingRateFromGoods = { name: decision.name, rate: decision.rate }
      }
    }
  }

  // One basis for the whole document: inclusive prices with no default rate but VAT-bearing lines is refused, not guessed at.
  if (inclusivePricesWithoutOrderRate({ pricesIncludeVat: inclVat, orderRate: vatRate, anyLineCarriesVat: lineResolved.some((r) => r.taxRateValue > 0) })) {
    return { ok: false as const, error: INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE }
  }

  const taxValidation = validateSalesOrderLineTaxInputs(
    input.lines.map((line, idx) => ({
      sku: line.sku,
      qty: line.qty,
      unitPriceForeign: line.unitPriceForeign,
      discountAmount: line.discountAmount ?? 0,
      taxRateValue: lineResolved[idx]?.taxRateValue ?? 0,
      taxForeign: line.taxForeign ?? null,
    })),
    inclVat,
  )
  if (!taxValidation.success) return { ok: false as const, error: taxValidation.error }

  const apportionDiscountTax = (await getSettingValue('sales_order_discount_tax_apportion_enabled')) === 'true'
  // A line with no tax rate id is NOT refused: such a line only exists when the resolver found no rate and the order has no default rate that resolves, so every such line takes the
  // same fallback rate (orderDefaultCtx.rate) and the split's `rate:<fraction>` key (discountSplitKey) groups them into ONE entry of their own (a manual "No VAT" or export order, its edits and its CSV import).
  // Only the collision the key cannot tell apart is refused: no-rate lines at two different rates (unreachable from this writer today; the refund reversal keys every no-rate group alike).
  if (apportionDiscountTax && (input.orderDiscountForeign ?? 0) > 0 && new Set(lineResolved.filter((r) => !r.taxRateId).map((r) => r.taxRateValue)).size > 1) {
    return { ok: false as const, error: 'The order discount is taxed per line rate, but lines with no tax rate carry different rates, so their share of the discount cannot be placed. Choose an order default VAT rate, or give those lines a tax rate, and try again.' }
  }
  const model = buildSalesOrderWriteModel({
    fxRate,
    vatRate,
    pricesIncludeVat: inclVat,
    shippingForeign: input.shippingForeign,
    fees: input.fees,
    orderDiscountForeign: input.orderDiscountForeign,
    // OFF unless an operator enables it. With it on the order stores the discount's per-rate split (SalesOrder.discountTaxSplit) and the invoice, the reconciliation, the refund reversal and the VAT report read it (lib/domain/sales/discount-tax-split.ts).
    apportionDiscountTax,
    lines: input.lines.map((l, idx) => ({ input: l, rate: lineResolved[idx].taxRateValue, taxRateId: lineResolved[idx].taxRateId, accountingTaxType: lineResolved[idx].accountingTaxType, reverseCharge: lineResolved[idx].reverseCharge })),
  })
  // A LIVE order (a create that is not a draft, an edit of a confirmed order) whose split has a group with no tax code is refused here, as it was before the no-rate lines were allowed into the split:
  // its invoice would be refused at the sync processor instead. A draft (a manual draft, every CSV import) still saves; its finalisation is refused the same way. Only an order that carries a split asks.
  if (options?.liveOrder && model.discountTaxSplit) {
    // The no-rate group needs no code where every line with no rate is a card of the posted invoice, or may be one: the invoice build decides which, under the lock.
    const cardGroup = (options.linesWithoutVat?.size ?? 0) > 0 && lineResolved.every((r, idx) => r.taxRateId || options.linesWithoutVat!.has(idx))
    const discountTaxSplit = cardGroup ? model.discountTaxSplit.filter((entry) => entry.taxRateId !== null) : model.discountTaxSplit
    const refusal = await discountSplitTaxCodeRefusalFor(db, { discountAmount: model.totals.discountAmount, discountTaxSplit, taxRateName }, 'live-save', { orderDefaultTaxType: headerTaxType })
    if (refusal) return { ok: false as const, error: refusal }
  }
  // Why a gift card line could not take the No VAT rate, for the caller to tell the operator.
  const giftCardRateProblem = noVat && lineResolved.some((r, idx) => takesNoVat[idx] && r.taxRateValue > 0) ? noVat.problem : null
  return { ok: true as const, giftCardRateProblem, fxRate, vatRate, taxRateName, shippingRateFromGoods, inclVat, model, lineResolved, taxValidation, destCountry, productCategoryById, orderDefaultRate: headerRateRow }
}

/**
 * The header columns a manual sales order's write sets from the caller's input and the prepared money (everything but the order's identity, status and lines). One definition for createSalesOrder and
 * updateSalesOrder, so an edited draft's header is exactly what creating that order fresh writes. `customerId` and `taxRateName` (the prepared one) are NOT here: each writer names them in its own `data`, beside its own lock of the
 * customer / named rate, because the censuses of customer-linking and tax-rate-name writers (tests/erasure-customer-writers.test.ts, tests/tax/sales-order-tax-rate-name-writers-census.test.ts) read them there.
 */
function salesOrderHeaderData(input: CreateSoInput, prepared: { fxRate: number; vatRate: number; inclVat: boolean; model: SalesOrderWriteModel }) {
  const { fxRate, vatRate, inclVat } = prepared
  const t = prepared.model.totals
  return {
    currency: input.currency,
    fxRateToBase: fxRate,
    customerName: input.customerName,
    customerEmail: input.customerEmail || null,
    billingAddress: input.billingAddress ?? undefined,
    shippingAddress: input.shippingAddress ?? undefined,
    subtotalForeign: t.subtotalForeign,
    shippingService: input.shippingService || null,
    shippingForeign: t.shippingForeign,
    taxRatePercent: vatRate > 0 ? vatRate : null,
    taxForeign: t.taxForeign,
    pricesIncludeVat: inclVat,
    totalForeign: t.totalForeign,
    subtotalBase: t.subtotalBase,
    shippingBase: t.shippingBase,
    taxBase: t.taxBase,
    totalBase: t.totalBase,
    shipFromWarehouseId: input.shipFromWarehouseId || null,
    expectedDelivery: input.expectedDelivery ? new Date(input.expectedDelivery) : null,
    salesRep: input.salesRep || null,
    discountStr: input.orderDiscountStr || null,
    discountAmount: t.discountAmount,
    // The discount's tax by line rate, only for an order priced with the apportionment on; NULL otherwise (an edit that no longer apportions clears it), so every consumer of the stored order knows which treatment it carries.
    discountTaxSplit: prepared.model.discountTaxSplit ? (prepared.model.discountTaxSplit as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
    notes: input.notes || null,
    internalNotes: input.internalNotes || null,
  }
}

/** The warning entries a write leaves on the order's activity log: a caller tax assertion that was omitted, lines that fell back to the order-default rate, and a VAT rate choice worth checking. Shared by both writers. */
async function logSalesOrderTaxWarnings(
  so: { id: string; orderNumber: string | null; externalOrderNumber: string | null },
  input: CreateSoInput,
  prepared: { inclVat: boolean; taxValidation: { warnings?: { sku: string; expectedTaxForeign: unknown }[] }; lineResolved: ResolvedTaxRate[]; productCategoryById: Map<string, TaxCategory>; destCountry: string | null },
): Promise<void> {
  const { inclVat, taxValidation, lineResolved, productCategoryById, destCountry } = prepared
  for (const warning of taxValidation.warnings ?? []) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'sales_order_line_tax_assertion_missing',
      tag: 'sales',
      level: 'WARNING',
      description: `Sales order ${getSalesOrderReference(so)} line ${warning.sku} omitted caller tax assertion`,
      metadata: {
        sku: warning.sku,
        expectedTaxForeign: warning.expectedTaxForeign,
        pricesIncludeVat: inclVat,
        currency: input.currency,
      },
    })
  }
  // One entry for the order, however many lines share the choice (a fallback line has its own entry above; a rate chosen on the line carries no warning).
  const choiceWarnings = [...new Set(lineResolved.flatMap((r) => (r.matched !== 'fallback' && r.warning ? [r.warning] : [])))]
  if (choiceWarnings.length > 0) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'tax_rate_choice_warning',
      tag: 'sales',
      level: 'WARNING',
      description: `Sales order ${getSalesOrderReference(so)}: ${choiceWarnings.join(' ')}`,
      metadata: { orderNumber: so.orderNumber, destCountry, warnings: choiceWarnings },
    })
  }
  // Aggregated warning when any line fell back to the order default.
  const fallbackLines = lineResolved
    .map((r, i) => ({ r, sku: input.lines[i].sku, cat: productCategoryById.get(input.lines[i].productId) ?? 'STANDARD' }))
    .filter((x) => x.r.matched === 'fallback')
  if (fallbackLines.length > 0) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'tax_rate_fallback',
      tag: 'sales',
      level: 'WARNING',
      description: `No matching tax rate for ${destCountry?.toUpperCase() ?? 'unknown country'} on ${fallbackLines.length} line(s); used order default.`,
      metadata: {
        orderNumber: so.orderNumber,
        destCountry,
        lines: fallbackLines.map((x) => ({ sku: x.sku, category: x.cat })),
      },
    })
  }
}

/** The input rules both writers share. */
function validateSalesOrderInput(input: CreateSoInput): string | null {
  if (!input.lines.length) return 'Add at least one line item'
  if (!input.customerName?.trim()) return 'Customer name is required'
  for (const l of input.lines) {
    if (l.qty <= 0) return `Invalid qty for ${l.sku}`
    if (l.unitPriceForeign < 0) return `Negative price for ${l.sku}`
  }
  return salesOrderMoneyRefusal(input)
}

/** What saving this draft would refuse, without saving it: the CSV import's dry run. */
export async function checkSalesOrderDraft(input: CreateSoInput): Promise<{ error?: string }> {
  await requirePermission('sales.create')
  const inputError = validateSalesOrderInput(input)
  if (inputError) return { error: inputError }
  const prepared = await prepareSalesOrderWrite(input, { manualOrder: true })
  return prepared.ok ? {} : { error: prepared.error }
}

export async function createSalesOrder(input: CreateSoInput): Promise<CreateSalesOrderResult> {
  try {
    await requirePermission('sales.create')
    const inputError = validateSalesOrderInput(input)
    if (inputError) return { success: false, error: inputError }
    const externalOrderNumber = input.externalOrderNumber?.trim() || null
    const quote = validateQuoteInput({ isQuote: input.isQuote, isDraft: input.isDraft, quoteValidUntil: input.quoteValidUntil }, await quoteTodayYmd())
    if (!quote.ok) return { success: false, error: quote.error }
    if (quote.isQuote && externalOrderNumber) return { success: false, error: 'A quote has no external order number: a storefront order is never a quote.' }
    if (externalOrderNumber) {
      const existing = await db.salesOrder.findFirst({
        where: { externalOrderNumber },
        select: { id: true },
      })
      if (existing) return { success: false, error: `Order ${externalOrderNumber} already exists` }
    }

    const prepared = await prepareSalesOrderWrite(input, { liveOrder: !input.isDraft, manualOrder: true })
    if (!prepared.ok) return { success: false, error: prepared.error }
    const { orderDefaultRate } = prepared
    const lineData = prepared.model.lines

    // The order number is minted inside the transaction below, from the sales order pattern (Settings → Company → Numbering). The configured prefix is only what the default pattern starts with.
    const { getNumberingFormats } = await import('./company')
    const numbering = await getNumberingFormats()

    // Drafts stay in DRAFT and are NOT queued for accounting sync. When the
    // order is finalised later (e.g. moved to PENDING_PAYMENT), the invoice
    // will be queued via updateSalesOrderStatus.
    const initialStatus = input.isDraft ? 'DRAFT' : 'PENDING_PAYMENT'
    // The number is minted in a transaction of its own, committed first, so the numbering lock is never held while this order's transaction queues its invoice through pooled connections.
    // A failed create leaves a gap in the sequence (see mintCommittedDocumentNumber).
    const so = await retryWhenNumberTaken(async () => {
    const orderNumber = await mintCommittedDocumentNumber((run) => db.$transaction(run), 'sales_order', { fallbackPrefix: numbering.so_prefix })
    return db.$transaction(async (tx) => {
      await claimDocumentNumber(tx, 'sales_order', orderNumber)
      if (externalOrderNumber) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sales_orders.external_order_number:${externalOrderNumber}`}))`
        const existing = await tx.salesOrder.findFirst({
          where: { externalOrderNumber },
          select: { id: true },
        })
        if (existing) throw new Error(`Order ${externalOrderNumber} already exists`)
      }

      // The rates this order rests on are locked FIRST, in one statement in id order (the lock order of lib/tax/writable-tax-rate.ts): the lines' rates and the ACTIVE rate the header names (the tax
      // import's deactivateAbsent re-counts the orders naming a rate under FOR UPDATE). A rate that was found active above and is gone now was deactivated in between: this throws, and the order is
      // not written naming it. A name that matched no active rate when it was resolved (free text) is allowed to match none.
      await lockOrderNamedTaxRate(tx, prepared.taxRateName, { lineRateIds: lineData.map((l) => l.taxRateId), allowMissing: orderDefaultRate === null })
      // A supplied rate id that a tax re-key retired is resolved to its replacement; a plainly inactive one is refused (lib/tax/writable-tax-rate.ts), under the row share lock the apply waits on.
      await resolveLinesTaxRates(tx, lineData)
      const markedLines = await withProductGiftCardMark(tx, lineData)
      // An erased customer is never linked to a new order (lock + re-read; see lib/domain/erasure/customer-link.ts).
      await lockCustomerForOrderLink(tx, input.customerId)
      return tx.salesOrder.create({
        data: {
          externalOrderNumber,
          orderNumber,
          status: initialStatus,
          isQuote: quote.isQuote,
          quoteValidUntil: quote.quoteValidUntil ? quoteYmdToDate(quote.quoteValidUntil) : null,
          customerId: input.customerId || null,
          taxRateName: prepared.taxRateName,
          ...salesOrderHeaderData(input, prepared),
          // A line written outside the storefront import records NO coupon part (0, never NULL: NULL reads as "the whole discount is the coupon's"), so its hand discount stays netted.
          lines: { create: markedLines.map((l) => ({ ...l, couponDiscountAmount: 0 })) },
        },
        select: SO_SELECT,
      }).then(async (written) => {
        // A LIVE order is invoiced the moment it is created, and nothing downstream can repair an order that is live with no invoice. So the invoice is built from the
        // rows just written and QUEUED INSIDE this transaction: it is reconciled to the order's total, and a mismatch, an unmapped account or a refused enqueue throws,
        // the order is rolled back and nothing is saved. (A draft is invoiced when it is finalised, in the same way.)
        if (!input.isDraft) {
          await lockSalesOrder(tx, written.id)
          await queueSalesInvoiceForOrder(written.id, { client: tx as unknown as typeof db, enqueueInTx: true })
        }
        return written
      })
    }, STOCK_TX_OPTIONS)
    })

    const postCommitWarnings: string[] = []
    await logSalesOrderTaxWarnings(so, input, prepared)

    // Auto-allocate stock across warehouses. Drafts stay unallocated —
    // allocation happens when the draft is finalised so the draft can still
    // be freely edited without holding stock.
    if (!input.isDraft) {
      // DESIGN: the order and its invoice are created atomically (above); allocation is a SEPARATE step and may legitimately leave the order unallocated or
      // short (a backorder), exactly as a WooCommerce import is invoiced before it is allocated. What must not happen is for that to be silent. The allocator never
      // throws (it returns its answer), so the answer is read here: a shortfall or a failure is returned to the form as a warning (shown to the operator), and the
      // allocator's own activity entry ('allocation_failed' / 'backorder_recorded', on the order's activity log) records it; where the allocator wrote none
      // (it bailed before its transaction, or its transaction failed) an entry is written here so the order is never left unallocated without a trace.
      try {
        const { autoAllocateOrder } = await import('./allocation')
        const allocation = await autoAllocateOrder(so.id)
        if (!allocation.success) {
          const reason = allocation.error ?? 'no stock was available'
          postCommitWarnings.push(`stock was NOT allocated to the order (${reason}); the order stays unallocated and waits for stock`)
          if (allocation.committed !== true) {
            await logActivity({
              entityType: 'SALES_ORDER',
              entityId: so.id,
              action: 'allocation_failed',
              tag: 'sales',
              level: 'WARNING',
              description: `Stock allocation did not complete for newly created order ${getSalesOrderReference(so)}: ${reason}`,
              metadata: { orderNumber: getSalesOrderReference(so), error: reason },
            })
          }
        } else if ((allocation.unallocatedQty ?? 0) > 0) {
          postCommitWarnings.push(`${allocation.unallocatedQty} unit(s) could not be allocated and are on backorder`)
        }
      } catch (allocationError) {
        postCommitWarnings.push(`stock was NOT allocated to the order (${String(allocationError)})`)
      }
    }

    // (The accounting sales invoice of a live order was queued inside the creating transaction above; a draft is invoiced when it is finalised.)

    try { revalidatePath('/sales') } catch { /* cache refresh only */ }
    const mapped = mapSoRow(so)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'created',
      tag: 'sales',
      level: 'INFO',
      description: quote.isQuote ? `Created quote ${mapped.displayOrderNumber} (valid until ${quote.quoteValidUntil})` : `Created sales order ${mapped.displayOrderNumber}`,
      metadata: { orderNumber: mapped.displayOrderNumber, totalBase: mapped.totalBase, currency: mapped.currency, ...(quote.isQuote ? { quote: true, quoteValidUntil: quote.quoteValidUntil } : {}) },
    })
    return postCommitWarnings.length > 0 ? { success: true, order: mapped, postCommitWarnings } : { success: true, order: mapped }
  } catch (e) {
    if (e instanceof CustomerAnonymisedError) return { success: false, error: e.message }
    if (e instanceof SalesInvoiceDoesNotReconcileError || e instanceof SalesInvoiceNotQueuedError) return { success: false, error: e.message }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: null,
      action: 'created',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to create sales order: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/** The edit's allocation could not be re-made, thrown to roll the whole edit back (the order keeps its old lines and its old reservations). */
class EditedOrderAllocationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EditedOrderAllocationError'
  }
}

export type UpdateSalesOrderOptions = {
  /**
   * The operator confirmed the warning that editing an order that came from the shop does not reach the shop. REQUIRED, and exactly `true`, for an order with a ShoppingOrderLink: without it the edit is refused and nothing is
   * written. Ignored for a manual order.
   */
  acknowledgeShopDesync?: boolean
}

export type UpdateSalesOrderResult = { success: boolean; order?: SoRow; error?: string; postCommitWarnings?: string[] }

/** What an edit reads about the order under its row lock, to decide whether (and how) the edit may proceed. One definition for the full edit and the address-and-notes edit. */
const ORDER_CUSTOMER_ERASURE_OPEN_ERROR = 'The customer of this order cannot be changed now: the old or the new customer is part of an open person erasure request (a member of it, or spared or held back from it), and the storefront step relies on which orders belong to which record. Finish or cancel the erasure request first. Nothing was changed.'

const ORDER_EMAIL_ERASURE_OPEN_ERROR = 'The email address of this order cannot be changed now: its customer is part of an open person erasure request (a member of it, or spared or held back from it), and the storefront step compares the order\'s email with the addresses it must not erase. Changing it in IMS would not change it in the shop. Other details can still be saved. Finish or cancel the erasure request first. Nothing was changed.'

/** Whether an edit moves the order to another customer, or changes its email (compared trimmed and ignoring capitals), against what the order holds now. */
function orderIdentityMoves(held: { customerId: string | null; customerEmail: string | null }, input: { customerId?: string | null; customerEmail?: string | null }): { customer: boolean; email: boolean } {
  return { customer: (held.customerId ?? null) !== (input.customerId || null), email: emailKey(held.customerEmail) !== emailKey(input.customerEmail || null) }
}

const EDIT_GUARD_SELECT = {
  id: true,
  customerId: true,
  customerEmail: true,
  status: true,
  isQuote: true,
  quoteValidUntil: true,
  erasedAt: true,
  accountingInvoiceId: true,
  orderNumber: true,
  externalOrderNumber: true,
  totalForeign: true,
  currency: true,
  fxRateToBase: true,
  updatedAt: true,
  refundStatus: true,
  paidAt: true,
  unregisteredPaidAt: true,
  storeCreditForeign: true,
  invoiceNumber: true,
  // DELIBERATE EXCEPTION to the soft-delete filter (o3d-ngmt.22): `refunds` here counts a deleted refund too, so an order that ever carried a refund stays
  // locked against edits, the conservative direction (a deleted refund's credit note and journals have reached the ledger and are still referenced).
  _count: { select: { allocations: true, shipments: true, shoppingLinks: true, lines: true, refunds: true, returnExpectations: true, payments: true, invoiceDocuments: true } },
  wmsOrderPush: { select: { id: true, externalOrderId: true } },
  wcLineBaseline: true,
  wcSeenLines: true,
} as const

/**
 * Everything the edit rule needs to know about an order, read under the order's row lock: the guard row's own columns and the counts the rule asks (accounting rows, a queued-but-unposted invoice, productless fee lines, committed and shipped
 * shipments). One reader for the confirmed-order edit and for the exchange inside a return, so both ask the rule the same question.
 */
async function readOrderEditGateInput(
  tx: Prisma.TransactionClient,
  id: string,
  current: Prisma.SalesOrderGetPayload<{ select: typeof EDIT_GUARD_SELECT }>,
): Promise<{ gate: SalesOrderEditInput; committedShipments: number; shippedShipments: number }> {
  const [accountingSyncLogs, unpostedInvoices, productlessLines, committedShipments, shippedShipments] = await Promise.all([
    tx.accountingSyncLog.count({ where: { referenceType: 'SalesOrder', referenceId: id } }),
    // An invoice queued (or failed) and not yet posted: its payload is the order as it was, so it must not be left to go out stale under an edit.
    // (a parallel-phase DRAFT is not the order's invoice: it never holds an edit)
    tx.accountingSyncLog.findMany({ where: { referenceType: 'SalesOrder', referenceId: id, type: 'SALES_INVOICE', externalTransactionId: null, status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } }, select: { payload: true } }).then((rows) => rows.filter((row) => !isParallelDraftSyncRow(row)).length),
    tx.salesOrderLine.count({ where: { orderId: id, productId: null } }),
    tx.shipment.count({ where: { orderId: id, status: { not: 'PENDING' } } }),
    tx.shipment.count({ where: { orderId: id, status: 'SHIPPED' } }),
  ])
  return {
    committedShipments,
    shippedShipments,
    gate: {
      status: current.status,
      allocations: current._count.allocations,
      shipments: current._count.shipments,
      committedShipments,
      shippedShipments,
      accountingInvoiceId: current.accountingInvoiceId,
      wmsPush: current.wmsOrderPush !== null,
      hasExternalSource: current._count.shoppingLinks > 0,
      erased: current.erasedAt !== null,
      payments: current._count.payments,
      paid: current.paidAt !== null || current.unregisteredPaidAt !== null,
      storeCreditForeign: Number(current.storeCreditForeign),
      invoiceRecords: current._count.invoiceDocuments + (current.invoiceNumber ? 1 : 0),
      accountingSyncLogs,
      refunds: current._count.refunds,
      refundStatus: current.refundStatus,
      returnExpectations: current._count.returnExpectations,
      invoiceNotPosted: unpostedInvoices > 0,
      productlessLines,
    },
  }
}

/** Staleness of the form the operator is editing from: refused when the order was saved since the form read it. */
function staleEditRefusal(current: { updatedAt: Date }, expectedUpdatedAt: string): string | null {
  // The form was loaded at `expectedUpdatedAt`; any save since (another editor, notes, a status change) makes it stale and this edit would silently discard it.
  if (!Number.isFinite(Date.parse(expectedUpdatedAt)) || current.updatedAt.getTime() !== Date.parse(expectedUpdatedAt)) {
    return 'This order was changed by someone else since you opened it. Close this form and reload the order before editing again.'
  }
  return null
}

/**
 * Edit a sales order: its header (customer, addresses, shipping, tax basis, discount, notes) and its lines, re-priced by the same builder createSalesOrder uses (no second line-math path).
 *
 * STATUS DECIDES (resolveSalesOrderEditBlock, the rule the order page also shows): a DRAFT is rewritten as it always was, held by nothing. A CONFIRMED order that has not been dispatched is edited after the operator
 * acknowledged that an order from the shop is not changed in the shop (`acknowledgeShopDesync: true`, required when the order has a shopping link); a dispatched order's lines are refused (use updateSalesOrderAddressesAndNotes). Cancelled, closed and erased
 * orders are refused.
 *
 * A CONFIRMED EDIT is one transaction under the order row lock: the stock reservations are released (the deallocation helper, which refuses a picked or packed shipment), the lines are rewritten, the totals recomputed, the stock
 * re-reserved (the allocation primitive autoAllocateOrder runs, on this transaction), and -- when an invoice has been posted -- an update of it is queued through the existing invoice-update path and its producer-side hold. The order's
 * updatedAt moves, which makes it an amendment candidate of the warehouse push sweep (the sweep decides what is sent; IMS writes no warehouse comment). The order's currency and booked FX rate are kept: a confirmed order is not re-priced.
 * A failed re-allocation, an invoice that no longer reconciles to the order total or a refused queue roll the whole edit back.
 *
 * The order number, status and external order number are never edited. An audit entry (written in the same transaction) and an activity entry record the edit.
 */
export async function updateSalesOrder(id: string, input: CreateSoInput, expectedUpdatedAt: string, options?: UpdateSalesOrderOptions): Promise<UpdateSalesOrderResult> {
  try {
    const session = await requirePermission('sales.create')
    const inputError = validateSalesOrderInput(input)
    if (inputError) return { success: false, error: inputError }

    // The status decides which rate prices the edit: read it here only to choose (the order is re-read under its lock below, and a status that moved since makes the edit stale there).
    const preRead = await db.salesOrder.findUnique({ where: { id }, select: { status: true, currency: true, fxRateToBase: true, customerId: true, customerEmail: true, taxRateName: true, taxRatePercent: true, shippingForeign: true, accountingInvoiceId: true, shoppingLinks: { select: { handLinked: true } } } })
    if (!preRead) return { success: false, error: 'Order not found' }
    const confirmedEdit = preRead.status !== 'DRAFT'
    if (confirmedEdit) {
      // Allocation is stock: a confirmed edit re-reserves it, so it needs the same permission as allocating.
      await requirePermission('sales.process')
    }

    // A hand-linked order was made by hand: it is a manual order. Any other storefront link makes it a shop order, whose VAT is left as it was.
    const manualOrder = !preRead.shoppingLinks.some((link) => link.handLinked !== true)
    // A posted invoice keeps the codes it was posted with, so whether the export rule already covers shipping is asked of THOSE codes, as the invoice update asks it.
    const posted = manualOrder && preRead.accountingInvoiceId
      ? await readPostedInvoiceTaxCodes(db, id, preRead.accountingInvoiceId, { reverseChargeSalesTaxType: (await getAccountingSettings()).reverseChargeSalesTaxType, allowPendingUpdate: true })
      : null
    const sentLineTaxType = posted ? (rateId: string | null, current: string | null) => updateLineTaxType(posted, rateId, current ?? undefined) ?? null : undefined
    // A line that moved since this read is caught by the stale-edit check under the order lock.
    const linesWithoutVat = confirmedEdit && preRead.accountingInvoiceId ? await editedLinesKeptWithoutVat(db, id, input.lines) : undefined
    // What each edited line continues says whether it is a gift card (a line that moved since this read is caught by the stale-edit check under the order lock).
    const savedLines = await db.salesOrderLine.findMany({ where: { orderId: id }, select: { id: true, productId: true, giftCard: true, taxForeign: true }, orderBy: { id: 'asc' } })
    const continuedLines = matchContinuedOrderLines(savedLines, input.lines).map((lineId) => savedLines.find((l) => l.id === lineId))
    const prepared = await prepareSalesOrderWrite(input, { ...(confirmedEdit ? { pinnedFxRate: Number(preRead.fxRateToBase), liveOrder: true } : {}), manualOrder, sentLineTaxType, linesWithoutVat, continuedLines })
    if (!prepared.ok) return { success: false, error: prepared.error }
    // THE STORED RATE IS GONE (renamed or switched off), shipping is charged and nothing was picked: taking the products' rate must not move the shipping VAT unseen. The same percentage (a rename) saves as ever; a
    // different one is refused on a posted invoice and said on an order without one.
    const chargesShipping = (input.fees ?? []).reduce((sum, f) => sum.add(f.amount), toDecimal(input.shippingForeign ?? 0)).gt(0)
    const goneRateName = manualOrder && preRead.taxRateName && !input.taxRateName && !input.shippingRateFromProducts && chargesShipping
      && Math.abs(prepared.vatRate - Number(preRead.taxRatePercent ?? 0)) > 1e-9
      && !(await db.taxRate.findFirst({ where: { active: true, name: preRead.taxRateName }, select: { id: true } }))
      ? preRead.taxRateName : null
    if (goneRateName && preRead.accountingInvoiceId) return { success: false, error: `The VAT rate "${goneRateName}" is no longer available, choose the VAT rate for shipping. Nothing was saved.` }
    const lineData = prepared.model.lines
    const editToday = await quoteTodayYmd()
    const actingUserId = session.user.id ?? null

    // THE WAREHOUSE GATE (the one the amendment pass asks): an order already pushed to the warehouse is edited only while the warehouse order can still be amended. Read before the transaction (a remote read does not
    // belong under the order lock); the transaction re-checks that the warehouse order is the one this answer was read for.
    let wmsGateOrderId: string | null = null
    if (confirmedEdit) {
      const gate = await resolveOrderEditWmsGate(id, 'lines')
      if (!gate.ok) return { success: false, error: gate.error }
      wmsGateOrderId = gate.externalOrderId
    }

    // WHETHER THIS EDIT MOVES THE ORDER'S CUSTOMER OR EMAIL decides whether it must see an open person erasure. It is read here, before any lock, because the shared CRM identity lock has to be taken BEFORE the order lock
    // (the erasure takes CRM -> customer row -> orders; taking the CRM lock after the order lock would invert that). The transaction re-checks the answer under the order lock and asks the operator to reload when it changed.
    const movesBefore = orderIdentityMoves(preRead, input)
    const identityMoveBefore = movesBefore.customer || movesBefore.email

    let allocationResult: Awaited<ReturnType<typeof allocateSalesOrder>> | null = null
    let invoiceUpdateOutcome: { queued: boolean; reason?: string } | null = null
    // The products whose reservations the edit released: their freed stock is owed to the storefront even when the edit removed the product (the re-reservation below no longer sees it).
    let releasedProductIds: string[] = []
    const outcome = await db.$transaction(async (tx) => {
      allocationResult = null
      releasedProductIds = []
      invoiceUpdateOutcome = null
      // Shared mode: it only conflicts with the exclusive holders (erasure of a member, merge, unmerge, exclude, cancel), so the check below reads the open requests as they are committed, and an erasure that plans after
      // this edit commits finds the edited order. Taken before the order lock and the customer row lock (CRM -> order -> customer, the order the erasure uses).
      if (identityMoveBefore) await lockCrmForErasureRead(tx)
      await lockSalesOrder(tx, id)
      const current = await tx.salesOrder.findUnique({ where: { id }, select: EDIT_GUARD_SELECT })
      if (!current) return { error: 'Order not found' } as const
      const identityMove = orderIdentityMoves(current, input)
      if ((identityMove.customer || identityMove.email) && !identityMoveBefore) return { error: 'This order was changed by someone else since you opened it. Close this form and reload the order before editing again.' } as const
      const isDraft = current.status === 'DRAFT'
      // The status moved between the unlocked read that chose the pricing and this lock: the edit was priced for the other kind of order.
      if (isDraft === confirmedEdit) return { error: 'This order was changed by someone else since you opened it. Close this form and reload the order before editing again.' } as const
      const { gate: editGate } = await readOrderEditGateInput(tx, id, current)
      const block = resolveSalesOrderEditBlock(editGate)
      if (block) return { error: block.reason } as const
      // Whether the order is a quote is decided by creating it and by converting it, never by an edit: an edit repeats the flag it was opened with, and may move the validity date.
      if (Boolean(input.isQuote) !== current.isQuote) {
        return { error: current.isQuote ? 'This is a quote: keep it a quote while editing, or convert it with Convert to order.' : 'An order cannot be turned into a quote.' } as const
      }
      const editedQuote = validateQuoteInput({ isQuote: input.isQuote, isDraft: true, quoteValidUntil: input.quoteValidUntil }, editToday, { allowPastDate: quoteDateToYmd(current.quoteValidUntil) })
      if (!editedQuote.ok) return { error: editedQuote.error } as const
      // The warehouse order the gate was read for must still be the order's: a push that happened (or a link that moved) since is an answer about something else.
      if (!isDraft && (current.wmsOrderPush?.externalOrderId ?? null) !== wmsGateOrderId) {
        return { error: 'The warehouse order for this sales order changed while the edit was being checked. Reload the order and edit it again. Nothing was changed.' } as const
      }
      // THE DESYNC ACKNOWLEDGEMENT: an order from the shop is not changed in the shop by this edit; the operator confirmed they know. Refused before anything is written.
      const desyncRefusal = shopDesyncAcknowledgementRefusal(current._count.shoppingLinks > 0, options?.acknowledgeShopDesync)
      if (desyncRefusal) return { error: desyncRefusal } as const
      const stale = staleEditRefusal(current, expectedUpdatedAt)
      if (stale) return { error: stale } as const
      // A confirmed order was invoiced (and may have been paid) in its currency at its booked rate: the edit is priced at that rate (pinned above), so a different currency is refused rather than converted.
      if (!isDraft && input.currency !== current.currency) {
        return { error: `The currency of a confirmed order cannot be changed (it was booked in ${current.currency}). Nothing was changed.` } as const
      }
      // A paid (or store-credited) confirmed order keeps its total and currency: the payment and the posted invoice were made for that amount.
      const moneyRefusal = paidOrderTotalChangeRefusal({
        status: current.status,
        payments: current._count.payments,
        paid: current.paidAt !== null || current.unregisteredPaidAt !== null,
        storeCreditForeign: Number(current.storeCreditForeign),
        currencyBefore: current.currency,
        currencyAfter: input.currency,
        totalBefore: Number(current.totalForeign),
        totalAfter: prepared.model.totals.totalForeign,
      })
      if (moneyRefusal) return { error: moneyRefusal } as const

      // A RETURN CASE points at order lines. Asked before anything is written (a refusal here commits an empty transaction): a draft replaces every line, a confirmed order keeps the ones that continue.
      const linesBefore = await tx.salesOrderLine.findMany({ where: { orderId: id }, select: { id: true, productId: true }, orderBy: { id: 'asc' } })
      const staying = isDraft ? await draftLinesKeptForEndedCases(tx, id, linesBefore, input.lines) : matchContinuedOrderLines(linesBefore, input.lines)
      const caseRefusal = await returnCaseOrderEditRefusal(tx, id, {
        removedLineIds: linesBefore.filter((line) => !staying.includes(line.id)).map((line) => line.id),
        kept: staying.flatMap((lineId, index) => (lineId === null ? [] : [{ lineId, productId: lineData[index]!.productId ?? null, qty: lineData[index]!.qty as never }])),
      })
      if (caseRefusal) return { error: caseRefusal } as const

      // Same locks as create: the rates the order rests on (lines and the header's named rate), then the customer link.
      await lockOrderNamedTaxRate(tx, prepared.taxRateName, { lineRateIds: lineData.map((l) => l.taxRateId), allowMissing: prepared.orderDefaultRate === null })
      await resolveLinesTaxRates(tx, lineData)
      await lockCustomerForOrderLink(tx, input.customerId)
      // Moving the order OFF or ONTO a customer that is a member of, spared by, or held back from an open person erasure would change what the storefront step protects (an order-only storefront id and the order's email are part of it).
      if (identityMove.customer && await erasureInFlight(tx, [current.customerId ?? '', input.customerId ?? ''])) return { error: ORDER_CUSTOMER_ERASURE_OPEN_ERROR } as const
      // The order's own email is part of the protected set of a spared or held-back record (the shop keeps the old billing email), so it cannot move while that record's request is open either.
      if (identityMove.email && await erasureInFlight(tx, [current.customerId ?? ''])) return { error: ORDER_EMAIL_ERASURE_OPEN_ERROR } as const

      // RELEASE FIRST (a confirmed order only): the reservations and the draft shipments drawn from them point at the lines about to be replaced. The deallocation helper refuses a shipment that is already picked or packed.
      const allocationsBefore = current._count.allocations
      if (!isDraft) {
        releasedProductIds = [...new Set((await tx.orderAllocation.findMany({ where: { orderId: id }, select: { productId: true } })).map((a) => a.productId))]
        await releaseOrderAllocationsForDeallocationInTx(tx, id, { cause: 'editing the order', userId: actingUserId })
      }
      // THE LINES ARE EDITED IN PLACE where they continue. A continued line keeps its row, so the WooCommerce line item id (externalLineItemId) a later storefront refund names, its fee kind and its other links survive the edit;
      // only a line the operator removed is deleted and only a line added in IMS is created (it has no storefront id). Deleting and recreating every line (the first version) orphaned every later itemised refund.
      const existingLines = await tx.salesOrderLine.findMany({ where: { orderId: id }, select: { id: true, productId: true, externalLineItemId: true, qty: true, sku: true, description: true, customerDescription: true, couponDiscountAmount: true, warrantyReplacement: true, giftCard: true }, orderBy: { id: 'asc' } })
      // A draft is held by nothing outside its own rows (no storefront id, no allocation, no document), so it is rewritten whole, as it always was.
      // One exception: a line a rejected or withdrawn return case names is continued, so that the case keeps its line.
      const continued = isDraft ? staying : matchContinuedOrderLines(existingLines, input.lines)
      const keptIds = new Set(continued.filter((c): c is string => c !== null))
      // A rewritten draft replaces rows: what each new one stands for keeps its gift-card flag (a continued row keeps its column).
      const stoodFor = matchContinuedOrderLines(existingLines, input.lines)
      // What a line stands for says first; where it says nothing, the product does.
      const markedLines = await withProductGiftCardMark(tx, lineData.map((l, index) => ({ ...l, giftCard: existingLines.find((e) => e.id === stoodFor[index])?.giftCard ?? null })))
      await tx.salesOrderLine.deleteMany({ where: { orderId: id, id: { notIn: [...keptIds] } } })
      for (const [index, lineId] of continued.entries()) {
        if (lineId !== null) {
          const data = lineData[index]!
          const previous = existingLines.find((l) => l.id === lineId)
          // The recorded coupon part can only shrink with the line's discount: clamped to the discount the line now has (0 when the discount is gone). NULL (a row from before the column) stays NULL unless the discount is gone.
          const couponDiscountAmount = clampCouponDiscountAmount(previous?.couponDiscountAmount ?? null, data.discountAmount)
          // A warranty replacement stamp lasts only while the line stays discounted to nothing by its coupon: an edit that charges for it (discount removed or reduced) clears it, so its cost goes back to COGS with the revenue.
          const stillWarranty = warrantyStampAfterEdit({ wasWarranty: previous?.warrantyReplacement === true, qty: Number(data.qty), unitPriceForeign: Number(data.unitPriceForeign), discountAmount: Number(data.discountAmount ?? 0), couponDiscountAmount: Number(couponDiscountAmount ?? previous?.couponDiscountAmount ?? 0) })
          const stamp = previous?.warrantyReplacement === true && !stillWarranty ? { warrantyReplacement: false } : {}
          // A continued DRAFT line is left as a freshly written one would be.
          const rewritten = isDraft ? { fulfillmentRequirements: Prisma.DbNull, warrantyReplacement: false, wcCustomsUnitValue: null, externalLineItemId: null, ...(previous?.giftCard == null && markedLines[index]!.giftCard === true ? { giftCard: true } : {}) } : null
          // The customer's own wording (kept beside the English text) stays only while the line's text and product do.
          const wording = previous?.customerDescription && carriedCustomerWording([previous], data) === null ? { customerDescription: null } : {}
          await tx.salesOrderLine.update({ where: { id: lineId }, data: rewritten ? { ...rewritten, ...data, ...wording, couponDiscountAmount: 0 } : { ...(couponDiscountAmount === undefined ? data : { ...data, couponDiscountAmount }), ...stamp, ...wording } })
        }
      }
      await tx.salesOrder.update({
        where: { id },
        data: {
          customerId: input.customerId || null,
          taxRateName: prepared.taxRateName,
          ...salesOrderHeaderData(input, prepared),
          ...(editedQuote.isQuote ? { quoteValidUntil: quoteYmdToDate(editedQuote.quoteValidUntil!) } : {}),
          // An edit that clears an address clears it (create simply leaves the column unset).
          billingAddress: (input.billingAddress ?? Prisma.DbNull) as Prisma.InputJsonValue,
          shippingAddress: (input.shippingAddress ?? Prisma.DbNull) as Prisma.InputJsonValue,
          // An order that came from the shop is marked as edited here, so a later shop delivery does not write its copy over the edit (order-import.ts).
          ...(current._count.shoppingLinks > 0 ? { editedInImsAt: new Date() } : {}),
          // The WooCommerce-facing state before the FIRST line edit, so the edited-in-WooCommerce comparison keeps running against what the store holds (drafts have no shop copy).
          ...(current._count.shoppingLinks > 0 && !isDraft && current.wcLineBaseline === null
            ? { wcLineBaseline: { totalForeign: Number(current.totalForeign), lines: existingLines.filter((l) => l.externalLineItemId !== null).map((l) => ({ externalLineItemId: l.externalLineItemId, qty: Number(l.qty), sku: l.sku })), wcLines: wcLinesAtEdit(current.wcSeenLines, existingLines) } as Prisma.InputJsonValue }
            : {}),
          lines: { create: markedLines.map((l) => withCarriedWording(existingLines, l)).flatMap((l, index) => (continued[index] === null ? [{ ...l, couponDiscountAmount: 0 }] : [])) },
        },
      })

      // A return case's next step depends on the line prices and products (nothing to pay, never ships).
      await restageReturnCasesOfOrder(tx, id, { code: 'order_edited', now: new Date(), actorId: actingUserId }, { onlyIfChanged: true })

      // An ALLOCATED order holds no reservation now: it steps back to PROCESSING (as deallocating does) and the re-reservation below promotes it again when stock is reserved.
      if (!isDraft && current.status === 'ALLOCATED') await tx.salesOrder.updateMany({ where: { id, status: 'ALLOCATED' }, data: { status: 'PROCESSING' } })
      if (!isDraft) {
        // RE-RESERVE under the same lock. The reservations the order held (or the stock a normal order of this status would hold) are re-made against the new lines; a hold-state order that held nothing stays unreserved.
        if (allocationsBefore > 0 || ['PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED'].includes(current.status)) {
          const allocation = await allocateSalesOrder(tx as never, { orderId: id, userId: actingUserId, runInCallerTransaction: true })
          allocationResult = allocation
          if (!allocation.success) throw new EditedOrderAllocationError(allocation.error ?? 'Could not re-reserve stock for the edited order')
        }
        // THE POSTED INVOICE: its update is queued in this transaction. An order with no posted invoice has nothing to update (an invoice still queued refused the edit above).
        if (current.accountingInvoiceId) {
          await queueSalesInvoiceForOrder(id, { client: tx as unknown as typeof db, updateInTx: true, onUpdateOutcome: (o) => { invoiceUpdateOutcome = o } })
          // EXPLICITLY queued, shadowed (the producer-side hold) or not owed -- never silence. The update helper returns without asking the queue when the chart or the invoice belongs to another connector than the active one, or
          // the connector cannot update invoices; none of those records an outcome, and that used to commit the edit with the posted invoice left at the old lines. No outcome is a refusal: the edit rolls back.
          const recorded = invoiceUpdateOutcome as { queued: boolean; reason?: string } | null
          if (recorded === null) throw new SalesInvoiceNotQueuedError('the update of the posted invoice was not attempted (the invoice belongs to another accounting connector than the active one, or the active connector cannot update invoices)')
          assertInvoiceQueuedOrNotOwed(recorded)
        }
      }

      // Read back AFTER the re-reservation, which may have moved the status (PROCESSING to ALLOCATED).
      const written = await tx.salesOrder.findUniqueOrThrow({ where: { id }, select: SO_SELECT })
      // THE AUDIT ENTRY, durable: written in this transaction, so an edit that committed always has its record and an edit that rolled back leaves none.
      await logActivityInTransaction(tx, {
        userId: actingUserId,
        entityType: 'SALES_ORDER',
        entityId: id,
        action: isDraft ? 'order_edited' : 'confirmed_order_edited',
        tag: 'audit',
        level: 'INFO',
        description: `${isDraft ? 'Edited draft' : 'Edited confirmed'} sales order ${getSalesOrderReference(current)}`
          + (current._count.shoppingLinks > 0 ? '; the operator acknowledged that the edit does not reach WooCommerce' : ''),
        metadata: {
          status: current.status,
          previousTotalForeign: Number(current.totalForeign),
          totalForeign: prepared.model.totals.totalForeign,
          currency: current.currency,
          previousLineCount: current._count.lines,
          lineCount: lineData.length,
          shopDesyncAcknowledged: current._count.shoppingLinks > 0 ? options?.acknowledgeShopDesync === true : null,
          releasedAllocations: isDraft ? 0 : allocationsBefore,
          invoiceUpdateQueued: current.accountingInvoiceId ? true : false,
        },
      })
      return { written, previous: { totalForeign: Number(current.totalForeign), currency: current.currency, lineCount: current._count.lines }, isDraft, shopLinked: current._count.shoppingLinks > 0 } as const
    }, STOCK_TX_OPTIONS)

    if ('error' in outcome) return { success: false, error: outcome.error }
    const { written, previous } = outcome
    const postCommitWarnings: string[] = []

    await logSalesOrderTaxWarnings(written, input, prepared)
    // An order saved before without VAT on its shipping gains it on this edit: never silently.
    const derived = prepared.shippingRateFromGoods
    if (derived && derived.rate > 0 && !preRead.taxRateName && Number(preRead.shippingForeign) > 0 && previous.totalForeign !== prepared.model.totals.totalForeign) {
      postCommitWarnings.push(`this order had no VAT on its shipping before; shipping is now taxed at the goods' rate, ${derived.name}, and the order total went from ${previous.totalForeign.toFixed(2)} to ${prepared.model.totals.totalForeign.toFixed(2)} ${previous.currency}`)
    }
    if (goneRateName) {
      const now = prepared.shippingRateFromGoods ? `taxed at the goods' rate, ${prepared.shippingRateFromGoods.name}` : 'zero-rated as the goods are'
      postCommitWarnings.push(`the VAT rate "${goneRateName}" is no longer available; shipping is now ${now}, and the order total went from ${previous.totalForeign.toFixed(2)} to ${prepared.model.totals.totalForeign.toFixed(2)} ${previous.currency}`)
    }
    const committedAllocation = allocationResult as Awaited<ReturnType<typeof allocateSalesOrder>> | null
    if (committedAllocation) {
      // After the commit, as autoAllocateOrder does: the allocation attempt's own activity.
      const activity = describeAllocationAttempt(committedAllocation)
      if (activity) await logActivity({ entityType: 'SALES_ORDER', entityId: id, tag: 'sales', ...activity })
      if ((committedAllocation.unallocatedQty ?? 0) > 0) postCommitWarnings.push(`${committedAllocation.unallocatedQty} unit(s) could not be reserved and are on backorder`)
    }
    // THE STOREFRONT STOCK SYNC: the products the re-reservation touched AND the products whose reservations the edit released (a product the edit removed is not seen by the re-reservation, but its freed stock is owed to the shop).
    const stockSyncProductIds = [...new Set([...(committedAllocation?.syncProductIds ?? []), ...releasedProductIds])]
    if (stockSyncProductIds.length > 0) {
      try {
        await enqueueStockSync(stockSyncProductIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
        postCommitWarnings.push('the storefront stock update for this edit could not be queued; stock levels in the shop may lag until the next stock sync')
      }
    }
    try { revalidatePath('/sales'); revalidatePath(`/sales/${id}`) } catch { /* cache refresh only */ }
    const mapped = mapSoRow(written)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'INFO',
      description: mapped.isQuote ? `Edited quote ${mapped.displayOrderNumber}` : `${outcome.isDraft ? 'Edited draft' : 'Edited confirmed'} sales order ${mapped.displayOrderNumber}`,
      metadata: {
        orderNumber: mapped.displayOrderNumber,
        previousTotalForeign: previous.totalForeign,
        previousCurrency: previous.currency,
        previousLineCount: previous.lineCount,
        totalForeign: mapped.totalForeign,
        currency: mapped.currency,
        lineCount: lineData.length,
        confirmed: !outcome.isDraft,
        shopLinked: outcome.shopLinked,
      },
    })
    return postCommitWarnings.length > 0 ? { success: true, order: mapped, postCommitWarnings } : { success: true, order: mapped }
  } catch (e) {
    if (e instanceof CustomerAnonymisedError) return { success: false, error: e.message }
    if (e instanceof EditedOrderAllocationError) return { success: false, error: `Stock could not be re-reserved for the edited order, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoiceOriginalDateUnknownError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof PendingDocumentDeletionError) return { success: false, error: e.message }
    if (e instanceof SalesInvoiceDiscountSplitTaxCodeError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoiceUncertainGiftCardError || e instanceof SalesInvoiceGiftCardError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoiceExtraWithoutTaxCodeError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoicePostedCodesAmbiguousError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoiceEuTreatmentError) return { success: false, error: `The edit was refused, so nothing was changed: ${e.message}` }
    if (e instanceof SalesInvoiceDoesNotReconcileError || e instanceof SalesInvoiceNotQueuedError) return { success: false, error: `The edit would leave the order's invoice out of step with its total, so nothing was changed: ${e.message}` }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to edit sales order: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/** How to change the destination country of a manual draft, for the addresses edit's refusal: the full edit, or, where it is blocked, what stops it and the ways that remain. */
function destinationChangeWayOut(gate: SalesOrderEditInput): string {
  const block = resolveSalesOrderEditBlock(gate)
  if (!block) return 'Change the country with Edit order, which chooses the rates again.'
  const clone = 'Clone the order (More actions) and change the country on the copy with Edit order.'
  // Offered only when the payment is all that stands in the way.
  const paymentOnly = block.code === 'PAYMENT' && (gate.payments ?? 0) > 0 && !resolveSalesOrderEditBlock({ ...gate, payments: 0, paid: false })
  const way = paymentOnly ? `Remove the payment (Payments, on this page), then use Edit order; or ${clone.charAt(0).toLowerCase()}${clone.slice(1)}` : clone
  return `Edit order is not available: ${block.reason} ${way}`
}

/**
 * Whether a goods line the order holds on zero-rated output would get another rate for `destination`: the shared picker's answer, so goods that are zero-rated there too (UK zero-rated goods, another
 * export) do not count.
 */
async function zeroRatedGoodsWouldChange(tx: Prisma.TransactionClient, orderId: string, destination: string | null): Promise<boolean> {
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { taxRateName: true, lines: { select: { id: true, taxRate: { select: { accountingTaxType: true } }, product: { select: { taxCategory: true } } } } } })
  const zeroRated = order.lines.filter((l) => l.taxRate?.accountingTaxType === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE)
  if (zeroRated.length === 0) return false
  const named = order.taxRateName ? await tx.taxRate.findFirst({ where: { name: order.taxRateName, active: true }, select: taxRateProfileSelect }) : null
  const profile = named ? resolvedTaxRateFromProfile(named, 'fallback') : null
  const resolved = await resolveLineTaxRateBatch(
    zeroRated.map((l) => ({ id: l.id, productCategory: l.product?.taxCategory ?? ('STANDARD' as TaxCategory) })),
    {
      destinationCountry: destination,
      usedFor: 'SALES',
      orderDefault: {
        id: profile?.taxRateId ?? null,
        name: profile?.taxRateName ?? order.taxRateName,
        rate: profile?.taxRateValue ?? 0,
        accountingTaxType: profile?.accountingTaxType ?? null,
        isCompound: profile?.isCompound ?? false,
        reverseCharge: profile?.reverseCharge ?? false,
        reportingCategory: profile?.reportingCategory ?? null,
        components: profile?.components ?? [],
      },
    },
    tx,
  )
  return [...resolved.values()].some((r) => r.accountingTaxType !== EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE || r.taxRateValue > 0)
}

/**
 * Edit only an order's ADDRESSES and NOTES: the one edit a dispatched order allows (the goods have left, so its lines cannot change), and available to any order that is not cancelled, closed or erased.
 * Nothing about stock, money or the invoice is touched. For an order from the shop the same acknowledgement as the full edit is required (`acknowledgeShopDesync: true`), and the order is marked as edited in IMS so a later
 * shop delivery does not write its copy back. The order's updatedAt moves, so a pushed, not-yet-dispatched order is an amendment candidate of the warehouse push sweep (a dispatched one is not: the sweep only amends orders
 * the warehouse can still change).
 */
export async function updateSalesOrderAddressesAndNotes(
  id: string,
  input: { billingAddress?: unknown; shippingAddress?: unknown; notes?: string; internalNotes?: string },
  expectedUpdatedAt: string,
  options?: UpdateSalesOrderOptions,
): Promise<{ success: boolean; error?: string; warning?: string }> {
  try {
    const session = await requirePermission('sales.create')
    const actingUserId = session.user.id ?? null
    // THE WAREHOUSE GATE for an order not yet dispatched: its address and notes reach the warehouse order through the same amendment, so the edit waits for the same answer (see order-edit-wms-gate.ts). A dispatched order is never amended.
    const dispatchedStatuses = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']
    const preRead = await db.salesOrder.findUnique({ where: { id }, select: { status: true } })
    let wmsGateOrderId: string | null | undefined
    if (preRead && !dispatchedStatuses.includes(preRead.status)) {
      const gate = await resolveOrderEditWmsGate(id, 'addresses and notes')
      if (!gate.ok) return { success: false, error: gate.error }
      wmsGateOrderId = gate.externalOrderId
    }
    const outcome = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, id)
      const current = await tx.salesOrder.findUnique({
        where: { id },
        select: { status: true, erasedAt: true, updatedAt: true, orderNumber: true, externalOrderNumber: true, billingAddress: true, shippingAddress: true, accountingInvoiceId: true, _count: { select: { shoppingLinks: true } }, wmsOrderPush: { select: { externalOrderId: true } } },
      })
      if (!current) return { error: 'Order not found' } as const
      const block = resolveSalesOrderAddressEditBlock({ status: current.status, erased: current.erasedAt !== null })
      if (block) return { error: block.reason } as const
      // Gate read for an order that was not dispatched: still the same warehouse order, and the order was not dispatched in between.
      if (!dispatchedStatuses.includes(current.status) && (wmsGateOrderId === undefined || (current.wmsOrderPush?.externalOrderId ?? null) !== wmsGateOrderId)) {
        return { error: 'The order or its warehouse order changed while the edit was being checked. Reload the order and edit it again. Nothing was changed.' } as const
      }
      const desyncRefusal = shopDesyncAcknowledgementRefusal(current._count.shoppingLinks > 0, options?.acknowledgeShopDesync)
      if (desyncRefusal) return { error: desyncRefusal } as const
      const stale = staleEditRefusal(current, expectedUpdatedAt)
      if (stale) return { error: stale } as const
      // THE VAT RATES FOLLOW THE DESTINATION, and this edit does not choose them again. A manual draft (not yet invoiced) may therefore not move its destination country here, whether or not the full edit is open
      // to it (a draft finalises on the rates it holds). A confirmed order may, with a warning when it would leave goods zero-rated as an export. A shop order's rates come from the shop.
      let warning: string | undefined
      if (current._count.shoppingLinks === 0) {
        const before = await salesOrderDestinationCountry(current.shippingAddress, current.billingAddress, tx)
        const after = await salesOrderDestinationCountry(input.shippingAddress, input.billingAddress, tx)
        const move = `from ${before?.toUpperCase() ?? 'no country'} to ${after?.toUpperCase() ?? 'no country'}`
        if (before !== after && current.status === 'DRAFT' && !current.accountingInvoiceId) {
          const guard = await tx.salesOrder.findUniqueOrThrow({ where: { id }, select: EDIT_GUARD_SELECT })
          const { gate } = await readOrderEditGateInput(tx, id, guard)
          return { error: `This change moves the order's destination ${move}, which can change its VAT rates, and editing the addresses does not choose them again. ${destinationChangeWayOut(gate)} Nothing was changed.` } as const
        }
        if (before !== after && current.status !== 'DRAFT' && before && takesExportZeroRate(before) && await zeroRatedGoodsWouldChange(tx, id, after)) {
          warning = `This order's destination moved ${move}, but its VAT rates were not chosen again: goods are still on the zero-rated export rate, so its invoice stays zero-rated. Once the invoice is in the accounting system, open it there and check its VAT for the new destination; if VAT is due, correct that invoice in the accounting system; do not raise a second one.`
        }
      }
      await tx.salesOrder.update({
        where: { id },
        data: {
          billingAddress: (input.billingAddress ?? Prisma.DbNull) as Prisma.InputJsonValue,
          shippingAddress: (input.shippingAddress ?? Prisma.DbNull) as Prisma.InputJsonValue,
          notes: input.notes || null,
          internalNotes: input.internalNotes || null,
          ...(current._count.shoppingLinks > 0 ? { editedInImsAt: new Date() } : {}),
        },
      })
      await logActivityInTransaction(tx, {
        userId: actingUserId,
        entityType: 'SALES_ORDER',
        entityId: id,
        action: 'order_addresses_edited',
        tag: 'audit',
        level: 'INFO',
        description: `Edited the addresses and notes of sales order ${getSalesOrderReference({ id, ...current })} (status ${current.status})`
          + (current._count.shoppingLinks > 0 ? '; the operator acknowledged that the edit does not reach WooCommerce' : ''),
        metadata: { status: current.status, shopDesyncAcknowledged: current._count.shoppingLinks > 0 ? options?.acknowledgeShopDesync === true : null },
      })
      if (warning) {
        await logActivityInTransaction(tx, {
          userId: actingUserId,
          entityType: 'SALES_ORDER',
          entityId: id,
          action: 'order_destination_vat_warning',
          tag: 'sales',
          level: 'WARNING',
          description: `${getSalesOrderReference({ id, ...current })}: ${warning}`,
          metadata: { status: current.status },
        })
      }
      return { ref: getSalesOrderReference({ id, ...current }), status: current.status, warning } as const
    }, STOCK_TX_OPTIONS)
    if ('error' in outcome) return { success: false, error: outcome.error }
    try { revalidatePath('/sales'); revalidatePath(`/sales/${id}`) } catch { /* cache refresh only */ }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'INFO',
      description: `Edited addresses and notes of sales order ${outcome.ref}`,
      metadata: { orderNumber: outcome.ref, status: outcome.status },
    })
    return outcome.warning ? { success: true, warning: outcome.warning } : { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to edit the addresses and notes of a sales order: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/**
 * Queue the accounting sales invoice for an existing SalesOrder. Used when a
 * draft order is finalised (DRAFT → PENDING_PAYMENT / PROCESSING / etc.) — the
 * invoice was skipped at creation time and must now be sent to Xero.
 *
 * Safe to call multiple times. Once the connector has returned an external
 * invoice id, IMS cannot mutate that accounting document through this create
 * queue; attempts are logged so post-push changes are not silently dropped.
 */
async function queueSalesInvoiceForOrder(id: string, options?: { checkOnly?: boolean; client?: typeof db; enqueueInTx?: boolean; updateInTx?: boolean; onUpdateOutcome?: (outcome: { queued: boolean; reason?: string }) => void }): Promise<void> {
  // `client` is the creating transaction when the order is not committed yet (the pre-commit reconciliation of a live order).
  const reader = options?.client ?? db
  const so = await reader.salesOrder.findUnique({
    where: { id },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      currency: true,
      fxRateToBase: true,
      customerName: true,
      customerEmail: true,
      shippingForeign: true,
      shippingBase: true,
      taxRateName: true,
      taxRatePercent: true,
      pricesIncludeVat: true,
      shippingAddress: true,
      billingAddress: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      discountAmount: true,
      discountTaxSplit: true,
      totalForeign: true,
      taxForeign: true,
      // Accepted on the WooCommerce rounding allowance: every invoice built for it must total the order (plus its store credit, which the document states in full).
      ledgerTotalPinned: true,
      storeCreditForeign: true,
      accountingInvoiceId: true,
      // The invoice's document date is the storefront creation day (else the stamp written when the first post went out): an UPDATE keeps it.
      externalCreatedAt: true,
      invoicedAt: true,
      // o3d-j625 r3 (Codex HIGH 2): and whose invoice it is, for the UPDATE arm below — the id survives a
      // connector switch and the chart cannot speak for it.
      accountingInvoiceConnector: true,
      invoiceNumber: true,
      lines: {
        select: {
          sku: true,
          description: true,
          qty: true,
          unitPriceBase: true,
          unitPriceForeign: true,
          discountAmount: true,
          // The part of the line discount that came from a coupon, recorded at import: an update of a coupon-shaped invoice moves only this part.
          couponDiscountAmount: true,
          totalForeign: true,
          taxForeign: true,
          productId: true,
          taxRateId: true,
          wclcFeeKind: true,
          giftCard: true,
          taxRate: {
            select: {
              accountingTaxType: true,
              reverseCharge: true,
              name: true,
              isCompound: true,
              components: { where: { active: true }, select: { id: true }, take: 1 },
            },
          },
        },
      },
    },
  })
  if (!so) return
  const settings = await getAccountingSettings()
  if (!settings.syncEnabled) return
  const roundToOrderTotal = (await getSettingValue('xero_round_to_order_total_enabled')) === 'true'
  if (reverseChargeSwapMissing(so.lines, settings.reverseChargeSalesTaxType)) throw new SalesInvoiceReverseChargeSwapNotSetError(so.currency)
  const multiComponentRateNames = multiComponentTaxRateNames(so.lines)
  if (multiComponentRateNames.length > 0 && !options?.checkOnly) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'sales_invoice_tax_components_not_pushed',
      tag: 'accounting',
      level: 'WARNING',
      description: `Multi-component tax rates on this order will post to the accounting system as a single TaxType: ${multiComponentRateNames.join(', ')}. Configure the equivalent TaxComponents on the accounting side or the per-component breakdown will not appear on the VAT return.`,
      metadata: { taxRateNames: multiComponentRateNames },
    })
  }

  const { getNumberingFormats } = await import('./company')
  const numbering = await getNumberingFormats()
  const manualPrefix = numbering.inv_prefix
  const orderNumber = getSalesOrderReference(so)

  const orderDefaultRate = so.taxRateName
    ? await reader.taxRate.findFirst({
        where: { name: so.taxRateName, active: true },
        select: { id: true, accountingTaxType: true },
      })
    : null
  const orderDefaultTaxType = orderDefaultRate?.accountingTaxType ?? null

  const vatPct = Number(so.taxRatePercent ?? 0)
  // (An order whose gross prices have no header rate never gets here: createSalesOrder refuses it and updateSalesOrderStatus refuses to finalise a stored one.)
  // The basis of the stored amounts, not the display flag (see storedAmountsIncludeVat): a WooCommerce order is net whatever the store shows.
  const lineAmountsIncludeTax = storedAmountsIncludeVat(so) && vatPct > 0

  // Shipping is stored NET on the SalesOrder. Reconstruct gross when
  // sending inclusive so Xero calculates the correct tax.
  const shippingNetForeign = Number(so.shippingForeign ?? 0)
  const shippingSendForeign = lineAmountsIncludeTax
    ? roundDecimalNumber(toDecimal(shippingNetForeign).mul(toDecimal(1).add(vatPct)), 4)
    : shippingNetForeign

  // `discountAmount` is stored in the same inclusive/exclusive convention as
  // the order (matching WC import), so it can be passed through directly.
  const discountForeign = roundDecimalNumber(so.discountAmount ?? 0, 2)

  // An order whose discount tax was apportioned across its line rates posts the discount as one negative line PER tax code (same account), so the ledger's VAT per rate is the order's: the single
  // header-rate line would put the discount's VAT on the wrong rate. `discountAmount` stays the document's total; an order priced the header-rate way carries no parts and posts as before.
  // Each group's code is read from its rate now (refreshedDiscountSplit), as the goods lines' codes are and as the finalisation check reads it, so the two cannot disagree.
  const storedDiscountSplit = discountForeign > 0 ? parseDiscountTaxSplit(so.discountTaxSplit) : null
  const discountSplit = storedDiscountSplit ? await refreshedDiscountSplit(reader, storedDiscountSplit) : null
  // AN UPDATE OF A POSTED INVOICE KEEPS ITS POSTED CODES (owner ruling: a later remap only affects new invoices). Each line whose VAT rate the posted record names is sent on the code that rate's lines were posted
  // on; a new rate, a line with no rate and the no-tax fee take the current code. The same for the discount's per-rate parts, the single header-rate discount and shipping. With no usable record (none, an update in
  // flight, an unreadable one) every code is the current one, as before, and the update writes an activity WARNING saying so (below). A first post has no accounting invoice id and reads nothing.
  const postedRecord = so.accountingInvoiceId ? await readPostedInvoiceRecord(reader, so.id, so.accountingInvoiceId, { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, allowPendingUpdate: true }) : null
  let posted = postedRecord?.codes ?? null
  // AN EXPORT WITH NO ORDER VAT (lib/tax/export-order-zero-rate.ts): shipping and the header discount would go out with no code, or on "No VAT", and be refused; they take the zero-rated output rate the goods are on.
  const exportZeroRate = shippingSendForeign > 0 || discountForeign > 0
    ? await loadExportOrderZeroRate(reader, so, {
        orderDefaultTaxType,
        // The code each goods line is SENT on (the posted one on an update).
        lineTaxType: (l) => updateLineTaxType(posted, l.taxRateId, resolveSalesLineTaxType({ baseTaxType: l.taxRate?.accountingTaxType ?? orderDefaultTaxType, reverseCharge: l.taxRate?.reverseCharge, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType })),
      })
    : null
  // The rate shipping's code is read from.
  const shippingRate = exportZeroRate && shippingSendForeign > 0 ? exportZeroRate : orderDefaultRate
  // The reason the update falls back to the current codes (the warning's), when it does.
  let postedFallbackReason: string | null = postedRecord && posted === null ? (postedRecord.reason ?? 'no-record') : null
  // THE POSTED CODES THIS BUILD WOULD KEEP: those of the lines' rates the record names, shipping and the header discount (only while the default rate is the one they were read from), and the discount parts of the split.
  // A kept code the tenant has since ARCHIVED (the organisation-specific codes of the active Xero tenant, as the retired-code guard reads them) would be refused by the ledger, and one a tax re-key RETIRED is refused by the
  // retired-code guard at the enqueue (so every retry would rebuild the same refused payload): either way the update falls back to the current codes, with the warning.
  if (posted) {
    const defaultRateId = orderDefaultRate?.id ?? null
    const keptCodes = new Set<string>()
    for (const l of so.lines) { const code = postedLineTaxType(posted, l.taxRateId); if (code) keptCodes.add(code) }
    for (const code of [postedShippingTaxType(posted, shippingRate?.id ?? null), postedHeaderDiscountTaxType(posted, exportZeroRate?.id ?? defaultRateId), ...(storedDiscountSplit ?? []).map((entry) => postedDiscountTaxType(posted, entry, defaultRateId))]) if (code) keptCodes.add(code)
    const kept = [...keptCodes]
    const retired = parseRetiredCodes((await reader.setting.findUnique({ where: { key: RETIRED_CODES_SETTING }, select: { value: true } }))?.value)
    if (kept.some((code) => Object.prototype.hasOwnProperty.call(retired, code))) { posted = null; postedFallbackReason = 'retired-code' }
    // The archive check only runs when the active tenant's tax list is known: with no stored tenant nothing can be said about a code, and the posted code stays.
    else if (kept.length > 0 && await reader.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })) {
      const live = await validLiveCodes(reader as never, kept)
      if (kept.some((code) => !live.has(code) && !isNoTaxType(code))) { posted = null; postedFallbackReason = 'archived-code' }
    }
  }
  // A record that names no line's rate (an older WooCommerce invoice, a scheme-retyped one) cannot keep any line's code: flagged like a missing record, though the update still builds.
  if (posted && posted.lineCodeByRateId.size === 0 && so.lines.some((l) => l.taxRateId)) postedFallbackReason = 'record-names-no-line-rates'
  const postedAmbiguity = postedCodesAmbiguityRefusal(posted, [...so.lines.map((l) => l.taxRateId), ...(storedDiscountSplit ?? []).map((entry) => entry.taxRateId)])
  if (postedAmbiguity) throw new SalesInvoicePostedCodesAmbiguousError(postedAmbiguity, so.currency)
  // Gift cards the posted invoice carried stay on No VAT, lines and their share of a split discount (lib/domain/sales/invoiced-gift-card-update.ts).
  const giftCards = await invoicedGiftCardsOnUpdate(reader, so)
  const partTaxTypeOf = (entry: DiscountTaxSplitEntry) => postedDiscountTaxType(posted, entry, orderDefaultRate?.id ?? null) ?? discountSplitEntryTaxType(entry, { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType })
  const discountPartsOrNull = discountSplit
    ? invoiceDiscountParts({
        split: discountSplit,
        lineAmountsIncludeTax,
        totalAmount: discountForeign,
        taxTypeOf: partTaxTypeOf,
      })
    : []
  if (discountPartsOrNull === null) throw new SalesInvoiceDiscountSplitError(discountForeign, so.currency)
  // A group with no tax code would reach the sync processor and be refused there ("NOTHING WAS SENT"): refused here, so the create, edit or finalisation that queues it is rolled back with a reason.
  // The same rule the save and the finalisation ask first (discountSplitTaxCodeRefusalFor); this is the backstop under the order's own transaction.
  const discountSplitCodeRefusal = discountSplit ? discountSplitTaxCodeRefusal(discountSplit.filter((entry) => !giftCards.isCardDiscountGroup(entry) && postedDiscountTaxType(posted, entry, orderDefaultRate?.id ?? null) === null), { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType }, 'invoice') : null
  if (discountSplitCodeRefusal) throw new SalesInvoiceDiscountSplitTaxCodeError(discountSplitCodeRefusal, so.currency)
  const discountParts = discountPartsOrNull

  // o3d-k26m.1: prefer the number already recorded on the order over one derived here. See
  // lib/domain/accounting/sales-invoice-number.ts — the create is an upsert on InvoiceNumber, so
  // two routes deriving two numbers for one order post two documents.
  const { invoiceNumber: accountingInvoiceNumber } = resolveSalesInvoiceNumberForPost({
    persistedInvoiceNumber: so.invoiceNumber,
    fallbackPrefix: manualPrefix,
    orderReference: orderNumber,
  })

  // A first post is dated today; an UPDATE of a posted invoice keeps the date the invoice already has: the date in the payload of the row that posted it, else the storefront creation day, else the stored stamp.
  // None readable: the update is refused (never today's date, which would move the invoice into the period of the edit).
  const postedPayloadDate = so.accountingInvoiceId ? await readPostedSalesInvoiceDate(reader, so.id, so.accountingInvoiceId) : null
  const documentDay = originalSalesInvoiceDay({ accountingInvoiceId: so.accountingInvoiceId, postedPayloadDate, externalCreatedAt: so.externalCreatedAt, invoicedAt: so.invoicedAt })
  // Refused only when the update would really be SENT. Under the enforced Xero hold the update is only recorded as a shadow (nothing is delivered), so it is recorded with today's date and
  // flagged `dateUnknown`, and the edit goes through: refusing it would block an edit that sends nothing, with no way out in IMS.
  // The decision is the facade's own (xeroProducerSeamVerdict: the chart's connector, the update type and a payload carrying the date it would send), and the facade refuses a `dateUnknown` payload that is not a shadow (a backstop).
  // The hold not enforced (legacy) sends only when the enqueue would not answer not-configured: Xero is the chart and the document's connector and the update type is switched on.
  const today = businessDateYmd(new Date())
  let dateUnknown = false
  if (documentDay === null) {
    const typeEnabled = settings.connector === 'xero' ? await isAccountingSyncTypeEnabledFor('xero', 'SALES_INVOICE_UPDATE').catch(() => true) : false
    if (salesInvoiceUpdateDateDecision({ documentDay, today, chartConnector: settings.connector, documentConnector: so.accountingInvoiceConnector, typeEnabled }) === 'refuse') throw new SalesInvoiceOriginalDateUnknownError()
    dateUnknown = true
  }

  // Shipping and the single header discount keep the posted code only while the order's default rate is still the rate the record read it from (an edit that changes the header rate, or a WooCommerce zero-rated postage bound
  // to its own rate, takes the current code, as it always did).
  const shippingCurrentType = shippingRate?.accountingTaxType ?? undefined
  const shippingSentType = postedShippingTaxType(posted, shippingRate?.id ?? null) ?? shippingCurrentType
  const discountRate = exportZeroRate && discountForeign > 0 ? exportZeroRate : orderDefaultRate
  const discountCurrentType = discountRate?.accountingTaxType ?? undefined
  const discountSentType = postedHeaderDiscountTaxType(posted, discountRate?.id ?? null) ?? discountCurrentType
  const currentPartType = (rateId: string): string | null => {
    const entry = (discountSplit ?? []).find((e) => e.taxRateId === rateId)
    return entry ? discountSplitEntryTaxType(entry, { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType }) : null
  }

  // AN EDIT KEEPS THE INVOICE'S SHAPE (lib/domain/accounting/coupon-discount-shape.ts): an update of an invoice posted with its coupon discount on the discount account is built stamped, so the connector rebuilds it the same way
  // (each discounted line gross, its discount on the discount account) instead of netting the discount back into sales. Read from the order's own invoice rows, not the switch; an invoice shape that cannot be established leaves the
  // update unstamped and the poster refuses it (nothing is sent). An order that never carried the stamp reads two cheap rows and is built exactly as before.
  const updateCouponShape = so.accountingInvoiceId ? await resolveOrderCouponShape(reader as unknown as Parameters<typeof resolveOrderCouponShape>[0], so.id) : null
  const payload = {
    ...(updateCouponShape?.shape === 'new' ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true as const } : {}),
    invoiceNumber: accountingInvoiceNumber,
    contactName: so.customerName ?? 'Unknown',
    contactEmail: so.customerEmail ?? undefined,
    // An UPDATE of a posted invoice keeps the ORIGINAL document date (an edit or a return-exchange on 2 Oct must not move a 30 Sep invoice into the next VAT period); see originalSalesInvoiceDay.
    date: documentDay ?? today,
    ...(dateUnknown ? { dateUnknown: true } : {}),
    currency: so.currency,
    // Stamp IMS's FX rate on the document so Xero doesn't apply
    // its own daily rate (which causes 1-3 % drift on multi-currency
    // invoices). Connector adapter inverts to the platform's convention.
    // o3d-q0x56.3: the order's STORED booked rate, or absent. A foreign document without one is refused at the enqueue and again at the connector.
    currencyRateToBase: usableStoredFxRate(so.fxRateToBase)?.toNumber(),
    reference: orderNumber,
    lines: so.lines.map((l) => {
      const qty = Number(l.qty)
      const discForeign = Number(l.discountAmount ?? 0)
      // Reverse-charge B2B: customer self-accounts, so we swap to the
      // configured reverse-charge accounting tax type (shared helper, same
      // logic as the credit-note path — see resolveSalesLineTaxType).
      // A FEE the shop charged no tax on is stored as a line with no product, no tax rate and no VAT (the WooCommerce importer's forced no-tax fee).
      // It is sent on the explicit no-tax code, naming why, as the importer's own invoice sends it: left to the fall-through it takes the order's TAXABLE
      // default code and the ledger adds VAT to a fee nobody charged VAT on. Derived from the stored line, so a clone carries it with the line.
      // A gift card is money owed, not a sale: the liability account on No VAT, never Sales (lib/domain/accounting/gift-card-sold-account.ts). One that carries VAT is refused below.
      const isCard = l.giftCard === true
      const isNoVatCard = isCard && Number(l.taxForeign ?? 0) <= 0.000001
      const isNoTaxFee = !isCard && isStoredUntaxedFee(l)
      const currentLineTaxType = resolveSalesLineTaxType({
        baseTaxType: l.taxRate?.accountingTaxType ?? orderDefaultTaxType,
        reverseCharge: l.taxRate?.reverseCharge,
        reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType,
      })
      const taxType = isNoTaxFee || isNoVatCard ? NO_TAX_TYPE : updateLineTaxType(posted, l.taxRateId, currentLineTaxType)
      // A POSTED code that is no longer the rate's current code is bound under the `posted…` key the retired-code guard never reads: the guard reads a binding as "the code this rate carries now" and would refuse a re-sent
      // posted code for a rate a re-key cleared, for ever. The reader (postedTaxCodesFromPayload) reads either key, so the next refund or update still finds the rate.
      const keptPostedCode = !isNoTaxFee && !isNoVatCard && taxType !== currentLineTaxType
      return {
        itemCode: l.sku ?? undefined,
        description: l.description ?? l.sku ?? 'Item',
        quantity: qty,
        unitAmount: Number(l.unitPriceForeign),
        accountCode: isCard ? (isNoVatCard ? giftCardSoldAccountCode(settings) : '') : settings.salesAccount,
        taxType,
        // The rate this line's code was read from (never sent), bound whenever the line has one, with the basis the code was derived on (a sales goods line): the enqueue guard checks a retired code is
        // still that rate's code and, for a rate a re-key cleared, that the type sent is the one this same derivation gives now. lib/tax/retired-tax-code-guard.ts.
        ...(isNoVatCard ? {} : keptPostedCode && l.taxRateId ? { postedFromRateId: l.taxRateId, postedFromRateBasis: 'sales_line' } : rateBinding(l.taxRateId, 'sales_line')),
        ...(isNoTaxFee ? { noTaxKind: 'fee-no-tax' as const } : isNoVatCard ? { noTaxKind: 'gift-card-no-tax' as const } : {}),
        discountAmount: discForeign > 0 ? discForeign : undefined,
        // Only on a coupon-shaped update: the part of the discount that is the coupon's, so a discount added by hand after import stays netted. A line that never recorded one is absent (its whole discount is the coupon's).
        ...(updateCouponShape?.shape === 'new' && l.couponDiscountAmount !== null && l.couponDiscountAmount !== undefined ? { couponDiscountAmount: Number(l.couponDiscountAmount) } : {}),
      }
    }),
    shippingAmount: shippingSendForeign > 0 ? shippingSendForeign : undefined,
    shippingDescription: 'Shipping',
    shippingAccountCode: settings.shippingAccount || undefined,
    shippingTaxType: shippingSentType,
    ...(shippingSentType !== shippingCurrentType && shippingRate?.id ? { shippingPostedFromRateId: shippingRate.id, shippingPostedFromRateBasis: 'plain' } : rateBinding(shippingRate?.id, 'plain', 'shipping')),
    discountAmount: discountForeign > 0 ? discountForeign : undefined,
    discountAccountCode: settings.discountAccount || undefined,
    discountTaxType: discountSentType,
    ...(discountSentType !== discountCurrentType && discountRate?.id ? { discountPostedFromRateId: discountRate.id, discountPostedFromRateBasis: 'plain' } : rateBinding(discountRate?.id, 'plain', 'discount')),
    ...(discountParts.length > 0
      ? { discountParts: discountParts.map((part) => ({ amount: part.amount, taxType: part.taxType ?? undefined, ...(part.taxRateId && part.taxType !== (currentPartType(part.taxRateId) ?? undefined) ? { postedFromRateId: part.taxRateId, postedFromRateBasis: 'sales_line' } : rateBinding(part.taxRateId, 'sales_line')) })) }
      : {}),
    lineAmountsIncludeTax,
    // o3d-hqvrp.389, behind `xero_round_to_order_total_enabled` (off by default; with it off the payload is byte for byte what it was): the connector posts a Rounding line so the
    // document totals what the order totals. Not part of the posting key (lib/accounting/payload-key.ts).
    // An order accepted on the rounding allowance carries the figure whatever the setting says, and the connector refuses the document if it cannot meet it.
    ...(so.ledgerTotalPinned
      ? { orderTotal: toDecimal(so.totalForeign).add(toDecimal(so.storeCreditForeign ?? 0)).toNumber(), orderTotalRequired: true as const }
      : roundToOrderTotal ? { orderTotal: Number(so.totalForeign) } : {}),
  }

  // AN UPDATE OF AN IMPORTED ORDER'S INVOICE KEEPS ITS EU VAT TREATMENT (lib/domain/sales/imported-order-invoice-treatment.ts). A refusal is thrown below, only where the update really is queued.
  const euUpdate = options?.updateInTx && so.accountingInvoiceId && settings.connector === 'xero'
    ? await treatImportedOrderUpdate(reader, { accountingInvoiceId: so.accountingInvoiceId, payload: payload as unknown as TreatablePayload, order: so, feeAccount: settings.euFeeAccount, roundingAccount: settings.roundingDifferenceAccount })
    : null
  // A document the EU treatment built has decided its own codes.
  const uncodedMaybeCards = euUpdate?.kind !== 'treated' ? giftCards.apply(payload, discountSplit, partTaxTypeOf) : []

  const sentCodes = [...new Set([...payload.lines.map((l) => l.taxType), payload.shippingTaxType, payload.discountTaxType, ...(payload.discountParts ?? []).map((part) => part.taxType)].filter((c): c is string => typeof c === 'string' && c.trim() !== '' && !isNoTaxType(c)))]
  const codeRates = sentCodes.length ? await reader.taxRate.findMany({ where: { accountingTaxType: { in: sentCodes }, active: true }, select: { accountingTaxType: true, rate: true } }) : []
  const rateOfSentCode = (code: string | null | undefined): number | null => {
    if (typeof code !== 'string' || code.trim() === '') return null
    if (isNoTaxType(code)) return 0
    const rates = new Set(codeRates.filter((r) => r.accountingTaxType === code).map((r) => Number(r.rate)))
    // A posted code a remap left on no active rate is priced at the rate the record bound it to.
    if (rates.size === 0) for (const pct of posted?.ratesByCode.get(code) ?? []) rates.add(Number(pct))
    return rates.size === 1 ? [...rates][0]! : null
  }
  // The invoice must book to the order's own total (lib/domain/sales/sales-invoice-reconciliation.ts): refused here rather than queued.
  // Only what the connector will actually send is reconciled (one shared decision, lib/domain/accounting/sales-document-tax-types.ts): a positive
  // shipping or discount amount whose account is not set is DROPPED by the builder, so it is refused here, naming the missing mapping.
  const droppedExtra = droppedExtraMapping(payload)
  if (droppedExtra === 'shipping') throw new SalesInvoiceExtraNotMappedError('shipping', Number(payload.shippingAmount), so.currency)
  if (droppedExtra === 'discount') throw new SalesInvoiceExtraNotMappedError('discount', Number(payload.discountAmount), so.currency)
  // A treated document has proved its own total.
  const reconciliation = euUpdate?.kind === 'treated' ? null : invoiceReconciliationProblem({
    lineAmountsIncludeTax,
    headerRate: vatPct,
    // The VAT of an exclusive document is what the ledger computes from the code each part is SENT on, so each code is priced here (a no-tax code is 0;
    // a code no active rate carries falls back to the line's stored VAT, and shipping / the discount to the header rate).
    lines: payload.lines.map((l, idx) => ({ quantity: l.quantity, unitAmount: l.unitAmount, discountAmount: l.discountAmount, rate: rateOfSentCode(l.taxType), storedTax: Number(so.lines[idx]?.taxForeign ?? 0) })),
    shippingRate: rateOfSentCode(payload.shippingTaxType),
    discountRate: rateOfSentCode(payload.discountTaxType),
    discountParts: connectorEmitsDiscount(payload) ? payload.discountParts?.map((part) => ({ amount: part.amount, rate: rateOfSentCode(part.taxType) })) : undefined,
    shippingAmount: connectorEmitsShipping(payload) ? payload.shippingAmount : undefined,
    discountAmount: connectorEmitsDiscount(payload) ? payload.discountAmount : undefined,
  }, Number(so.totalForeign))
  if (reconciliation) throw new SalesInvoiceDoesNotReconcileError(reconciliation, so.currency)
  // A gift card line that cannot be posted refuses the document wherever it would really be queued (a switched-off or shadowed posting blocks nothing).
  const giftCardProblem = giftCardLinesProblem(so.lines.map((l) => ({ giftCard: l.giftCard, name: l.description ?? l.sku ?? 'Item', tax: Number(l.taxForeign ?? 0) })), settings)
  const giftCardRefusal = giftCardProblem === null ? null : new SalesInvoiceGiftCardError(giftCardProblem, so.currency)
  if (options?.checkOnly || (!options?.updateInTx && !options?.enqueueInTx)) {
    if (giftCardRefusal && settings.connector && await isAccountingSyncTypeEnabledFor(settings.connector, so.accountingInvoiceId ? 'SALES_INVOICE_UPDATE' : 'SALES_INVOICE')) throw giftCardRefusal
  }
  if (options?.checkOnly) return

  // An UPDATE of a posted invoice built on the rates' CURRENT codes because IMS has no usable record of the posted ones (none, an unconfirmed update behind none, an unreadable one, a posted code the tenant archived, a record that
  // names no line's rate) is flagged with an activity WARNING, written only when the update is really queued (an edit that is refused or shadowed writes nothing).
  const fallbackWarning = so.accountingInvoiceId && postedFallbackReason !== null && euUpdate?.kind !== 'treated'
    ? async () => {
        const reasonText: Record<string, string> = {
          'no-record': 'no record of the posted invoice',
          'in-flight': 'an earlier update is still in flight and no confirmed record sits behind it',
          unusable: 'the newest invoice record is not usable',
          'archived-code': 'a posted tax code has since been archived in the accounting system',
          'retired-code': 'a posted tax code was retired by a tax re-key',
          'record-names-no-line-rates': 'the posted record names no VAT rate for its lines, so the update\'s lines were built on the current codes',
        }
        await (reader as unknown as { activityLog: Pick<typeof db.activityLog, 'create'> }).activityLog.create({
          data: {
            entityType: 'SALES_ORDER',
            entityId: so.id,
            action: 'sales_invoice_update_used_current_tax_codes',
            tag: 'sales',
            level: 'WARNING',
            description: `The update of invoice ${accountingInvoiceNumber} was built on the tax rates' CURRENT codes, not the codes the invoice was posted with, because ${reasonText[postedFallbackReason!] ?? postedFallbackReason}. If a tax rate was re-mapped since the invoice was posted, check the invoice's VAT in the accounting system after the update.`,
            metadata: { orderId: so.id, accountingInvoiceId: so.accountingInvoiceId, reason: postedFallbackReason, lines: so.lines.map((l, i) => ({ description: l.description, taxRateId: l.taxRateId, accountingTaxType: payload.lines[i]?.taxType ?? null })) },
          },
        })
      }
    : null

  if (options?.updateInTx) {
    // AN UPDATE OF A POSTED INVOICE whose shipping or discount carries no tax code would be refused when it is posted, after the edit had reported success (a manual order moved from an export destination to a
    // home one, say). Where the update really is queued, the edit is refused instead, with the reason; one that is not sent (switched off, shadowed) blocks nothing. Manual orders only.
    const uncoded = hasImportedWooLink(so.shoppingLinks) ? [] : findSalesDocumentTaxTypeProblems({ ...payload, lines: [] }).filter((problem) => problem.kind !== 'inconsistent')
    // AN EDIT OF A CONFIRMED ORDER WITH A POSTED INVOICE: the update of that document is queued INSIDE the edit's transaction (the caller holds the order row lock and has already rewritten the lines, which `reader` -- the same
    // transaction -- read above), so the edit and the update that it owes commit together or not at all. The same helper as ever does the queueing, with the facade's transactional enqueue handed in as its queue: the chart and
    // document provenance guards, the producer-side hold (a shadow is recorded and nothing is sent) and the refusal inbox all apply as they did.
    if (!options.client) throw new Error('queueSalesInvoiceForOrder: updateInTx needs the transaction')
    if (!so.accountingInvoiceId) throw new Error('queueSalesInvoiceForOrder: updateInTx is for an order that already has an accounting invoice')
    const tx = options.client as unknown as Prisma.TransactionClient
    // #1132 MED-4: no update of an invoice whose delete is pending, read under the order lock the caller holds (the lock the delete request takes).
    await assertNoPendingDeletion(so.id, tx)
    const updatePayload = { ...(euUpdate?.kind === 'treated' ? euUpdate.payload : payload), accountingInvoiceId: so.accountingInvoiceId }
    const idempotencyKey = accountingPayloadKey(`sales-invoice-update:${so.id}:${so.accountingInvoiceId}`, updatePayload)
    const { getActiveAccountingConnectorInfo } = await import('@/lib/accounting')
    await queueSalesInvoiceUpdateForExistingAccountingInvoice({
      salesOrderId: so.id,
      orderNumber,
      accountingInvoiceId: so.accountingInvoiceId,
      payload: updatePayload,
      idempotencyKey,
      chartConnector: settings.connector,
      documentConnector: asRoutableAccountingConnector(so.accountingInvoiceConnector),
    }, {
      getActiveAccountingConnectorInfo,
      queueAccountingSync: async (queueParams) => {
        // chartConnector RESTATED (not merely spread): the census of transactional enqueues reads own properties of the argument object.
        const outcome = await queueAccountingSyncTxWithOutcome(tx, { ...queueParams, chartConnector: queueParams.chartConnector })
        // Thrown inside the transaction: the row just written goes with the edit.
        if (outcome.queued && uncoded.length > 0) throw new SalesInvoiceExtraWithoutTaxCodeError(uncoded.map((problem) => problem.where), so.currency)
        if (outcome.queued && uncodedMaybeCards.length > 0) throw new SalesInvoiceUncertainGiftCardError(uncodedMaybeCards, so.currency)
        if (outcome.queued && giftCardRefusal) throw giftCardRefusal
        if (outcome.queued && euUpdate?.kind === 'refused') throw new SalesInvoiceEuTreatmentError(euUpdate.reason, so.currency)
        options.onUpdateOutcome?.(outcome)
        return outcome
      },
      logActivity,
      // The date-unknown warning of a shadowed update commits or rolls back with the edit.
      logShadowWarning: (params) => logActivityInTransaction(tx, { ...params, userId: null }),
      onEnqueued: async (outcome) => { if (outcome.queued && outcome.reason !== 'already-queued' && fallbackWarning) await fallbackWarning() },
      recordPostingRefusal: async ({ posting, ...record }) => { await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, posting, record) },
    })
    return
  }

  if (options?.enqueueInTx) {
    // The invoice is queued INSIDE the caller's transaction (live creation, draft finalisation): it commits with the order and the status, or none of them does.
    // The caller holds the order row lock (this enqueue asserts it) and a first invoice is the only thing queued this way.
    if (!options.client) throw new Error('queueSalesInvoiceForOrder: enqueueInTx needs the transaction')
    if (so.accountingInvoiceId) throw new Error('queueSalesInvoiceForOrder: an order that already has an accounting invoice is updated, not created, in a transaction')
    const outcome = await queueAccountingSyncTxWithOutcome(options.client as unknown as Prisma.TransactionClient, {
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: so.id,
      payload,
      idempotencyKey: accountingPayloadKey(`sales-invoice:${so.id}`, payload),
      chartConnector: settings.connector,
    })
    // A refusal (the chart was retired, the connector moved, ...) rolls the whole transaction back; a shadow recorded by the producer-side hold, and a
    // type that is not configured to post, owe the ledger nothing and are not refusals.
    if (outcome.queued && giftCardRefusal) throw giftCardRefusal
    assertInvoiceQueuedOrNotOwed(outcome)
    return
  }

  if (so.accountingInvoiceId) {
    const updatePayload = {
      ...payload,
      accountingInvoiceId: so.accountingInvoiceId,
    }
    const idempotencyKey = accountingPayloadKey(`sales-invoice-update:${so.id}:${so.accountingInvoiceId}`, updatePayload)
    // o3d-j625 r4 (Codex HIGH 4): the facade, not `queueXeroSync` — see sales-invoice-update-sync.ts.
    const { getActiveAccountingConnectorInfo, queueAccountingSync: queueUpdate } = await import('@/lib/accounting')
    await queueSalesInvoiceUpdateForExistingAccountingInvoice({
      salesOrderId: so.id,
      orderNumber,
      accountingInvoiceId: so.accountingInvoiceId,
      payload: updatePayload,
      idempotencyKey,
      // o3d-j625: the chart these account codes came from, so this helper's own resolution of the
      // active connector cannot silently disagree with the one that produced them.
      chartConnector: settings.connector,
      // o3d-j625 r3 (Codex HIGH 2): and whose invoice `so.accountingInvoiceId` — the document this update
      // is posted AGAINST — actually is. The chart cannot answer that: the id survives a switch.
      documentConnector: asRoutableAccountingConnector(so.accountingInvoiceConnector),
    }, {
      getActiveAccountingConnectorInfo,
      queueAccountingSync: queueUpdate,
      logActivity,
      onEnqueued: async (outcome) => { if (outcome.queued && outcome.reason !== 'already-queued' && fallbackWarning) await fallbackWarning() },
      // o3d-j625 r4: the refusal lands in the exception inbox, where an operator will find it.
      // r10: the outcome is deliberately dropped here — this site reports the refusal and has nothing
      // to retry with, unlike the reconciler, which is the caller the return value exists for.
      recordPostingRefusal: async ({ posting, ...record }) => { await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, posting, record) },
    })
    return
  }

  // o3d-j625: `chartConnector` closes the window between the `getAccountingSettings()` above — which
  // resolved the active connector and returned THAT connector's chart — and this enqueue, which used to
  // resolve it again. Everything in `payload` between the two (`salesAccount` on every line,
  // `shippingAccountCode`, `discountAccountCode`) is the first read's; the row used to be the last
  // read's. It is not a lock: the row is now ROUTED by the same resolution the codes came from, so no
  // window remains for them to disagree across. A chart whose connector has since been retired is
  // refused and recorded by the facade (accounting_enqueue_refused_retired_chart) rather than posted to
  // the wrong books; the invoice is re-queued by finalising the order again.
  const invoiceEnqueued = await queueAccountingSync({
    type: 'SALES_INVOICE',
    referenceType: 'SalesOrder',
    referenceId: so.id,
    payload,
    idempotencyKey: accountingPayloadKey(`sales-invoice:${so.id}`, payload),
    chartConnector: settings.connector,
  })
  // o3d-j625 r3 (Codex HIGH 1 family) — AND THE ANSWER IS READ.
  //
  // This function returns `void`, and both callers go straight on to report the order created or
  // finalised. A refusal — the chart was retired between the settings read above and this line — left
  // the order finalised with no invoice queued, no warning, and nothing that retries: the enqueue
  // RETURNS a refusal rather than throwing, so the callers' `catch` never saw it.
  //
  // Reported rather than thrown: finalising the order is a local decision the operator made and is not
  // wrong; what is wrong is nobody being told the invoice did not go.
  if (postingIsOwed(invoiceEnqueued)) {
    await reportPostingNotQueued({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'sales_invoice_not_queued',
      // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
      kind: 'sales_invoice_order',
      posting: `the sales invoice for ${orderNumber}`,
      committed: 'the order is invoiced in IMS',
      remedy:
        // o3d-j625 r6 (review H4): a finalised order cannot be finalised again, so nothing raises this invoice again.
        'Raise the invoice by hand in the books it belongs to.',
      outcome: invoiceEnqueued,
      metadata: { orderNumber, chartConnector: settings.connector },
    })
  }
}

/** The stock allocation inside a draft finalisation did not succeed: thrown to roll the whole finalisation back. */
class DraftFinalisationAllocationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DraftFinalisationAllocationError'
  }
}

export async function updateSalesOrderStatus(
  id: string,
  targetStatus: SoStatus,
  extra?: { trackingNumber?: string; shipFromWarehouseId?: string },
): Promise<{ success: boolean; error?: string }> {
  return applySalesOrderStatusTransition(id, targetStatus, extra, {
    pushStatusToWooCommerce: true,
  })
}

/**
 * The order page's "Mark as shipped": every parcel has left and nothing is owed. From ALLOCATED, PICKING or PACKING it is the
 * ordinary move to SHIPPED. From PROCESSING or ON_HOLD, which have no direct step, the order goes through ALLOCATED in the
 * same transaction, so a refusal of the second step leaves it (and a hold) exactly as it was.
 */
export async function markSalesOrderShipped(id: string): Promise<{ success: boolean; error?: string }> {
  return applySalesOrderStatusTransition(id, 'SHIPPED', undefined, {
    pushStatusToWooCommerce: true,
    throughAllocated: true,
  })
}

/**
 * Close a PARTLY SHIPPED order WITHOUT a refund once its accounting invoice has been voided or deleted: status COMPLETED, the
 * unshipped reservation released, the open Allocated Inventory debit of the unshipped part reversed (see
 * `closeOrderWithoutRefundInTx` and lib/domain/sales/no-refund-close.ts for who qualifies). No refund and no credit note is
 * created.
 *
 * Gated like every other order status change (`sales.process`). The status moves to COMPLETED in IMS only: IMS pushes only
 * SHIPPED / CANCELLED / ON_HOLD (and the release of a hold, as `processing`) to the storefront, and a WooCommerce `completed` is what emails the customer, so nothing is
 * pushed here and the storefront order keeps the status it has (a later storefront `processing` is ignored for a COMPLETED order
 * by the status sync's own state-machine check).
 */
export async function closeOrderWithoutRefund(id: string): Promise<{ success: boolean; error?: string; alreadyClosed?: boolean; warning?: string }> {
  try {
    const session = await requirePermission('sales.process')
    const userId = session.user.id ?? null
    const result = await db.$transaction((tx) => closeOrderWithoutRefundInTx(tx, { orderId: id, userId }), STOCK_TX_OPTIONS)
    if (result.outcome === 'already_closed') return { success: true, alreadyClosed: true }
    if (result.releasedProductIds.length > 0) {
      try {
        await enqueueStockSync(result.releasedProductIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }
    revalidatePath('/sales')
    revalidatePath(`/sales/${id}`)
    return result.reversal === 'not_reversed'
      ? { success: true, warning: 'The order is closed and its reservation released, but the Allocated Inventory reversal was refused. See the order\'s activity for why and what to do.' }
      : { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function applySalesOrderStatusTransition(
  id: string,
  targetStatus: SoStatus,
  extra?: { trackingNumber?: string; shipFromWarehouseId?: string },
  // NB: no boolean authorization bypass. This action is exported from a
  // module-wide 'use server' file, so Next.js makes it directly POST-callable
  // and every option here crosses the RPC boundary. A `skipPermissionCheck?:
  // boolean` used to live here, and a client could simply send it to suppress
  // requirePermission('sales.process') — then drive any state-machine-legal
  // transition, including CANCELLED from PROCESSING/ALLOCATED/PICKING/PACKING,
  // which releases reservations and deletes pending shipments. Symbols cannot
  // be serialized, so the capability tokens are not forgeable. (o3d-43oz)
  // `guardUnderLock` (a function, so it cannot cross the RPC boundary either) can only REFUSE a move: it is asked the
  // CURRENT status under the order lock and a non-null answer fails the transition (see updateSalesOrderStatusUnderLock).
  // `releasedAt` (honoured only with the full bypass token, like every system-only option here): when the storefront moved the order to processing (its paid time), so
  // the confirmation of an order that was imported held is judged on the release and never on a later observation of it.
  // `throughAllocated` (SHIPPED only): a PROCESSING / ON_HOLD order takes the legal step to ALLOCATED first, in the same
  // transaction. It adds no permission and skips no check, so it is safe to arrive over RPC.
  options?: { pushStatusToWooCommerce?: boolean; internalBypassToken?: symbol; guardUnderLock?: (currentStatus: string, current: { paidAt: Date | null; demotionBlocker: string | null }) => string | null; releasedAt?: Date; throughAllocated?: boolean },
  // `permanent: true` marks a failure a stable business rule refused, so a caller driving this from a
  // retrying transport (the Woo webhook inbox) can acknowledge it instead of retrying forever (o3d-bx9).
): Promise<{ success: boolean; error?: string; permanent?: boolean }> {
  // What a draft finalisation's allocation answered (declared here so the failure path below can report the attempt; reset at the start of every transaction attempt).
  let finalisationAllocation: Awaited<ReturnType<typeof allocateSalesOrder>> | null = null
  try {
    // INTERNAL_STATUS_TRANSITION_BYPASS skips BOTH the permission check and the
    // state-machine guard — for external systems (WooCommerce) that may
    // legitimately force a mapped status.
    // INTERNAL_STATUS_TRANSITION_AUTH_ONLY is narrower: it skips ONLY the
    // permission check, for sessionless internal callers such as the delivery
    // cron, while the state-machine guard still runs — so a stale transition
    // (e.g. an order cancelled after the poll's SHIPPED query) is still
    // rejected. Both are symbols, hence unforgeable across the RPC boundary.
    // Two distinct capabilities. The full bypass skips the state machine too;
    // the auth-only token does NOT, so a sessionless caller cannot force an
    // invalid transition. Both are symbols and therefore unforgeable across
    // the Server Action boundary. (o3d-e1yb)
    const bypassPermission = options?.internalBypassToken === INTERNAL_STATUS_TRANSITION_BYPASS
    const authOnly = options?.internalBypassToken === INTERNAL_STATUS_TRANSITION_AUTH_ONLY
    let actingUserId: string | null = null
    if (!bypassPermission && !authOnly) {
      const session = await requirePermission('sales.process')
      actingUserId = session.user.id ?? null
    }
    const so = await db.salesOrder.findUnique({
      where: { id },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        isQuote: true,
        archived: true,
        shipFromWarehouseId: true,
        // audit-s3en/45kd: detect a paid (full or partial), uninvoiced order being cancelled.
        paidAt: true,
        invoiceNumber: true,
        currency: true,
        // o3d-e1yb [wdraw]: read here so the guard below runs against the row
        // this transition itself read, not a caller's earlier snapshot.
        withdrawalApprovedAt: true,
        // b8i6.1: detect a shopping order via ANY connector (not just WooCommerce)
        // so an order linked to any registered storefront also gets its IMS status pushed back.
        shoppingLinks: { select: { id: true, connector: true, handLinked: true }, take: 1 },
        // The VAT basis a draft's invoice will be built from (see lib/domain/sales/sales-order-vat-basis.ts).
        pricesIncludeVat: true,
        taxRatePercent: true,
        // The discount's per-rate split, read so a draft whose split has a group with no tax code is not finalised (discountSplitTaxCodeRefusalFor).
        taxRateName: true,
        discountAmount: true,
        discountTaxSplit: true,
        lines: { select: { id: true, productId: true, sku: true, qty: true, taxForeign: true } },
      },
    })
    if (!so) return { success: false, error: 'Order not found' }
    // o3d-ngmt.16: a quote is a draft that cannot leave the draft state (bar cancelling) until it is converted, whoever asks: re-checked under the lock below.
    const quoteRefusal = quoteStatusMoveRefused(so.isQuote, targetStatus)
    if (quoteRefusal) return { success: false, error: quoteRefusal, permanent: true }
    // audit-M-o2c: an archived order is filed away — block MANUAL status edits.
    // Automated data-pushes still apply: the WooCommerce force-sync
    // (INTERNAL_STATUS_TRANSITION_BYPASS) and the sessionless delivery cron
    // (INTERNAL_STATUS_TRANSITION_AUTH_ONLY) are carrier/source-of-truth signals,
    // so they bypass this guard — otherwise an archived-but-shipped order could
    // never auto-reach DELIVERED.
    if (so.archived && !bypassPermission && !authOnly) {
      return { success: false, error: 'This order is archived; unarchive it before changing its status.' }
    }

    const throughAllocated = options?.throughAllocated === true && targetStatus === 'SHIPPED'
      && FINISH_THROUGH_ALLOCATED_STATUSES.has(so.status)

    // o3d-e1yb [wdraw]: an APPROVED withdrawal is terminal. The inbound status
    // handler already refuses ordinary storefront statuses for such an order,
    // but that check reads an unlocked snapshot: an ordinary event can be
    // classified before a concurrent approval commits and then apply its
    // full-bypass mapping afterwards, overwriting CANCELLED with PROCESSING and
    // making the order warehouse-eligible again. Enforcing it HERE is what
    // makes it atomic with the status write.
    // Cheap early-out only; the authoritative check is under the row lock in
    // beforeUpdate below. Same rule, so the two cannot disagree.
    if (so.withdrawalApprovedAt && targetStatus !== 'CANCELLED'
        && !canTransitionSalesOrder((throughAllocated ? 'ALLOCATED' : so.status) as SoStatus, targetStatus)) {
      return {
        success: false,
        permanent: true,
        error: 'This order\u2019s EU withdrawal request was approved; its status cannot be moved backwards.',
      }
    }

    const transition = validateManualSalesOrderStatusTransition(so.status, throughAllocated ? 'ALLOCATED' : targetStatus, {
      bypass: bypassPermission,
    })
    if (!transition.success) {
      return { success: false, error: transition.error }
    }

    const data: Record<string, unknown> = { status: targetStatus }
    let orderUpdated = false
    let previousStatusForLog: string = so.status

    // On SHIPPED: orders must already have shipment rows, and all of them must
    // be shipped through the shipment workflow. The counts are checked again
    // under the order lock before the status update below.
    if (targetStatus === 'SHIPPED') {
      data.shippedAt = new Date()
      if (extra?.trackingNumber) data.trackingNumber = extra.trackingNumber
    }

    const isDraftFinalization = so.status === 'DRAFT' && targetStatus !== 'CANCELLED' && targetStatus !== 'DRAFT'
    // A draft whose stored amounts could only reach the ledger with its VAT added twice is not finalised: the invoice is queued at
    // finalisation, and a finalised order cannot be finalised again, so refusing here (before anything moves) is the only clean place.
    if (isDraftFinalization && inclusivePricesWithoutOrderRate({
      pricesIncludeVat: storedAmountsIncludeVat(so),
      orderRate: Number(so.taxRatePercent ?? 0),
      anyLineCarriesVat: so.lines.some((l) => Number(l.taxForeign ?? 0) > 0),
    })) {
      return { success: false, error: STORED_INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE }
    }
    // The invoice that finalisation will queue is built and reconciled to the order's total BEFORE anything moves; a mismatch refuses the
    // finalisation (any other failure of the dry build surfaces where the invoice is really queued, as it always did).
    // A draft whose discount split has a group with no tax code is not finalised (the save of a draft allows it; a live order is refused at its save): the rule and the lookups the invoice uses.
    if (isDraftFinalization) {
      const splitCodeRefusal = await discountSplitTaxCodeRefusalFor(db, so, 'finalise')
      if (splitCodeRefusal) return { success: false, error: splitCodeRefusal }
    }
    if (isDraftFinalization) {
      try {
        await queueSalesInvoiceForOrder(id, { checkOnly: true })
      } catch (checkError) {
        if (checkError instanceof SalesInvoiceDoesNotReconcileError) return { success: false, error: checkError.message }
      }
    }


    // o3d-zvec.15 / o3d-6ldlj: whether this transition owns the storefront status push (false for a WooCommerce-driven
    // transition, which would only echo). Decided before the transactions so the SHIPPED / CANCELLED / ON_HOLD / hold-release
    // branches can enqueue their durable job inside them. A caller that does not own it NEVER creates a row.
    const ownsStorefrontStatus = options?.pushStatusToWooCommerce ?? true
    let storefrontStatusPush: ShoppingStatusPushRef = null

    // On CANCEL: release all allocations
    if (targetStatus === 'CANCELLED') {
      const cancellation = await db.$transaction(async (tx) => {
        storefrontStatusPush = null // a retried callback must not inherit an aborted attempt's job
        const result = await cancelSalesOrderFulfillmentState(tx, {
          orderId: id,
          data,
          bypass: bypassPermission,
          // The storefront (BYPASS) and the sessionless withdrawal handler (AUTH_ONLY) are automated sources of truth; only an operator's own cancel is refused for a posted invoice.
          automated: bypassPermission || authOnly,
        })
        // o3d-6ldlj: the durable cancel push commits WITH the cancellation (order row locked by
        // cancelSalesOrderFulfillmentState; the outbox row is a leaf). No WooCommerce I/O, no pooled query here.
        storefrontStatusPush = await scheduleManualStatusPush(tx, {
          orderId: id, target: 'CANCELLED', enabled: ownsStorefrontStatus,
        })
        return result
      }, STOCK_TX_OPTIONS)
      previousStatusForLog = cancellation.previousStatus
      if (cancellation.repairedFalseShipped) {
        // o3d-gz6: the order was SHIPPED with no dispatch evidence (a configurable WC status mapping
        // wrote SHIPPED without a real shipment). We repaired the false status so this cancel could
        // proceed instead of dead-lettering forever — surface the data anomaly for review.
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: id,
          action: 'false_shipped_status_repaired',
          tag: 'sales',
          level: 'WARNING',
          description: `Order ${getSalesOrderReference(so)} was SHIPPED with no dispatch evidence; repaired the false status to allow cancellation (o3d-gz6)`,
          metadata: {
            orderNumber: getSalesOrderReference(so),
            releasedAllocations: cancellation.releasedAllocationCount,
          },
        })
      }
      if (cancellation.deletedShipmentCount > 0) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: id,
          action: 'pending_shipments_deleted',
          tag: 'sales',
          level: 'INFO',
          description: `Deleted ${cancellation.deletedShipmentCount} pending shipment(s) while cancelling order ${getSalesOrderReference(so)}`,
          metadata: {
            orderNumber: getSalesOrderReference(so),
            deletedShipments: cancellation.deletedShipmentCount,
            releasedAllocations: cancellation.releasedAllocationCount,
            releasedReservationScopes: cancellation.releasedReservationScopes,
          },
        })
      }
      // audit-s3en/45kd: a paid order (fully OR partially) with no invoice that is
      // cancelled will never auto-generate one (on_shipped generates at dispatch,
      // which no longer happens) — leaving settled customer money with no invoice
      // and, for on_shipped, no prior warning (H2 suppressed it at payment).
      // Surface the gap so finance reverses/refunds the receivable. Sum settled
      // customer payments (refundId null) so partial prepayments aren't dropped.
      const settledPaymentAgg = await db.payment.aggregate({
        where: { orderId: id, refundId: null },
        _sum: { amount: true },
      })
      const settledPaymentTotal = Number(settledPaymentAgg._sum.amount ?? 0)
      const isFullyPaid = so.paidAt !== null
      const hasSettledPayment = isFullyPaid || settledPaymentTotal > 0
      if (shouldWarnPaidOrderCancelledWithoutInvoice({ hasSettledPayment, hasInvoiceNumber: Boolean(so.invoiceNumber) })) {
        const paidDescriptor = isFullyPaid
          ? 'was fully paid'
          : `was partially paid (${so.currency} ${settledPaymentTotal.toFixed(2)} received)`
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: id,
          action: 'paid_order_cancelled_without_invoice',
          tag: 'sales',
          level: 'WARNING',
          description: `Cancelled order ${getSalesOrderReference(so)} ${paidDescriptor} but has no invoice — no invoice will auto-generate now. Reverse/refund the receivable to keep the GL in sync.`,
          metadata: { orderNumber: getSalesOrderReference(so), previousStatus: cancellation.previousStatus, fullyPaid: isFullyPaid, settledPaymentTotal },
        })
      }
      orderUpdated = true
    }

    if (isDraftFinalization) {
      await refreshDraftOrderFxAtFinalization(id, new Date())
    }

    // o3d-c9mi: PICKING / PACKING are outside the reallocation sweep's reach, and nothing
    // moves an order back out of them automatically — so this is the LAST point at which a
    // partially-allocated order will ever be retried, and its one-shot replenishment trigger
    // has already been consumed. Runs before the lock because autoAllocateOrder opens its own
    // transaction; see the module docstring for why this is a backstop rather than a gate.
    // Not for `throughAllocated`: nothing may be owed, so there is nothing to allocate.
    if (!orderUpdated && !throughAllocated && entersFulfilment(so.status, targetStatus)) {
      await reconcileAllocationBeforeFulfilment(id)
    }

    const pushStatusToShopping = ownsStorefrontStatus && so.shoppingLinks.length > 0
    let storefrontCompletionKey: string | null = null
    let releaseConfirmationAfterCommit: (() => Promise<void>) | null = null
    // An approved withdrawal, read under the order lock: IMS may finish such an order, but writes no status to its shop order.
    let withdrawalApproved = false
    if (!orderUpdated) {
      const transitionResult = await db.$transaction(async (tx) => {
        storefrontCompletionKey = null // a retried callback must not inherit an aborted attempt's key
        storefrontStatusPush = null
        finalisationAllocation = null
        // Where a `throughAllocated` move started, decided on the status read under the order lock.
        let startedFrom: string | null = null
        withdrawalApproved = false
        if (throughAllocated) {
          await lockSalesOrder(tx, id)
          const held = await tx.salesOrder.findUnique({ where: { id }, select: { status: true } })
          if (held && FINISH_THROUGH_ALLOCATED_STATUSES.has(held.status)) {
            await updateSalesOrderStatusUnderLock(tx, { orderId: id, targetStatus: 'ALLOCATED' })
            startedFrom = held.status
          }
        }
        const moved = await updateSalesOrderStatusUnderLock(tx, {
          orderId: id,
          targetStatus,
          data,
          bypass: bypassPermission,
          guardUnderLock: options?.guardUnderLock,
          beforeUpdate: async ({ tx: lockedTx }) => {
            // o3d-e1yb [wdraw]: enforce the terminal-approval fact HERE, under
            // the row lock, immediately before the write. The pre-flight check
            // above reads an unlocked snapshot, so an ordinary storefront
            // event can read null, pause while a concurrent approval records
            // the fact and cancels the order, then acquire this lock and use
            // the full bypass to overwrite CANCELLED with PROCESSING — the
            // exact resurrection this guard exists to prevent.
            if (targetStatus !== 'CANCELLED') {
              const fresh = await lockedTx.salesOrder.findUnique({
                where: { id },
                select: { withdrawalHoldAt: true, withdrawalApprovedAt: true, status: true, isQuote: true },
              })
              // No staff move reaches SHIPPED while a request is undecided, whatever status it starts from. Approval keeps the hold
              // marker when its cancellation is refused (a parcel has left); such an order may be finished.
              if (targetStatus === 'SHIPPED' && !bypassPermission && !authOnly && fresh?.withdrawalHoldAt && !fresh.withdrawalApprovedAt) {
                throw new Error(FINISH_WITHDRAWAL_REFUSAL)
              }
              withdrawalApproved = Boolean(fresh?.withdrawalApprovedAt)
              const freshQuoteRefusal = quoteStatusMoveRefused(fresh?.isQuote === true, targetStatus)
              if (freshQuoteRefusal) throw new PermanentStatusTransitionError(freshQuoteRefusal)
              // Permit only what the state machine itself would permit from
              // the CURRENT status. That allows a post-dispatch return to
              // finish (SHIPPED -> COMPLETED/DELIVERED) while refusing every
              // backward, bypassed move — CANCELLED -> PROCESSING and
              // SHIPPED -> PROCESSING are both machine-illegal, and the full
              // bypass is exactly what would otherwise force them.
              if (fresh?.withdrawalApprovedAt
                  && !canTransitionSalesOrder(fresh.status as SoStatus, targetStatus)) {
                // PermanentStatusTransitionError, not a plain Error: a generic
                // throw is classified TRANSIENT, so the webhook inbox would
                // retry a business rule that can never pass and could
                // dead-letter on a final-attempt race.
                throw new PermanentStatusTransitionError(
                  'This order\u2019s EU withdrawal request was approved; its status cannot be moved backwards.',
                )
              }
            }
            // o3d-c9mi: the AUTHORITATIVE record, under the lock, against the real previous
            // status. The attempt above runs outside it and can therefore be skipped or
            // wrong; this cannot be. Detection only — the transition still proceeds, because
            // partial fulfilment is intentional.
            const beforeStatus = (await lockedTx.salesOrder.findUnique({
              where: { id }, select: { status: true },
            }))?.status
            if (beforeStatus) {
              await recordShortfallUnderLock({
                tx: lockedTx as never,
                orderId: id,
                previousStatus: beforeStatus,
                targetStatus,
              })
            }
            if (targetStatus === 'ON_HOLD') {
              // o3d-6ldlj: the durable hold push commits WITH the flip, under the order lock
              // updateSalesOrderStatusUnderLock took; the push itself happens after the commit.
              storefrontStatusPush = await scheduleManualStatusPush(lockedTx as never, {
                orderId: id, target: 'ON_HOLD', enabled: ownsStorefrontStatus,
              })
            }
            // Releasing a hold: the IMS order leaves ON_HOLD for a despatch-pending status. A hold that already landed in
            // WooCommerce would otherwise stay on-hold in the store. The job is limited to moving an `on-hold` store order to
            // `processing` (never over a completed, refunded or cancelled one), and is dropped if the order is held again.
            // A finish from On Hold (`throughAllocated`) releases the hold too: the shop order must leave on-hold before it can be completed.
            // Not after an approved withdrawal: the shop order then keeps the status the approval gave it.
            if (
              (startedFrom === 'ON_HOLD' && !withdrawalApproved)
              || (beforeStatus === 'ON_HOLD'
                && (targetStatus === 'PROCESSING' || targetStatus === 'ALLOCATED' || targetStatus === 'PICKING' || targetStatus === 'PACKING'))
            ) {
              storefrontStatusPush = await scheduleManualStatusPush(lockedTx as never, {
                orderId: id, target: 'RELEASED_FROM_HOLD', enabled: ownsStorefrontStatus,
              })
            }
            // An imported shop order with no payment recorded is not ready to fulfil: an operator cannot start picking / packing or mark it shipped (releasing a hold to ALLOCATED stays allowed; the shipment actions are fenced separately; the storefront sync, which carries the internal bypass, is the way it is released).
            if (!bypassPermission && (targetStatus === 'PICKING' || targetStatus === 'PACKING' || targetStatus === 'SHIPPED')) {
              const awaiting = await awaitingShopPaymentRefusal(lockedTx, id)
              if (awaiting) throw new Error(awaiting)
            }
            // Only the full bypass can ask for this from an unshipped status, and nothing should.
            if (
              (targetStatus === 'COMPLETED' || targetStatus === 'DELIVERED')
              && beforeStatus !== 'SHIPPED' && beforeStatus !== 'COMPLETED' && beforeStatus !== 'DELIVERED'
            ) {
              throw new Error('An order can be completed only after it has shipped')
            }
            if (targetStatus === 'PICKING') {
              const allocCount = await lockedTx.orderAllocation.count({ where: { orderId: id } })
              if (allocCount === 0) {
                throw new Error('Cannot start picking — no products have been allocated. Allocate stock first.')
              }
              return
            }
            if (targetStatus === 'SHIPPED') {
              const shipmentCount = await lockedTx.shipment.count({ where: { orderId: id } })
              // With no shipment the order can be shipped only when nothing is left to send: services, fees, a delivery
              // charge and goods refunded before they went.
              if (shipmentCount === 0 && (await findNothingToShipOrderIds(lockedTx, { id })).length === 0) {
                throw new Error('Shipments are required before an order can be marked as shipped')
              }
              const unshipped = await lockedTx.shipment.count({ where: { orderId: id, status: { not: 'SHIPPED' } } })
              if (unshipped > 0) {
                throw new Error('Ship individual shipments first — not all shipments are shipped yet')
              }
              // A refund whose reversals are not booked yet still needs the posted amounts that closing would trim.
              if (await findWaitingRefund(lockedTx, id)) throw new Error(WAITING_REFUND_REFUSAL)
              // Closing a short order would leave the accounting of the unshipped units open (Allocated Inventory,
              // Unearned Revenue). Not permanent: it clears once the rest is shipped or refunded.
              const owed = await findOrderShipmentShortfall(lockedTx, id)
              if (owed) throw new Error(owedUnitsRefusal(owed, startedFrom ?? beforeStatus))
              // The order's own tracking number and despatch date come from its parcels. A number the order already holds stays.
              const parcels = parcelCompletionFields(await lockedTx.shipment.findMany({
                where: { orderId: id, status: 'SHIPPED' },
                select: { trackingNumber: true, shippedAt: true },
                orderBy: { createdAt: 'asc' },
              }))
              if (parcels.shippedAt) data.shippedAt = parcels.shippedAt
              if (!data.trackingNumber && parcels.trackingNumber) {
                // Read under the order lock: an erased order is not given a tracking number again.
                const own = await lockedTx.salesOrder.findUnique({ where: { id }, select: { trackingNumber: true, erasedAt: true } })
                if (own && !own.trackingNumber && !own.erasedAt) data.trackingNumber = parcels.trackingNumber
              }
              // o3d-zvec.15: the durable storefront completion commits WITH the SHIPPED flip (order row
              // already locked by updateSalesOrderStatusUnderLock; the outbox row is a leaf), and the push
              // itself happens after the commit.
              // After an approved withdrawal no completion is queued (tracking is still sent): WooCommerce's completed order would
              // contradict the approval, and the job could only fail against a withdrawn shop order.
              storefrontCompletionKey = await scheduleManualShipCompletion(lockedTx as never, { orderId: id, enabled: pushStatusToShopping && !withdrawalApproved })
            }
          },
        })
        // A storefront order that was imported HELD (PENDING_PAYMENT / ON_HOLD) and now moves to a despatch-pending status for the FIRST time (a BACS / cheque
        // payment received): WooCommerce sent its confirmation on that move before step W and is off after it, so nobody would send one. The claim is a one-shot
        // marker written only by the import of a held order (`confirmationOnReleasePendingAt`). It is taken HERE, in the status transaction, after the move has
        // been validated and written: a crash loses neither the e-mail nor leaves the marker armed, and the atomic claim has one winner. The release time is the
        // storefront's paid time and only the full-bypass sync path carries it; an IMS-side move (operator, AUTH_ONLY) has none and is judged on placement.
        // A move OUT of a despatch-pending status INTO an operator (IMS-side) hold disarms an unconsumed marker: such an order was released by the allocation of
        // a still-unpaid import (its payment is reported by WooCommerce `processing`, handled by `releaseStorefrontConfirmationOnPaid`), and a later
        // hold-release must not confirm it at an unrelated moment. A storefront-reported hold keeps it armed.
        releaseConfirmationAfterCommit = null
        if (
          (moved.previousStatus === 'PENDING_PAYMENT' || moved.previousStatus === 'ON_HOLD')
          && (targetStatus === 'PROCESSING' || targetStatus === 'ALLOCATED' || targetStatus === 'PICKING' || targetStatus === 'PACKING')
        ) {
          const { claimAndQueueConfirmationOnReleaseInTx } = await import('@/lib/storefront-customer-email')
          const releasedAt = bypassPermission && options?.releasedAt instanceof Date && Number.isFinite(options.releasedAt.getTime()) ? options.releasedAt : undefined
          const claim = await claimAndQueueConfirmationOnReleaseInTx(tx, id, releasedAt ? { releasedAt } : undefined)
          releaseConfirmationAfterCommit = claim.afterCommit
        } else if (
          targetStatus === 'ON_HOLD'
          // An operator hold only (no internal token): a hold WooCommerce itself reports (gateway review, bank transfer on-hold: full bypass) or an
          // EU-withdrawal hold (AUTH_ONLY) keeps the marker armed, so the payment that follows (processing, with its paid time) still confirms.
          && !bypassPermission && !authOnly
          && (moved.previousStatus === 'PROCESSING' || moved.previousStatus === 'ALLOCATED' || moved.previousStatus === 'PICKING' || moved.previousStatus === 'PACKING')
        ) {
          await tx.salesOrder.updateMany({ where: { id, confirmationOnReleasePendingAt: { not: null } }, data: { confirmationOnReleasePendingAt: null } })
        } else if (targetStatus === 'SHIPPED') {
          // A held import can reach a parcel with the marker still armed (allocated while unpaid, despatched by the warehouse, held again).
          // Once the order is shipped an "order confirmed" would be late, so the marker is consumed and nothing is queued.
          await tx.salesOrder.updateMany({ where: { id, confirmationOnReleasePendingAt: { not: null } }, data: { confirmationOnReleasePendingAt: null } })
        }
        // DRAFT FINALISATION IS ONE TRANSACTION: the status flip, the stock allocation and the sales invoice commit together or not at all. The allocation runs
        // on this transaction (under the order lock the flip took), the invoice is built from the flipped order and reconciled to its total, and it is queued
        // here; a failure of any of the three (no stock, an invoice that does not reconcile or has an unmapped account, a declined enqueue) throws and the
        // order is still the draft it was, with no reservation and nothing queued.
        if (isDraftFinalization) {
          const allocation = await allocateSalesOrder(tx as never, { orderId: id, userId: actingUserId, runInCallerTransaction: true })
          finalisationAllocation = allocation
          if (!allocation.success) throw new DraftFinalisationAllocationError(allocation.error ?? 'Could not allocate stock for this order')
          await queueSalesInvoiceForOrder(id, { client: tx as unknown as typeof db, enqueueInTx: true })
        }
        return startedFrom ? { ...moved, previousStatus: startedFrom } : moved
      }, STOCK_TX_OPTIONS)
      previousStatusForLog = transitionResult.previousStatus
      orderUpdated = true
      // o3d-hqvrp.79: the closing released unshipped reservation; the storefront is owed the stock.
      if (transitionResult.releasedProductIds.length > 0) {
        try {
          await enqueueStockSync(transitionResult.releasedProductIds, 'IMS_CHANGE')
        } catch (syncError) {
          console.error(syncError)
        }
      }
      if (isDraftFinalization && finalisationAllocation) {
        // After the commit: the activity of the allocation attempt and the storefront stock sync it owes (as autoAllocateOrder does).
        const committedAllocation = finalisationAllocation as Awaited<ReturnType<typeof allocateSalesOrder>>
        const activity = describeAllocationAttempt(committedAllocation)
        if (activity) await logActivity({ entityType: 'SALES_ORDER', entityId: id, tag: 'sales', ...activity }).catch(() => undefined)
        if (committedAllocation.syncProductIds.length > 0) {
          try {
            await enqueueStockSync(committedAllocation.syncProductIds, 'IMS_CHANGE')
          } catch (syncError) {
            console.error(syncError)
          }
        }
      }
    }

    // (Draft finalisation — allocation and the sales invoice — committed with the status flip above.)

    // Auto-generate invoice on ship if configured (skip its own log —
    // the status_changed entry below covers both actions)
    if (targetStatus === 'SHIPPED') {
      const trigger = await db.setting.findUnique({ where: { key: 'invoice_trigger' } })
      if (trigger?.value === 'on_shipped') {
        await generateInvoiceNumber(id, { skipLog: true })
      }
      // Direct (non-storefront) orders: courtesy dispatch email, opt-in and
      // queued at most once per order. Self-guarded (order must be SHIPPED,
      // dedup under the order row lock) and never throws.
      const { queueDispatchEmailIfEligible } = await import('@/lib/dispatch-email')
      await queueDispatchEmailIfEligible(id)
    }
    // The release confirmation of a storefront order imported HELD was claimed and queued INSIDE the status transaction above
    // (`claimAndQueueConfirmationOnReleaseInTx`); only its activity record is written here, after the commit.
    const releaseActivity = releaseConfirmationAfterCommit as (() => Promise<void>) | null
    if (releaseActivity) await releaseActivity()
    // Storefront orders (o3d-zvec.24, switch `storefront_customer_email_enabled`, default off): the delivered e-mail, once per order. Self-guarded
    // (status DELIVERED, a recent despatch, dedup under the order row lock) and never throws.
    if (targetStatus === 'DELIVERED') {
      const { queueStorefrontDeliveredEmailIfEligible } = await import('@/lib/storefront-customer-email')
      await queueStorefrontDeliveredEmailIfEligible(id)
    }

    revalidatePath('/sales')
    revalidatePath(`/sales/${id}`)
    const statusOrderRef = getSalesOrderReference(so)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'status_changed',
      tag: 'sales',
      level: 'INFO',
      description: `Updated sales order ${statusOrderRef} status to ${targetStatus}`,
      metadata: { orderNumber: statusOrderRef, previousStatus: previousStatusForLog, newStatus: targetStatus },
    })
    if (targetStatus === 'SHIPPED' && withdrawalApproved && pushStatusToShopping) {
      await warnShopStatusAfterApprovedWithdrawal(id, statusOrderRef)
    }

    // Push status back to the order's shopping connector(s) (fire-and-forget).
    // b8i6.1: routed through the facade so it dispatches to the order's actual
    // connector (WooCommerce pushes; a connector without a push port is skipped).
    // o3d-6ldlj: CANCELLED / ON_HOLD / a released hold. The push is a durable job enqueued in the transaction above (null when
    // this transition does not own the storefront status, the order has no link, or the status has no storefront
    // equivalent); this is the immediate, un-awaited post-commit attempt. This used to be a fire-and-forget status push
    // whose failure was only logged and never retried. A shipped order only has one when its hold was released on the
    // way (`throughAllocated`); the completion attempt below then starts only after the release attempt has ended.
    const statusPushAttempt = attemptShoppingStatusPushAfterCommit({ orderId: id, job: storefrontStatusPush })
    if (targetStatus === 'SHIPPED') {
      // o3d-zvec.15: SHIPPED goes through the one completion helper. The durable completion job was
      // enqueued inside the transaction above (tracking first, THEN the status, when it runs); this is the
      // immediate post-commit attempt. This used to push the status un-awaited BEFORE the tracking.
      const complete = () => pushShipmentCompletionToShopping({
        orderId: id,
        completionKey: storefrontCompletionKey,
        // Nothing queued will retry the tracking of an approved withdrawal's order.
        reportTrackingFailure: withdrawalApproved && pushStatusToShopping,
      })
      // Neither attempt is awaited when both exist: a slow storefront must not hold up the answer. The cron retries either job.
      if (storefrontStatusPush && storefrontCompletionKey) void statusPushAttempt.then(complete)
      else await complete()
    }

    return { success: true }
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : String(e)
    // A draft finalisation is one transaction: these three mean it rolled back whole (still a draft, nothing allocated, nothing queued).
    if (e instanceof DraftFinalisationAllocationError || e instanceof SalesInvoiceDoesNotReconcileError || e instanceof SalesInvoiceNotQueuedError) {
      const attempted = finalisationAllocation as Awaited<ReturnType<typeof allocateSalesOrder>> | null
      const attempt = attempted ? describeAllocationAttempt(attempted) : null
      if (attempt) await logActivity({ entityType: 'SALES_ORDER', entityId: id, tag: 'sales', ...attempt }).catch(() => undefined)
      const allocationFailed = e instanceof DraftFinalisationAllocationError
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: id,
        action: allocationFailed ? 'draft_finalization_allocation_failed' : 'draft_finalization_accounting_queue_failed',
        tag: allocationFailed ? 'sales' : 'accounting',
        level: 'WARNING',
        description: allocationFailed
          ? `Did not finalise the order because stock allocation failed: ${errorMessage}`
          : `Did not finalise the order: its sales invoice could not be queued (${e.name})`,
        metadata: { targetStatus, error: errorMessage },
      })
      return { success: false, error: errorMessage }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'status_changed',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to update sales order status: ${errorMessage}`,
      metadata: null,
    })
    // Classify rather than flatten (o3d-bx9). A stable business rejection and a transient DB/lock
    // failure both land here as thrown Errors; returning them identically is what made the Woo webhook
    // retry an impossible cancellation ~24 times into the dead-letter queue. Anything unrecognised stays
    // transient, so a new failure mode keeps retrying rather than being silently acknowledged.
    return { success: false, error: errorMessage, permanent: isPermanentStatusTransitionError(e) }
  }
}

function formatRefundAccountingQueueError(error: unknown): string {
  return `Refund was created, but accounting queueing failed: ${error instanceof Error ? error.message : String(error)}`
}

async function markRefundAccountingRetryRequired(
  refundId: string,
  warning: string,
): Promise<void> {
  // updateMany + deletedAt: null: a soft-deleted refund must not be re-armed for an accounting retry.
  await db.salesOrderRefund.updateMany({
    where: { id: refundId, deletedAt: null },
    data: {
      accountingRetryRequired: true,
      accountingWarning: warning,
    },
  })
}

/**
 * THE ONE PLACE THE CREATE PATH DISCHARGES A REFUND'S ACCOUNTING OBLIGATION (o3d-2sm1 r6).
 *
 * `stageRefundAccountingReversals` used to clear `accountingRetryRequired` inside the staging
 * transaction, while the syncs it produced were not queued until here — so a crash in between left a
 * refund that owed accounting, had nothing queued, and no longer carried the flag that would bring
 * anyone back to it. The staging transaction now leaves the flag standing; this call is the only
 * thing on the create path that takes it down.
 *
 * IT MUST STAY AFTER `queueRefundAccountingActions` RETURNS, AND ONLY ON A CLEAN RETURN. Each queue
 * write commits in its own transaction and is awaited, so a clean return means every sync row is
 * durable in Postgres; a throw is caught by the caller, re-marks the flag and records the warning,
 * and this is not reached. Moving it earlier by any amount re-opens the window this round closed.
 *
 * r7 MADE "A CLEAN RETURN" MEAN THAT. It did not before: `queueAccountingSync` returned `void` and
 * returned early — writing nothing — on a missing connector, a switched-off type, an order deleted
 * under the enqueue or a superseded payload, so the flag came down on a no-op. Every enqueue now
 * reports what it did and `queueRefundAccountingActions` refuses to return unless every recorded
 * obligation was queued, already standing, or decided by the PINNED configuration to be a posting
 * that will never exist. See lib/domain/sales/refund-accounting-obligations.ts.
 */
async function clearRefundAccountingRetryState(
  refundId: string,
  settlement: RefundAccountingSettlement,
): Promise<Awaited<ReturnType<typeof dischargeRefundAccountingObligation>>> {
  // o3d-fj4m: ONE transaction (lib/domain/sales/refund-accounting-discharge.ts) - it also writes down the
  // relief staging recorded for a reversal the hand-off settled as "will never exist", but only when no
  // earlier attempt for that reversal may have posted; otherwise it discharges nothing and says why.
  return dischargeRefundAccountingObligation(db, refundId, settlement)
}

/** The CREDIT_NOTE sync rows of one refund, with what says whether each may post or has posted. */
async function readRefundCreditNoteRows(refundId: string) {
  return db.accountingSyncLog.findMany({
    where: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId },
    select: LEDGER_STANDING_SELECT,
  })
}

/**
 * A retry that ends in waiting queues no reversal, but the refund's credit note may never have been queued (the first
 * hand-off failed). Queued here, once: only where the refund has no credit-note row and no stored credit note id.
 * Where a row exists but is dead, the refusal is recorded instead. Returns the problem to show beside the waiting text, or null.
 */
async function queueMissingRefundCreditNote(refundId: string, accountingSettings: AccountingSettings, creditNotePostingEnabled: boolean): Promise<string | null> {
  if (!creditNotePostingEnabled) return null
  // A refund that waits for its payment owes no credit note yet.
  if (await refundPaymentHold(db, refundId)) return null
  const refund = await db.salesOrderRefund.findUnique({ where: { id: refundId }, select: { accountingCreditNoteId: true } })
  if (refundCreditNoteExists(refund?.accountingCreditNoteId)) return null
  if ((await readRefundCreditNoteRows(refundId)).length > 0) {
    return await reviewWaitingRefundCreditNote(db as unknown as Parameters<typeof reviewWaitingRefundCreditNote>[0], refundId)
  }
  try {
    await queueRefundAccountingActions({ ...await loadRefundAccountingQueueInput(refundId, []), accountingSettings })
    return null
  } catch (error) {
    return formatRefundAccountingQueueError(error)
  }
}

/** The account a refunded gift card is credited back to: from the posted invoice's record, else the invoice queued for the order, else the setting. */
async function readRefundedGiftCardAccount(
  orderId: string,
  accountingInvoiceId: string | null,
  posted: Awaited<ReturnType<typeof readPostedInvoiceTaxCodes>>,
  refundedLines: Parameters<typeof refundedGiftCardAccount>[0]['refundedLines'],
  settings: AccountingSettings,
) {
  const recordPending = accountingInvoiceId && !posted
    ? (await readPostedInvoiceRecord(db, orderId, accountingInvoiceId)).reason === 'in-flight'
    : false
  const queued = accountingInvoiceId
    ? null
    : await db.accountingSyncLog.findFirst({
        where: { referenceType: 'SalesOrder', referenceId: orderId, type: 'SALES_INVOICE', status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { payload: true },
      })
  const queuedLines = (queued?.payload as { lines?: unknown } | null | undefined)?.lines
  return refundedGiftCardAccount({
    invoicePosted: accountingInvoiceId !== null,
    posted,
    recordPending,
    queued: queued ? { giftCardAccounts: giftCardAccountsOf(queuedLines), recordedLines: Array.isArray(queuedLines) ? queuedLines : [] } : null,
    refundedLines,
    accounts: settings,
  })
}

async function queueRefundAccountingActions(input: {
  orderId: string
  refundId: string
  creditNoteNumber: string | null
  refundFxRate: number
  externalOrderNumber: string | null
  lines: CreatedRefundLine[]
  accountingSyncs: RefundAccountingSyncRequest[]
  accountingSettings?: AccountingSettings
  /**
   * The caller told the refund service that no credit note would post, so the posted-VAT fence did NOT run. That verdict is read before the refund
   * transaction, so this hand-off never queues a credit note on the strength of a later one: nothing is written while posting is still off, and if it
   * has been switched on meanwhile the credit note stays owed (Retry Accounting runs the fence and queues it).
   */
  creditNoteFenceSkipped?: boolean
}): Promise<RefundAccountingSettlement & { creditNoteQueued: boolean }> {
  const [settings, orderForCN, baseCurrency, salesTaxRatesForCn, refundDocumentDay] = await Promise.all([
    input.accountingSettings ? Promise.resolve(input.accountingSettings) : getAccountingSettings(),
    db.salesOrder.findUnique({
      where: { id: input.orderId },
      select: {
        customer: { select: { firstName: true, lastName: true, email: true } },
        currency: true,
        taxRateName: true,
        accountingInvoiceId: true,
        refundStatus: true,
        refunds: { select: { id: true, chargeback: true } },
        lines: {
          select: {
            id: true,
            productId: true,
            taxRateId: true,
            taxForeign: true,
            totalForeign: true,
            giftCard: true,
            sku: true,
            description: true,
            qty: true,
            unitPriceForeign: true,
            taxRate: { select: { accountingTaxType: true, reverseCharge: true } },
          },
        },
      },
    }),
    getBaseCurrencyCode(),
    db.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }),
    // The credit note's OWN document day: the refund's creation, on the first hand-off and on every retry (a retry rebuilds the credit note, and must not re-date it to the retry day).
    readCreditNoteDocumentDay(db, input.refundId),
  ])
  // The codes the order's posted invoice carried: a credit note line is priced at the rate its (posted) code was charged at, even when a remap left that code on no rate row.
  const postedCnCodes = await readPostedInvoiceTaxCodes(db, input.orderId, orderForCN?.accountingInvoiceId)
  const salesRateByTaxType = postedAwareRateIndex(salesTaxRatesForCn, postedCnCodes)
  const cnContactName = orderForCN?.customer
    ? `${orderForCN.customer.firstName} ${orderForCN.customer.lastName}`.trim()
    : 'Walk-in Customer'
  const cnTaxRate = orderForCN?.taxRateName
    ? await db.taxRate.findFirst({
        where: { name: orderForCN.taxRateName, active: true },
        select: { id: true, accountingTaxType: true },
      })
    : null
  // The code each credit-note line carries, from the ONE definition the retry fence also reads
  // (o3d-w00, Codex r10 #2) — the snapshot where there is one, else the line's own re-derived sales tax
  // type, else the order default, else no code at all. Two definitions of this is a fence that checks a
  // different set of lines from the set that posts.
  //
  // Credit-note PRODUCT lines must apply the SAME per-line reverse-charge swap the original invoice did
  // (audit H1), keyed on each sales line's own TaxRate.reverseCharge — or a refund of a reverse-charged
  // sale posts under the standard code and the VAT return no longer balances. The fallback for a line
  // with no mapped sales line (shipping, ad-hoc) is the order-level tax type WITHOUT the swap, mirroring
  // exactly how the invoice posts its shipping/discount lines (shippingTaxType = orderDefaultTaxType, no
  // swap): swapping there would post credit-note shipping under the reverse-charge code while the
  // invoice posted it under the standard code — an asymmetry the VAT return would flag.
  // A line with no snapshot is credited on the code the order's POSTED invoice carried it on (a credit note reverses the invoice as posted), else on its rate's code now (no posted invoice).
  const creditNoteTaxTypeOf = creditNoteLineTaxTypeResolver({
    orderLines: orderForCN?.lines ?? [],
    reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType,
    orderDefaultTaxType: cnTaxRate?.accountingTaxType ?? null,
    shippingTaxType: postedShippingTaxType(postedCnCodes),
    headerDiscountTaxType: postedHeaderDiscountTaxType(postedCnCodes),
    postedTaxTypeByLineId: postedTaxTypeByLineId(orderForCN?.lines ?? [], postedCnCodes),
  })

  // The fees the posted invoice carried as No VAT, and the account each went to: credited as they were posted, whatever the accounts are set to today.
  const noVatFeeAccounts = postedNoVatFeeAccounts(orderForCN?.lines ?? [], postedCnCodes)
  const noVatFeeAccountOf = (line: { lineId?: string | null; lineKind?: string | null }): string | undefined =>
    // Only for a line that is credited as No VAT too: one that keeps a tax code from an older snapshot keeps the account that goes with it.
    (line.lineKind ?? 'sale') === 'sale' && line.lineId && creditNoteTaxTypeOf(line) === 'NONE' ? noVatFeeAccounts.get(line.lineId) : undefined

  // A gift card the posted invoice carried as No VAT is marked as one, or the connector would refuse the No VAT line. A sale amount with no line is a card's where every line of the order is one.
  const everyLineIsGiftCard = (orderForCN?.lines.length ?? 0) > 0 && orderForCN!.lines.every((line) => postedCnCodes?.giftCardLineIds?.has(line.id))
  // The cards' share of a discount split by tax code is one too: its reversal is on No VAT only where the invoice posted that share so.
  const isNoVatGiftCard = (line: { lineId?: string | null; lineKind?: string | null }): boolean =>
    creditNoteTaxTypeOf(line) === 'NONE' && (line.lineKind === 'discount'
      ? postedCnCodes?.orderDefaultDiscountCode === 'NONE' && Boolean(postedCnCodes.giftCardLineIds?.size)
      : (line.lineKind ?? 'sale') === 'sale' && (line.lineId ? Boolean(postedCnCodes?.giftCardLineIds?.has(line.lineId)) : everyLineIsGiftCard))

  // A REFUNDED GIFT CARD goes back to the account the invoice put it on (lib/domain/accounting/gift-card-sold-account.ts). A sale amount with no line is a card's where every line of the order is one.
  const orderLineById = new Map((orderForCN?.lines ?? []).map((line) => [line.id, line]))
  const onlyGiftCards = (orderForCN?.lines.length ?? 0) > 0 && orderForCN!.lines.every((line) => line.giftCard === true)
  const isCardRefund = (line: { lineId?: string | null; lineKind?: string | null }): boolean =>
    (line.lineKind ?? 'sale') === 'sale' && (line.lineId ? orderLineById.get(line.lineId)?.giftCard === true : onlyGiftCards)
  // The order lines refunded as cards; an amount with no line stands for every line of an order that is all cards.
  const refundedCardLines = input.lines.filter(isCardRefund).flatMap((line) => line.lineId ? orderLineById.get(line.lineId) ?? [] : orderForCN?.lines ?? [])
  const cardAccount = input.lines.some(isCardRefund) ? await readRefundedGiftCardAccount(input.orderId, orderForCN?.accountingInvoiceId ?? null, postedCnCodes, refundedCardLines, settings) : null
  const cardVatProblem = input.lines.some((line) => isCardRefund(line) && Number(orderLineById.get(line.lineId ?? '')?.taxForeign ?? 0) > 0.000001)
  // Cards booked as an ordinary sale (an invoice from before the liability treatment) are reversed exactly as that invoice was, on the account it used, so only the others are rebuilt here.
  const soldAsGoods = Boolean(cardAccount && 'account' in cardAccount && (cardAccount.ordinarySale || cardAccount.account === settings.salesAccount))
  const cardSaleAccountOf = (line: { lineId?: string | null; lineKind?: string | null }): string | undefined =>
    soldAsGoods && cardAccount && 'account' in cardAccount && isCardRefund(line) ? cardAccount.account : undefined
  const liabilityCardAccountOf = (line: { lineId?: string | null; lineKind?: string | null }): string | null => {
    if (!cardAccount || !isCardRefund(line)) return null
    if ('problem' in cardAccount) return ''
    return soldAsGoods ? null : cardAccount.account
  }
  const cardRefusal: { reason: string; handPost: boolean } | null = !cardAccount
    ? null
    : 'problem' in cardAccount
      ? { reason: cardAccount.problem, handPost: cardAccount.handPost === true }
      : cardVatProblem && !soldAsGoods
        ? { reason: withHandPostSafety('This refunds a gift card line that carries VAT, so IMS cannot credit it on the liability account. Settle this credit note by hand.'), handPost: true }
        : null

  // THE RECORDED OBLIGATIONS OF THIS HAND-OFF: the credit note, plus every sync staging recorded.
  // Opened before the first enqueue so the configuration it checks against is the one that held when
  // the hand-off began — see openRefundAccountingObligationLedger.
  const creditNote: RefundAccountingObligation = {
    type: 'CREDIT_NOTE',
    referenceType: 'SalesOrderRefund',
    referenceId: input.refundId,
  }
  // A REFUND THAT WAITS FOR ITS PAYMENT queues no credit note: only what is in `accountingSyncs` (its allocation journal) goes out, and the credit
  // note is not an obligation of this hand-off. Its revenue journal is not in the list at all: it is held on the refund until settleRefund.
  const paymentState = await db.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { paymentState: true, heldEntries: true, accountingCreditNoteId: true } })
  const awaitingPayment = paymentState != null && isRefundAwaitingPayment(paymentState)
  // Once paid, the two entries that waited go out TOGETHER, in one transaction (only one of them would leave Sales too high or too low).
  const together = paymentState != null && wasRefundHeldForPayment(paymentState) && !awaitingPayment
  // A refund that already has its credit note owes no other: only the rest of `accountingSyncs` goes out.
  const creditNoteExists = refundCreditNoteExists(paymentState?.accountingCreditNoteId)
  const creditNoteDue = !awaitingPayment && !creditNoteExists
  let creditNoteQueued = false
  const ledger = await openRefundAccountingObligationLedger([...(creditNoteDue ? [creditNote] : []), ...input.accountingSyncs], {
    // o3d-j625 — THE LEDGER'S PIN IS THE CHART'S CONNECTOR, NOT A THIRD READ OF THE SAME QUESTION.
    //
    // This used to call `getActiveAccountingConnectorInfo()`, which made the hand-off resolve the active
    // connector THREE times: once inside the `getAccountingSettings()` above (which is where every
    // account code on the credit note comes from), once here, and once inside each `queueAccountingSync`.
    // The ledger's r8 connector check compares the LAST two, so a switch committing between the chart
    // read and this pin left both of them agreeing on the NEW connector — the credit note was written
    // under it carrying the OLD connector's `salesAccount`/`shippingAccount`/`discountAccount`, and
    // `settle()` cleared `accountingRetryRequired` over it. Pinning to the chart's own connector makes
    // that agreement mean what the ledger claims it means.
    activeConnector: async () => settings.connector,
    // r9: the EXPLICIT-CONNECTOR verdict. `isAccountingSyncTypeEnabled` resolves the active connector
    // for itself, so it cannot answer about the one this hand-off just pinned.
    isTypeEnabledFor: isAccountingSyncTypeEnabledFor,
  })

  // The one enqueue of this hand-off's credit-note row (the treated, plain or REFUSED payload alike).
  // o3d-j625: every `accountCode` below is `settings.*`, so the row is routed by the same resolution
  // those codes came from. Where the chart's connector has since been retired the enqueue refuses,
  // which the ledger records as an unmet obligation — `accountingRetryRequired` stays set and the
  // caller reports the warning — instead of committing a credit note to books it does not describe.
  const sendCreditNoteRow = async (payload: Record<string, unknown>) => await queueAccountingSync({ ...creditNote, idempotencyKey: `sales-order-refund:${input.refundId}:credit-note`, chartConnector: settings.connector, payload })
  // The same row inside a transaction: a rate-182 hold's, and a paid refund's (queued beside its held revenue entry).
  const sendCreditNoteRowInTx = async (payload: Record<string, unknown>, tx: Prisma.TransactionClient) => await queueAccountingSyncTxWithOutcome(tx, { ...creditNote, idempotencyKey: `sales-order-refund:${input.refundId}:credit-note`, chartConnector: settings.connector, payload })
  const uncheckedVatReason = 'The credit note was not queued: credit note posting was switched on while this refund was being recorded, so its VAT was not checked against the invoice. Use Retry Accounting to check and queue it.'
  const recordUncheckedVat = async () => {
    await logActivity({ entityType: 'SALES_ORDER', entityId: input.orderId, action: 'refund_credit_note_vat_unchecked', tag: 'accounting', level: 'WARNING', description: uncheckedVatReason, metadata: { refundId: input.refundId } })
      .catch(() => { /* the unmet obligation is what the ledger acts on; logging must not throw */ })
  }
  // The ONE way the credit-note row is queued here. With the posted-VAT fence skipped nothing is sent, whatever the settings say by now. They are read once more at the point a row would have been queued:
  // switched on since the ledger's own reading, the credit note is owed, so the outcome is a refusal (the obligation stays unmet and Retry Accounting picks it up), never the no-op that settles it.
  const decideCreditNoteRow = async (payload: Record<string, unknown>, tx: Prisma.TransactionClient | null): Promise<AccountingEnqueueOutcome> => {
    if (!input.creditNoteFenceSkipped) return tx ? await sendCreditNoteRowInTx(payload, tx) : await sendCreditNoteRow(payload)
    if (settings.connector && await isAccountingSyncTypeEnabledFor(settings.connector, 'CREDIT_NOTE')) {
      await recordUncheckedVat()
      return { queued: false, reason: 'refused', connector: settings.connector }
    }
    return { queued: false, reason: 'not-configured', connector: settings.connector }
  }
  // Whether this hand-off queued a credit-note row, for the retry's count of what it queued.
  const enqueueCreditNoteRow = async (payload: Record<string, unknown>, tx: Prisma.TransactionClient | null = null): Promise<AccountingEnqueueOutcome> => {
    const outcome = await decideCreditNoteRow(payload, tx)
    creditNoteQueued = outcome.queued
    return outcome
  }

  // THE COUPON DISCOUNT SHAPE of the order's invoice (queued, held or posted): a credit note takes it. With the new shape each refunded line hands back its share of the coupon discount (planRefundCouponShares),
  // which the connector returns on the invoice's discount account at the line's own tax type, the document's total and tax unchanged. An invoice shape that cannot be established refuses the credit note (below).
  const handOffCreditNote = async () => {
    const couponShape = await resolveOrderCouponShape(db, input.orderId)
    // Plan and fix each line's share as one unit under a per-order lock (lib/domain/sales/refund-coupon-shares.ts): later refunds of the line, and a retry of this one, take the share from the stored amount, and the credit note
    // is built from what is STORED afterwards, never from this attempt's in-memory share. The shares of earlier refunds this one relied on are stored in the same step.
    const couponShares = couponShape.shape === 'new'
      ? await planAndStoreRefundCouponShares(db as unknown as Parameters<typeof planAndStoreRefundCouponShares>[0], { orderId: input.orderId, refundId: input.refundId, lines: input.lines, inBaseCurrency: orderForCN?.currency === baseCurrency })
      : new Map<string, import('@/lib/domain/math/decimal').Decimal>()

    const builtCreditNotePayload: Record<string, unknown> = {
      creditNoteNumber: input.creditNoteNumber ?? undefined,
      contactName: cnContactName,
      contactEmail: orderForCN?.customer?.email ?? undefined,
      date: refundDocumentDay ?? creditNoteDocumentDay(new Date()),
      currency: orderForCN?.currency ?? baseCurrency,
      reference: input.externalOrderNumber ?? undefined,
      // o3d-hqvrp.389, behind `xero_round_to_order_total_enabled`: a credit note that FULLY reverses the invoice (a chargeback, or the one refund of an order now fully refunded) carries
      // the order total the invoice was POSTED with (read from the invoice's own sync row, not the setting's value now), so the connector posts the same Rounding line and the credit note matches the invoice it clears. A partial refund never does.
      ...(await fullReversalOrderTotal(db, input.orderId, orderForCN, input.refundId)),
      lines: input.lines.map((line) => ({
        // Never sent: ties this posted line to its refund line so the credit-note PDF can read that line's frozen VAT rate (a description cannot: it may be blank or repeated).
        refundLineId: line.id,
        // Never sent: the rate of the tax code this line posts under (the ledger's own calculation), frozen here so the PDF prints exactly the VAT the posting produces. Absent when the code maps to no single rate: the PDF is then refused, not guessed.
        ...((): { taxRatePosted?: number } => {
          if (liabilityCardAccountOf(line) !== null) return { taxRatePosted: 0 }
          const code = creditNoteTaxTypeOf(line)
          const priced = code ? priceSnapshottedTaxIdentity({ accountingTaxType: code, rateByTaxType: salesRateByTaxType, label: 'credit note line' }) : null
          return priced?.ok ? { taxRatePosted: priced.rate.toNumber() } : {}
        })(),
        description: line.description || 'Refund line',
        quantity: line.qty > 0 ? line.qty : 1,
        unitAmount: creditNoteLinePricing(line, orderForCN?.currency === baseCurrency).unitAmount,
        // Never changes what the line credits: the coupon discount this line hands back (new invoice shape only), returned by the connector on the discount account.
        ...(couponShares.has(line.id) ? { couponDiscountShare: couponShares.get(line.id)!.toNumber() } : {}),
        accountCode: liabilityCardAccountOf(line) ?? cardSaleAccountOf(line) ?? noVatFeeAccountOf(line) ?? (line.lineKind === 'shipping'
          ? (settings.shippingAccount || settings.salesAccount)
          : line.lineKind === 'discount'
            ? (settings.discountAccount || settings.salesAccount)
            : settings.salesAccount),
        ...(liabilityCardAccountOf(line) !== null ? { noTaxKind: 'gift-card-no-tax' as const } : noVatFeeAccountOf(line) ? { noTaxKind: 'fee-no-tax' as const } : isNoVatGiftCard(line) ? { noTaxKind: 'gift-card-no-tax' as const } : {}),
        // Post under the tax identity SNAPSHOTTED at refund creation (o3d-w00) — the rate the invoice
        // actually validated — instead of re-predicting it from the order default here, which mis-taxed
        // deactivated-rate/reverse-charge/mixed-rate refunds. Fall back to the old prediction only for
        // legacy rows with no snapshot (created before the column existed).
        taxType: liabilityCardAccountOf(line) !== null ? NO_TAX_TYPE : creditNoteTaxTypeOf(line) ?? undefined,
        // The rate this code can be traced to (never sent): the order line's own rate when the code is its code, else the order-default rate when it is that code's. Checked by the enqueue guard
        // (lib/tax/retired-tax-code-guard.ts); absent for a swapped or snapshot-only code, which the guard refuses only if a re-key retired it.
        ...((): Record<string, string> => {
          const code = creditNoteTaxTypeOf(line) ?? undefined
          if (code === 'NONE' || liabilityCardAccountOf(line) !== null) return {}
          const own = orderForCN?.lines.find((ol) => ol.id === line.lineId)
          // The order line's own rate when the code is its derivation (a sales goods line), else the order-default rate when the code is that rate's own code (plain); never a rate the code cannot be traced to.
          if (own?.taxRateId && (code === undefined || own.taxRate?.accountingTaxType == null || code === taxTypeForBasis('sales_line', { baseTaxType: own.taxRate.accountingTaxType, reverseCharge: own.taxRate.reverseCharge, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType }))) return rateBinding(own.taxRateId, 'sales_line')
          return code === undefined || code === cnTaxRate?.accountingTaxType ? rateBinding(cnTaxRate?.id, 'plain') : {}
        })(),
      })),
      // Every stored refund line is NET (o3d-w00): the WooCommerce monetary-only refund — the one caller
      // that had a gross amount — is now netted at source, so this correctly grosses every line up.
      lineAmountsIncludeTax: false,
      currencyRateToBase: usableStoredFxRate(input.refundFxRate)?.toNumber(),
      // The shape this credit note is built in, recorded on it (like the invoice's stamp) with the account the discount returns to.
      ...(couponShape.shape === 'new' ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true, discountAccountCode: couponShape.discountAccountCode } : {}),
    }

    // The REFUSED (held, settle-by-hand) form of this credit note. A foreign order's carries the same booked rate as the payload above, or the enqueue would refuse the row itself and leave nothing to settle.
    const heldCreditNoteRow = (reason: string) => refusedCreditNotePayload({ creditNoteNumber: builtCreditNotePayload.creditNoteNumber, currency: builtCreditNotePayload.currency, currencyRateToBase: builtCreditNotePayload.currency === baseCurrency ? undefined : builtCreditNotePayload.currencyRateToBase, reference: builtCreditNotePayload.reference, date: builtCreditNotePayload.date, refundId: input.refundId, orderId: input.orderId, lines: builtCreditNotePayload.lines, reason })

    const switchedOnAfterFenceSkipped = input.creditNoteFenceSkipped === true && ledger.willPost('CREDIT_NOTE')

    // IOSS credit notes (behind the Sales Invoices switch): a credit note on an order stamped as an IOSS/VOEC/DDP scheme order is rebuilt on the stamped regime. Off, nothing is read and the payload above is queued exactly as built.
    // The accounts are the ones read ONCE above for this very payload.
    const treatedOutcome: TreatedCreditNoteOutcome = switchedOnAfterFenceSkipped
      ? { kind: 'refused', reason: uncheckedVatReason }
      // A gift card with no account to go back to: never Sales by default. Only where a credit note would really post.
      : cardRefusal && ledger.willPost('CREDIT_NOTE')
      ? (cardRefusal.handPost ? { kind: 'refused', code: 'hand_post', reason: cardRefusal.reason } : { kind: 'refused', reason: cardRefusal.reason })
      : couponShape.shape === 'unresolved'
      // Nothing is read or queued: the obligation stays unmet and a retry after the invoice rows are settled rebuilds the credit note.
      ? { kind: 'refused', reason: couponShapeUnresolvedRefusal('The credit note', couponShape.reason) }
      : await treatCreditNotePayload({
      refundId: input.refundId,
      orderId: input.orderId,
      payload: builtCreditNotePayload,
      refundLineIds: input.lines.map((line) => line.id),
      connector: settings.connector,
      accounts: { ioss: settings.euVatIossAccount ?? null, ddp: settings.euVatDdpAccount ?? null, fee: settings.euFeeAccount ?? null, rounding: settings.roundingDifferenceAccount ?? null },
      now: new Date(),
      // The hold queues its REFUSED row through the very enqueue below (same key, same chart pin), inside the hold's own transaction, so no stamp or count exists without the row.
      enqueueHeldRow: (reason) => enqueueCreditNoteRow(heldCreditNoteRow(reason)),
    })
    // An EU scheme (IOSS/VOEC/DDP) credit note takes the coupon-discount shape like any other: the treatment retypes every goods line onto the scheme's zero-rated type and adds its VAT line (NONE), and keeps each line's
    // `couponDiscountShare`, so the connector returns the share on the discount account at that same zero-rated type with an explicit TaxAmount of 0 (lib/connectors/xero/coupon-discount-lines.ts). The tax per tax type is
    // that of the netted scheme credit note (nothing on the scheme type, the refund's VAT on the VAT line), and the total is the refund's, checked by the treatment before the split.
    const creditNoteTreatment: TreatedCreditNoteOutcome = treatedOutcome
    if (creditNoteTreatment.kind === 'held' || creditNoteTreatment.kind === 'hold_conflict' || creditNoteTreatment.kind === 'hold_handled') {
      // The refused row IS the hand-off's credit note (queued, or not: then the obligation stays unmet and a retry holds it again).
      ledger.account(creditNote, creditNoteTreatment.outcome)
    } else if (creditNoteTreatment.kind === 'refused' && creditNoteTreatment.code !== 'hand_post') {
      // Nothing is queued and the obligation stays unmet: the refund stays marked for retry, and a retry after the cause is fixed rebuilds the credit note.
      if (switchedOnAfterFenceSkipped) {
        await recordUncheckedVat()
      } else {
        await recordCreditNoteTreatmentRefusal({ orderId: input.orderId, refundId: input.refundId, reason: creditNoteTreatment.reason })
      }
      ledger.account(creditNote, { queued: false, reason: 'refused', connector: settings.connector })
    } else {
      preparedCreditNote = creditNoteTreatment.kind === 'treated'
        ? creditNoteTreatment.payload
        : creditNoteTreatment.kind === 'refused'
          ? heldCreditNoteRow(creditNoteTreatment.reason)
          : builtCreditNotePayload
      // The refund that closes the order is told what is left of the invoice (never a refused, hand-posted row). Anything unsure leaves it as built.
      if (preparedCreditNote !== null && creditNoteTreatment.kind !== 'refused') {
        const { closingCreditNoteTotal, typedRefundCreditNoteTotal } = await import('@/lib/domain/accounting/closing-credit-note-total')
        const target = { orderId: input.orderId, refundId: input.refundId, connector: settings.connector, currency: orderForCN?.currency ?? baseCurrency, roundingAccount: settings.roundingDifferenceAccount }
        const rateDeps = { loadRates: async () => (await import('@/lib/connectors/xero/tax-rate-lookup')).loadStoredXeroRateOf() }
        // A typed shop refund first totals what was typed; the refund that closes the order then totals what is left of the invoice instead.
        preparedCreditNote = await typedRefundCreditNoteTotal(db as unknown as TypedRefundCreditNoteReader, { ...target, payload: preparedCreditNote }, rateDeps)
        preparedCreditNote = await closingCreditNoteTotal(db as unknown as ClosingCreditNoteReader, { ...target, payload: preparedCreditNote }, rateDeps)
      }
    }
  }
  // The credit note row, built and checked above; queued below beside the journals.
  let preparedCreditNote: Record<string, unknown> | null = null
  if (creditNoteDue) await handOffCreditNote()

  const queueAll = async (ownTx: Prisma.TransactionClient | null): Promise<RefundAccountingSettlement> => {
    if (preparedCreditNote) {
      if (ownTx) ledger.accountInTransaction(creditNote, await enqueueCreditNoteRow(preparedCreditNote, ownTx))
      else ledger.account(creditNote, await enqueueCreditNoteRow(preparedCreditNote))
    }

    for (const sync of input.accountingSyncs) {
      // o3d-j625 r2 (Codex HIGH 2) — A REQUEST THAT CANNOT NAME ITS CHART IS REFUSED HERE, NOT ROUTED.
      //
      // Every request THIS build stages carries `chartConnector` — an id, or `null` for "nothing was
      // switched on when the codes were read". Absent is the third state and it means only one thing: the
      // request was persisted to `accountingRetrySyncs` before the field existed, so nothing knows which
      // connector's account codes are in its payload. Both substitutes are wrong — resolving the active
      // connector is the defect o3d-j625 closes, and `null` would claim the codes were the empty defaults
      // when they were not (and `not-configured` is the one no-op the obligation ledger may settle with).
      //
      // So it is accounted as REFUSED without being handed to an enqueue: nothing is written, the
      // obligation stays unmet, `ledger.settle()` throws, `accountingRetryRequired` stays set, and the
      // record below tells an operator what has to be decided by hand.
      if (sync.chartConnector === undefined) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: input.orderId,
          action: 'refund_accounting_replay_unchartered',
          tag: 'accounting',
          level: 'WARNING',
          description:
            withLedgerCheck(`NOTHING WAS QUEUED. The staged ${sync.type} for refund ${input.refundId} was persisted before `
            + 'IMS recorded which accounting connector a staged journal’s account codes came from, so its '
            + 'chart cannot be established and routing it by whatever connector is active now could post '
            + 'one ledger’s codes into the other’s books. This posting is still OUTSTANDING: check '
            + 'whether it already posted, and if not raise it by hand from the refund’s own snapshots.'),
          metadata: { refundId: input.refundId, type: sync.type, referenceId: sync.referenceId },
        }).catch(() => { /* the refusal below is what the ledger acts on; logging must not throw */ })
        ledger.account(sync, { queued: false, reason: 'refused', connector: null })
        continue
      }
      // Bound OUTSIDE the transaction callback below: TypeScript discards the narrowing above once the
      // property is read inside a closure, and the point of the guard is that the three states are
      // distinguished exactly once.
      const chartConnector: AccountingConnectorId | null = sync.chartConnector
      if (sync.type === 'COGS_REVERSAL') {
        // r8: the WHOLE answer, not a bare boolean — see queueAccountingSyncTxWithOutcome. The default
        // is a refusal because an obligation whose enqueue never answered is owed, not settled; it is
        // unreachable while the transaction either assigns or throws.
        let outcomeInTx: AccountingEnqueueOutcome = { queued: false, reason: 'refused', connector: null }
        // bcz9.4: queue the COGS_REVERSAL journal and record its COGS subledger row in
        // ONE transaction. Recording at queue time (not at refund staging) guarantees the
        // negative ledger row exists only once the GL reversal is durably queued, so the
        // daily-batch COGS reconciliation can't sweep a not-yet-queued reversal as rounding
        // and then double-count it when a retry posts the real journal (Codex PR #353 F5).
        // Idempotent on the sync key, so initial + retry record exactly once.
        const queueWithItsLedgerRows = async (tx: Prisma.TransactionClient) => {
          // o3d-3zgy: the order row lock comes FIRST, before anything else this transaction touches.
          // queueAccountingSyncTx writes inside our transaction so it cannot take the lock itself
          // (doing so would take it after any stock locks and invert the ordering allocation-service
          // establishes), which left this enqueue racing a hard delete of the same order — the
          // o3d-hrak race, still open through this path. Hoisting it here serialises the two.
          await lockSalesOrder(tx, input.orderId)
          // Record based on the queue's OWN decision (not a separate settings recheck) so
          // a connector/setting flip between the two can't desync queue vs ledger (Codex).
          // r8: the adapter, which carries out the connector the enqueue itself resolved — the one the
          // row is written under — so the ledger can apply the same pinned-connector check it applies
          // to every facade answer. `queued` is the identical boolean the other call sites read, so the
          // COGS subledger row is still recorded on the queue's OWN decision.
          // o3d-j625 r2: `chartConnector` restated rather than left inside the spread — the staged
          // request's own value (staging's chart read, possibly days old), never this hand-off's
          // `settings.connector`. Named as an own property so the o3d-j625 census can see this site.
          // The connector PIN is passed too (rjh93): the adapter takes one, and omitting it left the lock-held ledger fence
          // and the "does the pinned connector still post this type" verdict off for this one type while every other
          // pinned caller has them. Pinned to the chart the staged codes came from (or the request's own pin, which the
          // enqueue refuses if it disagrees with the chart); `null` = nothing was switched on at staging, so unpinned.
          const outcome = await queueAccountingSyncTxWithOutcome(tx, {
            ...sync,
            chartConnector,
            connector: sync.connector ?? chartConnector ?? undefined,
          })
          outcomeInTx = outcome
          await recordRefundCogsReversalFromSync(tx, sync, outcome.queued)
          // The same journal, when it debits Stock in Transit (a refund whose goods are not back): its transit row.
          await recordRefundTransitFromSync(tx, sync, outcome)
        }
        if (ownTx) await queueWithItsLedgerRows(ownTx)
        else await db.$transaction(queueWithItsLedgerRows)
        ledger.accountInTransaction(sync, outcomeInTx)
      } else if (ownTx) {
        ledger.accountInTransaction(sync, await queueAccountingSyncTxWithOutcome(ownTx, { ...sync, chartConnector, connector: sync.connector }))
      } else {
        // o3d-j625: the staged request carries the chart ITS account codes were taken from — staging's
        // own `accountingSettings` read, which is a different read from this hand-off's and may be days
        // older on a retry. `sync.chartConnector`, never `settings.connector`: this journal's lines were
        // not built from the chart read at the top of this function.
        ledger.account(sync, await queueAccountingSync({ ...sync, chartConnector }))
      }
    }

    // NOTHING BELOW THIS LINE MAY DISCHARGE THE OBLIGATION UNLESS THIS RETURNS. It throws when any
    // recorded posting was not queued, including when one of them was never handed to an enqueue.
    // o3d-fj4m: and it says which obligations were settled by "will never exist" rather than by a row, so the
    // caller that discharges the flag can write down the relief staging recorded for a journal that will not exist.
    return ledger.settle()
  }

  // The paid refund's two entries: both or neither. `settle()` throws inside the transaction, which takes back whatever the other enqueue wrote.
  const settlement = !together
    ? await queueAll(null)
    : await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, input.orderId)
      return await queueAll(tx)
    }, { maxWait: 30_000, timeout: 60_000 })
  // The enqueue would have closed an open exception-inbox row of this posting on finding it posted; nothing else will now. After the journals, and
  // a failure here fails the hand-off, so the retry comes back to it.
  if (creditNoteExists) await closeCreditNoteRowOfExistingNote(input.orderId, input.refundId)
  return { ...settlement, creditNoteQueued }
}

/** The refund already has its credit note: close its refused-posting row, or, where a person holds that row, say that there is nothing to post. */
async function closeCreditNoteRowOfExistingNote(orderId: string, refundId: string): Promise<void> {
  const { heldForHandPosting } = await closeRefundCreditNoteRowOfExistingNote(db, refundId)
  if (!heldForHandPosting) return
  const refund = await db.salesOrderRefund.findUnique({ where: { id: refundId }, select: { creditNoteNumber: true, accountingCreditNoteId: true } })
  const creditNote = refund?.creditNoteNumber ?? refund?.accountingCreditNoteId ?? ''
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'refund_credit_note_row_held_but_posted',
    tag: 'accounting',
    level: 'WARNING',
    description: `This refund already has credit note ${creditNote}. Its row under Sync > Exceptions is held for posting by hand: do not add a second credit note in Xero. Release the row, then close it.`,
    metadata: { refundId },
  }).catch(() => { /* the row itself says the same; logging must not fail the hand-off */ })
}

async function loadRefundAccountingQueueInput(
  refundId: string,
  accountingSyncs: RefundAccountingSyncRequest[],
): Promise<Parameters<typeof queueRefundAccountingActions>[0]> {
  // Queue input for a refund's credit note: only reached from the create / retry paths, which refuse a soft-deleted refund first.
  const refund = await db.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: {
      id: true,
      orderId: true,
      creditNoteNumber: true,
      order: {
        select: {
          fxRateToBase: true,
          currency: true,
          orderNumber: true,
          externalOrderNumber: true,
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
          // Snapshot resolved at creation (o3d-w00). Selecting them here means an accounting RETRY posts
          // under the SAME tax identity and to the SAME account as the first attempt, instead of
          // re-predicting the tax type and re-inferring the kind (which mis-posted monetary refunds).
          lineKind: true,
          accountingTaxType: true,
          reverseCharge: true,
        },
      },
    },
  })
  if (!refund) throw new Error('Refund not found')

  return {
    orderId: refund.orderId,
    refundId: refund.id,
    creditNoteNumber: refund.creditNoteNumber,
    // o3d-q0x56.8: the credit note converts at the order's BOOKED rate. A foreign order without a usable stored
    // rate throws (this loader already throws for a missing refund) rather than posting at 1; a base-currency
    // order is 1 because `currency === base`.
    refundFxRate: (await resolveStoredFxRateToBase({
      currency: refund.order.currency,
      baseCurrency: getBaseCurrencyCode,
      storedRate: refund.order.fxRateToBase,
      document: `Order ${refund.order.orderNumber ?? refund.order.externalOrderNumber ?? refund.orderId}`,
    })).toNumber(),
    externalOrderNumber: refund.order.externalOrderNumber,
    lines: refund.lines.map((line) => ({
      id: line.id,
      lineId: line.salesOrderLineId,
      productId: line.productId,
      description: line.description,
      qty: decimalToNumber(line.qty),
      unitPriceForeign: decimalToNumber(line.unitPriceForeign),
      unitPriceBase: decimalToNumber(line.unitPriceBase),
      totalForeign: decimalToNumber(line.totalForeign),
      totalBase: decimalToNumber(line.totalBase),
      // Prefer the PERSISTED kind (o3d-w00 #4). Only a legacy row (created before the column existed)
      // carries NULL, and for those we keep the historical inference: a null-product line is shipping
      // UNLESS its total is negative — the mirrored order-discount line, which must reload as 'discount'
      // so a retry re-posts it to the discount account. New monetary-only 'sale' lines no longer get
      // mis-reconstructed as 'shipping'.
      lineKind: (line.lineKind as 'sale' | 'shipping' | 'discount' | null) ?? (
        line.productId ? 'sale' : (decimalToNumber(line.totalBase) < 0 ? 'discount' : 'shipping')
      ),
      accountingTaxType: line.accountingTaxType,
      reverseCharge: line.reverseCharge,
    })),
    accountingSyncs,
  }
}

/** True when the order is erased, or cannot be determined: exception text is then never put in an activity description (it can echo the person). */
async function refundOrderIsErasedOrUnknown(orderId: string | null): Promise<boolean> {
  if (!orderId) return true
  try {
    const o = await db.salesOrder.findUnique({ where: { id: orderId }, select: { erasedAt: true, customer: { select: { gdprAnonymisedAt: true } } } })
    return !o || o.erasedAt != null || o.customer?.gdprAnonymisedAt != null
  } catch {
    return true
  }
}

async function loadRefundAuditContext(
  refundId: string,
): Promise<{ orderId: string; refundOrderRef: string } | null> {
  // AUDIT read: deliberately includes a soft-deleted refund (the activity row still names its order).
  const refund = await db.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: {
      orderId: true,
      order: {
        select: {
          id: true,
          externalOrderNumber: true,
          orderNumber: true,
        },
      },
    },
  })
  if (!refund) return null
  return {
    orderId: refund.orderId,
    refundOrderRef: getSalesOrderReference(refund.order),
  }
}

// ---------------------------------------------------------------------------
// Exchanges inside a return (Return exchanges)
// ---------------------------------------------------------------------------

export type ReturnExchangeRequest = {
  /** The replacement items: product, quantity and the price the operator set (on the order's own price basis: gross when the order's prices include VAT). */
  lines: { productId: string; qty: number; unitPriceForeign: number; taxRateId?: string | null }[]
  /** The operator confirmed the warning that an order from the shop is not changed in the shop by the replacement lines. REQUIRED, and exactly `true`, for an order with a shopping link. */
  acknowledgeShopDesync?: boolean
}

/** What the order page needs to offer (or explain the absence of) the exchange section of the refund dialog. */
export type ReturnExchangeOffer = {
  /** The `return_exchange_enabled` switch. */
  enabled: boolean
  /** Whether the person may record one: refund, edit and process permissions together (adding lines and reserving stock are what the exchange does besides the refund). */
  permitted: boolean
  /** True when the section is offered: switched on, permitted and no gate blocks it. */
  offered: boolean
  /** Why it is not offered, in operator wording (null when it is, or when it is simply switched off). */
  blockedReason: string | null
  /** An order from the shop: the exchange does not reach the shop, so the operator must acknowledge that. */
  needsShopAcknowledgement: boolean
  shopDesyncWarning: string
}

export type ReturnExchangePreview = {
  success: boolean
  error?: string
  /** One entry per replacement line, in the order sent: net, VAT and gross in the order's currency. */
  lines?: { productId: string; net: number; vat: number; gross: number }[]
  /** What the replacement lines are worth together, VAT included, in the order's currency. */
  replacementGross?: number
  /** A gift card replacement that could not take the No VAT rate (lib/tax/gift-card-no-vat-rate.ts). */
  warning?: string
}

async function readReturnExchangeEnabled(): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: RETURN_EXCHANGE_SETTING_KEY }, select: { value: true } })
  return returnExchangeEnabledFromSetting(row?.value)
}

const EXCHANGE_BOOKED_AHEAD_SELECT = { revenueDeferredDate: true, unearnedRevenueAmount: true, inventoryAllocatedDate: true } as const

function exchangeBookedAhead(row: { revenueDeferredDate: Date | null; unearnedRevenueAmount: unknown; inventoryAllocatedDate: Date | null }): boolean {
  return wasRevenueDeferred(row) || row.inventoryAllocatedDate !== null
}

type PreparedWriteOk = Extract<Awaited<ReturnType<typeof prepareSalesOrderWrite>>, { ok: true }>
type PreparedReturnExchange = {
  prepared: PreparedWriteOk
  currency: string
  pinnedFxRate: number
  taxRateName: string | null
  replacementGross: number
}

/**
 * The replacement lines priced by the SAME builder an order's lines are (prepareSalesOrderWrite: tax rate per line from the product's category and the destination, the order's default rate, the order's price basis), at the
 * rate the order was booked at. No shipping, fee or order discount: the totals it returns are exactly what the replacement lines add to the order. Writes nothing.
 */
async function prepareReturnExchange(orderId: string, request: { lines: ReturnExchangeRequest['lines'] }): Promise<({ ok: true } & PreparedReturnExchange) | { ok: false; error: string }> {
  const shapeRefusal = exchangeRequestRefusal(request.lines)
  if (shapeRefusal) return { ok: false, error: shapeRefusal }
  const order = await db.salesOrder.findUnique({
    where: { id: orderId },
    select: { id: true, customerName: true, currency: true, fxRateToBase: true, taxRateName: true, taxRatePercent: true, pricesIncludeVat: true, billingAddress: true, shippingAddress: true },
  })
  if (!order) return { ok: false, error: 'Order not found' }
  const products = await db.product.findMany({ where: { id: { in: request.lines.map((l) => l.productId) } }, select: { id: true, sku: true, name: true, type: true } })
  const byId = new Map(products.map((p) => [p.id, p]))
  for (const line of request.lines) {
    const product = byId.get(line.productId)
    if (!product) return { ok: false, error: 'A replacement product was not found. Nothing was recorded.' }
    if (product.type === 'VARIABLE' || product.type === 'NON_INVENTORY') return { ok: false, error: `${product.sku} cannot be a replacement item: choose a stocked product or a variant. Nothing was recorded.` }
  }
  const pinnedFxRate = Number(order.fxRateToBase)
  const input: CreateSoInput = {
    customerName: order.customerName ?? 'Customer',
    currency: order.currency,
    billingAddress: order.billingAddress ?? undefined,
    shippingAddress: order.shippingAddress ?? undefined,
    taxRateName: order.taxRateName ?? undefined,
    taxRateValue: Number(order.taxRatePercent ?? 0),
    pricesIncludeVat: order.pricesIncludeVat ?? false,
    lines: request.lines.map((line) => {
      const product = byId.get(line.productId)!
      return { productId: product.id, sku: product.sku, description: product.name, qty: line.qty, unitPriceForeign: line.unitPriceForeign, taxRateId: line.taxRateId ?? null }
    }),
  }
  const prepared = await prepareSalesOrderWrite(input, { pinnedFxRate })
  if (!prepared.ok) return { ok: false, error: `${prepared.error}. Nothing was recorded.` }
  return { ok: true, prepared, currency: order.currency, pinnedFxRate, taxRateName: order.taxRateName, replacementGross: prepared.model.totals.totalForeign }
}

/**
 * Whether the refund dialog may offer an exchange for this order, from the stored order (no warehouse call: that gate is asked when the exchange is recorded). The page uses it to show the section, or the reason there is none.
 */
export async function getReturnExchangeOffer(orderId: string): Promise<ReturnExchangeOffer> {
  const session = await requirePermission('sales.refund')
  const enabled = await readReturnExchangeEnabled()
  const permitted = hasPermission(session.user.role, 'sales.create') && hasPermission(session.user.role, 'sales.process')
  const off = { enabled, permitted, offered: false, blockedReason: null, needsShopAcknowledgement: false, shopDesyncWarning: SHOP_DESYNC_WARNING }
  if (!enabled) return off
  const current = await db.salesOrder.findUnique({ where: { id: orderId }, select: { ...EDIT_GUARD_SELECT, ...EXCHANGE_BOOKED_AHEAD_SELECT } })
  if (!current) return { ...off, blockedReason: 'Order not found' }
  const { gate } = await readOrderEditGateInput(db as unknown as Prisma.TransactionClient, orderId, current)
  const block = resolveReturnExchangeBlock({ ...gate, accountingBookedAhead: exchangeBookedAhead(current) })
  if (block) return { ...off, blockedReason: block.reason }
  if (!permitted) return { ...off, blockedReason: returnExchangeRefusals.needsRefundPermission }
  return { ...off, offered: true, needsShopAcknowledgement: current._count.shoppingLinks > 0 }
}

/** What the replacement lines would add to the order (net, VAT, gross per line), for the dialog's recap and its difference. Read only. */
export async function previewReturnExchange(orderId: string, lines: ReturnExchangeRequest['lines']): Promise<ReturnExchangePreview> {
  try {
    await requirePermission('sales.refund')
    if (!(await readReturnExchangeEnabled())) return { success: false, error: RETURN_EXCHANGE_OFF_REFUSAL }
    const prepared = await prepareReturnExchange(orderId, { lines })
    if (!prepared.ok) return { success: false, error: prepared.error }
    return {
      success: true,
      lines: prepared.prepared.model.lines.map((line) => ({ productId: line.productId, net: line.totalForeign, vat: line.taxForeign, gross: roundDecimalNumber(toDecimal(line.totalForeign).add(line.taxForeign), 4) })),
      replacementGross: prepared.replacementGross,
      ...(prepared.prepared.giftCardRateProblem ? { warning: prepared.prepared.giftCardRateProblem } : {}),
    }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/** The replacement lines were added in this transaction (set by the hook below, read by createRefund for its follow-ups). */
type AppliedExchange = { lineCount: number; productIds: string[]; replacementGross: number; reserve: boolean; shopLinked: boolean }

function buildReturnExchangeHook(args: {
  orderId: string
  prepared: PreparedReturnExchange
  acknowledgeShopDesync: boolean | undefined
  wmsGateOrderId: string | null
  actingUserId: string | null
  onApplied: (applied: AppliedExchange) => void
}): ReturnExchangeHook {
  const { orderId, prepared } = args
  const lineData = prepared.prepared.model.lines
  let checked: Prisma.SalesOrderGetPayload<{ select: typeof EDIT_GUARD_SELECT }> | null = null
  return {
    async check(tx) {
      // The rates the replacement lines rest on are locked first (the lock order of lib/tax/writable-tax-rate.ts); a rate a re-key retired is resolved to its replacement.
      await lockOrderNamedTaxRate(tx, prepared.taxRateName, { lineRateIds: lineData.map((l) => l.taxRateId), allowMissing: prepared.prepared.orderDefaultRate === null })
      await resolveLinesTaxRates(tx, lineData)
      const current = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { ...EDIT_GUARD_SELECT, ...EXCHANGE_BOOKED_AHEAD_SELECT } })
      if (!current) return 'Order not found'
      if (current.currency !== prepared.currency || Number(current.fxRateToBase) !== prepared.pinnedFxRate) return returnExchangeRefusals.rateChanged
      const { gate } = await readOrderEditGateInput(tx, orderId, current)
      const block = resolveReturnExchangeBlock({ ...gate, accountingBookedAhead: exchangeBookedAhead(current) })
      if (block) return block.reason
      // The warehouse order the amend gate was read for must still be the order's.
      if ((current.wmsOrderPush?.externalOrderId ?? null) !== args.wmsGateOrderId) return returnExchangeRefusals.warehouseMoved
      const desyncRefusal = shopDesyncAcknowledgementRefusal(current._count.shoppingLinks > 0, args.acknowledgeShopDesync)
      if (desyncRefusal) return desyncRefusal
      checked = current
      return null
    },
    async apply(tx, context) {
      const current = checked
      if (!current) throw new Error('The exchange was applied before it was checked')
      const totals = prepared.prepared.model.totals
      const shopLinked = current._count.shoppingLinks > 0
      // The WooCommerce-facing lines and total BEFORE the first IMS change to the lines, so the "edited in WooCommerce after import" comparison keeps running against what the store holds (as the order edit does).
      const existingLines = shopLinked && current.wcLineBaseline === null
        ? await tx.salesOrderLine.findMany({ where: { orderId }, select: { externalLineItemId: true, qty: true, sku: true } })
        : []
      for (const line of await withProductGiftCardMark(tx, lineData)) {
        await tx.salesOrderLine.create({ data: { orderId, ...line, couponDiscountAmount: 0, exchangeForRefundId: context.refundId } })
      }
      // The totals move by exactly what the lines add (no shipping, fee or discount is in them), in both currencies.
      await tx.salesOrder.update({
        where: { id: orderId },
        data: {
          subtotalForeign: { increment: totals.subtotalForeign },
          taxForeign: { increment: totals.taxForeign },
          totalForeign: { increment: totals.totalForeign },
          subtotalBase: { increment: totals.subtotalBase },
          taxBase: { increment: totals.taxBase },
          totalBase: { increment: totals.totalBase },
          ...(shopLinked ? { editedInImsAt: new Date() } : {}),
          ...(shopLinked && current.wcLineBaseline === null
            ? { wcLineBaseline: { totalForeign: Number(current.totalForeign), lines: existingLines.filter((l) => l.externalLineItemId !== null).map((l) => ({ externalLineItemId: l.externalLineItemId, qty: Number(l.qty), sku: l.sku })), wcLines: wcLinesAtEdit(current.wcSeenLines, existingLines) } as Prisma.InputJsonValue }
            : {}),
        },
      })
      // A fully reserved order has unreserved demand now: it steps back to PROCESSING, and the reservation made after the commit promotes it again.
      if (current.status === 'ALLOCATED') await tx.salesOrder.updateMany({ where: { id: orderId, status: 'ALLOCATED' }, data: { status: 'PROCESSING' } })
      // THE POSTED INVOICE: its update is queued in this transaction through the same path (and producer-side hold) the order edit uses. An invoice not yet posted needs none (an invoice queued but unposted refused the exchange above).
      if (current.accountingInvoiceId) {
        let outcome: { queued: boolean; reason?: string } | null = null
        await queueSalesInvoiceForOrder(orderId, { client: tx as unknown as typeof db, updateInTx: true, onUpdateOutcome: (o) => { outcome = o } })
        const recorded = outcome as { queued: boolean; reason?: string } | null
        if (recorded === null) throw new SalesInvoiceNotQueuedError('the update of the posted invoice was not attempted (the invoice belongs to another accounting connector than the active one, or the active connector cannot update invoices)')
        assertInvoiceQueuedOrNotOwed(recorded)
      }
      await logActivityInTransaction(tx, {
        userId: args.actingUserId,
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'return_exchange_recorded',
        tag: 'audit',
        level: 'INFO',
        description: `Recorded an exchange on sales order ${getSalesOrderReference(current)}: ${lineData.length} replacement line(s) added for credit note ${context.creditNoteNumber}`
          + (shopLinked ? '; the operator acknowledged that the replacement lines do not reach WooCommerce' : ''),
        metadata: {
          refundId: context.refundId,
          creditNoteNumber: context.creditNoteNumber,
          replacementLines: lineData.map((l) => ({ productId: l.productId, sku: l.sku, qty: l.qty, totalForeign: l.totalForeign })),
          replacementTotalForeign: totals.totalForeign,
          currency: current.currency,
          shopDesyncAcknowledged: shopLinked ? args.acknowledgeShopDesync === true : null,
          invoiceUpdateQueued: current.accountingInvoiceId ? true : false,
        },
      })
      args.onApplied({
        lineCount: lineData.length,
        productIds: lineData.map((l) => l.productId),
        replacementGross: totals.totalForeign,
        reserve: current._count.allocations > 0 || ['PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED'].includes(current.status),
        shopLinked,
      })
      return { addedNetBase: totals.subtotalBase }
    },
  }
}

export async function createRefund(
  orderId: string,
  lines: RefundRequestLine[],
  reason: string,
  returnWarehouseId?: string,
  options?: {
    internalBypassToken?: symbol
    externalRefundId?: number
    chargeback?: boolean
    /** This refund is the credit note for the partial payment removal with this record id. Internal-only (the payment poller's removal credit note); see `createSalesOrderRefund`. */
    paymentRemovalRecordId?: string
    /** The operator confirms this refund is not the money removed from the payment, so the order's live removal credit note does not block it (see `createSalesOrderRefund`). */
    acknowledgeRemovalCreditNote?: boolean
    /** The money a storefront refund states (internal callers only; see `createSalesOrderRefund`). */
    shopRefundAmountForeign?: number
    /** The shop refund's amount, where IMS worked the VAT out of a typed figure: kept, and the credit note totals it. */
    typedGrossForeign?: number
    /** The money figure shown to the person recording a parked storefront refund (internal callers only; see `createSalesOrderRefund`). */
    moneyAboveTotalSeenForeign?: number
    /** A person records a parked storefront refund on a cancelled order (internal callers only; see `createSalesOrderRefund`). */
    recordOnCancelledOrder?: { parkId: string }
    /**
     * o3d-w00 (Codex r3 #2): cap each order line / the shipping charge at its own remaining balance,
     * inside the refund transaction's order lock. Internal-only, like the other provenance-bearing
     * options: it is set by the exception inbox's hand-recording path.
     */
    enforcePerTargetBalances?: boolean
    /**
     * Internal-only, a pure tightening: for each group, the refunded quantity already on the order's lines in the group PLUS this refund's quantity on them may not exceed `maxQty`,
     * re-checked inside the refund transaction under the order row lock. The WooCommerce amendment step sets it to the reduction WooCommerce shows, so two racing runs cannot both refund it.
     */
    maxRefundedQtyByLines?: Array<{ lineIds: string[]; maxQty: number }>
    /** Internal-only: this refund is one the WooCommerce order-amendment step creates (a structured marker; see SalesOrderRefund.wcAmendment). */
    wcAmendment?: boolean
    /**
     * o3d-w00 (Codex r4 #2): the accounting tax identity each target was CONVERTED at, to be re-checked
     * against the identity the credit note will actually post under, inside the refund transaction's
     * order lock. Internal-only and a pure TIGHTENING — it can only refuse a refund, never widen one.
     */
    expectedTaxIdentities?: RefundExpectedTaxIdentity[]
    /** IOSS credit notes: what the SOURCE of the refund (the WooCommerce refund `amount`) states was returned in all, tax included, in the order currency. Internal callers only; recorded only while the Sales Invoices switch is on and the order is on an EU scheme. */
    statedGrossForeign?: number
    /** WooCommerce `refunded_payment` of a storefront refund (see SalesOrderRefund.refundedViaGateway). Internal callers only. */
    refundedViaGateway?: boolean
    /** When the storefront made the refund (SalesOrderRefund.shopRefundedAt). Internal callers only. */
    shopRefundedAt?: Date
    /** o3d-k26m.17: what the storefront refund sync established under `wc_refund_credit_note_parity_enabled` (store credit, the EAS fee gap). Internal callers only. */
    refundParity?: RefundParityFacts
    /** IOSS credit notes, rate 182: the tax the WooCommerce refund states across all its rate ids. Internal callers only; recorded only while the Sales Invoices switch is on and the order is on an EU scheme. */
    eas182StatedTaxForeign?: number
    /** The money is not paid back yet (see `createSalesOrderRefund`): the credit note and revenue entry wait for `settleRefund`. Internal callers only; no route asks for it yet. */
    waitForPayment?: boolean
    /** A refund asked for from a return case (lib/domain/returns/case-refund.ts). Internal callers only. */
    returnCaseRequest?: ReturnCaseRefundRequest
    /** The structured return reason (a configured ReturnReason id), one per refund. Optional. An unknown or inactive id is refused for an operator and ignored for an internal caller (which resolves it itself). */
    returnReasonId?: string | null
    /**
     * AN EXCHANGE recorded with this return (switch `return_exchange_enabled`): replacement items added as NEW LINES ON THE SAME ORDER, each linked to this refund, in the refund's own transaction. The return side is the refund of today.
     * Operator only (an internal caller is refused). Nothing is charged or refunded for a difference: the order's total simply carries the replacement and the credit note carries the return.
     */
    exchange?: ReturnExchangeRequest
    /**
     * Switch `return_condition_check_enabled`: the condition of the returned items, stated by the operator when the refund restocks stock.
     * UNSELLABLE must go to a quarantine warehouse and SELLABLE to an ordinary one; with the switch on an operator restock without it is refused.
     * Operator only: an internal caller (the storefront sync) restocks to the default return warehouse and states none. Ignored with the switch off.
     */
    returnCondition?: ReturnCondition | null
    /**
     * The answer to "Did the goods come back?". Required from an operator on a partly shipped order: true with a return
     * warehouse, false without one. Internal callers (the storefront sync, the chargeback) are never asked.
     */
    goodsCameBack?: boolean
  },
  // Two independent outcomes ride alongside `error`:
  //   `conflict`   (o3d-6oyu.18) — the refund transaction refused this credit note because the
  //                OTHER reversal path (WC refund webhook vs payment-poller chargeback) had
  //                already committed one for this order. A no-op the caller must not retry.
  //   `quarantine` (o3d-w00) — the refund is monetary-only and the order cannot be taxed
  //                uniformly, so it was parked for a human rather than posted on a guess.
): Promise<{
  success: boolean
  error?: string
  warning?: string
  /**
   * Stock this refund booked itself, and whether it was NOT booked (the goods are then not in stock), and
   * what became of the refunded units (see `RefundUnitSplit`). Absent on a replay.
   */
  /** The refund is recorded and waits for a journal to post: `warning` says so, and nothing failed. */
  accountingWaiting?: true
  returnStock?: { bookedUnits: number; notBooked: boolean; waiting?: true; alreadyInStock?: Array<{ sku: string; qty: number }> } & Partial<RefundUnitSplit>
  /** The NET the server recorded (sum of the refund's lines in the order currency, discount reversal included), for the dialog to compare with its preview. */
  recordedNetForeign?: number
  /** The refund's VAT-inclusive figure where it took the last of the order (`closingGross`), order currency. */
  closingGrossForeign?: number
  conflict?: RefundCreationConflict
  quarantine?: true
  moneyBackAboveTotal?: string
  cancelledOrder?: true
  /** The failure was an exception (a lock timeout, a dropped connection) that a later attempt may not meet. Absent on every deliberate refusal. */
  transient?: true
  /** Set when an exchange was recorded: what the replacement lines added to the order (VAT included, order currency). The caller compares it with the credit note to show the difference; IMS charges and refunds nothing. */
  exchange?: { lineCount: number; replacementGrossForeign: number }
}> {
  try {
    const isInternal = options?.internalBypassToken === INTERNAL_ACTION_BYPASS
    if (!isInternal) {
      await requirePermission('sales.refund')
    }
    // o3d-ngmt.16: a quote has nothing to refund (it takes no payment and is never invoiced).
    if ((await db.salesOrder.findUnique({ where: { id: orderId }, select: { isQuote: true } }))?.isQuote) return { success: false, error: QUOTE_ACTION_REFUSAL('it cannot be refunded') }
    // A PARTLY SHIPPED ORDER: the operator says whether the goods came back, so no unit is assumed to be back (or not).
    if (!isInternal && lines.some((line) => line.qty > 0)) {
      const refusal = returnQuestionRefusal({ partlyShipped: await isOrderPartlyShipped(db, orderId), goodsCameBack: options?.goodsCameBack, returnWarehouseId })
      if (refusal) return { success: false, error: refusal }
    }
    // AN EXCHANGE: prepared (priced, gated on the warehouse) before the refund transaction; the transaction re-checks every gate under the order lock.
    let exchangeHook: ReturnExchangeHook | undefined
    let appliedExchange: AppliedExchange | null = null
    if (options?.exchange) {
      if (isInternal) return { success: false, error: returnExchangeRefusals.internalCaller }
      // Adding lines and reserving their stock are what an exchange does besides the refund: it needs the permissions of both (the refund permission was asked above).
      const exchangeSession = await requirePermission('sales.create')
      await requirePermission('sales.process')
      if (!(await readReturnExchangeEnabled())) return { success: false, error: RETURN_EXCHANGE_OFF_REFUSAL }
      if (!lines.some((line) => line.qty > 0 && (line.lineKind ?? 'sale') === 'sale')) return { success: false, error: returnExchangeRefusals.notReturnSide }
      const preparedExchange = await prepareReturnExchange(orderId, options.exchange)
      if (!preparedExchange.ok) return { success: false, error: preparedExchange.error }
      // THE WAREHOUSE GATE (the one the amendment pass asks): the replacement lines reach a pushed order only while the warehouse order can still be amended. Read before the transaction (a remote read does not belong under the order lock).
      const wmsGate = await resolveOrderEditWmsGate(orderId, 'lines')
      if (!wmsGate.ok) return { success: false, error: wmsGate.error }
      exchangeHook = buildReturnExchangeHook({
        orderId,
        prepared: preparedExchange,
        acknowledgeShopDesync: options.exchange.acknowledgeShopDesync,
        wmsGateOrderId: wmsGate.externalOrderId,
        actingUserId: exchangeSession.user.id ?? null,
        onApplied: (applied) => { appliedExchange = applied },
      })
    }
    // o3d-n8p (Codex): chargeback and externalRefundId are provenance-bearing and have material effects —
    // chargeback suppresses restock + COGS reversal, and externalRefundId occupies the globally unique Woo
    // replay key. They must come only from the trusted internal entry points (Woo sync, chargeback poller),
    // which supply the unforgeable internal capability. Reject them from a public/manual caller so a
    // network client with sales.refund can't forge a chargeback or squat a replay key (and so the derived
    // `source` is trustworthy).
    if (!isInternal && (options?.chargeback || options?.externalRefundId != null || options?.paymentRemovalRecordId)) {
      return { success: false, error: 'chargeback, externalRefundId and paymentRemovalRecordId may only be set by internal sync callers' }
    }
    // o3d-w00 (Codex r3 #2): the per-target cap is a TIGHTENING, so a forged `true` cannot over-refund —
    // but a forged `false` from a public caller could turn it off for the hand-recording path, so it is
    // read only from an internal caller.
    // A PUBLIC caller is always capped per target (never above a line's stored net) and has its itemised lines re-cut from what each order line has left.
    const { enforcePerTargetBalances, deriveSaleLineNetsFromStoredBalance } = refundSafeguards({ isInternal, requestedPerTargetCap: options?.enforcePerTargetBalances })

    // o3d-ngmt.21: no refund or credit note against an invoice whose delete is pending. An early answer only: the binding check is the one
    // createSalesOrderRefund makes under the order lock (a delete requested between this read and that lock is refused there).
    const deletePendingForRefund = await pendingDeletionError(orderId)
    if (deletePendingForRefund) return { success: false, error: deletePendingForRefund }
    // THE CONDITION CHECK (switch return_condition_check_enabled): an operator restock states the returned items' condition, and the warehouse must agree with it.
    // The stock, its cost layer and the journal are exactly those of today; only the warehouse differs. Off, nothing is read beyond the switch.
    // With returns in transit on (refund_returns_in_transit_enabled) the refund restocks NOTHING: its units come back when the parcel is restocked
    // from the returns inbox, and that restock is where the condition is asked. So no condition is asked or recorded here, and the expected
    // warehouse may not be a quarantine one (the parcel's restock decides where the units go).
    const conditionSwitchOn = !isInternal && await readReturnConditionCheckEnabled(db)
    const returnsInTransit = conditionSwitchOn && returnWarehouseId ? await readReturnsInTransitEnabled(db) : false
    const conditionCheck = conditionSwitchOn && !returnsInTransit
    const returnCondition = conditionCheck ? parseReturnCondition(options?.returnCondition) : null
    if (returnsInTransit && returnWarehouseId) {
      const expected = await db.warehouse.findUnique({ where: { id: returnWarehouseId }, select: { type: true } })
      if (isQuarantineWarehouseType(expected?.type)) return { success: false, error: QUARANTINE_IN_TRANSIT_EXPECTED_REFUSAL }
    }
    if (conditionCheck && returnWarehouseId && lines.some((line) => line.qty > 0)) {
      const returnWarehouse = await db.warehouse.findUnique({ where: { id: returnWarehouseId }, select: { code: true, type: true } })
      if (returnWarehouse) {
        const refusal = returnConditionRestockRefusal({ enabled: true, condition: returnCondition, warehouse: returnWarehouse })
        if (refusal) return { success: false, error: refusal }
      }
      // Quarantine is IMS-only: units that shipped from a warehouse-system (3PL) warehouse go back there, where the warehouse system counts
      // them and alignment would book them a second time. Refused before anything is written, as the returns inbox refuses it.
      if (returnCondition === 'UNSELLABLE') {
        const refundedLines = lines.filter((line) => line.qty > 0)
        const lineIds = refundedLines.every((line) => line.lineId) ? refundedLines.map((line) => line.lineId as string) : null
        const atThreePl = await refundReturnsToWmsWarehouse(db, { orderId, lineIds })
        if (atThreePl) return { success: false, error: wmsUnsellableRefundRefusal(await loadWmsWriteOffRoute(db, atThreePl.warehouseIds), atThreePl.returnsWarehouseCodes) }
      }
    }
    let returnReasonId: string | null = null
    if (options?.returnReasonId) {
      const reason = await db.returnReason.findFirst({ where: { id: options.returnReasonId, active: true }, select: { id: true } })
      if (reason) returnReasonId = reason.id
      else if (!isInternal) return { success: false, error: 'That return reason does not exist or is inactive.' }
    }

    const { creditNotePrefix, accountingSettings, creditNotePostingEnabled, euVatSchemeSnapshot } = await readRefundWriterInputs(options?.internalBypassToken)
    const refundResult = await createSalesOrderRefund(db, {
      orderId,
      // o3d-w00 (Codex r7 #1/#4): `chargedTaxForeign` is what the SOURCE OF THE REFUND states this line
      // bore, and the writer's posted-VAT fence checks the posting identity against it INSTEAD of
      // against the order's own snapshot — so a forged value from a public caller could wave a divergent
      // credit note straight through. Like chargeback/externalRefundId it is provenance-bearing, and
      // like them it is honoured only from the trusted internal entry points (the WooCommerce sync).
      // Stripped rather than rejected: a public caller has no way to send it deliberately, and the
      // refund itself is still perfectly recordable against the order's own figures.
      lines: isInternal
        ? lines
        : lines.map((line) => ({ ...line, chargedTaxForeign: undefined })),
      reason,
      returnReasonId,
      returnWarehouseId,
      externalRefundId: options?.externalRefundId,
      creditNotePrefix,
      accountingSettings,
      // scjz.70: revenue-only chargeback (credit note reverses recognised revenue,
      // COGS + restock suppressed). Used by the payment-poller on a payment reversal.
      chargeback: options?.chargeback,
      paymentRemovalRecordId: options?.paymentRemovalRecordId,
      acknowledgeRemovalCreditNote: options?.acknowledgeRemovalCreditNote === true,
      ...(isInternal && options?.shopRefundAmountForeign !== undefined ? { shopRefundAmountForeign: options.shopRefundAmountForeign } : {}),
      ...(isInternal && options?.typedGrossForeign !== undefined ? { typedGrossForeign: options.typedGrossForeign } : {}),
      ...(isInternal && options?.moneyAboveTotalSeenForeign !== undefined ? { moneyAboveTotalSeenForeign: options.moneyAboveTotalSeenForeign } : {}),
      // o3d-j625: derived from the chart read above, NOT resolved a second time. Staging stamps this
      // value onto the allocation pin (`allocationProvedOnConnector`) and stamps the chart's own
      // connector onto every staged request; two independent reads could make those two disagree for
      // one refund, and the hand-off would then refuse a journal whose pin and account codes are in
      // fact both Xero's. One read, one answer.
      activeAccountingConnector: accountingSettings?.connector ?? undefined,
      creditNotePostingEnabled,
      ...(isInternal && options?.waitForPayment === true ? { waitForPayment: true } : {}),
      ...(isInternal && options?.returnCaseRequest ? { returnCaseRequest: options.returnCaseRequest } : {}),
      enforcePerTargetBalances,
      deriveSaleLineNetsFromStoredBalance,
      recordOnCancelledOrder: isInternal ? options?.recordOnCancelledOrder : undefined,
      maxRefundedQtyByLines: isInternal ? options?.maxRefundedQtyByLines : undefined,
      wcAmendment: isInternal ? options?.wcAmendment === true : undefined,
      ...(isInternal && typeof options?.refundedViaGateway === 'boolean' ? { refundedViaGateway: options.refundedViaGateway } : {}),
      ...(isInternal && options?.shopRefundedAt ? { shopRefundedAt: options.shopRefundedAt } : {}),
      ...(isInternal && options?.refundParity ? { refundParity: options.refundParity } : {}),
      // o3d-w00 (Codex r4 #2): like enforcePerTargetBalances this is a tightening, but a forged EMPTY
      // list from a public caller would switch the fence off for the hand-recording path, so it is read
      // only from an internal caller.
      expectedTaxIdentities: isInternal ? options?.expectedTaxIdentities : undefined,
      ...(euVatSchemeSnapshot
        ? { euVatSchemeSnapshot: true, ...(isInternal && options?.statedGrossForeign != null ? { statedGrossForeign: options.statedGrossForeign } : {}), ...(isInternal && options?.eas182StatedTaxForeign != null ? { eas182StatedTaxForeign: options.eas182StatedTaxForeign } : {}) }
        : {}),
      ...(exchangeHook ? { exchange: exchangeHook } : {}),
    })
    if (!refundResult.success) return refundResult

    return await runRefundFollowUps(INTERNAL_ACTION_BYPASS, {
      orderId, reason, returnWarehouseId, externalRefundId: options?.externalRefundId, refundResult,
      accountingSettings, creditNotePostingEnabled, conditionCheck, returnCondition, appliedExchange: appliedExchange as AppliedExchange | null,
    })
  } catch (e) {
    if (e instanceof CustomerAnonymisedError) return { success: false, error: e.message }
    if (e instanceof SalesInvoiceOriginalDateUnknownError) return { success: false, error: `The exchange was refused, so nothing was recorded: ${e.message}` }
    if (e instanceof PendingDocumentDeletionError) return { success: false, error: e.message }
    if (e instanceof SalesInvoiceDiscountSplitTaxCodeError) return { success: false, error: `The exchange was refused, so nothing was recorded: ${e.message}` }
    if (e instanceof SalesInvoicePostedCodesAmbiguousError) return { success: false, error: `The exchange was refused, so nothing was recorded: ${e.message}` }
    if (e instanceof SalesInvoiceUncertainGiftCardError || e instanceof SalesInvoiceGiftCardError) return { success: false, error: `The exchange was refused, so nothing was recorded: ${e.message}` }
    if (e instanceof SalesInvoiceEuTreatmentError) return { success: false, error: `The exchange was refused, so nothing was recorded: ${e.message}` }
    if (e instanceof SalesInvoiceDoesNotReconcileError || e instanceof SalesInvoiceNotQueuedError) return { success: false, error: `The exchange would leave the order's invoice out of step with its total, so nothing was recorded: ${e.message}` }
    if (options?.externalRefundId && isExternalRefundIdUniqueConflict(e)) {
      // o3d-7yf: externalRefundId is globally unique, so this conflict may be a CROSS-ORDER race — the
      // winning refund could belong to a different order. Only report idempotent success when the existing
      // refund is on THIS order; otherwise the loser would be marked synced while its refund lives elsewhere.
      // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
      const winner = await db.salesOrderRefund.findFirst({ where: { externalRefundId: options.externalRefundId }, select: { orderId: true } })
      if (winner && winner.orderId !== orderId) {
        return { success: false, error: `A refund with external id ${options.externalRefundId} already exists on a different order; refusing to dedupe it here.` }
      }
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'refund_create_deduped',
        tag: 'sales',
        level: 'INFO',
        description: `Refund creation deduped on external refund id ${options.externalRefundId}`,
        metadata: { externalRefundId: options.externalRefundId },
        resolveUser: false,
      })
      return { success: true }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'refunded',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to create refund: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e), transient: true }
  }
}

/**
 * EVERYTHING AFTER A REFUND HAS COMMITTED: the activity entries, the reservation release, the accounting hand-off and the discharge of the
 * refund's obligation, the exchange and returned-stock follow-ups. `createRefund` ends here; so does a caller that ran the refund writer in a
 * transaction of its own (lib/domain/returns/case-refund-steps.ts). Internal only.
 */
export async function runRefundFollowUps(
  internalBypassToken: symbol,
  input: {
    orderId: string
    reason: string
    returnWarehouseId?: string
    externalRefundId?: number
    refundResult: Extract<CreateSalesOrderRefundResult, { success: true }>
    accountingSettings: Awaited<ReturnType<typeof getAccountingSettings>> | null
    creditNotePostingEnabled: boolean
    conditionCheck?: boolean
    returnCondition?: ReturnCondition | null
    appliedExchange?: AppliedExchange | null
  },
): Promise<Awaited<ReturnType<typeof createRefund>>> {
    // Exported from a server-action file, and for this server's refund writers only: nobody else runs it, whatever they may do.
    if (internalBypassToken !== INTERNAL_ACTION_BYPASS) {
      await requirePermission('sales.refund')
      return { success: false, error: 'Not allowed' }
    }
    const { orderId, reason, returnWarehouseId, externalRefundId, refundResult, accountingSettings, creditNotePostingEnabled, conditionCheck = false, returnCondition = null, appliedExchange = null } = input

    revalidatePath('/sales')
    revalidatePath(`/sales/${orderId}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'refunded',
      tag: 'sales',
      level: 'INFO',
      description: `Created refund for order ${refundResult.refundOrderRef} — £${refundResult.totalBase.toFixed(2)}`,
      metadata: {
        orderNumber: refundResult.refundOrderRef,
        totalBase: refundResult.totalBase,
        creditNoteNumber: refundResult.creditNoteNumber,
        reason,
        ...(refundResult.closing ? { closingGrossForeign: refundResult.closing.grossForeign, roundingAdjustmentForeign: refundResult.closing.adjustmentForeign } : {}),
        ...(conditionCheck && returnWarehouseId ? { returnCondition, returnWarehouseId } : {}),
      },
    })
    if (refundResult.accountingWarning) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'refund_accounting_warning',
        tag: 'accounting',
        level: 'WARNING',
        description: refundResult.accountingWarning,
        metadata: {
          orderNumber: refundResult.refundOrderRef,
          refundId: refundResult.createdRefund.id,
          creditNoteNumber: refundResult.creditNoteNumber,
        },
      })
    }

    // o3d-67y: release the refunded units' stock reservation immediately, for
    // timeliness. Run this BEFORE the fallible accounting queueing below so a throw
    // there cannot bypass it (Codex review). DURABILITY does not depend on this call
    // or on its activity-log warning (logActivity swallows write failures): a backstop
    // row was enqueued INSIDE the refund transaction
    // (scheduleRefundReservationReleaseOutbox), and the refund-reservation-release cron
    // re-runs allocation idempotently if this immediate attempt was bypassed or lost.
    // The allocator nets refunded qty (kit/BOM aware) and re-reserves only remaining
    // demand; refuseIfShipmentsExist stops the rebuild once any shipment exists (the
    // shipment build caps shippable qty net of refunds) and trimUnshippedWhenShipmentsExist gives the refunded units' unshipped reservation back instead. Limited to PROCESSING/ALLOCATED
    // so a refund can't promote a DRAFT/PENDING_PAYMENT order to ALLOCATED.
    await releaseRefundReservations(orderId, refundResult.createdRefund?.id, refundResult.releaseEligible === true)

    // The customer's refund e-mail (storefront orders, default off): only a refund that is already PAID (a shop refund, store credit) passes; one that
    // waits, or that the shop still has to pay, is e-mailed by the step that records the payment. Never throws.
    const { queueStorefrontRefundEmailIfEligible } = await import('@/lib/storefront-customer-email')
    await queueStorefrontRefundEmailIfEligible(refundResult.createdRefund.id)

    // THE EXCHANGE'S FOLLOW-UPS (after the commit): reserve stock for the replacement lines (the allocator also gives back the returned units' reservation in the same pass) and push the storefront stock of every product it touched.
    // A reservation that does not complete leaves the replacement on backorder, which is reported (never silent) and picked up by the reallocation sweep; the exchange itself is committed.
    const exchangeDone = appliedExchange
    const exchangeWarnings: string[] = []
    if (exchangeDone) {
      let syncProductIds: string[] = [...exchangeDone.productIds]
      if (exchangeDone.reserve) {
        try {
          const { autoAllocateOrder } = await import('./allocation')
          const allocation = await autoAllocateOrder(orderId, { refuseIfCommittedShipmentsExist: true })
          if (allocation.waitingForRefund) exchangeWarnings.push('the replacement items are not reserved yet: this waits for the refund\'s accounting, which IMS retries by itself every 15 minutes while accounting sync is on')
          else if (!allocation.success) exchangeWarnings.push(`stock was NOT reserved for the replacement items (${allocation.error ?? 'no stock was available'}); they wait for stock`)
          else if ((allocation.unallocatedQty ?? 0) > 0) exchangeWarnings.push(`${allocation.unallocatedQty} replacement unit(s) could not be reserved and are on backorder`)
          syncProductIds = [...new Set([...syncProductIds, ...(allocation.syncProductIds ?? [])])]
        } catch (allocationError) {
          exchangeWarnings.push(`stock was NOT reserved for the replacement items (${String(allocationError)})`)
        }
      }
      try {
        await enqueueStockSync(syncProductIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
        exchangeWarnings.push('the storefront stock update for the exchange could not be queued; stock levels in the shop may lag until the next stock sync')
      }
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'return_exchange',
        tag: 'sales',
        level: 'INFO',
        description: `Exchange recorded with the return on order ${refundResult.refundOrderRef}: ${exchangeDone.lineCount} replacement line(s)`,
        metadata: { orderNumber: refundResult.refundOrderRef, refundId: refundResult.createdRefund.id, creditNoteNumber: refundResult.creditNoteNumber, replacementLines: exchangeDone.lineCount, shopLinked: exchangeDone.shopLinked },
      })
    }

    // o3d-67y (Codex r8): an unmatched external refund quantity (positive-qty sale line with no persisted
    // sales-order-line link) cannot be released — allocation ignores it — but the order still holds a
    // reservation a later shipment could dispatch. Surface it so an operator reconciles it manually.
    if (refundResult.releaseUnmatchedAnomaly) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'refund_reservation_release_unmatched',
        tag: 'sales',
        level: 'WARNING',
        description: `Refund on order ${refundResult.refundOrderRef} includes a quantity line that is not linked to any order line, so its stock reservation could not be released automatically. Reconcile the reservation manually — a later shipment could otherwise include the refunded quantity.`,
        metadata: {
          orderNumber: refundResult.refundOrderRef,
          refundId: refundResult.createdRefund.id,
          reason: 'unmatched_refund_line',
        },
      })
    }

    let accountingWarning = refundResult.accountingWarning
    let handOffSettlement: RefundAccountingSettlement | null = null
    try {
      handOffSettlement = await queueRefundAccountingActions({
        orderId,
        refundId: refundResult.createdRefund.id,
        creditNoteNumber: refundResult.creditNoteNumber,
        refundFxRate: refundResult.refundFxRate,
        externalOrderNumber: refundResult.so.externalOrderNumber,
        lines: refundResult.createdRefundLines,
        accountingSyncs: refundResult.accountingSyncs,
        accountingSettings: accountingSettings ?? undefined,
        creditNoteFenceSkipped: !creditNotePostingEnabled,
      })
    } catch (queueError) {
      const queueWarning = formatRefundAccountingQueueError(queueError)
      accountingWarning = accountingWarning ? `${accountingWarning}; ${queueWarning}` : queueWarning
      await markRefundAccountingRetryRequired(refundResult.createdRefund.id, accountingWarning)
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'refund_accounting_warning',
        tag: 'accounting',
        level: 'WARNING',
        description: queueWarning,
        metadata: {
          orderNumber: refundResult.refundOrderRef,
          refundId: refundResult.createdRefund.id,
          creditNoteNumber: refundResult.creditNoteNumber,
        },
      })
    }

    // o3d-2sm1 r6: AND HERE, NOT ONE STATEMENT EARLIER. The obligation set at refund INSERT has been
    // carried, unbroken, through staging and through the queueing above; this is the first point at
    // which every sync it covers is committed — and r7 made that true rather than assumed, because a
    // clean return from `queueRefundAccountingActions` used to be compatible with nothing having
    // been written at all (see openRefundAccountingObligationLedger).
    //
    // The residual is the gap between the last queue commit and this UPDATE — a crash there leaves
    // the flag set on a refund that owes nothing, which is a stale flag rather than a lost reversal.
    // See the staging block in refund-service.ts for why that gap cannot be closed from either side.
    //
    // r7 CORRECTS WHAT r6 SAID ABOUT RECOVERING FROM IT. r6 claimed an operator retry on such a row
    // "re-queues nothing new (every key is taken)". That is only true while every prior row is still
    // PENDING/PROCESSING/SYNCED: the already-present check reads status, so a prior attempt that has
    // since reached FAILED is invisible to it and the retry enqueues a SECOND reversal. A status is
    // not a posting — a FAILED row can name a real document. That is a PRE-EXISTING defect of the
    // enqueue's dedupe (unchanged by this branch, which touches neither queue module nor the retry
    // path), which this window merely makes easier to reach; it is filed as o3d-d0pd and is not
    // fixed here.
    //
    // o3d-fj4m: NOT FOR A REPLAY. A replayed refund (WooCommerce redelivering the same refund id) stages
    // nothing and hands off only the credit note, which is idempotent: `accountingSyncs` is `[]`. The flag it
    // finds standing is the FIRST delivery's - set because that delivery's reversal was refused or never
    // reached the queue - and this call would erase it together with `accountingRetrySyncs`, the only record
    // of the reversal, while `allocatedReliefAmount` stood. The refund's own retry replays the recorded syncs
    // and is what clears it; a replay discharges nothing it did not hand off.
    // Nor where a retry staged this refund first: that retry hands off what it staged and discharges the flag itself.
    if (!accountingWarning && !refundResult.replayed && !refundResult.stagedElsewhere && handOffSettlement) {
      const discharge = await clearRefundAccountingRetryState(refundResult.createdRefund.id, handOffSettlement)
      if (!discharge.discharged) {
        // The flag stays set (nothing was discharged); say so on the row and in the result.
        accountingWarning = discharge.reason
        await markRefundAccountingRetryRequired(refundResult.createdRefund.id, discharge.reason)
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: orderId,
          action: 'refund_accounting_warning',
          tag: 'accounting',
          level: 'WARNING',
          description: discharge.reason,
          metadata: { orderNumber: refundResult.refundOrderRef, refundId: refundResult.createdRefund.id },
        })
      }
    }

    // Propagate the refund to a WMS the order was already pushed to. The push sweep drives
    // the automatic side: a full refund cancels the WMS order while it is still NEW; a
    // partial refund's reduced line quantities are reconciled while NEW. Past NEW the WMS
    // can no longer be cancelled/amended via API, so here we (a) record an operator task to raise
    // a query in the WMS (the warehouse does not read order comments, so IMS writes none), and (b) keep the IMS
    // activity-log breadcrumb for partial refunds. Only for newly-created refunds (not
    // idempotent replays), best-effort so a transient failure can't fail a committed refund.
    if (!refundResult.replayed) {
      try {
        const wmsLink = await db.wmsOrderPushLink.findUnique({
          where: { orderId },
          select: { state: true, connector: true, externalOrderId: true, externalOrderNumber: true },
        })
        if (wmsLink?.state === 'SYNCED') {
          const isFull = refundResult.newStatus === 'REFUNDED'
          // A partial refund only affects WMS fulfilment when it reduces a sale line's
          // quantity; amount-only partials (shipping / discount / goodwill) leave demand
          // unchanged, so they need no WMS amendment, note, or operator query.
          const reducesFulfilment = refundResult.createdRefundLines.some(
            (line) => line.lineKind === 'sale' && line.qty > 0,
          )
          if (isFull || reducesFulfilment) {
            const orderRef = refundResult.so.orderNumber ?? orderId
            const creditNote = refundResult.creditNoteNumber

            if (!isFull) {
              await logActivity({
                entityType: 'SALES_ORDER',
                entityId: orderId,
                action: 'wms_amendment_query_required',
                tag: 'sync',
                level: 'WARNING',
                description: `Partial refund on order ${orderRef} already sent to ${wmsLink.connector} — line quantities are auto-amended in the WMS while the order is still NEW; if it has progressed past NEW, raise a line-item cancellation query in the WMS for the refunded items.`,
                metadata: { connector: wmsLink.connector, creditNoteNumber: creditNote },
              })
            }

            // The operator task ("raise a query": IMS writes no comment to the warehouse) was recorded inside the refund's own transaction
            // (createSalesOrderRefund), so it can never be lost to a failure here.
          }
        }
      } catch (wmsNotifyError) {
        console.error(wmsNotifyError)
      }
    }

    if (returnWarehouseId && refundResult.returnedRows.length > 0) {
      for (const row of refundResult.returnedRows) {
        await logActivity({
          entityType: 'STOCK_ADJUSTMENT',
          entityId: row.productId,
          action: 'return_inbound',
          tag: 'stock',
          level: 'INFO',
          description: `Returned ${row.qty} units of SKU ${row.sku} to warehouse ${returnWarehouseId} for refund on order ${refundResult.refundOrderRef}`,
          metadata: { productId: row.productId, qty: row.qty, orderNumber: refundResult.refundOrderRef, warehouseId: returnWarehouseId },
        })
      }

      const uniqueReturnedIds = [...new Set(refundResult.returnedRows.map((row) => row.productId))]
      // Physical-return proof (lib/domain/inventory/physical-return-proof.ts): a refund's own booking is offered to backorders only when it is proven.
      await allocateBackordersForRefundReturn({
        orderId,
        orderRef: refundResult.refundOrderRef,
        warehouseId: returnWarehouseId,
        productIds: uniqueReturnedIds,
        quantities: refundResult.returnedRows.reduce((acc, row) => acc.set(row.productId, (acc.get(row.productId) ?? 0) + Number(row.qty)), new Map<string, number>()),
        refundId: refundResult.createdRefund.id,
        referenceLabel: `customer return on order ${refundResult.refundOrderRef}`,
        automaticBooking: externalRefundId != null,
      })
      try {
        await enqueueStockSync(uniqueReturnedIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }

    const exchangeWarning = exchangeWarnings.length > 0 ? exchangeWarnings.join('; ') : undefined
    return {
      success: true,
      warning: [accountingWarning, exchangeWarning].filter(Boolean).join('; ') || undefined,
      // Only while waiting is ALL there is to say: a failed credit-note hand-off on top of it is still reported as one.
      ...(refundResult.accountingWaiting && accountingWarning === refundResult.accountingWarning ? { accountingWaiting: true as const } : {}),
      // What happened to the goods, for callers that report it. Absent for a replay (or where a retry booked them), which does not know.
      ...(refundResult.replayed || refundResult.stagedElsewhere ? {} : {
        returnStock: {
          bookedUnits: refundResult.returnedRows.reduce((sum, row) => sum + Number(row.qty), 0),
          notBooked: refundResult.returnStockNotBooked === true,
          ...(refundResult.accountingWaiting ? { waiting: true as const } : {}),
          ...refundResult.unitSplit,
          ...(refundResult.alreadyInStock ? { alreadyInStock: refundResult.alreadyInStock } : {}),
        },
      }),
      recordedNetForeign: Math.round(refundResult.createdRefundLines.reduce((sum, line) => sum + line.totalForeign, 0) * 10000) / 10000,
      ...(refundResult.closing ? { closingGrossForeign: refundResult.closing.grossForeign } : {}),
      ...(exchangeDone ? { exchange: { lineCount: exchangeDone.lineCount, replacementGrossForeign: exchangeDone.replacementGross } } : {}),
    }
}

/**
 * scjz.71: raise a revenue-only chargeback for an order whose payment was reversed
 * (detected by the payment-poller). Idempotent — at most one chargeback per order;
 * a second call (e.g. a later poll) is a no-op. Builds the full remaining-order
 * refund lines + shipping and runs the chargeback path (credit note reverses
 * recognised revenue against AR; COGS kept as a loss; no restock). Internal/cron
 * context, so it bypasses the interactive permission check.
 */
export async function raiseChargebackForReversedOrder(
  orderId: string,
  options?: { internalBypassToken?: symbol },
  // o3d-w00 (Codex r8 #3): `manualResolutionRequired` distinguishes an error the next poll can clear
  // (a Xero outage, an unjournaled shipment) from one it cannot — the posted-VAT fence refusing to
  // unwind the invoice at a rate the order never charged, which stands until an admin fixes the tax
  // configuration. The poller must not hold paidAt on the second kind.
): Promise<{ raised: boolean; reason?: string; error?: string; manualResolutionRequired?: boolean }> {
  // SECURITY: this is a privileged path — it calls createRefund with
  // INTERNAL_ACTION_BYPASS, skipping the sales.refund permission. As an export of a
  // 'use server' module it is reachable as a Server Function via direct POST, so it
  // must gate itself exactly like createRefund: the in-process payment-poller passes
  // the unforgeable symbol token; any network caller (which cannot transmit a JS
  // symbol over the RPC boundary) falls through to the sales.refund permission check.
  if (options?.internalBypassToken !== INTERNAL_ACTION_BYPASS) {
    await requirePermission('sales.refund')
  }
  // Idempotency: one chargeback per order. A prior chargeback means the refund row
  // already exists (avoids duplicate credit notes). BUT if that chargeback's
  // accounting (credit-note / reversal staging) hasn't completed yet
  // (accountingRetryRequired), the financial reversal is NOT done — surface an error
  // so the payment poller holds paidAt and re-surfaces the failure instead of
  // clearing payment state on an incomplete reversal. A retry re-queues the credit note
  // ("Retry Accounting"; the release job retries only refunds not yet staged); once it succeeds the flag clears and a later
  // poll returns the benign "already exists".
  const existingChargeback = await db.salesOrderRefund.findFirst({
    where: { orderId, chargeback: true, deletedAt: null }, // a soft-deleted chargeback is not the order's chargeback
    select: { id: true, accountingRetryRequired: true, accountingRetrySyncs: true, reversalStagingState: true, accountingWarning: true, accountingCreditNoteId: true, order: { select: { status: true, refundStatus: true } } },
  })
  if (existingChargeback) {
    // Saved on a cancelled order without its books: not a chargeback that exists, and no retry of the poll can finish it.
    if (await findUnfinishedCancelledRefund(db, existingChargeback.id, existingChargeback.order)) return reportChargebackOnCancelledOrder(orderId)
    // Waiting for a journal to post is not an unfinished hand-off where the credit note was handed off: the release job finishes the rest.
    const waitsForJournal = isWaitingRefund(existingChargeback) && existingChargeback.accountingWarning === WAITING_REFUND_JOURNAL_UNSETTLED
      && refundCreditNoteHandedOff({
        accountingCreditNoteId: existingChargeback.accountingCreditNoteId,
        creditNoteRows: await readRefundCreditNoteRows(existingChargeback.id),
        postingEnabled: await isCreditNotePostingEnabled(),
        markedHandled: await readRefundCreditNoteMarkedHandled(db, existingChargeback.id),
      })
    if (existingChargeback.accountingRetryRequired && !waitsForJournal) {
      return { raised: false, error: 'chargeback exists but its accounting reversal is still pending retry' }
    }
    return { raised: false, reason: 'chargeback already exists' }
  }

  const order = await db.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      shippingBase: true,
      totalBase: true,
      taxBase: true,
      discountAmount: true,
      discountTaxSplit: true,
      // o3d-y14 r3 finding 1: the credit note mirrors WHAT THE INVOICE POSTED, so the discount
      // resolution needs the order's currency, its restatement record and its invoice link.
      currency: true,
      discountRestatement: true,
      accountingInvoiceId: true,
      fxRateToBase: true,
      pricesIncludeVat: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      taxRatePercent: true,
      orderNumber: true,
      externalOrderNumber: true,
      lines: { select: { id: true, productId: true, description: true, qty: true, totalBase: true } },
      shipments: { select: { status: true, shipmentJournalDate: true } },
      revenueDeferredDate: true,
      inventoryAllocatedDate: true,
      refunds: { where: { deletedAt: null }, select: { id: true } }, // a soft-deleted refund is not a prior refund
    },
  })
  if (!order) return { raised: false, error: 'Order not found' }

  // Codex P2: a chargeback marks the order REFUNDED and keeps the dispatched-stock
  // COGS as a loss (no reversal). That is only correct once the dispatch has been
  // journaled by the Group B daily batch — Group B EXCLUDES REFUNDED orders, so
  // charging back a shipped-but-unjournaled order would mean its COGS never posts at
  // all (and the allocation could be unwound as if the stock were still on hand).
  // Defer until every shipped shipment is journaled: surface an error so the poller
  // holds paidAt and re-attempts after the next Group B run posts the COGS.
  if (order.shipments.some((s) => s.status === 'SHIPPED' && s.shipmentJournalDate == null)) {
    // No batch pass will ever journal it (`loadOrdersNeitherPassCosts`): waiting would hold paidAt and the poll cursor for good.
    if (order.accountingInvoiceId !== null && !groupBWillCostDispatched(order)) {
      return { raised: false, manualResolutionRequired: true, error: withLedgerCheck('shipped quantity is not costed by any daily batch pass (the order kept its inventory allocation stamp without its revenue deferral stamp), so no chargeback was raised: book its cost of goods sold by journal and raise the credit note by hand') }
    }
    return { raised: false, error: 'shipped quantity not yet journaled by the daily batch — deferring chargeback until COGS is posted' }
  }

  // A chargeback unwinds the WHOLE remaining order. Prior partial refunds make the
  // remaining balance ambiguous — amount-only/ad-hoc refunds aren't tied to a line, a
  // prior refund may have already reversed part of the discount/shipping, etc. — so the
  // auto-mirror can over- or under-credit. Safe-skip any previously-refunded order to
  // manual handling; the common chargeback case (payment reversal, no prior refund) is
  // fully covered.
  if (order.refunds.length > 0) {
    // A live REMOVAL credit note is a prior refund too. The payment poller withdraws it before it asks for the chargeback (so this is not reached for it); a caller that did not says so.
    const liveRemoval = await liveRemovalCreditNotes(db, orderId)
    if (liveRemoval.length > 0 && liveRemoval.length === order.refunds.length) {
      return { raised: false, error: 'the order carries a live removal credit note: withdraw it (delete its refund) first, then raise the chargeback for the whole order', manualResolutionRequired: true }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_requires_manual_handling',
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Payment reversed on order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} that already has prior refunds — auto-chargeback skipped (remaining balance is ambiguous); raise the credit note manually.`),
      resolveUser: false,
    })
    return { raised: false, reason: 'order has prior refunds — manual chargeback required' }
  }

  // scjz.71: chargeback lines are NET (ex-tax) — they match the credit note's net
  // unitAmounts, and the credit note carries the order's per-line taxType
  // (lineAmountsIncludeTax: false) so Xero grosses them back up to reverse the full
  // tax-inclusive AR. createSalesOrderRefund compares the net refund total against the
  // net order total for chargebacks so a full taxable unwind reads as REFUNDED.
  // Taxable + non-taxable are both handled; non-taxable simply has taxBase 0.
  // An order-level discount is mirrored as a separate negative discount line below
  // (exactly as the invoice posted it), not spread across the goods.

  // scjz.71: order-level discount handling mirrors the invoice. The invoice posts the
  // discount as a SEPARATE negative line to settings.discountAccount only when that
  // account is configured (otherwise it posted no discount line — full goods). And a
  // discount combined with prior partial refunds makes the remaining discount basis
  // ambiguous. Safe-skip both edge cases to manual; otherwise pass the discount through
  // as its own mirrored line (in BASE currency = discountAmount / fxRateToBase).
  //
  // TWO INDEPENDENT FIXES OF THIS PARAGRAPH LANDED IN THE SAME MERGE, AND BOTH SURVIVE. They ask
  // DIFFERENT questions about the same posted document and neither answers the other's:
  //
  //   • HOW MUCH did the document discount?  o3d-y14, `resolvePostedOrderDiscount` below. The
  //     backfill rewrites `discountAmount` on legacy orders whose invoices already posted, so the
  //     live column is not evidence of what the document charged.
  //   • WHERE did that discount line go?     o3d-356o, `decideChargebackDiscountLine` further down.
  //     The credit-note builder takes its account code from the LIVE setting, so a discount posted
  //     to an account that has since been changed or cleared cannot be reversed where the debit
  //     went, whatever the amount is.
  //
  // Reading the amount correctly does not make the account right, and vice versa; each module stays
  // the single definition of its own question rather than one growing a hand-spelt copy of the other.
  //
  // o3d-y14 r3 finding 1: THE FIGURE MIRRORED MUST BE THE ONE THE INVOICE POSTED, not the one the
  // order carries now — and where those two cannot be reconciled automatically, no credit note is
  // raised at all.
  //
  // The o3d-y14 backfill rewrites `discountAmount` on legacy WooCommerce orders whose invoices are
  // already in the ledger. On such an order the live column says what the order SHOULD have said,
  // while the document this credit note reverses charged the old, larger figure — so building the
  // reversal from the live column omits the invoice's discount leg and over-reverses AR and revenue
  // by the cleared amount. That is the defect. `resolvePostedOrderDiscount` recovers what the
  // document actually charged from the mirrored AccountingEvent — replaying the connector's own
  // line-omission rule over the payload the mirror recorded, because the mirror records what IMS
  // ENQUEUED and Xero omits the discount line when no discount account was configured (see that
  // module for that derivation, and for why the sync log, the ActivityLog marker and the batch
  // stamp are all unusable here).
  //
  // WHY A DISAGREEMENT IS A REFUSAL RATHER THAN "USE THE POSTED FIGURE". Because the backfill's own
  // output puts every one of these orders on an operator's must-fix list: the posted document
  // understates and needs a manual credit/adjustment in the accounting system. Whether that
  // adjustment has been made is invisible from IMS — it happens in Xero, and neither the
  // order nor the mirror records it. Before it, the ledger holds the posted figure and mirroring
  // that is right; after it, the ledger holds the corrected figure and mirroring the posted one
  // under-reverses by the same amount. Both candidate credit notes are wrong in one of the two
  // worlds, and nothing available here says which world this is. So the order joins the cases this
  // path already refuses for exactly this reason — prior refunds, no discount account — and a human
  // raises it with the invoice in front of them. The refusal names BOTH figures so they can.
  //
  // Orders whose posted document AGREES with the column (every order the backfill never touched,
  // including all native and pre-column ones, which short-circuit before the lookup) are unaffected.
  const postedDiscount = await resolvePostedOrderDiscount(db, {
    id: orderId,
    currency: order.currency,
    discountAmount: decimalToNumber(order.discountAmount),
    discountRestatement: order.discountRestatement,
    accountingInvoiceId: order.accountingInvoiceId,
  })
  const discountDecision = decideChargebackOrderDiscount({
    posted: postedDiscount,
    orderDiscountAmount: decimalToNumber(order.discountAmount),
  })
  if (discountDecision.action === 'MANUAL') {
    const orderRef = order.orderNumber ?? order.externalOrderNumber ?? orderId
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_requires_manual_handling',
      tag: 'accounting',
      level: 'WARNING',
      description:
        discountDecision.reason === 'RESTATED_AFTER_POSTING'
          ? withLedgerCheck(`Payment reversed on order ${orderRef}, whose order-level discount was restated after its invoice posted: the ledger document charged ${discountDecision.postedAmount} ${order.currency} and the order now carries ${discountDecision.orderAmount} ${order.currency} (${discountDecision.detail}). Auto-chargeback skipped — reversing the order's figure over-credits the difference, and reversing the posted figure under-credits it if the manual ledger adjustment for this order has already been made. Raise the credit note manually against the document as it stands.`)
          : withLedgerCheck(`Payment reversed on order ${orderRef}, but the order-level discount the invoice actually posted could not be established (${discountDecision.detail}) — auto-chargeback skipped; raise the credit note manually against the posted invoice.`),
      metadata: {
        reason: discountDecision.reason,
        detail: discountDecision.detail,
        currentOrderDiscount: discountDecision.orderAmount,
        postedOrderDiscount: discountDecision.postedAmount,
        documentType: discountDecision.documentType,
        externalId: discountDecision.externalId,
      },
      resolveUser: false,
    })
    return {
      raised: false,
      reason:
        discountDecision.reason === 'RESTATED_AFTER_POSTING'
          ? 'the order-level discount was restated after the invoice posted — manual chargeback required'
          : 'the posted order-level discount could not be established — manual chargeback required',
    }
  }
  // An order whose discount tax was apportioned across its line rates posted the discount per rate; the chargeback mirror below is ONE discount line at the header code, which would credit the
  // wrong VAT per rate. Fail closed to the manual path (the refund dialog reverses the discount per rate) until the chargeback mirrors the split.
  if (discountDecision.amount > 0 && parseDiscountTaxSplit(order.discountTaxSplit)) {
    const orderRef = order.orderNumber ?? order.externalOrderNumber ?? orderId
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_requires_manual_handling',
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Payment reversed on order ${orderRef}, whose order-level discount was taxed at its lines' rates (apportioned across the tax rates): the invoice posted the discount per rate, so the automatic chargeback (one discount line at the order's default rate) would credit the wrong VAT per rate. Auto-chargeback skipped; raise the refund from the order, which reverses the discount per rate, or the credit note manually.`),
      metadata: { reason: 'DISCOUNT_TAX_APPORTIONED' },
      resolveUser: false,
    })
    return { raised: false, reason: 'the order-level discount was taxed per line rate — manual chargeback required' }
  }
  // Past this point the posted document and the order agree (or nothing has posted), so the two
  // readings are interchangeable and the figure below is both.
  const mirroredDiscount = discountDecision.amount

  let discountInput: { totalBase: number } | undefined
  if (mirroredDiscount > 0) {
    // o3d-356o's question, asked only once the amount above is settled. `orderDiscountAmount` is
    // the POSTED figure, not the order's column: this decision is about the document being
    // reversed, and passing the live column here would reintroduce exactly the substitution the
    // block above exists to prevent.
    const cbSettings = await getAccountingSettings().catch(() => null)
    const postedDiscountLine = await readPostedSalesInvoiceDiscountForOrder(db.accountingEvent, orderId)
    const accountDecision = decideChargebackDiscountLine({
      orderDiscountAmount: mirroredDiscount,
      configuredDiscountAccount: cbSettings?.discountAccount,
      posted: postedDiscountLine,
    })
    if (accountDecision.action !== 'mirror-discount') {
      // BOTH non-mirror verdicts are refusals HERE, and `no-discount-line` is a refusal rather than
      // "credit the full goods" precisely because the amount question is already answered. Its two
      // ordinary causes cannot reach this point: an order with no discount fails the guard above,
      // and a Xero invoice that omitted the line resolves to 0 above and fails it too. What is left
      // is a genuine DISAGREEMENT between the two reads about one document — a document whose
      // discount line was posted on amount alone while this reader requires an account code, so the
      // document carries a discount whose account nobody here can name. That is
      // the one case where crediting the full goods value would be a guess, so it goes to a human.
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'chargeback_requires_manual_handling',
        tag: 'accounting',
        level: 'WARNING',
        description: withLedgerCheck(`Payment reversed on order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} carrying an order-level discount, but ${accountDecision.reason} — auto-chargeback skipped; raise the credit note manually.`),
        resolveUser: false,
      })
      return { raised: false, reason: `order-level discount: ${accountDecision.reason} — manual chargeback required` }
    }
    // Convert to the NET (ex-VAT) basis the credit note posts on (lineAmountsIncludeTax
    // is false). discountAmount is stored in the order's inclusive/exclusive convention,
    // so strip VAT when the order is tax-inclusive, then to base currency.
    // o3d-q0x56.8: the discount line is converted at the order's BOOKED rate; a foreign order without one is not
    // charged back automatically (nothing has been written yet), and an operator is told why. Never 1.
    let fxRate: number
    try {
      fxRate = (await resolveStoredFxRateToBase({
        currency: order.currency,
        baseCurrency: getBaseCurrencyCode,
        storedRate: order.fxRateToBase,
        document: `Order ${order.orderNumber ?? order.externalOrderNumber ?? orderId}`,
      })).toNumber()
    } catch (error) {
      if (!isMissingStoredFxRateError(error)) throw error
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'chargeback_requires_manual_handling',
        tag: 'accounting',
        level: 'WARNING',
        description: withLedgerCheck(`Payment reversed on order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} carrying an order-level discount, but ${error.message} Auto-chargeback skipped; correct the order's rate, or raise the credit note manually.`),
        metadata: { reason: 'MISSING_STORED_FX_RATE', currency: error.currency, baseCurrency: error.baseCurrency },
        resolveUser: false,
      })
      return { raised: false, reason: 'the order has no usable stored FX rate for its discount line — manual chargeback required' }
    }
    const vatPct = decimalToNumber(order.taxRatePercent)
    // The posted figure uses the SAME convention as the column it replaces — the invoice payload is
    // built from `SalesOrder.discountAmount` verbatim (queueSalesInvoiceForOrder), in the order's
    // currency and its inclusive/exclusive convention — so only the number changes here, never the
    // arithmetic applied to it.
    const discountForeignNet = storedAmountsIncludeVat(order) && vatPct > 0
      ? mirroredDiscount / (1 + vatPct)
      : mirroredDiscount
    discountInput = { totalBase: discountForeignNet / fxRate }
  } else if (postedDiscount.source === 'POSTED_DOCUMENT') {
    // o3d-356o's `no-discount-line` outcome, reached now by the recovered AMOUNT rather than by the
    // live setting: the document charged the full goods value, so the credit note must reverse the
    // full goods value. Mirroring a discount line here would under-credit by it.
    //
    // The condition is read off the DOCUMENT, never off `order.discountAmount`. It is the same rule
    // the block above enforces and the r3 structural test pins: once the posted figure is resolved,
    // the live column is not evidence of anything here — an order the backfill corrected carries a
    // discount the invoice never charged, so branching on the column would log this the wrong way
    // round on exactly the orders o3d-y14 exists for.
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_discount_line_omitted',
      tag: 'accounting',
      level: 'INFO',
      description: `Chargeback for order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} omits the order-level discount line: the posted ${postedDiscount.documentType} carried no order-level discount (${postedDiscount.detail}).`,
      resolveUser: false,
    })
  }

  const lines = buildChargebackRefundLines({
    lines: order.lines.map((line) => ({
      lineId: line.id,
      productId: line.productId,
      description: line.description,
      qty: decimalToNumber(line.qty),
      totalBase: decimalToNumber(line.totalBase),
    })),
    shipping: { totalBase: decimalToNumber(order.shippingBase) },
    discount: discountInput,
  })
  if (lines.length === 0) return { raised: false, reason: 'nothing left to charge back' }

  const result = await createRefund(orderId, lines, 'Payment reversed (chargeback)', undefined, {
    internalBypassToken: INTERNAL_ACTION_BYPASS,
    chargeback: true,
  })
  // o3d-6oyu.18: the refund transaction refused the chargeback because a refund for this
  // order committed between the prior-refund pre-check above and the refund transaction —
  // a WooCommerce refund webhook landing in the same poll cycle, whose row was still
  // UNCOMMITTED (and so invisible) when this function read. The WC path WON the race and
  // owns the revenue reversal; raising a second credit note is exactly what must not
  // happen. Record the same manual-handling warning the pre-check raises and return a
  // clean no-op — NOT an error, which would make the poller hold paidAt and re-attempt a
  // chargeback that can now never succeed.
  if (result.conflict === 'prior-refund') {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_requires_manual_handling',
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Payment reversed on order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} but a refund was recorded concurrently — auto-chargeback skipped (remaining balance is ambiguous); raise the credit note manually. ${result.error ?? ''}`).trim(),
      resolveUser: false,
    })
    return { raised: false, reason: 'order has prior refunds — manual chargeback required' }
  }
  // A surfaced accounting warning means the refund row was created but its
  // credit-note / reversal staging did not fully complete. Treat it as an error so
  // the payment poller logs the failure and leaves paidAt set, rather than silently
  // advancing as if the chargeback fully posted — the existing-chargeback pre-check
  // would otherwise block any further automatic attempt. The refund's
  // accountingRetryRequired flag stays set: "Retry Accounting" re-queues the failed credit note,
  // and the release job retries by itself a refund whose staging never finished.
  // A chargeback that only waits for a journal to post IS raised (its credit note is queued; the release job books the rest): no error, so
  // the poller neither alarms nor holds paidAt.
  if (result.warning && !result.accountingWaiting) return { raised: false, error: result.warning }
  // o3d-w00 (Codex r8 #3): the posted-VAT fence refused the reversal — deliberate, non-transient, and
  // already recorded on the order by the activity log below. Say so, so the poller reconciles payment
  // truth and alerts finance on the first failure instead of holding paidAt against a poll that can
  // never succeed on its own.
  if (result.cancelledOrder) return reportChargebackOnCancelledOrder(orderId)
  if (result.quarantine) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'chargeback_requires_manual_handling',
      tag: 'accounting',
      level: 'WARNING',
      description:
        withLedgerCheck(`Payment reversed on order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} but the ` +
        `revenue unwind was refused: ${result.error ?? ''} Raise the credit note manually, or restore the ` +
        'tax mapping and re-run the payment poller.'),
      resolveUser: false,
    })
    return { raised: false, error: result.error, manualResolutionRequired: true }
  }
  return { raised: result.success, error: result.error }
}

/** A payment taken back on a cancelled order: finance is told once, and the poller is told that asking again cannot help. */
async function reportChargebackOnCancelledOrder(orderId: string): Promise<{ raised: false; error: string; manualResolutionRequired: true }> {
  const told = await db.activityLog.findFirst({
    where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'chargeback_requires_manual_handling', description: CANCELLED_ORDER_CHARGEBACK_MESSAGE },
    select: { id: true },
  })
  if (!told) {
    await logActivity({ entityType: 'SALES_ORDER', entityId: orderId, action: 'chargeback_requires_manual_handling', tag: 'accounting', level: 'WARNING', description: CANCELLED_ORDER_CHARGEBACK_MESSAGE, resolveUser: false })
  }
  return { raised: false, error: CANCELLED_ORDER_CHARGEBACK_MESSAGE, manualResolutionRequired: true }
}

/**
 * o3d-hqvrp.395 (owner decision 2026-11-18): book a PARTIAL PAYMENT REMOVAL as a credit note for the removed amount, VAT apportioned pro rata and the deferred
 * revenue unwound the same way (lib/domain/accounting/partial-payment-removal-credit-note.ts). It goes through the ordinary refund path, so the credit note is
 * staged behind the outbound write hold like any other. BEHIND the setting `xero_partial_payment_removal_credit_note_enabled`, OFF by default: with it off this does
 * nothing and a removal stays an operator decision, exactly as before.
 *
 * ONE CREDIT NOTE PER REMOVAL RECORD, DECIDED UNDER THE ORDER LOCK. The record is claimed and linked to its credit note INSIDE the refund transaction
 * (`paymentRemovalRecordId`, lib/domain/sales/refund-service.ts), and `refund_id` is unique, so the poller and this action can never both create one. The same transaction
 * refuses the credit note when the order carries any refund that is not itself a removal credit note, and refuses every later ordinary/WooCommerce refund once the order
 * carries one (a conflict, like the chargeback's), so the same money is never credited twice in either order of events.
 *
 * ONLY REMOVALS DETECTED AFTER THE SETTING WAS TURNED ON are credited (`xero_partial_payment_removal_credit_note_enabled_at`, stamped by the poller); older ones stay
 * with the owner and are listed in the poller's operator report. A refusal that will never clear is a TERMINAL state (MANUAL_CREDIT_NOTE) with an operator warning,
 * never a retry; only an exception is reported as transient.
 *
 * Internal only, like the chargeback: the payment poller passes the unforgeable token, any other caller needs sales.refund.
 */
export async function raisePartialPaymentRemovalCreditNote(
  orderId: string,
  recordId: string,
  options?: { internalBypassToken?: symbol },
): Promise<{ raised: boolean; reason?: string; error?: string; /** The refusal was an exception a later attempt may not meet; absent when the outcome is final (raised, already raised, or handed to a person). */ transient?: true }> {
  if (options?.internalBypassToken !== INTERNAL_ACTION_BYPASS) {
    await requirePermission('sales.refund')
  }
  if ((await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY)) !== 'true') return { raised: false, reason: 'the partial payment removal credit note setting is off' }

  const record = await db.paymentRemovalReconciliation.findUnique({
    where: { id: recordId },
    select: { id: true, orderId: true, kind: true, amountForeign: true, refundId: true, createdAt: true, ledgerAction: true },
  })
  if (!record || record.orderId !== orderId || record.kind !== 'REMOVED') return { raised: false, reason: 'no such removal record for this order' }
  if (record.refundId) return { raised: false, reason: 'a credit note was already raised for this removal' }
  if (record.ledgerAction !== 'OPERATOR_DECISION') return { raised: false, reason: `this removal is already ${record.ledgerAction}; it is not credited automatically` }
  // A FULL REVERSAL OF THE ORDER IS PENDING (a removal of it waits in WITHDRAWN_FOR_CHARGEBACK): the chargeback credits the whole order once, so NO removal of this order is credited meanwhile. Nothing is changed on
  // the record: if the payment turns out not to be reversed after all, the reopen puts the records back and the retry sweep raises them then.
  if (await orderHasRemovalPendingChargeback(db, orderId)) return { raised: false, reason: 'the order\'s full reversal is pending (its chargeback credits the whole order), so no removal credit note is raised for it meanwhile' }
  // Backlog: only a removal detected after the setting was turned on is credited automatically.
  const enabledAt = parseEnabledAt(await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY))
  if (!enabledAt) return { raised: false, reason: 'the time the setting was turned on is not recorded yet; the payment poller records it' }
  if (record.createdAt < enabledAt) return { raised: false, reason: 'this removal was detected before the setting was turned on and stays an operator decision' }

  const order = await db.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      orderNumber: true, externalOrderNumber: true, totalForeign: true, totalBase: true, taxBase: true, shippingBase: true, discountRestatement: true,
      discountAmount: true, discountTaxSplit: true, accountingInvoiceId: true, currency: true, fxRateToBase: true, taxRatePercent: true, pricesIncludeVat: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      taxRateName: true,
      lines: { select: { id: true, productId: true, description: true, totalBase: true, totalForeign: true, taxForeign: true, taxRateId: true, taxRate: { select: { rate: true, accountingTaxType: true, reverseCharge: true } } } },
    },
  })
  if (!order) return { raised: false, error: 'Order not found' }
  const orderRef = order.orderNumber ?? order.externalOrderNumber ?? orderId
  // A refusal that needs a person is TERMINAL: the record leaves the retry set, so the poller never raises the same warning every poll.
  const manual = async (why: string) => {
    await db.paymentRemovalReconciliation.updateMany({ where: { id: record.id, refundId: null }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_MANUAL } })
    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_credit_note_requires_manual_handling', tag: 'accounting', level: 'WARNING',
      description: withLedgerCheck(`Part of the payment on order ${orderRef} is no longer in the ledger, but ${why}, so no credit note was raised automatically; raise it manually if it is still owed.`),
      metadata: { recordId: record.id, ledgerAction: REMOVAL_LEDGER_ACTION_MANUAL },
      resolveUser: false,
    })
    return { raised: false, reason: `${why} — manual credit note required` }
  }
  // The missing money may be credited ONCE: what the order still records as not received, less every live removal credit note, must hold this removal. One that does not (its money
  // came back, or a live credit note already covers it) is superseded, terminal and warned once.
  const superseded = async () => {
    const marked = await db.paymentRemovalReconciliation.updateMany({ where: { id: record.id, refundId: null, ledgerAction: 'OPERATOR_DECISION' }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED } })
    if (marked.count > 0) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_credit_note_superseded', tag: 'accounting', level: 'WARNING',
        description: withLedgerCheck(`The payment removed from order ${orderRef} is no longer missing in full (the order's recorded shortfall, less the removal credit notes already raised, no longer holds ${record.amountForeign.toString()}), so IMS did not raise a credit note for it; credit what is still missing by hand if it is owed.`),
        metadata: { recordId: record.id, ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED }, resolveUser: false,
      })
    }
    return { raised: false, reason: 'the removed amount is no longer missing, or is already covered by a removal credit note' }
  }
  if ((await shortfallFreeForNewRemovalCredit(db, orderId)).lt(record.amountForeign)) return superseded()
  if (order.discountRestatement != null) return manual('the order\'s discount was restated after it was invoiced, so the credit cannot be mirrored against the posted invoice')

  if (compareDecimal(order.discountAmount, 0) > 0) {
    // Same guards as the chargeback: a discount taxed per line rate was posted per rate (one header-coded discount line would credit the wrong VAT), and the posted invoice's own
    // discount must be the order's stored one (a restated or omitted discount would over- or under-credit).
    if (parseDiscountTaxSplit(order.discountTaxSplit)) return manual('the order\'s discount was taxed at its lines\' rates (apportioned across the tax rates), so one discount line would credit the wrong VAT per rate')
    const posted = await resolvePostedOrderDiscount(db, { id: orderId, currency: order.currency, discountAmount: decimalToNumber(order.discountAmount), discountRestatement: order.discountRestatement, accountingInvoiceId: order.accountingInvoiceId })
    const decision = decideChargebackOrderDiscount({ posted, orderDiscountAmount: decimalToNumber(order.discountAmount) })
    if (decision.action === 'MANUAL') return manual(`the order-level discount the invoice actually posted could not be matched to the order's (${decision.detail})`)
    if (decision.amount !== decimalToNumber(order.discountAmount)) return manual('the posted invoice\'s discount differs from the order\'s stored discount')
  }
  // The invoice's discount line is built from the order's stored discount (queueSalesInvoiceForOrder), net of VAT when the stored amounts include it, at the order's booked rate.
  // The credit mirrors THAT figure, never one inferred from the other totals; a foreign order without a booked rate is handed to a person (nothing is guessed at 1).
  let orderDiscountBase = 0
  if (compareDecimal(order.discountAmount, 0) > 0) {
    const vatPct = decimalToNumber(order.taxRatePercent)
    const net = storedAmountsIncludeVat(order) && vatPct > 0 ? toDecimal(order.discountAmount).div(1 + vatPct) : toDecimal(order.discountAmount)
    try {
      const fx = await resolveStoredFxRateToBase({ currency: order.currency, baseCurrency: getBaseCurrencyCode, storedRate: order.fxRateToBase, document: `Order ${orderRef}` })
      orderDiscountBase = net.div(fx).toNumber()
    } catch (error) {
      if (!isMissingStoredFxRateError(error)) throw error
      return manual('the order carries a discount but no usable stored exchange rate to convert it')
    }
  }
  // THE RATE EACH LINE WILL POST AT, from the code it will post under (the credit note's own chain: the code the posted invoice carried the line on, else the line's own code, else the order default's),
  // priced from the rate table with the posted codes' rates unioned in (the same pricing the credit note's PDF uses). A line whose code cannot be priced to ONE rate gets none, and then the gross check is
  // NOT run (a guess at the current rate, or at 0%, would move the wrong drift onto the largest line).
  const { reverseChargeSalesTaxType } = await getAccountingSettings()
  const postedCodes = await readPostedInvoiceTaxCodes(db, orderId, order.accountingInvoiceId)
  const salesRates = await db.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } })
  const rateByTaxType = postedAwareRateIndex(salesRates, postedCodes)
  const orderDefaultTaxType = order.taxRateName ? (await db.taxRate.findFirst({ where: { name: order.taxRateName, active: true }, select: { accountingTaxType: true } }))?.accountingTaxType ?? null : null
  const lineCodeOf = creditNoteLineTaxTypeResolver({
    orderLines: order.lines, reverseChargeSalesTaxType, orderDefaultTaxType,
    shippingTaxType: postedShippingTaxType(postedCodes), headerDiscountTaxType: postedHeaderDiscountTaxType(postedCodes),
    postedTaxTypeByLineId: postedTaxTypeByLineId(order.lines, postedCodes),
  })
  const rateOfCode = (code: string | null): number | undefined => {
    if (!code) return undefined
    const priced = priceSnapshottedTaxIdentity({ accountingTaxType: code, rateByTaxType, label: 'removal credit note line' })
    return priced.ok ? priced.rate.toNumber() : undefined
  }
  const plan = planRemovalCreditNoteLines({
    lines: order.lines.map((l) => ({ lineId: l.id, productId: l.productId, description: l.description ?? 'Line', totalBase: l.totalBase, taxRate: rateOfCode(lineCodeOf({ lineId: l.id, lineKind: 'sale' })) })),
    shippingBase: order.shippingBase ?? 0,
    orderNetTotalBase: subtractMoney(order.totalBase, order.taxBase ?? 0),
    orderDiscountBase,
    shippingTaxRate: rateOfCode(lineCodeOf({ lineId: null, lineKind: 'shipping' })),
    discountTaxRate: rateOfCode(lineCodeOf({ lineId: null, lineKind: 'discount' })),
    baseOverForeign: compareDecimal(order.totalForeign, 0) > 0 ? toDecimal(order.totalBase).div(order.totalForeign) : undefined,
    totalForeign: order.totalForeign,
    removedForeign: record.amountForeign,
  })
  if (!plan.ok) return manual(plan.reason)
  // The gross check could not be run (a code that cannot be priced to ONE rate, or no code at all): the credit note is raised without it, so any per-line VAT drift stays as a pence-level residual on the invoice.
  // The note naming what could not be priced is written only once the credit note EXISTS (below): a later refusal or a transient retry must not leave a row saying a note was raised.
  let grossCheckSkippedDetail: { text: string; unpriced: string[] } | null = null
  if (!plan.grossCheckRan) {
    const unpriced: string[] = []
    for (const l of order.lines) {
      const code = lineCodeOf({ lineId: l.id, lineKind: 'sale' })
      if (rateOfCode(code) === undefined) unpriced.push(`line "${l.description ?? 'Line'}" (${code ? `tax code ${code}` : 'no tax code'})`)
    }
    if (compareDecimal(order.shippingBase ?? 0, 0) > 0 && rateOfCode(lineCodeOf({ lineId: null, lineKind: 'shipping' })) === undefined) unpriced.push('shipping')
    if (plan.discountBase.gt(0) && rateOfCode(lineCodeOf({ lineId: null, lineKind: 'discount' })) === undefined) unpriced.push('the order discount')
    grossCheckSkippedDetail = { text: unpriced.length > 0 ? `${unpriced.join(', ')} could not be priced to one rate` : 'the order has no usable exchange rate for the check', unpriced }
  }
  // The discount line posts to the discount account; without one the invoice carried no such line and mirroring it would under-credit.
  if (plan.discountBase.gt(0) && !(await getAccountingSettings().catch(() => null))?.discountAccount) {
    return manual('the order carries an order-level discount but no discount account is configured')
  }

  const result = await createRefund(orderId, plan.lines, partialRemovalCreditReason(record.id), undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, paymentRemovalRecordId: record.id })
  if (grossCheckSkippedDetail) {
    // Written once the credit note EXISTS (the record is linked to it in the refund transaction), whatever the rest of the action returned (an exception after the commit is retried as `already raised`, which never reaches here again).
    const linked = await db.paymentRemovalReconciliation.findUnique({ where: { id: record.id }, select: { refundId: true } }).catch(() => null)
    if (linked?.refundId) await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_credit_note_gross_check_skipped', tag: 'accounting', level: 'INFO',
      description: withLedgerCheck(`The credit note${linked?.refundId ? ` (refund ${linked.refundId})` : ''} for the payment removed from order ${orderRef} was created without the VAT gross check: ${grossCheckSkippedDetail.text}. Any rounding difference per line stays as a pence-level residual on the invoice; check it in Xero.`),
      metadata: { recordId: record.id, refundId: linked?.refundId ?? null, unpriced: grossCheckSkippedDetail.unpriced }, resolveUser: false,
    }).catch(() => undefined)
  }
  if (result.conflict === 'removal-already-credited') {
    const again = await db.paymentRemovalReconciliation.findUnique({ where: { id: record.id }, select: { refundId: true, ledgerAction: true } })
    if (again && again.refundId === null && again.ledgerAction === 'OPERATOR_DECISION') return superseded()
    return { raised: false, reason: 'a credit note was already raised for this removal' }
  }
  if (result.conflict) return manual(result.conflict === 'prior-refund' ? 'the order already carries a refund (it may already credit this money, and what remains is ambiguous)' : 'a refund was recorded concurrently')
  if (result.quarantine) return manual(`the credit note was refused: ${result.error ?? ''}`.trim())
  if (!result.success) {
    // A deliberate refusal (a cancelled order, a legacy-basis refund block, a ceiling) meets the same answer on every retry: hand it to a person. Only an exception is transient.
    if (result.transient) return { raised: false, error: result.error, transient: true }
    return manual(`the credit note was refused: ${result.error ?? 'no reason given'}`)
  }
  // The credit note exists and the record is linked to it (in the refund transaction). A warning means its accounting is unfinished: the release job retries a refund that is not yet staged, "Retry Accounting" does the rest.
  if (result.warning) return { raised: true, error: result.warning }
  return { raised: true }
}

function parseEnabledAt(value: string | null): Date | null {
  if (!value) return null
  const at = new Date(value)
  return Number.isFinite(at.getTime()) ? at : null
}

/**
 * The post-commit reservation release of a refund, run at creation and again by the retry that finishes a waiting refund.
 * Never throws (releaseReservationsAfterRefund records what did not happen). Not an export: a plain helper of a 'use server' module stays private.
 */
async function releaseRefundReservations(orderId: string, refundId: string | undefined, eligible: boolean): Promise<void> {
  await releaseReservationsAfterRefund(
    { orderId, refundId, eligible },
    {
      // The dynamic import lives INSIDE the guarded closure so a module-load/eval rejection is
      // caught by releaseReservationsAfterRefund rather than bubbling to createRefund's outer
      // catch, which would report success:false for an ALREADY-COMMITTED refund.
      allocate: async (id) => {
        const { autoAllocateOrder } = await import('./allocation')
        const { resolveRefundReservationReleaseOutbox } = await import('@/lib/domain/sales/refund-reservation-release-outbox')
        return autoAllocateOrder(id, {
          internalBypassToken: INTERNAL_ACTION_BYPASS,
          refuseIfShipmentsExist: true,
          // Once a shipment exists the order is not rebuilt; the refunded units' UNSHIPPED reservation is given back
          // instead (shipped rows, shipments and their cost records untouched).
          trimUnshippedWhenShipmentsExist: true,
          // o3d-67y (Codex r11): resolve the durable backstop ATOMICALLY with the reservation mutations. The
          // committed allocation and the outbox SUCCEEDED write share one transaction, so a crash cannot leave
          // the row pending for a redundant, non-idempotent re-allocation. Runs on the committed path only; a
          // refuse/bail leaves the row PENDING for the drain to retry.
          onReconciledInTx: async (tx) => {
            if (refundId) await resolveRefundReservationReleaseOutbox(refundId, { client: tx })
          },
        })
      },
      log: logActivity,
    },
  )
}

/**
 * Retry Accounting. The order page's button (permission `sales.refund`), and the release job's automatic retry of
 * waiting refunds, which proves itself with the unforgeable internal token and passes `automatic`: it then only
 * stages a refund that is still waiting (never re-queues one already staged, e.g. with a held credit note). Either way
 * a refusal is logged only when its text is not the one already stored on the refund.
 */
export async function retryRefundAccounting(
  refundId: string,
  options?: { internalBypassToken?: symbol; automatic?: { previousWarning: string | null } },
): Promise<{ success: boolean; error?: string; skipped?: true }> {
  const internal = options?.internalBypassToken === INTERNAL_ACTION_BYPASS
  if (!internal) await requirePermission('sales.refund')
  const automatic = internal ? options?.automatic ?? null : null
  // Read before the retry writes anything: what an unchanged outcome is compared with.
  let previousWarning = automatic?.previousWarning ?? null
  /** A refusal: kept on the refund, and logged only when its text changed. */
  const storeRefusal = async (error: string): Promise<boolean> => {
    await db.salesOrderRefund.updateMany({ where: { id: refundId, deletedAt: null, accountingRetryRequired: true }, data: { accountingWarning: error } })
    return error !== previousWarning
  }

  try {
    if (!automatic) previousWarning = (await db.salesOrderRefund.findUnique({ where: { id: refundId }, select: { accountingWarning: true } }))?.accountingWarning ?? null
    const accountingSettings = await getAccountingSettings()
    const creditNotePostingEnabled = accountingSettings.connector
      ? await isAccountingSyncTypeEnabledFor(accountingSettings.connector, 'CREDIT_NOTE')
      : false
    const result = await retrySalesOrderRefundAccounting(db, {
      refundId,
      accountingSettings,
      // o3d-j625: both of these come from the ONE chart read above. They used to be two further
      // independent resolutions of "which connector is active", taken after the chart whose account
      // codes this retry is about to re-post.
      activeAccountingConnector: accountingSettings.connector ?? undefined,
      // o3d-w00 (Codex r8 #4): the retry is a route into a credit note in its own right, so it re-asks
      // both questions — will one post at all, and is the identity each line snapshotted still worth
      // the VAT the money bore — against the tax table as it stands now.
      creditNotePostingEnabled,
      ...(automatic ? { onlyIfWaiting: true } : {}),
    })
    if (!result.success) {
      // Somebody else got there first: nothing to report.
      if (result.notWaiting) return { success: false, error: result.error, skipped: true }
      // Waiting is no reason to leave the credit note unqueued; a problem with it is kept beside the waiting text.
      const creditNoteProblem = result.waiting ? await queueMissingRefundCreditNote(refundId, accountingSettings, creditNotePostingEnabled) : null
      const refusal = creditNoteProblem ? `${result.error} ${creditNoteProblem}` : result.error
      if (!await storeRefusal(refusal)) return { success: false, error: refusal }
      const auditContext = await loadRefundAuditContext(refundId)
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: auditContext?.orderId ?? refundId,
        action: 'refund_accounting_retry_failed',
        tag: 'accounting',
        level: 'WARNING',
        description: (await refundOrderIsErasedOrUnknown(auditContext?.orderId ?? null)) ? 'Failed to retry refund accounting; detail withheld for an erased order' : refusal,
        metadata: { refundId, orderNumber: auditContext?.refundOrderRef },
      })
      return { success: false, error: refusal }
    }

    const handOffSettlement = await queueRefundAccountingActions({
      ...await loadRefundAccountingQueueInput(result.refundId, result.accountingSyncs),
      accountingSettings,
      creditNoteFenceSkipped: !creditNotePostingEnabled,
    })

    // o3d-2sm1: THE STATEMENT THAT CLEARS THE ACCOUNTING INVARIANT'S ONLY BOUND.
    //
    // In the binary that precedes this one, this write ran on rows whose reversals had been staged
    // and lost: the retry read the nulled deferral as "nothing was owed", reported success having
    // queued nothing, and this statement then erased the last mark that anything was outstanding —
    // taking the row outside `where: { accountingRetryRequired: true }` for good.
    //
    // It is safe HERE because `retrySalesOrderRefundAccounting` refuses both `staged-never-recorded`
    // and `undecidable` before it can return success, so every path that reaches this line has a
    // recorded sync list behind it. It is NOT safe in the predecessor, and nothing in this branch
    // makes it so — a rule in the database would have to span the release window, which is where
    // three attempts at one came apart. That is a deployment change and it is filed as o3d-2sm1.1.
    // o3d-fj4m: through the one discharge write, which also zeroes the relief recorded for a reversal this
    // hand-off settled as "will never exist".
    const discharge = await clearRefundAccountingRetryState(result.refundId, handOffSettlement)
    if (!discharge.discharged) {
      if (!await storeRefusal(discharge.reason)) return { success: false, error: discharge.reason }
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: result.orderId,
        action: 'refund_accounting_retry_failed',
        tag: 'accounting',
        level: 'WARNING',
        description: discharge.reason,
        metadata: { refundId, orderNumber: result.refundOrderRef },
      })
      return { success: false, error: discharge.reason }
    }

    for (const row of result.returnedRows) {
      await logActivity({
        entityType: 'STOCK_ADJUSTMENT',
        entityId: row.productId,
        action: 'return_inbound',
        tag: 'stock',
        level: 'INFO',
        description: `Returned ${row.qty} units of SKU ${row.sku} for accounting retry on refund ${refundId}`,
        metadata: { productId: row.productId, qty: row.qty, orderNumber: result.refundOrderRef, refundId },
      })
    }

    if (result.returnedRows.length > 0) {
      const uniqueReturnedIds = [...new Set(result.returnedRows.map((row) => row.productId))]
      const retriedRefund = await db.salesOrderRefund.findUnique({ where: { id: refundId }, select: { returnWarehouseId: true, externalRefundId: true } })
      await allocateBackordersForRefundReturn({
        orderId: result.orderId,
        orderRef: result.refundOrderRef,
        warehouseId: retriedRefund?.returnWarehouseId ?? null,
        productIds: uniqueReturnedIds,
        quantities: result.returnedRows.reduce((acc, row) => acc.set(row.productId, (acc.get(row.productId) ?? 0) + Number(row.qty)), new Map<string, number>()),
        refundId,
        referenceLabel: `customer return accounting retry on order ${result.refundOrderRef}`,
        automaticBooking: retriedRefund?.externalRefundId != null,
      })
      try {
        await enqueueStockSync(uniqueReturnedIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }

    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: result.orderId,
      action: 'refund_accounting_retried',
      tag: 'accounting',
      level: 'INFO',
      description: `Retried refund accounting for order ${result.refundOrderRef}`,
      metadata: {
        refundId,
        accountingSyncCount: result.accountingSyncs.length + (handOffSettlement.creditNoteQueued ? 1 : 0),
        returnedRows: result.returnedRows,
      },
    })

    // THE RELEASE THAT WAITED. Only where creation would have released: its durable backstop row, written in the refund's
    // own transaction when (and only when) that test passed, is still unfinished (dead-lettered included). A release that
    // does not complete here never fails the retry: the row stays for the release job.
    try {
      const { isRefundReservationReleaseOwed } = await import('@/lib/domain/sales/refund-reservation-release-outbox')
      await releaseRefundReservations(result.orderId, refundId, await isRefundReservationReleaseOwed(refundId))
    } catch (releaseError) {
      console.error('[refund] the reservation release after a retry could not run', releaseError)
    }

    revalidatePath('/sales')
    revalidatePath(`/sales/${result.orderId}`)
    return { success: true }
  } catch (e) {
    const auditContext = await loadRefundAuditContext(refundId).catch(() => null)
    // A credit note refused over an earlier attempt is named with the steps that work, not only as "not queued".
    const creditNoteBlocker = await readRefundCreditNoteBlocker(db, refundId).catch(() => null)
    const failure = creditNoteBlocker && await isCreditNotePostingEnabled().catch(() => false)
      ? `${String(e)} ${refundCreditNoteProblemText(creditNoteBlocker)}`
      : String(e)
    await db.salesOrderRefund.updateMany({
      // Neither a soft-deleted refund nor one a concurrent retry has finished is re-armed.
      where: { id: refundId, deletedAt: null, accountingRetryRequired: true },
      data: {
        accountingWarning: failure,
      },
    }).catch(() => undefined)
    if (failure === previousWarning) return { success: false, error: failure }
    const erasedOrder = await refundOrderIsErasedOrUnknown(auditContext?.orderId ?? null)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: auditContext?.orderId ?? refundId,
      action: 'refund_accounting_retry_failed',
      tag: 'accounting',
      level: 'ERROR',
      description: erasedOrder
        ? `Failed to retry refund accounting (${e instanceof Error ? e.name : 'Error'}); detail withheld for an erased order`
        : `Failed to retry refund accounting: ${failure}`,
      metadata: { refundId, orderNumber: auditContext?.refundOrderRef },
    })
    return { success: false, error: failure }
  }
}

// ---------------------------------------------------------------------------
// Clone, Delete, Mark Paid, Update Notes
// ---------------------------------------------------------------------------

export async function cloneSalesOrder(id: string): Promise<{ success: boolean; newId?: string; error?: string }> {
  try {
    await requirePermission('sales.create')
    const so = await db.salesOrder.findUnique({
      where: { id },
      include: { lines: true, shoppingLinks: { select: { connector: true, handLinked: true } } },
    })
    if (!so) return { success: false, error: 'Order not found' }
    // The clone copies the amounts as stored, so its flag is the BASIS those amounts are stored in (storedAmountsIncludeVat): net for a WooCommerce source whatever
    // its display flag says, the order's own flag otherwise.

    let ref = ''
    // A CLONE IS A NEW DOCUMENT: its rate is the table rate NOW (as createSalesOrder), never the source order's (which may be a legacy typed or 1:1 rate), and every base amount is
    // recomputed from the foreign amounts at that rate with the same rounding the draft re-pricing uses (nothing is copied from the source's base fields). A currency with no rate
    // refuses (the central lookup's "Missing <base> FX rate ..."); the base currency is 1.
    const fxRate = await resolveFxRateToBase(db, so.currency, await getBaseCurrencyCode(), new Date())
    // A gift card line that carries VAT is copied on the No VAT rate (lib/tax/gift-card-no-vat-rate.ts), which the operator can change on the draft.
    const cardVatRate = (await withProductGiftCardMark(db, so.lines)).some((l) => l.giftCard === true && Number(l.taxForeign) > 0)
      ? findNoVatRate((await db.taxRate.findMany({ where: { active: true }, include: { components: { where: { active: true } } } }))
        .map((row) => ({ ...row, rate: Number(row.rate), components: row.components.map((c) => ({ ...c, rate: Number(c.rate) })) }))).rate?.id ?? null
      : null
    const cloneNameWasActive = so.taxRateName ? (await db.taxRate.findFirst({ where: { name: so.taxRateName, active: true }, select: { id: true } })) !== null : false
    // Numbered in a transaction of its own, committed first (see createSalesOrder); a failed clone leaves a gap.
    const clone = await retryWhenNumberTaken(async () => {
    ref = await mintCommittedDocumentNumber((run) => db.$transaction(run), 'sales_order', { fallbackPrefix: 'SO-' })
    return db.$transaction(async (tx) => {
    await claimDocumentNumber(tx, 'sales_order', ref)
    // A clone copies the source order's customer link AND its identity fields. Customer lock first (the erasure's order), then
    // the source order's lock; an erased customer or an erased source order is refused, never copied.
    await lockCustomerForOrderLink(tx, so.customerId)
    await lockSalesOrder(tx, id)
    const sourceNow = await tx.salesOrder.findUnique({ where: { id }, select: { erasedAt: true } })
    if (sourceNow?.erasedAt) throw new CustomerAnonymisedError('This order\'s personal data was erased and it cannot be cloned; create a new order.')
    // A cloned line's rate that a tax re-key retired follows its replacement; a plainly inactive one is refused (lib/tax/writable-tax-rate.ts).
    // The clone names the source order's rate (the header name is copied): the line rates and the active named rate are locked together, in id order, BEFORE the lines are resolved. A name that had
    // an active rate when the clone started and has none now was deactivated in between: the clone is refused (NamedTaxRateGoneError), never saved naming it.
    await lockOrderNamedTaxRate(tx, so.taxRateName, { lineRateIds: [...so.lines.map((l) => l.taxRateId), cardVatRate], allowMissing: !cloneNameWasActive })
    // The gift card line's No VAT rate is resolved with them: it was looked up before the lock.
    const cloneRates = await resolveWritableTaxRateIds(tx, so.lines.map((l) => l.taxRateId).concat(cardVatRate))
    // A clone is numbered like any manual order. It has always started from "SO-" whatever the configured prefix, so the default keeps doing that; a pattern set in Settings applies to it like to every other manual order.
    // The price stays as typed and the card's VAT is dropped: on prices that include VAT the line's net becomes the price and the order total stays.
    const inclVat = storedAmountsIncludeVat(so)
    let cardVat = toDecimal(0)
    const clonedLines = (await withProductGiftCardMark(tx, so.lines)).map((l) => {
      if (!cardVatRate || l.giftCard !== true || !(Number(l.taxForeign) > 0)) return l
      cardVat = cardVat.add(toDecimal(l.taxForeign))
      return { ...l, taxRateId: cardVatRate, taxForeign: toDecimal(0), totalForeign: inclVat ? toDecimal(l.totalForeign).add(toDecimal(l.taxForeign)) : l.totalForeign }
    })
    const subtotalForeign = inclVat ? toDecimal(so.subtotalForeign).add(cardVat) : toDecimal(so.subtotalForeign)
    const taxForeign = toDecimal(so.taxForeign).sub(cardVat)
    const totalForeign = inclVat ? toDecimal(so.totalForeign) : toDecimal(so.totalForeign).sub(cardVat)
    return tx.salesOrder.create({
      data: {
        orderNumber: ref,
        status: 'DRAFT',
        currency: so.currency,
        language: so.language,
        fxRateToBase: fxRate,
        customerId: so.customerId,
        customerName: so.customerName,
        customerEmail: so.customerEmail,
        billingAddress: so.billingAddress ?? undefined,
        shippingAddress: so.shippingAddress ?? undefined,
        subtotalForeign,
        shippingService: so.shippingService,
        shippingForeign: so.shippingForeign,
        taxForeign,
        totalForeign,
        subtotalBase: divideRoundedNumber(subtotalForeign, fxRate, 4),
        shippingBase: divideRoundedNumber(so.shippingForeign, fxRate, 4),
        taxBase: divideRoundedNumber(taxForeign, fxRate, 4),
        totalBase: divideRoundedNumber(totalForeign, fxRate, 4),
        shipFromWarehouseId: so.shipFromWarehouseId,
        salesRep: so.salesRep,
        discountStr: so.discountStr,
        discountAmount: so.discountAmount,
        taxRateName: so.taxRateName,
        taxRatePercent: so.taxRatePercent,
        // The amounts below are copied as stored, so the clone must read them the way the source did (see storedAmountsIncludeVat): left to
        // the column default it read an inclusive manual order's gross prices as net, and the invoice it now queues added the VAT twice.
        pricesIncludeVat: inclVat,
        notes: so.notes,
        internalNotes: so.internalNotes,
        lines: {
          create: clonedLines.map((l) => ({
            productId: l.productId,
            sku: l.sku,
            description: l.description,
            customerDescription: l.customerDescription,
            qty: l.qty,
            giftCard: l.giftCard,
            unitPriceForeign: l.unitPriceForeign,
            unitPriceBase: divideRoundedNumber(l.unitPriceForeign, fxRate, 6),
            discountStr: l.discountStr,
            discountAmount: l.discountAmount,
            couponDiscountAmount: 0,
            taxRateId: l.taxRateId ? (cloneRates.get(l.taxRateId) ?? l.taxRateId) : l.taxRateId,
            taxForeign: l.taxForeign,
            taxBase: divideRoundedNumber(l.taxForeign, fxRate, 4),
            totalForeign: l.totalForeign,
            totalBase: divideRoundedNumber(l.totalForeign, fxRate, 4),
          })),
        },
      },
    })
    })
    })

    // The clone stays a DRAFT, as the UI says it is: it holds no stock and queues no invoice until the operator reviews it and
    // finalises it through updateSalesOrderStatus (which allocates AND queues the sales invoice). It used to be auto-allocated here,
    // which promoted it to ALLOCATED and skipped that finalisation, so a shipped, paid clone had no invoice to settle against.

    revalidatePath('/sales')
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: clone.id,
      action: 'cloned',
      tag: 'sales',
      level: 'INFO',
      description: `Cloned sales order ${getSalesOrderReference(so)}`,
      metadata: { sourceOrderId: id, sourceOrderNumber: getSalesOrderReference(so), newOrderNumber: ref },
    })
    return { success: true, newId: clone.id }
  } catch (e) {
    if (e instanceof CustomerAnonymisedError) return { success: false, error: e.message }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'cloned',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to clone sales order: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

export async function deleteSalesOrder(id: string): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await requirePermission('sales.create')

    // o3d-5r8: read the guards, release the allocations and delete the row under ONE
    // order-row lock. A hard delete destroys the only IMS handle on anything a posting
    // worker has put (or is about to put) in an external system, so the deletability
    // check must serialise with those workers' claims — the accounting queue row, and
    // the WMS push link the push sweep now claims before it calls the WMS. Checking in
    // one transaction and deleting in another leaves precisely the window a worker needs
    // to claim the order between the two.
    const outcome = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, id)
      const so = await tx.salesOrder.findUnique({
        where: { id },
        select: {
          orderNumber: true,
          externalOrderNumber: true,
          status: true,
          shipFromWarehouseId: true,
          revenueDeferredDate: true,
          inventoryAllocatedDate: true,
          revenueDeferredBatchRef: true,
          inventoryAllocatedBatchRef: true,
          // o3d-i0o6 r2: the A2 journal's own id — the one piece of the A2 attribution a declared
          // allocation rewrite leaves behind when it clears the stamp and the batch ref.
          allocationBatchSyncLogId: true,
          // o3d-i0o6 r3: and every EARLIER pass's journal, which that single column was overwritten
          // by. An order can sit in several A2 batches; one column names one of them.
          allocationBatchPasses: true,
          lines: { select: { productId: true, qty: true } },
          // DELIBERATE EXCEPTION to the soft-delete filter (o3d-ngmt.22): a deleted refund still counts. The refund row (soft-deleted, not removed) keeps its foreign key to the
          // order, so the order cannot be deleted while one exists, and an order that was refunded and had it deleted is still not one to throw away.
          _count: { select: { refunds: true, payments: true, returnCases: true } },
        },
      })
      if (!so) return { error: 'Order not found' }
      if (!['DRAFT', 'PENDING_PAYMENT', 'ALLOCATED'].includes(so.status)) return { error: 'Only draft, pending payment, or allocated orders can be deleted' }
      if (so._count.refunds > 0 || so._count.payments > 0) return { error: 'Cannot delete an order with refunds or payments' }
      if (so._count.returnCases > 0) return { error: 'Cannot delete an order with a return case' }

      const blocker = await findSalesOrderDeleteBlocker(tx, id, {
        revenueDeferredDate: so.revenueDeferredDate,
        inventoryAllocatedDate: so.inventoryAllocatedDate,
        // o3d-0qoo: the exact batch ids this order was staged into, so the guard matches a
        // batch by identity instead of re-deriving one from the stamps above.
        revenueDeferredBatchRef: so.revenueDeferredBatchRef,
        inventoryAllocatedBatchRef: so.inventoryAllocatedBatchRef,
        // o3d-i0o6 r2: and the journal id, which outlives both of the A2 stamps above.
        allocationBatchSyncLogId: so.allocationBatchSyncLogId,
        // o3d-i0o6 r3: and the whole pass history, because that journal id is the LATEST pass's.
        allocationBatchPasses: so.allocationBatchPasses,
      })
      if (blocker) return { error: blocker.message }

      // o3d-6zr2: the pending-shipment retirement record is written through the transaction client,
      // which cannot resolve a session, so the acting user has to be handed down from the action
      // boundary. Without it, a draft shipment (and its tracking number) retired by an operator's
      // delete was attributed to nobody.
      // Record the order for the WooCommerce stock guard BEFORE the delete removes its link (the WooCommerce order id is captured here). Done
      // unconditionally: the delete removes the order even when the release frees nothing (a fully dispatched row).
      await markWcOrderDirtyForStockGuard(tx, id)
      const released = await releaseOrderAllocationsInTx(tx, id, {
        cause: 'deleting the sales order',
        userId: session.user.id,
        // o3d-0i5y r10: the order does not survive this transaction, so a reversal journal keyed to
        // it would resolve to nothing. The teardown refuses a posted A2 debit here rather than
        // orphaning the journal or stranding the debit — see releaseOrderAllocationsInTx.
        orderIsBeingDeleted: true,
      })
      // SO-to-PO pegging: the order's pegs go with its lines (FK cascade); record their end first.
      await recordPegsRemovedWithLines(tx, { salesOrderLineIds: (await tx.salesOrderLine.findMany({ where: { orderId: id }, select: { id: true } })).map((l) => l.id) }, session.user.id ?? null)
      await tx.salesOrderLine.deleteMany({ where: { orderId: id } })
      // Supporting documents go with the order (the rows would cascade; the stored names are taken here so the files can be removed after the commit).
      const attachmentFiles = await deleteSalesOrderAttachmentsInTx(tx, [id])
      await tx.salesOrder.delete({ where: { id } })
      return { so, released, attachmentFiles }
    }, { maxWait: 5000, timeout: 20000 })

    if ('error' in outcome) return { success: false, error: outcome.error }
    const { so, released } = outcome
    try {
      await drainOrderAttachmentFileDeletions()
    } catch (fileError) {
      console.error('Failed to remove attachment files of a deleted sales order', fileError)
    }

    // Post-commit side effects: the stock sync mirrors the released reservations to the
    // storefront. Never fail the (already committed) delete on a sync error.
    try {
      const syncTargets = [...new Set(released.allocations.map((alloc) => alloc.productId))]
      if (syncTargets.length > 0) await enqueueStockSync(syncTargets, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }
    if (released.clampedReservationCount > 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: id,
        action: 'negative_reserved_qty_clamped',
        tag: 'inventory',
        level: 'WARNING',
        description: `Clamped ${released.clampedReservationCount} negative reservation balance(s) while deleting sales order ${getSalesOrderReference({ id, ...so })}`,
        metadata: { orderNumber: getSalesOrderReference({ id, ...so }), clampedReservationCount: released.clampedReservationCount },
      })
    }

    revalidatePath('/sales')
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'deleted',
      tag: 'sales',
      level: 'INFO',
      description: `Deleted sales order ${getSalesOrderReference({ id, ...so })}`,
      metadata: { orderNumber: getSalesOrderReference({ id, ...so }) },
    })
    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'deleted',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to delete sales order: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/** After a payment recorded in IMS made an imported shop order paid: release it from PENDING_PAYMENT and allocate it (lib/connectors/woocommerce/sync/order-status.ts). The payment is already committed, so a failure here is logged, never returned as the payment's failure. Not exported as an action (a plain helper in a 'use server' module must stay private). */
async function releasePaidShopOrder(orderId: string): Promise<void> {
  try {
    const { releaseOrderPaidInIms } = await import('@/lib/connectors/woocommerce/sync/order-status')
    await releaseOrderPaidInIms(orderId)
  } catch (error) {
    console.error(error)
    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'paid_release_failed', tag: 'sales', level: 'WARNING',
      description: `The payment was recorded, but the order could not be moved on from Pending payment: ${error instanceof Error ? error.message : String(error)}. Use Allocate, or move it to Processing by hand.`,
    })
  }
}

export async function markSalesOrderPaid(id: string): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('sales.refund')
    // audit-mmvp: lock the order row (same FOR UPDATE pattern as addPayment) so a
    // concurrent addPayment/markSalesOrderPaid can't both observe paidAt=null,
    // both flip it, and both run the warn/generate block — double-warning the
    // same paid_without_invoice transition. Reading + flipping paidAt under one
    // lock makes exactly one caller see the unpaid→paid transition.
    const locked = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, id)
      await assertNotQuoteUnderLock(tx, id, 'it cannot be marked paid')
      const row = await tx.salesOrder.findUnique({ where: { id }, select: { orderNumber: true, externalOrderNumber: true, paidAt: true, invoiceNumber: true, status: true, unregisteredPaidAt: true } })
      if (!row) return null
      // o3d-ngmt.21: marking paid is a payment as far as a pending delete is concerned. Read UNDER the order lock the delete request also
      // takes, so a request committed first is seen and a later one waits for this and then refuses on the paid flag.
      const deletePendingForPaid = await pendingDeletionError(id, tx)
      if (deletePendingForPaid) return { refusal: deletePendingForPaid }
      const markingAsPaid = !row.paidAt // transitioning from unpaid to paid
      const paymentCount = await tx.payment.count({ where: { orderId: id, refundId: null } })
      const refusal = markPaidRefusal({ status: row.status, markingAsPaid, hasUnregisteredPaidMarker: row.unregisteredPaidAt != null, paymentCount })
      if (refusal) return { refusal }
      const paidAt = markingAsPaid ? new Date() : null
      await appendShortfallCleared(tx, id)
      await tx.salesOrder.update({
        where: { id },
        data: {
          paidAt,
          // o3d-psrx r2 — A HUMAN SAYING SO IS NOT A REGISTRATION EITHER.
          //
          // This control records no `Payment` row and queues no INVOICE_PAYMENT: it sets the flag and
          // (at most) generates an invoice number. So an order marked paid here is held as paid with
          // nothing whatever in the ledger about a payment, and the poller's reversal pass would read
          // the ledger's zero as a removal and raise a chargeback against it. The SAME statement that
          // sets the flag records where it came from; toggling OFF clears both together, which is what
          // stops a later ledger-sourced paid transition inheriting a stale marker.
          unregisteredPaidAt: paidAt,
          // o3d-cdhl: a part of the payment recorded as missing from the ledger belongs to the paid state it describes. Toggling the
          // flag either way starts a new paid state, so the figure goes with it.
          paymentRemovedForeign: null,
          paymentRemovedAt: null,
        },
      })
      await recordPaidStateChange(tx, { orderId: id, previousPaidAt: row.paidAt, paidAt, source: 'mark-paid' })
      return { so: row, markingAsPaid }
    }, STOCK_TX_OPTIONS)
    if (!locked) return { success: false, error: 'Order not found' }
    if ('refusal' in locked) return { success: false, error: locked.refusal }
    const { so, markingAsPaid } = locked

    // Only auto-generate invoice when transitioning TO paid (not when toggling off).
    // Skip its own log — the 'paid' entry below covers both actions.
    if (markingAsPaid && !so.invoiceNumber) {
      const trigger = await db.setting.findUnique({ where: { key: 'invoice_trigger' } })
      if (trigger?.value === 'on_paid') {
        await generateInvoiceNumber(id, { skipLog: true })
      } else {
        // Re-read invoiceNumber: a concurrent generateInvoiceNumber could have set
        // it between the tx commit and here — avoid a spurious warning (matches
        // addPayment's H2 path).
        const current = await db.salesOrder.findUnique({ where: { id }, select: { invoiceNumber: true } })
        if (shouldWarnPaidWithoutInvoice({ becamePaid: true, hasInvoiceNumber: Boolean(current?.invoiceNumber), invoiceTrigger: trigger?.value })) {
          // audit-H2: surface the paid-without-invoice gap for manual/unset triggers.
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: id,
            action: 'paid_without_invoice',
            tag: 'sales',
            level: 'WARNING',
            description: `Order ${getSalesOrderReference({ id, ...so })} is fully paid but has no invoice (trigger: ${trigger?.value ?? 'manual'}). Generate an invoice to keep the GL receivable and invoice in sync.`,
            metadata: { orderNumber: getSalesOrderReference({ id, ...so }), invoiceTrigger: trigger?.value ?? null },
          })
        }
      }
    }

    if (markingAsPaid) await releasePaidShopOrder(id)
    revalidatePath('/sales')
    revalidatePath(`/sales/${id}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'paid',
      tag: 'sales',
      level: 'INFO',
      description: `Marked sales order ${getSalesOrderReference({ id, ...so })} as paid`,
      metadata: { orderNumber: getSalesOrderReference({ id, ...so }), markingAsPaid },
    })
    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'paid',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to mark sales order as paid: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

export async function updateSalesOrderNotes(
  id: string,
  notes: string,
  internalNotes: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('sales.create')
    // Under the order lock, with the erasure marker read inside it: an erased order's notes are never written back, and an
    // erasure that commits first is seen (it takes the same lock).
    const written = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, id)
      const current = await tx.salesOrder.findUnique({ where: { id }, select: { erasedAt: true } })
      if (current?.erasedAt) return null
      return tx.salesOrder.update({
        where: { id },
        data: { notes: notes || null, internalNotes: internalNotes || null },
        select: { orderNumber: true, externalOrderNumber: true },
      })
    })
    if (!written) return { success: false, error: 'This order\'s personal data has been erased and it can no longer be edited' }
    const so = written
    revalidatePath(`/sales/${id}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'INFO',
      description: `Updated notes for order ${getSalesOrderReference({ id, ...so })}`,
      metadata: { orderNumber: getSalesOrderReference({ id, ...so }) },
    })
    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'updated',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to update sales order notes: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

export async function generateInvoiceNumber(id: string, options?: { skipLog?: boolean }): Promise<{ success: boolean; invoiceNumber?: string; error?: string }> {
  try {
    await requirePermission('sales.process')
    const { getNumberingFormats } = await import('./company')
    const numbering = await getNumberingFormats()
    const result = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, id)
      const so = await tx.salesOrder.findUnique({
        where: { id },
        select: {
          externalOrderNumber: true,
          orderNumber: true,
          invoiceNumber: true,
          accountingInvoiceId: true,
          isQuote: true,
          shoppingLinks: { select: { connector: true, handLinked: true } },
        },
      })
      if (!so) throw new Error('Order not found')
      if (so.isQuote) throw new Error('A quote is not invoiced: convert it to an order and confirm the order first.')
      if (so.invoiceNumber) return { invoiceNumber: so.invoiceNumber, orderNumber: getSalesOrderReference({ id, ...so }) }
      // o3d-k26m.1: for a storefront that supplies its own invoice number, this column is where
      // that number is recorded — minting into it posts the order to the ledger under a number
      // the customer's invoice does not carry, and blocks the backfill that would have captured
      // the real one. Refuse rather than fill the gap. Returned as a plain refusal, not thrown:
      // the on-shipped trigger calls this for every order and a WooCommerce order having no IMS
      // number is the normal case, not a failure to log.
      // A hand-linked order is handled outside import: no storefront number will ever arrive for it, so IMS mints one as for any hand-made order.
      if (invoiceNumberIsExternallySupplied(nonHandLinkedConnectors(so.shoppingLinks))) {
        return { externallySupplied: true as const, orderNumber: getSalesOrderReference({ id, ...so }) }
      }
      // o3d-hqvrp.69: an invoice already queued (or posted) for this order owns the number it was queued under; minting another is what the
      // back-reference later overwrote. A FAILED one owns it too while a retry can still send it. Read under the order lock the enqueue also
      // holds, in ONE query so a row a retry moves from FAILED to PENDING cannot fall between two reads.
      // A parallel-phase DRAFT's IMS- number is never the number to record on the order.
      const invoiceRows = (await tx.accountingSyncLog.findMany({
        where: { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: id, OR: [WORK_SLOT_OCCUPIED_WHERE, { status: 'FAILED' }] },
        orderBy: { createdAt: 'desc' },
        select: { payload: true, externalTransactionId: true, status: true, connector: true, createdAt: true },
      })).filter((row) => !isParallelDraftSyncRow(row))
      const occupiedRows = invoiceRows.filter((row) => row.status !== 'FAILED')
      // Not adopted: a failed row older than a queued or posted one (superseded), one of a connector this build no longer has, and one from before
      // the live-from cut-off (no retry will ever send either).
      const retryableFailedRows = invoiceRows.filter((row) =>
        row.status === 'FAILED'
        && (occupiedRows.length === 0 || row.createdAt > occupiedRows[0].createdAt)
        && isRegisteredAccountingConnector(row.connector)
        && xeroBeforeCutoffRefusal({ createdAt: row.createdAt, type: 'SALES_INVOICE' }) === null)
      const deletions = await tx.accountingDocumentDeletion.findMany({
        where: { referenceType: 'SalesOrder', referenceId: id, kind: 'SALES_INVOICE' },
        select: { externalDocumentId: true },
      })
      const numberOf = (row: (typeof invoiceRows)[number]) => ({
        invoiceNumber: row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) && typeof (row.payload as Record<string, unknown>).invoiceNumber === 'string'
          ? (row.payload as Record<string, string>).invoiceNumber
          : null,
        externalId: row.externalTransactionId,
      })
      const toRecord = resolveInvoiceNumberToRecord({
        orderAccountingInvoiceId: so.accountingInvoiceId,
        deletedExternalIds: deletions.map((d) => d.externalDocumentId),
        queuedInvoices: occupiedRows.map(numberOf),
        failedInvoices: retryableFailedRows.map(numberOf),
      })
      // Another order holds the failed entry's number: writing it twice is wrong, and so is minting, because a retry would still send the old one.
      if (toRecord.action === 'adopt-failed' && await otherOrdersHoldingInvoiceNumber(tx, id, toRecord.invoiceNumber) > 0) {
        throw new Error(`The failed accounting invoice of this order carries number ${toRecord.invoiceNumber}, which is already recorded on another order. No invoice number was generated: a retry of the failed entry would still send ${toRecord.invoiceNumber}. If the accounting system has no such invoice for this order, settle the failed entry on the Sync page as "It did NOT post"; after that a new number can be generated.`)
      }
      const invNum = toRecord.action === 'mint'
        ? await nextDocumentNumber(tx, {
            key: 'invoice',
            prefix: numbering.inv_prefix,
          })
        : toRecord.invoiceNumber
      await tx.salesOrder.update({ where: { id }, data: { invoiceNumber: invNum, invoicedAt: new Date() } })
      // A cancelled order can be given a number: a case closed as never charged is then open again.
      await restageReturnCasesOfOrder(tx, id, { code: 'order_invoiced', now: new Date() }, { onlyIfChanged: true })
      return { invoiceNumber: invNum, orderNumber: getSalesOrderReference({ id, ...so }) }
    })
    if ('externallySupplied' in result) {
      return {
        success: false,
        error: `Order ${result.orderNumber} takes its invoice number from the storefront (WooCommerce PDF Invoices). IMS will not generate one — the number appears once WooCommerce has created the invoice.`,
      }
    }
    revalidatePath(`/sales/${id}`)
    if (!options?.skipLog) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: id,
        action: 'invoice_generated',
        tag: 'sales',
        level: 'INFO',
        description: `Generated invoice number for order ${result.orderNumber}`,
        metadata: { orderNumber: result.orderNumber, invoiceNumber: result.invoiceNumber },
      })
    }

    // Note: Accounting invoice is now created at order creation time (not here)

    return { success: true, invoiceNumber: result.invoiceNumber }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: id,
      action: 'invoice_generated',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to generate invoice number: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export type PaymentRow = {
  id: string
  refundId: string | null
  creditNoteNumber: string | null
  amount: number
  currency: string
  method: string | null
  reference: string | null
  notes: string | null
  paidAt: string
}

export async function addPayment(input: {
  orderId: string
  refundId?: string
  amount: number
  currency: string
  method?: string
  reference?: string
  notes?: string
  paidAt?: string
}): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission('sales.refund')
    if (!input.amount || input.amount <= 0) return { success: false, error: 'Amount must be greater than 0' }
    const baseCurrency = await getBaseCurrencyCode()
    const txResult = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, input.orderId)
      await assertNotQuoteUnderLock(tx, input.orderId, 'no payment can be recorded against it')
      const so = await tx.salesOrder.findUnique({
        where: { id: input.orderId },
        select: {
          id: true,
          orderNumber: true,
          externalOrderNumber: true,
          status: true,
          refundStatus: true,
          currency: true,
          totalForeign: true,
          totalBase: true,
          fxRateToBase: true,
          paidAt: true,
          invoiceNumber: true,
          storeCreditForeign: true,
          storeCreditAssessment: true,
        },
      })
      if (!so) return { error: 'Order not found' }
      // o3d-ngmt.21: no receipt against an invoice whose delete is pending (read under the order lock the delete request also takes).
      const deletePending = await pendingDeletionError(input.orderId, tx)
      if (deletePending) return { error: deletePending }
      // A CANCELLED order can still receive a receipt: money really does arrive for orders that were
      // cancelled (a bank transfer in flight, a customer who paid late), and an operator must be able to
      // record it. What happens to it afterwards is decided by WHEN it was paid against the database-minted
      // cancellation instant (lib/domain/accounting/payment-cancellation-timing.ts) - the ledger
      // registration refuses a receipt dated after the cancellation, visibly, until the overpayment path
      // exists. A fully refunded order still takes no further receipts.
      if (so.refundStatus === 'FULL') {
        return { error: 'Cannot add payments to fully refunded orders' }
      }
      if (input.currency !== so.currency) {
        return { error: `Payment currency must match order currency (${so.currency})` }
      }

      const refundId = input.refundId || null
      // o3d-psrx r18 (Codex HIGH 2) — EVERY FIGURE BELOW IS THE STORED `Decimal`, NOT A `Number()` OF
      // IT. `totalForeign` and `Payment.amount` are `Decimal(18, 4)` columns whose range a double
      // cannot hold at four decimals: above 2^39 the spacing between neighbouring doubles is wider
      // than one four-decimal minor unit, so two stored figures a whole unit apart converge on one
      // number. That collapse decided BOTH tests in this block — the over-payment refusal and the
      // coverage test that clears the off-ledger provenance marker — and neither can be recovered
      // afterwards. Prisma hands these over as `Decimal`s already; this is simply not discarding them.
      let payableTotal = toDecimal(so.totalForeign)
      if (refundId) {
        const refund = await tx.salesOrderRefund.findFirst({
          where: { id: refundId, orderId: input.orderId, deletedAt: null }, // a soft-deleted refund takes no payment
          select: { totalForeign: true, paymentState: true },
        })
        if (!refund) return { error: 'Refund not found for this order' }
        // A payment recorded here would post against a credit note that does not exist: a waiting refund is marked paid by settleRefund.
        if (isRefundAwaitingPayment(refund)) return { error: REFUND_AWAITING_PAYMENT_MESSAGE }
        payableTotal = toDecimal(refund.totalForeign)
      }

      const existingPayments = await tx.payment.findMany({
        where: { orderId: input.orderId, refundId },
        select: { amount: true, currency: true },
      })
      // AN ORDER PAID PARTLY WITH STORE CREDIT: its refunds together pay no more money than was paid for it. The rest is store credit.
      if (refundId && countedStoreCredit(so).gt(0)) {
        const money = await readRefundMoneyPaidBack(tx, input.orderId, { refundId, amount: input.amount })
        if (money.gt(toDecimal(so.totalForeign).plus('0.005'))) {
          return { error: `Part of this order was paid with store credit, so no more than ${toDecimal(so.totalForeign).toFixed(2)} ${so.currency} can be paid back in money. Give the rest as store credit.` }
        }
      }

      const totalPaid = existingPayments.reduce<Decimal>((sum, payment) => {
        if (payment.currency !== so.currency) return sum
        return addMoney(sum, payment.amount)
      }, toDecimal(0))
      // `input.amount` is the one operand that is NOT a stored decimal — it is a `number` off the
      // client — so it is read at its own exact decimal value and added exactly, rather than the sum
      // being carried out in the arithmetic that loses the column's precision.
      const requestedAmount = toDecimal(input.amount)
      const totalAfter = addMoney(totalPaid, requestedAmount)
      // AND THE BAND IS DERIVED RATHER THAN A LITERAL, for the reason r17 gave one module over
      // (lib/domain/accounting/paid-coverage.ts). It was `0.0001`, which is EXACTLY one whole minor
      // unit in the two four-decimal currencies `currencyMinorUnits` supports (CLF, UYW) — so in those
      // an over-payment of a full minor unit was admitted by a band that was only ever meant to absorb
      // arithmetic dust. `ledgerAmountEpsilon(null)` is half the FINEST supported minor unit, strictly
      // below one unit in every currency and strictly below the old literal in every currency, so this
      // moves only in the refusing direction — and the dust it was absorbing is gone anyway now that
      // the sum above is exact.
      if (totalAfter.gt(addMoney(payableTotal, ledgerAmountEpsilon(null)))) {
        return { error: `Payment exceeds remaining balance (${so.currency} ${subtractMoney(payableTotal, totalPaid).toFixed(2)})` }
      }

      const paidAt = input.paidAt ? new Date(input.paidAt) : new Date()
      // o3d-q0x56.4 / .16 - THE SETTLEMENT RATE IS RESOLVED BEFORE THE FIRST WRITE, AND A MISSING ONE REFUSES.
      //
      // WHY REFUSE INSTEAD OF "RECORD THE RECEIPT AND HOLD THE FX JOURNAL". The receipt row and the realised-FX
      // journal are computed from the same dated rate, and nothing in this module retries a journal that was
      // not queued (`reportPostingNotQueued` below says "Raise it by hand"). Recording the receipt without the
      // rate would therefore leave a gain/loss that only a person remembering to hand-post it can ever book;
      // refusing leaves the operator with the dialog still open, the money still in the bank, and a one-line
      // fix (add the rate, press save again). Nothing is lost by refusing: the only writes so far in this
      // transaction are the `lockSalesOrder` row lock and reads, and returning here commits none of them
      // (`PaymentTransactionRefusal` is for refusals AFTER writes; there are none yet).
      //
      // ONLY a customer receipt on a foreign-currency order needs it: a refund payment (`refundId`) never
      // produces an FX journal (see the `!input.refundId` guard below), and a base-currency order is 1 because
      // `currency === baseCurrency`, not because anything was missing. A date-only `paidAt` ('YYYY-MM-DD', what
      // the date picker sends) is a business day, so the lookup is as of the END of that day; `paidAt` itself
      // is stored exactly as before.
      let settlementRateToBase: number | null = null
      if (!refundId && so.currency !== baseCurrency) {
        try {
          settlementRateToBase = await resolveSettlementFxRateToBase(tx, {
            currency: so.currency,
            baseCurrency,
            asOf: settlementAsOfFromInput(input.paidAt, paidAt),
          })
          // Rounded to the 8 places the column stores, so the value used for the FX report and the first enqueue IS the stored one that every
          // later enqueue of this receipt reads back (o3d-q0x56.2).
          settlementRateToBase = Math.round(settlementRateToBase * 1e8) / 1e8
        } catch (error) {
          if (isMissingFxRateError(error)) return { error: `Payment not recorded: ${describeFxRefusal(error)}` }
          throw error
        }
      }
      const payment = await tx.payment.create({
        data: {
          orderId: input.orderId,
          refundId,
          amount: input.amount,
          currency: input.currency,
          method: input.method || null,
          reference: input.reference || null,
          // Free text is dropped for an ERASED order (the payment itself still records; the reference is kept for reconciliation).
          notes: await paymentNotesForOrder(tx, input.orderId, input.notes),
          paidAt,
          // whether `paidAt` was an explicit instant or a date-only input (the FX gain/loss report reads a stored midnight by it)
          paidAtExplicitInstant: explicitSettlementInstant(input.paidAt, paidAt),
          // o3d-q0x56.2: stored WITH the receipt; every enqueue of it carries this value and none recalculates. Null for a base-currency
          // receipt and for a refund payment.
          settlementRateToBase,
        },
        // o3d-1xq8: `amount` is selected because the ledger registration below is enqueued from the
        // STORED `Decimal` and not from `input.amount`. The two are normally the same figure, and
        // when they are not it is the stored one that is the receipt.
        select: { id: true, paidAt: true, amount: true },
      })
      // Money recorded as paid on one refund is no longer money the order's other open shop tasks may ask for.
      if (refundId && countedStoreCredit(so).gt(0)) await refreshShopRefundSplits(tx, input.orderId)

      // o3d-psrx — THE RECEIPT AND `paidAt` COMMIT TOGETHER, AND SOMETHING NOW DEPENDS ON THAT.
      //
      // The ledger registration is queued AFTER this transaction commits
      // (`registerInvoicePaymentWithLedger` below), because a receipt is a FACT an operator recorded
      // and must never be rolled back by a queue that declines — the opposite of `markBillPaid`,
      // where the paid transition is an INSTRUCTION and rolling it back is the honest answer
      // (o3d-a3wx). So there IS a window in which IMS holds this order as paid with no registration
      // raised, and the payment poller used to read that as "IMS never told the ledger about a
      // payment here", clear `paidAt`, and raise a chargeback credit note against a sale nobody
      // reversed.
      //
      // The witness that closes it is the `Payment` row this transaction has already written: there
      // is no instant at which a reader can see `paidAt` set and not see the receipt that set it.
      // `unregisteredLocalReceipts` in lib/connectors/xero/invoice-delta.ts is that reader. SPLITTING
      // these two writes across transactions — in either order — reopens the defect.
      //
      // AND THE MARKER IS CLEARED BY COVERAGE, NOT BY THE EXISTENCE OF A RECEIPT (r6, Codex HIGH 2).
      //
      // `unregisteredPaidAt` asserts something about the WHOLE paid balance: "no ledger receipt
      // covers this flag". A £1 receipt on a £100 order hand-marked paid does not make that false —
      // £99 of it is still settled by nothing IMS ever told the ledger about — and this action
      // explicitly permits partial receipts (the guard above rejects only an OVER-payment). Round 5
      // cleared the marker on ANY non-refund receipt, which erased the provenance of the whole
      // balance on the strength of a penny of it, leaving the order with exactly one thing the
      // classifier can see: a single registration for £1. Retire that registration and the order
      // reads NOTHING_REGISTERED — an ADMITTED reversal — and a chargeback credit note is raised
      // against £100 the customer paid.
      //
      // So the same test decides both writes: do the non-refund receipts on this order, THIS ONE
      // INCLUDED, cover its total? That is already the test `becamePaid` applies; it is simply not
      // the only branch that needs it.
      //
      // r7 (Codex HIGH 1): and it is now the test the REVERSAL READER applies too, spelt once in
      // `coversDocumentTotal`. The reader refuses to treat a part-covering registration's absence as a
      // reversal of the whole order while this marker stands, which is only sound while its comparison
      // and this one are the same comparison. See lib/domain/accounting/paid-coverage.ts.
      //
      // r18: `so.totalForeign` and not `payableTotal` — the two differ for a refund receipt, and this
      // question is about the ORDER. Both sides are the stored decimals.
      const coversOrderTotal = !refundId && coversDocumentTotal(totalAfter, toDecimal(so.totalForeign))
      const becamePaid = !so.paidAt && coversOrderTotal
      if (becamePaid) {
        const becamePaidAt = new Date()
        await tx.salesOrder.update({
          where: { id: input.orderId },
          // o3d-psrx r2: NULL — this order is paid on a `Payment` row, which is a receipt the witness
          // above already reads. `unregisteredPaidAt` marks the paid flags that have NO receipt to be
          // read (WooCommerce's `date_paid_gmt`, `markSalesOrderPaid`), and stamping it here would
          // withhold reversals for the one population that is already witnessed. Written explicitly,
          // not omitted: an order marked paid by hand and THEN given a receipt must lose the marker.
          data: { paidAt: becamePaidAt, unregisteredPaidAt: null },
        })
        await recordPaidStateChange(tx, { orderId: input.orderId, previousPaidAt: null, paidAt: becamePaidAt, source: 'add-payment' })
      } else if (coversOrderTotal) {
        // o3d-psrx r5 (Codex HIGH 1) — AND THE ORDER THAT WAS ALREADY PAID LOSES IT TOO.
        //
        // The comment above says "an order marked paid by hand and THEN given a receipt must lose the
        // marker", and the branch it sat in could not do that: `becamePaid` requires `!so.paidAt`, so
        // the one order that is ALREADY paid off-ledger and is now being given a receipt took the
        // other path and kept its marker for ever. That is not a cosmetic leftover. The receipt gets
        // an INVOICE_PAYMENT registration moments later, and the marker it left behind is what the
        // paid-episode fence weighs that registration against — so a paid flag with a real, posted,
        // ledger-visible receipt behind it still answered PAID_WITHOUT_LEDGER_RECEIPT, and a genuine
        // chargeback on it was never recognised. The provenance has to be REPLACED when a receipt is
        // recorded, not only when the receipt is what made the order paid.
        //
        // IN THIS TRANSACTION, beside the `Payment` row, for the reason the note above gives: the
        // receipt and the state that describes it must not be separable by a reader.
        //
        // `updateMany` with the guard rather than `update`: the overwhelming majority of receipts land
        // on orders with no marker at all, and this way those pay a predicate instead of a row write.
        //
        // WHAT A PERMANENTLY PART-COVERED ORDER READS AS, since a rule that withholds needs its
        // steady state stated (r6, corrected in r7). It keeps the marker: while the £1 receipt is
        // unregistered the verdict is RECEIPT_NOT_REGISTERED; while its registration is in flight,
        // REGISTRATION_UNDECIDED; and once that registration posts and binds, the LEDGER decides
        // ABOUT THE PART IT COVERS — its absence is PART_COVERED_OFF_LEDGER and its presence is
        // STILL_HELD, both of which withhold.
        //
        // r6 wrote this paragraph as "the LEDGER decides" full stop, on the strength of the reader
        // consulting the marker only when nothing had posted. That was the r7 finding: the penny's
        // registration posting is exactly what silenced the marker, and a GBP 100 order was charged
        // back when that registration went missing. The withholding is not permanent — the receipt
        // that completes the cover clears the marker here, in this very branch, and the reader's
        // guard stops running.
        await tx.salesOrder.updateMany({
          where: { id: input.orderId, unregisteredPaidAt: { not: null } },
          // `paidAt` is deliberately NOT written here — this order is already paid and re-stamping it
          // would move a settlement date an operator can see. Only the provenance changes.
          data: { unregisteredPaidAt: null },
        })
      }
      // Money on a cancelled order is still recorded: a return case closed as never charged is then wrong.
      if (!refundId) await restageReturnCasesOfOrder(tx, input.orderId, { code: 'order_paid', now: new Date() }, { onlyIfChanged: true })
      return { so, becamePaid, paymentId: payment.id, paidAt: payment.paidAt, paymentAmount: payment.amount, settlementRateToBase, baseCurrency }
    }, STOCK_TX_OPTIONS)
    if ('error' in txResult) return { success: false, error: txResult.error }

    // A cancelled order does not get an invoice number because a late receipt covered it.
    if (txResult.becamePaid && txResult.so.status !== 'CANCELLED') {
      const trigger = await db.setting.findUnique({ where: { key: 'invoice_trigger' } })
      if (trigger?.value === 'on_paid') {
        await generateInvoiceNumber(input.orderId, { skipLog: true })
      } else if (!txResult.so.invoiceNumber) {
        // Re-read invoiceNumber: a concurrent generateInvoiceNumber could have
        // set it between the tx commit and here — avoid a spurious warning.
        const current = await db.salesOrder.findUnique({ where: { id: input.orderId }, select: { invoiceNumber: true } })
        if (shouldWarnPaidWithoutInvoice({ becamePaid: txResult.becamePaid, hasInvoiceNumber: Boolean(current?.invoiceNumber), invoiceTrigger: trigger?.value })) {
          // audit-H2: manual/unset trigger won't generate an invoice — make the
          // receivable/invoice gap loud rather than auto-generating.
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: input.orderId,
            action: 'paid_without_invoice',
            tag: 'sales',
            level: 'WARNING',
            description: `Order ${getSalesOrderReference(txResult.so)} is fully paid but has no invoice (trigger: ${trigger?.value ?? 'manual'}). Generate an invoice to keep the GL receivable and invoice in sync.`,
            metadata: { orderNumber: getSalesOrderReference(txResult.so), invoiceTrigger: trigger?.value ?? null },
          })
        }
      }
    }

    if (txResult.becamePaid) await releasePaidShopOrder(input.orderId)
    revalidatePath(`/sales/${input.orderId}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action: 'payment_added',
      tag: 'sales',
      level: 'INFO',
      description: `Added ${input.currency} ${input.amount.toFixed(2)} payment to order ${getSalesOrderReference(txResult.so)}`,
      metadata: { orderNumber: getSalesOrderReference(txResult.so), amount: input.amount, currency: input.currency, method: input.method },
    })

    // o3d-j625 r5 (review M-12): which books the receipt was registered in, for the FX journal below.
    const registeredFor: { connector: AccountingConnectorId | null } = { connector: null }
    if (!input.refundId) {
      registeredFor.connector = await registerInvoicePaymentWithLedger({
        orderId: input.orderId,
        orderReference: getSalesOrderReference(txResult.so),
        paymentId: txResult.paymentId,
        // o3d-1xq8 (Codex HIGH): the receipt AS STORED, carried through as a `Decimal`. `input.amount`
        // is the double the form sent; `Payment.amount` is the `Decimal(18, 4)` the ledger
        // registration is a record of, and the enqueue is the one place that may convert it.
        amount: toDecimal(txResult.paymentAmount),
        currency: input.currency,
        method: input.method || null,
        reference: input.reference || null,
        paidAt: txResult.paidAt,
        // o3d-q0x56.2: the SAME settlement rate this payment was recorded with (resolved before the first write above, and the one the
        // FX gain/loss report measures against), carried on the queued payment so Xero books the realised FX at IMS's rate. No lookup later.
        settlementRateToBase: txResult.settlementRateToBase,
      })
    }

    if (!input.refundId) {
      try {

        // o3d-j625 r5 (review M-12): FOR THE CONNECTOR THE PAYMENT WAS REGISTERED UNDER, not a second
        // resolution. r4 deferred this as "routed by its own chart, so internally consistent" — a proof of
        // an adjacent property: internally consistent is not "in the same books as the settlement it is
        // about", and the symmetric case (markBillPaid) was fixed in r4. `null` = nothing was registered,
        // and the FX journal then follows the active connector exactly as before.
        const accountingSettings = registeredFor.connector
          ? await getAccountingSettingsFor(registeredFor.connector)
          : await getAccountingSettings()
        const accounts = getRealisedFxAccounts(accountingSettings, 'receivable')
        if (accountingSettings.syncEnabled && accounts && txResult.so.currency !== txResult.baseCurrency && txResult.settlementRateToBase !== null) {
          const realised = computeRealisedFx({
            side: 'receivable',
            amountForeign: input.amount,
            bookedRateToBase: Number(txResult.so.fxRateToBase),
            settlementRateToBase: txResult.settlementRateToBase,
            // Booked base for this payment = the order's stored base prorated by the
            // settled foreign share, so realised FX measures against the real AR
            // carrying value rather than a re-derived figure (cogs-audit scjz.55).
            bookedBase: Number(txResult.so.totalForeign) > 0
              ? multiplyMoney(txResult.so.totalBase, input.amount).div(toDecimal(txResult.so.totalForeign)).toNumber()
              : undefined,
          })
          const lines = buildRealisedFxJournal({
            side: 'receivable',
            gainLossBase: realised.gainLossBase,
            controlAccount: accounts.controlAccount,
            fxGainLossAccount: accounts.fxGainLossAccount,
            description: `Realised FX ${realised.outcome} on payment for ${getSalesOrderReference(txResult.so)}`,
          })
          if (lines.length > 0) {
            const fxEnqueued = await queueAccountingSync({
              type: 'REALISED_FX_JOURNAL',
              referenceType: 'Payment',
              referenceId: txResult.paymentId,
              payload: {
                date: businessDateYmd(txResult.paidAt),
                reference: getSalesOrderReference(txResult.so),
                narration: `Realised FX ${realised.outcome} on customer payment ${getSalesOrderReference(txResult.so)}`,
                lines,
                side: 'receivable',
                amountForeign: input.amount,
                currency: txResult.so.currency,
                bookedRateToBase: Number(txResult.so.fxRateToBase),
                settlementRateToBase: txResult.settlementRateToBase,
                bookedBase: realised.bookedBase,
                settlementBase: realised.settlementBase,
                gainLossBase: realised.gainLossBase,
              },
              idempotencyKey: `realised-fx:payment:${txResult.paymentId}`,
              // o3d-j625: `lines` carries `accounts.controlAccount` and `accounts.fxGainLossAccount`,
              // both read off `accountingSettings` above. The window here is two statements of
              // arithmetic rather than a payload build, and `isFxGainLossJournalSuppressed` re-decides
              // at the enqueue — so the realistic outcome of a flip was "nothing written" rather than a
              // mis-posting. Threaded anyway: it costs one field, and "not currently reachable" is what
              // o3d-i0o6 round 7's check was before it was reached.
              chartConnector: accountingSettings.connector,
            })
            // o3d-j625 r3 (Codex HIGH 1 family): the surrounding `catch` swallows THROWS so a journal
            // problem cannot block a captured payment — which is right, and which is exactly why the
            // RETURNED refusal had to be read here. A refused realised-FX journal produced no throw, no
            // warning and no row: the gain or loss on this payment simply vanished from the books.
            if (postingIsOwed(fxEnqueued)) {
              await reportPostingNotQueued({
                entityType: 'SALES_ORDER',
                entityId: input.orderId,
                action: 'realised_fx_journal_not_queued',
                // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
                kind: 'realised_fx_receipt',
                posting: `the realised FX journal for the payment on ${getSalesOrderReference(txResult.so)}`,
                committed: 'the payment is recorded in IMS',
                remedy:
                  'The realised gain/loss on this settlement is NOT in the ledger. Raise it by hand.',
                outcome: fxEnqueued,
                metadata: { paymentId: txResult.paymentId, chartConnector: accountingSettings.connector },
              })
            }
          }
        }
      } catch (fxError) {
        // FX journal queueing must not block payment capture — but a THROWN failure (the settings read, the build, the enqueue itself)
        // used to vanish here with no row and no warning, so the gain or loss on this payment left the books unseen. The branch above
        // reports a RETURNED decline through the inbox (which needs the enqueue's own posting key, so it cannot be used for a throw
        // that produced no answer); a throw is recorded at ERROR in the activity log, naming what stands and what a human must do.
        // `logActivity` does not throw, so this cannot turn the captured payment into a failure.
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: input.orderId,
          action: 'realised_fx_journal_enqueue_failed',
          tag: 'accounting',
          level: 'ERROR',
          description: withLedgerCheck(
            `NOTHING WAS QUEUED for the realised FX journal on the payment for ${input.orderId}: building or queueing it threw (${fxError instanceof Error ? fxError.message : String(fxError)}). `
            + 'The payment is recorded in IMS, but the realised gain/loss on this settlement is NOT in the ledger and nothing retries it. Raise it by hand.'),
          metadata: { paymentId: txResult.paymentId, error: fxError instanceof Error ? fxError.message : String(fxError) },
        }).catch(() => { /* reporting must not turn a captured payment into a failure */ })
      }
    }
    return { success: true }
  } catch (e) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action: 'payment_added',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to add payment: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

/**
 * o3d-1vuv: a refusal raised from INSIDE a payment transaction.
 *
 * IT MUST THROW, NOT RETURN. Returning from a Prisma interactive transaction COMMITS it — so a
 * refusal that `return`s after the retirement updateMany has already run would leave those
 * registrations CANCELLED while telling the operator nothing was changed: some of a receipt's
 * ledger registrations retired, the receipt itself still there, and no record of the half-write.
 * Throwing is what makes "nothing was changed" true, and the two callers translate it back into
 * their own typed refusal at the boundary.
 */
class PaymentTransactionRefusal extends Error {
  constructor(readonly code: string, message: string, readonly assertableRegistrationIds?: string[]) {
    super(message)
    this.name = 'PaymentTransactionRefusal'
  }
}

/**
 * The INVOICE_PAYMENT registrations that NAME this receipt.
 *
 * o3d-1vuv: the query deliberately admits a row in ANY status that carries a document id, not just
 * the live ones. The remote call is made BEFORE the result is written back (o3d-ju8t), so a FAILED
 * registration can sit in front of a real payment in the ledger — and post evidence outranks status
 * everywhere else in this codebase, so it must here too.
 *
 * AND IT ADMITS FAILED ROWS THAT CARRY NO DOCUMENT ID. Those are the ones the previous version could
 * not see, and not seeing them was the whole defect: the splitter classifies what it is given, so a
 * status the query omits is silently classified as "no registration exists" — the permissive answer.
 * The status list therefore comes from READABLE_REGISTRATION_STATUSES, alongside the classification
 * it feeds, so the two cannot drift apart again.
 *
 * Matching is by the payload's own paymentId and never by amount: an imported paid order carries a
 * perfectly legitimate INVOICE_PAYMENT with no local Payment row behind it, and a row that names no
 * payment is nobody's to retract (Codex, PR #582 round 2).
 */
async function readPaymentRegistrations(
  client: Pick<typeof db, 'accountingSyncLog' | '$queryRaw'>,
  orderId: string,
  paymentId: string,
): Promise<PaymentRegistrationRow[]> {
  const rows = await client.accountingSyncLog.findMany({
    where: {
      type: PAYMENT_REGISTRATION_TYPE,
      referenceType: 'SalesOrder',
      referenceId: orderId,
      OR: [
        { status: { in: [...READABLE_REGISTRATION_STATUSES] } },
        { externalTransactionId: { not: null } },
        // o3d-f709 / M15 (C1): THE ROWS AN OPERATOR SETTLED NOT_POSTED, and every other CANCELLED row
        // that proves nothing. They carry no document id and are not in a readable status, so this
        // read never saw them - and `registrationLedgerStanding` now answers UNDECIDED for the
        // asserted one, which is a verdict that only exists for rows that are READ. The classifier,
        // not this query, decides which of them matter; reading more is the safe direction.
        UNPROVEN_CANCELLED_WHERE,
      ],
    },
    // o3d-anu8: settlementBasis, because a CANCELLED row carrying a document id is written by TWO
    // things — a VERIFIED reversal (buildVerifiedReversalData, Xero said DELETED) and an operator
    // asserting the document exists on a cancelled sale. This column is the only difference between
    // them, and `registrationLedgerStanding` draws opposite conclusions from the two.
    // o3d-f709: abandonedBeforeRemoteCall, because a CANCELLED row carrying a document id is written
    // by THREE things, not two — the third is the cross-connector orphan sweep, which stamps this
    // column `true` over a row it proved nothing about beyond its PENDING status, and a posted row
    // sits at PENDING whenever follow-up work has failed. It is REQUIRED on PaymentRegistrationRow,
    // so omitting it here is a compile error rather than a silently permissive delete.
    select: {
      id: true, connector: true, status: true, externalTransactionId: true, settlementBasis: true,
      abandonedBeforeRemoteCall: true, attemptRevision: true, remoteAttemptedAt: true, attemptStampingCustodyAt: true, payload: true,
    },
  })
  const registrations = rows
    .filter((row) => payloadPaymentId(row.payload) === paymentId)
    .map(({ id, connector, status, externalTransactionId, settlementBasis, abandonedBeforeRemoteCall, attemptRevision, remoteAttemptedAt, attemptStampingCustodyAt }) => (
      { id, connector, status, externalTransactionId, settlementBasis, abandonedBeforeRemoteCall, attemptRevision, remoteAttemptedAt, attemptStampingCustodyAt }
    ))
  // THE DURABLE SHADOW. A shadowed payment leaves a CANCELLED / HELD_SHADOW sync row that retention deletes, and the record in
  // `outbound_shadow_writes` outlives it. The incumbent that owns the registration may have posted it, so the payment must not read as
  // unregistered once the row is gone: a shadow recorded for this payment is read as the same UNDECIDED registration the row was. Skipped
  // when a real shadow row for the payment is already present (it blocks on its own account). A client that cannot ask THROWS.
  if (!registrations.some((row) => isShadowedObligation(row))) {
    const durable = await findDurableShadowRecords(client, 'xero', [{
      subjectType: 'SalesOrder',
      exactIds: [orderId],
      summaryEquals: { type: PAYMENT_REGISTRATION_TYPE, paymentId },
    }])
    for (const record of durable) {
      registrations.push({
        id: `shadow:${record.id}`,
        connector: 'xero',
        status: 'CANCELLED',
        externalTransactionId: null,
        settlementBasis: HELD_SHADOW_SETTLEMENT_BASIS,
        abandonedBeforeRemoteCall: true,
        attemptRevision: 0,
        remoteAttemptedAt: null,
        attemptStampingCustodyAt: null,
      })
    }
  }
  return registrations
}

/**
 * RETIRE QUEUED PAYMENT REGISTRATIONS THAT WERE NEVER SENT, and record the proof in the same UPDATE.
 *
 * The compare-and-swap names every fact the pre-call stamp rests on: PENDING (queued, not claimed or finished),
 * attemptRevision 0 (a claim mints revision >= 1, so nobody ever held it), no document id. A row that fails any of
 * them does not match, the count falls short and the caller aborts the whole transaction. `ledgerStanding` then
 * reads what this writes PROVEN_NOT_POSTED (truth-table row 8) instead of UNKNOWN, which is what lets
 * `registrationLedgerStanding` agree with it. The sibling writers that stamp are the orphan sweep, the BILL_PAYMENT
 * supersession and the sale-cancel sweep.
 */
async function retireUnsentRegistrations(tx: Prisma.TransactionClient, ids: readonly string[]): Promise<{ count: number }> {
  return tx.accountingSyncLog.updateMany({
    where: {
      id: { in: [...ids] },
      status: { in: [...RETIRABLE_REGISTRATION_STATUSES] },
      attemptRevision: UNCLAIMED_ATTEMPT_REVISION,
      externalTransactionId: null,
      // Revision 0 alone is not proof (legacy rows, revivals): the canonical never-attempted record as well.
      ...ATTEMPT_PROVEN_NEVER_MADE_WHERE,
    },
    data: { status: 'CANCELLED', errorMessage: 'Retired: the local payment it registered was deleted.', abandonedBeforeRemoteCall: true },
  })
}

/**
 * Remove the Payment row and settle paidAt. ONE implementation, shared by the ordinary delete and by
 * the verified ledger reversal, so the two cannot disagree about when an order stops being paid.
 */
async function removePaymentAndSettlePaidAt(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string
    orderId: string
    refundId: string | null
    currency: string
    // r18: the stored `Decimal`, declared as one. It was `unknown`, which is what let a `Number(...)`
    // of it look like a reading rather than a conversion.
    totalForeign: DecimalInput
    paidAt: Date | null
  },
): Promise<boolean> {
  await tx.payment.delete({ where: { id: input.paymentId } })
  if (input.refundId) {
    // That money is no longer known to be paid: what the order's other open shop tasks may ask for in money follows.
    await refreshShopRefundSplits(tx, input.orderId)
    return false
  }
  const remainingPayments = await tx.payment.findMany({
    where: { orderId: input.orderId, refundId: null },
    select: { amount: true, currency: true },
  })
  // r18 (Codex HIGH 2): summed as `Decimal`s straight off the `Decimal(18, 4)` column, for the reason
  // stated at `addPayment`'s own summation — a `Number()` here collapses two stored amounts a whole
  // minor unit apart, and this sum decides whether `paidAt` survives the removal.
  const totalPaid = remainingPayments.reduce<Decimal>((sum, p) => {
    if (p.currency !== input.currency) return sum
    return addMoney(sum, p.amount)
  }, toDecimal(0))
  // r7 (Codex HIGH 1): the same spelling `addPayment` clears the marker on and the same spelling the
  // reversal reader's coverage guard asks. See lib/domain/accounting/paid-coverage.ts.
  const stillFullyPaid = coversDocumentTotal(totalPaid, toDecimal(input.totalForeign))
  // Only a genuine paid → not-paid transition is a mismatch. An order that was never fully paid
  // (e.g. shipped on credit terms) isn't flagged just because a partial payment was removed.
  const becameUnpaid = input.paidAt !== null && !stillFullyPaid
  if (!stillFullyPaid) await appendShortfallCleared(tx, input.orderId)
  await tx.salesOrder.update({
    where: { id: input.orderId },
    data: {
      paidAt: stillFullyPaid ? undefined : null,
      // o3d-cdhl: the shortfall describes the paid state that is being cleared.
      ...(stillFullyPaid ? {} : { paymentRemovedForeign: null, paymentRemovedAt: null }),
      // o3d-psrx r2: the provenance follows `paidAt` exactly — cleared when the flag is cleared, left
      // alone when the remaining receipts still settle the order. A marker outliving the flag it
      // describes would withhold the next reversal on evidence that no longer exists.
      unregisteredPaidAt: stillFullyPaid ? undefined : null,
    },
  })
  if (!stillFullyPaid) await recordPaidStateChange(tx, { orderId: input.orderId, previousPaidAt: input.paidAt, paidAt: null, source: 'delete-payment' })
  await restageReturnCasesOfOrder(tx, input.orderId, { code: 'order_payment_removed', now: new Date() }, { onlyIfChanged: true })
  return becameUnpaid
}

/** `assertableRegistrationIds`: retired registrations an ADMIN may assert never existed in the ledger (o3d-5fx28); set only on the undecided refusal. */
export type DeletePaymentResult = { success: boolean; error?: string; code?: PaymentDeleteRefusalCode; assertableRegistrationIds?: string[] }

/**
 * Delete a locally-recorded receipt — and REFUSE while the accounting system still holds a payment
 * for it (o3d-1vuv).
 *
 * WHAT CHANGED, AND WHY IT IS A REFUSAL RATHER THAN A LOUDER WARNING.
 *
 * This used to succeed whatever state the INVOICE_PAYMENT registration was in: it deleted the local
 * Payment, cleared paidAt, and logged `payment_external_reversal_required` — a WARNING asking
 * somebody to reverse the payment in the connector by hand. The ledger went on showing the invoice
 * settled. PR #582 made that visible as LEDGER_UNMATCHED; visible is not resolved, and a wrong
 * figure in a real ledger is worse than a refusal.
 *
 * THE REFUSAL HAS A REMEDY, which is the part that was missing: reverseLedgerPayment below, which
 * confirms with the accounting system that the payment really is gone before removing anything here.
 *
 * THE CHECK MOVED INSIDE THE TRANSACTION, and that is not cosmetic. The registration read and the
 * retirement used to happen AFTER the Payment was already deleted, so a worker claiming the queued
 * row in that window left the receipt deleted and the payment posting — the previous code could only
 * report that afterwards. Now the retirement is compare-and-swapped in the SAME transaction as the
 * delete, so a claim in the window ABORTS the delete instead of stranding a posted payment.
 */
export async function deletePayment(paymentId: string, orderId: string): Promise<DeletePaymentResult> {
  try {
    await requirePermission('sales.refund')
    const txResult = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      const so = await tx.salesOrder.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          orderNumber: true,
          externalOrderNumber: true,
          currency: true,
          totalForeign: true,
          status: true,
          paidAt: true,
        },
      })
      if (!so) return { error: 'Order not found' }
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        select: { orderId: true, refundId: true, amount: true, currency: true },
      })
      if (!payment || payment.orderId !== orderId) {
        return { error: 'Payment not found for this order' }
      }

      // A refund payment settles a CREDIT NOTE, not this invoice, and is registered by a different
      // path — so it has no INVOICE_PAYMENT registration to hold it back.
      if (!payment.refundId) {
        const registrations = await readPaymentRegistrations(tx, orderId, paymentId)
        const { retirable, ledgerHold, undecided } = splitPaymentRegistrations(registrations)
        if (ledgerHold.length > 0) {
          const refusal = describeLedgerHoldRefusal(ledgerHold, getSalesOrderReference(so))
          throw new PaymentTransactionRefusal(refusal.code, refusal.message)
        }
        // AFTER the ledger hold, because a row that names a document is the more useful thing to
        // report: it tells the operator which payment to go and look at. An undecided attempt names
        // none, and refuses on its own account — a FAILED registration is not proof that nothing was
        // posted, and this is the delete that used to go through on exactly that assumption.
        if (undecided.length > 0) {
          const refusal = describeAttemptUndecidedRefusal(undecided, getSalesOrderReference(so))
          throw new PaymentTransactionRefusal(refusal.code, refusal.message, undecided.filter((row) => row.status === 'CANCELLED' && !hasPostEvidence(row) && (row.settlementBasis ?? null) === null && row.abandonedBeforeRemoteCall !== true).map((row) => row.id))
        }
        if (retirable.length > 0) {
          // CANCELLED rather than deleted, because that is the retirement the processor already
          // understands — it re-reads the live status after claiming and treats CANCELLED as an
          // intentional no-op — and it leaves the audit trail intact.
          const retired = await retireUnsentRegistrations(tx, retirable.map((row) => row.id))
          // A row that did NOT transition was claimed by a worker between the read and this write, so
          // it may be posting right now. Abort — the whole transaction rolls back and the receipt
          // stays. This is the window the old post-transaction retirement could only report on.
          if (retired.count !== retirable.length) {
            // THROWN, so the rows that DID transition roll back with it. Returning here would commit
            // a partial retirement under a message that says nothing was changed.
            throw new PaymentTransactionRefusal(REGISTRATION_IN_FLIGHT_REFUSAL.code, REGISTRATION_IN_FLIGHT_REFUSAL.message)
          }
        }
      }

      const becameUnpaid = await removePaymentAndSettlePaidAt(tx, {
        paymentId,
        orderId,
        refundId: payment.refundId,
        currency: so.currency,
        totalForeign: so.totalForeign,
        paidAt: so.paidAt,
      })
      return { so, becameUnpaid }
    }, STOCK_TX_OPTIONS)
    if ('error' in txResult) return { success: false, error: txResult.error }
    revalidatePath(`/sales/${orderId}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'payment_deleted',
      tag: 'sales',
      level: 'INFO',
      description: `Deleted payment from order ${getSalesOrderReference(txResult.so)}`,
      metadata: { orderNumber: getSalesOrderReference(txResult.so), paymentId },
    })
    // audit-M-o2c: deleting the last payment clears paidAt but does not revert
    // status — flag the mismatch when the order has already advanced past
    // payment (shipped/completed) so it doesn't sit silently unpaid-but-shipped.
    if (isPaymentStatusMismatch(txResult.so.status, txResult.becameUnpaid)) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'payment_status_mismatch',
        tag: 'sales',
        level: 'WARNING',
        description: `Order ${getSalesOrderReference(txResult.so)} is ${txResult.so.status} but is no longer fully paid after deleting a payment. Review whether the status should be reverted.`,
        metadata: { orderNumber: getSalesOrderReference(txResult.so), status: txResult.so.status, paymentId },
      })
    }
    return { success: true }
  } catch (e) {
    // A refusal is a decision, not a fault: it must not be logged as an ERROR and must keep its code.
    if (e instanceof PaymentTransactionRefusal) {
      return { success: false, error: e.message, code: e.code as PaymentDeleteRefusalCode, ...(e.assertableRegistrationIds && e.assertableRegistrationIds.length > 0 ? { assertableRegistrationIds: e.assertableRegistrationIds } : {}) }
    }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'payment_deleted',
      tag: 'sales',
      level: 'ERROR',
      description: `Failed to delete payment: ${String(e)}`,
      metadata: null,
    })
    return { success: false, error: String(e) }
  }
}

export type ReverseLedgerPaymentResult =
  | { success: true }
  | { success: false; error: string; code: LedgerReversalRefusalCode }
  | FreshAuthFailureResult

/**
 * o3d-1vuv — THE REVERSAL PATH the warning used to stand in for.
 *
 * WHAT THE OPERATOR DOES, AND WHAT THIS ASSERTS ON THEIR BEHALF: nothing. They reverse the payment
 * in the accounting system — where the authority over that ledger lives, and where the reversal may
 * need a date, an unallocation or a bank-rec decision IMS has no business making — and then ask IMS
 * to let the local receipt go. IMS does NOT take their word for it. It ASKS XERO whether that
 * payment is really gone, and refuses BY NAME when the answer is anything but DELETED.
 *
 * WHY VERIFICATION IS NOT OPTIONAL HERE, unlike the operator assertions elsewhere in this codebase.
 * settlementStatus reads a PENDING/PROCESSING/SYNCED registration as "the ledger holds a payment"
 * and CANCELLED as holding nothing. Retiring the row on an unchecked claim would turn a real
 * LEDGER_UNMATCHED discrepancy into a plain, undiscrepant UNPAID — it would delete the ALARM rather
 * than the cause, and a mistaken claim would then never be contradicted by anything. An assertion is
 * only acceptable where the fact cannot be computed, and this one can: the row already carries the
 * Xero PaymentID, and one GET settles it.
 *
 * WHAT IS DELIBERATELY NOT BUILT HERE. IMS does not perform the reversal itself (the issue's option
 * 2). That is a WRITE to the ledger and belongs with the connector's own posting machinery in
 * lib/connectors/xero/sync-processor.ts and lib/domain/accounting/payment-reversal.ts — both of
 * which branch o3d-batch-payidx is rewriting — so building it here would collide with that work
 * rather than complement it. This is the read-only half, which needs none of it and is complete on
 * its own: the operator can always finish the job, and IMS never destroys local state on an
 * unchecked claim.
 *
 * `assertedPaymentReference` — THE UNDECIDED ATTEMPT'S WAY OUT (Codex round 2, finding 3).
 *
 * A FAILED registration naming no document refuses the delete, and round 1 offered the operator two
 * branches: retry it, or "if a payment IS there, reverse it and delete this receipt". The second
 * branch was a circle. Reversing a payment in Xero changes nothing about a row that names no
 * document, so the delete refused again, with the same words, and there was nowhere else to go.
 *
 * The missing fact is small and the operator is holding it: WHICH payment. So they may name it, and
 * naming it settles nothing on its own — IMS asks Xero about that payment AND about the invoice it
 * claims to be on, and requires FIVE things of the answers before any local row is touched: the
 * payment is on THIS order's ledger invoice; that invoice is denominated in THIS receipt's currency,
 * so the figures on either side are quantities of the same money; it is for THIS receipt's amount,
 * exactly; it is DELETED; and no payment for that same amount is STILL STANDING on the invoice. A
 * mistyped reference, a payment from another invoice, an invoice in another currency, a payment that
 * is still standing, a second payment of the same value: each refused by its own name. The operator
 * supplies the question; the ledger still supplies the answer. Exactly the division
 * `recoverRefundSyncPark` draws in app/actions/sync-exceptions.ts, and the opposite of accepting
 * "I reversed it".
 */
export async function reverseLedgerPayment(
  paymentId: string,
  orderId: string,
  assertedPaymentReference?: string,
): Promise<ReverseLedgerPaymentResult> {
  try {
    // FRESH permission, unlike deletePayment's plain one. Deleting a receipt the ledger does not hold
    // is an ordinary correction; retiring a registration for a document that DID post is a statement
    // about a ledger, so it takes a session re-verified in the last 15 minutes.
    const session = await requireFreshPermission('sales.refund')

    const asserted = normalizeAssertedPaymentReference(assertedPaymentReference)

    const payment = await db.payment.findUnique({
      where: { id: paymentId },
      // `currency` because `amount` is denominated in it: an amount without its unit cannot be
      // compared with anything the ledger says, and comparing it anyway is Codex round 5's finding.
      select: { orderId: true, refundId: true, amount: true, currency: true },
    })
    if (!payment || payment.orderId !== orderId) {
      return { success: false, code: 'payment_missing', error: 'That receipt no longer exists on this order, so nothing was changed.' }
    }
    if (payment.refundId) {
      return { success: false, code: NO_LEDGER_HOLD_REFUSAL.code, error: NO_LEDGER_HOLD_REFUSAL.message }
    }
    const orderForReference = await db.salesOrder.findUnique({
      where: { id: orderId },
      select: { id: true, orderNumber: true, externalOrderNumber: true, accountingInvoiceId: true },
    })
    if (!orderForReference) {
      return { success: false, code: 'payment_missing', error: 'That order no longer exists, so nothing was changed.' }
    }

    const registrations = await readPaymentRegistrations(db, orderId, paymentId)
    const { retirable, ledgerHold, undecided } = splitPaymentRegistrations(registrations)
    // BEFORE the empty-hold check, and that order is the point. An undecided attempt puts nothing in
    // `ledgerHold`, so checking emptiness first would answer "the accounting system does not hold a
    // payment for this receipt" — a confident statement of exactly the fact nobody knows — and send
    // the operator back to the ordinary delete, which now refuses. Two contradictory answers to one
    // question is worse than either of them.
    //
    // What CAN resolve it is a payment reference the operator read off the invoice. Without one there
    // is still nothing to look up, so the refusal stands exactly as before.
    const assertedUndecided: PaymentRegistrationRow[] = []
    if (undecided.length > 0) {
      if (!asserted) {
        return { success: false, code: UNDECIDED_ATTEMPT_REVERSAL_REFUSAL.code, error: UNDECIDED_ATTEMPT_REVERSAL_REFUSAL.message }
      }
      // ONE reference cannot speak for two attempts, and guessing which it belongs to would retire a
      // row on evidence about a different one.
      if (undecided.length > 1) {
        return { success: false, code: UNDECIDED_ATTEMPTS_AMBIGUOUS_REFUSAL.code, error: UNDECIDED_ATTEMPTS_AMBIGUOUS_REFUSAL.message }
      }
      assertedUndecided.push(...undecided)
    }
    if (ledgerHold.length === 0 && assertedUndecided.length === 0) {
      return { success: false, code: NO_LEDGER_HOLD_REFUSAL.code, error: NO_LEDGER_HOLD_REFUSAL.message }
    }
    const unsupported = [...ledgerHold, ...assertedUndecided].find((row) => !(VERIFIABLE_REVERSAL_CONNECTORS as readonly string[]).includes(row.connector))
    if (unsupported) {
      const refusal = refuseUnverifiableConnector(unsupported.connector)
      return { success: false, code: refusal.code, error: refusal.message }
    }
    // A claimed registration with no document id yet: IMS asked the ledger to take this payment and
    // has not learned what happened. There is nothing to look up, so there is nothing to confirm.
    if (ledgerHold.some((row) => !hasPostEvidence(row))) {
      return { success: false, code: UNVERIFIABLE_IN_FLIGHT_REFUSAL.code, error: UNVERIFIABLE_IN_FLIGHT_REFUSAL.message }
    }

    // ASK THE LEDGER. Outside any transaction — a network call inside one holds row locks for the
    // duration of somebody else's outage.
    for (const row of ledgerHold) {
      const externalId = (row.externalTransactionId ?? '').trim()
      const response = await xeroGet<{ Payments?: Array<{ PaymentID?: string; Status?: string }> }>(
        `Payments/${encodeURIComponent(externalId)}`,
      )
      if (!response.ok) {
        const refusal = refuseLedgerLookupFailure(externalId, response.error)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      // o3d-h9pb: bound to the payment asked for. An unreadable answer is UNKNOWN and refuses as a
      // failed lookup; it is never read as "reversed" and never as a status of its own.
      const heldPayment = readSingleXeroDocument<{ PaymentID?: string; Status?: string }>(
        response.data, 'Payments', 'PaymentID', externalId)
      if (heldPayment.status === 'unreadable') {
        const refusal = refuseLedgerLookupFailure(externalId, heldPayment.reason)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      const ledgerStatus = heldPayment.document.Status
      if (!isReversedInLedger(ledgerStatus)) {
        const refusal = refuseLedgerStillHolds(externalId, ledgerStatus ?? 'unknown')
        return { success: false, code: refusal.code, error: refusal.message }
      }
    }

    // AND ASK ABOUT THE PAYMENT THE OPERATOR NAMED. Same GET, a heavier burden of proof: the rows
    // above were checked against a document id IMS WROTE DOWN ITSELF when the ledger returned it,
    // and this one is checked against a reference a human typed. So the answer has to establish that
    // the payment is the right one before it can establish that it is gone — anything less and the
    // remedy becomes a way to delete a receipt by naming any deleted payment in the tenant.
    const assertedReference = assertedUndecided.length > 0 ? asserted : null
    if (assertedReference) {
      const orderReference = getSalesOrderReference(orderForReference)
      // WITHOUT A LEDGER INVOICE THERE IS NOTHING TO ATTRIBUTE THE PAYMENT TO. Refused rather than
      // waved through: "it is deleted" is not evidence about THIS receipt unless it was on THIS
      // document, and an unposted invoice cannot have carried it.
      if (!orderForReference.accountingInvoiceId) {
        const refusal = refuseAssertedPaymentUnattributable(orderReference)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      const ledgerInvoiceId = orderForReference.accountingInvoiceId
      const response = await xeroGet<{
        Payments?: Array<{ PaymentID?: string; Status?: string; Amount?: number; Invoice?: { InvoiceID?: string; CurrencyCode?: string } }>
      }>(`Payments/${encodeURIComponent(assertedReference)}`)
      if (!response.ok) {
        const refusal = refuseLedgerLookupFailure(assertedReference, response.error)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      // o3d-h9pb: bound to the reference the operator typed — a different payment of the same value
      // must not stand in for it. Unreadable is UNKNOWN: refused as a failed lookup.
      const foundRead = readSingleXeroDocument<{ PaymentID?: string; Status?: string; Amount?: number; Invoice?: { InvoiceID?: string; CurrencyCode?: string } }>(
        response.data, 'Payments', 'PaymentID', assertedReference)
      if (foundRead.status === 'unreadable') {
        const refusal = refuseLedgerLookupFailure(assertedReference, `the accounting system did not return exactly the payment with that reference (${foundRead.reason})`)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      const found = foundRead.document
      // FACT ONE: it is on this order's invoice.
      const invoiceId = found.Invoice?.InvoiceID ?? null
      if (!sameLedgerIdentifier(invoiceId, orderForReference.accountingInvoiceId)) {
        const refusal = refuseAssertedPaymentNotOnInvoice(assertedReference, orderReference, invoiceId)
        return { success: false, code: refusal.code, error: refusal.message }
      }

      // WHAT IMS ITSELF HOLDS, read before the ledger is troubled a second time. Both are facts about
      // the local receipt, both can be unreadable, and neither is a question for Xero — so a receipt
      // IMS cannot state the currency or the amount of refuses here, with the invoice never asked.
      const receiptCurrency = canonicalCurrencyCode(payment.currency)
      if (receiptCurrency === null) {
        const refusal = refuseLedgerLookupFailure(assertedReference, 'IMS cannot read this receipt\'s own currency, so no ledger amount can be matched to it')
        return { success: false, code: refusal.code, error: refusal.message }
      }
      const receiptAmount = canonicalLedgerAmount(payment.amount)
      if (receiptAmount === null) {
        const refusal = refuseLedgerLookupFailure(assertedReference, 'IMS cannot read this receipt\'s own amount as a plain decimal, so no payment can be matched to it')
        return { success: false, code: refusal.code, error: refusal.message }
      }

      // THE INVOICE ITSELF, read once and used for the two facts that need it: WHAT UNIT this money is
      // in, and WHAT IS STILL STANDING on the document. Read BEFORE any number is compared — round 4
      // compared amounts first and asked the invoice afterwards, which meant the only comparison on the
      // path ran before anything had established that the two sides were even denominated alike.
      //
      // ONE EXTRA REQUEST, on the asserted path only. The rows IMS wrote document ids for never come
      // through here: their id was recorded by the processor from Xero's own response, so there is
      // nothing to disambiguate. This is the price of accepting an id a human typed.
      const invoiceResponse = await xeroGet<{
        Invoices?: Array<{ InvoiceID?: string; CurrencyCode?: string; Payments?: Array<{ PaymentID?: string; Amount?: number }> }>
      }>(`Invoices/${encodeURIComponent(ledgerInvoiceId)}`)
      if (!invoiceResponse.ok) {
        const refusal = refuseLedgerLookupFailure(ledgerInvoiceId, invoiceResponse.error)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      // o3d-h9pb: bound to the invoice asked for; a different invoice's payment list would otherwise
      // answer "nothing is standing here". Unreadable is UNKNOWN: refused below as before.
      const ledgerInvoiceRead = readSingleXeroDocument<{ InvoiceID?: string; CurrencyCode?: string; Payments?: Array<{ PaymentID?: string; Amount?: number }> }>(
        invoiceResponse.data, 'Invoices', 'InvoiceID', ledgerInvoiceId)
      const ledgerInvoice = ledgerInvoiceRead.status === 'found' ? ledgerInvoiceRead.document : undefined
      const standingPayments = ledgerInvoice?.Payments
      // An invoice with nothing on it answers with an EMPTY LIST; a response with no list at all is a
      // question unanswered, and is refused rather than read as "nothing is standing there".
      if (!ledgerInvoice || !Array.isArray(standingPayments)) {
        const refusal = refuseLedgerLookupFailure(
          ledgerInvoiceId,
          'the accounting system did not list the payments standing on that invoice, so IMS cannot tell whether one for this receipt\'s amount is still on it',
        )
        return { success: false, code: refusal.code, error: refusal.message }
      }

      // FACT TWO: EVERY AMOUNT BELOW IS IN THE SAME UNIT AS THIS RECEIPT.
      //
      // Codex round 5's second finding, and the branch's own flag from round 4: comparing two decimal
      // strings says nothing about whether they are the same MONEY. 100 GBP and 100 EUR are the same
      // number. A Xero payment carries no currency of its own — it is denominated in ITS INVOICE'S
      // currency, which is why the invoice is the thing asked — and `payments.amount` is denominated
      // in `payments.currency`. When those two disagree, the exact comparison below is comparing
      // quantities of different things, and the standing-payment fact after it is doing the same.
      //
      // Refused rather than converted. IMS has an FX rate and could turn one into the other, but a
      // converted amount is an ESTIMATE, and an estimate is exactly what an exact comparison was
      // introduced to eliminate. A receipt whose currency does not match its invoice is a defect in
      // one of the two records, and the remedy is to correct it, not to reconcile around it.
      const invoiceCurrency = canonicalCurrencyCode(ledgerInvoice.CurrencyCode)
      if (invoiceCurrency === null) {
        const refusal = refuseLedgerLookupFailure(
          ledgerInvoiceId,
          'the accounting system did not say what currency that invoice is in, so IMS cannot tell whether the payment on it is in this receipt\'s currency',
        )
        return { success: false, code: refusal.code, error: refusal.message }
      }
      if (invoiceCurrency !== receiptCurrency) {
        const refusal = refuseAssertedPaymentCurrencyMismatch(assertedReference, orderReference, invoiceCurrency, receiptCurrency)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      // AND THE PAYMENT'S OWN ACCOUNT OF ITS INVOICE, where the response gives one. It is the same
      // document, so it can only agree; a ledger that contradicts itself about the denomination of
      // this money is not a basis for deleting a receipt either. Absent, it is simply not asked — a
      // nested object that omits the field states nothing, and treating silence as disagreement would
      // make the whole remedy unreachable.
      const paymentInvoiceCurrency = canonicalCurrencyCode(found.Invoice?.CurrencyCode)
      if (paymentInvoiceCurrency !== null && paymentInvoiceCurrency !== receiptCurrency) {
        const refusal = refuseAssertedPaymentCurrencyMismatch(assertedReference, orderReference, paymentInvoiceCurrency, receiptCurrency)
        return { success: false, code: refusal.code, error: refusal.message }
      }

      // FACT THREE: it is for this receipt's amount — EXACTLY, and not within a tolerance.
      //
      // A tolerance was Codex round 3's second finding and it deserved it: `|ledger - receipt| <= 0.005`
      // admits a payment that is not even the same value, on the one path whose output deletes a
      // receipt. Both sides are reduced to canonical decimal text instead, so `100`, `100.00` and the
      // stored `Decimal(18, 4)` compare equal while `100.005` does not, and an amount neither side can
      // state as a plain decimal is refused rather than coerced into a comparison.
      //
      // AND THE AMOUNT IS A FILTER, NOT AN IDENTIFIER. Equality here only rules candidates OUT; FACT
      // FIVE is what stops a DIFFERENT payment of the same value from standing in for this receipt's.
      const ledgerAmount = canonicalLedgerAmount(found.Amount)
      if (ledgerAmount === null) {
        const refusal = refuseLedgerLookupFailure(assertedReference, 'the accounting system reported no amount for that payment, so it cannot be matched to this receipt')
        return { success: false, code: refusal.code, error: refusal.message }
      }
      if (ledgerAmount !== receiptAmount) {
        const refusal = refuseAssertedPaymentAmountMismatch(assertedReference, ledgerAmount, receiptAmount)
        return { success: false, code: refusal.code, error: refusal.message }
      }
      // FACT FOUR: it really is gone — the same test the checkable rows face, and the reason this is
      // a verification rather than an acceptance of "I have reversed it".
      if (!isReversedInLedger(found.Status)) {
        const refusal = refuseLedgerStillHolds(assertedReference, found.Status ?? 'unknown')
        return { success: false, code: refusal.code, error: refusal.message }
      }

      // FACT FIVE: NOTHING THIS PAYMENT COULD BE CONFUSED WITH IS STILL STANDING ON THE INVOICE.
      //
      // Facts one to four are all satisfied by ANY deleted payment of this value on this invoice —
      // including one that has nothing to do with this receipt. The case that costs money is exactly
      // one shape: this receipt's own payment is STILL on the invoice, the operator names a different
      // deleted payment of the same value, and IMS retires the registration and deletes the receipt
      // while the ledger goes on showing the invoice settled. Nothing local is then left to contradict
      // it, which is the state o3d-1vuv exists to make unreachable.
      //
      // That shape is visible from the invoice, so the invoice was asked. Any standing payment for this
      // receipt's amount refuses — IMS cannot tell which of the two the reference describes, and the
      // amount is the only thing it had to tell them apart with. Those amounts are in the invoice's
      // currency, which FACT TWO has already required to be this receipt's, so the comparison is
      // between two quantities of the same money.
      for (const standing of standingPayments) {
        const standingId = typeof standing?.PaymentID === 'string' ? standing.PaymentID : ''
        // The named payment itself, still listed as standing on the invoice. It contradicts the
        // DELETED status read moments ago, and the contradiction is resolved in the ledger's favour:
        // reported by the same name as any other payment the ledger still holds.
        if (sameLedgerIdentifier(standingId, assertedReference)) {
          const refusal = refuseLedgerStillHolds(assertedReference, 'still listed on that invoice')
          return { success: false, code: refusal.code, error: refusal.message }
        }
        const standingAmount = canonicalLedgerAmount(standing?.Amount)
        if (standingAmount === null) {
          const refusal = refuseLedgerLookupFailure(
            ledgerInvoiceId,
            `a payment still on that invoice${standingId ? ` (${standingId})` : ''} carries no readable amount, so IMS cannot rule out that it is the one this receipt created`,
          )
          return { success: false, code: refusal.code, error: refusal.message }
        }
        if (standingAmount === receiptAmount) {
          const refusal = refuseAssertedPaymentStillOnInvoice(assertedReference, orderReference, standingId, receiptAmount)
          return { success: false, code: refusal.code, error: refusal.message }
        }
      }
    }

    const now = new Date()
    const note = ledgerReversalNote(ledgerHold.map((row) => row.externalTransactionId ?? ''), now)

    const outcome = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      const so = await tx.salesOrder.findUnique({
        where: { id: orderId },
        select: { id: true, orderNumber: true, externalOrderNumber: true, currency: true, totalForeign: true, status: true, paidAt: true },
      })
      if (!so) throw new PaymentTransactionRefusal('payment_missing', 'Order not found')
      const stillRecorded = await tx.payment.findUnique({ where: { id: paymentId }, select: { orderId: true } })
      if (!stillRecorded || stillRecorded.orderId !== orderId) {
        throw new PaymentTransactionRefusal('payment_missing', 'That receipt no longer exists on this order, so nothing was changed.')
      }

      // THE FENCE'S OTHER HALF: a registration that APPEARED since the check. The per-row
      // compare-and-swap below can only fence rows this call already knows about, and the Xero GETs
      // above take as long as Xero takes — long enough for the processor to claim a queued sibling,
      // post it and record a failure with no document id. Deleting the receipt on top of that is the
      // same defect as before, arrived at through a race instead of a misclassification. Re-read
      // under the order lock and abandon if the answer has changed shape.
      //
      // "ACCOUNTED FOR" IS NOT "NONE". The asserted row is itself undecided and is expected to be
      // here; what must not have appeared is an undecided attempt this call never checked with the
      // ledger. Comparing by ID rather than by count, because a row that vanished and a row that
      // arrived can leave the count unchanged.
      const accountedFor = new Set(assertedUndecided.map((row) => row.id))
      const freshUndecided = splitPaymentRegistrations(await readPaymentRegistrations(tx, orderId, paymentId)).undecided
      if (freshUndecided.some((row) => !accountedFor.has(row.id))) {
        throw new PaymentTransactionRefusal(HOLD_MOVED_REFUSAL.code, HOLD_MOVED_REFUSAL.message)
      }

      // THE FENCE. Each row is compare-and-swapped on the EXACT status and document id that was
      // checked against the ledger. A row that has since been retried, re-posted or resolved carries
      // a different one, and a conclusion drawn about the payment that was there must not land on a
      // payment that is there now.
      for (const row of ledgerHold) {
        const moved = await tx.accountingSyncLog.updateMany({
          where: {
            id: row.id,
            // The domain type carries `status` as a plain string so the decision module stays free of
            // generated Prisma enums; it can only ever hold a value read off this same column.
            status: row.status as Prisma.AccountingSyncLogWhereInput['status'],
            externalTransactionId: row.externalTransactionId,
            // THE ATTEMPT THAT WAS VERIFIED. A claim and retry while Xero was being asked moves the revision, and a
            // verification of the old attempt must not be written onto the new one.
            attemptRevision: row.attemptRevision,
          },
          data: { ...buildVerifiedReversalData(note), attemptRevision: { increment: 1 } },
        })
        // THROWN, so any row retired earlier in this loop rolls back with it. A `return` would commit
        // a partial retirement while reporting that nothing changed.
        if (moved.count !== 1) throw new PaymentTransactionRefusal(HOLD_MOVED_REFUSAL.code, HOLD_MOVED_REFUSAL.message)
      }
      // THE ASSERTED ROW, fenced the same way and on the ABSENCE of a document id as well as on the
      // status. A retry that posted while Xero was being asked writes an id onto this row, and that
      // id is a payment nobody has checked — the compare-and-swap misses, the whole thing rolls back,
      // and the operator is told to look again rather than told the ledger is clear.
      for (const row of assertedUndecided) {
        const reference = assertedReference as string
        const decided = await tx.accountingSyncLog.updateMany({
          where: {
            id: row.id,
            status: row.status as Prisma.AccountingSyncLogWhereInput['status'],
            externalTransactionId: null,
            attemptRevision: row.attemptRevision,
          },
          data: {
            ...buildAssertedReversalData(
              reference,
              assertedReversalNote(reference, orderForReference.accountingInvoiceId ?? '', now),
            ),
            attemptRevision: { increment: 1 },
          },
        })
        if (decided.count !== 1) throw new PaymentTransactionRefusal(HOLD_MOVED_REFUSAL.code, HOLD_MOVED_REFUSAL.message)
      }
      if (retirable.length > 0) {
        const retired = await retireUnsentRegistrations(tx, retirable.map((row) => row.id))
        if (retired.count !== retirable.length) {
          // A queued sibling registration was claimed while this was being recorded. Reported as
          // hold_moved rather than as a delete refusal: from here the remedy is the same — reload and
          // look again — and the rows already retired roll back with the throw.
          throw new PaymentTransactionRefusal('hold_moved', REGISTRATION_IN_FLIGHT_REFUSAL.message)
        }
      }

      const becameUnpaid = await removePaymentAndSettlePaidAt(tx, {
        paymentId,
        orderId,
        refundId: null,
        currency: so.currency,
        totalForeign: so.totalForeign,
        paidAt: so.paidAt,
      })
      return { so, becameUnpaid }
    }, STOCK_TX_OPTIONS)

    revalidatePath(`/sales/${orderId}`)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'payment_ledger_reversal_confirmed',
      tag: 'accounting',
      // WARNING, not INFO: a payment that reached a real ledger has been undone, and the row that
      // proved it is now CANCELLED. It belongs in the level-filtered accounting views.
      level: 'WARNING',
      description:
        `Deleted the receipt on ${getSalesOrderReference(outcome.so)} after confirming with the accounting `
        + `system that its payment was reversed there (${[...ledgerHold.map((row) => row.externalTransactionId), ...(assertedReference ? [`${assertedReference} — identified by the operator`] : [])].join(', ')})`,
      metadata: {
        orderNumber: getSalesOrderReference(outcome.so),
        paymentId,
        // Both ends: which rows were retired, and the document ids the ledger was asked about. The
        // ids stay on the rows too — a CANCELLED row that still names a document is a complete
        // account of a payment that existed and was undone.
        accountingSyncLogIds: [...ledgerHold.map((row) => row.id), ...assertedUndecided.map((row) => row.id)],
        externalTransactionIds: ledgerHold.map((row) => row.externalTransactionId),
        priorStatuses: [...ledgerHold.map((row) => row.status), ...assertedUndecided.map((row) => row.status)],
        // WHOSE FACT IT WAS. A reference IMS read back off its own registration and one a human typed
        // are different kinds of evidence, and an audit trail that cannot tell them apart cannot
        // answer "who said this payment was the right one" a year later.
        assertedPaymentReference: assertedReference,
        assertedUndecidedLogIds: assertedUndecided.map((row) => row.id),
        ledgerInvoiceId: assertedReference ? orderForReference.accountingInvoiceId : undefined,
        verifiedAt: now.toISOString(),
        userId: session.user.id,
      },
    })
    if (isPaymentStatusMismatch(outcome.so.status, outcome.becameUnpaid)) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'payment_status_mismatch',
        tag: 'sales',
        level: 'WARNING',
        description: `Order ${getSalesOrderReference(outcome.so)} is ${outcome.so.status} but is no longer fully paid after reversing a payment. Review whether the status should be reverted.`,
        metadata: { orderNumber: getSalesOrderReference(outcome.so), status: outcome.so.status, paymentId },
      })
    }
    return { success: true }
  } catch (error) {
    if (error instanceof PaymentTransactionRefusal) {
      return { success: false, error: error.message, code: error.code as LedgerReversalRefusalCode }
    }
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Release a hold placed by an EU right-of-withdrawal request (o3d-e1yb).
 *
 * Deliberately an OPERATOR action. A rejected withdrawal returns the
 * storefront order to a ready status, and letting that release the hold by
 * itself would put goods back on the pick line off a customer-facing status
 * change — so `withdrawalHoldAt` blocks both the inbound status sync and the
 * WMS release pass until a person clears it here.
 *
 * Clearing the marker is all this does. The order stays ON_HOLD and the
 * ordinary release path (moving it back to Processing) then applies, which
 * keeps this action reversible and keeps one code path for re-pushing.
 *
 * o3d-rbyg r4 (Codex r3 finding 1) — `expected.generation` IS NOT OPTIONAL, AND IT IS THE CALLER'S.
 *
 * The conditional update below was already generation-guarded, and the guard was already the right
 * mechanism. It was simply being satisfied by a value this function had fetched microseconds
 * earlier: `where: { withdrawalHoldGeneration: so.withdrawalHoldGeneration }` compares the current
 * generation against itself, which closes the window between THIS read and THIS write and no other.
 * The window that matters is longer — the page was drawn, an operator read it and decided, and (in
 * the exception inbox's despatch remedy) a warehouse round trip happened in between. A customer who
 * files a NEW withdrawal request inside that window had it cleared by a decision taken before it
 * existed, silently, with an audit line saying a hold was released.
 *
 * So the caller states WHICH request it decided about, and a mismatch is refused BY NAME. Both
 * checks stay: the explicit comparison is what produces a message an operator can act on, and the
 * conditional update is what makes the write itself atomic against a submission landing between
 * them.
 */
export async function releaseWithdrawalHold(
  id: string,
  expected: { generation: number },
  note?: string,
) {
  const session = await requirePermission('sales.process')

  const so = await db.salesOrder.findUnique({
    where: { id },
    select: {
      id: true, orderNumber: true, status: true,
      withdrawalHoldAt: true, withdrawalHoldGeneration: true,
    },
  })
  if (!so) return { success: false, error: 'Order not found' }
  if (!so.withdrawalHoldAt) return { success: false, error: 'This order is not under a withdrawal hold' }

  // Conditional on the GENERATION observed, not the timestamp (o3d-6x66).
  // A repair or redelivery run deliberately retains the original
  // `withdrawalHoldAt`, so comparing that cannot tell a new customer request
  // from the same hold — and a stale release would clear a hold the customer
  // has only just asked for. The generation advances per new submission.
  if (!Number.isInteger(expected.generation)) {
    return { success: false, error: 'The withdrawal request this release was for could not be identified — reload and try again' }
  }
  if (so.withdrawalHoldGeneration !== expected.generation) {
    return {
      success: false,
      error:
        `A NEWER withdrawal request has been filed against this order since this page was drawn `
        + `(request ${expected.generation} → ${so.withdrawalHoldGeneration}). The hold was NOT released, `
        + 'because releasing it would clear a request nobody has looked at. Reload and read the current request first.',
    }
  }

  const cleared = await db.salesOrder.updateMany({
    where: { id, withdrawalHoldGeneration: expected.generation, withdrawalHoldAt: { not: null } },
    data: { withdrawalHoldAt: null },
  })
  if (cleared.count === 0) {
    return { success: false, error: 'The withdrawal hold changed while you were looking at it — reload and try again' }
  }

  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: id,
    action: 'withdrawal_hold_released',
    tag: 'sales',
    level: 'INFO',
    description:
      `Withdrawal hold released by ${session.user.email ?? session.user.id}`
      + `${note ? `: ${note}` : ''}. The order remains ON HOLD — move it back to Processing to re-push it to the warehouse.`,
    metadata: { heldSince: so.withdrawalHoldAt, generation: expected.generation, note: note ?? null },
  })

  revalidatePath(`/sales/${id}`)
  revalidatePath('/sales')
  return { success: true }
}
