import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { requireAuth } from '@/lib/auth/server'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { MobileRecordCard, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import { getSupplierProducts } from '@/app/actions/supplier-portal'
import { StatusBadge } from '@/components/ui/status-badge'



export const metadata: Metadata = { title: 'My Products — Supplier Portal' }

export default async function SupplierProductsPage() {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const products = await getSupplierProducts()

  return (
    <div className="space-y-4 max-w-4xl">
      <h1 className="text-2xl font-semibold">My Products</h1>
      <p className="text-sm text-muted-foreground">Products linked to your company. No pricing or cost information is shown.</p>

      {products.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground text-sm">No products linked to your account.</div>
      ) : (
        <ResponsiveTableLayout
          mobile={
            <MobileRecordList>
              {products.map((p) => (
                <MobileRecordCard key={p.id} className="flex items-start gap-3">
                  {p.imageUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={p.imageUrl} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
                  ) : (
                    <div className="h-10 w-10 shrink-0 rounded bg-muted" />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-semibold break-words">{p.name}</p>
                    <p className="font-mono text-xs break-all">{p.sku}</p>
                    <p className="text-xs text-muted-foreground break-all">Your SKU: {p.supplierSku ?? '—'}</p>
                    <StatusBadge domain="productLifecycle" status={p.lifecycleStatus} size="sm" />
                  </div>
                </MobileRecordCard>
              ))}
            </MobileRecordList>
          }
          desktop={
            <Table className="rounded-md border">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="px-4 w-10"><span className="sr-only">Image</span></TableHead>
                  <TableHead className="px-4 text-xs">Name</TableHead>
                  <TableHead className="px-4 text-xs">SKU</TableHead>
                  <TableHead className="px-4 text-xs">Your SKU</TableHead>
                  <TableHead className="px-4 text-xs">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {products.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="px-4">
                      {p.imageUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img src={p.imageUrl} alt="" className="w-8 h-8 rounded object-cover" />
                      ) : (
                        <div className="w-8 h-8 rounded bg-muted" />
                      )}
                    </TableCell>
                    <TableCell className="px-4 min-w-40 font-semibold break-words">{p.name}</TableCell>
                    <TableCell className="px-4 font-mono text-xs">{p.sku}</TableCell>
                    <TableCell className="px-4 font-mono text-xs text-muted-foreground">{p.supplierSku ?? '—'}</TableCell>
                    <TableCell className="px-4">
                      <StatusBadge domain="productLifecycle" status={p.lifecycleStatus} size="sm" />
                    </TableCell>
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
