import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { Card } from '@/components/ui/card'
import { getPrestartRefundRecord } from '@/app/actions/refused-actions'
import { getPrestartRefundBookingForm } from '@/app/actions/prestart-refunds'
import { PrestartRefundBookingForm } from './booking-form'

export const metadata: Metadata = {
  title: 'Shop refund record',
}

export const dynamic = 'force-dynamic'

/** What the shop stated about one refund IMS cannot book, and (switch `prestart_refund_booking_enabled`) the form that books what came back. */
export default async function ShopRefundRecordPage({ params }: { params: Promise<{ recordId: string }> }) {
  const { recordId } = await params
  const record = await getPrestartRefundRecord(recordId)
  if (!record) notFound()
  const booking = record.open ? await getPrestartRefundBookingForm(recordId) : null
  const closed = record.open
    ? 'Open'
    : `Closed${record.closedAt ? ` ${record.closedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}${record.closedBy ? ` by ${record.closedBy}` : ''}: ${record.outcome ?? 'outcome not recorded'}`
  const facts: Array<[string, string]> = [
    ['Shop refund', record.shopRefundId],
    ['Refunded on', record.refundedOn ?? 'not known'],
    ['Sale settled on', record.saleSettledOn ?? 'not known'],
    ['Amount refunded', record.amount ? `${record.currency ?? ''} ${record.amount}`.trim() : 'not known'],
    ['State', closed],
  ]
  return (
    <div className="space-y-4">
      <Link className="text-sm underline underline-offset-2" href="/sync/exceptions#refused-actions">Back to Sync Exceptions</Link>
      <Card className="p-4 space-y-3">
        <h1 className="text-sm font-semibold">{`Shop refund record: order ${record.orderNumber}`}</h1>
        <p className="text-xs text-muted-foreground">{booking ? 'What the shop stated about this refund.' : 'What the shop stated about this refund. Nothing is booked from this page.'}</p>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          {facts.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {record.task && <p className="text-xs text-muted-foreground">{record.task}</p>}
        {record.creditNoteReminder && <p className="text-sm font-medium">{record.creditNoteReminder}</p>}
        {record.hasGiftCard && <p className="text-sm font-medium">Check that the gift card was cancelled.</p>}
        {record.lines.length === 0 ? <p className="text-sm">No items named (money only).</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="pr-3">SKU</th><th className="pr-3">Name in the shop</th><th className="pr-3">Refunded</th><th className="pr-3">Ordered</th><th>Product in IMS</th>
                </tr>
              </thead>
              <tbody>
                {record.lines.map((line, index) => (
                  <tr key={index} className="border-t align-top">
                    <td className="pr-3">{line.sku || 'no SKU'}</td>
                    <td className="pr-3">{`${line.name ?? ''}${line.isGiftCard ? ' (gift card)' : ''}${line.isKit ? ' (kit)' : ''}`}</td>
                    <td className="pr-3">{Number(line.refundedQuantity)}</td>
                    <td className="pr-3">{line.orderedQuantity === null ? 'not known' : Number(line.orderedQuantity)}</td>
                    <td>{line.product ? <Link className="underline underline-offset-2" href={`/inventory/${line.product.id}`}>{`${line.product.sku} ${line.product.name}`}</Link> : 'not found'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {booking && (
        <Card className="p-4 space-y-3">
          <h2 className="text-sm font-semibold">Book what came back</h2>
          {booking.refusal ? <p className="text-sm">{booking.refusal}</p> : <PrestartRefundBookingForm recordId={recordId} form={booking} />}
        </Card>
      )}
    </div>
  )
}
