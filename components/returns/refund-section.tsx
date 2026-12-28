'use client'

/**
 * The money of a return case: requesting a refund, what is to be paid and where, recording the payment and withdrawing the
 * request. Every unit and every amount shown comes from the server.
 */
import { useEffect, useState } from 'react'
import {
  markCaseRefundPaidAction, proposeCaseRefundAction, requestCaseRefundAction, withdrawCaseRefundAction,
  type CaseRefundPreview, type CaseRefundView,
} from '@/app/actions/return-cases'
import { useTimeZone } from '@/components/providers/timezone-provider'
import { caseDay, caseMoneyText } from '@/components/returns/format'
import type { CaseRun } from '@/components/returns/run'
import { ShopPaymentQuestions } from '@/components/returns/shop-payment-question'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ReturnCaseAction } from '@/lib/domain/returns/access'
import type { ReturnCaseDetail } from '@/lib/domain/returns/detail'
import { refundSplitText } from '@/lib/domain/sales/refund-split-text'

type Refund = ReturnCaseDetail['refunds'][number]

type Props = {
  view: ReturnCaseDetail
  actions: ReturnCaseAction[]
  pending: boolean
  run: CaseRun
  errorOf: (where: string) => string | null
  clearProblem: (where: string) => void
}

const ROW_LABELS: Record<CaseRefundView['rows'][number]['kind'], string> = {
  cancel: 'Items not sent', return: 'Returned items', shipping: 'Shipping', fee: 'Fee', goodwill: 'Goodwill',
}

const Problem = ({ text }: { text: string | null }) => (text ? <p role="alert" className="text-sm text-destructive">{text}</p> : null)

export function RefundSection(props: Props) {
  const { view, actions, pending } = props
  const [requesting, setRequesting] = useState(false)
  const timeZone = useTimeZone()
  const money = (amount: string | null) => caseMoneyText(amount, view.order.currency)
  const unpaid = view.refunds.filter((refund) => !refund.paid)
  const paid = view.refunds.filter((refund) => refund.paid)

  return (
    <div className="space-y-3">
      <ShopPaymentQuestions {...props} mayAnswer={actions.includes('mark_paid')} mayDropRest={actions.includes('drop_rest')} />
      {unpaid.map((refund) => <WaitingRefund key={refund.id} {...props} refund={refund} />)}
      {view.stopBlocksRefund && (
        <p className="text-sm">A refund can be requested once the units are confirmed as stopped. Confirm them under Stop before they ship.</p>
      )}
      {actions.includes('request_refund') && view.shopMakesRefund && !requesting && (
        <p className="text-sm">
          {view.shopRefundWithdrawn
            ? "A refund of this case was withdrawn, and the webshop will not make it again. Check what it already did with its store credit and gift cards, then request the refund here if it is still due."
            : 'The webshop makes this refund, with its store credit and gift card steps. Refund it here only if the webshop will not.'}
        </p>
      )}
      {actions.includes('request_refund') && (requesting
        ? <RequestForm {...props} onClose={() => setRequesting(false)} />
        : (
          <Button type="button" variant={view.shopMakesRefund ? 'outline' : 'default'} disabled={pending} onClick={() => { props.clearProblem('request'); setRequesting(true) }}>
            {view.shopMakesRefund ? "Refund without the shop's steps" : 'Request refund'}
          </Button>
        ))}
      <div className="space-y-1 text-sm">
        <p className="font-medium">Refunds made for this case</p>
        {view.refunds.length === 0 && <p className="text-muted-foreground">None.</p>}
        {unpaid.length > 0 && paid.length === 0 && <p className="text-muted-foreground">None paid yet.</p>}
        {paid.map((refund) => (
          <p key={refund.id} className="break-words">
            {refund.creditNoteNumber ?? 'Refund'}: {refund.amount === null ? 'sum not recorded' : money(refund.amount)}{refund.storeCredit ? ' as store credit' : ''}
            {' - '}paid{refund.paidAt ? ` ${caseDay(refund.paidAt, timeZone)}` : ''}{refund.reference ? `, reference ${refund.reference}` : ''}
          </p>
        ))}
      </div>
    </div>
  )
}

