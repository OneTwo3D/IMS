'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { formatReportMoney } from '@/lib/ui/report-money'
import {
  cartCheckoutBusinessIdChecked, cartCheckoutChecked, cartCheckoutPaymentDealtWith, retryCartCheckoutCompletion, type CartCheckoutActionResult, type CartCheckoutPage,
} from '@/app/actions/cart-checkouts'

type Row = CartCheckoutPage['rows'][number]
type Asked = { row: Row; action: 'dealtWith' | 'checked' | 'eoriChecked' }

export const DIALOGS = {
  dealtWith: {
    title: 'Payment dealt with',
    text: 'IMS moves no money. Refund the payment at the payment provider first, if it has to be refunded. The checkout then ends for good: no order is made of it.',
    confirm: 'Payment dealt with',
    needsReason: true,
  },
  checked: {
    title: 'Checked',
    text: 'Do first what the text of the checkout says. This only takes it off this list: the order, its invoice and its payments stay as they are, and IMS no longer asks for money that was not taken.',
    confirm: 'Mark as checked',
    needsReason: true,
  },
  eoriChecked: {
    title: 'EORI number checked',
    text: 'Check the number with the EU first. This ends the reminder: the order leaves this list for this reason and nothing puts it back. The order stays as it is.',
    confirm: 'Mark as checked',
    needsReason: false,
  },
} as const

/** The words of the "Payment dealt with" dialog. A payment still open can be made after the checkout has ended, so it is to be cancelled first. */
export const dealtWithText = (status: string) =>
  status === 'PAYMENT_PENDING'
    ? `This payment is still open: cancel it at the payment provider first, or the customer can still pay. ${DIALOGS.dealtWith.text}`
    : DIALOGS.dealtWith.text

/**
 * Webshop checkouts IMS could not finish by itself. The server says which actions a row has; this only shows them. No name, e-mail or address; an EORI only where it is to be checked.
 */
export function CartCheckoutsSection({ data, initialNotice = '' }: { data: CartCheckoutPage; initialNotice?: string }) {
  const { rows, total, page, pageSize } = data
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(initialNotice)
  const [asked, setAsked] = useState<Asked | null>(null)
  const [reason, setReason] = useState('')

  // It stays while the word of the last action stands, although its row has gone.
  if (total === 0 && !notice && !error) return null

  function run(call: () => Promise<CartCheckoutActionResult>) {
    setError('')
    setNotice('')
    startTransition(async () => {
      try {
        let result = await call()
        if (isFreshAuthFailure(result) && (await promptReauth())) result = await call()
        if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed for this.')
        if (!('success' in result)) return setError('Nothing was changed.')
        if (result.success) setNotice(result.notice)
        else setError(result.error)
        router.refresh()
      } catch {
        setError('It did not work. Reload the page and check the checkout.')
      }
    })
  }

  function ask(row: Row, action: Asked['action']) {
    setReason('')
    setAsked({ row, action })
  }

  function confirm({ row, action }: Asked) {
    setAsked(null)
    if (action === 'eoriChecked') return run(() => cartCheckoutBusinessIdChecked(row.id))
    const call = action === 'dealtWith' ? cartCheckoutPaymentDealtWith : cartCheckoutChecked
    const text = reason
    run(() => call(row.id, text, row.version))
  }

  return (
    <Card id="cart-checkouts" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <h2 className="text-sm font-semibold">{`Webshop checkouts to check (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          IMS could not finish these webshop checkouts by itself, or their order has an EORI number that is still to be checked. “Try again” can take the customer’s payment. No button here refunds money: a refund is made at the payment provider.
          A notification about a payment that no checkout holds is not listed here: look that payment up at the payment provider.
        </p>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}
      <div className="space-y-3">
        {rows.map((row) => (
          <div key={row.id} className="rounded-lg border p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium">
                  {formatReportMoney(row.amountDue, { code: row.currency })}
                  {row.orderId && (
                    <>
                      {', order '}
                      <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderNumber ?? row.orderId}</Link>
                    </>
                  )}
                </div>
                {row.eori && <div className="text-xs break-all">{'EORI number '}<span className="font-mono">{row.eori}</span></div>}
                <div className="text-xs text-muted-foreground break-all">{`Checkout ${row.id}`}</div>
                <div className="text-xs text-muted-foreground break-all">
                  {`${row.paidAt ? `Paid ${formatDateTime(row.paidAt)}` : `Started ${formatDateTime(row.startedAt)}`}. `}
                  {row.paymentProvider ? `Payment provider ${row.paymentProvider}, reference ${row.paymentReference ?? 'none'}.` : 'No payment provider.'}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {row.offer.retry && <Button size="sm" disabled={isPending} onClick={() => run(() => retryCartCheckoutCompletion(row.id))}>Try again</Button>}
                {row.offer.dealtWith && <Button size="sm" variant="outline" disabled={isPending} onClick={() => ask(row, 'dealtWith')}>Payment dealt with</Button>}
                {row.offer.checked && <Button size="sm" variant="outline" disabled={isPending} onClick={() => ask(row, 'checked')}>Checked</Button>}
                {row.eoriToCheck && <Button size="sm" variant="outline" disabled={isPending} onClick={() => ask(row, 'eoriChecked')}>EORI number checked</Button>}
              </div>
            </div>
            <p className="rounded bg-muted p-2 text-sm">{row.sentence}</p>
          </div>
        ))}
      </div>
      {total > pageSize && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{`Checkouts ${page * pageSize + 1} to ${Math.min(total, (page + 1) * pageSize)} of ${total}`}</span>
          <span className="flex gap-3">
            {page > 0 && <Link href={`?ccPage=${page - 1}`}>Previous</Link>}
            {(page + 1) * pageSize < total && <Link href={`?ccPage=${page + 1}`}>Next</Link>}
          </span>
        </div>
      )}
      <Dialog open={asked !== null} onOpenChange={(open) => { if (!open) setAsked(null) }}>
        {asked && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{DIALOGS[asked.action].title}</DialogTitle>
              <DialogDescription>{asked.action === 'dealtWith' ? dealtWithText(asked.row.status) : DIALOGS[asked.action].text}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <p className="text-sm break-all">{`${asked.row.amountDue} ${asked.row.currency}, checkout ${asked.row.id}`}</p>
              {DIALOGS[asked.action].needsReason && (
                <>
                  <Label htmlFor="cart-checkout-reason">What was done? (recorded with your name)</Label>
                  <Textarea id="cart-checkout-reason" rows={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
                  <p className="text-xs text-muted-foreground">Do not write names, addresses, e-mail addresses or other personal details.</p>
                </>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAsked(null)}>Cancel</Button>
              <Button type="button" disabled={isPending || (DIALOGS[asked.action].needsReason && reason.trim() === '')} onClick={() => confirm(asked)}>{DIALOGS[asked.action].confirm}</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {stepUpDialog}
    </Card>
  )
}
