'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { isFreshAuthFailure, useStepUpReauth } from '@/components/auth/use-step-up-reauth'
import { useRouter } from 'next/navigation'
import {
  approveReturnCaseAction, rejectReturnCaseAction, saveReturnCaseStaffNoteAction, setReturnCaseAmountsAction,
  withdrawReturnCaseAction,
} from '@/app/actions/return-cases'
import { useTimeZone } from '@/components/providers/timezone-provider'
import { AMOUNT_KIND_LABELS, AmountsEditor, amountsToSend, type AmountDraft } from '@/components/returns/amounts-editor'
import { caseDay, caseMoneyText, caseTime } from '@/components/returns/format'
import { GoodsCards } from '@/components/returns/goods-cards'
import { RefundSection } from '@/components/returns/refund-section'
import type { CaseRun } from '@/components/returns/run'
import { StopCard } from '@/components/returns/stop-card'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { ReturnCaseAction } from '@/lib/domain/returns/access'
import { ROUTE_TEXT, approvalFormLines, approvalPayload, type ApprovalChoice } from '@/lib/domain/returns/approval-form'
import type { ReturnCaseDetail } from '@/lib/domain/returns/detail'
import type { CaseGoodsIn } from '@/lib/domain/returns/goods-in-view'
import { KIND_LABELS, SOURCE_LABELS, STAGE_LABELS, nextStepLine, stageLabel } from '@/lib/domain/returns/next-step'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { StatusBadge, ToneBadge } from '@/components/ui/status-badge'

const EVENT_TEXT: Record<string, string> = {
  opened: 'Case opened',
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn_by_customer: 'Withdrawn by the customer',
  amounts_changed: 'Amounts changed',
  order_cancelled: 'The order was cancelled',
  order_paid: 'A payment was recorded on the order',
  order_payment_removed: 'A payment was removed from the order',
  order_invoiced: 'An invoice was recorded for the order',
  order_invoice_removed: 'The invoice of the order was removed',
  order_reopened: 'The order was reopened',
  order_edited: 'The order was changed',
  goods_booked_in: 'Goods booked in',
  goods_scrapped: 'Goods recorded as scrap',
  goods_booking_taken_back: 'A booking was taken back',
  never_arrived: 'Units recorded as never arrived',
  proof_of_sending: 'Proof of sending recorded',
  question_answered: 'Question settled',
  stop_confirmed: 'Confirmed as not to be sent',
  dispatched_while_stopping: 'Some units left before they were stopped: they now come back',
  shipped_after_refund: 'Units left although they were refunded',
  refund_requested: 'Refund requested',
  cancel_with_refund: 'Cancelled with a refund',
  refund_without_shop_steps: 'Refunded without the webshop steps: its store credit and gift cards were not handled',
  refund_paid: 'Refund recorded as paid',
  refund_withdrawn: 'Refund request withdrawn',
  order_refunded: 'The order was refunded',
  nothing_left_to_refund: 'Nothing left on the order to refund',
  shop_refund_linked: 'A WooCommerce refund was matched to a refund of this case',
  shop_payment_rest: 'The rest of a payment is to be requested',
  shop_refund_rest_paid: 'A WooCommerce refund was the rest of a refund: nothing was booked',
  shop_refund_rest_dropped: 'The rest of a payment will not be requested',
}

const LANGUAGES = [['en', 'EN', 'English'], ['de', 'DE', 'German'], ['fr', 'FR', 'French'], ['es', 'ES', 'Spanish']] as const

type Item = ReturnCaseDetail['items'][number]

function whatHappens(item: Item): string {
  if (item.route) return ROUTE_TEXT[item.route]
  return item.wanted ? `Asked: ${ROUTE_TEXT[item.wanted].toLowerCase()}` : '-'
}

