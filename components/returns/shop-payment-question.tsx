'use client'

/**
 * A WooCommerce refund that does not fit what a return case asked for: what was paid, what was asked, and the answers.
 * The server works out which answers fit; each answer can be repeated without doing anything twice.
 */
import { useState } from 'react'
import { answerCaseShopPaymentAction, dropCaseRestAction } from '@/app/actions/return-cases'
import { caseMoneyText } from '@/components/returns/format'
import type { CaseRun } from '@/components/returns/run'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import type { ReturnCaseDetail } from '@/lib/domain/returns/detail'

type Payment = ReturnCaseDetail['shopPayments'][number]
type Answer = 'PAID_THIS' | 'REST_FOLLOWS' | 'ONLY_THIS' | 'REST_PAID' | 'SEPARATE'

type Props = {
  view: ReturnCaseDetail
  mayAnswer: boolean
  mayDropRest: boolean
  pending: boolean
  run: CaseRun
  errorOf: (where: string) => string | null
  clearProblem: (where: string) => void
}

export function ShopPaymentQuestions(props: Props) {
  const money = (amount: string) => caseMoneyText(amount, props.view.order.currency)
  return (
    <>
      {props.view.shopPayments.map((payment) => <Question key={payment.parkId} {...props} payment={payment} />)}
      {props.view.restsOwed.map((rest) => <OwedRest key={rest.wcRefundId ?? rest.ref} {...props} rest={rest} />)}
    </>
  )
}

