import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { listTags } from '@/app/actions/product-taxonomy'
import { AccessDenied } from '@/components/auth/access-denied'
import { TagsTable } from '@/components/taxonomy/tags-table'
import { authorizePage } from '@/lib/auth/server'
import { getProductMasterMap, isProductEditorEnabled } from '@/lib/domain/product-master/settings'

export const metadata: Metadata = { title: 'Tags' }
export const dynamic = 'force-dynamic'

/** Not found while `product_editor_enabled` is off. */
export default async function TagsPage() {
  const gate = await authorizePage('inventory.edit')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  // A switch that cannot be read is off.
  if (!(await isProductEditorEnabled().catch(() => false))) notFound()
  const [result, masters] = await Promise.all([listTags(), getProductMasterMap()])
  if (!result.ok) notFound()
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Tags</h1>
        <p className="mt-1 text-sm text-muted-foreground">The tags of the webshop, with a page in each language.</p>
      </div>
      <TagsTable tags={result.value} taxonomyReadOnly={masters.taxonomy !== 'ims'} translationsReadOnly={masters.translations !== 'ims'} />
    </div>
  )
}
