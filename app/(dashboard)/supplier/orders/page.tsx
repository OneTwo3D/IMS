import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { requireAuth } from '@/lib/auth/server'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { getSupplierOrders } from '@/app/actions/supplier-portal'
import { formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { StatusBadge } from '@/components/ui/status-badge'

export const metadata: Metadata = { title: 'Purchase Orders — Supplier Portal' }


export default async function SupplierOrdersPage() {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const orders = await getSupplierOrders()
  const tz = await getDisplayTimeZone()

  return (
    <div className="space-y-4 max-w-4xl">
      <h1 className="text-2xl font-semibold">Purchase Orders</h1>
      <p className="text-sm text-muted-foreground">Orders placed with your company.</p>

      {orders.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground text-sm">No purchase orders yet.</div>
      ) : (
        <Table className="rounded-md border min-w-[600px]">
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
                <TableCell className="px-4 font-mono text-xs">{o.reference}</TableCell>
                <TableCell className="px-4 font-mono text-xs text-muted-foreground">{o.supplierRef ?? '—'}</TableCell>
                <TableCell className="px-4">
                  <StatusBadge domain="purchaseOrder" status={o.status} size="sm" />
                </TableCell>
                <TableCell className="px-4 text-muted-foreground">{o.lineCount}</TableCell>
                <TableCell className="px-4 text-muted-foreground text-xs">
                  {o.expectedDelivery ? formatDateTime(o.expectedDelivery, { day: 'numeric', month: 'short' }, tz) : '—'}
                </TableCell>
                <TableCell className="px-4 text-muted-foreground text-xs">
                  {formatDateTime(o.createdAt, { day: 'numeric', month: 'short', year: 'numeric' }, tz)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
