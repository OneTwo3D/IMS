'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { recordSupplierFreightCreditNote, postSupplierCreditNote, discardSupplierCreditNote, type SupplierCreditNoteRow } from '@/app/actions/purchase-orders'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

// audit-g5u2.5: record/post/discard supplier credit notes against a (freight) PO and show
// the block-reason context — once a credit note is POSTED and fully offsets the
// bill, an invoiced freight PO becomes cancellable (g5u2.4).
export function SupplierCreditNotesCard({
  poId,
  currency,
  bills,
  creditNotes,
}: {
  poId: string
  currency: string
  /** The order's supplier bills. With more than one, the person says which the credit is for. */
  bills: Array<{ id: string; label: string }>
  creditNotes: SupplierCreditNoteRow[]
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  // Track WHICH action is in flight so posting one draft doesn't disable every
  // other row + the dialog (Codex review): 'record' for the dialog, or a credit
  // note id for its Post button.
  const [busyId, setBusyId] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [amount, setAmount] = useState('')
  const [billId, setBillId] = useState('')
  const [reason, setReason] = useState('')
  const [creditNoteNumber, setCreditNoteNumber] = useState('')
  const [error, setError] = useState('')
  const [discarding, setDiscarding] = useState<SupplierCreditNoteRow | null>(null)
  // The server's question when the bill waits for a refund of closed units; answered in the confirmation below.
  const [confirmation, setConfirmation] = useState<string | null>(null)

  const hasInvoices = bills.length > 0
  // Nothing is chosen for them when there is a choice to make.
  const creditedBillId = bills.length === 1 ? bills[0]!.id : bills.some((bill) => bill.id === billId) ? billId : ''

  // Nothing to show and nothing to do (no bill to credit) → render nothing.
  if (creditNotes.length === 0 && !hasInvoices) return null

  function submitRecord(notForClosedUnits = false) {
    setError('')
    const amt = Number(amount)
    if (!Number.isFinite(amt) || amt <= 0) {
      setError('Enter a credit amount greater than 0.')
      return
    }
    if (!creditedBillId) {
      setError('Choose which bill this credit note is for.')
      return
    }
    setBusyId('record')
    startTransition(async () => {
      const res = await recordSupplierFreightCreditNote({
        poId,
        purchaseInvoiceId: creditedBillId,
        amountForeign: amt,
        reason: reason.trim() || undefined,
        creditNoteNumber: creditNoteNumber.trim() || undefined,
        ...(notForClosedUnits ? { notForClosedUnits: true } : {}),
      })
      setBusyId(null)
      setConfirmation(null)
      if (res.needsConfirmation) {
        setConfirmation(res.error ?? 'Confirm that this credit note is not for the closed units.')
        return
      }
      if (!res.success) {
        setError(res.error ?? 'Failed to record the credit note.')
        return
      }
      setOpen(false)
      setAmount('')
      setBillId('')
      setReason('')
      setCreditNoteNumber('')
      router.refresh()
    })
  }

  function post(id: string) {
    setError('')
    setBusyId(id)
    startTransition(async () => {
      const res = await postSupplierCreditNote(id)
      setBusyId(null)
      if (!res.success) {
        setError(res.error ?? 'Failed to post the credit note.')
        return
      }
      router.refresh()
    })
  }

  function discard(id: string) {
    setError('')
    setBusyId(id)
    startTransition(async () => {
      const res = await discardSupplierCreditNote(poId, id)
      setBusyId(null)
      setDiscarding(null)
      if (!res.success) setError(res.error ?? 'Failed to discard the credit note.')
      router.refresh()
    })
  }

  return (
    <div className="rounded-md border">
      <div className="flex items-center justify-between px-4 py-2 bg-muted/50 text-sm font-medium">
        <span>Supplier credit notes ({creditNotes.length})</span>
        {hasInvoices && (
          <Button size="sm" variant="outline" onClick={() => { setError(''); setOpen(true) }}>
            <Plus className="h-4 w-4 mr-1" />Record credit note
          </Button>
        )}
      </div>

      {creditNotes.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          No credit notes. Record one to offset a duplicate or over-charged supplier bill — once posted and fully offsetting the bill, an invoiced freight PO can be cancelled.
        </p>
      ) : (
        <div className="divide-y">
          {creditNotes.map((cn) => (
            <div key={cn.id} className="px-4 py-3 text-sm flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-medium truncate">{cn.creditNoteNumber ?? cn.reference ?? 'Credit note'}</span>
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    cn.status === 'POSTED'
                      ? 'border-green-200 bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300 dark:border-green-800'
                      : 'border-amber-200 bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800'
                  }`}
                >
                  {cn.status}
                </span>
                {cn.reason && <span className="text-muted-foreground truncate">· {cn.reason}</span>}
                {cn.isReturnGenerated && <span className="text-xs text-muted-foreground shrink-0">From a supplier return</span>}
                {cn.isForClosedUnits && <span className="text-xs text-muted-foreground shrink-0">For closed units. To remove it, undo the closing.</span>}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className="font-medium tabular-nums">{currency} {cn.amountForeign.toFixed(2)}</span>
                {cn.status === 'DRAFT' && (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => post(cn.id)}>
                    {busyId === cn.id && !discarding ? 'Posting…' : 'Post'}
                  </Button>
                )}
                {cn.status === 'DRAFT' && !cn.isReturnGenerated && !cn.isForClosedUnits && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={pending}
                    aria-label={`Discard draft credit note ${cn.creditNoteNumber ?? cn.reference ?? ''} of ${currency} ${cn.amountForeign.toFixed(2)}`}
                    onClick={() => { setError(''); setDiscarding(cn) }}
                  >
                    Discard
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {error && !open && <p role="alert" className="px-4 py-2 text-sm text-destructive">{error}</p>}

      <ConfirmDialog
        open={discarding !== null}
        onOpenChange={(o) => { if (!o) setDiscarding(null) }}
        title="Discard draft credit note"
        description={discarding && (
          <p>
            Discard the draft credit note {discarding.creditNoteNumber ?? discarding.reference ?? ''} of {currency} {discarding.amountForeign.toFixed(2)}{discarding.reason ? ` (${discarding.reason})` : ''}?
            It is removed from this purchase order and cannot be restored.
          </p>
        )}
        confirmLabel="Discard draft"
        destructive
        pending={pending}
        onConfirm={() => discard(discarding!.id)}
      />

      <ConfirmDialog
        open={confirmation !== null}
        onOpenChange={(o) => { if (!o) setConfirmation(null) }}
        title="Is this credit note for something else?"
        description={<p>{confirmation}</p>}
        confirmLabel="Record it anyway"
        pending={pending}
        onConfirm={() => submitRecord(true)}
      />

      <Dialog open={open} onOpenChange={(o) => setOpen(o)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Record supplier credit note</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            {bills.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="cn-bill">Against bill</Label>
                <select id="cn-bill" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={creditedBillId} disabled={pending} onChange={(e) => { setBillId(e.target.value); setError('') }}>
                  <option value="">Choose a bill</option>
                  {bills.map((bill) => <option key={bill.id} value={bill.id}>{bill.label}</option>)}
                </select>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="cn-amount">Amount ({currency})</Label>
              <Input id="cn-amount" type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cn-number">Supplier credit note number (optional)</Label>
              <Input id="cn-number" value={creditNoteNumber} onChange={(e) => setCreditNoteNumber(e.target.value)} placeholder="e.g. CN-1234" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cn-reason">Reason (optional)</Label>
              <Input id="cn-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Duplicate freight bill" />
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>Cancel</Button>
            <Button onClick={() => submitRecord()} disabled={pending}>{busyId === 'record' ? 'Recording…' : 'Record (draft)'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
