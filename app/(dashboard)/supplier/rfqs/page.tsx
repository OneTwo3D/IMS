import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { requireAuth } from '@/lib/auth/server'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { MobileRecordCard, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import { getSupplierRfqs } from '@/app/actions/supplier-portal'
import { formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { StatusBadge } from '@/components/ui/status-badge'
import { SUPPLIER_STATUS_LABELS } from '../orders/status-labels'

export const metadata: Metadata = { title: 'RFQs — Supplier Portal' }

export default async function SupplierRfqsPage() {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const rfqs = await getSupplierRfqs()
  const tz = await getDisplayTimeZone()
  const date = (value: string) => formatDateTime(value, { day: 'numeric', month: 'short', year: 'numeric' }, tz)

  return (
    <div className="space-y-4 max-w-4xl">
      <h1 className="text-2xl font-semibold">Requests for Quotation</h1>
      <p className="text-sm text-muted-foreground">RFQs addressed to your company. Open one to view its details and submit a quote.</p>

      {rfqs.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground text-sm">No RFQs at this time.</div>
      ) : (
        <ResponsiveTableLayout
          mobile={
            <MobileRecordList>
              {rfqs.map((r) => (
                <MobileRecordCard key={r.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/supplier/rfqs/${r.id}`} className="inline-flex min-h-11 items-center font-mono text-primary underline underline-offset-2">{r.reference}</Link>
                    <StatusBadge domain="purchaseOrder" status={r.status} label={SUPPLIER_STATUS_LABELS[r.status]} size="sm" />
                  </div>
                  <p className="text-sm text-muted-foreground">{r.lineCount} item{r.lineCount === 1 ? '' : 's'} · {date(r.createdAt)}</p>
                </MobileRecordCard>
              ))}
            </MobileRecordList>
          }
          desktop={
            <Table className="rounded-md border">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="px-4 text-xs">Reference</TableHead>
                  <TableHead className="px-4 text-xs">Status</TableHead>
                  <TableHead className="px-4 text-xs">Items</TableHead>
                  <TableHead className="px-4 text-xs">Date</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rfqs.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="px-4">
                      <Link href={`/supplier/rfqs/${r.id}`} className="font-mono text-primary underline underline-offset-2">{r.reference}</Link>
                    </TableCell>
                    <TableCell className="px-4">
                      <StatusBadge domain="purchaseOrder" status={r.status} label={SUPPLIER_STATUS_LABELS[r.status]} size="sm" />
                    </TableCell>
                    <TableCell className="px-4 text-muted-foreground">{r.lineCount}</TableCell>
                    <TableCell className="px-4 text-muted-foreground text-xs">{date(r.createdAt)}</TableCell>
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
