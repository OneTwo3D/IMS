'use client'

import { useState, useTransition, useEffect, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { X, Plus, Pencil, Truck, PackageCheck, Ban, Undo2, ChevronDown, ChevronRight, Loader2, FileText, Mail, Receipt, Upload, Ship, ExternalLink, CreditCard, CheckCircle2, AlertTriangle } from 'lucide-react'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  advancePoStatus,
  approvePurchaseOrder,
  reconcileRetiredAsnCredit,
  confirmAndSendPurchaseOrder,
  sendPurchaseOrderEmail,
  sendRfqEmail,
  updatePoTracking,
  cancelPurchaseOrder,
  receivePurchaseOrder,
  returnPurchaseOrder,
  createInvoice,
  updateInvoice,
  updateFreightPoCosts,
  markBillPaid,
  getBillPaymentAccounts,
  type PoDetail,
  type InvoiceRow,
} from '@/app/actions/purchase-orders'
import type {
  WmsCreateAsnInput,
  WmsPurchaseOrderAsnState,
} from '@/lib/connectors/wms/asn-types'
import { createWmsPurchaseOrderAsn } from '@/app/actions/wms-asn'
import { AsnBookedInRecheck } from '@/components/wms/asn-booked-in-recheck'
import { AsnReservationRetire } from '@/components/wms/asn-reservation-retire'
import { ForeignAsnMarksPanel } from '@/components/wms/foreign-asn-marks'
import { getTrackingUrl } from '@/lib/tracking'
import { buildRfqMailtoLink } from '@/lib/domain/purchasing/rfq-mailto'
import type { AccountingBankAccount } from '@/lib/accounting'
import type { RejectedAccountingDocumentUpdateWarning } from '@/lib/domain/accounting/rejected-sync-warnings'
import { purchaseBillDialogCap, purchaseBillEditMaxQty, purchaseBillOrderedQty } from '@/lib/domain/purchasing/bill-dialog-cap'
import type { PurchaseOrderOverBillingSummary } from '@/lib/domain/purchasing/purchasing-reversal-alerts'
import type { PrepaidReconciliationSummary } from '@/lib/domain/purchasing/prepaid-reconciliation'
import type { SupplierRow } from '@/app/actions/suppliers'
import type { PickerProduct } from '@/app/actions/product-picker'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow, PurchaseUnitRow } from '@/app/actions/settings'
import { ProductLink } from '@/components/inventory/product-link'
import { DeleteSyncedDocument } from '@/components/accounting/delete-synced-document'
import type { DocumentDeleteUiState } from '@/lib/domain/accounting/document-delete-service'
import { ProductThumb } from '@/components/inventory/product-thumb'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { formatCalendarDate } from '@/lib/format-datetime'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatMoney } from '@/lib/utils'
import { selectablePoWarehouses } from '@/lib/domain/purchasing/po-warehouse-eligibility'
import { PO_LINE_OPTIONAL_COLS, parsePoLineCols, type PoLineOptionalCol } from '@/lib/domain/purchasing/po-line-columns'
import { PoFormDialog } from '../po-form'
import { MARGIN_BLOCK_ERROR_PREFIX, marginBlockMessageForDisplay } from '@/lib/domain/purchasing/margin-threshold-constants'
import { PoLineNote } from '../po-line-note'
import { SupplierCreditNotesCard } from './supplier-credit-notes-card'
import { ReplacementCreditButton } from './replacement-credit-button'
import { ClosedUnitsNotes, ShortClosingDialog, ShortCreditLinkDialog, ShortClosingLineMenu, ShortClosingUndoDialog, type ShortClosingTarget } from './short-closing-dialog'
import type { PoShortClosingRow, PoShortClosingView } from '@/app/actions/po-short-closing'
import { businessDateYmd } from '@/lib/business-date'
import { defaultWarehouseId as pickDefaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'
import { StatusBadge } from '@/components/ui/status-badge'

type Warehouse = { id: string; code: string; name: string; availableForPurchaseOrders?: boolean; isDefault?: boolean }

type Props = {
  po: PoDetail
  suppliers: SupplierRow[]
  /** The products on this order's lines (the edit dialog seeds line tax from them); the dialog's product search runs on the server. */
  lineProducts: PickerProduct[]
  warehouses: Warehouse[]
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  purchaseUnits: PurchaseUnitRow[]
  carriers: string[]
  companyHomeCountry?: string | null
  /** Internal margin column in the edit dialog; true only for a user holding `inventory.prices`. */
  showMargin?: boolean
  accountingAvailable: boolean
  accountingBillUrlTemplate: string
  wmsAsnState: WmsPurchaseOrderAsnState
  rejectedAccountingSyncs: RejectedAccountingDocumentUpdateWarning[]
  overBilling: PurchaseOrderOverBillingSummary
  prepaidReconciliation: PrepaidReconciliationSummary
  /** Setting `purchase_order_email_enabled` (default off): whether Confirm & Send PO and Email PO mail the supplier. */
  poEmailEnabled: boolean
  /** o3d-ngmt.21: per bill id, whether to offer deleting the synced bill, or why not. */
  billDeleteStates?: Record<string, DocumentDeleteUiState>
  /**
   * Per-event FX (step 3b): the unit price a new bill line is prefilled with, per order line, while the switch is on for this foreign order: the PO
   * goods unit cost after the order's header discount (what the bill's stock part is billed at), so an unchanged bill carries no price variance.
   * Absent = the line's own unit cost, as before.
   */
  billUnitPrefillForeign?: Record<string, number>
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
  shortClosing: PoShortClosingView
  /** May this user write the internal per-line notes (purchasing.create). */
  canEditLineNotes?: boolean
  /** May open the Supplier Returns list (the permission that books a supplier return). */
  canListSupplierReturns?: boolean
  /** The signed-in user holds `purchasing.approve` (the server re-checks it, and that they are not the order's creator). */
  canApprove?: boolean
  /** purchasing.create: the Edit and Edit Costs buttons. The server re-checks; this only stops offering a button that would be refused. */
  canCreate?: boolean
  /** purchasing.invoice: the Create Bill and Edit bill buttons. */
  canInvoice?: boolean
  /** The administrator-only "close short anyway" is shown only to an administrator. */
  isAdmin?: boolean
  currentUserId?: string
  /** Supplier SKU per product id, from the supplier's product mapping (getSupplierLastPrices). */
  supplierSkus?: Record<string, string | null>
}



const ACCOUNTING_SYNC_TYPE_LABEL: Record<RejectedAccountingDocumentUpdateWarning['type'], string> = {
  SALES_INVOICE_UPDATE: 'sales invoice update',
  PURCHASE_INVOICE_UPDATE: 'purchase bill update',
}

// ---------------------------------------------------------------------------
// Receive Goods dialog
// ---------------------------------------------------------------------------

type ReceiveLineState = {
  poLineId: string
  productId: string
  sku: string
  productName: string
  qtyOrdered: number
  qtyAlreadyReceived: number
  qtyRemaining: number
  qtyAwaitingReplacement: number
  qtyToReceive: number
  warehouseId: string
}

function ReceiveDialog({
  po,
  warehouses,
  onClose,
}: {
  po: PoDetail
  warehouses: Warehouse[]
  onClose: () => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [receiptNotes, setReceiptNotes] = useState('')
  const [error, setError] = useState('')
  // audit-H7: require explicit confirmation when receiving into a non-destination warehouse.
  const [confirmDivergence, setConfirmDivergence] = useState(false)
  // The receipt committed, but the zero floor held some units at 0.00 (a negative landed cost larger than the
  // goods cost). The dialog stays open so the operator reads it; it carries IMS's one shared sentence.
  const [receivedWarnings, setReceivedWarnings] = useState<string[]>([])
  // opys: stable idempotency token for this receive submission. Created lazily on
  // first submit and reused across double-clicks / retries so the server dedups a
  // double-booked receipt; reset only after a confirmed success.
  const idempotencyTokenRef = useRef<string | null>(null)

  // Warehouses with "Available in purchase orders" off are not offered, except the order's own destination (kept, with a warning).
  const receiptWarehouses = selectablePoWarehouses(warehouses, po.destinationWarehouseId)
  const destinationRestricted = Boolean(po.destinationWarehouseId && warehouses.find((w) => w.id === po.destinationWarehouseId)?.availableForPurchaseOrders === false)
  const defaultWarehouseId = po.destinationWarehouseId ?? pickDefaultWarehouseId(receiptWarehouses)
  const destinationWarehouseName = po.destinationWarehouseId
    ? warehouses.find((w) => w.id === po.destinationWarehouseId)?.name ?? '(unknown warehouse)'
    : null

  const [receiptLines, setReceiptLines] = useState<ReceiveLineState[]>(
    po.lines
      .filter((l) => l.qtyToReceive > 0)
      .map((l) => ({
        poLineId: l.id,
        productId: l.productId,
        sku: l.sku,
        productName: l.productName,
        qtyOrdered: l.qty,
        qtyAlreadyReceived: l.qtyArrived,
        qtyRemaining: l.qtyToReceive,
        qtyAwaitingReplacement: l.qtyAwaitingReplacement,
        qtyToReceive: l.qtyToReceive,
        warehouseId: defaultWarehouseId,
      })),
  )

  function updateLine(poLineId: string, field: 'qtyToReceive' | 'warehouseId', value: string | number) {
    // audit-H7: any warehouse/qty edit invalidates a prior divergence confirmation,
    // so the operator must re-confirm the current state.
    setConfirmDivergence(false)
    setReceiptLines((prev) =>
      prev.map((l) => (l.poLineId === poLineId ? { ...l, [field]: value } : l)),
    )
  }

  function lineDiverges(l: ReceiveLineState): boolean {
    return Boolean(po.destinationWarehouseId && l.warehouseId && l.warehouseId !== po.destinationWarehouseId)
  }

  function handleConfirm() {
    setError('')
    const toReceive = receiptLines.filter((l) => l.qtyToReceive > 0)
    if (!toReceive.length) { setError('Enter at least one quantity to receive'); return }
    if (toReceive.some((l) => !l.warehouseId)) { setError('Select a warehouse for each line'); return }
    if (toReceive.some((l) => l.qtyToReceive > l.qtyRemaining)) {
      setError('Cannot receive more than remaining quantity')
      return
    }
    const divergentCount = toReceive.filter(lineDiverges).length
    if (divergentCount > 0 && !confirmDivergence) {
      setError('Confirm receiving into a non-destination warehouse to proceed.')
      return
    }

    if (!idempotencyTokenRef.current) {
      idempotencyTokenRef.current = crypto.randomUUID()
    }
    startTransition(async () => {
      const result = await receivePurchaseOrder(
        po.id,
        toReceive.map((l) => ({
          poLineId: l.poLineId,
          qtyReceived: l.qtyToReceive,
          warehouseId: l.warehouseId,
        })),
        receiptNotes || undefined,
        {
          confirmWarehouseDivergence: confirmDivergence,
          idempotencyToken: idempotencyTokenRef.current ?? undefined,
        },
      )
      if (result.success) {
        idempotencyTokenRef.current = null
        router.refresh()
        if (result.warnings && result.warnings.length > 0) setReceivedWarnings(result.warnings)
        else onClose()
      } else {
        setError(result.error ?? 'Failed to receive goods')
      }
    })
  }

  const totalToReceive = receiptLines.reduce((s, l) => s + (l.qtyToReceive > 0 ? l.qtyToReceive : 0), 0)

  function setAllToRemaining() {
    setConfirmDivergence(false)
    setReceiptLines((prev) => prev.map((l) => ({ ...l, qtyToReceive: l.qtyRemaining })))
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[85vh] w-full max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl max-sm:top-0 max-sm:left-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none"
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>Receive Goods — {po.reference}</DialogTitle>
          <p className="text-xs text-muted-foreground">
            {destinationWarehouseName
              ? <>Lines default to the PO destination warehouse <span className="font-medium text-foreground">{destinationWarehouseName}</span>. Change any line to receive elsewhere.</>
              : 'Set the quantity received and destination warehouse for each line.'}
          </p>
        </DialogHeader>

        {/* Only this middle region scrolls — the header and footer stay put. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {destinationRestricted && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
              {destinationWarehouseName} is marked as not available for purchase orders. This order already points at it, so you can still receive into it; new orders cannot use it.
            </p>
          )}
          <div className="rounded-md border">
            {/* Phone: each line is a stacked card (the table elements are re-laid out with CSS, one DOM). */}
            <Table className="w-full table-fixed max-sm:block">
              <TableHeader className="bg-muted/40 max-sm:hidden">
                <TableRow>
                  <TableHead className="px-3 text-xs">Product</TableHead>
                  <TableHead className="px-3 text-xs text-right w-16">Ordered</TableHead>
                  <TableHead className="px-3 text-xs text-right w-20">Received</TableHead>
                  <TableHead className="px-3 text-xs text-right w-24">Remaining</TableHead>
                  <TableHead className="px-3 text-xs text-right w-24">Receive Now</TableHead>
                  <TableHead className="px-3 text-xs w-44">Warehouse</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="max-sm:block">
                {receiptLines.map((l) => (
                  <TableRow key={l.poLineId} className="align-top max-sm:grid max-sm:grid-cols-3 max-sm:gap-x-3 max-sm:gap-y-2 max-sm:p-3">
                    <TableCell className="px-3 py-2 max-sm:col-span-3 max-sm:block max-sm:p-0">
                      <div className="flex min-w-0">
                        <ProductLink productId={l.productId} sku={l.sku} name={l.productName} />
                      </div>
                      {l.qtyAwaitingReplacement > 0 && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{l.qtyAwaitingReplacement} of these {l.qtyAwaitingReplacement === 1 ? 'is a replacement at its' : 'are replacements at their'} original cost</p>
                      )}
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums text-muted-foreground max-sm:block max-sm:p-0 max-sm:before:mb-0.5 max-sm:before:block max-sm:before:text-[11px] max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)] max-sm:text-left" data-label="Ordered">{l.qtyOrdered}</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums text-muted-foreground max-sm:block max-sm:p-0 max-sm:before:mb-0.5 max-sm:before:block max-sm:before:text-[11px] max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)] max-sm:text-left" data-label="Received">{l.qtyAlreadyReceived}</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums font-medium max-sm:block max-sm:p-0 max-sm:before:mb-0.5 max-sm:before:block max-sm:before:text-[11px] max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)] max-sm:text-left" data-label="Remaining">{l.qtyRemaining}</TableCell>
                    <TableCell className="px-3 py-2 max-sm:col-span-3 max-sm:block max-sm:p-0 max-sm:before:mb-0.5 max-sm:before:block max-sm:before:text-[11px] max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]" data-label="Receive now">
                      <Input
                        type="number"
                        min={0}
                        max={l.qtyRemaining}
                        step={1}
                        value={l.qtyToReceive}
                        onChange={(e) => updateLine(l.poLineId, 'qtyToReceive', Number(e.target.value))}
                        className="h-8 text-sm text-right w-full font-mono max-sm:h-11 max-sm:text-base"
                      />
                    </TableCell>
                    <TableCell className="px-3 py-2 max-sm:col-span-3 max-sm:block max-sm:p-0 max-sm:before:mb-0.5 max-sm:before:block max-sm:before:text-[11px] max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]" data-label="Warehouse">
                      <select
                        value={l.warehouseId}
                        onChange={(e) => updateLine(l.poLineId, 'warehouseId', e.target.value)}
                        className={`h-8 w-full rounded-md border bg-background px-2 text-xs max-sm:h-11 max-sm:text-base ${lineDiverges(l) ? 'border-amber-400 ring-1 ring-amber-300 dark:border-amber-600' : 'border-input'}`}
                      >
                        <option value="">Select…</option>
                        {receiptWarehouses.map((w) => (
                          <option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>
                        ))}
                      </select>
                      {lineDiverges(l) && (
                        <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">≠ destination ({destinationWarehouseName})</p>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="receiptNotes">Receipt Notes</Label>
            <Textarea
              id="receiptNotes"
              value={receiptNotes}
              onChange={(e) => setReceiptNotes(e.target.value)}
              rows={2}
              placeholder="Optional — e.g. condition on arrival, partial delivery details…"
              className="text-sm resize-none"
            />
          </div>

          {receiptLines.some((l) => l.qtyToReceive > 0 && lineDiverges(l)) && (
            <label className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
              <input
                type="checkbox"
                checked={confirmDivergence}
                onChange={(e) => setConfirmDivergence(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                One or more lines are being received into a warehouse other than the PO destination
                {destinationWarehouseName ? ` (${destinationWarehouseName})` : ''}. I confirm this is intended.
              </span>
            </label>
          )}

          {receivedWarnings.length > 0 && (
            <div role="status" className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
              <p className="font-medium">The goods were received. Some units were valued at 0.00:</p>
              {receivedWarnings.map((warning) => <p key={warning}>{warning}</p>)}
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter className="shrink-0 items-center gap-2 border-t px-5 py-4 sm:justify-between">
          <button
            type="button"
            onClick={setAllToRemaining}
            disabled={isPending}
            className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
          >
            Receive all remaining
          </button>
          <div className="flex items-center gap-2">
            <span className="mr-1 text-xs text-muted-foreground">
              {totalToReceive > 0 ? `${totalToReceive} unit${totalToReceive === 1 ? '' : 's'} across ${receiptLines.filter((l) => l.qtyToReceive > 0).length} line(s)` : 'Nothing to receive yet'}
            </span>
            {receivedWarnings.length > 0 ? (
              <Button onClick={onClose}>Close</Button>
            ) : (
              <>
                <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
                <Button onClick={handleConfirm} disabled={isPending || totalToReceive <= 0}>
                  {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                  Confirm Receipt
                </Button>
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Return Items dialog
// ---------------------------------------------------------------------------

type ReturnLineState = {
  poLineId: string
  productId: string
  sku: string
  productName: string
  qtyReceived: number
  qtyAlreadyReturned: number
  netReturnable: number
  qtyArrived: number
  qtyToReturn: number
  warehouseId: string
}

/** Units in stock that are on no receipt: the return and bill rules read receipts only. */
function hasSyncBookedUnits(po: PoDetail): boolean {
  return po.lines.some((l) => l.qtyArrived - l.qtyReceived > 0.000001)
}

function ReturnDialog({
  po,
  warehouses,
  onClose,
  onNotice,
}: {
  po: PoDetail
  warehouses: Warehouse[]
  onClose: () => void
  onNotice: (notice: string) => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [reason, setReason] = useState('')
  const [returnNotes, setReturnNotes] = useState('')
  const [outcome, setOutcome] = useState<'CREDIT' | 'REPLACEMENT'>('CREDIT')
  const [error, setError] = useState('')
  // Stable per-dialog idempotency key so double-clicks / retries of THIS return
  // submission collapse to one server-side return (deduped via a unique key).
  const idempotencyKey = useMemo(() => crypto.randomUUID(), [])

  const defaultWarehouseId = po.destinationWarehouseId ?? pickDefaultWarehouseId(selectablePoWarehouses(warehouses, po.destinationWarehouseId))

  const [returnLines, setReturnLines] = useState<ReturnLineState[]>(
    po.lines
      .filter((l) => l.qtyReceived - l.qtyReturned > 0)
      .map((l) => ({
        poLineId: l.id,
        productId: l.productId,
        sku: l.sku,
        productName: l.productName,
        qtyReceived: l.qtyReceived,
        qtyAlreadyReturned: l.qtyReturned,
        netReturnable: l.qtyReceived - l.qtyReturned,
        qtyArrived: l.qtyArrived,
        qtyToReturn: 0,
        warehouseId: defaultWarehouseId,
      })),
  )

  function updateLine(poLineId: string, field: 'qtyToReturn' | 'warehouseId', value: string | number) {
    setReturnLines((prev) =>
      prev.map((l) => (l.poLineId === poLineId ? { ...l, [field]: value } : l)),
    )
  }

  function handleConfirm() {
    setError('')
    if (!reason.trim()) { setError('Please enter a reason for the return'); return }
    const toReturn = returnLines.filter((l) => l.qtyToReturn > 0)
    if (!toReturn.length) { setError('Enter at least one quantity to return'); return }
    if (toReturn.some((l) => !l.warehouseId)) { setError('Select a warehouse for each line'); return }
    if (toReturn.some((l) => l.qtyToReturn > l.netReturnable)) {
      setError('Cannot return more than net received quantity')
      return
    }

    startTransition(async () => {
      const result = await returnPurchaseOrder(
        po.id,
        toReturn.map((l) => ({
          poLineId: l.poLineId,
          qtyReturned: l.qtyToReturn,
          warehouseId: l.warehouseId,
        })),
        reason,
        returnNotes || undefined,
        idempotencyKey,
        outcome,
      )
      if (result.success) {
        onNotice(result.notice ?? '')
        router.refresh()
        onClose()
      } else {
        setError(result.error ?? 'Failed to process return')
      }
    })
  }

  const totalToReturn = returnLines.reduce((s, l) => s + (l.qtyToReturn > 0 ? l.qtyToReturn : 0), 0)

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[85vh] w-full max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>Return Items — {po.reference}</DialogTitle>
          <p className="text-xs text-muted-foreground">Return received goods to the supplier and remove them from stock.</p>
        </DialogHeader>

        {/* Only this middle region scrolls — the header and footer stay put. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="returnReason">
              Reason <span className="text-destructive">*</span>
            </Label>
            <Input
              id="returnReason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Wrong item, damaged, duplicate order…"
              className="h-9 text-sm"
            />
          </div>

          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">What do you want from the supplier?</legend>
            {([['CREDIT', 'Credit'], ['REPLACEMENT', 'Replacement']] as const).map(([value, label]) => (
              <label key={value} className="flex items-center gap-2 text-sm">
                <input type="radio" name="returnOutcome" value={value} checked={outcome === value} onChange={() => setOutcome(value)} />
                {label}
              </label>
            ))}
            {outcome === 'REPLACEMENT' && (
              <p className="text-xs text-muted-foreground">The order stays open until the replacement arrives. It comes back into stock at the cost it left at.</p>
            )}
          </fieldset>

          {hasSyncBookedUnits(po) && (
            <p className="text-xs text-muted-foreground">Some units on this order were booked in by the stock sync. They cannot be returned here yet, so fewer may be returnable than were received.</p>
          )}
          <div className="rounded-md border">
            <Table className="w-full table-fixed">
              <TableHeader className="bg-muted/40">
                <TableRow>
                  <TableHead className="px-3 text-xs">Product</TableHead>
                  <TableHead className="px-3 text-xs text-right w-20">Received</TableHead>
                  <TableHead className="px-3 text-xs text-right w-20">Returned</TableHead>
                  <TableHead className="px-3 text-xs text-right w-24">Returnable</TableHead>
                  <TableHead className="px-3 text-xs text-right w-24">Return Now</TableHead>
                  <TableHead className="px-3 text-xs w-44">From Warehouse</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {returnLines.map((l) => (
                  <TableRow key={l.poLineId} className="align-top">
                    <TableCell className="px-3 py-2">
                      <div className="flex min-w-0">
                        <ProductLink productId={l.productId} sku={l.sku} name={l.productName} />
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums text-muted-foreground">{l.qtyArrived}</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums text-muted-foreground">{l.qtyAlreadyReturned > 0 ? l.qtyAlreadyReturned : '—'}</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums font-medium">{l.netReturnable}</TableCell>
                    <TableCell className="px-3 py-2">
                      <Input
                        type="number"
                        min={0}
                        max={l.netReturnable}
                        step={1}
                        value={l.qtyToReturn}
                        onChange={(e) => updateLine(l.poLineId, 'qtyToReturn', Number(e.target.value))}
                        className="h-8 text-sm text-right w-full font-mono"
                      />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <select
                        value={l.warehouseId}
                        onChange={(e) => updateLine(l.poLineId, 'warehouseId', e.target.value)}
                        className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                      >
                        <option value="">Select…</option>
                        {warehouses.map((w) => (
                          <option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>
                        ))}
                      </select>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="returnNotes">Additional Notes</Label>
            <Textarea
              id="returnNotes"
              value={returnNotes}
              onChange={(e) => setReturnNotes(e.target.value)}
              rows={2}
              placeholder="Optional — e.g. RMA number, return shipment details…"
              className="text-sm resize-none"
            />
            <p className="text-xs text-muted-foreground">Printed on the returns note the supplier gets.</p>
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter className="shrink-0 items-center gap-2 border-t px-5 py-4 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {totalToReturn > 0 ? `${totalToReturn} unit${totalToReturn === 1 ? '' : 's'} across ${returnLines.filter((l) => l.qtyToReturn > 0).length} line(s)` : 'Nothing to return yet'}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
            <Button onClick={handleConfirm} disabled={isPending || totalToReturn <= 0}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Confirm Return
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function WmsAsnDialog({
  po,
  connectorLabel,
  foreignAsnMarks,
  canManage,
  onClose,
}: {
  po: PoDetail
  connectorLabel: string
  foreignAsnMarks: WmsPurchaseOrderAsnState['foreignAsnMarks']
  canManage: boolean
  onClose: () => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [packagingType, setPackagingType] = useState<NonNullable<WmsCreateAsnInput['packagingType']>>('PARCEL')
  const [packageCount, setPackageCount] = useState('1')
  const [eta, setEta] = useState(po.expectedDelivery?.slice(0, 10) ?? '')
  const [supplierReference, setSupplierReference] = useState(po.supplierRef ?? '')
  const [carrier, setCarrier] = useState('')
  const [autoCallback, setAutoCallback] = useState(true)
  const [error, setError] = useState('')
  const [markableAsnIds, setMarkableAsnIds] = useState<string[]>([])

  const outstandingLines = po.lines.filter((line) => line.qtyToAnnounce > 0)
  const awaitsReplacement = po.lines.some((line) => line.qtyAwaitingReplacement > 0)

  function handleConfirm() {
    setError('')

    const parsedPackageCount = Number.parseInt(packageCount, 10)
    if (!Number.isFinite(parsedPackageCount) || parsedPackageCount <= 0) {
      setError('Enter a valid package count.')
      return
    }

    startTransition(async () => {
      const result = await createWmsPurchaseOrderAsn(po.id, {
        packagingType,
        packageCount: parsedPackageCount,
        eta: eta || null,
        supplierReference: supplierReference || null,
        carrier: carrier || null,
        autoCallback,
      } satisfies WmsCreateAsnInput)

      if (result.success) {
        router.refresh()
        onClose()
        return
      }

      setMarkableAsnIds(result.markableAsnIds ?? [])
      setError(result.error ?? `Failed to create ${connectorLabel} ASN`)
    })
  }

  return (
    <Dialog open onOpenChange={(open) => {
      if (!open && !isPending) onClose()
    }}>
      <DialogContent showCloseButton={false} className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Create {connectorLabel} ASN</DialogTitle>
          <DialogDescription>
            {connectorLabel} will receive the PO&apos;s outstanding quantities in base stock units. The callback can be disabled if this warehouse is not ready to process booked-in webhooks yet.
          </DialogDescription>
        </DialogHeader>
        {awaitsReplacement && (
          <p className="text-xs text-amber-700 dark:text-amber-400">Replacements from the supplier are not announced to {connectorLabel}. Receive them on this page when they arrive.</p>
        )}

        <div className="space-y-4">
          <Table className="min-w-[600px]">
            <TableHeader>
              <TableRow>
                <TableHead className="text-xs">Product</TableHead>
                <TableHead className="text-xs text-right w-32">Outstanding Qty</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {outstandingLines.map((line) => (
                <TableRow key={line.id}>
                  <TableCell>
                    <ProductLink productId={line.productId} sku={line.sku} name={line.productName} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums font-medium">{line.qtyToAnnounce}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="wmsPackagingType">Packaging Type</Label>
              <Select
                id="wmsPackagingType"
                value={packagingType}
                onChange={(event) => setPackagingType(event.target.value as typeof packagingType)}
                className="h-9 rounded-md px-3"
              >
                <option value="PARCEL">Parcel</option>
                <option value="PALLET">Pallet</option>
                <option value="CONTAINER">Container</option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsPackageCount">Package Count</Label>
              <Input
                id="wmsPackageCount"
                type="number"
                min={1}
                step={1}
                value={packageCount}
                onChange={(event) => setPackageCount(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsEta">ETA</Label>
              <Input
                id="wmsEta"
                type="date"
                value={eta}
                onChange={(event) => setEta(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsCarrier">Carrier</Label>
              <Input
                id="wmsCarrier"
                value={carrier}
                onChange={(event) => setCarrier(event.target.value)}
                placeholder="e.g. DPD, DHL Freight"
              />
            </div>
            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="wmsSupplierReference">Supplier Reference</Label>
              <Input
                id="wmsSupplierReference"
                value={supplierReference}
                onChange={(event) => setSupplierReference(event.target.value)}
                placeholder="Optional supplier or shipment reference"
              />
            </div>
          </div>

          <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={autoCallback}
              onChange={(event) => setAutoCallback(event.target.checked)}
            />
            <span>
              <span className="font-medium">Enable booked-in callback</span>
              <span className="block text-muted-foreground">
                When enabled, IMS expects a booked-in callback so the PO receipt can be reconciled automatically. The callback URL cannot be sent on the ASN &mdash; {connectorLabel} has no such field &mdash; so it must be configured in {connectorLabel} itself; this only checks that IMS is ready to receive it.
              </span>
            </span>
          </label>

          {error && <p className="text-sm text-destructive">{error}</p>}
          <ForeignAsnMarksPanel
            sourceType="PURCHASE_ORDER"
            sourceId={po.id}
            markableAsnIds={markableAsnIds}
            marks={foreignAsnMarks ?? []}
            canManage={canManage}
            connectorLabel={connectorLabel}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleConfirm} disabled={isPending}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Create {connectorLabel} ASN
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Bill / Invoice dialog
// ---------------------------------------------------------------------------

type BillLineState = {
  poLineId: string
  productId: string
  sku: string
  productName: string
  qty: number
  qtyReceived: number
  alreadyBilled: number
  remaining: number
  unitCostForeign: number
  selected: boolean
  qtyBilled: number
  /** Effective per-line VAT rate (0..1). Falls back to PO-level rate when
   *  the line has no override. */
  taxRatePercent: number
}

type BillCostLineState = {
  costLineId: string
  originalDescription: string
  description: string
  amountForeign: number
  vatable: boolean
  remaining: number
  selected: boolean
}

function BillDialog({
  po,
  currencies,
  unitPrefillForeign,
  onClose,
}: {
  po: PoDetail
  currencies: CurrencyRow[]
  unitPrefillForeign?: Record<string, number>
  onClose: () => void
}) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [step, setStep] = useState<1 | 2>(1)
  const [error, setError] = useState('')

  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const billSym = symbolMap[po.currency] ?? po.currency
  const billSymPos = positionMap[po.currency] ?? 'PREFIX'
  const billMoney = (n: number) => formatMoney(n, billSym, billSymPos)

  // Three-way match: pay-on-receipt suppliers (the default) can only be
  // billed up to the NET received quantity (received − returned). Prepaid
  // suppliers (Supplier.prepaid) may bill the full ordered quantity ahead of
  // receiving — the deposit / pro-forma flow. The server enforces the same
  // rule in validatePurchaseInvoiceLineLimits; the cap here keeps the UI
  // from offering quantities the server will reject.
  const billableCap = (l: { qty: number; qtyKept: number; qtyBilled: number; qtyClosedShort: number; qtyClosedBilled: number; qtyCredited: number }) => purchaseBillDialogCap(l, po.supplierPrepaid)
  const [billLines, setBillLines] = useState<BillLineState[]>(
    po.lines
      .filter((l) => billableCap(l) > 0)
      .map((l) => {
        const remaining = billableCap(l)
        // What has arrived, whether receipted or booked in by the stock sync; the cap still follows the server's rule.
        const preferred = l.qtyArrived > 0 ? l.qtyArrived : l.qty
        const qtyBilled = Math.min(preferred, remaining)
        return {
          poLineId: l.id,
          productId: l.productId,
          sku: l.sku,
          productName: l.productName,
          qty: l.qty,
          qtyReceived: l.qtyArrived,
          alreadyBilled: l.qtyBilled,
          remaining,
          unitCostForeign: unitPrefillForeign?.[l.id] ?? l.unitCostForeign,
          selected: true,
          qtyBilled,
          // Per-line tax rate: use the saved per-line rate when set (mixed-VAT
          // order), otherwise fall back to the order-level PO rate.
          taxRatePercent: l.taxRatePercent ?? po.taxRatePercent ?? 0,
        }
      }),
  )

  const [billCostLines, setBillCostLines] = useState<BillCostLineState[]>(
    po.freightCostLines
      .filter((c) => c.amountForeign - c.amountBilled > 0)
      .map((c) => {
        const remaining = c.amountForeign - c.amountBilled
        return {
          costLineId: c.id,
          originalDescription: c.description,
          description: c.description,
          amountForeign: remaining,
          vatable: c.vatable,
          remaining,
          selected: false,
        }
      }),
  )

  // Step 2 fields
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [invoiceDate, setInvoiceDate] = useState(businessDateYmd(new Date()))
  const [dueDate, setDueDate] = useState('')
  const [notes, setNotes] = useState('')
  const [uploading, setUploading] = useState(false)
  const [supplierInvoiceUrl, setSupplierInvoiceUrl] = useState('')
  const [uploadName, setUploadName] = useState('')

  const selectedLines = billLines.filter((l) => l.selected && l.qtyBilled > 0)
  const selectedCostLines = billCostLines.filter((l) => l.selected && l.amountForeign > 0)
  // `unitCostForeign` on a PO line is always NET, so the net line total is
  // just qty * unitCost. VAT is computed per line off its effective rate so
  // mixed-VAT bills render a correct breakdown.
  const productSubtotal = selectedLines.reduce((s, l) => s + l.qtyBilled * l.unitCostForeign, 0)
  const costSubtotal = selectedCostLines.reduce((s, l) => s + l.amountForeign, 0)
  const subtotal = productSubtotal + costSubtotal
  const poRate = po.taxRatePercent ?? 0
  const vatTotal =
    selectedLines.reduce((s, l) => s + l.qtyBilled * l.unitCostForeign * l.taxRatePercent, 0)
    + selectedCostLines.reduce((s, l) => s + (l.vatable ? l.amountForeign * poRate : 0), 0)
  const grandTotal = subtotal + vatTotal
  // Build a grouped VAT breakdown so mixed-rate bills show one row per rate.
  const vatByRate = new Map<number, number>()
  for (const l of selectedLines) {
    if (l.taxRatePercent <= 0) continue
    const lineVat = l.qtyBilled * l.unitCostForeign * l.taxRatePercent
    vatByRate.set(l.taxRatePercent, (vatByRate.get(l.taxRatePercent) ?? 0) + lineVat)
  }
  for (const l of selectedCostLines) {
    if (!l.vatable || poRate <= 0) continue
    const lineVat = l.amountForeign * poRate
    vatByRate.set(poRate, (vatByRate.get(poRate) ?? 0) + lineVat)
  }
  const vatBreakdown = Array.from(vatByRate.entries()).sort((a, b) => b[0] - a[0])

  const hasAnySelection = selectedLines.length > 0 || selectedCostLines.length > 0

  function toggleLine(poLineId: string) {
    setBillLines((prev) => prev.map((l) => l.poLineId === poLineId ? { ...l, selected: !l.selected } : l))
  }

  function toggleAll(checked: boolean) {
    setBillLines((prev) => prev.map((l) => ({ ...l, selected: checked })))
    setBillCostLines((prev) => prev.map((l) => ({ ...l, selected: checked })))
  }

  function toggleCostLine(costLineId: string) {
    setBillCostLines((prev) => prev.map((l) => l.costLineId === costLineId ? { ...l, selected: !l.selected } : l))
  }

  async function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    const form = new FormData()
    form.append('file', file)
    const res = await fetch('/api/upload/invoice', { method: 'POST', body: form })
    const data = await res.json()
    setUploading(false)
    if (data.url) {
      setSupplierInvoiceUrl(data.url)
      setUploadName(file.name)
    } else {
      setError(data.error ?? 'Upload failed')
    }
  }

  function handleConfirm(allowDuplicateInvoiceNumber = false) {
    setError('')
    if (!hasAnySelection) { setError('Select at least one line'); return }
    if (!invoiceDate) { setError('Invoice date is required'); return }

    startTransition(async () => {
      const result = await createInvoice(po.id, {
        allowDuplicateInvoiceNumber: allowDuplicateInvoiceNumber || undefined,
        invoiceNumber: invoiceNumber || undefined,
        invoiceDate,
        dueDate: dueDate || undefined,
        notes: notes || undefined,
        supplierInvoiceUrl: supplierInvoiceUrl || undefined,
        lines: [
          ...selectedLines.map((l) => ({
            kind: 'product' as const,
            poLineId: l.poLineId,
            // Clamp at the billable cap so a hand-typed value above the input
            // max becomes the cap instead of a server rejection.
            qtyBilled: Math.min(l.qtyBilled, l.remaining),
            unitCostForeign: l.unitCostForeign,
          })),
          ...selectedCostLines.map((l) => ({
            kind: 'cost' as const,
            costLineId: l.costLineId,
            description: l.description,
            amountForeign: l.amountForeign,
          })),
        ],
      })
      if (result.success) {
        // Per-event FX: a bill valued at the exchange-rate table rate while Xero sync is on is saved, and the operator is told why.
        if (result.warning) window.alert(result.warning)
        router.refresh()
        onClose()
      } else if (result.duplicateInvoiceNumber) {
        // A bill with this supplier invoice number already exists for the supplier: bill again only on an explicit confirmation.
        if (window.confirm(`${result.error ?? 'Duplicate supplier invoice number.'}\n\nCreate this bill anyway?`)) handleConfirm(true)
        else setError(result.error ?? 'Duplicate supplier invoice number')
      } else {
        setError(result.error ?? 'Failed to create bill')
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {step === 1 ? 'Create Bill — Select Items' : 'Create Bill — Review & Confirm'}
          </DialogTitle>
        </DialogHeader>

        {step === 1 && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">Select the line items to include in this bill:</p>
            {!po.supplierPrepaid && hasSyncBookedUnits(po) && (
              <p className="text-xs text-muted-foreground">Some units on this order were booked in by the stock sync. They cannot be billed here yet, so fewer may be offered than were received.</p>
            )}
            {billLines.length > 0 && (
              <Table className="rounded-md border min-w-[500px]">
                <TableHeader className="bg-muted/50">
                  <TableRow>
                    <TableHead className="w-8">
                      <input
                        type="checkbox"
                        checked={billLines.every((l) => l.selected) && billCostLines.every((l) => l.selected)}
                        onChange={(e) => toggleAll(e.target.checked)}
                        className="rounded border-input"
                      />
                    </TableHead>
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs text-right w-28">Remaining / Received</TableHead>
                    <TableHead className="text-xs text-right w-32">Unit Cost ({billSym})</TableHead>
                    <TableHead className="text-xs text-right w-28">Total ({billSym})</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {billLines.map((l) => (
                    <TableRow key={l.poLineId} className={l.selected ? '' : 'opacity-40'}>
                      <TableCell>
                        <input
                          type="checkbox"
                          checked={l.selected}
                          onChange={() => toggleLine(l.poLineId)}
                          className="rounded border-input"
                        />
                      </TableCell>
                      <TableCell>
                        <ProductLink productId={l.productId} sku={l.sku} name={l.productName} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {l.remaining}
                        <span className="text-muted-foreground"> / {l.qtyReceived}</span>
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">{l.unitCostForeign.toFixed(2)}</TableCell>
                      <TableCell className="text-right font-mono text-xs">{billMoney(l.qtyBilled * l.unitCostForeign)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}

            {billCostLines.length > 0 && (
              <div>
                <p className="text-xs font-medium text-muted-foreground mb-2">Additional Costs</p>
                <Table className="rounded-md border">
                  <TableHeader className="bg-muted/50">
                    <TableRow>
                      <TableHead className="w-8" />
                      <TableHead className="text-xs">Description</TableHead>
                      <TableHead className="text-xs text-right w-32">Remaining ({billSym})</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {billCostLines.map((l) => (
                      <TableRow key={l.costLineId} className={l.selected ? '' : 'opacity-40'}>
                        <TableCell>
                          <input
                            type="checkbox"
                            checked={l.selected}
                            onChange={() => toggleCostLine(l.costLineId)}
                            className="rounded border-input"
                          />
                        </TableCell>
                        <TableCell>{l.originalDescription}</TableCell>
                        <TableCell className="text-right font-mono text-xs">{billMoney(l.remaining)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            {/* Invoice details */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label>Invoice Number</Label>
                <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="Supplier's invoice #" className="h-9 text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label>Invoice Date *</Label>
                <Input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="h-9 text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label>Due Date</Label>
                <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="h-9 text-sm" />
              </div>
            </div>

            {/* Lines with editable qty */}
            {selectedLines.length > 0 && (
              <Table className="rounded-md border">
                <TableHeader className="bg-muted/50">
                  <TableRow>
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs text-right w-24">Qty to Bill</TableHead>
                    <TableHead className="text-xs text-right w-32">Unit Cost ({billSym})</TableHead>
                    <TableHead className="text-xs text-right w-28">Total ({billSym})</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {selectedLines.map((l) => (
                    <TableRow key={l.poLineId}>
                      <TableCell>
                        <ProductLink productId={l.productId} sku={l.sku} name={l.productName} />
                      </TableCell>
                      <TableCell>
                        <Input
                          type="number" min={0} max={l.remaining} step={1}
                          value={l.qtyBilled}
                          onChange={(e) => setBillLines((prev) => prev.map((bl) => bl.poLineId === l.poLineId ? { ...bl, qtyBilled: Number(e.target.value) || 0 } : bl))}
                          className="h-7 text-sm text-right w-24 ml-auto font-mono"
                        />
                      </TableCell>
                      <TableCell>
                        <Input
                          type="number" min={0} step={0.01}
                          value={l.unitCostForeign}
                          onChange={(e) => setBillLines((prev) => prev.map((bl) => bl.poLineId === l.poLineId ? { ...bl, unitCostForeign: Number(e.target.value) || 0 } : bl))}
                          className="h-7 text-sm text-right w-32 ml-auto font-mono"
                        />
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">{billMoney(l.qtyBilled * l.unitCostForeign)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}

            {selectedCostLines.length > 0 && (
              <div>
                <p className="text-xs font-medium text-muted-foreground mb-2">Additional Costs</p>
                <Table className="rounded-md border">
                  <TableHeader className="bg-muted/50">
                    <TableRow>
                      <TableHead className="text-xs">Description</TableHead>
                      <TableHead className="text-xs text-right w-32">Amount ({billSym})</TableHead>
                      <TableHead className="text-xs text-right w-28">Total ({billSym})</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {selectedCostLines.map((l) => (
                      <TableRow key={l.costLineId}>
                        <TableCell>
                          <Input
                            value={l.description}
                            onChange={(e) => setBillCostLines((prev) => prev.map((cl) => cl.costLineId === l.costLineId ? { ...cl, description: e.target.value } : cl))}
                            className="h-7 text-sm"
                          />
                        </TableCell>
                        <TableCell>
                          <Input
                            type="number" min={0} max={l.remaining} step={0.01}
                            value={l.amountForeign}
                            onChange={(e) => setBillCostLines((prev) => prev.map((cl) => cl.costLineId === l.costLineId ? { ...cl, amountForeign: Number(e.target.value) || 0 } : cl))}
                            className="h-7 text-sm text-right w-32 ml-auto font-mono"
                          />
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs">{billMoney(l.amountForeign)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            {/* Totals */}
            <div className="flex justify-end text-sm">
              <div className="min-w-56 space-y-1">
                <div className="flex justify-between text-muted-foreground">
                  <span>Subtotal</span>
                  <span className="font-mono">{billMoney(subtotal)}</span>
                </div>
                {vatBreakdown.length === 0 ? (
                  <div className="flex justify-between text-muted-foreground">
                    <span>VAT</span>
                    <span className="font-mono">{billMoney(0)}</span>
                  </div>
                ) : (
                  vatBreakdown.map(([rate, amount]) => (
                    <div key={rate} className="flex justify-between text-muted-foreground">
                      <span>VAT @ {(rate * 100).toFixed(rate * 100 % 1 === 0 ? 0 : 1)}%</span>
                      <span className="font-mono">{billMoney(amount)}</span>
                    </div>
                  ))
                )}
                <div className="flex justify-between font-medium border-t pt-1">
                  <span>Total</span>
                  <span className="font-mono">{billMoney(grandTotal)}</span>
                </div>
              </div>
            </div>

            {/* Upload supplier invoice PDF */}
            <div className="space-y-1.5">
              <Label>Attach Supplier Invoice (PDF)</Label>
              <div className="flex items-center gap-2">
                <label className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-3 h-9 text-sm cursor-pointer hover:bg-muted">
                  <Upload className="h-4 w-4 text-muted-foreground" />
                  {uploading ? 'Uploading…' : uploadName || 'Choose file'}
                  <input type="file" accept=".pdf" className="hidden" onChange={handleUpload} disabled={uploading} />
                </label>
                {supplierInvoiceUrl && (
                  <span className="text-xs text-green-600">Uploaded</span>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Notes</Label>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="text-sm resize-none" />
            </div>

            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={step === 1 ? onClose : () => setStep(1)} disabled={isPending}>
            {step === 1 ? 'Cancel' : 'Back'}
          </Button>
          {step === 1 ? (
            <Button onClick={() => { if (!hasAnySelection) { setError('Select at least one line'); return }; setError(''); setStep(2) }}>
              Next
            </Button>
          ) : (
            <Button onClick={() => handleConfirm()} disabled={isPending}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Confirm Bill
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditBillDialog({
  po,
  invoice,
  currencies,
  onClose,
}: {
  po: PoDetail
  invoice: InvoiceRow
  currencies: CurrencyRow[]
  onClose: () => void
}) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')

  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const billSym = symbolMap[po.currency] ?? po.currency
  const billSymPos = positionMap[po.currency] ?? 'PREFIX'
  const billMoney = (n: number) => formatMoney(n, billSym, billSymPos)

  const [invoiceNumber, setInvoiceNumber] = useState(invoice.invoiceNumber ?? '')
  const [invoiceDate, setInvoiceDate] = useState(invoice.invoiceDate.slice(0, 10))
  const [dueDate, setDueDate] = useState(invoice.dueDate?.slice(0, 10) ?? '')
  const [notes, setNotes] = useState(invoice.notes ?? '')
  const [uploading, setUploading] = useState(false)
  const [supplierInvoiceUrl, setSupplierInvoiceUrl] = useState(invoice.supplierInvoiceUrl ?? '')
  const [uploadName, setUploadName] = useState(invoice.supplierInvoiceUrl ? 'Current PDF' : '')
  const [lines, setLines] = useState(
    invoice.lines.map((line) => ({
      id: line.id,
      poLineId: line.poLineId,
      costLineId: line.costLineId,
      productId: line.productId,
      sku: line.sku,
      productName: line.productName,
      description: line.description,
      qtyBilled: line.qtyBilled,
      unitCostForeign: line.unitCostForeign,
      amountForeign: line.totalForeign,
      taxRatePercent: line.taxRatePercent ?? po.taxRatePercent ?? 0,
      vatable: line.vatable ?? false,
    })),
  )

  // Per-line billing cap for the edit: three-way match (net received) for
  // pay-on-receipt suppliers, ordered qty for prepaid — minus what OTHER
  // invoices on this PO have already billed against the line. The line's
  // existing quantity is grandfathered (kept editable at its current level
  // even if today's cap is lower, e.g. supplier toggled off prepaid or goods
  // were returned after billing); only increases must satisfy today's cap.
  // Mirrors the server-side validatePurchaseInvoiceLineLimits rule.
  const maxQtyByPoLineId = new Map<string, number>(
    invoice.lines
      .filter((line) => line.poLineId)
      .map((line) => {
        const poLine = po.lines.find((pl) => pl.id === line.poLineId)
        if (!poLine) return [line.poLineId as string, line.qtyBilled]
        return [line.poLineId as string, purchaseBillEditMaxQty(poLine, line.qtyBilled, po.supplierPrepaid)]
      }),
  )

  const productSubtotal = lines.filter((line) => line.poLineId).reduce((sum, line) => sum + line.qtyBilled * line.unitCostForeign, 0)
  const costSubtotal = lines.filter((line) => line.costLineId).reduce((sum, line) => sum + line.amountForeign, 0)
  const subtotal = productSubtotal + costSubtotal
  const poRate = po.taxRatePercent ?? 0
  const vatTotal =
    lines.filter((line) => line.poLineId).reduce((sum, line) => sum + line.qtyBilled * line.unitCostForeign * line.taxRatePercent, 0)
    + lines.filter((line) => line.costLineId && line.vatable).reduce((sum, line) => sum + line.amountForeign * poRate, 0)
  const total = subtotal + vatTotal

  function updateLine(lineId: string, patch: Partial<typeof lines[number]>) {
    setLines((prev) => prev.map((line) => line.id === lineId ? { ...line, ...patch } : line))
  }

  async function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    const form = new FormData()
    form.append('file', file)
    const res = await fetch('/api/upload/invoice', { method: 'POST', body: form })
    const data = await res.json()
    setUploading(false)
    if (data.url) {
      setSupplierInvoiceUrl(data.url)
      setUploadName(file.name)
    } else {
      setError(data.error ?? 'Upload failed')
    }
  }

  function handleSubmit() {
    setError('')
    if (!invoiceDate) { setError('Invoice date is required'); return }
    if (lines.some((line) => line.poLineId && (!Number.isFinite(line.qtyBilled) || line.qtyBilled <= 0))) {
      setError('Product bill lines need a quantity greater than zero')
      return
    }
    if (lines.some((line) => line.costLineId && (!Number.isFinite(line.amountForeign) || line.amountForeign <= 0))) {
      setError('Cost bill lines need an amount greater than zero')
      return
    }

    startTransition(async () => {
      const result = await updateInvoice(invoice.id, {
        invoiceNumber: invoiceNumber || undefined,
        invoiceDate,
        dueDate: dueDate || undefined,
        notes: notes || undefined,
        supplierInvoiceUrl: supplierInvoiceUrl || undefined,
        lines: lines.map((line) => line.poLineId ? {
          id: line.id,
          // Clamp at the per-line edit cap (net received minus other invoices'
          // billing, or the grandfathered quantity) so hand-typed overshoots
          // become the cap instead of a server rejection.
          qtyBilled: Math.min(line.qtyBilled, maxQtyByPoLineId.get(line.poLineId) ?? line.qtyBilled),
          unitCostForeign: line.unitCostForeign,
        } : {
          id: line.id,
          description: line.description,
          amountForeign: line.amountForeign,
        }),
      })
      if (result.success) {
        router.refresh()
        onClose()
      } else {
        setError(result.error ?? 'Failed to update bill')
      }
    })
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Edit Bill</DialogTitle>
          <DialogDescription>Update the IMS bill and queue an accounting bill update when this bill has already synced.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label>Invoice Number</Label>
              <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} className="h-9 text-sm" />
            </div>
            <div className="space-y-1.5">
              <Label>Invoice Date *</Label>
              <Input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="h-9 text-sm" />
            </div>
            <div className="space-y-1.5">
              <Label>Due Date</Label>
              <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="h-9 text-sm" />
            </div>
          </div>

          <Table className="rounded-md border min-w-[620px]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="text-xs">Line</TableHead>
                <TableHead className="text-xs text-right w-24">Qty</TableHead>
                <TableHead className="text-xs text-right w-32">Unit / Amount ({billSym})</TableHead>
                <TableHead className="text-xs text-right w-28">Total ({billSym})</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((line) => (
                <TableRow key={line.id}>
                  <TableCell>
                    {line.poLineId ? (
                      <ProductLink productId={line.productId} sku={line.sku} name={line.productName} />
                    ) : (
                      <Input value={line.description} onChange={(e) => updateLine(line.id, { description: e.target.value })} className="h-8 text-sm" />
                    )}
                  </TableCell>
                  <TableCell>
                    {line.poLineId ? (
                      <Input
                        type="number"
                        min={0}
                        max={maxQtyByPoLineId.get(line.poLineId)}
                        step={1}
                        value={line.qtyBilled}
                        onChange={(e) => updateLine(line.id, { qtyBilled: Number(e.target.value) || 0 })}
                        className="h-8 text-sm text-right font-mono"
                      />
                    ) : (
                      <span className="block text-right text-muted-foreground">1</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Input
                      type="number"
                      min={0}
                      step={0.01}
                      value={line.poLineId ? line.unitCostForeign : line.amountForeign}
                      onChange={(e) => {
                        const value = Number(e.target.value) || 0
                        updateLine(line.id, line.poLineId ? { unitCostForeign: value } : { amountForeign: value })
                      }}
                      className="h-8 text-sm text-right font-mono"
                    />
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs">
                    {billMoney(line.poLineId ? line.qtyBilled * line.unitCostForeign : line.amountForeign)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="flex justify-end text-sm">
            <div className="min-w-56 space-y-1">
              <div className="flex justify-between text-muted-foreground">
                <span>Subtotal</span>
                <span className="font-mono">{billMoney(subtotal)}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>VAT</span>
                <span className="font-mono">{billMoney(vatTotal)}</span>
              </div>
              <div className="flex justify-between font-medium border-t pt-1">
                <span>Total</span>
                <span className="font-mono">{billMoney(total)}</span>
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Supplier Invoice PDF</Label>
            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-3 h-9 text-sm cursor-pointer hover:bg-muted">
                <Upload className="h-4 w-4 text-muted-foreground" />
                {uploading ? 'Uploading...' : uploadName || 'Choose file'}
                <input type="file" accept=".pdf" className="hidden" onChange={handleUpload} disabled={uploading} />
              </label>
              {supplierInvoiceUrl && <span className="text-xs text-green-600">Attached</span>}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Notes</Label>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="text-sm resize-none" />
          </div>

          {invoice.accountingInvoiceId && (
            <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2 text-xs text-amber-800 dark:text-amber-200">
              Saving changes queues an accounting bill update. If accounting rejects it because the external bill is paid or locked, the warning appears on this PO.
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Save Bill
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Pay Bill dialog — mark a supplier bill as paid and push payment to the accounting connector
// ---------------------------------------------------------------------------

function PayBillDialog({
  po,
  invoice,
  onClose,
}: {
  po: PoDetail
  invoice: InvoiceRow
  onClose: () => void
}) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const [accounts, setAccounts] = useState<AccountingBankAccount[]>([])
  const [loadingAccounts, setLoadingAccounts] = useState(true)
  const [bankAccountId, setBankAccountId] = useState('')
  const [paymentDate, setPaymentDate] = useState(businessDateYmd(new Date()))
  const [reference, setReference] = useState(invoice.invoiceNumber ?? '')

  const sym = po.currency === baseCurrency.code ? baseCurrency.symbol : po.currency
  const symPos = po.currency === baseCurrency.code ? baseCurrency.symbolPosition : 'PREFIX'
  const money = (n: number) => formatMoney(n, sym, symPos)

  // Load bank accounts on mount
  useEffect(() => {
    let cancelled = false
    getBillPaymentAccounts()
      .then((list) => {
        if (cancelled) return
        setAccounts(list)
        if (list.length > 0) setBankAccountId(list[0].id)
        setLoadingAccounts(false)
      })
      .catch(() => {
        if (cancelled) return
        setError('Failed to load bank accounts. Make sure the accounting chart of accounts has been synced.')
        setLoadingAccounts(false)
      })
    return () => { cancelled = true }
  }, [])

  const handleSubmit = () => {
    setError('')
    if (!bankAccountId) { setError('Select a bank account'); return }
    if (!paymentDate) { setError('Payment date is required'); return }

    startTransition(async () => {
      const result = await markBillPaid(invoice.id, {
        bankAccountId,
        paymentDate,
        reference: reference || undefined,
      })
      if (result.success) {
        router.refresh()
        onClose()
      } else {
        setError(result.error ?? 'Failed to mark bill as paid')
      }
    })
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Mark Bill as Paid</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-md border p-3 bg-muted/30 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Bill</span>
              <span className="font-medium">{invoice.invoiceNumber ?? '(no number)'}</span>
            </div>
            <div className="flex justify-between mt-1">
              <span className="text-muted-foreground">Amount to pay</span>
              <span className="font-mono font-medium" data-testid="pay-bill-net-payable">{money(invoice.netPayableForeign)}</span>
            </div>
            {invoice.netPayableForeign < invoice.totalForeign && (
              <div className="flex justify-between mt-1 text-xs text-muted-foreground" data-testid="pay-bill-gross">
                <span>Bill total {money(invoice.totalForeign)}, less {money(invoice.totalForeign - invoice.netPayableForeign)} reverse-charge VAT the bill accounts for itself</span>
              </div>
            )}
          </div>

          <div>
            <Label htmlFor="bank-account" className="text-xs">Bank Account</Label>
            {loadingAccounts ? (
              <div className="text-xs text-muted-foreground py-2">Loading accounts...</div>
            ) : accounts.length === 0 ? (
              <div className="text-xs text-muted-foreground py-2">
                No bank accounts found. Sync your accounting chart of accounts first.
              </div>
            ) : (
              <select
                id="bank-account"
                value={bankAccountId}
                onChange={(e) => setBankAccountId(e.target.value)}
                className="w-full h-9 rounded-md border border-input bg-background px-2 text-sm"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code ? `${a.code} — ${a.name}` : a.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <Label htmlFor="payment-date" className="text-xs">Payment Date</Label>
            <Input
              id="payment-date"
              type="date"
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              className="h-9 text-sm"
            />
          </div>

          <div>
            <Label htmlFor="payment-ref" className="text-xs">Reference (optional)</Label>
            <Input
              id="payment-ref"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="Payment reference"
              className="h-9 text-sm"
            />
          </div>

          {!invoice.accountingInvoiceId && (
            <div className="rounded-md border border-yellow-300 bg-yellow-50 dark:bg-yellow-950/30 p-2 text-xs text-yellow-800 dark:text-yellow-200">
              This bill has not yet been synced to your accounting system. The payment will be
              recorded locally only — no external payment will be posted.
            </div>
          )}

          {error && (
            <div className="rounded-md border border-red-300 bg-red-50 dark:bg-red-950/30 p-2 text-xs text-red-700 dark:text-red-200">
              {error}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={isPending || loadingAccounts || !bankAccountId}>
            {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}
            Mark Paid
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}


// ---------------------------------------------------------------------------
// Edit Freight PO Costs dialog
// ---------------------------------------------------------------------------

type FreightCostEditLine = {
  key: string
  /** The stored cost line this row edits (absent for a line added in this dialog). The server matches by it. */
  id?: string
  description: string
  amountForeign: number
  vatable: boolean
  distributionMethod: string
}

function EditFreightCostsDialog({
  po,
  currencies,
  taxRates,
  onClose,
}: {
  po: PoDetail
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  onClose: () => void
}) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  // After a successful save the dialog closes once the refreshed order arrives (its fingerprint differs from the one the dialog
  // opened with) or after a short timeout, whichever is first, so a reopen never carries the stale lines and the dialog never sticks.
  const [saved, setSaved] = useState(false)
  const [openedFingerprint] = useState(() => po.freightCostLinesFingerprint)
  useEffect(() => {
    if (!saved) return
    if (po.freightCostLinesFingerprint !== openedFingerprint) { onClose(); return }
    const timer = setTimeout(onClose, 3000)
    return () => clearTimeout(timer)
  }, [saved, po.freightCostLinesFingerprint, openedFingerprint, onClose])

  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const fSym = symbolMap[po.currency] ?? po.currency
  const fSymPos = positionMap[po.currency] ?? 'PREFIX'
  const fMoney = (n: number) => formatMoney(n, fSym, fSymPos)

  // Initialize from existing linked freight data (we get cost lines from linkedFreightPos)
  // For a FREIGHT type PO we need to fetch its own cost lines — but we don't have them directly
  // We'll use the PO's direct freight info and allow editing
  // This dialog is positive-only (credits are entered as supplier credit notes). A stored line that is zero or a
  // credit is therefore NOT editable here: it is listed read-only and sent back to the server unchanged (saving
  // replaces the order's lines, so leaving it out would silently delete it).
  const lockedLines = po.freightCostLines.filter((cl) => cl.amountForeign <= 0)
  const [costLines, setCostLines] = useState<FreightCostEditLine[]>(() => {
    if (po.freightCostLines.length > 0) {
      return po.freightCostLines.filter((cl) => cl.amountForeign > 0).map((cl) => ({
        key: Math.random().toString(36).slice(2),
        id: cl.id,
        description: cl.description,
        amountForeign: cl.amountForeign,
        vatable: cl.vatable,
        distributionMethod: cl.distributionMethod,
      }))
    }
    if (po.directFreightForeign > 0) {
      return [{ key: Math.random().toString(36).slice(2), description: 'Freight / Shipping', amountForeign: po.directFreightForeign, vatable: false, distributionMethod: 'BY_VALUE' }]
    }
    return []
  })

  // The order's VAT rate. Starts at the rate the order recorded; an order that was charged no VAT starts at "No VAT".
  // An order that was charged VAT but never recorded the rate starts UNSET and sends nothing: the server refuses it
  // and says why, rather than this dialog guessing a rate or zeroing the VAT.
  const purchaseTaxRates = taxRates.filter((t) => t.usedFor === 'PURCHASE' || t.usedFor === 'BOTH')
  const rateUnrecorded = po.taxRatePercent == null && po.taxForeign > 0
  const [taxRateId, setTaxRateId] = useState(() => {
    if (po.taxRatePercent == null) return rateUnrecorded ? '__unset' : ''
    return purchaseTaxRates.find((t) => Math.abs(t.rate - (po.taxRatePercent ?? 0)) < 0.00005)?.id ?? '__recorded'
  })

  const subtotal = costLines.reduce((s, cl) => s + cl.amountForeign, 0) + lockedLines.reduce((s, cl) => s + cl.amountForeign, 0)

  function handleSave() {
    setError('')
    if (!costLines.some((cl) => cl.amountForeign > 0)) { setError('Add at least one cost with an amount'); return }
    startTransition(async () => {
      const result = await updateFreightPoCosts(
        po.id,
        [
          ...costLines.filter((cl) => cl.amountForeign > 0).map((cl) => ({
            ...(cl.id ? { id: cl.id } : {}),
            description: cl.description,
            amountForeign: cl.amountForeign,
            vatable: cl.vatable,
            distributionMethod: cl.distributionMethod,
          })),
          ...lockedLines.map((cl) => ({
            id: cl.id,
            description: cl.description,
            amountForeign: cl.amountForeign,
            vatable: cl.vatable,
            distributionMethod: cl.distributionMethod,
          })),
        ],
        // '__recorded' = keep the stored rate (no matching tax-rate row); '__unset' = nothing chosen.
        taxRateId === '__recorded' || taxRateId === '__unset'
          ? undefined
          : (purchaseTaxRates.find((t) => t.id === taxRateId)?.rate ?? 0),
        openedFingerprint,
      )
      if (result.success) {
        router.refresh()
        setSaved(true)
      } else {
        setError(result.error ?? 'Failed to update costs')
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-2xl sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit Landed Costs — {po.reference}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Update cost amounts to reflect actual charges. Linked primary PO line costs and COGS will be recalculated automatically.
          </p>

          <div className="space-y-2">
            {costLines.map((cl) => (
              <div key={cl.key} className="flex flex-wrap items-center gap-2">
                <Input
                  placeholder="Description"
                  value={cl.description}
                  onChange={(e) => setCostLines((p) => p.map((c) => c.key === cl.key ? { ...c, description: e.target.value } : c))}
                  className="flex-1 min-w-[140px] h-8 text-sm"
                />
                <div className="flex items-center gap-2">
                  <Input
                    type="number" min="0" step="0.01"
                    value={cl.amountForeign}
                    onChange={(e) => setCostLines((p) => p.map((c) => c.key === cl.key ? { ...c, amountForeign: Number(e.target.value) || 0 } : c))}
                    className="w-28 h-8 text-sm text-right font-mono"
                  />
                  <span className="text-xs text-muted-foreground w-8 shrink-0">{fSym}</span>
                  <label className="flex items-center gap-1 text-xs whitespace-nowrap cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={cl.vatable}
                      onChange={(e) => setCostLines((p) => p.map((c) => c.key === cl.key ? { ...c, vatable: e.target.checked } : c))}
                      className="rounded border-input"
                    />
                    VAT
                  </label>
                  <select
                    value={cl.distributionMethod}
                    onChange={(e) => setCostLines((p) => p.map((c) => c.key === cl.key ? { ...c, distributionMethod: e.target.value } : c))}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs w-32 shrink-0"
                  >
                    <option value="BY_VALUE">By Value</option>
                    <option value="BY_QUANTITY">By Quantity</option>
                    <option value="BY_WEIGHT">By Weight</option>
                    <option value="EQUAL_SPLIT">Equal Split</option>
                  </select>
                  <button type="button" onClick={() => setCostLines((p) => p.filter((c) => c.key !== cl.key))} className="text-muted-foreground hover:text-destructive shrink-0">
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <Button
            variant="outline" size="sm"
            onClick={() => setCostLines((p) => [...p, { key: Math.random().toString(36).slice(2), description: '', amountForeign: 0, vatable: false, distributionMethod: 'BY_VALUE' }])}
          >
            <Plus className="h-3 w-3 mr-1" />Add Cost Line
          </Button>

          <div className="space-y-1.5">
            <Label>VAT Rate</Label>
            <select
              value={taxRateId}
              onChange={(e) => setTaxRateId(e.target.value)}
              className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {taxRateId === '__unset' && <option value="__unset">Choose a VAT rate…</option>}
              {taxRateId === '__recorded' && <option value="__recorded">Recorded rate ({((po.taxRatePercent ?? 0) * 100).toFixed(2)}%)</option>}
              <option value="">No VAT</option>
              {purchaseTaxRates.map((t) => (
                <option key={t.id} value={t.id}>{t.name} ({(t.rate * 100).toFixed(0)}%)</option>
              ))}
            </select>
          </div>

          {lockedLines.length > 0 && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
              <p className="font-medium">Credit and zero lines cannot be edited here and are kept as they are:</p>
              {lockedLines.map((cl) => (
                <p key={cl.id} className="font-mono">{cl.description || '(no description)'}: {fMoney(cl.amountForeign)}</p>
              ))}
            </div>
          )}

          <div className="flex justify-end text-sm font-medium">
            <span>Total: {fMoney(subtotal)}</span>
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleSave} disabled={isPending || saved}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Update &amp; Recalculate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Ship dialog — enter carrier + tracking number
// ---------------------------------------------------------------------------

function ShipDialog({
  poId,
  carriers,
  initialProvider,
  initialTracking,
  editMode,
  onClose,
}: {
  poId: string
  carriers: string[]
  initialProvider?: string | null
  initialTracking?: string | null
  editMode?: boolean
  onClose: () => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [provider, setProvider] = useState(initialProvider ?? '')
  const [tracking, setTracking] = useState(initialTracking ?? '')
  const [error, setError] = useState('')

  function handleConfirm() {
    setError('')
    startTransition(async () => {
      const result = editMode
        ? await updatePoTracking(poId, { shippingProvider: provider || undefined, trackingNumber: tracking || undefined })
        : await advancePoStatus(poId, 'SHIPPED', { shippingProvider: provider || undefined, trackingNumber: tracking || undefined })
      if (result.success) {
        router.refresh()
        onClose()
      } else {
        setError(result.error ?? 'Failed')
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editMode ? 'Edit Tracking Info' : 'Mark as Shipped'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="shipProvider">Carrier / Shipping Provider</Label>
            <select
              id="shipProvider"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm"
            >
              <option value="">Select carrier…</option>
              {carriers.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="shipTracking">Tracking Number</Label>
            <Input
              id="shipTracking"
              value={tracking}
              onChange={(e) => setTracking(e.target.value)}
              placeholder="e.g. 1Z999AA10123456784"
              className="h-9 text-sm font-mono"
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleConfirm} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {editMode ? 'Save' : 'Mark Shipped'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Close / cancel confirmation. Says what will happen, with the numbers on the page.
// ---------------------------------------------------------------------------

function RetirePoDialog({
  po,
  intent,
  onClose,
  onDone,
}: {
  po: PoDetail
  intent: 'close' | 'cancel'
  onClose: () => void
  onDone: (result: { notice?: string; warnings?: string[] }) => void
}) {
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const received = po.lines.reduce((sum, l) => sum + l.qtyArrived, 0)
  const ordered = po.lines.reduce((sum, l) => sum + l.qty, 0)
  const due = po.lines.reduce((sum, l) => sum + l.qtyToReceive, 0)
  const hasReceived = received > 0
  const fullyReceived = hasReceived && due <= 0.0001
  // Billed units that have not arrived and are not already settled by a closing: only closing them per line settles them.
  const billedAhead = po.status === 'PARTIALLY_RECEIVED' && po.lines.some((l) => l.qtyBilled - l.qtyClosedBilled - l.qtyArrived > 0.0001)

  // A fully received order has nothing to cancel: either button closes it, and the dialog says so.
  const closes = intent === 'close' || fullyReceived
  const title = hasReceived && !fullyReceived
    ? (intent === 'close' ? 'Close short' : 'Cancel the unreceived balance')
    : (closes ? 'Close this purchase order' : 'Cancel this purchase order')

  const needsReconcile = error.includes('not yet booked into this order')

  function reconcile() {
    startTransition(async () => {
      const result = await reconcileRetiredAsnCredit(po.id)
      if (result.success) setError(`${result.message ?? 'Reconciled.'} You can now ${intent === 'close' ? 'close' : 'cancel'} the order.`)
      else setError(result.error ?? 'Failed')
    })
  }

  function confirm() {
    setError('')
    startTransition(async () => {
      const result = intent === 'close' ? await advancePoStatus(po.id, 'CLOSED') : await cancelPurchaseOrder(po.id)
      if (result.success) onDone({ notice: result.notice, warnings: result.warnings })
      else setError(result.error ?? 'Failed')
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-lg sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title} — {po.reference}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {hasReceived && !fullyReceived ? (
            <>
              <p>
                Received <span className="font-medium">{received}</span> of <span className="font-medium">{ordered}</span> units.
                The <span className="font-medium">{due}</span> still due will be dropped and no longer counted as incoming.
              </p>
              <p>
                The <span className="font-medium">{received}</span> already received <span className="font-medium">stay in stock at their cost</span>.
                Nothing is taken out of stock and no accounting entry is made. {intent === 'cancel' ? 'Cancel and Close do the same thing on a part-received order, and the order ends as Closed.' : ''}
              </p>
              <p className="text-muted-foreground">
                To take received goods back out of stock, use <span className="font-medium">Return Items</span> first (a return keeps the order open), then close it.
                Received goods that are not billed yet can still be billed afterwards.
              </p>
              {billedAhead && (
                <p className="text-amber-700 dark:text-amber-400" data-testid="close-billed-ahead">
                  Some units were billed and have not arrived. To settle them, close the missing units per line before closing the order.
                </p>
              )}
            </>
          ) : fullyReceived ? (
            <p>Close this purchase order? Everything ordered has been received. Nothing else is expected, and a closed order cannot be reopened or have goods returned against it.</p>
          ) : intent === 'cancel' ? (
            <p>Cancel this purchase order? Nothing has been received, so stock and accounts are unchanged. An order with a supplier bill cannot be cancelled; credit the bill first.</p>
          ) : (
            <p>Close this purchase order? Nothing has been received, so stock and accounts are unchanged. The order stops counting as incoming and cannot be reopened.</p>
          )}
          <p className="text-xs text-muted-foreground">
            If the warehouse has an open ASN for this order, book it in or retire it first; the order cannot be {closes ? 'closed' : 'cancelled'} while it is open.
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Keep order open</Button>
          {needsReconcile && (
            <Button variant="outline" onClick={reconcile} disabled={isPending}>Reconcile warehouse receipt</Button>
          )}
          <Button variant={closes ? 'default' : 'destructive'} onClick={confirm} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {hasReceived && !fullyReceived ? 'Drop the balance' : (closes ? 'Close order' : 'Cancel order')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Main detail component
// ---------------------------------------------------------------------------

export function PoDetailClient({ supplierSkus = {}, po: initialPo, suppliers, lineProducts, warehouses, currencies, taxRates, purchaseUnits, carriers, companyHomeCountry, showMargin, accountingAvailable, accountingBillUrlTemplate, wmsAsnState, rejectedAccountingSyncs, overBilling, prepaidReconciliation, poEmailEnabled, canEditLineNotes = false, canListSupplierReturns = false, canApprove = false, canCreate = false, canInvoice = false, isAdmin = false, currentUserId, billDeleteStates, billUnitPrefillForeign, savedColumns = null, shortClosing }: Props) {
  // The ASN table's action column: the viewer's own actions, or a retire offer on a row of another connector (no ASN support needed).
  const showAsnActions = wmsAsnState.canManage || wmsAsnState.existingAsns.some((asn) => asn.canRetireReservation)
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const po = initialPo

  // Currency symbol + position lookup
  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const sym = symbolMap[po.currency] ?? po.currency
  const symPos = positionMap[po.currency] ?? 'PREFIX'
  const money = (n: number) => formatMoney(n, sym, symPos)
  const baseMoney = (n: number) => formatMoney(n, baseCurrency.symbol, baseCurrency.symbolPosition)
  // The server withheld every money figure (Warehouse, Read-only): no price column, totals block, landed-cost or freight amounts are drawn.
  const showCosts = !po.costsHidden

  // Optional Order Lines columns (Barcode, Supplier SKU), remembered in this browser (same approach as the PO list's column picker).
  const [storedLineCols, saveLineCols] = useSavedColumns(SAVED_COLUMNS_KEYS.purchaseOrderLines, savedColumns)
  const lineCols = parsePoLineCols(storedLineCols)
  function toggleLineCol(key: PoLineOptionalCol) {
    saveLineCols(lineCols.includes(key) ? lineCols.filter((k) => k !== key) : [...lineCols, key])
  }
  const showBarcodeCol = lineCols.includes('barcode')
  const showSupplierSkuCol = lineCols.includes('supplierSku')

  const [editing, setEditing] = useState(false)
  const [showReceive, setShowReceive] = useState(false)
  const [showReturn, setShowReturn] = useState(false)
  const [showBill, setShowBill] = useState(false)
  const [showShip, setShowShip] = useState(false)
  const [showWmsAsn, setShowWmsAsn] = useState(false)
  const [showEditTracking, setShowEditTracking] = useState(false)
  const [showEditFreight, setShowEditFreight] = useState(false)
  const [showReceipts, setShowReceipts] = useState(false)
  const [showReturns, setShowReturns] = useState(false)
  const [showInvoices, setShowInvoices] = useState(false)
  const [payBillFor, setPayBillFor] = useState<InvoiceRow | null>(null)
  const [editBillFor, setEditBillFor] = useState<InvoiceRow | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // A return's draft supplier credit was missing or short: after Return Items at the top, after a conversion by its return.
  const [returnNotice, setReturnNotice] = useState('')
  const [conversionNotice, setConversionNotice] = useState<{ returnId: string; text: string } | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  // Missing units: the line being closed, and the closing being undone.
  const [closingTarget, setClosingTarget] = useState<ShortClosingTarget | null>(null)
  const [undoTarget, setUndoTarget] = useState<{ row: PoShortClosingRow; sku: string } | null>(null)
  const [linkTarget, setLinkTarget] = useState<PoShortClosingRow | null>(null)
  // Block-mode minimum margin (o3d-hqvrp.380): set when the server refused to confirm the order, so an override note can be entered.
  const [sendMarginBlocked, setSendMarginBlocked] = useState(false)
  const [sendOverrideNote, setSendOverrideNote] = useState('')
  const [retireIntent, setRetireIntent] = useState<'close' | 'cancel' | null>(null)

  // Edit / Close / Cancel at every stage (lib/domain/workflows/purchase-order-state.ts is the server's table). Edit: Draft through
  // Part-received (a freight order keeps its own Edit Costs and is only editable here as a draft). Close and Cancel: while unreceived and
  // when part-received. On a part-received order both drop the balance and keep the received stock.
  const canEdit = po.type === 'FREIGHT'
    ? po.status === 'DRAFT'
    : ['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED', 'PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED'].includes(po.status)
  const canRfq = po.status === 'DRAFT' || po.status === 'RFQ_SENT'
  const canAdvanceToQuoteReceived = po.status === 'RFQ_SENT'
  const canAdvanceToOrdered = po.status === 'DRAFT' || po.status === 'QUOTE_RECEIVED'
  const canEmailPo = poEmailEnabled && (po.status === 'PO_SENT' || po.status === 'SHIPPED' || po.status === 'PARTIALLY_RECEIVED')
  const canShip = po.status === 'PO_SENT'
  const canReceive = ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED'].includes(po.status)
  // The statuses the return engine takes (lib/domain/purchasing/purchase-return.ts): not SHIPPED, which it refuses.
  const canReturn = ['PO_SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED', 'PARTIALLY_RETURNED'].includes(po.status)
  const canClose = ['RFQ_SENT', 'QUOTE_RECEIVED', 'PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'PARTIALLY_RETURNED', 'RECEIVED', 'INVOICED'].includes(po.status)
  const hasBillableProduct = po.lines.some((l) => purchaseBillOrderedQty(l) - l.qtyBilled > 0)
  const hasBillableCost = po.freightCostLines.some((c) => c.amountForeign - c.amountBilled > 0)
  const hasBillableItems = hasBillableProduct || hasBillableCost
  const canBill = ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'PARTIALLY_RETURNED', 'CLOSED'].includes(po.status) && hasBillableItems
  const canCancel = ['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED', 'PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'PARTIALLY_RETURNED'].includes(po.status)
    // A freight order that shows Received only because its goods are in, with nothing billed or credited, can still be cancelled.
    || (po.type === 'FREIGHT' && po.status === 'RECEIVED' && po.invoices.length === 0 && !po.supplierCreditNotes.some((cn) => cn.status === 'POSTED'))
  const arrivedQtyTotal = po.lines.reduce((sum, l) => sum + l.qtyArrived, 0)
  const orderedQtyTotal = po.lines.reduce((sum, l) => sum + l.qty, 0)
  const closedShort = po.status === 'CLOSED' && arrivedQtyTotal > 0 && po.lines.some((l) => l.qtyNotArrived > 0.0001)
  const hasRemaining = po.lines.some((l) => l.qtyToReceive > 0)
  const hasReturnable = po.lines.some((l) => l.qtyReceived - l.qtyReturned > 0)

  function handleAdvanceToOrdered() {
    setError('')
    setNotice('')
    startTransition(async () => {
      // Confirms the order first, then queues the PO PDF email; a missing supplier address or a failed enqueue leaves the order confirmed.
      const result = await confirmAndSendPurchaseOrder(po.id, sendOverrideNote.trim() ? { marginOverrideNote: sendOverrideNote.trim() } : undefined)
      if (result.success) {
        setSendMarginBlocked(false)
        setSendOverrideNote('')
        setNotice(result.send?.message ?? 'The order is confirmed.')
        router.refresh()
      } else {
        setSendMarginBlocked(!!result.error?.startsWith(MARGIN_BLOCK_ERROR_PREFIX))
        setError(marginBlockMessageForDisplay(result.error ?? 'Failed'))
      }
    })
  }

  function handleApprove() {
    setError('')
    setNotice('')
    startTransition(async () => {
      const result = await approvePurchaseOrder(po.id)
      if (result.success) {
        setNotice('The purchase order is approved. It can now be sent to the supplier.')
        router.refresh()
      } else setError(result.error ?? 'Failed')
    })
  }

  function handleEmailPo() {
    setError('')
    setNotice('')
    startTransition(async () => {
      const result = await sendPurchaseOrderEmail(po.id)
      if (result.success) {
        setNotice(result.send?.message ?? 'The PO email is queued.')
        router.refresh()
      } else setError(result.error ?? 'Failed')
    })
  }

  function handleAdvanceToQuoteReceived() {
    setError('')
    startTransition(async () => {
      const result = await advancePoStatus(po.id, 'QUOTE_RECEIVED')
      if (result.success) router.refresh()
      else setError(result.error ?? 'Failed')
    })
  }

  function handleSendRfq() {
    setError('')
    startTransition(async () => {
      const result = await advancePoStatus(po.id, 'RFQ_SENT')
      if (result.success) router.refresh()
      else setError(result.error ?? 'Failed')
    })
  }

  function handleEmailRfq() {
    setError('')
    setNotice('')
    startTransition(async () => {
      const result = await sendRfqEmail(po.id)
      if (result.send?.status === 'disabled' && supplier?.email) {
        // Emailing from IMS is switched off: open the operator's mail client. A mailto: cannot attach, so the text says to attach the PDF.
        setNotice('Emailing from IMS is switched off, so your mail client was opened. Attach the RFQ PDF downloaded from this page before sending.')
        window.location.href = buildRfqMailtoLink({ email: supplier.email, reference: po.reference, supplierName: supplier.contactName || supplier.name || 'Supplier' })
      } else if (result.success) {
        setNotice(result.send?.message ?? 'The RFQ email is queued.')
        router.refresh()
      } else setError(result.error ?? 'Failed')
    })
  }

  const supplier = suppliers.find((s) => s.id === po.supplierId)

  // The page uses the full width, so the actions, order summary and tables can use a wide screen; blocks of running text are capped one by one (max-w-6xl).
  return (
    <div className="space-y-4">
      {/* Status + Actions bar */}
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge domain="purchaseOrder" status={po.status} />
        {po.approvalState === 'AWAITING' && (
          <span
            className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100 border-amber-200"
            title="This order is at or above the approval threshold and cannot be sent to the supplier until an approver approves it."
          >
            Awaiting approval
          </span>
        )}
        {po.approvalState === 'APPROVED' && po.approvedAt && (
          <span className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 border-green-200">
            Approved{po.approvedByName ? ` by ${po.approvedByName}` : ''} on {new Date(po.approvedAt).toLocaleDateString()}
          </span>
        )}
        {closedShort && (
          <span
            className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100 border-amber-200"
            title="The unreceived balance was dropped. The goods received stay in stock at their cost."
          >
            Closed short: received {arrivedQtyTotal} of {orderedQtyTotal}
          </span>
        )}
        {po.isInvoiced && po.status !== 'INVOICED' && (
          <span className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200 border-purple-200">
            Invoiced
          </span>
        )}
        {po.isPartiallyReturned && po.status !== 'PARTIALLY_RETURNED' && (
          <span className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200 border-orange-200">
            Part. Returned
          </span>
        )}
        {po.isFullyReturned && po.status !== 'RETURNED' && (
          <span className="inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300 border-gray-200">
            Returned
          </span>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
          {po.approvalState === 'AWAITING' && canApprove && !editing && (
            po.createdById && po.createdById === currentUserId ? (
              <span className="text-xs text-muted-foreground">You created this order, so another approver must approve it.</span>
            ) : (
              <Button size="sm" onClick={handleApprove} disabled={isPending}>
                {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}Approve
              </Button>
            )
          )}
          {canCreate && canEdit && !editing && (
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <Pencil className="h-4 w-4 mr-1" />Edit
            </Button>
          )}
          {canRfq && !editing && (
            <>
              <Button variant="outline" size="sm" onClick={() => window.open(`/api/rfq/${po.id}`, '_blank')}>
                <FileText className="h-4 w-4 mr-1" />RFQ PDF
              </Button>
              {supplier?.email && (
                <Button variant="outline" size="sm" onClick={handleEmailRfq} disabled={isPending} title="Emails the RFQ PDF to the supplier from IMS">
                  <Mail className="h-4 w-4 mr-1" />Email RFQ
                </Button>
              )}
              {po.status === 'DRAFT' && (
                <Button variant="secondary" size="sm" onClick={handleSendRfq} disabled={isPending}>
                  {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <FileText className="h-4 w-4 mr-1" />}
                  Mark RFQ Sent
                </Button>
              )}
            </>
          )}
          {!editing && (
            <Button variant="outline" size="sm" onClick={() => window.open(`/api/purchase-order/${po.id}`, '_blank')}>
              <FileText className="h-4 w-4 mr-1" />PO PDF
            </Button>
          )}
          {canEmailPo && !editing && (
            <Button variant="outline" size="sm" onClick={handleEmailPo} disabled={isPending}>
              {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Mail className="h-4 w-4 mr-1" />}Email PO
            </Button>
          )}
          {canAdvanceToQuoteReceived && !editing && (
            <Button variant="secondary" size="sm" onClick={handleAdvanceToQuoteReceived} disabled={isPending}>
              {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}
              Quote Received
            </Button>
          )}
          {canAdvanceToOrdered && !editing && (
            <Button size="sm" onClick={handleAdvanceToOrdered} disabled={isPending} title={poEmailEnabled ? undefined : 'Emailing POs to suppliers is switched off (Settings > Documents): this confirms the PO only.'}>
              {isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Truck className="h-4 w-4 mr-1" />}
              Confirm &amp; Send PO
            </Button>
          )}
          {canShip && !editing && (
            <Button variant="secondary" size="sm" onClick={() => setShowShip(true)} disabled={isPending}>
              <Ship className="h-4 w-4 mr-1" />Mark Shipped
            </Button>
          )}
          {canReceive && hasRemaining && (
            <Button size="sm" onClick={() => setShowReceive(true)} disabled={isPending}>
              <PackageCheck className="h-4 w-4 mr-1" />Receive Goods
            </Button>
          )}
          {wmsAsnState.pluginEnabled && wmsAsnState.canManage && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowWmsAsn(true)}
              disabled={isPending || !wmsAsnState.canCreate}
              title={wmsAsnState.canCreate ? undefined : (wmsAsnState.blockedReason ?? undefined)}
            >
              <Upload className="h-4 w-4 mr-1" />Create {wmsAsnState.connectorLabel} ASN
            </Button>
          )}
          {canReturn && hasReturnable && (
            <Button variant="outline" size="sm" onClick={() => setShowReturn(true)} disabled={isPending}>
              <Undo2 className="h-4 w-4 mr-1" />Return Items
            </Button>
          )}
          {canInvoice && accountingAvailable && canBill && (
            <Button variant="outline" size="sm" onClick={() => setShowBill(true)} disabled={isPending}>
              <Receipt className="h-4 w-4 mr-1" />Create Bill
            </Button>
          )}
          {canCreate && po.type === 'FREIGHT' && po.status !== 'CANCELLED' && (
            <Button variant="outline" size="sm" onClick={() => setShowEditFreight(true)} disabled={isPending}>
              <Pencil className="h-4 w-4 mr-1" />Edit Costs
            </Button>
          )}
          {canClose && !editing && (
            <Button variant="secondary" size="sm" onClick={() => setRetireIntent('close')} disabled={isPending}>
              <CheckCircle2 className="h-4 w-4 mr-1" />{arrivedQtyTotal > 0 && hasRemaining ? 'Close short' : 'Close PO'}
            </Button>
          )}
          {canCancel && !editing && (
            <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setRetireIntent('cancel')} disabled={isPending}>
              <Ban className="h-4 w-4 mr-1" />{arrivedQtyTotal > 0 && hasRemaining ? 'Cancel balance' : 'Cancel PO'}
            </Button>
          )}
        </div>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {sendMarginBlocked && showMargin && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs space-y-2 max-w-xl" data-testid="po-send-margin-override">
          <Label htmlFor="sendOverrideNote" className="text-xs">Override note</Label>
          <Textarea id="sendOverrideNote" value={sendOverrideNote} onChange={(e) => setSendOverrideNote(e.target.value)} rows={2} maxLength={500} placeholder="Why is this order acceptable below the minimum margin?" className="text-sm resize-none" />
          <p className="text-muted-foreground">Recorded on the order with your name and the time. Internal only.</p>
          <Button size="sm" disabled={isPending || sendOverrideNote.trim().length < 5} onClick={handleAdvanceToOrdered}>
            Confirm and send with override
          </Button>
        </div>
      )}
      {notice && <p className="text-sm text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {returnNotice && <p role="alert" className="max-w-6xl rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">{returnNotice}</p>}
      {/* This banner covers RETURNED billed goods (→ auto-created credit note);
          the prepaid-reconciliation banner below covers genuine NON-delivery.
          They are distinct concerns and no longer overlap, so both can show
          (incl. for prepaid suppliers). */}
      {overBilling.hasOverBilling && (
        <div className="max-w-6xl rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="flex gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <div className="space-y-2">
              <p className="font-medium">
                Supplier bill exceeds goods kept after return. {overBilling.totalOverBilledQty} unit(s) are billed but were returned —{' '}
                {formatMoney(Number(overBilling.totalOverBilledValueBase), baseCurrency.symbol, baseCurrency.symbolPosition)} over-billed, excluding VAT.
                {po.supplierCreditNotes.some((cn) => cn.status === 'DRAFT')
                  ? ' A DRAFT supplier credit note is waiting: check that it covers these units before you post it (Supplier credit notes, below) to credit the bill.'
                  : ' No draft supplier credit note is waiting. Check Supplier credit notes, below: a credit for these units that is not shown there has to be raised by hand.'}
              </p>
              <ul className="space-y-1 text-xs">
                {overBilling.lines.map((line) => (
                  <li key={line.poLineId}>
                    <span className="font-mono">{line.sku ?? line.productId}</span>: billed {line.billedQty}, kept {line.netReceivedQty} →{' '}
                    {line.overBilledQty} returned and still billed ({formatMoney(Number(line.overBilledValueBase), baseCurrency.symbol, baseCurrency.symbolPosition)})
                  </li>
                ))}
              </ul>
              <p className="text-xs">
                Affected bills (gross total incl. tax): {overBilling.bills.map((b) => `${b.invoiceNumber ?? b.invoiceId} (${formatMoney(Number(b.totalBase), baseCurrency.symbol, baseCurrency.symbolPosition)})`).join(', ')}
              </p>
            </div>
          </div>
        </div>
      )}
      {/* audit-C1b: prepaid supplier billed beyond what arrived. */}
      {prepaidReconciliation.hasShortfall && (
        <div className="max-w-6xl rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="flex gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <div className="space-y-2">
              <p className="font-medium">
                {prepaidReconciliation.isPrepaidSupplier ? 'Prepaid reconciliation' : 'Billed but not received'}: {prepaidReconciliation.totalShortfallQty} unit(s) {prepaidReconciliation.isPrepaidSupplier ? 'prepaid/billed' : 'billed'} but never delivered —{' '}
                {formatMoney(Number(prepaidReconciliation.totalShortfallValueBase), baseCurrency.symbol, baseCurrency.symbolPosition)} (ex-VAT) paid for but not arrived.
                Chase the outstanding delivery, or claim a supplier credit for the shortfall. Returned goods are handled separately by an auto-created credit note.{prepaidReconciliation.isPrepaidSupplier ? ' The three-way-match block is intentionally off for prepaid suppliers.' : ''}
              </p>
              <ul className="space-y-1 text-xs">
                {prepaidReconciliation.lines.map((line) => (
                  <li key={line.poLineId}>
                    <span className="font-mono">{line.sku ?? line.productId}</span>: billed {line.billedQty}, received {line.receivedQty} →{' '}
                    {line.shortfallQty} not arrived ({formatMoney(Number(line.shortfallValueBase), baseCurrency.symbol, baseCurrency.symbolPosition)})
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}
      {/* audit-C1b: prepaid PO where goods received exceed what was billed — a
          balancing (final) bill may still be due. */}
      {prepaidReconciliation.isPrepaidSupplier && prepaidReconciliation.hasUnderBilled && !prepaidReconciliation.hasShortfall && (
        <div className="max-w-6xl rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-950 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-100">
          <p>
            Prepaid reconciliation: goods received on this PO exceed what has been billed so far — a balancing (final) supplier bill may still be due.
          </p>
        </div>
      )}
      {warnings.length > 0 && (
        <div className="max-w-6xl rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="flex gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <div className="space-y-1">
              {warnings.map((w) => <p key={w}>{w}</p>)}
              <Button type="button" variant="outline" size="sm" onClick={() => setWarnings([])}>Dismiss</Button>
            </div>
          </div>
        </div>
      )}
      {rejectedAccountingSyncs.length > 0 && (
        <div className="max-w-6xl rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="flex gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <div className="space-y-2">
              <p className="font-medium">Accounting rejected the latest bill update. Review the message, correct the bill in IMS or accounting, then retry the failed sync from the sync dashboard.</p>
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
          </div>
        </div>
      )}

      {/* Header info */}
      <div className="rounded-md border p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-3 text-sm">
          <div>
            <span className="text-muted-foreground">Supplier</span>
            <p className="font-medium">
              {po.supplierId ? (
                <Link
                  href={`/purchase-orders/suppliers/${po.supplierId}`}
                  className="hover:underline decoration-muted-foreground underline-offset-2"
                >
                  {po.supplierName}
                </Link>
              ) : (
                po.supplierName
              )}
            </p>
            {supplier?.email && <p className="text-xs text-muted-foreground">{supplier.email}</p>}
          </div>
          <div>
            <span className="text-muted-foreground">Destination Warehouse</span>
            <p className="font-medium">{po.destinationWarehouseName ?? '—'}</p>
          </div>
          <div>
            <span className="text-muted-foreground">Currency</span>
            <p className="font-medium">
              {po.currency} ({sym})
              {po.currency !== baseCurrency.code && <span className="text-muted-foreground ml-1 text-xs">1 {baseCurrency.code} = {po.fxRateToBase} {sym}</span>}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">Expected Delivery</span>
            <p className="font-medium">
              {po.expectedDelivery
                ? formatCalendarDate(po.expectedDelivery, { day: 'numeric', month: 'long', year: 'numeric' })
                : '—'}
            </p>
          </div>
          {po.supplierRef && (
            <div>
              <span className="text-muted-foreground">Supplier Reference</span>
              <p className="font-medium">{po.supplierRef}</p>
            </div>
          )}
          {(po.shippingProvider || po.trackingNumber) && (
            <div className="sm:col-span-2 lg:col-span-4">
              <span className="text-muted-foreground flex items-center gap-1">
                Tracking
                {['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(po.status) && (
                  <button onClick={() => setShowEditTracking(true)} className="text-muted-foreground hover:text-foreground">
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </span>
              <p className="font-medium flex items-center gap-2">
                {po.shippingProvider && <span>{po.shippingProvider}</span>}
                {po.trackingNumber && (() => {
                  const url = getTrackingUrl(po.shippingProvider, po.trackingNumber)
                  return url ? (
                    <a href={url} target="_blank" rel="noopener noreferrer" className="font-mono text-xs inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400">
                      {po.trackingNumber}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : (
                    <span className="font-mono text-xs">{po.trackingNumber}</span>
                  )
                })()}
              </p>
            </div>
          )}
          {po.notes && (
            <div className="sm:col-span-2 lg:col-span-4">
              <span className="text-muted-foreground">Notes</span>
              <p className="mt-0.5 whitespace-pre-wrap">{po.notes}</p>
            </div>
          )}
          {po.supplierQuote && (
            <div className="sm:col-span-2 lg:col-span-4" data-testid="po-supplier-quote">
              <span className="text-muted-foreground">Supplier&apos;s quote</span>
              {po.supplierQuote.requestedDelivery && (
                <p className="mt-0.5">Requested delivery {formatCalendarDate(po.supplierQuote.requestedDelivery, { day: 'numeric', month: 'long', year: 'numeric' })}</p>
              )}
              {po.supplierQuote.shippingMethod && <p className="mt-0.5">Shipping method: {po.supplierQuote.shippingMethod}</p>}
              {po.supplierQuote.notes && <p className="mt-0.5 whitespace-pre-wrap break-words">{po.supplierQuote.notes}</p>}
              {!po.supplierQuote.requestedDelivery && !po.supplierQuote.shippingMethod && !po.supplierQuote.notes && <p className="mt-0.5">Quote received.</p>}
            </div>
          )}
          {po.internalNotes && (
            <div className="sm:col-span-2 lg:col-span-4">
              <span className="text-muted-foreground">Internal Notes</span>
              <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{po.internalNotes}</p>
            </div>
          )}
        </div>

      {closingTarget && (
        <ShortClosingDialog
          target={closingTarget}
          writeOffProblem={shortClosing.writeOffProblem}
          writeOffReasonMissing={shortClosing.writeOffReasonMissing}
          money={money}
          baseMoney={baseMoney}
          onCancel={(stale) => { setClosingTarget(null); if (stale) router.refresh() }}
          onDone={(result) => {
            setClosingTarget(null)
            setError('')
            setNotice(result.notice)
            // Kept beside any earlier ones until dismissed.
            setWarnings((before) => [...new Set([...before, ...result.warnings])])
            router.refresh()
          }}
        />
      )}
      {linkTarget && (
        <ShortCreditLinkDialog
          poId={po.id}
          row={linkTarget}
          waiting={shortClosing.waiting}
          notes={shortClosing.notes}
          money={money}
          onCancel={(stale) => { setLinkTarget(null); if (stale) router.refresh() }}
          onDone={(message, linkWarnings) => {
            setLinkTarget(null)
            setError('')
            setNotice(message)
            setWarnings((before) => [...new Set([...before, ...linkWarnings])])
            router.refresh()
          }}
        />
      )}
      {undoTarget && (
        <ShortClosingUndoDialog
          row={undoTarget.row}
          sku={undoTarget.sku}
          onCancel={() => setUndoTarget(null)}
          onDone={(message, undoWarnings) => {
            setUndoTarget(null)
            setError('')
            setNotice(message)
            setWarnings((before) => [...new Set([...before, ...undoWarnings])])
            router.refresh()
          }}
        />
      )}

      {retireIntent && (
        <RetirePoDialog
          po={po}
          intent={retireIntent}
          onClose={() => setRetireIntent(null)}
          onDone={(result) => {
            setRetireIntent(null)
            setError('')
            setNotice(result.notice ?? '')
            setWarnings(result.warnings ?? [])
            router.refresh()
          }}
        />
      )}

      {/* Edit dialog — reuses the New PO dialog in edit mode */}
      {editing && (
        <PoFormDialog
          suppliers={suppliers}
          lineProducts={lineProducts}
          warehouses={warehouses}
          currencies={currencies}
          taxRates={taxRates}
          purchaseUnits={purchaseUnits}
          companyHomeCountry={companyHomeCountry}
          showMargin={showMargin}
          existingPo={po}
          onClose={() => { setEditing(false); router.refresh() }}
        />
      )}

      {(wmsAsnState.pluginEnabled || wmsAsnState.existingAsns.length > 0) && (
        <div className="rounded-md border p-4 space-y-3">
          <div>
            <div>
              <h2 className="text-sm font-medium">{wmsAsnState.connectorLabel} ASN</h2>
              <p className="text-sm text-muted-foreground">
                Destination warehouse: {wmsAsnState.destinationWarehouseCode ?? '—'}
                {wmsAsnState.bindingExternalWarehouseId ? ` · ${wmsAsnState.connectorLabel} warehouse ${wmsAsnState.bindingExternalWarehouseId}` : ''}
              </p>
            </div>
          </div>

          {!wmsAsnState.canCreate && wmsAsnState.blockedReason && (
            <p className="text-sm text-muted-foreground">{wmsAsnState.blockedReason}</p>
          )}

          <ForeignAsnMarksPanel
            sourceType="PURCHASE_ORDER"
            sourceId={po.id}
            marks={wmsAsnState.foreignAsnMarks ?? []}
            canManage={wmsAsnState.canManage}
            connectorLabel={wmsAsnState.connectorLabel}
          />

          {wmsAsnState.existingAsns.length > 0 ? (
            <Table className="min-w-[640px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">External ASN</TableHead>
                  <TableHead className="text-xs">Status</TableHead>
                  <TableHead className="text-xs text-right">Lines</TableHead>
                  <TableHead className="text-xs text-right">Expected</TableHead>
                  <TableHead className="text-xs text-right">Received</TableHead>
                  <TableHead className="text-xs">Created</TableHead>
                  {showAsnActions && <TableHead className="text-xs text-right">Booked in</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {wmsAsnState.existingAsns.map((asn) => (
                  <TableRow key={asn.id}>
                    <TableCell className="font-mono text-xs font-medium">
                      {asn.externalAsnId}
                      {asn.connectorLabel && <div className="font-sans font-normal text-muted-foreground">{asn.connectorLabel}</div>}
                    </TableCell>
                    <TableCell className="text-xs">
                      <div className="font-medium">{asn.status}</div>
                      <div className="text-muted-foreground">
                        {asn.closedAt ? `Closed ${formatDateTime(asn.closedAt, { dateStyle: 'medium' })}` : 'Open'}
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{asn.lineCount}</TableCell>
                    <TableCell className="text-right tabular-nums">{asn.totalExpectedQty}</TableCell>
                    <TableCell className="text-right tabular-nums">{asn.totalReceivedQty}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDateTime(asn.createdAt, { day: 'numeric', month: 'short', year: 'numeric' })}
                    </TableCell>
                    {showAsnActions && (
                      <TableCell className="text-right">
                        {asn.canRetireReservation ? (
                          <AsnReservationRetire asnMapId={asn.id} connectorLabel={asn.connectorLabel ?? wmsAsnState.connectorLabel} isAdmin={isAdmin} />
                        ) : asn.connectorLabel || !wmsAsnState.canManage ? null : (
                        <AsnBookedInRecheck
                          externalAsnId={asn.externalAsnId}
                          lastCallbackAt={asn.lastCallbackAt}
                          closed={Boolean(asn.closedAt)}
                          connectorLabel={wmsAsnState.connectorLabel}
                          canCloseShort={asn.status === 'PARTIALLY_BOOKED_IN'}
                          isAdmin={isAdmin}
                        />
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p className="text-sm text-muted-foreground">No {wmsAsnState.connectorLabel} ASN has been created for this purchase order yet.</p>
          )}
        </div>
      )}

      {/* Lines table */}
      <div className="rounded-md border">
          <div className="border-b px-4 py-2 bg-muted/50 flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium">Order Lines</h2>
            <details className="relative text-xs">
              <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">Columns</summary>
              <div className="absolute right-0 z-20 mt-1 w-44 space-y-1 rounded-md border bg-background p-2 shadow-md">
                {PO_LINE_OPTIONAL_COLS.map((c) => (
                  <label key={c.key} className="flex items-center gap-2">
                    <input type="checkbox" checked={lineCols.includes(c.key)} onChange={() => toggleLineCol(c.key)} className="rounded" />
                    {c.label}
                  </label>
                ))}
              </div>
            </details>
          </div>
          <Table className="min-w-[800px]">
            <TableHeader className="bg-muted/30">
              <TableRow>
                <TableHead className="w-12 px-2" />
                <TableHead className="w-full px-4 text-xs">Product</TableHead>
                {showBarcodeCol && <TableHead className="px-4 text-xs">Barcode</TableHead>}
                {showSupplierSkuCol && <TableHead className="px-4 text-xs">Supplier SKU</TableHead>}
                <TableHead className="px-4 text-xs text-right w-44">Qty</TableHead>
                {showCosts && <TableHead className="px-4 text-xs text-right w-32">
                  Unit Cost ({sym})
                </TableHead>}
                {showCosts && po.lines.some((l) => l.discountAmount > 0) && (
                  <TableHead className="px-4 text-xs text-right w-24">Discount</TableHead>
                )}
                {showCosts && po.currency !== baseCurrency.code && (
                  <TableHead className="px-4 text-xs text-right w-28">Unit Cost (£)</TableHead>
                )}
                {showCosts && (po.totalLandedCostBase !== 0 || po.landedCostFloors.length > 0) && (
                  <TableHead className="px-4 text-xs text-right w-28">Gross Cost (£)</TableHead>
                )}
                <TableHead className="px-4 text-xs text-right w-28" title="The line's own date, else the order's Expected Delivery">Expected</TableHead>
                {showCosts && <TableHead className="px-4 text-xs text-right w-28">Total ({sym})</TableHead>}
                <TableHead className="px-4 text-xs text-right w-20">Received</TableHead>
                <TableHead className="px-4 text-xs text-right w-20">Returned</TableHead>
                <TableHead className="px-4 text-xs text-right w-20">Net Received</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {po.lines.map((line) => (
                <TableRow key={line.id} className={line.qtyRemaining === 0 && line.qtyReturned === 0 ? 'opacity-60' : ''}>
                  <TableCell className="w-12 px-2 py-1">
                    <ProductThumb productId={line.productId} imageUrl={line.imageUrl} name={line.productName} />
                  </TableCell>
                  <TableCell className="px-4">
                    {/* The name wraps (ProductLink truncates on one line by default), so a long name does not force the table to scroll sideways. */}
                    <div className="min-w-56">
                      <ProductLink productId={line.productId} sku={line.sku} name={line.productName} />
                      {line.qtyAwaitingReplacement > 0 && (
                        <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">{line.qtyAwaitingReplacement} awaiting replacement</p>
                      )}
                      <ClosedUnitsNotes
                        rows={shortClosing.closings.filter((row) => row.poLineId === line.id)}
                        waiting={shortClosing.waiting}
                        notes={shortClosing.notes}
                        canUndo={canCreate}
                        canLink={canInvoice}
                        onUndo={(row) => setUndoTarget({ row, sku: line.sku })}
                        onLink={setLinkTarget}
                      />
                      {canCreate && po.type === 'GOODS' && po.status === 'PARTIALLY_RECEIVED' && line.qtyToAnnounce > 0 && (
                        <ShortClosingLineMenu sku={line.sku} onClose={() => setClosingTarget({ lineId: line.id, sku: line.sku, missing: line.qtyToAnnounce, ordered: line.qty })} />
                      )}
                      <PoLineNote lineId={line.id} initial={line.notes} canEdit={canEditLineNotes} />
                      {po.supplierQuote && line.supplierQuoteLine && (
                        <>
                          {line.supplierQuoteLine.requestedQty !== line.supplierQuoteLine.quotedQty && (
                            <p className="mt-1 w-fit rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200" data-testid="po-line-quote-qty">
                              Requested {line.supplierQuoteLine.requestedQty} → Quoted {line.supplierQuoteLine.quotedQty}
                            </p>
                          )}
                          {line.supplierQuoteLine.note && (
                            <p className="mt-0.5 whitespace-pre-wrap break-words text-xs">Supplier: {line.supplierQuoteLine.note}</p>
                          )}
                        </>
                      )}
                      {line.comingLater && (
                        <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-amber-700 dark:text-amber-400" data-testid="po-line-coming-later">
                          Coming later ({Number(line.comingLater.qty)}){line.comingLater.note ? `: ${line.comingLater.note}` : ''}
                          <span className="block text-muted-foreground">
                            {formatDateTime(line.comingLater.at, { day: 'numeric', month: 'short', year: 'numeric' })}, {line.comingLater.by}
                          </span>
                        </p>
                      )}
                    </div>
                  </TableCell>
                  {showBarcodeCol && <TableCell className="px-4 font-mono text-xs whitespace-nowrap" data-testid="po-line-barcode">{line.barcode ?? ''}</TableCell>}
                  {showSupplierSkuCol && <TableCell className="px-4 font-mono text-xs whitespace-nowrap" data-testid="po-line-supplier-sku">{supplierSkus[line.productId] ?? ''}</TableCell>}
                  <TableCell className="px-4 text-right tabular-nums whitespace-nowrap">
                    {line.purchaseUnitQty != null ? (
                      <span>
                        <span>{line.purchaseUnitQty} {line.purchaseUnitName}</span>
                        <span className="text-muted-foreground text-xs ml-1">({line.qty} {line.purchaseUnitStockName ?? 'pcs'})</span>
                      </span>
                    ) : line.qty}
                  </TableCell>
                  {showCosts && <TableCell className="px-4 text-right tabular-nums font-mono text-xs">
                    {line.unitCostForeign.toFixed(2)}
                    {line.purchaseUnitQty != null && line.purchaseUnitQty > 0 && (
                      // The net line total over its packs, so a price per piece that does not end (1.55 / 12) still shows the pack price.
                      <span className="block whitespace-nowrap text-muted-foreground" data-testid="po-line-pack-price">
                        {(line.totalForeign / line.purchaseUnitQty).toFixed(2)} per {line.purchaseUnitName}
                      </span>
                    )}
                  </TableCell>}
                  {showCosts && po.lines.some((l) => l.discountAmount > 0) && (
                    <TableCell className="px-4 text-right tabular-nums font-mono text-xs text-destructive">
                      {line.discountAmount > 0 ? (line.discountStr ?? formatMoney(-line.discountAmount, sym)) : '—'}
                    </TableCell>
                  )}
                  {showCosts && po.currency !== baseCurrency.code && (
                    <TableCell className="px-4 text-right tabular-nums font-mono text-xs text-muted-foreground">
                      {baseMoney(line.unitCostBase)}
                    </TableCell>
                  )}
                  {showCosts && (po.totalLandedCostBase !== 0 || po.landedCostFloors.length > 0) && (
                    <TableCell className="px-4 text-right tabular-nums font-mono text-xs font-medium">
                      {baseMoney(line.grossUnitCostBase)}
                      {po.landedCostFloors.some((floor) => floor.lineId === line.id) && (
                        <span
                          title={po.landedCostFloors.find((floor) => floor.lineId === line.id)?.message}
                          className="ml-1 inline-flex items-center rounded-sm border border-amber-300 bg-amber-50 px-1 py-0 text-[10px] font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
                        >
                          floored at 0
                        </span>
                      )}
                    </TableCell>
                  )}
                  <TableCell className="px-4 text-right tabular-nums text-xs whitespace-nowrap" data-testid="po-line-eta">
                    {line.effectiveDelivery
                      ? formatCalendarDate(line.effectiveDelivery, { day: 'numeric', month: 'short', year: 'numeric' })
                      : '—'}
                    {line.expectedDelivery && (
                      <span className="ml-1 text-[10px] text-muted-foreground" title="This line has its own date">(line)</span>
                    )}
                  </TableCell>
                  {showCosts && <TableCell className="px-4 text-right tabular-nums font-mono text-xs">
                    {money(line.totalForeign)}
                    {line.taxRatePercent != null && po.taxRatePercent != null && Math.abs(line.taxRatePercent - po.taxRatePercent) > 0.0001 && (
                      <span className="ml-1 inline-flex items-center rounded-sm border border-amber-300 bg-amber-50 px-1 py-0 text-[10px] font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                        {(line.taxRatePercent * 100).toFixed(line.taxRatePercent * 100 % 1 === 0 ? 0 : 1)}%
                      </span>
                    )}
                  </TableCell>}
                  <TableCell className="px-4 text-right tabular-nums text-green-700 dark:text-green-400">{line.qtyArrived > 0 ? line.qtyArrived : '—'}</TableCell>
                  <TableCell className="px-4 text-right tabular-nums text-orange-600 dark:text-orange-400">{line.qtyReturned > 0 ? line.qtyReturned : '—'}</TableCell>
                  <TableCell className="px-4 text-right tabular-nums">{line.qtyRemaining > 0 ? line.qtyRemaining : '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
            {showCosts && <tfoot className="border-t bg-muted/30 text-sm">
              {(() => {
                const hasDiscountCol = po.lines.some((l) => l.discountAmount > 0)
                // Columns before "Total ({sym})": 5 always present (thumbnail, Product,
                // Qty, Unit Cost {sym}, Expected) plus each conditional column (Barcode and Supplier SKU when shown). labelSpan must
                // equal that count so the amount cell lands under the Total header.
                const labelSpan = 5 + (showBarcodeCol ? 1 : 0) + (showSupplierSkuCol ? 1 : 0) + (hasDiscountCol ? 1 : 0) + (po.currency !== baseCurrency.code ? 1 : 0) + ((po.totalLandedCostBase !== 0 || po.landedCostFloors.length > 0) ? 1 : 0)
                // Total discount = sum of line discounts + order-level
                // discount. The stored `subtotalForeign` is already
                // post-discount; we surface the breakdown for clarity.
                const totalLineDiscounts = po.lines.reduce((s, l) => s + l.discountAmount, 0)
                const totalAllDiscounts = totalLineDiscounts + po.orderDiscountForeign
                return <>
                  <tr>
                    <td colSpan={labelSpan} className="px-4 py-1.5 text-right text-muted-foreground">Subtotal</td>
                    <td className="px-4 py-1.5 text-right tabular-nums font-mono">{money(po.subtotalForeign)}</td>
                    <td colSpan={3} />
                  </tr>
                  {totalAllDiscounts > 0 && (
                    <tr>
                      <td colSpan={labelSpan} className="px-4 py-1.5 text-right text-destructive">
                        Total Discount
                        {totalLineDiscounts > 0 && po.orderDiscountForeign > 0
                          ? ` (lines: ${money(totalLineDiscounts)} + order: ${money(po.orderDiscountForeign)})`
                          : po.orderDiscountForeign > 0
                          ? ' (order)'
                          : ' (lines)'}
                      </td>
                      <td className="px-4 py-1.5 text-right tabular-nums font-mono text-destructive">−{money(totalAllDiscounts)}</td>
                      <td colSpan={3} />
                    </tr>
                  )}
                  {po.taxForeign > 0 && (
                    <tr>
                      <td colSpan={labelSpan} className="px-4 py-1.5 text-right text-muted-foreground">{po.taxRateName ?? 'VAT'}{po.taxRatePercent != null ? ` (${(po.taxRatePercent * 100).toFixed(0)}%)` : ''}</td>
                      <td className="px-4 py-1.5 text-right tabular-nums font-mono">{money(po.taxForeign)}</td>
                      <td colSpan={3} />
                    </tr>
                  )}
                  {po.directFreightForeign > 0 && (
                    <tr>
                      <td colSpan={labelSpan} className="px-4 py-1.5 text-right text-muted-foreground">Additional Costs</td>
                      <td className="px-4 py-1.5 text-right tabular-nums font-mono">{money(po.directFreightForeign)}</td>
                      <td colSpan={3} />
                    </tr>
                  )}
                  <tr className="border-t">
                    <td colSpan={labelSpan} className="px-4 py-2 text-right font-medium text-muted-foreground">Total</td>
                    <td className="px-4 py-2 text-right tabular-nums font-mono">
                      <span className="font-semibold">{money(po.totalForeign)}</span>
                      {po.currency !== baseCurrency.code && (
                        <span className="text-muted-foreground font-normal text-xs ml-1">({baseMoney(po.totalBase)})</span>
                      )}
                    </td>
                    <td colSpan={3} />
                  </tr>
                </>
              })()}
            </tfoot>}
          </Table>
        </div>

      {/* Receipts */}
      {/* Linked Freight / Landed Cost POs */}
      {po.linkedFreightPos.length > 0 && (
        <div className="max-w-6xl rounded-md border overflow-x-auto">
          <div className="px-4 py-2 bg-muted/50 text-sm font-medium flex items-center gap-2">
            <Ship className="h-4 w-4 text-muted-foreground" />
            Linked Landed Cost POs ({po.linkedFreightPos.length})
            {showCosts && <span className="ml-auto text-xs text-muted-foreground font-normal">
              Total landed cost: {baseMoney(po.totalLandedCostBase)}
            </span>}
          </div>
          <div className="divide-y">
            {po.linkedFreightPos.map((fl) => (
              <div key={fl.linkId} className="px-4 py-3 text-sm space-y-1">
                <div className="flex items-center justify-between">
                  <a href={`/purchase-orders/${fl.freightPo.id}`} className="font-mono text-xs font-medium hover:underline">
                    {fl.freightPo.reference}
                  </a>
                  <div className="flex items-center gap-3 text-xs">
                    <span className="text-muted-foreground">{fl.freightPo.supplierName}</span>
                    {showCosts && <span className="font-mono font-medium">{baseMoney(fl.freightPo.totalBase)}</span>}
                    <span className="text-muted-foreground">({fl.method})</span>
                  </div>
                </div>
                {showCosts && fl.freightPo.costLines.map((cl, i) => (
                  <div key={i} className="flex items-center justify-between text-xs text-muted-foreground pl-4">
                    <span>{cl.description}</span>
                    <span className="font-mono">{baseMoney(cl.amountBase)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Linked Primary POs (shown on FREIGHT POs) */}
      {po.linkedPrimaryPos.length > 0 && (
        <div className="max-w-6xl rounded-md border overflow-x-auto">
          <div className="px-4 py-2 bg-muted/50 text-sm font-medium flex items-center gap-2">
            <Ship className="h-4 w-4 text-muted-foreground" />
            Linked Primary POs ({po.linkedPrimaryPos.length})
          </div>
          <div className="divide-y">
            {po.linkedPrimaryPos.map((pp) => (
              <div key={pp.id} className="px-4 py-2 text-sm flex items-center justify-between">
                <a href={`/purchase-orders/${pp.id}`} className="font-mono text-xs font-medium hover:underline">
                  {pp.reference}
                </a>
                <div className="flex items-center gap-3 text-xs">
                  <span className="text-muted-foreground">{pp.supplierName}</span>
                  {showCosts && <span className="font-mono font-medium">{baseMoney(pp.totalBase)}</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {po.receipts.length > 0 && (
        <div className="max-w-6xl rounded-md border overflow-x-auto">
          <button
            type="button"
            className="w-full flex items-center justify-between px-4 py-2 bg-muted/50 hover:bg-muted/70 text-sm font-medium"
            onClick={() => setShowReceipts((v) => !v)}
          >
            <span>Receipts ({po.receipts.length})</span>
            {showReceipts ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
          {showReceipts && (
            <div className="divide-y">
              {po.receipts.map((r) => (
                <div key={r.id} className="px-4 py-3 text-sm space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-medium">{r.reference ?? r.id}</span>
                    <span className="text-muted-foreground text-xs">
                      {formatDateTime(r.receivedAt, { day: 'numeric', month: 'short', year: 'numeric' })}
                    </span>
                  </div>
                  {r.notes && <p className="text-muted-foreground text-xs">{r.notes}</p>}
                  <Table className="text-xs">
                    <TableBody>
                      {r.lines.map((rl) => (
                        <TableRow key={rl.id}>
                          <TableCell className="py-1 pr-4">
                            <ProductLink productId={rl.productId} sku={rl.sku} name={rl.productName} />
                          </TableCell>
                          <TableCell className="py-1 pr-4 text-right tabular-nums">{rl.qtyReceived}</TableCell>
                          <TableCell className="py-1 text-muted-foreground">{rl.warehouseName ?? rl.warehouseId ?? '—'}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Returns history */}
      {po.returns.length > 0 && (
        <div className="max-w-6xl rounded-md border overflow-x-auto">
          <button
            type="button"
            className="w-full flex items-center justify-between px-4 py-2 bg-muted/50 hover:bg-muted/70 text-sm font-medium"
            onClick={() => setShowReturns((v) => !v)}
          >
            <span>Returns ({po.returns.length})</span>
            {showReturns ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
          {showReturns && (
            <div className="divide-y">
              {po.returns.map((r) => (
                <div key={r.id} className="px-4 py-3 text-sm space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-medium">{r.reference ?? r.id}</span>
                    <span className="text-muted-foreground text-xs">
                      {formatDateTime(r.returnedAt, { day: 'numeric', month: 'short', year: 'numeric' })}
                    </span>
                  </div>
                  {r.reason && (
                    <p className="text-xs">
                      <span className="text-muted-foreground">Reason: </span>
                      {r.reason}
                    </p>
                  )}
                  {r.notes && <p className="text-muted-foreground text-xs">{r.notes}</p>}
                  {r.creditedInstead > 0 && <p className="text-xs">Supplier to credit {r.creditedInstead} instead of replacing</p>}
                  {r.awaitingReplacement > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span>{r.awaitingReplacement} awaiting replacement</span>
                      <ReplacementCreditButton poId={po.id} returnId={r.id} reference={r.reference ?? r.id} units={r.awaitingReplacement} onNotice={(text) => setConversionNotice(text ? { returnId: r.id, text } : null)} />
                    </div>
                  )}
                  {conversionNotice?.returnId === r.id && <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">{conversionNotice.text}</p>}
                  {r.state && (
                    <p className="text-xs">
                      {r.state === 'AWAITING_SHIPMENT'
                        ? 'Waiting to be shipped to the supplier'
                        : `Shipped${r.shippedAt ? ` ${formatDateTime(r.shippedAt, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}${r.carrier || r.trackingNumber ? ` · ${[r.carrier, r.trackingNumber].filter(Boolean).join(' ')}` : ''}`}
                      {canListSupplierReturns && (
                        <>
                          {' · '}
                          <Link href="/purchase-orders/supplier-returns" className="text-primary underline">Supplier Returns</Link>
                        </>
                      )}
                    </p>
                  )}
                  <Table className="text-xs">
                    <TableBody>
                      {r.lines.map((rl) => (
                        <TableRow key={rl.id}>
                          <TableCell className="py-1 pr-4">
                            <ProductLink productId={rl.productId} sku={rl.sku} name={rl.productName} />
                          </TableCell>
                          <TableCell className="py-1 pr-4 text-right tabular-nums">{rl.qtyReturned}</TableCell>
                          <TableCell className="py-1 text-muted-foreground">{rl.warehouseName ?? rl.warehouseId ?? '—'}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Ship dialog */}
      {showShip && (
        <ShipDialog poId={po.id} carriers={carriers} onClose={() => setShowShip(false)} />
      )}

      {/* Edit tracking dialog */}
      {showEditTracking && (
        <ShipDialog poId={po.id} carriers={carriers} initialProvider={po.shippingProvider} initialTracking={po.trackingNumber} editMode onClose={() => setShowEditTracking(false)} />
      )}

      {/* Receive dialog */}
      {showReceive && (
        <ReceiveDialog po={po} warehouses={warehouses} onClose={() => setShowReceive(false)} />
      )}

      {/* WMS ASN dialog */}
      {showWmsAsn && (
        <WmsAsnDialog po={po} connectorLabel={wmsAsnState.connectorLabel} foreignAsnMarks={wmsAsnState.foreignAsnMarks} canManage={wmsAsnState.canManage} onClose={() => setShowWmsAsn(false)} />
      )}

      {/* Return dialog */}
      {showReturn && (
        <ReturnDialog po={po} warehouses={warehouses} onClose={() => setShowReturn(false)} onNotice={setReturnNotice} />
      )}

      {/* Bill dialog */}
      {accountingAvailable && showBill && (
        <BillDialog po={po} currencies={currencies} unitPrefillForeign={billUnitPrefillForeign} onClose={() => setShowBill(false)} />
      )}

      {/* Pay Bill dialog */}
      {accountingAvailable && payBillFor && (
        <PayBillDialog po={po} invoice={payBillFor} onClose={() => setPayBillFor(null)} />
      )}

      {accountingAvailable && editBillFor && (
        <EditBillDialog po={po} invoice={editBillFor} currencies={currencies} onClose={() => setEditBillFor(null)} />
      )}

      {/* Edit Freight Costs dialog */}
      {showEditFreight && (
        <EditFreightCostsDialog po={po} currencies={currencies} taxRates={taxRates} onClose={() => setShowEditFreight(false)} />
      )}

      {/* Invoices / Bills history */}
      {accountingAvailable && po.invoices.length > 0 && (
        <div className="rounded-md border overflow-x-auto">
          <button
            type="button"
            className="w-full flex items-center justify-between px-4 py-2 bg-muted/50 hover:bg-muted/70 text-sm font-medium"
            onClick={() => setShowInvoices((v) => !v)}
          >
            <span>Bills ({po.invoices.length})</span>
            {showInvoices ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
          {showInvoices && (
            <div className="divide-y">
              {po.invoices.map((inv) => (
                <div key={inv.id} className="px-4 py-3 text-sm space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">
                        {inv.invoiceNumber ?? 'No invoice number'}
                      </span>
                      {inv.paidAt && (
                        /*
                          Green means the LEDGER agrees (o3d-lgo.15). Paying a bill in IMS only queues the
                          payment; that sync can fail, be cancelled, or never be queued — and this badge
                          used to read an unconditional green "Paid" over all three, so IMS claimed a
                          settlement Xero had never recorded and nothing said so.
                        */
                        <span
                          className={
                            'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ' +
                            (inv.settlement.discrepancy
                              ? 'border-red-200 bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800'
                              : inv.settlement.status === 'AWAITING_LEDGER'
                              ? 'border-amber-200 bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800'
                              : 'border-green-200 bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300 dark:border-green-800')
                          }
                          title={inv.settlement.detail}
                        >
                          {inv.settlement.discrepancy
                            ? <AlertTriangle className="h-3 w-3" />
                            : <CheckCircle2 className="h-3 w-3" />}
                          Paid
                          {inv.paymentAccountName && ` · ${inv.paymentAccountName}`}
                          {inv.settlement.status === 'AWAITING_LEDGER' && ' · awaiting ledger'}
                          {inv.settlement.status === 'LEDGER_REJECTED' && ' · LEDGER REJECTED'}
                          {inv.settlement.status === 'NOT_SENT' && ' · NOT SENT TO LEDGER'}
                          {inv.settlement.status === 'PARTIALLY_SETTLED' && ' · PART PAID IN LEDGER'}
                          {inv.settlement.status === 'OVER_SETTLED' && ' · OVER-PAID IN LEDGER'}
                          {/* o3d-nf9i r3: an operator's assertion is not the ledger's word. */}
                          {inv.settlement.status === 'ASSERTED_UNVERIFIED' && ' · ASSERTED, NOT VERIFIED'}
                          {/* o3d-f709 r2: retired as if nothing was sent, and still naming the
                              payment the ledger issued. */}
                          {inv.settlement.status === 'LEDGER_UNRESOLVED' && ' · RETIRED, PAYMENT UNRESOLVED'}
                          {/* o3d-r948 r2: the registration states a figure IMS will not read, so no
                              amount has been compared against the bill total. */}
                          {inv.settlement.status === 'SETTLEMENT_AMOUNT_UNREADABLE' && ' · AMOUNT NOT CHECKED'}
                          {inv.settlement.status === 'LEDGER_UNDECIDED' && ' · LEDGER OUTCOME UNKNOWN'}
                        </span>
                      )}
                      {!inv.paidAt && (inv.settlement.status === 'LEDGER_UNMATCHED' || inv.settlement.status === 'LEDGER_UNDECIDED') && (
                        /* Not paid HERE, but the ledger holds a payment for it — or was ASKED to and
                           never said what happened. Without its own chip the disagreement pointing
                           this way would be the one nobody could see, since the badge above only
                           renders for a bill IMS believes is paid. The undecided case is the one that
                           used to read as an ordinary unpaid bill with nothing to look at. */
                        <span
                          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium border-red-200 bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800"
                          title={inv.settlement.detail}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          {inv.settlement.status === 'LEDGER_UNMATCHED' ? 'PAID IN LEDGER ONLY' : 'LEDGER OUTCOME UNKNOWN'}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-xs text-muted-foreground">
                      <span>{formatDateTime(inv.invoiceDate, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                      <span className="font-mono font-medium text-foreground">{money(inv.netPayableForeign)}</span>
                      {inv.netPayableForeign < inv.totalForeign && (
                        <span title="The bill total includes reverse-charge VAT the bill accounts for itself; the net payable is what is owed to the supplier.">(gross {money(inv.totalForeign)})</span>
                      )}
                      {inv.supplierInvoiceUrl && (
                        <a
                          href={`/api${inv.supplierInvoiceUrl}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-blue-600 hover:underline flex items-center gap-1"
                        >
                          <FileText className="h-3 w-3" />PDF
                        </a>
                      )}
                      {inv.accountingInvoiceId && (
                        <a
                          href={accountingBillUrlTemplate.replace('{id}', inv.accountingInvoiceId)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-blue-600 hover:underline flex items-center gap-1"
                        >
                          <ExternalLink className="h-3 w-3" />Accounting
                        </a>
                      )}
                      {canInvoice && !inv.paidAt && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setEditBillFor(inv)}
                            disabled={isPending}
                          >
                            <Pencil className="h-3 w-3 mr-1" />
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setPayBillFor(inv)}
                            disabled={isPending}
                          >
                            <CreditCard className="h-3 w-3 mr-1" />
                            Mark Paid
                          </Button>
                        </>
                      )}
                      <DeleteSyncedDocument kind="PURCHASE_BILL" documentId={inv.id} state={billDeleteStates?.[inv.id]} />
                    </div>
                  </div>
                  {inv.paidAt && (
                    <p className="text-[11px] text-muted-foreground">
                      Paid {formatDateTime(inv.paidAt, { day: 'numeric', month: 'short', year: 'numeric' })}
                      {inv.paymentReference ? ` · ref ${inv.paymentReference}` : ''}
                    </p>
                  )}
                  {inv.settlement.discrepancy && (
                    /* The whole point: say what the ledger thinks, in words someone can act on. */
                    <p className="text-[11px] text-red-700 dark:text-red-300">{inv.settlement.detail}</p>
                  )}
                  {inv.notes && <p className="text-muted-foreground text-xs">{inv.notes}</p>}
                  <Table className="text-xs">
                    <TableBody>
                      {inv.lines.map((il) => (
                        <TableRow key={il.id}>
                          <TableCell className="py-1 pr-4">
                            {il.poLineId ? (
                              <ProductLink productId={il.productId} sku={il.sku} name={il.productName} />
                            ) : (
                              <span>{il.description}</span>
                            )}
                          </TableCell>
                          <TableCell className="py-1 pr-4 text-right tabular-nums">{il.poLineId ? il.qtyBilled : ''}</TableCell>
                          <TableCell className="py-1 text-right font-mono">{money(il.totalForeign)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* audit-g5u2.5: supplier credit notes (record/post → offsets bills, enables freight-PO cancel) */}
      <SupplierCreditNotesCard
        poId={po.id}
        currency={po.currency}
        bills={po.invoices.map((inv) => ({ id: inv.id, label: `${inv.invoiceNumber ?? 'No invoice number'} (${money(inv.totalForeign)})` }))}
        waiting={shortClosing.waiting}
        creditNotes={po.supplierCreditNotes}
      />
    </div>
  )
}

