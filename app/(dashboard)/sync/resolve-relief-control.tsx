'use client'

import { useState } from 'react'
import { Loader2, Scale } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { resolveWithheldReliefAction } from '@/app/actions/accounting-journal-confirmation'

export type ReliefJournal = { syncLogId: string; standing?: string; recordedRelief?: number }

/**
 * THE OPERATOR EXIT for a fully refunded order whose Allocated Inventory credit waits on a Group B relief journal that cannot answer by itself (cancelled without
 * proof, a shadow IMS never sent, or no longer on record). An administrator states, with a note, whether that journal posted in the ledger. ONE ANSWER PER JOURNAL: the dialog lists every
 * journal it was given (the one on a row, or each unknown journal of a withheld refund) and the administrator answers each separately. The server stores each decision against its
 * journal and takes it only for a journal in that state.
 */
export function ResolveReliefControl({ journals, onResolved }: { journals: ReliefJournal[]; onResolved?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        title="Resolve relief: say whether this Group B relief journal reached the books, so a withheld full refund's Allocated Inventory credit can be released. Administrators only; logged."
        onClick={() => setOpen(true)}
      >
        <Scale className="h-3 w-3" />
      </Button>
      {open && <ResolveDialog journals={journals} onClose={() => setOpen(false)} onResolved={onResolved} />}
    </>
  )
}

function ResolveDialog({ journals, onClose, onResolved }: { journals: ReliefJournal[]; onClose: () => void; onResolved?: () => void }) {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [answers, setAnswers] = useState<Record<string, 'NOT_POSTED' | 'POSTED' | ''>>({})
  const answered = journals.filter((journal) => answers[journal.syncLogId])

  async function submit() {
    setBusy(true)
    setMessage(null)
    const run = () => resolveWithheldReliefAction({ decisions: answered.map((journal) => ({ syncLogId: journal.syncLogId, outcome: answers[journal.syncLogId] as 'NOT_POSTED' | 'POSTED' })), note: note.trim() })
    try {
      let result = await run()
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await run()
      if (isFreshAuthFailure(result)) setMessage('Your session needs re-verifying to record this.')
      else if (!result.success) setMessage(result.error)
      else if (result.released.length > 0) { setMessage(`Recorded. The Allocated Inventory credit was released.${result.ignored.length > 0 ? ` Not taken: ${result.ignored.map((entry) => `${entry.syncLogId}: ${entry.reason}`).join('; ')}` : ''}`); setDone(true); onResolved?.() }
      else {
        setMessage((result.stillWithheld.length > 0 ? `Recorded, but still withheld: ${result.stillWithheld.map((entry) => entry.reason).join('; ')}` : 'Recorded. No fully refunded order is withheld on it right now; the decision is kept against the journal, logged, and applied if one is.') + (result.ignored.length > 0 ? ` Not taken: ${result.ignored.map((entry) => `${entry.syncLogId}: ${entry.reason}`).join('; ')}` : ''))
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
              Open the ledger and check each journal listed below. If a journal is <strong>not</strong> there, its relief is £0
              and IMS credits the whole open A2 amount for the shipments that name it. If it <strong>is</strong> there, IMS nets the relief recorded against the shipment. Answer each journal on its own. The answer is kept against the journal and cannot be reversed here: a contradicting second answer is refused, and a later ledger fact that contradicts it is raised as an error. A wrong answer moves real money (a credit that
              is raised twice, or relief that stays stranded), so check first. Every other journal of the order must still read confirmed; the credit is raised once. This is logged against
              your account and the order.
            </p>
            {journals.map((journal) => (
              <div key={journal.syncLogId} className="space-y-1 rounded border p-2 text-xs">
                <p className="font-mono">{journal.syncLogId}{journal.standing ? ` (${journal.standing}${journal.recordedRelief != null ? `, relief recorded £${journal.recordedRelief.toFixed(2)}` : ''})` : ''}</p>
                <select
                  aria-label={`Did journal ${journal.syncLogId} post`}
                  className="w-full rounded border bg-background p-1"
                  value={answers[journal.syncLogId] ?? ''}
                  onChange={(e) => setAnswers((current) => ({ ...current, [journal.syncLogId]: e.target.value as 'NOT_POSTED' | 'POSTED' | '' }))}
                  disabled={busy || done}
                >
                  <option value="">Not decided</option>
                  <option value="NOT_POSTED">It did not post (relief £0)</option>
                  <option value="POSTED">It posted (net the recorded relief)</option>
                </select>
              </div>
            ))}
            <div className="space-y-1">
              <Label htmlFor="resolve-relief-note" className="text-xs">What you checked (required)</Label>
              <Input id="resolve-relief-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. no Group B journal for that day in the Xero org" />
            </div>
            {message && <p className="text-xs">{message}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{done ? 'Close' : 'Cancel'}</Button>
            <Button size="sm" onClick={submit} disabled={busy || done || note.trim().length < 10 || answered.length === 0}>
              {busy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
              Record decision
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
