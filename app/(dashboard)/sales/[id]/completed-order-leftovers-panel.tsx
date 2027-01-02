'use client'

import { useCallback, useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { errorSentence } from '@/lib/ui/error-sentence'
import { TOUCH } from '@/components/sales/so-detail-layout'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { WAREHOUSE_CHECKED_ACKNOWLEDGEMENT } from '@/lib/domain/sales/completed-order-leftovers-text'
import {
  getCompletedOrderLeftovers,
  releaseCompletedOrderLeftovers,
  type CompletedOrderLeftoversView,
} from '@/app/actions/allocation'
import { statusSpec } from '@/lib/ui/status'

/**
 * Admin / Manager only, completed orders only, and only when there is something to release or discard. The caller decides who sees it; the
 * server actions enforce the role again. Shows exactly what will change, asks for a reason, then confirms.
 */
export function CompletedOrderLeftoversPanel({ orderId, refreshKey }: { orderId: string; refreshKey?: number }) {
  const router = useRouter()
  const toast = useToast()
  const [view, setView] = useState<CompletedOrderLeftoversView | null>(null)
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()

  const load = useCallback(() => {
    getCompletedOrderLeftovers(orderId).then((result) => setView(result.success ? result.view : null))
  }, [orderId])
  useEffect(() => { load() }, [load, refreshKey])

  if (!view) return null
  const { plan } = view
  const hasWork = plan.drafts.length > 0 || plan.releases.length > 0
  const product = (id: string) => view.productLabels[id] ?? id
  const warehouse = (id: string) => view.warehouseLabels[id] ?? id

  function confirm() {
    setError('')
    startTransition(async () => {
      const result = await releaseCompletedOrderLeftovers(orderId, reason, acknowledged, view?.planFingerprint ?? '')
      if (!result.success) { setError(errorSentence(result.error, 'Nothing was released.')); load(); return }
      toast.success('Leftover allocation released.')
      setOpen(false)
      setReason('')
      setAcknowledged(false)
      load()
      router.refresh()
    })
  }

  return (
    <div className="rounded-md border border-amber-300 dark:border-amber-800 px-4 py-3 space-y-2" data-testid="completed-order-leftovers">
      <div className="flex items-start gap-2 text-sm">
        <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-700 dark:text-amber-400" />
        <div className="space-y-1">
          <p className="font-medium">This completed order still holds allocation or a draft shipment</p>
          <p className="text-muted-foreground">
            The nightly Allocated Inventory reversal for this order waits until nothing is left to ship. Releasing the leftovers lets it proceed.
          </p>
          {plan.blockedShipments.length > 0 && (
            <p className="text-muted-foreground">
              {plan.blockedShipments.length} shipment(s) are in picking or packing ({plan.blockedShipments.map((row) => statusSpec('shipment', row.status).label.toLowerCase()).join(', ')}). They are never touched here: dispatch them, and the allocation behind them stays.
            </p>
          )}
        </div>
      </div>
      {plan.warehouseRefusal && <p className="text-sm text-destructive">{plan.warehouseRefusal}</p>}
      {hasWork && (!plan.warehouseRefusal || plan.warehouseAcknowledgeable) && <Button size="sm" variant="outline" className={TOUCH} onClick={() => { setError(''); setOpen(true) }}>Release leftover allocation / discard drafts</Button>}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Release leftover allocation / discard drafts</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            {plan.drafts.length > 0 && (
              <div>
                <p className="font-medium">Draft shipments that will be deleted</p>
                <ul className="list-disc pl-5">
                  {plan.drafts.map((draft) => (
                    <li key={draft.id}>{warehouse(draft.warehouseId)}: {draft.lineCount} line(s), {draft.totalQty} unit(s){draft.trackingNumber ? `, tracking ${draft.trackingNumber} (cancel the label with the carrier if unused)` : ''}</li>
                  ))}
                </ul>
              </div>
            )}
            {plan.releases.length > 0 && (
              <div>
                <p className="font-medium">Allocation that will be released back to stock</p>
                <ul className="list-disc pl-5">
                  {plan.releases.map((row) => (
                    <li key={row.allocationId}>{product(row.productId)} at {warehouse(row.warehouseId)}: release {row.releaseQty} (allocated {row.allocatedQty}, keeps {row.keepQty} committed to shipments, shipped or in picking or packing)</li>
                  ))}
                </ul>
                <p className="text-muted-foreground mt-1">Stock and the Allocated Inventory accounting move the same way as a normal deallocation. Allocation behind units committed to shipments is never released.</p>
              </div>
            )}
            {plan.warehouseRefusal && <p className="text-destructive" data-testid="leftovers-warehouse-refusal">{plan.warehouseRefusal}</p>}
            {plan.warehouseRefusal && plan.warehouseAcknowledgeable && (
              <label className="flex items-start gap-2" data-testid="leftovers-warehouse-ack">
                <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
                <span>{WAREHOUSE_CHECKED_ACKNOWLEDGEMENT}</span>
              </label>
            )}
            <div className="space-y-1">
              <Label htmlFor="leftovers-reason">Reason (required, kept in the activity log)</Label>
              <Textarea id="leftovers-reason" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
            </div>
            {error && <p className="text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>Cancel</Button>
            <Button onClick={confirm} disabled={pending || reason.trim().length < 5 || Boolean(plan.warehouseRefusal && !(plan.warehouseAcknowledgeable && acknowledged))}>
              {pending ? 'Working...' : 'Confirm release'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
