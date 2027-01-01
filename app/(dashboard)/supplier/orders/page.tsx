import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { requireAuth } from '@/lib/auth/server'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { MobileRecordCard, MobileRecordField, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import { getSupplierOrders } from '@/app/actions/supplier-portal'
import { formatCalendarDate, formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { StatusBadge } from '@/components/ui/status-badge'
import { SUPPLIER_STATUS_LABELS } from './status-labels'

export const metadata: Metadata = { title: 'Purchase Orders — Supplier Portal' }


export default async function SupplierOrdersPage() {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const orders = await getSupplierOrders()
  const tz = await getDisplayTimeZone()
  const expected = (value: string | null) => value ? formatCalendarDate(value, { day: 'numeric', month: 'short', year: 'numeric' }) : '—'
  const ordered = (value: string) => formatDateTime(value, { day: 'numeric', month: 'short', year: 'numeric' }, tz)

  return (
    <div className="space-y-4 max-w-4xl">
      <h1 className="text-2xl font-semibold">Purchase Orders</h1>
      <p className="text-sm text-muted-foreground">Orders placed with your company. Open one to see what to supply.</p>

      {orders.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground text-sm">No purchase orders yet.</div>
      ) : (
        <ResponsiveTableLayout
          mobile={
            <MobileRecordList>
              {orders.map((o) => (
                <MobileRecordCard key={o.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/supplier/orders/${o.id}`} className="inline-flex min-h-11 items-center font-mono text-primary underline underline-offset-2">{o.reference}</Link>
                    <StatusBadge domain="purchaseOrder" status={o.status} label={SUPPLIER_STATUS_LABELS[o.status]} size="sm" />
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <MobileRecordField label="Your ref" value={o.supplierRef ?? '—'} className="break-words" />
                    <MobileRecordField label="Items" value={o.lineCount} />
                    <MobileRecordField label="Expected" value={expected(o.expectedDelivery)} />
                    <MobileRecordField label="Date" value={ordered(o.createdAt)} />
                  </div>
                </MobileRecordCard>
              ))}
            </MobileRecordList>
          }
          desktop={
            <Table className="rounded-md border">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="px-4 text-xs">Reference</TableHead>
                  <TableHead className="px-4 text-xs">Your Ref</TableHead>
                  <TableHead className="px-4 text-xs">Status</TableHead>
                  <TableHead className="px-4 text-xs">Items</TableHead>
                  <TableHead className="px-4 text-xs">Expected</TableHead>
                  <TableHead className="px-4 text-xs">Date</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orders.map((o) => (
                  <TableRow key={o.id}>
                    <TableCell className="px-4">
                      <Link href={`/supplier/orders/${o.id}`} className="font-mono text-xs text-primary underline underline-offset-2">{o.reference}</Link>
                    </TableCell>
                    <TableCell className="px-4 font-mono text-xs text-muted-foreground">{o.supplierRef ?? '—'}</TableCell>
                    <TableCell className="px-4">
                      <StatusBadge domain="purchaseOrder" status={o.status} label={SUPPLIER_STATUS_LABELS[o.status]} size="sm" />
                    </TableCell>
                    <TableCell className="px-4 text-muted-foreground">{o.lineCount}</TableCell>
                    <TableCell className="px-4 text-muted-foreground text-xs">{expected(o.expectedDelivery)}</TableCell>
                    <TableCell className="px-4 text-muted-foreground text-xs">{ordered(o.createdAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          }
        />
      )}
    </div>
  )
}
