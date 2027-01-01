'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Plus, Download, Ellipsis, FileSearch } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { CsvImportButton } from '@/components/inventory/csv-import-button'
import { ProductForm } from '@/components/inventory/product-form'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { createProduct } from '@/app/actions/products'
import { importProductsCsv } from '@/app/actions/import'
import { productExportHref } from '@/lib/products/export-href'
import { hsReviewButton } from '@/lib/inventory/hs-review-button'

type VariableProduct = { id: string; sku: string; name: string }
type ProductCategoryOption = { id: string; name: string; parentId: string | null; path: string }
type SupplierOption = { id: string; name: string }

type Props = {
  total: number
  variableProducts: VariableProduct[]
  stockUnitOptions: string[]
  productCategories: ProductCategoryOption[]
  supplierOptions: SupplierOption[]
  /** Pending HS code proposals; null when the user cannot edit products (no button). */
  hsReviewCount: number | null
  /** May the person set prices? The new product form offers the price fields and the free-of-charge box by it. */
  canEditPrices: boolean
  /** The list page's URL parameters: "Export CSV" exports the list as filtered. */
  listParams: Record<string, string | undefined>
  /** The URL asks for the Add Product dialog. */
  openCreate?: boolean
}

export function InventoryHeader({ total, variableProducts, stockUnitOptions, productCategories, supplierOptions, hsReviewCount, canEditPrices, listParams, openCreate = false }: Props) {
  const exportHref = productExportHref(listParams)
  const hsReview = hsReviewButton(hsReviewCount)
  const router = useRouter()
  const [showCreate, setShowCreate] = useState(false)

  function closeCreate() {
    setShowCreate(false)
    // Drop the parameter, or the dialog would stay open.
    if (openCreate) router.replace('/inventory')
  }

  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {total} product{total !== 1 ? 's' : ''}
          </p>

          <div className="hidden items-center gap-2 sm:flex">
            {hsReview && (
              <Link href={hsReview.href} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                <FileSearch className="h-4 w-4 mr-1" />{hsReview.label}
              </Link>
            )}
            <a href="/api/export/products?template=1" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              <Download className="h-4 w-4 mr-1" />Template
            </a>
            <a href={exportHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              <Download className="h-4 w-4 mr-1" />Export CSV
            </a>
            <CsvImportButton label="Import CSV" action={importProductsCsv} onDone={() => router.refresh()} />
            <Button size="sm" onClick={() => setShowCreate(true)}>
              <Plus className="h-4 w-4 mr-1" />
              Add Product
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:hidden">
          <Button size="sm" onClick={() => setShowCreate(true)} className="w-full">
            <Plus className="h-4 w-4 mr-1" />
            Add Product
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="outline" size="sm" className="w-full" aria-label="More actions" />}
            >
              <Ellipsis className="h-4 w-4 mr-1" />
              More
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {hsReview && (
                <DropdownMenuItem onClick={() => router.push(hsReview.href)}>
                  <FileSearch className="mr-2 h-4 w-4" />
                  {hsReview.label}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => window.location.assign('/api/export/products?template=1')}>
                <Download className="mr-2 h-4 w-4" />
                Template
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => window.location.assign(exportHref)}>
                <Download className="mr-2 h-4 w-4" />
                Export CSV
              </DropdownMenuItem>
              <div className="px-1 py-1">
                <CsvImportButton
                  label="Import CSV"
                  action={importProductsCsv}
                  onDone={() => router.refresh()}
                  compact
                />
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {(showCreate || openCreate) && (
        <ProductForm
          action={createProduct}
          variableProducts={variableProducts}
          stockUnitOptions={stockUnitOptions}
          productCategories={productCategories}
          supplierOptions={supplierOptions}
          onClose={closeCreate}
          title="New Product"
          canEditPrices={canEditPrices}
        />
      )}
    </>
  )
}
