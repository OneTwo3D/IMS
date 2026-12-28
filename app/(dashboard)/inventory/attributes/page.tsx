import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { listAttributes } from '@/app/actions/product-taxonomy'
import { AccessDenied } from '@/components/auth/access-denied'
import { AttributesTable } from '@/components/taxonomy/attributes-table'
import { authorizePage } from '@/lib/auth/server'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

export const metadata: Metadata = { title: 'Attributes' }
export const dynamic = 'force-dynamic'

/** Not found while `product_editor_enabled` is off. */
export default async function AttributesPage() {
  const gate = await authorizePage('inventory.edit')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  // A switch that cannot be read is off.
  if (!(await isProductEditorEnabled().catch(() => false))) notFound()
  const result = await listAttributes()
  if (!result.ok) notFound()
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Attributes</h1>
        <p className="mt-1 text-sm text-muted-foreground">What a product can say about itself beyond its texts, and what variations differ in.</p>
      </div>
      <AttributesTable attributes={result.value} />
    </div>
  )
}