function WaitingRefund({ view, actions, pending, run, errorOf, clearProblem, refund }: Props & { refund: Refund }) {
  const timeZone = useTimeZone()
  const [day, setDay] = useState(view.today)
  const [reference, setReference] = useState('')
  const [paidGross, setPaidGross] = useState('')
  const [paidIn, setPaidIn] = useState<'' | 'BANK' | 'SHOP'>('')
  const [withdrawing, setWithdrawing] = useState(false)
  const paying = `paid:${refund.id}`
  const withdrawal = `withdraw:${refund.id}`
  const money = (amount: string) => caseMoneyText(amount, view.order.currency)
  const id = (name: string) => `${name}-${refund.id}`
  const edit = (set: (value: string) => void) => (event: React.ChangeEvent<HTMLInputElement>) => { clearProblem(paying); set(event.target.value) }

  return (
    <section aria-label="Refund to pay" className="space-y-3 rounded-lg border border-amber-500 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">
          {refund.amount === null
            ? `To pay: ${money(refund.net)} without VAT`
            : refund.split
              ? `To give back, with VAT: ${refundSplitText(money(refund.split.money), money(refund.split.storeCredit))}`
              : `To pay, with VAT: ${money(refund.amount)}`}
        </h3>
        {refund.late && <Badge variant="destructive">Late</Badge>}
      </div>
      {refund.split && refund.amount !== null && (
        <p className="text-sm font-medium">
          Part of this order was paid with store credit. Pay no more than {money(refund.split.money)} in money and give the rest as store credit. When both
          are done, record it as paid and leave the amount empty: the refund is {money(refund.amount)}.
        </p>
      )}
      {refund.amount === null && <p className="text-sm">IMS cannot work out the figure with VAT for this refund. Check the order before you pay.</p>}
      <p className="text-sm">
        {view.order.fromShop
          ? 'A person pays this in WooCommerce. IMS sends no money and writes nothing in the shop. IMS records the payment by itself when the shop refund for this amount arrives; otherwise record it here.'
          : 'A person pays this the way the customer paid. IMS sends no money. Then record it here.'}
      </p>
      <p className="text-sm text-muted-foreground">
        Requested {caseDay(refund.requestedAt, timeZone)}.
        {view.refundDueAt ? ` Pay by ${caseDay(view.refundDueAt, timeZone)}.` : ''} Counts as late after {caseDay(refund.lateAfter, timeZone)}.
        {' '}The credit note is made when the payment is recorded.
      </p>

      {actions.includes('mark_paid') && view.shopPayments.some((payment) => !payment.storeCredit) && (
        <p className="text-sm font-medium">A WooCommerce refund waits for an answer. Answer it above first, so that no money is paid or recorded twice.</p>
      )}
      {actions.includes('mark_paid') && !view.shopPayments.some((payment) => !payment.storeCredit) && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            run(paying, () => markCaseRefundPaidAction(view.id, { refundId: refund.id, day, reference, paidGross: paidGross.trim(), paidIn }), 'Recorded as paid.', undefined,
              { lost: 'No answer came back, so IMS cannot tell whether this was saved. Press the button again: a payment is recorded once.' })
          }}
        >
          <div className="grid items-end gap-2 sm:grid-cols-[11rem_minmax(12rem,1fr)_16rem]">
            <div>
              <Label htmlFor={id('paid-day')} className="text-xs">Day it was paid</Label>
              <Input id={id('paid-day')} type="date" min={refund.requestedDay} max={view.today} value={day} onChange={edit(setDay)} />
            </div>
            <div>
              <Label htmlFor={id('paid-ref')} className="text-xs">Payment reference</Label>
              <Input id={id('paid-ref')} maxLength={200} value={reference} onChange={edit(setReference)} />
            </div>
            <div>
              <Label htmlFor={id('paid-amount')} className="text-xs">Amount paid with VAT, only if different</Label>
              <Input id={id('paid-amount')} inputMode="decimal" value={paidGross} onChange={edit(setPaidGross)} />
            </div>
          </div>
          {view.order.fromShop && (
            <fieldset className="space-y-1 text-sm">
              <legend className="text-xs font-medium">How was it paid?</legend>
              {([['SHOP', 'Refunded in WooCommerce'], ['BANK', 'By bank transfer, not in WooCommerce']] as const).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2">
                  <input type="radio" required name={id('paid-in')} className="h-4 w-4 accent-primary" checked={paidIn === value} onChange={() => { clearProblem(paying); setPaidIn(value) }} />
                  {label}
                </label>
              ))}
            </fieldset>
          )}
          <p className="text-xs text-muted-foreground">A different amount changes the refund and its credit note to what was paid. The units on it stay as they are.</p>
          <Problem text={errorOf(paying)} />
          <Button type="submit" disabled={pending}>Mark as paid</Button>
        </form>
      )}
      {actions.includes('withdraw_refund') && (
        <Button type="button" variant="outline" size="sm" onClick={() => { clearProblem(withdrawal); setWithdrawing(true) }}>Withdraw the request</Button>
      )}
      <ConfirmDialog
        open={withdrawing}
        onOpenChange={(next) => { if (!next) { clearProblem(withdrawal); setWithdrawing(false) } }}
        title="Withdraw this refund request?"
        description="Withdraw only if no money has been paid back. No credit note is made, and units on the request are owed to the customer again and reserved for the order."
        confirmLabel="Withdraw"
        destructive
        pending={pending}
        error={errorOf(withdrawal)}
        onConfirm={() => run(withdrawal, () => withdrawCaseRefundAction(view.id, { refundId: refund.id }), 'Request withdrawn.', () => setWithdrawing(false))}
      />
    </section>
  )
}

