import Link from 'next/link'
import { getShopRefundsLeftToTasks } from '@/app/actions/prestart-refunds'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

/** Shop refunds of an order held as history that IMS did not record as refunds. Nothing is drawn where there are none. */
export async function ShopRefundsCard({ orderId }: { orderId: string }) {
  const refunds = await getShopRefundsLeftToTasks(orderId)
  if (refunds.length === 0) return null
  return (
    <Card>
      <CardHeader><CardTitle>Shop refunds not recorded in IMS</CardTitle></CardHeader>
      <CardContent className="space-y-2">
        <p className="text-sm text-muted-foreground">This order was sent before IMS started. IMS makes no credit note and books no stock for these refunds by itself.</p>
        <ul className="space-y-1 text-sm">
          {refunds.map((refund) => (
            <li key={refund.recordId} className="flex flex-wrap items-center gap-x-3">
              {refund.canOpen
                ? <Link href={`/sync/exceptions/shop-refunds/${refund.recordId}`} className="font-mono text-primary underline underline-offset-2">{`Shop refund ${refund.shopRefundId}`}</Link>
                : <span className="font-mono">{`Shop refund ${refund.shopRefundId}`}</span>}
              {refund.refundedOn && <span>{refund.refundedOn}</span>}
              {refund.amount && <span>{`${refund.currency ?? ''} ${refund.amount}`.trim()}</span>}
              <span className="text-muted-foreground">{refund.open ? 'Task open' : 'Task closed'}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}
