'use client'

import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import { useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { markWmsOperatorTaskDoneAction, type WmsOperatorTaskPage } from '@/app/actions/wms-operator-tasks'
import { PageLink } from './page-link'
import { RowStatus, useRowActions } from './row-actions'

/**
 * Queries a person has to raise in the warehouse's own system. IMS writes no comment to a warehouse order (the warehouse's staff do not read
 * them, and the API cannot raise a query), so each of these is the text to paste into a new query. Done records who and when.
 */
export function WmsOperatorTasksSection({ data }: { data: WmsOperatorTaskPage }) {
  const { rows, total, page, pageSize } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()
  const [copied, setCopied] = useState<string | null>(null)
  const [copyError, setCopyError] = useState('')

  if (total === 0) return null

  async function copy(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
    } catch {
      setCopyError('The text could not be copied. Select it and copy it by hand.')
    }
  }

  function done(id: string, record: string) {
    void run(id, record, () => markWmsOperatorTaskDoneAction(id), 'Marked done.', 'A fresh sign-in is needed to mark this task done.')
  }

  return (
    <Card id="wms-operator-tasks" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('wms-operator-tasks')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`Raise a warehouse query (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          IMS no longer writes notes on warehouse orders: the warehouse does not read them and a query cannot be raised from IMS. For each task, raise a query in the warehouse&apos;s own system with the text below, then press Done.
          Your name and the time are recorded. A partial-removal task is checked first: Done is refused until every listed line is gone from the warehouse order.
        </p>
      </div>
      {copyError && <p role="alert" className="text-sm text-destructive">{copyError}</p>}
      <div className="space-y-3">
        {rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing on this page matches the filters. The page links below reach the others.</p>}
        {rows.map((task) => (
          <div key={task.id} className="rounded-lg border p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="space-y-0.5">
                <div className="font-medium">{`Raise a warehouse query for order ${task.warehouseOrder}`}</div>
                <div className="text-xs text-muted-foreground">
                  {`${task.reasonLabel}. IMS order `}
                  <Link className="underline underline-offset-2" href={`/sales/${task.orderId}`}>{task.orderNumber}</Link>
                  {`. Raised ${task.createdAt.slice(0, 10)}.`}
                </div>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => copy(task.id, task.queryText)}>{copied === task.id ? 'Copied' : 'Copy text'}</Button>
                <Button size="sm" disabled={pending(task.id)} onClick={() => done(task.id, `Order ${task.warehouseOrder}`)}>Done</Button>
              </div>
            </div>
            <p className="rounded bg-muted p-2 text-sm select-all">{task.queryText}</p>
            <RowStatus state={rowState[task.id]} />
          </div>
        ))}
      </div>
      {total > pageSize && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{`Tasks ${page * pageSize + 1} to ${Math.min(total, (page + 1) * pageSize)} of ${total}`}</span>
          <span className="flex gap-3">
            {page > 0 && <PageLink param="wqPage" page={page - 1}>Previous</PageLink>}
            {(page + 1) * pageSize < total && <PageLink param="wqPage" page={page + 1}>Next</PageLink>}
          </span>
        </div>
      )}
      {stepUpDialog}
    </Card>
  )
}
