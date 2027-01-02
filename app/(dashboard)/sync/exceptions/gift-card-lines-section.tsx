'use client'

import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import Link from 'next/link'
import { resolveGiftCardLineAction, type GiftCardLinePage } from '@/app/actions/gift-card-line-resolution'
import { PageLink } from './page-link'
import { RowStatus, useRowActions } from './row-actions'

/**
 * Orders whose invoice is held because the store could not say whether a line is a gift card. Each line takes an explicit answer (there is no default and no pre-selected button): the answer is recorded with who gave it
 * and when, and used the next time the order is imported from WooCommerce.
 */
export function GiftCardLinesSection({ data }: { data: GiftCardLinePage }) {
  const { rows, total, page, pageSize } = data
  const { run, pending, rows: rowState, stepUpDialog } = useRowActions()

  if (total === 0) return null

  function answer(salesOrderId: string, lineId: number, isGiftCard: boolean, record: string) {
    void run(`${salesOrderId}:${lineId}`, record, () => resolveGiftCardLineAction(salesOrderId, lineId, isGiftCard), 'Saved.', 'A fresh sign-in is needed to record this answer.')
  }

  return (
    <Card id="gift-card-lines" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('gift-card-lines')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">{`Gift card or not? Order lines the store could not settle (${total})`}</h2>
        <p className="text-xs text-muted-foreground">
          These orders are held because the store did not say whether a line is a gift card (a custom line, or a product that has since been deleted). Mark each line, then re-import the order from WooCommerce.
          Your name and the time are recorded with the answer. A line the store did flag keeps the store&apos;s answer.
        </p>
      </div>
      <div className="space-y-3">
        {rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing on this page matches the filters. The page links below reach the others.</p>}
        {rows.map((order) => (
          <div key={order.salesOrderId} className="rounded-lg border p-3 space-y-2">
            <div className="text-sm font-medium">Order <Link className="underline underline-offset-2" href={`/sales/${order.salesOrderId}`}>{order.orderNumber}</Link></div>
            {order.lines.map((line) => (
              <div key={line.externalLineItemId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <div>
                  <div>{line.description}{line.sku ? ` (${line.sku})` : ''}{line.quantity ? ` x ${line.quantity}` : ''}</div>
                  <div className="text-xs text-muted-foreground">
                    {line.answer === null ? 'No answer yet.' : `Marked ${line.answer ? 'a gift card' : 'not a gift card'}${line.answeredBy ? ` by ${line.answeredBy}` : ''}${line.answeredAt ? ` on ${line.answeredAt.slice(0, 10)}` : ''}.`}
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" disabled={pending(`${order.salesOrderId}:${line.externalLineItemId}`) || line.answer === true} onClick={() => answer(order.salesOrderId, line.externalLineItemId, true, `Order ${order.orderNumber}`)}>Gift card</Button>
                  <Button size="sm" variant="outline" disabled={pending(`${order.salesOrderId}:${line.externalLineItemId}`) || line.answer === false} onClick={() => answer(order.salesOrderId, line.externalLineItemId, false, `Order ${order.orderNumber}`)}>Not a gift card</Button>
                </div>
                <div className="w-full"><RowStatus state={rowState[`${order.salesOrderId}:${line.externalLineItemId}`]} /></div>
              </div>
            ))}
          </div>
        ))}
      </div>
      {total > pageSize && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{`Orders ${page * pageSize + 1} to ${Math.min(total, (page + 1) * pageSize)} of ${total}`}</span>
          <span className="flex gap-3">
            {page > 0 && <PageLink param="gcPage" page={page - 1}>Previous</PageLink>}
            {(page + 1) * pageSize < total && <PageLink param="gcPage" page={page + 1}>Next</PageLink>}
          </span>
        </div>
      )}
      {stepUpDialog}
    </Card>
  )
}
