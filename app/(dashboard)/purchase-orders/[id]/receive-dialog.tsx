'use client'

import { useState, useTransition, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { receivePurchaseOrder, type PoDetail } from '@/app/actions/purchase-orders'
import { ProductLink } from '@/components/inventory/product-link'
import { selectablePoWarehouses } from '@/lib/domain/purchasing/po-warehouse-eligibility'
import { defaultWarehouseId as pickDefaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'
import { fillAllRemaining, receiveQty, startReceiveLines } from './receive-quantities'

type Warehouse = { id: string; code: string; name: string; availableForPurchaseOrders?: boolean; isDefault?: boolean }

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
  /** What the operator typed; empty until counted. */
  qtyText: string
  warehouseId: string
}

export function ReceiveDialog({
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

  const [receiptLines, setReceiptLines] = useState<ReceiveLineState[]>(() => startReceiveLines(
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
        warehouseId: defaultWarehouseId,
      })),
  ))

  function updateLine(poLineId: string, field: 'qtyText' | 'warehouseId', value: string) {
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
    const toReceive = receiptLines.filter((l) => receiveQty(l.qtyText) > 0)
    if (!toReceive.length) { setError('Enter at least one quantity to receive'); return }
    if (toReceive.some((l) => !l.warehouseId)) { setError('Select a warehouse for each line'); return }
    if (toReceive.some((l) => receiveQty(l.qtyText) > l.qtyRemaining)) {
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
          qtyReceived: receiveQty(l.qtyText),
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

  const totalToReceive = receiptLines.reduce((s, l) => s + receiveQty(l.qtyText), 0)

  function setAllToRemaining() {
    setConfirmDivergence(false)
    setReceiptLines((prev) => fillAllRemaining(prev))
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
          <p className="text-xs text-muted-foreground">Enter what arrived. Lines left empty are not received.</p>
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
                        value={l.qtyText}
                        placeholder="0"
                        aria-label={`Receive now, ${l.sku}`}
                        onChange={(e) => updateLine(l.poLineId, 'qtyText', e.target.value)}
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

          {receiptLines.some((l) => receiveQty(l.qtyText) > 0 && lineDiverges(l)) && (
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
          <Button type="button" variant="outline" size="sm" className="max-sm:h-11" onClick={setAllToRemaining} disabled={isPending}>
            Receive all remaining
          </Button>
          <div className="flex items-center gap-2">
            <span className="mr-1 text-xs text-muted-foreground">
              {totalToReceive > 0 ? `${totalToReceive} unit${totalToReceive === 1 ? '' : 's'} across ${receiptLines.filter((l) => receiveQty(l.qtyText) > 0).length} line(s)` : 'Nothing to receive yet'}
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
