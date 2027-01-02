'use client'

import { goodsCameBackValue, initialReturnWarehouseId, REFUND_GOODS_QUESTION, refundRefusalNeedsReload, returnQuestionRefusal, returnWarehouseToSend, type GoodsCameBackAnswer } from '@/lib/domain/sales/refund-return-question'
import { isQuarantineWarehouseType } from '@/lib/domain/inventory/quarantine-warehouse-type'
import { useState, useTransition, useCallback, useEffect, useRef, type ComponentProps } from 'react'
import { useRenderSync, useResyncedState } from '@/lib/react/use-render-sync'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Package, Truck, PackageCheck, Ban, Undo2, ChevronDown, ChevronRight, Loader2, FileText, Mail, Copy, Trash2, ExternalLink, CreditCard, Pencil, Settings2, Warehouse, AlertTriangle, Clock, EllipsisVertical, ArrowRightLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { WmsOrderStatusChip } from '@/components/sales/wms-order-status-chip'
import { DeleteSyncedDocument } from '@/components/accounting/delete-synced-document'
import type { DocumentDeleteUiState } from '@/lib/domain/accounting/document-delete-service'
import type { WmsOrderStatusView } from '@/app/actions/wms-order-status'
import { WmsOrderPushChip } from '@/components/sales/wms-order-push-chip'
import type { WmsOrderPushStateView } from '@/app/actions/wms-order-push'
import { MergeCandidateBadge } from '@/components/sales/merge-candidate-badge'
import { MergeHoldBadge } from '@/components/sales/merge-hold-badge'
import { ShopRefundBadge } from '@/components/sales/shop-refund-badge'
import type { ShopRefundBadgeView } from '@/app/actions/shop-refund-tasks'
import type { MergeCandidateBadgeView, MergeHoldBadgeView } from '@/app/actions/wms-merge-candidates'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import {
  updateSalesOrderStatus, markSalesOrderShipped, createRefund, retryRefundAccounting, deleteSalesOrder,
  updateSalesOrderNotes, updateSalesOrderAddressesAndNotes, generateInvoiceNumber,
  addPayment, deletePayment, reverseLedgerPayment, releaseWithdrawalHold, closeOrderWithoutRefund, previewReturnExchange,
  type ReturnExchangeOffer, type ReturnExchangePreview, type SoDetail, type SoStatus,
} from '@/app/actions/sales'
import { sendSalesOrderEmail, sendInvoiceEmail } from '@/app/actions/email'
import { convertQuoteToOrder, sendQuoteEmail } from '@/app/actions/sales-quotes'
import { deleteRefund, getRefundDeleteEligibility, type RefundDeleteEligibility } from '@/app/actions/refund-delete'
import {
  autoAllocateOrder, getOrderAllocations, getOrderShipments,
  deallocateOrder, confirmAllocations, updateAllocation, addAllocation,
  discardCancelledOrderShipments, reopenShipmentForRepackAction,
  updateShipmentStatus, updateShipmentTracking,
  type AllocationRow, type FulfillmentRequirementRow, type ShipmentRow,
} from '@/app/actions/allocation'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { RejectedAccountingDocumentUpdateWarning } from '@/lib/domain/accounting/rejected-sync-warnings'
import type { ProductType } from '@/app/generated/prisma/client'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'
import { allocationUnitsInShipments, calculateClientCoverageByLine, freeStockByWarehouse, NOTHING_LEFT_TO_SHIP_REASON, nothingLeftToShip, shortLineStatuses, stockShortageChips } from '@/lib/domain/sales/allocation-shortage'
import { returnedUnitsOfLine, shippedUnitsOfLine } from '@/lib/domain/sales/order-line-units'
import { refundableUnits, refundedUnitsOfLine, refundQtyProblems } from '@/lib/domain/sales/refund-line-refundable'
import { taxRateLabel } from '@/lib/tax/tax-rate-label'
import { ShortLineBadge, SHORT_TONE_CLASS } from '@/components/sales/short-line-badge'
import { OrderCostFigures } from '@/components/sales/order-cost-figures'
import { resolveSalesOrderDeleteBlock } from '@/lib/domain/sales/order-delete-affordance'
import { SHOP_DESYNC_WARNING, resolveSalesOrderEditBlock, resolveSalesOrderEditScope } from '@/lib/domain/sales/order-edit-affordance'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import { exchangeDifference, exchangeDifferenceLabel, exchangeLineBadge, buildExchangeCatalogue } from '@/lib/domain/sales/return-exchange'
import { SoFormDialog } from '../so-form'
import { ShipParcelFields } from '@/components/sales/ship-parcel-fields'
import { matchCarrier, orderTrackingEntries, parcelLabel, trackingNumbers } from '@/lib/domain/sales/shipment-display'
import { COMPLETED_NOTICE, COMPLETED_ORDERS_HREF, completeHint } from '@/lib/domain/sales/complete-order-text'
import { cloneRefusal } from '@/lib/domain/sales/clone-order'
import { BookArrivalDialog } from '@/components/returns/book-arrival-dialog'
import { CompletedOrderLeftoversPanel } from './completed-order-leftovers-panel'
import { PeggedBadge, SoPegsCard } from '@/components/sales/so-pegs-card'
import { LineCustomerWording } from '@/components/sales/line-customer-wording'
import { isEnglishOrderLanguage } from '@/lib/domain/sales/line-wording'
import { orderLanguageName } from '@/lib/domain/sales/order-language-name'
import type { SalesOrderPegRow } from '@/app/actions/pegging'
import { summariseFulfilment, canMarkShipped, canRefundOrder, markShippedConfirmText, FINISH_WITHDRAWAL_REFUSAL, NOTHING_TO_ALLOCATE_NOTICE, showWithdrawalHold } from '@/lib/domain/sales/fulfilment-summary'
import { WAITING_REFUND_REFUSAL } from '@/lib/domain/sales/waiting-refund-text'
import { nextStatusActions } from '@/lib/domain/sales/status-flow'
import { orderPackingSlipAvailable, packingSlipUrl } from '@/lib/domain/sales/packing-slip-scope'
import { repackControlsFor } from '@/lib/domain/sales/repack-recovery-affordance'
import type { ReturnReason } from '@/app/actions/return-reasons'
import { previewRefundSplit, refundSplitText } from '@/lib/domain/sales/refund-split-text'
import { buildRefundRequest, creditAmounts, creditNoteAmounts, allUnitsBeingRefunded, amountLeftNotice, salesOrderMoneyView, type MoneyViewOrder } from '@/lib/domain/sales/sales-order-money-view'
import { refundResultNotice } from '@/lib/domain/sales/refund-result-notice'
import { ProductLink } from '@/components/inventory/product-link'
import { ProductThumb } from '@/components/inventory/product-thumb'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { assertPaymentRegistrationNeverExistedAction } from '@/app/actions/payment-registration-assertion'
import { hasPermission } from '@/lib/permissions'
import { formatMoney, formatMoneyDecimalString } from '@/lib/utils'
import { getTrackingUrl } from '@/lib/tracking'
import { countryName, formatCountryDisplay } from '@/lib/countries'
import { businessDateYmd } from '@/lib/business-date'
import { defaultWarehouseId as pickDefaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'
import { StatusBadge } from '@/components/ui/status-badge'
import { statusSpec, TONE_CLASSES } from '@/lib/ui/status'
import { AwaitingPaymentBadge, AWAITING_PAYMENT_HINT } from '@/components/sales/awaiting-payment-badge'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { useToast } from '@/components/ui/toast'
import { errorSentence } from '@/lib/ui/error-sentence'
import { LINE_CARDS, TOUCH, TOUCH_LINK } from '@/components/sales/so-detail-layout'
import { ShipmentOptionsMenu } from '@/components/sales/shipment-options-menu'

type WarehouseInfo = { id: string; code: string; name: string; type?: string; isDefault?: boolean }

type AllocationPanelLine = {
  id: string
  productId: string | null
  sku: string
  description: string
  imageUrl: string | null
  productType: ProductType | null
  oversellAllowed: boolean
  qty: number
}
type Props = {
  order: SoDetail
  warehouses: WarehouseInfo[]
  /** The active configured return reasons the refund dialog offers. */
  returnReasons?: ReturnReason[]
  /** Switch return_condition_check_enabled: the refund dialog asks for the returned items' condition, and quarantine warehouses take no allocation. */
  returnConditionCheckEnabled?: boolean
  /** The warehouses the allocator would use for this order. */
  allocatableWarehouseIds: string[]
  /** Switch refund_returns_in_transit_enabled: a refund restocks nothing, so the dialog asks no condition and offers no quarantine warehouse. */
  returnsInTransitEnabled?: boolean
  currencies: CurrencyRow[]
  externalOrderLinks?: Array<{ label: string; url: string }>
  wmsOrderStatus?: WmsOrderStatusView | null
  wmsPushState?: WmsOrderPushStateView | null
  mergeCandidate?: MergeCandidateBadgeView | null
  mergeHold?: MergeHoldBadgeView | null
  shopRefundDue?: ShopRefundBadgeView | null
  stockLevels: Record<string, Record<string, StockLevelEntry>>
  initialAllocations: AllocationRow[]
  initialShipments: ShipmentRow[]
  fulfillmentRequirements: FulfillmentRequirementRow[]
  carriers: string[]
  deliveryTrackingEnabled: boolean
  accountingAvailable: boolean
  accountingInvoiceUrlTemplate: string
  accountingSyncEnabled: boolean
  currentUserRole: string
  rejectedAccountingSyncs: RejectedAccountingDocumentUpdateWarning[]
  /** audit-H2: order is fully paid but its trigger won't auto-generate an invoice. */
  paidWithoutInvoice: boolean
  /** The Settings switch behind Send quote (sales_quote_email_enabled). Off: a quote offers a PDF download only. */
  quoteEmailEnabled?: boolean
  /** The catalogue the Edit order dialog needs; loaded by the page only for a DRAFT (the only status that can be edited). */
  editForm?: Omit<ComponentProps<typeof SoFormDialog>, 'order' | 'onClose' | 'warehouses' | 'currencies'>
  /** Whether the refund dialog may record an exchange for this order (null for a person who cannot refund). */
  exchangeOffer?: ReturnExchangeOffer | null
  /** o3d-ngmt.21: whether to offer deleting the synced invoice, or why not. Undefined = nothing to show. */
  invoiceDeleteState?: DocumentDeleteUiState
  /** SO-to-PO pegging: this order's live pegs. */
  pegs?: SalesOrderPegRow[]
}

type ErrorArea = 'header' | 'invoice' | 'invoice-dialog' | 'refunds'

// Workflow buttons come from the shared flow (lib/domain/sales/status-flow.ts), which the list's bulk Advance also reads.
const STATUS_ACTION_ICON: Partial<Record<SoStatus, typeof Truck>> = { PROCESSING: Package, ALLOCATED: Package, COMPLETED: PackageCheck, DELIVERED: PackageCheck }

// Optional columns for the line items table
type OptCol = 'cogs' | 'margin' | 'marginPct' | 'qtyOnHand' | 'qtyReturned' | 'qtyCancelled' | 'qtyShipped'
const OPT_COLUMNS: { key: OptCol; label: string }[] = [
  { key: 'cogs', label: 'COGS' },
  { key: 'margin', label: 'Margin' },
  { key: 'marginPct', label: 'Margin %' },
  { key: 'qtyOnHand', label: 'Qty on Hand' },
  { key: 'qtyReturned', label: 'Qty Returned' },
  { key: 'qtyCancelled', label: 'Qty Cancelled' },
  { key: 'qtyShipped', label: 'Qty Shipped' },
]

const ACCOUNTING_SYNC_TYPE_LABEL: Record<RejectedAccountingDocumentUpdateWarning['type'], string> = {
  SALES_INVOICE_UPDATE: 'sales invoice update',
  PURCHASE_INVOICE_UPDATE: 'purchase invoice update',
}

/** The order as the money view reads it: the amounts as stored, on the basis they are stored in (SoRow.amountsIncludeVat). */
function moneyViewOrderOf(so: SoDetail): MoneyViewOrder & { fxRateToBase: number; currencyMinorUnits: number; priorRefundLines: SoDetail['refunds'][number]['lines']; discount: { amount: number; amountsIncludeVat: boolean; split?: SoDetail['discountTaxSplit'] }; lines: (SoDetail['lines'][number])[] } {
  return {
    pricesIncludeVat: so.amountsIncludeVat,
    taxRatePercent: so.taxRatePercent,
    subtotalForeign: so.subtotalForeign,
    discountAmount: so.discountAmount,
    shippingForeign: so.shippingForeign,
    taxForeign: so.taxForeign,
    totalForeign: so.totalForeign,
    storeCreditForeign: so.storeCreditForeign,
    fxRateToBase: so.fxRateToBase,
    currencyMinorUnits: so.currencyMinorUnits,
    priorRefundLines: so.refunds.flatMap((r) => r.lines),
    discount: { amount: so.discountAmount, amountsIncludeVat: so.amountsIncludeVat, split: so.discountTaxSplit },
    lines: so.lines,
  }
}

// ---------------------------------------------------------------------------
// Refund dialog
// ---------------------------------------------------------------------------
function RefundDialog({ order, warehouses, returnReasons, sym, exchangeOffer, conditionCheck = false, onClose }: { order: SoDetail; warehouses: WarehouseInfo[]; returnReasons: ReturnReason[]; sym: string; exchangeOffer: ReturnExchangeOffer | null; conditionCheck?: boolean; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [reason, setReason] = useState('')
  const [returnReasonId, setReturnReasonId] = useState('')
  // Nothing has shipped yet (the only orders that can take an exchange): there is no stock to return, and the server refuses a return warehouse before the order has shipped.
  // A PARTLY shipped order preselects no warehouse either: the operator first answers whether the goods came back.
  const partlyShipped = order.partlyShipped === true
  const startWarehouseId = () => initialReturnWarehouseId({ partlyShipped, anyShipped: order.shipmentStatuses.includes('SHIPPED'), defaultWarehouseId: pickDefaultWarehouseId(conditionCheck ? warehouses.filter((w) => !isQuarantineWarehouseType(w.type)) : warehouses) ?? '' })
  const [returnWhId, setReturnWhId] = useState(startWarehouseId)
  const [goodsCameBack, setGoodsCameBack] = useState<GoodsCameBackAnswer>('')
  // Only when the order's shipped state itself changed (fresh data after a shipment): a background refresh keeps what was entered.
  useRenderSync([partlyShipped], () => { setReturnWhId(startWarehouseId()); setGoodsCameBack('') })
  const askWarehouse = !partlyShipped || goodsCameBack === 'yes'
  // Switch return_condition_check_enabled: the returned items' condition; unsellable goes to a quarantine warehouse.
  const [returnCondition, setReturnCondition] = useState<'' | 'SELLABLE' | 'UNSELLABLE'>('')
  const conditionWarehouses = conditionCheck && returnCondition ? warehouses.filter((w) => isQuarantineWarehouseType(w.type) === (returnCondition === 'UNSELLABLE')) : warehouses
  const [refundLines, setRefundLines] = useState(order.lines.map((l) => ({ ...l, qtyRefund: 0 })))
  const toast = useToast()
  const [error, setError] = useState('')
  const [warning, setWarning] = useState('')
  // What is shown is what is sent and what the credit note posts: the line's stored NET pro rata, plus the VAT the ledger adds at the line's own rate.
  const moneyOrder = moneyViewOrderOf(order)
  // The shipping charge is offered whenever some of it is left to refund. Whether it goes back is the operator's decision: it is never ticked for them.
  const shippingLeft = order.refundShippingLeft ?? 0
  const amountLeft = order.refundAmountLeft ?? 0
  const [refundShipping, setRefundShipping] = useState(false)
  const selections = refundLines.map((l) => ({ lineId: l.id, qty: l.qtyRefund }))
  const [exchangeOn, setExchangeOn] = useState(false)
  // With an exchange the difference is worked out from the credit note's own figure, so no closing figure is shown (as the server).
  const request = buildRefundRequest({ ...moneyOrder, closing: exchangeOn ? null : order.refundClosing }, selections, refundShipping ? shippingLeft : 0)
  const totalRefund = request.total
  const shippingUnticked = shippingLeft > 0 && !refundShipping && allUnitsBeingRefunded(order.lines, moneyOrder.priorRefundLines, selections)
  const leftNotice = amountLeft > 0 ? amountLeftNotice({ lines: order.lines, priorRefundLines: moneyOrder.priorRefundLines, amountLeft, shippingLeft }) : ''
  // A refund of the shipping charge alone brings no goods back: nothing about a return is asked or sent.
  const noUnits = refundShipping && !refundLines.some((l) => l.qtyRefund > 0)
  // Paid partly with store credit: money goes back first, up to what was paid, and the rest as store credit. Never more in money.
  const moneySplit = order.refundMoney && order.refundMoney.creditForeign > 0 ? previewRefundSplit(totalRefund.gross, order.refundMoney.moneyLeftForeign) : null
  // EXCHANGE: replacement items recorded with the return (only when the order page offered it).
  const exchangeOffered = exchangeOffer?.offered === true
  const [exchangeLines, setExchangeLines] = useState<Array<{ productId: string; sku: string; name: string; qty: number; unitPrice: number }>>([])
  const [exchangeSearch, setExchangeSearch] = useState('')
  const [exchangePreview, setExchangePreview] = useState<ReturnExchangePreview | null>(null)
  const [exchangeAcknowledged, setExchangeAcknowledged] = useState(false)
  // Set when the server refused because the order carries a live credit note for a removed payment: the operator may confirm this refund is not that money.
  const [removalNoteConflict, setRemovalNoteConflict] = useState(false)
  const [removalNoteAcknowledged, setRemovalNoteAcknowledged] = useState(false)
  const exchangePayload = exchangeLines.map((l) => ({ productId: l.productId, qty: l.qty, unitPriceForeign: l.unitPrice }))
  const exchangePayloadKey = JSON.stringify(exchangePayload)
  const exchangePricable = exchangeOn && exchangePayload.length > 0 && !exchangePayload.some((l) => !(l.qty > 0))
  // Nothing to price (exchange off, no lines, or a line without a quantity): drop the stale preview in the same render.
  useRenderSync([exchangePricable], () => { if (!exchangePricable) setExchangePreview(null) })
  useEffect(() => {
    if (!exchangePricable) return
    let cancelled = false
    const timer = setTimeout(() => { previewReturnExchange(order.id, exchangePayload).then((result) => { if (!cancelled) setExchangePreview(result) }).catch(() => { if (!cancelled) setExchangePreview({ success: false, error: 'The replacement could not be priced just now.' }) }) }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
    // exchangePayloadKey stands for exchangePayload's content
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exchangePricable, exchangePayloadKey, order.id])
  const difference = exchangeOn && exchangePreview?.success && exchangePreview.replacementGross != null
    ? exchangeDifference({ replacementGross: exchangePreview.replacementGross, creditNoteGross: totalRefund.gross })
    : null
  // The replacement search runs on the server (debounced, two characters or more), so the order page never loads the catalogue. The
  // same rules as before apply: sellable stocked products, each starting at its price on this order's basis.
  const exchangePicker = useProductPickerSearch('exchange', exchangeSearch.trim().length < 2 ? '' : exchangeSearch, { limit: 8, excludeIds: exchangeLines.map((l) => l.productId) })
  const exchangeMatches = buildExchangeCatalogue(exchangePicker.results, { pricesIncludeVat: order.pricesIncludeVat, taxRatePercent: order.taxRatePercent, fxRateToBase: order.fxRateToBase })
    .filter((p) => !exchangeLines.some((l) => l.productId === p.id))
  const refundRoom = new Map(order.lines.map((l) => [l.id, refundableUnits(l.qty, refundedUnitsOfLine(l.id, order.refunds))]))
  // `warning` is set only after the refund was recorded.
  const qtyProblems = refundQtyProblems({ recorded: Boolean(warning), lines: refundLines, refunds: order.refunds })
  function handleConfirm() {
    setError('')
    setWarning('')
    const firstProblem = qtyProblems.values().next().value
    if (firstProblem) { setError(firstProblem); return }
    const toRefund = refundLines.filter((l) => l.qtyRefund > 0)
    if (!toRefund.length && !(refundShipping && shippingLeft > 0)) { setError('Select at least one line'); return }
    if (!reason.trim()) { setError('Reason is required'); return }
    const warehouseId = noUnits ? undefined : returnWarehouseToSend({ partlyShipped, answer: goodsCameBack, returnWarehouseId: returnWhId })
    const questionRefusal = noUnits ? null : returnQuestionRefusal({ partlyShipped, goodsCameBack: goodsCameBackValue(goodsCameBack), returnWarehouseId: warehouseId })
    if (questionRefusal) { setError(questionRefusal); return }
    if (conditionCheck && warehouseId && !returnCondition) { setError('State the condition of the returned items (sellable or unsellable)'); return }
    if (exchangeOn) {
      if (exchangeLines.length === 0) { setError('Add at least one replacement item, or switch the exchange off'); return }
      if (exchangeLines.some((l) => !(l.qty > 0))) { setError('Every replacement item needs a quantity above zero'); return }
      if (exchangeOffer?.needsShopAcknowledgement && !exchangeAcknowledged) { setError('Confirm that the replacement items do not reach WooCommerce'); return }
    }
    startTransition(async () => {
      const result = await createRefund(order.id, request.lines, reason, warehouseId, {
        ...(partlyShipped && !noUnits ? { goodsCameBack: goodsCameBackValue(goodsCameBack) } : {}),
        ...(returnReasonId ? { returnReasonId } : {}),
        ...(conditionCheck && warehouseId && returnCondition ? { returnCondition } : {}),
        ...(removalNoteAcknowledged ? { acknowledgeRemovalCreditNote: true } : {}),
        ...(exchangeOn ? { exchange: { lines: exchangePayload, ...(exchangeOffer?.needsShopAcknowledgement ? { acknowledgeShopDesync: exchangeAcknowledged } : {}) } } : {}),
      })
      if (result.success) {
        toast.success('Refund recorded.')
        router.refresh()
        // The server cuts the refund again under the order lock; if what it recorded differs from this preview, show the server's figure.
        const driftNote = refundResultNotice({
          previewNet: request.total.net,
          previewGross: request.total.gross,
          previewClosingAdjustment: request.closingAdjustment,
          recordedNet: result.recordedNetForeign,
          closingGross: result.closingGrossForeign,
        }, (amount) => formatMoney(amount, sym))
        // The exchange result keeps the dialog open with the difference stated: IMS charges and refunds nothing, so the operator is told what is left to settle.
        const exchangeNote = result.exchange
          ? `Exchange recorded: ${result.exchange.lineCount} replacement line(s) added to this order. ${exchangeDifferenceLabel(exchangeDifference({ replacementGross: result.exchange.replacementGrossForeign, creditNoteGross: totalRefund.gross }), (amount) => formatMoney(amount, sym))}`
          : ''
        if (result.warning || driftNote || exchangeNote) {
          setWarning([exchangeNote, driftNote, result.warning].filter(Boolean).join(' '))
        } else {
          onClose()
        }
      } else {
        setRemovalNoteConflict(result.conflict === 'prior-removal-credit-note')
        setError(errorSentence(result.error, 'The refund was not recorded.'))
        if (refundRefusalNeedsReload(result.error)) router.refresh()
      }
    })
  }
  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-3xl sm:max-w-3xl">
      <DialogHeader><DialogTitle>Process Refund</DialogTitle></DialogHeader>
      <div className="space-y-4">
        {amountLeft > 0 && (
          <Alert data-testid="refund-amount-left"><AlertDescription>This order is marked fully refunded, but {formatMoney(amountLeft, sym)} before VAT is still left to refund.{leftNotice && ` ${leftNotice}`}</AlertDescription></Alert>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-1.5"><Label>Reason *</Label><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer request" className="h-9 text-sm" /></div>
          {returnReasons.length > 0 && (
            <div className="space-y-1.5"><Label>Return reason</Label>
              <select value={returnReasonId} onChange={(e) => setReturnReasonId(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option value="">No category</option>
                {returnReasons.map((r) => (<option key={r.id} value={r.id}>{r.name}</option>))}
              </select></div>
          )}
          {partlyShipped && !noUnits && (
            <fieldset className="space-y-1.5 md:col-span-2" aria-describedby="refund-goods-came-back-help" data-testid="refund-goods-came-back">
              <legend className="text-sm font-medium">{REFUND_GOODS_QUESTION} *</legend>
              <p id="refund-goods-came-back-help" className="text-xs text-muted-foreground">This order is only partly shipped. Answer No for units that have not been sent or were not returned.</p>
              <div className="flex gap-4">
                {(['yes', 'no'] as const).map((value) => (
                  <label key={value} className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" name="refund-goods-came-back" value={value} required checked={goodsCameBack === value} onChange={() => setGoodsCameBack(value)} />
                    {value === 'yes' ? 'Yes' : 'No'}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {conditionCheck && askWarehouse && !noUnits && (
            <div className="space-y-1.5"><Label>Condition of returned items</Label>
              <select value={returnCondition} onChange={(e) => {
                const next = e.target.value as '' | 'SELLABLE' | 'UNSELLABLE'
                setReturnCondition(next)
                // The warehouse must agree with the condition: unsellable into quarantine, sellable into an ordinary warehouse.
                const current = warehouses.find((w) => w.id === returnWhId)
                if (next && returnWhId && isQuarantineWarehouseType(current?.type) !== (next === 'UNSELLABLE')) {
                  setReturnWhId(warehouses.find((w) => isQuarantineWarehouseType(w.type) === (next === 'UNSELLABLE'))?.id ?? '')
                }
              }} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option value="">Select the condition</option>
                <option value="SELLABLE">Sellable: back into stock</option>
                <option value="UNSELLABLE">Unsellable: into quarantine</option>
              </select></div>
          )}
          {askWarehouse && !noUnits && (
          <div className="space-y-1.5"><Label htmlFor="refund-return-warehouse">{partlyShipped ? 'Return to Warehouse *' : 'Return to Warehouse'}</Label>
            <select id="refund-return-warehouse" required={partlyShipped} value={returnWhId} onChange={(e) => setReturnWhId(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
              <option value="">{partlyShipped ? 'Select a warehouse' : 'No stock return'}</option>
              {conditionWarehouses.map((w) => (<option key={w.id} value={w.id}>{formatWarehouseLabel(w)}{conditionCheck && isQuarantineWarehouseType(w.type) ? ' (quarantine)' : ''}</option>))}
            </select></div>
          )}
        </div>
        <Table className="rounded-md border"><TableHeader className="bg-muted/50"><TableRow>
          <TableHead className="text-xs">Product</TableHead>
          <TableHead className="text-xs text-right w-16">Ordered</TableHead>
          <TableHead className="text-xs text-right w-24">Refundable</TableHead>
          <TableHead className="text-xs text-right w-24">Refund Qty</TableHead>
          <TableHead className="text-xs text-right w-24">Net ({sym})</TableHead>
          <TableHead className="text-xs text-right w-24">VAT ({sym})</TableHead>
          <TableHead className="text-xs text-right w-28">Credit note incl. VAT ({sym})</TableHead>
        </TableRow></TableHeader><TableBody>
          {refundLines.map((l) => (<TableRow key={l.id}>
            <TableCell>{l.productId ? <ProductLink productId={l.productId} sku={l.sku} name={l.description} /> : l.description}</TableCell>
            <TableCell className="text-right tabular-nums">{l.qty}</TableCell>
            <TableCell className="text-right tabular-nums">{refundRoom.get(l.id)}</TableCell>
            <TableCell className="align-top">
              <Input type="number" min={0} max={refundRoom.get(l.id)} step={1} value={l.qtyRefund} aria-label={`Refund quantity for ${l.sku || l.description}`} aria-invalid={qtyProblems.has(l.id)} aria-describedby={qtyProblems.has(l.id) ? `refund-qty-problem-${l.id}` : undefined} onChange={(e) => { const q = Number(e.target.value) || 0; setRefundLines((p) => p.map((rl) => rl.id === l.id ? { ...rl, qtyRefund: q } : rl)) }} className="h-7 text-sm text-right w-24 ml-auto font-mono" />
              {qtyProblems.has(l.id) && <p id={`refund-qty-problem-${l.id}`} role="alert" className="mt-1 ml-auto max-w-48 whitespace-normal text-right text-xs text-destructive">{qtyProblems.get(l.id)}</p>}
            </TableCell>
            <TableCell className="text-right font-mono text-xs">{formatMoney(request.perLine[l.id]?.net ?? 0, sym)}</TableCell>
            <TableCell className="text-right font-mono text-xs">{formatMoney(request.perLine[l.id]?.vat ?? 0, sym)}</TableCell>
            <TableCell className="text-right font-mono text-xs">{formatMoney(request.perLine[l.id]?.gross ?? 0, sym)}</TableCell>
          </TableRow>))}
        </TableBody></Table>
        {shippingLeft > 0 && (
          <label className="flex items-center gap-2 text-sm cursor-pointer" data-testid="refund-shipping">
            <input type="checkbox" checked={refundShipping} onChange={(e) => setRefundShipping(e.target.checked)} />
            <span>Refund the shipping charge: {formatMoney(creditAmounts(shippingLeft, Number(order.taxRatePercent ?? 0), order.currencyMinorUnits).gross, sym)} incl. VAT (net {formatMoney(shippingLeft, sym)})</span>
          </label>
        )}
        {shippingUnticked && (
          <Alert role="alert" data-testid="refund-shipping-unticked"><AlertDescription>Every unit is being refunded, but the shipping charge is not ticked, so it will not be refunded. Tick it to refund it too.</AlertDescription></Alert>
        )}
        <div className="flex flex-col items-end gap-0.5 text-sm">
          {request.discountReversal.net !== 0 && (
            <span className="text-xs text-muted-foreground">Order discount reversed: {formatMoney(request.discountReversal.gross, sym)} incl. VAT (net {formatMoney(request.discountReversal.net, sym)}), added by the server</span>
          )}
          <span className="text-xs text-muted-foreground">Net {formatMoney(totalRefund.net, sym)} + VAT {formatMoney(totalRefund.vat, sym)}{request.closingAdjustment !== 0 ? ` + rounding ${formatMoney(request.closingAdjustment, sym)}` : ''}</span>
          <span className="font-medium">{request.closingAdjustment !== 0 ? 'Refund total' : 'Credit note total'} (incl. VAT): {formatMoney(totalRefund.gross, sym)}</span>
          {request.closingAdjustment !== 0 && (
            <span className="text-xs text-muted-foreground" data-testid="refund-closing-adjustment">This takes the last of the order, so it is what is left of the order&apos;s total ({formatMoney(request.closingAdjustment, sym)} rounding). The credit note may still show the figure before this adjustment.</span>
          )}
          {moneySplit && (
            <span className="font-medium" data-testid="refund-money-split">Give back: {refundSplitText(formatMoney(moneySplit.money, sym), formatMoney(moneySplit.storeCredit, sym))}</span>
          )}
          {order.refundMoney?.notCounted && <span className="text-xs text-muted-foreground">{order.refundMoney.notCounted}</span>}
        </div>
        {exchangeOffer?.enabled && !exchangeOffered && exchangeOffer.blockedReason && (
          <p className="text-xs text-muted-foreground" data-testid="exchange-blocked-reason">{exchangeOffer.blockedReason}</p>
        )}
        {exchangeOffered && (
          <div className="space-y-3 rounded-md border p-3" data-testid="exchange-section">
            <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
              <input type="checkbox" checked={exchangeOn} onChange={(e) => setExchangeOn(e.target.checked)} />
              Replace the returned items (exchange)
            </label>
            {exchangeOn && (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">The replacement items are added as new lines on this same order, linked to this refund, and are reserved, shipped and invoiced as usual. The credit note and the replacement net off; IMS does not charge or refund a difference.</p>
                <div className="relative">
                  <Input placeholder="Search a replacement product (SKU or name)…" value={exchangeSearch} onChange={(e) => setExchangeSearch(e.target.value)} className="h-8 text-sm" />
                  {exchangeMatches.length > 0 && (
                    <div className="absolute z-10 mt-1 w-full rounded-md border bg-background shadow">
                      {exchangeMatches.map((p) => (
                        <button type="button" key={p.id} className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted" onClick={() => { setExchangeLines((prev) => [...prev, { productId: p.id, sku: p.sku, name: p.name, qty: 1, unitPrice: p.defaultUnitPrice }]); setExchangeSearch('') }}>
                          <ProductIdentity name={p.name} sku={p.sku} />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {exchangeLines.length > 0 && (
                  <Table className="rounded-md border"><TableHeader className="bg-muted/50"><TableRow>
                    <TableHead className="text-xs">Replacement</TableHead>
                    <TableHead className="text-xs text-right w-24">Qty</TableHead>
                    <TableHead className="text-xs text-right w-32">Unit price ({sym}, {order.amountsIncludeVat ? 'incl.' : 'excl.'} VAT)</TableHead>
                    <TableHead className="text-xs text-right w-28">Total incl. VAT ({sym})</TableHead>
                    <TableHead className="w-8"><span className="sr-only">Remove</span></TableHead>
                  </TableRow></TableHeader><TableBody>
                    {exchangeLines.map((l, index) => (
                      <TableRow key={l.productId}>
                        <TableCell><ProductIdentity name={l.name} sku={l.sku} className="min-w-40" /></TableCell>
                        <TableCell><Input type="number" min={0} step={1} value={l.qty} onChange={(e) => { const q = Number(e.target.value) || 0; setExchangeLines((prev) => prev.map((x) => x.productId === l.productId ? { ...x, qty: q } : x)) }} className="h-7 text-sm text-right w-20 ml-auto font-mono" /></TableCell>
                        <TableCell><Input type="number" min={0} step={0.01} value={l.unitPrice} onChange={(e) => { const price = Number(e.target.value) || 0; setExchangeLines((prev) => prev.map((x) => x.productId === l.productId ? { ...x, unitPrice: price } : x)) }} className="h-7 text-sm text-right w-28 ml-auto font-mono" /></TableCell>
                        <TableCell className="text-right font-mono text-xs">{exchangePreview?.success && exchangePreview.lines?.[index] ? formatMoney(exchangePreview.lines[index].gross, sym) : '…'}</TableCell>
                        <TableCell><button type="button" aria-label={`Remove ${l.sku}`} className="text-muted-foreground hover:text-foreground" onClick={() => setExchangeLines((prev) => prev.filter((x) => x.productId !== l.productId))}>×</button></TableCell>
                      </TableRow>
                    ))}
                  </TableBody></Table>
                )}
                {exchangePreview && !exchangePreview.success && <p className="text-sm text-destructive">{exchangePreview.error}</p>}
                {exchangePreview?.warning && <p className="text-sm text-yellow-600" data-testid="exchange-gift-card-vat">{exchangePreview.warning}</p>}
                {exchangePreview?.success && exchangePreview.replacementGross != null && (
                  <div className="flex flex-col items-end gap-0.5 text-sm" data-testid="exchange-recap">
                    <span className="text-xs text-muted-foreground">Returned (credit note): {formatMoney(totalRefund.gross, sym)} · Replacement: {formatMoney(exchangePreview.replacementGross, sym)}</span>
                    {difference && <span className="font-medium" data-testid="exchange-difference">{exchangeDifferenceLabel(difference, (amount) => formatMoney(amount, sym))}</span>}
                  </div>
                )}
                {exchangeOffer?.needsShopAcknowledgement && (
                  <label className="flex items-start gap-2 text-xs cursor-pointer" data-testid="exchange-shop-desync">
                    <input type="checkbox" className="mt-0.5" checked={exchangeAcknowledged} onChange={(e) => setExchangeAcknowledged(e.target.checked)} />
                    <span>{exchangeOffer.shopDesyncWarning}</span>
                  </label>
                )}
              </div>
            )}
          </div>
        )}
        {warning && (
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription>{warning}</AlertDescription>
          </Alert>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {removalNoteConflict && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={removalNoteAcknowledged} onChange={(e) => setRemovalNoteAcknowledged(e.target.checked)} />
            <span>This refund is not the money removed from the payment. Record it as a separate refund (the order total less every refund, including that credit note, is still the limit), then press Confirm Refund again.</span>
          </label>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>{warning ? 'Close' : 'Cancel'}</Button>
        {!warning && (
          <Button type="button" onClick={handleConfirm} disabled={isPending || qtyProblems.size > 0}>{isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Confirm Refund</Button>
        )}
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

// ---------------------------------------------------------------------------
// Notes edit dialog
// ---------------------------------------------------------------------------
function NotesDialog({ order, onClose }: { order: SoDetail; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [notes, setNotes] = useState(order.notes ?? '')
  const [internal, setInternal] = useState(order.internalNotes ?? '')
  const toast = useToast()
  const [error, setError] = useState('')
  function handleSave() {
    startTransition(async () => {
      const r = await updateSalesOrderNotes(order.id, notes, internal)
      if (r.success) { toast.success('Notes saved.'); router.refresh(); onClose() } else setError(errorSentence(r.error, 'The notes were not saved.'))
    })
  }
  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-lg sm:max-w-lg">
      <DialogHeader><DialogTitle>Edit Notes</DialogTitle></DialogHeader>
      <div className="space-y-4">
        <div className="space-y-1.5"><Label>Customer Notes (visible on order/invoice)</Label>
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className="text-sm resize-none" /></div>
        <div className="space-y-1.5"><Label>Private Notes (internal only)</Label>
          <Textarea value={internal} onChange={(e) => setInternal(e.target.value)} rows={3} className="text-sm resize-none" /></div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
        <Button onClick={handleSave} disabled={isPending}>{isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save Notes</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

// ---------------------------------------------------------------------------
// Edit addresses and notes (the one edit a dispatched order allows)
// ---------------------------------------------------------------------------
const ADDRESS_FIELDS: Array<[string, string]> = [['line1', 'Address line 1'], ['line2', 'Address line 2'], ['city', 'City'], ['county', 'County / state'], ['postcode', 'Postcode'], ['country', 'Country']]

function AddressFields({ title, value, onChange }: { title: string; value: Record<string, string>; onChange: (next: Record<string, string>) => void }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {ADDRESS_FIELDS.map(([key, label]) => (
        <div key={key} className="space-y-1">
          <Label className="text-xs text-muted-foreground">{label}</Label>
          <Input value={value[key] ?? ''} onChange={(e) => onChange({ ...value, [key]: e.target.value })} className="h-8 text-sm" />
        </div>
      ))}
    </div>
  )
}

function AddressesDialog({ order, onClose }: { order: SoDetail; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [billing, setBilling] = useState<Record<string, string>>({ ...((order.billingAddress ?? {}) as Record<string, string>) })
  const [shipping, setShipping] = useState<Record<string, string>>({ ...((order.shippingAddress ?? {}) as Record<string, string>) })
  const [notes, setNotes] = useState(order.notes ?? '')
  const [internal, setInternal] = useState(order.internalNotes ?? '')
  const toast = useToast()
  const [error, setError] = useState('')
  // Saved, with something the operator must read before the dialog goes.
  const [warning, setWarning] = useState('')
  const [confirmDesync, setConfirmDesync] = useState(false)
  function save(acknowledged: boolean) {
    if (order.hasExternalSource && !acknowledged) { setConfirmDesync(true); return }
    startTransition(async () => {
      const r = await updateSalesOrderAddressesAndNotes(order.id, { billingAddress: billing, shippingAddress: shipping, notes, internalNotes: internal }, order.updatedAt, order.hasExternalSource ? { acknowledgeShopDesync: acknowledged } : undefined)
      if (!r.success) { setError(errorSentence(r.error, 'The addresses and notes were not saved.')); return }
      if (r.warning) { setError(''); setWarning(r.warning); return }
      toast.success('Addresses and notes saved.')
      router.refresh(); onClose()
    })
  }
  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-2xl sm:max-w-2xl max-h-[90vh] overflow-y-auto">
      <DialogHeader><DialogTitle>Edit addresses and notes</DialogTitle></DialogHeader>
      <p className="text-xs text-muted-foreground">This order has been dispatched, so only its addresses and notes can change. Use Refund (or add a line) for a change to what was sent.</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <AddressFields title="Billing address" value={billing} onChange={setBilling} />
        <AddressFields title="Shipping address" value={shipping} onChange={setShipping} />
      </div>
      <div className="space-y-1.5"><Label>Customer Notes</Label>
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="text-sm resize-none" /></div>
      <div className="space-y-1.5"><Label>Private Notes (internal only)</Label>
        <Textarea value={internal} onChange={(e) => setInternal(e.target.value)} rows={2} className="text-sm resize-none" /></div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {warning && <p className="text-sm text-amber-700 dark:text-amber-300" role="alert" data-testid="address-edit-warning">Saved. {warning}</p>}
      <DialogFooter>
        {warning ? (
          <Button onClick={() => { router.refresh(); onClose() }}>Close</Button>
        ) : (
          <>
            <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
            <Button onClick={() => save(false)} disabled={isPending}>{isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save</Button>
          </>
        )}
      </DialogFooter>
      {confirmDesync && (
        <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false}>
          <DialogHeader><DialogTitle>This edit will not reach WooCommerce</DialogTitle></DialogHeader>
          <p className="text-sm" data-testid="shop-desync-warning">{SHOP_DESYNC_WARNING}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDesync(false)}>Go back</Button>
            <Button onClick={() => { setConfirmDesync(false); save(true) }}>Edit anyway</Button>
          </DialogFooter>
        </DialogContent></Dialog>
      )}
    </DialogContent></Dialog>
  )
}

// ---------------------------------------------------------------------------
// Add Payment dialog
// ---------------------------------------------------------------------------
// Delete refund dialog (o3d-ngmt.22). Shown only for a refund the server said is eligible; the server checks every rule again on confirm.
function DeleteRefundDialog({ refund, onClose }: { refund: { id: string; creditNoteNumber: string | null }; onClose: () => void }) {
  const router = useRouter()
  const [reason, setReason] = useState('')
  const toast = useToast()
  const [error, setError] = useState('')
  const [isPending, startTransition] = useTransition()
  function handleConfirm() {
    setError('')
    startTransition(async () => {
      const result = await deleteRefund(refund.id, reason)
      if (result.success) {
        if (result.pending) toast.warning('The credit note void has been queued. The refund and its stock stay as they are until the accounting system confirms the void; then the refund is removed. Check the sync page if it does not disappear.')
        if (result.warning) toast.warning(result.warning)
        if (!result.pending && !result.warning) toast.success('Refund deleted.')
        router.refresh()
        onClose()
      } else setError(errorSentence(result.error, 'The refund was not deleted.'))
    })
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !isPending) onClose() }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Delete refund{refund.creditNoteNumber ? ` ${refund.creditNoteNumber}` : ''}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <p>Use this only for a refund that was recorded in error. It removes the refund and undoes exactly what it did: any stock it returned goes back out, its cost-of-sales entry is reversed, and the credit note is voided in the accounting system (queued, not sent immediately).</p>
          <p className="text-muted-foreground">This cannot be undone. To refund the customer again, record a new refund.</p>
          <div className="space-y-1">
            <Label htmlFor="delete-refund-reason">Reason (optional, kept in the audit record)</Label>
            <Textarea id="delete-refund-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={2} />
          </div>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button type="button" variant="destructive" onClick={handleConfirm} disabled={isPending}>{isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Delete refund</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PaymentDialog({ orderId, refundId, creditNoteNumber, currency, defaultAmount, onClose }: { orderId: string; refundId?: string; creditNoteNumber?: string; currency: string; defaultAmount?: number; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [amount, setAmount] = useState(defaultAmount != null && defaultAmount > 0 ? defaultAmount.toFixed(2) : '')
  const [method, setMethod] = useState('')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [paidAt, setPaidAt] = useState(businessDateYmd(new Date()))
  const toast = useToast()
  const [error, setError] = useState('')

  function handleSave() {
    setError('')
    const amt = parseFloat(amount)
    if (isNaN(amt) || amt <= 0) { setError('Enter a valid amount'); return }
    startTransition(async () => {
      const r = await addPayment({ orderId, refundId, amount: amt, currency, method: method || undefined, reference: reference || undefined, notes: notes || undefined, paidAt: paidAt || undefined })
      if (r.success) { toast.success('Payment recorded.'); router.refresh(); onClose() } else setError(errorSentence(r.error, 'The payment was not recorded.'))
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-md sm:max-w-md">
      <DialogHeader><DialogTitle>Add Payment{creditNoteNumber ? ` — ${creditNoteNumber}` : ''}</DialogTitle></DialogHeader>
      <div className="space-y-3 text-sm">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="payment-amount">Amount ({currency}) *</Label>
            <Input id="payment-amount" type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-9 font-mono" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="payment-date">Date</Label>
            <Input id="payment-date" type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} className="h-9" />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="payment-method">Method</Label>
          <select id="payment-method" value={method} onChange={(e) => setMethod(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
            <option value="">Select…</option>
            <option value="Bank Transfer">Bank Transfer</option>
            <option value="Card">Card</option>
            <option value="Cash">Cash</option>
            <option value="PayPal">PayPal</option>
            <option value="Stripe">Stripe</option>
            <option value="Direct Debit">Direct Debit</option>
            <option value="Other">Other</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="payment-reference">Reference / Transaction ID</Label>
          <Input id="payment-reference" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Optional" className="h-9" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="payment-notes">Notes</Label>
          <Input id="payment-notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" className="h-9" />
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
        <Button onClick={handleSave} disabled={isPending}>{isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Record Payment</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

/** The status actions that start fulfilment: disabled while an imported shop order is unpaid. */
const AWAITING_PAYMENT_BLOCKED_TARGETS: readonly string[] = ['PICKING', 'PACKING', 'SHIPPED']

type ShortLine = AllocationPanelLine & { productId: string; remaining: number; short: number }

/** Stock-tracked lines that still owe units no allocation covers. */
function findShortLines(
  lines: ReadonlyArray<AllocationPanelLine>,
  requirementsByLine: Map<string, FulfillmentRequirementRow['requirements']>,
  allocations: ReadonlyArray<AllocationRow>,
  committedByLine: ReadonlyMap<string, number>,
  refundedByLine: ReadonlyMap<string, number>,
): ShortLine[] {
  // o3d-4kfh: an OrderAllocation row covers its committed shipment lines as well as the outstanding demand (dispatch
  // retains the row, and the allocator rewrites it to cover the commitments again). So the row quantity is netted by the
  // SAME committed set that `remaining` is, or a line whose allocation is entirely consumed by a picked shipment reads as
  // fully covered and its genuine shortage is never shown.
  const rawAllocatedByLine = calculateClientCoverageByLine(requirementsByLine, allocations)
  return lines.flatMap((l) => {
    if (!l.productId) return []
    if (l.productType && !isStockTrackedProductType(l.productType)) return []
    const committed = committedByLine.get(l.id) ?? 0
    const remaining = Math.max(0, l.qty - committed - (refundedByLine.get(l.id) ?? 0))
    if (remaining <= 0) return []
    const short = remaining - Math.max(0, (rawAllocatedByLine.get(l.id) ?? 0) - committed)
    if (short <= 0.0001) return []
    return [{ ...l, productId: l.productId, remaining, short }]
  })
}

// ---------------------------------------------------------------------------
// Allocation Panel
// ---------------------------------------------------------------------------
function AllocationPanel({
  orderId, allocations, lines, warehouses, status, shipments, requirementsByLine, shortLines, shortStatuses, stockLevels, awaitingPayment, nothingOwedNotice, onRefresh,
}: {
  orderId: string
  /** An imported shop order with no payment recorded: stock may be reserved, but shipments cannot be created. */
  awaitingPayment: boolean
  allocations: AllocationRow[]
  lines: AllocationPanelLine[]
  warehouses: WarehouseInfo[]
  status: SoStatus
  shipments: ShipmentRow[]
  requirementsByLine: Map<string, FulfillmentRequirementRow['requirements']>
  shortLines: ReadonlyArray<ShortLine>
  shortStatuses: ReturnType<typeof shortLineStatuses>
  stockLevels: Record<string, Record<string, StockLevelEntry>>
  /** Set when an allocation can only find nothing to do: said instead of a silent success. */
  nothingOwedNotice?: string
  onRefresh: () => void
}) {
  const [isPending, startTransition] = useTransition()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editWhId, setEditWhId] = useState('')
  const [editQty, setEditQty] = useState('')
  const toast = useToast()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [showAddLine, setShowAddLine] = useState<string | null>(null) // lineId
  const [addWhId, setAddWhId] = useState('')
  const [addQty, setAddQty] = useState('')

  // Group allocations by warehouse
  const byWarehouse = new Map<string, { code: string; name: string; allocs: AllocationRow[] }>()
  for (const a of allocations) {
    const group = byWarehouse.get(a.warehouseId) ?? { code: a.warehouseCode, name: a.warehouseName, allocs: [] }
    group.allocs.push(a)
    byWarehouse.set(a.warehouseId, group)
  }

  const inShipments = allocationUnitsInShipments(allocations, shipments)
  const nothingToShip = nothingLeftToShip(allocations, shipments)
  const shortBanner = shortLines.some((l) => shortStatuses.get(l.id)?.tone === 'warning') ? 'Backorder' : 'Unallocated'

  const visibleNotice = shortLines.length > 0 || (notice !== '' && notice === nothingOwedNotice) ? notice : ''

  /** A refusal stays under the panel's buttons and is also announced. */
  function fail(raw: unknown, fallback: string) {
    const message = errorSentence(raw, fallback)
    setError(message)
    toast.error(message)
  }

  function handleDeallocate() {
    setError('')
    setNotice('')
    startTransition(async () => {
      const result = await deallocateOrder(orderId)
      if (result.success) { toast.success('Stock deallocated.'); onRefresh() }
      else fail(result.error, 'The stock was not deallocated.')
    })
  }

  function handleReAllocate() {
    setError('')
    setNotice('')
    startTransition(async () => {
      const result = await autoAllocateOrder(orderId)
      if (result.success) {
        if ((result.unallocatedQty ?? 0) > 0) {
          setNotice(`${result.unallocatedQty} unit(s) remain unallocated; ${result.backorderLineCount ?? 0} line(s) are backorder eligible.`)
          toast.warning(`${result.unallocatedQty} unit(s) remain unallocated.`)
        } else if (nothingOwedNotice && !result.allocationCount) {
          setNotice(nothingOwedNotice)
        } else {
          toast.success('Stock allocation updated.')
        }
        onRefresh()
      } else {
        if ((result.allocationCount ?? 0) > 0) onRefresh()
        fail(result.error, 'The stock was not allocated.')
      }
    })
  }

  function handleSaveEdit(allocId: string) {
    setError('')
    setNotice('')
    const qty = parseFloat(editQty)
    if (isNaN(qty) || qty < 0) { setError('Invalid quantity'); return }
    startTransition(async () => {
      const result = await updateAllocation(allocId, editWhId, qty)
      if (result.success) { toast.success('Allocation updated.'); setEditingId(null); onRefresh() }
      else fail(result.error, 'The allocation was not updated.')
    })
  }

  function handleAddAllocation(lineId: string, productId: string) {
    setError('')
    setNotice('')
    const qty = parseFloat(addQty)
    if (isNaN(qty) || qty <= 0) { setError('Invalid quantity'); return }
    startTransition(async () => {
      const result = await addAllocation(orderId, lineId, productId, addWhId, qty)
      if (result.success) { toast.success('Allocation added.'); setShowAddLine(null); setAddQty(''); onRefresh() }
      else fail(result.error, 'The allocation was not added.')
    })
  }

  return (
    <div className="rounded-md border overflow-x-auto">
      <div className="border-b px-4 py-2 bg-muted/50 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium flex items-center gap-2">
          <Warehouse className="h-4 w-4 text-muted-foreground" />
          Stock Allocation
        </h2>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {/*
            o3d-0i5y r3: PICKING and PACKING are here because they are where a SHORT order is LEFT.
            Since r1 an order whose shipments all despatched while it still owed quantity is not
            promoted to SHIPPED — it keeps the pre-shipment status it had — and the warning it raises
            tells the operator to "allocate and ship the remainder". These two buttons ARE that
            remedy, so gating them to PROCESSING/ALLOCATED made the instruction impossible to follow
            from the very states the hold produces. The panel itself only renders when quantity is
            genuinely outstanding (see showAllocations), so this does not offer re-allocation on an
            order that is merely mid-pick and fully covered.
          */}
          {['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'].includes(status) && (
            <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={handleReAllocate} disabled={isPending}>
              {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              {allocations.length > 0 ? 'Re-Allocate' : 'Auto-Allocate'}
            </Button>
          )}
          {allocations.length > 0 && ['ALLOCATED', 'PICKING', 'PACKING'].includes(status) && (
            <Button size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => {
              startTransition(async () => {
                const result = await confirmAllocations(orderId)
                if (result.success) { toast.success('Shipments created.'); onRefresh() }
                else fail(result.error, 'No shipments were created.')
              })
            }} disabled={isPending || awaitingPayment || nothingToShip} title={awaitingPayment ? AWAITING_PAYMENT_HINT : nothingToShip ? NOTHING_LEFT_TO_SHIP_REASON : undefined} aria-describedby={nothingToShip ? 'create-shipments-blocked-reason' : undefined}>
              {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              Create Shipments
            </Button>
          )}
          {allocations.length > 0 && (
            <Button variant="outline" size="sm" className={`h-7 text-xs text-destructive hover:text-destructive ${TOUCH}`} onClick={handleDeallocate} disabled={isPending}>
              Deallocate
            </Button>
          )}
        </div>
      </div>

      {nothingToShip && allocations.length > 0 && ['ALLOCATED', 'PICKING', 'PACKING'].includes(status) && (
        <p id="create-shipments-blocked-reason" className="px-4 py-2 text-xs text-muted-foreground">Create Shipments is not available: {NOTHING_LEFT_TO_SHIP_REASON}.</p>
      )}
      {error && <p className="px-4 py-2 text-sm text-destructive" data-testid="allocation-error">{error}</p>}
      {visibleNotice && <p className="px-4 py-2 text-sm text-muted-foreground">{visibleNotice}</p>}

      {allocations.length === 0 && shortLines.length === 0 && (
        <div className="px-4 py-6 text-center text-sm text-muted-foreground">
          No allocations yet. Click &ldquo;Allocate&rdquo; to auto-assign stock from warehouses.
        </div>
      )}

      {/* Allocated items grouped by warehouse */}
      {[...byWarehouse.entries()].map(([whId, { code, name, allocs }]) => (
        <div key={whId} className="border-b last:border-b-0">
          <div className="px-4 py-2 bg-muted/20 flex flex-wrap items-center justify-between gap-x-2">
            <div className="flex flex-wrap items-center gap-x-2 text-sm min-w-0">
              <span className="font-medium font-mono">{code}</span>
              <span className="text-muted-foreground">—</span>
              <span className="text-muted-foreground">{name}</span>
            </div>
            <span className="text-xs text-muted-foreground">{allocs.length} item(s)</span>
          </div>
          <div className="divide-y">
            {allocs.map((a) => {
              const isEditing = editingId === a.id
              const lineRequirements = requirementsByLine.get(a.lineId) ?? []
              const factor = lineRequirements.find((row) => row.productId === a.productId)?.factor ?? 1
              const isComponentDrivenLine = lineRequirements.length !== 1
                || lineRequirements[0]?.productId !== a.productId
                || Math.abs((lineRequirements[0]?.factor ?? 1) - 1) > 0.000001
              const covered = factor > 0 ? a.qty / factor : 0
              return (
                <div key={a.id} className="px-4 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  {a.imageUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={a.imageUrl} alt="" className="w-8 h-8 rounded object-cover shrink-0" />
                  ) : (
                    <div className="w-8 h-8 rounded bg-muted shrink-0" />
                  )}
                  <div className="flex-1 min-w-[10rem] break-words [overflow-wrap:anywhere]">
                    <ProductLink productId={a.productId} sku={a.productSku} name={a.productName} />
                    {a.lineSku && a.lineSku !== a.productSku && (
                      <p className="text-xs text-muted-foreground">For sales line {a.lineSku}</p>
                    )}
                  </div>
                  {isEditing ? (
                    <div className="flex w-full flex-wrap items-center gap-2 pl-11 sm:w-auto sm:pl-0">
                      <select value={editWhId} onChange={(e) => setEditWhId(e.target.value)} className="h-7 rounded border border-input bg-background px-2 text-xs">
                        {warehouses.map((w) => (<option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>))}
                      </select>
                      <Input type="number" min={0} step={1} value={editQty} onChange={(e) => setEditQty(e.target.value)} className="h-7 w-16 text-xs text-right font-mono" />
                      <Button size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => handleSaveEdit(a.id)} disabled={isPending}>Save</Button>
                      <Button aria-label="Cancel editing this line" variant="ghost" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => setEditingId(null)}>×</Button>
                    </div>
                  ) : (
                    <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 pl-11 sm:w-auto sm:pl-0">
                      <span className="text-xs text-muted-foreground">
                        Component qty <span className="font-mono font-medium text-foreground">{a.qty}</span>
                        {factor > 0 && (
                          <span> · Covers <span className="font-mono font-medium text-foreground">{covered}</span> / {a.lineQty}</span>
                        )}
                      </span>
                      {isComponentDrivenLine && (
                        <span className="text-xs text-muted-foreground">
                          Use Deallocate/Re-Allocate to rebalance bundle components
                        </span>
                      )}
                      {(inShipments.get(a.id) ?? 0) > 0 && (
                        <span className="text-xs text-muted-foreground">{inShipments.get(a.id)! >= a.qty ? 'Already in a shipment' : `${inShipments.get(a.id)} already in a shipment`}</span>
                      )}
                      {['PROCESSING', 'ALLOCATED'].includes(status) && !isComponentDrivenLine && (inShipments.get(a.id) ?? 0) < a.qty && (
                        <button type="button" className={`text-xs text-primary hover:underline ${TOUCH_LINK}`} onClick={() => { setEditingId(a.id); setEditWhId(a.warehouseId); setEditQty(String(a.qty)) }}>
                          Change
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}

      {/* Units not allocated: held back with stock free, or short of stock */}
      {shortLines.length > 0 && (
        <div className="border-t">
          <div className={`px-4 py-2 flex items-center gap-2 ${SHORT_TONE_CLASS[shortBanner === 'Backorder' ? 'warning' : 'neutral']}`}>
            {shortBanner === 'Backorder' && <AlertTriangle aria-hidden="true" className="h-4 w-4" />}
            <span className="text-sm font-medium">{shortBanner}</span>
          </div>
          <div className="divide-y">
            {shortLines.map((l) => {
              const isAdding = showAddLine === l.id
              return (
                <div key={l.id} className="px-4 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  {l.imageUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={l.imageUrl} alt="" className="w-8 h-8 rounded object-cover shrink-0" />
                  ) : (
                    <div className="w-8 h-8 rounded bg-muted shrink-0" />
                  )}
                  <div className="flex-1 min-w-[10rem] break-words [overflow-wrap:anywhere]">
                    {l.productId ? <ProductLink productId={l.productId} sku={l.sku} name={l.description} /> : <span className="text-sm">{l.description}</span>}
                  </div>
                  {isAdding ? (
                    <div className="flex w-full flex-wrap items-center gap-2 pl-11 sm:w-auto sm:pl-0">
                      <select value={addWhId} onChange={(e) => setAddWhId(e.target.value)} className="h-7 rounded border border-input bg-background px-2 text-xs">
                        <option value="">Warehouse…</option>
                        {warehouses.map((w) => (<option key={w.id} value={w.id}>{formatWarehouseLabel(w)}{l.productType === 'KIT' ? '' : ` (${stockLevels[l.productId]?.[w.id]?.available ?? 0} available)`}</option>))}
                      </select>
                      <Input type="number" min={1} step={1} value={addQty} onChange={(e) => setAddQty(e.target.value)} placeholder={String(l.short)} className="h-7 w-16 text-xs text-right font-mono" />
                      <Button size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => l.productId && handleAddAllocation(l.id, l.productId)} disabled={isPending || !addWhId}>Add</Button>
                      <Button aria-label="Cancel adding a line" variant="ghost" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => setShowAddLine(null)}>×</Button>
                    </div>
                  ) : (
                    <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 pl-11 sm:w-auto sm:pl-0">
                      <ShortLineBadge short={l.short} remaining={l.remaining} status={shortStatuses.get(l.id)!} />
                      {['PROCESSING', 'ALLOCATED'].includes(status) && l.productId && (
                        <button type="button" className={`text-xs text-primary hover:underline ${TOUCH_LINK}`} onClick={() => { setShowAddLine(l.id); setAddWhId(pickDefaultWarehouseId(warehouses)); setAddQty(String(l.short)) }}>
                          Allocate
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shipments Panel
// ---------------------------------------------------------------------------

const SHIPMENT_FLOW: Record<string, { label: string; target: string }> = {
  PENDING: { label: 'Start Picking', target: 'PICKING' },
  PICKING: { label: 'Mark Packed', target: 'PACKED' },
  PACKED: { label: 'Ship', target: 'SHIPPED' },
}


function ShipmentsPanel({
  shipments, carriers, orderShippingService, deliveryTrackingEnabled, orderId, orderStatus, awaitingPayment, onRefresh,
}: {
  /** The order's shipping service, from which the Ship Parcel dialog preselects the carrier. */
  orderShippingService: string | null
  /** An imported shop order with no payment recorded: the shipment actions are refused (server side too). */
  awaitingPayment: boolean
  shipments: ShipmentRow[]
  carriers: string[]
  deliveryTrackingEnabled: boolean
  orderId: string
  /** o3d-4kfh r6: a CANCELLED order gets the discard repair instead of the forward actions. */
  orderStatus: string
  onRefresh: () => void
}) {
  const [isPending, startTransition] = useTransition()
  const [shipDialogId, setShipDialogId] = useState<string | null>(null)
  const [editingShipmentId, setEditingShipmentId] = useState<string | null>(null)
  const [tracking, setTracking] = useState('')
  const [service, setService] = useState('')
  const toast = useToast()
  const [error, setError] = useState('')
  const formatDateTime = useFormatDateTime()
  const trackingRef = useRef<HTMLInputElement>(null)
  // Set synchronously, so a second Enter or click before the next render cannot send the parcel twice.
  const submittingRef = useRef(false)
  // o3d-2k5: the reopen can SUCCEED and still leave work outstanding (the re-allocation refused, or
  // did not complete). That is not an error and must not be shown as one — but it must be shown.
  const [warning, setWarning] = useState('')

  /** A refusal of a panel button stays at the top of the panel and is also announced; the Ship dialog shows its own. */
  function fail(raw: unknown, fallback: string) {
    const message = errorSentence(raw, fallback)
    setError(message)
    toast.error(message)
  }

  function handleAdvance(shipmentId: string, target: string) {
    if (target === 'SHIPPED') {
      // A reopened parcel keeps its number and carrier; otherwise the carrier follows the order's shipping service.
      const parcel = shipments.find((s) => s.id === shipmentId)
      setShipDialogId(shipmentId)
      setEditingShipmentId(null)
      setTracking(parcel?.trackingNumber ?? '')
      setService(parcel?.shippingService
        ? (carriers.includes(parcel.shippingService) ? parcel.shippingService : '')
        : matchCarrier(orderShippingService, carriers) ?? '')
      setError('')
      return
    }
    setError('')
    startTransition(async () => {
      const result = await updateShipmentStatus(shipmentId, target)
      if (result.success) { toast.success(target === 'PICKING' ? 'Picking started.' : 'Shipment marked as packed.'); onRefresh() }
      else fail(result.error, 'The shipment was not updated.')
    })
  }

  function handleShip(shipmentId: string) {
    if (submittingRef.current) return
    submittingRef.current = true
    setError('')
    startTransition(async () => {
      try {
        const payload = { trackingNumber: tracking.trim() || undefined, shippingService: service || undefined }
        const result = editingShipmentId === shipmentId
          ? await updateShipmentTracking(shipmentId, payload)
          : await updateShipmentStatus(shipmentId, 'SHIPPED', payload)
        if (result.success) { toast.success(editingShipmentId === shipmentId ? 'Tracking saved.' : 'Parcel shipped.'); setShipDialogId(null); setEditingShipmentId(null); onRefresh() }
        else setError(errorSentence(result.error, editingShipmentId === shipmentId ? 'The tracking was not saved.' : 'The parcel was not marked as shipped.'))
      } finally {
        submittingRef.current = false
      }
    })
  }

  // o3d-2k5: the exit the packed-before-refund dispatch refusal names. Reverts the shipment to a
  // PENDING draft and re-nets the order's allocations, so the Stock Allocation panel's "Create
  // Shipments" button can rebuild it to what actually remains. That panel reappears because a
  // PENDING shipment is excluded from `committedByLine`, so the order reads as unfulfilled again. The units still have to come out of the box in the warehouse — the
  // confirmation says so, because nothing in the data can do that part.
  function handleReopenForRepack(shipmentId: string, status: string) {
    if (!window.confirm(
      `This shipment is ${statusSpec('shipment', status).label} — the goods have been picked`
      + `${status === 'PACKED' ? ' and packed' : ''} in the warehouse.\n\n`
      + 'Reopening turns it back into a pending draft and re-nets the order against refunds, so it can be '
      + 'rebuilt to what remains. Any tracking number is kept on the draft.\n\n'
      + 'Physically unpack the parcel before rebuilding. Continue?',
    )) return
    setError('')
    setWarning('')
    startTransition(async () => {
      const result = await reopenShipmentForRepackAction(shipmentId)
      if (!result.success) { fail(result.error, 'The shipment was not reopened.'); return }
      if (result.warning) { setWarning(result.warning); toast.warning(result.warning) }
      else toast.success('Shipment reopened for repack.')
      onRefresh()
    })
  }

  /**
   * o3d-2k5r r4 — the RESUME, which the action already implemented and no control could reach.
   *
   * Same action, deliberately: it treats an already-pending draft as a resume point and runs the
   * re-allocation and refund-backstop resolution against it. Nothing is reverted here and nothing
   * physical is implied, so the confirmation says what is actually about to happen rather than
   * repeating the reopen's "unpack the parcel first".
   */
  function handleFinishRepackRecovery(shipmentId: string) {
    if (!window.confirm(
      'This order was left part-way through a repack recovery: the shipment was reopened, but the '
      + 'order was never re-netted against the refund and the refunded units are still reserved.\n\n'
      + 'Finishing it re-nets the order and releases that reservation. Nothing is unpacked and no '
      + 'shipment is changed — rebuild the draft with "Create Shipments" afterwards.\n\nContinue?',
    )) return
    setError('')
    setWarning('')
    startTransition(async () => {
      const result = await reopenShipmentForRepackAction(shipmentId)
      if (!result.success) { fail(result.error, 'The repack recovery was not finished.'); return }
      if (result.warning) { setWarning(result.warning); toast.warning(result.warning) }
      else toast.success('Repack recovery finished.')
      onRefresh()
    })
  }

  // o3d-4kfh r6 (finding 4): the exit the component-graph refusal names. Dispatching a cancelled
  // order's shipment is refused (it would ship goods for a cancelled sale) and CANCELLED has no
  // transition to CANCELLED, so before this there was no way to clear the blocker at all.
  function handleDiscardCancelledShipments() {
    setError('')
    startTransition(async () => {
      const result = await discardCancelledOrderShipments(orderId)
      if (result.success) { toast.success('Shipments discarded.'); onRefresh() }
      else fail(result.error, 'The shipments were not discarded.')
    })
  }

  function handleEditTracking(shipment: ShipmentRow) {
    setError('')
    setShipDialogId(shipment.id)
    setEditingShipmentId(shipment.id)
    setTracking(shipment.trackingNumber ?? '')
    setService(shipment.shippingService ?? '')
  }

  const isCancelledOrder = orderStatus === 'CANCELLED'
  const discardableCount = isCancelledOrder
    ? shipments.filter((shipment) => shipment.status !== 'SHIPPED').length
    : 0

  return (
    <div className="space-y-3">
      {error && !shipDialogId && <p className="text-sm text-destructive" data-testid="shipments-error">{error}</p>}
      {warning && (
        <p className="text-sm text-amber-700 dark:text-amber-400 rounded-md border border-amber-300 dark:border-amber-800 px-3 py-2">
          {warning}
        </p>
      )}
      {discardableCount > 0 && (
        <div className="rounded-md border border-destructive/40 px-4 py-2 flex items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            This order is cancelled but still has {discardableCount} non-dispatched shipment(s). They
            cannot be picked, packed or dispatched, and they block component-graph edits for the
            products on this order. Discarding deletes them; already-dispatched shipments are kept
            (reverse those with a refund).
          </p>
          <Button
            variant="outline"
            size="sm"
            className={`h-7 text-xs text-destructive hover:text-destructive shrink-0 ${TOUCH}`}
            onClick={handleDiscardCancelledShipments}
            disabled={isPending}
          >
            {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
            Discard shipments
          </Button>
        </div>
      )}
      {shipments.map((s, index) => {
        // A cancelled order's shipments have no forward action: the transition is refused server-side.
        const nextAction = isCancelledOrder ? undefined : SHIPMENT_FLOW[s.status]
        /* o3d-2k5 / o3d-2k5r r4: which repack control exists in which state is decided by repack-recovery-affordance.ts, not by
           conditions written out here — that is the thing that was wrong (the resume point had no control at all) and it has to be
           assertable without a browser. Reopen acts on a COMMITTED shipment and sits in the shipment's options menu (it undoes a
           pack, so it is not a neighbour of Ship); Finish repack recovery acts on a DRAFT whose order still owes the recovery's
           netting and refund backstop. They are mutually exclusive by construction. */
        const repackControls = repackControlsFor({
          shipmentStatus: s.status,
          orderStatus: orderStatus,
          recoveryOutstanding: s.repackRecoveryOutstanding,
          orderHasCommittedShipment: s.orderHasCommittedShipment,
          orderHasUnreopenableCommitment: s.orderHasUnreopenableCommitment,
          holdsMoreThanRemains: s.holdsMoreThanRemains,
        })
        return (
          <div key={s.id} className="rounded-md border overflow-x-auto">
            <div className="px-4 py-2 bg-muted/50 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Truck className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-semibold">{parcelLabel(index, shipments.length)}</h3>
                {s.shippedAt && (
                  <span className="text-xs text-muted-foreground">Shipped {formatDateTime(s.shippedAt, { day: 'numeric', month: 'short', year: 'numeric' })}, {formatDateTime(s.shippedAt, { hour: '2-digit', minute: '2-digit' })}</span>
                )}
                <span className="text-sm font-medium">Shipment from <span className="font-mono">{s.warehouseCode}</span></span>
                <StatusBadge domain="shipment" status={s.status} size="sm" />
                {trackingNumbers(s.trackingNumber).map((number) => {
                  const url = deliveryTrackingEnabled ? getTrackingUrl(s.shippingService, number) : null
                  return url ? (
                    <a key={number} href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-mono text-primary hover:underline">
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />#{number}
                    </a>
                  ) : (
                    <span key={number} className="text-xs font-mono text-muted-foreground">#{number}</span>
                  )
                })}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {orderPackingSlipAvailable(orderStatus) && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={`h-7 text-xs ${TOUCH}`}
                    onClick={() => window.open(packingSlipUrl(orderId, s.id), '_blank')}
                  >
                    <Package className="h-3 w-3 mr-1" />Packing slip
                  </Button>
                )}
                {nextAction && s.status !== 'SHIPPED' && (
                  <Button size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => handleAdvance(s.id, nextAction.target)} disabled={isPending || awaitingPayment} title={awaitingPayment ? AWAITING_PAYMENT_HINT : undefined}>
                    {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                    {nextAction.label}
                  </Button>
                )}
                {repackControls.includes('finish-recovery') && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={`h-7 text-xs ${TOUCH}`}
                    onClick={() => handleFinishRepackRecovery(s.id)}
                    disabled={isPending}
                  >
                    {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                    Finish repack recovery
                  </Button>
                )}
                {s.status === 'SHIPPED' && (
                  <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => handleEditTracking(s)} disabled={isPending}>
                    Edit Tracking
                  </Button>
                )}
                {repackControls.includes('reopen') && (
                  <ShipmentOptionsMenu label={parcelLabel(index, shipments.length)} pending={isPending} onReopen={() => handleReopenForRepack(s.id, s.status)} />
                )}
              </div>
            </div>
            <div className="divide-y">
              {s.lines.map((l) => (
                <div key={l.id} className="px-4 py-2 flex items-center gap-3">
                  {l.imageUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={l.imageUrl} alt="" className="w-8 h-8 rounded object-cover shrink-0" />
                  ) : (
                    <div className="w-8 h-8 rounded bg-muted shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <ProductLink productId={l.productId} sku={l.productSku} name={l.productName} />
                    {l.lineSku && l.lineSku !== l.productSku && (
                      <p className="text-xs text-muted-foreground">For sales line {l.lineSku}</p>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">Qty: <span className="font-mono font-medium text-foreground">{l.qty}</span></span>
                </div>
              ))}
            </div>
          </div>
        )
      })}

      {/* Ship dialog */}
      {shipDialogId && (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md" initialFocus={trackingRef}>
            <DialogHeader>
              <DialogTitle>{editingShipmentId === shipDialogId ? 'Edit Tracking' : 'Ship Parcel'}</DialogTitle>
              <p className="text-sm text-muted-foreground">{parcelLabel(shipments.findIndex((s) => s.id === shipDialogId), shipments.length)}</p>
            </DialogHeader>
            <div className="space-y-4">
              <ShipParcelFields
                editing={editingShipmentId === shipDialogId}
                carriers={carriers}
                carrier={service}
                onCarrierChange={setService}
                tracking={tracking}
                onTrackingChange={setTracking}
                savedTracking={shipments.find((s) => s.id === shipDialogId)?.trackingNumber ?? null}
                trackingRef={trackingRef}
                onEnter={() => handleShip(shipDialogId)}
              />
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" className={TOUCH} onClick={() => { setShipDialogId(null); setEditingShipmentId(null) }} disabled={isPending}>Cancel</Button>
              <Button className={TOUCH} onClick={() => handleShip(shipDialogId)} disabled={isPending}>
                {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}{editingShipmentId === shipDialogId ? 'Save Tracking' : 'Confirm Shipment'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main detail
// ---------------------------------------------------------------------------
export function SoDetailClient({ order: so, warehouses, returnReasons = [], returnConditionCheckEnabled = false, returnsInTransitEnabled = false, allocatableWarehouseIds, currencies, externalOrderLinks, wmsOrderStatus, wmsPushState, mergeCandidate, mergeHold = null, shopRefundDue, stockLevels, initialAllocations, initialShipments, fulfillmentRequirements, carriers, deliveryTrackingEnabled, accountingAvailable, accountingInvoiceUrlTemplate, accountingSyncEnabled, currentUserRole, rejectedAccountingSyncs, paidWithoutInvoice, quoteEmailEnabled = false, editForm, exchangeOffer = null, pegs = [], invoiceDeleteState }: Props) {
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [showRefund, setShowRefund] = useState(false)
  const [showArrival, setShowArrival] = useState(false)
  const [arrivalNotice, setArrivalNotice] = useState<string | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  const [showAddresses, setShowAddresses] = useState(false)
  const [showEdit, setShowEdit] = useState(false)
  const [showRefunds, setShowRefunds] = useState(false)
  const [showColPicker, setShowColPicker] = useState(false)
  const [showInvoice, setShowInvoice] = useState(false)
  const [showPayment, setShowPayment] = useState<{ refundId?: string; creditNoteNumber?: string } | null>(null)
  const [deleteEligibility, setDeleteEligibility] = useState<RefundDeleteEligibility | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; creditNoteNumber: string | null } | null>(null)
  const [visibleCols, setVisibleCols] = useState<Set<OptCol>>(new Set())
  const toast = useToast()
  // An action's refusal is shown where the button that caused it is (and announced by a toast).
  const [pageError, setPageError] = useState<{ area: ErrorArea; message: string } | null>(null)
  const clearError = () => setPageError(null)
  function fail(area: ErrorArea, raw: unknown, fallback?: string) {
    const message = errorSentence(raw, fallback)
    setPageError({ area, message })
    // A dialog shows its own: a toast over a modal dialog is outside it.
    if (area !== 'invoice-dialog') toast.error(message)
  }
  const errorAt = (area: ErrorArea, className = '') => (pageError?.area === area
    ? <p role={area === 'invoice-dialog' ? 'alert' : undefined} className={`text-sm text-destructive ${className}`} data-testid={`${area}-error`}>{pageError.message}</p>
    : null)
  const [notice, setNotice] = useState('')
  const [justCompleted, setJustCompleted] = useState(false)
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  /**
   * o3d-1vuv: a refusal from deletePayment, shown NEXT TO the receipt it refused rather than in the
   * page-level error line far above the payments block. A refusal whose remedy is a button is
   * useless if the operator cannot see both at once — and until this change the result of
   * deletePayment was DISCARDED entirely, so the refusal would not have appeared anywhere at all.
   */
  const [paymentRefusal, setPaymentRefusal] = useState<{ paymentId: string; message: string; code?: string; assertableRegistrationIds?: string[] } | null>(null)
  const [neverExistedReason, setNeverExistedReason] = useState('')
  // o3d-1vuv: the payment reference an operator read off the invoice in the accounting system, for a
  // registration that failed without recording one. IMS asks about THAT payment; it does not take the
  // typing of it as a claim that anything was reversed.
  const [assertedPaymentReference, setAssertedPaymentReference] = useState('')
  // WHICH receipt is being resolved this way, held separately from the refusal CODE on purpose: the
  // code changes with every answer the ledger gives ("that payment is on another invoice", "it is
  // still AUTHORISED"), and a field that vanished on the first correctable mistake would put the
  // operator straight back into the dead end this whole path exists to remove.
  const [undecidedAttempt, setUndecidedAttempt] = useState<string | null>(null)
  const [allocations, setAllocations] = useResyncedState<AllocationRow[]>(initialAllocations)
  const [shipments, setShipments] = useResyncedState<ShipmentRow[]>(initialShipments)
  const requirementsByLine = new Map(fulfillmentRequirements.map((row) => [row.lineId, row.requirements]))

  // Sync client state from server props when router.refresh() delivers fresh data.
  // This eliminates the race between refreshAllocations() and router.refresh() —
  // whichever completes last, state ends up correct.

  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const sym = symbolMap[so.currency] ?? so.currency
  const symPos = positionMap[so.currency] ?? 'PREFIX'
  const money = (n: number) => formatMoney(n, sym, symPos)
  const baseMoney = (n: number) => formatMoney(n, baseCurrency.symbol, baseCurrency.symbolPosition)

  // ONE basis for every figure on this page (lib/domain/sales/sales-order-money-view.ts): the basis the order's amounts are STORED in
  // (a WooCommerce order is net whatever the storefront displays), each line carrying its own VAT, shipping grossed up exactly as the
  // invoice is sent. Nothing here multiplies by the header rate.
  const vatRate = so.taxRatePercent ?? 0
  const moneyOrder = moneyViewOrderOf(so)
  const view = salesOrderMoneyView(moneyOrder)
  // A recorded credit note's VAT and gross are not stored: they are priced from the tax code the line posts under at TODAY's rate.
  const ESTIMATE_NOTE = 'VAT estimated at the current tax rate; the accounting system holds the posted figure'
  const hasLineVat = view.lines.some((l) => l.vat !== 0) || vatRate > 0

  const hasShipments = shipments.length > 0
  // Filter out Delivered action if delivery tracking is not enabled
  // A quote is a draft that cannot be processed until it is converted (the server refuses the move too), so it offers Convert to order instead of Process.
  const nextActions = (so.isQuote ? [] : nextStatusActions(so.status, deliveryTrackingEnabled)).map((a) => ({ ...a, icon: STATUS_ACTION_ICON[a.target] ?? Package }))
  const canCancel = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'].includes(so.status)
  const canDelete = ['DRAFT', 'PENDING_PAYMENT'].includes(so.status)
  // o3d-0zy: predict the o3d-5r8 delete refusal instead of letting the operator walk into it. Every
  // non-draft order queues a sales invoice, so with accounting sync on, Delete on a PENDING_PAYMENT
  // order always refuses and Cancel is the actual path. Disabled-with-a-reason rather than hidden:
  // other blockers (WMS push link, daily batch, refunds) are still only known to the server.
  const deleteBlock = resolveSalesOrderDeleteBlock({
    status: so.status,
    accountingInvoiceId: so.accountingInvoiceId ?? null,
    accountingSyncEnabled,
  })
  // The same rule the updateSalesOrder action applies, so a disabled Edit says why instead of letting the operator walk into the refusal.
  const editInput = {
    status: so.status,
    allocations: allocations.length,
    shipments: shipments.length,
    committedShipments: shipments.filter((shipment) => shipment.status !== 'PENDING').length,
    shippedShipments: shipments.filter((shipment) => shipment.status === 'SHIPPED').length,
    accountingInvoiceId: so.accountingInvoiceId ?? null,
    wmsPush: so.wmsPush !== null,
    hasExternalSource: so.hasExternalSource,
    refunds: so.refunds.length,
    refundStatus: so.refundStatus,
    payments: so.payments.length,
    paid: so.paidAt !== null,
    storeCreditForeign: so.storeCreditForeign,
    invoiceRecords: so.invoiceNumber ? 1 : 0,
    productlessLines: so.lines.filter((l) => !l.productId).length,
  }
  const editBlock = resolveSalesOrderEditBlock(editInput)
  // What the page offers: the full edit; only addresses and notes (a dispatched order); or nothing, with the reason.
  const editScope = resolveSalesOrderEditScope(editInput)
  // A confirmed edit re-reserves stock, so the server also asks for the permission to allocate (sales.process); a draft edit and an addresses-and-notes edit need only sales.create.
  const canEditOrder = hasPermission(currentUserRole, 'sales.create') && (so.status === 'DRAFT' || editScope.scope === 'ADDRESS_NOTES' || hasPermission(currentUserRole, 'sales.process'))
  // Refund is allowed once shipped (also partly), or to top up an already partially-refunded order.
  // Reads the orthogonal refundStatus so it keeps working once a partial refund no
  // longer forces the lifecycle status to PARTIALLY_REFUNDED (epic stage 3).
  // An undispatched order is refundable here to record an exchange (the one return that keeps the order alive), where the exchange is offered for it,
  // and where its invoice is posted and only a refund made here lets it be cancelled (`refundBeforeCancel`).
  // A partly shipped order is refundable too: refunding the units that will not be sent is how it gets finished.
  const canRefund = hasPermission(currentUserRole, 'sales.refund') && canRefundOrder({ status: so.status, refundStatus: so.refundStatus, partlyShipped: so.partlyShipped === true, exchangeOffered: exchangeOffer?.offered === true, refundBeforeCancel: so.refundBeforeCancel, amountLeft: (so.refundAmountLeft ?? 0) > 0, booked: { hasPayment: so.payments.some((p) => !p.refundId), hasInvoice: Boolean(so.invoiceNumber), paidAt: so.paidAt ? new Date(so.paidAt) : null } })
  const markShippedInput = { status: so.status, shipmentStatuses: shipments.map((shipment) => shipment.status), outstandingQty: so.shipmentOutstandingQty, archived: so.archived }
  const withdrawalUndecided = Boolean(so.withdrawalHoldAt) && !so.withdrawalApproved
  const withdrawalHoldShown = showWithdrawalHold(so)
  const showMarkShipped = hasPermission(currentUserRole, 'sales.process') && canMarkShipped({ ...markShippedInput, withdrawalUndecided })
  // Said in place of the button when only the undecided request takes it away.
  const markShippedWithheld = hasPermission(currentUserRole, 'sales.process') && !showMarkShipped && canMarkShipped(markShippedInput)
  const markShippedBlock = so.awaitingPayment ? AWAITING_PAYMENT_HINT : so.refundWaitingAccounting ? WAITING_REFUND_REFUSAL : null
  const canRetryRefundAccounting = hasPermission(currentUserRole, 'sales.refund')
  // Only goods that left can come back; also after a full refund, whose parcel may still be on its way.
  const canBookArrival = hasPermission(currentUserRole, 'stock_control.adjust')
    && (so.shipmentStatuses.includes('SHIPPED') || ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(so.status))
  // o3d-ngmt.22: whether each refund can be deleted, asked of the server (which owns every rule). Nothing is asked, and no control shown, unless the refund
  // permission is held and there is a refund; the server answers `enabled: false` while the switch is off.
  const refundCount = so.refunds.length
  const deleteEligibilityAsked = canRetryRefundAccounting && refundCount !== 0
  // Nothing is asked (no permission or no refund): drop any earlier answer in the same render.
  useRenderSync([deleteEligibilityAsked], () => { if (!deleteEligibilityAsked) setDeleteEligibility(null) })
  useEffect(() => {
    if (!deleteEligibilityAsked) return
    let cancelled = false
    getRefundDeleteEligibility(so.id).then((result) => { if (!cancelled) setDeleteEligibility(result) }).catch(() => { if (!cancelled) setDeleteEligibility(null) })
    return () => { cancelled = true }
  }, [so.id, refundCount, canRetryRefundAccounting, deleteEligibilityAsked])

  // Compute qty already committed in non-PENDING shipments for partial fulfillment
  const committedByLine = calculateClientCoverageByLine(
    requirementsByLine,
    shipments
      .filter((shipment) => shipment.status !== 'PENDING')
      .flatMap((shipment) => shipment.lines.map((line) => ({
        lineId: line.lineId,
        productId: line.productId,
        qty: line.qty,
      }))),
  )
  const shippedByLine = calculateClientCoverageByLine(
    requirementsByLine,
    shipments.filter((shipment) => shipment.status === 'SHIPPED').flatMap((shipment) => shipment.lines),
  )
  // Refunded quantities are no longer outstanding demand — exclude them from the
  // "unfulfilled" check and the allocation panel's remaining/backorder math so a
  // refunded line isn't offered for allocation.
  const refundedByLine = new Map<string, number>()
  for (const refund of so.refunds) {
    for (const rl of refund.lines) {
      if (!rl.salesOrderLineId || rl.qty <= 0) continue
      refundedByLine.set(rl.salesOrderLineId, (refundedByLine.get(rl.salesOrderLineId) ?? 0) + rl.qty)
    }
  }
  const allocatableWarehouses = returnConditionCheckEnabled ? warehouses.filter((w) => !isQuarantineWarehouseType(w.type)) : warehouses
  const shortLines = findShortLines(so.lines, requirementsByLine, allocations, committedByLine, refundedByLine)
  const shortStatuses = shortLineStatuses(
    shortLines.map((l) => ({ lineId: l.id, productId: l.productId, short: l.short, oversellAllowed: l.oversellAllowed, isKit: l.productType === 'KIT' })),
    requirementsByLine,
    freeStockByWarehouse(stockLevels, allocatableWarehouseIds),
  )
  const hasUnfulfilledLines = so.lines.some((l) => {
    if (!l.productId) return false
    const committed = committedByLine.get(l.id) ?? 0
    const refunded = refundedByLine.get(l.id) ?? 0
    return committed + refunded < l.qty
  })

  // Show allocation panel when PROCESSING/ALLOCATED/PICKING/PACKING AND (no shipments OR unfulfilled
  // lines remain).
  //
  // o3d-0i5y r3: PICKING/PACKING were added because they are the states a SHORT order is HELD in.
  // The whole panel was hidden there, so an order that despatched everything raised against it while
  // still owing quantity had no allocate button, no create-shipments button and no route forward at
  // all — the r1 warning told the operator to ship the remainder from a screen that did not exist.
  // `hasUnfulfilledLines` is what keeps this narrow: an order simply being picked, with every line
  // covered by a committed shipment, shows nothing new.
  const showAllocations = ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'].includes(so.status) && (!hasShipments || hasUnfulfilledLines)
  // o3d-4kfh r6 (Codex finding 4): CANCELLED is in the list too, but ONLY so the operator can see
  // and discard shipments that are still sitting on a cancelled order. A cancelled order normally
  // has none — `cancelSalesOrderFulfillmentState` deletes them in the same transaction as the
  // cancel — but if one is there it blocks component-graph edits, it can no longer be advanced or
  // dispatched, and hiding it left the refusal naming a repair the operator could not reach.
  const trackingEntries = orderTrackingEntries(shipments, so.trackingNumber, so.shippingService)
  const showShipments = ['ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'].includes(so.status) && hasShipments

  const refreshAllocations = useCallback(() => {
    getOrderAllocations(so.id).then(setAllocations)
    getOrderShipments(so.id).then(setShipments)
  }, [so.id, setAllocations, setShipments])

  function handleStatusChange(target: SoStatus) {
    setNotice('')
    setJustCompleted(false)
    if (target === 'ALLOCATED') {
      clearError()
      startTransition(async () => {
        const result = await autoAllocateOrder(so.id)
        if (result.success) {
          if (so.status === 'PROCESSING' && showMarkShipped && !result.allocationCount && !result.unallocatedQty) setNotice(NOTHING_TO_ALLOCATE_NOTICE)
          else if ((result.unallocatedQty ?? 0) > 0) toast.warning(`${result.unallocatedQty} unit(s) remain unallocated.`)
          else toast.success('Stock allocation updated.')
          refreshAllocations(); router.refresh()
        }
        else {
          if ((result.allocationCount ?? 0) > 0) refreshAllocations()
          fail('header', result.error, 'The stock was not allocated.')
        }
      })
      return
    }
    clearError()
    startTransition(async () => {
      const result = await updateSalesOrderStatus(so.id, target)
      if (result.success) {
        // Completing has its own message on the page, with the way to the completed orders.
        if (target !== 'COMPLETED') toast.success(`Order is now ${statusSpec('salesOrder', target).label}.`)
        setJustCompleted(target === 'COMPLETED'); router.refresh()
      }
      else fail('header', result.error, 'The order status was not changed.')
    })
  }

  // Not a STATUS_FLOW action: that would offer it in bulk too.
  function handleMarkShipped() {
    if (!confirm(markShippedConfirmText(so.hasExternalSource, so.status, so.withdrawalApproved))) return
    clearError()
    setNotice('')
    startTransition(async () => {
      const result = await markSalesOrderShipped(so.id)
      if (result.success) { toast.success('Order marked as shipped.'); router.refresh() }
      else fail('header', result.error, 'The order was not marked as shipped.')
    })
  }

  function handleCancel() {
    if (!confirm('Cancel this order?')) return
    clearError()
    startTransition(async () => {
      const result = await updateSalesOrderStatus(so.id, 'CANCELLED')
      if (result.success) { toast.success('Order cancelled.'); router.refresh() }
      else fail('header', result.error, 'The order was not cancelled.')
    })
  }

  function handleCloseWithoutRefund() {
    if (!confirm(
      'Close this order WITHOUT a refund?\n\n'
      + 'Part of it has shipped and its accounting invoice has been voided or deleted, so there is no invoice to credit. '
      + 'The order becomes COMPLETED, the units that have not shipped are released back to stock, and the Allocated Inventory held for them is reversed. '
      + 'No refund or credit note is created and WooCommerce is not told. This cannot be undone.',
    )) return
    clearError()
    startTransition(async () => {
      const result = await closeOrderWithoutRefund(so.id)
      if (!result.success) { fail('header', result.error, 'The order was not closed.'); return }
      if (result.warning) { setPageError({ area: 'header', message: result.warning }); toast.warning(result.warning) }
      else toast.success('Order closed without a refund.')
      router.refresh()
    })
  }

  // Nothing is written here: the new order form opens pre-filled, and only saving it creates an order.
  function handleClone() {
    const refusal = cloneRefusal(so)
    if (refusal) { fail('header', refusal); return }
    router.push(`/sales?cloneFrom=${encodeURIComponent(so.id)}`)
  }

  function handleDelete() {
    // Belt and braces with the disabled button: the server refuses anyway, but there is no reason to
    // send a request whose answer we already have.
    if (deleteBlock) { fail('header', deleteBlock.reason); return }
    if (!confirm('Permanently delete this order?')) return
    startTransition(async () => {
      const result = await deleteSalesOrder(so.id)
      if (result.success) { toast.success('Order deleted.'); router.push('/sales') }
      else fail('header', result.error, 'The order was not deleted.')
    })
  }

  // Derive paid status from invoice payments (no manual toggle)
  const invoicePayments = so.payments.filter((p) => !p.refundId)
  const totalPaid = invoicePayments.reduce((s, p) => s + p.amount, 0)
  const invoiceBalance = so.totalForeign - totalPaid
  const isPaid = so.invoiceNumber != null && invoiceBalance <= 0.01
  const isPartiallyPaid = so.invoiceNumber != null && totalPaid > 0.01 && invoiceBalance > 0.01

  // GREEN MEANS THE LEDGER AGREES (o3d-lgo.15). Everything above is IMS's own view of the money: a
  // "Paid" badge said only that IMS was told it arrived. Registering the receipt against the accounting
  // invoice is a separate sync that can fail, be cancelled, or never be queued at all — and this badge
  // was an unconditional green over all three, so IMS claimed a settlement the ledger had no record of
  // and nothing anywhere said so.
  const settlement = so.settlement
  const settlementSuffix =
    settlement.status === 'AWAITING_LEDGER' ? ' · awaiting ledger'
    : settlement.status === 'LEDGER_REJECTED' ? ' · LEDGER REJECTED'
    : settlement.status === 'NOT_SENT' ? ' · NOT SENT TO LEDGER'
    : settlement.status === 'PARTIALLY_SETTLED' ? ' · PART PAID IN LEDGER'
    : settlement.status === 'LEDGER_UNMATCHED' ? ' · PAID IN LEDGER ONLY'
    // Not "rejected" and not "not sent": an attempt was made and what the ledger did with it was
    // never recorded. Naming it as either of the other two sends someone to the wrong place.
    : settlement.status === 'LEDGER_UNDECIDED' ? ' · LEDGER OUTCOME UNKNOWN'
    : settlement.status === 'OVER_SETTLED' ? ' · OVER-PAID IN LEDGER'
    // o3d-nf9i r3: an operator's assertion is not the ledger's word. Shown as its own state so the
    // badge never reads the same as a confirmed settlement.
    : settlement.status === 'ASSERTED_UNVERIFIED' ? ' · ASSERTED, NOT VERIFIED'
    // o3d-f709 r2: the registration was retired as if nothing had been sent and it still names the
    // payment the ledger issued. Not "not sent" — that is the inverse of what the id says.
    : settlement.status === 'LEDGER_UNRESOLVED' ? ' · RETIRED, PAYMENT UNRESOLVED'
    // o3d-r948 r2: the ledger took the payment, and IMS cannot read what its own registration says
    // that payment settled — so no amount has been compared. Not "part paid" (nothing measured a
    // shortfall) and emphatically not a plain green "Paid".
    : settlement.status === 'SETTLEMENT_AMOUNT_UNREADABLE' ? ' · AMOUNT NOT CHECKED'
    : ''
  // Neither badge above can speak for an order with no local payment rows, so the verdict needs its own
  // chip whenever there is something to say: a disagreement, or a payment still on its way.
  const standaloneSettlement =
    !isPaid && !isPartiallyPaid && (settlement.discrepancy || settlement.status === 'AWAITING_LEDGER')
  const settlementTone = TONE_CLASSES[settlement.discrepancy ? 'danger' : settlement.status === 'AWAITING_LEDGER' ? 'warning' : 'success'].soft

  /** A refused receipt: kept against the receipt, and announced. */
  function refusePayment(refusal: NonNullable<typeof paymentRefusal>) {
    const message = errorSentence(refusal.message)
    setPaymentRefusal({ ...refusal, message })
    toast.error(message)
  }

  function handleGenerateInvoice() {
    startTransition(async () => {
      const result = await generateInvoiceNumber(so.id)
      if (result.success) { toast.success('Invoice number generated.'); router.refresh() }
      else fail('header', result.error, 'No invoice was generated.')
    })
  }

  function handleRetryRefundAccounting(refundId: string) {
    clearError()
    startTransition(async () => {
      const result = await retryRefundAccounting(refundId)
      if (result.success) { toast.success('Refund accounting retried.'); router.refresh() }
      else fail('refunds', result.error, 'The refund accounting was not retried.')
    })
  }

  function toggleCol(col: OptCol) {
    setVisibleCols((prev) => { const n = new Set(prev); if (n.has(col)) n.delete(col); else n.add(col); return n })
  }

  function handleEmailOrder() {
    clearError()
    startTransition(async () => {
      const result = await sendSalesOrderEmail(so.id)
      if (result.success) toast.success('Order confirmation sent to ' + so.customerEmail)
      else fail('header', result.error, 'The order confirmation was not sent.')
    })
  }

  function handleConvertQuote() {
    clearError()
    let overrideNote: string | undefined
    if (so.quoteExpired) {
      const note = window.prompt(`This quote expired on ${so.quoteValidUntil}. To convert it anyway, say why its prices still stand:`)
      if (note === null) return
      if (!note.trim()) { fail('header', 'A note is needed to convert an expired quote.'); return }
      overrideNote = note.trim()
    } else if (!confirm('Convert this quote to an order? It stays a draft (prices unchanged) until you confirm it.')) {
      return
    }
    startTransition(async () => {
      const result = await convertQuoteToOrder(so.id, overrideNote ? { overrideNote } : undefined)
      if (result.success) { toast.success('Quote converted to an order.'); router.refresh() }
      else fail('header', result.error, 'The quote was not converted.')
    })
  }

  function handleSendQuote() {
    clearError()
    startTransition(async () => {
      const result = await sendQuoteEmail(so.id)
      if (result.success) {
        toast.success(result.alreadyQueued ? 'This quote is already queued for sending.' : 'Quote queued for ' + so.customerEmail + '. It is sent by the email queue, not instantly.')
        router.refresh()
      } else fail('header', result.error, 'The quote email was not queued.')
    })
  }

  function handleEmailInvoice(area: 'header' | 'invoice' | 'invoice-dialog') {
    clearError()
    startTransition(async () => {
      const result = await sendInvoiceEmail(so.id)
      if (result.success) toast.success('Invoice sent to ' + so.customerEmail)
      else fail(area, result.error, 'The invoice email was not sent.')
    })
  }

  return (
    <div className="space-y-4 max-w-5xl">
      {/* Status + Actions */}
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge domain="salesOrder" status={so.status} label={so.isQuote ? 'Quote' : undefined} />
        {so.awaitingPayment && <AwaitingPaymentBadge />}
        {so.isQuote && (
          <span className="text-sm text-muted-foreground">
            {so.quoteValidUntil ? `Valid until ${so.quoteValidUntil}` : 'No validity date'}
            {so.quoteSentAt ? `, queued for sending ${formatDateTime(so.quoteSentAt)}` : ''}
          </span>
        )}
        {so.quoteExpired && (
          <span className="inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200">Expired</span>
        )}
        {(() => {
          const fulfilment = summariseFulfilment(so.status, shipments.map((sh) => sh.status), so.shipmentOutstandingQty)
          return fulfilment ? (
            <span title="Fulfilment progress, derived from this order's shipments">
              <StatusBadge domain="fulfilment" status={fulfilment.tone} label={fulfilment.label} />
            </span>
          ) : null
        })()}
        {showAllocations && stockShortageChips(shortLines.map((l) => ({ lineId: l.id, short: l.short })), shortStatuses).map((chip) => (
          <span key={chip.text} data-testid="stock-shortage-chip" className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-sm font-medium ${SHORT_TONE_CLASS[chip.tone]}`}>
            <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />{chip.text}
          </span>
        ))}
        <span
          data-testid="invoicing-state-badge"
          title="Whether an invoice exists for this order. Independent of the order status: a cancelled order keeps the state it had."
        >
          <StatusBadge domain="salesInvoicing" status={so.invoicingState} />
        </span>
        {so.refundStatus !== 'NONE' && <StatusBadge domain="refund" status={so.refundStatus} />}
        {isPaid && (
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-sm font-medium ${settlementTone}`}
            title={settlement.detail}
          >
            {settlement.discrepancy && <AlertTriangle className="h-3.5 w-3.5" />}
            Paid{settlementSuffix}
          </span>
        )}
        {isPartiallyPaid && (
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-sm font-medium ${TONE_CLASSES.warning.soft}`}
            title={settlement.detail}
          >
            {settlement.discrepancy && <AlertTriangle className="h-3.5 w-3.5" />}
            Part paid{settlementSuffix}
          </span>
        )}
        {standaloneSettlement && (
          /*
            THE VERDICT WHEN NEITHER BADGE ABOVE RENDERS. Both are derived from LOCAL payment rows, and an
            imported paid order has none — WooCommerce sets paidAt and the receipt is registered straight
            from the invoice follow-up. So the most common paid order in the system showed no badge, and
            with it no settlement state: a rejected or unsent payment on exactly those orders would have
            been invisible, which is the thing this whole change exists to prevent (Codex, PR #582 round 7).
            LEDGER_UNMATCHED lands here too — nothing is paid locally, by definition.
          */
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-sm font-medium ${settlementTone}`}
            title={settlement.detail}
          >
            {settlement.discrepancy && <AlertTriangle className="h-3.5 w-3.5" />}
            {settlement.status === 'LEDGER_UNMATCHED' ? 'PAID IN LEDGER ONLY'
              // NOT prefixed "Paid": nothing here is paid, and the whole point of the state is that
              // nobody can say what the ledger holds.
              : settlement.status === 'LEDGER_UNDECIDED' ? 'LEDGER OUTCOME UNKNOWN'
              : `Paid${settlementSuffix}`}
          </span>
        )}

        {/* o3d-e1yb [wdraw]: a hold placed by an EU withdrawal request. It blocks
            the inbound storefront status sync AND the WMS release pass, so
            without this control the order stays held forever once the customer's
            request is rejected. Deliberately an operator decision: releasing
            re-pushes the goods to the warehouse. */}
        {so.handLinkedStatusHold && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-sm font-medium text-amber-700 dark:text-amber-400"
            title={`${so.handLinkedStatusHold.detail} ${so.handLinkedStatusHold.inWarehouse ? 'IMS does not cancel the warehouse order; the Exceptions page lists the task for it.' : 'This order is held from the warehouse until the row under Sync > Exceptions is marked handled.'}`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            {so.handLinkedStatusHold.inWarehouse
              ? `${so.handLinkedStatusHold.kind === 'withdrawal' ? 'Withdrawal requested in WooCommerce' : 'Cancelled in WooCommerce'} — already sent to the warehouse: stop it in the warehouse system`
              : so.handLinkedStatusHold.kind === 'unverified'
                ? 'Held from the warehouse: WooCommerce status not verified — check it, then mark handled'
                : `Held from the warehouse until handled (${so.handLinkedStatusHold.kind === 'withdrawal' ? 'withdrawal requested' : 'cancelled'} in WooCommerce)`}
          </span>
        )}

        {withdrawalHoldShown && so.withdrawalHoldAt && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-sm font-medium text-amber-700 dark:text-amber-400"
            title={`The customer filed an EU right-of-withdrawal request on ${new Date(so.withdrawalHoldAt).toLocaleString()}. This order will not be sent to or released back to the warehouse until the hold is released.`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            Withdrawal hold
          </span>
        )}

        <div className="flex items-center gap-1.5 ml-auto flex-wrap">
          {/* Withdrawal hold release — before the workflow actions, because
              while it is set the workflow cannot move the order anyway. */}
          {withdrawalHoldShown && hasPermission(currentUserRole, 'sales.process') && (
            <Button
              size="sm" className={TOUCH}
              variant="outline"
              disabled={isPending}
              onClick={() => {
                if (!confirm(
                  'Release the withdrawal hold?\n\n'
                  + 'Only do this if the customer\u2019s withdrawal request was rejected or resolved. '
                  + 'The order stays On Hold; moving it back to Processing then re-sends it to the warehouse.',
                )) return
                clearError()
                startTransition(async () => {
                  // The request THIS PAGE showed, so a newer withdrawal filed since it was drawn is
                  // refused rather than silently cleared (o3d-rbyg r4).
                  const res = await releaseWithdrawalHold(so.id, { generation: so.withdrawalHoldGeneration })
                  if (!res.success) { fail('header', res.error, 'Could not release the withdrawal hold.'); return }
                  toast.success('Withdrawal hold released.')
                  router.refresh()
                })
              }}
            >
              Release withdrawal hold
            </Button>
          )}

          {/* Quote: the one click that makes it an order (a draft the operator then confirms), and the optional email. */}
          {so.isQuote && hasPermission(currentUserRole, 'sales.create') && (
            <Button size="sm" className={TOUCH} onClick={handleConvertQuote} disabled={isPending}>
              {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <ArrowRightLeft className="h-4 w-4 mr-1" />}
              Convert to order
            </Button>
          )}
          {so.isQuote && quoteEmailEnabled && so.customerEmail && hasPermission(currentUserRole, 'sales.process') && (
            <Button size="sm" className={TOUCH} variant="outline" onClick={handleSendQuote} disabled={isPending}>
              <Mail className="h-4 w-4 mr-1" />Send quote
            </Button>
          )}

          {/* Workflow */}
          {nextActions.map((a) => (
            <Button
              key={a.target}
              size="sm" className={TOUCH}
              onClick={() => handleStatusChange(a.target)}
              disabled={isPending || (so.awaitingPayment && AWAITING_PAYMENT_BLOCKED_TARGETS.includes(a.target))}
              title={so.awaitingPayment && AWAITING_PAYMENT_BLOCKED_TARGETS.includes(a.target) ? AWAITING_PAYMENT_HINT : undefined}
              aria-describedby={a.target === 'COMPLETED' ? 'complete-order-hint' : undefined}
            >
              {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <a.icon className="h-4 w-4 mr-1" />}
              {a.label}
            </Button>
          ))}

          {showMarkShipped && (
            // The reason lives on the wrapper, not the button: a disabled button swallows pointer events in several browsers.
            <span title={markShippedBlock ?? undefined} className="inline-flex">
              <Button size="sm" className={TOUCH} onClick={handleMarkShipped} disabled={isPending || markShippedBlock !== null}>
                {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <PackageCheck className="h-4 w-4 mr-1" />}
                Mark as shipped
              </Button>
              {markShippedBlock && <span className="sr-only">{markShippedBlock}</span>}
            </span>
          )}

          {markShippedWithheld && <span className="text-xs text-muted-foreground">{FINISH_WITHDRAWAL_REFUSAL}</span>}

          {/* Invoice. audit-H2: when the order is paid without an invoice on a
              manual/unset trigger (paidWithoutInvoice), show ONLY the amber chip
              — suppress the plain generate button and the pending-sync chip so
              there is a single, unambiguous affordance. */}
          {accountingAvailable && !so.isQuote && !so.invoiceNumber && !accountingSyncEnabled && !paidWithoutInvoice && (
            <Button variant="outline" size="sm" className={TOUCH} onClick={handleGenerateInvoice} disabled={isPending}>
              <FileText className="h-4 w-4 mr-1" />Generate Invoice
            </Button>
          )}
          {accountingAvailable && accountingSyncEnabled && !so.invoiceNumber && !so.accountingInvoiceId && so.status !== 'DRAFT' && !paidWithoutInvoice && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Clock className="h-3 w-3" />Invoice pending sync</span>
          )}
          {paidWithoutInvoice && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              <AlertTriangle className="h-3 w-3" /> Paid without invoice —{' '}
              <button type="button" onClick={handleGenerateInvoice} disabled={isPending} className="underline hover:no-underline disabled:opacity-50">
                generate now
              </button>
            </span>
          )}
          {/* audit-M-o2c: the paid→unpaid mismatch from deleting a payment on an
              advanced-status order is recorded as a payment_status_mismatch WARNING
              activity log (the durable, accurate signal). A read-time chip on
              `!paidAt` alone can't tell "shipped on credit, never paid" from
              "was paid then unpaid", so it isn't shown here; the existing
              Paid / Part paid indicators cover the payment state. */}

          {canRefund && (
            <Button type="button" variant="outline" size="sm" className={TOUCH} onClick={() => setShowRefund(true)} disabled={isPending}>
              <Undo2 className="h-4 w-4 mr-1" />Refund
            </Button>
          )}
          {canBookArrival && (
            <Button type="button" variant="outline" size="sm" className={TOUCH} onClick={() => { setArrivalNotice(null); setShowArrival(true) }} disabled={isPending}>
              <PackageCheck className="h-4 w-4 mr-1" />Book arrival
            </Button>
          )}
          {arrivalNotice && <span role="status" className="text-xs text-muted-foreground">{arrivalNotice}</span>}

          <span className="w-px h-5 bg-border mx-0.5" />

          {/* Edit order / Notes / Delete / WC */}
          {canEditOrder && (
            // The reason lives on the wrapper, not the button: a disabled button swallows pointer events in several browsers.
            <span title={editBlock?.reason} className="inline-flex">
              <Button variant="outline" size="sm" className={TOUCH} onClick={() => (editScope.scope === 'ADDRESS_NOTES' ? setShowAddresses(true) : setShowEdit(true))} disabled={isPending || editScope.scope === 'NONE' || (editScope.scope === 'FULL' && !editForm)} aria-describedby={editBlock ? 'edit-order-blocked-reason' : undefined}>
                <Pencil className="h-4 w-4 mr-1" />{editScope.scope === 'ADDRESS_NOTES' ? 'Edit addresses & notes' : so.isQuote ? 'Edit quote' : 'Edit order'}
              </Button>
              {editBlock && <span id="edit-order-blocked-reason" className="sr-only">{editBlock.reason}</span>}
            </span>
          )}
          <Button variant="outline" size="sm" className={TOUCH} onClick={() => setShowNotes(true)}>
            <Pencil className="h-4 w-4 mr-1" />Notes
          </Button>
          {externalOrderLinks?.map((link) => (
            <Button key={link.url} variant="outline" size="sm" className={TOUCH} onClick={() => window.open(link.url, '_blank')}>
              <ExternalLink className="h-4 w-4 mr-1" />{link.label}
            </Button>
          ))}
          {wmsOrderStatus && (
            <span className="inline-flex items-center self-center">
              <WmsOrderStatusChip status={wmsOrderStatus} />
            </span>
          )}
          {wmsPushState && (
            <span className="inline-flex items-center self-center">
              <WmsOrderPushChip orderId={so.id} push={wmsPushState} />
            </span>
          )}
          {shopRefundDue && (
            <span className="inline-flex items-center self-center">
              <ShopRefundBadge view={shopRefundDue} />
            </span>
          )}
          {mergeCandidate && (
            <span className="inline-flex items-center self-center">
              <MergeCandidateBadge view={mergeCandidate} />
            </span>
          )}
          {mergeHold && (
            <span className="inline-flex items-center self-center">
              <MergeHoldBadge view={mergeHold} />
            </span>
          )}
          {canCancel && (
            <Button variant="outline" size="sm" className={`text-destructive hover:text-destructive ${TOUCH}`} onClick={handleCancel} disabled={isPending}>
              <Ban className="h-4 w-4 mr-1" />Cancel
            </Button>
          )}
          {so.noRefundClose && (
            // Only for a partly shipped order whose invoice is gone (it cannot be cancelled, and a refund has no invoice to credit).
            <span title="Part of this order shipped and its invoice was voided or deleted. Close it without a refund: it becomes Completed and the unshipped units are released." className="inline-flex">
              <Button variant="outline" size="sm" className={TOUCH} onClick={handleCloseWithoutRefund} disabled={isPending}>
                <Ban className="h-4 w-4 mr-1" />Close without refund
              </Button>
            </span>
          )}
          {canDelete && (
            // The title lives on the wrapper, not the button: a disabled button swallows pointer
            // events in several browsers and would never show its own tooltip.
            <span title={deleteBlock?.reason} className="inline-flex">
              <Button
                variant="outline"
                size="sm"
                className={`text-destructive hover:text-destructive ${TOUCH}`}
                onClick={handleDelete}
                disabled={isPending || deleteBlock !== null}
              >
                <Trash2 className="h-4 w-4 mr-1" />Delete
              </Button>
            </span>
          )}

          {/* More actions dropdown (PDF, Email, Clone) */}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={`${TOUCH} max-lg:min-w-10 pointer-coarse:min-w-10`} aria-label="More actions" />}>
              <EllipsisVertical className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => window.open(`/api/sales-order/${so.id}`, '_blank')}>
                <FileText className="h-4 w-4 mr-1.5" />{so.isQuote ? 'Quote PDF' : 'Order PDF'}
              </DropdownMenuItem>
              {accountingAvailable && so.invoiceNumber && (
                <DropdownMenuItem onClick={() => window.open(`/api/invoice/${so.id}`, '_blank')}>
                  <FileText className="h-4 w-4 mr-1.5" />Invoice PDF
                </DropdownMenuItem>
              )}
              {orderPackingSlipAvailable(so.status) && (
                <DropdownMenuItem onClick={() => window.open(packingSlipUrl(so.id), '_blank')}>
                  <Package className="h-4 w-4 mr-1.5" />Packing Slip
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              {so.customerEmail && !so.isQuote && (
                <DropdownMenuItem onClick={handleEmailOrder} disabled={isPending}>
                  <Mail className="h-4 w-4 mr-1.5" />Email Order
                </DropdownMenuItem>
              )}
              {accountingAvailable && so.invoiceNumber && so.customerEmail && (
                <DropdownMenuItem onClick={() => handleEmailInvoice('header')} disabled={isPending}>
                  <Mail className="h-4 w-4 mr-1.5" />Email Invoice
                </DropdownMenuItem>
              )}
              {so.customerEmail && <DropdownMenuSeparator />}
              {hasPermission(currentUserRole, 'sales.create') && (
                <DropdownMenuItem onClick={handleClone} disabled={isPending}>
                  <Copy className="h-4 w-4 mr-1.5" />Clone
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {rejectedAccountingSyncs.length > 0 && (
        <Alert className="border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            <div className="space-y-2">
              <p className="font-medium">Accounting rejected the latest invoice update. Review the message, correct the document in IMS or accounting, then retry the failed sync from the sync dashboard.</p>
              <ul className="space-y-1 text-xs">
                {rejectedAccountingSyncs.map((sync) => (
                  <li key={sync.id}>
                    <span className="font-medium uppercase">{sync.connector}</span>
                    {' '}
                    {ACCOUNTING_SYNC_TYPE_LABEL[sync.type]} failed on {formatDateTime(sync.createdAt)}
                    {sync.retryCount > 0 ? ` after ${sync.retryCount} retries` : ''}: {sync.errorMessage}
                    {' '}{sync.standingNote}
                  </li>
                ))}
              </ul>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {errorAt('header')}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {nextActions.some((a) => a.target === 'COMPLETED') && (
        <p id="complete-order-hint" className="max-w-prose text-sm text-muted-foreground md:ml-auto md:text-right">{completeHint(deliveryTrackingEnabled)}</p>
      )}
      {justCompleted && (
        <p role="status" className="rounded-md bg-success-soft px-3 py-2 text-sm text-success-ink">
          {COMPLETED_NOTICE} <Link href={COMPLETED_ORDERS_HREF} className="font-medium underline">View completed orders</Link>
        </p>
      )}
      {/* o3d-1vuv: reverseLedgerPayment takes a FRESH session, so the step-up prompt has to be mounted. */}
      {stepUpDialog}

      {/* Header info */}
      <div className="rounded-md border p-4 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-3 text-sm *:min-w-0 [overflow-wrap:anywhere]" data-testid="so-header-info">
        <div>
          <span className="text-muted-foreground">Customer</span>
          <p className="font-medium">{so.customerName ?? '—'}</p>
          {so.customerEmail && <p className="text-xs text-muted-foreground">{so.customerEmail}</p>}
        </div>
        <div>
          <span className="text-muted-foreground">Shipping Address</span>
          {so.shippingAddress ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <p className="text-xs mt-0.5 flex items-center gap-1 flex-wrap">{(() => { const a = so.shippingAddress as Record<string, string>; const parts = [...[a.line1, a.line2, a.city, a.county, a.postcode].filter(Boolean)]; const countryStr = a.country ? countryName(so.shippingCountryCode) : ''; if (countryStr) parts.push(countryStr); return parts.join(', ') || '—' })()}{so.shippingCountryCode && <img src={`https://flagcdn.com/16x12/${so.shippingCountryCode.toLowerCase()}.png`} alt={so.shippingCountryCode} className="h-3 w-4 object-cover inline-block" />}</p>
          ) : <p className="text-muted-foreground">—</p>}
        </div>
        <div>
          <span className="text-muted-foreground">Source</span>
          <p className="font-medium">{so.sourceLabel}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Ship From</span>
          <p className="font-medium">{so.shipFromWarehouseName ?? '—'}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Shipping Service</span>
          <p className="font-medium">{so.shippingService ?? '—'}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Currency</span>
          <p className="font-medium">{so.currency} ({sym})</p>
        </div>
        {!isEnglishOrderLanguage(so.language) && (
          <div>
            <span className="text-muted-foreground">Order language</span>
            <p className="font-medium">{orderLanguageName(so.language)}</p>
          </div>
        )}
        {so.paymentMethodTitle && (
          <div>
            <span className="text-muted-foreground">Payment</span>
            <p className="font-medium">{so.paymentMethodTitle}</p>
          </div>
        )}
        <div>
          <span className="text-muted-foreground">Order Date</span>
          <p className="font-medium">{formatDateTime(so.externalOrderDate ?? so.createdAt, { day: 'numeric', month: 'short', year: 'numeric' })}{', '}{formatDateTime(so.externalOrderDate ?? so.createdAt, { hour: '2-digit', minute: '2-digit' })}</p>
        </div>
        {so.expectedDelivery && <div><span className="text-muted-foreground">Expected Delivery</span><p className="font-medium">{formatDateTime(so.expectedDelivery, { day: 'numeric', month: 'long', year: 'numeric' })}</p></div>}
        {so.salesRep && <div><span className="text-muted-foreground">Sales Rep</span><p className="font-medium">{so.salesRep}</p></div>}
        {trackingEntries.length > 0 && (
          <div>
            <span className="text-muted-foreground">Tracking</span>
            <ul className="space-y-0.5">
              {trackingEntries.map((entry) => {
                const url = deliveryTrackingEnabled ? getTrackingUrl(entry.carrier, entry.trackingNumber) : null
                return (
                  <li key={entry.trackingNumber} className="flex flex-wrap items-center gap-x-2 text-xs">
                    {url ? (
                      <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 break-all font-medium font-mono text-primary hover:underline">
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />{entry.trackingNumber}
                      </a>
                    ) : <span className="break-all font-medium font-mono">{entry.trackingNumber}</span>}
                    {entry.parcel && <span className="text-muted-foreground">{entry.parcel}</span>}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
        {so.shippedAt && <div><span className="text-muted-foreground">Shipped</span><p className="font-medium">{formatDateTime(so.shippedAt, { day: 'numeric', month: 'long', year: 'numeric' })}</p></div>}
        {!so.costsHidden && <OrderCostFigures cogsText={so.cogsBase != null ? baseMoney(so.cogsBase) : '—'} marginPercent={so.profitMarginPercent} partlyShipped={so.partlyShipped === true} />}
        {so.notes && <div className="md:col-span-2"><span className="text-muted-foreground">Customer Notes</span><p className="mt-0.5 whitespace-pre-wrap">{so.notes}</p></div>}
        {so.internalNotes && <div className="md:col-span-2"><span className="text-muted-foreground">Private Notes</span><p className="mt-0.5 whitespace-pre-wrap text-muted-foreground italic">{so.internalNotes}</p></div>}
      </div>
      {so.wooDutyTax && (
        <div className="mt-3 rounded-md border border-border p-3 text-sm" data-testid="woo-duty-tax">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="text-sm font-medium">Duty and tax</h3>
            <span className="text-xs text-muted-foreground">from WooCommerce (read-only; IMS does not recalculate these)</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
            {so.wooDutyTax.iossNumber && <div><dt className="text-muted-foreground">IOSS number</dt><dd className="font-mono">{so.wooDutyTax.iossNumber}</dd></div>}
            {so.wooDutyTax.deliveryTerm && <div><dt className="text-muted-foreground">Delivery term</dt><dd className="font-mono">{so.wooDutyTax.deliveryTerm}</dd></div>}
            {so.wooDutyTax.dutyComponent && <div><dt className="text-muted-foreground">Duty</dt><dd className="font-mono">{formatMoneyDecimalString(so.wooDutyTax.dutyComponent, sym)}</dd></div>}
            {so.wooDutyTax.taxComponent && <div><dt className="text-muted-foreground">Import VAT</dt><dd className="font-mono">{formatMoneyDecimalString(so.wooDutyTax.taxComponent, sym)}</dd></div>}
            {so.wooDutyTax.handlingComponent && <div><dt className="text-muted-foreground">Handling fee (in duty)</dt><dd className="font-mono">{formatMoneyDecimalString(so.wooDutyTax.handlingComponent, sym)}</dd></div>}
          </dl>
          {so.lines.some((l) => l.wcCustomsUnitValue != null) && (
            <div className="mt-2 text-xs">
              <p className="text-muted-foreground">Customs value per unit (set in WooCommerce)</p>
              <ul className="font-mono">
                {so.lines.filter((l) => l.wcCustomsUnitValue != null).map((l) => (
                  <li key={l.id}>{l.sku || l.description}: {formatMoneyDecimalString(l.wcCustomsUnitValue!, sym)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Lines table */}
      <div className="rounded-md border">
        <div className="border-b px-4 py-2 bg-muted/50 flex items-center justify-between">
          <h2 className="text-sm font-medium">Line Items</h2>
          <div className="relative">
            <Button variant="ghost" size="sm" className={`h-7 ${TOUCH}`} onClick={() => setShowColPicker((v) => !v)}>
              <Settings2 className="h-3.5 w-3.5 mr-1" />Columns
            </Button>
            {showColPicker && (
              <div className="absolute right-0 top-8 z-20 bg-popover border rounded-md shadow-md p-2 space-y-1 w-44">
                {OPT_COLUMNS.filter((c) => !so.costsHidden || !['cogs', 'margin', 'marginPct'].includes(c.key)).map((c) => (
                  <label key={c.key} className="flex items-center gap-2 text-xs cursor-pointer hover:bg-muted rounded px-1 py-0.5">
                    <input type="checkbox" checked={visibleCols.has(c.key)} onChange={() => toggleCol(c.key)} className="rounded border-input" />
                    {c.label}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        <Table className={LINE_CARDS.table} data-testid="so-line-items">
          <TableHeader className={`bg-muted/30 ${LINE_CARDS.header}`}>
            <TableRow>
              <TableHead className="w-12 px-2"><span className="sr-only">Image</span></TableHead>
              <TableHead className="px-4 text-xs">Product</TableHead>
              <TableHead className="px-4 text-xs text-right w-16">Qty</TableHead>
              <TableHead className="px-4 text-xs text-right w-28">Unit Price {view.basisLabel} ({sym})</TableHead>
              <TableHead className="px-4 text-xs text-right w-24">Discount</TableHead>
              {hasLineVat && <TableHead className="px-4 text-xs text-right w-20">{view.vatIsAdditional ? 'VAT' : 'incl. VAT'} ({sym})</TableHead>}
              <TableHead className="px-4 text-xs text-right w-28">Total {view.basisLabel} ({sym})</TableHead>
              {visibleCols.has('cogs') && <TableHead className="px-4 text-xs text-right w-20">COGS ({baseCurrency.code})</TableHead>}
              {visibleCols.has('margin') && <TableHead className="px-4 text-xs text-right w-20">Margin ({baseCurrency.code})</TableHead>}
              {visibleCols.has('marginPct') && <TableHead className="px-4 text-xs text-right w-16">Margin %</TableHead>}
              {visibleCols.has('qtyShipped') && <TableHead className="px-4 text-xs text-right w-16">Shipped</TableHead>}
              {visibleCols.has('qtyReturned') && <TableHead className="px-4 text-xs text-right w-16">Returned</TableHead>}
              {visibleCols.has('qtyCancelled') && <TableHead className="px-4 text-xs text-right w-16">Cancelled</TableHead>}
              {visibleCols.has('qtyOnHand') && <TableHead className="px-4 text-xs text-right w-16">On Hand</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody className={LINE_CARDS.body}>
            {so.lines.map((line) => {
              const cogs = line.cogsBase ?? 0
              const revenueBase = line.totalBase
              // A line of a partly shipped order that has units still to send carries the cost of the shipped ones only.
              const costIncomplete = so.partlyShipped === true && (shippedByLine.get(line.id) ?? 0) < line.qty
              const margin = revenueBase - cogs
              const marginPct = revenueBase > 0 ? (margin / revenueBase) * 100 : 0
              const shipped = shippedUnitsOfLine({ coveredByShipments: shippedByLine.get(line.id) ?? 0, anyShippedShipment: shipments.some((shipment) => shipment.status === 'SHIPPED'), orderStatus: so.status, ordered: line.qty })
              const cancelled = so.status === 'CANCELLED' ? line.qty : 0
              const returned = returnedUnitsOfLine(line, so.lines, so.refunds ?? [])
              const lineView = view.lines[so.lines.indexOf(line)]
              const lineTotalDisplay = lineView.total
              return (
                <TableRow key={line.id} className={LINE_CARDS.row}>
                  <TableCell className={`w-12 px-2 py-1 ${LINE_CARDS.thumb}`}>
                    {line.productId && <ProductThumb productId={line.productId} imageUrl={line.imageUrl} name={line.description} />}
                  </TableCell>
                  <TableCell className={`px-4 ${LINE_CARDS.product}`}>
                    {line.productId ? <ProductLink productId={line.productId} sku={line.sku} name={line.description} /> : <span className="text-sm">{line.description}</span>}
                    {line.customerDescription && <LineCustomerWording language={so.language} text={line.customerDescription} lineText={line.description} />}
                    {pegs.some((peg) => peg.salesOrderLineId === line.id) && <PeggedBadge />}
                    {line.exchangeForRefundId && (
                      <span data-testid="exchange-line-badge" className="ml-2 inline-flex items-center rounded-sm border border-emerald-300 bg-emerald-50 px-1 py-0 text-xs font-medium text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200">
                        {exchangeLineBadge(so.refunds.find((r) => r.id === line.exchangeForRefundId)?.creditNoteNumber ?? null)}
                      </span>
                    )}
                  </TableCell>
                  <TableCell data-label="Qty" className={`px-4 text-right tabular-nums ${LINE_CARDS.field}`}>{line.qty}</TableCell>
                  <TableCell data-label={`Unit Price ${view.basisLabel}`} className={`px-4 text-right tabular-nums font-mono text-xs ${LINE_CARDS.field}`}>{formatMoney(line.unitPriceForeign, sym)}</TableCell>
                  <TableCell data-label="Discount" className={`px-4 text-right tabular-nums font-mono text-xs text-destructive ${LINE_CARDS.field}`}>{line.discountAmount > 0 ? (line.discountStr ?? formatMoney(-line.discountAmount, sym)) : '—'}</TableCell>
                  {hasLineVat && (
                    <TableCell data-label={view.vatIsAdditional ? 'VAT' : 'incl. VAT'} className={`px-4 text-right tabular-nums font-mono text-xs text-muted-foreground ${LINE_CARDS.field}`}>
                      {formatMoney(line.taxForeign, sym)}
                      {line.taxRatePercent != null && Math.abs(line.taxRatePercent - vatRate) > 0.0001 && (
                        <span title={`This line is taxed at ${(line.taxRatePercent * 100).toFixed(line.taxRatePercent * 100 % 1 === 0 ? 0 : 1)}%; the order's default rate is ${(vatRate * 100).toFixed(0)}%`} className="ml-1 inline-flex items-center rounded-sm border border-amber-300 bg-amber-50 px-1 py-0 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                          {(line.taxRatePercent * 100).toFixed(line.taxRatePercent * 100 % 1 === 0 ? 0 : 1)}%
                        </span>
                      )}
                    </TableCell>
                  )}
                  <TableCell data-label={`Total ${view.basisLabel}`} className={`px-4 text-right tabular-nums font-mono text-xs ${LINE_CARDS.field}`}>{formatMoney(lineTotalDisplay, sym)}</TableCell>
                  {visibleCols.has('cogs') && <TableCell data-label={`COGS (${baseCurrency.code})`} className={`px-4 text-right tabular-nums font-mono text-xs text-muted-foreground ${LINE_CARDS.field}`}>{cogs > 0 ? baseMoney(cogs) : '—'}</TableCell>}
                  {visibleCols.has('margin') && <TableCell data-label={`Margin (${baseCurrency.code})`} className={`px-4 text-right tabular-nums font-mono text-xs ${LINE_CARDS.field}`}>{cogs > 0 && !costIncomplete ? baseMoney(margin) : '—'}</TableCell>}
                  {visibleCols.has('marginPct') && <TableCell data-label="Margin %" className={`px-4 text-right tabular-nums text-xs ${LINE_CARDS.field}`}>{cogs > 0 && !costIncomplete ? `${marginPct.toFixed(1)}%` : '—'}</TableCell>}
                  {visibleCols.has('qtyShipped') && <TableCell data-label="Shipped" className={`px-4 text-right tabular-nums text-xs ${LINE_CARDS.field}`}>{shipped > 0 ? shipped : '—'}</TableCell>}
                  {visibleCols.has('qtyReturned') && <TableCell data-label="Returned" className={`px-4 text-right tabular-nums text-xs text-orange-600 ${LINE_CARDS.field}`}>{returned > 0 ? returned : '—'}</TableCell>}
                  {visibleCols.has('qtyCancelled') && <TableCell data-label="Cancelled" className={`px-4 text-right tabular-nums text-xs text-destructive ${LINE_CARDS.field}`}>{cancelled > 0 ? cancelled : '—'}</TableCell>}
                  {visibleCols.has('qtyOnHand') && (() => {
                if (!line.productId) return <TableCell data-label="On Hand" className={`px-4 text-right text-xs text-muted-foreground ${LINE_CARDS.field}`}>—</TableCell>
                const whId = so.shipFromWarehouseId
                if (whId) {
                  const entry = stockLevels[line.productId]?.[whId]
                  const avail = entry ? entry.available : 0
                  return <TableCell data-label="On Hand" className={`px-4 text-right tabular-nums text-xs ${avail < line.qty ? 'text-destructive font-medium' : 'text-muted-foreground'} ${LINE_CARDS.field}`}>{avail}</TableCell>
                }
                // No warehouse selected — show total across all
                const entries = stockLevels[line.productId] ?? {}
                const total = Object.values(entries).reduce((s, e) => s + e.available, 0)
                return <TableCell data-label="On Hand" className={`px-4 text-right tabular-nums text-xs text-muted-foreground ${LINE_CARDS.field}`}>{total}</TableCell>
              })()}
                </TableRow>
              )
            })}
          </TableBody>
          <tfoot className={`border-t bg-muted/30 text-sm ${LINE_CARDS.totals}`}>
            {(() => {
              // Align totals under the Total column. Base cols before Total =
              // img + Product + Qty + Unit Price + Discount (+ VAT) = 5 or 6.
              // Add optional columns after Total into the right-hand span.
              const labelSpan = 5 + (hasLineVat ? 1 : 0)
              const rightSpan = 1
                + (visibleCols.has('cogs') ? 1 : 0)
                + (visibleCols.has('margin') ? 1 : 0)
                + (visibleCols.has('marginPct') ? 1 : 0)
                + (visibleCols.has('qtyShipped') ? 1 : 0)
                + (visibleCols.has('qtyReturned') ? 1 : 0)
                + (visibleCols.has('qtyCancelled') ? 1 : 0)
                + (visibleCols.has('qtyOnHand') ? 1 : 0)
              return <>
                <tr className={LINE_CARDS.totalRow}>
                  <td colSpan={labelSpan} className={`px-4 py-1.5 text-right text-muted-foreground ${LINE_CARDS.totalLabel}`}>Subtotal ({view.basisLabel})</td>
                  <td colSpan={rightSpan} className={`px-4 py-1.5 text-right tabular-nums font-mono ${LINE_CARDS.totalValue}`}>{money(view.subtotal)}</td>
                </tr>
                {view.orderDiscount > 0 && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan} className={`px-4 py-1.5 text-right text-destructive ${LINE_CARDS.totalLabel}`}>Order Discount ({view.basisLabel})</td>
                    <td colSpan={rightSpan} className={`px-4 py-1.5 text-right tabular-nums font-mono text-destructive ${LINE_CARDS.totalValue}`}>{money(-view.orderDiscount)}</td>
                  </tr>
                )}
                {view.shipping > 0 && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan} className={`px-4 py-1.5 text-right text-muted-foreground ${LINE_CARDS.totalLabel}`}>Shipping{so.shippingService ? ` (${so.shippingService})` : ''} ({view.basisLabel})</td>
                    <td colSpan={rightSpan} className={`px-4 py-1.5 text-right tabular-nums font-mono ${LINE_CARDS.totalValue}`}>{money(view.shipping)}</td>
                  </tr>
                )}
                {view.vatIsAdditional && view.vat !== 0 && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan} className={`px-4 py-1.5 text-right text-muted-foreground ${LINE_CARDS.totalLabel}`}>{so.taxRatePercent != null ? taxRateLabel(so.taxRateName ?? 'VAT', so.taxRatePercent) : (so.taxRateName ?? 'VAT')}</td>
                    <td colSpan={rightSpan} className={`px-4 py-1.5 text-right tabular-nums font-mono ${LINE_CARDS.totalValue}`}>{money(view.vat)}</td>
                  </tr>
                )}
                {view.storeCredit > 0 && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan} className={`px-4 py-1.5 text-right text-muted-foreground ${LINE_CARDS.totalLabel}`}>Store credit</td>
                    <td colSpan={rightSpan} className={`px-4 py-1.5 text-right tabular-nums font-mono ${LINE_CARDS.totalValue}`}>{money(-view.storeCredit)}</td>
                  </tr>
                )}
                <tr className={`border-t ${LINE_CARDS.totalRow}`}>
                  <td colSpan={labelSpan} className={`px-4 py-2 text-right font-medium text-muted-foreground ${LINE_CARDS.totalLabel}`}>Total (incl. VAT)</td>
                  <td colSpan={rightSpan} className={`px-4 py-2 text-right tabular-nums font-mono ${LINE_CARDS.totalValue}`}>
                    <span className="font-semibold">{money(so.totalForeign)}</span>
                    {so.currency !== baseCurrency.code && <span className="text-muted-foreground font-normal text-xs ml-1">({baseMoney(so.totalBase)})</span>}
                  </td>
                </tr>
                {!view.vatIsAdditional && view.vat !== 0 && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan} className={`px-4 py-1 text-right text-xs text-muted-foreground ${LINE_CARDS.totalLabel}`}>of which {so.taxRateName ?? 'VAT'}</td>
                    <td colSpan={rightSpan} className={`px-4 py-1 text-right tabular-nums font-mono text-xs text-muted-foreground ${LINE_CARDS.totalValue}`}>{money(view.vat)}</td>
                  </tr>
                )}
                {!view.reconciles && (
                  <tr className={LINE_CARDS.totalRow}>
                    <td colSpan={labelSpan + rightSpan} className={`px-4 py-2 text-right text-xs text-destructive ${LINE_CARDS.totalLabel}`}>
                      The figures above add up to {money(view.computedTotal)}, not the stored total {money(so.totalForeign)}: do not rely on this order until it is checked.
                    </td>
                  </tr>
                )}
              </>
            })()}
          </tfoot>
        </Table>
      </div>

      {/* SO-to-PO pegging */}
      <SoPegsCard
        lines={so.lines.map((l) => ({ id: l.id, productId: l.productId, sku: l.sku, description: l.description, qty: l.qty }))}
        pegs={pegs}
        canPeg={hasPermission(currentUserRole, 'sales.process')}
        pegOpen={['PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED'].includes(so.status)}
      />

      {/* Allocation Panel */}
      {showAllocations && (
        <AllocationPanel
          orderId={so.id}
          allocations={allocations}
          lines={so.lines}
          warehouses={allocatableWarehouses}
          status={so.status}
          shipments={shipments}
          requirementsByLine={requirementsByLine}
          shortLines={shortLines}
          shortStatuses={shortStatuses}
          stockLevels={stockLevels}
          awaitingPayment={so.awaitingPayment}
          nothingOwedNotice={so.status === 'PROCESSING' && showMarkShipped ? NOTHING_TO_ALLOCATE_NOTICE : undefined}
          onRefresh={() => { refreshAllocations(); router.refresh() }}
        />
      )}

      {/* Completed order leftovers: Admin / Manager only; renders nothing unless something is left to release or discard */}
      {(so.status === 'COMPLETED' || so.status === 'DELIVERED') && (currentUserRole === 'ADMIN' || currentUserRole === 'MANAGER') && (
        <CompletedOrderLeftoversPanel orderId={so.id} />
      )}

      {/* Shipments Panel */}
      {showShipments && (
        <ShipmentsPanel
          shipments={shipments}
          carriers={carriers}
          orderShippingService={so.shippingService}
          deliveryTrackingEnabled={deliveryTrackingEnabled}
          orderId={so.id}
          orderStatus={so.status}
          awaitingPayment={so.awaitingPayment}
          onRefresh={() => { refreshAllocations(); router.refresh() }}
        />
      )}

      {/* Invoice */}
      {accountingAvailable && so.invoiceNumber && (
        <div className="rounded-md border overflow-x-auto">
          <div className="px-4 py-2 bg-muted/50 flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-medium">
              <FileText className="h-4 w-4 text-muted-foreground" />
              Invoice {so.invoiceNumber}
              {isPaid && <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${settlementTone}`} title={settlement.detail}>{settlement.discrepancy && <AlertTriangle className="h-3 w-3" />}Paid{settlementSuffix}</span>}
              {isPartiallyPaid && <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.warning.soft}`} title={settlement.detail}>{settlement.discrepancy && <AlertTriangle className="h-3 w-3" />}Part paid{settlementSuffix}</span>}
            </div>
            <div className="flex items-center gap-1.5">
              <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => setShowInvoice(true)}>
                View Details
              </Button>
              <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => window.open(`/api/invoice/${so.id}`, '_blank')}>
                <FileText className="h-3 w-3 mr-1" />PDF
              </Button>
              {so.customerEmail && (
                <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => handleEmailInvoice('invoice')} disabled={isPending}>
                  <Mail className="h-3 w-3 mr-1" />Email
                </Button>
              )}
              {so.accountingInvoiceId && (
                <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => window.open(accountingInvoiceUrlTemplate.replace('{id}', so.accountingInvoiceId!), '_blank')}>
                  <ExternalLink className="h-3 w-3 mr-1" />Accounting
                </Button>
              )}
            </div>
          </div>
          {errorAt('invoice', 'px-4 pt-2')}
          {settlement.discrepancy && (
            /* The whole point: say what the LEDGER thinks, in words someone can act on. The Balance
               figure below is IMS's own arithmetic and will happily read "Settled" while the accounting
               invoice is still outstanding — that gap is exactly what this line names. */
            <p className="px-4 pt-2 text-xs text-red-700 dark:text-red-300">{settlement.detail}</p>
          )}
          {invoiceDeleteState?.show && (
            <div className="px-4 pt-2">
              <DeleteSyncedDocument kind="SALES_INVOICE" documentId={so.id} state={invoiceDeleteState} />
            </div>
          )}
          {so.paymentRemovedForeign != null && so.paymentRemovedForeign > 0 && (
            <p className="px-4 pt-2 text-xs text-amber-800 dark:text-amber-300" data-testid="payment-removed-notice">
              The accounting ledger no longer holds {money(so.paymentRemovedForeign)} of this order&apos;s payment, so it is not fully paid. Revenue was not unwound: whether to credit the amount or write it off is decided by the order owner.
            </p>
          )}
          <div className="px-4 py-3 text-sm grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <span className="text-muted-foreground text-xs">Invoice Date</span>
              <p className="font-medium">{so.invoicedAt ? formatDateTime(so.invoicedAt, { day: 'numeric', month: 'long', year: 'numeric' }) : '—'}</p>
            </div>
            <div>
              <span className="text-muted-foreground text-xs">Total</span>
              <p className="font-medium font-mono">{money(so.totalForeign)}</p>
            </div>
            <div>
              <span className="text-muted-foreground text-xs">Paid</span>
              <p className="font-medium font-mono">
                {(() => { const invPayments = so.payments.filter((p) => !p.refundId); const paid = invPayments.reduce((s, p) => s + p.amount, 0) - (so.paymentRemovedForeign ?? 0); return money(Math.max(0, paid)) })()}
              </p>
            </div>
            <div>
              <span className="text-muted-foreground text-xs">Balance</span>
              <p className={`font-medium font-mono ${(() => { const paid = so.payments.filter((p) => !p.refundId).reduce((s, p) => s + p.amount, 0) - (so.paymentRemovedForeign ?? 0); return so.totalForeign - paid > 0.01 ? 'text-destructive' : 'text-success-ink' })()}`}>
                {(() => { const paid = so.payments.filter((p) => !p.refundId).reduce((s, p) => s + p.amount, 0) - (so.paymentRemovedForeign ?? 0); const bal = so.totalForeign - paid; return bal > 0.01 ? `${money(bal)} due` : 'Settled' })()}
              </p>
            </div>
          </div>
          {/* Invoice payments */}
          <div className="border-t px-4 py-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">Payments</h3>
              <Button variant="outline" size="sm" className={`h-7 text-xs ${TOUCH}`} onClick={() => setShowPayment({})}>
                <CreditCard className="h-3 w-3 mr-1" />Add Payment
              </Button>
            </div>
            {so.payments.filter((p) => !p.refundId).length > 0 && (
              <div className="mt-2 space-y-1">
                {so.payments.filter((p) => !p.refundId).map((p) => (
                  <div key={p.id} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">{formatDateTime(p.paidAt, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                        {p.method && <span className="text-muted-foreground">{p.method}</span>}
                        {p.reference && <span className="font-mono text-muted-foreground">{p.reference}</span>}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium">{money(p.amount)}</span>
                        <button
                          type="button"
                          onClick={() => {
                            if (!confirm('Delete this payment?')) return
                            setPaymentRefusal(null)
                            setUndecidedAttempt(null)
                            startTransition(async () => {
                              // o3d-1vuv: the result used to be DISCARDED, so a refusal — and before
                              // this change, the "reverse this in the ledger by hand" warning — reached
                              // nobody. It is now shown against the receipt it refused.
                              const result = await deletePayment(p.id, so.id)
                              if (result.success) { toast.success('Payment deleted.'); router.refresh(); return }
                              refusePayment({ paymentId: p.id, message: result.error ?? 'Failed to delete the payment.', code: result.code, assertableRegistrationIds: result.assertableRegistrationIds })
                              setUndecidedAttempt(result.code === 'registration_attempt_undecided' ? p.id : null)
                            })
                          }}
                          className="inline-flex size-6 items-center justify-center text-muted-foreground hover:text-destructive max-lg:size-10 pointer-coarse:size-10"
                          aria-label="Delete payment"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    {paymentRefusal?.paymentId === p.id && (
                      <div className="rounded border border-destructive/40 bg-destructive/5 p-2 space-y-2">
                        <p className="text-xs text-destructive whitespace-pre-line">{paymentRefusal.message}</p>
                        {paymentRefusal.code === 'ledger_holds_payment' && (
                          <Button
                            variant="outline"
                            size="sm"
                            className={`h-6 text-xs ${TOUCH}`}
                            disabled={isPending}
                            onClick={() => startTransition(async () => {
                              // IMS asks the accounting system whether the payment is really gone; it
                              // does NOT take this click as a claim that it is. A refusal here names
                              // what the ledger actually said.
                              const run = () => reverseLedgerPayment(p.id, so.id)
                              let result = await run()
                              if (isFreshAuthFailure(result) && await promptReauth()) result = await run()
                              if (isFreshAuthFailure(result)) {
                                setPaymentRefusal({ paymentId: p.id, message: 'Sign in again to confirm a ledger reversal.' })
                                return
                              }
                              if (result.success) { toast.success('Payment deleted.'); setPaymentRefusal(null); router.refresh(); return }
                              refusePayment({ paymentId: p.id, message: result.error, code: result.code })
                            })}
                          >
                            {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Undo2 className="h-3 w-3 mr-1" />}
                            I have reversed it — check and delete
                          </Button>
                        )}
                        {paymentRefusal.assertableRegistrationIds && paymentRefusal.assertableRegistrationIds.length > 0 && currentUserRole === 'ADMIN' && (
                          /*
                            o3d-5fx28: AN ADMIN'S ASSERTION THAT THE PAYMENT NEVER EXISTED IN THE ACCOUNTING SYSTEM. For a retired registration nothing
                            can prove it was never sent, and when it never reached the ledger there is no payment reference to supply. The admin's word
                            is recorded against their name (audit row) and clears the block for this one entry; IMS checks nothing in the ledger.
                          */
                          <div className="space-y-2">
                            <label className="block text-xs text-muted-foreground" htmlFor={`never-existed-${p.id}`}>
                              Administrators only: I have checked the invoice in the accounting system and this payment never existed there. Why are you sure? (recorded against your name)
                            </label>
                            <input
                              id={`never-existed-${p.id}`}
                              type="text"
                              value={neverExistedReason}
                              onChange={(e) => setNeverExistedReason(e.target.value)}
                              className="w-full rounded border bg-background px-2 py-1 text-xs"
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              className={`h-6 text-xs ${TOUCH}`}
                              disabled={isPending || neverExistedReason.trim().length < 10}
                              onClick={() => startTransition(async () => {
                                const ids = paymentRefusal.assertableRegistrationIds ?? []
                                const run = async () => {
                                  for (const id of ids) {
                                    const r = await assertPaymentRegistrationNeverExistedAction(id, so.id, neverExistedReason)
                                    if (!r.success) return r
                                  }
                                  return { success: true as const }
                                }
                                let result = await run()
                                if (isFreshAuthFailure(result) && await promptReauth()) result = await run()
                                if (isFreshAuthFailure(result)) {
                                  setPaymentRefusal({ paymentId: p.id, message: 'Sign in again to record this assertion.', code: paymentRefusal.code, assertableRegistrationIds: ids })
                                  return
                                }
                                if (!result.success) {
                                  refusePayment({ paymentId: p.id, message: result.error, code: paymentRefusal.code, assertableRegistrationIds: ids })
                                  return
                                }
                                setNeverExistedReason('')
                                setPaymentRefusal({ paymentId: p.id, message: 'Recorded. The block is cleared: delete the payment again.', code: undefined })
                                router.refresh()
                              })}
                            >
                              Record that it never existed
                            </Button>
                          </div>
                        )}
                        {undecidedAttempt === p.id && (
                          /*
                            THE UNDECIDED ATTEMPT'S WAY OUT. Round 1 showed no control here at all,
                            on the grounds that there is nothing to check — true of IMS acting alone,
                            and it left the "a payment IS there" half of the remedy walking back into
                            this same refusal. The missing fact is WHICH payment, and the operator is
                            looking at it. So they may name it, and naming it decides nothing: IMS
                            asks the accounting system about that payment and requires it to be on
                            this invoice, on an invoice in this receipt's own currency — an amount in
                            another currency is a different quantity of a different thing — for
                            exactly this amount, and gone; and requires that no payment for that same
                            amount is still standing on the invoice, since the amount cannot tell two
                            of them apart. No reference, no button.
                          */
                          <div className="space-y-2">
                            <label className="block text-xs text-muted-foreground" htmlFor={`asserted-ref-${p.id}`}>
                              Payment reference from the accounting system (the payment you reversed on this invoice)
                            </label>
                            <input
                              id={`asserted-ref-${p.id}`}
                              type="text"
                              value={assertedPaymentReference}
                              onChange={(e) => setAssertedPaymentReference(e.target.value)}
                              placeholder="e.g. 2f1c9b3e-0d4a-4e7b-9c2f-8a6d5e4b3c21"
                              className="w-full rounded border bg-background px-2 py-1 text-xs font-mono"
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              className={`h-6 text-xs ${TOUCH}`}
                              disabled={isPending || assertedPaymentReference.trim().length === 0}
                              onClick={() => startTransition(async () => {
                                const reference = assertedPaymentReference.trim()
                                const run = () => reverseLedgerPayment(p.id, so.id, reference)
                                let result = await run()
                                if (isFreshAuthFailure(result) && await promptReauth()) result = await run()
                                if (isFreshAuthFailure(result)) {
                                  setPaymentRefusal({ paymentId: p.id, message: 'Sign in again to confirm a ledger reversal.', code: paymentRefusal.code })
                                  return
                                }
                                if (result.success) {
                                  setPaymentRefusal(null)
                                  setAssertedPaymentReference('')
                                  setUndecidedAttempt(null)
                                  toast.success('Payment deleted.')
                                  router.refresh()
                                  return
                                }
                                // The refusal is REPLACED by whatever the ledger said — "that payment
                                // is on another invoice", "it is still AUTHORISED" — and the field is
                                // kept, because the next thing the operator does is correct it.
                                refusePayment({ paymentId: p.id, message: result.error, code: result.code })
                              })}
                            >
                              {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Undo2 className="h-3 w-3 mr-1" />}
                              Check that payment and delete
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Refunds */}
      {so.refunds.length > 0 && (
        <div className="rounded-md border overflow-x-auto">
          <button type="button" className="w-full flex items-center justify-between px-4 py-2 bg-muted/50 hover:bg-muted/70 text-sm font-medium" onClick={() => setShowRefunds((v) => !v)}>
            <span>Refunds ({so.refunds.length})</span>
            {showRefunds ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
          {showRefunds && <div className="divide-y">{so.refunds.map((r) => (
            <div key={r.id} className="px-4 py-3 text-sm space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {r.creditNoteNumber && <span className="font-mono text-xs font-medium">{r.creditNoteNumber}</span>}
                  <span className="text-muted-foreground text-xs">{formatDateTime(r.refundedAt, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                  <a href={`/api/credit-note/${r.id}`} target="_blank" rel="noreferrer" className="text-xs text-primary underline">PDF</a>
                </div>
                <span className="font-mono font-medium text-destructive" title={ESTIMATE_NOTE}>≈ -{money(creditNoteAmounts(moneyOrder, r).total.gross)}</span>
              </div>
              {r.returnReasonName && <p className="text-xs"><span className="text-muted-foreground">Return reason:</span> {r.returnReasonName}</p>}
              {so.lines.some((l) => l.exchangeForRefundId === r.id) && (
                <p className="text-xs" data-testid="exchange-recap-refund">
                  <span className="text-muted-foreground">Exchange:</span> returned {r.lines.filter((rl) => rl.qty > 0).map((rl) => `${rl.qty} × ${rl.description}`).join(', ')}; replaced with {so.lines.filter((l) => l.exchangeForRefundId === r.id).map((l) => `${l.qty} × ${l.description}`).join(', ')}
                </p>
              )}
              {r.reason && <p className="text-xs"><span className="text-muted-foreground">Reason:</span> {r.reason}</p>}
              <Table className="text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead className="py-1 pr-4 text-xs">Item</TableHead>
                    <TableHead className="py-1 pr-4 text-xs text-right">Qty</TableHead>
                    <TableHead className="py-1 pr-4 text-xs text-right">Unit Price excl. VAT</TableHead>
                    <TableHead className="py-1 pr-4 text-xs text-right">VAT (est.)</TableHead>
                    <TableHead className="py-1 text-xs text-right">Total incl. VAT (est.)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>{r.lines.map((rl, rlIdx) => (
                  <TableRow key={rl.id}>
                    <TableCell className="py-1 pr-4">{rl.description}</TableCell>
                    <TableCell className="py-1 pr-4 text-right tabular-nums">{rl.qty > 0 ? rl.qty : '—'}</TableCell>
                    <TableCell className="py-1 pr-4 text-right font-mono tabular-nums">{rl.qty > 0 ? money(rl.unitPriceForeign) : '—'}</TableCell>
                    <TableCell className="py-1 pr-4 text-right font-mono tabular-nums text-muted-foreground" title={rl.vatRateEstimated ? ESTIMATE_NOTE : undefined}>{rl.vatRateEstimated ? '≈ ' : ''}{money(creditNoteAmounts(moneyOrder, r).perLine[rlIdx].vat)}</TableCell>
                    <TableCell className="py-1 text-right font-mono tabular-nums" title={rl.vatRateEstimated ? ESTIMATE_NOTE : undefined}>{rl.vatRateEstimated ? '≈ ' : ''}{money(creditNoteAmounts(moneyOrder, r).perLine[rlIdx].gross)}{rl.vatRateEstimated && <span className="ml-1 text-xs font-sans text-muted-foreground">estimated</span>}</TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
              {/* Credit note payments */}
              {accountingAvailable && r.payments.length > 0 && (
                <div className="space-y-1 pt-1 border-t">
                  {r.payments.map((p) => (
                    <div key={p.id} className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">{formatDateTime(p.paidAt, { day: 'numeric', month: 'short' })}</span>
                        {p.method && <span className="text-muted-foreground">{p.method}</span>}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono">{money(p.amount)}</span>
                        <button
                          type="button"
                          onClick={() => {
                            if (!confirm('Delete?')) return
                            clearError()
                            startTransition(async () => {
                              // A credit-note receipt settles a CREDIT NOTE, not this invoice, so it
                              // has no INVOICE_PAYMENT registration and never hits the ledger-hold
                              // refusal. It can still fail, and the failure used to be discarded.
                              const result = await deletePayment(p.id, so.id)
                              if (result.success) { toast.success('Payment deleted.'); router.refresh(); return }
                              fail('refunds', result.error, 'Failed to delete the payment.')
                            })
                          }}
                          className="inline-flex size-6 items-center justify-center text-muted-foreground hover:text-destructive max-lg:size-10 pointer-coarse:size-10"
                          aria-label="Delete payment"
                        ><Trash2 className="h-3 w-3" /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {deleteEligibility?.enabled && deleteEligibility.refunds[r.id] && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {deleteEligibility.refunds[r.id].eligible ? (
                    <Button variant="outline" size="sm" className={`h-6 text-xs text-destructive ${TOUCH}`} onClick={() => setDeleteTarget({ id: r.id, creditNoteNumber: r.creditNoteNumber })} disabled={isPending}>
                      <Trash2 className="h-3 w-3 mr-1" />Delete refund
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground" data-testid="refund-delete-refusal">Cannot be deleted: {deleteEligibility.refunds[r.id].refusals.map((refusal) => refusal.message).join(' ')}</span>
                  )}
                </div>
              )}
              {accountingAvailable && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <Button variant="outline" size="sm" className={`h-6 text-xs ${TOUCH}`} onClick={() => setShowPayment({ refundId: r.id, creditNoteNumber: r.creditNoteNumber ?? undefined })}>
                    <CreditCard className="h-3 w-3 mr-1" />Add Payment
                  </Button>
                  {canRetryRefundAccounting && r.accountingRetryRequired && (
                    <Button variant="outline" size="sm" className={`h-6 text-xs ${TOUCH}`} onClick={() => handleRetryRefundAccounting(r.id)} disabled={isPending}>
                      {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Undo2 className="h-3 w-3 mr-1" />}
                      Retry Accounting
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}</div>}
          {errorAt('refunds', 'px-4 py-2')}
        </div>
      )}

      {/* Dialogs */}
      {deleteTarget && <DeleteRefundDialog refund={deleteTarget} onClose={() => setDeleteTarget(null)} />}
      {showArrival && <BookArrivalDialog order={{ orderId: so.id }} onClose={() => setShowArrival(false)} onDone={(message) => { setShowArrival(false); setArrivalNotice(message); router.refresh() }} />}
      {showRefund && <RefundDialog order={so} warehouses={returnConditionCheckEnabled && returnsInTransitEnabled ? warehouses.filter((w) => !isQuarantineWarehouseType(w.type)) : warehouses} returnReasons={returnReasons} sym={sym} exchangeOffer={exchangeOffer} conditionCheck={returnConditionCheckEnabled && !returnsInTransitEnabled} onClose={() => setShowRefund(false)} />}
      {showNotes && <NotesDialog order={so} onClose={() => setShowNotes(false)} />}
      {showAddresses && editScope.scope === 'ADDRESS_NOTES' && <AddressesDialog order={so} onClose={() => setShowAddresses(false)} />}
      {showEdit && editForm && editScope.scope === 'FULL' && (
        <SoFormDialog {...editForm} warehouses={warehouses} currencies={currencies} order={so} onClose={() => setShowEdit(false)} />
      )}
      {accountingAvailable && showPayment && <PaymentDialog orderId={so.id} refundId={showPayment.refundId} creditNoteNumber={showPayment.creditNoteNumber} currency={so.currency} defaultAmount={!showPayment.refundId ? (invoiceBalance > 0.01 ? invoiceBalance : undefined) : undefined} onClose={() => setShowPayment(null)} />}

      {/* Invoice detail dialog */}
      {accountingAvailable && showInvoice && so.invoiceNumber && (
        <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-3xl sm:max-w-3xl">
          <DialogHeader><DialogTitle>Invoice {so.invoiceNumber}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            {/* Invoice header */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
              <div>
                <span className="text-muted-foreground text-xs">Invoice Number</span>
                <p className="font-medium font-mono">{so.invoiceNumber}</p>
              </div>
              <div>
                <span className="text-muted-foreground text-xs">Invoice Date</span>
                <p className="font-medium">{so.invoicedAt ? formatDateTime(so.invoicedAt, { day: 'numeric', month: 'long', year: 'numeric' }) : '—'}</p>
              </div>
              <div>
                <span className="text-muted-foreground text-xs">Status</span>
                <p className="font-medium">
                  {isPaid ? 'Paid' : isPartiallyPaid ? 'Partially Paid' : 'Unpaid'}
                  {settlementSuffix}
                </p>
              </div>
              <div>
                <span className="text-muted-foreground text-xs">Customer</span>
                <p className="font-medium">{so.customerName ?? '—'}</p>
              </div>
              <div className="md:col-span-2">
                <span className="text-muted-foreground text-xs">Billing Address</span>
                <p className="text-xs mt-0.5">{so.billingAddress ? (() => { const a = so.billingAddress as Record<string, string>; return [a.line1, a.line2, a.city, a.county, a.postcode, formatCountryDisplay(a.country)].filter(Boolean).join(', ') || '—' })() : '—'}</p>
              </div>
            </div>

            {/* Line items */}
            <Table containerClassName="rounded-md border overflow-x-auto" className="min-w-[500px]">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="text-xs">Description</TableHead>
                  <TableHead className="text-xs text-right w-16">Qty</TableHead>
                  <TableHead className="text-xs text-right w-24">Unit Price {view.basisLabel}</TableHead>
                  <TableHead className="text-xs text-right w-20">Discount</TableHead>
                  <TableHead className="text-xs text-right w-20">{view.vatIsAdditional ? 'VAT' : 'incl. VAT'}</TableHead>
                  <TableHead className="text-xs text-right w-24">Total {view.basisLabel} ({sym})</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {so.lines.map((line, lineIdx) => (
                  <TableRow key={line.id}>
                    <TableCell>
                      {line.productId ? (
                        <ProductLink productId={line.productId} sku={line.sku} name={line.description} />
                      ) : (
                        <ProductIdentity name={line.description} sku={line.sku} />
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{line.qty}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{line.unitPriceForeign.toFixed(2)}</TableCell>
                    <TableCell className="text-right font-mono text-xs text-destructive">{line.discountAmount > 0 ? `-${line.discountAmount.toFixed(2)}` : '—'}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{line.taxForeign > 0 ? line.taxForeign.toFixed(2) : '—'}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{money(view.lines[lineIdx].total)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <tfoot className="border-t bg-muted/30 text-sm">
                <tr><td colSpan={5} className="px-3 py-1.5 text-right text-muted-foreground">Subtotal ({view.basisLabel})</td><td className="px-3 py-1.5 text-right font-mono">{money(view.subtotal)}</td></tr>
                {view.orderDiscount > 0 && <tr><td colSpan={5} className="px-3 py-1.5 text-right text-destructive">Discount ({view.basisLabel})</td><td className="px-3 py-1.5 text-right font-mono text-destructive">-{money(view.orderDiscount)}</td></tr>}
                {view.shipping > 0 && <tr><td colSpan={5} className="px-3 py-1.5 text-right text-muted-foreground">Shipping ({view.basisLabel})</td><td className="px-3 py-1.5 text-right font-mono">{money(view.shipping)}</td></tr>}
                {view.vatIsAdditional && view.vat !== 0 && <tr><td colSpan={5} className="px-3 py-1.5 text-right text-muted-foreground">{so.taxRatePercent != null ? taxRateLabel(so.taxRateName ?? 'VAT', so.taxRatePercent) : (so.taxRateName ?? 'VAT')}</td><td className="px-3 py-1.5 text-right font-mono">{money(view.vat)}</td></tr>}
                {view.storeCredit > 0 && <tr><td colSpan={5} className="px-3 py-1.5 text-right text-muted-foreground">Store credit</td><td className="px-3 py-1.5 text-right font-mono">-{money(view.storeCredit)}</td></tr>}
                <tr className="border-t"><td colSpan={5} className="px-3 py-2 text-right font-medium">Total (incl. VAT)</td><td className="px-3 py-2 text-right font-mono font-semibold">{money(so.totalForeign)}{so.currency !== baseCurrency.code && <span className="text-muted-foreground font-normal text-xs ml-1">({baseMoney(so.totalBase)})</span>}</td></tr>
                {!view.vatIsAdditional && view.vat !== 0 && <tr><td colSpan={5} className="px-3 py-1 text-right text-xs text-muted-foreground">of which {so.taxRateName ?? 'VAT'}</td><td className="px-3 py-1 text-right font-mono text-xs text-muted-foreground">{money(view.vat)}</td></tr>}
              </tfoot>
            </Table>

            {/* Refund credit notes */}
            {so.refunds.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-medium text-muted-foreground">Credit Notes</h3>
                {so.refunds.map((r) => (
                  <div key={r.id} className="rounded-md border p-3 text-sm space-y-1">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {r.creditNoteNumber && <span className="font-mono text-xs font-medium">{r.creditNoteNumber}</span>}
                        <span className="text-muted-foreground text-xs">{formatDateTime(r.refundedAt, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                      </div>
                      <span className="font-mono font-medium text-destructive" title={ESTIMATE_NOTE}>≈ -{money(creditNoteAmounts(moneyOrder, r).total.gross)}</span>
                    </div>
                    {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                    {r.lines.map((rl) => (
                      <div key={rl.id} className="flex justify-between text-xs pl-3">
                        <span>{rl.description} x {rl.qty}</span>
                        <span className="font-mono text-destructive">-{baseMoney(rl.totalBase)}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
          {errorAt('invoice-dialog')}
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={() => setShowInvoice(false)}>Close</Button>
            <Button variant="outline" onClick={() => window.open(`/api/invoice/${so.id}`, '_blank')}>
              <FileText className="h-4 w-4 mr-1" />PDF
            </Button>
            {so.customerEmail && (
              <Button variant="outline" onClick={() => handleEmailInvoice('invoice-dialog')} disabled={isPending}>
                {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Mail className="h-4 w-4 mr-1" />}Email
              </Button>
            )}
            {canRefund && (
              <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => { setShowInvoice(false); setShowRefund(true) }}>
                <Undo2 className="h-4 w-4 mr-1" />Credit / Refund
              </Button>
            )}
          </DialogFooter>
        </DialogContent></Dialog>
      )}
    </div>
  )
}
