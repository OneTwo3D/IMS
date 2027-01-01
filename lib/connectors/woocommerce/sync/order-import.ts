/**
 * WooCommerce → IMS order import.
 */
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, eligibleExportZeroRates, isExportDestination, pickExportZeroRate, takesExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
import { getFxRateToBase as getFxRateToBaseFromTable } from '@/lib/currencies/fx-lookup'
import { readShopOrderLanguage } from '@/lib/domain/sales/line-wording'
import { readReturnConditionCheckEnabled, sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'
import { recordPaidStateChange } from '@/lib/domain/sales/paid-history'

import { businessDateYmd } from '@/lib/business-date'
import { salesInvoiceDocumentDay } from '@/lib/domain/accounting/document-date'
import { readWcLineCustomsUnitValue } from './duty-tax-mirror'
import { currentGiftCardStoreIdentity, loadGiftCardLineResolutions } from './gift-card-line-resolution'
import { GIFT_CARD_SOLD_ACCOUNT_SETTING, giftCardLinesProblem, giftCardSoldAccountCode } from '@/lib/domain/accounting/gift-card-sold-account'
import { rememberGiftCardProducts, withProductGiftCardMark } from '@/lib/domain/sales/gift-card-product'
import { mirrorIossFromRegime } from './duty-tax-regime-mirror'
import { heldOrderInvoiceObligation } from './held-order-invoice-obligation'
import { advancePullCursor, describeWcPageWalkCeilingPartialAdvance, laterCursor, statusListCovers, wcPartialAdvanceCursor, wcPullCursorCandidate } from './read-cursor'
import { describeWcRateMoneyRefusal, findWcRateMoneyProblems, wcRatesThatMovedMoney } from '@/lib/domain/accounting/wc-rate-money-refusal'
import { orderIsErasedInTx, scrubContactInAccountingPayload } from '@/lib/domain/erasure/erase-personal-data'
import { WC_RECEIPT_NOTE_IMPORTED_PAID, WC_RECEIPT_NOTE_PAID_LATER, WC_RECEIPT_NOTE_PAID_LATER_PARTIAL } from '@/lib/domain/erasure/order-state'
import { isWcOrderAnonymised, wcPayloadCarriesIdentity } from './anonymisation'
import { mirrorWcAnonymisation } from './anonymisation-mirror'
import { projectWcOrderForErasure } from './erased-payload'
import { lockStorefrontCustomerKeys } from '@/lib/domain/erasure/customer-key-lock'
import { hasOpenWcErasureObligation, payloadCustomerTombstoned, recordWcErasureObligation, retireWcErasureObligation } from './erasure-obligation'
import { acquireWcFirstImportLock, wcFirstImportLockHeld } from './first-import-lock'
import { ERASURE_PLACEHOLDER_NAME, ERASURE_RECORD_ACTION, ERASURE_RECORD_DESCRIPTION, buildErasureRecordMetadata } from '@/lib/domain/erasure/erasure-record'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { currentTaxRates, lockOrderNamedTaxRate, resolveLinesTaxRates } from '@/lib/tax/writable-tax-rate'
import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { db } from '@/lib/db'
import { findSalesDocumentTaxTypeProblems } from '@/lib/domain/accounting/sales-document-tax-types'
import { resolveWcReceiptSettlementRate, parseWcGmtInstant } from './receipt-settlement-rate'
import {
  ReceiptRegistrationNotRecorded as WcReceiptRegistrationNotRecorded,
  receiptRegistrationSeams as wcReceiptRegistrationSeams,
  registerReceiptAndProveObligation,
} from '@/lib/domain/accounting/receipt-registration-sweep'
import { usableStoredFxRate } from '@/lib/currencies/stored-document-rate'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { pendingDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { activeAccountingConnectorForReport, postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { accountingPostingKey } from '@/lib/accounting/posting-key'
import { wcFetch, MAX_WC_PAGE_WALK_PAGES, describeWcPageWalkCeilingStall } from '../api'
import type { WcFullOrder, SyncResult } from './types'
import { surfaceWcOrderEditDrift } from './order-edit-drift'
import { drainDeferredWcOrderDivergences, noteDrainOutcome, rerunDeferredWcOrderDivergence, surfaceWcOrderDivergence } from './order-divergence'
import {
  mapWcAddress, upsertCustomer, mapWcLineItems, logWcUnmatchedLines,
  mapWcFeeLines, readWclcOrderComponents, mapWcShipping, resolveWcTaxRateById, findMappedWcTaxRate, collectingUnmappedWcRates, getFxRateToBase, isMissingFxRateError,
  readWcCustomerVat, resolveWcOrderLevelDiscount, readWcGiftCardFlag, wcMetaFlag,
  type MappedLine,
} from './field-mapping'
import { assertNoOrderPostingInFlightForReview } from '@/lib/domain/accounting/store-credit-posting-fence'
import { deriveWarrantyStamp, orderHasWarrantyCoupon as orderHasWarrantyCoupon_, readWarrantySettings } from '@/lib/domain/accounting/warranty-coupons'
import { COUPON_DISCOUNT_PAYLOAD_KEY, couponLineTakesDiscountShape, couponsAllowDiscountShape, readCouponDiscountShapeEffective } from '@/lib/domain/accounting/coupon-discount-shape'
import { checkWcStoreCreditReconciles, countWcRoundedComponents, classifyWcCouponLines, describeWcCouponRefusal, planWcOrderCoupons, wcReportedOrderAmounts, wcUpdateNeedsStoreCreditReview, type WcCouponCurrencies } from './coupon-classification'
import { recordRefusedAction, REFUSED_ACTION_ENTITY_SALES_ORDER } from '@/lib/domain/refused-actions'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { buildWcStoreCreditSettlementPlan, wcCouponPostReader } from './store-credit-origin'
import { isStoreCreditSettlementEnabled, STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/store-credit-settlement'
import { STORE_CREDIT_INVOICE_WITHHELD_ACTION, STORE_CREDIT_REVIEW_ACTION, storeCreditInvoiceQueuedNotice } from '@/lib/domain/accounting/store-credit-invoice-refusal'
import { countSalesInvoiceRowsThatMayHavePosted, decideStoredInvoiceNumberUpdate, resolveWcAccountingInvoiceNumber } from './invoice-number'
import {
  buildHeldSalesInvoicePayload,
  type HeldSalesInvoicePayload,
  buildReleasedSalesInvoicePayload,
  heldSalesInvoiceChartConnector,
  HELD_SALES_INVOICE_RECORD_KIND,
  heldSalesInvoiceQueueWhere,
  HELD_SALES_INVOICE_ORDER_MISSING_MESSAGE,
  HELD_SALES_INVOICE_SUPERSEDED_PREFIX,
  HELD_SALES_INVOICE_UNREADABLE_MESSAGE,
  isHeldSalesInvoicePayload,
  releasedSalesInvoiceQueueWhere,
} from './held-sales-invoice'
import { syncRefundsForOrder } from './refund-sync'
import { isWcOrderHandLinked, noteHandLinkedSkip, surfaceHandLinkedWooStatusChange } from './hand-link'
import { refundDispositionForStatus } from '@/lib/domain/sales/refund-disposition'
import { recomputeSalesOrderInvoicingState, type InvoicingStateClient } from '@/lib/domain/sales/invoicing-state-sites'
import { rateBinding, resolveSalesLineTaxType } from '@/lib/accounting/reverse-charge'
import { euTreatmentRetypesGoodsLines, previewTreatedSalesInvoice, treatImportedSalesInvoice, type EuVatTreatmentAccounts } from './eu-vat-invoice-treatment'
import { regimePolicyDifference, type RegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { heldFreshBuildDifference, heldInvoiceDifference, heldTaxBindingDifference, heldUntreatedTaxDifference, type ExpectedHeldInvoice } from './held-invoice-verification'
import { currentWcTaxBinding, recordWcTaxBinding } from './wc-tax-binding'
import { buildEuVatRegimeInputFromSettings, readEuVatRegimeMode } from './eu-vat-facts'
import { EU27, resolveEuVatRegime, type RegimeWarning } from '@/lib/domain/accounting/eu-vat-regime'
import { readEuVatRegimeStamp } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import { EU_VAT_TREATMENT_PAYLOAD_KEY, routeFor } from '@/lib/domain/accounting/eu-vat-treatment'
import { invoiceReconciliationProblem, reconciliationBound } from '@/lib/domain/sales/sales-invoice-reconciliation'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { directCreateMarker, isFulfilmentStatus, resolveDirectCreateMarker } from '@/lib/fulfillment/pre-fulfilment-reallocation'
import { restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { resolveLineTaxRateBatch } from '@/lib/tax/resolve-rate'
import { addMoney, currencyMinorUnits, roundMoney, roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import type { Prisma, TaxCategory } from '@/app/generated/prisma/client'
import { WC_ORDER_SWEEP_LAST_SUCCESS_SETTING } from '@/lib/ops/read-sync-liveness-constants'
import {
  UNRECONCILED_TAX_PAYLOAD_KEY, buildUnreconciledTaxMarker,
} from '@/lib/domain/accounting/document-tax-reconciliation'
import { classifyShadowRefusal, type ShadowRefusalCode } from '@/lib/tax/eu-vat-shadow-refusal'
import { getSettingValue, withoutSettingMigration } from '@/lib/settings-store'
import { notify } from '@/lib/notifications'
import { parsePositiveIntegerEnv } from '@/lib/env'
import { startWcIncumbentEvidence } from '@/lib/domain/incumbent-evidence/record'
import { isWcStatus, readWcOrderStatus } from './status-mapping'
import { readOpeningStockCutoff } from './opening-stock-cutoff'
import { isUnpaidWcOrderWithoutLines } from './unpaid-empty-order'
import { bookOutsideImsDespatchIfOwed, firstSeenOutsideIms, readOpeningStockCutoffIfNeeded } from './outside-ims-despatch'
import type { WcAdmissionRefusalReason, WcManualImportNote } from './order-admission'
import {
  normaliseWcOrderStatus,
  parseWcSyncOrderStatuses,
  reconcileWcPullStatusesWithRegistered,
  resolveWcPullStatuses,
  WC_NO_STATUSES_SELECTED_MESSAGE,
  WC_SYNC_ORDER_STATUSES_SETTING_KEY,
  type WcOrderPullRoute,
} from '../order-status-filter'

// ---------------------------------------------------------------------------
// Import a single WC order into IMS
// ---------------------------------------------------------------------------

/** Orders per sweep read. */
const WC_ORDER_SWEEP_PAGE_SIZE = 100
/**
 * How far the sweep's in-run position steps back from the last row's modified time. `orderby=modified` may sort by the SITE-LOCAL modified field
 * while the filter compares the GMT one, and the two orderings differ by up to an hour (and repeat an hour across a DST rollback), so a page can end
 * with an unseen order whose GMT time is up to that far before the last row's. The same bound the erasure sweep uses.
 */
const WC_ORDER_SWEEP_KEYSET_OVERLAP_MS = 65 * 60 * 1000

/** GMT, second precision, NO zone suffix: what WooCommerce reads with `dates_are_gmt=true` (a Z suffix is converted to site-local time first). */
function wcGmtParam(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '')
}

/** The order's `date_modified_gmt` as epoch ms, or null when absent or unreadable. */
function wcModifiedGmtMs(order: WcFullOrder): number | null {
  const raw = (order as { date_modified_gmt?: unknown }).date_modified_gmt
  if (typeof raw !== 'string' || raw === '') return null
  const ms = parseWcGmtInstant(raw).getTime()
  return Number.isNaN(ms) ? null : ms
}

export type ImportWcOrderOptions = {
  /** INTERNAL: set by the retry below when a customer erasure was found mid-import; the order is then created erased from the whole projection. */
  erasedOnCreate?: { customerId: string | null }
  skipAccounting?: boolean
  useWcDateAsCreatedAt?: boolean
  pendingFxRetryLogId?: string
  /** The version (`pendingFxSnapshotVersion`) of the retry row's snapshot AS THE RETRY SELECTED IT; the receipt is recorded only while the row still holds exactly that snapshot. */
  pendingFxSnapshotVersion?: string
  /** The stored receipt a pending-FX retry row is waiting to register (its payload's `receiptPaymentId`). */
  receiptPaymentId?: string
  /**
   * How this import may CREATE an order IMS has never seen (o3d-tj6v r5).
   *
   * ROUND 4 MADE THIS A BOOLEAN THE CALLER COMPUTED, and every caller that forgot it was open.
   * Round 3 forgot `sweepWithdrawalSuppressions`; round 4 fixed that one and forgot
   * `retryPendingWcOrdersWaitingForFx`, which replays a stored snapshot by id — no `?status=`
   * query, no cursor, nothing upstream that filtered it — exactly the shape it had just closed.
   * A rule you can bypass by not opting in will be bypassed again by the next route.
   *
   * So the default is `'gate'`: `importWcOrder` resolves admission ITSELF, from the payload's own
   * status, at the one read that knows whether IMS already holds the order. Forgetting this option
   * now fails CLOSED, and a route can only opt out by naming the reason it is entitled to.
   *
   * `'preauthorised-by-status-query'` is the ONLY opt-out, and it asserts a fact rather than a
   * preference: this caller already asked WooCommerce for `?status=<selection>`, so a row that came
   * back is admitted by construction. Re-judging it would also drop the reconcile sweep's
   * `completed` backstop and the withdrawal statuses the live sweeps always carry.
   */
  createAdmission?: 'gate' | 'preauthorised-by-status-query'
}

const WEBHOOK_PRIMARY_FRESH_MS = 24 * 60 * 60 * 1000
const DEFAULT_PENDING_FX_NOTIFY_THRESHOLD = 5
const TAX_RATE_EPSILON = 0.000001
const MISSING_FX_RATE_QUEUE_REASON = 'missing_fx_rate'

export type WcTaxRateFallbackLine = {
  sku: string
  productCategory: TaxCategory
  externalTaxRateId: number | null
  taxRateValue: number
  expectedTaxRateValue: number | null
  warning: string | null
}

// Pending FX retries intentionally persist the full WooCommerce order snapshot.
// Replaying the same payload avoids a second connector fetch that could import a
// later order shape under the original idempotency key. These rows should remain
// short-lived operational retry state: successful replay deletes the queue row,
// and failed rows are bounded by the normal shoppingSyncLog retention policy.
export type PendingFxOrderPayload = {
  reason: typeof MISSING_FX_RATE_QUEUE_REASON
  connector: 'woocommerce'
  externalOrderId: string
  externalOrderNumber: string
  currency: string
  asOf: string | null
  order: WcFullOrder
  /** Set when the row holds a stored receipt's registration obligation: the retry re-registers THIS receipt (by id). */
  receiptPaymentId?: string
  /**
   * Set when the row holds the obligation of a PAID order whose receipt could not be recorded because the payload and IMS disagree (the total or the currency): the retry replays
   * this snapshot, so the receipt is recorded as soon as IMS agrees, with no further WooCommerce delivery. `attempts` bounds it.
   */
  paidBlock?: { kind: 'total' | 'currency' | 'delete-pending'; attempts: number; firstAt: string }
}

/** The version of a pending row's stored snapshot: a digest of the payload as the database returns it. A newer delivery that rewrites the row changes it. */
export function pendingFxSnapshotVersion(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex')
}

/** How many retries a blocked paid order gets before the row is retired FAILED with an operator-visible finding (the scheduled run retries on every pass). */
export const WC_PAID_BLOCK_MAX_ATTEMPTS = 60

export function shouldBlockWcTaxRateFallback(lines: WcTaxRateFallbackLine[]): boolean {
  return lines.some((line) => {
    if (line.expectedTaxRateValue != null) {
      return Math.abs(line.taxRateValue - line.expectedTaxRateValue) > TAX_RATE_EPSILON
    }
    return line.taxRateValue > TAX_RATE_EPSILON
  })
}

function roundDecimalNumber(value: DecimalInput, precision: number): number {
  return roundQuantity(value, precision).toNumber()
}

function divideRoundedNumber(value: DecimalInput, divisor: DecimalInput, precision: number): number {
  return roundDecimalNumber(toDecimal(value).div(toDecimal(divisor)), precision)
}

/**
 * Parse a WooCommerce money string (e.g. "12.34") into an exact Decimal. WC sends
 * monetary fields as strings; an empty/missing/invalid value means zero (mirroring
 * the prior `parseFloat(x) || 0`). Parsing via Decimal — and accumulating with
 * addMoney — avoids the float drift that `parseFloat` + native `+` accrued across
 * many tax/line rows before the /fxRate + round-4 boundary (scjz.62).
 */
export function parseWcMoney(value: string | number | null | undefined): Decimal {
  if (value == null || value === '') return toDecimal(0)
  try {
    return toDecimal(value)
  } catch {
    return toDecimal(0)
  }
}

export type WcForeignTotalsLine = {
  qty: DecimalInput
  unitPriceForeign: DecimalInput
  discountAmount: DecimalInput
  taxForeign: DecimalInput
}

/**
 * Order-level foreign-currency aggregates — subtotal (net of VAT/discount), tax,
 * and grand total — computed entirely in Decimal so the AR-control / FX-revaluation
 * amounts don't accumulate float drift across many lines (scjz.62). Callers convert
 * to base currency at the single /fxRate boundary (divideRoundedNumber).
 *
 * o3d-cyn: THERE IS NO VAT TO EXTRACT HERE, on either WooCommerce price convention.
 * `unitPriceForeign` comes from `line_items[].subtotal / quantity` and `discountAmount`
 * from `subtotal - total`, and WC REST reports BOTH ex-tax whatever `prices_include_tax`
 * says — the tax lives in `subtotal_tax` / `total_tax`, which is where `taxForeign` comes
 * from. This used to divide by (1 + rate) for a tax-inclusive store, netting an amount
 * that was already net: an order of net 100 + 20 VAT = 120 gross stored a subtotal of
 * 83.33, so `subtotal + shipping + tax` no longer reconciled to `totalForeign` (the order
 * total straight off Woo). Dropping the branch makes the identity hold on both
 * conventions. Same reasoning as `isWooCommerceOrder()` in lib/sales-currency.ts, which
 * already exempts WC orders from every gross-price derivation for this reason.
 */
export function computeWcOrderForeignTotals(input: {
  lines: WcForeignTotalsLine[]
  shippingTaxForeign: Array<string | number | null | undefined>
  orderTotal: string | number | null | undefined
}): { subtotalForeign: Decimal; taxForeign: Decimal; totalForeign: Decimal } {
  const subtotalForeign = input.lines.reduce((sum, line) => {
    const net = toDecimal(line.qty).mul(toDecimal(line.unitPriceForeign)).sub(toDecimal(line.discountAmount))
    return addMoney(sum, net)
  }, toDecimal(0))
  const shippingTaxForeign = input.shippingTaxForeign.reduce<Decimal>(
    (sum, value) => addMoney(sum, parseWcMoney(value as string | number | null | undefined)),
    toDecimal(0),
  )
  const lineTaxForeign = input.lines.reduce<Decimal>(
    (sum, line) => addMoney(sum, toDecimal(line.taxForeign)),
    toDecimal(0),
  )
  return {
    subtotalForeign,
    taxForeign: addMoney(lineTaxForeign, shippingTaxForeign),
    totalForeign: parseWcMoney(input.orderTotal),
  }
}

function isUniqueConstraintError(error: unknown): error is { code: string } {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'P2002'
}

function getPendingFxNotifyThreshold(env: Record<string, string | undefined> = process.env): number {
  return parsePositiveIntegerEnv(env.WC_PENDING_FX_ORDER_NOTIFY_THRESHOLD, DEFAULT_PENDING_FX_NOTIFY_THRESHOLD)
}

/**
 * The pending-FX queue, and NOTHING ELSE THIS TABLE HOLDS (o3d-xnwu r7, Codex HIGH).
 *
 * `entityId: null` is the load-bearing clause, and it is load-bearing in both directions.
 *
 * A queued order has no IMS order yet — that is WHY it is queued, and `recordPendingFxOrder` has
 * never written one. A REFUND PARK, by contrast, always names the IMS order it is evidence about.
 * So this column separates the two sets by construction, and it is a column IMS writes.
 *
 * `payload.reason` DOES NOT, and relying on it here was a live defect. A refund park persists the
 * RAW WOOCOMMERCE REFUND, whose top-level `reason` is free text a human types when issuing the
 * refund. A PENDING park whose operator wrote `missing_fx_rate` matched this query, failed
 * `isQueuedWcOrderPayload` (correctly — it is not an order snapshot), and was then STAMPED FAILED by
 * `markPendingFxRetryLogFailed` with a message about a missing order snapshot — overwriting the
 * park's own error text, which is what the Record-manually and recovery paths read. A user-controlled
 * string cannot be allowed to select rows for a writer.
 *
 * The marker stays as a POSITIVE assertion about our own payload — it is what we wrote, and the
 * replay verifies the whole shape with `isQueuedWcOrderPayload` before touching it — but it is no
 * longer the only thing standing between an operator's refund reason and a destructive update.
 */
export function pendingFxQueueWhere(externalOrderId?: string): Prisma.ShoppingSyncLogWhereInput {
  return {
    connector: 'woocommerce',
    direction: 'FROM_CONNECTOR',
    status: 'PENDING',
    entityType: 'SalesOrder',
    entityId: null,
    ...(externalOrderId ? { externalId: externalOrderId } : {}),
    payload: {
      path: ['reason'],
      equals: MISSING_FX_RATE_QUEUE_REASON,
    },
  }
}

/**
 * The amount to settle the sales invoice for — the GROSS (tax-inclusive) total the customer paid, in the
 * order currency the invoice is raised in (wcOrder.total). Without this, the payment sync-processor falls
 * back to the NET line sum (+shipping −discount, no tax), so a taxed invoice is under-settled by its VAT
 * and never reaches PAID (o3d-c0n). Non-taxed orders are unaffected because net == gross.
 *
 * BOTH WooCommerce price conventions, since o3d-cyn. This used to return undefined for a tax-INCLUSIVE
 * store, because the invoice was CONSTRUCTED at the net total there — WC REST line amounts are always
 * ex-tax, and the importer sent them flagged tax-inclusive, so Xero read net 100 as gross and the whole
 * invoice landed at 100 for an order that grossed 120. A gross payment would have exceeded that invoice
 * and Xero would have rejected it, so inclusive orders were left on the (wrong-but-consistent) net
 * fallback. The construction now sends every component ex-tax with `lineAmountsIncludeTax: false` on
 * both conventions, so the invoice totals to `wcOrder.total` either way and the gate has nothing left to
 * protect: an inclusive order settles to PAID like an exclusive one.
 *
 * Returns undefined (→ registers no payment) when the order isn't paid, when it carries no usable
 * total, and — o3d-cyn round 2 — WHEN THE DOCUMENT WILL NOT TOTAL TO THAT ORDER.
 *
 * That last one is the whole point of the second argument. The gross is the right payment only for a
 * document built at the gross; send it against a document Xero will total differently and Xero either
 * refuses it or, worse, accepts it as a PART payment and leaves a balance nobody is looking at — while
 * IMS compares the amount it sent against the order total, finds them equal, and reports SETTLED. The
 * caller establishes whether the document reconciles (see `reconcileWcDocumentTax`), and an order that
 * does not reconcile registers NOTHING.
 *
 * SINCE ROUND 3 THAT DOCUMENT ALSO DOES NOT POST (`refuseUnreconciledDocument`), so this guard is the
 * second of two rather than the only one — and it stays, because it is the one that holds if a
 * document ever reaches the ledger by another route. The verdict an operator sees is then
 * NOT_APPLICABLE naming the DOCUMENT sync ("a payment cannot be attached until it has posted"), with
 * the failed sync row and an ERROR activity naming the tax disagreement — rather than SETTLED, which
 * is a lie nobody is shown.
 *
 * The argument is REQUIRED and has no default on purpose. A default would make the guard opt-in, and
 * the callers who forget it are exactly the ones whose documents are wrong.
 */
export function resolveWcInvoicePaymentAmount(
  wcOrder: Pick<WcFullOrder, 'date_paid_gmt' | 'total'>,
  document: { totalsToTheOrder: boolean },
): number | undefined {
  if (!document.totalsToTheOrder) return undefined
  if (!wcOrder.date_paid_gmt || !wcOrder.total) return undefined
  const gross = Number(wcOrder.total)
  return Number.isFinite(gross) && gross > 0 ? gross : undefined
}

/**
 * o3d-cyn: the TAX CONVENTION the WooCommerce → accounting document is built in, plus the two
 * money legs that are not line items (shipping and the residual order-level discount).
 *
 * ONE CONVENTION FOR BOTH WOOCOMMERCE PRICE MODES, and it is the EXCLUSIVE one, because every
 * amount the importer has is already ex-tax:
 *
 *  • line items  — `unitAmount` is `line_items[].subtotal / quantity`, `discountAmount` is
 *    `subtotal - total`. WC REST reports both ex-tax whatever `prices_include_tax` says.
 *  • coupons     — `coupon_lines[].discount` is ex-tax too (`discount_tax` is separate), which is
 *    why Woo's allocation of a coupon into the lines is basis-consistent (o3d-y14).
 *  • shipping    — `shipping_lines[].total` is ex-tax; the tax is `total_tax`.
 *
 * WHAT THIS REPLACES. The document used to be flagged `Inclusive` whenever the STORE displayed
 * prices inclusive of tax, while still carrying those ex-tax amounts — so Xero read a net 100 line
 * as a gross one and extracted the VAT back out of it, posting the invoice at 100 for an order that
 * grossed 120. Shipping was singled out and multiplied by (1 + rate) to compensate, which made the
 * document internally inconsistent as well as wrong: net-treated-as-gross lines beside a genuinely
 * grossed shipping line. Both halves go; nothing is grossed up and nothing is flagged inclusive.
 *
 * Worked, at 20% VAT, on a tax-INCLUSIVE store — net 100 of goods, a net 10 coupon, net 10 shipping,
 * `wcOrder.total` 120.00:
 *   before → lines 100 − 10 = 90 read as GROSS, shipping 10 × 1.2 = 12 read as GROSS, invoice 102.00
 *   after  → lines 100 − 10 = 90 net, shipping 10 net, Xero adds 20% → 100 × 1.2 = 120.00 = the order
 * The same numbers on a tax-EXCLUSIVE store were already handled this way and are unchanged.
 *
 * Xero derives the tax from each line's `taxType` rather than from Woo's `total_tax`. The two agree
 * to the penny in the ordinary case; where they do not, the invoice total can differ from
 * `wcOrder.total` by rounding, and the gross payment (`resolveWcInvoicePaymentAmount`) is then
 * refused BY XERO with an amount-exceeds-outstanding error on the INVOICE_PAYMENT follow-up — a
 * visible, retryable sync row naming the invoice, not a wrong figure in the ledger. That exposure is
 * identical to the one the tax-exclusive path has always carried.
 */
export function resolveWcAccountingAmountConvention(input: {
  /**
   * The STORE's price-display convention (`wcOrder.prices_include_tax`). Taken and deliberately
   * NOT read: reading it here is precisely what the defect was, and the parameter stays so that a
   * caller cannot reach this decision without the flag in hand and so that the tests can pin the
   * inclusive answer to `Exclusive`. It describes how Woo shows prices to a shopper, never what
   * the REST payload's amounts mean.
   */
  pricesIncludeVat: boolean
  shippingForeign: DecimalInput
  orderLevelDiscountForeign?: DecimalInput
}): { lineAmountsIncludeTax: false; shippingAmount: number | undefined; discountAmount: number | undefined } {
  const shipping = toDecimal(input.shippingForeign)
  const discount = toDecimal(input.orderLevelDiscountForeign ?? 0)
  return {
    lineAmountsIncludeTax: false,
    shippingAmount: shipping.gt(0) ? roundDecimalNumber(shipping, 4) : undefined,
    discountAmount: discount.gt(0) ? roundDecimalNumber(discount, 2) : undefined,
  }
}

// ---------------------------------------------------------------------------
// SHIPPING NEED NOT CARRY THE GOODS' TAX RATE (o3d-cyn round 2)
// ---------------------------------------------------------------------------
//
// The document sends shipping on `accountingTaxType` — the ORDER DEFAULT, derived from the goods.
// A store that charges a different rate on delivery (zero-rated postage beside standard-rated goods,
// or the reverse) therefore posts a shipping line Xero taxes at the WRONG rate, and the invoice no
// longer totals to `wcOrder.total`:
//
//   goods net 100 @ 20% = 20 VAT, shipping net 10 @ 0% = 0 VAT, wcOrder.total = 130.00
//   sent on the goods' rate, Xero computes 20% on the shipping too → invoice 132.00
//
// AND NOTHING SAID SO. The gross payment registered is `wcOrder.total` = 130.00, which Xero accepts
// as a PART payment against its 132.00 invoice; the invoice stays AUTHORISED with 2.00 outstanding
// for ever. IMS meanwhile compares the 130.00 it sent against the 130.00 order total —
// `ledgerSalesInvoiceTotalForeign` returns the order total, correctly, because that is what a
// correctly-built document totals to — and prints SETTLED. The one figure neither system compares
// against is the one the ledger actually holds.
//
// Three changes, and they are layers rather than alternatives:
//
//  1. RESOLVE THE SHIPPING RATE FROM THE SHIPPING LINE'S OWN TAX, so the ordinary mixed-rate order
//     posts a document that does total to the order and settles.
//  2. CHECK THE DOCUMENT AGAINST WOO'S OWN PER-COMPONENT TAX BEFORE CLAIMING THE PAYMENT SETTLES IT.
//     When the tax the document will produce disagrees with the tax Woo reports, no payment is
//     registered at all.
//  3. AND DO NOT POST THAT DOCUMENT (round 3). Rounds 1 and 2 still sent the invoice — shipping on
//     the order default, "there is no better guess" — and withheld only the payment. That withholds
//     the recoverable half: a payment can be registered later, while an AUTHORISED receivable at the
//     wrong total is on the VAT return and takes a credit note to undo. The document is STAMPED at
//     import and REFUSED at the poster (`refuseUnreconciledDocument`), which leaves a failed sync row
//     naming the fault and the remedy instead of a wrong figure in the ledger.
//
// THE CASE THAT FORCED (3) is a shipping line WooCommerce taxed at a BLEND of rates. (1) is chosen by
// arithmetic — a rate is accepted only if it reproduces the tax Woo charged — which answers a blend
// correctly whenever the blend SUMS to a rate IMS holds, and cannot answer one that does not. There
// is no tax type to send, so there is no document to post.

/** A tax rate as `resolveWcTaxRateById` reports it, reduced to what these decisions depend on. */
export type WcResolvedRateForDocument = {
  /** The IMS rate this resolution is, so the document's tax code can be taken from that rate's CURRENT row (and bound to it for the enqueue guard). */
  taxRateId?: string | null
  accountingTaxType: string | null
  taxRateValue: number
  source?: 'mapped' | 'default'
}

/** The ZERORATEDOUTPUT rate untaxed export shipping posts on, and whether it is the only eligible one IMS holds. */
export type WcExportZeroRate = WcResolvedRateForDocument & { soleEligible?: boolean }

export type WcShippingTaxResolution = {
  /** The accounting tax type to send on the shipping line. */
  taxType: string | null
  /** The IMS rate that tax type was taken from (null when none is known). */
  taxRateId?: string | null
  /** The rate that tax type will apply, as a fraction. */
  rateValue: number
  /** False when no rate we hold reproduces the tax Woo actually charged on shipping. */
  resolved: boolean
  /** Named when unresolved, for the operator-facing warning. */
  reason?: string
  /**
   * How many WooCommerce tax rates actually CONTRIBUTED tax to the shipping line. More than one and
   * the line is taxed at a BLEND, which no single tax type can reproduce unless the blend happens to
   * sum to a rate we hold — see `resolveWcShippingTaxRate`.
   */
  contributingRateCount?: number
  /** Resolved only on the converted-rounding allowance: the document then has to be made to total the order. */
  convertedRounding?: true
}

/**
 * ONE POSTED MINOR UNIT EITHER WAY, IN THE ORDER'S OWN CURRENCY.
 *
 * A rate is judged by whether it REPRODUCES the tax Woo charged, not by comparing rate fractions —
 * `1.67 / 8.33` is not `0.20` and never will be, while `8.33 × 0.20` lands within a penny of the
 * `1.67` Woo's own rounding produced. The allowance therefore has to be the smallest amount either
 * system can POST, and that is a property of the currency, not a constant.
 *
 * o3d-cyn r4 — THE CONSTANT WAS `0.011`, WHICH IS A PENNY AND ONLY A PENNY. A WooCommerce store can
 * run any currency, and this is the same minor-unit family the coupon-allocation tolerance was fixed
 * for (o3d-5tf, `couponAllocationTolerance`):
 *
 *   • 3-DECIMAL (KWD, BHD, JOD, OMR, TND): `0.011` is ELEVEN whole minor units. A shipping line whose
 *     tax is out by ten fils — a mis-mapped 4.99% where the shop charged 5% — reproduced and
 *     reconciled, so the invoice POSTED at a total that does not match the order. That is the branch's
 *     own rule broken in the currency it was least likely to be noticed in: a document IMS had the
 *     evidence to know was wrong went to the ledger, the payment for the order total part-settled it,
 *     and the receivable stays open for ever.
 *   • 0-DECIMAL (JPY, KRW, ISK, CLP, VND): `0.011` is a hundredth of the smallest coin. Woo's own
 *     whole-yen rounding of a rate applied to a net moves the figure by up to half a yen, so an
 *     ENTIRELY CORRECT document failed to reproduce, the shipping rate came back unresolved, and the
 *     order was stamped and refused. Legitimate work blocked, on arithmetic that cannot be satisfied.
 *
 * `10^-minorUnits × 1.1` is one posted minor unit plus a tenth for binary-float slack: exactly
 * `0.011` for a 2-decimal currency (so nothing about GBP/EUR/USD moves), `0.0011` for a 3-decimal one
 * and `1.1` for a 0-decimal one.
 */
function componentTaxTolerance(currency: string): Decimal {
  return toDecimal(10).pow(-currencyMinorUnits(currency)).mul(11).div(10)
}

function reproducesTax(netForeign: Decimal, rateValue: number, reportedTax: Decimal, currency: string): boolean {
  return netForeign.mul(toDecimal(rateValue)).sub(reportedTax).abs().lte(componentTaxTolerance(currency))
}

/** Half a penny: the most the shop's own rounding of a tax figure in its base currency (GBP) can move it. */
const SHOP_BASE_TAX_ROUNDING = '0.005'

/**
 * THE TAX GAP A CONVERTED ORDER CAN CARRY. The shop rounds tax in GBP pence and converts the result, so in the order currency the reported tax can sit up to half a penny times the
 * order's own exchange rate away from net x rate, plus the order currency's own rounding (half a minor unit). `fxRateToBase` is order-currency units per one base unit.
 *
 * NEVER MORE THAN THE POSTER CAN PLACE. The rounding line that makes the invoice total the order is capped (`planXeroRoundingLine`): on the smallest document that carries shipping, one goods line plus
 * the shipping, at two minor units plus `reconciliationBound(2)`, less half a cent of per-line rounding on each of the two. A larger gap would be accepted here and then refused when the invoice posts.
 */
const POSTABLE_TAX_GAP = toDecimal('0.02').add(toDecimal(reconciliationBound(2))).sub('0.01')

export function wcConvertedTaxAllowance(currency: string, fxRateToBase: number): Decimal | null {
  if (!Number.isFinite(fxRateToBase) || fxRateToBase <= 0) return null
  const explained = toDecimal(SHOP_BASE_TAX_ROUNDING).mul(toDecimal(fxRateToBase)).add(toDecimal(10).pow(-currencyMinorUnits(currency)).div(2))
  return explained.gt(POSTABLE_TAX_GAP) ? POSTABLE_TAX_GAP : explained
}

/** Whether the poster accepts this tax type on a SHIPPING line (never `NONE`): its own check on a shipping-only probe, so the two cannot drift. */
function postsOnShipping(taxType: string | null): boolean {
  return findSalesDocumentTaxTypeProblems({ lines: [], shippingAmount: 1, shippingAccountCode: 'probe', shippingTaxType: taxType ?? undefined }).length === 0
}

/**
 * Which tax type the SHIPPING line should carry.
 *
 * The answer is chosen by arithmetic, not by trust: a candidate rate is accepted only if applying it
 * to the shipping net reproduces the tax WooCommerce actually charged on shipping. That makes the
 * choice self-verifying, and it is why a rate id Woo names but IMS has not mapped cannot quietly
 * substitute the goods rate.
 *
 * Order of preference:
 *  1. a MAPPED rate the shipping line itself names, which reproduces Woo's shipping tax;
 *  2. the ORDER DEFAULT, if it reproduces Woo's shipping tax — this is the ordinary single-rate
 *     order, and it is what was always sent, so nothing about that case moves;
 *  3. nothing. `resolved` is false, and since o3d-cyn round 3 that is not a warning attached to a
 *     document that posts anyway — the document is stamped and the poster refuses it (see
 *     `refuseUnreconciledDocument`). The order default is still reported as the type it WOULD have
 *     carried, because that is what the operator needs to see to recognise the mis-mapping.
 *
 * A BLENDED SHIPPING LINE IS THE CASE WITH NO RIGHT ANSWER, and it is why (3) had to stop posting.
 * WooCommerce taxes one shipping line at as many rates as apply to it — `shipping_lines[].taxes` is
 * a LIST — so a line can carry, say, 15% + 5%. An accounting document has ONE `shippingTaxType`, so
 * unless the blend SUMS to a rate IMS holds (and then the arithmetic above finds it, and the
 * document is right), there is nothing to send that reproduces the charge. Guessing the order
 * default there posts a receivable at a total nobody will reconcile against. The blend is COUNTED
 * rather than inferred from the failure, so the operator is told which of the two situations they
 * are in: a rate IMS has not mapped (map it) or a genuine blend (the document cannot express it).
 */
export function resolveWcShippingTaxRate(input: {
  shippingLines: Array<{
    total_tax?: string | number | null
    taxes?: Array<{ id: number; total?: string | number | null }> | null
  }>
  shippingNetForeign: DecimalInput
  /** Every WooCommerce rate id already resolved for this order. */
  rateById: ReadonlyMap<number, WcResolvedRateForDocument>
  orderDefault: WcResolvedRateForDocument
  /**
   * Set only for an order whose destination is outside the UK and the EU (lib/tax/export-shipping-zero-rate.ts): the ZERORATEDOUTPUT 0% rate that UNTAXED shipping posts on.
   * Used only when WooCommerce charged no tax on the shipping and the choice would otherwise be a default or a tie between 0% rates. Absent: nothing changes.
   * A tie between 0% rates that does NOT include this type is taken by it only when `soleEligible` says IMS holds exactly one eligible export zero rate.
   */
  exportZeroRate?: WcExportZeroRate | null
  /**
   * The MAPPED 0% rates the order's goods lines name (WooCommerce rate 182 "Taxes & Duties", for one). Used only when WooCommerce charged NO tax on the shipping, the shipping line names no rate of its own and the
   * order default does not reproduce that: the one 0% rate the order's own lines name then stands in for the rate the shipping line left out, rather than the invoice being held as unreconciled.
   * Two different accounting types among them is the ambiguous case and stays unresolved. Absent: nothing changes.
   */
  namedZeroRates?: ReadonlyArray<WcResolvedRateForDocument>
  /**
   * The converted-rounding allowance of this order (`wcConvertedTaxAllowance`), used only when nothing reproduces the tax to the order currency's own tolerance, and only when every candidate
   * inside it is the same rate on the same accounting type. Absent: nothing changes.
   */
  convertedTaxAllowance?: Decimal | null
  /**
   * The ORDER currency (o3d-cyn r4). It sets the minor unit every comparison below is measured in —
   * "reproduces the tax Woo charged" means "to within one amount either system can post", and that
   * amount is a yen in JPY and a fils in KWD, not a penny everywhere.
   */
  currency: string
}): WcShippingTaxResolution {
  const net = toDecimal(input.shippingNetForeign)
  const money = currencyMinorUnits(input.currency)
  // No shipping line is put on the document at all below zero, so no tax type is used and there is
  // nothing here that can be wrong.
  if (!net.gt(0)) {
    return { taxType: input.orderDefault.accountingTaxType, taxRateId: input.orderDefault.taxRateId ?? null, rateValue: 0, resolved: true, contributingRateCount: 0 }
  }

  const reportedTax = input.shippingLines.reduce<Decimal>(
    (sum, line) => addMoney(sum, toDecimal(line.total_tax ?? 0)),
    toDecimal(0),
  )

  const named = new Map<number, WcResolvedRateForDocument>()
  // Rates that actually MOVED money on this line. A rate id listed at 0.00 is not part of a blend —
  // zero-rated postage alongside a standard rate is one rate charging, and the arithmetic below
  // resolves it exactly as it always did.
  const contributing = new Set<number>()
  for (const line of input.shippingLines) {
    for (const tax of line.taxes ?? []) {
      if (!toDecimal(tax.total ?? 0).eq(0)) contributing.add(tax.id)
      const rate = input.rateById.get(tax.id)
      // `source: 'default'` means Woo named a rate id IMS has no mapping for, so its tax type is a
      // substitution rather than a translation — exactly what the per-line path refuses to trust.
      if (rate && rate.source === 'mapped') named.set(tax.id, rate)
    }
  }
  const matching = [...named.values()].filter((rate) => reproducesTax(net, rate.taxRateValue, reportedTax, input.currency))
  const distinctTypes = new Set(matching.map((rate) => rate.accountingTaxType))
  // EXPORT, UNTAXED SHIPPING (owner ruling): no tax charged on a line sent outside the UK and the EU is zero-rated. Applies where the answer would be a tie between 0% rates
  // or the order default standing in for a rate the line does not name; a single rate the line itself names is left alone.
  const exportZero = input.exportZeroRate
  if (exportZero && reportedTax.eq(0) && reproducesTax(net, exportZero.taxRateValue, reportedTax, input.currency)) {
    // A tie that does not name the export type is taken only when every tied rate is 0% and there is exactly one eligible export zero rate to take.
    const tied = distinctTypes.size > 1
      && (distinctTypes.has(exportZero.accountingTaxType) || (exportZero.soleEligible === true && matching.every((rate) => rate.taxRateValue === 0)))
    const defaultStandsIn = distinctTypes.size === 0 && reproducesTax(net, input.orderDefault.taxRateValue, reportedTax, input.currency)
    if (tied || defaultStandsIn) {
      return { taxType: exportZero.accountingTaxType, taxRateId: exportZero.taxRateId ?? null, rateValue: exportZero.taxRateValue, resolved: true, contributingRateCount: contributing.size }
    }
  }
  if (distinctTypes.size === 1) {
    const chosen = matching[0]
    return {
      taxType: chosen.accountingTaxType,
      taxRateId: chosen.taxRateId ?? null,
      rateValue: chosen.taxRateValue,
      resolved: true,
      contributingRateCount: contributing.size,
    }
  }
  if (distinctTypes.size > 1) {
    return {
      taxType: input.orderDefault.accountingTaxType,
      taxRateId: input.orderDefault.taxRateId ?? null,
      rateValue: input.orderDefault.taxRateValue,
      resolved: false,
      contributingRateCount: contributing.size,
      reason:
        `WooCommerce charged ${reportedTax.toFixed(money)} of tax on ${net.toFixed(money)} of shipping and IMS holds `
        + `${distinctTypes.size} different accounting tax types that would produce it, so the shipping line `
        + `cannot be given one.`,
    }
  }
  if (reproducesTax(net, input.orderDefault.taxRateValue, reportedTax, input.currency)) {
    return {
      taxType: input.orderDefault.accountingTaxType,
      taxRateId: input.orderDefault.taxRateId ?? null,
      rateValue: input.orderDefault.taxRateValue,
      resolved: true,
      contributingRateCount: contributing.size,
    }
  }
  // CONVERTED ROUNDING. Nothing reproduces the tax to the order currency's own tolerance: one rate (the line's own or the order default) within the shop's GBP-penny rounding is the answer; two different ones are not.
  if (input.convertedTaxAllowance && reportedTax.gt(0) && contributing.size <= 1) {
    const within = [...named.values(), input.orderDefault].filter((rate) => net.mul(toDecimal(rate.taxRateValue)).sub(reportedTax).abs().lte(input.convertedTaxAllowance!))
    const only = within[0]
    if (only && only.taxRateValue > 0 && new Set(within.map((rate) => `${rate.taxRateValue}|${rate.accountingTaxType}`)).size === 1) {
      return { taxType: only.accountingTaxType, taxRateId: only.taxRateId ?? null, rateValue: only.taxRateValue, resolved: true, contributingRateCount: contributing.size, convertedRounding: true }
    }
  }
  // UNTAXED SHIPPING THAT NAMES NO RATE, ON AN ORDER WHOSE DEFAULT IS A TAXED RATE: the goods lines name ONE mapped 0% rate (rate 182 "Taxes & Duties"), so that rate is the answer, not a reason to hold the invoice.
  // Only when WooCommerce charged no shipping tax and the shipping line named nothing; two different 0% types among the goods rates is a tie and stays unresolved.
  // The shipping line must name NO WooCommerce rate id at all (an unmapped id leaves `named` empty but is still a named rate, and stays unresolved).
  const namesAnyRateId = input.shippingLines.some((line) => (line.taxes ?? []).length > 0)
  if (reportedTax.eq(0) && !namesAnyRateId) {
    // An export destination's untaxed shipping is zero-rated (owner ruling above): that rule has precedence over the goods-named rate.
    if (exportZero && reproducesTax(net, exportZero.taxRateValue, reportedTax, input.currency)) {
      return { taxType: exportZero.accountingTaxType, taxRateId: exportZero.taxRateId ?? null, rateValue: exportZero.taxRateValue, resolved: true, contributingRateCount: contributing.size }
    }
    // Only a type the POSTER accepts on a shipping line (shipping can never be on `NONE`): the poster's own check is run on a shipping-only probe, so the two cannot drift. Otherwise the invoice would be released as resolved and then refused.
    const zeroTypes = new Map((input.namedZeroRates ?? []).filter((rate) => rate.source === 'mapped' && rate.taxRateValue === 0).map((rate) => [rate.accountingTaxType, rate] as const))
    // The tie is judged BEFORE the poster filter: two different 0% types on the goods are ambiguous whichever of them the poster would accept.
    if (zeroTypes.size === 1 && postsOnShipping([...zeroTypes.values()][0].accountingTaxType)) {
      const only = [...zeroTypes.values()][0]
      return { taxType: only.accountingTaxType, taxRateId: only.taxRateId ?? null, rateValue: 0, resolved: true, contributingRateCount: contributing.size }
    }
  }
  return {
    taxType: input.orderDefault.accountingTaxType,
    taxRateId: input.orderDefault.taxRateId ?? null,
    rateValue: input.orderDefault.taxRateValue,
    resolved: false,
    contributingRateCount: contributing.size,
    // Two different faults, and the operator's next move differs: a rate to map, versus a charge no
    // single tax type can express. Counting the contributors is what tells them apart — inferring
    // "unmapped rate" from the failure would send someone hunting for a mapping that would not help.
    reason:
      contributing.size > 1
        ? `WooCommerce applied ${contributing.size} tax rates to this shipping line, together charging `
          + `${reportedTax.toFixed(money)} on ${net.toFixed(money)} of shipping. An accounting document carries ONE tax `
          + `type on shipping, and no single rate IMS holds reproduces that blend — not the order's default of `
          + `${(input.orderDefault.taxRateValue * 100).toFixed(2)}% either. There is no tax type that can be sent `
          + `for it.`
        : `WooCommerce charged ${reportedTax.toFixed(money)} of tax on ${net.toFixed(money)} of shipping, which is neither `
          + `the order's default rate of ${(input.orderDefault.taxRateValue * 100).toFixed(2)}% nor any WooCommerce `
          + `shipping rate mapped in IMS.`,
  }
}

/** One component of the document whose tax WooCommerce also reports, so the two can be compared. */
export type WcDocumentTaxComponent = {
  label: string
  /** The NET amount the document carries, in order currency. */
  netForeign: DecimalInput
  /** The rate the accounting tax type sent for it will apply, as a fraction. */
  rateValue: number
  /** The tax WooCommerce itself charged on this component. */
  reportedTaxForeign: DecimalInput
  /** A wider allowance for this component alone (a converted order's shipping, `wcConvertedTaxAllowance`). */
  allowanceForeign?: Decimal | null
}

export type WcDocumentTaxReconciliation = {
  reconciles: boolean
  /** Every component whose modelled tax disagrees with Woo's, worst first. */
  disagreements: Array<{ label: string; modelledTax: number; reportedTax: number; difference: number }>
}

/**
 * Will the document produce the tax WooCommerce charged?
 *
 * PER COMPONENT, against Woo's own figure for that component, rather than against a single order
 * total — because a total can agree while two components are wrong in opposite directions, and
 * because naming the component is what makes the resulting warning actionable.
 *
 * The ORDER-LEVEL RESIDUAL DISCOUNT is deliberately NOT a component here. It is coupon money Woo did
 * not allocate to any line (o3d-y14), so Woo reports no tax figure for it and there is nothing to
 * compare against; inventing one would make this check assert its own guess. Its exposure is
 * unchanged by this function and is the same one o3d-y14 records.
 */
/** Xero's built-in "no tax" code (the connector's own default for a line with none). */
export const WC_NO_TAX_ACCOUNTING_TYPE = 'NONE'

/**
 * The accounting tax code of ONE imported line.
 *
 * A line WooCommerce reported with NO tax and no tax rate (`forceNoTax`: the over-EUR-150 non-taxable "Import Duty",
 * a legacy untaxed fee, a tax-free item) resolves to rate 0 and NO code for the reconciliation. Left at that, the
 * accounting payload would fall through the missing code to the ORDER DEFAULT, which on an EU order is the taxable
 * IOSS code, and Xero would add VAT to a line WooCommerce charged none on. So the decision is carried across: those
 * lines are sent on the explicit no-tax code, never on the order default.
 */
export function resolveWcLineAccountingTaxType(params: {
  forceNoTax: boolean | undefined
  baseTaxType: string | null | undefined
  reverseCharge: boolean | null | undefined
  reverseChargeSalesTaxType: string | null | undefined
}): string | undefined {
  if (params.forceNoTax) return WC_NO_TAX_ACCOUNTING_TYPE
  return resolveSalesLineTaxType(params)
}

/** Where a line's tax rate came from: the WooCommerce rate id it names, the product-category resolver, the order default, or (a fee WooCommerce charged no tax on) the no-tax rule. */
export type WcLineRateSource = 'woo-rate' | 'category' | 'default' | 'no-tax' | 'vat-exempt'

/**
 * TRUE only when WooCommerce SAYS it charged no tax anywhere on the order: the order's tax total, every item, shipping and fee line's tax and every tax line read as zero.
 * A missing or unreadable figure is not a zero.
 */
export function wcOrderChargedNoTax(order: Pick<WcFullOrder, 'total_tax' | 'line_items' | 'shipping_lines' | 'fee_lines' | 'tax_lines'>): boolean {
  const zero = (value: unknown): boolean => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) === 0
  return zero(order.total_tax)
    && (order.line_items ?? []).every((line) => zero(line.total_tax))
    && (order.shipping_lines ?? []).every((line) => zero(line.total_tax))
    && (order.fee_lines ?? []).every((line) => zero(line.total_tax))
    && (order.tax_lines ?? []).every((line) => zero(line.tax_total) && zero(line.shipping_tax_total))
}

/**
 * THE ONE RESOLUTION OF AN ORDER'S TAX RATES, shared by the importer's invoice build and by the check a held invoice undergoes before release, so the two cannot drift: each WooCommerce rate id is resolved through the mapping; the order default is picked from
 * the order's own tax lines; each line takes the rate its WooCommerce id names, else the product-category resolver's, else the order default (and a fee WooCommerce charged no tax on takes none).
 */
export async function resolveWcOrderTaxResolution(wcOrder: WcFullOrder, mappedLines: MappedLine[]) {
  const distinctWcRateIds = Array.from(new Set([
    ...mappedLines.map((l) => l.externalTaxRateId).filter((x): x is number => typeof x === 'number'),
    ...wcOrder.tax_lines.map((line) => line.rate_id).filter((x): x is number => typeof x === 'number'),
    // o3d-cyn r2: the SHIPPING line's own rate ids. They normally also appear in `tax_lines`, but
    // the shipping tax type is now resolved from them directly, and a rate this map does not hold
    // cannot be resolved at all.
    ...wcOrder.shipping_lines.flatMap((line) => (line.taxes ?? []).map((tax) => tax.id))
      .filter((x): x is number => typeof x === 'number'),
  ]))
  const wcResolvedById = new Map<
    number,
    { taxRateId: string | null; taxRateName: string | null; taxRateValue: number; accountingTaxType: string | null; reverseCharge: boolean; active: boolean; source?: 'mapped' | 'default' }
  >()
  for (const id of distinctWcRateIds) {
    wcResolvedById.set(id, await resolveWcTaxRateById(id))
  }
  // THE RATES THE MONEY CHECK ASKS ABOUT: the map above, plus every other rate that moved money (a second rate on an item or fee line), listed by the check's own function so the two cannot drift apart.
  // Kept apart because `wcResolvedById` also decides the order default, the shipping type and each line's rate, which an extra rate must not change. An unmapped one is left out, which the check reports.
  const moneyCheckRates = new Map(wcResolvedById)
  for (const { wcRateId } of wcRatesThatMovedMoney(wcOrder)) {
    if (moneyCheckRates.has(wcRateId)) continue
    const mapped = await findMappedWcTaxRate(wcRateId)
    if (mapped) moneyCheckRates.set(wcRateId, mapped)
  }

  const orderLevelRates = wcOrder.tax_lines
    .map((line) => wcResolvedById.get(line.rate_id))
    .filter((rate): rate is NonNullable<typeof rate> => rate != null)
  const resolvedOrderDefault =
    orderLevelRates.find((rate) => /standard/i.test(rate.taxRateName ?? ''))
    ?? [...orderLevelRates].sort((a, b) => b.taxRateValue - a.taxRateValue)[0]
    ?? [...wcResolvedById.values()].sort((a, b) => b.taxRateValue - a.taxRateValue)[0]
    ?? await resolveWcTaxRateById(null)
  let {
    taxRateId: orderDefaultTaxRateId,
    taxRateName,
    taxRateValue,
    accountingTaxType,
  } = resolvedOrderDefault
  let orderDefaultSource = (resolvedOrderDefault.source ?? 'default') as 'mapped' | 'default'

  // Load product categories for lines that need the resolver fallback.
  const productIds = Array.from(
    new Set(mappedLines.map((l) => l.productId).filter((x): x is string => typeof x === 'string')),
  )
  const productRows = productIds.length
    ? await db.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, taxCategory: true },
      })
    : []
  const productCategoryById = new Map<string, TaxCategory>(
    productRows.map((p) => [p.id, p.taxCategory]),
  )

  const destCountry = wcOrder.shipping?.country
    ? wcOrder.shipping.country.toLowerCase()
    : wcOrder.billing?.country
    ? wcOrder.billing.country.toLowerCase()
    : null

  // The ZERORATEDOUTPUT 0% rate: untaxed shipping posts on it when the destination is outside the UK and the EU (lib/tax/export-shipping-zero-rate.ts), and so does every
  // line of a VAT-exempt order WooCommerce charged no tax on, to the EU (a zero-rated dispatch from the UK, as the EU B2B treatment posts it) or to an export. Not read for any other order.
  const chargedNoTax = wcOrderChargedNoTax(wcOrder)
  const vatExempt = chargedNoTax && wcMetaFlag(wcOrder.meta_data?.find((entry) => entry.key === 'is_vat_exempt')?.value)
  const exemptDestination = vatExempt && destCountry !== null && (EU27.has(destCountry.toUpperCase()) || takesExportZeroRate(destCountry))
  let exportZeroRate: WcExportZeroRate | null = null
  let exemptZeroRate: (WcExportZeroRate & { taxRateName: string | null }) | null = null
  if (isExportDestination(destCountry) || exemptDestination) {
    const rows = (await db.taxRate.findMany({
      where: { active: true, accountingTaxType: EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, reverseCharge: false, usedFor: { in: ['SALES', 'BOTH'] } },
      select: { id: true, name: true, rate: true, accountingTaxType: true, reverseCharge: true, active: true, countryCode: true },
    })).map((r) => ({ ...r, rate: Number(r.rate) }))
    const picked = pickExportZeroRate(rows)
    if (picked) {
      exportZeroRate = { taxRateId: picked.id, accountingTaxType: picked.accountingTaxType, taxRateValue: picked.rate, source: 'mapped', soleEligible: eligibleExportZeroRates(rows).length === 1 }
      if (exemptDestination) exemptZeroRate = { ...exportZeroRate, taxRateName: picked.name }
    }
  }

  // The order's own exchange rate, dated as the importer dates it; read only when shipping was taxed. No rate: no wider allowance.
  let convertedTaxAllowance: Decimal | null = null
  const orderCurrency = readWcOrderCurrency(wcOrder)
  if (orderCurrency !== null && wcOrder.shipping_lines.some((line) => Number(line.total_tax ?? 0) > 0)) {
    try {
      const raw = wcOrder.date_created_gmt || wcOrder.date_created
      const { rate } = await getFxRateToBaseFromTable(db, { currency: orderCurrency, asOf: raw ? parseWcGmtInstant(raw) : new Date() })
      convertedTaxAllowance = wcConvertedTaxAllowance(orderCurrency, rate.toNumber())
    } catch {
      // The importer refuses a missing rate itself; without one the order keeps the ordinary tolerance.
    }
  }

  const orderDefaultCtx = {
    id: orderDefaultTaxRateId,
    name: taxRateName,
    rate: taxRateValue,
    accountingTaxType,
  }
  const needsResolver = mappedLines
    .map((l, idx) => ({
      id: String(idx),
      productCategory: (l.productId && productCategoryById.get(l.productId)) || l.taxCategoryFallback || ('STANDARD' as TaxCategory),
      hasMappedWc: l.externalTaxRateId != null && wcResolvedById.get(l.externalTaxRateId)?.source === 'mapped',
    }))
    .filter((l) => !l.hasMappedWc)
  const resolverMap = await resolveLineTaxRateBatch(
    needsResolver.map((l) => ({ id: l.id, productCategory: l.productCategory })),
    { destinationCountry: destCountry, usedFor: 'SALES', orderDefault: orderDefaultCtx },
  )
  const expectedDestinationRates = await loadExpectedDestinationSalesTaxRates(
    needsResolver.map((line) => line.productCategory),
    destCountry,
  )

  const taxFallbackLines: WcTaxRateFallbackLine[] = []
  const lineSources: WcLineRateSource[] = []
  const lineTaxResolved = mappedLines.map((l, idx) => {
    if (l.forceNoTax || l.giftCardNoTax) {
      lineSources.push('no-tax')
      return {
        taxRateId: null,
        taxRateName: null,
        taxRateValue: 0,
        accountingTaxType: null,
        // Tax-exempt lines are never reverse-charged — keeps the union uniform
        // so the accounting-payload swap reads a real flag, not an absent one.
        reverseCharge: false,
      }
    }
    const wc = l.externalTaxRateId != null ? wcResolvedById.get(l.externalTaxRateId) : undefined
    const named = wc?.source === 'mapped' ? wc : undefined
    // VAT EXEMPT, NOTHING CHARGED: the zero rate, never a positive one. A 0% or reverse-charge rate the line itself names (or the resolver's reverse-charge rate) is left as it is.
    if (exemptZeroRate && !(named ? named.taxRateValue === 0 || named.reverseCharge : resolverMap.get(String(idx))?.reverseCharge)) {
      lineSources.push('vat-exempt')
      return {
        taxRateId: exemptZeroRate.taxRateId ?? null,
        taxRateName: exemptZeroRate.taxRateName,
        taxRateValue: 0,
        accountingTaxType: exemptZeroRate.accountingTaxType,
        reverseCharge: false,
      }
    }
    if (named) {
      lineSources.push('woo-rate')
      return named
    }
    const resolved = resolverMap.get(String(idx)) ?? {
      taxRateId: orderDefaultTaxRateId,
      taxRateName,
      taxRateValue,
      accountingTaxType,
      isCompound: false,
      reverseCharge: false,
      reportingCategory: null,
      components: [],
      matched: 'fallback' as const,
      warning: `No configured sales rate for ${destCountry ? destCountry.toUpperCase() : 'unknown country'} / ${l.taxCategoryFallback ?? 'STANDARD'}. Using order default.`,
    }
    lineSources.push(resolved.matched === 'fallback' ? 'default' : 'category')
    if (resolved.matched === 'fallback') {
      taxFallbackLines.push({
        sku: l.sku,
        productCategory: (l.productId && productCategoryById.get(l.productId)) || l.taxCategoryFallback || ('STANDARD' as TaxCategory),
        externalTaxRateId: l.externalTaxRateId ?? null,
        taxRateValue: resolved.taxRateValue,
        expectedTaxRateValue: expectedDestinationRates.get((l.productId && productCategoryById.get(l.productId)) || l.taxCategoryFallback || ('STANDARD' as TaxCategory)) ?? null,
        warning: resolved.warning,
      })
    }
    return resolved
  })
  // THE HEADER (and the discount) take the exempt order's zero rate too. A 0% rate the order's own tax lines name stays, unless the poster
  // refuses it on shipping (`NONE`): untaxed shipping that names no rate inherits the header's, and the invoice would be refused.
  if (exemptZeroRate && !(orderDefaultSource === 'mapped' && taxRateValue === 0 && postsOnShipping(accountingTaxType))) {
    orderDefaultTaxRateId = exemptZeroRate.taxRateId ?? null
    taxRateName = exemptZeroRate.taxRateName
    taxRateValue = 0
    accountingTaxType = exemptZeroRate.accountingTaxType
    orderDefaultSource = 'default'
  }
  // The MAPPED 0% rates the goods lines name through their own WooCommerce rate id (a reverse-charge rate is not one: it is swapped, not a plain 0%).
  const namedZeroRates: WcResolvedRateForDocument[] = mappedLines.flatMap((l, idx) => {
    const resolved = lineTaxResolved[idx]
    return lineSources[idx] === 'woo-rate' && mappedLines[idx]?.isFeeLine !== true && resolved && resolved.taxRateValue === 0 && !resolved.reverseCharge ? [resolved] : []
  })
  // EXEMPT, BUT NO ZERO RATE DECIDES IT: held, also when some other 0% rate happens to make the tax agree, because that rate was a fallback and not a treatment anyone chose.
  // Not held when every goods line names a mapped 0% or reverse-charge rate of its own: that is a decision. A zero-tax order WITHOUT the exempt mark is left to the
  // ordinary document check.
  const goodsLineSources = mappedLines.flatMap((l, idx) => l.isFeeLine === true ? [] : [lineSources[idx] === 'woo-rate' && (lineTaxResolved[idx]?.taxRateValue === 0 || lineTaxResolved[idx]?.reverseCharge === true)])
  const everyGoodsLineNamesItsZeroRate = goodsLineSources.length > 0 && goodsLineSources.every(Boolean)
  const zeroTaxUnresolved = !vatExempt || exemptZeroRate || everyGoodsLineNamesItsZeroRate ? null
    : `WooCommerce charged no tax on order ${wcOrder.number} and marked it VAT exempt, but `
      + (!exemptDestination ? `its destination (${destCountry ? destCountry.toUpperCase() : 'unknown'}) is neither in the EU nor an export`
        : `IMS holds no active 0% sales VAT rate with the accounting tax type ${EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE}`)
      + `, so IMS cannot tell which zero-rate treatment applies.`
  // What the resolver had to choose between, on the lines it priced (a fallback line is in `taxFallbackLines`). Recorded on the order; never a reason to block or hold it.
  const taxChoiceWarnings = [...new Set(lineTaxResolved.flatMap((resolved, idx) =>
    lineSources[idx] === 'category' && 'warning' in resolved && resolved.warning ? [resolved.warning] : []))]
  return { taxChoiceWarnings, zeroTaxUnresolved, convertedTaxAllowance, wcResolvedById, moneyCheckRates, exportZeroRate, namedZeroRates, orderDefaultTaxRateId, orderDefaultSource, taxRateName, taxRateValue, accountingTaxType, destCountry, taxFallbackLines, lineTaxResolved, lineSources }
}

export type WcOrderTaxResolution = Awaited<ReturnType<typeof resolveWcOrderTaxResolution>>

/** The resolved IMS rate and the effective posted tax type of every invoice line and of the shipping, as the importer's invoice builder sends them. */
export type WcInvoiceTaxTypes = {
  lines: Array<{ rateId: string | null; source: WcLineRateSource; type: string | null }>
  shipping: { rateId: string | null; type: string | null }
  /** The order default rate (the rate the order-level discount is posted on) and where it came from (`mapped`: a WooCommerce rate id the mapping resolves; `default`: the IMS default rate), with the effective discount tax type. */
  discount: { rateId: string | null; source: 'mapped' | 'default'; type: string | null }
}

/**
 * THE ONE DECISION OF A LINE'S (AND THE SHIPPING'S) POSTED TAX TYPE: the resolved rate above, followed to its current row (a tax re-key's replacement), then the reverse-charge swap and the fee no-tax rule
 * (`resolveWcLineAccountingTaxType`); the shipping's from `resolveWcShippingTaxRate`, never swapped. The invoice build in `importWcOrder` takes every line's and the shipping's type from here, and the check before a held invoice is released
 * calls this same function on the order as it is now, so what is compared is what would be sent.
 */
export async function resolveWcInvoiceTaxTypes(params: {
  wcOrder: WcFullOrder
  mappedLines: MappedLine[]
  resolution: WcOrderTaxResolution
  reverseChargeSalesTaxType: string | null | undefined
  shippingForeign: number
  currency: string
  /** The rate ids the lines are PERSISTED with, after a tax re-key's redirect (`lineData[].taxRateId`): the posted type and the recorded rate id come from THESE, as the invoice build always read them. Absent: the resolution's own ids, which `currentTaxRates` follows to the same replacement. */
  lineRateIds?: ReadonlyArray<string | null | undefined>
}): Promise<WcInvoiceTaxTypes> {
  const { wcOrder, mappedLines, resolution } = params
  const { wcResolvedById, orderDefaultTaxRateId, taxRateValue, accountingTaxType, lineTaxResolved, lineSources } = resolution
  const shippingTax = resolveWcShippingTaxRate({
    shippingLines: wcOrder.shipping_lines,
    shippingNetForeign: params.shippingForeign,
    rateById: wcResolvedById,
    orderDefault: { accountingTaxType, taxRateValue, taxRateId: orderDefaultTaxRateId },
    exportZeroRate: resolution.exportZeroRate,
    namedZeroRates: resolution.namedZeroRates,
    convertedTaxAllowance: resolution.convertedTaxAllowance,
    currency: params.currency,
  })
  const lineIds = mappedLines.map((_, idx) => params.lineRateIds?.[idx] ?? lineTaxResolved[idx]?.taxRateId)
  const ratesNow = await currentTaxRates(db, [...lineIds, shippingTax.taxRateId, orderDefaultTaxRateId])
  const lines = mappedLines.map((l, idx) => {
    const resolved = lineTaxResolved[idx]
    const rateNow = lineIds[idx] ? ratesNow.get(lineIds[idx]!) : undefined
    const type = resolveWcLineAccountingTaxType({
      forceNoTax: (l.isFeeLine === true ? l.forceNoTax : undefined) || l.giftCardNoTax || undefined,
      baseTaxType: rateNow?.accountingTaxType ?? resolved?.accountingTaxType ?? accountingTaxType,
      reverseCharge: rateNow?.reverseCharge ?? resolved?.reverseCharge,
      reverseChargeSalesTaxType: params.reverseChargeSalesTaxType,
    })
    // The rate the line stands on NOW (a re-key's replacement, not the id the resolution made before the redirect).
    return { rateId: rateNow?.id ?? lineIds[idx] ?? null, source: lineSources[idx]!, type: type ?? null }
  })
  const shippingRateNow = shippingTax.taxRateId ? ratesNow.get(shippingTax.taxRateId) : undefined
  const shippingType = shippingRateNow ? (shippingRateNow.accountingTaxType ?? undefined) : (shippingTax.taxType ?? accountingTaxType ?? undefined)
  // The order-level discount posts on the ORDER DEFAULT rate (as it stands now), else the default's own type: the same expression the invoice build sends as `discountTaxType`.
  const defaultRateNow = orderDefaultTaxRateId ? ratesNow.get(orderDefaultTaxRateId) : undefined
  const discountType = defaultRateNow ? (defaultRateNow.accountingTaxType ?? undefined) : (accountingTaxType ?? undefined)
  return {
    lines,
    shipping: { rateId: shippingTax.taxRateId ?? null, type: shippingType ?? null },
    discount: { rateId: orderDefaultTaxRateId ?? null, source: resolution.orderDefaultSource, type: discountType ?? null },
  }
}

/** The reason a held invoice carries when it was parked because a line needs the reverse-charge swap and the reverse-charge sales tax type setting is empty. */
export const WC_RC_SWAP_HOLD_REASON = 'reverse_charge_swap_not_set'
/** A held invoice whose gift card lines have no usable liability account (or carry VAT). */
export const WC_GIFT_CARD_HOLD_REASON = 'gift_card_not_postable'
/** The verdict of a treated hold's check when its reverse-charge swap was cleared while it waited: the hold stays pending (a settings gap), it is not an order change. */
const SWAP_CLEARED_PENDING = 'the reverse-charge sales tax type was cleared while the invoice was held'
/** Where the operator sets the reverse-charge sales tax type (the field label and the screen), named by the hold's message, the release sweep's note and the help docs. */
export const WC_RC_SWAP_FIELD_LABEL = 'Reverse-charge sales tax type'
export const WC_RC_SWAP_SCREEN = 'Sync, Xero, Accounts tab, Reverse-charge tax types'

/**
 * THE OPERATOR MESSAGE for a WooCommerce order whose invoice is held because a reverse-charge line has nothing to swap to. The remedy is the setting, then a re-import (the re-import rebuilds the tax codes from the setting as it is then).
 */
export function wcReverseChargeSwapUnsetMessage(orderNumber: string | number): string {
  return `WooCommerce order ${orderNumber} has a reverse-charge line, but no reverse-charge sales tax type is set, `
    + 'so the line would post on its taxable code while the reconciliation models it at 0%. '
    + `Set the "${WC_RC_SWAP_FIELD_LABEL}" field (setting accounting_reverse_charge_sales_tax_type; typical Xero code ECOUTPUTSERVICES) under ${WC_RC_SWAP_SCREEN}, then re-import the order from WooCommerce: the held invoice is rebuilt with the reverse-charge code and released. Nothing was sent to the accounting system and no payment was registered.`
}

/**
 * The indexes (into `mappedLines`) of the lines that need the reverse-charge swap: the rate the line stands on NOW (a re-key's replacement, else the resolution's) is flagged reverse-charge, and the line is not one that posts on the explicit no-tax code.
 * The same rate-and-flag read `resolveWcInvoiceTaxTypes` makes, so the lines named here are exactly the lines whose posted type the swap changes.
 */
export async function resolveWcReverseChargeLines(params: {
  mappedLines: MappedLine[]
  resolution: WcOrderTaxResolution
  lineRateIds?: ReadonlyArray<string | null | undefined>
}): Promise<number[]> {
  const { mappedLines, resolution } = params
  const lineIds = mappedLines.map((_, idx) => params.lineRateIds?.[idx] ?? resolution.lineTaxResolved[idx]?.taxRateId)
  const ratesNow = await currentTaxRates(db, lineIds)
  const needing: number[] = []
  mappedLines.forEach((l, idx) => {
    const forceNoTax = (l.isFeeLine === true ? l.forceNoTax : undefined) || l.giftCardNoTax || undefined
    const rateNow = lineIds[idx] ? ratesNow.get(lineIds[idx]!) : undefined
    if (!forceNoTax && (rateNow?.reverseCharge ?? resolution.lineTaxResolved[idx]?.reverseCharge) === true) needing.push(idx)
  })
  return needing
}

/** True when a line needs the reverse-charge swap and the setting that supplies it is empty. */
export function wcReverseChargeSwapMissing(reverseChargeLines: ReadonlyArray<number>, reverseChargeSalesTaxType: string | null | undefined): boolean {
  return reverseChargeLines.length > 0 && !reverseChargeSalesTaxType?.trim()
}

/** True when the EU IOSS/VOEC/DDP treatment re-typed the goods lines (a scheme or B2B zero-rate route): those lines post on the treatment's zero-rated type, so an empty swap setting changes nothing about them. */
export function wcEuTreatmentRetypedLines(outcome: { kind: string; payload?: Record<string, unknown> }): boolean {
  if (outcome.kind !== 'treated') return false
  const route = (outcome.payload?.[EU_VAT_TREATMENT_PAYLOAD_KEY] as { route?: unknown } | null | undefined)?.route
  return route === 'scheme' || route === 'b2b_zero_rate'
}

export function reconcileWcDocumentTax(
  components: WcDocumentTaxComponent[],
  /**
   * The ORDER currency (o3d-cyn r4). Both the rounding and the tolerance are money, and money is only
   * defined once you know which. Rounding every figure to 2dp and allowing a penny either way was
   * right for GBP and wrong in both directions elsewhere: in a 3-decimal currency it rounded a real
   * ten-fils error away to `0.01` and then waved it through as "within a penny", so a document IMS
   * knew would not total to its order POSTED; in a 0-decimal one it demanded agreement a hundred
   * times finer than the smallest coin, so correct documents were refused.
   */
  currency: string,
): WcDocumentTaxReconciliation {
  const money = currencyMinorUnits(currency)
  // One posted minor unit either way, in this currency — see `componentTaxTolerance`. Compared as a
  // Decimal against Decimal-rounded money, so the threshold is not itself a float approximation.
  const tolerance = componentTaxTolerance(currency)
  const disagreements = components
    .map((component) => {
      const net = toDecimal(component.netForeign)
      const reported = toDecimal(component.reportedTaxForeign)
      const modelled = net.mul(toDecimal(component.rateValue))
      return {
        label: component.label,
        modelledTax: roundDecimalNumber(modelled, money),
        reportedTax: roundDecimalNumber(reported, money),
        difference: roundDecimalNumber(modelled.sub(reported), money),
        gap: modelled.sub(reported).abs(),
        allowanceForeign: component.allowanceForeign,
      }
    })
    .filter((d) => !(d.allowanceForeign != null && d.gap.lte(d.allowanceForeign)) && toDecimal(d.difference).abs().gt(tolerance))
    .map(({ label, modelledTax, reportedTax, difference }) => ({ label, modelledTax, reportedTax, difference }))
    .sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference))
  return { reconciles: disagreements.length === 0, disagreements }
}

export function buildPendingFxOrderPayload(
  wcOrder: WcFullOrder,
  error: { currency: string; asOf?: Date; paymentId?: string },
): PendingFxOrderPayload {
  return {
    reason: MISSING_FX_RATE_QUEUE_REASON,
    connector: 'woocommerce',
    externalOrderId: String(wcOrder.id),
    externalOrderNumber: wcOrder.number,
    currency: error.currency,
    asOf: error.asOf?.toISOString() ?? null,
    order: wcOrder,
    ...(error.paymentId ? { receiptPaymentId: error.paymentId } : {}),
  }
}

async function loadExpectedDestinationSalesTaxRates(
  categories: TaxCategory[],
  destinationCountry: string | null,
): Promise<Map<TaxCategory, number>> {
  const result = new Map<TaxCategory, number>()
  if (!destinationCountry || categories.length === 0) return result
  const distinctCategories = Array.from(new Set(categories))
  const rows = await db.taxRate.findMany({
    where: {
      active: true,
      usedFor: { in: ['SALES', 'BOTH'] },
      countryCode: destinationCountry,
      taxCategory: { in: distinctCategories },
    },
    select: { taxCategory: true, rate: true },
  })
  for (const row of rows) {
    if (!result.has(row.taxCategory)) result.set(row.taxCategory, Number(row.rate))
  }
  return result
}

async function notifyActiveAdmins(params: Omit<Parameters<typeof notify>[0], 'userId'>): Promise<void> {
  const admins = await db.user.findMany({
    where: { role: 'ADMIN', active: true },
    select: { id: true },
  })
  await Promise.all(admins.map((admin) => notify({ ...params, userId: admin.id })))
}

const QUEUE_ROW_WRITE_ATTEMPTS = 4

/** The order lock the paid-block writer holds, taken around a read-then-write of that order's queue row. An order IMS does not hold yet has no marker to lose and takes no lock. */
async function withQueueRowLock<T>(externalOrderId: string, body: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    const link = await tx.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId }, select: { orderId: true } })
    if (link) await lockSalesOrder(tx, link.orderId)
    return body(tx)
  })
}

/** The conditional of a queue-row rewrite: the row still holds the payload that was read. */
function unchangedQueueRow(id: string, readPayload: unknown): Prisma.ShoppingSyncLogWhereInput {
  return readPayload === null || readPayload === undefined ? { id } : { id, payload: { equals: readPayload as Prisma.InputJsonValue } }
}

async function recordPendingFxOrder(
  wcOrder: WcFullOrder,
  error: { message: string; currency: string; asOf?: Date; paymentId?: string },
  retryLogId?: string,
): Promise<void> {
  // THE QUEUE ROW IS REWRITTEN UNDER THE ORDER LOCK, ON A CONDITIONAL UPDATE. The paid-block writer holds the same lock; without it this read-then-write could overwrite a marker a delivery wrote
  // between the two (and any writer that takes no lock is caught by the conditional update: it only lands if the payload is still the one that was read, else it re-reads and merges again).
  // A row that carries a paid-block marker keeps its stored payload, marker and snapshot whole (the stored snapshot is at least as new as this caller's), and a marked row that gave up (FAILED)
  // is not resurrected by an unrelated failure. The scheduled run selects marked rows by the marker, so a dropped marker would strand the receipt.
  const payload = buildPendingFxOrderPayload(wcOrder, error)
  await withQueueRowLock(String(wcOrder.id), async (tx) => {
    for (let attempt = 0; attempt < QUEUE_ROW_WRITE_ATTEMPTS; attempt++) {
      const targetId = retryLogId ?? (await tx.shoppingSyncLog.findFirst({ where: pendingFxQueueWhere(String(wcOrder.id)), orderBy: { createdAt: 'desc' }, select: { id: true } }))?.id
      const stored = targetId ? await tx.shoppingSyncLog.findUnique({ where: { id: targetId }, select: { payload: true, status: true } }) : null
      const keepsMarker = isQueuedWcOrderPayload(stored?.payload) && stored.payload.paidBlock !== undefined
      const data = {
        connector: 'woocommerce',
        direction: 'FROM_CONNECTOR' as const,
        status: (keepsMarker && stored!.status === 'FAILED' ? 'FAILED' : 'PENDING') as 'PENDING' | 'FAILED',
        entityType: 'SalesOrder',
        externalId: String(wcOrder.id),
        payload: (keepsMarker ? stored!.payload : JSON.parse(JSON.stringify(payload))) as Prisma.InputJsonValue,
        errorMessage: error.message,
        // for a PENDING row, syncedAt is its LAST ATTEMPT (rotation order in retryPendingWcOrdersWaitingForFx)
        syncedAt: new Date(),
      }
      if (!targetId || !stored) {
        await tx.shoppingSyncLog.create({ data })
        return
      }
      await wcReceiptRegistrationSeams.betweenQueueReadAndWrite?.(tx)
      const written = await tx.shoppingSyncLog.updateMany({ where: unchangedQueueRow(targetId, stored.payload), data })
      if (written.count === 1) return
    }
    throw new Error(`The pending WooCommerce order row for ${wcOrder.id} kept changing while it was being rewritten`)
  })

  await logActivity({
    entityType: 'SYNC',
    action: 'wc_order_fx_pending',
    tag: 'sync',
    level: 'WARNING',
    description: `WooCommerce order #${wcOrder.number} is waiting for a ${error.currency} FX rate before import`,
    metadata: {
      connector: 'woocommerce',
      externalOrderId: String(wcOrder.id),
      externalOrderNumber: wcOrder.number,
      currency: error.currency,
      asOf: error.asOf?.toISOString() ?? null,
    },
    resolveUser: false,
  })

  const depth = await db.shoppingSyncLog.count({
    where: pendingFxQueueWhere(),
  })
  const threshold = getPendingFxNotifyThreshold()
  if (depth >= threshold) {
    await notifyActiveAdmins({
      type: 'warning',
      title: 'WooCommerce orders waiting for FX rates',
      message: `${depth} WooCommerce order imports are pending because IMS has no matching FX rate. The queue retries after the next FX-rate fetch.`,
      actionUrl: '/sync',
    })
  }
}

async function markPendingFxRetryLogSynced(logId: string, orderId: string): Promise<void> {
  // A ROW THAT NAMES (OR IS ABOUT) A STORED RECEIPT IS NEVER RETIRED UNTIL THAT RECEIPT'S OBLIGATION IS PROVEN ON RECORD, at this moment and not at the moment a branch was planned: every WooCommerce-recorded receipt of the order (which includes one a concurrent delivery named on this row since) is proven or re-registered, and a
  // failure to prove throws WcReceiptRegistrationNotRecorded, which keeps the row PENDING. The write itself only retires a row that is still PENDING.
  await redriveUnregisteredWcReceipts(orderId)
  await db.shoppingSyncLog.updateMany({
    where: { id: logId, status: 'PENDING' },
    data: {
      status: 'SYNCED',
      entityId: orderId,
      errorMessage: null,
      syncedAt: new Date(),
    },
  })
}

/** A pending-FX retry row for an order IMS is not creating or updating (hand-linked, or left out): retired WITHOUT the receipt redrive `markPendingFxRetryLogSynced` runs (nothing is recorded for such an order). */
async function retireUnimportedFxRetryRow(logId: string, note: string, judgedPayload?: unknown): Promise<void> {
  await db.shoppingSyncLog.updateMany({
    // With `judgedPayload`, only while the row still holds it: a row rewritten by a newer delivery is left for the next run.
    where: { ...unchangedQueueRow(logId, judgedPayload), status: 'PENDING' },
    data: { status: 'SYNCED', errorMessage: note, syncedAt: new Date() },
  })
}

async function retireHandLinkedFxRetryRow(logId: string): Promise<void> {
  await retireUnimportedFxRetryRow(logId, 'Linked to a sales order by hand; handled outside import')
}

async function markPendingFxRetryLogFailed(logId: string, error: unknown): Promise<void> {
  // A ROW THAT HOLDS A PAID ORDER'S RECEIPT OBLIGATION IS NOT FAILED BY AN UNRELATED EXCEPTION (a transient database or registration error): it stays PENDING, the attempt is counted, and it
  // is retired FAILED only when the same bound the mismatch retry has is spent, which goes through the same terminal announcement. Every other row is failed as before. The read and the
  // write are under the order lock and conditional on the payload that was read, like every rewrite of this row.
  const head = await db.shoppingSyncLog.findUnique({ where: { id: logId }, select: { externalId: true, payload: true } })
  const exhausted = await withQueueRowLock(head?.externalId ?? '', async (tx) => {
    for (let attempt = 0; attempt < QUEUE_ROW_WRITE_ATTEMPTS; attempt++) {
      const current = await tx.shoppingSyncLog.findUnique({ where: { id: logId }, select: { payload: true, status: true } })
      if (!current) return false
      const block = isQueuedWcOrderPayload(current.payload) ? current.payload.paidBlock : undefined
      const marked = block !== undefined && current.status === 'PENDING'
      const spent = marked && block.attempts + 1 >= WC_PAID_BLOCK_MAX_ATTEMPTS
      const data = marked && !spent
        ? { payload: JSON.parse(JSON.stringify({ ...(current.payload as object), paidBlock: { ...block, attempts: block.attempts + 1 } })) as Prisma.InputJsonValue, errorMessage: String(error), syncedAt: new Date() }
        : { status: 'FAILED' as const, errorMessage: spent ? `${String(error)}; gave up after ${block.attempts + 1} retries` : String(error), syncedAt: new Date() }
      await wcReceiptRegistrationSeams.betweenQueueReadAndWrite?.(tx)
      const written = await tx.shoppingSyncLog.updateMany({ where: unchangedQueueRow(logId, current.payload), data })
      if (written.count === 1) return spent
    }
    throw new Error(`The pending WooCommerce order row ${logId} kept changing while it was being failed`)
  })
  if (exhausted) await announcePaidBlockGaveUpForRow(head?.externalId ?? '', isQueuedWcOrderPayload(head?.payload) ? head.payload.externalOrderNumber : (head?.externalId ?? ''))
}

export async function isWcOrderWebhookPrimaryActive(): Promise<boolean> {
  const [secret, lastReceived] = await Promise.all([
    getSettingValue('wc_webhook_secret'),
    db.setting.findUnique({ where: { key: 'wc_order_webhook_last_received_at' } }),
  ])

  if (!secret || !lastReceived?.value) return false
  const ts = Date.parse(lastReceived.value)
  if (!Number.isFinite(ts)) return false
  return (Date.now() - ts) <= WEBHOOK_PRIMARY_FRESH_MS
}

/**
 * EXPORTED FOR THE FENCE REGRESSION, and for nothing else (o3d-psrx r6, Codex HIGH 1).
 *
 * This is the writer that re-sends WooCommerce's `date_paid_gmt` into `unregisteredPaidAt` on EVERY
 * webhook redelivery and every `modified_after` poll that touches the order again. r5's trigger
 * guarded re-minting with `OLD IS DISTINCT FROM NEW`, which this writer defeats by construction, and
 * r5's own test missed it because it re-submitted the value the database had stored. So the
 * regression in tests/concurrency/paid-episode-database-clock.concurrent.test.ts drives THIS
 * function against a real PostgreSQL rather than a hand-written UPDATE — a test that re-spells the
 * writer's `data` is a test of the test.
 *
 * `importWcOrder` remains the only production entry point; nothing but the regression calls this.
 */
/**
 * THE UNPAID -> PAID TRANSITION OF AN ORDER IMS ALREADY HOLDS goes through the SAME receipt rule as an order imported paid (o3d-q0x56.19):
 *   - the settlement rate: the order's own rate when the payment is on the order's UTC day, else the central rate at the end of the payment's day
 *     (`resolveWcReceiptSettlementRate`); a day with no rate is `foreign_payment_missing_rate`;
 *   - a local Payment row carrying `settlementRateToBase`, and its ledger registration (`registerInvoicePaymentWithLedger`).
 * It applies to the pending-FX retry AND the ordinary webhook/poll update: both reach `updateExistingWcOrderFromPayload`, so the gap (an order imported unpaid and
 * paid later got `paidAt` and no receipt, no registration) was in both, and is closed in both.
 *
 * IDEMPOTENCY: the transition is claimed under the order's row lock by a conditional write, `updateMany({ id, paidAt: null })`, in the SAME transaction that creates the
 * Payment. A retry or a duplicate delivery reads `paidAt` already set, claims nothing, and creates no second Payment. (There is no unique constraint on payments to lean on.)
 *
 * A missing rate leaves the order UNPAID (the rest of the update still applies) and the MissingFxRateError is rethrown after it, so `importWcOrder` keeps/queues the
 * pending-FX row (it is not marked synced) and retries after the next rate refresh.
 */
/**
 * THE REGISTRATION OBLIGATION OF A RECORDED RECEIPT IS DURABLE, AND THE PENDING-FX QUEUE IS WHAT HOLDS IT.
 *
 * `registerInvoicePaymentWithLedger` decides and writes its INVOICE_PAYMENT row in its own transaction and swallows a failure (it logs `invoice_payment_not_queued`, the same
 * way `addPayment` does). The receipt here is committed before that call, so a failure would leave a receipt that no later delivery would ever send. So after the call this
 * checks for the evidence that the obligation is on record, and when it is not, throws `WcReceiptRegistrationNotRecorded`: `importWcOrder` then keeps the pending-FX row
 * PENDING (or opens one), and the next retry or redelivery runs `redriveUnregisteredWcReceipts`, which calls the registration again. The enqueue is idempotent per
 * receipt and document (`invoicePaymentEnqueueKey`), so a repeat can never register twice.
 *
 * Evidence that the obligation is on record: (a) nothing is expected yet (no invoice posted: the invoice post's deferred pass registers the receipts then; or no accounting
 * connector posts payments), (b) an INVOICE_PAYMENT sync row for THIS receipt, in any status (a refusal is recorded as an outstanding row), or (c) a decided refusal notice
 * for this receipt (`invoice_payment_not_registered`, which names the hand remedy). The throw case (`invoice_payment_not_queued`) is none of these.
 */
export { WcReceiptRegistrationNotRecorded, wcReceiptRegistrationSeams }

/** Receipts this path recorded earlier whose registration never reached the record (the call failed): registered again, idempotently. */
async function redriveUnregisteredWcReceipts(orderId: string, receiptPaymentId?: string): Promise<void> {
  let receipts
  try {
    await wcReceiptRegistrationSeams.beforeRedrive?.(orderId)
    receipts = await redriveCandidates(orderId, receiptPaymentId)
  } catch (error) {
    throw new WcReceiptRegistrationNotRecorded(orderId, receiptPaymentId ?? null, 'n/a', error instanceof Error ? error.message : String(error))
  }
  for (const r of receipts) {
    if (await wcReceiptRegistrationSeams.obligationIsOnRecord(orderId, r.id).catch(() => false)) continue
    await registerReceiptAndProveObligation(orderId, r.order.externalOrderNumber ?? r.order.orderNumber ?? orderId, r)
  }
}

async function redriveCandidates(orderId: string, receiptPaymentId?: string) {
  return db.payment.findMany({
    // by the stored payment id the pending row names, and by the notes this path writes
    where: { orderId, refundId: null, OR: [{ notes: { startsWith: 'Recorded from WooCommerce' } }, ...(receiptPaymentId ? [{ id: receiptPaymentId }] : [])] },
    select: { id: true, amount: true, currency: true, method: true, reference: true, paidAt: true, settlementRateToBase: true, order: { select: { externalOrderNumber: true, orderNumber: true } } },
    orderBy: { createdAt: 'asc' },
  })
}

type WcPaidTransition =
  | { kind: 'none' }
  | { kind: 'record'; settlementRate: number | null }
  | { kind: 'blocked'; error: unknown }

async function planWcPaidTransition(orderId: string, wcOrder: WcFullOrder): Promise<WcPaidTransition> {
  if (!wcOrder.date_paid_gmt) return { kind: 'none' }
  const order = await db.salesOrder.findUnique({ where: { id: orderId }, select: { paidAt: true, currency: true, fxRateToBase: true, totalForeign: true, externalCreatedAt: true } })
  if (!order || order.paidAt !== null || !toDecimal(order.totalForeign).gt(0)) return { kind: 'none' }
  try {
    const rate = await resolveWcReceiptSettlementRate({
      currency: order.currency,
      baseCurrency: await (await import('@/lib/base-currency')).getBaseCurrencyCode(),
      // the order date the IMPORT persisted (from date_created_gmt, else date_created); IMS's own createdAt is NOT the order date. None persisted: not assumed same-day (the payment-day central rate is used).
      orderedAt: order.externalCreatedAt ?? null,
      orderRate: Number(order.fxRateToBase),
      datePaidGmt: wcOrder.date_paid_gmt,
      lookup: getFxRateToBase,
    })
    return { kind: 'record', settlementRate: rate === null ? null : Math.round(rate * 1e8) / 1e8 }
  } catch (error) {
    if (!isMissingFxRateError(error)) throw error
    return { kind: 'blocked', error }
  }
}

type PaidBlockOutcome = { blocked: false } | { blocked: true; gaveUp: boolean }

/**
 * THE DURABLE OBLIGATION OF A PAID ORDER THAT CANNOT BE RECORDED YET (the payload's total or currency differs from what IMS holds). Written in the SAME transaction, under the order
 * lock, that decided to record nothing, so the decision and the record that it must be retried commit together. The order poll is a modified-after cursor: correcting IMS later causes
 * no new delivery, so without this row the receipt would stay missing for good. The row is the pending-FX queue row (the scheduled run retries it and replays the stored snapshot);
 * it is retired only when the receipt is recorded or the order is paid by another route, and after WC_PAID_BLOCK_MAX_ATTEMPTS retries it is retired FAILED (`gaveUp`), when the
 * ERROR finding is the operator's record.
 */
async function writePaidBlockObligation(tx: Prisma.TransactionClient, orderId: string, wcOrder: WcFullOrder, currency: string, kind: 'total' | 'currency' | 'delete-pending', retryLogId: string | undefined, message: string): Promise<{ gaveUp: boolean }> {
  const existing = retryLogId
    ? await tx.shoppingSyncLog.findUnique({ where: { id: retryLogId }, select: { id: true, payload: true } })
    : await tx.shoppingSyncLog.findFirst({ where: pendingFxQueueWhere(String(wcOrder.id)), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
  const priorPayload = existing?.payload
  const prior = isQueuedWcOrderPayload(priorPayload) ? priorPayload.paidBlock : undefined
  // a retry of the row is an attempt; a fresh delivery re-states the snapshot but does not reset the bound
  const attempts = (prior?.attempts ?? 0) + (retryLogId ? 1 : 0)
  const gaveUp = attempts >= WC_PAID_BLOCK_MAX_ATTEMPTS
  const payload = JSON.parse(JSON.stringify({ ...buildPendingFxOrderPayload(wcOrder, { currency }), paidBlock: { kind, attempts, firstAt: prior?.firstAt ?? new Date().toISOString() } })) as Prisma.InputJsonValue
  const data = {
    connector: 'woocommerce',
    direction: 'FROM_CONNECTOR' as const,
    status: gaveUp ? ('FAILED' as const) : ('PENDING' as const),
    entityType: 'SalesOrder',
    externalId: String(wcOrder.id),
    payload,
    errorMessage: gaveUp ? `${message}; gave up after ${attempts} retries` : message,
    syncedAt: new Date(),
  }
  if (existing) await tx.shoppingSyncLog.update({ where: { id: existing.id }, data })
  else await tx.shoppingSyncLog.create({ data })
  return { gaveUp }
}

async function recordWcPaidTransition(orderId: string, wcOrder: WcFullOrder, settlementRate: number | null, retryLogId?: string, snapshotVersion?: string): Promise<PaidBlockOutcome> {
  const paidAt = parseWcGmtInstant(wcOrder.date_paid_gmt as string)
  const claimed = await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    // THE SNAPSHOT THE RETRY REPLAYS MUST STILL BE THE ROW'S SNAPSHOT. The retry read the row before the import; a newer delivery may have rewritten it since (a newer total), and recording
    // from the old snapshot would book a receipt for the old total and retire the row. Re-read under the lock; if the row changed (or is no longer pending) nothing is recorded and the
    // row is left for the next run, which replays the new snapshot.
    if (retryLogId && snapshotVersion) {
      const current = await tx.shoppingSyncLog.findUnique({ where: { id: retryLogId }, select: { status: true, payload: true } })
      if (!current || current.status !== 'PENDING' || pendingFxSnapshotVersion(current.payload) !== snapshotVersion) return { stale: true } as const
    }
    // THE CLAIM: only one delivery moves paidAt from NULL; a duplicate or retry finds it set and does nothing.
    // The episode marker is minted EXACTLY as the update path always did, in the same write as paidAt, whatever receipts exist (the value is the DATABASE's clock, whatever is
    // written: trigger of migration 20260901090000). A new paid episode starts here; only addPayment clears the marker, and only for a receipt it records (o3d-psrx r6/r8). The registration
    // below, or an earlier one completing after this fence, discharges it.
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { totalForeign: true, currency: true, orderNumber: true, externalOrderNumber: true, paidAt: true, erasedAt: true } })
    if (order.paidAt !== null) return null
    // #1132 MED-4: NOT WHILE THE ORDER'S INVOICE IS BEING DELETED. Read under the order lock the delete request takes: the paid flag and the receipt
    // would land on a document Xero is removing. Nothing is recorded; the paid-block obligation retries the delivery once the delete has finished.
    const deletePending = await pendingDeletionError(orderId, tx)
    if (deletePending) {
      const { gaveUp } = await writePaidBlockObligation(tx, orderId, wcOrder, order.currency, 'delete-pending', retryLogId, `The order's invoice is being deleted, so the payment is not recorded yet; it is retried once the delete has finished`)
      return { deletePending: { message: deletePending, reference: order.externalOrderNumber ?? order.orderNumber ?? orderId }, gaveUp } as const
    }
    // THE PAID TOTAL MUST BE THE TOTAL IMS HOLDS. An update delivery refreshes addresses and notes but NOT the lines or the total (updateExistingWcOrderCore), so an order edited in
    // WooCommerce between the import and the payment still carries the old total here. Compared to the minor unit of the order currency, under the lock: if they differ nothing is
    // recorded (no paidAt, no Payment) and a review notice is written; a later delivery after the totals agree records it.
    // THE PAID CURRENCY MUST BE THE CURRENCY IMS HOLDS. A total of "100" means nothing across currencies: an unpaid EUR 100 order changed in WooCommerce to USD 100 before payment would
    // otherwise record an EUR receipt for a USD payment. Compared (trimmed, upper-cased, as the importer reads it) under the same lock, BEFORE the total; a mismatch, or a currency
    // WooCommerce does not state, records nothing and writes a review notice.
    const wcCurrency = readWcOrderCurrency(wcOrder)
    const storedCurrency = order.currency.trim().toUpperCase()
    if (wcCurrency === null || wcCurrency !== storedCurrency) {
      const { gaveUp } = await writePaidBlockObligation(tx, orderId, wcOrder, order.currency, 'currency', retryLogId, `The paid order's currency (${wcCurrency ?? 'none'}) differs from the one IMS holds (${storedCurrency}); the receipt is retried once they agree`)
      return { currencyMismatch: { stored: storedCurrency, paid: wcCurrency ?? '', reference: order.externalOrderNumber ?? order.orderNumber ?? orderId }, gaveUp } as const
    }
    const dp = currencyMinorUnits(order.currency)
    let paidTotalText: string | null = null
    try { paidTotalText = toDecimal(wcOrder.total).toFixed(dp) } catch { paidTotalText = null }
    const storedTotalText = toDecimal(order.totalForeign).toFixed(dp)
    if (paidTotalText === null || paidTotalText !== storedTotalText) {
      const { gaveUp } = await writePaidBlockObligation(tx, orderId, wcOrder, order.currency, 'total', retryLogId, `The paid order's total (${paidTotalText ?? String(wcOrder.total ?? '')}) differs from the total IMS holds (${storedTotalText}); the receipt is retried once they agree`)
      return { mismatch: { stored: storedTotalText, paid: paidTotalText ?? String(wcOrder.total ?? ''), currency: order.currency, reference: order.externalOrderNumber ?? order.orderNumber ?? orderId }, gaveUp } as const
    }
    // WooCommerce paid the order TOTAL, so what is recorded is the part of it NOT already covered. Read and summed UNDER THE LOCK, so a receipt added after the plan was made is counted.
    const existing = await tx.payment.findMany({ where: { orderId, refundId: null }, select: { amount: true, currency: true } })
    const ambiguous = existing.some((p) => p.currency.trim().toUpperCase() !== order.currency.trim().toUpperCase())
    let covered = toDecimal(0)
    for (const p of existing) covered = covered.plus(toDecimal(p.amount))
    const remaining = toDecimal(order.totalForeign).minus(covered)
    const covers = !ambiguous && remaining.lte(0)
    await tx.salesOrder.update({ where: { id: orderId }, data: { paidAt, unregisteredPaidAt: paidAt } })
    await recordPaidStateChange(tx, { orderId, previousPaidAt: null, paidAt, source: 'wc-paid-transition' })
    // The shop may report a payment on an order cancelled here: a return case closed as never charged opens again.
    await restageReturnCasesOfOrder(tx, orderId, { code: 'order_paid', now: new Date() }, { onlyIfChanged: true })
    const reference = order.externalOrderNumber ?? order.orderNumber ?? orderId
    if (ambiguous || covers) return { receipt: null, reference, ambiguous, existingCount: existing.length }
    const receipt = await tx.payment.create({
      data: {
        orderId,
        amount: remaining,
        currency: order.currency,
        method: wcOrder.payment_method_title || wcOrder.payment_method || null,
        // An erased order's receipt carries no gateway reference (the storefront's own eraser sets it to "0").
        reference: order.erasedAt ? null : (wcOrder.transaction_id || null),
        notes: existing.length > 0
          ? WC_RECEIPT_NOTE_PAID_LATER_PARTIAL
          : WC_RECEIPT_NOTE_PAID_LATER,
        paidAt,
        paidAtExplicitInstant: paidAt, // WooCommerce's GMT paid instant is an explicit instant, midnight included (the FX report reads a stored midnight by this)
        settlementRateToBase: settlementRate,
      },
      select: { id: true, amount: true, currency: true, method: true, reference: true, paidAt: true },
    })
    // THE OBLIGATION ROW COMMITS WITH THE PAYMENT. A pending-FX row naming the receipt (status PENDING, entityId null, payload.receiptPaymentId) is written in THIS transaction, so a
    // process that stops anywhere after the commit leaves the receipt and the record that it must be registered together; the scheduled fx-rates run retries PENDING rows. An existing
    // retry row (the caller's) is updated in place, otherwise one is created. It is retired only after the registration is proven (below), never before.
    const queuePayload = JSON.parse(JSON.stringify(buildPendingFxOrderPayload(wcOrder, { currency: order.currency, paymentId: receipt.id }))) as Prisma.InputJsonValue
    const queueData = { connector: 'woocommerce', direction: 'FROM_CONNECTOR' as const, status: 'PENDING' as const, entityType: 'SalesOrder', externalId: String(wcOrder.id), payload: queuePayload, errorMessage: 'The receipt is stored; its ledger registration is not yet proven', syncedAt: null }
    let obligationRowId: string
    if (retryLogId) {
      await tx.shoppingSyncLog.update({ where: { id: retryLogId }, data: queueData })
      obligationRowId = retryLogId
    } else {
      obligationRowId = (await tx.shoppingSyncLog.create({ data: queueData, select: { id: true } })).id
    }
    await wcReceiptRegistrationSeams.insideReceiptTransaction?.()
    return { receipt, reference, ambiguous: false, existingCount: existing.length, obligationRowId, ownsObligationRow: !retryLogId }
  })
  if (!claimed) return { blocked: false }
  if ('stale' in claimed) return { blocked: true, gaveUp: false }
  if ('deletePending' in claimed && claimed.deletePending) {
    const d = claimed.deletePending
    // once per order while the block stands: the same refusal is written once however often it is delivered
    const already = await db.activityLog.count({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_paid_while_invoice_delete_pending', createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) } } })
    if (already === 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'wc_paid_while_invoice_delete_pending',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce reports order ${d.reference} paid, but its invoice is being deleted: ${d.message} The payment was NOT recorded yet and the order is not marked paid; IMS records it on a later delivery once the delete has finished.`,
        metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) },
      })
    }
    await announcePaidBlockGaveUp(orderId, String(wcOrder.id), d.reference, claimed.gaveUp)
    return { blocked: true, gaveUp: claimed.gaveUp }
  }
  if ('currencyMismatch' in claimed && claimed.currencyMismatch) {
    const m = claimed.currencyMismatch
    // idempotent per order and currency pair: the same disagreement is written once however often it is delivered
    const already = await db.activityLog.count({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_paid_currency_differs', AND: [{ metadata: { path: ['imsCurrency'], equals: m.stored } }, { metadata: { path: ['paidCurrency'], equals: m.paid } }] } })
    if (already === 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'wc_paid_currency_differs',
        tag: 'sync',
        level: 'ERROR',
        description: `WooCommerce reports order ${m.reference} paid in ${m.paid || '(no currency)'}, but IMS holds it in ${m.stored}. The payment was NOT recorded and the order is not marked paid. Bring the order's currency into line with WooCommerce; the payment is recorded on the next delivery once the currencies agree.`,
        metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), imsCurrency: m.stored, paidCurrency: m.paid },
      })
    }
    await announcePaidBlockGaveUp(orderId, String(wcOrder.id), m.reference, claimed.gaveUp)
    return { blocked: true, gaveUp: claimed.gaveUp }
  }
  if ('mismatch' in claimed && claimed.mismatch) {
    const m = claimed.mismatch
    // idempotent per order and total pair: the same disagreement is written once however often it is delivered
    const already = await db.activityLog.count({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_paid_total_differs', AND: [{ metadata: { path: ['imsTotal'], equals: m.stored } }, { metadata: { path: ['paidTotal'], equals: m.paid } }] } })
    if (already === 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'wc_paid_total_differs',
        tag: 'sync',
        level: 'ERROR',
        description: `WooCommerce reports order ${m.reference} paid at ${m.currency} ${m.paid}, but IMS holds ${m.currency} ${m.stored}. The payment was NOT recorded and the order is not marked paid. Bring the order's total into line with WooCommerce; the payment is recorded on the next delivery once the totals agree.`,
        metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), imsTotal: m.stored, paidTotal: m.paid, currency: m.currency },
      })
    }
    await announcePaidBlockGaveUp(orderId, String(wcOrder.id), m.reference, claimed.gaveUp)
    return { blocked: true, gaveUp: claimed.gaveUp }
  }
  if (claimed.ambiguous) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'wc_paid_transition_ambiguous_receipts',
      tag: 'sync',
      level: 'WARNING',
      description: `WooCommerce order ${claimed.reference} is paid, but the receipts IMS already holds for it are in another currency than the order, so the uncovered amount cannot be computed. The order is marked paid and IMS added no payment for it. Record the payment on the order.`,
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), reason: 'receipt_currency_differs_from_order' },
    })
    return { blocked: false }
  }
  if (!claimed.receipt) return { blocked: false }
  await wcReceiptRegistrationSeams.afterReceiptCommit?.(orderId)
  await registerReceiptAndProveObligation(orderId, claimed.reference, { ...claimed.receipt, settlementRateToBase: settlementRate })
  // PROVEN: retire the obligation row this transaction wrote (a caller's retry row is retired by the caller after ITS proof).
  if (claimed.ownsObligationRow) {
    await db.shoppingSyncLog.updateMany({ where: { id: claimed.obligationRowId, status: 'PENDING' }, data: { status: 'SYNCED', entityId: orderId, errorMessage: null, syncedAt: new Date() } })
  }
  return { blocked: false }
}

/** THE ONE TERMINAL PATH of a paid-block row that used up its retries, whether by mismatch retries or by exceptions: the row is retired FAILED, the operator is told once, loudly, that nothing will retry it any more. */
async function announcePaidBlockGaveUp(orderId: string, externalOrderId: string, reference: string, gaveUp: boolean): Promise<void> {
  if (!gaveUp) return
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'wc_paid_block_retry_gave_up',
    tag: 'sync',
    level: 'ERROR',
    description: `WooCommerce order ${reference} is paid, but IMS still disagrees with its total or currency (or the retry kept failing) after ${WC_PAID_BLOCK_MAX_ATTEMPTS} retries, so no receipt was recorded and the automatic retry has stopped. Bring the order into line with WooCommerce and record the payment on the order.`,
    metadata: { connector: 'woocommerce', externalOrderId },
  })
  await notifyActiveAdmins({ type: 'error', title: 'WooCommerce paid order has no receipt', message: `Order ${reference} is paid in WooCommerce but IMS could not record the receipt and stopped retrying. Record the payment on the order.`, actionUrl: `/sales/${orderId}` }).catch(() => undefined)
}

/** The same announcement for a row that gave up on the exception path, where only the WooCommerce order id is in hand. */
async function announcePaidBlockGaveUpForRow(externalOrderId: string, reference: string): Promise<void> {
  const link = await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId }, select: { orderId: true } })
  if (link) await announcePaidBlockGaveUp(link.orderId, externalOrderId, reference, true)
}

/** The three mirrored wclc duty/tax/handling components as SalesOrder columns (null = the order carries none). */
export function wclcComponentColumns(wcOrder: WcFullOrder): {
  wclcDutyComponent: string | null
  wclcTaxComponent: string | null
  wclcHandlingComponent: string | null
} {
  const c = readWclcOrderComponents(wcOrder)
  return { wclcDutyComponent: c.dutyComponent, wclcTaxComponent: c.taxComponent, wclcHandlingComponent: c.handlingComponent }
}

/**
 * The wclc components follow WooCommerce on an update, but the fee lines and the invoice built from them are NOT rebuilt. When a delivery moves a
 * component away from what was stored (so the split no longer matches the retained fee lines and invoice) an operator is told: one WARNING on the
 * order's activity naming the old and new values. Nothing is changed beyond the mirrored columns. A stored value that was not read (undefined) is not compared.
 */
async function warnWhenWclcComponentsMoved(
  orderId: string,
  wcOrder: WcFullOrder,
  stored: { wclcDutyComponent?: unknown; wclcTaxComponent?: unknown; wclcHandlingComponent?: unknown } | null,
): Promise<void> {
  if (!stored || !Array.isArray(wcOrder.meta_data)) return
  const incoming = wclcComponentColumns(wcOrder)
  const pairs: Array<[string, unknown, string | null]> = [
    ['duty', stored.wclcDutyComponent, incoming.wclcDutyComponent],
    ['import VAT', stored.wclcTaxComponent, incoming.wclcTaxComponent],
    ['handling', stored.wclcHandlingComponent, incoming.wclcHandlingComponent],
  ]
  const text = (v: unknown) => (v === null || v === undefined ? null : String(v))
  const moved = pairs.filter(([, before, after]) => {
    if (before === undefined) return false
    const b = text(before)
    if (b === null || after === null) return b !== after
    return !toDecimal(b).eq(toDecimal(after))
  })
  if (moved.length === 0) return
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'wc_duty_tax_components_changed',
    tag: 'sync',
    level: 'WARNING',
    description: `WooCommerce changed the duty/tax split of order ${wcOrder.number} after import (${moved.map(([name, b, a]) => `${name}: ${text(b) ?? 'none'} to ${a ?? 'none'}`).join('; ')}). `
      + 'The components shown on the order now follow WooCommerce, but the fee lines and the sales invoice were built from the earlier split and were not rebuilt. Check them against WooCommerce.',
    metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), moved: moved.map(([name, b, a]) => ({ name, before: text(b), after: a })) },
    resolveUser: false,
  })
}

export async function updateExistingWcOrderFromPayload(orderId: string, wcOrder: WcFullOrder, receiptPaymentId?: string, retryLogId?: string, snapshotVersion?: string): Promise<PaidBlockOutcome> {
  // A HAND-LINKED ORDER IS HANDLED OUTSIDE IMPORT (hand-link.ts). Every route onto a held order reaches this function, so this one test covers the
  // webhook, the by-id drain, the poll, the initial import and the pending-FX replay: no update, no receipt, no store-credit review, no
  // "edited in WooCommerce" exception, no address or note overwrite, no invoice-number capture.
  if (await isWcOrderHandLinked(wcOrder.id)) {
    noteHandLinkedSkip('update', wcOrder.id)
    await surfaceHandLinkedWooStatusChange(wcOrder)
    return { blocked: false }
  }
  // WOOCOMMERCE HAS ANONYMISED THIS ORDER (positive marker): mirror it FIRST, so the update below reads the erasure marker under the order lock
  // and withholds the placeholder values WooCommerce now holds. Idempotent (an erased order is a no-op); a failure throws and the delivery retries.
  // Every route onto a held order reaches this function, including the loser of a concurrent first-import create.
  if (isWcOrderAnonymised(wcOrder)) {
    await mirrorWcAnonymisation(orderId)
    await retireWcErasureObligation(wcOrder.id)
  }
  const transition = await planWcPaidTransition(orderId, wcOrder)
  await wcReceiptRegistrationSeams.afterPlan?.(orderId)
  await updateExistingWcOrderCore(orderId, wcOrder, transition.kind !== 'none')
  let outcome: PaidBlockOutcome = { blocked: false }
  if (transition.kind === 'record') outcome = await recordWcPaidTransition(orderId, wcOrder, transition.settlementRate, retryLogId, snapshotVersion)
  // The lines and total are never rewritten here; an edit in WooCommerce is surfaced instead (o3d-hqvrp.84). AFTER the paid step, because a paid
  // delivery whose total or currency disagrees with IMS already left its own durable obligation row (paid-block, retried until the two agree):
  // the total is not surfaced a second time then, so one disagreement is one row.
  await surfaceWcOrderEditDrift(orderId, wcOrder, { ignoreTotal: outcome.blocked })
  // READ-ONLY and behind `wc_order_divergence_detection_enabled` (off by default): reports price, shipping, discount and tax differences too, net of refunds. Writes nothing to the order; never throws.
  await surfaceWcOrderDivergence(orderId, wcOrder)
  if (transition.kind === 'blocked') throw transition.error
  // WHICHEVER BRANCH RAN (including a 'record' whose locked claim was lost to a concurrent delivery that committed the Payment but whose registration failed): every receipt this
  // path recorded for the order is proven registered before this returns, so a caller can never retire its pending row on a receipt with no obligation on record. Idempotent.
  if (transition.kind === 'record' || wcOrder.date_paid_gmt || receiptPaymentId) await redriveUnregisteredWcReceipts(orderId, receiptPaymentId)
  return outcome
}

/**
 * An inbound delivery for an ERASED order still carried real identity (WooCommerce was not anonymised; the erasure started in IMS, or WooCommerce's
 * own copy is stale). The identity columns were withheld; this is the line an operator can see. One WARNING per order per day, so a busy order's
 * redeliveries do not flood the log; it names the order and the storefront order id only, never the withheld data.
 *
 * WHAT THIS DOES NOT GUARD (so nobody assumes coverage): the raw WooCommerce payload copies IMS keeps for retry (admission-refusal queue,
 * pending-FX queue, refund parks, outbound tracking items) are not scrubbed here, and WooCommerce itself is never written to by an erasure. An
 * order that IMS does not yet hold can still be created from a queued pre-anonymisation payload; the anonymised delivery that follows erases it.
 */
async function recordRepopulationRefused(orderId: string, wcOrder: WcFullOrder): Promise<void> {
  // Best effort: a failure to WRITE this line must never fail the import it describes.
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const recent = await db.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'inbound_repopulation_refused', createdAt: { gte: since } }, select: { id: true } })
    if (recent) return
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'inbound_repopulation_refused',
      tag: 'sync',
      level: 'WARNING',
      description: 'A WooCommerce delivery for an erased order still carried personal data; the identity columns were not written back.',
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) },
      resolveUser: false,
    })
  } catch (e) {
    console.error('inbound_repopulation_refused: could not record', e instanceof Error ? e.constructor.name : typeof e)
  }
}

/**
 * CRM operator notice: a delivery for an order IMS already holds names a DIFFERENT storefront customer account than the first delivery did (staff moved the order
 * between accounts in WooCommerce). The stored id and the order's customer are left as they were; an operator decides whether the order belongs to the other person.
 * Ids are deliberately not in the entry (they name a person's account). Best effort and de-duplicated per day, like recordRepopulationRefused.
 */
export const CUSTOMER_ACCOUNT_MOVED_ACTION = 'inbound_customer_account_moved'
async function recordCustomerAccountMoved(orderId: string, wcOrder: WcFullOrder): Promise<void> {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const recent = await db.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: CUSTOMER_ACCOUNT_MOVED_ACTION, createdAt: { gte: since } }, select: { id: true } })
    if (recent) return
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: CUSTOMER_ACCOUNT_MOVED_ACTION,
      tag: 'sync',
      level: 'WARNING',
      description: 'WooCommerce now shows this order under a different customer account than when it was first imported (moved between accounts). The order kept its original customer and stored account; check whether it belongs to someone else.',
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) },
      resolveUser: false,
    })
  } catch (e) {
    console.error(`${CUSTOMER_ACCOUNT_MOVED_ACTION}: could not record`, e instanceof Error ? e.constructor.name : typeof e)
  }
}

async function updateExistingWcOrderCore(
  orderId: string,
  wcOrder: WcFullOrder,
  /** The unpaid -> paid transition is handled by the receipt rule above: this update must not set the paid flag itself. */
  paidTransitionHandledSeparately: boolean,
): Promise<void> {
  // STORE CREDIT ON AN ORDER IMS ALREADY HOLDS is NEVER recorded after creation: `storeCreditForeign` and the
  // discount are set once, by the credit-aware import, from one classification. A later delivery is
  // re-classified and compared with what the row holds; if the payload shows credit, or a conflict about
  // credit, that the row does not account for (an order older than the credit-aware import, a coupon changed
  // in WooCommerce after import), the order is put in REVIEW_REQUIRED, which every posting boundary and the
  // warehouse push refuse. Nothing is restated.
  let reclassified = classifyWcCouponLines(wcOrder.coupon_lines ?? [], wcOrder.meta_data, wcOrder.fee_lines)
  // The base-currency fallback of the contribution check applies only to an order in a currency other than the shop's base: re-read with it only
  // when the strict reading found a problem (the steady state reads nothing extra).
  let couponCurrencies: WcCouponCurrencies | undefined
  const statedCurrency = readWcOrderCurrency(wcOrder)
  if (reclassified.signalProblems.length > 0 && statedCurrency !== null) {
    couponCurrencies = { orderCurrency: statedCurrency, baseCurrency: await (await import('@/lib/base-currency')).getBaseCurrencyCode() }
    reclassified = classifyWcCouponLines(wcOrder.coupon_lines ?? [], wcOrder.meta_data, wcOrder.fee_lines, couponCurrencies)
  }
  const payloadCredit = reclassified.creditGross
  const payloadHasCreditConflict = reclassified.signalProblems.length > 0
  let reviewFlagged = false
  let repopulationRefused = false
  let customerAccountMoved = false
  let storedComponents: { wclcDutyComponent?: unknown; wclcTaxComponent?: unknown; wclcHandlingComponent?: unknown } | null = null
  await db.$transaction(async (tx) => {
    // Only a payload that shows credit or any credit-evidence problem can need a review; the steady state reads nothing.
    if (payloadCredit.gt(0) || payloadHasCreditConflict) {
      const stored = await tx.salesOrder.findUnique({
        where: { id: orderId },
        select: { storeCreditForeign: true, storeCreditAssessment: true },
      })
      if (stored && wcUpdateNeedsStoreCreditReview(wcOrder, stored, couponCurrencies)) {
        // The order row lock first, then a CONDITIONAL write that only ever moves to REVIEW_REQUIRED: idempotent,
        // so concurrent deliveries agree, and only the one that wrote logs.
        await lockSalesOrder(tx, orderId)
        // POSTING-TIME FENCE: not in the middle of an order-scoped posting that was authorised on the old state.
        await assertNoOrderPostingInFlightForReview(tx, orderId, new Date())
        const flagged = await tx.salesOrder.updateMany({
          where: { id: orderId, OR: [{ storeCreditAssessment: null }, { storeCreditAssessment: 'ASSESSED' }] },
          data: { storeCreditAssessment: 'REVIEW_REQUIRED' },
        })
        reviewFlagged = flagged.count === 1
      }
    }
    // ERASURE GUARD. Under the order row lock — the same lock the erasure takes before it writes — read whether
    // this order's personal data was erased. An erased order must not have identity written back onto it by a
    // routine redelivery: WooCommerce still holds the original (the erasure started elsewhere), so without this
    // the very next order.updated would undo the erasure silently. Only the identity columns are withheld; the
    // rest of the update (shipping, paid state, order number) proceeds exactly as before.
    await lockSalesOrder(tx, orderId)
    const erasure = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { erasedAt: true, editedInImsAt: true, externalUpdatedAt: true, externalCustomerId: true } })
    // The stored split is read only when this delivery carries one (an order without wclc components reads nothing extra).
    if (Array.isArray(wcOrder.meta_data) && Object.values(wclcComponentColumns(wcOrder)).some((v) => v !== null)) {
      storedComponents = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { wclcDutyComponent: true, wclcTaxComponent: true, wclcHandlingComponent: true } })
    }
    const erased = erasure?.erasedAt != null
    // EDITED IN IMS (owner-ruled desync, o3d-tgt2j policy): an operator edited this order here after confirming it, so WooCommerce's copy of the fields the edit can set (addresses, notes, shipping label / courier) is the
    // ORIGINAL and must not be written back over the edit. Paid state, the order number and the VAT number still mirror; the lines and total never did (see order-edit-drift.ts).
    // OLDER THAN WHAT IS STORED (o3d-hqvrp.85): frozen payloads are replayed in claim order, and a retried older delivery would overwrite the address, notes and
    // shipping method a newer one already applied (and the warehouse amendment pass would then push the reverted address). A delivery whose WooCommerce modified time
    // is OLDER than the one stored is not applied to those fields; paid state and the order number still mirror. A missing time on either side applies, as before.
    const incomingModifiedAt = parseWcGmtInstant(wcOrder.date_modified_gmt || wcOrder.date_modified || '')
    const storedModifiedAt = erasure?.externalUpdatedAt ?? null
    const staleDelivery = incomingModifiedAt !== null && !Number.isNaN(incomingModifiedAt.getTime()) && storedModifiedAt !== null && incomingModifiedAt.getTime() < storedModifiedAt.getTime()
    const keepImsEdit = erasure?.editedInImsAt != null || staleDelivery
    // A stale delivery must not move the wclc split or the per-line customs values either (and so reports no drift against what it did not write).
    if (staleDelivery) storedComponents = null
    // Recorded after the transaction (below). Only a delivery that still carries real identity counts: an anonymised delivery, or one whose placeholders
    // WooCommerce wrote, is the expected steady state and says nothing.
    customerAccountMoved = !erased && !staleDelivery && wcOrder.customer_id > 0 && erasure?.externalCustomerId != null && erasure.externalCustomerId !== wcOrder.customer_id
    repopulationRefused = erased && !isWcOrderAnonymised(wcOrder) && wcPayloadCarriesIdentity(wcOrder)
    await tx.shoppingOrderLink.updateMany({
      where: {
        connector: 'woocommerce',
        externalOrderId: String(wcOrder.id),
      },
      data: {
        externalOrderNumber: wcOrder.number,
        // The order key is the capability behind the storefront's invoice link, so an erased order does not get it back.
        ...(erased ? {} : { metadata: { externalOrderKey: wcOrder.order_key } }),
      },
    })
    const incomingPaidAt = wcOrder.date_paid_gmt && !paidTransitionHandledSeparately ? parseWcGmtInstant(wcOrder.date_paid_gmt) : null
    if (incomingPaidAt) await lockSalesOrder(tx, orderId)
    const paidBeforeUpdate = incomingPaidAt ? (await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paidAt: true } }))?.paidAt ?? null : null
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        externalOrderNumber: wcOrder.number,
        ...(erased || staleDelivery ? {} : { customerVatNumber: readWcCustomerVat(wcOrder) }),
        // The shipping label, method id and courier key are refreshed TOGETHER from the CURRENT first shipping line (the key
        // only while its stored label still matches the line's title, so an edited line clears it), and fill in orders imported
        // before they were kept. Stored values only: a WMS order already created is amended by the push sweep's amendment pass,
        // which decides what to send. A payload without shipping lines (empty or absent) leaves the last known values alone: an empty list is no evidence that the courier went away.
        ...(!keepImsEdit && Array.isArray(wcOrder.shipping_lines) && wcOrder.shipping_lines.length > 0
          ? (({ shippingService, courierKey, shippingMethodId }) => ({ shippingService, courierKey, shippingMethodId }))(mapWcShipping(wcOrder))
          : {}),
        // The wclc components FOLLOW WooCommerce on every delivery (stored as reported, never recomputed, D5; not personal data, so erased and
        // IMS-edited orders keep following them). No line or invoice is rebuilt from them (surfaceWcOrderEditDrift reports a moved split).
        ...(!staleDelivery && Array.isArray(wcOrder.meta_data) ? wclcComponentColumns(wcOrder) : {}),
        ...(erased || keepImsEdit
          ? {}
          : {
              billingAddress: mapWcAddress(wcOrder.billing),
              shippingAddress: mapWcAddress(wcOrder.shipping),
              notes: wcOrder.customer_note || null,
            }),
        // CRM: the storefront customer id the order was placed under is KEPT FROM THE FIRST DELIVERY. A positive id is written only when none is stored (a guest or
        // anonymised payload reports 0, which says nothing), never on an erased order (the id names the person's account) and never from a stale delivery. A LATER
        // delivery that carries a DIFFERENT id (staff moved the order to another account in WooCommerce) never overwrites it: the importer's update path does not move
        // the order's customer, so a rewritten id would point at an account the order's customer has no link to. It is reported as an operator notice below instead.
        ...(erased || staleDelivery || !(wcOrder.customer_id > 0) || erasure?.externalCustomerId != null ? {} : { externalCustomerId: wcOrder.customer_id }),
        // The stored modified time follows the newest delivery applied (it was only ever written on create).
        ...(!staleDelivery && incomingModifiedAt !== null && !Number.isNaN(incomingModifiedAt.getTime()) ? { externalUpdatedAt: incomingModifiedAt } : {}),
        paidAt: wcOrder.date_paid_gmt && !paidTransitionHandledSeparately ? parseWcGmtInstant(wcOrder.date_paid_gmt) : undefined,
        // o3d-psrx r2 — THE PAID FLAG'S PROVENANCE, WRITTEN BY THE SAME STATEMENT THAT SETS IT.
        //
        // This is the writer Codex found: an order imported UNPAID and paid in WooCommerce later.
        // Its SALES_INVOICE has already posted with `_registerPayment: false`, and NOTHING on this
        // path raises an INVOICE_PAYMENT afterwards — so the order ends up held as paid with no
        // local receipt and no registration, PERMANENTLY. The poller's reversal pass then read the
        // ledger's zero as `NOTHING_REGISTERED` ("IMS never told the ledger, so the zero is the
        // whole story"), cleared `paidAt`, and raised a chargeback credit note against a sale the
        // customer had genuinely paid for.
        //
        // `undefined` on the same condition as `paidAt`, not `null`: an unpaid payload must leave
        // BOTH columns exactly as they are, or a redelivery of the pre-payment webhook would wipe
        // the provenance off an order that is already paid and re-open the defect.
        unregisteredPaidAt: wcOrder.date_paid_gmt && !paidTransitionHandledSeparately ? parseWcGmtInstant(wcOrder.date_paid_gmt) : undefined,
      },
    })
    if (incomingPaidAt) await recordPaidStateChange(tx, { orderId, previousPaidAt: paidBeforeUpdate, paidAt: incomingPaidAt, source: 'wc-order-update' })
    if (incomingPaidAt) await restageReturnCasesOfOrder(tx, orderId, { code: 'order_paid', now: new Date() }, { onlyIfChanged: true })
    // The per-line customs value override follows WooCommerce too, matched on the WooCommerce line item id (the lines themselves are not rebuilt here).
    if (!staleDelivery && Array.isArray(wcOrder.line_items)) {
      for (const item of wcOrder.line_items) {
        // A line item that carries no meta list says nothing about the override: leave the stored value alone.
        if (typeof item?.id !== 'number' || !Array.isArray(item.meta_data)) continue
        // The gift-card flag too, where the delivery gives one: silence never clears what is stored (an operator's answer included).
        const giftCard = readWcGiftCardFlag(item)
        await tx.salesOrderLine.updateMany({
          where: { orderId, externalLineItemId: item.id },
          data: { wcCustomsUnitValue: readWcLineCustomsUnitValue(item), ...(giftCard === null ? {} : { giftCard }) },
        })
      }
    }
  })

  if (repopulationRefused) await recordRepopulationRefused(orderId, wcOrder)
  if (customerAccountMoved) await recordCustomerAccountMoved(orderId, wcOrder)
  await warnWhenWclcComponentsMoved(orderId, wcOrder, storedComponents)

  if (reviewFlagged) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: STORE_CREDIT_REVIEW_ACTION,
      tag: 'sync',
      level: 'ERROR',
      description: `WooCommerce order ${wcOrder.number} now shows ${payloadHasCreditConflict ? 'coupon records that disagree about store credit' : 'store credit'} `
        + 'that the order as imported does not account for. The order is HELD for store-credit review: IMS posts no sales invoice, credit '
        + 'note or payment for it and does not push it to the warehouse until an operator resolves it. Nothing was restated.',
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number, payloadCreditForeign: payloadCredit.toNumber(), conflict: payloadHasCreditConflict },
    })
  }

  // o3d-k26m.1: capture WooCommerce's invoice number the first time it appears. An order can
  // legitimately be imported before WooCommerce PDF Invoices has numbered its invoice, and a later
  // webhook redelivery — or the modified_after order poll, which sees the order again precisely
  // because writing that meta touches it — is the earliest moment IMS can learn the number.
  //
  // o3d-k26m.6/.7: and the two halves the capture used to be missing. It now RELEASES the invoice
  // that was held back for want of a number, so the advertised recovery actually produces an
  // invoice; and it may CORRECT a number captured before anything posted, instead of freezing the
  // first value WooCommerce ever reported. Both deliberately outside the transaction above: the
  // enqueue takes the order's row lock itself, and neither should be able to roll back the address
  // and payment updates that have nothing to do with them.
  const resolvedInvoiceNumber = resolveWcAccountingInvoiceNumber(wcOrder)
  if (!resolvedInvoiceNumber.ok) return

  // This runs for EVERY redelivery and for every order the poll re-reads, and the overwhelmingly
  // common case is "the number is already recorded and has not moved". One indexed read settles
  // that, so the steady state costs a row lookup rather than a locked transaction plus a queue scan.
  let so: { invoiceNumber: string | null; accountingInvoiceId: string | null } | null
  try {
    so = await db.salesOrder.findUnique({
      where: { id: orderId },
      select: { invoiceNumber: true, accountingInvoiceId: true },
    })
  } catch (error) {
    console.error(`[wc-import] could not read the invoice number state for ${orderId}:`, error)
    return
  }
  if (!so) return

  let usableInvoiceNumber = so.invoiceNumber?.trim() || null
  if (usableInvoiceNumber !== resolvedInvoiceNumber.invoiceNumber) {
    const applied = await applyResolvedWcInvoiceNumber(orderId, wcOrder, resolvedInvoiceNumber.invoiceNumber)
    if (!applied.usable) return
    usableInvoiceNumber = applied.invoiceNumber
  }
  if (!usableInvoiceNumber) return

  // An order with a ledger document has nothing held: the hold exists precisely because nothing was
  // ever queued. Skipping here also refuses, structurally, to release an invoice for an order that
  // has already been invoiced.
  if (so.accountingInvoiceId) return
  // With the switch on, a held invoice is checked against the order (and an untreated one treated) before the release looks at it; a difference or refusal keeps it PENDING with its reason and nothing is released.
  const reconciled = await reconcileHeldWcSalesInvoice(orderId, wcOrder).catch((error) => { console.error(`[wc-import] could not treat the held sales invoice for ${orderId}:`, error); return { outcome: 'refused' as const } })
  if (reconciled.outcome === 'refused') return
  // The release re-verifies a treated hold under its own order lock, immediately before it enqueues (`recheck`).
  await releaseHeldWcSalesInvoice(orderId, { externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number }, usableInvoiceNumber, { recheck: reconciled.recheck })
}

/**
 * Record WooCommerce's invoice number on the order — capturing it, leaving it, or correcting it.
 *
 * The rule is `decideStoredInvoiceNumberUpdate`; this is its wiring plus the two facts it needs
 * that only the database has. Taken under the order's row lock so the decision cannot be made
 * against a state that a concurrent accounting enqueue is in the middle of changing — that enqueue
 * takes the same lock (o3d-3zgy), so "nothing has committed to the stored number" stays true for
 * as long as it takes to act on it.
 *
 * Returns the number that is now on the order and whether it is safe to post under, so the caller
 * releases a held invoice under the CORRECTED number and never under a refused one.
 */
async function applyResolvedWcInvoiceNumber(
  orderId: string,
  wcOrder: WcFullOrder,
  incomingInvoiceNumber: string,
): Promise<{ usable: true; invoiceNumber: string } | { usable: false }> {
  const outcome = await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const so = await tx.salesOrder.findUnique({
      where: { id: orderId },
      select: { invoiceNumber: true, accountingInvoiceId: true },
    })
    if (!so) return null
    // Any connector. A FAILED row is NOT proof that nothing reached the ledger — a lost response
    // looks exactly like a failure — and o3d-f709: neither is a CANCELLED one. This read used to
    // say "every state except CANCELLED", on the ground that a cancelled row "commits to nothing";
    // the settlement writers and the post-time retirement of a claimed row both reach CANCELLED
    // without establishing that. Only a cancelled row carrying its own proof of a pre-call
    // abandonment drops out now, through the one rule in `ledger-standing.ts`.
    const salesInvoiceSyncRowCount = await countSalesInvoiceRowsThatMayHavePosted(tx, orderId)
    const decision = decideStoredInvoiceNumberUpdate({
      storedInvoiceNumber: so.invoiceNumber,
      incomingInvoiceNumber,
      accountingInvoiceId: so.accountingInvoiceId,
      salesInvoiceSyncRowCount,
    })

    if (decision.action === 'capture' || decision.action === 'correct') {
      // Compare-and-swap on the value we decided against, not a blind write.
      const from = decision.action === 'correct' ? decision.from : null
      const written = await tx.salesOrder.updateMany({
        where: { id: orderId, invoiceNumber: from },
        data: { invoiceNumber: decision.to },
      })
      if (written.count !== 1) return { decision, applied: false }
      await restageReturnCasesOfOrder(tx, orderId, { code: 'order_invoiced', now: new Date() }, { onlyIfChanged: true })
      // The incumbent's number is the evidence of the incumbent's invoice: the order is invoiced from the moment it is recorded (and a corrected number stays so).
      await recomputeSalesOrderInvoicingState(tx as unknown as InvoicingStateClient, orderId)
    }
    return { decision, applied: true }
  })

  if (!outcome) return { usable: false }
  const { decision, applied } = outcome

  if (decision.action === 'refuse-correction') {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'sales_invoice_number_correction_refused',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `WooCommerce order ${wcOrder.number} now reports invoice number ${decision.to}, but IMS keeps `
        + `${decision.from}: ${decision.reason}`,
      metadata: {
        connector: 'woocommerce',
        externalOrderId: String(wcOrder.id),
        externalOrderNumber: wcOrder.number,
        storedInvoiceNumber: decision.from,
        storefrontInvoiceNumber: decision.to,
      },
      resolveUser: false,
    }).catch(() => {})
    // The STORED number stays the truth for posting; a held invoice still releases under it.
    return { usable: true, invoiceNumber: decision.from }
  }

  if (decision.action === 'refuse-capture') {
    // o3d-k26m.5: the empty-column case that is NOT an innocent backfill. Every WooCommerce order
    // invoiced before o3d-k26m.1 has an empty column and a live Xero document numbered `INWC-…`;
    // writing WooCommerce's number in would make the next SALES_INVOICE_UPDATE try to renumber that
    // document onto the number xeroom is using.
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'sales_invoice_number_capture_refused',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `WooCommerce order ${wcOrder.number} reports invoice number ${decision.to}, but IMS will not record it: `
        + decision.reason,
      metadata: {
        connector: 'woocommerce',
        externalOrderId: String(wcOrder.id),
        externalOrderNumber: wcOrder.number,
        storefrontInvoiceNumber: decision.to,
      },
      resolveUser: false,
    }).catch(() => {})
    return { usable: false }
  }

  if (decision.action === 'correct' && applied) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'sales_invoice_number_corrected',
      tag: 'accounting',
      level: 'INFO',
      description:
        `WooCommerce order ${wcOrder.number} changed its invoice number from ${decision.from} to ${decision.to}. `
        + 'Nothing had been posted or queued under the old one, so IMS took the new number.',
      metadata: {
        connector: 'woocommerce',
        externalOrderId: String(wcOrder.id),
        externalOrderNumber: wcOrder.number,
        previousInvoiceNumber: decision.from,
        invoiceNumber: decision.to,
      },
      resolveUser: false,
    }).catch(() => {})
  }

  if (!applied) {
    // The compare-and-swap lost to a concurrent writer. Nothing is known about what is on the
    // order now, so do not release anything under a number we did not write.
    return { usable: false }
  }
  return { usable: true, invoiceNumber: decision.action === 'unchanged' ? decision.stored : decision.to }
}

/**
 * Park the sales-invoice payload for an order WooCommerce has not numbered yet (o3d-k26m.6).
 *
 * One row per order, replaced rather than appended: a re-import before the number arrives rebuilds
 * the payload from the newer WooCommerce snapshot, and the invoice that eventually posts should be
 * the one built from what the storefront says NOW, not from the first snapshot ever seen.
 */
async function holdWcSalesInvoiceForMissingNumber(params: {
  salesOrderId: string
  wcOrder: WcFullOrder
  orderNumber: string
  metaKey: string
  accountingPayload: Record<string, unknown>
  /** o3d-j625: the chart the frozen account codes came from, parked with them. */
  chartConnector: AccountingConnectorId | null
}): Promise<void> {
  // One order-locked transaction: the marker is read under the lock and the parked contact block is the real one or the placeholder
  // accordingly, so an erasure between the order create and this park cannot leave identity in the hold.
  await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, params.salesOrderId)
    const erased = await orderIsErasedInTx(tx, params.salesOrderId)
    const held = buildHeldSalesInvoicePayload({
      externalOrderId: String(params.wcOrder.id),
      externalOrderNumber: params.wcOrder.number,
      salesOrderId: params.salesOrderId,
      orderNumber: params.orderNumber,
      metaKey: params.metaKey,
      accountingPayload: erased ? scrubContactInAccountingPayload(params.accountingPayload) : params.accountingPayload,
      chartConnector: params.chartConnector,
    })
    const jsonPayload = JSON.parse(JSON.stringify(held)) as Prisma.InputJsonValue
    const data = {
      connector: 'woocommerce',
      direction: 'FROM_CONNECTOR' as const,
      status: 'PENDING' as const,
      entityType: 'SalesOrder',
      entityId: params.salesOrderId,
      externalId: String(params.wcOrder.id),
      // o3d-xnwu r8: the hold names its own family, so it is neither admitted by the refund-park
      // predicate (which would offer refund recoveries on an invoice) nor able to select a park.
      recordKind: HELD_SALES_INVOICE_RECORD_KIND,
      payload: jsonPayload,
      errorMessage: `Waiting for ${params.metaKey} on WooCommerce order ${params.wcOrder.number} before the sales invoice can be posted.`,
      syncedAt: null,
    }
    const existing = await tx.shoppingSyncLog.findFirst({
      where: heldSalesInvoiceQueueWhere({ salesOrderId: params.salesOrderId }),
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    })
    if (existing) {
      await tx.shoppingSyncLog.update({ where: { id: existing.id }, data })
    } else {
      await tx.shoppingSyncLog.create({ data })
    }
    // The hold IS the obligation: the owed mark clears in the transaction that records it.
    await tx.salesOrder.updateMany({ where: { id: params.salesOrderId }, data: { salesInvoiceOwedAt: null } })
  }, { maxWait: 5_000, timeout: 20_000 })
}

/**
 * Queue the sales invoice that was held back for want of a number (o3d-k26m.6).
 *
 * ENQUEUE FIRST, MARK THE ROW SECOND. A crash between the two leaves the row PENDING, so the
 * release sweep does it again — and the enqueue carries a deterministic idempotency key on
 * (order, number), which is what `queueXeroSync` dedupes on, so the second release finds the sync
 * row already there and adds nothing. The other order would be worse in the way that matters: a
 * crash after marking the row SYNCED but before enqueueing strands the invoice permanently, which
 * is the exact defect being fixed.
 *
 * AND THE ENQUEUE IS VERIFIED, NOT ASSUMED (Codex round 3). `queueAccountingSync` returns void and
 * RETURNS EARLY, silently, in several ordinary states: no accounting connector is active, the
 * connector's sync is switched off, this sync type's posting mode is `off`, or the sales order was
 * hard-deleted between the import and the enqueue (o3d-hrak). None of them throws, so the catch
 * below never sees them — and round 2 then marked the row SYNCED with "the sales invoice was
 * queued", which was false. The held invoice would never post and the one row that knew it was
 * waiting had just been closed, which is the exact defect this module exists to end, reintroduced
 * one line later.
 *
 * So the release ASKS THE DATABASE whether the sync row is really there, under the same key and
 * the same status set the enqueue itself dedupes on — the answer comes from the same place the
 * work has to come from, rather than from a return value the callee does not give.
 *
 * AND A FAILURE HAS SOMEWHERE TO GO (Codex round 4). "It stays PENDING and the next redelivery or
 * poll retries it" was not true: this function is only ever reached from an import of the order,
 * and the storefront event that would cause one — WooCommerce writing the number — is the very
 * event that has just been consumed. The failure that is left is therefore permanent by
 * construction, which is precisely the shape of retry that never fires. The row still stays PENDING
 * and now says WHY on its own errorMessage, and {@link retryHeldWcSalesInvoiceReleases} — driven by
 * the reconcile cron, not by an order event — is what comes back for it.
 */
type HeldReleaseOrderRef = {
  externalOrderId: string
  externalOrderNumber: string
}

/**
 * What happened to the invoice that was held back. The import path ignores it; the sweep counts it.
 *
 * `not-queued` is the one that matters: the hold is still PENDING, still owed an invoice, and the
 * only thing that will try again is the sweep.
 */
/** The closing note of a hold whose release the producer-side hold recorded as a shadow. Names no claim about the owner's ledger. */
export const HELD_SALES_INVOICE_SHADOWED_MESSAGE = (invoiceNumber: string): string =>
  `Closed as a shadow: WooCommerce assigned invoice number ${invoiceNumber}, but writes to the ledger are held on this installation, so IMS recorded the sales invoice as a shadow instead of queueing it. IMS did not send it, and this does not say whether the ledger's owner has written it: check the ledger before acting.`

/** The closing note of a hold whose release the enqueue answered `handled-by-hand`: a human posted the invoice, so there is nothing left to queue. */
export const HELD_SALES_INVOICE_HANDLED_MESSAGE = (invoiceNumber: string): string =>
  `Closed as handled by hand: WooCommerce assigned invoice number ${invoiceNumber}, and this invoice was already posted or marked handled by hand in the ledger, so IMS queued nothing.`

export type HeldSalesInvoiceReleaseOutcome = 'no-hold' | 'released' | 'unreadable' | 'not-queued' | 'shadowed' | 'handled' | 'read-failed'

/** Keep the hold PENDING, but stop it claiming to be waiting for a number that has already arrived. */
async function noteHeldReleaseFailure(rowId: string, message: string): Promise<void> {
  await db.shoppingSyncLog.update({
    where: { id: rowId },
    data: { errorMessage: message, syncedAt: null },
  }).catch((error) => {
    console.error(`[wc-import] could not record why the held sales invoice ${rowId} was not released:`, error)
  })
}

/** Re-checks a treated hold against the order INSIDE the release's own order-locked transaction, immediately before it enqueues; the hold it returns is the one that is released. */
type HeldRecheck = (tx: Prisma.TransactionClient) => Promise<{ ok: true; held: HeldSalesInvoicePayload } | { ok: false; reason: string }>
/**
 * THE REGIME POLICY A TREATED HOLD WAS PARKED UNDER: every setting `buildEuVatRegimeInputFromSettings` and the treatment read to decide the regime (the regime mode, the gift-card flag cut-in, the IOSS and DDP accounts), recorded on the hold's treatment marker.
 * The scheduled sweep has no WooCommerce order and cannot re-verify, so it fails closed: it releases a treated hold only if the policy now in force equals the recorded one, otherwise the hold stays PENDING and a re-import (which re-verifies against the order) decides.
 */
/** Records the policy the treatment DECIDED under (its one read, carried on the outcome) on a treated hold's marker. It reads no setting. With no snapshot nothing is recorded, and the sweep then refuses the hold (fail closed). */
function withRegimePolicy(payload: Record<string, unknown>, policy: RegimePolicy | undefined): Record<string, unknown> {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as Record<string, unknown> | null | undefined
  if (marker?.applied !== true || policy === undefined) return payload
  return { ...payload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { ...marker, regimePolicy: policy } }
}
/** Null when the policy in force equals the one the hold was parked under; otherwise why the sweep must not release it, and which ACCOUNT settings changed (those a re-import cannot adopt: the regime stamp is write-once and the treated lines carry their accounts). */
async function regimePolicyChange(payload: Record<string, unknown>): Promise<{ problem: string; accountsChanged: string[] } | null> {
  const difference = await regimePolicyDifference((payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { regimePolicy?: unknown } | null | undefined)?.regimePolicy)
  return difference === null ? null : { problem: difference.problem.replace('since it was prepared', 'since it was parked').replace('it was prepared before', 'it was parked before'), accountsChanged: difference.accountsChanged }
}

/**
 * THE SWEEP AND THE REVERSE-CHARGE SWAP. The scheduled number-release sweep has no WooCommerce order, so it cannot re-type a treated hold the way a re-import does (`adaptTreatedToSwap`). A treated ordinary-route (route none) hold whose binding has a reverse-charge rate is therefore released by the sweep only if the swap setting is
 * exactly the one the hold recorded and is not empty (a reverse-charge line parked with no swap sits on its taxable code; one parked on a different swap sits on that code). Otherwise it stays PENDING and says to re-import the order. Null when the sweep may go on.
 */
async function sweepSwapProblem(payload: Record<string, unknown>): Promise<string | null> {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { route?: unknown; taxBinding?: unknown } | null | undefined
  // The scheme and B2B routes post goods on their own zero-rated type: the swap decides nothing there.
  if (marker?.route !== 'none') return null
  const binding = marker?.taxBinding as { rates?: unknown; lines?: unknown; lineRateIds?: unknown; reverseChargeSalesTaxType?: unknown } | null | undefined
  // FAIL CLOSED: with no recorded line rates nothing can prove the hold carries no reverse-charge line (a category- or default-resolved line has no other record), so the sweep leaves it for a re-import.
  if (binding === null || binding === undefined || !Array.isArray(binding.lines)) return 'its tax binding does not record the lines\u2019 rates, so it cannot be shown to carry no reverse-charge line'
  // The swap only ever changes a GOODS line (shipping, the order discount and the explicit no-tax lines never take it), so the test is on the goods lines' resolved rates, whatever their source (a WooCommerce rate, the category resolver or the order default): the same rule as `resolveWcReverseChargeLines`.
  // A line needs the swap if the flag recorded at park time OR the flag now says reverse-charge; if the two disagree the rate changed while the hold waited, and the sweep keeps the hold for a re-import.
  const lines = binding.lines as Array<{ rateId?: unknown; source?: unknown } | null>
  const lineRateIds = Array.isArray(binding.lineRateIds) ? binding.lineRateIds as unknown[] : []
  const recordedRates = (typeof binding.rates === 'object' && binding.rates !== null ? binding.rates : {}) as Record<string, { reverseCharge?: unknown; nowReverseCharge?: unknown }>
  const ids = [...new Set(lines.filter((l) => l !== null && l.source !== 'no-tax').map((l) => l!.rateId).filter((id): id is string => typeof id === 'string' && id !== ''))]
  const ratesNow = ids.length === 0 ? new Map<string, { reverseCharge: boolean | null }>() : await currentTaxRates(db, ids)
  let hasReverseChargeLine = false
  for (const [idx, line] of lines.entries()) {
    if (line === null || line.source === 'no-tax') continue
    const wcId = line.source === 'woo-rate' ? lineRateIds[idx] : null
    const recordedInputs = typeof wcId === 'number' ? recordedRates[String(wcId)] : undefined
    const recordedFlag = recordedInputs === undefined ? null : (recordedInputs.nowReverseCharge ?? recordedInputs.reverseCharge)
    if (typeof line.rateId !== 'string' || line.rateId === '') {
      if (recordedFlag === true) return 'a reverse-charge rate it was parked on is no longer resolved for its line'
      continue
    }
    const rateNow = ratesNow.get(line.rateId)
    if (rateNow === undefined) return 'the tax rate of one of its lines can no longer be read'
    const flagNow = rateNow.reverseCharge === true
    if (typeof recordedFlag === 'boolean' && recordedFlag !== flagNow) return `the reverse-charge flag of the tax rate on line ${idx + 1} changed while it was held (it was ${recordedFlag ? 'on' : 'off'} and is ${flagNow ? 'on' : 'off'} now)`
    if (flagNow || recordedFlag === true) hasReverseChargeLine = true
  }
  if (!hasReverseChargeLine) return null
  const recorded = typeof binding.reverseChargeSalesTaxType === 'string' ? binding.reverseChargeSalesTaxType.trim() : ''
  const now = ((await (await import('@/lib/accounting')).getAccountingSettings()).reverseChargeSalesTaxType ?? '').trim()
  if (recorded === now && now !== '') return null
  return recorded === now
    ? 'it carries a reverse-charge line but was parked with no reverse-charge sales tax type, and none is set now'
    : `the reverse-charge sales tax type was ${recorded === '' ? 'not set' : `"${recorded}"`} when it was parked and is ${now === '' ? 'not set' : `"${now}"`} now, so its reverse-charge lines are not on the type that would be posted`
}

class HeldRecheckRefusal extends Error {
  /** `mark`: the order changed (mark the hold order_changed); otherwise the hold is already marked, gone or replaced and is left as it is. */
  constructor(readonly reason: string, readonly mark: boolean) { super(reason) }
}

/** The order changed after the invoice was held: mark the hold so nothing releases or re-treats it, and say what is needed. */
async function markHeldInvoiceOrderChanged(orderId: string, rowId: string, what: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const current = await tx.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
    if (!current || current.id !== rowId || !isHeldSalesInvoicePayload(current.payload)) return
    const currentHeld: HeldSalesInvoicePayload = current.payload
    await tx.shoppingSyncLog.update({
      where: { id: rowId },
      data: {
        payload: { ...currentHeld, accountingPayload: { ...currentHeld.accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: false, reason: 'order_changed' } } } as unknown as Prisma.InputJsonValue,
        errorMessage: `This held invoice was NOT released: the order changed after it was held (${what}) and needs its invoice rebuilt. NOTHING was queued.`,
        syncedAt: null,
      },
    })
  })
}

/**
 * A HELD INVOICE IS CHECKED AGAINST THE ORDER ON RE-IMPORT, BEFORE ANYTHING IS RELEASED (switch on only; with it off nothing here runs).
 *
 *   TREATED HOLD (marker applied:true). WooCommerce can change the order between the hold and the number. The parked payload is compared with the order as it is now (lines, discounts, shipping, fees, the document total: lib/connectors/woocommerce/sync/held-invoice-verification.ts) and the
 *   treatment is re-resolved from the current facts (the regime, VAT account, zero-rated type and VAT amount) and compared with what was parked and with the order's stamp, in one order-locked transaction. Any difference keeps the hold PENDING.
 *   UNTREATED HOLD (no marker, applied:false). The parked lines are first verified against the order the same way, then the treatment is applied to the parked payload (only the treatment is added, as only the number is on release) and the payload replaced under the order lock.
 * A difference or a refusal leaves the hold PENDING with the reason and the release is not attempted. A hold whose order changed is marked (applied:false, reason order_changed), so neither the sweep nor a later re-import releases or re-treats it: an invoice built from an order that has changed
 * has to be rebuilt, and there is no automatic rebuild of a held invoice. Store-credit orders are left alone. The held-release sweep has no WooCommerce order in hand, so it does not compare; it only refuses holds that are not marked applied:true.
 */
/**
 * The importer's own reconciliation of the document it builds with the order: the shipping tax resolved, every component's tax compared with what WooCommerce charged, and rates that moved money but are unmapped or inactive.
 * ONE function for the import and for the re-evaluation of a held invoice stamped `_taxUnreconciled`, so a hold is only released when the very test that stamped it now passes.
 */
export function reconcileWcDocumentWithOrder(
  wcOrder: WcFullOrder,
  mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>,
  resolution: Awaited<ReturnType<typeof resolveWcOrderTaxResolution>>,
  shippingForeign: ReturnType<typeof mapWcShipping>['shippingForeign'],
  currency: string,
) {
  const { wcResolvedById, lineTaxResolved, accountingTaxType, taxRateValue, orderDefaultTaxRateId } = resolution
  const orderMoneyDigits = currencyMinorUnits(currency)
  const shippingTax = resolveWcShippingTaxRate({
    shippingLines: wcOrder.shipping_lines,
    shippingNetForeign: shippingForeign,
    rateById: wcResolvedById,
    orderDefault: { accountingTaxType, taxRateValue, taxRateId: orderDefaultTaxRateId },
    exportZeroRate: resolution.exportZeroRate,
    namedZeroRates: resolution.namedZeroRates,
    convertedTaxAllowance: resolution.convertedTaxAllowance,
    currency,
  })
  const documentTaxReconciliation = reconcileWcDocumentTax([
    ...mappedLines.map((l, idx) => ({
      label: l.sku || l.description || `line ${idx + 1}`,
      netForeign: toDecimal(l.qty).mul(toDecimal(l.unitPriceForeign)).sub(toDecimal(l.discountAmount)),
      // A reverse-charge sales line carries NO tax on the invoice — the notional VAT nets to zero,
      // which is why Woo reports none on it either. Modelling it at the mapped rate would invent a
      // disagreement on every RC order.
      rateValue: lineTaxResolved[idx]?.reverseCharge ? 0 : (lineTaxResolved[idx]?.taxRateValue ?? 0),
      reportedTaxForeign: l.taxForeign,
    })),
    {
      label: 'Shipping',
      netForeign: shippingForeign,
      rateValue: shippingTax.rateValue,
      reportedTaxForeign: wcOrder.shipping_lines.reduce<Decimal>(
        (sum, line) => addMoney(sum, toDecimal(line.total_tax ?? 0)),
        toDecimal(0),
      ),
      ...(shippingTax.convertedRounding ? { allowanceForeign: resolution.convertedTaxAllowance } : {}),
    },
  ], currency)
  // A rate that moved money and is unmapped or inactive (lib/domain/accounting/wc-rate-money-refusal.ts) stamps the document as surely as a tax
  // mismatch does: same refusal at the poster, and no payment registered against a document that will not post.
  const rateMoneyRefusal = describeWcRateMoneyRefusal(String(wcOrder.number), findWcRateMoneyProblems(wcOrder, resolution.moneyCheckRates))
  const taxMismatchReason = !shippingTax.resolved || !documentTaxReconciliation.reconciles
    ? (resolution.zeroTaxUnresolved ? `${resolution.zeroTaxUnresolved} ` : '') + `The tax the accounting document would produce does not match the tax WooCommerce charged on order `
      + `${wcOrder.number}, so the invoice would not total the order's ${wcOrder.total}. `
      + (shippingTax.resolved ? '' : `${shippingTax.reason} `)
      + documentTaxReconciliation.disagreements
        // Figures at the ORDER currency's own precision (o3d-cyn r4): `toFixed(2)` printed a
        // whole-yen tax as "101.00" and a three-decimal one as "5.00", hiding the fils the
        // disagreement is actually in.
        .map((d) => `${d.label}: document ${d.modelledTax.toFixed(orderMoneyDigits)} vs WooCommerce ${d.reportedTax.toFixed(orderMoneyDigits)}`)
        .join('; ')
    : (resolution.zeroTaxUnresolved ?? null)
  const unreconciledReason = [taxMismatchReason, rateMoneyRefusal].filter((r): r is string => r !== null).join(' ') || null
  const documentTotalsToTheOrder = shippingTax.resolved && documentTaxReconciliation.reconciles && rateMoneyRefusal === null && !resolution.zeroTaxUnresolved
  return { shippingTax, documentTaxReconciliation, rateMoneyRefusal, documentTotalsToTheOrder, taxMismatchReason, unreconciledReason }
}


/**
 * THE ACCOUNTING-RELEVANT CORE OF THE INVOICE THE IMPORTER BUILDS FOR A WOOCOMMERCE ORDER, as a pure function of the order, its resolved tax types and the settings: lines (description, quantity, unit amount, tax type, account, discount, kind),
 * shipping and the order-level discount (amount, account, type), the amount basis, the payment legs and the not-reconciled stamp. The import wraps it with identity and timing (contact, dates, reference, receipt ids), and a held invoice is compared
 * with a FRESH call of it on the current order before it is released, so what is compared is what would be sent, not a list of facts someone remembered to check.
 */
/** Is there a cash part to register: the WooCommerce order total (which already excludes the store credit) is a positive amount. */
function settledCashPart(wcOrder: Pick<WcFullOrder, 'total'>): boolean {
  const total = Number(wcOrder.total)
  return Number.isFinite(total) && total > 0
}

/**
 * THE ARITHMETIC OF AN ORDER AGAINST ITS OWN TOTAL, from WooCommerce's own line, fee and shipping figures. One function for the import (which refuses on it) and the fresh
 * build a held invoice is compared with, so both see the same `rounded` verdict.
 */
export function reconcileWcOrderTotal(
  wcOrder: WcFullOrder,
  coupons: Pick<ReturnType<typeof planWcOrderCoupons>, 'orderLevelDiscount' | 'storeCreditForeign' | 'storeCreditAmounts'>,
  orderTotalForeign: Decimal,
  currency: string,
) {
  const reported = wcReportedOrderAmounts(wcOrder)
  const hasCredit = coupons.storeCreditForeign.gt(0)
  const credits = coupons.storeCreditAmounts.filter((c) => c.gt(0))
  return checkWcStoreCreditReconciles({
    subtotalForeign: reported.goodsNet,
    taxForeign: reported.tax,
    shippingForeign: reported.shipping,
    orderLevelDiscountForeign: toDecimal(coupons.orderLevelDiscount),
    storeCreditForeign: coupons.storeCreditForeign,
    orderTotalForeign,
    currency,
    shortfallOnly: !hasCredit,
    componentCount: countWcRoundedComponents(wcOrder),
    ...(credits.length > 0 ? { smallestStoreCreditForeign: credits.reduce((a, b) => (b.lt(a) ? b : a)) } : {}),
  })
}

/** What the accounting document of a rounding-accepted order must total: the order total plus the store credit settled against the document (it states the full goods value). */
export function wcPinnedLedgerTotal(orderTotalForeign: Decimal, storeCreditForeign: Decimal): number {
  return orderTotalForeign.add(storeCreditForeign).toNumber()
}

/**
 * The gift card lines of a mapped order: the shop's flag, or an operator's answer where the shop does not say (gift-card-line-resolution.ts), or, where neither says, the product being a gift card (gift-card-product.ts). Such a line with no VAT is marked for No VAT
 * (`giftCardNoTax`) whatever zero rate WooCommerce named on it. Marked IN PLACE: the mapped objects carry identity other code keys on (the ambiguous-SKU set).
 */
async function markWcGiftCardLines(wcOrderId: number | string, mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>, options: { learnProducts?: boolean } = {}): Promise<void> {
  const answers = await loadGiftCardLineResolutions(db, await currentGiftCardStoreIdentity(), String(wcOrderId))
  const said = mappedLines.map((line) => line.giftCard ?? (line.externalLineItemId != null ? answers.get(line.externalLineItemId) : undefined))
  // Only the import itself writes: the shadow report and the held-invoice checks read through here and must change nothing.
  if (options.learnProducts) await rememberGiftCardProducts(db, mappedLines.flatMap((line, index) => (said[index] === true ? [line.productId] : [])))
  const fromProduct = await withProductGiftCardMark(db, mappedLines.map((line, index) => ({ productId: line.productId, giftCard: said[index] })))
  for (const [index, line] of mappedLines.entries()) {
    const giftCard = fromProduct[index]!.giftCard ?? undefined
    if (giftCard === undefined) continue
    // "Not a gift card" is stored like the shop's own "no" (`false`), never left as "nobody said".
    line.giftCard = giftCard
    if (giftCard && line.taxForeign <= 0.000001) line.giftCardNoTax = true
  }
}

/** Why the mapped order's gift card lines cannot be posted, or null. */
function wcGiftCardProblem(mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>, settings: { salesAccount: string; storeCreditSoldAccount?: string | null }): string | null {
  return giftCardLinesProblem(mappedLines.map((l) => ({ giftCard: l.giftCard, name: l.description ?? l.sku, tax: l.taxForeign })), settings)
}

/**
 * A PARKED INVOICE'S GIFT CARD LINES, AS THEY ARE BUILT NOW: on the liability account, No VAT, bound to no rate. Like the reverse-charge swap, the account is a setting and not a fact about
 * the order, so setting or changing it while a hold waits is never an order change. Lines are index-aligned with the mapped order lines.
 */
function adaptParkedGiftCardLines(payload: Record<string, unknown>, mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>, soldAccount: string): Record<string, unknown> {
  if (!Array.isArray(payload.lines) || !mappedLines.some((l) => l.giftCard === true)) return payload
  const lines = (payload.lines as Array<Record<string, unknown>>).map((line, idx) => {
    if (mappedLines[idx]?.giftCard !== true) return line
    const { taxRateId: _rate, taxRateBasis: _basis, ...rest } = line
    void _rate
    void _basis
    return { ...rest, accountCode: soldAccount, taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }
  })
  return { ...payload, lines }
}

export function buildWcInvoiceCore(p: {
  wcOrder: WcFullOrder
  mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>
  lineRateIds: ReadonlyArray<string | null | undefined>
  ratesNow: Awaited<ReturnType<typeof currentTaxRates>>
  invoiceTaxTypes: WcInvoiceTaxTypes
  shippingRateId: string | null | undefined
  orderDefaultTaxRateId: string | null | undefined
  settings: { salesAccount: string; shippingAccount?: string | null; discountAccount?: string | null; storeCreditSoldAccount?: string | null }
  amounts: { lineAmountsIncludeTax: boolean; shippingAmount: number | undefined; orderLevelDiscountAmount: number | undefined }
  documentTotalsToTheOrder: boolean
  hasStoreCredit: boolean
  /** Store-credit settlement is ON and the order's credit is settled by the poster (lib/domain/accounting/store-credit-settlement.ts): the payment for the order total (the cash part) is then registered. Absent = a credit order registers none, as ever. */
  storeCreditSettled?: boolean
  /** Set only for an order accepted on the rounding allowance (`wcPinnedLedgerTotal`): the document must total exactly this, or it is refused. Absent = the payload is unchanged. */
  pinnedLedgerTotal?: number | null
  unreconciledReason: string | null
  /** The coupon-discount switch is ON and its effective date reached, read by the CALLER (this function is pure). Absent = the netted shape. Never set for the fresh build a held invoice is compared with: the shape is not compared (see held-invoice-verification.ts). */
  couponDiscountToAccount?: boolean
  /** The configured warranty coupon codes (lower case): an order using one never takes the discount shape, like the built-in excluded codes. Absent/empty = none configured. */
  warrantyCouponCodes?: ReadonlyArray<string>
}): Record<string, unknown> {
  const { wcOrder, mappedLines, ratesNow, invoiceTaxTypes, settings, documentTotalsToTheOrder, hasStoreCredit, unreconciledReason } = p
  // THE DISCOUNT SHAPE OF THIS INVOICE (lib/domain/accounting/coupon-discount-shape.ts): stamped only when the switch is effective, a discount account is mapped, every coupon on the order is a genuine
  // one (no store credit, no unknown type, no warranty/giveaway code), no store credit paid part of it, and at least one line is actually discounted (a line discounted to nothing is a free item, not a discount).
  const couponShape = p.couponDiscountToAccount === true
    && !!settings.discountAccount
    && !hasStoreCredit
    && couponsAllowDiscountShape(classifyWcCouponLines(wcOrder.coupon_lines ?? [], wcOrder.meta_data, wcOrder.fee_lines).lines, p.warrantyCouponCodes ?? [])
    && mappedLines.some((l) => couponLineTakesDiscountShape({ quantity: l.qty, unitAmount: l.unitPriceForeign, discountAmount: l.discountAmount }))
  const { lineAmountsIncludeTax, shippingAmount, orderLevelDiscountAmount } = p.amounts
  const lineRateNow = (idx: number) => (p.lineRateIds[idx] ? ratesNow.get(p.lineRateIds[idx]!) : undefined)
  const shippingRateNow = p.shippingRateId ? ratesNow.get(p.shippingRateId) : undefined
  const defaultRateNow = p.orderDefaultTaxRateId ? ratesNow.get(p.orderDefaultTaxRateId) : undefined
  const shippingTypeNow = invoiceTaxTypes.shipping.type ?? undefined
  return {
    lines: mappedLines.map((l, idx) => {
      const rateNow = lineRateNow(idx)
      const lineTaxType = invoiceTaxTypes.lines[idx]!.type ?? undefined
      return {
      itemCode: l.productId ? (l.sku || undefined) : undefined,
      description: l.description ?? l.sku ?? 'Item',
      quantity: l.qty,
      unitAmount: l.unitPriceForeign,
      // A gift card is money owed, not a sale: the liability account, or none at all (lib/domain/accounting/gift-card-sold-account.ts).
      accountCode: l.giftCard === true ? (l.giftCardNoTax ? giftCardSoldAccountCode(settings) : '') : settings.salesAccount,
      // audit-H1b: swap reverse-charge LINE items to the RC tax code, same
      // as the native invoice push (resolveSalesLineTaxType), so a WC
      // reverse-charge order's goods lines post on the RC VAT boxes — not
      // the standard code. Every resolution path (resolver-derived, mapped
      // WC rate, forceNoTax) now carries a real reverseCharge flag.
      taxType: lineTaxType,
      // The rate that code was read from (never sent), with the basis the code was derived on (a sales goods line, lib/accounting/reverse-charge.ts): the guard recomputes the type from the rate as
      // it is now. A forced no-tax fee line has no rate-derived code and is not bound.
      ...((mappedLines[idx]?.isFeeLine === true && mappedLines[idx]?.forceNoTax) || mappedLines[idx]?.giftCardNoTax ? {} : rateBinding(rateNow?.id, 'sales_line')),
      // The ONE line kind this importer may post on NONE: it says why, so the connector accepts it (lib/domain/accounting/sales-document-tax-types.ts).
      // Any other line that resolves to NONE - a mapped rate whose own code is NONE, such as WooCommerce rate 182 - is refused.
      ...(mappedLines[idx]?.isFeeLine === true && mappedLines[idx]?.forceNoTax ? { noTaxKind: 'fee-no-tax' as const } : mappedLines[idx]?.giftCardNoTax ? { noTaxKind: 'gift-card-no-tax' as const } : {}),
      discountAmount: l.discountAmount > 0 ? roundDecimalNumber(l.discountAmount, 4) : undefined,
      }
    }),
    shippingAmount,
    shippingDescription: 'Shipping',
    shippingAccountCode: settings.shippingAccount || undefined,
    // audit-H1b: shipping & discount stay off the REVERSE-CHARGE swap (NOT swapped), matching
    // the native invoice push + credit-note builder (the H1 rule — only goods lines carry the
    // reverse charge).
    //
    // o3d-cyn r2: but the RATE is shipping's own, not the goods'. `resolveWcShippingTaxRate`
    // picks the tax type that reproduces the tax Woo actually charged on shipping, falling back
    // to the order default when that is the one that does — so a single-rate order is unchanged
    // and a zero-rated-postage order stops being taxed at the goods' rate.
    shippingTaxType: shippingTypeNow,
    // Bound (plain: shipping is never reverse-charge swapped) only to the rate whose own code is the one sent.
    ...(((shippingRateNow ?? defaultRateNow)?.accountingTaxType ?? undefined) === shippingTypeNow ? rateBinding((shippingRateNow ?? defaultRateNow)?.id, 'plain', 'shipping') : {}),
    // Only the residual — the coupon itself is already on the lines above as a per-line
    // discountAmount, which the connector sends as a Xero DiscountRate.
    // Sending both deducted it twice (o3d-y14).
    discountAmount: orderLevelDiscountAmount,
    discountAccountCode: settings.discountAccount || undefined,
    discountTaxType: invoiceTaxTypes.discount.type ?? undefined,
    ...rateBinding(defaultRateNow?.id, 'plain', 'discount'),
    lineAmountsIncludeTax,
    ...(p.pinnedLedgerTotal === undefined || p.pinnedLedgerTotal === null ? {} : { orderTotal: p.pinnedLedgerTotal, orderTotalRequired: true as const }),
    // NOT `!!wcOrder.date_paid_gmt` alone (o3d-cyn r2): registering the net fallback against a
    // document that will not total to the order is the same wrong settlement one figure down.
    // Carried onto the HELD payload too (development's invoice-number branch below): a document
    // that does not total to the order must not register a payment whether it is queued now or
    // released later.
    //
    // A store-credit order's document is at the FULL goods value, so it does not total to
    // `wcOrder.total` either: no payment is registered for it (the invoice is refused anyway; see
    // lib/domain/accounting/store-credit-invoice-refusal.ts).
    // A credit order that is settled registers the cash part only, and an order paid ENTIRELY by credit has no cash part: no payment at all (a zero total would otherwise let the follow-up derive one from the lines).
    _registerPayment: !!wcOrder.date_paid_gmt && documentTotalsToTheOrder && (!hasStoreCredit || (p.storeCreditSettled === true && settledCashPart(wcOrder))),
    _paymentAmount: resolveWcInvoicePaymentAmount(wcOrder, { totalsToTheOrder: documentTotalsToTheOrder && (!hasStoreCredit || (p.storeCreditSettled === true && settledCashPart(wcOrder))) }),
    // o3d-cyn r3: the stamp that stops this document at the poster. Present ONLY when the
    // document will not total to the order — an ordinary order's payload is byte-for-byte what
    // it was. The row is still queued deliberately: a refusal that leaves a FAILED sync row
    // naming the reason is something an operator can find, where queueing nothing leaves an
    // order that simply never reaches the ledger and no record of why.
    //
    // It sits INSIDE `accountingPayload`, so it reaches the HELD path below as well as the
    // queued one (development's invoice-number branch): a document that will not total to the
    // order must carry its reason whether it is queued now or released later.
    ...(unreconciledReason
      ? { [UNRECONCILED_TAX_PAYLOAD_KEY]: buildUnreconciledTaxMarker(unreconciledReason) }
      : {}),
    // The shape this invoice is built in, recorded on it: the connector, a held release and every refund read THIS, never the switch as it stands later.
    ...(couponShape ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true } : {}),
  }
}

/**
 * An untreated hold's document total, computed from the payload alone (`invoiceReconciliationProblem`, lib/domain/sales/sales-invoice-reconciliation.ts), against the order's total now;
 * and the payment the payload would register against the same total. A fee on the no-tax kind and a reverse-charge line are priced at 0, every other line, the shipping and the discount at the
 * rate of the order's own resolution now (their tax types were already compared with what is parked). Null when the payload still totals to the order.
 */
async function heldUntreatedTotalDifference(payload: Record<string, unknown>, wcOrder: WcFullOrder, mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>, currency: string): Promise<string | null> {
  const lines = payload.lines
  if (!Array.isArray(lines) || lines.length !== mappedLines.length) return 'the parked invoice\u2019s lines can no longer be matched to the order'
  const orderTotal = Number(wcOrder.total)
  if (!Number.isFinite(orderTotal)) return 'the order total is missing or unreadable'
  const resolution = await resolveWcOrderTaxResolution(wcOrder, mappedLines)
  const shippingTax = resolveWcShippingTaxRate({
    shippingLines: wcOrder.shipping_lines, shippingNetForeign: mapWcShipping(wcOrder).shippingForeign, rateById: resolution.wcResolvedById,
    orderDefault: { accountingTaxType: resolution.accountingTaxType, taxRateValue: resolution.taxRateValue, taxRateId: resolution.orderDefaultTaxRateId }, exportZeroRate: resolution.exportZeroRate, namedZeroRates: resolution.namedZeroRates, convertedTaxAllowance: resolution.convertedTaxAllowance, currency,
  })
  const num = (v: unknown): number => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : Number.NaN
  const reconcilable = lines.map((raw, idx) => {
    const l = raw as Record<string, unknown>
    const rate = l.noTaxKind === 'fee-no-tax' || resolution.lineTaxResolved[idx]?.reverseCharge ? 0 : Number(resolution.lineTaxResolved[idx]?.taxRateValue ?? 0)
    return { quantity: num(l.quantity), unitAmount: num(l.unitAmount), discountAmount: l.discountAmount === undefined || l.discountAmount === null ? 0 : num(l.discountAmount), rate, storedTax: 0 }
  })
  const shippingAmount = payload.shippingAmount === undefined || payload.shippingAmount === null ? 0 : num(payload.shippingAmount)
  const discountAmount = payload.discountAmount === undefined || payload.discountAmount === null ? 0 : num(payload.discountAmount)
  if ([...reconcilable.flatMap((l) => [l.quantity, l.unitAmount, l.discountAmount]), shippingAmount, discountAmount].some((n) => Number.isNaN(n))) return 'the parked invoice carries a figure that cannot be read'
  const problem = invoiceReconciliationProblem({
    lineAmountsIncludeTax: payload.lineAmountsIncludeTax === true, headerRate: Number(resolution.taxRateValue ?? 0), lines: reconcilable,
    shippingRate: shippingTax.resolved ? Number(shippingTax.rateValue) : null, discountRate: Number(resolution.taxRateValue ?? 0), shippingAmount, discountAmount,
  }, orderTotal)
  // Accepted on converted rounding, the document is made to total the order (a rounding line), so a gap that rounding explains is not a difference.
  const explained = shippingTax.convertedRounding === true && payload.orderTotalRequired === true && resolution.convertedTaxAllowance !== null
    ? reconciliationBound(reconcilable.length) + resolution.convertedTaxAllowance.toNumber() : 0
  if (problem !== null && Math.abs(problem.difference) > explained) return `the parked invoice totals ${problem.expected.toFixed(2)} and the order total is ${orderTotal.toFixed(2)} now`
  if (payload._paymentAmount !== undefined && payload._paymentAmount !== null) {
    const paid = num(payload._paymentAmount)
    if (Number.isNaN(paid) || Math.abs(paid - orderTotal) > 0.005 + 1e-9) return `the payment the parked invoice would register (${String(payload._paymentAmount)}) is not the order total (${orderTotal.toFixed(2)}) now`
  }
  return null
}

/**
 * THE INPUTS OF A FRESH BUILD OF THE INVOICE for a WooCommerce order, as the order is now: the currency, the mapped lines, the coupon plan, the amount basis, the accounting settings and the EU accounts.
 * Reads only. Shared by the held-invoice check and the EU VAT shadow report (scripts/eu-vat-shadow-report.ts), so both build from the same inputs. A failure carries a closed code; the caller words it.
 */
type FreshWcInvoiceInputs = {
  currency: string
  mappedLines: Awaited<ReturnType<typeof mapWcLineItems>>
  coupons: ReturnType<typeof planWcOrderCoupons>
  amounts: ReturnType<typeof resolveWcAccountingAmountConvention>
  settings: Awaited<ReturnType<typeof import('@/lib/accounting').getAccountingSettings>>
  accounts: EuVatTreatmentAccounts
}

async function readFreshWcInvoiceInputs(wcOrder: WcFullOrder): Promise<{ ok: true; inputs: FreshWcInvoiceInputs } | { ok: false; code: 'currency' | 'store_credit' | 'coupons' }> {
  const currency = readWcOrderCurrency(wcOrder)
  if (currency === null) return { ok: false, code: 'currency' }
  const mappedLines = [...(await mapWcLineItems(wcOrder.line_items, 1, readShopOrderLanguage(wcOrder.lang))), ...mapWcFeeLines(wcOrder.fee_lines)]
  await markWcGiftCardLines(wcOrder.id, mappedLines)
  const lineDiscountTotal = mappedLines.reduce((sum, line) => addMoney(sum, toDecimal(line.discountAmount)), toDecimal(0))
  const coupons = planWcOrderCoupons({
    couponLines: wcOrder.coupon_lines, orderMeta: wcOrder.meta_data, feeLines: wcOrder.fee_lines, lineDiscountTotalForeign: lineDiscountTotal, currency, baseCurrency: await (await import('@/lib/base-currency')).getBaseCurrencyCode(),
    resolveResidual: ({ couponTotalForeign, lineDiscountTotalForeign: lineTotal, currency: cur }) => resolveWcOrderLevelDiscount({ couponTotalForeign, lineDiscountTotalForeign: lineTotal, currency: cur }),
  })
  if (coupons.storeCreditForeign.gt(0)) return { ok: false, code: 'store_credit' }
  if (coupons.refusal) return { ok: false, code: 'coupons' }
  const amounts = resolveWcAccountingAmountConvention({ pricesIncludeVat: wcOrder.prices_include_tax, shippingForeign: mapWcShipping(wcOrder).shippingForeign, orderLevelDiscountForeign: coupons.orderLevelDiscount })
  const { getAccountingSettings } = await import('@/lib/accounting')
  const settings = await getAccountingSettings()
  const accounts = { ioss: settings.euVatIossAccount, ddp: settings.euVatDdpAccount, fee: settings.euFeeAccount, rounding: settings.roundingDifferenceAccount }
  return { ok: true, inputs: { currency, mappedLines, coupons, amounts, settings, accounts } }
}

/**
 * A FRESH BUILD OF THE DOCUMENT from the order as it is now, by the importer's own pieces (the shared tax resolution, `reconcileWcDocumentWithOrder`, `buildWcInvoiceCore`) and, with `withTreatment`, the treatment's read-only preview. NOTHING IS WRITTEN: every read goes
 * through `client`/`db`, the order's existing stamp is read and never written, and no queue row, outbox row, setting or activity entry is touched.
 * `shadow` is for the EU VAT shadow report only: it asks the preview to assume the Sales Invoices switch is on, for this call only and in memory (the setting is neither read nor changed), and to use an in-memory decision when the order has no stamp yet (nothing is stamped).
 */
async function buildFreshWcSalesInvoice(p: {
  client: Prisma.TransactionClient
  orderId: string
  wcOrder: WcFullOrder
  inputs: FreshWcInvoiceInputs
  chart: string
  withTreatment: boolean
  shadow?: boolean
}): Promise<{ ok: true; payload: Record<string, unknown>; policy?: RegimePolicy; warnings?: RegimeWarning[]; stampSource?: 'stored' | 'provisional' } | { ok: false; reason: string; /** The reason classified to a closed code, for the shadow report (the sentence itself can quote a line name and is never reported). */ code: ShadowRefusalCode }> {
  const { client, orderId, wcOrder, withTreatment, chart } = p
  const { currency, mappedLines, coupons, amounts, settings, accounts } = p.inputs
  const resolution = await resolveWcOrderTaxResolution(wcOrder, mappedLines)
  const shippingForeign = mapWcShipping(wcOrder).shippingForeign
  const rec = reconcileWcDocumentWithOrder(wcOrder, mappedLines, resolution, shippingForeign, currency)
  const types = await resolveWcInvoiceTaxTypes({ wcOrder, mappedLines, resolution, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, shippingForeign, currency })
  const ratesNow = await currentTaxRates(db, [...resolution.lineTaxResolved.map((r) => r.taxRateId), rec.shippingTax.taxRateId, resolution.orderDefaultTaxRateId])
  // What Xero also reads, derived as the importer derives it: the invoice date and the payment method and date from the order; the exchange-rate stamp from the order's STORED rate, and the receipt's identity and settlement rate from the receipt
  // row the import wrote (never from today's FX tables: a hold waiting for its number must not be refused because a rate moved).
  const stored = await client.salesOrder.findUnique({ where: { id: orderId }, select: { fxRateToBase: true, ledgerTotalPinned: true } })
  const receipt = wcOrder.date_paid_gmt
    ? await client.payment.findFirst({ where: { orderId, refundId: null, notes: WC_RECEIPT_NOTE_IMPORTED_PAID }, orderBy: { createdAt: 'asc' }, select: { id: true, settlementRateToBase: true } })
    : null
  const core = {
    currency,
    date: salesInvoiceDocumentDay(parseWcGmtInstant(wcOrder.date_created_gmt || wcOrder.date_created)),
    currencyRateToBase: usableStoredFxRate(stored?.fxRateToBase)?.toNumber(),
    _postingMode: 'submitted',
    _paymentMethod: wcOrder.payment_method || undefined,
    _paymentDate: wcOrder.date_paid_gmt || undefined,
    ...(receipt?.settlementRateToBase != null ? { _paymentSettlementRateToBase: Math.round(Number(receipt.settlementRateToBase) * 1e8) / 1e8 } : {}),
    ...(receipt ? { _paymentId: receipt.id } : {}),
    ...buildWcInvoiceCore({
    wcOrder, mappedLines, lineRateIds: resolution.lineTaxResolved.map((r) => r.taxRateId), ratesNow, invoiceTaxTypes: types, shippingRateId: rec.shippingTax.taxRateId, orderDefaultTaxRateId: resolution.orderDefaultTaxRateId, settings,
    amounts: { lineAmountsIncludeTax: amounts.lineAmountsIncludeTax, shippingAmount: amounts.shippingAmount, orderLevelDiscountAmount: amounts.discountAmount }, documentTotalsToTheOrder: rec.documentTotalsToTheOrder, hasStoreCredit: false, unreconciledReason: rec.unreconciledReason,
    // The import's own verdict, from the order row: never re-decided, so a hold parked before the allowance existed compares as it was built.
    ...(stored?.ledgerTotalPinned || rec.shippingTax.convertedRounding ? { pinnedLedgerTotal: wcPinnedLedgerTotal(toDecimal(String(wcOrder.total)), coupons.storeCreditForeign) } : {}),
  }),
  }
  if (!withTreatment) return { ok: true, payload: core }
  if (rec.unreconciledReason !== null) return { ok: false, reason: `the document does not total the order: ${rec.unreconciledReason}`, code: 'tax_mismatch' }
  const outcome = await previewTreatedSalesInvoice(client, {
    orderId, wcOrder, payload: core, mappedLines, connector: chart, taxBindingDeps: { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, invoiceTypes: types }, accounts, storeCreditForeign: coupons.storeCreditForeign, now: new Date(),
  }, p.shadow === true ? { assumeSwitchOn: true, provisionalStamp: true } : undefined)
  if (outcome.kind === 'refused') return { ok: false, reason: `the EU IOSS/VOEC/DDP treatment refuses it now: ${outcome.reason}`, code: classifyShadowRefusal(outcome.reason) }
  return { ok: true, payload: outcome.kind === 'treated' ? outcome.payload : core, ...(outcome.kind === 'treated' ? { policy: outcome.regimePolicy, warnings: outcome.warnings, ...(outcome.stampSource ? { stampSource: outcome.stampSource } : {}) } : {}) }
}


/**
 * THE INVOICE IMS WOULD BUILD FOR A WOOCOMMERCE ORDER, WRITING NOTHING: the entry of the EU VAT shadow report (scripts/eu-vat-shadow-report.ts).
 *
 * It runs the importer's own pieces through `buildFreshWcSalesInvoice` (the tax resolution, `reconcileWcDocumentWithOrder`, `buildWcInvoiceCore`, then the treatment's PREVIEW, which reads and never writes). The Sales Invoices switch is assumed ON for this call only,
 * in memory: the setting is not read and not changed. An order with no stamp is decided in memory and NOT stamped; an order that already has a stamp is built through it, as the importer would. Nothing is enqueued, parked, stamped, logged or settled: it never calls
 * `treatImportedSalesInvoice`, `stampEuVatRegime`, a queue function or `logActivity`. The result is a payload and the facts the report needs (the regime warnings, whether the stamp was stored or provisional), or the reason IMS would refuse.
 */
export type ShadowWcInvoiceBuild =
  | { kind: 'built'; payload: Record<string, unknown>; warnings: RegimeWarning[]; stampSource: 'stored' | 'provisional' | 'none'; chartConnector: string | null }
  /** A CLOSED CODE, never the importer's sentence (which can quote a line or fee name): see lib/tax/eu-vat-shadow-refusal.ts. */
  | { kind: 'refused'; code: ShadowRefusalCode; unmappedRateIds?: number[] }

export async function buildShadowWcSalesInvoice(orderId: string, wcOrder: WcFullOrder): Promise<ShadowWcInvoiceBuild> {
  // Every settings read below (accounting settings, EU regime settings, the gift-card cut-in) decrypts and never migrates: a legacy plaintext secret is not re-encrypted by a read the shadow report makes.
  return withoutSettingMigration(() => buildShadowWcSalesInvoiceInner(orderId, wcOrder))
}

async function buildShadowWcSalesInvoiceInner(orderId: string, wcOrder: WcFullOrder): Promise<ShadowWcInvoiceBuild> {
  const prep = await readFreshWcInvoiceInputs(wcOrder)
  if (!prep.ok) {
    return { kind: 'refused', code: prep.code === 'currency' ? 'currency_unreadable' : prep.code === 'store_credit' ? 'store_credit' : 'coupons_unclassifiable' }
  }
  const chart = prep.inputs.settings.connector
  if (chart !== 'xero') return { kind: 'refused', code: 'connector_not_xero' }
  // The tax resolution runs inside the collector: an unmapped WooCommerce rate is recorded, not logged, and the order is refused rather than built on the default rate's substitution.
  const { result: built, unmapped } = await collectingUnmappedWcRates(() => buildFreshWcSalesInvoice({ client: db as unknown as Prisma.TransactionClient, orderId, wcOrder, inputs: prep.inputs, chart, withTreatment: true, shadow: true }))
  if (unmapped.length > 0) return { kind: 'refused', code: 'unmapped_tax_rate', unmappedRateIds: unmapped }
  // The importer's sentence is classified and discarded here: it can quote a line or fee name.
  if (!built.ok) return { kind: 'refused', code: built.code }
  return { kind: 'built', payload: built.payload, warnings: built.warnings ?? [], stampSource: built.stampSource ?? 'none', chartConnector: chart }
}

async function reconcileHeldWcSalesInvoice(orderId: string, wcOrder: WcFullOrder): Promise<{ outcome: 'not-needed' | 'treated' | 'refused'; recheck?: HeldRecheck }> {
  const row = await db.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
  if (!row || !isHeldSalesInvoicePayload(row.payload)) return { outcome: 'not-needed' }
  const held: HeldSalesInvoicePayload = row.payload
  type Marker = { applied?: unknown; reason?: unknown; route?: unknown; regime?: unknown; vatAccount?: unknown; schemePostingTaxType?: unknown; orderTotal?: unknown; taxBinding?: unknown }
  const markerOf = (payload: Record<string, unknown>) => payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as Marker | null | undefined
  const marker = markerOf(held.accountingPayload)
  if (marker?.reason === 'store_credit') return { outcome: 'not-needed' }
  const chart = heldSalesInvoiceChartConnector(held)
  if (!chart) return { outcome: 'not-needed' }
  const { isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
  if (!(await isAccountingSyncTypeEnabledFor(chart, 'SALES_INVOICE'))) return { outcome: 'not-needed' }
  const refuse = async (reason: string): Promise<{ outcome: 'refused' }> => {
    await noteHeldReleaseFailure(row.id, `This held invoice was not released: ${reason.replace(/\.$/, '')}. NOTHING was queued.`)
    return { outcome: 'refused' }
  }
  const refuseChanged = async (what: string): Promise<{ outcome: 'refused' }> => {
    await markHeldInvoiceOrderChanged(orderId, row.id, what)
    return { outcome: 'refused' }
  }
  if (marker?.reason === 'order_changed') return await refuseChanged('it was already found to have changed')

  // The inputs of a fresh build, read by the same function the shadow report uses (readFreshWcInvoiceInputs). Store credit on the order NOW (a hold parked as a store-credit hold, marker `store_credit`, is already withheld by the release): any other hold, treated or not, is an order that changed after it was parked, and 'not-needed' would let the caller release it unchecked.
  const prep = await readFreshWcInvoiceInputs(wcOrder)
  if (!prep.ok) return await refuseChanged(prep.code === 'currency' ? 'the order\u2019s currency is missing or unreadable' : prep.code === 'store_credit' ? 'the order now carries store credit, which its parked invoice does not account for' : 'its coupons can no longer be classified')
  const { currency, mappedLines, coupons, amounts, settings, accounts } = prep.inputs
  const expected: ExpectedHeldInvoice = {
    lines: mappedLines.map((l) => ({
      description: l.description, quantity: l.qty, unitAmount: l.unitPriceForeign, discountAmount: l.discountAmount > 0 ? roundDecimalNumber(l.discountAmount, 4) : 0,
      untaxedFee: l.isFeeLine === true && l.forceNoTax === true, markedFee: l.isFeeLine === true && l.wclcFeeKind != null,
      alsoDescribedAs: [l.customerDescription, l.shopName],
    })),
    shippingAmount: amounts.shippingAmount, discountAmount: amounts.discountAmount, orderTotal: String(wcOrder.total ?? ''), currency,
  }
  // Every input that decides the posted tax types, resolved now (wc-tax-binding.ts lists them), compared with what the hold recorded before anything is released.
  // The order's tax resolution NOW, by the very functions the invoice build uses (resolveWcOrderTaxResolution, resolveWcInvoiceTaxTypes): per line and for the shipping, the resolved rate, its source and the effective posted type, plus the inputs.
  const computeBinding = async () => {
    const invoiceTypes = await resolveWcInvoiceTaxTypes({
      wcOrder, mappedLines, resolution: await resolveWcOrderTaxResolution(wcOrder, mappedLines), reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, shippingForeign: mapWcShipping(wcOrder).shippingForeign, currency,
    })
    return { invoiceTypes, binding: await currentWcTaxBinding(wcOrder, mappedLines, { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, invoiceTypes }) }
  }
  const { invoiceTypes: currentInvoiceTypes } = await computeBinding()

  // A FRESH BUILD of the document from the order as it is now, by the importer's own pieces (the shared tax resolution, `reconcileWcDocumentWithOrder`, `buildWcInvoiceCore`) and, for a treated hold, the treatment's read-only preview (the order's existing stamp
  // is used only if it still agrees with the fresh decision). Nothing is written. A refusal of any of them is the hold's reason; otherwise the parked payload is compared with it on every accounting-relevant field, and that comparison is the authority.
  // A hold parked before the invoice date moved to the London business day carries the UTC day of the order's creation: accept that day as well as the London one (see heldFreshBuildDifference).
  const createdInstant = parseWcGmtInstant(wcOrder.date_created_gmt || wcOrder.date_created)
  const acceptedParkedDates = [createdInstant.toISOString().slice(0, 10), businessDateYmd(createdInstant)]
  const buildFresh = (client: Prisma.TransactionClient, withTreatment: boolean) => buildFreshWcSalesInvoice({ client, orderId, wcOrder, inputs: { currency, mappedLines, coupons, amounts, settings, accounts }, chart, withTreatment })

  // The whole check of a TREATED hold, reading through `client` (the caller's order-locked transaction): the parked payload against the order, and the regime re-resolved from the current facts against what was parked and the order's stamp.
  const verifiedPolicy: { value?: RegimePolicy } = {}
  // THE SWAP SETTING AND A TREATED HOLD. The reverse-charge sales tax type is a setting, not a fact about the order: filling in an empty one (or changing it) is the remedy the swap hold names, so it is never an order change on its own. What the setting decides is the posted type of the reverse-charge lines.
  //  - No reverse-charge line now: the setting decides nothing for this order and is ignored.
  //  - Reverse-charge lines, a swap now: the recorded binding's type for each such line, and the parked line when it still carries that recorded type (the treatment did not re-type it), are moved to the swap, exactly as a fresh build resolves them; the fresh-build comparison below then proves it.
  //  - Reverse-charge lines, no swap now, and the hold had one (a Xero rebind clears it) on the ordinary route: nothing can be posted on a taxable code, so it stays PENDING until a swap is set again (`swapClearedWhileHeld`).
  // A rate whose reverse-charge FLAG flipped while the hold waited is still an order change: the binding's rate inputs (reverseCharge) are compared unchanged.
  const swapNow = settings.reverseChargeSalesTaxType?.trim() ?? ''
  const reverseChargeLinesNow = await resolveWcReverseChargeLines({ mappedLines, resolution: await resolveWcOrderTaxResolution(wcOrder, mappedLines) })
  const recordedSwapOf = (m: Marker): string | null => {
    const b = m.taxBinding as { reverseChargeSalesTaxType?: unknown } | null | undefined
    return typeof b?.reverseChargeSalesTaxType === 'string' ? b.reverseChargeSalesTaxType.trim() : null
  }
  const swapClearedWhileHeld = (m: Marker): boolean => reverseChargeLinesNow.length > 0 && swapNow === '' && (recordedSwapOf(m) ?? '') !== '' && m.route === 'none'
  const adaptTreatedToSwap = (parked: HeldSalesInvoicePayload, parkedMarker: Marker, typesNow: typeof currentInvoiceTypes): { parked: HeldSalesInvoicePayload; marker: Marker } => {
    const recordedSwap = recordedSwapOf(parkedMarker)
    const binding = parkedMarker.taxBinding as { lines?: unknown; reverseChargeSalesTaxType?: unknown } | null | undefined
    if (recordedSwap === null || recordedSwap === swapNow || binding === null || binding === undefined || !Array.isArray(binding.lines)) return { parked, marker: parkedMarker }
    const norm = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null)
    const recordedLines = binding.lines as Array<{ type?: unknown } & Record<string, unknown>>
    const payloadLines = Array.isArray(parked.accountingPayload.lines) ? (parked.accountingPayload.lines as Array<Record<string, unknown>>) : null
    const newBindingLines = recordedLines.map((l) => ({ ...l }))
    const newPayloadLines = payloadLines === null ? null : payloadLines.map((l) => ({ ...l }))
    for (const idx of reverseChargeLinesNow) {
      const recorded = recordedLines[idx]
      const current = typesNow.lines[idx]
      if (!recorded || !current) continue
      newBindingLines[idx] = { ...recorded, type: current.type }
      const line = newPayloadLines?.[idx]
      // Only on the ordinary route: the scheme and B2B treatments re-type goods lines themselves (to their zero-rated type), so a payload line that happens to equal the recorded type there was set by the treatment, not left on the rate's own code.
      if (swapNow !== '' && parkedMarker.route === 'none' && line !== undefined && norm(line.taxType) === norm(recorded.type)) line.taxType = swapNow
    }
    return {
      parked: newPayloadLines === null ? parked : { ...parked, accountingPayload: { ...parked.accountingPayload, lines: newPayloadLines } },
      marker: { ...parkedMarker, taxBinding: { ...binding, lines: newBindingLines, reverseChargeSalesTaxType: swapNow } },
    }
  }
  const verifiedAdapted: { value?: { parked: HeldSalesInvoicePayload; marker: Marker } } = {}
  const verifyTreated = async (client: Prisma.TransactionClient, heldAsParked: HeldSalesInvoicePayload, markerAsParked: Marker): Promise<string | null> => {
    if (swapClearedWhileHeld(markerAsParked)) return SWAP_CLEARED_PENDING
    const bindingNow = await computeBinding()
    const swapped = adaptTreatedToSwap(heldAsParked, markerAsParked, bindingNow.invoiceTypes)
    const cardProblem = wcGiftCardProblem(mappedLines, settings)
    if (cardProblem !== null) return cardProblem
    const adapted = { ...swapped, parked: { ...swapped.parked, accountingPayload: adaptParkedGiftCardLines(swapped.parked.accountingPayload, mappedLines, giftCardSoldAccountCode(settings)) } }
    const parked = adapted.parked
    const parkedMarker = adapted.marker
    // Zero-tax routes (scheme, B2B) sum to the order's total; an ordinary taxed invoice (route none) does not, so its total is compared as the order total recorded when it was parked.
    const zeroTax = parkedMarker.route === 'scheme' || parkedMarker.route === 'b2b_zero_rate'
    if (coupons.storeCreditForeign.gt(0)) return 'the order now carries store credit, which its parked invoice does not account for'
    const difference = heldInvoiceDifference(parked.accountingPayload, expected, true, zeroTax)
    if (difference !== null) return difference
    // Re-resolved on every call (the release's own re-check included), so a mapping changed in between is seen.
    const taxDifference = heldTaxBindingDifference(parkedMarker.taxBinding, (await computeBinding()).binding)
    if (taxDifference !== null) return taxDifference
    if (!zeroTax) {
      const parkedTotal = typeof parkedMarker.orderTotal === 'string' ? parkedMarker.orderTotal.trim() : ''
      if (!/^-?\d+(\.\d+)?$/.test(parkedTotal) || !toDecimal(parkedTotal).eq(toDecimal(expected.orderTotal))) return `the order total was ${parkedTotal || '(not recorded)'} when the invoice was held and is ${expected.orderTotal} now`
    }
    const mode = await readEuVatRegimeMode()
    if (mode === null) return 'the EU VAT regime mode setting is unreadable'
    const input = await buildEuVatRegimeInputFromSettings(client, wcOrder, { ioss: accounts.ioss, ddp: accounts.ddp }, { mode })
    const stamp = await readEuVatRegimeStamp(client, orderId)
    if (stamp === null) return 'the order carries no EU VAT regime stamp'
    const routed = routeFor(stamp, resolveEuVatRegime(input), input)
    if (!routed.ok) return routed.reason
    if (routed.route.kind !== parkedMarker.route) return `the order is now on the ${routed.route.kind} route, the hold was treated on ${String(parkedMarker.route)}`
    if (routed.route.kind === 'scheme') {
      const vatLines = (parked.accountingPayload.lines as Array<Record<string, unknown>>).filter((l) => l.noTaxKind === 'eu-vat-recovery')
      if (routed.route.regime !== parkedMarker.regime) return `the order now decides ${routed.route.regime}, the hold was treated as ${String(parkedMarker.regime)}`
      if (routed.route.vatAccount !== parkedMarker.vatAccount) return `the order's VAT account is now ${routed.route.vatAccount}, the hold was treated on ${String(parkedMarker.vatAccount)}`
      if (routed.route.schemePostingTaxType !== parkedMarker.schemePostingTaxType) return 'the order\u2019s zero-rated posting type changed'
      if (vatLines.length !== 1 || !roundMoney(Number(vatLines[0]!.unitAmount), currency).eq(roundMoney(routed.route.vatAmount, currency))) return 'the VAT charged on the order changed'
    }
    // THE AUTHORITY: the parked payload against a fresh build of the same document from the order as it is now, treatment included (see buildFresh). The checks above are diagnostics for the common causes.
    const fresh = await buildFresh(client, true)
    if (!fresh.ok) return fresh.reason
    const freshDifference = heldFreshBuildDifference(parked.accountingPayload, fresh.payload, acceptedParkedDates)
    // The policy the verified decision was just made under (the fresh build's one settings read): the release records it, so the payload carries the settings in force and the poster's check passes.
    if (freshDifference === null) { verifiedPolicy.value = fresh.policy; verifiedAdapted.value = adapted }
    return freshDifference
  }
  // The release runs this AGAIN inside its own order-locked transaction, immediately before it enqueues: re-reading the hold and the order's facts there closes the gap between this check and the release.
  const recheck: HeldRecheck = async (tx) => {
    const current = await tx.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
    if (!current || current.id !== row.id || !isHeldSalesInvoicePayload(current.payload)) return { ok: false, reason: 'the held invoice changed while it was being released' }
    const currentHeld: HeldSalesInvoicePayload = current.payload
    const currentMarker = markerOf(currentHeld.accountingPayload)
    if (currentMarker?.applied !== true) return { ok: false, reason: 'the held invoice is no longer marked as treated' }
    verifiedPolicy.value = undefined
    verifiedAdapted.value = undefined
    const why = await verifyTreated(tx, currentHeld, currentMarker)
    if (why !== null) return { ok: false, reason: why }
    const policy = verifiedPolicy.value
    // The payload released is the one the verification ran on: the swap's re-typing (if any) included.
    const verified = verifiedAdapted.value ?? { parked: currentHeld, marker: currentMarker }
    return { ok: true, held: policy === undefined ? { ...verified.parked, accountingPayload: { ...verified.parked.accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: verified.marker } } : { ...verified.parked, accountingPayload: { ...verified.parked.accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { ...verified.marker, regimePolicy: policy } } } }
  }

  if (marker?.applied === true && UNRECONCILED_TAX_PAYLOAD_KEY in held.accountingPayload) {
    const now = reconcileWcDocumentWithOrder(wcOrder, mappedLines, await resolveWcOrderTaxResolution(wcOrder, mappedLines), mapWcShipping(wcOrder).shippingForeign, currency)
    return now.unreconciledReason !== null ? await refuse(`the document still does not total the order: ${now.unreconciledReason}`) : await refuseChanged('it was held and treated while its tax did not reconcile, and now does')
  }
  // A gift card line that still cannot be posted keeps the hold PENDING with the reason: it is a setting to fill in, not an order change.
  const giftCardProblem = wcGiftCardProblem(mappedLines, settings)
  if (giftCardProblem !== null) return await refuse(giftCardProblem)
  if (marker?.applied === true) {
    const verdict = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      return await verifyTreated(tx, held, marker)
    })
    if (verdict === SWAP_CLEARED_PENDING) return await refuse(wcReverseChargeSwapUnsetMessage(wcOrder.number))
    return verdict === null ? { outcome: 'not-needed', recheck } : await refuseChanged(verdict)
  }

  // A hold stamped `_taxUnreconciled` was built for a document the importer found would not total the order, and the poster refuses it. It stays PENDING with the reason unless the importer's OWN reconciliation (reconcileWcDocumentWithOrder) now passes on the current order;
  // then the stamp is removed and the payment legs are rebuilt as the importer builds them for a document that totals the order, and the checks and the treatment below run on that payload. A marker is never carried into a release.
  let parkedPayload: Record<string, unknown> = held.accountingPayload
  if (UNRECONCILED_TAX_PAYLOAD_KEY in held.accountingPayload) {
    const now = reconcileWcDocumentWithOrder(wcOrder, mappedLines, await resolveWcOrderTaxResolution(wcOrder, mappedLines), mapWcShipping(wcOrder).shippingForeign, currency)
    if (now.unreconciledReason !== null) return await refuse(`the document still does not total the order: ${now.unreconciledReason}`)
    // A hold treated while it carried the stamp cannot be un-treated: it needs its invoice rebuilt.
    if (marker?.applied === true) return await refuseChanged('it was held and treated while its tax did not reconcile, and now does')
    const { [UNRECONCILED_TAX_PAYLOAD_KEY]: _stamp, ...clean } = held.accountingPayload
    void _stamp
    parkedPayload = { ...clean, _registerPayment: !!wcOrder.date_paid_gmt, _paymentAmount: resolveWcInvoicePaymentAmount(wcOrder, { totalsToTheOrder: true }),
      // As the fresh build states it: accepted on converted rounding, the document must total the order.
      ...(now.shippingTax.convertedRounding ? { orderTotal: wcPinnedLedgerTotal(toDecimal(String(wcOrder.total)), coupons.storeCreditForeign), orderTotalRequired: true as const } : {}) }
  }
  // A REVERSE-CHARGE LINE PARKED ON A TYPE THAT IS NOT THE CURRENT SWAP. Decided from the data, not from a marker, so every untreated hold is covered: one parked because the swap was empty, one parked while the Sales Invoices switch was off, a `_taxUnreconciled` hold, or one parked before the swap hold existed.
  // The swap is a setting, not a fact about the order, so setting it, or changing it, while the hold waits is never an order change: a line the order's own function resolves to exactly the swap now is moved to it, whatever type it was parked on (the taxable code of the empty-swap park, or an earlier swap). That is what a fresh import builds.
  // A rate whose reverse-charge flag flipped while an UNTREATED hold waited is moved too (a hold with no binding cannot show what the rate was); a taxed line is still caught by the document-total check below. A TREATED hold records the rates' flags, so a flip there is an order change (see `adaptTreatedToSwap`).
  // With no swap now (a Xero rebind clears it) a reverse-charge line parked on something other than the empty-swap type was parked on a swap: the hold stays PENDING until a swap is set again, it is not an order change.
  if (reverseChargeLinesNow.length > 0 && Array.isArray(parkedPayload.lines)) {
    const norm = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null)
    if (swapNow !== '') {
      const retyped = (parkedPayload.lines as Array<Record<string, unknown>>).map((line, idx) => (
        reverseChargeLinesNow.includes(idx) && norm(currentInvoiceTypes.lines[idx]?.type) === norm(swapNow) && norm(line.taxType) !== norm(swapNow) ? { ...line, taxType: swapNow } : line
      ))
      parkedPayload = { ...parkedPayload, lines: retyped }
    } else if ((parkedPayload.lines as Array<Record<string, unknown>>).some((line, idx) => reverseChargeLinesNow.includes(idx) && norm(line.taxType) !== norm(currentInvoiceTypes.lines[idx]?.type))) {
      return await refuse(wcReverseChargeSwapUnsetMessage(wcOrder.number))
    }
  }
  parkedPayload = adaptParkedGiftCardLines(parkedPayload, mappedLines, giftCardSoldAccountCode(settings))
  // An UNTREATED hold: the parked lines must be the order's lines before the treatment is put on them.
  const difference = heldInvoiceDifference(parkedPayload, expected, false)
  if (difference !== null) return await refuseChanged(difference)
  // Each parked line's tax type must be the effective type the order's line resolves to now, with every input (the reverse-charge setting included); a rate that cannot be resolved never matches.
  const taxDifference = heldUntreatedTaxDifference(parkedPayload, currentInvoiceTypes)
  if (taxDifference !== null) return await refuseChanged(taxDifference)
  // The parked payload must still PRODUCE the order's total: its document total, computed from its own lines, tax codes, shipping and discount by the invoice-to-order reconciliation (the allowance the importer uses), is compared with the order's total now, and the payment it would register with the same total.
  // Net lines and tax types can stand while WooCommerce changes only the tax charged and the total; the treatment must never stamp a payload with a total it does not produce.
  const totalDifference = await heldUntreatedTotalDifference(parkedPayload, wcOrder, mappedLines, currency)
  if (totalDifference !== null) return await refuseChanged(totalDifference)
  // The authority for an untreated hold: the parked payload against a fresh build of the document (before the treatment) from the order as it is now.
  const freshUntreated = await buildFresh(db, false)
  if (!freshUntreated.ok) return await refuse(freshUntreated.reason)
  const freshDifference = heldFreshBuildDifference(parkedPayload, freshUntreated.payload, acceptedParkedDates)
  if (freshDifference !== null) return await refuseChanged(freshDifference)
  const { [EU_VAT_TREATMENT_PAYLOAD_KEY]: _marker, ...untreated } = parkedPayload
  void _marker
  const outcome = await treatImportedSalesInvoice({
    orderId, wcOrder, payload: untreated, mappedLines, connector: chart, taxBindingDeps: { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, invoiceTypes: currentInvoiceTypes }, accounts, storeCreditForeign: coupons.storeCreditForeign, now: new Date(),
  })
  if (outcome.kind === 'refused') return await refuse(`the EU IOSS/VOEC/DDP treatment refused it: ${outcome.reason}. Fix that, then re-import the order from WooCommerce to try again`)
  if (outcome.kind === 'skipped') return await refuse(`the EU IOSS/VOEC/DDP treatment was skipped (${outcome.why}) on a hold that needs it`)
  // A reverse-charge line with no swap to post on is released only where the EU treatment has re-typed it (an order the EU VAT treatment posts on its zero-rated type is not affected by the setting). Otherwise it stays PENDING and says what to set.
  if (wcReverseChargeSwapMissing(reverseChargeLinesNow, swapNow) && !wcEuTreatmentRetypedLines(outcome)) return await refuse(wcReverseChargeSwapUnsetMessage(wcOrder.number))
  const treated = withRegimePolicy(outcome.payload[EU_VAT_TREATMENT_PAYLOAD_KEY] !== undefined
    ? outcome.payload
    : { ...outcome.payload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: true, route: 'none', regime: null, vatAccount: null, feesRecoded: 0, roundingAdjustment: null, orderTotal: String(wcOrder.total ?? ''), taxBinding: recordWcTaxBinding(outcome.taxBinding) } }, outcome.regimePolicy)
  const written = await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const current = await tx.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
    if (!current || current.id !== row.id || !isHeldSalesInvoicePayload(current.payload)) return 'not-needed' as const
    const currentHeld: HeldSalesInvoicePayload = current.payload
    // COMPARE-AND-SWAP: the hold is replaced only if it is still exactly the version that was verified above. A concurrent import that marked it order_changed (or treated it, or rewrote it) in between is never overwritten with a payload verified against this import's older snapshot.
    const currentMarker = markerOf(currentHeld.accountingPayload)
    if (currentMarker?.applied === true || currentMarker?.reason === 'order_changed') return 'not-needed' as const
    if (JSON.stringify(current.payload) !== JSON.stringify(row.payload)) return 'not-needed' as const
    await tx.shoppingSyncLog.update({ where: { id: row.id }, data: { payload: { ...currentHeld, accountingPayload: treated } as unknown as Prisma.InputJsonValue, errorMessage: null } })
    return 'treated' as const
  }, { maxWait: 5_000, timeout: 20_000 })
  // Even when the hold changed under the lock, the release re-reads it and runs the recheck: 'not-needed' never means 'release unchecked'.
  return written === 'treated' ? { outcome: 'treated', recheck } : { outcome: 'not-needed', recheck }
}

/**
 * o3d-wetyh — A PERMANENT HELD-RELEASE REFUSAL IS OUTSTANDING WORK, NOT A LOG LINE.
 *
 * A hold that nothing can release (its payload cannot be read, or it does not say which connector's chart it was built from) is never
 * queued: the sweep re-reads it on every run and refuses it again. The recoverable refusal (the enqueue produced no row) was already
 * recorded in the exception inbox; this, the more permanent debt, was not. Recorded under the kind `sales_invoice_import` (nothing in IMS
 * raises this posting again, so a person raises it by hand and marks the row handled). The key is derived from the release's own
 * identity. IMS offers NO "queue the sales invoice from the order" action, and no text here may name one.
 */
async function recordPermanentHeldReleaseRefusal(posting: ReturnType<typeof accountingPostingKey>, orderId: string, wcOrder: HeldReleaseOrderRef, invoiceNumber: string, idempotencyKey: string, rowId: string, reason: 'held_release_payload_unreadable' | 'held_release_chart_unknown'): Promise<void> {
  // Not wrapped in a catch: a failed write must surface (the recoverable refusal below is written the same way), never be swallowed on a cron path.
  await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, posting, {
    kind: 'sales_invoice_import',
    chartConnector: null,
    activeConnector: await activeAccountingConnectorForReport(),
    reason,
    committed: `WooCommerce order ${wcOrder.externalOrderNumber} is imported and holds invoice number ${invoiceNumber}`,
    remedy:
      'No sales invoice will post for this order, and IMS has no action that queues it: the held invoice cannot be released '
      + (reason === 'held_release_payload_unreadable' ? 'because its payload cannot be read' : 'because it does not record which accounting connector\u2019s chart of accounts it was built from')
      + ', and the sweep will not change that. Raise the invoice by hand in the books it belongs to, then mark this row handled.',
    detail: { invoiceNumber, idempotencyKey, shoppingSyncLogId: rowId },
  })
}

async function releaseHeldWcSalesInvoice(
  orderId: string,
  wcOrder: HeldReleaseOrderRef,
  invoiceNumber: string,
  options?: { logFailure?: boolean; recheck?: HeldRecheck },
): Promise<HeldSalesInvoiceReleaseOutcome> {
  const logFailure = options?.logFailure ?? true
  let row: { id: string; payload: Prisma.JsonValue | null } | null = null
  try {
    row = await db.shoppingSyncLog.findFirst({
      where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }),
      orderBy: { createdAt: 'desc' },
      select: { id: true, payload: true },
    })
  } catch (error) {
    console.error(`[wc-import] could not look for a held sales invoice for ${orderId}:`, error)
    // NOT 'no-hold': the read failed, so whether a hold exists is unknown. The sweep reports it as a failure.
    return 'read-failed'
  }
  if (!row) return 'no-hold'

  // The release's posting identity, ONCE, ahead of every refusal below: the permanent-refusal rows, the in-transaction enqueue and the
  // recoverable refusal's fallback key all read it, so none of them can name a different posting.
  const idempotencyKey = `wc-held-sales-invoice:${orderId}:${invoiceNumber}`
  const releaseIdentity = {
    type: 'SALES_INVOICE' as const,
    referenceType: 'SalesOrder',
    referenceId: orderId,
    idempotencyKey,
  }
  if (!isHeldSalesInvoicePayload(row.payload)) {
    // Not releasable and not silently droppable: this order will never be invoiced until somebody
    // acts, so it becomes a FAILED row with a reason rather than a PENDING row nobody reads.
    await db.shoppingSyncLog.update({
      where: { id: row.id },
      data: {
        status: 'FAILED',
        errorMessage: HELD_SALES_INVOICE_UNREADABLE_MESSAGE,
        syncedAt: new Date(),
      },
    }).catch(() => {})
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'sales_invoice_release_failed',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `WooCommerce order ${wcOrder.externalOrderNumber} has its invoice number (${invoiceNumber}) but the held accounting `
        + 'payload could not be read, so the sales invoice was NOT queued and IMS has no action that queues it. The exception inbox item for this order says what is owed.',
      metadata: { connector: 'woocommerce', externalOrderId: wcOrder.externalOrderId, invoiceNumber },
      resolveUser: false,
    }).catch(() => {})
    await recordPermanentHeldReleaseRefusal(accountingPostingKey(releaseIdentity), orderId, wcOrder, invoiceNumber, idempotencyKey, row.id, 'held_release_payload_unreadable')
    return 'unreadable'
  }

  const held: HeldSalesInvoicePayload = row.payload
  // o3d-j625 r2 (Codex HIGH 1/HIGH 2) — A HOLD THAT CANNOT NAME ITS CHART IS NOT RELEASED.
  //
  // `chartConnector` is now REQUIRED on the enqueue, and `undefined` here means exactly one thing: the
  // hold was parked before IMS recorded which connector's account codes were frozen into it (or it
  // carries a value this build cannot route). The frozen payload has real account codes in it, so the
  // two substitutes are both wrong — resolving the active connector at release time is the o3d-j625
  // defect over a gap that can be DAYS wide, and `null` would claim the codes were the empty defaults.
  //
  // Left PENDING with the reason rather than marked FAILED: the three FAILED sentences check 6 of
  // `verify.sql` keys on are fixed in a migration, and adding a fourth is a schema change this does not
  // need. The sweep re-reads the row, writes the same note and changes nothing, so the retry is
  // idempotent; what it is NOT is silent.
  const heldChartConnector = heldSalesInvoiceChartConnector(held)
  if (heldChartConnector === undefined) {
    await noteHeldReleaseFailure(
      row.id,
      `WooCommerce numbered this invoice ${invoiceNumber}, but this hold was parked before IMS recorded `
      + 'which accounting connector its frozen account codes came from, so releasing it could post one '
      + 'ledger\u2019s codes into the other\u2019s books. NOTHING was queued and nothing will be, and IMS has no '
      + 'action that queues it. The exception inbox item for this order says what is owed.',
    )
    if (logFailure) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'sales_invoice_release_failed',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `WooCommerce order ${wcOrder.externalOrderNumber} has its invoice number (${invoiceNumber}) but the held `
          + 'accounting payload does not say which connector\u2019s chart of accounts it was built from, so the '
          + 'sales invoice was NOT queued and IMS has no action that queues it. The exception inbox item for this order says what is owed.',
        metadata: { connector: 'woocommerce', externalOrderId: wcOrder.externalOrderId, invoiceNumber },
        resolveUser: false,
      }).catch(() => {})
    }
    await recordPermanentHeldReleaseRefusal(accountingPostingKey(releaseIdentity), orderId, wcOrder, invoiceNumber, idempotencyKey, row.id, 'held_release_chart_unknown')
    return 'not-queued'
  }
  // NEVER RELEASE A DOCUMENT STAMPED `_taxUnreconciled`: the poster refuses it, so releasing it would mark the hold SYNCED over an invoice that never posts. It stays PENDING with the stamp's reason until a re-import re-evaluates it.
  if (UNRECONCILED_TAX_PAYLOAD_KEY in held.accountingPayload) {
    const stamp = held.accountingPayload[UNRECONCILED_TAX_PAYLOAD_KEY] as { reason?: unknown } | null | undefined
    await noteHeldReleaseFailure(row.id, `WooCommerce numbered this invoice ${invoiceNumber}, but the document does not total the order (${String(stamp?.reason ?? 'no reason recorded')}). NOTHING was queued. Fix what is named, then re-import the order from WooCommerce: the re-import re-checks the document and releases it once it totals the order.`)
    return 'not-queued'
  }
  // A HOLD WITH NO TREATMENT MARKER (parked before the treatment existed) OR PARKED WHILE THE SALES INVOICES SWITCH WAS OFF was built without the EU IOSS/VOEC/DDP treatment (the import skips it while the switch is off; every hold the treatment ran on carries applied:true). Released now that the switch is on, it would
  // post a scheme sale on its charged rate. It stays PENDING with the reason; re-importing the order rebuilds the payload with the treatment and replaces the parked one. With the switch still off nothing
  // changes: the release is not-configured as ever.
  if ((held.accountingPayload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown } | null | undefined)?.applied !== true
    && heldChartConnector !== null
    && (await (await import('@/lib/accounting')).isAccountingSyncTypeEnabledFor(heldChartConnector, 'SALES_INVOICE'))) {
    const refusedMarker = held.accountingPayload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { reason?: unknown; refusal?: unknown } | null | undefined
    await noteHeldReleaseFailure(
      row.id,
      refusedMarker?.reason === WC_RC_SWAP_HOLD_REASON
        ? `This held invoice was not released: ${String((refusedMarker as { refusal?: unknown }).refusal ?? wcReverseChargeSwapUnsetMessage(wcOrder.externalOrderNumber))}`
        : refusedMarker?.reason === WC_GIFT_CARD_HOLD_REASON
        ? `This held invoice was not released: ${String(refusedMarker.refusal ?? 'its gift card line cannot be posted')} Then re-import the order from WooCommerce to release it.`
        : refusedMarker?.reason === 'treatment_refused'
        // A refused hold keeps its refusal's reason (the sweep must not replace it with the generic note).
        ? `This held invoice was not released: the EU IOSS/VOEC/DDP treatment refused it: ${String(refusedMarker.refusal ?? 'no reason recorded')}. NOTHING was queued. Fix that, then re-import the order from WooCommerce to try again.`
        : `WooCommerce numbered this invoice ${invoiceNumber}, but this hold was parked before the EU IOSS/VOEC/DDP treatment ran on it (before it existed, or while the Sales Invoices switch was off), so it was built without the EU IOSS/VOEC/DDP treatment. `
          + 'NOTHING was queued: re-import the order from WooCommerce: the re-import applies the treatment to this hold and releases it (a refusal, if any, is written here).',
    )
    return 'not-queued'
  }
  // THE SWEEP FAILS CLOSED ON A REGIME-POLICY CHANGE: it has no WooCommerce order to re-verify with, so a treated hold is released only under the regime settings (mode, gift-card cut-in, IOSS/DDP accounts) it was parked under. A re-import (which passes `recheck`) verifies against the order instead.
  if (!options?.recheck && heldChartConnector !== null && (held.accountingPayload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown } | null | undefined)?.applied === true
    && (await (await import('@/lib/accounting')).isAccountingSyncTypeEnabledFor(heldChartConnector, 'SALES_INVOICE'))) {
    const change = await regimePolicyChange(held.accountingPayload)
    if (change !== null) {
      await noteHeldReleaseFailure(row.id, change.accountsChanged.length > 0
        // regime_account_changed: the stamped regime still applies and the lines carry the old accounts, so a re-import alone is refused by the stamp.
        ? `WooCommerce numbered this invoice ${invoiceNumber}, but the EU VAT account setting(s) changed since it was parked (${change.accountsChanged.join(', ')}), so the sweep did not release it. NOTHING was queued. The regime stamped on the order still applies and the held invoice carries the old accounts, so re-importing the order alone will not release it: restore the previous account setting(s) in Settings > Accounting, then re-import the order from WooCommerce.`
        : `WooCommerce numbered this invoice ${invoiceNumber}, but ${change.problem}, so the sweep did not release it. NOTHING was queued. Re-import the order from WooCommerce: the re-import checks the held invoice against the order under the current settings and releases it if it still holds.`)
      return 'not-queued'
    }
    // A treated hold's gift card lines must be on the liability account set now: one parked before cards had their own account, or before the setting changed, is checked again by a re-import.
    const parkedCards = (Array.isArray(held.accountingPayload.lines) ? (held.accountingPayload.lines as Array<Record<string, unknown>>) : []).filter((line) => line.noTaxKind === 'gift-card-no-tax')
    if (parkedCards.length > 0) {
      const soldAccount = giftCardSoldAccountCode(await (await import('@/lib/accounting')).getAccountingSettings())
      if (soldAccount === '' || parkedCards.some((line) => line.accountCode !== soldAccount)) {
        await noteHeldReleaseFailure(row.id, `WooCommerce numbered this invoice ${invoiceNumber}, but its gift card line is not on the gift card liability account set now (${GIFT_CARD_SOLD_ACCOUNT_SETTING}), so the sweep did not release it. NOTHING was queued. Set the account, then re-import the order from WooCommerce: the re-import moves the line to it and releases the invoice.`)
        return 'not-queued'
      }
    }
    const swapProblem = await sweepSwapProblem(held.accountingPayload)
    if (swapProblem !== null) {
      await noteHeldReleaseFailure(row.id, `WooCommerce numbered this invoice ${invoiceNumber}, but ${swapProblem}, so the sweep did not release it. NOTHING was queued. Re-import the order from WooCommerce: the re-import moves the hold's reverse-charge lines to the current reverse-charge sales tax type (set it first under ${WC_RC_SWAP_SCREEN} if it is empty) and releases it.`)
      return 'not-queued'
    }
  }
  // o3d-j625 r3 (Codex HIGH 1 family): the outcome is CAPTURED, not because the row re-read below is
  // insufficient — it is the stronger check and it stays — but because the re-read cannot say WHY there
  // is no row, and the message written when there is none asserted the wrong reason ("the connector is
  // disconnected, its sync is switched off") for a REFUSAL. A refusal is a retired chart, and telling an
  // operator to check a toggle sends them somewhere the answer is not.
  const enqueueOutcome: { outcome?: EnqueueOutcomeLike } = {}
  // The release's posting identity, ONCE: the in-transaction enqueue below and the refusal row's fallback key both read it, so
  // the two cannot name different postings. (The payload actually queued is built inside the locked transaction.)
  // o3d-j625 r6 (review M1): the release's enqueue identity, ONCE — the enqueue below and the refusal row's
  // fallback key both read it, so the two cannot name different postings.
  try {
    // ONE ORDER-LOCKED TRANSACTION: the erasure marker is read under the order lock, the payload is built from that answer (the
    // parked contact when the order is not erased, the placeholder when it is), and the accounting row is inserted, all
    // inside it. The erasure takes the same lock, so there is no interleaving: it either committed first (and this sees it) or
    // runs after this commits (and scrubs the row this queued). Any failure rolls the whole thing back: the hold stays PENDING
    // and the sweep retries it. There is no after-the-fact scrub.
    const { queueAccountingSyncTxWithOutcome, isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
    enqueueOutcome.outcome = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      // EVERY RELEASE PATH (the re-import's and the sweep's) re-reads the hold HERE, under the order lock, and releases what it re-read, never what was read before the lock: a concurrent re-import can have marked the hold order_changed in between. It must be the
      // same row, still PENDING (the queue predicate), carry its chart, and not be marked order_changed; with the Sales Invoices switch on it must still be marked applied:true (an untreated hold is never queued). With the switch off the enqueue is a no-op as ever.
      const current = await tx.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: orderId }), orderBy: { createdAt: 'desc' }, select: { id: true, payload: true } })
      if (!current || current.id !== row.id || !isHeldSalesInvoicePayload(current.payload)) throw new HeldRecheckRefusal('the held invoice changed while it was being released', false)
      let heldNow: HeldSalesInvoicePayload = current.payload
      if (heldSalesInvoiceChartConnector(heldNow) !== heldChartConnector) throw new HeldRecheckRefusal('the held invoice\u2019s chart changed while it was being released', false)
      const nowMarker = heldNow.accountingPayload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown; reason?: unknown } | null | undefined
      if (nowMarker?.reason === 'order_changed') throw new HeldRecheckRefusal('the order changed after the invoice was held', false)
      if (nowMarker?.applied !== true && heldChartConnector !== null && (await isAccountingSyncTypeEnabledFor(heldChartConnector, 'SALES_INVOICE'))) {
        throw new HeldRecheckRefusal('the held invoice was parked without the EU IOSS/VOEC/DDP treatment', false)
      }
      if (!options?.recheck && nowMarker?.applied === true && heldChartConnector !== null && (await isAccountingSyncTypeEnabledFor(heldChartConnector, 'SALES_INVOICE'))) {
        const change = await regimePolicyChange(heldNow.accountingPayload)
        if (change !== null) throw new HeldRecheckRefusal(change.problem, false)
        const swapProblem = await sweepSwapProblem(heldNow.accountingPayload)
        if (swapProblem !== null) throw new HeldRecheckRefusal(swapProblem, false)
      }
      // A re-import's treated hold is verified AGAIN here against the order, on top of the above: the order's facts re-resolved under this same lock, and what is released is the hold as re-read.
      if (options?.recheck) {
        const rechecked = await options.recheck(tx)
        if (!rechecked.ok) throw new HeldRecheckRefusal(rechecked.reason, true)
        heldNow = rechecked.held
      }
      const subject = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { erasedAt: true, customer: { select: { gdprAnonymisedAt: true } } } })
      const erased = Boolean(subject?.erasedAt || subject?.customer?.gdprAnonymisedAt)
      const releasable = erased ? { ...heldNow, accountingPayload: scrubContactInAccountingPayload(heldNow.accountingPayload) } : heldNow
      return queueAccountingSyncTxWithOutcome(tx, {
        type: 'SALES_INVOICE',
        referenceType: 'SalesOrder',
        referenceId: releaseIdentity.referenceId,
        payload: buildReleasedSalesInvoicePayload(releasable, invoiceNumber),
        idempotencyKey: releaseIdentity.idempotencyKey,
        // o3d-j625: route by the chart FROZEN with this payload, not by whatever is active at release
        // time. A hold that cannot name one never gets here — it is refused above.
        chartConnector: heldChartConnector,
        // The facade recorded a refusal as outstanding work in the exception inbox; the in-transaction enqueue is asked to do the same.
        recordRefusalAsOutstanding: true,
      })
    }, { maxWait: 5_000, timeout: 20_000 })
  } catch (error) {
    if (error instanceof HeldRecheckRefusal) {
      // The order or the hold changed between the check and the release: nothing was queued (the transaction rolled back). An order that changed is marked on the hold so nothing releases it; a hold already marked, gone or replaced is left as it is.
      if (error.mark) await markHeldInvoiceOrderChanged(orderId, row.id, error.reason).catch((markError) => { console.error(`[wc-import] could not mark the held sales invoice ${row.id} as changed:`, markError) })
      return 'not-queued'
    }
    // Left PENDING on purpose — the release sweep retries it (see retryHeldWcSalesInvoiceReleases).
    await noteHeldReleaseFailure(
      row.id,
      `WooCommerce numbered this invoice ${invoiceNumber}, but queueing the held sales invoice failed `
      + `(${error instanceof Error ? error.name : typeof error}). It stays queued for release and is retried by the `
      + 'WooCommerce reconcile sweep.',
    )
    if (logFailure) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'sales_invoice_release_failed',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `WooCommerce order ${wcOrder.externalOrderNumber} has its invoice number (${invoiceNumber}) but queueing the held `
          + 'sales invoice failed; it stays queued for release and is retried by the WooCommerce reconcile sweep.',
        metadata: {
          connector: 'woocommerce',
          externalOrderId: wcOrder.externalOrderId,
          invoiceNumber,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        resolveUser: false,
      }).catch(() => {})
    }
    return 'not-queued'
  }

  // THE PRODUCER-SIDE HOLD SHADOWED THE INVOICE. A shadow is the record the hold keeps INSTEAD of a queued posting (a CANCELLED row with no
  // document id, plus the durable shadow record): it is not "nothing was queued", and no later pass can turn it into a queued row. Reading
  // it as a failed enqueue strands the hold PENDING for ever, records a posting refusal that says to raise the invoice by hand (a duplicate
  // of the owner's document), and lets held-over shadows fill the sweep's bounded oldest-first window. The hold is closed with its own
  // words; the shadow's standing says nothing about whether the owner posted the invoice.
  if (enqueueOutcome.outcome?.reason === 'shadowed') {
    await db.shoppingSyncLog.update({
      where: { id: row.id },
      data: { errorMessage: HELD_SALES_INVOICE_SHADOWED_MESSAGE(invoiceNumber), syncedAt: new Date(), status: 'SYNCED' },
    }).catch((error) => {
      console.error(`[wc-import] recorded the held sales invoice for ${orderId} as a shadow but could not mark the queue row:`, error)
    })
    return 'shadowed'
  }

  // HANDLED BY HAND. The enqueue answered `queued: true` WITHOUT a write because a human posted this invoice (or marked its row handled).
  // The re-read below would find no row and read that as "NOTHING will post", re-raise the refusal and leave the hold PENDING for ever,
  // once per sweep, after the operator did exactly what the remedy asked. The hold is closed, with its own words.
  if (enqueueOutcome.outcome?.reason === 'handled-by-hand') {
    await db.shoppingSyncLog.update({
      where: { id: row.id },
      data: { errorMessage: HELD_SALES_INVOICE_HANDLED_MESSAGE(invoiceNumber), syncedAt: new Date(), status: 'SYNCED' },
    }).catch((error) => {
      console.error(`[wc-import] the held sales invoice for ${orderId} was handled by hand but the queue row could not be closed:`, error)
    })
    return 'handled'
  }

  // The enqueue can no-op silently — see the note above. A row that is not there was not queued,
  // and marking the hold "released" would strand the invoice with nothing left saying so.
  let queued: { id: string } | null = null
  try {
    queued = await db.accountingSyncLog.findFirst({
      // Deliberately the enqueue's OWN dedupe predicate — see releasedSalesInvoiceQueueWhere.
      where: releasedSalesInvoiceQueueWhere({ salesOrderId: orderId, idempotencyKey }),
      select: { id: true },
    })
  } catch (error) {
    console.error(`[wc-import] could not confirm the released sales invoice for ${orderId} was queued:`, error)
    // The hold stays PENDING and is retried, but the sweep could not decide this invoice: reported as a read failure.
    return 'read-failed'
  }
  if (!queued) {
    // Left PENDING on purpose, exactly as the throwing case is: the sweep tries again, and the
    // deterministic key means a later success adds one row, not two.
    // o3d-j625 r3: the reason the enqueue itself gave, where it gave one.
    const cause = enqueueOutcome.outcome?.reason === 'refused'
      ? 'The accounting queue REFUSED it: this invoice was built from a chart of accounts whose connector '
        + 'is no longer the active one (see the accounting activity log for which), so its account codes do '
        + 'not describe the ledger it would be written to.'
      : 'The usual cause is that the accounting connector is disconnected, its sync is switched off, or '
        + 'Sales Invoices are set to off.'
    await noteHeldReleaseFailure(
      row.id,
      `WooCommerce numbered this invoice ${invoiceNumber}, but queueing the held sales invoice produced no `
      + `accounting sync row, so NOTHING will post. ${cause} Retried by the WooCommerce reconcile sweep.`,
    )
    // o3d-j625 r4 — THE CASE THAT SETTLED THE DECISION. This runs on a sweep, days after the order was
    // imported, with no operator present: the hold stays PENDING and the only record was a log line
    // nobody reads. The refusal is now outstanding work in the exception inbox, and the release that
    // eventually queues the invoice clears it (the facade clears on a queued enqueue).
    // The key comes from the SAME params the enqueue above was given, so it is the key the facade's clear uses.
    await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, enqueueOutcome.outcome?.posting ?? accountingPostingKey(releaseIdentity), {
      kind: 'sales_invoice_held_release',
      chartConnector: heldChartConnector,
      // o3d-j625 r5 (review M-4): the ACTIVE connector, read as such. r4 wrote the CHART's connector into
      // this column (via the enqueue's reported connector, which on a refusal is the chart's) and, because
      // this write lands after the facade's own, CLOBBERED the correct pair the facade had just recorded.
      // The enqueue's own report of it first; read at report time only when the enqueue reported none.
      activeConnector: enqueueOutcome.outcome?.activeConnector ?? await activeAccountingConnectorForReport(),
      reason: enqueueOutcome.outcome?.reason === 'refused' ? 'retired_chart' : 'held_release_not_queued',
      committed: `WooCommerce order ${wcOrder.externalOrderNumber} is imported and holds invoice number ${invoiceNumber}`,
      remedy:
        // o3d-j625 r7 (review H-A): r5 offered "queue the sales invoice from the order", which does not exist,
        // and the sweep retries for the connector the invoice was BUILT for, so it refuses for ever after a
        // permanent switch.
        'No sales invoice will post for this order until the hold is released. The WooCommerce reconcile '
        + 'sweep retries it for the connector it was built for, so switching back releases it. Otherwise raise '
        + 'the invoice by hand in the ledger and mark this row handled — that stops the sweep posting it too.',
      detail: { invoiceNumber, idempotencyKey, shoppingSyncLogId: row.id },
    },
    // review M-5: when the facade already recorded this refusal with its specific reason, this write only
    // adds what the release knows — it must not count the same refusal twice.
    { mergeOnly: enqueueOutcome.outcome?.refusalRecorded === true })
    if (logFailure) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'sales_invoice_release_not_queued',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `WooCommerce order ${wcOrder.externalOrderNumber} has its invoice number (${invoiceNumber}), but queueing the held `
          + `sales invoice produced no accounting sync row, so NOTHING will post. ${cause} The other possibility is `
          + 'that the sales order was deleted. The order stays queued for release and is retried by the '
          + 'WooCommerce reconcile sweep.',
        metadata: {
          connector: 'woocommerce', externalOrderId: wcOrder.externalOrderId, invoiceNumber, idempotencyKey,
          // o3d-j625 r3: what the enqueue actually answered, beside the absence the re-read found.
          enqueueReason: enqueueOutcome.outcome?.reason ?? null,
          enqueueConnector: enqueueOutcome.outcome?.connector ?? null,
        },
        resolveUser: false,
      }).catch(() => {})
    }
    return 'not-queued'
  }

  await db.shoppingSyncLog.update({
    where: { id: row.id },
    data: {
      status: 'SYNCED',
      errorMessage: `Released: WooCommerce assigned invoice number ${invoiceNumber}, and the sales invoice was queued.`,
      syncedAt: new Date(),
    },
  }).catch((error) => {
    // The invoice IS queued; only the bookkeeping failed. A repeat release deduplicates on the
    // idempotency key, so the worst case is one redundant lookup on the next sync.
    console.error(`[wc-import] released the held sales invoice for ${orderId} but could not mark the queue row:`, error)
  })

  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'sales_invoice_number_captured',
    tag: 'accounting',
    level: 'INFO',
    description:
      `WooCommerce order ${wcOrder.externalOrderNumber} is now numbered ${invoiceNumber}; the sales invoice held back for it `
      + 'has been queued.',
    metadata: {
      connector: 'woocommerce',
      externalOrderId: wcOrder.externalOrderId,
      externalOrderNumber: wcOrder.externalOrderNumber,
      invoiceNumber,
    },
    resolveUser: false,
  }).catch(() => {})
  return 'released'
}

/**
 * THE THING THAT ACTUALLY RETRIES A FAILED RELEASE (o3d-k26m.6, Codex round 4).
 *
 * Round 3 made the release CONFIRM the sync row exists before closing the hold, which was right and
 * is what turned a silent no-op into a visible one. What it left was a hold sitting PENDING with
 * "the next redelivery or poll retries it" written next to it — AND NOTHING SCHEDULING EITHER.
 * `releaseHeldWcSalesInvoice` is reached only from an import of that order, and an import happens
 * only when WooCommerce touches the order again. The number arriving IS that touch, and it has
 * already been spent by the time the release runs. So the commonest failure — the accounting
 * connector disconnected, its sync off, or sales-invoice posting off — leaves an order numbered,
 * PROCESSING and permanently un-invoiced, which is the exact defect the hold exists to end.
 *
 * A RETRY WITH NO DRIVER IS NOT A RETRY. This is the driver: the WooCommerce reconcile cron, which
 * runs on a timer rather than on an order event, so it comes back whether or not the storefront
 * ever mentions the order again. (It is gated on the WooCommerce plugin and `wc_sync_enabled`, the
 * same gate the import itself is behind — with those off there is no importer to owe an invoice.)
 *
 * IT ASKS THE ORDER, NOT THE ROW. A hold is releasable when the SalesOrder has a number and no
 * ledger document; both facts live on the order, and reading them is what tells a hold that is
 * legitimately WAITING (no number yet — the ordinary state, and not a failure) apart from one that
 * is STUCK.
 *
 * TERMINAL HOLDS ARE CLOSED RATHER THAN RE-SCANNED. A hold whose order was deleted, or whose order
 * has since been invoiced by another route, can never be released; left PENDING it would sit at the
 * head of an oldest-first scan forever and, once enough of them accumulate, starve every newer hold
 * behind them — the starvation the pending-FX queue documents one function below. So each is
 * settled with a reason: FAILED when the order is gone, SYNCED when the invoice exists.
 *
 * FAILURES ARE COUNTED, NOT RE-WARNED. The per-order WARNING is the import path's, where it is news.
 * Repeating it every few minutes for every stuck hold for the duration of a connector outage would
 * bury the log, so the sweep records the reason on each row and raises ONE warning naming the total.
 */
export async function retryHeldWcSalesInvoiceReleases(options?: {
  /** How many holds to attempt to release per run. */
  limit?: number
  /** How many held rows to look at. Terminal rows are closed, so this is not a moving cap. */
  scanLimit?: number
}): Promise<{
  scanned: number
  released: number
  stillWaiting: number
  stillStuck: number
  closed: number
  scanCapReached: boolean
  /**
   * Set when the held-queue read or the sales-order read behind it threw: the sweep could not look, so
   * invoices awaiting release were not processed. The wc-reconcile outcome mapping reads it as a failed
   * run (it also covers a per-invoice read that threw). A database read cannot be refused by the outbound-write hold, so it is never held.
   */
  readError?: string
}> {
  const limit = Math.min(Math.max(options?.limit ?? 50, 1), 250)
  const scanLimit = Math.min(Math.max(options?.scanLimit ?? 500, limit), 2000)
  const result = { scanned: 0, released: 0, stillWaiting: 0, stillStuck: 0, closed: 0, scanCapReached: false }

  let rows: Array<{ id: string; entityId: string | null; payload: Prisma.JsonValue | null }>
  try {
    rows = await db.shoppingSyncLog.findMany({
      where: heldSalesInvoiceQueueWhere(),
      orderBy: { createdAt: 'asc' },
      take: scanLimit,
      select: { id: true, entityId: true, payload: true },
    })
  } catch (error) {
    console.error('[wc-held-release] could not read the held sales-invoice queue:', error)
    return { ...result, readError: 'Held sales-invoice release sweep could not read the held-invoice queue; no held invoice was processed this run' }
  }
  result.scanned = rows.length
  result.scanCapReached = rows.length >= scanLimit
  if (rows.length === 0) return result

  const orderIds = [...new Set(rows.map((row) => row.entityId).filter((id): id is string => !!id))]
  let orders: Array<{ id: string; invoiceNumber: string | null; accountingInvoiceId: string | null }>
  try {
    orders = await db.salesOrder.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, invoiceNumber: true, accountingInvoiceId: true },
    })
  } catch (error) {
    console.error('[wc-held-release] could not read the orders behind the held sales invoices:', error)
    return { ...result, readError: 'Held sales-invoice release sweep could not read the orders behind the held invoices; no held invoice was processed this run' }
  }
  const byId = new Map(orders.map((order) => [order.id, order]))

  const stuck: string[] = []
  let readFailures = 0
  for (const row of rows) {
    const order = row.entityId ? byId.get(row.entityId) : undefined
    if (!order) {
      // The order is gone (hard-deleted, or the row never named one). Nothing can ever release it.
      await db.shoppingSyncLog.update({
        where: { id: row.id },
        data: {
          status: 'FAILED',
          errorMessage: HELD_SALES_INVOICE_ORDER_MISSING_MESSAGE,
          syncedAt: new Date(),
        },
      }).catch(() => {})
      result.closed++
      continue
    }
    if (order.accountingInvoiceId) {
      // Already invoiced by another route. Releasing now would post a SECOND document under the
      // same number, which is the very hazard the ownership fence exists for.
      await db.shoppingSyncLog.update({
        where: { id: row.id },
        data: {
          status: 'SYNCED',
          errorMessage:
            `${HELD_SALES_INVOICE_SUPERSEDED_PREFIX}${order.accountingInvoiceId}, so the held sales `
            + 'invoice was not released.',
          syncedAt: new Date(),
        },
      }).catch(() => {})
      result.closed++
      continue
    }
    const invoiceNumber = order.invoiceNumber?.trim() || null
    if (!invoiceNumber) {
      // The ordinary state: WooCommerce has not numbered it yet. Not a failure, nothing to do.
      result.stillWaiting++
      continue
    }
    if (result.released + result.stillStuck >= limit) break

    // The release re-selects the order's newest hold rather than taking this row's id. That is the
    // same row by construction — the importer REPLACES an order's hold instead of appending a second
    // one — and going through the one release path is what keeps the swept and the imported case
    // byte-for-byte identical, including the confirmation that the sync row really exists.
    const payload = isHeldSalesInvoicePayload(row.payload) ? row.payload : null
    const outcome = await releaseHeldWcSalesInvoice(
      order.id,
      {
        externalOrderId: payload?.externalOrderId ?? '',
        externalOrderNumber: payload?.externalOrderNumber ?? payload?.orderNumber ?? order.id,
      },
      invoiceNumber,
      { logFailure: false },
    )
    if (outcome === 'released') result.released++
    else if (outcome === 'unreadable' || outcome === 'shadowed' || outcome === 'handled') result.closed++
    else if (outcome === 'read-failed') readFailures++
    else if (outcome === 'not-queued') {
      result.stillStuck++
      stuck.push(payload?.externalOrderNumber ?? order.id)
    }
  }

  if (stuck.length > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'sales_invoice_release_still_stuck',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `${stuck.length} WooCommerce order(s) are numbered and still waiting for their held sales invoice to be `
        + `queued (${stuck.slice(0, 10).join(', ')}${stuck.length > 10 ? ', …' : ''}). The usual cause is that the `
        + 'accounting connector is disconnected, its sync is switched off, or Sales Invoices are set to off. The '
        + 'sweep retries them on every run; each order says why on its own queue row.',
      metadata: { connector: 'woocommerce', stuck: stuck.length },
      resolveUser: false,
    }).catch(() => {})
  }

  if (readFailures > 0) {
    return { ...result, readError: `Held sales-invoice release sweep could not read the state of ${readFailures} numbered held invoice(s) (the hold lookup or the queued-invoice confirmation threw); they were not released this run` }
  }
  return result
}

/**
 * Resolve the direct-create marker THIS import just wrote: answer the coverage question under
 * the order lock, record a shortfall if the demand is genuinely uncovered, and clear the marker.
 *
 * CALLED ONLY BY THE PATH THAT CREATED THE MARKER, and only after that path's own
 * `autoAllocateOrder` has finished. That ordering is the correctness argument: before the
 * allocation runs the order has no allocation rows at all, so anything that answered the
 * coverage question in that window would read "short", record a shortfall for an order about to
 * be covered, and clear the marker so the true answer could never be written. The redelivery
 * path used to do exactly that (Codex review r4); marker recovery now belongs to
 * `sweepUnresolvedDirectCreateMarkers`, which waits out the import's grace window first.
 *
 * IT ALSO CORRECTS A PREMATURE VERDICT. If this import was delayed past the marker sweep's grace
 * window, the sweep may already have answered the coverage question — against an order that had
 * not been allocated yet — and cleared the marker. Finding no marker is therefore not a reason to
 * stop: `resolveDirectCreateMarker` re-asks the question with the allocation now in place and
 * withdraws the record if it has been superseded. Both sides answer under this same row lock, so
 * they cannot interleave, and this one runs strictly after the allocation, which makes it the
 * later and better-informed of the two (Codex review r5).
 *
 * It is also why the hot webhook path pays nothing: an import that wrote no marker never calls
 * this, and a redelivery never calls it at all — cheaper than the lock-free pre-check this
 * replaces, which still cost one indexed query on every import of every order.
 *
 * NON-FATAL BY DESIGN. The order and its allocation are already committed by the time this runs,
 * so failing the import undoes nothing — it only produces a retry that returns from the
 * already-imported branch without repairing anything. The MARKER is what makes that safe: it is
 * written atomically with the order, so if this never succeeds the marker still stands as a
 * visible WARNING that coverage was never verified, and the sweep picks it up.
 *
 * A longer budget than Prisma's 5s default, matching the transition path: the coverage check
 * loads the fulfilment product graph and a KIT-heavy order can genuinely take longer.
 */
async function resolveDirectCreateShortfall(orderId: string): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      await resolveDirectCreateMarker({ tx, orderId })
    }, { maxWait: 5_000, timeout: 20_000 })
  } catch (error) {
    console.error(`[wc-import] could not verify fulfilment coverage for ${orderId}:`, error)
  }
}

/**
 * THE ORDER'S CURRENCY, AS WOOCOMMERCE STATED IT — or nothing at all (o3d-batch-ret r13, Codex HIGH).
 *
 * This replaced `const currency = wcOrder.currency || 'GBP'`, which was the LAST place in the chain
 * where a currency nobody stated became one IMS asserted. Round 12 built a refusal at the far end of
 * that chain — the accounting fold will not settle a payment whose payload names no currency — and
 * measuring its blast radius found it could never fire, because THIS line had already substituted a
 * guess for the missing fact one layer upstream. A guard nothing can reach is not a small problem
 * with the guard; it is the whole error, sitting where the guard cannot see it.
 *
 * What the guess cost, when the fact was genuinely absent: the FX lookup returns 1:1 for `GBP` and
 * every foreign figure on the order is then recorded as sterling at par; `salesOrder.currency` says
 * GBP; the accounting payload says GBP, so the invoice posts to a GBP ledger; and the payment leg
 * selects the GBP bank account. Nothing downstream can detect any of it, because every one of those
 * records agrees — they agree because they all came from the same invention.
 *
 * `WcFullOrder.currency` is typed `string`, but neither ingress path validates the shape it casts:
 * the pull and the webhook both `as WcFullOrder` over parsed JSON. A degraded, filtered or
 * partially-serialised REST response therefore reaches here with the field absent or empty, and the
 * type says nothing about it.
 *
 * WHAT COUNTS AS USABLE: a non-blank three-letter code. IMS holds no allowlist of currencies — the
 * FX-rate table is the registry, and `getFxRateToBase` already refuses a well-formed code it has no
 * rate for by retaining the order in the pending-FX queue. So the two checks compose and neither
 * duplicates the other: this one answers "did WooCommerce state a currency at all?", and the FX
 * lookup answers "does IMS support the one it stated?". Deliberately NOT normalised away as
 * `getFxRateToBase` would have done anyway — the trimmed, upper-cased code is what gets PERSISTED
 * from here on, so `salesOrder.currency` and the accounting payload can no longer disagree with the
 * FX rate that was fetched for them.
 */
export function readWcOrderCurrency(wcOrder: Pick<WcFullOrder, 'currency'>): string | null {
  const stated = typeof wcOrder.currency === 'string' ? wcOrder.currency.trim().toUpperCase() : ''
  return /^[A-Z]{3}$/.test(stated) ? stated : null
}

export type ImportWcOrderResult = {
  success: boolean
  /** INTERNAL (stripped by importWcOrder): the create transaction found a customer erasure and must be retried through the erased-on-create path. */
  erasedRetry?: { customerId: string | null }
  orderId?: string
  error?: string
  /**
   * Set when nothing was imported because the order is NEW and IMS declined to take it on:
   * `status_not_admitted` — outside the "Import order statuses" selection; `status_not_mapped` —
   * no mapping row and no built-in reading of the WooCommerce status, so creating it would mean
   * inventing a lifecycle status; `currency_missing` — WooCommerce stated no usable currency, so
   * creating it would mean inventing the ledger, the FX rate and the bank account (r13).
   * `success` is true for all three: these are resolved decisions, not failures to retry. All
   * three leave a durable by-id row in the admission-refusal queue.
   *
   * The same field carries the two GUARD blocks, `tax_rate_unmapped` and `coupon_refused`: the
   * order was NOT imported because a deterministic guard refused it, and the same durable row now
   * records that (plus a notice under Sync > Exceptions). Callers need no new branch: a recorded
   * block is a resolved skip, so a pass may move its cursor past the order because the by-id drain
   * owns it now.
   *
   * SET ONLY WHEN THAT ROW IS CONFIRMED READABLE (r14). A refusal whose queue row could not be
   * written or read back is NOT a resolved decision — it is an order about to disappear — so it
   * returns `success: false` with no `skipped`, and every caller treats it as the retryable
   * failure it is.
   */
  skipped?: WcAdmissionRefusalReason
  /**
   * HANDLED, and no order was created: an unpaid payload with no lines (unpaid-empty-order.ts). `success` is true with no `orderId`; nothing is
   * queued, and a later delivery of the order is judged afresh.
   */
  leftOut?: 'unpaid_without_lines'
  /**
   * THE OTHER HALF OF THAT SENTENCE, SAID STRUCTURALLY (o3d-batch-ret r15, Codex HIGH).
   *
   * Set when the boundary DECIDED to refuse this order and the durable by-id queue row could not
   * be confirmed. `success` is false and `skipped` is deliberately unset, so a caller that only
   * knows those two fields sees an ordinary error — which is right for a caller whose failure
   * handling already withholds its own progress, and WRONG for one that counts errors and carries
   * on. Round 14 fixed the webhook on exactly that reasoning and left the initial import, the
   * second caller, advancing its cursor past an order that now exists nowhere at all.
   *
   * So the condition is a FIELD rather than a sentence in `error`. A caller that must withhold
   * completion can test for it without matching on prose, and this doc block is the one place that
   * says what every caller does with it:
   *
   *   `webhooks.ts` (order.created / order.updated)
   *       No `skipped`, so it falls through to the 500 below the ACK branch. The shared inbox
   *       classifies 5xx as RETRYABLE, WooCommerce redelivers the identical payload, and the
   *       refusal is attempted again. Nothing is acknowledged.
   *
   *   `initial-import.ts` (the backfill)
   *       COMPLETION-BLOCKING. The count is fed to `decideInitialImportOutcome`, which returns
   *       `failed` however many other orders imported, so neither `wc_initial_import_completed`
   *       nor `last_wc_order_sync_at` is written. Initial-import orders have no inbox delivery to
   *       redeliver them, so advancing the cursor is the one thing that makes the loss permanent.
   *
   *   `syncNewWcOrders` (the `?modified_after=` pull sweep)
   *       Pushed onto `result.errors`, and the cursor advances ONLY on `errors.length === 0`. The
   *       next sweep re-fetches this order from the same watermark and refuses it again, with
   *       another chance to write the row.
   *
   *   `retryPendingWcOrdersWaitingForFx` (the pending-FX queue drain)
   *       Counted as `failed`. `refuseWcOrderCreate` returns BEFORE `markPendingFxRetryLogFailed`,
   *       so the queue row stays PENDING and the next FX refresh retries the same order.
   *
   *   `drainWcOrderAdmissionRefusals` (the by-id refusal drain)
   *       Counted as `unresolved`. The row it is draining is the very row that failed to confirm;
   *       it is rotated to the back of the queue before the work and never resolved, so the next
   *       fifteen-minute sweep re-reads the live order and tries again.
   *
   *   `runWcWithdrawalRecoverySweep` (withdrawal tombstone re-import)
   *       Counted as `unresolved`. The tombstone is the durable retry signal here and a refusal
   *       never resolves it, so the order stays in that queue regardless of this row.
   *
   * Every one of the six either retries the same payload or holds its own progress. If a seventh
   * is added, it belongs in this list before it is merged.
   */
  unrecordedRefusal?: WcAdmissionRefusalReason
  /** Set with `skipped: 'coupon_refused'` when the strict store-credit reconcile refused the order: it needs a MANUAL import and is listed as such. */
  manualImport?: WcManualImportNote
  /**
   * The operator's selection at the moment of the refusal, so the caller can say so. Meaningful
   * for the two STATUS reasons only — a `currency_missing` refusal is not about the selection, and
   * reports the empty list rather than a selection that had nothing to do with it.
   */
  configured?: string[]
}

/**
 * The ONE exit for "IMS is not taking this order on" (o3d-tj6v r5).
 *
 * Both refusal reasons leave the SAME three durable facts, because a refusal that leaves fewer is
 * a refusal that disappears:
 *
 *   1. THE QUEUE ROW, keyed on the WooCommerce order id. This is the only recovery that does not
 *      depend on another delivery arriving or on a cursor still reaching back far enough, and it is
 *      what makes the refusal non-terminal — including the refusal that lost a race to a
 *      concurrent create, which the drain re-reads and applies as an update.
 *   2. THE WATERMARK, so a widening of the selection still rewinds the pull cursors. Kept as the
 *      cheap bulk recovery: one rewound sweep imports a whole excluded status, where the queue
 *      does it one by-id read at a time. Recorded for EVERY gated route now, not just the webhook.
 *   3. THE PENDING-FX ROW RESOLVED, when this refusal came from that queue's retry. Leaving it
 *      PENDING would have the FX drain re-read and re-refuse the same order on every FX refresh
 *      while counting it as imported.
 */
async function refuseWcOrderCreate(
  wcOrder: WcFullOrder,
  reason: WcAdmissionRefusalReason,
  configured: string[],
  options: ImportWcOrderOptions,
  /** The guard's own sentence, for the blocked-import reasons (`tax_rate_unmapped`, `coupon_refused`). */
  detail = '',
  /** Runs once, only when this call CREATED the queue row, so a drain re-blocking the same order every fifteen minutes does not re-log it. */
  onFirstRecord?: () => Promise<void>,
  /** The figures of a reconcile refusal that needs a manual import; kept on the queue row and returned to the caller. */
  manualImport?: WcManualImportNote,
): Promise<ImportWcOrderResult> {
  const { recordWcOrderAdmissionRefusal, isWcBlockedImportReason } = await import('./order-admission')
  const recorded = await recordWcOrderAdmissionRefusal(wcOrder, reason, configured, detail, manualImport)
  // The guard's activity row is written when the order is first recorded, or when it could not be
  // (an operator must see a block that has no row). A refresh of an existing row is silent.
  if (onFirstRecord && (!recorded.persisted || recorded.created)) await onFirstRecord()
  if (!recorded.persisted) {
    // A REFUSAL THAT WAS NOT WRITTEN DOWN IS NOT A REFUSAL, IT IS A LOSS (o3d-batch-ret r14,
    // Codex HIGH). Every one of the three facts below is a fact about a refusal that was RECORDED:
    // the ACK is right because the drain owns the order, the watermark is the cheap bulk case for
    // an order that has a row, and retiring the pending-FX row is safe because the by-id row
    // replaces it. With no row, ACKing means WooCommerce never sends the order again, no drain can
    // reach it, and IMS holds no record that it ever existed.
    //
    // So: no `skipped` and no `success`. `skipped` is the caller's signal for "a resolved decision,
    // acknowledge it", and this is not resolved. The webhook pushes an ordinary failure, returns
    // 500, and the shared inbox classifies that as RETRYABLE — WooCommerce redelivers the identical
    // payload, the refusal is attempted again, and the write gets another chance. The pull sweeps
    // record it as an error and do not advance their cursor; the pending-FX row is deliberately
    // left PENDING below, so that queue retries it too.
    return {
      success: false,
      // The FIELD is the contract; the sentence is for the operator. A caller deciding whether to
      // withhold its own completion must not have to match on prose (r15).
      unrecordedRefusal: reason,
      error: `WooCommerce order ${wcOrder.id} was refused (${reason}), but the durable by-id refusal `
        + `row could not be confirmed (${recorded.reason}). The refusal was NOT acknowledged, so the `
        + 'order is redelivered rather than lost.',
    }
  }
  // The watermark rewinds the pull cursors when the "Import order statuses" selection WIDENS. A guard
  // block has nothing to do with the selection, so it must not pull that watermark back.
  if (!isWcBlockedImportReason(reason)) {
    await noteWcOrderAdmissionRefusal(wcOrder.date_modified_gmt ?? wcOrder.date_created_gmt)
  }
  if (options.pendingFxRetryLogId) {
    await markPendingFxRetryLogFailed(
      options.pendingFxRetryLogId,
      // Written as a lookup rather than a nested ternary so a fourth reason cannot silently inherit
      // a third one's sentence — which is how the r13 currency reason would have arrived.
      {
        status_not_admitted:
          'An FX rate arrived, but the order\'s status is outside the "Import order statuses" selection. '
          + 'It is queued for retry by order id instead.',
        status_not_mapped:
          'An FX rate arrived, but IMS has no reading of this order\'s WooCommerce status. '
          + 'It is queued for retry by order id instead.',
        currency_missing:
          'An FX rate arrived, but WooCommerce states no usable currency for this order, so the '
          + 'stored snapshot cannot be imported at all. It is queued for retry by order id instead, '
          + 'which re-reads the LIVE order.',
        tax_rate_unmapped:
          'An FX rate arrived, but a guard blocks this order (a line would use the order default tax rate). '
          + 'It is recorded under Sync > Exceptions and retried by order id instead.',
        coupon_refused:
          'An FX rate arrived, but a guard blocks this order (its coupons do not reconcile). '
          + 'It is recorded under Sync > Exceptions and retried by order id instead.',
      }[reason],
    ).catch(() => {})
  }
  return { success: true, skipped: reason, configured, ...(manualImport ? { manualImport } : {}) }
}

/** Thrown out of the create transaction (rolling it back) when a customer erasure is found: the import is re-entered through the erased-on-create path. */
class WcImportErasedRetry extends Error {
  constructor(readonly customerId: string | null) {
    super('A customer erasure was found while this order was being imported; the import is retried already erased')
    this.name = 'WcImportErasedRetry'
  }
}

/**
 * Import (create or update) a WooCommerce order. A create that meets a customer erasure mid-transaction is ROLLED BACK and re-entered through the
 * erased-on-create path (which projects the whole payload before anything is mapped), never patched field by field.
 */
export async function importWcOrder(wcOrder: WcFullOrder, options: ImportWcOrderOptions = {}): Promise<ImportWcOrderResult> {
  const first = await importWcOrderOnce(wcOrder, options)
  if (!first.erasedRetry) return await bookOutsideImsDespatchIfOwed(first, wcOrder)
  const { erasedRetry, ...rest } = await importWcOrderOnce(wcOrder, { ...options, erasedOnCreate: first.erasedRetry })
  void erasedRetry
  return await bookOutsideImsDespatchIfOwed(rest, wcOrder)
}

async function importWcOrderOnce(wcOrder: WcFullOrder, options: ImportWcOrderOptions): Promise<ImportWcOrderResult> {
  let releaseFirstImportLock: (() => Promise<void>) | null = null
  try {
    // Keep what another writer left on this order (the bridge's or the invoicing plugin's marks) for the coexistence check. Started, NOT
    // awaited: the write is bounded and its failure is logged on its own, so it can neither delay nor fail the import below, which
    // behaves exactly as it did. (Awaiting it would put a write blocked on the table in front of every import.)
    startWcIncumbentEvidence(wcOrder)
    // A MARKED DELIVERY IS NEVER DECIDED BY AN UNLOCKED "IS THERE AN ORDER?" READ (Codex R5). An unmarked first import of the same order may be in
    // flight (holding the first-import lock, order not yet committed); every refusal, skip and acknowledgement below this line would answer "nothing
    // here" and the order would then commit identifiable with nothing left to erase it. So a marked delivery takes the lock FIRST, before the pivot
    // read, and waits for that import: it then sees the held order and mirrors it, or, when IMS truly holds nothing, is judged as before. (The
    // withdrawal wrapper takes the same lock before ITS read and hands it down, so it is not taken twice.)
    const payloadMarked = isWcOrderAnonymised(wcOrder)
    if (payloadMarked && !wcFirstImportLockHeld(wcOrder.id)) releaseFirstImportLock = await acquireWcFirstImportLock(wcOrder.id)
    // An order IMS holds: the UPDATE path (never gated). A closure because the first-import lock below re-asks the same question.
    const updateHeldOrder = async (heldOrderId: string): Promise<ImportWcOrderResult> => {
      // Handled outside import: nothing of the update path runs (not even the post-update checks), and a pending-FX retry row is retired.
      if (await isWcOrderHandLinked(wcOrder.id)) {
        noteHandLinkedSkip('import', wcOrder.id)
        await surfaceHandLinkedWooStatusChange(wcOrder)
        if (options.pendingFxRetryLogId) await retireHandLinkedFxRetryRow(options.pendingFxRetryLogId)
        return { success: true, orderId: heldOrderId }
      }
      const updated = await updateExistingWcOrderFromPayload(heldOrderId, wcOrder, options.receiptPaymentId, options.pendingFxRetryLogId, options.pendingFxSnapshotVersion)
      // A PAID ORDER WHOSE RECEIPT COULD NOT BE RECORDED keeps its obligation row: never retired as done, the scheduled run replays it.
      if (updated.blocked) {
        // a delivery is acknowledged (its obligation row is durable); only the retry row's own replay reports the block back to the retry loop
        if (!options.pendingFxRetryLogId) return { success: true, orderId: heldOrderId }
        return { success: false, error: updated.gaveUp ? 'The paid order still disagrees with IMS; the automatic retry has stopped' : 'The paid order disagrees with IMS; kept in the retry queue until it agrees' }
      }
      // A sales invoice still OWED by this order (set when the import created it, cleared when the enqueue or the park recorded it) with no held invoice and no ledger row behind it: the order is NOT handled (never marked synced, never acknowledged), so the retry
      // row stays and the delivery is retried. See held-order-invoice-obligation.ts.
      if ((await heldOrderInvoiceObligation(db as never, { orderId: heldOrderId })) === 'unmet') {
        return { success: false, orderId: heldOrderId, error: `Order #${wcOrder.number} is imported, but its sales invoice is owed and nothing is held or queued for it` }
      }
      if (options.pendingFxRetryLogId) await markPendingFxRetryLogSynced(options.pendingFxRetryLogId, heldOrderId)
      // o3d-z82a: deliberately NO marker resolution here. A redelivery can arrive while the
      // import that created the order is still between its create transaction and its
      // allocation, and resolving then answers the coverage question against an order that has
      // no allocations YET — recording a shortfall that was about to be covered and discharging
      // the marker permanently (Codex review r4). An unresolved marker is recovered by
      // sweepUnresolvedDirectCreateMarkers instead, which waits out the import's grace window.
      // It also keeps this, the hot path, free of the feature entirely.
      await mirrorIossFromRegime(heldOrderId)
      return { success: true, orderId: heldOrderId }
    }
    // THE SINGLE PIVOT (o3d-tj6v r4). This one read answers both "create or update?" and "is this
    // order gated?", and the two answers cannot disagree because there is only one of them.
    //
    // Round 3 asked the same question a second time, in webhooks.ts, and refused on THAT answer.
    // Between the two reads sat a settings read, a withdrawal-status read and the whole of
    // `importWcOrderGuarded` — which itself does database work and can read the live store. Two
    // deliveries for an order IMS had never seen therefore both read "not held", and the one that
    // lost the race was refused and ACKed on an answer that was already false: by the time it
    // acted, IMS DID hold the order, and round 3's whole design rests on an order IMS holds never
    // being gated.
    //
    // With the decision taken here there is nothing between the read and the act — the gate below
    // is an in-memory branch on this row. And the case the read genuinely cannot see, two creates
    // in flight at once, is settled by the DATA: `@@unique([connector, externalOrderId])` on
    // shopping_order_links lets exactly one create win, and the loser's P2002 handler turns itself
    // into the UPDATE of an order IMS now holds — which is never gated.
    //
    // ROUND 5: THAT ARGUMENT COVERS THE ADMITTED SIDE ONLY. Two deliveries for an order IMS has
    // never seen BOTH read "not held" here, and only the one that goes on to create is arbitrated
    // by the constraint. A delivery that is REFUSED never reaches a create, so nothing arbitrates
    // it: it is acknowledged against an answer a concurrent create can falsify a millisecond
    // later, and an acknowledged delivery is never sent again. No read placed anywhere can fix
    // that, because the create it races commits long after this statement returns. What fixes it
    // is that the refusal is no longer TERMINAL — see the queue row written below, and
    // `drainWcOrderAdmissionRefusals`, which re-reads the order by id and finds the update branch.
    const existing = await db.salesOrder.findFirst({
      where: {
        shoppingLinks: {
          some: {
            connector: 'woocommerce',
            externalOrderId: String(wcOrder.id),
          },
        },
      },
    })
    if (existing) return await updateHeldOrder(existing.id)
    // A MARKED delivery for an order IMS does not hold: whatever happens to it below (refused by the admission gate, a status or currency refusal,
    // or created already erased), leave the durable obligation first, under the lock, so an older read of this order that arrives later through
    // any route is created already erased too. Retired when the order is created erased, or when a held order is erased.
    if (payloadMarked) await recordWcErasureObligation(wcOrder.id)

    // IMS does not hold this order, so the selection decides whether it may take it on. Resolved
    // HERE rather than by the caller (r5): every route that receives an order without asking
    // WooCommerce for a status is gated by default, so a new ingress path is closed until it
    // proves otherwise. Placed immediately after the pivot read and before any mapping work, so an
    // excluded order costs two settings reads rather than a full import's worth of lookups.
    const { resolveWcOrderCreateAdmission } = await import('./order-admission')
    const admission = options.createAdmission === 'preauthorised-by-status-query'
      ? null
      : await resolveWcOrderCreateAdmission(wcOrder)
    if (admission && !admission.admitted) {
      return refuseWcOrderCreate(wcOrder, 'status_not_admitted', admission.configured, options)
    }

    // ONE reading of the status, shared with the admission boundary above and with
    // `syncWcOrderStatus` (o3d-tj6v r5). Round 4 unified the LOOKUP and left the two callers
    // inventing different answers when it found nothing — a silent `?? 'PROCESSING'` here, "ignore
    // this status" there. `readWcOrderStatus` answers once: the operator's mapping row, else the
    // built-in reading of WooCommerce's own statuses, else nothing at all.
    const statusReading = await readWcOrderStatus(wcOrder.status)
    if (!statusReading.imsStatus) {
      // NOT `?? 'PROCESSING'`. Defaulting an unknown storefront status to PROCESSING creates the
      // order, auto-allocates its stock and queues its accounting invoice on a status IMS has no
      // reading of — while the same status arriving as an UPDATE is ignored. Withholding the
      // create is the same answer the update path gives, and the queue row makes it recoverable
      // the moment a mapping exists.
      // The selection is reported alongside, because an operator looking at a refused order needs
      // to see both controls at once — but it is only READ again on the preauthorised path, which
      // never resolved it above.
      const configured = admission?.configured
        ?? (await resolveWcOrderCreateAdmission(wcOrder)).configured
      return refuseWcOrderCreate(wcOrder, 'status_not_mapped', configured, options)
    }
    const imsStatus = statusReading.imsStatus
    // Before anything is written (no customer, no refusal row, no FX queue entry): an unpaid order still being built in the shop.
    if (isUnpaidWcOrderWithoutLines(wcOrder, imsStatus)) {
      // A console note only: every save of such an order delivers it again.
      // A pending-FX retry row is NOT retired here: its snapshot may be old, and the retry loop reads the live order first.
      console.info(`[wc-import] WooCommerce order ${wcOrder.id} is unpaid and has no lines; not imported yet`)
      return { success: true, leftOut: 'unpaid_without_lines' }
    }
    // Refund state is orthogonal to the lifecycle status: never store
    // REFUNDED/PARTIALLY_REFUNDED as `status`. A refunded-at-import order keeps a base
    // lifecycle status plus a refundStatus; the allocation/invoice gates below still
    // key off the mapped imsStatus, and the refund records sync separately.
    const importRefundDisposition = refundDispositionForStatus(imsStatus)
    // o3d-hqvrp.92: AN ORDER FIRST SEEN AFTER ITS SALE WAS SETTLED OUTSIDE IMS. See `firstSeenOutsideIms`.
    const outsideIms = firstSeenOutsideIms(statusReading, wcOrder, await readOpeningStockCutoffIfNeeded(statusReading, wcOrder))
    // A post-dispatch status is NOT written at create: COMPLETED is reachable only from SHIPPED and SHIPPED only through a shipment, so
    // writing it directly left stock reserved (or, once unreserved, unconsumed and with no COGS). The order is created PROCESSING and the
    // despatch is booked through the ordinary external-fulfilment path below, which consumes the stock, takes FIFO cost and promotes it.
    const lifecycleStatus = outsideIms.despatched || importRefundDisposition !== 'NONE' ? 'PROCESSING' : imsStatus

    // THE CURRENCY IS A FACT WOOCOMMERCE STATES, NOT ONE IMS SUPPLIES (r13). Placed HERE, above
    // `upsertCustomer`, for the same reason the two status refusals sit above it: a refusal that
    // has already written a customer row is a refusal that changed the database on its way out.
    const currency = readWcOrderCurrency(wcOrder)
    if (!currency) {
      // The selection is NOT re-read for this reason. It is the control for the status refusals and
      // has no bearing on a missing currency, so reporting whatever happens to be ticked would point
      // an operator at the wrong setting; `refusalDescription` names the currency instead.
      return refuseWcOrderCreate(wcOrder, 'currency_missing', [], options)
    }

    // Customer
    // A payload WooCommerce has ANONYMISED (positive marker, never inferred from placeholders) is an order whose subject asked for erasure:
    // it never touches the customer table (no customer is matched, linked or minted) and is created ALREADY ERASED
    // below, exactly as an order for an erased customer is. Its money, lines and tax are imported as for any order.
    // FIRST IMPORTS OF ONE STOREFRONT ORDER ARE SERIALISED. Two deliveries of an order IMS has never seen (one anonymised, one not) used to run
    // the customer step BEFORE the create transaction, so the contender that then LOST the create left a customer row and storefront link holding
    // its identity, and a marked loser was acknowledged while the winner stayed identifiable. Under this lock the second contender re-asks the
    // question after the first has committed and takes the UPDATE path (which mirrors a marked delivery). The customer step itself now runs
    // inside the order-create transaction, so a failed or lost create leaves no customer behind either.
    // A SESSION lock on its own bounded pool (first-import-lock.ts), released in the finally below; never a connection of the main pool.
    // The customer-then-orders lock order of the erasure is untouched.
    if (!releaseFirstImportLock && !wcFirstImportLockHeld(wcOrder.id)) releaseFirstImportLock = await acquireWcFirstImportLock(wcOrder.id)
    const racedHeld = await db.salesOrder.findFirst({ where: { shoppingLinks: { some: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) } } }, select: { id: true } })
    if (racedHeld) return await updateHeldOrder(racedHeld.id)
    // Under the lock: a marked payload, OR an open obligation (an anonymisation was seen for this order and acknowledged before it was imported;
    // this payload is an older read of it), means the order is created ALREADY ERASED and never touches the customer table.
    // A third way an order is created erased: its CUSTOMER was erased after this read was taken (a customer tombstone, same rule as the insert guards): the
    // storefront link is gone by then, so neither the marker nor an obligation need exist for an order no raw store ever saw.
    const erasedByObligation = payloadMarked || await hasOpenWcErasureObligation(wcOrder.id) || options.erasedOnCreate !== undefined
    const erasedByTombstone = !erasedByObligation && await payloadCustomerTombstoned(wcOrder)
    const payloadAnonymised = erasedByObligation || erasedByTombstone
    // EVERY ERASED-ON-CREATE PATH (a marked payload, an open obligation, a tombstone) maps the payload's ALLOWLIST PROJECTION, not the original: item and fee names,
    // the gateway transaction id and every other free-text field are replaced by the database's own projection (one implementation) before anything is mapped or
    // persisted. Money, tax, lines and totals are untouched by it. (The customer-erased-mid-import path decides inside the transaction and is patched there.)
    if (payloadAnonymised) wcOrder = await projectWcOrderForErasure(wcOrder)
    const customerName = payloadAnonymised
      ? ERASURE_PLACEHOLDER_NAME
      : [wcOrder.billing.first_name, wcOrder.billing.last_name].filter(Boolean).join(' ')
        || [wcOrder.shipping.first_name, wcOrder.shipping.last_name].filter(Boolean).join(' ')
        || 'WooCommerce Customer'

    // FX, against the currency read above.
    // WooCommerce's GMT fields carry no zone suffix: ALWAYS read through parseWcGmtInstant (as UTC), never `new Date(<string>)`, which reads a suffix-less string in the SERVER's zone.
    // The site-local `date_created` fallback has no zone in the payload and the site's zone is not known here, so it is read the same way (as UTC): deterministic, independent of the server TZ.
    const orderedAt = wcOrder.date_created_gmt
      ? parseWcGmtInstant(wcOrder.date_created_gmt)
      : (wcOrder.date_created ? parseWcGmtInstant(wcOrder.date_created) : undefined)
    // The order's own date bounds the rate. An order with no date at all is priced as of now (it used to be unbounded,
    // which meant the same thing: the latest row there is).
    const orderInstant = orderedAt ?? new Date()
    const fxRate = await getFxRateToBase(currency, orderInstant)
    const pricesIncludeVat = wcOrder.prices_include_tax

    // Line items (each one may carry its own externalTaxRateId)
    const mappedLines = [
      ...(await mapWcLineItems(wcOrder.line_items, fxRate, readShopOrderLanguage(wcOrder.lang))),
      ...mapWcFeeLines(wcOrder.fee_lines),
    ]
    await markWcGiftCardLines(wcOrder.id, mappedLines, { learnProducts: true })

    // --- Per-line tax resolution --------------------------------------
    // 1. Where WC sent a per-line tax rate id, trust it (WC computed it
    //    server-side including shipping-country logic).
    // 2. Otherwise, fall back to the IMS resolver on (productCategory,
    //    shippingCountry, SALES).
    const taxResolution = await resolveWcOrderTaxResolution(wcOrder, mappedLines)
    const { orderDefaultTaxRateId, taxRateName, taxRateValue, destCountry, taxFallbackLines, taxChoiceWarnings, lineTaxResolved } = taxResolution
    if (shouldBlockWcTaxRateFallback(taxFallbackLines)) {
      const description = `Blocked WooCommerce order ${wcOrder.number} import because ${taxFallbackLines.length} line(s) would use the order default tax rate.`
      // RECORDED, NOT JUST LOGGED. A bare `{ success: false }` left the order with no durable trace,
      // so a pass that carried on past it (the initial import, the modified_after sweep) moved its
      // cursor beyond an order nothing would ever read again. The block is now a by-id queue row
      // plus an entry under Sync > Exceptions; the order is NOT imported in a degraded way and the
      // guard is unchanged. If the row cannot be written the result is the unrecorded-refusal
      // failure and every caller holds its cursor.
      return refuseWcOrderCreate(wcOrder, 'tax_rate_unmapped', [], options, description, async () => {
        await logActivity({
          entityType: 'SYNC',
          entityId: null,
          action: 'tax_rate_fallback_blocked',
          tag: 'sync',
          level: 'ERROR',
          description,
          metadata: {
            connector: 'woocommerce',
            externalOrderId: String(wcOrder.id),
            externalOrderNumber: wcOrder.number,
            destCountry,
            lines: taxFallbackLines,
          },
        })
      })
    }

    // Coupons. Woo allocates cart-coupon money INTO the lines (each line's `total` is already its
    // `subtotal` minus that line's share), and mapWcLineItems turns that difference into a per-line
    // discountAmount. IMS's ORDER-LEVEL discountAmount slot means the opposite — a discount that is
    // NOT in the lines — so it must carry only the residual, normally zero. Storing the coupon in
    // both places made every consumer deduct it twice (o3d-y14): the Xero builder sends
    // the per-line figure as a DiscountRate AND append the order-level figure as a negative line.
    //
    // STORE CREDIT IS A PAYMENT, NOT A DISCOUNT. Smart Coupons store credit reaches `coupon_lines[]`
    // like any coupon but Woo takes it off `order.total` WITHOUT reducing a line, so summing every
    // coupon (as this used to) made the whole credit the "unallocated residual" and stored it as an
    // order-level discount: the warehouse was then pushed a reduced goods value and the invoice understated
    // revenue and VAT. Each coupon is classified from the type Woo recorded on the order item (never by
    // loading the coupon, which Smart Coupons consumes); credit is kept apart in `storeCreditForeign`,
    // and a coupon of unknown type that left money off the lines REFUSES the order instead of being
    // guessed at. See ./coupon-classification.ts.
    const lineDiscountTotalForeign = mappedLines.reduce(
      (sum, line) => addMoney(sum, toDecimal(line.discountAmount)),
      toDecimal(0),
    )
    const couponPlan = planWcOrderCoupons({
      couponLines: wcOrder.coupon_lines,
      orderMeta: wcOrder.meta_data,
      feeLines: wcOrder.fee_lines,
      lineDiscountTotalForeign,
      // o3d-5tf: the allocation tolerance is half a MINOR UNIT of this order's currency, not a
      // hard-coded half-penny — a WooCommerce store can run a 0- or 3-decimal currency.
      currency,
      baseCurrency: await (await import('@/lib/base-currency')).getBaseCurrencyCode(),
      resolveResidual: ({ couponTotalForeign, lineDiscountTotalForeign: lineTotal, currency: cur }) =>
        resolveWcOrderLevelDiscount({ couponTotalForeign, lineDiscountTotalForeign: lineTotal, currency: cur }),
    })
    const orderDiscount = { discountStr: couponPlan.discountStr, discountAmount: couponPlan.genuineCouponNet.toNumber() }
    const orderLevelDiscountForeign = couponPlan.orderLevelDiscount
    const unallocatedCouponForeign = couponPlan.unallocated
    const storeCreditForeign = couponPlan.storeCreditForeign
    if (couponPlan.refusal) {
      const couponRefusal = couponPlan.refusal
      const description = describeWcCouponRefusal(String(wcOrder.number), couponRefusal)
      return refuseWcOrderCreate(wcOrder, 'coupon_refused', [], options, description, async () => {
        await logActivity({
          entityType: 'SYNC',
          entityId: null,
          action: 'wc_coupon_import_refused',
          tag: 'sync',
          level: 'ERROR',
          description,
          metadata: {
            connector: 'woocommerce',
            externalOrderId: String(wcOrder.id),
            externalOrderNumber: wcOrder.number,
            refusal: couponRefusal.kind,
            coupons: couponRefusal.kind === 'CREDIT_NOT_RECONCILED' ? [] : couponRefusal.coupons,
            genuineCouponNetForeign: couponPlan.genuineCouponNet.toNumber(),
            lineDiscountTotalForeign: roundDecimalNumber(lineDiscountTotalForeign, 4),
            unallocatedForeign: unallocatedCouponForeign,
          },
        })
      })
    }
    if (unallocatedCouponForeign > 0) {
      // A coupon shape we do not model. The residual is kept (dropping it would overstate the
      // invoice by money the customer was never charged) but it is worth knowing about, because
      // it is the one case where the order-level leg is still live on a WC order.
      await logActivity({
        entityType: 'SYNC',
        entityId: null,
        action: 'wc_coupon_not_allocated_to_lines',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce order ${wcOrder.number}: ${unallocatedCouponForeign} of coupon ${orderDiscount.discountStr ?? ''} was not allocated to any line; kept as an order-level discount.`,
        metadata: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
          externalOrderNumber: wcOrder.number,
          couponTotalForeign: orderDiscount.discountAmount,
          lineDiscountTotalForeign: roundDecimalNumber(lineDiscountTotalForeign, 4),
          unallocatedForeign: unallocatedCouponForeign,
        },
      })
    }

    // Shipping
    const shipping = mapWcShipping(wcOrder)
    const shippingForeign = shipping.shippingForeign

    // Foreign-currency aggregates in exact Decimal (scjz.62): no parseFloat + native
    // `+` accumulation, so the AR-control / FX-revaluation amounts can't drift across
    // many tax/line rows. Stored as Decimal @db.Decimal(18,4); base conversions happen
    // at the single /fxRate boundary below.
    const { subtotalForeign, taxForeign, totalForeign } = computeWcOrderForeignTotals({
      lines: mappedLines.map((l) => ({
        qty: l.qty,
        unitPriceForeign: l.unitPriceForeign,
        discountAmount: l.discountAmount,
        taxForeign: l.taxForeign,
      })),
      shippingTaxForeign: wcOrder.shipping_lines.map((line) => line.total_tax),
      orderTotal: wcOrder.total,
    })

    // A store-credit order is only treated as "credit paid for part of a full-value invoice" once the
    // arithmetic PROVES the credit is not also inside the lines: lines + tax + shipping - genuine
    // order-level discount - credit must be the total Woo reports. If it is not (Smart Coupons' "apply
    // before tax" mode reduces the lines too, or the order carries an amount nobody modelled), counting
    // the credit as a payment would take it off twice, so the order is refused rather than guessed at.
    //
    // THE SAME ARITHMETIC RUNS FOR AN ORDER WITH NO CREDIT, SHORTFALL ONLY: a total below lines + tax + shipping - the
    // order-level discount, with no credit recorded, is money taken off the total by a means IMS has no signal for
    // (a payment plugin, a hand-edited total). Only evaluated when WooCommerce reported a total at all.
    const totalReported = String(wcOrder.total ?? '').trim() !== ''
    const hasCredit = storeCreditForeign.gt(0)
    // Set when the order is accepted only on the rounding allowance: its accounting document is made to total the order total (stored on the order, carried on the invoice).
    let ledgerTotalPinned = false
    if (hasCredit || totalReported) {
      // Against WooCommerce's OWN line, fee and shipping figures, not IMS's reconstruction (quantity x a unit price
      // rounded to six decimals), which carries a rounding error of its own on high-quantity lines.
      const reconciled = reconcileWcOrderTotal(wcOrder, couponPlan, totalForeign, currency)
      if (reconciled.ok) ledgerTotalPinned = reconciled.rounded
      if (!reconciled.ok) {
        const refusal = {
          kind: 'CREDIT_NOT_RECONCILED' as const,
          reason: !hasCredit
            ? `its lines, tax and shipping exceed the order total ${totalForeign.toFixed(currencyMinorUnits(currency))} by `
              + `${reconciled.difference.toFixed(currencyMinorUnits(currency))} and no coupon, store credit, wallet or gift-card record explains it, `
              + `so money may have been taken off the order total by a means IMS cannot see.`
            : `it carries ${storeCreditForeign.toFixed(currencyMinorUnits(currency))} of store credit but its lines, tax and shipping less `
            + `that credit differ from the order total ${totalForeign.toFixed(currencyMinorUnits(currency))} by `
            + `${reconciled.difference.toFixed(currencyMinorUnits(currency))}, so the credit is not the only thing between the goods and the total.`,
        }
        const description = describeWcCouponRefusal(String(wcOrder.number), refusal)
        const manualImport: WcManualImportNote = {
          kind: hasCredit ? 'credit_reconcile' : 'total_shortfall',
          difference: reconciled.difference.toString(),
          tolerance: reconciled.tolerance.toString(),
          currency,
          storeCredit: storeCreditForeign.toString(),
          // What the operator confirms the hand-made order against before linking it.
          ...(typeof wcOrder.total === 'string' && wcOrder.total.trim() !== '' ? { orderTotal: wcOrder.total.trim() } : {}),
          ...(wcOrder.billing?.email?.trim() ? { customerEmail: wcOrder.billing.email.trim() } : {}),
          ...((() => { const name = [wcOrder.billing?.first_name, wcOrder.billing?.last_name].map((v) => v?.trim()).filter(Boolean).join(' ') || wcOrder.billing?.company?.trim() || ''; return name ? { customerName: name } : {} })()),
        }
        return refuseWcOrderCreate(wcOrder, 'coupon_refused', [], options, description, async () => {
          await logActivity({
            entityType: 'SYNC',
            entityId: null,
            action: 'wc_coupon_import_refused',
            tag: 'sync',
            level: 'ERROR',
            description,
            metadata: {
              connector: 'woocommerce',
              externalOrderId: String(wcOrder.id),
              externalOrderNumber: wcOrder.number,
              refusal: refusal.kind,
              storeCreditForeign: storeCreditForeign.toNumber(),
              differenceForeign: reconciled.difference.toNumber(),
              toleranceForeign: reconciled.tolerance.toNumber(),
              manualImportRequired: true,
            },
          })
        }, manualImport)
      }
    }

    // o3d-cyn r2: shipping need not carry the goods' rate, and a document that will not produce
    // Woo's own tax must not be claimed as settled by a payment for the order total.
    // The ORDER's currency, not the base one: every figure compared below is in it (o3d-cyn r4).
    // `currency`, not `wcOrder.currency` (r13). These three read the ORDER's currency to set the
    // minor unit that every money comparison below is measured in, and they were reading the RAW
    // field while the rest of the import used the resolved one — so an untrimmed or lower-case code
    // measured its tolerances against the 2-digit default while the order posted under the real
    // one, and an absent field threw a bare TypeError out of `currencyMinorUnits` here rather than
    // refusing anywhere an operator could see it.
    const orderMoneyDigits = currencyMinorUnits(currency)
    const { shippingTax, documentTaxReconciliation, rateMoneyRefusal, documentTotalsToTheOrder, unreconciledReason } = reconcileWcDocumentWithOrder(wcOrder, mappedLines, taxResolution, shippingForeign, currency)

    // GBP conversions
    const subtotalBase = divideRoundedNumber(subtotalForeign, fxRate, 4)
    const shippingBase = divideRoundedNumber(shippingForeign, fxRate, 4)
    const taxBase = divideRoundedNumber(taxForeign, fxRate, 4)
    const totalBase = divideRoundedNumber(totalForeign, fxRate, 4)

    // Line data for Prisma.
    //
    // o3d-cyn: the line amount is NET on both WC price conventions — `unitPriceForeign` is
    // `line_items[].subtotal / quantity` and `discountAmount` is `subtotal - total`, both of which
    // WC REST reports ex-tax whatever `prices_include_tax` says (the tax is in `total_tax`, carried
    // separately as `taxForeign`). Dividing by (1 + rate) for an inclusive store netted an already-net
    // amount: a net-100 line at 20% was stored as 83.33 and the order's own lines no longer summed to
    // its subtotal.
    // WARRANTY REPLACEMENT lines (lib/domain/accounting/warranty-coupons.ts): with a configured warranty coupon on the order, a goods line discounted to nothing is stamped, so its dispatch cost goes to the warranty account.
    // Both settings empty (the default) stamps nothing.
    const warrantySettings = await readWarrantySettings(db)
    const orderHasWarrantyCoupon = orderHasWarrantyCoupon_((wcOrder.coupon_lines ?? []).map((c) => String(c.code ?? '')), warrantySettings.codes)
    const lineData = mappedLines.map((l, idx) => {
      const resolved = lineTaxResolved[idx]
      const netForeign = toDecimal(l.qty).mul(l.unitPriceForeign).sub(l.discountAmount)
      const unitPriceBase = divideRoundedNumber(l.unitPriceForeign, fxRate, 6)
      const totalLineForeign = roundDecimalNumber(netForeign, 4)
      const totalLineGbp = divideRoundedNumber(totalLineForeign, fxRate, 4)
      const taxLineForeign = l.taxForeign
      const taxLineGbp = divideRoundedNumber(taxLineForeign, fxRate, 4)

      return {
        productId: l.productId,
        externalLineItemId: l.externalLineItemId,
        externalFeeItemId: l.externalFeeItemId ?? null,
        wclcFeeKind: l.wclcFeeKind ?? null,
        wcCustomsUnitValue: l.wcCustomsUnitValue ?? null,
        // Filled from an operator's answer where the shop does not say (markWcGiftCardLines).
        giftCard: l.giftCard ?? null,
        sku: l.sku,
        description: l.description,
        customerDescription: l.customerDescription ?? null,
        qty: l.qty,
        unitPriceForeign: l.unitPriceForeign,
        unitPriceBase,
        discountStr: l.discountStr,
        discountAmount: l.discountAmount,
        // Recorded at import: what of the line discount is the coupon's (all of it, from WooCommerce), so a discount an operator adds by hand later is told apart from it.
        couponDiscountAmount: l.discountAmount,
        warrantyReplacement: deriveWarrantyStamp({ orderHasWarrantyCoupon, isFeeLine: l.isFeeLine, qty: l.qty, unitPriceForeign: l.unitPriceForeign, discountAmount: l.discountAmount }),
        taxRateId: resolved.taxRateId,
        taxForeign: taxLineForeign,
        taxBase: taxLineGbp,
        totalForeign: totalLineForeign,
        totalBase: totalLineGbp,
      }
    })

    // Read unified numbering settings via the shopping connector registry
    // (Settings → Company → Numbering → Shopping Connectors → WooCommerce)
    const { getShoppingConnectorPrefixes } = await import('@/lib/connectors/shopping-registry')
    // NB: only the ORDER prefix is read here. The accounting invoice prefix
    // (`woocommerce_inv_prefix`) no longer participates in the invoice number — o3d-k26m.1.
    const { orderPrefix: wcOrderPrefix } =
      await getShoppingConnectorPrefixes('woocommerce')
    const orderNumber = `${wcOrderPrefix}${wcOrder.number}`

    // o3d-k26m.1: the accounting invoice number is WooCommerce's, not ours. Resolved here —
    // before the order row is written — so the SAME value is persisted on the SalesOrder and
    // sent to the accounting connector, and so a later re-queue from the IMS side cannot post a
    // second, differently-numbered document for the same order. `wcInvPrefix` is deliberately
    // NOT applied to it; see lib/connectors/woocommerce/sync/invoice-number.ts.
    const invoiceNumberResolution = resolveWcAccountingInvoiceNumber(wcOrder)

    // Find the default WC warehouse — prefer isDefault + syncToStore,
    // fall back to any syncToStore warehouse.
    const wcWarehouses = await db.warehouse.findMany({
      // Switch return_condition_check_enabled: never a quarantine warehouse (an empty filter with the switch off).
      where: { active: true, syncToStore: true, ...sellableWarehouseWhere(await readReturnConditionCheckEnabled(db)) },
      select: { id: true, isDefault: true },
      orderBy: { isDefault: 'desc' },
    })
    const wcDefaultWarehouseId = wcWarehouses[0]?.id ?? null

    // Does this payload carry a receipt? Paid per WooCommerce, with a positive total the gateway charged.
    const importedReceipt = Boolean(wcOrder.date_paid_gmt) && toDecimal(totalForeign).gt(0)
    // o3d-q0x56.19: resolved BEFORE the transaction, so a refusal (foreign_payment_missing_rate) writes nothing and queues the order.
    // Same business day as the order: the order's booked rate; a later day: the central rate at that day's end; none: refused. Base: null.
    const importedReceiptSettlementRate = importedReceipt
      ? await resolveWcReceiptSettlementRate({
        currency,
        baseCurrency: await (await import('@/lib/base-currency')).getBaseCurrencyCode(),
        orderedAt: orderInstant,
        orderRate: fxRate,
        datePaidGmt: wcOrder.date_paid_gmt as string,
        lookup: getFxRateToBase,
      })
      : null
    // A ref cell, not a bare `let`: the write happens inside the transaction callback and control-flow
    // analysis would narrow a `let` to `null` at the read site below.
    const importedReceiptRef = { id: null as string | null }

    const headerRateWasActive = taxRateName ? (await db.taxRate.findFirst({ where: { name: taxRateName, active: true }, select: { id: true } })) !== null : false
    // Create the sales order
    let so
    let linkCustomerId: string | null = null
    const customerErasedDuringImport: string | null = options.erasedOnCreate?.customerId ?? null
    try {
      so = await db.$transaction(async (tx) => {
        // The rates this order rests on are locked FIRST, in one statement in id order (lib/tax/writable-tax-rate.ts): the lines' rates and the ACTIVE rate the header names (the tax import's
        // deactivateAbsent re-counts the orders naming a rate under FOR UPDATE). A header rate that was active when it was resolved and is gone now throws NamedTaxRateGoneError: nothing is saved and the
        // delivery fails like any other import error, to be retried (the next attempt resolves the header again). A name with no active rate at resolution (an operator-deactivated rate) is still imported.
        await lockOrderNamedTaxRate(tx, taxRateName, { lineRateIds: lineData.map((l) => l.taxRateId), allowMissing: !headerRateWasActive })
        // A mapped rate that a tax re-key retired follows its replacement (lenient: an inbound order is never lost over an operator-deactivated rate); under the row share lock the apply waits on.
        await resolveLinesTaxRates(tx, lineData, { lenient: true })
        // CUSTOMER ERASURE GUARD. The customer row is locked FOR UPDATE and re-read: an erased customer is never linked to a new order
        // (the erasure claims the row with an UPDATE, which takes the same lock). The erasure either committed first, and this sees it, or is
        // queued behind this lock and then finds the new order under the customer and erases it.
        // THE CUSTOMER STEP RUNS IN THIS TRANSACTION (Codex R3): the customer row, its storefront link and the order commit together or not at all, so a
        // failure after it (or a lost create race) can never leave a customer holding the subject's identity with no order, for a later anonymised
        // delivery to miss. A marked payload never touches the customer table. A matched customer is locked FOR UPDATE inside the upsert and held to
        // the end of the transaction (customer, then orders: the erasure's order).
        // THE STOREFRONT-CUSTOMER KEY LOCK (customer-key-lock.ts) is taken first, then the tombstone is read UNDER it: a customer erasure for this payload's customer
        // either committed already (this sees its tombstone) or is waiting for this transaction (it will find the order committed here and erase it). Never a
        // fresh customer minted behind a completed erasure.
        if (!payloadAnonymised) {
          await lockStorefrontCustomerKeys(tx, [wcOrder.customer_id])
          if (await payloadCustomerTombstoned(wcOrder, tx)) throw new WcImportErasedRetry(null)
        }
        const customerId = payloadAnonymised ? null : await upsertCustomer(wcOrder, tx)
        linkCustomerId = customerId
        if (customerId) {
          const locked = await tx.$queryRaw<Array<{ gdprAnonymisedAt: Date | null }>>`SELECT "gdprAnonymisedAt" FROM "customers" WHERE "id" = ${customerId} FOR UPDATE`
          // The matched customer was erased (by email or link, with no tombstone to say so): roll back and re-enter through the erased-on-create path, which
          // projects the WHOLE payload before mapping. Nothing is patched here: the lines, methods, number and receipt were mapped from the original.
          if (locked[0]?.gdprAnonymisedAt) throw new WcImportErasedRetry(customerId)
        }
        const erasedOnCreate = customerErasedDuringImport !== null || payloadAnonymised
        const erasedAt = new Date()
        const created = await tx.salesOrder.create({
        data: {
          externalOrderNumber: wcOrder.number,
          orderNumber,
          language: readShopOrderLanguage(wcOrder.lang),
          // o3d-k26m.1: persist WooCommerce's own invoice number so IMS shows, prints and posts
          // the same document number the customer's PDF already carries. Left null when the PDF
          // plugin has not numbered the invoice yet — a null here is the honest record that no
          // number exists, and `generateInvoiceNumber` must not be used to fill it for a
          // WooCommerce order.
          ...(invoiceNumberResolution.ok ? { invoiceNumber: invoiceNumberResolution.invoiceNumber } : {}),
          paymentMethod: wcOrder.payment_method || null,
          paymentMethodTitle: wcOrder.payment_method_title || null,
          externalCreatedAt: parseWcGmtInstant(wcOrder.date_created_gmt || wcOrder.date_created),
          externalUpdatedAt: parseWcGmtInstant(wcOrder.date_modified_gmt || wcOrder.date_modified),
          ...(options.useWcDateAsCreatedAt ? { createdAt: parseWcGmtInstant(wcOrder.date_created_gmt || wcOrder.date_created) } : {}),
          status: lifecycleStatus,
          // Imported held: the release-time confirmation e-mail is claimable once (consumed by the first move to a despatch-pending status).
          ...(lifecycleStatus === 'PENDING_PAYMENT' || lifecycleStatus === 'ON_HOLD' ? { confirmationOnReleasePendingAt: new Date() } : {}),
          // Imported on hold, unpaid, by bank transfer or cheque: the hold is for the payment (read by the return case hold).
          ...(lifecycleStatus === 'ON_HOLD' && !wcOrder.date_paid_gmt && ['bacs', 'cheque'].includes(wcOrder.payment_method) ? { holdAwaitsPaymentSince: new Date() } : {}),
          // The invoice this import will queue is OWED from the moment the order commits, and stays owed until the enqueue or the park records it (same predicate as the enqueue below).
          ...(imsStatus === 'PROCESSING' && !options.skipAccounting ? { salesInvoiceOwedAt: new Date() } : {}),
          refundStatus: importRefundDisposition,
          ...(outsideIms.any ? { outsideImsFulfilmentAt: new Date() } : {}),
          shipFromWarehouseId: wcDefaultWarehouseId,
          currency,
          fxRateToBase: fxRate,
          customerId: linkCustomerId,
          // CRM: the storefront customer id (positive only; an erased-on-create order keeps none, the id names the person's account).
          ...(!erasedOnCreate && wcOrder.customer_id > 0 ? { externalCustomerId: wcOrder.customer_id } : {}),
          ...(erasedOnCreate
            ? { customerName: ERASURE_PLACEHOLDER_NAME, erasedAt }
            : {
                customerName,
                customerEmail: wcOrder.billing.email || null,
                customerVatNumber: readWcCustomerVat(wcOrder),
                billingAddress: mapWcAddress(wcOrder.billing),
                shippingAddress: mapWcAddress(wcOrder.shipping),
              }),
          ...wclcComponentColumns(wcOrder),
          subtotalForeign,
          shippingService: shipping.shippingService,
          courierKey: shipping.courierKey,
          shippingMethodId: shipping.shippingMethodId,
          shippingForeign,
          taxRateName,
          taxRatePercent: taxRateValue > 0 ? taxRateValue : null,
          taxForeign,
          pricesIncludeVat: !!pricesIncludeVat,
          totalForeign,
          subtotalBase,
          shippingBase,
          taxBase,
          totalBase,
          // Coupon CODES are kept for display; the money lives on the lines (o3d-y14).
          discountStr: orderDiscount.discountStr,
          discountAmount: orderLevelDiscountForeign,
          // Store credit is a PAYMENT: kept out of discountAmount above and recorded here, gross.
          storeCreditForeign,
          // Written ONLY here, in the creating write: the coupons of this order were classified and the credit and
          // the discount set from that. Never changed afterwards (a later delivery that disagrees sets REVIEW_REQUIRED).
          storeCreditAssessment: 'ASSESSED',
          ledgerTotalPinned,
          // o3d-9te: say WHICH meaning the amount above carries, in the same write that
          // computes it. Without this the only evidence of import provenance is a
          // timestamp, and this row's `createdAt` is BACKDATED to the Woo order date by
          // the initial import (useWcDateAsCreatedAt below) — so a historical order
          // imported today looks, to any cutoff, like a pre-fix order. The corrective
          // backfill refuses to reinterpret an amount whose model it cannot establish.
          discountModel: 'LINE_ALLOCATED',
          notes: erasedOnCreate ? null : (wcOrder.customer_note || null),
          paidAt: wcOrder.date_paid_gmt ? parseWcGmtInstant(wcOrder.date_paid_gmt) : null,
          // o3d-psrx r2 — the initial import's half of the same fact, in the same CREATE.
          //
          // This order's receipt IS destined for the ledger: the SALES_INVOICE is queued with
          // `_registerPayment` set, and the Xero processor raises the INVOICE_PAYMENT follow-up once
          // that invoice posts. But those are separate steps, and between the back-reference landing
          // (which is what makes the order a reversal candidate at all) and the follow-up row being
          // created, the order is held as paid with no receipt and no registration — the same window,
          // reached by a different route. Stamped here, it withholds for exactly that window and stops
          // mattering the moment the registration posts.
          unregisteredPaidAt: wcOrder.date_paid_gmt ? parseWcGmtInstant(wcOrder.date_paid_gmt) : null,
          shoppingLinks: {
            create: {
              connector: 'woocommerce',
              externalOrderId: String(wcOrder.id),
              externalOrderNumber: wcOrder.number,
              // The order key is the capability behind the storefront's invoice link: an order created erased does not get it.
              ...(erasedOnCreate ? {} : { metadata: { externalOrderKey: wcOrder.order_key } }),
            },
          },
          lines: { create: lineData },
        },
        })
        // A WooCommerce order that arrives already numbered by the invoicing incumbent (`_wcpdf_invoice_number`) is invoiced from its first row.
        await recomputeSalesOrderInvoicingState(tx as unknown as InvoicingStateClient, created.id)

        // THE RECEIPT, as a local Payment row (the owner's ruling: an imported paid order has one, like any
        // other paid order). Written in the SAME transaction as the order so there is no instant at which
        // IMS holds the order as paid with no receipt to be read, and so the ledger registration has an
        // IDENTITY (`Payment.id`, carried to the INVOICE_PAYMENT as `paymentId`) - which is what lets a
        // deposit and a balance be told apart from a repeat of one payment (payment-identity.ts). Only when
        if (wcOrder.date_paid_gmt) await recordPaidStateChange(tx, { orderId: created.id, previousPaidAt: null, paidAt: parseWcGmtInstant(wcOrder.date_paid_gmt), source: 'wc-order-import' })
        // WooCommerce says the order is paid AND states a positive total; the amount is the order's own
        // stored total, so the receipt covers the order exactly as the gateway reported it.
        if (importedReceipt) {
          const receipt = await tx.payment.create({
            data: {
              orderId: created.id,
              amount: totalForeign,
              currency,
              method: wcOrder.payment_method_title || wcOrder.payment_method || null,
              reference: erasedOnCreate ? null : (wcOrder.transaction_id || null),
              notes: WC_RECEIPT_NOTE_IMPORTED_PAID,
              paidAt: parseWcGmtInstant(wcOrder.date_paid_gmt as string),
              paidAtExplicitInstant: parseWcGmtInstant(wcOrder.date_paid_gmt as string), // an explicit instant, midnight included
              settlementRateToBase: importedReceiptSettlementRate === null ? null : Math.round(importedReceiptSettlementRate * 1e8) / 1e8,
            },
            select: { id: true },
          })
          importedReceiptRef.id = receipt.id
        }

        // o3d-z82a: the marker is written in the SAME transaction as the order, so it cannot be
        // lost. It carries the CREATION status as durable provenance — the retry path used to
        // infer that from the order's current status, which is unsound in both directions: an
        // order created PROCESSING and later moved to PICKING by a transition (which has its
        // own recorder) would get a false "created directly at PICKING", and a genuinely
        // direct-created order that reached SHIPPED first would be skipped and lose its record
        // permanently (Codex review).
        if (isFulfilmentStatus(lifecycleStatus)) {
          await tx.activityLog.create({ data: directCreateMarker(created.id, lifecycleStatus) })
        }
        if (erasedOnCreate) {
          // The obligation (if any) is retired in the transaction that creates the order erased.
          await retireWcErasureObligation(wcOrder.id, tx)
          // The customer's ORIGINAL erasure request (its proof row, read under the customer lock held above): this order's record links to it.
          const original = customerErasedDuringImport === null ? null : await tx.activityLog.findFirst({
            where: { entityType: 'CUSTOMER', entityId: customerErasedDuringImport, action: ERASURE_RECORD_ACTION },
            orderBy: { createdAt: 'asc' },
            select: { metadata: true },
          })
          const originalRequestId = (original?.metadata as { requestId?: unknown } | null)?.requestId
          const originalErasureRequestId = typeof originalRequestId === 'string' ? originalRequestId : null
          // The name-free proof, as an erasure of this order: the request is the customer's earlier one; the scope is this order.
          await logActivityInTransaction(tx, {
            entityType: 'SALES_ORDER',
            entityId: created.id,
            tag: 'sales',
            action: ERASURE_RECORD_ACTION,
            description: ERASURE_RECORD_DESCRIPTION,
            metadata: buildErasureRecordMetadata({
              requestId: originalErasureRequestId ?? randomUUID(), erasedAt, trigger: customerErasedDuringImport === null && !erasedByTombstone ? 'MIRRORED_FROM_STOREFRONT' : 'IMPORT_AFTER_ERASURE', customerId: customerErasedDuringImport, orderIds: [created.id],
              counts: { customers: 0, salesOrders: 1, shipments: 0, shoppingCustomerLinks: 0, shoppingOrderLinks: 1, wmsStatusSnapshots: 0, outboxRowsErased: 0, outboxRowsClaimedFenced: 0, accountingPayloadsScrubbed: 0, heldInvoicePayloadsScrubbed: 0, paymentNotesErased: 0, bounceRecordsDeleted: 0, rawWebhookEventsProjected: 0, rawSyncLogsProjected: 0, rawReturnRecordsCleared: 0, storefrontIdMissing: 0, linkedFreeTextScrubbed: 0, activityRowsScrubbed: 0, accountingEventCopiesScrubbed: 0, accountingErrorsScrubbed: 0, notifications: 0, orderAttachmentsDeleted: 0 },
            }),
            userId: null,
          })
        }
        return created
      }, { maxWait: 5_000, timeout: 20_000 })
    } catch (error) {
      // The constraint arbitrating a concurrent create (o3d-tj6v r4). Losing this race means IMS
      // DOES hold the order, so this payload becomes an UPDATE — and an update is never gated,
      // whatever the admission gate said, because the selection decides what IMS takes on and not
      // what it may keep hearing about. This arbitrates two ADMITTED creates only — the delivery
      // that was REFUSED never gets here, which is why its recovery is the by-id queue instead.
      if (!isUniqueConstraintError(error)) throw error
      const concurrent = await db.salesOrder.findFirst({
        where: {
          shoppingLinks: {
            some: {
              connector: 'woocommerce',
              externalOrderId: String(wcOrder.id),
            },
          },
        },
      })
      if (concurrent) {
        const updated = await updateExistingWcOrderFromPayload(concurrent.id, wcOrder, undefined, options.pendingFxRetryLogId, options.pendingFxSnapshotVersion)
        if (updated.blocked) {
          // a delivery is acknowledged (its obligation row is durable); only the retry row's own replay reports the block back to the retry loop
          if (!options.pendingFxRetryLogId) return { success: true, orderId: concurrent.id }
          return { success: false, error: updated.gaveUp ? 'The paid order still disagrees with IMS; the automatic retry has stopped' : 'The paid order disagrees with IMS; kept in the retry queue until it agrees' }
        }
        if (options.pendingFxRetryLogId) await markPendingFxRetryLogSynced(options.pendingFxRetryLogId, concurrent.id)
        return { success: true, orderId: concurrent.id }
      }
      throw error
    }

    // The order now exists: only here is the unmatched-line warning logged (a refused import must not consume its dedupe key).
    await logWcUnmatchedLines(mappedLines, { orderId: wcOrder.id, orderNumber: wcOrder.number, salesOrderId: so.id })

    // Customer e-mail for a storefront order that IMS sends (o3d-zvec.24, switch `storefront_customer_email_enabled`, default OFF: with it off this does
    // nothing but read the switch). The confirmation is queued once per order, only for an order placed recently (an import back-fill is not announced),
    // never throws, and does not run for an order created erased.
    if (!customerErasedDuringImport) {
      const { queueStorefrontConfirmationIfEligible } = await import('@/lib/storefront-customer-email')
      await queueStorefrontConfirmationIfEligible(so.id)
    }

    if (customerErasedDuringImport) {
      // Recorded without any identity: the order id, the customer's surrogate id, and what was done.
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: so.id,
        action: 'order_created_unlinked_customer_erased',
        tag: 'sync',
        level: 'WARNING',
        description: 'The customer this WooCommerce order matched was erased while the order was being imported, so the order was created already erased and without a customer link.',
        metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), erasedCustomerId: customerErasedDuringImport },
      })
    }

    if (taxFallbackLines.length > 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: so.id,
        action: 'tax_rate_fallback',
        tag: 'sales',
        level: 'WARNING',
        description: `WooCommerce order ${wcOrder.number} used order default tax rate on ${taxFallbackLines.length} zero-rated line(s).`,
        metadata: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
          externalOrderNumber: wcOrder.number,
          destCountry,
          lines: taxFallbackLines,
        },
      })
    }

    if (taxChoiceWarnings.length > 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: so.id,
        action: 'tax_rate_choice_warning',
        tag: 'sales',
        level: 'WARNING',
        description: `WooCommerce order ${wcOrder.number}: ${taxChoiceWarnings.join(' ')}`,
        metadata: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
          externalOrderNumber: wcOrder.number,
          destCountry,
          warnings: taxChoiceWarnings,
        },
      })
    }

    // Auto-allocate stock (skip for terminal statuses, and for an order written as a DRAFT: a status the operator mapped to Draft holds no stock — allocation
    // declines a draft, it is allocated and invoiced when the order is finalised — and the import is acknowledged as completed without it)
    const TERMINAL_STATUSES = ['CANCELLED']
    // A refunded order the goods never left holds no demand: nothing is allocated, and the refund sweep records its refunds (the order is
    // PROCESSING, so createRefund accepts them) and stamps the refund disposition, which is what makes it zero-demand for good.
    // A HISTORICAL order (completed before the opening stock was taken, or no cut-off to say) is recorded with no allocation, movement, cost or reservation.
    if (!TERMINAL_STATUSES.includes(imsStatus) && lifecycleStatus !== 'DRAFT' && !outsideIms.historical && !(outsideIms.refunded && !outsideIms.despatched)) {
      const { autoAllocateOrder } = await import('@/app/actions/allocation')
      const allocation = await autoAllocateOrder(so.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
      if (!allocation.success && !allocation.waitingForRefund && allocation.error !== 'No stock available for allocation') {
        throw new Error(`WooCommerce order imported but auto-allocation failed: ${allocation.error ?? 'Unknown error'}`)
      }
    }

    // o3d-z82a: the status written above is operator-configured via ShoppingStatusMapping, and
    // the mapping UI offers PICKING and PACKING. An order CREATED in fulfilment never
    // transitions, so o3d-c9mi's authoritative shortfall record — which hangs off the status
    // transition — never sees it. Yet it is in exactly the state that record exists for:
    // outside the reallocation sweep's set (PROCESSING + ALLOCATED), with nothing to revisit
    // it, and the allocation above can legitimately leave it short ('No stock available' is
    // tolerated by the allocation block above, and partial coverage returns success when every
    // uncovered line is backorderEligible -- which requires a shortage AND oversellAllowed, not
    // either one).
    //
    // No allocation attempt here — the importer already made one. What was missing is the
    // record. Resolves the marker written with the order above, under the order lock and in one
    // transaction, so the record and the clearing of the marker can never disagree.
    //
    // The guarantee is deliberately WEAKER than the transition path's, and the difference is
    // worth naming. There, the record is atomic with the crossing: if it cannot be written, the
    // crossing does not happen. Here the order is already committed by the time this runs, so
    // failing the import undoes nothing — this is non-fatal, and what carries the obligation
    // forward is the MARKER, which was written atomically with the order and survives as a
    // visible WARNING until the sweep resolves it.
    //
    // Guarded by the SAME condition that wrote the marker, so an import that wrote none does no
    // work at all rather than querying to discover that. It runs AFTER the allocation above:
    // resolving before it would read an order that has no allocation rows yet.
    if (isFulfilmentStatus(lifecycleStatus)) {
      await resolveDirectCreateShortfall(so.id)
    }

    if (outsideIms.despatched || outsideIms.historical || outsideIms.refunded) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: so.id, tag: 'sync', level: outsideIms.noInstant ? 'WARNING' : 'INFO', resolveUser: false,
        action: outsideIms.historical ? 'wc_import_first_seen_historical' : outsideIms.despatched ? 'wc_import_first_seen_despatched_pending' : 'wc_import_first_seen_refunded',
        description: outsideIms.historical
          ? `WooCommerce order ${wcOrder.number} was first seen already ${wcOrder.status}, completed before the opening stock was taken (or with no opening-stock instant on record: this install's opening stock was not loaded through the first-load apply, so no completed order is ever consumed here): recorded as ${lifecycleStatus} with no allocation, stock movement or cost, and never pushed to a warehouse.`
          : outsideIms.despatched
            ? `WooCommerce order ${wcOrder.number} was first seen already ${wcOrder.status}: created PROCESSING and fenced from the warehouse; its despatch is booked as made outside IMS.`
            : `WooCommerce order ${wcOrder.number} was first seen already refunded: imported as ${lifecycleStatus} with no allocation and never pushed to a warehouse; its refunds are recorded by the refund sweep.`,
        metadata: { externalOrderId: wcOrder.id, wcStatus: wcOrder.status },
      })
    }

    // Queue accounting sales invoice — only for PROCESSING orders, when accounting is not
    // explicitly skipped (e.g. initial import), and when WooCommerce has actually numbered the
    // invoice.
    const finishWithoutAccounting = async (reason: string) => {
      if (options.pendingFxRetryLogId) {
        await db.shoppingSyncLog.update({
          where: { id: options.pendingFxRetryLogId },
          data: { entityId: so.id, status: 'SYNCED', errorMessage: reason, syncedAt: new Date() },
        })
      } else {
        await db.shoppingSyncLog.create({
          data: {
            direction: 'FROM_CONNECTOR',
            entityType: 'ORDER',
            entityId: so.id,
            externalId: String(wcOrder.id),
            status: 'SYNCED',
            errorMessage: reason,
          },
        })
      }
      // The stamped regime is mirrored on EVERY successful create-path return (held invoice, non-processing, initial import), not only the
      // fully accounted one.
      await mirrorIossFromRegime(so.id)
      return { success: true as const, orderId: so.id }
    }

    if (imsStatus !== 'PROCESSING' || options.skipAccounting) {
      return await finishWithoutAccounting(
        `Imported as ${imsStatus}${options.skipAccounting ? ' (initial import)' : ''} — skipped accounting sync`,
      )
    }

    // o3d-k26m.1: NO INVOICE NUMBER MEANS NO POST. The alternative — post now under a number of
    // our own and correct it later — is not available: the sales-invoice create is an upsert on
    // InvoiceNumber, so the correction would post a SECOND document rather than replace the
    // first. Holding the order back is recoverable (the number arrives, an operator re-queues);
    // a wrongly-numbered document in a live ledger is not.
    //
    // o3d-k26m.6: BUT THE PAYLOAD IS PARKED, NOT DISCARDED. "Holding back is recoverable" is only
    // true if something recovers, and the first cut of this refusal recovered nothing: the
    // redelivery captured the number onto the order and no invoice was ever queued for it, so the
    // remedy the warning advertised ran to completion and produced nothing. The payload the import
    // would have sent is stored against the order and enqueued verbatim — plus the number — the
    // moment WooCommerce assigns one. See ./held-sales-invoice.ts for why it is parked rather than
    // rebuilt later.
    const heldReason = invoiceNumberResolution.ok
      ? null
      : `Accounting sales invoice HELD — ${invoiceNumberResolution.reason}`

    // Set once the sales invoice payload is built and about to be enqueued: parks that SAME payload as a held sales invoice, which the reconcile's release sweep enqueues (see the catch).
    let parkForRetry: (() => Promise<void>) | null = null
    try {
      const { queueAccountingSyncTxWithOutcome, getAccountingSettings } = await import('@/lib/accounting')
      const settings = await getAccountingSettings()
      // o3d-cyn: EVERY component of this document is tax-EXCLUSIVE, on both WC price conventions,
      // and it is sent that way — see `resolveWcAccountingAmountConvention`.
      const { lineAmountsIncludeTax, shippingAmount, discountAmount: orderLevelDiscountAmount } =
        resolveWcAccountingAmountConvention({ pricesIncludeVat, shippingForeign, orderLevelDiscountForeign })
      // o3d-cyn r2/r3: say it out loud when the document will not total to the order, and STAMP the
      // document so it cannot post.
      //
      // ROUND 2 withheld the PAYMENT and let the invoice post anyway, on the reasoning that omitting
      // shipping would understate it. That trades a recoverable fault for an unrecoverable one: a
      // payment can be registered later, while an AUTHORISED receivable at the wrong total is already
      // on the VAT return and takes a credit note to undo. Round 3 withholds the DOCUMENT instead —
      // see `refuseUnreconciledDocument`, which refuses it at the poster before anything is sent.
      //
      // NO LONGER GATED ON THE ORDER BEING PAID. An unpaid order's document is just as wrong, it
      // posts just as immediately, and it is paid later — at which point the fault is already in the
      // ledger and nothing was ever logged about it.
      const hasStoreCredit = storeCreditForeign.gt(0)
      // STORE-CREDIT SETTLEMENT (switch on): the origin of each credit coupon is read NOW, while the coupon still exists, and recorded on the payload as the plan the poster settles it by.
      // Off: nothing below runs and the order is withheld exactly as before.
      const settlementEnabled = hasStoreCredit && await isStoreCreditSettlementEnabled(db)
      // A credit order whose invoice number is not yet assigned would be PARKED, and a parked credit invoice cannot be released (its re-check refuses an order that carries credit), so it is not
      // settled: it is withheld exactly as with the switch off, and an Exceptions row says what to do.
      // A reverse-charge line with the swap EMPTY (decided here, before the settlement plan, because the same fact decides the hold below): such an order is not settled when it carries store credit IF the swap would actually hold it. A parked credit invoice is never released (its re-check refuses an order that carries credit),
      // so a swap hold on it could never be released after the setting is set; it is withheld exactly as with settlement off instead (the poster refuses the credit invoice, so nothing posts on the taxable code) and the log names the setting.
      // An order the swap does not change (the Sales Invoices switch is off, or the EU treatment posts its goods on the scheme or B2B zero-rated type) is settled and posted exactly as without the swap check.
      const reverseChargeSwapLines = await resolveWcReverseChargeLines({ mappedLines, resolution: taxResolution, lineRateIds: lineData.map((l) => l.taxRateId) })
      const reverseChargeSwapUnset = wcReverseChargeSwapMissing(reverseChargeSwapLines, settings.reverseChargeSalesTaxType)
      const swapWithholdsCredit = settlementEnabled && reverseChargeSwapUnset
        && settings.connector !== null
        && (await (await import('@/lib/accounting')).isAccountingSyncTypeEnabledFor(settings.connector, 'SALES_INVOICE'))
        && !(await euTreatmentRetypesGoodsLines(db, {
          orderId: so.id, wcOrder, connector: settings.connector, now: new Date(),
          accounts: { ioss: settings.euVatIossAccount, ddp: settings.euVatDdpAccount, fee: settings.euFeeAccount, rounding: settings.roundingDifferenceAccount },
        }))
      const settlementSwitchOn = settlementEnabled && !swapWithholdsCredit
      const storeCreditSettlementPlan = settlementSwitchOn && heldReason === null
        ? await buildWcStoreCreditSettlementPlan(wcOrder, wcCouponPostReader((path) => wcFetch(path)))
        : null
      // Once per order and gate: a re-import or a redelivery must not reopen a row the operator closed.
      if (settlementSwitchOn && heldReason !== null && !(await db.refusedAction.findFirst({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: so.id, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_HELD_INVOICE_NOT_RELEASABLE' }, select: { id: true } }))) {
        await recordRefusedAction(db, {
          entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: so.id, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_HELD_INVOICE_NOT_RELEASABLE', permanence: 'PERMANENT', severity: 'MEDIUM',
          detail: withLedgerCheck(`WooCommerce order ${String(wcOrder.number)} carries store credit and its invoice is parked for a missing invoice number. IMS does not release a parked invoice for an order that carries store credit, even with settlement on. `
            + 'Post this invoice by hand in Xero once the number exists, with the credit settled, and mark the sync row handled on Sync > Sync exceptions.'),
        }).catch((error) => console.error('store-credit held-invoice exceptions row could not be written', error instanceof Error ? error.message : String(error)))
      }
      if (swapWithholdsCredit && heldReason === null) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: so.id, action: 'wc_invoice_reverse_charge_swap_not_set', tag: 'accounting', level: 'ERROR',
          description: `${wcReverseChargeSwapUnsetMessage(wcOrder.number)} The order also carries store credit, so its invoice is not settled and is withheld with the store credit (IMS refuses it at posting), whatever the setting.`,
          metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number, documentPosted: false, reverseChargeLineCount: reverseChargeSwapLines.length },
        })
      }
      if (hasStoreCredit && storeCreditSettlementPlan === null) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: so.id,
          action: STORE_CREDIT_INVOICE_WITHHELD_ACTION,
          tag: 'accounting',
          level: 'WARNING',
          description: storeCreditInvoiceQueuedNotice(
            String(wcOrder.number),
            `${currency} ${storeCreditForeign.toFixed(orderMoneyDigits)}`,
          ),
          metadata: {
            connector: 'woocommerce',
            externalOrderId: String(wcOrder.id),
            externalOrderNumber: wcOrder.number,
            storeCreditForeign: storeCreditForeign.toNumber(),
            storeCreditCodes: couponPlan.storeCreditCodes,
          },
        })
      }
      if (unreconciledReason) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: so.id,
          action: 'wc_invoice_tax_does_not_reconcile',
          tag: 'accounting',
          level: 'ERROR',
          description:
            `${unreconciledReason} The invoice was NOT posted to the ledger and no payment was registered — `
            + `posting it would put a receivable at a total nobody reconciles against. Map the tax rate named above `
            + `(shipping's included) to an active IMS rate in IMS and re-import the order.`,
          metadata: {
            connector: 'woocommerce',
            externalOrderId: String(wcOrder.id),
            externalOrderNumber: wcOrder.number,
            orderTotal: wcOrder.total,
            orderPaid: !!wcOrder.date_paid_gmt,
            documentPosted: false,
            rateMoneyRefusal,
            shippingTaxResolved: shippingTax.resolved,
            shippingTaxType: shippingTax.taxType,
            shippingTaxRate: shippingTax.rateValue,
            shippingContributingRateCount: shippingTax.contributingRateCount,
            disagreements: documentTaxReconciliation.disagreements,
          },
        })
      }
      // WooCommerce discounts are imported exactly as stored on the order so the accounting
      // connector sees the original order-currency amounts without a base-currency round-trip.
      // Coupons ride on the per-line discountAmount below (that is where Woo puts them); the
      // order-level leg carries only what Woo left unallocated — see o3d-y14.
      // Built ONCE, with no invoice number in it, so the held path and the posting path can never
      // differ in anything but the number (o3d-k26m.6).
      // THE TAX CODES COME FROM THE ROWS THE LINES ARE PERSISTED WITH (lineData[].taxRateId, redirected above to a re-keyed replacement), read now - not from the resolution made before the write -
      // and each is bound to its rate for the enqueue guard (lib/tax/retired-tax-code-guard.ts).
      const ratesNow = await currentTaxRates(db, [...lineData.map((l) => l.taxRateId), shippingTax.taxRateId, orderDefaultTaxRateId])
      // Every line's and the shipping's posted tax type come from the ONE function the check before a held invoice's release also calls (resolveWcInvoiceTaxTypes), so what is compared there is what is sent here.
      const invoiceTaxTypes = await resolveWcInvoiceTaxTypes({
        wcOrder, mappedLines, resolution: taxResolution, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, shippingForeign, currency, lineRateIds: lineData.map((l) => l.taxRateId),
      })
      const invoiceCore = buildWcInvoiceCore({
            wcOrder, mappedLines, lineRateIds: lineData.map((l) => l.taxRateId), ratesNow, invoiceTaxTypes, shippingRateId: shippingTax.taxRateId, orderDefaultTaxRateId, settings,
            amounts: { lineAmountsIncludeTax, shippingAmount, orderLevelDiscountAmount }, documentTotalsToTheOrder, hasStoreCredit, unreconciledReason,
            ...(storeCreditSettlementPlan !== null ? { storeCreditSettled: true } : {}),
            // Shipping accepted on converted rounding: the accounting system computes net x rate, so the document is made to total the order (one rounding line).
            ...(ledgerTotalPinned || shippingTax.convertedRounding ? { pinnedLedgerTotal: wcPinnedLedgerTotal(totalForeign, storeCreditForeign) } : {}),
            couponDiscountToAccount: await readCouponDiscountShapeEffective(db),
            warrantyCouponCodes: warrantySettings.codes,
      })
      // The key order the importer has always built (the core's payment legs and stamp sit AFTER the posting mode, method and date, around the receipt's own keys).
      const { _registerPayment, _paymentAmount, [UNRECONCILED_TAX_PAYLOAD_KEY]: unreconciledStamp, ...invoiceCoreBody } = invoiceCore
      const accountingPayload: Record<string, unknown> = {
          contactName: customerName,
          contactEmail: payloadAnonymised ? undefined : (wcOrder.billing.email || undefined),
          date: salesInvoiceDocumentDay(parseWcGmtInstant(wcOrder.date_created_gmt || wcOrder.date_created)),
          currency,
          // Stamp IMS's FX rate so Xero doesn't apply its own daily rate on
          // imported WC orders — keeping WC, IMS, and Xero numerically aligned.
          currencyRateToBase: usableStoredFxRate(fxRate)?.toNumber(),
          reference: orderNumber,
          ...invoiceCoreBody,
          _postingMode: 'submitted',
          _paymentMethod: wcOrder.payment_method || undefined,
          _paymentDate: wcOrder.date_paid_gmt || undefined,
          _registerPayment,
          // o3d-q0x56.19: the rate of THIS payment (the payment date's, or the order's on the same day). Never inferred from currencyRateToBase.
          ...(importedReceiptSettlementRate !== null ? { _paymentSettlementRateToBase: Math.round(importedReceiptSettlementRate * 1e8) / 1e8 } : {}),
          // The local receipt this payment is (see the Payment row written with the order). Present only
          // where there is one; the poster carries it onto the INVOICE_PAYMENT as its identity.
          ...(importedReceiptRef.id ? { _paymentId: importedReceiptRef.id } : {}),
          _paymentAmount,
          ...(unreconciledStamp === undefined ? {} : { [UNRECONCILED_TAX_PAYLOAD_KEY]: unreconciledStamp }),
          // How the credit is settled, by the origin of each credit coupon (read above). Only ever present while the switch was on; the poster reads it, never the setting alone.
          ...(storeCreditSettlementPlan !== null ? { [STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY]: storeCreditSettlementPlan } : {}),
      }

      // THE EU IOSS / VOEC / DDP TREATMENT (lib/domain/accounting/eu-vat-treatment.ts), applied to the finished payload BEFORE it is queued or parked for a missing invoice number, so a
      // released hold carries the same lines a queued one does. While the Sales Invoices switch is OFF this is skipped before it reads or writes anything and the payload is exactly what it was.
      // A refusal is never queued: the original payload is parked below as a held invoice (applied:false, reason treatment_refused) and the activity log records the refusal; a re-import after the cause is fixed retries the treatment and releases it.
      const euVatOutcome = await treatImportedSalesInvoice({
        orderId: so.id,
        wcOrder,
        payload: accountingPayload,
        mappedLines,
        connector: settings.connector,
        taxBindingDeps: { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, invoiceTypes: invoiceTaxTypes },
        accounts: { ioss: settings.euVatIossAccount, ddp: settings.euVatDdpAccount, fee: settings.euFeeAccount, rounding: settings.roundingDifferenceAccount },
        storeCreditForeign,
        ...(storeCreditSettlementPlan !== null ? { settledCreditForeign: storeCreditForeign } : {}),
        now: new Date(),
      })
      // A REVERSE-CHARGE LINE WITH NO SWAP TO POST ON. The swap setting is empty, so the line would keep its taxable code while the reconciliation models it at 0% and Xero would add the VAT. The invoice is held (never queued, no payment registered), exactly as a treatment refusal is, until
      // the setting is set and the order re-imported: the release re-derives every code from the settings then, so the held lines are re-typed to the swap and it is not read as an order change. An order the EU VAT treatment re-typed (a scheme or B2B zero-rated route) posts on the
      // treatment's type and is NOT held; one the treatment left alone (route none) or did not run on (the connector is not the one it serves) is.
      const reverseChargeSwapHold = reverseChargeSwapUnset
        && !wcEuTreatmentRetypedLines(euVatOutcome)
        && (euVatOutcome.kind === 'treated' || (euVatOutcome.kind === 'skipped' && euVatOutcome.why === 'switch_off'))
        && settings.connector !== null
        && (await (await import('@/lib/accounting')).isAccountingSyncTypeEnabledFor(settings.connector, 'SALES_INVOICE'))
      // A GIFT CARD LINE THAT CANNOT BE POSTED (no liability account, the Sales account set as one, or VAT on the card). Held like the swap: never queued, no payment, released by a re-import once corrected.
      const giftCardProblem = wcGiftCardProblem(mappedLines, settings)
      const giftCardHold = giftCardProblem !== null
        && settings.connector !== null
        && (await (await import('@/lib/accounting')).isAccountingSyncTypeEnabledFor(settings.connector, 'SALES_INVOICE'))
      // What is queued, or parked, from here on: `accountingPayload` as built, or the treated copy of it (or the refused one).
      let invoicePayload: Record<string, unknown> = accountingPayload
      if (euVatOutcome.kind === 'treated') {
        invoicePayload = euVatOutcome.payload
      } else if (euVatOutcome.kind === 'refused') {
        const euVatReason =
          `The EU IOSS/VOEC/DDP treatment of WooCommerce order ${wcOrder.number} refused the invoice: ${euVatOutcome.reason}. `
          + 'Nothing was sent and no payment was registered; fix what is named above and re-import the order.'
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: so.id,
          action: 'wc_invoice_eu_vat_treatment_refused',
          tag: 'accounting',
          level: 'ERROR',
          description: euVatReason,
          metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number, orderTotal: wcOrder.total, documentPosted: false },
        })
        invoicePayload = {
          ...accountingPayload,
          _registerPayment: false,
          _paymentAmount: resolveWcInvoicePaymentAmount(wcOrder, { totalsToTheOrder: false }),
          [UNRECONCILED_TAX_PAYLOAD_KEY]: buildUnreconciledTaxMarker([unreconciledReason, euVatReason].filter((r): r is string => r !== null).join(' ')),
        }
      }

      // The payload as it is PARKED when the invoice is held (below), built once: a failed enqueue parks the same bytes, so the release sweep posts what this import would have.
      const parkedPayload: Record<string, unknown> = withRegimePolicy(giftCardHold
      ? { ...accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: false, reason: WC_GIFT_CARD_HOLD_REASON, refusal: giftCardProblem, ...(reverseChargeSwapUnset ? { reverseChargeSwapUnset: true } : {}) } }
      : reverseChargeSwapHold
      ? { ...accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: false, reason: WC_RC_SWAP_HOLD_REASON, refusal: wcReverseChargeSwapUnsetMessage(wcOrder.number), reverseChargeSwapUnset: true } }
      : euVatOutcome.kind === 'refused'
      ? { ...accountingPayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: false, reason: 'treatment_refused', refusal: euVatOutcome.reason, ...(reverseChargeSwapUnset ? { reverseChargeSwapUnset: true } : {}), ...(euVatOutcome.giftCardLineIds && euVatOutcome.giftCardLineIds.length > 0 ? { giftCardLineIds: euVatOutcome.giftCardLineIds, giftCardUnsettled: true } : {}) } }
      : euVatOutcome.kind === 'skipped'
      ? (euVatOutcome.why === 'store_credit' ? { ...invoicePayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: false, reason: 'store_credit' } } : invoicePayload)
      : invoicePayload[EU_VAT_TREATMENT_PAYLOAD_KEY] !== undefined
        ? invoicePayload
        : { ...invoicePayload, [EU_VAT_TREATMENT_PAYLOAD_KEY]: { applied: true, route: 'none', regime: null, vatAccount: null, feesRecoded: 0, roundingAdjustment: null, orderTotal: String(wcOrder.total ?? ''), taxBinding: euVatOutcome.kind === 'treated' ? recordWcTaxBinding(euVatOutcome.taxBinding) : null } }, euVatOutcome.kind === 'treated' ? euVatOutcome.regimePolicy : undefined)
      // A TREATMENT REFUSAL IS NEVER QUEUED, NUMBERED OR NOT: the poster always refuses the stamped payload, and a re-import of an existing order only reconciles HELD invoices, so a queued refused invoice would never be rebuilt.
      // It is parked as a hold instead (applied:false, reason treatment_refused, the original payload), which the re-import repair path recovers once the cause is fixed: verify against the order, retry the treatment, release only on success.
      if (invoiceNumberResolution.ok && euVatOutcome.kind !== 'refused' && !reverseChargeSwapHold && !giftCardHold) {
        parkForRetry = () => holdWcSalesInvoiceForMissingNumber({
          salesOrderId: so.id,
          wcOrder,
          orderNumber,
          metaKey: invoiceNumberResolution.metaKey,
          accountingPayload: parkedPayload,
          chartConnector: settings.connector,
        })
        // ONE ORDER-LOCKED TRANSACTION (as the held release): the erasure marker is read under the order lock, the contact block is the
        // real one or the placeholder accordingly, and the row is inserted, all inside it. An erasure that commits between the order
        // create and this enqueue is therefore seen; one that runs after it finds the row and scrubs it. A failure rolls back and is
        // reported by the enclosing catch exactly as a failed enqueue was.
        const enqueued = await db.$transaction(async (tx) => {
          await lockSalesOrder(tx, so.id)
          const erased = await orderIsErasedInTx(tx, so.id)
          const postable = erased ? scrubContactInAccountingPayload(invoicePayload) : invoicePayload
          const queued = await queueAccountingSyncTxWithOutcome(tx, {
            type: 'SALES_INVOICE',
            referenceType: 'SalesOrder',
            referenceId: so.id,
            payload: { invoiceNumber: invoiceNumberResolution.invoiceNumber, ...postable },
            // o3d-j625: every `accountCode` in `accountingPayload` is `settings.*` from the single read
            // above, and the import does a great deal of work between the two — the amount-convention
            // resolution, the per-line tax mapping, the invoice-number resolution. Routed by the chart's
            // own connector so the row cannot be the other connector's.
            chartConnector: settings.connector,
            recordRefusalAsOutstanding: true,
          })
          // The obligation is recorded (a ledger row, or the refusal the enqueue wrote): the owed mark clears in this same transaction.
          await tx.salesOrder.updateMany({ where: { id: so.id }, data: { salesInvoiceOwedAt: null } })
          return queued
        }, { maxWait: 5_000, timeout: 20_000 })
        // o3d-j625 r3 (Codex HIGH 1 family) — THE ANSWER IS READ, which on this arm nothing did.
        //
        // The enclosing `catch` only sees THROWS. A refusal returned cleanly, and the import then wrote
        // `shoppingSyncLog { status: 'SYNCED' }`, an INFO "imported" activity log, and
        // `{ success: true }` — an order recorded as fully synced with no invoice queued. Unlike the
        // HELD-release arm below, there was no row re-read to catch it either.
        if (postingIsOwed(enqueued)) {
          await reportPostingNotQueued({
            entityType: 'SALES_ORDER',
            entityId: so.id,
            action: 'sales_invoice_not_queued',
            // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
            kind: 'sales_invoice_import',
            posting: `the sales invoice for imported WooCommerce order ${orderNumber}`,
            committed: 'the order is imported and marked synced in IMS',
            remedy:
              // o3d-j625 r6 (review H4): there is no re-queue from the order; the import queues the invoice once.
              'No invoice will post for this order. Raise it by hand in the books it belongs to.',
            outcome: enqueued,
            metadata: {
              connector: 'woocommerce',
              externalOrderId: String(wcOrder.id),
              orderNumber,
              chartConnector: settings.connector,
            },
          })
        }
      } else {
        await holdWcSalesInvoiceForMissingNumber({
          salesOrderId: so.id,
          wcOrder,
          orderNumber,
          metaKey: invoiceNumberResolution.metaKey,
          // A hold parked while the Sales Invoices switch is off carries the EU VAT treatment's absence on it, so a later release (switch on) does not post it untreated.
          // With the switch ON every parked payload says whether the treatment ran on it (applied:true, even where it left the lines alone; applied:false for a store-credit order). With the switch OFF the original payload is parked exactly as built, with no marker:
          // an absent marker is an untreated hold, which the release and the re-import already treat as such.
          // A treatment REFUSAL parks the ORIGINAL payload marked applied:false with the refusal's reason, never applied:true: it is an untreated hold, so the sweep never releases it, and a later fixed re-import verifies it against the order, retries the
          // treatment and releases only when that succeeds (a cause not fixed leaves it PENDING with the reason).
          accountingPayload: parkedPayload,
          // o3d-j625: the same chart read that produced every account code in `accountingPayload`,
          // parked alongside them — the release can be days later and must not re-resolve it.
          chartConnector: settings.connector,
        })
        // Logged only now that the park succeeded: the log says the invoice IS held, which is true only once the hold row exists.
      if (giftCardHold) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: so.id,
          action: 'wc_invoice_gift_card_not_postable',
          tag: 'accounting',
          level: 'ERROR',
          description: `WooCommerce order ${wcOrder.number}: ${giftCardProblem} The invoice is held and no payment was registered; re-import the order once that is done.`,
          metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number, orderTotal: wcOrder.total, documentPosted: false },
        })
      }
      if (reverseChargeSwapHold && !giftCardHold) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: so.id,
          action: 'wc_invoice_reverse_charge_swap_not_set',
          tag: 'accounting',
          level: 'ERROR',
          description: `${wcReverseChargeSwapUnsetMessage(wcOrder.number)} The invoice is held.`,
          metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), externalOrderNumber: wcOrder.number, orderTotal: wcOrder.total, documentPosted: false, reverseChargeLineCount: reverseChargeSwapLines.length },
        })
      }
      }
    } catch (accountingError) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: so.id,
        action: 'sales_invoice_accounting_queue_failed',
        tag: 'accounting',
        level: 'WARNING',
        description: `Failed to queue WooCommerce sales invoice for order ${orderNumber}`,
        metadata: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
          orderNumber,
          errorName: accountingError instanceof Error ? accountingError.name : typeof accountingError,
        },
      })
      // NOT swallowed: nothing is queued to post this invoice, so the import must not read as a success. Thrown to the failure handling below, which every caller
      // already honours: a FAILED sync row for the order (visible in the sync inbox), `success: false` to the order poll, the admission drain, the withdrawal sweep and
      // the webhook (retried by the inbox), and, for the FX retry, the pending row marked failed and kept for retry instead of marked SYNCED.
      // A DURABLE OBLIGATION BEFORE THE FAILURE IS REPORTED: the built payload is parked as a held sales invoice. The order already carries its invoice number, so the reconcile's
      // release sweep (`retryHeldWcSalesInvoiceReleases`, driven by the reconcile cron) enqueues it verbatim through the same enqueue, with the same deterministic idempotency key
      // on (order, number) that makes a second release add nothing, and closes the hold once the ledger row is confirmed. A redelivery of the order takes the existing-order branch,
      // which only checks (see `heldOrderInvoiceObligation`) that this obligation, or a ledger row, exists: it never queues a second invoice.
      let held = false
      if (parkForRetry) {
        try {
          await parkForRetry()
          held = true
        } catch (parkError) {
          console.error('[wc-import] could not hold the sales invoice whose enqueue failed', parkError)
        }
      }
      throw new Error(`Order #${orderNumber} was imported, but queueing its sales invoice failed${held ? ' (the invoice is held and is released by the next reconcile)' : ' (it could not be held either)'}`, { cause: accountingError })
    }

    // o3d-k26m.1/.6: the order imported, nothing was posted, and the reason lands on the sync row.
    // Logged out here, after the try/catch, so that a failure to PARK the payload still leaves the
    // operator-facing warning and still refuses to post — the refusal is the safety, the parking is
    // only the convenience.
    if (heldReason) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: so.id,
        action: 'sales_invoice_number_unavailable',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `${heldReason} The invoice is queued for release: IMS posts it automatically as soon as WooCommerce PDF `
          + `Invoices numbers order ${wcOrder.number} and the next order sync sees it. Nothing to do unless it stays here.`,
        metadata: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
          externalOrderNumber: wcOrder.number,
          orderNumber,
          metaKey: invoiceNumberResolution.ok ? null : invoiceNumberResolution.metaKey,
        },
      })
      return await finishWithoutAccounting(heldReason)
    }

    // Log sync
    if (options.pendingFxRetryLogId) {
      await markPendingFxRetryLogSynced(options.pendingFxRetryLogId, so.id)
    } else {
      await db.shoppingSyncLog.create({
        data: {
          direction: 'FROM_CONNECTOR',
          status: 'SYNCED',
          entityType: 'SalesOrder',
          entityId: so.id,
          externalId: String(wcOrder.id),
          syncedAt: new Date(),
        },
      })
    }

    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'imported',
      tag: 'sync',
      level: 'INFO',
      description: `Imported WC order #${wcOrder.number} (${currency} ${totalForeign.toFixed(2)})`,
      metadata: { externalOrderId: wcOrder.id, wcNumber: wcOrder.number, currency, total: totalForeign.toNumber() },
      resolveUser: false,
    })

    await mirrorIossFromRegime(so.id)
    return { success: true, orderId: so.id }
  } catch (e) {
    if (e instanceof WcImportErasedRetry) return { success: false, error: e.message, erasedRetry: { customerId: e.customerId } }
    if (e instanceof WcReceiptRegistrationNotRecorded) {
      await recordPendingFxOrder(wcOrder, { message: e.message, currency: e.currency, ...(e.paymentId ? { paymentId: e.paymentId } : options.receiptPaymentId ? { paymentId: options.receiptPaymentId } : {}) }, options.pendingFxRetryLogId)
      return { success: false, error: `${e.message}; kept in the retry queue` }
    }
    if (isMissingFxRateError(e)) {
      await recordPendingFxOrder(wcOrder, {
        message: e.message,
        currency: e.currency,
        asOf: e.asOf,
      }, options.pendingFxRetryLogId)
      return { success: false, error: `${e.message}; queued for retry after the next FX-rate refresh` }
    }
    if (options.pendingFxRetryLogId) {
      await markPendingFxRetryLogFailed(options.pendingFxRetryLogId, e)
    } else {
      await db.shoppingSyncLog.create({
        data: {
          direction: 'FROM_CONNECTOR',
          status: 'FAILED',
          entityType: 'SalesOrder',
          externalId: String(wcOrder.id),
          errorMessage: String(e),
          syncedAt: new Date(),
        },
      })
    }
    return { success: false, error: String(e) }
  } finally {
    if (releaseFirstImportLock) await releaseFirstImportLock()
  }
}

export function isQueuedWcOrderPayload(payload: unknown): payload is PendingFxOrderPayload {
  return typeof payload === 'object'
    && payload !== null
    && (payload as { reason?: unknown }).reason === MISSING_FX_RATE_QUEUE_REASON
    && (payload as { connector?: unknown }).connector === 'woocommerce'
    && typeof (payload as { externalOrderId?: unknown }).externalOrderId === 'string'
    && typeof (payload as { externalOrderNumber?: unknown }).externalOrderNumber === 'string'
    && typeof (payload as { currency?: unknown }).currency === 'string'
    && (
      (payload as { asOf?: unknown }).asOf === null
      || typeof (payload as { asOf?: unknown }).asOf === 'string'
    )
    && typeof (payload as { order?: { id?: unknown } }).order?.id === 'number'
}

/**
 * The live order behind a pending-FX snapshot that is unpaid and has no lines. `gone` only on the store's explicit "no such order" (a 404 with the
 * order-id code), a 410, or a trashed order; a 404 from a missing route and every other failure is `failed`, which never retires the row.
 */
async function readLiveWcOrderForEmptySnapshot(orderId: number): Promise<{ order: WcFullOrder } | 'gone' | 'failed'> {
  try {
    const { data, error } = await wcFetch(`/orders/${orderId}`)
    if (error) {
      const { isWcOrderNotFoundError } = await import('./stock-sync')
      return isWcOrderNotFoundError(error) || /^WC API error: 410\b/.test(error) ? 'gone' : 'failed'
    }
    const order = data as Partial<WcFullOrder> | null
    if (!order || order.id !== orderId || typeof order.status !== 'string') return 'failed'
    return order.status === 'trash' ? 'gone' : { order: order as WcFullOrder }
  } catch {
    return 'failed'
  }
}

export async function retryPendingWcOrdersWaitingForFx(
  limit = 50,
  /**
   * `receiptsOnly`: retry ONLY the rows that hold a stored receipt's registration obligation (payload.receiptPaymentId). Such a row is not waiting for a rate, so the
   * scheduled cron retries it on every run whether or not any rate changed; the rows that DO wait for a rate stay on the after-a-rate-update path.
   */
  options: { receiptsOnly?: boolean } = {},
): Promise<{ attempted: number; imported: number; stillPending: number; failed: number }> {
  // ROTATION: the batch is the rows attempted LEAST RECENTLY. For a PENDING row `syncedAt` is its last-attempt time (null = never attempted, first): a row that keeps failing is stamped
  // after every attempt (recordPendingFxOrder, and the stamp below) and moves behind the others, so it cannot starve the ones behind it. The bound is unchanged.
  const rows = await db.shoppingSyncLog.findMany({
    where: options.receiptsOnly
      ? { AND: [pendingFxQueueWhere(), { OR: [{ payload: { path: ['receiptPaymentId'], string_starts_with: '' } }, { payload: { path: ['paidBlock', 'kind'], string_starts_with: '' } }] }] }
      : pendingFxQueueWhere(),
    orderBy: [{ syncedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    take: Math.min(Math.max(limit, 1), 250),
    select: { id: true, payload: true },
  })

  const result = { attempted: rows.length, imported: 0, stillPending: 0, failed: 0 }
  for (const row of rows) {
    try {
      if (!isQueuedWcOrderPayload(row.payload)) {
        await markPendingFxRetryLogFailed(row.id, 'Pending FX queue payload is missing the WooCommerce order snapshot')
        result.failed++
        continue
      }
      // Guarded (o3d-d82p): an order can be withdrawn while it sits in this
      // queue waiting for an FX rate. The webhook records the suppression and
      // acknowledges, and this retry would then import the STALE processing
      // snapshot with no marker, leaving it warehouse-eligible until the next
      // reconciliation — not a millisecond window.
      const queuedPayload = row.payload
      const queuedOrder = queuedPayload.order
      const { importWcOrderGuarded } = await import('./withdrawal')
      const replay = (order: WcFullOrder) => importWcOrderGuarded(
        order,
        () => importWcOrder(order, { pendingFxRetryLogId: row.id, pendingFxSnapshotVersion: pendingFxSnapshotVersion(row.payload), ...(queuedPayload.receiptPaymentId ? { receiptPaymentId: queuedPayload.receiptPaymentId } : {}) }),
      )
      let guarded = await replay(queuedOrder)
      // The stored snapshot is unpaid and has no lines: the order may have gained lines since (webhook and poll both missed), so the
      // live order decides. It goes through the same route; the row is retired only when the live one is empty too, or gone.
      if (guarded.outcome === 'imported' && guarded.result.leftOut) {
        const live = await readLiveWcOrderForEmptySnapshot(queuedOrder.id)
        if (live === 'failed') {
          result.stillPending++
          continue
        }
        if (live !== 'gone') guarded = await replay(live.order)
        if (live === 'gone' || (guarded.outcome === 'imported' && guarded.result.leftOut)) {
          await retireUnimportedFxRetryRow(row.id, 'Unpaid order with no lines; a later delivery imports it', row.payload)
          continue
        }
      }
      if (guarded.outcome === 'hand-linked') {
        // The order was linked by hand while it waited: handled outside import, so the retry row is retired.
        // Retired on purpose: counted in `attempted` only, never as failed (a failure alerts the operator).
        await retireHandLinkedFxRetryRow(row.id)
        continue
      }
      if (guarded.outcome === 'skipped-withdrawal') {
        // TERMINAL, not pending. This queue selects the oldest fixed prefix, so a
        // row whose order is withdrawn would sit at the head forever and, once
        // `limit` of them accumulate, every FX refresh would retry only those and
        // never reach newer orders whose rates are now available — stranding
        // unrelated paid orders unimported.
        await markPendingFxRetryLogFailed(
          row.id,
          'The customer withdrew this order while it waited for an FX rate, so it was not imported',
        )
        result.failed++
        continue
      }
      if (guarded.outcome === 'unresolved') {
        // Genuinely transient (WooCommerce unreachable): stays pending.
        result.stillPending++
        continue
      }
      const importResult = guarded.result
      if (importResult.skipped) {
        // The FX rate arrived but the order is no longer one IMS takes on. `refuseWcOrderCreate`
        // has already retired this queue row and moved the order to the by-id admission-refusal
        // queue, so counting it as imported — which is what a bare `success: true` did — would
        // report an import that did not happen.
        result.failed++
        continue
      }
      if (importResult.success && guarded.compensationFailed) {
        // importWcOrder already marked this queue row SYNCED, so there is no
        // pending row left to carry the retry. Count it as failed and say why —
        // the tombstone survives, so the next webhook or poll finishes the job.
        result.failed++
        console.error(
          `[wc-fx-retry] order ${queuedOrder.id} imported, but applying the customer's withdrawal FAILED — the order is live and withdrawn`,
        )
      } else if (importResult.success) {
        result.imported++
      } else if (importResult.error?.includes('queued for retry after the next FX-rate refresh') || importResult.error?.includes('kept in the retry queue')) {
        result.stillPending++
      } else {
        result.failed++
      }
    } catch (error) {
      // ONE BAD ROW MUST NOT STOP THE BATCH (or the cron steps after it): count it, log it, go on. The stamp below still moves it behind the others.
      result.failed++
      console.error(`[wc-fx-retry] pending row ${row.id} threw: ${String(error).slice(0, 240)}`)
      await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'wc_order_fx_pending_retry_row_failed', level: 'WARNING', description: `A pending WooCommerce order row threw during the FX retry and was rotated to the back: ${String(error).slice(0, 240)}`, metadata: { syncLogId: row.id }, resolveUser: false }).catch(() => undefined)
    } finally {
      // stamp the attempt on a row that is still PENDING (a row that was retired or failed is not rotated)
      try { await db.shoppingSyncLog.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { syncedAt: new Date() } }) } catch { /* a missed stamp only delays the rotation */ }
    }
  }
  if (result.attempted > 0) {
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_fx_pending_retry',
      tag: 'sync',
      level: result.failed > 0 ? 'WARNING' : 'INFO',
      description: `Retried ${result.attempted} WooCommerce order(s) waiting for FX rates: ${result.imported} imported, ${result.stillPending} still pending, ${result.failed} failed`,
      metadata: result,
      resolveUser: false,
    })
  }
  return result
}

// ---------------------------------------------------------------------------
// Sync all new/updated WC orders
// ---------------------------------------------------------------------------

/**
 * `resolveWcPullStatuses` with the settings read for you — the single entry
 * point every pull route uses, so the initial import and the sweeps cannot
 * drift apart again (see lib/connectors/woocommerce/order-status-filter.ts).
 *
 * Returns `[]` when the operator has selected no statuses. Callers must treat
 * that as "import nothing": passing an empty list to WooCommerce as `status=`
 * asks for EVERY status.
 */
export async function getWcPullStatuses(route: WcOrderPullRoute): Promise<string[]> {
  const { getWithdrawalStatuses } = await import('./withdrawal')
  const [setting, withdrawal] = await Promise.all([
    db.setting.findUnique({ where: { key: WC_SYNC_ORDER_STATUSES_SETTING_KEY } }),
    getWithdrawalStatuses(),
  ])
  return resolveWcPullStatuses(route, parseWcSyncOrderStatuses(setting?.value), withdrawal)
}

/**
 * The status slugs the store has REGISTERED, from `GET /reports/orders/totals` (read-only; one row
 * per registered order status, slug without the `wc-` prefix).
 *
 * `null` means "could not be read" — a transport or API error, or an answer that is not a usable
 * list (an empty list is not usable: every store registers at least `pending`). Callers FAIL
 * CLOSED on null: the status list is used exactly as configured, so an unreadable answer can never
 * cause a status to be silently dropped. Read once per sweep run, not per page.
 */
async function readRegisteredWcStatuses(): Promise<string[] | null> {
  try {
    const { data, error } = await wcFetch('/reports/orders/totals')
    if (error || !Array.isArray(data)) return null
    const slugs = data
      .map((row) => (row && typeof row === 'object' ? normaliseWcOrderStatus((row as { slug?: unknown }).slug) : ''))
      .filter((slug) => slug !== '')
    return slugs.length > 0 ? slugs : null
  } catch {
    return null
  }
}

/** Rate limit for the "withdrawal plugin inactive" warning: a 5-minute sweep must not write 288 a day. */
const WC_WITHDRAWAL_UNREGISTERED_WARN_INTERVAL_MS = 6 * 60 * 60 * 1000
const lastWithdrawalUnregisteredWarnAt = new Map<string, number>()

/** Test hook: forget the rate-limit memory. */
export function resetWcWithdrawalUnregisteredWarnings(): void {
  lastWithdrawalUnregisteredWarnAt.clear()
}

/** The outage marker: set while a withdrawal status is dropped, cleared after the recovery read (see syncNewWcOrders). */
function wcCursorWithdrawalDroppedKey(cursorKey: string): string {
  return `${cursorKey}_withdrawal_dropped`
}

/**
 * WHERE THE PULL CURSORS LIVE, and what makes one valid (o3d-tj6v r4).
 *
 * `last_wc_order_sync_at` / `last_wc_order_reconcile_at` become `?modified_after=` on the next
 * sweep, so an order older than the cursor is simply never fetched again. That is fine while the
 * order was never wanted — and it was the hole under round 3's acknowledged admission refusals.
 *
 * A refusal correctly does not advance the cursor, but the cursor is advanced by everything ELSE:
 * the very next admitted delivery used to stamp it at `now` (webhooks no longer touch it). The
 * refused order's `date_modified` is now BEHIND the cursor. While its status stays excluded that
 * is exactly right. The moment the operator TICKS that status, though, nothing brings it back:
 * WooCommerce fires no webhook for a setting IMS changed, and the sweep will not reach back past
 * its cursor. The order the operator has just asked for is invisible for good.
 *
 * Two settings close that, and both are facts rather than checks:
 *
 *   `<cursorKey>_statuses`             the resolved status list the cursor was last advanced
 *                                      under. Compared against the current one, it says whether
 *                                      the selection has WIDENED — i.e. whether anything that was
 *                                      previously refused could now be wanted.
 *   `wc_order_admission_refused_since` the earliest modification time of anything the admission
 *                                      boundary has ever turned away. It says how far back a
 *                                      widening has to reach, so a widening costs one bounded
 *                                      re-fetch instead of the whole order history.
 *
 * Both are needed. The fingerprint alone would re-fetch on every widening even when nothing was
 * ever refused; the watermark alone would re-fetch on every run for as long as any status stays
 * excluded.
 */
export const WC_ORDER_ADMISSION_REFUSED_SINCE_KEY = 'wc_order_admission_refused_since'

export function wcCursorStatusesKey(cursorKey: string): string {
  return `${cursorKey}_statuses`
}

/** What a reconcile remembers of an unfinished back-read of newly selected statuses (the poll's `_backread` settings row). */
type BackreadProgress = {
  statuses: unknown
  /** The furthest modified time proven read (absent until a run gets anywhere). */
  position?: string
  /** The poll fingerprint and cursor (as stored) the progress was earned under. */
  fingerprint: string | null
  pollCursor: string | null
  stalls: number
  failures: number
  stalledAt?: string
}

/** Pages one reconcile may spend on the back-read: smaller than the main walk's ceiling, so a hard window costs a bounded slice of each run. */
const WC_BACKREAD_PAGE_BUDGET = 200
/** After a stalled back-read, no further back-read until this long has passed (it would only repeat the same walk). Shorter than the daily reconcile cadence (due 23 h after the last run), so the next daily reconcile retries. */
const WC_BACKREAD_STALL_BACKOFF_MS = 20 * 60 * 60 * 1000
/** Unsuccessful back-read attempts (stalls plus failures, never reset until the poll is carried) after which the run reports a warning on its result (the cron outcome reads it), not only an activity entry. */
const WC_BACKREAD_ESCALATE_AFTER = 3

function parseBackreadProgress(raw: string | null | undefined): BackreadProgress | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<BackreadProgress> | null
    if (!parsed || typeof parsed !== 'object') return null
    return {
      statuses: parsed.statuses,
      ...(typeof parsed.position === 'string' ? { position: parsed.position } : {}),
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : null,
      pollCursor: typeof parsed.pollCursor === 'string' ? parsed.pollCursor : null,
      stalls: Number.isFinite(parsed.stalls) ? Number(parsed.stalls) : 0,
      failures: Number.isFinite(parsed.failures) ? Number(parsed.failures) : 0,
      ...(typeof parsed.stalledAt === 'string' ? { stalledAt: parsed.stalledAt } : {}),
    }
  } catch {
    return null
  }
}

function parseStoredStatusList(raw: string | null | undefined): string[] | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) return null
    return parsed as string[]
  } catch {
    return null
  }
}

/**
 * Record that the admission boundary turned an order away, at the order's own modification time.
 *
 * MONOTONIC MINIMUM, and never cleared. A refusal that has been swept past under a wider selection
 * is not proof that no OTHER excluded status still has orders behind it — those orders will not be
 * refused a second time, because nothing redelivers them. Keeping the oldest refusal we have ever
 * seen means the next widening reaches back far enough for them too, and it is still bounded by the
 * first refusal rather than by the store's whole history.
 *
 * Never throws: this is recovery bookkeeping attached to an acknowledged skip, and turning that
 * skip into a retried failure would be a worse outcome than a missed watermark.
 */
export async function noteWcOrderAdmissionRefusal(modifiedAtIso: string | null | undefined): Promise<void> {
  try {
    const parsed = modifiedAtIso ? Date.parse(`${modifiedAtIso}${/[zZ]|[+-]\d{2}:?\d{2}$/.test(modifiedAtIso) ? '' : 'Z'}`) : NaN
    // An unreadable or absent timestamp falls back to NOW, which is the newest the refusal can
    // possibly be — never to "the beginning of time", which would make one malformed payload
    // rewind the whole store on the next widening.
    const refusedAt = new Date(Number.isFinite(parsed) ? parsed : Date.now())
    const existing = await db.setting.findUnique({ where: { key: WC_ORDER_ADMISSION_REFUSED_SINCE_KEY } })
    const existingMs = existing?.value ? Date.parse(existing.value) : NaN
    if (Number.isFinite(existingMs) && existingMs <= refusedAt.getTime()) return
    await db.setting.upsert({
      where: { key: WC_ORDER_ADMISSION_REFUSED_SINCE_KEY },
      create: { key: WC_ORDER_ADMISSION_REFUSED_SINCE_KEY, value: refusedAt.toISOString() },
      update: { value: refusedAt.toISOString() },
    })
  } catch (e) {
    console.error('o3d-tj6v r4: failed to record an admission-refusal watermark', e)
  }
}

/**
 * THE CANCELLATION BACKSTOP (o3d-hqvrp.82). A cancellation (or a trash) in WooCommerce reaches IMS through
 * one `order.updated` delivery, and the sweeps ask WooCommerce only for the operator's selected statuses
 * (plus completed and the withdrawal statuses), so an order that moved to `cancelled` never comes back:
 * a lost delivery meant the order stayed allocated and went on to the warehouse.
 *
 * This reads the orders WooCommerce holds as `cancelled` (and `trash`) modified since the
 * sweep's window, and applies the cancellation to the ones IMS ALREADY HOLDS, through `syncWcOrderStatus`
 * (state machine, withdrawal rules and the WMS cancel pass included). It never imports an order IMS has not
 * seen, so the operator's status selection is unaffected. It does not touch the cursor: a failure of the
 * required `cancelled` read, or a cancellation that fails to apply, is an ERROR on the run, which holds the
 * cursor exactly as a failed import does. The same holds for `trash`, with ONE exception: a store that
 * confirms it does not accept the status (4xx naming `status` as invalid) is asked once, logged, and not asked again.
 * A transient failure (5xx, timeout, network) is never an exception: skipping it would let the cursor pass an order
 * trashed in that window.
 */
const WC_TRASH_READ_UNSUPPORTED_KEY = 'wc_order_trash_read_unsupported'

/** A 4xx from WooCommerce that names the `status` parameter as invalid: the store does not accept this status. */
export function isWcUnsupportedStatusRefusal(error: unknown): boolean {
  const text = String(error ?? '')
  return /^WC API error: 4\d\d\b/.test(text) && /\bstatus\b/i.test(text) && /invalid|rest_invalid_param/i.test(text)
}

export const WC_CANCELLATION_BACKSTOP_CURSOR_KEY = 'wc_cancellation_backstop_cursor'

/**
 * THE CANCELLATION BACKSTOP AS ITS OWN JOB (o3d-hqvrp.82). It runs on the frequent wc-reconcile cron on every run, whatever mode the
 * order sweep is in (in webhook-primary mode the order reconciliation is daily, which would leave a lost cancellation live for a day),
 * and has its OWN cursor: it neither reads nor moves the order sweep's cursors.
 *
 * The window is `modified_after` the last COMPLETED backstop run (taken at read start, with the same overlap the order cursors use). The FIRST run
 * has no cursor and reads `cancelled` and `trash` with no bound at all, so a cancellation made before the backstop existed is not skipped; it
 * still applies only to orders IMS already holds. The cursor advances only after every read ended on an empty page and every apply succeeded.
 * Needs the initial import to be complete (before it, IMS holds nothing to cancel and the full read would be wasted).
 */
/** Where the resumable first-run backfill stands: the status being walked, the keyset position, and when the backfill began. */
export const WC_CANCELLATION_BACKFILL_KEY = 'wc_cancellation_backstop_backfill'
/** Pages one run of the backfill may read (100 orders each). Bounded so a run ends well inside the ~60 s request budget. */
export const WC_CANCELLATION_BACKFILL_MAX_PAGES = 8
/** Wall-clock budget of one backfill run. */
export const WC_CANCELLATION_BACKFILL_BUDGET_MS = 35_000

/**
 * `after` is the keyset position: only orders created AFTER it (WooCommerce `after`, an ISO-8601 instant) are asked for, oldest first, always
 * page 1. It is null at the start of a status. A keyset position cannot be shifted by an order leaving the status mid-walk, which a
 * page number can (the order after a removed one slides onto the page already read and is never visited).
 */
type WcBackfillState = { startedAt: string; status: 'cancelled' | 'trash'; after: string | null }

/** Orders per backfill read. */
export const WC_CANCELLATION_BACKFILL_PAGE_SIZE = 100
/** The next position steps back this far from the newest creation time read, so orders created in that same second are read again, not skipped. */
const WC_BACKFILL_KEYSET_OVERLAP_MS = 1000

function parseWcBackfillState(raw: string | null | undefined): WcBackfillState | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<WcBackfillState> & { nextPage?: unknown }
    if ((v.status !== 'cancelled' && v.status !== 'trash') || !Number.isFinite(Date.parse(String(v.startedAt)))) return null
    // A position saved by the page-numbered walk is not trustworthy (it may already have skipped an order): that status restarts from its beginning.
    const after = typeof v.after === 'string' && Number.isFinite(Date.parse(v.after)) ? v.after : null
    return { startedAt: String(v.startedAt), status: v.status, after }
  } catch {
    return null
  }
}

/** The `date_created_gmt` of a WooCommerce order as epoch ms, or null when absent or unreadable. */
function wcOrderCreatedGmtMs(order: WcFullOrder): number | null {
  const raw = (order as { date_created_gmt?: unknown }).date_created_gmt
  if (typeof raw !== 'string' || raw === '') return null
  const t = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`)
  return Number.isNaN(t) ? null : t
}

async function saveWcBackfillState(state: WcBackfillState): Promise<void> {
  const value = JSON.stringify(state)
  await db.setting.upsert({ where: { key: WC_CANCELLATION_BACKFILL_KEY }, create: { key: WC_CANCELLATION_BACKFILL_KEY, value }, update: { value } })
}

/** Applies a page of cancelled/trashed WooCommerce orders to the ones IMS already holds. Errors are pushed on the result. */
async function applyWcCancellationPage(orders: WcFullOrder[], slug: 'cancelled' | 'trash', result: SyncResult): Promise<void> {
  for (const order of orders) {
    try {
      const link = await db.shoppingOrderLink.findUnique({
        where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(order.id) } },
        select: { order: { select: { status: true } } },
      })
      if (!link?.order || link.order.status === 'CANCELLED') continue
      const { syncWcOrderStatus } = await import('./order-status')
      // A trashed order is a cancellation as far as IMS is concerned.
      const outcome = await syncWcOrderStatus(slug === 'trash' ? { ...order, status: 'cancelled' } : order)
      if (!outcome.success && !outcome.permanent) result.errors.push(`cancellation backstop #${order.id}: ${outcome.error ?? 'unknown error'}`)
    } catch (e) {
      result.errors.push(`cancellation backstop #${order.id}: ${String(e)}`)
    }
  }
}

/**
 * ONE BOUNDED SLICE of the first-run backfill. Walks `cancelled` then `trash` (unbounded by date) by a KEYSET on creation time (oldest first,
 * `after` = newest creation time read, always page 1), at most `maxPages` reads / `budgetMs` per run, saving the position after every page that
 * was read AND applied cleanly. A failure stops the slice with the position held (never skipped). A status ends on an empty or short page.
 * A page that cannot advance the keyset (no creation time, or 100 orders in one second) is an error, never a skip. Returns true only when both
 * statuses were walked to their end; the caller then switches to cursor mode.
 */
async function runWcCancellationBackfillSlice(
  result: SyncResult,
  readStartedAtMs: number,
  limits: { maxPages: number; budgetMs: number },
): Promise<{ complete: boolean; startedAtMs: number }> {
  const stored = parseWcBackfillState((await db.setting.findUnique({ where: { key: WC_CANCELLATION_BACKFILL_KEY } }))?.value)
  const startedAtMs = stored ? Date.parse(stored.startedAt) : readStartedAtMs
  const state: WcBackfillState = stored ?? { startedAt: new Date(readStartedAtMs).toISOString(), status: 'cancelled', after: null }
  if (!stored) await saveWcBackfillState(state)
  const trashUnsupported = (await db.setting.findUnique({ where: { key: WC_TRASH_READ_UNSUPPORTED_KEY } }).catch(() => null)) !== null
  const deadline = Date.now() + limits.budgetMs
  let pagesRead = 0
  const slugs = ['cancelled', 'trash'] as const
  for (let i = slugs.indexOf(state.status); i < slugs.length; i++) {
    const slug = slugs[i]
    if (slug === 'trash' && trashUnsupported) continue
    const required = slug === 'cancelled'
    let after: string | null = slug === state.status ? state.after : null
    for (;;) {
      if (pagesRead >= limits.maxPages || Date.now() >= deadline) return { complete: false, startedAtMs }
      const { data, error } = await wcFetch('/orders', {
        status: slug, per_page: String(WC_CANCELLATION_BACKFILL_PAGE_SIZE), page: '1', orderby: 'date', order: 'asc', ...(after ? { after } : {}),
      })
      pagesRead++
      if (error || !Array.isArray(data)) {
        const message = `WooCommerce ${slug} orders could not be read for the cancellation backstop: ${error ?? 'unreadable response'}`
        if (!required && isWcUnsupportedStatusRefusal(error)) {
          await rememberWcTrashUnsupported(message, 'cancellation backstop backfill')
          break
        }
        result.errors.push(message)
        return { complete: false, startedAtMs }
      }
      const orders = data as WcFullOrder[]
      if (orders.length === 0) break
      const before = result.errors.length
      await applyWcCancellationPage(orders, slug, result)
      // A page with a failed apply is NOT passed: the position stays where it was, so the next run reads it again.
      if (result.errors.length > before) return { complete: false, startedAtMs }
      if (orders.length < WC_CANCELLATION_BACKFILL_PAGE_SIZE) break
      const created = orders.map(wcOrderCreatedGmtMs)
      if (created.some((t) => t === null)) {
        result.errors.push(`WooCommerce ${slug} orders for the cancellation backstop carried no readable creation time, so the walk cannot advance safely`)
        return { complete: false, startedAtMs }
      }
      const next = new Date(Math.max(...(created as number[])) - WC_BACKFILL_KEYSET_OVERLAP_MS).toISOString()
      if (after !== null && Date.parse(next) <= Date.parse(after)) {
        result.errors.push(`WooCommerce ${slug} orders for the cancellation backstop did not advance past ${after} (a full page created within one second), so the walk stopped rather than skip orders`)
        return { complete: false, startedAtMs }
      }
      after = next
      await saveWcBackfillState({ startedAt: state.startedAt, status: slug, after })
    }
    if (i + 1 < slugs.length) await saveWcBackfillState({ startedAt: state.startedAt, status: slugs[i + 1], after: null })
  }
  return { complete: true, startedAtMs }
}

export async function runWcCancellationBackstop(
  limits: { maxPages: number; budgetMs: number } = { maxPages: WC_CANCELLATION_BACKFILL_MAX_PAGES, budgetMs: WC_CANCELLATION_BACKFILL_BUDGET_MS },
): Promise<SyncResult> {
  const result: SyncResult = { synced: 0, skipped: 0, errors: [] }
  const initial = await db.setting.findUnique({ where: { key: 'wc_initial_import_completed' } })
  if (initial?.value !== 'true') return result
  const readStartedAtMs = Date.now()
  const stored = await db.setting.findUnique({ where: { key: WC_CANCELLATION_BACKSTOP_CURSOR_KEY } })
  const cursor = stored?.value && Number.isFinite(Date.parse(stored.value)) ? stored.value : null
  if (cursor === null) {
    // FIRST RUN: a resumable backfill. The cursor is set only once BOTH statuses are covered, and it is taken from when the
    // backfill BEGAN (with the usual overlap), so anything cancelled while it was running is read by the first cursor-mode run.
    const slice = await runWcCancellationBackfillSlice(result, readStartedAtMs, limits)
    if (slice.complete && result.errors.length === 0) {
      const value = wcPullCursorCandidate(slice.startedAtMs)
      await db.setting.upsert({ where: { key: WC_CANCELLATION_BACKSTOP_CURSOR_KEY }, create: { key: WC_CANCELLATION_BACKSTOP_CURSOR_KEY, value }, update: { value } })
    }
    return result
  }
  await sweepWcCancellations(cursor, result, 'cancellation backstop')
  if (result.errors.length === 0) {
    const candidate = wcPullCursorCandidate(readStartedAtMs)
    const value = laterCursor(cursor, candidate)
    await db.setting.upsert({ where: { key: WC_CANCELLATION_BACKSTOP_CURSOR_KEY }, create: { key: WC_CANCELLATION_BACKSTOP_CURSOR_KEY, value }, update: { value } })
  }
  return result
}

async function rememberWcTrashUnsupported(message: string, mode: string): Promise<void> {
  // A CONFIRMED refusal of the status itself (4xx naming `status` as invalid): this store cannot be asked for trash.
  // Logged once and remembered, so later sweeps stop asking. Anything else (5xx, timeout, network, an unreadable body) is
  // transient and is an error: skipping the read would let the cursor pass an order trashed meanwhile.
  await db.setting.upsert({ where: { key: WC_TRASH_READ_UNSUPPORTED_KEY }, create: { key: WC_TRASH_READ_UNSUPPORTED_KEY, value: new Date().toISOString() }, update: {} })
  await logActivity({ entityType: 'SYNC', action: 'wc_order_trash_read_unsupported', tag: 'sync', level: 'WARNING', description: `${message}. The store does not accept the trash status, so the sweep will not ask for it again; a trashed order is then seen only through its webhook.`, metadata: { mode }, resolveUser: false }).catch(() => undefined)
}

export async function sweepWcCancellations(modifiedAfter: string | null, result: SyncResult, mode: string): Promise<void> {
  const trashUnsupported = (await db.setting.findUnique({ where: { key: WC_TRASH_READ_UNSUPPORTED_KEY } }).catch(() => null)) !== null
  for (const slug of ['cancelled', 'trash'] as const) {
    if (slug === 'trash' && trashUnsupported) continue
    // `cancelled` is a core status every store has; `trash` may be refused by a store, in which case it is optional (see below).
    const required = slug === 'cancelled'
    let page = 1
    let endedOnEmptyPage = false
    let unsupported = false
    while (page <= MAX_WC_PAGE_WALK_PAGES) {
      const { data, error } = await wcFetch('/orders', { status: slug, per_page: '100', page: String(page), orderby: 'date', order: 'asc', ...(modifiedAfter && Number.isFinite(Date.parse(modifiedAfter)) ? { modified_after: wcGmtParam(Date.parse(modifiedAfter)), dates_are_gmt: 'true' } : {}) })
      if (error || !Array.isArray(data)) {
        const message = `WooCommerce ${slug} orders could not be read for the cancellation backstop: ${error ?? 'unreadable response'}`
        if (!required && isWcUnsupportedStatusRefusal(error)) {
          // A CONFIRMED refusal of the status itself (4xx naming `status` as invalid): this store cannot be asked for trash.
          // Logged once and remembered, so later sweeps stop asking. Anything else (5xx, timeout, network, an unreadable body) is
          // transient and falls through to the error below: skipping the read would let the cursor pass an order trashed meanwhile.
          await db.setting.upsert({ where: { key: WC_TRASH_READ_UNSUPPORTED_KEY }, create: { key: WC_TRASH_READ_UNSUPPORTED_KEY, value: new Date().toISOString() }, update: {} })
          await logActivity({ entityType: 'SYNC', action: 'wc_order_trash_read_unsupported', tag: 'sync', level: 'WARNING', description: `${message}. The store does not accept the trash status, so the sweep will not ask for it again; a trashed order is then seen only through its webhook.`, metadata: { mode }, resolveUser: false }).catch(() => undefined)
          unsupported = true
          break
        }
        result.errors.push(message)
        break
      }
      const orders = data as WcFullOrder[]
      if (orders.length === 0) { endedOnEmptyPage = true; break }
      for (const order of orders) {
        try {
          const link = await db.shoppingOrderLink.findUnique({
            where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(order.id) } },
            select: { order: { select: { status: true } } },
          })
          if (!link?.order || link.order.status === 'CANCELLED') continue
          const { syncWcOrderStatus } = await import('./order-status')
          // A trashed order is a cancellation as far as IMS is concerned.
          const outcome = await syncWcOrderStatus(slug === 'trash' ? { ...order, status: 'cancelled' } : order)
          if (!outcome.success && !outcome.permanent) result.errors.push(`cancellation backstop #${order.id}: ${outcome.error ?? 'unknown error'}`)
        } catch (e) {
          result.errors.push(`cancellation backstop #${order.id}: ${String(e)}`)
        }
      }
      page++
    }
    if (!unsupported && !endedOnEmptyPage && result.errors.length === 0) {
      result.errors.push(describeWcPageWalkCeilingStall('order', `${mode} cancellation backstop`))
    }
  }
}

export async function syncNewWcOrders(
  opts: { mode?: 'poll' | 'reconcile' | 'manual_reconcile' } = {},
): Promise<SyncResult> {
  const result: SyncResult = { synced: 0, skipped: 0, errors: [] }
  const mode = opts.mode ?? 'poll'
  const cursorKey = mode === 'poll' ? 'last_wc_order_sync_at' : 'last_wc_order_reconcile_at'
  // THE CURSOR THIS RUN MAY COMMIT is fixed NOW, before its first WooCommerce read (see read-cursor.ts):
  // an order modified after the final empty-page read must stay ahead of the next sweep's window.
  const readStartedAtMs = Date.now()

  // Guard: initial import must be completed before ongoing sync runs
  const initialImportSetting = await db.setting.findUnique({ where: { key: 'wc_initial_import_completed' } })
  if (initialImportSetting?.value !== 'true') {
    return { synced: 0, skipped: 0, errors: ['Initial order import has not been completed yet. Run the initial import first.'] }
  }

  // Read settings. The status list — the operator's `wc_sync_order_statuses`
  // selection, plus `completed` on the reconcile sweeps and the withdrawal
  // statuses in every live mode — is resolved by the shared filter module so
  // the initial import cannot drift away from it (see order-status-filter.ts).
  const { getWithdrawalStatuses } = await import('./withdrawal')
  const cursorStatusesKey = wcCursorStatusesKey(cursorKey)
  const [lastSyncSetting, cursorStatusesSetting, refusedSinceSetting, existingOrder, configuredPullStatuses, wdraw] = await Promise.all([
    db.setting.findUnique({ where: { key: cursorKey } }),
    db.setting.findUnique({ where: { key: cursorStatusesKey } }),
    db.setting.findUnique({ where: { key: WC_ORDER_ADMISSION_REFUSED_SINCE_KEY } }),
    db.salesOrder.findFirst({ select: { id: true } }),
    getWcPullStatuses(mode),
    getWithdrawalStatuses(),
  ])

  // No statuses selected is a real instruction, not an unset setting: fetch
  // nothing. Passing an empty list through to `status=` would ask WooCommerce
  // for EVERY status, which is the opposite of what was configured.
  if (configuredPullStatuses.length === 0) {
    return { synced: 0, skipped: 0, errors: [WC_NO_STATUSES_SELECTED_MESSAGE] }
  }

  // REGISTERED STATUSES. WooCommerce rejects the whole `/orders?status=` call (400
  // rest_invalid_param) when one slug is not registered, so a store without the EU withdrawal
  // plugin could not be swept at all while the withdrawal statuses are on the list. Resolve the
  // list against the store's registered statuses, ONCE for the run:
  //   - an unregistered WITHDRAWAL status that IMS added itself is dropped, with a warning;
  //   - an unregistered CORE status (the operator's selection, or `completed` on reconcile) refuses
  //     the run, as WooCommerce itself would have;
  //   - an unreadable registered list changes nothing (fail closed: no silent drop).
  const configuredSelection = parseWcSyncOrderStatuses(
    (await db.setting.findUnique({ where: { key: WC_SYNC_ORDER_STATUSES_SETTING_KEY } }))?.value,
  )
  const registered = await readRegisteredWcStatuses()
  const resolution = reconcileWcPullStatusesWithRegistered(configuredPullStatuses, configuredSelection, wdraw, registered)
  if (resolution.missingCore.length > 0) {
    const message = `WooCommerce does not have the order status${resolution.missingCore.length === 1 ? '' : 'es'} `
      + `${resolution.missingCore.join(', ')} registered, so the ${mode === 'poll' ? 'order poll' : 'order reconciliation'} did not run. `
      + 'Untick it under Sync -> WooCommerce -> Order Sync -> "Import order statuses", or register the status in WooCommerce.'
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_sync_status_unregistered',
      tag: 'sync',
      level: 'ERROR',
      description: message,
      metadata: { mode, missing: resolution.missingCore },
      resolveUser: false,
    }).catch(() => undefined)
    return { synced: 0, skipped: 0, errors: [message] }
  }
  const droppedWithdrawal = resolution.droppedWithdrawal
  const statuses = resolution.statuses

  // OUTAGE MARKER (withdrawal statuses dropped). While a withdrawal status is dropped, the only thing
  // recorded is THAT it was dropped: `<cursorKey>_withdrawal_dropped`, written with the cursor in the
  // commit below. Its value (the time of the first drop) is informational; correctness never reads
  // it as a position. That removes the "which floor?" question entirely: when the status is
  // registered again, the sweep runs a ONE-OFF, status-scoped read of exactly the re-registered
  // withdrawal statuses with NO modified-after bound (see `recoveryDue` below), so an order that
  // entered a withdrawal status at any time, however long ago, is seen whatever any cursor did.
  // Dropping is therefore allowed whenever the plugin is absent, with no special case for a first
  // deploy or a missing cursor.
  const droppedSinceKey = wcCursorWithdrawalDroppedKey(cursorKey)
  const droppedSinceSetting = await db.setting.findUnique({ where: { key: droppedSinceKey } })

  // THE POLL'S STATE, READ AT THIS RUN'S START (reconcile modes only), so the carry below is conditional on
  // it being unchanged: the poll list this run would cover, and the poll's fingerprint and outage marker.
  const pollCursorKey = 'last_wc_order_sync_at'
  const pollStatusesKey = wcCursorStatusesKey(pollCursorKey)
  const pollDroppedKey = wcCursorWithdrawalDroppedKey(pollCursorKey)
  let pollCarry: { statuses: string[]; fingerprintAtStart: string | null; droppedAtStart: string | null } | null = null
  // A PENDING WIDENING THE RECONCILE CAN CLOSE ITSELF: the poll's list now holds statuses its stored fingerprint does not cover, so the carry
  // below would be skipped on every clean run (and in webhook-primary mode nothing else moves the poll cursor). The reconcile back-reads just the
  // newly selected statuses from the poll's own cursor (read only, GET) and carries once that read is PROVEN complete (an empty page).
  let pollBackread: {
    statuses: string[]; newStatuses: string[]; fingerprintAtStart: string | null; droppedAtStart: string | null
    /** Where the back-read starts: the progress an earlier run saved, else the poll cursor (rewound to the earliest refusal, as the poll's own widening rewind would). */
    fromIso: string | null
    /** The progress row, valid only for this poll fingerprint and cursor and these new statuses (anything else is discarded). */
    progress: BackreadProgress | null
    /** The poll cursor and fingerprint this run saw: a saved row is tied to them. */
    pollCursorValue: string | null
  } | null = null
  let backreadProgressToSave: BackreadProgress | null = null
  let backreadFinished = false
  const pollBackreadKey = `${pollCursorKey}_backread`
  if (mode !== 'poll') {
    // The poll's list as it would resolve against the SAME registered statuses (a withdrawal status the store
    // lacks is dropped from both, so it is not a difference between them).
    const pollStatuses = reconcileWcPullStatusesWithRegistered(await getWcPullStatuses('poll'), configuredSelection, wdraw, registered).statuses
    const pollRows = await db.setting.findMany({ where: { key: { in: [pollStatusesKey, pollDroppedKey] } } })
    // A CARRY NEVER WIDENS THE POLL'S FINGERPRINT. With a stored fingerprint it may keep it the same or narrow
    // it, because the position it hands over was earned by a read whose reach is at least the poll's current
    // list; but this run read only from its own recent cursor, so a status newly included since the poll last
    // earned its cursor (an old order it refused, whose webhook was missed) was NOT read back far enough.
    // Writing the wider fingerprint and the later cursor would hide that widening from the poll for good. So a
    // pending widening skips the carry entirely and the poll's own rewind runs.
    //
    // NO STORED FINGERPRINT = BOOTSTRAP CARRY (ACCEPTED LIMIT). The initial import now writes the fingerprint, so
    // the only installs without one are LEGACY ones, where webhooks used to move the poll cursor and nothing
    // recorded the selection it was earned under. There is nothing to compare, and the pre-existing behaviour
    // was already to move the cursor with no fingerprint, so a clean reconcile whose list covers the poll's
    // carries and records the poll's current list as the fingerprint. A widening that happened before this
    // point on such an install is not recoverable from the cursor; that limit predates this change.
    const storedPollList = parseStoredStatusList(pollRows.find((row) => row.key === pollStatusesKey)?.value)
    if (statusListCovers(statuses, pollStatuses) && (storedPollList === null || statusListCovers(storedPollList, pollStatuses))) {
      pollCarry = {
        statuses: pollStatuses,
        fingerprintAtStart: pollRows.find((row) => row.key === pollStatusesKey)?.value ?? null,
        droppedAtStart: pollRows.find((row) => row.key === pollDroppedKey)?.value ?? null,
      }
    } else if (statusListCovers(statuses, pollStatuses) && storedPollList !== null) {
      // The poll's selection WIDENED since it earned its cursor. A withdrawal status in the difference is recovered by the poll's own status-scoped
      // read (outage marker), so that case keeps the old behaviour: no carry.
      const withdrawalOfPoll = new Set([wdraw.submitted, wdraw.approved].map(normaliseWcOrderStatus))
      const newStatuses = pollStatuses.filter((status) => !storedPollList.includes(status))
      if (newStatuses.length > 0 && !newStatuses.some((status) => withdrawalOfPoll.has(status))) {
        const [pollCursorRow, progressRow, refusedRow] = await Promise.all([
          db.setting.findUnique({ where: { key: pollCursorKey } }),
          db.setting.findUnique({ where: { key: pollBackreadKey } }),
          db.setting.findUnique({ where: { key: WC_ORDER_ADMISSION_REFUSED_SINCE_KEY } }),
        ])
        const sortedNew = [...newStatuses].sort()
        let fromIso: string | null = pollCursorRow?.value ?? null
        const refusedMs = refusedRow?.value ? Date.parse(refusedRow.value) : NaN
        if (fromIso && Number.isFinite(refusedMs) && refusedMs < Date.parse(fromIso)) fromIso = refusedRow!.value
        // The progress row is tied to the poll fingerprint and cursor it was earned under and to the status set; any mismatch (or an unreadable row)
        // discards it and the back-read restarts from the poll cursor.
        const fingerprintNow = pollRows.find((row) => row.key === pollStatusesKey)?.value ?? null
        const parsedProgress = parseBackreadProgress(progressRow?.value)
        const progress = parsedProgress && JSON.stringify(parsedProgress.statuses) === JSON.stringify(sortedNew)
          && parsedProgress.fingerprint === fingerprintNow && parsedProgress.pollCursor === (pollCursorRow?.value ?? null) ? parsedProgress : null
        if (progress?.position && Number.isFinite(Date.parse(progress.position)) && (!fromIso || Date.parse(progress.position) > Date.parse(fromIso))) fromIso = progress.position
        pollBackread = {
          statuses: pollStatuses,
          newStatuses: sortedNew,
          fingerprintAtStart: pollRows.find((row) => row.key === pollStatusesKey)?.value ?? null,
          droppedAtStart: pollRows.find((row) => row.key === pollDroppedKey)?.value ?? null,
          fromIso,
          progress,
          pollCursorValue: pollCursorRow?.value ?? null,
        }
      }
    }
  }
  if (droppedWithdrawal.length > 0) {
    const lastWarnedAt = lastWithdrawalUnregisteredWarnAt.get(cursorKey) ?? 0
    if (Date.now() - lastWarnedAt >= WC_WITHDRAWAL_UNREGISTERED_WARN_INTERVAL_MS) {
      lastWithdrawalUnregisteredWarnAt.set(cursorKey, Date.now())
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_sync_withdrawal_status_unregistered',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce does not have the EU withdrawal status${droppedWithdrawal.length === 1 ? '' : 'es'} `
          + `${droppedWithdrawal.join(', ')} registered. The "EU Order Withdrawal Button" plugin (WebToffee) is not active on the store. `
          + `The ${mode === 'poll' ? 'order poll' : 'order reconciliation'} skips ${droppedWithdrawal.length === 1 ? 'that status' : 'those statuses'} and carries on, `
          + 'so customer withdrawal requests are not seen until the plugin is active.',
        metadata: { mode, cursorKey, droppedWithdrawalStatuses: droppedWithdrawal },
        resolveUser: false,
      }).catch(() => undefined)
    }
  }

  // After a transaction reset or on a fresh install, there is nothing local to
  // reconcile against. Ignore any stale cursor and force a full import.
  let lastSync = existingOrder ? (lastSyncSetting?.value || null) : null

  // A RECONCILE WITH NO CURSOR AFTER A FIRST LOAD DOES NOT WALK THE STORE'S WHOLE COMPLETED HISTORY.
  // The first load imports only OPEN orders and seeds the poll cursor, so the reconcile cursor can be absent while IMS already holds
  // orders. Reconcile always adds `completed` (order-status-filter.ts), so a null here read every completed order the store ever had
  // (and a single per-order error kept the cursor from ever being written, so it repeated hourly). When the first load recorded the
  // instant the opening stock was taken, nothing completed before it is this sweep's business: start there, less the usual cursor overlap.
  // No cutoff on record (an empty install) keeps the full walk.
  if (!lastSync && existingOrder && mode !== 'poll') {
    const openingStockCutoff = await readOpeningStockCutoff()
    if (openingStockCutoff) lastSync = wcPullCursorCandidate(openingStockCutoff.getTime())
  }

  // A WIDENED selection re-opens the window (o3d-tj6v r4). Anything the admission boundary turned
  // away is behind this cursor — a refusal does not advance it, but the next admitted delivery
  // does — and WooCommerce fires nothing when IMS's own setting changes. So when a status that was
  // not in the list the cursor was earned under is in it now, rewind to the earliest refusal we
  // have ever recorded. Bounded by that watermark rather than reaching back to the whole history,
  // and taken only on the run after the selection actually changed.
  //
  // The fingerprint records the RESOLVED list (what was actually asked of WooCommerce). A withdrawal
  // status coming back is NOT a selection widening and never rewinds the cursor: it is recovered by
  // the status-scoped read instead, so an ancient refusal watermark can never drag a withdrawal-only
  // change past the page-walk ceiling.
  const cursorStatuses = parseStoredStatusList(cursorStatusesSetting?.value)
  const withdrawalSlugs = new Set(
    [wdraw.submitted, wdraw.approved].map(normaliseWcOrderStatus).filter((slug) => slug && !configuredSelection.includes(slug)),
  )
  const selectionWidened = cursorStatuses !== null
    && statuses.some((status) => !cursorStatuses.includes(status) && !withdrawalSlugs.has(status))
  const refusedSinceMs = refusedSinceSetting?.value ? Date.parse(refusedSinceSetting.value) : NaN
  if (lastSync && selectionWidened && Number.isFinite(refusedSinceMs) && refusedSinceMs < Date.parse(lastSync)) {
    const previousCursor = lastSync
    lastSync = refusedSinceSetting!.value
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_sync_cursor_rewound',
      tag: 'sync',
      level: 'INFO',
      description: `The "Import order statuses" selection widened to ${statuses.join(', ')}, so the ${mode} sweep `
        + `re-reads WooCommerce from ${lastSync} — the earliest order the previous selection turned away. `
        + 'Orders that were skipped while their status was unselected are imported by this run.',
      metadata: { mode, cursorKey, previousStatuses: cursorStatuses, statuses, rewoundTo: lastSync, previousCursor },
      resolveUser: false,
    })
  }

  // RECOVERY READ. The outage marker is set and a withdrawal status is registered again: read the
  // orders currently in those statuses, with no modified-after, to an empty page, through the same
  // import path as the sweep below (withdrawal handling included). The set of orders sitting in a
  // withdrawal status is small, so the page ceiling is not a practical limit; if it is hit anyway the
  // run is refused loudly. KNOWN, ACCEPTED LIMIT: the read finds only orders still IN a withdrawal status. An order rejected back to
  // another status during the outage is fetched by the ordinary sweep through its new date_modified, and an approved one is still in
  // the withdrawn status when recovery runs. The marker is cleared only in the commit, which is reached only after this
  // read ended on an empty page with no error, so a failed read leaves it set and retries next run.
  const recoverySlugs = droppedSinceSetting ? statuses.filter((status) => withdrawalSlugs.has(status)) : []
  const recoveryDue = recoverySlugs.length > 0
  let recoveryComplete = false

  // Fetch orders page by page — ENDING ON AN EMPTY PAGE, not on `x-wp-totalpages` (o3d-xnwu).
  // `totalPages` is a header, and `readWcCountHeader` answers the caller's default of 1 for an
  // absent one; ending on it let a store that sends none truncate this sweep to 100 orders with no
  // error, after which the cursor below advanced past everything it had never asked for.
  // KEYSET PAGING ON MODIFICATION TIME (o3d-hqvrp.87), not offsets over `orderby=date`. The filter is `modified_after`, so the sort must be the
  // modification time too: with creation-date order and offset pages, an order that leaves the status set mid-walk shifts every later offset
  // by one and one order is skipped. Every request is `page=1` of `modified_after = <position>` ordered by `modified` ascending, and the
  // position moves to the last row's GMT modified time minus an overlap after each fully processed page. An order modified mid-run gets a
  // LATER modified time, beyond the position, and is read later; the overlap re-reads the boundary. Re-reading is idempotent (an order IMS
  // holds takes the update path), and an order already handled in this run at the same or a later modified time is not handled again.
  // `dates_are_gmt=true` with values sent as GMT WITHOUT a zone suffix: a Z-suffixed value is converted to site-local time and then compared
  // with the GMT column (the BST window shift #1026 backed out); the suffix-less GMT form is what the erasure sweep sends.
  // A page whose span is within the overlap cannot advance the position (a dense hour, or one modified second shared by a full page): that
  // window is then read by offset INSIDE (position, position + overlap), twice through, exhaustive by filter and independent of the sort.
  // THE ONLY PROOF OF AN ENDING stays an empty page (o3d-xnwu): a short page is never taken as the end by itself.
  const walkOrders = async (statusList: string[], modifiedAfter: string | null, opts: { maxPages?: number; stopAtMs?: number | null } = {}): Promise<{ endedOnEmptyPage: boolean; page: number; position: number | null }> => {
    const seenModified = new Map<number, number>()
    let position: number | null = modifiedAfter && Number.isFinite(Date.parse(modifiedAfter)) ? Date.parse(modifiedAfter) : null
    let win = null as { start: number; end: number; pass: 1 | 2; page: number; proof?: boolean } | null
    let pages = 0
    let endedOnEmptyPage = false
    // MONOTONICITY GUARD for a ceiling-stall advance: the proven position is only meaningful if the store really returned the rows ascending by
    // modified time. A store or plugin that overrides the order would make `position` run ahead of unread rows. Any row older than the running
    // maximum by more than the skew allowance (or with no readable modified time) marks the walk unordered, and the stall then stays an ERROR.
    let runningMax: number | null = null
    let observedAscending = true

    const handleOrder = async (order: WcFullOrder): Promise<void> => {
      // Normalised on both sides (o3d-tj6v r4). `getWithdrawalStatuses` already returns normalised
      // slugs, so a store reporting `wc-withdrawn` compared raw would miss the backstop that stops
      // a withdrawn order carrying on to the warehouse.
      const isWithdrawal = isWcStatus(order.status, wdraw.submitted) || isWcStatus(order.status, wdraw.approved)

      // o3d-e1yb: a withdrawal-status order that IMS has never seen must not be
      // imported first. importWcOrder would create it with the ordinary mapping
      // — PROCESSING — which auto-allocates stock and can queue its accounting
      // invoice, and only then would the withdrawal be applied. A failure in
      // between leaves a customer-withdrawn, paid order eligible for the WMS
      // sweep. Surface it instead; there is nothing to hold that we did not
      // just create.
      // Shared with both webhook topics, so the rule cannot drift between
      // ingestion paths.
      const { importWcOrderGuarded } = await import('./withdrawal')
      // PREAUTHORISED: this loop's orders came back from `?status=<statuses>` above, so the
      // selection has already been applied by WooCommerce itself. Re-judging them here would also
      // throw away the reconcile sweep's `completed` backstop and the withdrawal statuses the live
      // sweeps always carry, both of which are deliberately outside the operator's selection.
      const guarded = await importWcOrderGuarded(
        order,
        () => importWcOrder(order, { createAdmission: 'preauthorised-by-status-query' }),
      )
      if (guarded.outcome === 'skipped-withdrawal' || guarded.outcome === 'hand-linked') {
        result.skipped++
        return
      }
      if (guarded.outcome === 'unresolved') {
        // NOT a skip. A skip is a resolved decision and lets this run advance
        // its modified-after cursor, which would leave the order behind the
        // cursor and possibly never handled — and this poll is the backstop
        // for exactly the withdrawal whose webhook went missing.
        result.errors.push(
          `WooCommerce order #${order.number}: a withdrawal suppression could not be resolved; left for the next run`,
        )
        return
      }
      const importResult = guarded.result
      if (guarded.compensationFailed) {
        result.errors.push(
          `WooCommerce order #${order.number}: imported, but applying the customer's withdrawal FAILED — the order is live and withdrawn`,
        )
      }
      if (guarded.suppressionHandled) {
        // A withdrawal transition was just applied; do not sync this stale
        // ordinary status over it — that classifies as rejected-held and
        // invites an operator to release a live withdrawal.
        if (importResult.orderId) result.synced++
        else result.skipped++
        return
      }
      if (importResult.success) {
        // The backstop for a withdrawal whose webhook never arrived.
        // importWcOrder does NOT change an existing order's lifecycle status,
        // so on its own it can never apply one.
        //
        // Scoped to the withdrawal slugs ONLY. Calling this for ordinary
        // statuses would apply the mapped status through the full transition
        // bypass, dragging an order IMS had deliberately advanced to
        // ALLOCATED/PICKING/PACKING back to PROCESSING — the webhook path
        // suppresses status echoes for exactly that reason, and this path has
        // no equivalent.
        if (isWithdrawal) {
          try {
            const { syncWcOrderStatus } = await import('./order-status')
            const statusResult = await syncWcOrderStatus(order)
            if (!statusResult.success && statusResult.error) {
              result.errors.push(`syncWcOrderStatus #${order.id}: ${statusResult.error}`)
            }
          } catch (e) {
            result.errors.push(`syncWcOrderStatus #${order.id}: ${String(e)}`)
          }
        }
        // An order recorded as blocked or refused is NOT in IMS, so there is nothing for its refunds to attach to; the by-id drain imports it later.
        if (mode !== 'poll' && !importResult.skipped && !importResult.leftOut) {
          // The cursor below only advances on a clean run, and a refund list read only in part is
          // not clean: advancing past this order is what makes the missing refunds permanent, since
          // nothing here is re-driven by anything else. Recorded as an error so the cursor is HELD
          // and the next run re-reads this order from the first page (o3d-ecbj r5).
          const refundSweep = await syncRefundsForOrder(order.id)
          await rerunDeferredWcOrderDivergence(order)
          if (!refundSweep.complete) {
            result.errors.push(
              `syncRefundsForOrder #${order.id}: incomplete refund read — ${refundSweep.error ?? 'unknown error'}`,
            )
          }
        }
        if (importResult.orderId) result.synced++
        else result.skipped++
      } else {
        result.errors.push(`Order #${order.number}: ${importResult.error}`)
      }
    }

    const maxPages = opts.maxPages ?? MAX_WC_PAGE_WALK_PAGES
    while (pages < maxPages) {
      const params: Record<string, string> = {
        status: statusList.join(','),
        per_page: String(WC_ORDER_SWEEP_PAGE_SIZE),
        orderby: 'modified',
        order: 'asc',
        dates_are_gmt: 'true',
      }
      if (win) {
        params.modified_after = wcGmtParam(win.start)
        // The PROOF read is page 2 of the very query that just returned a short page 1: no upper bound, so it asks the same question.
        if (!win.proof) params.modified_before = wcGmtParam(win.end)
        params.page = String(win.page)
      } else {
        if (position !== null) params.modified_after = wcGmtParam(position)
        params.page = '1'
      }

      const { data, error } = await wcFetch('/orders', params)
      pages++
      if (error) { result.errors.push(error); break }
      const orders = data as WcFullOrder[]

      // THE ONLY PROOF OF AN ENDING (o3d-xnwu). Before any work, so it costs one request and imports nothing.
      if (orders.length === 0) {
        if (win) {
          if (win.proof) { endedOnEmptyPage = true; break }
          if (win.pass === 1) { win = { ...win, pass: 2, page: 1 }; continue }
          // Both passes read the whole window: resume just inside its upper edge (an order stamped exactly at `end` was excluded by the bound).
          position = win.end - 1000
          win = null
          continue
        }
        endedOnEmptyPage = true
        break
      }

      let lastModified: number | null = null
      for (const order of orders) {
        const modified = wcModifiedGmtMs(order)
        if (modified === null) observedAscending = false
        else if (runningMax !== null && modified < runningMax - WC_ORDER_SWEEP_KEYSET_OVERLAP_MS) observedAscending = false
        if (modified !== null && (runningMax === null || modified > runningMax)) runningMax = modified
        if (modified !== null && (lastModified === null || modified > lastModified)) lastModified = modified
        const before = seenModified.get(order.id)
        if (before !== undefined && modified !== null && modified <= before) continue
        if (modified !== null) seenModified.set(order.id, modified)
        else seenModified.set(order.id, Number.POSITIVE_INFINITY)
        await handleOrder(order)
      }

      if (win) {
        // A PROOF read that was not empty (a store serving fewer rows than asked for, or a row that shifted in): the exhaustive window read takes over.
        win = win.proof
          ? { start: win.start, end: win.start + WC_ORDER_SWEEP_KEYSET_OVERLAP_MS, pass: 1, page: 1 }
          : { ...win, page: win.page + 1 }
        continue
      }
      if (lastModified === null) {
        result.errors.push('The WooCommerce order sweep read a page whose orders carry no modified time, so it cannot advance safely')
        break
      }
      const candidate = lastModified - WC_ORDER_SWEEP_KEYSET_OVERLAP_MS
      if (position === null || candidate > position) {
        position = candidate
        // A back-read that has reached the point this run's own walk already covered (for the same statuses) has read everything it owed.
        if (opts.stopAtMs != null && position >= opts.stopAtMs && observedAscending) { endedOnEmptyPage = true; break }
      } else if (orders.length < WC_ORDER_SWEEP_PAGE_SIZE) {
        // The tail: a short page that cannot move the position. It is NOT taken as the end by itself (o3d-xnwu): page 2 of the same query must come back empty.
        win = { start: position, end: position + WC_ORDER_SWEEP_KEYSET_OVERLAP_MS, pass: 1, page: 2, proof: true }
      } else {
        // No progress by timestamp on a FULL page (a dense hour, or a block sharing one modified second): read the window (position, position + overlap)
        // by offset, exhaustively by filter.
        win = { start: position, end: position + WC_ORDER_SWEEP_KEYSET_OVERLAP_MS, pass: 1, page: 1 }
      }
    }
    // `position` is returned only when the rows were observed non-decreasing by modified (else null: no partial advance). It is the sweep's proven boundary: every order modified at or before it was read (the overlap already keeps it clear of the unread
    // tail, and of any run of orders sharing the last modified second). It is what a ceiling stall may carry the cursor to.
    return { endedOnEmptyPage, page: pages + 1, position: observedAscending ? position : null }
  }

  // WIDENING READ (reconcile only). The refusal rewind above only reaches back to an order IMS TURNED AWAY, and the cursor is past any order
  // in a newly selected status that was never sent to IMS at all (an unchanged order last modified before the cursor, e.g. before the
  // opening-stock cutoff the first load seeds the reconcile cursor at). So when the selection widens, read the newly added statuses with
  // no modified-after bound, to an empty page, through the same import path. That is one full-history read of those statuses only (the
  // cursor is not rewound, so `completed` history is not re-read), and it holds the cursor on failure exactly like the recovery read.
  const widenedReadSlugs = mode !== 'poll' && selectionWidened
    ? statuses.filter((status) => !cursorStatuses!.includes(status) && !withdrawalSlugs.has(status))
    : []
  if (widenedReadSlugs.length > 0) {
    const widened = await walkOrders(widenedReadSlugs, null)
    if (result.errors.length === 0 && !widened.endedOnEmptyPage) {
      result.errors.push(
        `The read of orders in the newly selected statuses ${widenedReadSlugs.join(', ')} did not reach an empty page within ${MAX_WC_PAGE_WALK_PAGES} pages, so the order reconciliation was refused.`,
      )
    }
  }
  // The recovery read runs first. If it fails, the sweep below does not run (the run is held either way).
  if (recoveryDue) {
    const recovery = await walkOrders(recoverySlugs, null)
    if (result.errors.length === 0 && !recovery.endedOnEmptyPage) {
      result.errors.push(
        `The read of orders in the withdrawal statuses ${recoverySlugs.join(', ')} did not reach an empty page within ${MAX_WC_PAGE_WALK_PAGES} pages, so the ${mode === 'poll' ? 'order poll' : 'order reconciliation'} was refused.`,
      )
    }
    recoveryComplete = result.errors.length === 0
  }
  const walked = result.errors.length === 0
    ? await walkOrders(statuses, lastSync)
    : { endedOnEmptyPage: false, page: 1, position: null as number | null }
  const { endedOnEmptyPage, page } = walked
  // A truncated read is a fetch error by another name, so it goes in `errors` and the cursor below
  // is held (o3d-xnwu). The `break` on a fetch error above pushed its own, so this only fires on a
  // clean walk that RAN OUT OF CEILING.
  //
  // Which is a STALL, and the same one product-sync has (round 3, Codex MEDIUM): this error holds
  // `cursorKey`, so the next sweep rebuilds the identical `modified_after` window and stops in the
  // identical place. Retrying is the failure, not the recovery, so the message says that and the
  // run escalates instead of leaving one line that reads as transient.
  //
  // RECOVERY. The walk is ordered by `modified` ascending, so when the ceiling is hit the proven boundary (`position`) is a sound place to
  // resume from: everything at or before it was read. The cursor is carried there (only if that is later than the stored cursor) and the run reports a
  // WARNING that the backlog is not finished; the next run continues from it. The position is only trusted when the rows were observed ascending by modified time. With no progress possible (a block of orders sharing one modified hour that
  // is wider than the ceiling, so the position never moved) nothing is advanced and the ERROR below stands.
  const ranOutOfCeiling = !endedOnEmptyPage && result.errors.length === 0
  let partialCursor: string | null = null
  if (ranOutOfCeiling) {
    partialCursor = wcPartialAdvanceCursor(walked.position, lastSyncSetting?.value, Date.parse(wcPullCursorCandidate(readStartedAtMs)))
    if (partialCursor) {
      const message = describeWcPageWalkCeilingPartialAdvance('order', cursorKey, partialCursor)
      result.warnings = [...(result.warnings ?? []), message]
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_sync_ceiling_partial_advance',
        tag: 'sync',
        level: 'WARNING',
        description: message,
        metadata: { mode, cursorKey, modifiedAfter: lastSync, advancedTo: partialCursor, pagesRead: page - 1, ceiling: MAX_WC_PAGE_WALK_PAGES },
        resolveUser: false,
      })
    } else {
      result.errors.push(describeWcPageWalkCeilingStall('order', cursorKey))
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_sync_ceiling_stall',
        tag: 'sync',
        level: 'ERROR',
        description: result.errors[result.errors.length - 1],
        metadata: { mode, cursorKey, modifiedAfter: lastSync, pagesRead: page - 1, ceiling: MAX_WC_PAGE_WALK_PAGES },
        resolveUser: false,
      })
    }
  }

  // BACK-READ OF NEWLY SELECTED STATUSES (reconcile only; GET reads and the ordinary import, no write to WooCommerce). It runs only after this run's
  // own read was clean and complete, and only when the poll's selection widened. Proven complete (an empty page) -> the carry below proceeds with the
  // widened fingerprint. Out of ceiling -> the proven position is saved and the next reconcile resumes there, so a window of any size is worked
  // through a ceiling at a time instead of stalling the first poll after webhooks stop. Anything else leaves the carry skipped, as before.
  if (pollBackread && result.errors.length === 0 && !partialCursor) {
    const pb = pollBackread
    const startMs = pb.fromIso ? Date.parse(pb.fromIso) : NaN
    // What THIS run already proved: its own walk read every status of its list (which covers the new ones) after `lastSync`, to an empty page.
    // `null` = no lower bound at all (a full read).
    const mainStartMs = lastSync ? Date.parse(lastSync) : null
    const carryNow = () => {
      pollCarry = { statuses: pb.statuses, fingerprintAtStart: pb.fingerprintAtStart, droppedAtStart: pb.droppedAtStart }
      backreadFinished = true
    }
    const base = { statuses: pb.newStatuses, fingerprint: pb.fingerprintAtStart, pollCursor: pb.pollCursorValue }
    const stalledAtMs = pb.progress?.stalledAt ? Date.parse(pb.progress.stalledAt) : NaN
    if (mainStartMs === null || (Number.isFinite(startMs) && Number.isFinite(mainStartMs) && startMs >= mainStartMs)) {
      carryNow() // nothing left to read that this run did not read
    } else if (Number.isFinite(stalledAtMs) && Date.now() - stalledAtMs < WC_BACKREAD_STALL_BACKOFF_MS) {
      // Backed off after a stall: no walk (it would repeat the same one); the progress row stays as it was. Once escalated the warning stays on every run.
      const attempts = (pb.progress?.stalls ?? 0) + (pb.progress?.failures ?? 0)
      if (attempts >= WC_BACKREAD_ESCALATE_AFTER) result.warnings = [...(result.warnings ?? []), `The back-read of the newly selected order status${pb.newStatuses.length === 1 ? '' : 'es'} ${pb.newStatuses.join(', ')} has not completed after ${attempts} attempts, so the poll's position is still not carried. It is retried on the next reconciliation; see the wc_order_sync_backread_stall / wc_order_sync_backread_failed entries in the activity log.`]
    } else {
      const errorsBefore = result.errors.length
      // The back-read is a SIDE read: whatever it reports is kept apart, so it can never hold the reconcile's own cursor, fingerprint or liveness stamp.
      let back: { endedOnEmptyPage: boolean; page: number; position: number | null } = { endedOnEmptyPage: false, page: 1, position: null }
      try {
        back = await walkOrders(pb.newStatuses, pb.fromIso, { maxPages: Math.min(MAX_WC_PAGE_WALK_PAGES, WC_BACKREAD_PAGE_BUDGET), stopAtMs: Number.isFinite(mainStartMs) ? mainStartMs : null })
      } catch (error) {
        // An exception inside the side read is a back-read failure (counted and reported below), never a reason to lose the reconcile's own commit.
        result.errors.push(`an exception: ${String(error)}`) // taken back out just below, with the rest of the back-read's errors
      }
      const backErrors = result.errors.splice(errorsBefore)
      const names = `${pb.newStatuses.join(', ')}`
      const prior = pb.progress
      const raise = async (action: string, message: string, count: number, level: 'INFO' | 'WARNING', extra: Record<string, unknown> = {}) => {
        if (level === 'WARNING' && count >= WC_BACKREAD_ESCALATE_AFTER) result.warnings = [...(result.warnings ?? []), message]
        await logActivity({ entityType: 'SYNC', action, tag: 'sync', level, description: message, metadata: { mode, cursorKey, newStatuses: pb.newStatuses, from: pb.fromIso, ...extra }, resolveUser: false })
      }
      if (backErrors.length > 0) {
        const failures = (prior?.failures ?? 0) + 1
        backreadProgressToSave = { ...base, ...(prior?.position ? { position: prior.position } : {}), stalls: prior?.stalls ?? 0, failures }
        await raise('wc_order_sync_backread_failed', `The back-read of the newly selected order status${pb.newStatuses.length === 1 ? '' : 'es'} ${names} failed (${backErrors[0]}), so the poll's position was not carried yet; the reconciliation itself is unaffected and the back-read is tried again next run (${failures} failed in a row).`, failures + (prior?.stalls ?? 0), 'WARNING', { errors: backErrors.slice(0, 5) })
      } else if (back.endedOnEmptyPage) {
        carryNow()
      } else if (back.position !== null && (!Number.isFinite(startMs) || back.position > startMs)) {
        const to = new Date(back.position).toISOString()
        backreadProgressToSave = { ...base, position: to, stalls: prior?.stalls ?? 0, failures: prior?.failures ?? 0 }
        await raise('wc_order_sync_backread_partial', `The back-read of the newly selected order status${pb.newStatuses.length === 1 ? '' : 'es'} ${names} used up its page budget for this run; it continues from ${to} on the next reconciliation, and the poll's position is carried once it completes.`, 0, 'INFO', { to })
      } else {
        const stalls = (prior?.stalls ?? 0) + 1
        backreadProgressToSave = { ...base, ...(prior?.position ? { position: prior.position } : {}), stalls, failures: prior?.failures ?? 0, stalledAt: new Date().toISOString() }
        await raise('wc_order_sync_backread_stall', `The back-read of the newly selected order status${pb.newStatuses.length === 1 ? '' : 'es'} ${names} made no progress within its page budget (more orders share one modified hour than the budget covers, or the store did not return orders oldest-modified first), so the poll's position was not carried. It is not retried for 20 hours, so the next daily reconciliation tries again (${stalls} stall${stalls === 1 ? '' : 's'} so far). Until it completes the poll keeps its own position and does its own widening rewind; to close it sooner, turn off webhook-primary mode for one poll run.`, stalls + (prior?.failures ?? 0), 'WARNING')
      }
    }
  }

  // Only advance the cursor after a fully clean run. Advancing after a fetch
  // or import error can permanently skip remote changes older than now.
  if (result.errors.length === 0) {
    const now = new Date().toISOString()
    const cursorCandidate = partialCursor ?? wcPullCursorCandidate(readStartedAtMs)
    const fingerprint = JSON.stringify([...statuses].sort())
    // THE COMMIT IS CONDITIONAL ON THE STATE THIS RUN STARTED FROM. Two sweeps can overlap on one
    // cursor (a manual reconcile and the scheduled one). A slow run that read the full fingerprint
    // and then commits AFTER a narrowed run would restore the full fingerprint while the outage
    // marker the narrowed run wrote stays: the plugin coming back would then look like no widening
    // and nothing would rewind. So the commit takes a transaction-scoped advisory lock on this
    // cursor, re-reads the fingerprint and the outage marker, and writes
    // NOTHING unless both are what this run read at its start. A superseded run costs one
    // re-fetch next time; it never writes a stale fact.
    //
    // The CURSOR VALUE is deliberately not compared: a concurrent sweep advances it, and comparing it
    // would make nearly every overlap look superseded (webhooks never write it). The fingerprint and the marker are never excluded: a concurrent sweep that narrowed
    // the list or set/cleared the marker is always caught by them.
    // CARRY A RECONCILE'S POSITION TO THE POLL CURSOR (see `pollCarry` above). In webhook-primary mode only the
    // reconcile runs, and webhooks no longer move the poll cursor, so without this the first poll after a long
    // spell could need more pages than the walk ceiling and never advance. A clean reconcile has read
    // everything the poll would IF its status list contains the poll's (it adds `completed`). The poll cursor
    // takes the same read-start position (atomic max) TOGETHER WITH the poll's fingerprint and outage
    // marker, in the same locked transaction: a cursor and the selection it was earned under are one fact,
    // so a later widening is detected against it. A narrower list proves nothing: no carry.
    const committed = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${cursorKey}))`
      const current = await tx.setting.findMany({ where: { key: { in: [cursorStatusesKey, droppedSinceKey] } } })
      const valueOf = (key: string): string | null => current.find((row) => row.key === key)?.value ?? null
      if (
        valueOf(cursorStatusesKey) !== (cursorStatusesSetting?.value ?? null)
        || valueOf(droppedSinceKey) !== (droppedSinceSetting?.value ?? null)
      ) return false
      // READ-START cursor, never commit time, and never behind what is stored (only sweeps write it).
      // A rewind (selection widening, refusal watermark) lowers only where THIS run read from.
      await advancePullCursor(tx, cursorKey, cursorCandidate)
      // A PARTIAL advance (ceiling recovery) never carries: it proves only the position it reached, not a whole read.
      if (pollCarry && !partialCursor) {
        // Fixed lock order (reconcile key, then poll key) so two carries/polls cannot deadlock. SKIPPED, never
        // half-applied, if a concurrent poll commit changed the poll's fingerprint or marker since this run began.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pollCursorKey}))`
        const pollNow = await tx.setting.findMany({ where: { key: { in: [pollStatusesKey, pollDroppedKey] } } })
        const pollValue = (key: string): string | null => pollNow.find((row) => row.key === key)?.value ?? null
        if (pollValue(pollStatusesKey) === pollCarry.fingerprintAtStart && pollValue(pollDroppedKey) === pollCarry.droppedAtStart) {
          await advancePullCursor(tx, pollCursorKey, cursorCandidate)
          // The carry closes any pending widening, so a saved back-read progress row is no longer meaningful.
          await tx.setting.deleteMany({ where: { key: pollBackreadKey } })
          const pollFingerprint = JSON.stringify([...pollCarry.statuses].sort())
          await tx.setting.upsert({
            where: { key: pollStatusesKey },
            create: { key: pollStatusesKey, value: pollFingerprint },
            update: { value: pollFingerprint },
          })
          // The outage marker as the poll itself would set it: set (keeping its first value) while a withdrawal
          // status is dropped. Never cleared here: only the poll's own recovery read clears it.
          if (droppedWithdrawal.length > 0) {
            const markerValue = pollCarry.droppedAtStart ?? now
            await tx.setting.upsert({
              where: { key: pollDroppedKey },
              create: { key: pollDroppedKey, value: markerValue },
              update: { value: markerValue },
            })
          }
        }
      }
      if (backreadProgressToSave && !backreadFinished) {
        const progressValue = JSON.stringify(backreadProgressToSave)
        await tx.setting.upsert({ where: { key: pollBackreadKey }, create: { key: pollBackreadKey, value: progressValue }, update: { value: progressValue } })
      }
      // Written WITH the cursor, in one transaction: a cursor and the selection it was earned
      // under are one fact, and a cursor advanced without its fingerprint would make the next
      // widening undetectable.
      await tx.setting.upsert({
        where: { key: cursorStatusesKey },
        create: { key: cursorStatusesKey, value: fingerprint },
        update: { value: fingerprint },
      })
      // Outage bookkeeping, in the same transaction for the same reason. While a withdrawal status is
      // dropped the marker is set (keeping its first value); it is cleared only when this run's
      // recovery read ended cleanly on an empty page.
      if (droppedWithdrawal.length > 0) {
        const markerValue = droppedSinceSetting?.value ?? now
        await tx.setting.upsert({
          where: { key: droppedSinceKey },
          create: { key: droppedSinceKey, value: markerValue },
          update: { value: markerValue },
        })
      } else if (droppedSinceSetting && recoveryComplete) {
        await tx.setting.deleteMany({ where: { key: droppedSinceKey } })
      }
      // The sweep's LAST-SUCCESS stamp (read-sync liveness), in the SAME transaction as the cursor: it
      // exists only because this branch is reached - the walk ended on an empty page with no error -
      // so a sweep that failed, or ran out of ceiling, or fetched nothing because of an error, can
      // never advance it. It is a separate stamp from the cursor so liveness is an explicit fact, not
      // inferred from a value that rewinds and is held on errors. A clean sweep that found no new orders reaches here and counts.
      // A partial advance (ceiling recovery) is NOT a finished sweep, so it does not stamp liveness.
      if (!partialCursor) {
        await tx.setting.upsert({
          where: { key: WC_ORDER_SWEEP_LAST_SUCCESS_SETTING },
          create: { key: WC_ORDER_SWEEP_LAST_SUCCESS_SETTING, value: now },
          update: { value: now },
        })
      }
      return true
    })
    if (!committed) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_sync_superseded',
        tag: 'sync',
        level: 'INFO',
        description: `The ${mode} sweep finished, but another sweep of the same orders committed first, so this run left the sweep position unchanged. The next run re-reads from the true position.`,
        metadata: { mode, cursorKey },
        resolveUser: false,
      }).catch(() => undefined)
    }
  }

  // Comparisons deferred for an unrecorded refund are resolved here in EVERY mode, the ordinary poll included (it sweeps no refunds): the deferral is a durable row, so this is a retry that survives a restart.
  // It runs AFTER the cursor commit, never before: each live read is a WooCommerce request, and a slow or hung one must not stand between a finished walk and its cursor. It has its own wall-clock budget
  // (under the proxy's 60 s read timeout), never throws and never holds the cursor.
  const drained = await drainDeferredWcOrderDivergences()
  // The drain never throws and never holds the cursor, but a failure of its own is reported here instead of only in the server log (o3d-hu8g9 LOW 5): a warning, not an error (the run's work committed). The wc-reconcile cron outcome reads it.
  noteDrainOutcome(result, drained)

  if (result.synced > 0) {
    await logActivity({
      entityType: 'SYNC',
      action: 'order_sync',
      tag: 'sync',
      level: 'INFO',
      description: `WC order ${mode === 'poll' ? 'poll' : 'reconciliation'}: ${result.synced} imported, ${result.skipped} skipped, ${result.errors.length} errors`,
      resolveUser: false,
    })
  }

  return result
}
