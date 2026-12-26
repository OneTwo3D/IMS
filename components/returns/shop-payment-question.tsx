'use client'

/**
 * A WooCommerce refund that does not fit what a return case asked for: what was paid, what was asked, and the answers.
 * The server works out which answers fit; each answer can be repeated without doing anything twice.
 */
import { useState } from 'react'
import { answerCaseShopPaymentAction } from '@/app/actions/return-cases'
import { caseMoneyText } from '@/components/returns/format'
import type { CaseRun } from '@/components/returns/run'
import { Button } from '@/components/ui/button'
import type { ReturnCaseDetail } from '@/lib/domain/returns/detail'

type Payment = ReturnCaseDetail['shopPayments'][number]
type Answer = 'PAID_THIS' | 'REST_FOLLOWS' | 'SEPARATE'

type Props = {
  view: ReturnCaseDetail
  mayAnswer: boolean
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
      {props.view.restsOwed.map((amount, index) => (
        <p key={index} className="text-sm">A second request for {money(amount)}, the rest of a payment, is still to be made. IMS tries again by itself.</p>
      ))}
    </>
  )
}

function Question({ view, mayAnswer, pending, run, errorOf, clearProblem, payment }: Props & { payment: Payment }) {
  const money = (amount: string) => caseMoneyText(amount, view.order.currency)
  const [picked, setPicked] = useState<string | null>(null)
  const several = payment.choices.length > 1
  const choice = payment.choices.find((each) => each.refundId === picked) ?? (several ? null : payment.choices[0] ?? null)
  const where = `shop:${payment.parkId}`
  const equal = choice?.asked === payment.paid
  const answer = (value: Answer, done: string) => run(where, () => answerCaseShopPaymentAction(view.id, { parkId: payment.parkId, refundId: choice?.refundId ?? '', answer: value }), done, undefined,
    { lost: 'No answer came back, so IMS cannot tell whether this was saved. Press the button again: an answer is applied once.' })
  const title = payment.storeCredit
    ? `WooCommerce gave ${money(payment.paid)} as store credit`
    : choice?.asked ? `Paid ${money(payment.paid)}, requested ${money(choice.asked)}` : `Paid ${money(payment.paid)} in WooCommerce`

  return (
    <section aria-label="Shop refund to answer" className="space-y-3 rounded-lg border border-amber-500 p-3">
      <h3 className="font-medium">{title}</h3>
      <p className="text-sm">
        {payment.storeCredit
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
      {mayAnswer ? (
        <div className="flex flex-wrap gap-2">
          {choice?.canPay && (
            <Button type="button" size="sm" disabled={pending} onClick={() => answer('PAID_THIS', 'Recorded as paid.')}>
              {equal ? 'This paid it' : `${money(payment.paid)} is right`}
            </Button>
          )}
          {choice?.restFollows && (
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => answer('REST_FOLLOWS', 'Recorded. A second request was made for the rest.')}>
              The rest follows ({money(choice.restFollows)})
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => answer('SEPARATE', 'Recorded as a separate refund.')}>This is a separate refund</Button>
        </div>
      ) : <p className="text-sm text-muted-foreground">Somebody who may record refunds answers this.</p>}
      {errorOf(where) && <p role="alert" className="text-sm text-destructive">{errorOf(where)}</p>}
    </section>
  )
}
