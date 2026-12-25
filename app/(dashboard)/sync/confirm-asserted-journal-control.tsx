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
import { confirmJournalVerifiedInLedgerAction, retryWithheldRefundReleaseAction } from '@/app/actions/accounting-journal-confirmation'
import { ResolveReliefControl, type ReliefJournal } from './resolve-relief-control'
import type { ObservedSyncRow } from '@/lib/domain/accounting/journal-verified-in-ledger'

/**
 * The audited "verified in ledger" action ("Confirm in Xero" / "Confirm in ledger"). Mounted on a journal row an operator settled as posted (an
 * UNEARNED_REV_REVERSAL, an A2 / Group B batch journal, an Allocated Inventory or COGS reversal) and on an unfinished journal of a retired
 * connector (`needsDocumentNumber`: it has no document yet, so the operator enters the one the ledger shows). `observed` is the row as this
 * page shows it: the server refuses if it has moved. The dialog is a separate component mounted while open (useStepUpReauth needs a session
 * provider; see SettleSyncRowControl).
 */
export function ConfirmAssertedJournalControl({ syncLogId, observed, needsDocumentNumber = false, onConfirmed }: {
  syncLogId: string
  observed: ObservedSyncRow
  needsDocumentNumber?: boolean
  onConfirmed: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        title="Confirm in Xero: you opened this journal in Xero and it carries the amount IMS queued. Counts the journal as checked in the ledger, and releases a refund's withheld reversal and the daily-batch hold-out."
        onClick={() => setOpen(true)}
      >
        <CheckCheck className="h-3 w-3" />
      </Button>
      {open && <ConfirmDialog syncLogId={syncLogId} observed={observed} needsDocumentNumber={needsDocumentNumber} onClose={() => setOpen(false)} onConfirmed={onConfirmed} />}
    </>
  )
}

function ConfirmDialog({ syncLogId, observed, needsDocumentNumber, onClose, onConfirmed }: { syncLogId: string; observed: ObservedSyncRow; needsDocumentNumber: boolean; onClose: () => void; onConfirmed: () => void }) {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [documentNumber, setDocumentNumber] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [withheld, setWithheld] = useState<Array<{ orderId: string; reason: string; journals: ReliefJournal[] }>>([])
  const [retryNote, setRetryNote] = useState<string | null>(null)

  async function retryRelease(orderId: string) {
    setBusy(true)
    setRetryNote(null)
    const run = () => retryWithheldRefundReleaseAction({ orderId })
    try {
      let result = await run()
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await run()
      if (isFreshAuthFailure(result)) setRetryNote('Your session needs re-verifying to retry.')
      else if (!result.success) setRetryNote(result.error)
      else if (result.released.length > 0) { setRetryNote('Released: the Allocated Inventory credit was queued.'); setWithheld((current) => current.filter((entry) => entry.orderId !== orderId)); onConfirmed() }
      else setRetryNote(result.stillWithheld.length > 0 ? `Still withheld: ${result.stillWithheld.map((entry) => entry.reason).join('; ')}` : 'Nothing withheld was found for this order.')
    } catch {
      setRetryNote('The server did not return a result. Reload and check the order before trying again.')
    } finally {
      setBusy(false)
    }
  }

  async function submit() {
    setBusy(true)
    setError(null)
    const run = () => confirmJournalVerifiedInLedgerAction({ syncLogId, observed, amount: amount.trim(), documentNumber: documentNumber.trim() || null, note: note.trim() || null })
    try {
      let result = await run()
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await run()
      if (isFreshAuthFailure(result)) {
        setError('Your session needs re-verifying to record this.')
      } else if (result.success) {
        const parts = [result.alreadyConfirmed ? 'Already confirmed.' : 'Confirmed.']
        if (result.releasedUnearned.length > 0) parts.push(`Released ${result.releasedUnearned.length} parked unearned revenue reversal(s): ${result.releasedUnearned.map((entry) => `£${entry.amount.toFixed(2)}`).join(', ')}.`)
        if (result.notice) parts.push(`${result.notice}.`)
        if (result.releasedAllocation.length > 0) parts.push(`Raised the Allocated Inventory credit for ${result.releasedAllocation.length} fully refunded order(s).`)
        if (result.stillWithheld.length > 0) {
          parts.push('A fully refunded order is still withheld (listed below). A journal that is queued or only asserted releases it automatically once it is confirmed or has posted (the Retry release button below re-checks it now); a Group B relief journal in an unknown state does not, and an administrator resolves it with the scale button.')
          setWithheld(result.stillWithheld.map((entry) => ({ orderId: entry.orderId, reason: entry.reason, journals: [...new Map((entry.operatorExit ?? []).map((exit) => [exit.journalId, { syncLogId: exit.journalId, standing: exit.standing, recordedRelief: exit.recordedRelief }])).values()] })))
        }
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
              {needsDocumentNumber
                ? 'This journal never posted from IMS: its connector is retired. IMS did not read the journal in the ledger.'
                : 'An operator settled this journal as posted by typing in a document id. IMS did not read the journal.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">
              Open the journal in Xero and enter the total it debits. It must equal the figure IMS queued
              (otherwise it is refused: reconcile the journal first). This is your confirmation and is logged against your account. IMS then
              counts the journal as checked in the ledger: it releases the unearned revenue reversal a refund parked on it, raises the Allocated
              Inventory credit a fully refunded order withheld, lets the accounting of a refund finish, and lets the daily batch resume the order.
            </p>
            {needsDocumentNumber && (
              <div className="space-y-1">
                <Label htmlFor="confirm-journal-document" className="text-xs">Document number in Xero</Label>
                <Input id="confirm-journal-document" value={documentNumber} onChange={(e) => setDocumentNumber(e.target.value)} placeholder="e.g. the manual journal number" />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="confirm-journal-amount" className="text-xs">Total debit in Xero</Label>
              <Input id="confirm-journal-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-journal-note" className="text-xs">What you checked (optional)</Label>
              <Input id="confirm-journal-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. manual journal 123 in the Xero org" />
            </div>
            {error && <p className="text-xs text-destructive">{error}</p>}
            {done && <p className="text-xs font-medium">{done}</p>}
            {withheld.map((entry) => (
              <div key={entry.orderId} className="space-y-1 rounded border p-2 text-xs">
                <p>{entry.reason}</p>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => retryRelease(entry.orderId)} disabled={busy}>Retry release</Button>
                  {entry.journals.length > 0 && <ResolveReliefControl journals={entry.journals} onResolved={onConfirmed} />}
                </div>
              </div>
            ))}
            {retryNote && <p className="text-xs">{retryNote}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{done ? 'Close' : 'Cancel'}</Button>
            <Button size="sm" onClick={submit} disabled={busy || !!done || amount.trim().length === 0 || (needsDocumentNumber && documentNumber.trim().length === 0)}>
              {busy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
