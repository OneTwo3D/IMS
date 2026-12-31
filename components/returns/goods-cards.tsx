'use client'

/** The goods of a return case: what is awaited, booking it in, the bookings, "never arrived" and proof of sending. No money. */
import { useRef, useState } from 'react'
import {
  bookReturnGoodsInAction, markNotArrivedAction, recordProofOfSendingAction, resolveReturnCaseQuestionAction,
  reverseReturnReceiptAction, type ReturnCaseActionResult,
} from '@/app/actions/return-cases'
import { useTimeZone } from '@/components/providers/timezone-provider'
import { caseDay, caseTime } from '@/components/returns/format'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import type { ReturnCaseAction } from '@/lib/domain/returns/access'
import type { CaseGoodsIn, GoodsInBooking, GoodsInLine, GoodsInLineProduct } from '@/lib/domain/returns/goods-in-view'
import { ProductIdentity } from '@/components/inventory/product-identity'

type Run = (where: string, call: () => Promise<ReturnCaseActionResult>, done: string, after?: () => void) => void

/**
 * One id per thing asked for: pressing twice, or again after a lost answer, books once. A new one once it has succeeded.
 */
function useRequestIds() {
  const ids = useRef(new Map<string, string>())
  return {
    of: (what: string) => {
      let id = ids.current.get(what)
      if (!id) ids.current.set(what, id = crypto.randomUUID())
      return id
    },
    done: (what: string) => { ids.current.delete(what) },
  }
}

type Draft = { qty?: string; destination?: string; unitCost?: string }
type Pending = { line: GoodsInLine; product: GoodsInLineProduct; qty: string; destination: string; unitCost: string; questions: string[]; overApproved: boolean; zeroCost: boolean }

