import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { listBrands } from '@/app/actions/product-taxonomy'
import { AccessDenied } from '@/components/auth/access-denied'
import { BrandsTable } from '@/components/taxonomy/brands-table'
import { authorizePage } from '@/lib/auth/server'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

export const metadata: Metadata = { title: 'Brands' }
export const dynamic = 'force-dynamic'

/** Not found while `product_editor_enabled` is off. */
export default async function BrandsPage() {
  const gate = await authorizePage('inventory.edit')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  // A switch that cannot be read is off.
  if (!(await isProductEditorEnabled().catch(() => false))) notFound()
  const result = await listBrands()
  if (!result.ok) notFound()
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Brands</h1>
        <p className="mt-1 text-sm text-muted-foreground">The brands of the webshop, with a page in each language.</p>
      </div>
      <BrandsTable brands={result.value} />
    </div>
  )
}
