'use server'

import { findKitComponentRefusal } from '@/lib/products/kit-component-policy'
import { giftCardMarkForNewVariation, UNMARKED_GIFT_CARD_VARIATION } from '@/lib/domain/sales/gift-card-product'
import { loadBundleAvailability, type BundleWarehouseStock } from '@/lib/products/bundle-availability'
import { revalidatePath } from 'next/cache'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { db } from '@/lib/db'
import { CategoryDeletedError, lockTargetCategories, movePrimaryCategories, readPrimaryCategories, STILL_IN_OTHER_CATEGORIES } from '@/lib/products/primary-category-link'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { enqueueStockSync, pushProductMetadata } from '@/lib/shopping'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { toIsoCountryCode } from '@/lib/countries'
import { labelOriginName } from '@/lib/products/label-origin'
import { invalidateStaleHsProposal } from '@/lib/trade/hs-classification-trigger'
import { Prisma, ProductType } from '@/app/generated/prisma/client'
import { scheduleWmsProductSync, isAnyWmsConnectorEnabled } from '@/lib/domain/wms/product-sync-dispatch'
import {
  COMPONENT_PRODUCT_STATUSES,
  deriveLifecycleStatusFromLegacyActive,
} from '@/lib/products/lifecycle'
import { lifecycleFields, lifecycleFieldsFor, lockProductStatus, ownStatusOf, rederiveChildren, setOwnStatus } from '@/lib/products/status-inheritance'
import { runStatusChangeSideEffects } from '@/lib/products/status-change-effects'
import { kickShopStatusSync, queueShopStatusSync } from '@/lib/products/shop-status'
import { queueWmsDiscontinueSync } from '@/lib/domain/wms/product-discontinue'
import {
  validateProductStructureChange,
} from '@/lib/products/type-transforms'
import { detectComponentCycle } from '@/lib/products/component-cycle'
import {
  BomRecipeRefusedError,
  describeBomRecipeRefusal,
  reconcileBomRecipeForProductType,
  syncBomRecipeFromProductComponents,
} from '@/lib/products/bom-recipe'
import { blocksClearingInvalidOrigin } from '@/lib/products/country-of-origin'
import { productSchema } from '@/lib/products/product-schema'
import { readGiftCardAnswer } from '@/lib/products/gift-card-answer'
import { buildProductListWhere, type ShopVisibility } from '@/lib/products/list-filter'
import { ProductBarcodeTwinError, findBarcodeTwin, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { MAX_VARIANT_ATTRIBUTES, MAX_VARIANT_COMBINATIONS, VARIANT_ATTRIBUTE_LIMIT_MESSAGE, combinationKey, countVariantCombinations, createCombinationReader, parseOptionValues, variantCombinationLimitMessage, variantCombinations } from '@/lib/products/variant-combinations'
import { ProductSkuTakenError, ProductStructureChangedError, lockProductSkusForWrite } from '@/lib/products/sku-write-lock'
import { COMPONENT_GRAPH_WRITE_LOCK_KEY } from '@/lib/db/advisory-locks'
// o3d-zzgp: every incoming-stock badge below asks "how much of this transfer line is
// still coming", and the answer is `qty − LANDED`, not `qty − qtyReceived`. The WMS
// stock-sync alignment lands units by crediting
// `wms_asn_line_maps.qtyAccountedViaSnapshot` and never writes `qtyReceived`, so the
// old expression showed units that were already on the shelf as still in transit.
import {
  aggregateTransferLineOutstandingQty,
  hasOutstandingQty,
  loadTransferLineOutstandingQty,
  requireOutstandingQty,
  transferOutstandingTotalEntries,
} from '@/lib/domain/inventory/transfer-landed-quantity'
// o3d-papk: the PO arms ask the same question for purchase-order lines: `qty − LANDED`. Alignment credits
// wms_asn_line_maps and never writes purchase_order_lines.qtyReceived, so subtracting qtyReceived alone showed
// units already on the shelf as still on order.
import {
  aggregatePurchaseOrderLineOutstandingQty,
  hasPoOutstandingQty,
  loadPurchaseOrderLineOutstandingQty,
  purchaseOrderOutstandingTotalEntries,
  requirePoLineOutstandingQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import {
  ComponentGraphInFlightSalesError,
  bumpFulfillmentGraphVersions,
  componentGraphMutationAffectsFulfillment,
  describeComponentGraphEditBlockers,
  findComponentGraphEditBlockers,
} from '@/lib/products/component-graph-edit-guard'
import {
  RESERVATION_RELEASING_SHIPMENT_STATUS,
  residualAllocationQty,
  sumDispatchedQtyByAllocationScope,
} from '@/lib/domain/inventory/reservation-residual'
import {
  cleanProductCategoryName,
  listProductCategoryNodes,
  PRODUCT_CATEGORY_NAME_MAX_LENGTH,
  resolveProductCategoryIdByName,
  type ProductCategoryNode,
} from '@/lib/products/categories'
import type { ProductLifecycleStatus, TaxCategory } from '@/app/generated/prisma/client'
import { getBaseCurrencyCode, getFallbackCurrencyMeta } from '@/lib/base-currency'
import { resolveFxRatesToBase } from '@/lib/currencies/fx-lookup'
import { isQuarantineWarehouseType, loadQuarantineQtyByProduct, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ProductRow = {
  id: string
  sku: string
  name: string
  categoryId: string | null
  categoryName: string | null
  type: ProductType
  parentSku: string | null
  preferredSupplierId: string | null
  preferredSupplierName: string | null
  preferredSupplierLocked: boolean
  barcode: string | null
  mpn: string | null
  weight: string | null
  widthCm: string | null
  heightCm: string | null
  depthCm: string | null
  imageUrl: string | null
  salesPriceBase: string | null   // regular / list price
  salePriceBase: string | null    // sale / discounted price
  priceRange: { min: string; max: string } | null  // for VARIABLE: min–max of variant regular prices
  salesPriceTaxInclusive: boolean
  taxCategory: TaxCategory
  stockUnit: string
  oversellAllowed: boolean
  webshopPreorder: boolean
  soldFree: boolean | null // withheld (null) without inventory.prices, as the prices are
  active: boolean
  lifecycleStatus: ProductLifecycleStatus
  variantCount: number
  totalStock: string
  allocatedStock: string    // sum of reservedQty across all warehouses
  availableStock: string    // totalStock - allocatedStock; for a bundle, the whole bundles buildable from its parts
  /** A bundle (KIT): it holds no stock, `availableStock` is worked out from its parts and `totalStock` stays 0. */
  bundleFromParts?: boolean
  /** A variable parent: how many of its variations are bundles. None of their figures is in the parent's. */
  bundleVariantCount?: number
  incomingStock: string     // in-transit transfers + open PO lines
  // sum of remainingQty * unitCostBase; null (never computed) for roles without inventory.prices
  inventoryValue: string | null
  createdAt: Date
  updatedAt: Date
}

export type ProductDetail = ProductRow & {
  parentId: string | null   // DB id of parent product (for breadcrumb linking)
  /** The product's own status (the edit form's value). `lifecycleStatus` is the one shown, which a parent may impose. */
  ownLifecycleStatus: ProductLifecycleStatus
  parentLifecycleStatus: ProductLifecycleStatus | null
  /** Whether the product is a gift card; null where nobody has said. */
  giftCard: boolean | null
  description: string | null
  leadTimeDays: number | null          // manual lead-time override
  observedLeadTimeDays: number | null  // auto P95 from PO receipts
  widthCm: string | null
  heightCm: string | null
  depthCm: string | null
  hsCode: string | null
  countryOfOrigin: string | null
  /** False where a label may not state the stored origin because nobody gave it (lib/products/label-origin.ts). */
  /** The stored "this origin is a stand-in" fact (null: not recorded). */
  originStandIn: boolean | null
  /** The country name the label prints (the parent's where the variant has no declared one), or null. */
  labelOrigin: string | null
  /** Mirrored from the shop; a variant without its own shows its parent's, as the label does. */
  manufacturer: string | null
  manufacturerCity: string | null
  customsDescription: string | null
  variants: ProductRow[]
  stockByWarehouse: {
    warehouseId: string
    warehouseCode: string
    warehouseName: string
    quantity: string
    reservedQty: string
    allocatedQty: string    // from active sales orders
    availableQty: string    // quantity - allocatedQty
    /** Switch return_condition_check_enabled: a quarantine warehouse, whose stock is not sellable (availableQty is 0). Absent otherwise. */
    quarantine?: boolean
    incomingTransferQty: string  // in-transit transfers arriving at this warehouse
    incomingPoQty: string        // open PO lines destined for this warehouse
  }[]
  incomingPoQty: string    // open PO lines with no warehouse assigned yet (unassigned)
  // Always empty for roles without inventory.prices: unit costs are cost figures.
  costLayers: { id: string; receivedAt: Date; receivedQty: string; remainingQty: string; unitCostBase: string }[]
}

export type ProductListResult = {
  products: ProductRow[]
  total: number
  page: number
  pageSize: number
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export type SortField = 'sku' | 'name' | 'type' | 'salesPriceBase' | 'totalStock' | 'active' | 'createdAt' | 'updatedAt'
export type SortDir = 'asc' | 'desc'

// Fields that can be sorted directly in the DB query
const DB_SORT_FIELDS = new Set(['sku', 'name', 'type', 'salesPriceBase', 'active', 'createdAt', 'updatedAt'])

export async function listProducts(params: {
  search?: string
  type?: ProductType | 'ALL'
  active?: 'true' | 'false' | 'all'
  lifecycleStatus?: ProductLifecycleStatus | 'ALL'
  categoryId?: string
  supplierId?: string
  shopVisibility?: ShopVisibility
  giftCard?: 'unanswered'
  page?: number
  pageSize?: number
  sort?: SortField
  dir?: SortDir
}): Promise<ProductListResult> {
  const session = await requireInternalUser()
  const canSeePrices = hasPermission(session.user.role, 'inventory.prices')
  const page = Math.max(1, params.page ?? 1)
  const pageSize = params.pageSize ?? 50
  const sortField = params.sort ?? 'name'
  const sortDir = params.dir ?? 'asc'
  const isComputedSort = !DB_SORT_FIELDS.has(sortField)

  const where = buildProductListWhere(params)

  const categoryNodes = await listProductCategoryNodes()
  const categoryPathById = new Map(categoryNodes.map((n) => [n.id, n.path] as const))

  const [rawProducts, total] = await Promise.all([
    db.product.findMany({
      where,
      include: {
        category: { select: { id: true, name: true } },
        parent: { select: { sku: true, imageUrl: true } },
        preferredSupplier: { select: { id: true, name: true } },
        variants: {
          select: {
            id: true,
            type: true,
            imageUrl: true,
            salesPriceBase: true,
            salePriceBase: true,
            preferredSupplier: { select: { id: true, name: true } },
            preferredSupplierLocked: true,
            stockLevels: { select: { quantity: true, reservedQty: true } },
          },
        },
        stockLevels: { select: { quantity: true, reservedQty: true } },
        // Cost layers feed only the COGS Value figure, so they are not read at all without inventory.prices.
        ...(canSeePrices ? { costLayers: {
          where: { remainingQty: { gt: 0 } },
          select: { remainingQty: true, unitCostBase: true },
        } } : {}),
      },
      // Screen list only (no export reads it). SKU then id break ties, so that paging is stable.
      orderBy: isComputedSort || sortField === 'name'
        ? [{ name: isComputedSort ? 'asc' : sortDir }, { sku: 'asc' }, { id: 'asc' }]
        : [{ [sortField]: sortDir }, { sku: 'asc' }, { id: 'asc' }],
      // For computed sorts, fetch all rows so we can sort in memory then paginate
      ...(isComputedSort ? {} : { skip: (page - 1) * pageSize, take: pageSize }),
    }),
    db.product.count({ where }),
  ])

  // Collect all product IDs (including variant IDs) for batch incoming queries
  const allProductIds: string[] = []
  for (const p of rawProducts) {
    allProductIds.push(p.id)
    for (const v of p.variants) allProductIds.push(v.id)
  }

  // Batch query incoming stock (transfers + POs) grouped by product
  const [incomingTransfers, incomingPOs] = await Promise.all([
    // Not a groupBy: the landed quantity is a per-LINE fact (it needs each line's own
    // ASN rows), so an aggregate over the two columns cannot express it (o3d-zzgp).
    db.stockTransferLine.findMany({
      where: { productId: { in: allProductIds }, transfer: { status: 'IN_TRANSIT' } },
      select: { id: true, productId: true, qty: true, qtyReceived: true },
    }),
    // Not a groupBy, for the same reason as the transfer arm: the landed quantity is a per-LINE fact
    // (o3d-papk).
    db.purchaseOrderLine.findMany({
      where: {
        productId: { in: allProductIds },
        po: { status: { in: INCOMING_PO_STATUSES }, type: 'GOODS' },
      },
      select: { id: true, productId: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, po: { select: { status: true } } },
    }),
  ])

  const incomingTransferOutstanding = await loadTransferLineOutstandingQty(db, incomingTransfers)
  const incomingByProduct = new Map<string, number>()
  // o3d-zzgp round 2 (Codex MEDIUM): the per-product total is accumulated as BRANDED
  // values and read out once, below. A `Map<string, number>` accumulator takes
  // `Number(t.qty) - Number(t.qtyReceived)` just as happily as it takes a reading from
  // the landed-quantity module, which is how the brand died on this line in round 1.
  // `aggregateTransferLineOutstandingQty` accepts nothing but the branded value, and by
  // the time the numbers come back out the transfer line is no longer in scope.
  const incomingTransferTotals = aggregateTransferLineOutstandingQty(
    incomingTransfers.map((t) => [t.productId, requireOutstandingQty(incomingTransferOutstanding, t.id)] as const),
  )
  for (const [productId, remaining] of transferOutstandingTotalEntries(incomingTransferTotals)) {
    incomingByProduct.set(productId, (incomingByProduct.get(productId) ?? 0) + remaining)
  }
  const incomingPoOutstanding = await loadPurchaseOrderLineOutstandingQty(
    db,
    incomingPOs.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
  )
  const incomingPoTotals = aggregatePurchaseOrderLineOutstandingQty(
    incomingPOs.map((line) => [line.productId, requirePoLineOutstandingQty(incomingPoOutstanding, line.id)] as const),
  )
  for (const [productId, remaining] of purchaseOrderOutstandingTotalEntries(incomingPoTotals)) {
    incomingByProduct.set(productId, (incomingByProduct.get(productId) ?? 0) + remaining)
  }

  // Switch return_condition_check_enabled: quarantine stock is on hand but never available (an empty map with the switch off).
  const quarantineByProduct = await loadQuarantineQtyByProduct(db, await readReturnConditionCheckEnabled(db), allProductIds)
  const quarantineQty = (productId: string): number => quarantineByProduct.get(productId)?.toNumber() ?? 0

  // Bundles hold no stock: their figure comes from their parts, one batched read for every bundle and bundle variation listed.
  const bundles = await loadBundleAvailability(db, rawProducts.flatMap((p) => [
    ...(p.type === 'KIT' ? [p.id] : []),
    ...p.variants.filter((v) => v.type === 'KIT').map((v) => v.id),
  ]))

  const products: ProductRow[] = rawProducts.map((p) => {
    // Compute variant price range for VARIABLE products
    let priceRange: { min: string; max: string } | null = null
    if (p.type === 'VARIABLE' && p.variants.length > 0) {
      const prices = p.variants.map((v) => Number(v.salesPriceBase)).filter((n) => n > 0)
      if (prices.length) {
        priceRange = { min: Math.min(...prices).toFixed(2), max: Math.max(...prices).toFixed(2) }
      }
    }

    const totalStock = p.type === 'VARIABLE'
      ? p.variants.reduce((sum, v) =>
          sum + v.stockLevels.reduce((vs, s) => vs + Number(s.quantity), 0), 0)
      : p.stockLevels.reduce((sum, s) => sum + Number(s.quantity), 0)

    const allocatedStock = p.type === 'VARIABLE'
      ? p.variants.reduce((sum, v) =>
          sum + v.stockLevels.reduce((vs, s) => vs + Number(s.reservedQty), 0), 0)
      : p.stockLevels.reduce((sum, s) => sum + Number(s.reservedQty), 0)

    const incomingStock = p.type === 'VARIABLE'
      ? p.variants.reduce((sum, v) => sum + (incomingByProduct.get(v.id) ?? 0), 0)
      : (incomingByProduct.get(p.id) ?? 0)

    const quarantinedStock = p.type === 'VARIABLE'
      ? p.variants.reduce((sum, v) => sum + quarantineQty(v.id), 0)
      : quarantineQty(p.id)
    const availableStock = p.type === 'KIT'
      ? bundles.get(p.id)?.available ?? 0
      : totalStock - allocatedStock - quarantinedStock
    const bundleVariantCount = p.variants.filter((v) => v.type === 'KIT').length

    return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    categoryId: p.category?.id ?? null,
    categoryName: p.category ? (categoryPathById.get(p.category.id) ?? p.category.name) : null,
    type: p.type,
    parentSku: p.parent?.sku ?? null,
    preferredSupplierId: p.preferredSupplier?.id ?? null,
    preferredSupplierName: p.preferredSupplier?.name ?? null,
    preferredSupplierLocked: p.preferredSupplierLocked,
    barcode: p.barcode,
    mpn: p.mpn,
    weight: p.weight?.toString() ?? null,
    widthCm: p.widthCm?.toString() ?? null,
    heightCm: p.heightCm?.toString() ?? null,
    depthCm: p.depthCm?.toString() ?? null,
    imageUrl: p.imageUrl ?? p.parent?.imageUrl ?? null,
    salesPriceBase: canSeePrices ? p.salesPriceBase?.toString() ?? null : null,
    salePriceBase: canSeePrices ? p.salePriceBase?.toString() ?? null : null,
    priceRange: canSeePrices ? priceRange : null,
    salesPriceTaxInclusive: p.salesPriceTaxInclusive,
    taxCategory: p.taxCategory,
    stockUnit: p.stockUnit,
    oversellAllowed: p.oversellAllowed,
    webshopPreorder: p.webshopPreorder,
    soldFree: canSeePrices ? p.soldFree : null,
    active: p.active,
    lifecycleStatus: p.lifecycleStatus,
    variantCount: p.variants.length,
    totalStock: totalStock.toFixed(2),
    allocatedStock: allocatedStock.toFixed(2),
    availableStock: availableStock.toFixed(2),
    ...(p.type === 'KIT' ? { bundleFromParts: true } : {}),
    ...(bundleVariantCount > 0 ? { bundleVariantCount } : {}),
    incomingStock: incomingStock.toFixed(2),
    inventoryValue: canSeePrices
      ? (('costLayers' in p ? p.costLayers : []) as Array<{ remainingQty: Prisma.Decimal; unitCostBase: Prisma.Decimal }>)
        .reduce((sum, c) => sum + Number(c.remainingQty) * Number(c.unitCostBase), 0)
        .toFixed(2)
      : null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }}
  )

  // For computed sort fields, sort in memory then paginate
  if (isComputedSort) {
    const mult = sortDir === 'asc' ? 1 : -1
    // The stock column shows a bundle's buildable figure, so that is what it sorts by.
    const sortValue = (row: ProductRow): number =>
      Number((row.bundleFromParts && sortField === 'totalStock' ? row.availableStock : row[sortField as keyof ProductRow]) ?? 0)
    products.sort((a, b) => (sortValue(a) - sortValue(b)) * mult)
    const sliced = products.slice((page - 1) * pageSize, page * pageSize)
    return { products: sliced, total, page, pageSize }
  }

  return { products, total, page, pageSize }
}

export async function getProduct(id: string): Promise<ProductDetail | null> {
  const session = await requireInternalUser()
  const canSeePrices = hasPermission(session.user.role, 'inventory.prices')
  const categoryNodes = await listProductCategoryNodes()
  const categoryPathById = new Map(categoryNodes.map((n) => [n.id, n.path] as const))
  const [p, activeOrderLines, inTransferLines, openPoLines] = await Promise.all([
    db.product.findUnique({
      where: { id },
      include: {
        category: { select: { id: true, name: true } },
        parent: { select: { sku: true, imageUrl: true, lifecycleStatus: true, manufacturer: true, manufacturerCity: true, countryOfOrigin: true, countryOfOriginStandIn: true } },
        preferredSupplier: { select: { id: true, name: true } },
        variants: {
          include: {
            category: { select: { id: true, name: true } },
            preferredSupplier: { select: { id: true, name: true } },
            stockLevels: { select: { quantity: true, reservedQty: true } },
          },
          orderBy: [{ name: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
        },
        stockLevels: {
          include: { warehouse: { select: { id: true, code: true, name: true, type: true } } },
          orderBy: { warehouse: { code: 'asc' } },
        },
        // Cost layers are not read at all without inventory.prices.
        ...(canSeePrices ? { costLayers: {
          orderBy: { receivedAt: 'asc' as const },
          where: { remainingQty: { gt: 0 } },
        } } : {}),
      },
    }),
    // Allocated: active sales order lines, grouped by shipFromWarehouseId
    db.salesOrderLine.findMany({
      where: {
        productId: id,
        order: {
          status: { in: ['DRAFT', 'PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'ON_HOLD'] },
        },
      },
      select: { qty: true, order: { select: { shipFromWarehouseId: true } } },
    }),
    // Incoming via stock transfers (in-transit, arriving at destination warehouse)
    db.stockTransferLine.findMany({
      where: { productId: id, transfer: { status: 'IN_TRANSIT' } },
      select: { id: true, qty: true, qtyReceived: true, transfer: { select: { toWarehouseId: true, toWarehouse: { select: { id: true, code: true, name: true } } } } },
    }),
    // Incoming from open POs (grouped by destination warehouse)
    db.purchaseOrderLine.findMany({
      where: {
        productId: id,
        po: {
          status: { in: INCOMING_PO_STATUSES },
          type: 'GOODS',
        },
      },
      select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, po: { select: { status: true, destinationWarehouseId: true, destinationWarehouse: { select: { id: true, code: true, name: true } } } } },
    }),
  ])

  if (!p) return null
  const costLayers: Array<{ id: string; receivedAt: Date; receivedQty: Prisma.Decimal; remainingQty: Prisma.Decimal; unitCostBase: Prisma.Decimal }> = 'costLayers' in p ? p.costLayers : []

  // Build per-warehouse maps
  const allocatedByWarehouse = new Map<string, number>()
  for (const line of activeOrderLines) {
    const wid = line.order.shipFromWarehouseId ?? '__unassigned__'
    allocatedByWarehouse.set(wid, (allocatedByWarehouse.get(wid) ?? 0) + Number(line.qty))
  }

  const inTransferOutstanding = await loadTransferLineOutstandingQty(db, inTransferLines)
  const warehouseInfoMap = new Map<string, { id: string; code: string; name: string }>()
  // Keyed by destination warehouse, and branded all the way through, for the same
  // reason as in `listProducts` above (o3d-zzgp round 2, Codex MEDIUM).
  const incomingTransferTotalsByWarehouse = aggregateTransferLineOutstandingQty(
    inTransferLines.map((line) => [
      line.transfer.toWarehouseId,
      requireOutstandingQty(inTransferOutstanding, line.id),
    ] as const),
  )
  for (const line of inTransferLines) {
    if (!hasOutstandingQty(requireOutstandingQty(inTransferOutstanding, line.id))) continue
    if (line.transfer.toWarehouse) warehouseInfoMap.set(line.transfer.toWarehouseId, line.transfer.toWarehouse)
  }
  const incomingTransferByWarehouse = new Map<string, number>(
    transferOutstandingTotalEntries(incomingTransferTotalsByWarehouse),
  )

  // PO incoming grouped by destination warehouse (null = unassigned)
  const openPoOutstanding = await loadPurchaseOrderLineOutstandingQty(
    db,
    openPoLines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
  )
  // Branded all the way through (o3d-papk), keyed by destination warehouse.
  const openPoTotalsByWarehouse = aggregatePurchaseOrderLineOutstandingQty(
    openPoLines.map((line) => [
      line.po.destinationWarehouseId ?? '__unassigned__',
      requirePoLineOutstandingQty(openPoOutstanding, line.id),
    ] as const),
  )
  const incomingPoByWarehouse = new Map<string, number>(purchaseOrderOutstandingTotalEntries(openPoTotalsByWarehouse))
  for (const line of openPoLines) {
    if (!hasPoOutstandingQty(requirePoLineOutstandingQty(openPoOutstanding, line.id))) continue
    const wid = line.po.destinationWarehouseId ?? '__unassigned__'
    if (line.po.destinationWarehouse) warehouseInfoMap.set(wid, line.po.destinationWarehouse)
  }
  // Top-level incomingPoQty = only lines with no destination warehouse assigned
  const incomingPoQty = (incomingPoByWarehouse.get('__unassigned__') ?? 0).toFixed(2)

  // Compute aggregate allocated/incoming for the product itself
  const totalAllocated = p.stockLevels.reduce((sum, s) => sum + Number(s.reservedQty), 0)
  const totalIncomingTransfer = [...incomingTransferByWarehouse.entries()]
    .filter(([k]) => k !== '__unassigned__').reduce((sum, [, v]) => sum + v, 0)
  const totalIncomingPo = [...incomingPoByWarehouse.values()].reduce((sum, v) => sum + v, 0)
  const productIncoming = totalIncomingTransfer + totalIncomingPo

  // Batch query incoming stock for variants
  const variantIds = p.variants.map((v) => v.id)
  const variantIncomingMap = new Map<string, number>()
  if (variantIds.length > 0) {
    const [vTransfers, vPOs] = await Promise.all([
      // Per-line, not an aggregate, for the same reason as in `listProducts` above.
      db.stockTransferLine.findMany({
        where: { productId: { in: variantIds }, transfer: { status: 'IN_TRANSIT' } },
        select: { id: true, productId: true, qty: true, qtyReceived: true },
      }),
      db.purchaseOrderLine.findMany({
        where: {
          productId: { in: variantIds },
          po: { status: { in: INCOMING_PO_STATUSES }, type: 'GOODS' },
        },
        select: { id: true, productId: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, po: { select: { status: true } } },
      }),
    ])
    const vTransferOutstanding = await loadTransferLineOutstandingQty(db, vTransfers)
    const vTransferTotals = aggregateTransferLineOutstandingQty(
      vTransfers.map((t) => [t.productId, requireOutstandingQty(vTransferOutstanding, t.id)] as const),
    )
    for (const [productId, rem] of transferOutstandingTotalEntries(vTransferTotals)) {
      variantIncomingMap.set(productId, (variantIncomingMap.get(productId) ?? 0) + rem)
    }
    const vPoOutstanding = await loadPurchaseOrderLineOutstandingQty(
      db,
      vPOs.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
    )
    const vPoTotals = aggregatePurchaseOrderLineOutstandingQty(
      vPOs.map((line) => [line.productId, requirePoLineOutstandingQty(vPoOutstanding, line.id)] as const),
    )
    for (const [productId, rem] of purchaseOrderOutstandingTotalEntries(vPoTotals)) {
      variantIncomingMap.set(productId, (variantIncomingMap.get(productId) ?? 0) + rem)
    }
  }

  const bundles = await loadBundleAvailability(db, [
    ...(p.type === 'KIT' ? [p.id] : []),
    ...p.variants.filter((v) => v.type === 'KIT').map((v) => v.id),
  ])
  const bundleVariantCount = p.variants.filter((v) => v.type === 'KIT').length

  // For KIT/BOM: compute unit cost from components; BOM also uses actual stock
  const isKitOrBom = p.type === 'KIT' || p.type === 'BOM'
  const kitUnitCostBase = isKitOrBom && canSeePrices ? await computeKitUnitCostBase(p.id) : 0
  const fifoInventoryValue = costLayers
    .reduce((sum, c) => sum + Number(c.remainingQty) * Number(c.unitCostBase), 0)
  const totalStockQty = p.stockLevels.reduce((sum, s) => sum + Number(s.quantity), 0)
  // Switch return_condition_check_enabled: stock in a quarantine warehouse is on hand but never available (nothing changes with the switch off).
  const conditionCheck = await readReturnConditionCheckEnabled(db)
  const isQuarantineLevel = (level: { warehouse: { type: string } }): boolean => conditionCheck && isQuarantineWarehouseType(level.warehouse.type)
  const quarantinedQty = p.stockLevels.filter(isQuarantineLevel).reduce((sum, s) => sum + Number(s.quantity), 0)
  const variantQuarantine = await loadQuarantineQtyByProduct(db, conditionCheck, variantIds)
  // Stock value and unit cost are cost figures: withheld here, on the server, for roles without inventory.prices.
  const inventoryValue = !canSeePrices
    ? null
    : isKitOrBom
      ? (p.type === 'BOM' ? kitUnitCostBase * totalStockQty : kitUnitCostBase).toFixed(2)
      : fifoInventoryValue.toFixed(2)

  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    categoryId: p.category?.id ?? null,
    categoryName: p.category ? (categoryPathById.get(p.category.id) ?? p.category.name) : null,
    description: p.description,
    type: p.type,
    parentId: p.parentId,
    parentSku: p.parent?.sku ?? null,
    preferredSupplierId: p.preferredSupplier?.id ?? null,
    preferredSupplierName: p.preferredSupplier?.name ?? null,
    preferredSupplierLocked: p.preferredSupplierLocked,
    barcode: p.barcode,
    mpn: p.mpn,
    hsCode: p.hsCode ?? null,
    countryOfOrigin: p.countryOfOrigin ?? null,
    originStandIn: p.countryOfOriginStandIn,
    labelOrigin: labelOriginName(p, p.parent),
    manufacturer: p.manufacturer?.trim() || p.parent?.manufacturer?.trim() || null,
    manufacturerCity: p.manufacturerCity?.trim() || p.parent?.manufacturerCity?.trim() || null,
    customsDescription: p.customsDescription ?? null,
    leadTimeDays: p.leadTimeDays ?? null,
    observedLeadTimeDays: p.observedLeadTimeDays ?? null,
    weight: p.weight?.toString() ?? null,
    widthCm: p.widthCm?.toString() ?? null,
    heightCm: p.heightCm?.toString() ?? null,
    depthCm: p.depthCm?.toString() ?? null,
    imageUrl: p.imageUrl ?? p.parent?.imageUrl ?? null,
    salesPriceBase: canSeePrices ? p.salesPriceBase?.toString() ?? null : null,
    salePriceBase: canSeePrices ? p.salePriceBase?.toString() ?? null : null,
    priceRange: canSeePrices && p.type === 'VARIABLE' && p.variants.length > 0 ? (() => {
      const prices = p.variants.map((v) => Number(v.salesPriceBase)).filter((n) => n > 0)
      if (!prices.length) return null
      return { min: Math.min(...prices).toFixed(2), max: Math.max(...prices).toFixed(2) }
    })() : null,
    salesPriceTaxInclusive: p.salesPriceTaxInclusive,
    taxCategory: p.taxCategory,
    stockUnit: p.stockUnit,
    oversellAllowed: p.oversellAllowed,
    webshopPreorder: p.webshopPreorder,
    soldFree: canSeePrices ? p.soldFree : null,
    active: p.active,
    lifecycleStatus: p.lifecycleStatus,
    ownLifecycleStatus: ownStatusOf(p),
    parentLifecycleStatus: p.parent?.lifecycleStatus ?? null,
    giftCard: p.giftCard,
    variantCount: p.variants.length,
    totalStock: totalStockQty.toFixed(2),
    allocatedStock: totalAllocated.toFixed(2),
    availableStock: (p.type === 'KIT' ? bundles.get(p.id)?.available ?? 0 : totalStockQty - totalAllocated - quarantinedQty).toFixed(2),
    ...(p.type === 'KIT' ? { bundleFromParts: true } : {}),
    ...(bundleVariantCount > 0 ? { bundleVariantCount } : {}),
    incomingStock: productIncoming.toFixed(2),
    inventoryValue,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    variants: p.variants.map((v) => ({
      id: v.id,
      sku: v.sku,
      name: v.name,
      categoryId: v.category?.id ?? null,
      categoryName: v.category ? (categoryPathById.get(v.category.id) ?? v.category.name) : null,
      type: v.type,
      parentSku: p.sku,
      preferredSupplierId: v.preferredSupplier?.id ?? null,
      preferredSupplierName: v.preferredSupplier?.name ?? null,
      preferredSupplierLocked: v.preferredSupplierLocked,
      barcode: v.barcode,
      mpn: v.mpn,
      weight: v.weight?.toString() ?? null,
      widthCm: v.widthCm?.toString() ?? null,
      heightCm: v.heightCm?.toString() ?? null,
      depthCm: v.depthCm?.toString() ?? null,
      imageUrl: v.imageUrl ?? p.imageUrl ?? null,
      salesPriceBase: canSeePrices ? v.salesPriceBase?.toString() ?? null : null,
      salePriceBase: canSeePrices ? v.salePriceBase?.toString() ?? null : null,
      priceRange: null,
      salesPriceTaxInclusive: v.salesPriceTaxInclusive,
      taxCategory: v.taxCategory,
      stockUnit: v.stockUnit,
      oversellAllowed: v.oversellAllowed,
      webshopPreorder: v.webshopPreorder,
      soldFree: canSeePrices ? v.soldFree : null,
      active: v.active,
      lifecycleStatus: v.lifecycleStatus,
      variantCount: 0,
      totalStock: v.stockLevels
        .reduce((sum, s) => sum + Number(s.quantity), 0)
        .toFixed(2),
      allocatedStock: v.stockLevels
        .reduce((sum, s) => sum + Number(s.reservedQty), 0)
        .toFixed(2),
      availableStock: (v.type === 'KIT'
        ? bundles.get(v.id)?.available ?? 0
        : v.stockLevels.reduce((sum, s) => sum + Number(s.quantity), 0) -
          v.stockLevels.reduce((sum, s) => sum + Number(s.reservedQty), 0) -
          (variantQuarantine.get(v.id)?.toNumber() ?? 0)
      ).toFixed(2),
      ...(v.type === 'KIT' ? { bundleFromParts: true } : {}),
      incomingStock: (variantIncomingMap.get(v.id) ?? 0).toFixed(2),
      inventoryValue: canSeePrices ? '0.00' : null,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
    })),
    incomingPoQty,
    stockByWarehouse: (() => {
      const existingIds = new Set(p.stockLevels.map((s) => s.warehouse.id))
      const rows = p.stockLevels.map((s) => {
        const wid = s.warehouse.id
        const qty = Number(s.quantity)
        const reserved = Number(s.reservedQty)
        const quarantine = isQuarantineLevel(s)
        const available = quarantine ? 0 : qty - reserved
        return {
          warehouseId: wid,
          warehouseCode: s.warehouse.code,
          warehouseName: s.warehouse.name,
          ...(quarantine ? { quarantine: true } : {}),
          quantity: qty.toFixed(2),
          reservedQty: s.reservedQty.toString(),
          allocatedQty: reserved.toFixed(2),
          availableQty: available.toFixed(2),
          incomingTransferQty: (incomingTransferByWarehouse.get(wid) ?? 0).toFixed(2),
          incomingPoQty: (incomingPoByWarehouse.get(wid) ?? 0).toFixed(2),
        }
      })
      // Add rows for warehouses with incoming but no stock level yet
      const incomingWids = new Set([...incomingTransferByWarehouse.keys(), ...incomingPoByWarehouse.keys()])
      for (const wid of incomingWids) {
        if (wid === '__unassigned__' || existingIds.has(wid)) continue
        const info = warehouseInfoMap.get(wid)
        if (!info) continue
        rows.push({
          warehouseId: wid,
          warehouseCode: info.code,
          warehouseName: info.name,
          quantity: '0.00',
          reservedQty: '0',
          allocatedQty: '0.00',
          availableQty: '0.00',
          incomingTransferQty: (incomingTransferByWarehouse.get(wid) ?? 0).toFixed(2),
          incomingPoQty: (incomingPoByWarehouse.get(wid) ?? 0).toFixed(2),
        })
      }
      return rows
    })(),
    costLayers: !canSeePrices ? [] : costLayers.map((c) => ({
      id: c.id,
      receivedAt: c.receivedAt,
      receivedQty: c.receivedQty.toString(),
      remainingQty: c.remainingQty.toString(),
      unitCostBase: c.unitCostBase.toString(),
    })),

  }
}

export async function getVariableProducts() {
  await requireInternalUser()
  return db.product.findMany({
    where: { type: 'VARIABLE', lifecycleStatus: { in: COMPONENT_PRODUCT_STATUSES } },
    select: { id: true, sku: true, name: true },
    orderBy: { sku: 'asc' },
  })
}

export async function listProductCategories(): Promise<ProductCategoryNode[]> {
  // Internal inventory/admin surface only. Re-check ownership/portal semantics
  // before reusing product reporting categories in supplier- or customer-facing UI.
  await requireInternalUser()
  return listProductCategoryNodes()
}

export type ProductSupplierOption = { id: string; name: string }

export async function listProductSupplierOptions(): Promise<ProductSupplierOption[]> {
  await requireInternalUser()
  return db.supplier.findMany({
    where: { active: true },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  })
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

// Manual lead-time override: blank / non-numeric / <= 0 → null (use observed/default).
function parseLeadTimeOverride(value: string | null | undefined): number | null {
  if (value == null) return null
  const n = Number(value.trim())
  return Number.isInteger(n) && n > 0 ? n : null
}

/** A SIMPLE <-> NON_INVENTORY change refused inside the write transaction. */
class StockTrackingChangeRefusedError extends Error {}
/** Shown at the category field: reloading would not help. */
class CategoryStillLinkedError extends Error {}

const PRODUCT_TYPE_NAMES: Record<ProductDetail['type'], string> = {
  SIMPLE: 'Simple',
  VARIABLE: 'Variable',
  VARIANT: 'Variant',
  KIT: 'Kit',
  BOM: 'BOM',
  NON_INVENTORY: 'Non-Inventory',
}

export type ProductFormState = {
  errors?: Record<string, string[]>
  message?: string
}

export async function createProduct(
  _prev: ProductFormState,
  formData: FormData
): Promise<ProductFormState> {
  const session = await requirePermission('inventory.edit')
  const canEditPrices = hasPermission(session.user.role, 'inventory.prices')
  const raw = {
    sku: ((formData.get('sku') as string) || '').trim(),
    name: formData.get('name') as string,
    categoryName: cleanProductCategoryName(formData.get('categoryName') as string | null),
    description: formData.get('description') as string || undefined,
    type: formData.get('type') as string,
    parentId: formData.get('parentId') as string || null,
    preferredSupplierId: formData.get('preferredSupplierId') as string || null,
    preferredSupplierLocked: formData.get('preferredSupplierLocked') === 'on',
    barcode: ((formData.get('barcode') as string) || '').trim() || null,
    mpn: ((formData.get('mpn') as string) || '').trim() || null,
    hsCode: formData.get('hsCode') as string || null,
    countryOfOrigin: formData.get('countryOfOrigin') as string || null,
    customsDescription: formData.get('customsDescription') as string || null,
    weight: formData.get('weight') as string || null,
    salesPriceBase: formData.get('salesPriceBase') as string || null,
    salePriceBase: formData.get('salePriceBase') as string || null,
    salesPriceTaxInclusive: formData.get('salesPriceTaxInclusive') === 'on',
    taxCategory: (formData.get('taxCategory') as string) || 'STANDARD',
    stockUnit: (formData.get('stockUnit') as string) || 'pcs',
    oversellAllowed: formData.get('oversellAllowed') === 'true',
    webshopPreorder: formData.has('webshopPreorder') ? formData.get('webshopPreorder') === 'true' : undefined,
    soldFree: formData.has('soldFree') ? formData.get('soldFree') === 'true' : undefined,
    imageUrl: formData.get('imageUrl') as string || null,
    widthCm: formData.get('widthCm') as string || null,
    heightCm: formData.get('heightCm') as string || null,
    depthCm: formData.get('depthCm') as string || null,
    active: formData.get('active') !== 'false',
    lifecycleStatus: (formData.get('lifecycleStatus') as string) || deriveLifecycleStatusFromLegacyActive(formData.get('active') !== 'false'),
    leadTimeDays: formData.get('leadTimeDays') as string || null,
  }

  const parsed = productSchema.safeParse(raw)
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors }
  }

  const data = parsed.data
  const giftCardAnswer = readGiftCardAnswer(formData.get('giftCard'))

  // Check SKU uniqueness
  const existing = await db.product.findUnique({ where: { sku: data.sku } })
  if (existing) {
    return { errors: { sku: ['SKU already exists'] } }
  }

  if (data.barcode) {
    const existingBarcode = await db.product.findFirst({ where: { barcode: data.barcode } })
    if (existingBarcode) {
      return { errors: { barcode: ['Barcode already exists'] } }
    }
  }

  const structureValidation = await validateProductStructureChange({
    type: data.type,
    parentId: data.parentId,
  })
  if (!structureValidation.ok) {
    return { errors: structureValidation.fieldErrors, message: structureValidation.message }
  }

  let created
  let shopQueuedOnCreate: string[] = []
  let leftUnmarked = false
  try {
    created = await db.$transaction(async (tx) => {
    // o3d-42hw: join the per-SKU write protocol. The uniqueness check above ran OUTSIDE any
    // transaction, so a WooCommerce import committing this SKU in between raised a P2002 on
    // Product.sku — safe today only because o3d-gtk keeps that transient, at the cost of a
    // wasted retry cycle, and the reason it cannot be classified permanent.
    await lockProductSkusForWrite(tx, [data.sku])

    // Re-checked under the lock: the check before the transaction is now only a fast path
    // for the common case, and cannot be the thing the create relies on.
    const raced = await tx.product.findUnique({ where: { sku: data.sku }, select: { id: true } })
    if (raced) throw new ProductSkuTakenError(data.sku)

    if (data.barcode) {
      await lockProductBarcodes(tx, [data.barcode])
      const twin = await findBarcodeTwin(tx, data.barcode, null)
      if (twin) throw new ProductBarcodeTwinError(data.barcode, twin)
    }

    const categoryId = await resolveProductCategoryIdByName(data.categoryName, { client: tx })
    // The category before the parent row, as in every writer of both.
    await lockTargetCategories(tx, [categoryId])
    const status = await lifecycleFieldsFor(tx, structureValidation.normalizedParentId, data.lifecycleStatus)
    const parentMark = await giftCardMarkForNewVariation(tx, structureValidation.normalizedParentId, canEditPrices)
    leftUnmarked = parentMark.unmarked
    const row = await tx.product.create({
      data: {
        sku: data.sku,
        name: data.name,
        categoryId,
        description: data.description || null,
        type: data.type,
        parentId: structureValidation.normalizedParentId,
        preferredSupplierId: data.preferredSupplierId || null,
        preferredSupplierLocked: data.preferredSupplierLocked,
        preferredSupplierUpdatedAt: data.preferredSupplierId ? new Date() : null,
        barcode: data.barcode || null,
        mpn: data.mpn || null,
        hsCode: data.hsCode || null,
        // o3d-vj5 (option a): store NULL for a blank origin — matching updateProduct — not a persisted
        // CN default. A stored default is indistinguishable from a declared origin and blocks a later
        // parent/WC correction (bhdm.7, superseding bhdm.5's create-time default). What is SENT is
        // unchanged: the WMS/customs push resolves the CN fallback at send time
        // (resolveMintsoftCountryOfManufacture), so only provenance is preserved. wms-connector-boundary-ok: o3d-vj5: prose reference to the connector-side resolver; no connector behaviour is taken here.
        countryOfOrigin: data.countryOfOrigin || null,
        countryOfOriginStandIn: data.countryOfOrigin ? false : null,
        customsDescription: data.customsDescription || null,
        weight: data.weight ? data.weight : null,
        // inventory.prices gates the price and tax-category fields: without it a new product starts unpriced.
        salesPriceBase: canEditPrices && data.salesPriceBase ? data.salesPriceBase : null,
        salePriceBase: canEditPrices && data.salePriceBase ? data.salePriceBase : null,
        salesPriceTaxInclusive: canEditPrices ? data.salesPriceTaxInclusive : false,
        taxCategory: canEditPrices ? data.taxCategory : 'STANDARD',
        soldFree: canEditPrices && data.soldFree === true,
        stockUnit: data.stockUnit,
        oversellAllowed: data.oversellAllowed,
        webshopPreorder: data.webshopPreorder === true,
        imageUrl: data.imageUrl || null,
        widthCm: data.widthCm || null,
        heightCm: data.heightCm || null,
        depthCm: data.depthCm || null,
        ...status,
        // Not answered stays "nobody said", so the shop's evidence can still mark it (a gift card parent's mark is still copied). Without the
        // permission nothing is set from the form.
        ...(canEditPrices && giftCardAnswer !== null ? { giftCard: giftCardAnswer } : parentMark.data),
        leadTimeDays: parseLeadTimeOverride(data.leadTimeDays),
      },
    })
    shopQueuedOnCreate = await queueShopStatusSync(tx, [row.id])
    return row
    }, PARENT_LOCK_TX)
  } catch (error) {
    // The lock turned a P2002 race into a clean, reportable outcome — surface it exactly as
    // the pre-transaction check does, so the form behaves identically either way.
    if (error instanceof ProductSkuTakenError) return { errors: { sku: ['SKU already exists'] } }
    if (error instanceof ProductBarcodeTwinError) return { errors: { barcode: [error.message] } }
    throw error
  }

  await logActivity({
    entityType: 'PRODUCT',
    entityId: null,
    action: 'created',
    tag: 'inventory',
    level: leftUnmarked ? 'WARNING' : 'INFO',
    description: `Created product ${data.sku} — ${data.name}` + (leftUnmarked ? `: ${UNMARKED_GIFT_CARD_VARIATION}` : ''),
    metadata: {
      sku: data.sku,
      name: data.name,
      type: data.type,
      mpn: data.mpn ?? null,
      categoryName: data.categoryName ?? null,
      preferredSupplierId: data.preferredSupplierId ?? null,
      preferredSupplierLocked: data.preferredSupplierLocked,
    },
  })

  try {
    await pushProductMetadata(created.id)
  } catch (syncError) {
    console.error(syncError)
  }
  try {
    await enqueueStockSync([created.id], 'IMS_CHANGE', {
      force: created.lifecycleStatus === 'ARCHIVED',
    })
  } catch (syncError) {
    console.error(syncError)
  }
  await kickShopStatusSync(shopQueuedOnCreate)
  if (hasPermission(session.user.role, 'sync') && await isAnyWmsConnectorEnabled()) {
    scheduleWmsProductSync(created.id)
  }

  revalidatePath('/inventory')
  redirect('/inventory')
}

export async function updateProduct(
  id: string,
  _prev: ProductFormState,
  formData: FormData
): Promise<ProductFormState> {
  const session = await requirePermission('inventory.edit')
  const canEditPrices = hasPermission(session.user.role, 'inventory.prices')
  const raw = {
    sku: ((formData.get('sku') as string) || '').trim(),
    name: formData.get('name') as string,
    categoryName: cleanProductCategoryName(formData.get('categoryName') as string | null),
    description: formData.get('description') as string || undefined,
    type: formData.get('type') as string,
    parentId: formData.get('parentId') as string || null,
    preferredSupplierId: formData.get('preferredSupplierId') as string || null,
    preferredSupplierLocked: formData.get('preferredSupplierLocked') === 'on',
    barcode: ((formData.get('barcode') as string) || '').trim() || null,
    mpn: ((formData.get('mpn') as string) || '').trim() || null,
    hsCode: formData.get('hsCode') as string || null,
    countryOfOrigin: formData.get('countryOfOrigin') as string || null,
    customsDescription: formData.get('customsDescription') as string || null,
    weight: formData.get('weight') as string || null,
    salesPriceBase: formData.get('salesPriceBase') as string || null,
    salePriceBase: formData.get('salePriceBase') as string || null,
    salesPriceTaxInclusive: formData.get('salesPriceTaxInclusive') === 'on',
    taxCategory: (formData.get('taxCategory') as string) || 'STANDARD',
    stockUnit: (formData.get('stockUnit') as string) || 'pcs',
    oversellAllowed: formData.get('oversellAllowed') === 'true',
    webshopPreorder: formData.has('webshopPreorder') ? formData.get('webshopPreorder') === 'true' : undefined,
    soldFree: formData.has('soldFree') ? formData.get('soldFree') === 'true' : undefined,
    imageUrl: formData.get('imageUrl') as string || null,
    widthCm: formData.get('widthCm') as string || null,
    heightCm: formData.get('heightCm') as string || null,
    depthCm: formData.get('depthCm') as string || null,
    active: formData.get('active') !== 'false',
    lifecycleStatus: (formData.get('lifecycleStatus') as string) || deriveLifecycleStatusFromLegacyActive(formData.get('active') !== 'false'),
    leadTimeDays: formData.get('leadTimeDays') as string || null,
  }

  const parsed = productSchema.safeParse(raw)
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors }
  }

  const data = parsed.data
  // The gift card answer is written only when it was changed on the form, so saving something else never undoes a mark set meanwhile, and only
  // as Yes or No: a call without the field, or with Not answered, leaves the stored value. Gated like the tax category.
  const giftCardAnswer = readGiftCardAnswer(formData.get('giftCard'))
  const giftCardChanged = canEditPrices && formData.get('giftCardTouched') === 'true' && giftCardAnswer !== null

  // Check SKU uniqueness (exclude self)
  const existing = await db.product.findFirst({ where: { sku: data.sku, NOT: { id } } })
  if (existing) {
    return { errors: { sku: ['SKU already in use by another product'] } }
  }

  if (data.barcode) {
    const existingBarcode = await db.product.findFirst({ where: { barcode: data.barcode, NOT: { id } } })
    if (existingBarcode) {
      return { errors: { barcode: ['Barcode already in use by another product'] } }
    }
  }

  const structureValidation = await validateProductStructureChange({
    productId: id,
    type: data.type,
    parentId: data.parentId,
    allowStockTrackingChange: true,
  })
  if (!structureValidation.ok) {
    return { errors: structureValidation.fieldErrors, message: structureValidation.message }
  }

  // bhdm.7: if the persisted origin is a nonblank value that is not a valid country (a legacy bad row), a blank
  // submission must NOT clear it — that would erase the evidence and let the WMS declare CN with the
  // INVALID_COUNTRY_OF_ORIGIN discrepancy resolved, without anyone choosing a real country. Require a valid
  // replacement. (A valid current origin, or a blank current origin, may still be cleared as before.)
  const current = await db.product.findUnique({ where: { id }, select: { countryOfOrigin: true } })
  if (blocksClearingInvalidOrigin(current?.countryOfOrigin, data.countryOfOrigin)) {
    return {
      errors: { countryOfOrigin: ['This product has an invalid stored country of origin — select a valid country to save.'] },
      message: 'Select a valid country of origin',
    }
  }

  // A blocker that arrives after the first check is shown at the Type field for a stock tracking change.
  const RefusalError = structureValidation.stockTrackingChange ? StockTrackingChangeRefusedError : ProductStructureChangedError

  let updatedCategoryChange
  let shopQueued: string[] = []
  try {
    updatedCategoryChange = await db.$transaction(async (tx) => {
    // THE GRAPH LOCK FIRST, before the per-SKU locks and before anything is read or written. This edit
    // can change the product's type (KIT -> BOM, SIMPLE -> BOM, BOM -> SIMPLE ...), which makes a Bom
    // active or retires it and so adds or removes edges that planning walks, and the cycle check inside
    // `reconcileBomRecipeForProductType` is only authoritative if no other graph writer can commit
    // between that check and this commit. Same lock, same order (graph, then per-SKU) as
    // `saveProductComponents`, the CSV passes and the manufacturing actions, which is what keeps the two
    // lock families deadlock-free. Held for this one transaction.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`
    // o3d-42hw. BOTH skus: a rename frees the old one and claims the new one, so a writer
    // racing on either must serialize with this.
    //
    // The catch is that WHICH locks to take depends on the current sku, and reading it is
    // itself unprotected — a concurrent rename between that read and the acquisition leaves
    // us holding the lock for a sku this product no longer has. Acquiring in ascending id
    // order is what keeps the multi-lock case deadlock-free, so the read cannot simply move
    // after the first acquisition. Instead the choice is VERIFIED once the locks are held:
    // if the sku moved, the lock set is wrong and this attempt is abandoned rather than
    // proceeding on a guess.
    const skuBefore = await tx.product.findUnique({ where: { id }, select: { sku: true } })
    await lockProductSkusForWrite(tx, [data.sku, ...(skuBefore?.sku ? [skuBefore.sku] : [])])

    const skuUnderLock = await tx.product.findUnique({ where: { id }, select: { sku: true } })
    if ((skuUnderLock?.sku ?? null) !== (skuBefore?.sku ?? null)) {
      throw new ProductStructureChangedError('Another writer renamed this product while it was being saved.')
    }

    // Re-checked under the lock. The pre-transaction check is a fast path for the common
    // case; on its own it let a concurrent create take this SKU in between.
    const skuTaken = await tx.product.findFirst({
      where: { sku: data.sku, NOT: { id } },
      select: { id: true },
    })
    if (skuTaken) throw new ProductSkuTakenError(data.sku)

    // Before any row is written. Only a CHANGED barcode is judged: a product that already shares one with its other spelling
    // stays editable.
    if (data.barcode) {
      await lockProductBarcodes(tx, [data.barcode])
      const stored = await tx.product.findUnique({ where: { id }, select: { barcode: true } })
      const twin = stored?.barcode === data.barcode ? null : await findBarcodeTwin(tx, data.barcode, id)
      if (twin) throw new ProductBarcodeTwinError(data.barcode, twin)
    }

    // Re-validated under the lock, against `tx`. This is the worse half of the defect: the
    // validation ran before the transaction and `type` / `parentId` were then written
    // UNCONDITIONALLY, so a WooCommerce import committing in between was overwritten with
    // structure decided against a state that no longer existed.
    const revalidated = await validateProductStructureChange({
      productId: id,
      type: data.type,
      parentId: data.parentId,
      client: tx,
      allowStockTrackingChange: true,
    })
    if (!revalidated.ok) throw new RefusalError(revalidated.message ?? 'Product structure changed')

    const previous = await tx.product.findUnique({
      where: { id },
      select: {
        category: { select: { name: true } },
        preferredSupplierId: true,
      },
    })
    const previousCategoryName = previous?.category?.name ?? null
    const categoryId = await resolveProductCategoryIdByName(data.categoryName, { client: tx })

    // o3d-4kfh r5 (Codex finding 1): GUARD EVERY KIT-NESS CHANGE, AND DO IT BEFORE THE TYPE MOVES.
    //
    // r4 guarded only `clearComponents` — true solely when a component-bearing type becomes a
    // non-component one — and it ran AFTER `tx.product.update` had already written the new type.
    // KIT <-> BOM satisfies neither: both bear components, so `clearComponents` is false and no
    // check ran at all. Flipping a NESTED inner KIT to BOM turns recursively-expanded components
    // into a fulfilment leaf, instantly reinterpreting every existing allocation and PICKING
    // shipment for every KIT above it against a different graph — and `validateProductStructureChange`
    // cannot see it, because it counts open sales order lines on THIS product and a nested inner kit
    // has none. Running after the write also meant the invalid state had already been committed to
    // before any later transition could refuse it.
    //
    // KIT -> KIT (a rename, a price change) is NOT a KIT-ness change and must not be guarded, or
    // every ordinary edit to a kit would be refused while any order is in flight.
    const kitnessMutation = {
      kind: 'kitness' as const,
      currentType: revalidated.current?.type ?? data.type,
      nextType: data.type,
    }
    if (componentGraphMutationAffectsFulfillment(kitnessMutation)) {
      // Best-effort and NOT atomic — this path holds the component-graph and per-SKU locks, but the
      // allocation/commitment writers take neither. See the guard
      // module docstring: `validateCommittedShipmentCoverage` at every shipment transition including
      // dispatch is the atomic backstop, and the CAS is filed as o3d-57b0.
      const blockers = await findComponentGraphEditBlockers(tx, id, kitnessMutation)
      if (blockers.length > 0) {
        throw new ComponentGraphInFlightSalesError(describeComponentGraphEditBlockers(blockers))
      }
    }

    // Lock order: the target category first (primary-category-link), then the parent product and this one (status-inheritance).
    await lockTargetCategories(tx, [categoryId])
    // The parent row first, then this one (lib/products/status-inheritance.ts).
    const status = await lifecycleFieldsFor(tx, revalidated.normalizedParentId, data.lifecycleStatus)
    await lockProductStatus(tx, id)
    const statusBefore = await tx.product.findUniqueOrThrow({ where: { id }, select: { lifecycleStatus: true, ownLifecycleStatus: true } })
    const primaryBefore = await readPrimaryCategories(tx, [id], [categoryId])
    if (categoryId === null && primaryBefore[0]?.from && primaryBefore[0].others > 0) throw new CategoryStillLinkedError(`${STILL_IN_OTHER_CATEGORIES}.`)

    await tx.product.update({
      where: { id },
      data: {
        sku: data.sku,
        name: data.name,
        categoryId,
        description: data.description || null,
        type: data.type,
        parentId: revalidated.normalizedParentId,
        preferredSupplierId: data.preferredSupplierId || null,
        preferredSupplierLocked: data.preferredSupplierLocked,
        preferredSupplierUpdatedAt:
          data.preferredSupplierId !== (previous?.preferredSupplierId ?? null)
            ? new Date()
            : undefined,
        barcode: data.barcode || null,
        mpn: data.mpn || null,
        hsCode: data.hsCode || null,
        // Do NOT default origin on update: a deliberate clear must not silently overwrite a
        // real country with CN (customs misdeclaration). New products default at create; the
        // WMS product push still declares CN for any null origin, so customs stays covered (bhdm.5).
        countryOfOrigin: data.countryOfOrigin || null,
        customsDescription: data.customsDescription || null,
        weight: data.weight ? data.weight : null,
        // inventory.prices gates the price and tax-category fields: without it the stored values are left
        // untouched whatever the form submitted.
        ...(canEditPrices ? {
          salesPriceBase: data.salesPriceBase ? data.salesPriceBase : null,
          salePriceBase: data.salePriceBase ? data.salePriceBase : null,
          salesPriceTaxInclusive: data.salesPriceTaxInclusive,
          ...(data.soldFree === undefined ? {} : { soldFree: data.soldFree }),
          taxCategory: data.taxCategory,
        } : {}),
        stockUnit: data.stockUnit,
        oversellAllowed: data.oversellAllowed,
        ...(data.webshopPreorder === undefined ? {} : { webshopPreorder: data.webshopPreorder }),
        imageUrl: data.imageUrl || null,
        widthCm: data.widthCm || null,
        heightCm: data.heightCm || null,
        depthCm: data.depthCm || null,
        ...status,
        ...(giftCardChanged ? { giftCard: giftCardAnswer } : {}),
        // Only touch the manual lead-time override when the form actually submitted the
        // field (blank → clear → null). A caller that omits it leaves the override as-is.
        ...(formData.has('leadTimeDays') ? { leadTimeDays: parseLeadTimeOverride(data.leadTimeDays) } : {}),
        ...(revalidated.clearExternalMapping ? { externalProductId: null } : {}),
      },
    })
    await movePrimaryCategories(tx, primaryBefore)

    // The answer applies to the variations too: each keeps its own copy.
    if (giftCardChanged) await tx.product.updateMany({ where: { parentId: id }, data: { giftCard: giftCardAnswer } })

    const followed = statusBefore.lifecycleStatus === status.lifecycleStatus ? [] : await rederiveChildren(tx, id)
    if (statusBefore.lifecycleStatus !== status.lifecycleStatus || ownStatusOf(statusBefore) !== status.ownLifecycleStatus) {
      shopQueued = await queueShopStatusSync(tx, [id])
      await queueWmsDiscontinueSync(tx, [id], { warehouse: hasPermission(session.user.role, 'sync') })
    }

    if (revalidated.clearComponents) {
      // Converting a component-bearing type to a non-component one deletes its components. When
      // that loses KIT-ness the `kitnessMutation` guard above already refused, BEFORE the type was
      // written; BOM -> SIMPLE reaches here unguarded on purpose, because fulfilment never expanded
      // that BOM's components and deleting them changes no sales line's requirements.
      await tx.productComponent.deleteMany({ where: { productId: id } })
    }

    // o3d-4kfh r6 (Codex finding 1): bump the fulfilment graph version for this product and every
    // KIT above it, in the SAME transaction as the type write. The guard above is best-effort and
    // can see an empty blocker set while a concurrent allocation is still open against the OLD
    // recipe; that allocation stamped the old version, so commitment and dispatch refuse it. A
    // no-op for a mutation that cannot change any sales line's requirements (BOM <-> SIMPLE).
    await bumpFulfillmentGraphVersions(tx, id, kitnessMutation)

    // o3d-zjsb5.9 round 2, finding 1b: the clearComponents delete left `BomItem` BEHIND. Placed
    // AFTER the fulfilment-graph bump deliberately: that bump must stay adjacent to the write it
    // describes (tests/products/component-graph-edit-guard.test.ts asserts the proximity), and the
    // manufacturing mirror is separate bookkeeping that depends on neither. Reconciling on the
    // type the transaction just wrote covers all four directions, which `clearComponents` alone
    // cannot: it is FALSE for KIT -> BOM, where the components are kept and the product now needs a
    // claimed Bom or planning has no recipe for it at all.
    //
    // LOCKING: this transaction took the component-graph lock before anything else (top of the
    // transaction), so the cycle check inside the reconcile runs on a graph no other writer can change
    // until this commit. The claim is additionally a compare-and-set.
    const bomReconcile = await reconcileBomRecipeForProductType(tx, {
      productId: id,
      sku: data.sku,
      type: data.type,
      productName: data.name,
    })
    // THROWN for the same reason as in `saveProductComponents`: the type write and the component
    // delete above are already in this transaction, so a return would commit them while refusing
    // the recipe half.
    // EXHAUSTIVE (round 8): listing the kinds meant round 8's new `active-duplicates` would have
    // fallen straight through and committed. `synced`/`retired` are the only non-refusals.
    if (bomReconcile.kind !== 'synced' && bomReconcile.kind !== 'retired') {
      throw new BomRecipeRefusedError(describeBomRecipeRefusal(bomReconcile))
    }


    return {
      from: previousCategoryName,
      to: data.categoryName ?? null,
      previousType: revalidated.current && revalidated.current.type !== data.type ? revalidated.current.type : null,
      followed,
      status,
      statusBefore,
      parentId: revalidated.normalizedParentId,
    }
    }, PARENT_LOCK_TX)
  } catch (error) {
    // Reported the same way the pre-transaction checks report, so the form behaves
    // identically whether the conflict is caught before the lock or under it.
    if (error instanceof ProductSkuTakenError) {
      return { errors: { sku: ['SKU already in use by another product'] } }
    }
    if (error instanceof ProductBarcodeTwinError) return { errors: { barcode: [error.message] } }
    if (error instanceof StockTrackingChangeRefusedError) {
      return { errors: { type: [error.message] }, message: error.message }
    }
    // Before the ProductStructureChangedError branch: this is not a stale-read conflict and
    // reloading will not help, so it must not be told to reload.
    if (error instanceof ComponentGraphInFlightSalesError) {
      return { message: error.message }
    }
    // Same placement argument as the branch above: a refused BOM recipe is not a stale read, so
    // "reload and try again" would send the operator round a loop that cannot succeed — except for
    // the contended-claim case, whose own message says to reload because there reloading DOES help.
    if (error instanceof BomRecipeRefusedError) {
      return { message: error.message }
    }
    if (error instanceof CategoryDeletedError) return { errors: { categoryName: [error.message] } }
    if (error instanceof CategoryStillLinkedError) return { errors: { categoryName: [error.message] } }
    if (error instanceof ProductStructureChangedError) {
      return { message: `${error.message} Reload the product and try again.` }
    }
    throw error
  }

  const { previousType, followed, status, statusBefore, parentId: savedParentId, ...categoryNameChange } = updatedCategoryChange
  await logActivity({
    entityType: 'PRODUCT',
    entityId: id,
    action: 'updated',
    tag: 'inventory',
    level: 'INFO',
    description: `Updated product ${data.sku} — ${data.name}`
      + (previousType ? ` (type changed from ${PRODUCT_TYPE_NAMES[previousType]} to ${PRODUCT_TYPE_NAMES[data.type]})` : '')
      + (giftCardChanged ? (giftCardAnswer ? ' (marked as a gift card)' : ' (marked as not a gift card)') : ''),
    metadata: {
      sku: data.sku,
      name: data.name,
      type: data.type,
      ...(previousType ? { previousType } : {}),
      mpn: data.mpn ?? null,
      categoryName: data.categoryName ?? null,
      categoryNameChange,
      preferredSupplierId: data.preferredSupplierId ?? null,
      preferredSupplierLocked: data.preferredSupplierLocked,
      ...(giftCardChanged ? { giftCard: giftCardAnswer } : {}),
    },
  })

  if (savedParentId && ownStatusOf(statusBefore) !== status.ownLifecycleStatus) {
    await logActivity({
      entityType: 'PRODUCT',
      entityId: id,
      action: 'variation_own_status_changed',
      tag: 'inventory',
      level: 'INFO',
      description: `Set the own status of variation ${data.sku} to ${status.ownLifecycleStatus}`
        + (status.lifecycleStatus === status.ownLifecycleStatus ? '' : ` (shown as ${status.lifecycleStatus} because of the parent)`),
      metadata: { sku: data.sku, from: ownStatusOf(statusBefore), to: status.ownLifecycleStatus, shown: status.lifecycleStatus },
    })
  }
  await runStatusChangeSideEffects(followed, { warehouse: hasPermission(session.user.role, 'sync') })
  await kickShopStatusSync(shopQueued)

  try {
    const pushed = await pushProductMetadata(id)
    // A failed push is recorded and retried by the reconcile cron (o3d-hqvrp.106); say so in the log rather than dropping the answer.
    if (!pushed.success && !pushed.skipped && !pushed.shadowed) console.error(`[product-update] WooCommerce push failed for ${id}: ${pushed.error ?? 'unknown error'} (recorded for retry)`)
  } catch (syncError) {
    console.error(syncError)
  }
  try {
    await enqueueStockSync([id], 'IMS_CHANGE', {
      force: status.lifecycleStatus === 'ARCHIVED' || statusBefore.lifecycleStatus === 'ARCHIVED',
    })
  } catch (syncError) {
    console.error(syncError)
  }
  if (hasPermission(session.user.role, 'sync') && await isAnyWmsConnectorEnabled()) {
    scheduleWmsProductSync(id)
  }
  // If the classification-relevant fields changed, drop the stale HS-code proposal so the
  // sweep re-classifies (6igm.5/.7). Best-effort — never block the product save.
  try {
    await invalidateStaleHsProposal(id)
  } catch (hsError) {
    console.error(hsError)
  }

  revalidatePath('/inventory')
  revalidatePath(`/inventory/${id}`)
  redirect(`/inventory/${id}`)
}

// ---------------------------------------------------------------------------
// Suppliers for a product (with live FX conversion to GBP)
// ---------------------------------------------------------------------------

export type ProductSupplierRow = {
  supplierId: string
  supplierName: string
  supplierSku: string | null
  /** In supplier currency, formatted. null = withheld: the caller lacks inventory.prices (supplier purchase prices are cost figures). */
  lastUnitCost: string | null
  currency: string
  currencySymbol: string
  baseEquivalent: string | null  // null = no FX rate stored
  fxRate: string | null         // 1 GBP = fxRate currency units
  fxFetchedAt: Date | null
  updatedAt: Date
}

export async function getProductSuppliers(productId: string): Promise<ProductSupplierRow[]> {
  const session = await requireInternalUser()
  // Supplier purchase prices (and their base-currency equivalents) are cost figures: Warehouse and Read-only still see WHICH suppliers
  // carry the product and their SKUs, but the price, FX rate and base equivalent are withheld here, before any FX lookup runs.
  if (!hasPermission(session.user.role, 'inventory.prices')) {
    const plain = await db.supplierProduct.findMany({
      where: { productId },
      select: { supplierId: true, supplierSku: true, currency: true, updatedAt: true, supplier: { select: { name: true } } },
      orderBy: { updatedAt: 'desc' },
    })
    return plain.map((r) => ({
      supplierId: r.supplierId,
      supplierName: r.supplier.name,
      supplierSku: r.supplierSku,
      lastUnitCost: null,
      currency: r.currency,
      currencySymbol: r.currency,
      baseEquivalent: null,
      fxRate: null,
      fxFetchedAt: null,
      updatedAt: r.updatedAt,
    }))
  }
  const rows = await db.supplierProduct.findMany({
    where: { productId },
    include: {
      supplier: { select: { id: true, name: true } },
    },
    orderBy: { updatedAt: 'desc' },
  })

  if (rows.length === 0) return []

  // Collect unique non-base currencies and look up the latest FX rate + symbol for each. The rate is the one central
  // lookup (as of now): a currency with no usable rate (none, zero, an ambiguous tie) shows no base equivalent.
  const baseCurrency = await getBaseCurrencyCode()
  const currencies = [...new Set(rows.map((r) => r.currency).filter((c) => c !== baseCurrency))]

  const symbolMap = new Map<string, string>([[baseCurrency, getFallbackCurrencyMeta(baseCurrency).symbol]])
  const currencyRows = await db.currency.findMany({
    where: { code: { in: [...currencies, baseCurrency] } },
    select: { code: true, symbol: true },
  })
  for (const cr of currencyRows) symbolMap.set(cr.code, cr.symbol)

  const fxMap = new Map<string, { rate: number; fetchedAt: Date }>()
  const outcomes = await resolveFxRatesToBase(db, { currencies, asOf: new Date(), baseCurrency })
  for (const [code, outcome] of outcomes) {
    if (outcome.ok) fxMap.set(code, { rate: outcome.rate.toNumber(), fetchedAt: outcome.fetchedAt })
  }

  return rows.map((r) => {
    const cost = Number(r.lastUnitCost)

    let baseEquivalent: string | null = null
    let fxRate: string | null = null
    let fxFetchedAt: Date | null = null

    if (r.currency === baseCurrency) {
      baseEquivalent = cost.toFixed(2)
      fxRate = '1'
    } else {
      const fx = fxMap.get(r.currency)
      if (fx) {
        baseEquivalent = (cost / fx.rate).toFixed(2)
        fxRate = fx.rate.toFixed(4)
        fxFetchedAt = fx.fetchedAt
      }
    }

    return {
      supplierId: r.supplierId,
      supplierName: r.supplier.name,
      supplierSku: r.supplierSku,
      lastUnitCost: cost.toFixed(2),
      currency: r.currency,
      currencySymbol: symbolMap.get(r.currency) ?? r.currency,
      baseEquivalent,
      fxRate,
      fxFetchedAt,
      updatedAt: r.updatedAt,
    }
  })
}

// ---------------------------------------------------------------------------
// Kit/BOM COGS helper — unit cost of one assembled kit/BOM based on components
// ---------------------------------------------------------------------------

async function computeKitUnitCostBase(productId: string): Promise<number> {
  const components = await db.productComponent.findMany({
    where: { productId },
    select: {
      qty: true,
      component: {
        select: {
          costLayers: {
            where: { remainingQty: { gt: 0 } },
            select: { remainingQty: true, unitCostBase: true },
          },
        },
      },
    },
  })

  let total = 0
  for (const comp of components) {
    const layers = comp.component.costLayers
    const totalRemaining = layers.reduce((s, l) => s + Number(l.remainingQty), 0)
    const avgCost = totalRemaining > 0
      ? layers.reduce((s, l) => s + Number(l.remainingQty) * Number(l.unitCostBase), 0) / totalRemaining
      : 0
    total += Number(comp.qty) * avgCost
  }
  return total
}

// ---------------------------------------------------------------------------
// Product Components (for KIT and BOM products)
// ---------------------------------------------------------------------------

export type ProductComponentRow = {
  id: string
  componentId: string
  componentSku: string
  componentName: string
  qty: string
  sortOrder: number
}

export type ProductComponentDuplicateMatch = {
  productId: string
  sku: string
  name: string
  type: 'KIT' | 'BOM'
  parentSku: string | null
}

type ProductComponentInput = {
  componentId: string
  qty: string | number
}

function normalizeProductComponentList(components: ProductComponentInput[]): Array<{ componentId: string; qty: string }> {
  const totals = new Map<string, Prisma.Decimal>()

  for (const component of components) {
    const componentId = component.componentId.trim()
    if (!componentId) continue

    let qty: Prisma.Decimal
    try {
      qty = new Prisma.Decimal(component.qty)
    } catch {
      continue
    }

    if (qty.lte(0)) continue
    const existing = totals.get(componentId)
    totals.set(componentId, existing ? existing.plus(qty) : qty)
  }

  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([componentId, qty]) => ({
      componentId,
      qty: qty.toString(),
    }))
}

function buildProductComponentSignature(components: Array<{ componentId: string; qty: string }>): string {
  return components.map((component) => `${component.componentId}:${component.qty}`).join('|')
}

async function findMatchingProductComponentConfigurations(
  productId: string,
  components: ProductComponentInput[],
): Promise<ProductComponentDuplicateMatch[]> {
  const normalized = normalizeProductComponentList(components)
  if (normalized.length === 0) return []

  const targetSignature = buildProductComponentSignature(normalized)

  const candidates = await db.product.findMany({
    where: {
      id: { not: productId },
      type: { in: ['KIT', 'BOM'] },
      productComponents: { some: {} },
    },
    select: {
      id: true,
      sku: true,
      name: true,
      type: true,
      parent: { select: { sku: true } },
      productComponents: {
        select: { componentId: true, qty: true },
      },
    },
    orderBy: { sku: 'asc' },
  })

  return candidates
    .filter((candidate) => {
      const candidateSignature = buildProductComponentSignature(
        normalizeProductComponentList(candidate.productComponents.map((component) => ({
          componentId: component.componentId,
          qty: component.qty.toString(),
        }))),
      )
      return candidateSignature === targetSignature
    })
    .map((candidate) => ({
      productId: candidate.id,
      sku: candidate.sku,
      name: candidate.name,
      type: candidate.type as 'KIT' | 'BOM',
      parentSku: candidate.parent?.sku ?? null,
    }))
}

export async function getProductComponents(productId: string): Promise<ProductComponentRow[]> {
  await requireInternalUser()
  const rows = await db.productComponent.findMany({
    where: { productId },
    include: { component: { select: { id: true, sku: true, name: true } } },
    orderBy: { sortOrder: 'asc' },
  })
  return rows.map((r) => ({
    id: r.id,
    componentId: r.componentId,
    componentSku: r.component.sku,
    componentName: r.component.name,
    qty: r.qty.toString(),
    sortOrder: r.sortOrder,
  }))
}

export async function checkProductComponentDuplicates(
  productId: string,
  components: ProductComponentInput[],
): Promise<{ matches: ProductComponentDuplicateMatch[] }> {
  await requirePermission('inventory.edit')
  return {
    matches: await findMatchingProductComponentConfigurations(productId, components),
  }
}

export async function saveProductComponents(
  productId: string,
  components: { componentId: string; qty: string }[]
): Promise<{ success: boolean; error?: string; warnings?: ProductComponentDuplicateMatch[]; inProgressProductionOrders?: { id: string; reference: string }[] }> {
  try {
    await requirePermission('inventory.edit')

    // Preflight only — the authoritative check runs under the graph lock below. Kept so the
    // common rejection still returns a clean message without opening a transaction.
    const preflight = await detectComponentCycle(productId, components.map((c) => c.componentId))
    if (preflight.kind === 'self') {
      return { success: false, error: 'A product cannot be a component of itself' }
    }
    if (preflight.kind === 'cycle') {
      return { success: false, error: 'Circular reference detected — a component eventually references this product' }
    }

    const _p = await db.product.findUnique({ where: { id: productId }, select: { sku: true } })
    const _sku = _p?.sku ?? productId

    // audit-H6: in-progress production orders for this product froze their
    // component requirements at start, so this edit will NOT change what they
    // consume or release — but the operator should know the edit won't apply to
    // them. Surface them so the UI can warn.
    const inProgressProductionOrders = await db.productionOrder.findMany({
      where: { outputProductId: productId, status: 'IN_PROGRESS' },
      select: { id: true, reference: true },
    })

    // o3d-t0zq. Two defects here, both closed by the same transaction.
    //
    // ATOMICITY: the delete and the create were separate top-level statements, so a reader
    // landing between them saw a KIT with NO components — and a failure between them left it
    // that way permanently.
    //
    // SERIALIZATION: the cycle check above ran outside any transaction or lock, so two
    // concurrent saves could each validate and then both commit a cycle. The graph lock makes
    // check-and-write atomic with respect to the graph being checked; see its docstring for
    // why a per-product lock cannot do this.
    // Set inside the transaction when the save changes what WooCommerce may sell: a KIT's quantity is computed from its recipe.
    let kitRecipeChanged = false
    const conflict = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`

      // BOTH families, graph first — the same order the CSV component pass uses, which is what
      // keeps them deadlock-free. The graph lock alone is not enough: it serializes this
      // against other COMPONENT writers, but the editor and the CSV conversion paths take only
      // the PER-SKU lock, so they never contend with it. Without this, an editor could commit
      // type=SIMPLE and delete the components between the type read below and the create,
      // leaving a SIMPLE product with components (Codex review).
      await lockProductSkusForWrite(tx, [_sku])

      // Re-checked under the lock, against tx — the preflight above read a graph another
      // writer may since have changed.
      const cycle = await detectComponentCycle(productId, components.map((c) => c.componentId), tx)
      if (cycle.kind === 'self') return 'self' as const
      if (cycle.kind === 'cycle') return 'cycle' as const

      // This never checked the product's own type at all, so it would happily write components
      // onto a SIMPLE product — the state o3d-w998 stops the CSV import creating.
      const current = await tx.product.findUnique({ where: { id: productId }, select: { sku: true, type: true } })
      if (!current) return 'missing' as const
      // The lock set was chosen from `_sku`, read before this transaction. If the product has
      // been renamed since, the lock is held for a sku it no longer has — locked, but against
      // the wrong thing.
      if (current.sku !== _sku) return 'moved' as const
      if (current.type !== 'KIT' && current.type !== 'BOM') return 'not-component-bearing' as const

      // o3d-hqvrp.105: a KIT may not take a variable parent, and may not be made only of non-inventory
      // items (see kit-component-policy). Checked under the graph lock, before any write.
      if (current.type === 'KIT' && components.length > 0) {
        const componentTypes = await tx.product.findMany({
          where: { id: { in: components.map((c) => c.componentId) } },
          select: { sku: true, type: true },
        })
        const refusal = findKitComponentRefusal(componentTypes)
        if (refusal) return { kind: 'component-refused' as const, message: refusal }
      }

      // o3d-4kfh r5: REFUSE EARLY WHILE SALES WORK IS IN FLIGHT AGAINST THIS GRAPH.
      //
      // Every fulfilment consumer expands the CURRENT component graph, so re-composing a KIT that
      // an order has already allocated or picked retroactively changes what that order requires —
      // and no FLAT check can see it: the committed-coverage backstop compares per
      // (line, warehouse, product), the dispatch cap only rejects leaves that EXCEED demand, and
      // whole-kit coverage credits the half-kit that ships.
      //
      // BEST-EFFORT, NOT ATOMIC (r5 Codex finding 2). This transaction holds the component-graph
      // advisory lock, but `allocateSalesOrder`, `confirmSalesOrderShipments` and PENDING -> PICKING
      // take no such lock, so under MVCC an allocation can be committing against the OLD graph in
      // parallel with this check and this edit. The atomic guarantee is
      // `validateCommittedShipmentCoverage`, which runs under the sales order's row lock at every
      // shipment transition including dispatch. A graph-version CAS is filed as o3d-57b0.
      //
      // `kind: 'components'` — this path never changes the type, so on a BOM it is a no-op by
      // construction: fulfilment never reads a BOM's component list (r5 Codex finding 6), and a
      // manufacturing recipe edit must not be refused for a sales reason.
      const componentMutation = { kind: 'components' as const, currentType: current.type }
      const blockers = await findComponentGraphEditBlockers(tx, productId, componentMutation)
      if (blockers.length > 0) return { kind: 'in-flight-sales' as const, blockers }

      // A BOM sells from its own stock rows, so only a KIT is compared (as a set: the order of the lines sells nothing).
      if (current.type === 'KIT') {
        const stored = await tx.productComponent.findMany({ where: { productId }, select: { componentId: true, qty: true } })
        const recipeKey = (lines: Array<{ componentId: string; qty: DecimalInput }>) =>
          lines.map((line) => `${line.componentId}=${toDecimal(line.qty).toString()}`).sort().join('|')
        kitRecipeChanged = recipeKey(stored) !== recipeKey(components)
      }

      await tx.productComponent.deleteMany({ where: { productId } })
      if (components.length > 0) {
        await tx.productComponent.createMany({
          data: components.map((c, i) => ({
            productId,
            componentId: c.componentId,
            qty: c.qty,
            sortOrder: i,
          })),
        })
      }
      // o3d-4kfh r6: the CAS half — see the kitness path in updateProduct. A no-op on a BOM, whose
      // component list no sales line expands.
      await bumpFulfillmentGraphVersions(tx, productId, componentMutation)

      // o3d-zjsb5.9 round 2, finding 1: THIS EDITOR IS THE PATH PEOPLE ACTUALLY USE, and it wrote
      // only ONE of the two representations. The CSV component pass syncs both; this did not. So an
      // imported BOM edited here left production consuming the new list (ProductComponent) while
      // planning kept the old one (BomItem) — and the consistency check this branch adds would have
      // spent its life reporting a defect the product created daily, which is worse than not having
      // it.
      //
      // Same mechanism, same transaction, same `COMPONENT_GRAPH_WRITE_LOCK_KEY` held above, same
      // source list that ProductComponent was just written from. BOM only: a KIT is consumed at
      // sale and has no production order, so a Bom for one would be a recipe with no reader.
      if (current.type === 'BOM') {
        const bomOutcome = await syncBomRecipeFromProductComponents(tx, {
          productId,
          sku: current.sku,
          components: components.map((component) => ({
            componentProductId: component.componentId,
            qty: Number(component.qty),
          })),
        })
        // THROWN, not returned. Every other refusal in this transaction happens BEFORE any write,
        // so returning it commits an empty transaction and is fine. This one happens AFTER the
        // `ProductComponent` write above, and a callback that RETURNS commits — so returning would
        // land one representation of a recipe the other rejected, which is the exact split this
        // change exists to prevent. The throw is caught below and reported as an ordinary refusal.
        if (bomOutcome.kind !== 'written') {
          throw new BomRecipeRefusedError(describeBomRecipeRefusal(bomOutcome))
        }
      }
      return null
    })
    if (conflict === 'self') return { success: false, error: 'A product cannot be a component of itself' }
    if (conflict === 'cycle') {
      return { success: false, error: 'Circular reference detected — a component eventually references this product' }
    }
    if (conflict === 'missing') return { success: false, error: 'Product not found' }
    if (conflict === 'moved') {
      return { success: false, error: 'This product was renamed while saving — reload and try again' }
    }
    if (conflict === 'not-component-bearing') {
      return { success: false, error: 'This product is no longer a kit or BOM, so it cannot have components' }
    }
    if (conflict && typeof conflict === 'object' && conflict.kind === 'component-refused') {
      return { success: false, error: conflict.message }
    }
    if (conflict && typeof conflict === 'object' && conflict.kind === 'in-flight-sales') {
      return { success: false, error: describeComponentGraphEditBlockers(conflict.blockers) }
    }

    // First after the commit, so a failed lookup or log entry below cannot leave the store on the old quantity.
    // The kits that contain this one are added by the queue itself. A failure here must not report the committed save as failed.
    if (kitRecipeChanged) {
      try {
        await enqueueStockSync([productId], 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }

    const warnings = await findMatchingProductComponentConfigurations(productId, components)
    await logActivity({
      entityType: 'PRODUCT',
      entityId: productId,
      action: 'updated',
      tag: 'manufacturing',
      level: inProgressProductionOrders.length > 0 ? 'WARNING' : 'INFO',
      description: inProgressProductionOrders.length > 0
        ? `Updated BOM/kit components for SKU ${_sku} while ${inProgressProductionOrders.length} production order(s) are in progress (${inProgressProductionOrders.map((o) => o.reference).join(', ')}); those orders keep their frozen component snapshot and are unaffected.`
        : `Updated BOM/kit components for SKU ${_sku}`,
      metadata: { componentCount: components.length, duplicateComponentMatches: warnings.length, inProgressProductionOrders },
    })

    revalidatePath(`/inventory/${productId}`)
    return { success: true, warnings, inProgressProductionOrders }
  } catch (e: unknown) {
    const errorMsg = e instanceof Error ? e.message : 'Failed to save components'
    await logActivity({
      entityType: 'PRODUCT',
      entityId: productId,
      action: 'updated',
      tag: 'manufacturing',
      level: 'ERROR',
      description: `Failed to update BOM/kit components for SKU ${productId}`,
      metadata: { error: errorMsg },
    })
    return { success: false, error: errorMsg }
  }
}

export type KitStockRow = BundleWarehouseStock

/** The bundle's figure per warehouse, from the same function as the list; only `counted` rows add up to its Available. */
export async function getKitStock(productId: string): Promise<KitStockRow[]> {
  await requireInternalUser()
  return (await loadBundleAvailability(db, [productId])).get(productId)?.warehouses ?? []
}

// ---------------------------------------------------------------------------
// Product Options (for VARIABLE products)
// ---------------------------------------------------------------------------

export type ProductOptionRow = {
  id: string
  name: string
  values: string
  sortOrder: number
}

export async function getProductOptions(productId: string): Promise<ProductOptionRow[]> {
  await requireInternalUser()
  return db.productOption.findMany({
    where: { productId },
    orderBy: { sortOrder: 'asc' },
    select: { id: true, name: true, values: true, sortOrder: true },
  })
}

const productIdSchema = z.string().min(1)

/** SKU numbers held by other products are passed over, up to this many in a row. */
const MAX_SKU_NUMBER_TRIES = 1000

const productOptionsSchema = z
  .array(z.object({ name: z.string().trim().min(1), values: z.string() }))
  .refine((options) => new Set(options.map((o) => o.name)).size === options.length)

/** A WooCommerce import may hold a parent row for up to a minute; wait for it instead of failing. */
const PARENT_LOCK_TX = { maxWait: 15_000, timeout: 75_000 }

export async function saveProductOptions(
  productId: string,
  options: { name: string; values: string }[]
): Promise<{ success: boolean; error?: string }> {
  await requirePermission('inventory.edit')
  productIdSchema.parse(productId)
  const parsed = productOptionsSchema.safeParse(options)
  if (!parsed.success) return { success: false, error: 'Each attribute needs its own name and a list of values.' }
  if (parsed.data.length > MAX_VARIANT_ATTRIBUTES) return { success: false, error: VARIANT_ATTRIBUTE_LIMIT_MESSAGE }
  const _p = await db.product.findUnique({ where: { id: productId }, select: { sku: true } })
  const _sku = _p?.sku ?? productId
  // Under the parent row lock, so two saves cannot collide and nothing reads the list half replaced.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`
    await tx.productOption.deleteMany({ where: { productId } })
    if (parsed.data.length > 0) {
      await tx.productOption.createMany({
        data: parsed.data.map((o, i) => ({ productId, name: o.name, values: o.values, sortOrder: i })),
      })
    }
  }, PARENT_LOCK_TX)
  await logActivity({
    entityType: 'PRODUCT',
    entityId: productId,
    action: 'updated',
    tag: 'inventory',
    level: 'INFO',
    description: `Updated variant options for SKU ${_sku}`,
    metadata: { optionCount: options.length },
  })

  revalidatePath(`/inventory/${productId}`)
  return { success: true }
}