export function GoodsCards({ caseId, goods, actions, mayAdjustStock, pending, run, problem, errorOf, clearProblem }: {
  caseId: string
  goods: CaseGoodsIn
  actions: ReturnCaseAction[]
  mayAdjustStock: boolean
  pending: boolean
  run: Run
  problem: (where: string) => React.ReactNode
  errorOf: (where: string) => string | null
  /** Forgets a refusal shown for `where`: it was about an earlier attempt. */
  clearProblem: (where: string) => void
}) {
  const timeZone = useTimeZone()
  const requestIds = useRequestIds()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [asking, setAsking] = useState<Pending | null>(null)
  const [taking, setTaking] = useState<GoodsInBooking | null>(null)
  const [gone, setGone] = useState<Record<string, { qty?: string; reason?: string }>>({})
  const [sentOn, setSentOn] = useState('')
  const [invalid, setInvalid] = useState<{ key: string; text: string } | null>(null)
  const can = (action: ReturnCaseAction) => actions.includes(action)
  const lines = goods.lines.filter((line) => line.takesGoods || line.awaited > 0 || line.notArrived > 0 || line.products.some((product) => product.booked.length > 0))
  if (lines.length === 0 && goods.bookings.length === 0 && !can('proof_of_sending') && !goods.openQuestion) return null
  const destinationName = (id: string) => (id === 'SCRAP' ? 'scrap' : goods.destinations.find((entry) => entry.id === id)?.label ?? '')

  const book = (request: Pending) => {
    const what = JSON.stringify(['book', request.line.caseLineId, request.product.productId, request.qty, request.destination, request.unitCost])
    run(`book:${request.line.caseLineId}:${request.product.productId}`, () => bookReturnGoodsInAction(caseId, {
      caseLineId: request.line.caseLineId,
      productId: request.product.productId,
      qty: request.qty,
      destination: request.destination,
      requestId: requestIds.of(what),
      ...(request.unitCost ? { unitCost: request.unitCost } : {}),
      ...(request.overApproved ? { confirmOverApproved: true } : {}),
      ...(request.zeroCost ? { confirmZeroCost: true } : {}),
    }), 'Booked in.', () => {
      requestIds.done(what)
      setAsking(null)
      setDrafts((previous) => ({ ...previous, [`${request.line.caseLineId}:${request.product.productId}`]: {} }))
    })
  }

  /** Checks what was typed, and asks first where the choice cannot be read as routine. */
  const press = (line: GoodsInLine, product: GoodsInLineProduct, draft: Draft, qty: string) => {
    const key = `${line.caseLineId}:${product.productId}`
    const units = Number(qty)
    const refuse = (text: string) => setInvalid({ key, text })
    if (!(units > 0)) return refuse('Enter how many arrived.')
    if (units > product.bookable) return refuse(`Only ${product.bookable} of these were sent and have not come back already.`)
    if (!draft.destination) return refuse('Choose where they go.')
    const overApproved = product.withinApproval !== null && units > product.withinApproval
    if (overApproved && !mayAdjustStock) return refuse('This is more than was approved. Booking it needs the permission to adjust stock.')
    setInvalid(null)
    const unitCost = draft.unitCost?.trim() ?? ''
    const zeroCost = draft.destination !== 'SCRAP' && unitCost !== '' && Number(unitCost) === 0
    const request: Pending = { line, product, qty, destination: draft.destination, unitCost, questions: [], overApproved, zeroCost }
    clearProblem(`book:${key}`)
    if (zeroCost) request.questions.push('A unit cost of 0 puts these goods into stock as worth nothing. Is that right?')
    if (overApproved) request.questions.push(`${units} is more than the ${product.withinApproval} still expected. The extra units are booked in; what is to be refunded does not grow with them.`)
    if (draft.destination === 'SCRAP') request.questions.push(`Scrapped units do not enter stock, and their cost stays in ${line.warranty ? 'the warranty cost account' : 'cost of goods sold'}.`)
    if (request.questions.length > 0) return setAsking(request)
    book(request)
  }

  return (
    <>
      {goods.openQuestion && (
        <div className="space-y-2 rounded-lg border border-amber-500 p-3">
          <p className="font-medium">
            {goods.openQuestion === 'goods_after_closed'
              ? 'Goods arrived after this case was closed. Check what has to happen, for example a refund.'
              : 'Goods arrived that had been recorded as never arriving. Check what has to happen.'}
          </p>
          {can('answer_question') && (
            <>
              {problem('question')}
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run('question', () => resolveReturnCaseQuestionAction(caseId), 'Settled.')}>This has been dealt with</Button>
            </>
          )}
        </div>
      )}

      {goods.problems.length > 0 && (
        <div role="alert" className="space-y-1 rounded-lg border border-destructive p-3 text-sm">
          <p className="font-medium">Accounting needs attention. The stock is booked as shown.</p>
          {goods.problems.map((entry, index) => <p key={index}>{entry.text}</p>)}
        </div>
      )}

      {goods.scheduled.length > 0 && (
        <div className="space-y-1 rounded-lg border p-3 text-sm text-muted-foreground" data-testid="goods-scheduled">
          {goods.scheduled.map((entry, index) => <p key={index}>{entry.text}</p>)}
        </div>
      )}

      <Card>
        <CardHeader><CardTitle>Goods coming back</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm font-medium">Booking goods in does not refund the customer. The refund is a separate step.</p>
          {lines.map((line) => (
            <div key={line.caseLineId} className="space-y-3 border-t pt-3">
              <p className="break-words font-medium">{line.label}</p>
              {line.products.map((product) => {
                const key = `${line.caseLineId}:${product.productId}`
                const draft = drafts[key] ?? {}
                const set = (patch: Draft) => { setInvalid(null); setDrafts((previous) => ({ ...previous, [key]: { ...previous[key], ...patch } })) }
                const qty = draft.qty ?? (product.expected ? String(Math.min(product.expected, product.bookable)) : '')
                const booked = product.booked.map((entry) => `${entry.qty} to ${entry.to}`).join(', ')
                const asksCost = mayAdjustStock && product.costUnknown && draft.destination !== 'SCRAP'
                return (
                  <div key={key} className="space-y-2" data-testid={`goods-${product.sku}`}>
                    {line.products.length > 1 ? <ProductIdentity name={product.name} sku={product.sku} /> : null}
                    <p className="break-words text-sm">
                      {product.expected === null ? '' : `${product.expected} still expected. `}
                      {booked ? `Booked: ${booked}.` : 'Nothing booked yet.'}
                    </p>
                    {can('book_in') && line.takesGoods && product.bookable > 0 && (
                      <div className={`grid items-end gap-2 sm:justify-start ${asksCost ? 'sm:grid-cols-[7rem_minmax(12rem,18rem)_9rem_auto]' : 'sm:grid-cols-[7rem_minmax(12rem,18rem)_auto]'}`}>
                        <div>
                          <Label htmlFor={`book-qty-${key}`} className="text-xs">Quantity arrived</Label>
                          <Input id={`book-qty-${key}`} aria-label={`Quantity arrived: ${product.name}`} inputMode="numeric" value={qty} onChange={(event) => set({ qty: event.target.value })} />
                        </div>
                        <div>
                          <Label htmlFor={`book-to-${key}`} className="text-xs">Where they go</Label>
                          <Select id={`book-to-${key}`} aria-label={`Where they go: ${product.name}`} value={draft.destination ?? ''} onChange={(event) => set({ destination: event.target.value })}>
                            <option value="">Choose</option>
                            {goods.destinations.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                            <option value="SCRAP">Scrap (not back into stock)</option>
                          </Select>
                        </div>
                        {asksCost && (
                          <div>
                            <Label htmlFor={`book-cost-${key}`} className="text-xs">Unit cost, GBP (optional)</Label>
                            <Input id={`book-cost-${key}`} inputMode="decimal" value={draft.unitCost ?? ''} onChange={(event) => set({ unitCost: event.target.value })} />
                          </div>
                        )}
                        <Button type="button" disabled={pending} onClick={() => press(line, product, draft, qty)}>Book in</Button>
                      </div>
                    )}
                    {can('book_in') && line.takesGoods && product.bookable > 0 && mayAdjustStock && product.costUnknown && (
                      <p className="text-xs text-muted-foreground">The cost at which these units left is not on record. Without a figure here the average cost is used.</p>
                    )}
                    {invalid?.key === key && <p role="alert" className="text-sm text-destructive">{invalid.text}</p>}
                    {problem(`book:${line.caseLineId}:${product.productId}`)}
                  </div>
                )
              })}
              {line.notArrived > 0 && (
                <p className="text-sm">{line.notArrived} recorded as never arrived{line.notArrivedReason ? `: ${line.notArrivedReason}` : ''}.{can('book_in') && line.takesGoods ? ' If they turn up after all, book them in here.' : ''}</p>
              )}
              {can('never_arrived') && line.awaited > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer">Some will never arrive</summary>
                  <div className="mt-2 grid items-end gap-2 sm:grid-cols-[7rem_minmax(12rem,24rem)_auto] sm:justify-start">
                    <div>
                      <Label htmlFor={`gone-qty-${line.caseLineId}`} className="text-xs">How many (of {line.awaited})</Label>
                      <Input id={`gone-qty-${line.caseLineId}`} aria-label={`Never arrived quantity: ${line.label}`} inputMode="numeric" value={gone[line.caseLineId]?.qty ?? String(line.awaited)} onChange={(event) => setGone((previous) => ({ ...previous, [line.caseLineId]: { ...previous[line.caseLineId], qty: event.target.value } }))} />
                    </div>
                    <div>
                      <Label htmlFor={`gone-why-${line.caseLineId}`} className="text-xs">Why</Label>
                      <Input id={`gone-why-${line.caseLineId}`} aria-label={`Why they will not arrive: ${line.label}`} value={gone[line.caseLineId]?.reason ?? ''} onChange={(event) => setGone((previous) => ({ ...previous, [line.caseLineId]: { ...previous[line.caseLineId], reason: event.target.value } }))} />
                    </div>
                    <Button
                      type="button" variant="outline" disabled={pending}
                      onClick={() => {
                        const qty = gone[line.caseLineId]?.qty ?? String(line.awaited)
                        const reason = gone[line.caseLineId]?.reason ?? ''
                        const what = JSON.stringify(['gone', line.caseLineId, qty, reason])
                        run(`gone:${line.caseLineId}`, () => markNotArrivedAction(caseId, { caseLineId: line.caseLineId, qty, reason, requestId: requestIds.of(what) }), 'Recorded as never arrived.', () => {
                          requestIds.done(what)
                          setGone((previous) => ({ ...previous, [line.caseLineId]: {} }))
                        })
                      }}
                    >
                      Record as never arrived
                    </Button>
                  </div>
                  {problem(`gone:${line.caseLineId}`)}
                </details>
              )}
            </div>
          ))}

          {goods.bookings.length > 0 && (
            <div className="space-y-2 border-t pt-3">
              <p className="font-medium">Bookings</p>
              <ul className="divide-y text-sm">
                {goods.bookings.map((booking) => (
                  <li key={booking.receiptId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className={booking.takenBack ? 'min-w-0 break-words text-muted-foreground' : 'min-w-0 break-words'}>
                      {booking.qty} x {booking.sku} to {booking.to} - {caseTime(booking.at, timeZone)}{booking.by ? ` by ${booking.by}` : ''}
                      {booking.takenBack && ` - taken back ${caseTime(booking.takenBack.at, timeZone)}${booking.takenBack.by ? ` by ${booking.takenBack.by}` : ''}`}
                    </span>
                    {can('undo_booking') && !booking.takenBack && (
                      <Button type="button" size="sm" variant="outline" aria-label={`Undo ${booking.qty} x ${booking.sku} to ${booking.to}`} disabled={pending} onClick={() => { clearProblem('undo'); setTaking(booking) }}>Undo</Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(can('proof_of_sending') || goods.proofOfSendingAt) && (
            <div className="space-y-2 border-t pt-3 text-sm">
              <p className="font-medium">Proof of sending</p>
              {goods.proofOfSendingAt && <p>The customer showed they sent the goods on {caseDay(goods.proofOfSendingAt, timeZone)}.</p>}
              {can('proof_of_sending') && (
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <Label htmlFor="sent-on" className="text-xs">Day the goods were sent</Label>
                    <Input id="sent-on" type="date" value={sentOn} onChange={(event) => setSentOn(event.target.value)} />
                  </div>
                  <Button type="button" variant="outline" disabled={pending} onClick={() => run('proof', () => recordProofOfSendingAction(caseId, { sentOn }), 'Proof of sending recorded.')}>Record proof of sending</Button>
                </div>
              )}
              {problem('proof')}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(next) => { if (!next) setAsking(null) }}
        title={asking ? `Book ${asking.qty} x ${asking.product.sku} to ${destinationName(asking.destination)}?` : ''}
        description={<>{asking?.questions.map((text) => <span key={text} className="block">{text}</span>)}</>}
        confirmLabel={asking?.destination === 'SCRAP' ? 'Record as scrap' : 'Book in'}
        destructive={asking?.destination === 'SCRAP'}
        pending={pending}
        error={asking ? errorOf(`book:${asking.line.caseLineId}:${asking.product.productId}`) : null}
        onConfirm={() => { if (asking) book(asking) }}
      />
      <ConfirmDialog
        open={taking !== null}
        onOpenChange={(next) => { if (!next) { clearProblem('undo'); setTaking(null) } }}
        title="Take this booking back?"
        description={taking ? `${taking.qty} x ${taking.sku} leave ${taking.to} again and the booking is reversed. It is only possible while they are still there and unused.` : ''}
        confirmLabel="Take back"
        destructive
        pending={pending}
        error={taking ? errorOf('undo') : null}
        onConfirm={() => {
          if (!taking) return
          const what = `undo:${taking.receiptId}`
          run('undo', () => reverseReturnReceiptAction(caseId, { receiptId: taking.receiptId, requestId: requestIds.of(what) }), 'Booking taken back.', () => {
            requestIds.done(what)
            setTaking(null)
          })
        }}
      />
      {problem('undo')}
    </>
  )
}