function RequestForm({ view, pending, run, errorOf, clearProblem, onClose }: Props & { onClose: () => void }) {
  // One key per opening of the form: a double press, or a press after a lost answer, asks for one refund.
  const [requestKey] = useState(() => crypto.randomUUID())
  const [leftOut, setLeftOut] = useState<Array<{ key: string; label: string }>>([])
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [early, setEarly] = useState(false)
  const [reason, setReason] = useState('')
  const [withoutShop, setWithoutShop] = useState(false)
  const [round, setRound] = useState(0)
  const [answer, setAnswer] = useState<{ asked: string; result: CaseRefundPreview } | null>(null)
  const [last, setLast] = useState<CaseRefundView | null>(null)
  // Every row ever shown in this form, so that a row whose amount is being typed (0, "0.") stays where it is.
  const [seen, setSeen] = useState<CaseRefundView['rows']>([])

  const choices = JSON.stringify({ leaveOut: leftOut.map((row) => row.key), amounts: typed, early })
  const asked = `${round}:${choices}`
  useEffect(() => {
    let stale = false
    const timer = setTimeout(async () => {
      const { leaveOut, amounts, early: payEarly } = JSON.parse(choices) as { leaveOut: string[]; amounts: Record<string, string>; early: boolean }
      let result: CaseRefundPreview
      try {
        result = await proposeCaseRefundAction(view.id, { leaveOut, amounts, payBeforeGoods: payEarly ? { reason: '' } : null })
      } catch {
        result = { success: false, error: 'No answer came back. Change something or open the form again to work the figures out.' }
      }
      if (stale) return
      setAnswer({ asked: `${round}:${choices}`, result })
      if (result.success) {
        const rows = result.proposal.rows
        setLast(result.proposal)
        setSeen((previous) => [
          ...previous.map((row) => rows.find((each) => each.key === row.key) ?? row),
          ...rows.filter((row) => !previous.some((each) => each.key === row.key)),
        ])
      }
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [view.id, choices, round])

  const current = answer?.asked === asked ? answer.result : null
  // A refusal of the figures keeps the rows on screen, so that they can be put right.
  const proposal = current?.success ? current.proposal : last
  const inRefund = new Set((proposal?.rows ?? []).map((row) => row.key))
  const rows = seen.filter((row) => (inRefund.has(row.key) || typed[row.key] !== undefined) && !leftOut.some((left) => left.key === row.leaveKey))
  // Rows that are left out together are shown together, with one button.
  const groups = [...new Set(rows.map((row) => row.leaveKey))].map((key) => ({ key, rows: rows.filter((row) => row.leaveKey === key) }))
  const money = (amount: string) => caseMoneyText(amount, proposal?.currency ?? view.order.currency)
  const ready = current?.success === true && !current.proposal.warning

  return (
    <form
      aria-label="Request refund"
      className="space-y-3 rounded-lg border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!ready || !current?.success) return
        run('request', () => requestCaseRefundAction(view.id, {
          requestKey,
          version: current.proposal.version,
          leaveOut: leftOut.map((row) => row.key),
          amounts: typed,
          payBeforeGoods: early ? { reason } : null,
          ...(view.shopMakesRefund ? { withoutShopSteps: withoutShop } : {}),
        }), 'Refund requested.', onClose, {
          lost: 'No answer came back, so IMS cannot tell whether this was saved. What you typed is kept. Press the button again: one refund is made, not two.',
          refused: () => setRound((value) => value + 1),
        })
      }}
    >
      <h3 className="font-medium">Request refund</h3>
      {view.goodsAwaited && (
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-primary" checked={early} onChange={(event) => { clearProblem('request'); setEarly(event.target.checked); setTyped({}) }} />
            Pay before the goods arrive
          </label>
          {early && (
            <div>
              <Label htmlFor="early-reason" className="text-xs">Why the money goes back before the goods</Label>
              <Input id="early-reason" required maxLength={1000} value={reason} onChange={(event) => { clearProblem('request'); setReason(event.target.value) }} />
            </div>
          )}
        </div>
      )}
      {!current && <p role="status" className="text-sm text-muted-foreground">Working out the figures...</p>}
      {groups.length > 0 && (
        <ul className="divide-y">
          {groups.map((group) => {
            const whole = group.rows.length > 1
            const name = whole ? 'Goodwill' : `${ROW_LABELS[group.rows[0]!.kind]}: ${group.rows[0]!.description}`
            const leave = () => {
              clearProblem('request')
              setLeftOut((previous) => [...previous, { key: group.key, label: name }])
              setTyped((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => !group.rows.some((row) => row.key === key))))
            }
            return (
              <li key={group.key} className="space-y-2 py-2">
                {group.rows.map((row) => (
                  <div key={row.key} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_10rem_6rem]">
                    <p className="min-w-0 break-words text-sm">
                      <span className="font-medium">{ROW_LABELS[row.kind]}</span>: {row.description}
                      {row.units > 0 ? ` - ${row.units} not sent` : ''}{row.paidForUnits > 0 ? ` - pays for ${row.paidForUnits} returned` : ''}
                      <span className="block text-xs text-muted-foreground">At most {money(row.max)} without VAT</span>
                      {current?.success && !inRefund.has(row.key) && <span className="block text-xs text-muted-foreground">Not part of this refund as it stands.</span>}
                    </p>
                    <div>
                      <Label htmlFor={`amount-${row.key}`} className="text-xs">Amount without VAT</Label>
                      <Input
                        id={`amount-${row.key}`} aria-label={`Amount without VAT: ${ROW_LABELS[row.kind]} ${row.description}`} inputMode="decimal"
                        value={typed[row.key] ?? row.amount}
                        onChange={(event) => { clearProblem('request'); setTyped((previous) => ({ ...previous, [row.key]: event.target.value })) }}
                      />
                    </div>
                    {!whole && <Button type="button" variant="outline" size="sm" aria-label={`Leave out: ${name}`} onClick={leave}>Leave out</Button>}
                  </div>
                ))}
                {whole && <Button type="button" variant="outline" size="sm" onClick={leave}>Leave out all goodwill</Button>}
              </li>
            )
          })}
        </ul>
      )}
      {leftOut.map((row) => (
        <p key={row.key} className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          <span className="min-w-0 break-words">Left out: {row.label}</span>
          <Button type="button" variant="outline" size="sm" aria-label={`Put back: ${row.label}`} onClick={() => { clearProblem('request'); setLeftOut((previous) => previous.filter((each) => each.key !== row.key)) }}>Put back</Button>
        </p>
      ))}
      {current?.success && (
        <div className="space-y-1 text-sm" data-testid="refund-total">
          {current.proposal.discount && <p className="flex justify-between gap-2"><span>Order discount taken off</span><span>-{money(current.proposal.discount)}</span></p>}
          {current.proposal.reduced && <p>Less than the item price, because part of the money was already paid back or claimed.</p>}
          {current.proposal.goodwillReduced && <p>Less goodwill than agreed, because part of the money was already paid back or claimed.</p>}
          <p className="flex justify-between gap-2 font-medium"><span>Refund, without VAT</span><span>{money(current.proposal.total)}</span></p>
          {current.proposal.totalWithVat === null
            ? <p className="text-muted-foreground">IMS cannot work out the figure with VAT for this refund.</p>
            : <p className="flex justify-between gap-2 font-medium"><span>{current.proposal.split ? 'To give back, with VAT' : 'To pay, with VAT'}</span><span>{money(current.proposal.totalWithVat)}</span></p>}
          {current.proposal.split && <p>{refundSplitText(money(current.proposal.split.money), money(current.proposal.split.storeCredit))}.</p>}
          {current.proposal.vatOnTop && <p className="text-muted-foreground">VAT is added to the amounts above.</p>}
        </div>
      )}
      <Problem text={current && !current.success ? current.error : current?.success ? current.proposal.warning : null} />
      <Problem text={errorOf('request')} />
      {view.shopMakesRefund && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" required className="mt-0.5 h-4 w-4 accent-primary" checked={withoutShop} onChange={(event) => { clearProblem('request'); setWithoutShop(event.target.checked) }} />
          I have checked what the webshop already did with its store credit and gift cards (after a withdrawn refund its steps have already run). This refund does not handle them: it cancels nothing the items gave and gives no store credit.
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={pending || !ready}>Request this refund</Button>
        <Button type="button" variant="outline" onClick={() => { clearProblem('request'); onClose() }}>Cancel</Button>
      </div>
    </form>
  )
}
