'use client'

import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { markWmsOperatorTaskDoneAction } from '@/app/actions/wms-operator-tasks'
import type { ShopRefundTaskPage } from '@/app/actions/shop-refund-tasks'
import { PageLink } from './page-link'
import { RowStatus, useRowActions } from './row-actions'

/**
 * Refunds a person has to make in WooCommerce. IMS recorded each refund and its credit note and wrote nothing to WooCommerce. When the refund is
 * made there and imported, IMS links it to the credit note and resolves the task by itself; Done is for a task that needs no refund there.
 */
export function ShopRefundTasksSection({ data }: { data: ShopRefundTaskPage }) {
  const { rows, total, page, pageSize } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()

  if (total === 0) return null

  function done(id: string, record: string) {
    void run(id, record, () => markWmsOperatorTaskDoneAction(id), 'Marked done.', 'A fresh sign-in is needed to mark this task done.')
  }

  return (
    <Card id="shop-refund-tasks" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('shop-refund-tasks')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`Refund in WooCommerce (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          IMS recorded these refunds and credit notes and has written nothing to WooCommerce: no refund, no status change, no note. Refund the customer in WooCommerce for the amount shown.
          When that refund is imported, IMS lists it under parked refunds: it cannot tell it from a separate refund, because it writes no marker to WooCommerce. There, confirm that it settles the credit note (IMS links it, raises no second credit note and resolves this task) or record it as a separate refund.
          Press Done only if no refund is to be made there. Your name and the time are recorded.
        </p>
      </div>
      <div className="space-y-3">
        {rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing on this page matches the filters. The page links below reach the others.</p>}
        {rows.map((task) => (
          <div key={task.id} className="rounded-lg border p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="space-y-0.5">
                <div className="font-medium">{`Refund ${task.amountText} in WooCommerce for order ${task.orderNumber}`}</div>
                <div className="text-xs text-muted-foreground">
                  {`${task.creditNoteNumber ? `Credit note ${task.creditNoteNumber}. ` : ''}IMS order `}
                  <Link className="underline underline-offset-2" href={`/sales/${task.orderId}`}>{task.orderNumber}</Link>
                  {`. Raised ${task.createdAt.slice(0, 10)}.`}
                </div>
              </div>
              <Button size="sm" variant="outline" disabled={pending(task.id)} onClick={() => done(task.id, `Order ${task.orderNumber}`)}>Done</Button>
            </div>
            <p className="rounded bg-muted p-2 text-sm">{task.queryText}</p>
            <RowStatus state={rowState[task.id]} />
          </div>
        ))}
      </div>
      {total > pageSize && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{`Tasks ${page * pageSize + 1} to ${Math.min(total, (page + 1) * pageSize)} of ${total}`}</span>
          <span className="flex gap-3">
            {page > 0 && <PageLink param="srPage" page={page - 1}>Previous</PageLink>}
            {(page + 1) * pageSize < total && <PageLink param="srPage" page={page + 1}>Next</PageLink>}
          </span>
        </div>
      )}
      {stepUpDialog}
    </Card>
  )
}