function OwedRest({ view, mayDropRest, pending, run, errorOf, clearProblem, rest }: Props & { rest: ReturnCaseDetail['restsOwed'][number] }) {
  const money = caseMoneyText(rest.amount, view.order.currency)
  const [asking, setAsking] = useState(false)
  const where = `rest:${rest.wcRefundId ?? rest.ref}`
  return (
    <div className="space-y-2 text-sm">
      <p>A second request for {money}, the rest of a payment, is still to be made. IMS tries again by itself. If it cannot be made, you can drop it.</p>
      {mayDropRest && (
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => { clearProblem(where); setAsking(true) }}>Do not pay the rest</Button>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={(next) => { if (!next) { clearProblem(where); setAsking(false) } }}
        title="Do not pay the rest?"
        description={`IMS will not ask for the remaining ${money}. Nothing is booked.`}
        confirmLabel="Do not pay the rest"
        pending={pending}
        error={errorOf(where)}
        onConfirm={() => run(where, () => dropCaseRestAction(view.id, { wcRefundId: rest.wcRefundId, ref: rest.ref }), 'The rest is not requested.', () => setAsking(false))}
      />
    </div>
  )
}

function Question({ view, mayAnswer, pending, run, errorOf, clearProblem, payment }: Props & { payment: Payment }) {
  const money = (amount: string) => caseMoneyText(amount, view.order.currency)
  const [picked, setPicked] = useState<string | null>(null)
  const several = payment.choices.length > 1
  const choice = payment.choices.find((each) => each.refundId === picked) ?? (several ? null : payment.choices[0] ?? null)
  const where = `shop:${payment.parkId}`
  const equal = choice?.asked === payment.paid
  // Recorded as paid with more than the shop paid: a separate refund books money on top of that record, so it is confirmed first.
  const recordedMore = payment.choices.find((each) => each.paidLessThanRecorded)
  const [extra, setExtra] = useState(false)
  const answer = (value: Answer, done: string) => run(where, () => answerCaseShopPaymentAction(view.id, { parkId: payment.parkId, refundId: choice?.refundId ?? '', answer: value }), done, undefined,
    { lost: 'No answer came back, so IMS cannot tell whether this was saved. Press the button again: an answer is applied once.' })
  const paidText = payment.paid === null ? 'an amount IMS could not read' : money(payment.paid)
  const title = payment.paid === null ? 'A WooCommerce refund without a readable amount' : payment.storeCredit
    ? `WooCommerce gave ${money(payment.paid)} as store credit`
    : choice?.asked ? `Paid ${money(payment.paid)}, requested ${money(choice.asked)}` : `Paid ${money(payment.paid)} in WooCommerce`

  return (
    <section aria-label="Shop refund to answer" className="space-y-3 rounded-lg border border-amber-500 p-3">
      <h3 className="font-medium">{title}</h3>
      <p className="text-sm">
        {payment.retrying ? `IMS has not finished reading WooCommerce refund ${payment.wcRefundId}. If this stays, retry it under Sync > Exceptions.`
          : payment.paid === null ? `IMS could not read the amount of WooCommerce refund ${payment.wcRefundId}. Retry it under Sync > Exceptions.`
          : payment.storeCredit
          ? 'Store credit is not money paid back, so it does not pay a refund of this case. Nothing has been booked.'
          : `IMS cannot tell by itself what WooCommerce refund ${payment.wcRefundId} is for, so nothing has been booked. Say what it is.`}
      </p>
      {several && (
        <fieldset className="space-y-1 text-sm">
          <legend className="font-medium">Which request is this payment for?</legend>
          {payment.choices.map((each) => (
            <label key={each.refundId} className="flex items-center gap-2">
              <input
                type="radio" name={`shop-${payment.parkId}`} className="h-4 w-4 accent-primary" checked={picked === each.refundId}
                onChange={() => { clearProblem(where); setPicked(each.refundId) }}
              />
              {each.asked ? `Requested ${money(each.asked)}` : 'Request with no figure'}{each.waiting ? '' : ', recorded as paid'}
            </label>
          ))}
        </fieldset>
      )}
      {choice && !choice.waiting && !equal && <p className="text-sm">That request is already recorded as paid. If more money was paid back, it is a separate refund.</p>}
      {recordedMore?.asked && (
        <div className="space-y-2 text-sm">
          <p className="font-medium">A request is recorded as paid with {money(recordedMore.asked)}. If the shop paid only {paidText} in all, do not record it as a separate refund: that would give the customer credit twice. Answer &quot;Only {paidText} was paid&quot;, then check the credit note in the accounting system before changing it.</p>
          {mayAnswer && (
            <label className="flex items-center gap-2">
              <input type="checkbox" className="h-4 w-4 accent-primary" checked={extra} onChange={(event) => { clearProblem(where); setExtra(event.target.checked) }} />
              {paidText} was paid in addition to what is already recorded
            </label>
          )}
        </div>
      )}
      {payment.restOfPaid !== null && (
        <p className="text-sm">
          This may be the rest of the refund that was recorded as only partly paid. Check that refund&apos;s credit note in the accounting system first: if it was lowered because this money had not been paid, raise it again by {paidText} before you choose &quot;This was the rest&quot;, because IMS books nothing then.
        </p>
      )}
      {payment.retrying || payment.paid === null ? null : mayAnswer ? (
        <div className="flex flex-wrap gap-2">
          {choice?.canPay && (
            <Button type="button" size="sm" disabled={pending} onClick={() => answer('PAID_THIS', 'Recorded as paid.')}>
              {equal ? 'This paid it' : `${paidText} is right`}
            </Button>
          )}
          {choice?.restFollows && (
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => answer('REST_FOLLOWS', 'Recorded. A second request was made for the rest.')}>
              The rest follows ({money(choice.restFollows)}{choice.restSplit ? `: ${money(choice.restSplit.money)} money, ${money(choice.restSplit.storeCredit)} store credit` : ''})
            </Button>
          )}
          {choice?.paidLessThanRecorded && (
            <Button type="button" size="sm" disabled={pending} onClick={() => answer('ONLY_THIS', 'Linked. Nothing was booked.')}>Only {paidText} was paid</Button>
          )}
          {payment.restOfPaid !== null && (
            <Button type="button" size="sm" disabled={pending} onClick={() => answer('REST_PAID', 'Recorded. Nothing was booked.')}>This was the rest: book nothing</Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={pending || (Boolean(recordedMore) && !extra)} onClick={() => answer('SEPARATE', 'Recorded as a separate refund.')}>This is a separate refund</Button>
        </div>
      ) : <p className="text-sm text-muted-foreground">Somebody who may record refunds answers this.</p>}
      {errorOf(where) && <p role="alert" className="text-sm text-destructive">{errorOf(where)}</p>}
    </section>
  )
}
