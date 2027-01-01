import type { Metadata } from 'next'
import { Suspense } from 'react'
import { ListSkeleton } from '@/components/loading/page-skeletons'
import { listProductCategories, listProductSupplierOptions, listProducts, getVariableProducts } from '@/app/actions/products'
import type { SortField, SortDir } from '@/app/actions/products'
import { countPendingHsProposals } from '@/app/actions/hs-proposals'
import { getStockUnitOptions } from '@/app/actions/settings'
import { ProductFilters } from './product-filters'
import { ProductTable } from '@/components/inventory/product-table'
import { InventoryHeader } from './inventory-header'
import { getSession, requireInternalUser } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import Link from 'next/link'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { translationSwitchesOn } from '@/lib/domain/product-master/translate/settings'
import { db } from '@/lib/db'
import { shopStatuses } from '@/lib/domain/product-master/list-status'
import { SHOP_VISIBILITIES } from '@/lib/products/list-filter'
import type { ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'

export const metadata: Metadata = { title: 'Inventory' }

type SearchParams = {
  search?: string
  type?: string
  lifecycleStatus?: string
  categoryId?: string
  supplierId?: string
  shopVisibility?: string
  giftCard?: string
  page?: string
  sort?: string
  dir?: string
  /** `1` opens the Add Product dialog (the empty list's "Add one" link and /inventory/new). */
  create?: string
}

/**
 * The gate first, then the skeleton while the list is read. Not a loading.tsx: that would also wrap the record
 * pages below this folder and turn their 404 into a 200.
 */
export default async function InventoryPage(props: { searchParams: Promise<SearchParams> }) {
  await requireInternalUser()
  return (
    <Suspense fallback={<ListSkeleton />}>
      <InventoryList {...props} />
    </Suspense>
  )
}

async function InventoryList({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  const sp = await searchParams
  const session = await getSession()
  const canEdit = !!session && hasPermission(session.user.role, 'inventory.edit')
  const canEditPrices = !!session && hasPermission(session.user.role, 'inventory.prices')
  const page = parseInt(sp.page ?? '1')
  const savedColumns = await readSavedColumns(SAVED_COLUMNS_KEYS.products)
  // The product editor's pages are linked only while it is switched on; a switch that cannot be read is off.
  const editorOn = canEdit && (await isProductEditorEnabled().catch(() => false))
  // A switch that cannot be read is off.
  const translationsOn = editorOn && (await translationSwitchesOn(db).catch(() => false))
  const shopVisibility = editorOn ? SHOP_VISIBILITIES.find((value) => value === sp.shopVisibility) : undefined

  const [result, variableProducts, stockUnitOptions, categories, supplierOptions, hsReviewCount] = await Promise.all([
    listProducts({
      search: sp.search,
      type: sp.type as ProductType | 'ALL' | undefined,
      lifecycleStatus: sp.lifecycleStatus as ProductLifecycleStatus | 'ALL' | undefined,
      categoryId: sp.categoryId,
      supplierId: sp.supplierId,
      shopVisibility,
      giftCard: sp.giftCard === 'unanswered' ? 'unanswered' : undefined,
      page,
      sort: (sp.sort as SortField) || undefined,
      dir: (sp.dir as SortDir) || undefined,
    }),
    getVariableProducts(),
    getStockUnitOptions(),
    listProductCategories(),
    listProductSupplierOptions(),
    // A failing count must not take the Products page down: the page renders without the count (no button).
    canEdit
      ? countPendingHsProposals().catch((error: unknown) => {
          console.error('Products page: pending HS proposal count failed', error instanceof Error ? error.message : error)
          return null
        })
      : Promise.resolve(null),
  ])

  // For the rows of this page only, in a fixed number of queries.
  const shopStatus = editorOn ? await shopStatuses(result.products.map((product) => product.id)) : undefined

  return (
    <div className="space-y-4">
      <InventoryHeader total={result.total} variableProducts={variableProducts} stockUnitOptions={stockUnitOptions} productCategories={categories} supplierOptions={supplierOptions} hsReviewCount={hsReviewCount} canEditPrices={canEditPrices} listParams={{ ...sp, shopVisibility }} openCreate={canEdit && sp.create === '1'} />

      {editorOn ? (
        <nav aria-label="Product editor" className="flex gap-4 text-sm">
          <Link href="/inventory/brands" className="underline">Brands</Link>
          <Link href="/inventory/attributes" className="underline">Attributes</Link>
          <Link href="/inventory/tags" className="underline">Tags</Link>
          {translationsOn ? <Link href="/inventory/translations" className="underline">Translations</Link> : null}
        </nav>
      ) : null}

      <ProductFilters
        search={sp.search}
        type={sp.type}
        lifecycleStatus={sp.lifecycleStatus ?? 'ALL'}
        categoryId={sp.categoryId}
        productCategories={categories}
        supplierId={sp.supplierId}
        shopVisibility={editorOn ? (shopVisibility ?? '') : undefined}
        giftCard={sp.giftCard}
        supplierOptions={supplierOptions}
        canSeeStockValue={canEditPrices}
        savedColumns={savedColumns}
      />

      <ProductTable
        products={result.products}
        total={result.total}
        page={result.page}
        pageSize={result.pageSize}
        searchParams={{ search: sp.search, type: sp.type, lifecycleStatus: sp.lifecycleStatus, categoryId: sp.categoryId, supplierId: sp.supplierId, shopVisibility, giftCard: sp.giftCard, sort: sp.sort, dir: sp.dir }}
        shopStatus={shopStatus}
        canEdit={canEdit}
        canEditPrices={canEditPrices}
        canSeeStockValue={canEditPrices}
        savedColumns={savedColumns}
      />
    </div>
  )
}
