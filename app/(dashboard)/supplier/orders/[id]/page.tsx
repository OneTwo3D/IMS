import type { Metadata } from 'next'
import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { ChevronLeft } from 'lucide-react'
import { requireAuth } from '@/lib/auth/server'
import { getSupplierOrderDetail } from '@/app/actions/supplier-portal'
import { formatCalendarDate, formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { StatusBadge } from '@/components/ui/status-badge'
import { MobileRecordCard, MobileRecordField, MobileRecordList } from '@/components/ui/mobile-records'
import { formatSupplierMoney } from '../../money'
import { SUPPLIER_STATUS_LABELS } from '../status-labels'

export const metadata: Metadata = { title: 'Purchase Order — Supplier Portal' }

type Props = { params: Promise<{ id: string }> }

const LONG_DATE = { day: 'numeric', month: 'long', year: 'numeric' } as const

export default async function SupplierOrderDetailPage({ params }: Props) {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const { id } = await params
  const data = await getSupplierOrderDetail(id)
  if (!data) notFound()
  const { po, lines } = data
  const tz = await getDisplayTimeZone()
  const money = (value: number) => formatSupplierMoney(value, po.currency)

  return (
    <div className="space-y-4 max-w-4xl">
      <div className="flex flex-wrap items-center gap-2">
        <Link href="/supplier/orders" aria-label="Back to purchase orders" className="inline-flex size-9 items-center justify-center text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </Link>
        <h1 className="text-2xl font-semibold font-mono">{po.reference}</h1>
        <StatusBadge domain="purchaseOrder" status={po.status} label={SUPPLIER_STATUS_LABELS[po.status]} />
      </div>

      <dl className="grid grid-cols-1 gap-4 rounded-md border p-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">Order date</dt>
          <dd className="font-medium">{formatDateTime(po.createdAt, LONG_DATE, tz)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Required delivery</dt>
          <dd className="font-medium">{po.expectedDelivery ? formatCalendarDate(po.expectedDelivery, LONG_DATE) : 'Not stated'}</dd>
        </div>
        {po.supplierRef && (
          <div>
            <dt className="text-muted-foreground">Your reference</dt>
            <dd className="font-medium break-words">{po.supplierRef}</dd>
          </div>
        )}
        {po.shipTo && (
          <div>
            <dt className="text-muted-foreground">Deliver to</dt>
            <dd className="font-medium">
              {[po.shipTo.name, ...po.shipTo.addressLines].map((line, i) => <span key={i} className="block break-words">{line}</span>)}
            </dd>
          </div>
        )}
        {po.buyerNotes && (
          <div className="sm:col-span-2">
            <dt className="text-muted-foreground">Notes</dt>
            <dd className="whitespace-pre-wrap break-words">{po.buyerNotes}</dd>
          </div>
        )}
      </dl>

      {lines.length > 0 && (
        <MobileRecordList>
          {lines.map((l) => (
            <MobileRecordCard key={l.id}>
              <p className="font-semibold break-words">{l.productName}</p>
              <p className="font-mono text-xs text-muted-foreground break-all">
                {l.productSku}{l.supplierSku ? ` · your SKU ${l.supplierSku}` : ''}
              </p>
              <div className="mt-2 grid grid-cols-2 gap-2 md:grid-cols-4">
                <MobileRecordField label="Quantity" value={l.purchaseUnitQty != null && l.purchaseUnitName ? `${l.qty} (${l.purchaseUnitQty} ${l.purchaseUnitName})` : l.qty} />
                <MobileRecordField label="Unit price" value={money(l.unitPrice)} />
                <MobileRecordField label="Line total" value={money(l.total)} />
                {l.discount > 0 && <MobileRecordField label="Discount included" value={money(l.discount)} />}
                {l.expectedDelivery && <MobileRecordField label="Delivery" value={formatCalendarDate(l.expectedDelivery, { day: 'numeric', month: 'short', year: 'numeric' })} />}
              </div>
            </MobileRecordCard>
          ))}
        </MobileRecordList>
      )}

      <dl className="ml-auto grid max-w-sm grid-cols-[1fr_auto] gap-x-6 gap-y-1 rounded-md border p-4 text-sm tabular-nums">
        <dt>Subtotal (after discounts)</dt><dd className="text-right">{money(po.subtotal)}</dd>
        {po.orderDiscount > 0 && <><dt className="text-muted-foreground">Order discount included above</dt><dd className="text-right text-muted-foreground">{money(po.orderDiscount)}</dd></>}
        {po.tax > 0 && <><dt>Tax</dt><dd className="text-right">{money(po.tax)}</dd></>}
        {po.additionalCosts > 0 && <><dt>Additional costs</dt><dd className="text-right">{money(po.additionalCosts)}</dd></>}
        <dt className="font-semibold">Total</dt><dd className="text-right font-semibold">{money(po.total)}</dd>
      </dl>
    </div>
  )
}
