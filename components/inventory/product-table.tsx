'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Package, ArrowUp, ArrowDown, ArrowUpDown } from 'lucide-react'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS, resolveColumnVisibility } from '@/lib/ui/saved-columns'
import { Badge } from '@/components/ui/badge'
import { ToneBadge } from '@/components/ui/status-badge'
import type { ShopStatus } from '@/lib/domain/product-master/list-status'
import { statusSpec } from '@/lib/ui/status'
import { Button } from '@/components/ui/button'
import {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from '@/components/ui/table'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { ProductCsvEditDialog } from '@/components/inventory/product-csv-edit-dialog'
import { bulkDeleteProducts, bulkDeactivateProducts } from '@/app/actions/products'
import { ALL_COLUMNS, defaultVisibility } from '@/components/inventory/product-columns'
import type { ColKey } from '@/components/inventory/product-columns'
import type { ProductRow } from '@/app/actions/products'
import type { ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { formatMoney } from '@/lib/utils'
import { ProductStockFigure } from '@/components/inventory/bundle-stock'
import { ProductIdentity } from '@/components/inventory/product-identity'

const dateFormatter = new Intl.DateTimeFormat('en-GB')

const TYPE_LABELS: Record<ProductType, string> = {
  SIMPLE: 'Simple',
  VARIABLE: 'Variable',
  VARIANT: 'Variant',
  KIT: 'Kit',
  BOM: 'BOM',
  NON_INVENTORY: 'Non-Inventory',
}

const TYPE_COLOURS: Record<ProductType, 'default' | 'secondary' | 'outline'> = {
  SIMPLE: 'default',
  VARIABLE: 'secondary',
  VARIANT: 'outline',
  KIT: 'outline',
  BOM: 'outline',
  NON_INVENTORY: 'outline',
}

// Type label reflects whether a product is a variant parent/child, and — for
// KIT/BOM — whether it is a standalone bundle or a child variant (has a parent).
function productTypeLabel(p: Pick<ProductRow, 'type' | 'parentSku'>): string {
  switch (p.type) {
    case 'VARIABLE': return 'Variant parent'
    case 'VARIANT': return 'Variant child'
    case 'KIT': return p.parentSku ? 'Variant child (Kit)' : 'Kit'
    case 'BOM': return p.parentSku ? 'Variant child (BOM)' : 'BOM'
    default: return TYPE_LABELS[p.type]
  }
}

// Map column keys to server-side sort fields (only columns that support server sort)
const SORTABLE: Partial<Record<ColKey, string>> = {
  sku: 'sku', name: 'name', type: 'type',
  salesPriceBase: 'salesPriceBase', totalStock: 'totalStock',
  active: 'active', createdAt: 'createdAt', updatedAt: 'updatedAt',
}

type Props = {
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
  products: ProductRow[]
  total: number
  page: number
  pageSize: number
  searchParams: Record<string, string | undefined>
  /** inventory.edit: shows Edit by CSV. */
  canEdit?: boolean
  /** inventory.prices: unlocks the price columns in Edit by CSV. */
  canEditPrices?: boolean
  /** inventory.prices: shows the COGS Value (stock value) column; the server sends no value to other roles. */
  canSeeStockValue?: boolean
  /** Given only while the product editor is switched on: the "Shop" column, by product id. */
  shopStatus?: Record<string, ShopStatus>
}

const statusLabel = (status: ProductLifecycleStatus) => statusSpec('productLifecycle', status).label

const STATUS_VARIANTS: Record<ProductLifecycleStatus, 'default' | 'secondary' | 'outline'> = {
  DRAFT: 'secondary',
  ACTIVE: 'default',
  EOL: 'secondary',
  ARCHIVED: 'outline',
  COMPONENT: 'secondary',
}

const SHOP_STATUS: Record<ShopStatus, { tone: 'neutral' | 'success' | 'warning'; text: string }> = {
  not_published: { tone: 'neutral', text: 'Not published' },
  published: { tone: 'success', text: 'Published' },
  published_unlisted: { tone: 'neutral', text: 'Published, not in lists' },
  changes_waiting: { tone: 'warning', text: 'Changes waiting' },
  not_shown: { tone: 'neutral', text: 'Not shown' },
}

export function ProductTable({ products, total, page, pageSize, searchParams, canEdit = false, canEditPrices = false, canSeeStockValue = false, savedColumns = null, shopStatus }: Props) {
  const baseCurrency = useBaseCurrency()
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  const router = useRouter()
  const [storedCols] = useSavedColumns(SAVED_COLUMNS_KEYS.products, savedColumns)
  const visible = resolveColumnVisibility(defaultVisibility(), storedCols)
  const [, startTransition] = useTransition()

  // Multiselect state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkPending, setBulkPending] = useState(false)
  const [bulkMsg, setBulkMsg] = useState<string | null>(null)
  const [csvEditOpen, setCsvEditOpen] = useState(false)

  const allPageIds = products.map((p) => p.id)
  const allSelected = allPageIds.length > 0 && allPageIds.every((id) => selectedIds.has(id))
  const someSelected = allPageIds.some((id) => selectedIds.has(id))

  function toggleSelectAll() {
    if (allSelected) {
      setSelectedIds((prev) => { const next = new Set(prev); allPageIds.forEach((id) => next.delete(id)); return next })
    } else {
      setSelectedIds((prev) => new Set([...prev, ...allPageIds]))
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  async function handleBulkDelete() {
    const ids = [...selectedIds]
    if (!confirm(`Delete ${ids.length} product${ids.length !== 1 ? 's' : ''}? Products with activity, variants, a WooCommerce link or other records using them will be skipped.`)) return
    setBulkPending(true)
    setBulkMsg(null)
    try {
      const result = await bulkDeleteProducts(ids)
      setBulkPending(false)
      setSelectedIds(new Set())
      const skippedCount = result.skipped.length
      const skippedByReason = [...new Set(result.skipped.map((s) => s.reason))].map((reason) => {
        const skus = result.skipped.filter((s) => s.reason === reason).map((s) => s.sku)
        return `${skus.length} ${reason}: ${skus.join(', ')}`
      })
      setBulkMsg(
        skippedCount > 0
          ? `Deleted ${result.deleted}, skipped ${skippedCount} (${skippedByReason.join('; ')})`
          : `Deleted ${result.deleted} product${result.deleted !== 1 ? 's' : ''}.`
      )
      startTransition(() => router.refresh())
    } catch { setBulkMsg('An unexpected error occurred.'); setBulkPending(false) }
  }

  async function handleBulkDeactivate() {
    const ids = [...selectedIds]
    setBulkPending(true)
    setBulkMsg(null)
    try {
      const result = await bulkDeactivateProducts(ids)
      setBulkPending(false)
      setSelectedIds(new Set())
      setBulkMsg(`Deactivated ${result.deactivated} product${result.deactivated !== 1 ? 's' : ''}.`)
      startTransition(() => router.refresh())
    } catch { setBulkMsg('An unexpected error occurred.'); setBulkPending(false) }
  }

  const visibleCols = ALL_COLUMNS.filter((c) => visible[c.key] && (canSeeStockValue || c.key !== 'inventoryValue'))
  const totalPages = Math.ceil(total / pageSize)

  const currentSort = searchParams.sort ?? 'name' // the list's default order
  const currentDir = searchParams.dir ?? 'asc'

  function buildBaseParams() {
    const params = new URLSearchParams()
    if (searchParams.search) params.set('search', searchParams.search)
    if (searchParams.type) params.set('type', searchParams.type)
    if (searchParams.lifecycleStatus) params.set('lifecycleStatus', searchParams.lifecycleStatus)
    if (searchParams.categoryId) params.set('categoryId', searchParams.categoryId)
    if (searchParams.supplierId) params.set('supplierId', searchParams.supplierId)
    if (searchParams.shopVisibility) params.set('shopVisibility', searchParams.shopVisibility)
    if (searchParams.giftCard) params.set('giftCard', searchParams.giftCard)
    if (searchParams.sort) params.set('sort', searchParams.sort)
    if (searchParams.dir) params.set('dir', searchParams.dir)
    return params
  }

  function buildPageHref(p: number) {
    const params = buildBaseParams()
    params.set('page', String(p))
    return `/inventory?${params.toString()}`
  }

  function buildSortHref(field: string) {
    const params = new URLSearchParams()
    if (searchParams.search) params.set('search', searchParams.search)
    if (searchParams.type) params.set('type', searchParams.type)
    if (searchParams.lifecycleStatus) params.set('lifecycleStatus', searchParams.lifecycleStatus)
    if (searchParams.categoryId) params.set('categoryId', searchParams.categoryId)
    if (searchParams.supplierId) params.set('supplierId', searchParams.supplierId)
    if (searchParams.shopVisibility) params.set('shopVisibility', searchParams.shopVisibility)
    if (searchParams.giftCard) params.set('giftCard', searchParams.giftCard)
    params.set('sort', field)
    params.set('dir', currentSort === field && currentDir === 'asc' ? 'desc' : 'asc')
    params.set('page', '1')
    return `/inventory?${params.toString()}`
  }

  function renderCell(p: ProductRow, key: ColKey) {
    switch (key) {
      case 'sku':
        return (
          <Link
            href={`/inventory/${p.id}`}
            className="font-mono text-xs text-muted-foreground hover:underline"
          >
            {p.sku}
          </Link>
        )
      case 'name':
        return (
          <>
            <Link href={`/inventory/${p.id}`} className="text-sm font-semibold break-words text-foreground hover:underline">{p.name}</Link>
            {p.parentSku && (
              <span className="ml-1 text-xs text-muted-foreground">↳ {p.parentSku}</span>
            )}
            {p.type === 'VARIABLE' && p.variantCount > 0 && (
              <span className="ml-1 text-xs text-muted-foreground">
                {p.variantCount} variant{p.variantCount !== 1 ? 's' : ''}
              </span>
            )}
          </>
        )
      case 'type':
        return <Badge variant={TYPE_COLOURS[p.type]}>{productTypeLabel(p)}</Badge>
      case 'category':
        return p.categoryName ?? '—'
      case 'preferredSupplier':
        return p.preferredSupplierName
          ? (
              <span>
                {p.preferredSupplierName}
                {p.preferredSupplierLocked && <span className="ml-1 text-xs text-muted-foreground">(locked)</span>}
              </span>
            )
          : '—'
      case 'parentSku':
        return p.parentSku ?? '—'
      case 'barcode':
        return p.barcode ?? '—'
      case 'mpn':
        return p.mpn ?? '—'
      case 'dimensions': {
        const parts = [p.widthCm, p.heightCm, p.depthCm].filter(Boolean)
        return parts.length === 3 ? `${p.widthCm}×${p.heightCm}×${p.depthCm} cm` : '—'
      }
      case 'weight':
        return p.weight ? `${p.weight} kg` : '—'
      case 'salesPriceBase':
        if (p.type === 'VARIABLE' && p.priceRange) {
          return p.priceRange.min === p.priceRange.max
            ? fmtBase(Number(p.priceRange.min))
            : `${fmtBase(Number(p.priceRange.min))} – ${fmtBase(Number(p.priceRange.max))}`
        }
        return p.salesPriceBase ? fmtBase(Number(p.salesPriceBase)) : '—'
      case 'salePriceBase':
        if (p.type === 'VARIABLE') return '—'
        return p.salePriceBase ? fmtBase(Number(p.salePriceBase)) : '—'
      case 'salesPriceTaxInclusive':
        return p.salesPriceTaxInclusive ? 'Yes' : 'No'
      case 'totalStock':
        if (p.type === 'NON_INVENTORY') return '∞'
        return <ProductStockFigure row={p} value={p.totalStock} unit={p.stockUnit} />
      case 'allocatedStock':
        if (p.type === 'NON_INVENTORY') return '—'
        { const val = Number(p.allocatedStock); return val > 0 ? <span className="text-amber-600">{val.toLocaleString()}</span> : '—' }
      case 'availableStock':
        if (p.type === 'NON_INVENTORY') return '∞'
        return <ProductStockFigure row={p} value={p.availableStock} />
      case 'incomingStock':
        if (p.type === 'NON_INVENTORY') return '—'
        { const val = Number(p.incomingStock); return val > 0 ? <span className="text-blue-600">+{val.toLocaleString()}</span> : '—' }
      case 'inventoryValue':
        if (p.type === 'VARIABLE' || p.type === 'NON_INVENTORY') return '—'
        if (p.inventoryValue == null) return '—'
        return fmtBase(Number(p.inventoryValue))
      case 'variantCount':
        return p.variantCount > 0 ? p.variantCount : '—'
      case 'active':
        return <Badge variant={STATUS_VARIANTS[p.lifecycleStatus]}>{statusLabel(p.lifecycleStatus)}</Badge>
      case 'createdAt':
        return dateFormatter.format(p.createdAt)
      case 'updatedAt':
        return dateFormatter.format(p.updatedAt)
    }
  }

  /** A plain link: the editor's page has a content policy of its own, which only a full load brings. */
  function renderShop(p: ProductRow) {
    const status = shopStatus?.[p.id] ?? 'not_published'
    const { tone, text } = SHOP_STATUS[status]
    return (
      <a href={`/inventory/${p.id}/editor`} aria-label={`Webshop page of ${p.sku}: ${text}`}>
        <ToneBadge tone={tone}>{text}</ToneBadge>
      </a>
    )
  }

  const numericCols = new Set<ColKey>(['totalStock', 'allocatedStock', 'availableStock', 'incomingStock', 'inventoryValue', 'salesPriceBase', 'salePriceBase', 'variantCount'])

  return (
    <div className="space-y-3">
      {canEdit && (
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={() => setCsvEditOpen(true)}>
            Edit by CSV{selectedIds.size > 0 ? ` (${selectedIds.size} selected)` : ''}
          </Button>
        </div>
      )}
      {csvEditOpen && (
        <ProductCsvEditDialog
          open
          onClose={() => setCsvEditOpen(false)}
          selectedIds={[...selectedIds]}
          filter={{
            search: searchParams.search,
            type: searchParams.type,
            lifecycleStatus: searchParams.lifecycleStatus,
            categoryId: searchParams.categoryId,
            supplierId: searchParams.supplierId,
            shopVisibility: searchParams.shopVisibility,
            giftCard: searchParams.giftCard,
          }}
          filterTotal={total}
          canEditPrices={canEditPrices}
          onApplied={() => startTransition(() => router.refresh())}
        />
      )}

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (
        <div className="flex flex-wrap items-center gap-3 px-3 py-2 rounded-lg border border-primary/30 bg-primary/5 text-sm">
          <span className="font-medium">{selectedIds.size} selected</span>
          <Button size="sm" variant="outline" onClick={handleBulkDeactivate} disabled={bulkPending}>
            Deactivate
          </Button>
          <Button size="sm" variant="destructive" onClick={handleBulkDelete} disabled={bulkPending}>
            Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { setSelectedIds(new Set()); setBulkMsg(null) }}>
            Clear
          </Button>
          {bulkMsg && <span className="text-xs text-muted-foreground">{bulkMsg}</span>}
        </div>
      )}
      {!selectedIds.size && bulkMsg && (
        <p className="text-xs text-muted-foreground px-1">{bulkMsg}</p>
      )}

      {/* Mobile list */}
      <div className="space-y-3 md:hidden">
        <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-sm">
          <label className="flex items-center gap-2 font-medium">
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected }}
              onChange={toggleSelectAll}
              className="h-4 w-4 accent-primary cursor-pointer"
              aria-label="Select all products on this page"
            />
            Select page
          </label>
          <span className="text-xs text-muted-foreground">{products.length} shown</span>
        </div>

        {products.length === 0 ? (
          <div className="rounded-lg border border-border bg-card px-4 py-10 text-center text-muted-foreground">
            No products found.{' '}
            {canEdit && (
              <Link href="/inventory?create=1" className="text-primary underline underline-offset-2">
                Add one
              </Link>
            )}
          </div>
        ) : (
          products.map((p) => (
            <div key={p.id} className="rounded-lg border border-border bg-card p-3 shadow-sm">
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={selectedIds.has(p.id)}
                  onChange={() => toggleSelect(p.id)}
                  className="mt-2 h-4 w-4 shrink-0 accent-primary cursor-pointer"
                  aria-label={`Select ${p.sku}`}
                />
                <Link href={`/inventory/${p.id}`} className="shrink-0" aria-label={p.name}>
                  {p.imageUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={p.imageUrl}
                      alt={p.name}
                      width={44}
                      height={44}
                      className="h-11 w-11 rounded object-cover border border-border bg-muted"
                    />
                  ) : (
                    <span className="flex h-11 w-11 items-center justify-center rounded border border-border bg-muted text-muted-foreground">
                      <Package className="h-4 w-4" />
                    </span>
                  )}
                </Link>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link href={`/inventory/${p.id}`} className="hover:underline">
                        <ProductIdentity name={p.name} sku={p.sku} />
                      </Link>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Badge variant={TYPE_COLOURS[p.type]}>{productTypeLabel(p)}</Badge>
                      <Badge variant={STATUS_VARIANTS[p.lifecycleStatus]}>{statusLabel(p.lifecycleStatus)}</Badge>
                    </div>
                  </div>

                  {(p.parentSku || (p.type === 'VARIABLE' && p.variantCount > 0)) && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      {p.parentSku ? `Parent: ${p.parentSku}` : `${p.variantCount} variant${p.variantCount !== 1 ? 's' : ''}`}
                    </p>
                  )}

                  <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
                    <div className="rounded-md bg-muted/50 px-2.5 py-2">
                      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Price</p>
                      <p className="mt-1 font-medium">{renderCell(p, 'salesPriceBase')}</p>
                    </div>
                    <div className="rounded-md bg-muted/50 px-2.5 py-2">
                      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Stock</p>
                      <p className="mt-1 font-medium">{renderCell(p, 'totalStock')}</p>
                    </div>
                    {canSeeStockValue && (
                      <div className="rounded-md bg-muted/50 px-2.5 py-2">
                        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">COGS Value</p>
                        <p className="mt-1 font-medium">{renderCell(p, 'inventoryValue')}</p>
                      </div>
                    )}
                    {shopStatus && (
                      <div className="rounded-md bg-muted/50 px-2.5 py-2">
                        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Shop</p>
                        <p className="mt-1 font-medium">{renderShop(p)}</p>
                      </div>
                    )}
                    <div className="rounded-md bg-muted/50 px-2.5 py-2">
                      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Updated</p>
                      <p className="mt-1 font-medium">{renderCell(p, 'updatedAt')}</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Desktop table */}
      <div className="hidden md:block">
        <Table containerClassName="rounded-lg border border-border bg-card max-h-[calc(100vh-16rem)]" className="min-w-[900px]">
          <TableHeader>
            <TableRow>
              {/* Select-all checkbox */}
              <TableHead className="w-8 px-2">
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected }}
                  onChange={toggleSelectAll}
                  className="h-3.5 w-3.5 accent-primary cursor-pointer"
                  aria-label="Select all"
                />
              </TableHead>
              {/* Thumbnail */}
              <TableHead className="w-12 px-2" />
              {visibleCols.map((c) => {
                const sortKey = SORTABLE[c.key]
                const isSorted = currentSort === sortKey
                return (
                  <TableHead
                    key={c.key}
                    className={numericCols.has(c.key) ? 'text-right' : undefined}
                  >
                    {sortKey ? (
                      <Link
                        href={buildSortHref(sortKey)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        {c.label}
                        {isSorted
                          ? (currentDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)
                          : <ArrowUpDown className="h-3 w-3 opacity-30" />}
                      </Link>
                    ) : c.label}
                  </TableHead>
                )
              })}
              {shopStatus && <TableHead>Shop</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {products.length === 0 ? (
              <TableRow>
                <TableCell colSpan={visibleCols.length + (shopStatus ? 3 : 2)} className="text-center text-muted-foreground py-10">
                  No products found.{' '}
                  {canEdit && (
                    <Link href="/inventory?create=1" className="text-primary underline underline-offset-2">
                      Add one
                    </Link>
                  )}
                </TableCell>
              </TableRow>
            ) : (
              products.map((p) => (
                <TableRow key={p.id} data-selected={selectedIds.has(p.id) || undefined} className="data-[selected]:bg-primary/5">
                  {/* Row checkbox */}
                  <TableCell className="w-8 px-2 py-1">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(p.id)}
                      onChange={() => toggleSelect(p.id)}
                      className="h-3.5 w-3.5 accent-primary cursor-pointer"
                      aria-label={`Select ${p.sku}`}
                    />
                  </TableCell>
                  {/* Thumbnail — always visible */}
                  <TableCell className="w-12 px-2 py-1">
                    <Link href={`/inventory/${p.id}`} className="block" aria-label={p.name}>
                      {p.imageUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          src={p.imageUrl}
                          alt={p.name}
                          width={36}
                          height={36}
                          className="h-9 w-9 rounded object-cover border border-border bg-muted"
                        />
                      ) : (
                        <span className="flex h-9 w-9 items-center justify-center rounded border border-border bg-muted text-muted-foreground">
                          <Package className="h-4 w-4" />
                        </span>
                      )}
                    </Link>
                  </TableCell>
                  {visibleCols.map((c) => (
                    <TableCell
                      key={c.key}
                      className={numericCols.has(c.key) ? 'text-right font-mono text-sm whitespace-nowrap' : c.key === 'name' ? 'min-w-56 max-w-md' : undefined}
                    >
                      {renderCell(p, c.key)}
                    </TableCell>
                  ))}
                  {shopStatus && <TableCell>{renderShop(p)}</TableCell>}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      <PaginationBar page={page} totalPages={totalPages} buildHref={buildPageHref} />
    </div>
  )
}
