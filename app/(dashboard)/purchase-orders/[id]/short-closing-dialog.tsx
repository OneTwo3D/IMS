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
  linkOrDraftPoShortCredit,
  previewPoShortClosing,
  undoPoShortClosing,
  type PoShortClosingRow,
  type PoShortLinkableNote,
  type PoShortWaitingPiece,
} from '@/app/actions/po-short-closing'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { PoShortResolutionValue } from '@/lib/domain/purchasing/po-line-short-closing'
import { shortCreditLinkStart } from '@/lib/domain/purchasing/short-credit-link-start'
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

function NoteChoice({ name, label, checked, disabled, onChoose }: { name: string; label: string; checked: boolean; disabled: boolean; onChoose: () => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2">
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onChoose} />
      <span>{label}</span>
    </label>
  )
}

function closedText(row: PoShortClosingRow): string {
  // Units the supplier never billed are neither refunded nor written off.
  if (row.billedQty <= 0) return `${row.qty} closed: not billed`
  if (row.resolution === 'WRITTEN_OFF') return `${row.qty} closed: written off`
  const why = { covered: 'its credit notes already cover it', part_covered: 'its credit notes cover all but part of it', no_value: 'it shows no value for these units' }
  const tail = row.notDrafted.map((bill) => `no credit note drafted for bill ${bill.billNumber} (${why[bill.why]})`)
  if (row.credit === 'draft') tail.unshift(row.noteByHand ? 'credit note entered, not posted yet' : 'waiting for credit note')
  if (row.credit === 'posted') tail.unshift('credit note posted')
  const text = `${row.qty} closed: supplier refund${tail.length ? `, ${tail.join(', ')}` : ''}`
  return row.waitingForNote ? `${text}. Waiting for a credit note` : text
}

