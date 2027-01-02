'use client'

import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { confirmWcOrderDeletedAction, type WcDeletedOrderHoldPage } from '@/app/actions/wc-dirty-order-deleted'
import { RowStatus, useRowActions } from './row-actions'

/**
 * Orders WooCommerce says no longer exist (it answered "no such order" when IMS asked by id), which still stop IMS pushing higher stock levels to the
 * store. IMS clears nothing itself: an administrator checks WooCommerce and confirms the deletion here.
 */
export function WcDeletedOrderHoldsSection({ data, isAdmin }: { data: WcDeletedOrderHoldPage; isAdmin: boolean }) {
  const { rows, total, shown } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()
  const [acked, setAcked] = useState<Record<string, boolean>>({})

  if (total === 0) return null

  function confirm(id: string, ack: boolean, record: string) {
    void run(id, record, () => confirmWcOrderDeletedAction(id, ack), 'Confirmed.', 'A fresh sign-in is needed to confirm this.')
  }

  return (
    <Card id="wc-deleted-order-holds" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('wc-deleted-order-holds')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`WooCommerce orders that no longer exist (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          IMS released or deleted these orders and WooCommerce now answers &quot;no such order&quot; for them. Until each is confirmed, IMS cannot be sure the order is gone,
          so it only pushes stock to WooCommerce that cannot be too high (zero). Open WooCommerce, check the order id really is gone (not just in the trash). If it was on-hold, processing or completed, its units were taken off the store&apos;s stock and are not given back by deleting it: tick the box that they are physically back in stock or corrected by a stock adjustment. Then press Confirmed deleted in WooCommerce. IMS never clears these by itself. Your name and the time are recorded.
          {isAdmin ? '' : ' Only an administrator can confirm.'}
        </p>
      </div>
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
            {isAdmin && <Button size="sm" variant="outline" disabled={pending(row.id) || (row.needsAcknowledgement && acked[row.id] !== true)} onClick={() => confirm(row.id, acked[row.id] === true, `WooCommerce order ${row.wcOrderId}`)}>Confirmed deleted in WooCommerce</Button>}
            <div className="w-full"><RowStatus state={rowState[row.id]} /></div>
          </div>
        ))}
      </div>
      {total > shown && <p className="text-xs text-muted-foreground">{`Showing the first ${shown} of ${total}, oldest first.`}</p>}
      {stepUpDialog}
    </Card>
  )
}
