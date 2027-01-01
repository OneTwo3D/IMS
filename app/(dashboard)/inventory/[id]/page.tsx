import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ChevronRight, Package, Layers, Pencil } from 'lucide-react'
import { originSummary } from '@/lib/products/label-origin'
import { getProduct, getVariableProducts, listProductCategories, listProductSupplierOptions, updateProduct, getProductOptions, getProductSuppliers, getProductComponents, getKitStock } from '@/app/actions/products'
import { getWarehouses, getActiveAdjustmentReasons, getStockAdjustmentReasonCostRequired } from '@/app/actions/stock'
import { getStockUnitOptions } from '@/app/actions/settings'
import { getPendingHsProposalForProduct } from '@/app/actions/hs-proposals'
import { GIFT_CARD_ANSWER_LABELS, giftCardAnswerOf } from '@/lib/products/gift-card-answer'
import { ProductForm } from '@/components/inventory/product-form'
import { ProductTabs } from '@/components/inventory/editor/product-tabs'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { HsProposalPanel } from '@/components/inventory/hs-proposal-panel'
import { StockActions } from '@/components/inventory/stock-actions'
import { StockTransferForm } from '@/components/inventory/stock-transfer-form'
import { canOfferProductTransfer } from '@/lib/inventory/transfer-offer'
import { LeaveEditLink } from '@/components/inventory/leave-edit-link'
import { resolveProductPageEditMode } from '@/lib/inventory/product-page-mode'
import { StockAdjustmentForm } from '@/components/inventory/stock-adjustment-form'
import { VariantGenerator } from '@/components/inventory/variant-generator'
import { KitConfigurator } from '@/components/inventory/kit-configurator'
import { DeleteVariantButton } from '@/components/inventory/delete-variant-button'
import { ShoppingProductLinkButton } from '@/components/inventory/shopping-product-link-button'
import { StockFlowButton } from '@/components/inventory/stock-flow-dialog'
import { Badge } from '@/components/ui/badge'
import { statusSpec } from '@/lib/ui/status'
import { cn } from '@/lib/utils'
import { Card } from '@/components/ui/card'
import { StockDetailPopup } from '@/components/inventory/stock-detail-popups'
import { LocationBuffer } from '@/components/inventory/location-buffer'
import { getLocationBuffers } from '@/app/actions/location-buffer'
import { WarehouseReorderThresholds } from '@/components/inventory/warehouse-reorder-thresholds'
import { getWarehouseReorderThresholds } from '@/app/actions/reorder-thresholds'
import { CustomFieldsCard } from '@/components/custom-fields/custom-fields-card'
import { getCustomFieldCardData } from '@/app/actions/custom-fields'
import { getSession } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import type { ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import { hasExternalProductLink } from '@/lib/shopping'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { formatMoney, formatMoneyDecimalString } from '@/lib/utils'
import { formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { ProductIdentity } from '@/components/inventory/product-identity'

const TYPE_LABELS: Record<ProductType, string> = {
  SIMPLE: 'Simple',
  VARIABLE: 'Variable',
  VARIANT: 'Variant',
  KIT: 'Kit / Bundle',
  BOM: 'Bill of Materials',
  NON_INVENTORY: 'Non-Inventory',
}

const statusLabel = (status: ProductLifecycleStatus) => statusSpec('productLifecycle', status).label

const STATUS_VARIANTS: Record<ProductLifecycleStatus, 'default' | 'secondary' | 'outline'> = {
  DRAFT: 'secondary',
  ACTIVE: 'default',
  EOL: 'secondary',
  ARCHIVED: 'outline',
  COMPONENT: 'secondary',
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const product = await getProduct(id)
  if (!product) return { title: 'Product Not Found' }
  return { title: `${product.sku} | Inventory` }
}

export default async function ProductDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ edit?: string | string[] }>
}) {
  const { id } = await params
  const { edit: editParam } = await searchParams
  const [product, variableProducts, warehouses, reasons, stockUnitOptions, productCategories, supplierOptions] = await Promise.all([
    getProduct(id),
    getVariableProducts(),
    getWarehouses(),
    getActiveAdjustmentReasons(),
    getStockUnitOptions(),
    listProductCategories(),
    listProductSupplierOptions(),
  ])
  const baseCurrency = await getBaseCurrencyDisplay()
  const tz = await getDisplayTimeZone()
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)

  if (!product) notFound()

  const isKitOrBom = product.type === 'KIT' || product.type === 'BOM'

  const holdsOwnStock = product.type === 'SIMPLE' || product.type === 'VARIANT' || product.type === 'BOM'
  const session = await getSession()
  const canEditInventory = session ? hasPermission(session.user.role, 'inventory.edit') : false
  // Read-only summary by default; ?edit=1 opens the form (only for roles that can edit).
  const editMode = resolveProductPageEditMode(editParam, canEditInventory)
  // The webshop page is the second tab of a product, only while the product editor is switched on; a switch that cannot be read is off.
  const hasEditorTab = canEditInventory && (await isProductEditorEnabled().catch(() => false))
  // Stock value and unit cost are cost figures: the action sends none to roles without inventory.prices, and the page hides the blocks.
  const canSeeStockValue = session ? hasPermission(session.user.role, 'inventory.prices') : false
  const locationBuffers = holdsOwnStock ? await getLocationBuffers(id) : null
  const reorderThresholds = holdsOwnStock ? await getWarehouseReorderThresholds(id) : null
  const customFields = await getCustomFieldCardData('PRODUCT', id)
  const reasonCostRequired = await getStockAdjustmentReasonCostRequired()

  const [productOptions, suppliers, productComponents, kitStock, hsProposal] = await Promise.all([
    product.type === 'VARIABLE' ? getProductOptions(id) : Promise.resolve([]),
    getProductSuppliers(id),
    isKitOrBom ? getProductComponents(id) : Promise.resolve([]),
    product.type === 'KIT' ? getKitStock(id) : Promise.resolve([]),
    getPendingHsProposalForProduct(id),
  ])

  const hasStoreLink = await hasExternalProductLink(id)

  const boundUpdate = updateProduct.bind(null, id)

  const dash = '—'
  const dims = [product.widthCm, product.heightCm, product.depthCm]
  const summaryRows: Array<[string, string]> = [
    ['SKU', product.sku],
    ['Type', TYPE_LABELS[product.type]],
    ['Status', statusLabel(product.lifecycleStatus)],
    ['Category', product.categoryName ?? dash],
    ['Preferred supplier', product.preferredSupplierName ?? dash],
    ['Sales price', product.salesPriceBase != null ? fmtBase(Number(product.salesPriceBase)) : dash],
    ['Sale price', product.salePriceBase != null ? fmtBase(Number(product.salePriceBase)) : dash],
    ['Stock unit', product.stockUnit],
    ['Barcode', product.barcode ?? dash],
    ['MPN', product.mpn ?? dash],
    ['HS code', product.hsCode ?? dash],
    ['Country of origin', originSummary(product.countryOfOrigin, product.originStandIn, product.labelOrigin) ?? dash],
    ['Manufacturer', product.manufacturer ?? dash],
    ['Manufacturer city', product.manufacturerCity ?? dash],
    ['Weight', product.weight != null ? String(product.weight) : dash],
    ['Dimensions (W x H x D cm)', dims.some((d) => d != null) ? dims.map((d) => d ?? '?').join(' x ') : dash],
    ['Gift card', GIFT_CARD_ANSWER_LABELS[giftCardAnswerOf(product.giftCard)]],
    ['Oversell allowed', product.oversellAllowed ? 'Yes' : 'No'],
    ['Webshop pre-order', product.webshopPreorder ? 'Yes' : 'No'],
    ['Sold free of charge', canSeeStockValue ? (product.soldFree ? 'Yes' : 'No') : dash],
    ['Lead time', `${product.leadTimeDays ?? product.observedLeadTimeDays ?? 14} days`],
  ]

  return (
    <div className="space-y-6">
      {/* Breadcrumb + title — sticky so the Save action stays visible while scrolling. On a small screen the header
          scrolls away; in edit mode only the Cancel/Save row stays. `contents` removes the header's and the title row's
          boxes there, so that the row can stick for the whole page: a sticky element cannot leave its parent's box. */}
      <div className={cn('sticky top-0 z-10 -mx-3 sm:-mx-4 md:-mx-6 border-b bg-background px-3 sm:px-4 md:px-6 py-3', editMode ? 'compact:contents' : 'compact:static')}>
        <nav className="flex items-center gap-1 text-sm text-muted-foreground mb-2">
          <Link href="/inventory" className="hover:text-foreground">Inventory</Link>
          {product.parentId && product.parentSku && (
            <>
              <ChevronRight className="h-4 w-4" />
              <Link href={`/inventory/${product.parentId}`} className="hover:text-foreground">
                {product.parentSku}
              </Link>
            </>
          )}
          <ChevronRight className="h-4 w-4" />
          <span className="text-foreground">{product.sku}</span>
        </nav>
        <div className={cn('flex items-center gap-3 flex-wrap', editMode && 'compact:contents')}>
          <div className={cn('contents', editMode && 'compact:mb-3 compact:flex compact:flex-wrap compact:items-center compact:gap-3')}>
            <h1 className="text-2xl font-semibold">{product.name}</h1>
            <Badge variant={STATUS_VARIANTS[product.lifecycleStatus]}>
              {statusLabel(product.lifecycleStatus)}
            </Badge>
            <Badge variant="secondary">{TYPE_LABELS[product.type]}</Badge>
            {product.categoryName && <Badge variant="outline">{product.categoryName}</Badge>}
            {hasStoreLink && <ShoppingProductLinkButton sku={product.sku} />}
            {product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && (
              <StockFlowButton productId={id} />
            )}
            {product.parentId && (
              <DeleteVariantButton
                variantId={id}
                variantSku={product.sku}
                parentId={product.parentId}
              />
            )}
          </div>
          {/* Edit mode: Save (portaled here from the inline ProductForm) sits top-right on the name row */}
          <div
            className={cn(
              'ml-auto flex items-center gap-2',
              editMode && 'compact:sticky compact:-top-3 compact:sm:-top-4 compact:md:-top-6 compact:z-20 compact:-mx-3 compact:sm:-mx-4 compact:md:-mx-6 compact:mb-6 compact:justify-end compact:gap-4 compact:border-b compact:bg-background compact:px-3 compact:sm:px-4 compact:md:px-6 compact:py-2',
            )}
          >
            {editMode ? (
              <>
                <LeaveEditLink href={`/inventory/${id}`} className="text-sm text-muted-foreground hover:text-foreground">
                  Cancel
                </LeaveEditLink>
                <div id="product-detail-actions" className="flex items-center" />
              </>
            ) : (
              canEditInventory && (
                <Link
                  href={`/inventory/${id}?edit=1`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  Edit
                </Link>
              )
            )}
          </div>
        </div>
      </div>

      {hasEditorTab ? <ProductTabs productId={id} current="product" /> : null}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left: form */}
        <div className="lg:col-span-2 space-y-6">
          {editMode ? (
          <Card className="p-6">
            <h2 className="text-base font-semibold mb-4">Edit Product Details</h2>
            <ProductForm
              action={boundUpdate}
              variableProducts={variableProducts}
              defaultValues={{
                sku: product.sku,
                name: product.name,
                categoryName: product.categoryName,
                description: product.description ?? undefined,
                type: product.type,
                parentId: product.parentId ?? undefined,
                preferredSupplierId: product.preferredSupplierId,
                preferredSupplierLocked: product.preferredSupplierLocked,
                barcode: product.barcode ?? undefined,
                mpn: product.mpn ?? undefined,
                hsCode: product.hsCode ?? undefined,
                customsDescription: product.customsDescription ?? undefined,
                countryOfOrigin: product.countryOfOrigin ?? undefined,
                weight: product.weight ?? undefined,
                imageUrl: product.imageUrl,
                widthCm: product.widthCm,
                heightCm: product.heightCm,
                depthCm: product.depthCm,
                salesPriceBase: product.salesPriceBase ?? undefined,
                salePriceBase: product.salePriceBase ?? undefined,
                salesPriceTaxInclusive: product.salesPriceTaxInclusive,
                taxCategory: product.taxCategory,
                stockUnit: product.stockUnit,
                oversellAllowed: product.oversellAllowed,
                webshopPreorder: product.webshopPreorder,
                soldFree: product.soldFree ?? undefined,
                giftCard: product.giftCard,
                active: product.active,
                lifecycleStatus: product.ownLifecycleStatus,
                leadTimeDays: product.leadTimeDays,
                observedLeadTimeDays: product.observedLeadTimeDays,
              }}
              statusOverride={product.parentSku && product.parentLifecycleStatus && product.parentLifecycleStatus !== 'ACTIVE'
                ? { parentSku: product.parentSku, parentStatus: product.parentLifecycleStatus }
                : undefined}
              stockUnitOptions={stockUnitOptions}
              productCategories={productCategories}
              supplierOptions={supplierOptions}
              inline
              canEditPrices={canSeeStockValue}
            />
          </Card>
          ) : (
          <Card className="p-6">
            <h2 className="text-base font-semibold mb-4">Product Details</h2>
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
              {summaryRows.map(([label, value]) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="font-medium break-words">{value}</dd>
                </div>
              ))}
            </dl>
            {product.description && (
              <p className="mt-4 whitespace-pre-wrap text-sm text-muted-foreground">{product.description}</p>
            )}
          </Card>
          )}

          {/* HS-code classification proposal (6igm.6) — classifiable product types only */}
          {product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && (
            <Card className="p-6">
              <h2 className="text-base font-semibold mb-4">HS Code Classification</h2>
              {/* key on the proposal identity + code so the editable input re-seeds after a
                  Classify/Re-classify refresh (App Router preserves client state otherwise). */}
              <HsProposalPanel
                key={`${hsProposal?.id ?? 'none'}:${hsProposal?.proposedHsCode ?? ''}`}
                productId={id}
                proposal={hsProposal}
              />
            </Card>
          )}

          {/* Variants + generator (for VARIABLE products) */}
          {product.type === 'VARIABLE' && (
            <Card className="p-6">
              <h2 className="text-base font-semibold flex items-center gap-2 mb-4">
                <Layers className="h-4 w-4" />
                Variants
              </h2>
              <VariantGenerator
                productId={id}
                initialOptions={productOptions}
                variants={product.variants}
              />
            </Card>
          )}

          {/* Component configurator (for KIT and BOM products) */}
          {isKitOrBom && (
            <Card className="p-6">
              <h2 className="text-base font-semibold flex items-center gap-2 mb-4">
                <Layers className="h-4 w-4" />
                {product.type === 'BOM' ? 'Bill of Materials' : 'Kit Components'}
              </h2>
              {editMode ? (
                <KitConfigurator
                  productId={id}
                  productType={product.type as 'KIT' | 'BOM'}
                  initialComponents={productComponents}
                />
              ) : productComponents.length === 0 ? (
                <p className="text-sm text-muted-foreground">No components added yet.</p>
              ) : (
                <div className="space-y-1.5 text-sm">
                  {productComponents.map((c) => (
                    <div key={c.id} className="flex items-center justify-between gap-3 border-b border-border/50 pb-1.5 last:border-0">
                      <Link href={`/inventory/${c.componentId}`} className="min-w-0 hover:underline">
                        <ProductIdentity name={c.componentName} sku={c.componentSku} />
                      </Link>
                      <span className="font-mono">x {Number(c.qty).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>

        {/* Right: image + stock + cost layers */}
        <div className="space-y-4">
          {/* Stock by warehouse (non-virtual types) */}
          {product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && product.type !== 'KIT' && (
            <Card className="p-4">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-semibold flex items-center gap-2">
                  <Package className="h-4 w-4" />
                  Stock Levels
                </h2>
                <StockFlowButton productId={id} />
              </div>
              {product.stockByWarehouse.length === 0 ? (
                <p className="text-sm text-muted-foreground">No stock recorded.</p>
              ) : (
                <div className="space-y-0">
                  {/* Header row */}
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-1 text-xs text-muted-foreground pb-1.5 border-b border-border">
                    <span>Warehouse</span>
                    <span className="text-right">On Hand ({product.stockUnit})</span>
                    <span className="hidden sm:block text-right">Allocated</span>
                    <span className="text-right">Available</span>
                    <span className="hidden sm:block text-right text-blue-600 dark:text-blue-400">Incoming</span>
                  </div>

                  {product.stockByWarehouse.map((s) => {
                    const incoming = Number(s.incomingTransferQty) + Number(s.incomingPoQty)
                    return (
                      <div key={s.warehouseId} className="grid grid-cols-3 sm:grid-cols-5 gap-1 py-1.5 text-sm border-b border-border/50 last:border-0">
                        <span className="text-muted-foreground truncate">
                          <span className="font-mono font-medium text-foreground">{s.warehouseCode}</span>
                          {s.quarantine && <span className="ml-1 rounded bg-amber-100 px-1 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300" title="Quarantine warehouse: not sellable, never allocated or pushed to the store">Quarantine</span>}
                        </span>
                        <span className="font-mono text-right text-xs">
                          {Number(s.quantity).toLocaleString()}
                        </span>
                        <span className={`hidden sm:block font-mono text-right text-xs ${Number(s.allocatedQty) > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                          {Number(s.allocatedQty) > 0 ? (
                            <StockDetailPopup productId={product.id} warehouseId={s.warehouseId} type="allocated">
                              {Number(s.allocatedQty).toLocaleString()}
                            </StockDetailPopup>
                          ) : '—'}
                        </span>
                        <span className={`font-mono text-right text-xs font-medium ${Number(s.availableQty) < 0 ? 'text-destructive' : ''}`}>
                          {Number(s.availableQty).toLocaleString()}
                        </span>
                        <span className={`hidden sm:block font-mono text-right text-xs ${incoming > 0 ? 'text-blue-600 dark:text-blue-400 font-medium' : 'text-muted-foreground'}`}>
                          {incoming > 0 ? (
                            <StockDetailPopup productId={product.id} warehouseId={s.warehouseId} type="incoming">
                              +{incoming.toLocaleString()}
                            </StockDetailPopup>
                          ) : '—'}
                        </span>
                      </div>
                    )
                  })}

                  {/* Totals */}
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-1 pt-2 text-sm font-semibold border-t border-border mt-0.5">
                    <span>Total</span>
                    <span className="font-mono text-right">{Number(product.totalStock).toLocaleString()}</span>
                    <span className={`hidden sm:block font-mono text-right ${
                      product.stockByWarehouse.reduce((s, w) => s + Number(w.allocatedQty), 0) > 0
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-muted-foreground'
                    }`}>
                      {(() => {
                        const total = product.stockByWarehouse.reduce((s, w) => s + Number(w.allocatedQty), 0)
                        return total > 0 ? total.toLocaleString() : '—'
                      })()}
                    </span>
                    <span className={`font-mono text-right ${
                      product.stockByWarehouse.reduce((s, w) => s + Number(w.availableQty), 0) < 0
                        ? 'text-destructive'
                        : ''
                    }`}>
                      {product.stockByWarehouse.reduce((s, w) => s + Number(w.availableQty), 0).toLocaleString()}
                    </span>
                    {(() => {
                      const totalIncoming = product.stockByWarehouse.reduce((s, w) => s + Number(w.incomingTransferQty) + Number(w.incomingPoQty), 0) + Number(product.incomingPoQty)
                      return (
                        <span className={`hidden sm:block font-mono text-right ${totalIncoming > 0 ? 'text-blue-600 dark:text-blue-400' : 'text-muted-foreground'}`}>
                          {totalIncoming > 0 ? `+${totalIncoming.toLocaleString()}` : '—'}
                        </span>
                      )
                    })()}
                  </div>

                  {/* COGS value + avg unit cost */}
                  {canSeeStockValue && <div className="pt-2 mt-1 border-t border-border space-y-1">
                    <div className="flex justify-between items-center text-sm">
                      <span className="text-muted-foreground">COGS Value</span>
                      <span className="font-mono font-semibold">{fmtBase(Number(product.inventoryValue))}</span>
                    </div>
                    <div className="flex justify-between items-center text-sm">
                      <span className="text-muted-foreground">Avg Unit Cost</span>
                      <span className="font-mono">
                        {Number(product.totalStock) > 0
                          ? fmtBase(Number(product.inventoryValue) / Number(product.totalStock))
                          : '—'}
                      </span>
                    </div>
                  </div>}

                  {/* Unassigned PO incoming (no warehouse set) */}
                  {Number(product.incomingPoQty) > 0 && (
                    <div className="mt-2 pt-2 border-t border-border">
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">PO incoming (warehouse unassigned)</span>
                        <span className="font-mono text-blue-600 dark:text-blue-400 font-medium">
                          +{Number(product.incomingPoQty).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </Card>
          )}

          {/* Stock actions: Adjust stock and Transfer stock side by side, each collapsed behind a button below Stock Levels. Same forms, same server actions; transfer creates a draft through the Transfers page's action (which checks stock_control.transfer). */}
          <StockActions
            adjustForm={product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && product.type !== 'KIT' ? (
              <StockAdjustmentForm
                productId={product.id}
                warehouses={warehouses}
                reasons={reasons}
                reasonCostRequired={reasonCostRequired}
              />
            ) : null}
            transferForm={canOfferProductTransfer({
              type: product.type,
              lifecycleStatus: product.lifecycleStatus,
              warehouseCount: warehouses.length,
              mayTransfer: !!session && hasPermission(session.user.role, 'stock_control.transfer'),
            }) ? (
              <StockTransferForm
                productId={product.id}
                sku={product.sku}
                productName={product.name}
                warehouses={warehouses}
                stockLevels={product.stockByWarehouse.map((s) => ({ warehouseId: s.warehouseId, quantity: s.quantity, availableQty: s.availableQty }))}
              />
            ) : null}
          />

          {/* Product image */}
          {product.imageUrl && (
            <Card className="p-3">
              <div className="w-full max-h-56 rounded-md border border-border overflow-hidden bg-muted flex items-center justify-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={product.imageUrl}
                  alt={product.name}
                  className="max-h-56 w-full object-contain"
                />
              </div>
            </Card>
          )}

          {/* VARIABLE: variant summary */}
          {product.type === 'VARIABLE' && (
            <Card className="p-4">
              <h2 className="text-sm font-semibold flex items-center gap-2 mb-3">
                <Layers className="h-4 w-4" />
                Variant Summary
              </h2>
              {product.variants.length === 0 ? (
                <p className="text-sm text-muted-foreground">No variants yet.</p>
              ) : (
                <div className="space-y-1.5 text-sm">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Total variants</span>
                    <span className="font-mono font-medium">{product.variants.length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Active</span>
                    <span className="font-mono">{product.variants.filter((v) => v.lifecycleStatus === 'ACTIVE').length}</span>
                  </div>
                  <div className="flex justify-between border-t border-border pt-1.5 mt-1">
                    <span className="text-muted-foreground">Total stock{product.bundleVariantCount ? ' (excl. bundles)' : ''}</span>
                    <span className="font-mono font-semibold">
                      {product.bundleVariantCount === product.variants.length
                        ? '—'
                        : product.variants.reduce((s, v) => s + Number(v.totalStock), 0).toLocaleString()}
                    </span>
                  </div>
                </div>
              )}
            </Card>
          )}

          {/* Non-inventory notice */}
          {product.type === 'NON_INVENTORY' && (
            <Card className="p-4">
              <p className="text-sm text-muted-foreground">
                Non-inventory product — stock is unlimited and not tracked.
              </p>
            </Card>
          )}

          {/* KIT: calculated stock per warehouse */}
          {product.type === 'KIT' && (
            <Card className="p-4">
              <h2 className="text-sm font-semibold flex items-center gap-2 mb-3">
                <Package className="h-4 w-4" />
                Calculated Stock (Kit)
              </h2>
              {productComponents.length === 0 ? (
                <p className="text-sm text-muted-foreground">Add components to see calculated stock.</p>
              ) : kitStock.length === 0 ? (
                <p className="text-sm text-muted-foreground">No warehouses configured.</p>
              ) : (
                <div className="space-y-0">
                  <div className="grid grid-cols-[1fr_auto] gap-2 text-xs text-muted-foreground pb-1.5 border-b border-border">
                    <span>Warehouse</span>
                    <span className="text-right">Max Kits</span>
                  </div>
                  {kitStock.map((w) => (
                    <div key={w.warehouseId} className="grid grid-cols-[1fr_auto] gap-2 py-1.5 text-sm border-b border-border/50 last:border-0">
                      <span className="text-muted-foreground">
                        <span className="font-mono font-medium text-foreground">{w.warehouseCode}</span>
                        {!w.counted && <span className="text-xs ml-2">not for sale: not in the total</span>}
                        {w.calculatedQty === 0 && w.limitingComponent && (
                          <span className="text-xs text-destructive ml-2">limited by {w.limitingComponent}</span>
                        )}
                      </span>
                      <span className={`font-mono text-right font-medium ${w.calculatedQty === 0 ? 'text-destructive' : ''}`}>
                        {w.calculatedQty.toLocaleString()}
                      </span>
                    </div>
                  ))}
                  <div className="grid grid-cols-[1fr_auto] gap-2 pt-2 text-sm font-semibold border-t border-border">
                    <span>Total for sale</span>
                    <span className="font-mono text-right">
                      {Number(product.availableStock).toLocaleString()}
                    </span>
                  </div>
                </div>
              )}
              {canSeeStockValue && Number(product.inventoryValue) > 0 && (
                <div className="mt-3 pt-3 border-t border-border flex justify-between text-sm">
                  <span className="text-muted-foreground">Unit COGS (components)</span>
                  <span className="font-mono font-semibold">{fmtBase(Number(product.inventoryValue))}</span>
                </div>
              )}
              <p className="text-xs text-muted-foreground mt-2">
                Whole bundles buildable from the free (unreserved) stock of the parts in each warehouse; parts in different
                warehouses are not combined.
              </p>
            </Card>
          )}

          {/* BOM: actual stock notice */}
          {product.type === 'BOM' && (
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">
                BOM product — stock is added via manufacturing orders or by purchasing finished units from a supplier.
              </p>
            </Card>
          )}

          {locationBuffers && (
            <LocationBuffer data={locationBuffers} canEdit={canEditInventory} />
          )}

          {reorderThresholds && (
            <WarehouseReorderThresholds key={JSON.stringify(reorderThresholds.warehouses)} data={reorderThresholds} canEdit={canEditInventory} />
          )}

          <CustomFieldsCard
            key={JSON.stringify(customFields.fields.map((f) => [f.id, f.value, f.label, f.options]))}
            data={customFields}
            canEdit={canEditInventory}
            note={product.type === 'VARIANT' || product.type === 'VARIABLE' ? 'A variant keeps its own values: nothing is inherited from the parent product.' : undefined}
          />

          {/* FIFO cost layers */}
          {canSeeStockValue && product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && product.type !== 'KIT' && (
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">FIFO Cost Layers</h2>
              {product.costLayers.length === 0 ? (
                <p className="text-xs text-muted-foreground">No cost layers recorded yet.</p>
              ) : (
                <div className="space-y-2">
                  {product.costLayers.map((c) => (
                    <div key={c.id} className="text-sm">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">
                          {formatDateTime(c.receivedAt, { dateStyle: 'short' }, tz)}
                        </span>
                        <span className="font-mono">{fmtBase(Number(c.unitCostBase))}</span>
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {Number(c.remainingQty).toLocaleString()} remaining of{' '}
                        {Number(c.receivedQty).toLocaleString()}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}

          {/* Replenishment */}
          <Card className="p-4">
            <h2 className="text-sm font-semibold mb-2">Replenishment</h2>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Lead time</span>
              <span className="font-medium">
                {(product.leadTimeDays ?? product.observedLeadTimeDays ?? 14)} days
                <span className="ml-1 text-xs text-muted-foreground">
                  ({product.leadTimeDays != null ? 'manual' : product.observedLeadTimeDays != null ? 'auto from POs' : 'default'})
                </span>
              </span>
            </div>
          </Card>

          {/* Suppliers */}
          {(suppliers.length > 0 || product.preferredSupplierName) && (
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">Suppliers</h2>
              {product.preferredSupplierName && (
                <div className="mb-3 rounded-md border border-border bg-muted/40 p-2 text-sm">
                  <div className="text-xs text-muted-foreground">Preferred Supplier</div>
                  <div className="font-medium">
                    {product.preferredSupplierName}
                    {product.preferredSupplierLocked && <span className="ml-1 text-xs text-muted-foreground">(locked)</span>}
                  </div>
                </div>
              )}
              <div className="space-y-3">
                {suppliers.map((s) => (
                  <div key={s.supplierId} className="text-sm space-y-0.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">{s.supplierName}</span>
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(s.updatedAt, { dateStyle: 'short' }, tz)}
                      </span>
                    </div>
                    {s.supplierSku && (
                      <div className="text-xs text-muted-foreground font-mono">
                        Ref: {s.supplierSku}
                      </div>
                    )}
                    {s.lastUnitCost != null && (
                      <div className="flex items-center justify-between">
                        <span className="font-mono font-medium">
                          {formatMoneyDecimalString(s.lastUnitCost, s.currencySymbol)}
                        </span>
                        {s.baseEquivalent && s.currency !== baseCurrency.code && (
                          <span className="font-mono text-muted-foreground text-xs">
                            ({fmtBase(Number(s.baseEquivalent))})
                            {s.fxRate && (
                              <span className="ml-1 opacity-60">
                                @ {s.fxRate}
                              </span>
                            )}
                          </span>
                        )}
                        {s.currency === baseCurrency.code && (
                          <span className="font-mono text-muted-foreground text-xs">{fmtBase(Number(s.baseEquivalent))}</span>
                        )}
                      </div>
                    )}
                    {s.fxFetchedAt && s.currency !== baseCurrency.code && (
                      <div className="text-xs text-muted-foreground opacity-60">
                        Rate as of {formatDateTime(s.fxFetchedAt, { dateStyle: 'short' }, tz)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  )
}
