'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { confirmWcOrderDeletedAction, type WcDeletedOrderHoldPage } from '@/app/actions/wc-dirty-order-deleted'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'

/**
 * Orders WooCommerce says no longer exist (it answered "no such order" when IMS asked by id), which still stop IMS pushing higher stock levels to the
 * store. IMS clears nothing itself: an administrator checks WooCommerce and confirms the deletion here.
 */
export function WcDeletedOrderHoldsSection({ data, isAdmin }: { data: WcDeletedOrderHoldPage; isAdmin: boolean }) {
  const { rows, total, shown } = data
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [acked, setAcked] = useState<Record<string, boolean>>({})

  if (total === 0) return null

  function confirm(id: string, ack: boolean) {
    setError('')
    setNotice('')
    startTransition(async () => {
      let result = await confirmWcOrderDeletedAction(id, ack)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await confirmWcOrderDeletedAction(id, ack)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to confirm this.')
      if (!result.success) return setError('error' in result ? result.error : 'The entry was not cleared.')
      setNotice(result.notice)
      router.refresh()
    })
  }

  return (
    <Card id="wc-deleted-order-holds" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <h2 className="text-sm font-semibold">{`WooCommerce orders that no longer exist (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          IMS released or deleted these orders and WooCommerce now answers &quot;no such order&quot; for them. Until each is confirmed, IMS cannot be sure the order is gone,
          so it only pushes stock to WooCommerce that cannot be too high (zero). Open WooCommerce, check the order id really is gone (not just in the trash). If it was on-hold, processing or completed, its units were taken off the store&apos;s stock and are not given back by deleting it: tick the box that they are physically back in stock or corrected by a stock adjustment. Then press Confirmed deleted in WooCommerce. IMS never clears these by itself. Your name and the time are recorded.
          {isAdmin ? '' : ' Only an administrator can confirm.'}
        </p>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}
      <div className="space-y-3">
        {rows.map((row) => (
          <div key={row.id} className="rounded-lg border p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5 text-sm">
              <div className="font-medium">{`WooCommerce order ${row.wcOrderId}`}</div>
              <div className="text-xs text-muted-foreground">
                {`Released in IMS ${row.releasedAt.slice(0, 16).replace('T', ' ')} UTC; WooCommerce first said it does not exist ${row.confirmedAt.slice(0, 16).replace('T', ' ')} UTC.`}
              </div>
              <div className="text-xs">
                {`Last known in WooCommerce: ${row.snapshotStatus ?? 'never read'}${row.lines.length > 0 ? `, ${row.lines.join(', ')}` : ''}.`}
              </div>
              {row.needsAcknowledgement && isAdmin && (
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" checked={acked[row.id] === true} onChange={(e) => setAcked((a) => ({ ...a, [row.id]: e.target.checked }))} />
                  <span>The units on this order are physically back in stock, or IMS stock was corrected by a stock adjustment. Deleting an order in WooCommerce does not give its stock back.</span>
                </label>
              )}
            </div>
            {isAdmin && <Button size="sm" variant="outline" disabled={isPending || (row.needsAcknowledgement && acked[row.id] !== true)} onClick={() => confirm(row.id, acked[row.id] === true)}>Confirmed deleted in WooCommerce</Button>}
          </div>
        ))}
      </div>
      {total > shown && <p className="text-xs text-muted-foreground">{`Showing the first ${shown} of ${total}, oldest first.`}</p>}
      {stepUpDialog}
    </Card>
  )
}
