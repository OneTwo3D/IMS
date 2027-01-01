'use client'

import { useRouter, usePathname } from 'next/navigation'
import { useTransition, useCallback, useState, useEffect } from 'react'
import { Search, Settings2 } from 'lucide-react'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS, resolveColumnVisibility } from '@/lib/ui/saved-columns'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ALL_COLUMNS, defaultVisibility } from '@/components/inventory/product-columns'
import type { ColKey } from '@/components/inventory/product-columns'
import { SHOP_VISIBILITIES, SHOP_VISIBILITY_LABELS } from '@/lib/products/list-filter'

type Props = {
  search?: string
  type?: string
  lifecycleStatus?: string
  categoryId?: string
  supplierId?: string
  /** Given (also as '') only while the product editor is switched on: the webshop visibility filter. */
  shopVisibility?: string
  giftCard?: string
  productCategories: { id: string; name: string; parentId: string | null; path: string }[]
  supplierOptions: { id: string; name: string }[]
  /** inventory.prices: offers the COGS Value column in the column picker. */
  canSeeStockValue?: boolean
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
}

export function ProductFilters({ search, type, lifecycleStatus, categoryId, supplierId, shopVisibility, giftCard, productCategories, supplierOptions, canSeeStockValue = false, savedColumns = null }: Props) {
  const router = useRouter()
  const pathname = usePathname()
  const [isPending, startTransition] = useTransition()

  // Column picker state, shared with the table through the saved choice
  const [storedCols, saveCols] = useSavedColumns(SAVED_COLUMNS_KEYS.products, savedColumns)
  const visible = resolveColumnVisibility(defaultVisibility(), storedCols)
  const [searchValue, setSearchValue] = useState(() => search ?? '')

  function toggleCol(key: ColKey, value: boolean) {
    saveCols({ ...visible, [key]: value })
  }

  const update = useCallback(
    (key: string, value: string) => {
      const params = new URLSearchParams()
      if (key !== 'search' && search) params.set('search', search)
      if (key !== 'type' && type) params.set('type', type)
      if (key !== 'lifecycleStatus' && lifecycleStatus && lifecycleStatus !== 'ALL') params.set('lifecycleStatus', lifecycleStatus)
      if (key !== 'categoryId' && categoryId) params.set('categoryId', categoryId)
      if (key !== 'supplierId' && supplierId) params.set('supplierId', supplierId)
      if (key !== 'shopVisibility' && shopVisibility) params.set('shopVisibility', shopVisibility)
      if (key !== 'giftCard' && giftCard) params.set('giftCard', giftCard)
      if (value) params.set(key, value)
      // reset page on filter change
      startTransition(() => {
        router.push(`${pathname}?${params.toString()}`)
      })
    },
    [router, pathname, search, type, lifecycleStatus, categoryId, supplierId, shopVisibility, giftCard]
  )

  useEffect(() => {
    const nextSearch = searchValue.trim()
    const currentSearch = search ?? ''
    if (nextSearch === currentSearch) return

    const timer = window.setTimeout(() => {
      update('search', nextSearch)
    }, 300)

    return () => window.clearTimeout(timer)
  }, [searchValue, search, update])

  return (
    <div className="flex flex-wrap gap-3 items-end">
      <div className="relative flex-1 min-w-0 sm:min-w-[200px] max-w-sm">
        <label htmlFor="inventory-search" className="sr-only">Search products</label>
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
        <Input
          id="inventory-search"
          className="pl-8"
          placeholder="Search SKU, name, barcode, MPN…"
          value={searchValue}
          onChange={(e) => setSearchValue(e.target.value)}
          aria-describedby="inventory-search-status"
        />
        <span id="inventory-search-status" className="sr-only" aria-live="polite">
          {isPending ? 'Updating product filters' : 'Product filters up to date'}
        </span>
      </div>
      <div className="w-full sm:w-44">
        <label htmlFor="inventory-type" className="sr-only">Filter by product type</label>
        <Select
          id="inventory-type"
          className="w-full"
          value={type ?? 'ALL'}
          onChange={(e) => update('type', e.target.value === 'ALL' ? '' : e.target.value)}
        >
          <option value="ALL">All Types</option>
          <option value="SIMPLE">Simple</option>
          <option value="VARIABLE">Variable</option>
          <option value="KIT">Kit / Bundle</option>
          <option value="BOM">Bill of Materials</option>
          <option value="NON_INVENTORY">Non-Inventory</option>
        </Select>
      </div>

      <div className="w-full sm:w-40">
        <label htmlFor="inventory-status" className="sr-only">Filter by product status</label>
        <Select
          id="inventory-status"
          className="w-full"
          value={lifecycleStatus ?? 'ALL'}
          onChange={(e) => update('lifecycleStatus', e.target.value === 'ALL' ? '' : e.target.value)}
        >
          <option value="ALL">All Status</option>
          <option value="DRAFT">Draft</option>
          <option value="ACTIVE">Active</option>
          <option value="EOL">End of life</option>
          <option value="ARCHIVED">Archived</option>
          <option value="COMPONENT">Component</option>
        </Select>
      </div>

      <div className="w-full sm:w-48">
        <label htmlFor="inventory-category" className="sr-only">Filter by product category</label>
        {/* Product reporting categories are a small v1 taxonomy; switch to async search if this grows. */}
        <Select
          id="inventory-category"
          className="w-full"
          value={categoryId ?? ''}
          onChange={(e) => update('categoryId', e.target.value)}
        >
          <option value="">All Categories</option>
          {productCategories.map((category) => (
            <option key={category.id} value={category.id}>{category.path}</option>
          ))}
        </Select>
      </div>

      <div className="w-full sm:w-48">
        <label htmlFor="inventory-supplier" className="sr-only">Filter by preferred supplier</label>
        <Select
          id="inventory-supplier"
          className="w-full"
          value={supplierId ?? ''}
          onChange={(e) => update('supplierId', e.target.value)}
        >
          <option value="">All Suppliers</option>
          {supplierOptions.map((supplier) => (
            <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
          ))}
        </Select>
      </div>

      <div className="w-full sm:w-52">
        <label htmlFor="inventory-gift-card" className="sr-only">Filter by gift card answer</label>
        <Select
          id="inventory-gift-card"
          className="w-full"
          value={giftCard ?? ''}
          onChange={(e) => update('giftCard', e.target.value)}
        >
          <option value="">Gift card: any</option>
          <option value="unanswered">Gift card: not answered</option>
        </Select>
      </div>
      {shopVisibility === undefined ? null : (
        <div className="w-full sm:w-48">
          <label htmlFor="inventory-shop-visibility" className="sr-only">Filter by webshop visibility</label>
          <Select
            id="inventory-shop-visibility"
            className="w-full"
            value={shopVisibility}
            onChange={(e) => update('shopVisibility', e.target.value)}
          >
            <option value="">Shop: any visibility</option>
            {SHOP_VISIBILITIES.map((value) => (
              <option key={value} value={value}>{SHOP_VISIBILITY_LABELS[value]}</option>
            ))}
          </Select>
        </div>
      )}

      <div className="hidden sm:block">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="h-8"
              />
            }
          >
            <Settings2 className="h-4 w-4" />
            Columns
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {ALL_COLUMNS.filter((c) => canSeeStockValue || c.key !== 'inventoryValue').map((c) => (
              <DropdownMenuCheckboxItem
                key={c.key}
                checked={!!visible[c.key]}
                closeOnClick={false}
                onCheckedChange={(checked) => toggleCol(c.key, Boolean(checked))}
              >
                {c.label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}
