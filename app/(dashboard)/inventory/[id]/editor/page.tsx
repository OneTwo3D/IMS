import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'

import { getProductEditor } from '@/app/actions/product-master'
import { getProductCategories, getProductTaxonomy } from '@/app/actions/product-taxonomy'
import { AccessDenied } from '@/components/auth/access-denied'
import { EditorShell } from '@/components/inventory/editor/editor-shell'
import { ProductTabs } from '@/components/inventory/editor/product-tabs'
import { authorizePage } from '@/lib/auth/server'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { translationSwitchesOn } from '@/lib/domain/product-master/translate/settings'

export const metadata: Metadata = { title: 'Webshop' }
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
  const taxonomy = await getProductTaxonomy(id)
  const { code: currency } = await getBaseCurrencyDisplay()
  const { product } = result.value
  const reviewScreen = await translationSwitchesOn(db).catch(() => false)
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link className="underline" href="/inventory">Products</Link> / {product.sku}</p>
        <h1 className="text-2xl font-semibold">{product.name}</h1>
        <p className="text-sm text-muted-foreground">SKU {product.sku}</p>
      </div>
      <ProductTabs productId={product.id} current="editor" />
      <EditorShell editor={result.value} currency={currency} categories={categories.ok ? categories.value : null} taxonomy={taxonomy.ok ? taxonomy.value : null}
        reviewScreen={reviewScreen} categoriesRefused={categories.ok ? undefined : categories.message} taxonomyRefused={taxonomy.ok ? undefined : taxonomy.message} />
    </div>
  )
}