export function ClosedUnitsNotes({ rows, waiting, notes, canUndo, canLink, onUndo, onLink }: {
  rows: PoShortClosingRow[]
  waiting: PoShortWaitingPiece[]
  notes: PoShortLinkableNote[]
  canUndo: boolean
  canLink: boolean
  onUndo: (row: PoShortClosingRow) => void
  onLink: (row: PoShortClosingRow) => void
}) {
  return (
    <>
      {rows.map((row) => (
        <p key={row.id} className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="po-line-closed-units">
          <span>{closedText(row)}</span>
          {canLink && (row.waitingForNote || row.notDrafted.some((bill) => bill.why !== 'no_value') || shortCreditLinkStart(row.id, waiting, notes)) && (
            <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={() => onLink(row)}>
              {shortCreditLinkStart(row.id, waiting, notes)?.draftsOnly ? 'Link credit note' : 'Link or draft credit note'}
            </button>
          )}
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
  // Per bill id: the credit note already on the order that is for these units.
  const [linked, setLinked] = useState<Record<string, string>>({})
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
  const chosen = (preview?.linkable ?? []).flatMap((bill) => (bill.notes.some((n) => n.id === linked[bill.billId]) ? [{ bill: bill.billId, id: linked[bill.billId]! }] : []))

  function confirm() {
    if (!resolution || !ready || !preview) return
    setError('')
    startTransition(async () => {
      try {
        const result = await closePoShortUnits({ requestId, poLineId: target.lineId, qty, expectedMissing: target.missing, resolution, note, shown: preview.shown, linkCreditNoteIds: chosen.map((c) => c.id) })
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
              {preview.drafts.filter((draft) => !chosen.some((c) => c.bill === draft.billId)).map((draft) => <p key={draft.billId}>A draft credit note of {money(draft.amountForeign)} will be created for bill {draft.billNumber}.</p>)}
              {preview.writeOff?.posts && <p>{baseMoney(preview.writeOff.amountBase)} will be moved from Stock in Transit to account {preview.writeOff.accountCode}.</p>}
              {preview.hasFreight && <p>The freight and other costs of this order stay on the units that arrived, which may post an adjustment to accounting.</p>}
              {preview.receivesOrder && <p>These are the last units the order was waiting for, so it becomes Received.</p>}
              {preview.trackingNumber && <p>Tracking number on this order: {preview.trackingNumber}. Check that the units are not still on the way.</p>}
              {preview.warnings.map((warning) => <p key={warning} className="text-amber-700 dark:text-amber-400">{warning}</p>)}
            </div>
          )}
          {!changed && preview?.linkable.map((bill) => (
            <fieldset key={bill.billId} className="space-y-1">
              <legend className="mb-1 font-medium">Is one of these credit notes for the missing units?</legend>
              <p className="text-xs text-muted-foreground">On bill {bill.billNumber}. These units come to {money(bill.gross)}.</p>
              <NoteChoice name={`short-closing-note-${bill.billId}`} label="No, draft a new credit note" checked={!linked[bill.billId]} disabled={isPending} onChoose={() => { setLinked((before) => ({ ...before, [bill.billId]: '' })); setError('') }} />
              {bill.notes.map((entered) => (
                <NoteChoice
                  key={entered.id}
                  name={`short-closing-note-${bill.billId}`}
                  label={`${entered.label}, ${money(entered.amount)}, ${entered.posted ? 'posted' : 'draft'}`}
                  checked={linked[bill.billId] === entered.id}
                  disabled={isPending}
                  onChoose={() => { setLinked((before) => ({ ...before, [bill.billId]: entered.id })); setError('') }}
                />
              ))}
              {bill.notes.filter((n) => n.posted && linked[bill.billId] === n.id).map((n) => (
                <div key={n.id} className="text-xs text-amber-700 dark:text-amber-400">
                  <p>That credit note is posted, so this closing cannot be undone afterwards.</p>
                  {n.warning && <p>{n.warning}</p>}
                </div>
              ))}
            </fieldset>
          ))}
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
          {row.noteByHand && <p>The credit note that was entered is kept and no longer linked to these units.</p>}
          {row.sharedWith.length > 0 && <p>That credit note also covers closed units of {row.sharedWith.join(', ')}. It is unlinked from those too, so they wait for a credit note again.</p>}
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

/** The waiting units of one bill: tick those the credit note is for. Shared by "Record credit note" and "Link or draft credit note". */
export function WaitingUnitTicks({ pieces, ticked, disabled, money, onChange }: {
  pieces: PoShortWaitingPiece[]
  ticked: string[]
  disabled: boolean
  money: (amount: number) => string
  onChange: (ids: string[]) => void
}) {
  const sum = pieces.filter((piece) => ticked.includes(piece.id)).reduce((total, piece) => total + piece.gross, 0)
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1 text-sm font-medium">Closed units waiting for a supplier credit</legend>
      {pieces.map((piece) => (
        <label key={piece.id} className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={ticked.includes(piece.id)}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked ? [...ticked, piece.id] : ticked.filter((id) => id !== piece.id))}
          />
          <span>{piece.qty} x {piece.sku}, {money(piece.gross)}{piece.hasDraft ? ' (replaces the draft made for them)' : ''}</span>
        </label>
      ))}
      {ticked.length > 0 && <p className="text-xs text-muted-foreground">Ticked units come to {money(Math.round(sum * 10_000) / 10_000)}.</p>}
    </fieldset>
  )
}

export function ShortCreditLinkDialog({ poId, row, waiting, notes, money, onCancel, onDone }: {
  poId: string
  row: PoShortClosingRow
  waiting: PoShortWaitingPiece[]
  notes: PoShortLinkableNote[]
  money: (amount: number) => string
  /** `stale`: something was refused, so the page behind may be out of date. */
  onCancel: (stale: boolean) => void
  onDone: (notice: string, warnings: string[]) => void
}) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [error, setError] = useState('')
  const [isPending, startTransition] = useTransition()
  // This closing's waiting units, one bill at a time.
  const start = shortCreditLinkStart(row.id, waiting, notes)
  const billPieces = start?.pieces ?? []
  const first = billPieces.find((piece) => piece.billId === start?.billId)
  const [ticked, setTicked] = useState<string[]>(() => start?.ticked ?? [])
  const [noteId, setNoteId] = useState('')
  const billNotes = notes.filter((entered) => entered.billId === first?.billId)
  const replacesDraft = billPieces.some((piece) => ticked.includes(piece.id) && piece.hasDraft)
  const ready = Boolean(first) && ticked.length > 0 && (noteId !== '' || !replacesDraft)

  function confirm() {
    if (!first || !ready) return
    setError('')
    startTransition(async () => {
      try {
        const result = await linkOrDraftPoShortCredit({ requestId, poId, billId: first.billId, pieceIds: ticked, creditNoteId: noteId || null })
        if (result.success) onDone(result.notice, result.warnings)
        else setError(result.error)
      } catch {
        setError(LOST_ANSWER)
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-h-[90vh] max-w-lg overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{start?.draftsOnly ? 'Link credit note' : 'Link or draft credit note'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {first ? (
            <>
              <p>Bill {first.billNumber}.</p>
              <WaitingUnitTicks pieces={billPieces} ticked={ticked} disabled={isPending} money={money} onChange={(ids) => { setTicked(ids); setError('') }} />
              <fieldset className="space-y-1">
                <legend className="mb-1 font-medium">Credit note</legend>
                {!start?.draftsOnly && <NoteChoice name="short-credit-link" label="Draft a new credit note" checked={noteId === ''} disabled={isPending} onChoose={() => { setNoteId(''); setError('') }} />}
                {billNotes.map((entered) => (
                  <NoteChoice key={entered.id} name="short-credit-link" label={`${entered.label}, ${money(entered.amount)}, ${entered.status.toLowerCase()}`} checked={noteId === entered.id} disabled={isPending} onChoose={() => { setNoteId(entered.id); setError('') }} />
                ))}
              </fieldset>
              {replacesDraft && <p className="text-xs text-muted-foreground">{noteId
                ? 'The draft credit note IMS made for the ticked units is deleted, and the chosen one takes its place.'
                : 'Ticked units already have a draft IMS made. Choose the credit note to use instead of it: that draft is deleted.'}</p>}
              {billNotes.some((entered) => entered.id === noteId && entered.status === 'POSTED') && <p className="text-xs text-amber-700 dark:text-amber-400">That credit note is posted, so the closing cannot be undone afterwards.</p>}
            </>
          ) : (
            <p>Nothing is waiting any more. Close this and reload the page.</p>
          )}
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={isPending} onClick={() => onCancel(Boolean(error))}>Cancel</Button>
          <Button type="button" disabled={!ready || isPending} onClick={confirm}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {noteId || start?.draftsOnly ? 'Link credit note' : 'Draft credit note'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