export function CaseClient({ view, actions, goods, mayAdjustStock }: { view: ReturnCaseDetail; actions: ReturnCaseAction[]; goods: CaseGoodsIn; mayAdjustStock: boolean }) {
  const router = useRouter()
  const timeZone = useTimeZone()
  const [pending, startTransition] = useTransition()
  const [failure, setFailure] = useState<{ where: string; text: string } | null>(null)
  const [notice, setNotice] = useState<{ text: string; warning: boolean } | null>(null)
  const can = (action: ReturnCaseAction) => actions.includes(action)
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const money = (amount: string | null) => caseMoneyText(amount, view.order.currency)

  const run: CaseRun = (where, call, done, after, options) => {
    setFailure(null)
    setNotice(null)
    startTransition(async () => {
      try {
        let result = await call()
        // A money step needs a recent sign-in: ask for it and send the same thing again, with the same retry key.
        if (isFreshAuthFailure(result) && (await promptReauth())) result = await call()
        if (isFreshAuthFailure(result)) {
          setFailure({ where, text: 'Sign in again to do this: press the button again. Nothing was changed, and what you typed is kept.' })
          return
        }
        if (!result.success) {
          setFailure({ where, text: result.error })
          // It was refused for how things are now, which the figures on screen may not show.
          router.refresh()
          options?.refused?.()
          return
        }
        setNotice({ text: result.warning ?? done, warning: Boolean(result.warning) })
        after?.()
        router.refresh()
      } catch {
        setFailure({ where, text: options?.lost ?? 'No answer came back, so IMS cannot tell whether the change was saved. Reload the page and look before doing it again.' })
      }
    })
  }
  const errorOf = (where: string) => (failure?.where === where ? failure.text : null)
  const clearProblem = (where: string) => setFailure((previous) => (previous?.where === where ? null : previous))
  const problem = (where: string) => failure?.where === where && <p role="alert" className="text-sm text-destructive">{failure.text}</p>

  // What is typed for approval. A line starts at what was asked, or at the most that can be approved.
  const [approval, setApproval] = useState<Record<string, { qty?: string; route?: ApprovalChoice; cancelQty?: string; agreed?: string }>>({})
  const lines = approvalFormLines(view.items, view.approval, approval)
  const setLine = (id: string, patch: { qty?: string; route?: ApprovalChoice; cancelQty?: string; agreed?: string }) => {
    // A refusal is about what was entered before: it goes away once that changes.
    setFailure((previous) => (previous?.where === 'approve' ? null : previous))
    setApproval((previous) => ({ ...previous, [id]: { ...previous[id], ...patch } }))
  }

  const approve = () => {
    const payload = approvalPayload(lines)
    if (!payload.ok) {
      setFailure({ where: 'approve', text: payload.error })
      return
    }
    run('approve', () => approveReturnCaseAction(view.id, { lines: payload.lines }), 'Approved.')
  }

  const [reason, setReason] = useState('')
  const [withdrawing, setWithdrawing] = useState(false)
  const [amounts, setAmounts] = useState<AmountDraft[] | null>(null)
  const [note, setNote] = useState(view.staffNote ?? '')
  // The stored note changes under the box (a rejection adds its reason): show that, or saving would write over it.
  const [storedNote, setStoredNote] = useState(view.staffNote)
  if (view.staffNote !== storedNote) {
    setStoredNote(view.staffNote)
    setNote(view.staffNote ?? '')
  }
  const [language, setLanguage] = useState<'en' | 'de' | 'fr' | 'es'>('en')
  const [copied, setCopied] = useState<string | null>(null)
  const copy = async (code: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(`Copied (${code}).`)
    } catch {
      setCopied('Could not copy. Select the text above and copy it by hand.')
    }
  }
  const hasInstructions = LANGUAGES.some(([key]) => view.customerText[key].instructions)

  return (
    <div className="space-y-4">
      {stepUpDialog}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="font-mono text-2xl font-semibold">{view.number}</h1>
          <StatusBadge domain="returnStage" status={view.stage} label={stageLabel(view.stage, view.outcome)} />
          {view.lateReasons.length > 0 && <ToneBadge tone="danger">Late</ToneBadge>}
        </div>
        <p className="text-sm text-muted-foreground">
          {KIND_LABELS[view.kind]} - {SOURCE_LABELS[view.source]} - order{' '}
          <Link href={`/sales/${view.order.id}`} className="font-mono text-foreground underline underline-offset-2">{view.order.number}</Link>
          {' - '}
          {view.order.customerId
            ? <Link href={`/sales/contacts/${view.order.customerId}`} className="text-foreground underline underline-offset-2">{view.order.customerName ?? 'Customer'}</Link>
            : <span className="text-foreground">{view.order.customerName ?? '-'}</span>}
          {' - received '}{caseDay(view.receivedAt, timeZone)}
        </p>
        <p className="rounded-lg border bg-muted/40 p-3 font-medium">Next step: {nextStepLine(view.nextStep)}</p>
        {view.lateReasons.map((text) => <p key={text} className="text-sm text-destructive">{text}</p>)}
        {view.refundDueAt && <p className="text-sm">Refund due by <strong>{caseDay(view.refundDueAt, timeZone)}</strong></p>}
        {notice && <p role="status" className={notice.warning ? 'text-sm font-medium text-amber-700 dark:text-amber-400' : 'text-sm text-green-700 dark:text-green-400'}>{notice.text}</p>}
      </div>

      {view.items.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Items</CardTitle></CardHeader>
          <CardContent>
            <ul className="divide-y">
              {view.items.map((item) => (
                <li key={item.caseLineId} className="space-y-2 py-3 first:pt-0">
                  <div className="flex flex-wrap justify-between gap-2">
                    <ProductIdentity name={item.isPart ? `${item.description} (part of a kit)` : item.description} sku={item.sku} className="min-w-0" />
                    <p>{money(item.amount)}</p>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4 lg:grid-cols-7">
                    {([
                      ['Ordered', item.ordered],
                      ['Sent', item.unreadable ? 'Cannot be read' : item.sent],
                      ['Asked for', item.asked],
                      ['In this case', item.approved ?? 'Not decided'],
                      ['What happens', whatHappens(item)],
                      ['Back', item.route === 'RETURN' ? `${item.arrived}${item.notArrived > 0 ? `, ${item.notArrived} not coming` : ''}` : '-'],
                      ['Booked to', item.booked || '-'],
                    ] as const).map(([label, value]) => (
                      <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd>{value}</dd></div>
                    ))}
                  </dl>
                  {item.reason && <p className="text-sm text-muted-foreground">Reason: {item.reason}</p>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <StopCard caseId={view.id} lines={view.toStop} canConfirm={can('confirm_stopped')} pending={pending} run={run} errorOf={errorOf} clearProblem={clearProblem} />

      <GoodsCards caseId={view.id} goods={goods} actions={actions} mayAdjustStock={mayAdjustStock} pending={pending} run={run} problem={problem} errorOf={errorOf} clearProblem={clearProblem} />

      <Card>
        <CardHeader><CardTitle>Refund</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {view.amounts.length > 0 && (
            <ul className="space-y-1 text-sm">
              {view.amounts.map((amount, index) => (
                <li key={index} className="flex justify-between gap-2">
                  <span className="min-w-0 break-words">{AMOUNT_KIND_LABELS[amount.kind]}{amount.feeName ? `: ${amount.feeName}` : ''}{amount.note ? ` (${amount.note})` : ''} - {money(amount.agreedNet)} without VAT</span>
                  <span>{money(amount.amount)}</span>
                </li>
              ))}
            </ul>
          )}
          {view.shown.kind === 'due' ? (
            <p className="flex justify-between gap-2 font-medium"><span>Total of this case, with VAT</span><span>{money(view.total)}</span></p>
          ) : (
            <>
              <p className="flex justify-between gap-2 text-sm text-muted-foreground"><span>Total of this case, with VAT</span><span>{money(view.total)}</span></p>
              <p className="flex justify-between gap-2 font-medium">
                {view.shown.kind === 'nothing'
                  ? <span>Closed: nothing is to be paid for this case</span>
                  : <><span>Refunded, with VAT</span><span>{view.shown.amount === null ? 'Sum not recorded' : money(view.shown.amount)}</span></>}
              </p>
            </>
          )}
          {can('set_amounts') && (amounts === null ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setAmounts(view.amounts.map((amount) => ({ kind: amount.kind, salesOrderLineId: amount.salesOrderLineId ?? '', agreedNet: amount.agreedNet, note: amount.note ?? '' })))}>
              Change amounts without an item
            </Button>
          ) : (
            <div className="space-y-2">
              <AmountsEditor rows={amounts} onChange={setAmounts} feeLines={view.feeLines} currency={view.order.currency} />
              {problem('amounts')}
              <div className="flex gap-2">
                <Button type="button" size="sm" disabled={pending} onClick={() => run('amounts', () => setReturnCaseAmountsAction(view.id, { amounts: amountsToSend(amounts) }), 'Amounts saved.', () => setAmounts(null))}>Save amounts</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => { setAmounts(null); setFailure(null) }}>Cancel</Button>
              </div>
            </div>
          ))}
          <RefundSection view={view} actions={actions} pending={pending} run={run} errorOf={errorOf} clearProblem={clearProblem} />
        </CardContent>
      </Card>

      {can('approve') && (
        <Card>
          <CardHeader><CardTitle>Approve</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {lines.map(({ item, max, maxCancel, maxReturn, choice, route, qty, cancelQty, agreed, note }) => (
              <div key={item.caseLineId} className="space-y-1">
                <div className="grid items-end gap-2 sm:grid-cols-[1fr_8rem_16rem]">
                  <p className="min-w-0 break-words text-sm">{item.description} (asked {item.asked}, at most {max})</p>
                  <div>
                    <Label htmlFor={`qty-${item.caseLineId}`} className="text-xs">Quantity</Label>
                    <Input id={`qty-${item.caseLineId}`} aria-label={`Quantity to approve: ${item.description}`} inputMode="numeric" value={qty} onChange={(event) => setLine(item.caseLineId, { qty: event.target.value })} />
                  </div>
                  {choice ? (
                    <div>
                      <Label htmlFor={`route-${item.caseLineId}`} className="text-xs">What happens</Label>
                      <Select id={`route-${item.caseLineId}`} aria-label={`What happens: ${item.description}`} value={route} onChange={(event) => setLine(item.caseLineId, { route: event.target.value as ApprovalChoice })}>
                        <option value="">Choose</option>
                        <option value="CANCEL">Do not send ({maxCancel} possible)</option>
                        <option value="RETURN">Comes back ({maxReturn} possible)</option>
                        <option value="SPLIT">Some of each</option>
                      </Select>
                    </div>
                  ) : <p className="text-sm">{route && route !== 'SPLIT' ? ROUTE_TEXT[route] : ''}</p>}
                </div>
                {item.isPart && (
                  <div className="w-64">
                    <Label htmlFor={`agreed-${item.caseLineId}`} className="text-xs">Amount to pay for this part, without VAT</Label>
                    <Input id={`agreed-${item.caseLineId}`} aria-label={`Amount to pay without VAT: ${item.description}`} inputMode="decimal" value={agreed} onChange={(event) => setLine(item.caseLineId, { agreed: event.target.value })} />
                  </div>
                )}
                {note && <p className="text-sm font-medium">{note}</p>}
                {item.unreadable && <p className="text-sm text-destructive">The stock records of this line cannot be read, so it cannot be approved here.</p>}
                {choice && route === 'SPLIT' && (
                  <div className="w-64">
                    <Label htmlFor={`cancel-${item.caseLineId}`} className="text-xs">Of these, how many are not to be sent (the rest come back)</Label>
                    <Input id={`cancel-${item.caseLineId}`} aria-label={`Quantity not to send: ${item.description}`} inputMode="numeric" value={cancelQty} onChange={(event) => setLine(item.caseLineId, { cancelQty: event.target.value })} />
                  </div>
                )}
              </div>
            ))}
            {problem('approve')}
            <Button type="button" disabled={pending} onClick={approve}>Approve</Button>
          </CardContent>
        </Card>
      )}

      {(can('reject') || can('withdraw')) && (
        <Card>
          <CardHeader><CardTitle>{can('reject') ? 'Reject or withdraw' : 'Withdraw'}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {can('reject') && (
              <div className="space-y-2">
                <Label htmlFor="reject-reason">Why it is rejected (staff only, never shown to the customer)</Label>
                <Textarea id="reject-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
                {problem('reject')}
                <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => run('reject', () => rejectReturnCaseAction(view.id, { reason }), 'Rejected.')}>Reject</Button>
              </div>
            )}
            {can('withdraw') && (
              <Button type="button" variant="outline" size="sm" onClick={() => { setFailure(null); setWithdrawing(true) }}>Customer withdrew the request</Button>
            )}
          </CardContent>
        </Card>
      )}
      <ConfirmDialog
        open={withdrawing}
        onOpenChange={setWithdrawing}
        title="Record that the customer withdrew?"
        description={`Case ${view.number} is closed as withdrawn. No goods are expected and nothing is refunded for it.`}
        confirmLabel="Record withdrawal"
        pending={pending}
        error={failure?.where === 'withdraw' ? failure.text : null}
        onConfirm={() => run('withdraw', () => withdrawReturnCaseAction(view.id), 'Recorded as withdrawn.', () => setWithdrawing(false))}
      />

      <Card>
        <CardHeader><CardTitle>What the customer reads</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="w-40">
            <Label htmlFor="text-language" className="text-xs">Language</Label>
            <Select id="text-language" value={language} onChange={(event) => setLanguage(event.target.value as typeof language)}>
              {LANGUAGES.map(([key, , name]) => <option key={key} value={key}>{name}</option>)}
            </Select>
          </div>
          {view.customerText[language].texts.length === 0
            ? <p className="text-sm text-muted-foreground">No text for this case.</p>
            : view.customerText[language].texts.map((text, index) => <p key={index} className="whitespace-pre-line text-sm">{text}</p>)}
          {hasInstructions && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">Copy return instructions</span>
              {LANGUAGES.map(([key, code, name]) => view.customerText[key].instructions && (
                <Button key={key} type="button" variant="outline" size="sm" aria-label={`Copy return instructions in ${name}`} onClick={() => copy(code, view.customerText[key].instructions!)}>{code}</Button>
              ))}
              {copied && <span role="status" className="text-sm text-muted-foreground">{copied}</span>}
            </div>
          )}
          {view.customerNote && (
            <div className="text-sm"><p className="font-medium">Note from the customer</p><p className="whitespace-pre-line break-words">{view.customerNote}</p></div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Staff notes</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <p className="text-sm text-muted-foreground">Never shown to the customer.</p>
          {can('staff_note') ? (
            <>
              <Textarea aria-label="Staff notes" rows={4} value={note} onChange={(event) => setNote(event.target.value)} />
              {problem('note')}
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run('note', () => saveReturnCaseStaffNoteAction(view.id, { note }), 'Note saved.')}>Save note</Button>
            </>
          ) : <p className="whitespace-pre-line break-words text-sm">{view.staffNote || '-'}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Timeline</CardTitle></CardHeader>
        <CardContent>
          <ol className="space-y-2 text-sm">
            {view.events.map((event) => (
              <li key={event.id} className="flex flex-wrap justify-between gap-x-4">
                <span>{EVENT_TEXT[event.code] ?? 'Case changed'} - {STAGE_LABELS[event.toStage]}</span>
                <span className="text-muted-foreground">{caseTime(event.at, timeZone)}{event.actor ? ` by ${event.actor}` : ''}</span>
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
    </div>
  )
}
