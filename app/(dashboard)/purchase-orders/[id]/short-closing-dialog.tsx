'use client'

/**
 * Closing missing units of one order line on the order page: the line menu, the dialog, the closed units under the product with their
 * Undo, and the undo confirmation. Each dialog makes one request id when it opens and keeps it, so trying again after a lost answer
 * cannot close or reopen anything twice.
 */
import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, MoreHorizontal } from 'lucide-react'
import {
  closePoShortUnits,
  previewPoShortClosing,
  undoPoShortClosing,
  type PoShortClosingRow,
} from '@/app/actions/po-short-closing'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { PoShortResolutionValue } from '@/lib/domain/purchasing/po-line-short-closing'
import type { ShortClosingPreview } from '@/lib/domain/purchasing/po-line-short-preview'

/** The line as it was shown when the dialog was opened. */
export type ShortClosingTarget = { lineId: string; sku: string; missing: number; ordered: number }

const LOST_ANSWER = 'No answer came back, so it is not known whether this was saved. Try again here: the same request is never applied twice.'

const units = (qty: number) => `${qty} ${qty === 1 ? 'unit' : 'units'}`

export function ShortClosingLineMenu({ sku, onClose }: { sku: string; onClose: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="sm" className="h-6 w-6 p-0" aria-label={`Actions for ${sku}`} />}>
        <MoreHorizontal className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-52">
        <DropdownMenuItem onClick={onClose}>Close missing units</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function closedText(row: PoShortClosingRow): string {
  // Units the supplier never billed are neither refunded nor written off.
  if (row.billedQty <= 0) return `${row.qty} closed: not billed`
  if (row.resolution === 'WRITTEN_OFF') return `${row.qty} closed: written off`
  const parts = row.notDrafted.map((bill) => `no credit note drafted for bill ${bill.billNumber} (${bill.why === 'covered' ? 'its credit notes already cover it' : 'it shows no value for these units'})`)
  if (row.credit === 'posted') parts.unshift('credit note posted')
  if (row.credit === 'draft') parts.unshift('waiting for credit note')
  return `${row.qty} closed: supplier refund${parts.length ? `, ${parts.join(', ')}` : ''}`
}

export function ClosedUnitsNotes({ rows, canUndo, onUndo }: { rows: PoShortClosingRow[]; canUndo: boolean; onUndo: (row: PoShortClosingRow) => void }) {
  return (
    <>
      {rows.map((row) => (
        <p key={row.id} className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="po-line-closed-units">
          <span>{closedText(row)}</span>
          {canUndo && row.canUndo && (
            <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={() => onUndo(row)}>Undo</button>
          )}
        </p>
      ))}
    </>
  )
}

type PreviewState = { key: string; preview?: ShortClosingPreview; error?: string }

export function ShortClosingDialog({
  target, writeOffProblem, writeOffReasonMissing, money, baseMoney, onCancel, onDone,
}: {
  target: ShortClosingTarget
  writeOffProblem: string | null
  writeOffReasonMissing: boolean
  money: (amount: number) => string
  baseMoney: (amount: number) => string
  /** `stale`: something was refused, so the page behind may be out of date. */
  onCancel: (stale: boolean) => void
  onDone: (result: { notice: string; warnings: string[] }) => void
}) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [qtyText, setQtyText] = useState(String(target.missing))
  const [resolution, setResolution] = useState<PoShortResolutionValue | null>(null)
  const [note, setNote] = useState('')
  const [state, setState] = useState<PreviewState | null>(null)
  const [error, setError] = useState('')
  const [isPending, startTransition] = useTransition()

  const qty = Number(qtyText)
  const validQty = qtyText.trim() !== '' && Number.isFinite(qty) && qty > 0 && Math.abs(qty * 10_000 - Math.round(qty * 10_000)) < 1e-6 && qty <= target.missing
  const key = resolution && validQty ? `${resolution}:${qty}` : null

  useEffect(() => {
    if (!key || !resolution) return
    let stale = false
    const timer = setTimeout(async () => {
      try {
        const result = await previewPoShortClosing({ poLineId: target.lineId, qty, resolution })
        if (!stale) setState(result.success ? { key, preview: result.preview } : { key, error: result.error })
      } catch {
        if (!stale) setState({ key, error: 'What this would do could not be read. Close this and try again.' })
      }
    }, 250)
    return () => { stale = true; clearTimeout(timer) }
  }, [key, qty, resolution, target.lineId])

  const current = state && state.key === key ? state : null
  const preview = current?.preview
  const changed = preview && Math.abs(preview.missing - target.missing) > 0.00001
  const ready = Boolean(preview) && !changed

  function confirm() {
    if (!resolution || !ready || !preview) return
    setError('')
    startTransition(async () => {
      try {
        const result = await closePoShortUnits({ requestId, poLineId: target.lineId, qty, expectedMissing: target.missing, resolution, note, shown: preview.shown })
        if (result.success) onDone({ notice: result.notice, warnings: result.warnings })
        else setError(result.error)
      } catch {
        setError(LOST_ANSWER)
      }
    })
  }

  const choice = (value: PoShortResolutionValue, title: string, help: string, disabled?: string | null) => (
    <label className={`flex items-start gap-2 rounded-md border p-2 ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <input
        type="radio"
        name="short-closing-resolution"
        className="mt-1"
        value={value}
        checked={resolution === value}
        disabled={Boolean(disabled) || isPending}
        onChange={() => { setResolution(value); setError('') }}
        aria-label={title}
      />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">{help}</span>
        {disabled && <span className="block text-xs text-amber-700 dark:text-amber-400">{disabled}{writeOffReasonMissing && ' Choose a write-off reason under Settings, Inventory.'}</span>}
      </span>
    </label>
  )

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Close missing units of {target.sku}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p>{target.missing} of {target.ordered} {target.missing === 1 ? 'has' : 'have'} not arrived. If they are still coming, leave the order open.</p>
          <div className="space-y-1">
            <Label htmlFor="short-closing-qty">Units to close</Label>
            <Input id="short-closing-qty" type="number" inputMode="decimal" min={0} max={target.missing} step="any" className="w-32" value={qtyText} disabled={isPending} onChange={(e) => { setQtyText(e.target.value); setError('') }} />
            {!validQty && <p className="text-xs text-destructive">Enter a quantity above zero and no more than {target.missing}, with at most 4 decimal places.</p>}
          </div>
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">What happens to them</legend>
            {choice('SUPPLIER_REFUND', 'Supplier refund', 'The supplier will credit these units.')}
            {choice('WRITTEN_OFF', 'Written off', 'No refund is coming. The goods value goes to the write-off account. Freight stays on the units that arrived.', writeOffProblem)}
          </fieldset>
          <div className="space-y-1">
            <Label htmlFor="short-closing-note">Note (optional)</Label>
            <Textarea id="short-closing-note" rows={2} value={note} disabled={isPending} onChange={(e) => setNote(e.target.value)} />
          </div>
          {key && !current && <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" />Checking what this will do</p>}
          {current?.error && <p role="alert" className="text-destructive">{current.error}</p>}
          {changed && <p role="alert" className="text-destructive">The number of missing units changed while this was open: {preview.missing} missing now, not {target.missing}. Close this and start again.</p>}
          {preview && !changed && (
            <div className="space-y-1 rounded-md bg-muted/50 p-3" data-testid="short-closing-result">
              {preview.billedQty > 0 ? (
                <p>{units(preview.billedQty)} {preview.billedQty === 1 ? 'was' : 'were'} billed on {preview.billNumbers.join(', ')}.</p>
              ) : (
                <p>Not billed yet, so no credit note or write-off is needed.{preview.stillToBill > 0 ? ` The supplier should bill ${preview.stillToBill}.` : ''}</p>
              )}
              {preview.drafts.map((draft) => <p key={draft.billNumber}>A draft credit note of {money(draft.amountForeign)} will be created for bill {draft.billNumber}.</p>)}
              {preview.writeOff?.posts && <p>{baseMoney(preview.writeOff.amountBase)} will be moved from Stock in Transit to account {preview.writeOff.accountCode}.</p>}
              {preview.hasFreight && <p>The freight and other costs of this order stay on the units that arrived, which may post an adjustment to accounting.</p>}
              {preview.receivesOrder && <p>These are the last units the order was waiting for, so it becomes Received.</p>}
              {preview.trackingNumber && <p>Tracking number on this order: {preview.trackingNumber}. Check that the units are not still on the way.</p>}
              {preview.warnings.map((warning) => <p key={warning} className="text-amber-700 dark:text-amber-400">{warning}</p>)}
            </div>
          )}
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={isPending} onClick={() => onCancel(Boolean(error || current?.error || changed))}>Cancel</Button>
          <Button type="button" disabled={!ready || isPending} onClick={confirm}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {validQty ? `Close ${units(qty)}` : 'Close units'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ShortClosingUndoDialog({ row, sku, onCancel, onDone }: {
  row: PoShortClosingRow
  sku: string
  onCancel: () => void
  onDone: (notice: string, warnings: string[]) => void
}) {
  const router = useRouter()
  const [requestId] = useState(() => crypto.randomUUID())
  const [error, setError] = useState('')
  const [isPending, startTransition] = useTransition()

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (open) return
        onCancel()
        // After a refusal or a lost answer the page may be behind: show what is there now.
        if (error) router.refresh()
      }}
      title={`Undo closing of ${sku}`}
      confirmLabel="Undo closing"
      pending={isPending}
      error={error}
      description={
        <>
          <p>The order will wait for {row.qty === 1 ? 'this unit' : `these ${row.qty} units`} again.</p>
          {row.resolution === 'WRITTEN_OFF' && row.billedQty > 0 && <p>The write-off is reversed.</p>}
          {row.resolution === 'SUPPLIER_REFUND' && row.draftCredits > 0 && <p>{row.draftCredits === 1 ? 'The draft credit note is' : 'The draft credit notes are'} deleted.</p>}
        </>
      }
      onConfirm={() => startTransition(async () => {
        setError('')
        try {
          const result = await undoPoShortClosing({ requestId, closingId: row.id })
          if (result.success) onDone(result.notice, result.warnings)
          else setError(result.error)
        } catch {
          setError(LOST_ANSWER)
        }
      })}
    />
  )
}
