'use client'

import { useState } from 'react'
import { CheckCheck, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { confirmAssertedUnearnedReversalAction } from '@/app/actions/accounting-journal-confirmation'

/**
 * Owner decision C - "Confirm in Xero" for an UNEARNED_REV_REVERSAL an operator settled as posted. Mounted only on those rows. The dialog
 * is a separate component mounted while open (useStepUpReauth needs a session provider; see SettleSyncRowControl).
 */
export function ConfirmAssertedJournalControl({ syncLogId, onConfirmed }: { syncLogId: string; onConfirmed: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        title="Confirm in Xero: you opened this journal in Xero and it carries the unearned revenue amount. Releases a parked refund reversal and the daily-batch hold-out."
        onClick={() => setOpen(true)}
      >
        <CheckCheck className="h-3 w-3" />
      </Button>
      {open && <ConfirmDialog syncLogId={syncLogId} onClose={() => setOpen(false)} onConfirmed={onConfirmed} />}
    </>
  )
}

function ConfirmDialog({ syncLogId, onClose, onConfirmed }: { syncLogId: string; onClose: () => void; onConfirmed: () => void }) {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  async function submit() {
    setBusy(true)
    setError(null)
    const run = () => confirmAssertedUnearnedReversalAction({ syncLogId, amount: amount.trim(), note: note.trim() || null })
    try {
      let result = await run()
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await run()
      if (isFreshAuthFailure(result)) {
        setError('Your session needs re-verifying to record this.')
      } else if (result.success) {
        const parts = [result.alreadyConfirmed ? 'Already confirmed.' : 'Confirmed.']
        if (result.released.length > 0) parts.push(`Released ${result.released.length} parked refund reversal(s): ${result.released.map((entry) => `£${entry.amount.toFixed(2)}`).join(', ')}.`)
        if (result.stillParked.length > 0) parts.push(`Still parked: ${result.stillParked.map((entry) => entry.reason).join('; ')}.`)
        setDone(parts.join(' '))
        onConfirmed()
      } else {
        setError(result.error)
      }
    } catch {
      setError('The server did not return a result. Reload and check the row before trying again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {stepUpDialog}
      <Dialog open onOpenChange={(next) => { if (!next) onClose() }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Confirm journal in Xero</DialogTitle>
            <DialogDescription>
              An operator settled this unearned revenue reversal as posted by typing in a document id. IMS did not read the journal.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">
              Open the journal in Xero and enter the amount it debits to the unearned revenue account. It must equal the figure IMS queued
              (otherwise it is refused: reconcile the journal first). This is your assertion and is logged against your account. It
              releases the unearned revenue reversal a refund parked on this journal (re-checked against the open balance now) and lets the
              daily batch resume the order.
            </p>
            <div className="space-y-1">
              <Label htmlFor="confirm-journal-amount" className="text-xs">Unearned revenue debit in Xero</Label>
              <Input id="confirm-journal-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-journal-note" className="text-xs">What you checked (optional)</Label>
              <Input id="confirm-journal-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. manual journal 123 in the Xero org" />
            </div>
            {error && <p className="text-xs text-destructive">{error}</p>}
            {done && <p className="text-xs font-medium">{done}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{done ? 'Close' : 'Cancel'}</Button>
            <Button size="sm" onClick={submit} disabled={busy || !!done || amount.trim().length === 0}>
              {busy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
