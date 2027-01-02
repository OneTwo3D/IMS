'use client'

import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { markWmsOperatorTaskDoneAction, type RefundDeleteTaskPage } from '@/app/actions/wms-operator-tasks'
import { PageLink } from './page-link'
import { RowStatus, useRowActions } from './row-actions'

/**
 * Returns booked by the scanner with units the order does not account for (the operator confirmed them). Not warehouse queries. The units are in
 * stock already; Done records who and when and changes no stock.
 */
export function ScannedReturnTasksSection({ data }: { data: RefundDeleteTaskPage }) {
  const { rows, total, page, pageSize } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()

  if (total === 0) return null

  function done(id: string, record: string) {
    void run(id, record, () => markWmsOperatorTaskDoneAction(id), 'Marked done.', 'A fresh sign-in is needed to mark this task done.')
  }

  return (
    <Card id="scanned-return-tasks" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('scanned-return-tasks')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`Returns to check (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          Returns booked with the scanner or with Book arrival that held a product not on the order, or more than was shipped less already returned. The units are in
          stock. Pressing Done only records that you have checked: it changes no stock. Correct a wrong booking with a stock adjustment.
        </p>
      </div>
      <div className="space-y-3">
        {rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing on this page matches the filters. The page links below reach the others.</p>}
        {rows.map((task) => (
          <div key={task.id} className="rounded-lg border p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="space-y-0.5">
                <div className="font-medium">{task.reasonLabel}</div>
                <div className="text-xs text-muted-foreground">
                  {'IMS order '}
                  <Link className="underline underline-offset-2" href={`/sales/${task.orderId}`}>{task.orderNumber}</Link>
                  {`. Raised ${task.createdAt.slice(0, 10)}.`}
                </div>
              </div>
              <Button size="sm" disabled={pending(task.id)} onClick={() => done(task.id, `Order ${task.orderNumber}`)}>Done</Button>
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
            {page > 0 && <PageLink param="srtPage" page={page - 1}>Previous</PageLink>}
            {(page + 1) * pageSize < total && <PageLink param="srtPage" page={page + 1}>Next</PageLink>}
          </span>
        </div>
      )}
      {stepUpDialog}
    </Card>
  )
}