export async function generateVariantsFromOptions(
  productId: string,
  variantType: 'VARIANT' | 'KIT' | 'BOM' = 'VARIANT'
): Promise<{ created: number; skipped: number; blocked?: { combination: string; sku: string }[]; unmatched?: string[]; error?: string }> {
  const session = await requirePermission('inventory.edit')
  const canEditPrices = hasPermission(session.user.role, 'inventory.prices')
  productIdSchema.parse(productId)
  if (variantType !== 'VARIANT' && variantType !== 'KIT' && variantType !== 'BOM') {
    return { created: 0, skipped: 0, error: 'Invalid variant type' }
  }
  const [product, options] = await Promise.all([
    db.product.findUnique({
      where: { id: productId },
      select: { sku: true, name: true, type: true, weight: true, widthCm: true, heightCm: true, depthCm: true, hsCode: true, countryOfOrigin: true, countryOfOriginStandIn: true, customsDescription: true },
    }),
    db.productOption.findMany({ where: { productId }, orderBy: { sortOrder: 'asc' } }),
  ])

  if (!product || product.type !== 'VARIABLE') {
    await logActivity({
      entityType: 'PRODUCT',
      entityId: productId,
      action: 'created',
      tag: 'inventory',
      level: 'ERROR',
      description: `Failed to generate variants: product not found or not VARIABLE type`,
      metadata: { productId },
    })
    return { created: 0, skipped: 0, error: 'Product not found or not VARIABLE type' }
  }
  if (options.length === 0) {
    await logActivity({
      entityType: 'PRODUCT',
      entityId: productId,
      action: 'created',
      tag: 'inventory',
      level: 'ERROR',
      description: `Failed to generate variants: no options defined for SKU ${product.sku}`,
      metadata: { productId },
    })
    return { created: 0, skipped: 0, error: 'No options defined — save options first' }
  }

  const optionValues = options.map((o) => parseOptionValues(o.values))

  // An attribute with no values (a lone ",") makes the count 0, yet building would still combine all the ones before it.
  const emptyOption = options.find((_, i) => optionValues[i].length === 0)
  const combinationCount = countVariantCombinations(optionValues)
  if (emptyOption || options.length > MAX_VARIANT_ATTRIBUTES || combinationCount > MAX_VARIANT_COMBINATIONS) {
    const error = emptyOption
      ? `Attribute "${emptyOption.name}" has no values. Add at least one value or remove the attribute.`
      : options.length > MAX_VARIANT_ATTRIBUTES ? VARIANT_ATTRIBUTE_LIMIT_MESSAGE : variantCombinationLimitMessage(combinationCount)
    await logActivity({
      entityType: 'PRODUCT',
      entityId: productId,
      action: 'created',
      tag: 'inventory',
      level: 'ERROR',
      description: `Failed to generate variants for SKU ${product.sku}: ${error}`,
      metadata: { productId, combinationCount },
    })
    return { created: 0, skipped: 0, error }
  }

  const combinations = variantCombinations(optionValues)

  // Every child counts, whatever its lifecycle state.
  const childArgs = { where: { parentId: productId }, select: { sku: true, name: true } } as const
  const existingVariants = await db.product.findMany(childArgs)
  const readChildren = createCombinationReader(product.name, optionValues)
  const existing = readChildren(existingVariants)

  // Determine next sequential number from highest existing -NN suffix
  const highestNum = existingVariants.reduce((max, v) => {
    const match = v.sku.match(/-(\d+)$/)
    return match ? Math.max(max, parseInt(match[1], 10)) : max
  }, 0)

  let nextNum = highestNum + 1
  let created = 0
  let skipped = 0
  let failure: string | null = null
  const blocked: { combination: string; sku: string }[] = []
  const createdVariantIds: string[] = []
  const toCreate: string[][] = []
  const done = new Set<string>()

  for (const combo of combinations) {
    const key = combinationKey(combo)
    const match = existing.match(combo)
    if (done.has(key) || (match && 'exists' in match)) skipped++
    else if (match) blocked.push({ combination: combo.join(' '), sku: match.likeSku })
    else toCreate.push(combo)
    done.add(key)
  }

  for (const combo of toCreate) {
    const name = `${product.name} - ${combo.join(' ')}`

    // o3d-42hw: each variant create takes its own SKU lock and re-checks under it. A WooCommerce
    // import creating this SKU in between raised a P2002 that aborted the whole generation run.
    const attempt = (sku: string) => db.$transaction(async (tx) => {
      await lockProductSkusForWrite(tx, [sku])
      // The parent row lock makes a second run (or a sync writing this parent) wait, and the children are read again
      // under it. NO KEY: rows that only reference the parent are not held up.
      const [parent] = await tx.$queryRaw<{ type: string; lifecycleStatus: ProductLifecycleStatus }[]>`SELECT type::text AS type, "lifecycleStatus"::text AS "lifecycleStatus" FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`
      if (parent?.type !== 'VARIABLE') return 'parent-changed'
      const match = readChildren(await tx.product.findMany(childArgs)).match(combo)
      if (match) return match
      const taken = await tx.product.findUnique({ where: { sku }, select: { id: true } })
      if (taken) return 'sku-taken'
      return tx.product.create({
        data: {
          sku,
          name,
          type: variantType,
          parentId: productId,
          ...lifecycleFields('ACTIVE', parent.lifecycleStatus),
          weight:   product.weight   ?? undefined,
          widthCm:  product.widthCm  ?? undefined,
          heightCm: product.heightCm ?? undefined,
          depthCm:  product.depthCm  ?? undefined,
          // Variants inherit the parent's customs data; can be overridden per variant afterwards.
          hsCode:             product.hsCode             ?? undefined,
          // bhdm.7: normalise the inherited origin so a legacy reserved/noncanonical parent value (EU/ZZ/'ad') is
          // never multiplied verbatim into new variant rows, bypassing productSchema.
          countryOfOrigin:    toIsoCountryCode(product.countryOfOrigin) ?? undefined,
          // The copy keeps what is known about the parent's origin, so a stand-in does not become a declared one.
          countryOfOriginStandIn: product.countryOfOriginStandIn,
          customsDescription: product.customsDescription ?? undefined,
          ...(await giftCardMarkForNewVariation(tx, productId, canEditPrices)).data,
        },
      })
    }, PARENT_LOCK_TX)

    let createdVariant: Awaited<ReturnType<typeof attempt>> = 'sku-taken'
    try {
      for (let tries = 0; createdVariant === 'sku-taken'; tries++) {
        if (tries === MAX_SKU_NUMBER_TRIES) throw new Error(`No free SKU number after ${tries} tries`)
        createdVariant = await attempt(`${product.sku}-${String(nextNum++).padStart(2, '0')}`)
      }
    } catch (error) {
      console.error(error)
      failure = 'Stopped after an error.'
      break
    }
    if (createdVariant === 'parent-changed') {
      failure = 'The parent product was changed or removed during the run.'
      break
    }
    if ('exists' in createdVariant) {
      skipped++
      continue
    }
    if ('likeSku' in createdVariant) {
      blocked.push({ combination: combo.join(' '), sku: createdVariant.likeSku })
      continue
    }
    createdVariantIds.push(createdVariant.id)
    created++
  }

  const leftUnmarked = !canEditPrices && created > 0 && (await giftCardMarkForNewVariation(db, productId, canEditPrices)).unmarked
  await logActivity({
    entityType: 'PRODUCT',
    entityId: productId,
    action: 'created',
    tag: 'inventory',
    level: failure ? 'ERROR' : leftUnmarked ? 'WARNING' : 'INFO',
    description: `Generated ${created} variants for SKU ${product.sku}${failure ? `. ${failure}` : ''}${leftUnmarked ? `. For each new variant: ${UNMARKED_GIFT_CARD_VARIATION}` : ''}`,
    metadata: { created, skipped, blocked, unmatched: existing.unmatched },
  })

  for (const variantId of createdVariantIds) {
    try {
      await pushProductMetadata(variantId)
    } catch (syncError) {
      console.error(syncError)
    }
    try {
      await enqueueStockSync([variantId], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }
  }

  revalidatePath(`/inventory/${productId}`)
  return {
    created,
    skipped,
    ...(blocked.length > 0 ? { blocked } : {}),
    ...(existing.unmatched.length > 0 ? { unmatched: existing.unmatched } : {}),
    ...(failure ? { error: `${failure} Created ${created} of ${toCreate.length} new variants. Run Generate Variants again to add the rest.` } : {}),
  }
}

/**
 * The products WooCommerce knows. Deleting one would leave the store selling something IMS no longer holds, so neither
 * delete path may remove it. Any one record is enough. The cached WooCommerce id can be cleared (id reset, store rebind,
 * type or parent change) and inbound sync logs only the parent, so an imported variation is also recognised by a stock
 * push to the store, or by the content or inherited customs fields that only the WooCommerce import writes.
 */
async function findWooLinkedProductIds(tx: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  // One after the other: a transaction has a single connection.
  const mapped = await tx.product.findMany({
    where: {
      id: { in: ids },
      OR: [
        { externalProductId: { not: null } },
        { shoppingLinks: { some: { connector: 'woocommerce' } } },
        { stockSyncStates: { some: { connector: 'woocommerce', lastPushedRemoteId: { not: null } } } },
        { content: { is: { sourceSystem: 'woocommerce' } } },
        { customsInherited: { isEmpty: false } },
      ],
    },
    select: { id: true },
  })
  const synced = await tx.shoppingSyncLog.findMany({
    where: { connector: 'woocommerce', entityType: 'Product', status: 'SYNCED', entityId: { in: ids } },
    select: { entityId: true },
  })
  return new Set([...mapped.map((p) => p.id), ...synced.flatMap((log) => log.entityId ? [log.entityId] : [])])
}

type DeleteRefusal = 'has variants' | 'has activity' | 'linked to WooCommerce' | 'in use' | 'already deleted' | 'could not be deleted'

/**
 * Deletes one product whole or not at all. The product row is locked before the checks: a sync writing to it, or adding a
 * row that references it, has either committed and is seen, or waits. Tables the checks do not name hold it by foreign key.
 * Returns why it was kept, or null once it is deleted.
 */
async function deleteProductIfUnused(id: string): Promise<DeleteRefusal | null> {
  try {
    return await db.$transaction(async (tx): Promise<DeleteRefusal | null> => {
      await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${id} FOR UPDATE`
      if (!(await tx.product.findUnique({ where: { id }, select: { id: true } }))) return 'already deleted'
      // The parent key is ON DELETE SET NULL, so nothing else would stop this orphaning the children.
      if ((await tx.product.count({ where: { parentId: id } })) > 0) return 'has variants'
      const where = { productId: id }
      const activity = [
        await tx.stockMovement.count({ where }),
        await tx.salesOrderLine.count({ where }),
        await tx.purchaseOrderLine.count({ where }),
        await tx.costLayer.count({ where }),
        await tx.salesOrderRefundLine.count({ where }),
      ]
      if (activity.some((count) => count > 0)) return 'has activity'
      if ((await findWooLinkedProductIds(tx, [id])).has(id)) return 'linked to WooCommerce'

      // Clean up auxiliary records before deletion
      await tx.stockLevel.deleteMany({ where })
      await tx.shoppingSyncLog.deleteMany({ where: { entityType: 'Product', entityId: id } })
      await tx.supplierProduct.deleteMany({ where })
      await tx.productOption.deleteMany({ where })
      await tx.product.delete({ where: { id } })
      return null
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') return 'in use'
    console.error(error)
    return 'could not be deleted'
  }
}

export async function deleteOrDeactivateVariant(
  id: string,
  forceDeactivate = false
): Promise<{ action: 'deleted' | 'deactivated' | 'error'; error?: string }> {
  const session = await requirePermission('inventory.edit')
  productIdSchema.parse(id)
  const product = await db.product.findUnique({
    where: { id },
    select: { type: true, parentId: true },
  })
  if (!product || !product.parentId) {
    await logActivity({
      entityType: 'PRODUCT',
      entityId: id,
      action: 'deleted',
      tag: 'inventory',
      level: 'ERROR',
      description: `Failed to delete/deactivate variant ${id}: not a child product`,
      metadata: null,
    })
    return { action: 'error', error: 'Not a child product' }
  }

  if (!forceDeactivate) {
    const refusal = await deleteProductIfUnused(id)
    if (refusal) {
      const kept = 'cannot be deleted. Set its status to End of life instead.'
      const errors: Record<DeleteRefusal, string> = {
        'has activity': 'HAS_ACTIVITY',
        'linked to WooCommerce': `This variant is linked to WooCommerce and ${kept}`,
        'in use': `This variant is in use and ${kept}`,
        'has variants': `This variant has variants of its own and ${kept}`,
        'already deleted': 'This variant has already been deleted.',
        'could not be deleted': 'This variant could not be deleted. Nothing was changed.',
      }
      return { action: 'error', error: errors[refusal] }
    }

    await logActivity({
      entityType: 'PRODUCT',
      entityId: id,
      action: 'deleted',
      tag: 'inventory',
      level: 'INFO',
      description: `Deleted variant ${id}`,
      metadata: { parentId: product.parentId },
    })

    if (product.parentId) revalidatePath(`/inventory/${product.parentId}`)
    revalidatePath('/inventory')
    return { action: 'deleted' }
  } else {
    const { inherited } = await db.$transaction(async (tx) => {
      const result = await setOwnStatus(tx, [id], 'EOL')
      await queueWmsDiscontinueSync(tx, [id], { warehouse: hasPermission(session.user.role, 'sync') })
      return result
    }, PARENT_LOCK_TX)
    await runStatusChangeSideEffects(inherited, { warehouse: hasPermission(session.user.role, 'sync') })

    await logActivity({
      entityType: 'PRODUCT',
      entityId: id,
      action: 'deactivated',
      tag: 'inventory',
      level: 'INFO',
      description: `Deactivated variant ${id}`,
      metadata: { parentId: product.parentId },
    })

    try {
      await pushProductMetadata(id)
    } catch (syncError) {
      console.error(syncError)
    }
    try {
      await enqueueStockSync([id], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }

    if (product.parentId) revalidatePath(`/inventory/${product.parentId}`)
    revalidatePath(`/inventory/${id}`)
    return { action: 'deactivated' }
  }
}

// ---------------------------------------------------------------------------
// Bulk actions
// ---------------------------------------------------------------------------

export async function bulkDeleteProducts(
  ids: string[]
): Promise<{ deleted: number; skipped: { sku: string; reason: string }[] }> {
  await requirePermission('inventory.edit')
  z.array(productIdSchema).parse(ids)
  const products = await db.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, sku: true },
  })

  // Read before anything is deleted: a parent selected with its children is kept, whichever is processed first.
  const variantHits = await db.product.groupBy({ by: ['parentId'], where: { parentId: { in: ids } }, _count: true })
  const hasVariants = new Set(variantHits.map((r) => r.parentId).filter(Boolean))

  let deleted = 0
  const skipped: { sku: string; reason: string }[] = []

  for (const product of products) {
    const refusal = hasVariants.has(product.id) ? 'has variants' : await deleteProductIfUnused(product.id)
    if (refusal) {
      skipped.push({ sku: product.sku, reason: refusal })
      continue
    }
    deleted++
    await logActivity({
      entityType: 'PRODUCT',
      entityId: product.id,
      action: 'deleted',
      tag: 'inventory',
      level: 'INFO',
      description: `Deleted product ${product.sku}`,
      metadata: { sku: product.sku },
    })
  }

  await logActivity({
    entityType: 'PRODUCT',
    entityId: null,
    action: 'bulk_deleted',
    tag: 'inventory',
    level: 'INFO',
    description: `Bulk deleted ${deleted} products`,
    metadata: { deleted, skippedCount: skipped.length, skipped },
  })

  revalidatePath('/inventory')
  return { deleted, skipped }
}

export async function bulkDeactivateProducts(
  ids: string[]
): Promise<{ deactivated: number }> {
  const session = await requirePermission('inventory.edit')
  // A variation with its own Component status shows it under an End of life parent, and then owes the shop a switch-off.
  const { inherited, shopQueued } = await db.$transaction(async (tx) => {
    const changes = await setOwnStatus(tx, ids, 'EOL')
    await queueWmsDiscontinueSync(tx, ids, { warehouse: hasPermission(session.user.role, 'sync') })
    return { ...changes, shopQueued: await queueShopStatusSync(tx, changes.inherited.map((change) => change.id)) }
  }, PARENT_LOCK_TX)
  await logActivity({
    entityType: 'PRODUCT',
    entityId: null,
    action: 'bulk_deactivated',
    tag: 'inventory',
    level: 'INFO',
    description: `Bulk deactivated ${ids.length} products`,
    metadata: { count: ids.length },
  })
  await runStatusChangeSideEffects(inherited.filter((change) => !ids.includes(change.id)), { warehouse: hasPermission(session.user.role, 'sync') })
  await kickShopStatusSync(shopQueued)

  const syncTargets = [...new Set(ids)]
  const productSyncResults = await Promise.allSettled(syncTargets.map(async (id) => pushProductMetadata(id)))
  for (const result of productSyncResults) {
    if (result.status === 'rejected') console.error(result.reason)
    else if (!result.value.success && result.value.error) console.error(result.value.error)
  }
  try {
    await enqueueStockSync(syncTargets, 'IMS_CHANGE')
  } catch (syncError) {
    console.error(syncError)
  }

  revalidatePath('/inventory')
  return { deactivated: ids.length }
}

// ---------------------------------------------------------------------------
// Stock allocation & incoming details (for popups on product page)
// ---------------------------------------------------------------------------

export type AllocationDetail = {
  type: 'sales_order' | 'manufacturing_order'
  id: string
  reference: string
  qty: number
  status: string
}

export async function getAllocationDetails(productId: string, warehouseId: string): Promise<AllocationDetail[]> {
  await requireInternalUser()
  const [salesAllocs, moOrders] = await Promise.all([
    // Sales order allocations for this product from this warehouse
    db.orderAllocation.findMany({
      where: {
        productId,
        warehouseId,
        order: {
          status: { in: ['DRAFT', 'PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'ON_HOLD'] },
        },
      },
      select: {
        // o3d-4kfh: lineId is half the grain a dispatch is attributed at — a shipment line carries
        // (lineId, productId) and its shipment the warehouseId — so it is needed to net below.
        lineId: true,
        qty: true,
        order: { select: { id: true, externalOrderNumber: true, status: true } },
      },
    }),
    // Manufacturing orders reserving this product (as component for assembly, or as output for disassembly)
    db.productionOrder.findMany({
      where: {
        status: 'IN_PROGRESS',
        warehouseId,
        OR: [
          // Assembly: this product is a component
          {
            orderType: 'ASSEMBLY',
            outputProduct: { productComponents: { some: { componentId: productId } } },
          },
          // Disassembly: this product is the output being disassembled
          {
            orderType: 'DISASSEMBLY',
            outputProductId: productId,
          },
        ],
      },
      select: {
        id: true,
        reference: true,
        orderType: true,
        qtyPlanned: true,
        status: true,
        outputProduct: {
          select: {
            productComponents: {
              where: { componentId: productId },
              select: { qty: true },
            },
          },
        },
      },
    }),
  ])

  // o3d-4kfh: this popup explains a stock level's RESERVED quantity, so it must report the LIVE
  // reservation — `OrderAllocation.qty` is the order's whole claim, retained through dispatch. A
  // partially shipped order commonly stays ALLOCATED, so a row of 10 with 5 already dispatched was
  // reported as 10 reserved when only 5 of it still contributes to reservedQty.
  const dispatchedByScope = sumDispatchedQtyByAllocationScope(
    salesAllocs.length === 0
      ? []
      : (await db.shipmentLine.findMany({
        where: {
          productId,
          lineId: { in: [...new Set(salesAllocs.map((alloc) => alloc.lineId))] },
          shipment: { warehouseId, status: RESERVATION_RELEASING_SHIPMENT_STATUS },
        },
        select: {
          lineId: true,
          productId: true,
          qty: true,
          shipment: { select: { warehouseId: true } },
        },
      })).map((line) => ({
        lineId: line.lineId,
        productId: line.productId,
        warehouseId: line.shipment.warehouseId,
        qty: line.qty,
      })),
  )

  const results: AllocationDetail[] = []

  for (const alloc of salesAllocs) {
    const liveQty = residualAllocationQty(
      { lineId: alloc.lineId, productId, warehouseId, qty: alloc.qty },
      dispatchedByScope,
    ).toNumber()
    // A fully dispatched row holds no reservation at all; listing it as a 0 would imply the
    // reserved balance has a source it does not have.
    if (liveQty <= 0) continue
    results.push({
      type: 'sales_order',
      id: alloc.order.id,
      reference: alloc.order.externalOrderNumber ?? alloc.order.id.slice(0, 8),
      qty: liveQty,
      status: alloc.order.status,
    })
  }

  for (const mo of moOrders) {
    let qty: number
    if (mo.orderType === 'DISASSEMBLY') {
      qty = Number(mo.qtyPlanned)
    } else {
      // Assembly: qty = component qty per unit * planned units
      const compQty = mo.outputProduct.productComponents[0]?.qty
      qty = compQty ? Number(compQty) * Number(mo.qtyPlanned) : Number(mo.qtyPlanned)
    }
    results.push({
      type: 'manufacturing_order',
      id: mo.id,
      reference: mo.reference,
      qty,
      status: mo.status,
    })
  }

  return results
}

export type IncomingDetail = {
  type: 'purchase_order' | 'transfer'
  id: string
  reference: string
  qty: number
  status: string
  expectedDate: string | null
}

export async function getIncomingDetails(productId: string, warehouseId: string): Promise<IncomingDetail[]> {
  await requireInternalUser()
  const [poLines, transferLines] = await Promise.all([
    // PO lines incoming to this warehouse
    db.purchaseOrderLine.findMany({
      where: {
        productId,
        po: {
          destinationWarehouseId: warehouseId,
          status: { in: INCOMING_PO_STATUSES },
        },
      },
      select: {
        id: true,
        qty: true,
        qtyReceived: true,
        qtyReopened: true,
        qtyReplaced: true,
        qtyClosedShort: true,
        qtyClosedBilled: true,
        po: { select: { id: true, reference: true, status: true, expectedDelivery: true } },
      },
    }),
    // Transfer lines incoming to this warehouse
    db.stockTransferLine.findMany({
      where: {
        productId,
        transfer: {
          toWarehouseId: warehouseId,
          status: 'IN_TRANSIT',
        },
      },
      select: {
        id: true,
        qty: true,
        qtyReceived: true,
        transfer: { select: { id: true, reference: true, status: true } },
      },
    }),
  ])

  const results: IncomingDetail[] = []

  const poOutstanding = await loadPurchaseOrderLineOutstandingQty(
    db,
    poLines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
  )
  for (const line of poLines) {
    // A per-LINE display row: the field on the serialised row has to be a number, so `hasPoOutstandingQty`
    // and `.total.toNumber()` are the output boundary (stated as a limit, as for the transfer arm below).
    const outstanding = requirePoLineOutstandingQty(poOutstanding, line.id)
    const remaining = outstanding.total.toNumber()
    if (hasPoOutstandingQty(outstanding)) {
      results.push({
        type: 'purchase_order',
        id: line.po.id,
        reference: line.po.reference,
        qty: remaining,
        status: line.po.status,
        expectedDate: line.po.expectedDelivery?.toISOString() ?? null,
      })
    }
  }

  const transferOutstanding = await loadTransferLineOutstandingQty(db, transferLines)
  for (const line of transferLines) {
    // A per-LINE display row, so there is no aggregate to hold the brand in and the
    // field on the serialised row has to be a number. `hasOutstandingQty` and
    // `.qtyNumber` are the output boundary here; the behavioural regression test in
    // tests/products-incoming-landed-quantity.ts is the guard for this one reader
    // (o3d-zzgp round 2, Codex MEDIUM — stated as a limit, not claimed as prevention).
    const outstanding = requireOutstandingQty(transferOutstanding, line.id)
    const remaining = outstanding.qtyNumber
    if (hasOutstandingQty(outstanding)) {
      results.push({
        type: 'transfer',
        id: line.transfer.id,
        reference: line.transfer.reference,
        qty: remaining,
        status: line.transfer.status,
        expectedDate: null,
      })
    }
  }

  return results
}
