import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'

import { getProductEditor } from '@/app/actions/product-master'
import { getProductCategories } from '@/app/actions/product-taxonomy'
import { AccessDenied } from '@/components/auth/access-denied'
import { EditorShell } from '@/components/inventory/editor/editor-shell'
import { ProductCategories } from '@/components/inventory/editor/product-categories'
import { ProductTabs } from '@/components/inventory/editor/product-tabs'
import { authorizePage } from '@/lib/auth/server'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'

export const metadata: Metadata = { title: 'Webshop page' }
export const dynamic = 'force-dynamic'

/** The second tab of a product: its page in the webshop. Not found while `product_editor_enabled` is off. */
export default async function ProductEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const gate = await authorizePage('inventory.edit')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  // A switch that cannot be read is off.
  if (!(await isProductEditorEnabled().catch(() => false))) notFound()
  const { id } = await params
  const result = await getProductEditor(id)
  if (!result.ok) notFound()
  const categories = await getProductCategories(id)
  const { product } = result.value
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link className="underline" href="/inventory">Products</Link> / {product.sku}</p>
        <h1 className="text-2xl font-semibold">Webshop page of {product.name}</h1>
      </div>
      <ProductTabs productId={product.id} current="editor" />
      <EditorShell editor={result.value} />
      {categories.ok ? <ProductCategories productId={product.id} readOnly={result.value.masters.taxonomy !== 'ims'} {...categories.value} /> : null}
    </div>
  )
}
