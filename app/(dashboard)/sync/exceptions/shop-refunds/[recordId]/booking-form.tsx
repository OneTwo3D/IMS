'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { bookPrestartRefundAction, type BookPrestartRefundActionResult } from '@/app/actions/prestart-refunds'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import type { PrestartBookingForm, PrestartLineAnswer } from '@/lib/domain/prestart-refunds/booking'

type Line = PrestartBookingForm['lines'][number]
type ItemState = { sku: string; warehouseId: string; quantity: string; unitCost: string }
type LineState = { answer: PrestartLineAnswer | ''; keepOpen: boolean; quantityChecked: boolean; items: ItemState[] }

const ANSWER_LABELS: Record<PrestartLineAnswer, string> = {
  CAME_BACK: 'Came back',
  DID_NOT_COME_BACK: 'Did not come back',
  ALREADY_CORRECTED: 'Already corrected by hand',
  LATER: 'Decide later',
}
const SELECT_CLASS = 'h-8 rounded-lg border border-input bg-background px-2 text-sm'

function answersFor(kind: Line['kind']): PrestartLineAnswer[] {
  if (kind === 'gift_card') return ['DID_NOT_COME_BACK', 'LATER']
  if (kind === 'no_stock') return ['DID_NOT_COME_BACK', 'ALREADY_CORRECTED', 'LATER']
  return ['CAME_BACK', 'DID_NOT_COME_BACK', 'ALREADY_CORRECTED', 'LATER']
}

function initialLine(line: Line, defaultWarehouseId: string | null): LineState {
  const warehouseId = defaultWarehouseId ?? ''
  const items = line.kind === 'unmatched'
    ? [{ sku: '', warehouseId, quantity: String(Number(line.refunded) - Number(line.booked)), unitCost: '' }]
    : line.items.map((item) => ({ sku: '', warehouseId, quantity: item.quantity, unitCost: '' }))
  return { answer: '', keepOpen: false, quantityChecked: false, items }
}

