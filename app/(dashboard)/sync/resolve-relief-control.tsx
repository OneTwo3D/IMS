'use client'

import { useState } from 'react'
import { Loader2, Scale } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { resolveWithheldReliefAction } from '@/app/actions/accounting-journal-confirmation'

/**
 * THE OPERATOR EXIT for a fully refunded order whose Allocated Inventory credit waits on a Group B relief journal that cannot answer by itself (cancelled without
 * proof, a shadow IMS never sent, or no longer on record). An administrator states, with a note, whether that journal posted in the ledger. Name the journal
 * (`syncLogId`, mounted on its row) or the order (`orderId`, from a withheld refund's panel). The server honours the answer only for a journal in that state.
 */
export function ResolveReliefControl({ orderId, syncLogId, onResolved }: { orderId?: string; syncLogId?: string; onResolved?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        title="Resolve relief: state whether this Group B relief journal posted in the ledger, so a withheld full refund's Allocated Inventory credit can be released. Administrators only; logged."
        onClick={() => setOpen(true)}
      >
        <Scale className="h-3 w-3" />
      </Button>
      {open && <ResolveDialog orderId={orderId} syncLogId={syncLogId} onClose={() => setOpen(false)} onResolved={onResolved} />}
    </>
  )
}

function ResolveDialog({ orderId, syncLogId, onClose, onResolved }: { orderId?: string; syncLogId?: string; onClose: () => void; onResolved?: () => void }) {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  async function submit(outcome: 'NOT_POSTED' | 'POSTED') {
    setBusy(true)
    setMessage(null)
    const run = () => resolveWithheldReliefAction({ orderId, syncLogId, outcome, note: note.trim() })
    try {
      let result = await run()
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await run()
      if (isFreshAuthFailure(result)) setMessage('Your session needs re-verifying to record this.')
      else if (!result.success) setMessage(result.error)
      else if (result.released.length > 0) { setMessage('Recorded. The Allocated Inventory credit was released.'); setDone(true); onResolved?.() }
      else {
        setMessage(result.stillWithheld.length > 0 ? `Recorded, but still withheld: ${result.stillWithheld.map((entry) => entry.reason).join('; ')}` : 'Nothing was withheld for this order.')
        onResolved?.()
      }
    } catch {
      setMessage('The server did not return a result. Reload and check the order before trying again.')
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
            <DialogTitle>Resolve Group B relief</DialogTitle>
            <DialogDescription>A fully refunded order&apos;s Allocated Inventory credit waits on a relief journal IMS cannot judge by itself.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">
              Open the ledger and check whether the Group B journal that was to relieve Allocated Inventory for these shipments is there. If it is <strong>not</strong>, the relief is £0
              and IMS credits the whole open A2 amount. If it <strong>is</strong>, IMS nets the relief recorded against the shipment. A wrong answer moves real money (a credit that
              is raised twice, or relief that stays stranded), so check first. Every other journal of the order must still read confirmed; the credit is raised once. This is logged against
              your account and the order.
            </p>
            <div className="space-y-1">
              <Label htmlFor="resolve-relief-note" className="text-xs">What you checked (required)</Label>
              <Input id="resolve-relief-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. no Group B journal for that day in the Xero org" />
            </div>
            {message && <p className="text-xs">{message}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{done ? 'Close' : 'Cancel'}</Button>
            <Button variant="outline" size="sm" onClick={() => submit('POSTED')} disabled={busy || done || note.trim().length < 10}>It posted</Button>
            <Button size="sm" onClick={() => submit('NOT_POSTED')} disabled={busy || done || note.trim().length < 10}>
              {busy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              It did not post
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
