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
 * #1132 R2-LOW-6: refund deletes that need a person: a credit note Xero holds voided while the IMS refund still stands, or a void entry that gave
 * up. Not warehouse queries. Done records who and when and changes nothing in Xero, the warehouse or the refund.
 */
export function RefundDeleteTasksSection({ data }: { data: RefundDeleteTaskPage }) {
  const { rows, total, page, pageSize } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()

  if (total === 0) return null

  function done(id: string, record: string) {
    void run(id, record, () => markWmsOperatorTaskDoneAction(id), 'Marked done.', 'A fresh sign-in is needed to mark this task done.')
  }

  return (
    <Card id="refund-delete-tasks" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('refund-delete-tasks')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`Refund deletes that need you (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          A refund being deleted that IMS could not finish on its own. Each task says what Xero holds and what to do. Pressing Done only records that
          you have dealt with it: it changes nothing in Xero, in the warehouse or on the refund. A task closes by itself when the refund is deleted.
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
            {page > 0 && <PageLink param="rdPage" page={page - 1}>Previous</PageLink>}
            {(page + 1) * pageSize < total && <PageLink param="rdPage" page={page + 1}>Next</PageLink>}
          </span>
        </div>
      )}
      {stepUpDialog}
    </Card>
  )
}