/** Say per line what came back. "Came back" adds the goods to stock; nothing else on this form does. */
export function PrestartRefundBookingForm({ recordId, form }: { recordId: string; form: PrestartBookingForm }) {
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [isPending, startTransition] = useTransition()
  const [token, setToken] = useState(() => crypto.randomUUID())
  const [returnNumber, setReturnNumber] = useState('')
  const [returnDate, setReturnDate] = useState('')
  const [lines, setLines] = useState<Record<string, LineState>>({})
  const [error, setError] = useState('')

  const pending = form.lines.filter((line) => !line.done)
  const stateOf = (line: Line) => lines[line.id] ?? initialLine(line, form.defaultWarehouseId)
  const update = (line: Line, change: Partial<LineState>) => setLines((all) => ({ ...all, [line.id]: { ...(all[line.id] ?? initialLine(line, form.defaultWarehouseId)), ...change } }))
  const updateItem = (line: Line, index: number, change: Partial<ItemState>) =>
    update(line, { items: stateOf(line).items.map((item, at) => (at === index ? { ...item, ...change } : item)) })
  const complete = pending.every((line) => stateOf(line).answer !== '')

  function save() {
    setError('')
    const input = {
      recordId,
      token,
      externalReturnNumber: returnNumber,
      returnDate,
      lines: pending.map((line) => {
        const state = stateOf(line)
        const answer = state.answer as PrestartLineAnswer
        return {
          lineId: line.id,
          answer,
          keepOpen: state.keepOpen,
          quantityChecked: state.quantityChecked,
          items: answer === 'CAME_BACK' ? state.items.map((item, index) => ({ ...item, productId: line.items[index]?.productId })) : undefined,
        }
      }),
    }
    startTransition(async () => {
      let result: BookPrestartRefundActionResult = await bookPrestartRefundAction(input)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await bookPrestartRefundAction(input)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to save this.')
      if (!('success' in result) || result.success !== true) return setError(('error' in result && result.error) || 'Nothing was saved.')
      setToken(crypto.randomUUID())
      setLines({})
      router.refresh()
    })
  }

  return (
    <div className="space-y-4">
      {!form.imsIsMaster && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">Qoblex books the return first. Book it there, then copy it here: its number, its date and the warehouse it went into.</p>
          <div className="flex flex-wrap gap-3">
            <Label className="flex flex-col items-start gap-1 text-xs">Qoblex return number<Input value={returnNumber} maxLength={64} onChange={(event) => setReturnNumber(event.target.value)} /></Label>
            <Label className="flex flex-col items-start gap-1 text-xs">Date of the Qoblex return<Input type="date" value={returnDate} onChange={(event) => setReturnDate(event.target.value)} /></Label>
          </div>
        </div>
      )}
      {form.lines.map((line) => {
        const state = stateOf(line)
        return (
          <div key={line.id} className="space-y-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">{line.label}</span>
              <span className="text-xs text-muted-foreground">{`Refunded ${line.refunded}, ordered ${line.ordered ?? 'not known'}, booked ${line.booked}`}</span>
            </div>
            {line.done ? <p className="text-sm">Booked.</p> : (
              <>
                <select className={SELECT_CLASS} aria-label={`What happened to ${line.label}`} value={state.answer} onChange={(event) => update(line, { answer: event.target.value as LineState['answer'] })}>
                  <option value="">Choose what happened</option>
                  {answersFor(line.kind).map((answer) => <option key={answer} value={answer}>{ANSWER_LABELS[answer]}</option>)}
                </select>
                {line.kind === 'gift_card' && <p className="text-xs">A gift card is never stock. Check that the card was cancelled.</p>}
                {line.kind === 'no_stock' && <p className="text-xs">This is not a stock item.</p>}
                {state.answer === 'CAME_BACK' && (
                  <>
                    {line.kind === 'kit' && <p className="text-xs">These are the parts of the kit by today&apos;s recipe, which may have changed since the sale. Change the quantities to what came back; 0 leaves a part out.</p>}
                    {line.ordered === null && line.limit !== null && <p className="text-xs">{`Which order line was refunded is not known. The order had ${line.limit} of this product in all, and no more than that can be booked.`}</p>}
                    {line.limit === null && <p className="text-xs">IMS does not know how many the order had. Check the order in the shop before saving.</p>}
                    {line.kind === 'unmatched' && <p className="text-xs">IMS found no product for this line. Enter the SKU of the product that came back, or choose another answer.</p>}
                    {state.items.map((item, index) => {
                      const known = line.items[index]
                      const cost = known && item.warehouseId ? known.costs[item.warehouseId] : null
                      return (
                        <div key={known?.productId ?? 'sku'} className="flex flex-wrap items-end gap-3">
                          {known ? <span className="text-sm">{known.label}</span> : (
                            <Label className="flex flex-col items-start gap-1 text-xs">Product SKU<Input value={item.sku} onChange={(event) => updateItem(line, index, { sku: event.target.value })} /></Label>
                          )}
                          <Label className="flex flex-col items-start gap-1 text-xs">Warehouse
                            <select className={SELECT_CLASS} value={item.warehouseId} onChange={(event) => updateItem(line, index, { warehouseId: event.target.value })}>
                              <option value="">Choose a warehouse</option>
                              {form.warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.label}</option>)}
                            </select>
                          </Label>
                          <Label className="flex w-24 flex-col items-start gap-1 text-xs">Quantity<Input inputMode="decimal" value={item.quantity} onChange={(event) => updateItem(line, index, { quantity: event.target.value })} /></Label>
                          <Label className="flex w-48 flex-col items-start gap-1 text-xs">Unit cost (GBP)
                            <Input inputMode="decimal" value={item.unitCost} placeholder={cost ? `${cost} (average)` : 'average, if IMS has one'} onChange={(event) => updateItem(line, index, { unitCost: event.target.value })} />
                          </Label>
                        </div>
                      )
                    })}
                    <p className="text-xs text-muted-foreground">Leave the unit cost empty to use IMS&apos;s average cost. Enter 0 only if it really cost nothing.</p>
                    {(line.limit === null || line.kind === 'kit') && (
                      <Label className="flex items-center gap-2 text-xs">
                        <input type="checkbox" checked={state.quantityChecked} onChange={(event) => update(line, { quantityChecked: event.target.checked })} />
                        {line.limit === null ? 'I checked the quantity against the order in the shop' : 'More than the recipe gives: I checked it against the order in the shop'}
                      </Label>
                    )}
                    {line.kind !== 'kit' && (
                      <Label className="flex items-center gap-2 text-xs">
                        <input type="checkbox" checked={state.keepOpen} onChange={(event) => update(line, { keepOpen: event.target.checked })} />
                        More of this line is still expected: keep the task open
                      </Label>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        )
      })}
      {form.recentAdditions.length > 0 && (
        <div className="space-y-1">
          <p className="text-sm font-medium">Stock added for these products since the refund</p>
          <p className="text-xs text-muted-foreground">Check this before booking: if the goods were already added by hand, answer &quot;Already corrected by hand&quot;.</p>
          <ul className="text-xs">
            {form.recentAdditions.map((row) => <li key={row.id}>{`${row.date}: ${row.quantity} x ${row.sku} into ${row.warehouse}${row.note ? `, ${row.note}` : ''}`}</li>)}
          </ul>
        </div>
      )}
      {form.reasonProblem
        ? <p className="text-sm text-destructive">{`Goods that came back cannot be booked yet. ${form.reasonProblem} The other answers can be saved.`}</p>
        : <p className="text-xs text-muted-foreground">{`The value goes to account ${form.reasonAccountCode}. No sales order, invoice or credit note is made.`}</p>}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button size="sm" disabled={isPending || !complete} onClick={save}>Save</Button>
      {stepUpDialog}
    </div>
  )
}
