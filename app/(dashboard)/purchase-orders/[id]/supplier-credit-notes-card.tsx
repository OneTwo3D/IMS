'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { WaitingUnitTicks } from './short-closing-dialog'
import type { PoShortWaitingPiece } from '@/app/actions/po-short-closing'
import { Plus } from 'lucide-react'
import { recordSupplierFreightCreditNote, postSupplierCreditNote, discardSupplierCreditNote, recalculateReturnCreditNote, type ReturnCreditRecalculation, type SupplierCreditNoteRow } from '@/app/actions/purchase-orders'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusBadge } from '@/components/ui/status-badge'

// audit-g5u2.5: record/post/discard supplier credit notes against a (freight) PO and show
// the block-reason context — once a credit note is POSTED and fully offsets the
// bill, an invoiced freight PO becomes cancellable (g5u2.4).
export function SupplierCreditNotesCard({
  poId,
  currency,
  bills,
  creditNotes,
  waiting,
}: {
  poId: string
  currency: string
  /** The order's supplier bills. With more than one, the person says which the credit is for. */
  bills: Array<{ id: string; label: string }>
  creditNotes: SupplierCreditNoteRow[]
  /** Closed units waiting for a supplier credit (empty for a role that sees no purchase money). */
  waiting: PoShortWaitingPiece[]
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  // Track WHICH action is in flight so posting one draft doesn't disable every
  // other row + the dialog (Codex review): 'record' for the dialog, or a credit
  // note id for its Post button.
  const [busyId, setBusyId] = useState<string | null>(null)
  const [recalculating, setRecalculating] = useState<{ id: string; plan: ReturnCreditRecalculation } | null>(null)
  const [postQuestion, setPostQuestion] = useState<{ id: string; text: string; stillOverBilled: number } | null>(null)
  const [open, setOpen] = useState(false)
  const [amount, setAmount] = useState('')
  const [billId, setBillId] = useState('')
  const [reason, setReason] = useState('')
  const [creditNoteNumber, setCreditNoteNumber] = useState('')
  const [error, setError] = useState('')
  const [discarding, setDiscarding] = useState<SupplierCreditNoteRow | null>(null)
  // Set when the dialog opens: one id per opening, so trying again after a lost answer records nothing twice.
  const [requestId, setRequestId] = useState('')
  const [ticked, setTicked] = useState<string[]>([])
  const [somethingElse, setSomethingElse] = useState(false)
  // The server's question about closed units elsewhere on the order (written off, or waiting on any bill).
  const [question, setQuestion] = useState('')

  const hasInvoices = bills.length > 0
  // Nothing is chosen for them when there is a choice to make.
  const creditedBillId = bills.length === 1 ? bills[0]!.id : bills.some((bill) => bill.id === billId) ? billId : ''

  // Nothing to show and nothing to do (no bill to credit) → render nothing.
  if (creditNotes.length === 0 && !hasInvoices) return null

  const billPieces = waiting.filter((piece) => piece.billId === creditedBillId)
  const tickedHere = ticked.filter((id) => billPieces.some((piece) => piece.id === id))
  // Nothing ticked while units wait, or the server has asked: only "for something else" records it.
  const mustConfirm = tickedHere.length === 0 && (billPieces.length > 0 || question !== '')

  /** Every waiting unit of the bill starts ticked. */
  function chooseBill(id: string) {
    setBillId(id)
    setTicked(waiting.filter((piece) => piece.billId === id).map((piece) => piece.id))
    setSomethingElse(false)
    setQuestion('')
    setError('')
  }

  function openRecord() {
    setRequestId(crypto.randomUUID())
    // Only a single bill is chosen for them.
    chooseBill(bills.length === 1 ? bills[0]!.id : '')
    setOpen(true)
  }

  function submitRecord() {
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
      let res: Awaited<ReturnType<typeof recordSupplierFreightCreditNote>>
      try {
        res = await recordSupplierFreightCreditNote({
          poId,
          purchaseInvoiceId: creditedBillId,
          amountForeign: amt,
          reason: reason.trim() || undefined,
          creditNoteNumber: creditNoteNumber.trim() || undefined,
          requestId,
          ...(tickedHere.length > 0 ? { pieceIds: tickedHere } : {}),
          ...(somethingElse && mustConfirm ? { notForClosedUnits: true } : {}),
        })
      } catch {
        setBusyId(null)
        setError('No answer came back, so it is not known whether this was saved. Try again here: the same request is never applied twice.')
        return
      }
      setBusyId(null)
      if (res.needsConfirmation) {
        setQuestion(res.error ?? 'Confirm that this credit note is not for the closed units.')
        setSomethingElse(false)
        // The page may not know about units the server says are waiting.
        router.refresh()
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

  function post(id: string, confirmedStillOverBilled?: number) {
    setError('')
    setBusyId(id)
    startTransition(async () => {
      const res = await postSupplierCreditNote(id, confirmedStillOverBilled === undefined ? {} : { confirmedStillOverBilled })
      setBusyId(null)
      if (res.needsConfirmation && res.stillOverBilled !== undefined) {
        setPostQuestion({ id, text: res.error ?? '', stillOverBilled: res.stillOverBilled })
        return
      }
      setPostQuestion(null)
      if (!res.success) {
        setError(res.error ?? 'Failed to post the credit note.')
        return
      }
      router.refresh()
    })
  }

  /** Without an amount this only asks what would change; with the amount the person saw, it does it. */
  function recalculate(id: string, confirmedAmount?: number) {
    setError('')
    setBusyId(id)
    startTransition(async () => {
      const res = await recalculateReturnCreditNote(poId, id, confirmedAmount === undefined ? {} : { confirmedAmount })
      setBusyId(null)
      if (!res.success || confirmedAmount !== undefined) {
        setRecalculating(null)
        if (!res.success) setError(res.error ?? 'Failed to recalculate the credit note.')
        router.refresh()
        return
      }
      setRecalculating(res.plan ? { id, plan: res.plan } : null)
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
          <Button size="sm" variant="outline" onClick={openRecord}>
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
            <div key={cn.id} className="px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="font-medium truncate">{cn.creditNoteNumber ?? cn.reference ?? 'Credit note'}</span>
                <StatusBadge domain="supplierCreditNote" status={cn.status} size="sm" />
                {cn.reason && <span className="text-muted-foreground truncate">· {cn.reason}</span>}
                {cn.isReturnGenerated && <span className="text-xs text-muted-foreground shrink-0">From a supplier return</span>}
                {cn.isForClosedUnits && <span className="text-xs text-muted-foreground shrink-0">{cn.isDraftedByClosing ? 'For closed units. To remove it, undo the closing.' : 'Linked to closed units.'}</span>}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-3 ml-auto">
                <span className="font-medium tabular-nums">{currency} {cn.amountForeign.toFixed(2)}</span>
                {cn.status === 'DRAFT' && (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => post(cn.id)}>
                    {busyId === cn.id && !discarding && !recalculating ? 'Posting…' : 'Post'}
                  </Button>
                )}
                {cn.status === 'DRAFT' && cn.isReturnGenerated && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    aria-label={`Recalculate draft credit note ${cn.creditNoteNumber ?? cn.reference ?? ''} of ${currency} ${cn.amountForeign.toFixed(2)}`}
                    onClick={() => recalculate(cn.id)}
                  >
                    Recalculate
                  </Button>
                )}
                {cn.status === 'DRAFT' && !cn.isReturnGenerated && !cn.isDraftedByClosing && (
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
        open={recalculating !== null}
        onOpenChange={(o) => { if (!o) setRecalculating(null) }}
        title="Recalculate draft credit note"
        description={recalculating && <p>{recalculating.plan.message}</p>}
        confirmLabel={recalculating?.plan.unchanged ? 'Close' : recalculating?.plan.newAmount === 0 ? 'Remove draft' : 'Change draft'}
        destructive={recalculating?.plan.newAmount === 0}
        pending={pending}
        onConfirm={() => {
          if (recalculating!.plan.unchanged) setRecalculating(null)
          else recalculate(recalculating!.id, recalculating!.plan.newAmount)
        }}
      />

      <ConfirmDialog
        open={postQuestion !== null}
        onOpenChange={(o) => { if (!o) setPostQuestion(null) }}
        title="This credit is more than expected"
        description={postQuestion && <p>{postQuestion.text}</p>}
        confirmLabel="Post anyway"
        pending={pending}
        onConfirm={() => post(postQuestion!.id, postQuestion!.stillOverBilled)}
      />

      <ConfirmDialog
        open={discarding !== null}
        onOpenChange={(o) => { if (!o) setDiscarding(null) }}
        title="Discard draft credit note"
        description={discarding && (
          <p>
            Discard the draft credit note {discarding.creditNoteNumber ?? discarding.reference ?? ''} of {currency} {discarding.amountForeign.toFixed(2)}{discarding.reason ? ` (${discarding.reason})` : ''}?
            It is removed from this purchase order and cannot be restored.{discarding.isForClosedUnits ? ' The closed units linked to it then have no credit note.' : ''}
          </p>
        )}
        confirmLabel="Discard draft"
        destructive
        pending={pending}
        onConfirm={() => discard(discarding!.id)}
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
                <select id="cn-bill" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={creditedBillId} disabled={pending} onChange={(e) => chooseBill(e.target.value)}>
                  <option value="">Choose a bill</option>
                  {bills.map((bill) => <option key={bill.id} value={bill.id}>{bill.label}</option>)}
                </select>
              </div>
            )}
            {billPieces.length > 0 && (
              <WaitingUnitTicks pieces={billPieces} ticked={tickedHere} disabled={pending} money={(n) => `${currency} ${n.toFixed(2)}`} onChange={(ids) => { setTicked(ids); setSomethingElse(false); setError('') }} />
            )}
            {question && <p role="alert" className="rounded-md bg-muted/50 p-2 text-sm" data-testid="credit-question">{question}</p>}
            {mustConfirm && (
              <label className="flex cursor-pointer items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5" checked={somethingElse} disabled={pending} onChange={(e) => setSomethingElse(e.target.checked)} />
                <span>This credit note is for something else</span>
              </label>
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
            <Button onClick={submitRecord} disabled={pending || (mustConfirm && !somethingElse)}>{busyId === 'record' ? 'Recording…' : 'Record (draft)'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
