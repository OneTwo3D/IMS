import { effectiveLineEta } from '@/lib/domain/purchasing/line-eta'
import {
  loadPurchaseOrderLineOutstandingQty,
  requirePoLineOutstandingQty,
  type PoLineQty,
  type PurchaseOrderLandedQtyClient,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { Prisma, ProductType, SalesOrderStatus, StockMovementType } from '@/app/generated/prisma/client'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { db } from '@/lib/db'
import { roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { dateOnly, defaultUtcDateWindow, exclusiveEndOfUtcDay } from '@/lib/domain/math/date-window'
import { resolveReorderThresholds, type ReorderThresholdField } from '@/lib/domain/inventory/reorder-thresholds'
import { applyGrowth, formatGrowthPercent, resolveGrowthPercent } from '@/lib/domain/inventory/forecast-growth'
import { computeForecastMoney, type ForecastMoneyProductInputs } from '@/lib/domain/inventory/reorder-forecast-money'
import { loadForecastMoneyInputs as defaultLoadForecastMoneyInputs } from '@/lib/domain/inventory/reorder-forecast-money-loader'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { projectStockPosition, type InboundArrival, type StockProjectionBasis } from '@/lib/domain/inventory/reorder-timing'
import {
  calculateDailyVelocity,
  calculateStockoutAdjustedVelocity,
  saleMovementCogsBase,
  type VelocitySaleInput,
} from '@/lib/domain/inventory/velocity'
import {
  getSnapshotCoverage,
  getStockoutDayCounts,
  MAX_STOCKOUT_WINDOW_DAYS,
  type SnapshotCoverage,
  type StockoutDayCount,
} from '@/lib/domain/inventory/stockout-history'
import type { PageInfo, StockPositionFilters } from '@/lib/domain/inventory/stock-position-reports'
import { REORDER_ELIGIBLE_PRODUCT_STATUSES } from '@/lib/products/lifecycle'
import { CLAIMED_BOM_SELECT, CLAIMED_BOM_WHERE, claimedBomItems } from '@/lib/products/claimed-bom'
import { parseProductionOrderComponentSnapshot } from '@/lib/domain/manufacturing/component-consumption'
import { SourceScanTooLargeError, assertSourceLimit, isSourceScanTooLargeError, sourceLimitNotice } from '@/lib/security/source-scan-error'
import {
  calculateDecimalCoverageByLine,
  type DecimalFulfillmentRequirement,
} from '@/lib/products/fulfillment-coverage'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { BUNDLE_SPLIT_NOTICE, splitBundleSales, archivedBundlePartNotice, unplannedBundleNotice } from '@/lib/domain/inventory/bundle-demand'
import { loadBundleRecipes, recipeComponentIds, type BundleRecipeProblem } from '@/lib/products/bundle-availability'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadRefundedUnitsByOrderLine } from '@/lib/domain/sales/refund-demand-netting'
import { readReturnConditionCheckEnabled, sellableStockLevelWhere } from '@/lib/domain/inventory/quarantine-warehouse'

const DEFAULT_PAGE_SIZE = 100
const MIN_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
const SOURCE_ROW_LIMIT = 50000
export const DEFAULT_DEMAND_WINDOW_DAYS = 90
const DEFAULT_LEAD_TIME_DAYS = 14

// Median (rounded to whole days) of a set of observed lead times, or null when empty.
function medianLeadTimeDays(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const raw = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  return Math.max(1, Math.round(raw))
}
// Default replenishment cover: when a product drops to its reorder point, suggest
// ordering back up to roughly this many weeks of forecast demand ON TOP of the
// reorder point (an order-up-to level). Matches the retired forecast's 8-week lot.
export const DEFAULT_TARGET_COVER_WEEKS = 8
// Upper bound (one year) so a crafted URL/CSV param can't request absurd order-up-to
// levels and generate runaway suggested quantities.
export const MAX_TARGET_COVER_WEEKS = 52
const REPLENISHMENT_PRODUCT_TYPES: ProductType[] = [
  ProductType.SIMPLE,
  ProductType.VARIANT,
  ProductType.KIT,
  ProductType.BOM,
]
// Reorder Planning plans what is bought or made. A bundle (KIT) is neither: its demand goes to its parts. Open sales
// orders (backorder demand) do list bundles, so that report keeps the list above.
const REORDER_PRODUCT_TYPES: ProductType[] = REPLENISHMENT_PRODUCT_TYPES.filter((type) => type !== ProductType.KIT)
// The canonical committed-incoming-supply set (o3d-s8n.8) — shared so it can't drift from the product
// page / drill-down / lifecycle-archive.
const OPEN_PO_STATUSES = INCOMING_PO_STATUSES
const ACTIVE_SALES_ORDER_STATUSES: SalesOrderStatus[] = [
  SalesOrderStatus.DRAFT,
  SalesOrderStatus.PENDING_PAYMENT,
  SalesOrderStatus.ON_HOLD,
  SalesOrderStatus.PROCESSING,
  SalesOrderStatus.ALLOCATED,
  SalesOrderStatus.PICKING,
  SalesOrderStatus.PACKING,
  SalesOrderStatus.SHIPPED,
  SalesOrderStatus.DELIVERED,
]

type FindManyDelegate = {
  findMany(args?: unknown): Promise<unknown[]>
}

type CountableFindManyDelegate = FindManyDelegate & {
  count?(args?: unknown): Promise<number>
}

export type ReplenishmentReportClient = {
  product: CountableFindManyDelegate
  stockLevel: FindManyDelegate
  stockMovement: FindManyDelegate
  purchaseOrderLine: FindManyDelegate
  /** The units the warehouse stock sync booked in against a PO line without writing its `qtyReceived`. */
  wmsAsnLineMap: PurchaseOrderLandedQtyClient['wmsAsnLineMap']
  purchaseReceipt: FindManyDelegate
  salesOrderLine: FindManyDelegate
  orderAllocation: FindManyDelegate
  shipmentLine: FindManyDelegate
  salesOrderRefundLine: FindManyDelegate
  productionOrder: FindManyDelegate
  bomItem: FindManyDelegate
  /** Per-warehouse threshold overrides. Optional so a client without the table reads as "no overrides". */
  reorderThresholdOverride?: FindManyDelegate
  /** Settings, for the switch return_condition_check_enabled. Optional so a client without it reads the switch as off. */
  setting?: unknown
}

type ThresholdOverrideRow = {
  productId: string
  warehouseId: string
  reorderPoint: DecimalInput | null
  safetyStockQty: DecimalInput | null
  reorderQty: DecimalInput | null
}

const OVERRIDE_IN_BATCH = 1000

/**
 * Overrides for ONE warehouse, only for the report's own products, keyed by product (the table is unique per
 * product and warehouse). Batched with IN so no query is bounded by the size of the whole table; the result is
 * at most one row per report product, which the product source limit already bounds.
 */
async function loadWarehouseThresholdOverrides(
  client: ReplenishmentReportClient,
  warehouseId: string,
  productIds: string[],
): Promise<Map<string, ThresholdOverrideRow>> {
  const byProduct = new Map<string, ThresholdOverrideRow>()
  if (!client.reorderThresholdOverride) return byProduct
  for (let i = 0; i < productIds.length; i += OVERRIDE_IN_BATCH) {
    const rows = await client.reorderThresholdOverride.findMany({
      where: { warehouseId, productId: { in: productIds.slice(i, i + OVERRIDE_IN_BATCH) } },
      select: { productId: true, warehouseId: true, reorderPoint: true, safetyStockQty: true, reorderQty: true },
    }) as ThresholdOverrideRow[]
    for (const row of rows) byProduct.set(row.productId, row)
  }
  return byProduct
}

/**
 * The all-warehouses view applies no override, so it only needs HOW MANY report products have one (for a notice).
 * A count query: no override row is loaded, so a large override table can never make the report refuse.
 */
async function countProductsWithThresholdOverrides(client: ReplenishmentReportClient, filters: StockPositionFilters): Promise<number> {
  if (!client.product.count) return 0
  return client.product.count({
    where: {
      AND: [
        productWhere(filters, REORDER_PRODUCT_TYPES),
        { reorderThresholdOverrides: { some: { OR: [{ reorderPoint: { not: null } }, { safetyStockQty: { not: null } }, { reorderQty: { not: null } }] } } },
      ],
    },
  })
}

export type ReplenishmentReportDeps = {
  client?: ReplenishmentReportClient
  now?: () => Date
  /** Stockout-aware demand (ignoreStockouts) only. Defaults read the daily inventory snapshots. */
  loadStockoutDayCounts?: (input: { productIds: string[]; warehouseId?: string; dateFrom: string; dateTo: string }) => Promise<Map<string, StockoutDayCount>>
  loadSnapshotCoverage?: (input: { dateFrom: string; dateTo: string }) => Promise<SnapshotCoverage>
  /** Forecast sales / margin (includeForecastMoney) only. Defaults read products, tax rates and cost layers. */
  loadForecastMoneyInputs?: (productIds: string[]) => Promise<Map<string, ForecastMoneyProductInputs>>
  /** Forecast sales / margin only. Defaults to the organisation's base currency. */
  baseCurrency?: string
}

type SupplierProductRow = {
  supplierId: string
  supplierSku: string | null
  lastUnitCost: DecimalInput
  leadTimeDays: number | null
  supplier: { name: string }
}

type ProductPlanningRow = {
  id: string
  sku: string
  name: string
  type: ProductType
  stockUnit: string
  reorderPoint: DecimalInput | null
  reorderQty: DecimalInput | null
  safetyStockQty: DecimalInput | null
  leadTimeDays: number | null
  observedLeadTimeDays: number | null
  category: { id: string; name: string } | null
  preferredSupplierId: string | null
  preferredSupplier: { id: string; name: string } | null
  supplierProducts: SupplierProductRow[]
}

type StockLevelRow = {
  productId: string
  warehouseId: string
  quantity: DecimalInput
  reservedQty: DecimalInput
  warehouse?: { code: string; name: string } | null
}

type SaleMovementRow = {
  productId: string
  qty: DecimalInput
  totalValueBase: DecimalInput | null
  cogsEntries: Array<{ totalCostBase: DecimalInput }>
  createdAt: Date
  product: {
    sku: string
    name: string
    category: { id: string; name: string } | null
    supplierProducts: Array<{ supplier: { name: string } }>
  }
}

/** What the open-PO query returns; `outstandingQty` is added by `loadOpenPoLines`. */
type OpenPoLineSourceRow = {
  id: string
  productId: string
  qty: PoLineQty
  qtyReceived: DecimalInput
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
  /** The line's own estimated delivery; null = it follows `po.expectedDelivery` (effectiveLineEta). */
  expectedDelivery?: Date | null
  po: {
    supplierId: string
    expectedDelivery: Date | null
    destinationWarehouseId: string | null
    status: string
    supplier: { name: string }
  }
}

type OpenPoLineRow = Pick<OpenPoLineSourceRow, 'productId' | 'expectedDelivery' | 'po'> & {
  /** Still to come on the line (lib/domain/inventory/po-line-landed-quantity.ts); never negative. */
  outstandingQty: Prisma.Decimal
}

type BackorderSalesLineRow = {
  id: string
  orderId: string
  productId: string | null
  sku: string | null
  description: string
  qty: DecimalInput
  /** o3d-kouj: the line's pinned fulfilment recipe, when it has one. */
  fulfillmentRequirements?: unknown
  order: {
    orderNumber: string | null
    createdAt: Date
    expectedDelivery: Date | null
    status: SalesOrderStatus
  }
  product: {
    id: string
    sku: string
    name: string
    type: ProductType
    stockUnit: string
    category: { id: string; name: string } | null
    supplierProducts: Array<{ supplier: { name: string } }>
  } | null
}

type AllocationRow = {
  lineId: string
  productId: string
  warehouseId: string
  qty: DecimalInput
}

type ShipmentLineRow = {
  lineId: string
  productId: string
  qty: DecimalInput
  shipment: { status: string; warehouseId: string }
}

type ShortageComponent = {
  id: string
  sku: string
  name: string
  type: ProductType
  stockUnit: string
  category: { id: string; name: string } | null
  supplierProducts: Array<{ supplier: { name: string } }>
}

type ProductionOrderRow = {
  id: string
  reference: string
  status: string
  warehouseId: string
  outputProductId: string
  qtyPlanned: DecimalInput
  qtyProduced: DecimalInput
  scheduledAt: Date | null
  /** Requirements frozen when the order started (null on a DRAFT or legacy order). */
  componentSnapshot: unknown
  outputProduct: {
    sku: string
    name: string
    /** The CLAIMED recipe for the output product (boms.productId = outputProductId). */
    manufacturingBom: {
      items: Array<{
        parentProductId: string
        componentProductId: string
        qty: DecimalInput
        component: ShortageComponent
      }>
    } | null
  }
  warehouse: { code: string; name: string }
}

/** One supplier that carries the product in the catalog (SupplierProduct), cheapest first. */
export type ReorderSupplierOption = {
  supplierId: string
  supplierName: string
  supplierSku: string | null
}

export type ReorderReportRow = {
  productId: string
  sku: string
  productName: string
  productType: ProductType
  categoryName: string | null
  /**
   * For purchased products: the chosen supplier's id. For BOM (manufactured)
   * products: null — manufacturers come from the latest ProductionOrder, not
   * from the SupplierProduct catalog.
   */
  supplierId: string | null
  /**
   * Display label for the Supplier column. Purchased products: supplier name.
   * BOM products: "Manufactured by <name>" if the latest ProductionOrder for
   * the product has a manufacturer set, otherwise "Manufactured in-house".
   * Products with neither end up "Unassigned".
   */
  supplierName: string | null
  supplierSku: string | null
  /**
   * Suppliers the operator may pick instead of the default for a draft PO: the product's catalog suppliers
   * (cheapest first). Empty for BOM rows. Under a Supplier filter the report loads only that supplier's catalog
   * entry, so this is limited to it then.
   */
  supplierOptions: ReorderSupplierOption[]
  stockUnit: string
  availableQty: string
  warehouseAvailabilityBreakdown: string
  inboundOpenPoQty: string
  averageDailyDemand: string
  leadTimeDays: number
  safetyStockQty: string
  reorderPoint: string
  /**
   * Fields (reorderPoint, safetyStockQty, reorderQty) that came from the selected warehouse's own override
   * instead of the Product value. Always empty unless the report is scoped to one warehouse.
   */
  thresholdOverrides: ReorderThresholdField[]
  configuredReorderQty: string
  suggestedReorderQty: string
  // Always computed (by demand volume) — never null. See computeAbcByVolume.
  abcClass: 'A' | 'B' | 'C'
  urgency: 'critical' | 'reorder' | 'watch'
  /**
   * Day (YYYY-MM-DD) projected available stock falls to SAFETY STOCK, stepping each dated open PO in
   * on its expected delivery. Null when there is no demand or no depletion within the horizon.
   */
  requiredReceiptDate: string | null
  /** requiredReceiptDate minus lead time: the last day a PO can be placed. Null with requiredReceiptDate. */
  latestPoDate: string | null
  /** latestPoDate is before today. */
  latestPoOverdue: boolean
  timingBasis: StockProjectionBasis
  /** Unreceived open PO quantity whose expected delivery has passed. Excluded from the dates above. */
  lateInboundQty: string
  /** Earliest past expected-delivery date among those late lines, or null. */
  lateInboundDueDate: string | null
  /** Why a zero-quantity row is still listed (late PO cover / overdue), else null. */
  reorderNote: string | null
  /** First day projected available is at or below zero. */
  firstShortageDate: string | null
  /**
   * Why this product needs replenishment. Sources are:
   *   - "Direct sales" — average daily demand > 0 from the velocity window
   *   - "BOM <parent SKU>" — listed once per parent BOM whose suggested
   *     reorder quantity drives component demand into this product
   * For finished goods (SIMPLE/VARIANT/KIT) the list is typically just
   * ["Direct sales"]. For raw materials it can include multiple BOM parents.
   */
  neededFor: string[]
  /**
   * Only present when the report was run with ignoreStockouts and this product lost demand-window days to
   * stockouts (or the 90% guard refused the adjustment). Absent otherwise, so a report without the toggle
   * carries exactly the fields it always did.
   */
  stockoutAdjustment?: {
    /** Snapshot-covered days in the demand window with no on-hand stock, removed from the denominator. */
    stockoutDays: number
    /** Days averageDailyDemand was divided by. */
    effectiveDays: number
    /** Too many stockout days (>= 90% of the window): the unadjusted rate was kept. */
    clamped: boolean
  }
  /**
   * Only present when the report was run with includeForecastMoney (the page and CSV, for roles that may see
   * prices). FORWARD-LOOKING ESTIMATES, not booked sales. forecastQty is the row's demand over the target cover
   * weeks (growth included). forecastSales is that at the product's list price ex-VAT, base currency;
   * forecastMargin is that less forecastQty x current unit cost. Each is null with a reason when it cannot be
   * stated (no list price, VAT unresolved, no cost layers): never 0, never 100%.
   */
  forecastQty?: string
  forecastSales?: string | null
  forecastMargin?: string | null
  forecastSalesUnavailable?: string | null
  forecastMarginUnavailable?: string | null
}

export type ReorderReport = {
  generatedAt: string
  demandWindowDateFrom: string
  demandWindowDateTo: string
  rows: ReorderReportRow[]
  pageInfo: PageInfo
  totals: {
    availableQty: string
    inboundOpenPoQty: string
    suggestedReorderQty: string
  }
  notices: string[]
}

export type BackorderDemandReportRow = {
  productId: string
  sku: string
  productName: string
  productType: ProductType
  categoryName: string | null
  supplierNames: string[]
  stockUnit: string
  orderCount: number
  orderedQty: string
  committedQty: string
  allocatedQty: string
  backorderQty: string
  inboundOpenPoQty: string
  projectedFillDate: string | null
  oldestOrderAt: string
}

export type BackorderDemandReport = {
  generatedAt: string
  rows: BackorderDemandReportRow[]
  pageInfo: PageInfo
  totals: {
    orderedQty: string
    committedQty: string
    allocatedQty: string
    backorderQty: string
  }
  notices: string[]
}

export type ComponentShortageReportRow = {
  productId: string
  sku: string
  productName: string
  productType: ProductType
  categoryName: string | null
  supplierNames: string[]
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  stockUnit: string
  productionOrderCount: number
  requiredQty: string
  availableQty: string
  inboundOpenPoQty: string
  shortageQty: string
  earliestScheduledAt: string | null
  outputProducts: string[]
}

export type ComponentShortageReport = {
  generatedAt: string
  rows: ComponentShortageReportRow[]
  pageInfo: PageInfo
  totals: {
    requiredQty: string
    availableQty: string
    inboundOpenPoQty: string
    shortageQty: string
  }
  notices: string[]
}

function clientFromDeps(deps?: ReplenishmentReportDeps): ReplenishmentReportClient {
  return (deps?.client ?? db) as unknown as ReplenishmentReportClient
}

function nowFromDeps(deps?: ReplenishmentReportDeps): Date {
  return deps?.now?.() ?? new Date()
}

function clampPageSize(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.floor(value as number)))
}

function pageInfo(totalRows: number, page: number | undefined, pageSize: number): PageInfo {
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize))
  const currentPage = Math.min(totalPages, Math.max(1, Math.floor(page ?? 1)))
  return {
    page: currentPage,
    pageSize,
    totalRows,
    totalPages,
    hasNextPage: currentPage < totalPages,
    hasPreviousPage: currentPage > 1,
  }
}

function paginate<T>(rows: T[], page: number | undefined, pageSize: number, enabled: boolean): { rows: T[]; pageInfo: PageInfo } {
  const info = pageInfo(rows.length, page, pageSize)
  if (!enabled) return { rows, pageInfo: { ...info, page: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } }
  const start = (info.page - 1) * pageSize
  return { rows: rows.slice(start, start + pageSize), pageInfo: info }
}

export function emptyReorderReportForSourceLimit(
  filters: StockPositionFilters,
  error: SourceScanTooLargeError,
  now = new Date(),
): ReorderReport {
  const demandDays = parsePositiveInteger(filters.thresholdDays, DEFAULT_DEMAND_WINDOW_DAYS)
  const window = demandWindow(now, demandDays)
  return {
    generatedAt: now.toISOString(),
    demandWindowDateFrom: dateOnly(window.dateFrom),
    demandWindowDateTo: dateOnly(window.dateTo),
    rows: [],
    pageInfo: pageInfo(0, filters.page, clampPageSize(filters.pageSize)),
    totals: { availableQty: '0', inboundOpenPoQty: '0', suggestedReorderQty: '0' },
    notices: [sourceLimitNotice(error)],
  }
}

export function emptyBackorderDemandReportForSourceLimit(
  filters: StockPositionFilters,
  error: SourceScanTooLargeError,
  now = new Date(),
): BackorderDemandReport {
  return {
    generatedAt: now.toISOString(),
    rows: [],
    pageInfo: pageInfo(0, filters.page, clampPageSize(filters.pageSize)),
    totals: { orderedQty: '0', committedQty: '0', allocatedQty: '0', backorderQty: '0' },
    notices: [sourceLimitNotice(error)],
  }
}

export function emptyComponentShortageReportForSourceLimit(
  filters: StockPositionFilters,
  error: SourceScanTooLargeError,
  now = new Date(),
): ComponentShortageReport {
  return {
    generatedAt: now.toISOString(),
    rows: [],
    pageInfo: pageInfo(0, filters.page, clampPageSize(filters.pageSize)),
    totals: { requiredQty: '0', availableQty: '0', inboundOpenPoQty: '0', shortageQty: '0' },
    notices: [sourceLimitNotice(error)],
  }
}

function parsePositiveInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && (value ?? 0) > 0 ? value as number : fallback
}

// Order-up-to suggested quantity. A product is only replenished once it has dropped
// below its reorder point (the trigger); the order then brings projected stock back
// up to an order-up-to level = reorderPoint + targetCoverQty (≈ targetCoverWeeks of
// forecast demand). A configured per-product reorder qty acts as a minimum lot size.
// When there's no demand (targetCoverQty = 0) this degrades to a plain top-up to the
// reorder point, preserving prior behaviour for non-moving stock.
function suggestedOrderUpToQty(
  reorderPoint: Prisma.Decimal,
  projectedAvailableQty: Prisma.Decimal,
  targetCoverQty: Prisma.Decimal,
  configuredReorderQty: Prisma.Decimal | null,
): Prisma.Decimal {
  if (projectedAvailableQty.gte(reorderPoint)) return new Prisma.Decimal(0)
  const orderUpToGap = reorderPoint.add(targetCoverQty).sub(projectedAvailableQty)
  if (orderUpToGap.lte(0)) return new Prisma.Decimal(0)
  return Prisma.Decimal.max(configuredReorderQty ?? new Prisma.Decimal(0), orderUpToGap)
}

function quantityString(value: DecimalInput): string {
  return roundQuantity(value, 4).toString()
}

// audit-5f19: the report deals in whole stockable units, so quantity columns render
// as integers. Stock/threshold figures round to the nearest unit; the suggested
// order quantity rounds UP (you must order enough whole units to cover the need).
function integerQuantityString(value: DecimalInput): string {
  return roundQuantity(value, 0).toString()
}

function ceilInteger(value: DecimalInput): Prisma.Decimal {
  return toDecimal(value).ceil()
}

function productWhere(filters: StockPositionFilters, types: ProductType[] = REPLENISHMENT_PRODUCT_TYPES) {
  const filteredType = filters.productType && types.includes(filters.productType)
    ? filters.productType
    : undefined
  return {
    lifecycleStatus: { in: REORDER_ELIGIBLE_PRODUCT_STATUSES },
    type: filteredType ?? { in: types },
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.supplierId
      ? {
        OR: [
          { preferredSupplierId: filters.supplierId },
          { supplierProducts: { some: { supplierId: filters.supplierId } } },
        ],
      }
      : {}),
  }
}

function componentMatchesFilters(
  component: {
    type: ProductType
    category: { id: string; name: string } | null
    supplierProducts: Array<{ supplier: { name: string } }>
  },
  filters: StockPositionFilters,
): boolean {
  if (!REPLENISHMENT_PRODUCT_TYPES.includes(component.type)) return false
  if (filters.productType && (!REPLENISHMENT_PRODUCT_TYPES.includes(filters.productType) || component.type !== filters.productType)) return false
  if (filters.categoryId && component.category?.id !== filters.categoryId) return false
  if (filters.supplierId && component.supplierProducts.length === 0) return false
  return true
}

function supplierNames(product: { supplierProducts: Array<{ supplier: { name: string } }> }): string[] {
  return product.supplierProducts.map((row) => row.supplier.name)
}

// audit-dxcz: ABC class is computed dynamically by demand volume rather than read
// from the stored product.abcClass field (which is unset for most products). A
// Pareto split on units sold in the demand window — top 80% of movement = A, next
// 15% = B, the rest (incl. zero-movement) = C — keeps the classification meaningful
// for both real sales and historical imports. Imports carry zero unit cost, so a
// value-weighted basis would read 0; units stay reliable. Ties break by productId
// so the A/B/C boundaries are deterministic across runs.
function computeAbcByVolume(unitsByProduct: Map<string, Prisma.Decimal>): Map<string, 'A' | 'B' | 'C'> {
  const ranked = [...unitsByProduct.entries()]
    .filter(([, units]) => units.gt(0))
    // Descending by units; ties break by a binary productId compare (not
    // locale-sensitive) so the A/B/C boundaries are deterministic across runs.
    .sort((a, b) => b[1].cmp(a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const total = ranked.reduce((sum, [, units]) => sum.add(units), new Prisma.Decimal(0))
  const result = new Map<string, 'A' | 'B' | 'C'>()
  if (total.lte(0)) return result
  // Classify each SKU by the cumulative share of the SKUs ranked ABOVE it — i.e.
  // BEFORE adding its own units. The run of SKUs that builds up the first 80% of
  // movement is A, up to 95% is B, the rest is C. Measuring the share "before"
  // means the single largest mover (or any SKU that alone exceeds a band) still
  // lands in A, instead of being pushed to C by its own contribution.
  let cumulative = new Prisma.Decimal(0)
  for (const [productId, units] of ranked) {
    const shareBefore = cumulative.div(total)
    result.set(productId, shareBefore.lt(0.8) ? 'A' : shareBefore.lt(0.95) ? 'B' : 'C')
    cumulative = cumulative.add(units)
  }
  return result
}

function stockKey(productId: string, warehouseId: string | null | undefined): string {
  return `${productId}:${warehouseId ?? 'all'}`
}

function addToMap(map: Map<string, Prisma.Decimal>, key: string, value: DecimalInput): void {
  map.set(key, (map.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(value)))
}

function availabilityBreakdownByProduct(stockLevels: StockLevelRow[]): Map<string, string> {
  const byProductWarehouse = new Map<string, Prisma.Decimal>()
  // audit-ghuo: label warehouses by name (then code) — not the raw cuid id.
  const labelByWarehouseId = new Map<string, string>()
  for (const level of stockLevels) {
    addToMap(byProductWarehouse, stockKey(level.productId, level.warehouseId), toDecimal(level.quantity).sub(toDecimal(level.reservedQty)))
    if (!labelByWarehouseId.has(level.warehouseId)) {
      labelByWarehouseId.set(level.warehouseId, level.warehouse?.name?.trim() || level.warehouse?.code?.trim() || level.warehouseId)
    }
  }
  const byProduct = new Map<string, Array<{ label: string; warehouseId: string; available: Prisma.Decimal }>>()
  for (const [key, available] of byProductWarehouse.entries()) {
    const separator = key.lastIndexOf(':')
    const productId = key.slice(0, separator)
    const warehouseId = key.slice(separator + 1)
    const rows = byProduct.get(productId) ?? []
    rows.push({ label: labelByWarehouseId.get(warehouseId) ?? warehouseId, warehouseId, available })
    byProduct.set(productId, rows)
  }
  return new Map([...byProduct.entries()].map(([productId, rows]) => [
    productId,
    rows
      // Sort by label (explicit locale for cross-environment determinism); warehouseId
      // breaks ties so two same-named warehouses keep a stable order.
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.warehouseId.localeCompare(b.warehouseId))
      // Whole units, consistent with the integer Available column (audit-5f19).
      .map((row) => `${row.label}: ${integerQuantityString(row.available)}`)
      .join('; '),
  ]))
}

async function loadOpenPoLines(client: ReplenishmentReportClient, filters: StockPositionFilters, productId?: string): Promise<OpenPoLineRow[]> {
  const lines = await client.purchaseOrderLine.findMany({
    where: {
      ...(productId ? { productId } : {}),
      po: {
        status: { in: OPEN_PO_STATUSES },
        ...(filters.warehouseId ? { destinationWarehouseId: filters.warehouseId } : {}),
      },
      product: productWhere(filters),
    },
    select: {
      id: true,
      productId: true,
      qty: true,
      qtyReceived: true,
      qtyReopened: true,
      qtyReplaced: true,
      qtyClosedShort: true,
      qtyClosedBilled: true,
      expectedDelivery: true,
      po: {
        select: {
          status: true,
          supplierId: true,
          expectedDelivery: true,
          destinationWarehouseId: true,
          supplier: { select: { name: true } },
        },
      },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as OpenPoLineSourceRow[]
  assertSourceLimit(lines.length, SOURCE_ROW_LIMIT, 'Replenishment open PO source rows')
  const outstanding = await loadPurchaseOrderLineOutstandingQty(
    client,
    lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
  )
  return lines.map((line) => ({ ...line, outstandingQty: requirePoLineOutstandingQty(outstanding, line.id).total }))
}

function inboundOpenPoByProduct(lines: OpenPoLineRow[]): Map<string, Prisma.Decimal> {
  const inbound = new Map<string, Prisma.Decimal>()
  for (const line of lines) {
    const qty = line.outstandingQty
    if (qty.gt(0)) addToMap(inbound, line.productId, qty)
  }
  return inbound
}

function inboundOpenPoByStock(lines: OpenPoLineRow[]): Map<string, Prisma.Decimal> {
  const inbound = new Map<string, Prisma.Decimal>()
  for (const line of lines) {
    const qty = line.outstandingQty
    if (qty.gt(0)) addToMap(inbound, stockKey(line.productId, line.po.destinationWarehouseId), qty)
  }
  return inbound
}

export function earliestInboundDateByProduct(lines: OpenPoLineRow[]): Map<string, string> {
  const dates = new Map<string, Date>()
  for (const line of lines) {
    const qty = line.outstandingQty
    // The line's own date wins, else the order's (lib/domain/purchasing/line-eta.ts).
    const eta = effectiveLineEta(line.expectedDelivery, line.po.expectedDelivery)
    if (qty.lte(0) || !eta) continue
    const existing = dates.get(line.productId)
    if (!existing || eta.getTime() < existing.getTime()) dates.set(line.productId, eta)
  }
  return new Map([...dates.entries()].map(([key, value]) => [key, dateOnly(value)]))
}

/**
 * Dated open PO quantities per product, ascending by expected delivery. Lines with no
 * expectedDelivery are EXCLUDED (an unknown arrival cannot rescue a run-out date), so
 * sum(arrivals) <= inboundOpenPoQty; undatedInboundProductIds reports the gap.
 */
export function inboundArrivalsByProduct(lines: OpenPoLineRow[]): Map<string, InboundArrival[]> {
  const byProductDate = new Map<string, Map<string, Prisma.Decimal>>()
  for (const line of lines) {
    const qty = line.outstandingQty
    // The line's own date wins, else the order's (lib/domain/purchasing/line-eta.ts); the late-PO logic reads these same dates.
    const eta = effectiveLineEta(line.expectedDelivery, line.po.expectedDelivery)
    if (qty.lte(0) || !eta) continue
    const dates = byProductDate.get(line.productId) ?? new Map<string, Prisma.Decimal>()
    addToMap(dates, dateOnly(eta), qty)
    byProductDate.set(line.productId, dates)
  }
  return new Map([...byProductDate].map(([productId, dates]) => [
    productId,
    [...dates].sort(([a], [b]) => a.localeCompare(b)).map(([date, qty]) => ({ date, qty })),
  ]))
}

export function undatedInboundProductIds(lines: OpenPoLineRow[]): Set<string> {
  const ids = new Set<string>()
  for (const line of lines) {
    const qty = line.outstandingQty
    if (qty.gt(0) && !effectiveLineEta(line.expectedDelivery, line.po.expectedDelivery)) ids.add(line.productId)
  }
  return ids
}

function demandWindow(now: Date, days: number): { dateFrom: Date; dateTo: Date; dateToExclusive: Date } {
  const window = defaultUtcDateWindow(now, days)
  return { ...window, dateToExclusive: exclusiveEndOfUtcDay(window.dateTo) }
}

type BundleSaleMovementRow = { productId: string; qty: DecimalInput; createdAt: Date; product: { sku: string; type: ProductType } }

type VelocitySources = {
  /** Demand rows of planned products: their own sales, then their share of bundle sales. */
  sales: VelocitySaleInput[]
  directProductIds: Set<string>
  bundleSkusByPart: Map<string, Set<string>>
  /** Bundles that sold in the window but have no usable recipe, by id. */
  unsplitBundles: Map<string, { sku: string; problem: BundleRecipeProblem }>
  /** Bundle SKU to the SKUs of the archived parts and nested bundles in its recipe, for bundles sold in the window. */
  archivedBundleParts: Map<string, Set<string>>
}

function bundleClient(client: ReplenishmentReportClient): Parameters<typeof loadBundleRecipes>[0] {
  return client as unknown as Parameters<typeof loadBundleRecipes>[0]
}

async function loadVelocityRows(client: ReplenishmentReportClient, filters: StockPositionFilters, window: { dateFrom: Date; dateTo: Date; dateToExclusive: Date }, productId?: string): Promise<VelocitySources> {
  // The same sales are read twice with one scope: booked on a planned product, and booked on a bundle.
  const saleScope = {
    type: StockMovementType.SALE_DISPATCH,
    createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
  }
  const movements = await client.stockMovement.findMany({
    where: {
      ...(productId ? { productId } : {}),
      ...saleScope,
      product: productWhere(filters, REORDER_PRODUCT_TYPES),
      // Scope demand to the SAME warehouse as the stock it is compared against (o3d-s8n.1). Its siblings
      // already do — loadStockLevels filters warehouseId, loadOpenPoLines filters
      // po.destinationWarehouseId — but productWhere carries no warehouse clause, so under a warehouse
      // filter availableQty was warehouse-scoped while averageDailyDemand stayed company-wide. That
      // inflates reorderPoint (demand x leadTime + safetyStock), and once run-out dates are derived from
      // the same ratio it would report EVERY row in a multi-warehouse tenant as overdue.
      //
      // fromWarehouseId is the decrement side of a dispatch (get-on-hand-as-of treats it that way);
      // verified against live data that real dispatches carry it and never carry toWarehouseId.
      //
      // WAREHOUSE-LESS ROWS ARE DELIBERATELY KEPT. The historical/initial sales import records past
      // sales as zero-cost, warehouse-less SALE_DISPATCH movements whose ENTIRE PURPOSE is to seed this
      // velocity calculation (see migration 20260616120000_exempt_historical_imports_from_cogs_guard).
      // An exact-equality filter would drop all of them the moment a warehouse is selected, understating
      // demand and risking stockouts — the opposite and worse failure than the one being fixed. So
      // unassigned historical demand keeps counting toward every warehouse, exactly as it does today,
      // while demand that DOES know its warehouse is now scoped correctly.
      ...(filters.warehouseId
        ? { OR: [{ fromWarehouseId: filters.warehouseId }, { fromWarehouseId: null }] }
        : {}),
    },
    select: {
      productId: true,
      qty: true,
      totalValueBase: true,
      cogsEntries: { select: { totalCostBase: true } },
      createdAt: true,
      product: {
        select: {
          sku: true,
          name: true,
          category: { select: { id: true, name: true } },
          supplierProducts: {
            ...(filters.supplierId ? { where: { supplierId: filters.supplierId } } : {}),
            select: { supplier: { select: { name: true } } },
          },
        },
      },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as SaleMovementRow[]
  assertSourceLimit(movements.length, SOURCE_ROW_LIMIT, 'Replenishment velocity source rows')

  const sales: VelocitySaleInput[] = movements.map((movement) => ({
    productId: movement.productId,
    sku: movement.product.sku,
    productName: movement.product.name,
    categoryName: movement.product.category?.name ?? null,
    supplierNames: supplierNames(movement.product),
    qty: movement.qty,
    cogsBase: saleMovementCogsBase(movement),
    occurredAt: movement.createdAt,
  }))

  // Sales booked on a bundle (the historical shop import does that) are split into parts BEFORE the product filters: a part
  // may match them when its bundle does not, and the other way round. Sales booked on parts are only read above.
  const bundleRows = await client.stockMovement.findMany({
    where: {
      ...saleScope,
      product: { type: ProductType.KIT },
      ...(filters.warehouseId
        ? { OR: [{ fromWarehouseId: filters.warehouseId }, { fromWarehouseId: null }] }
        : {}),
    },
    select: { productId: true, qty: true, createdAt: true, product: { select: { sku: true, type: true } } },
    take: SOURCE_ROW_LIMIT + 1,
  }) as BundleSaleMovementRow[]
  assertSourceLimit(bundleRows.length, SOURCE_ROW_LIMIT, 'Replenishment velocity source rows')
  const bundleSales = bundleRows.filter((row) => row.product?.type === ProductType.KIT)

  const sources: VelocitySources = {
    sales,
    directProductIds: new Set(sales.map((sale) => sale.productId)),
    bundleSkusByPart: new Map(),
    unsplitBundles: new Map(),
    archivedBundleParts: new Map(),
  }
  if (bundleSales.length === 0) return sources

  const { recipes, graph } = await loadBundleRecipes(bundleClient(client), bundleSales.map((row) => row.productId))
  const { parts, unsplit } = splitBundleSales(bundleSales, recipes)
  for (const row of unsplit) {
    sources.unsplitBundles.set(row.productId, { sku: row.product.sku, problem: recipes.get(row.productId)?.problem ?? 'unreadable' })
  }
  const partIds = [...new Set(parts.map((part) => part.partId))].filter((id) => !productId || id === productId)
  if (partIds.length === 0) return sources
  const partProducts = await client.product.findMany({
    where: { ...productWhere(filters, REORDER_PRODUCT_TYPES), id: { in: partIds } },
    select: {
      id: true,
      sku: true,
      name: true,
      category: { select: { id: true, name: true } },
      supplierProducts: {
        ...(filters.supplierId ? { where: { supplierId: filters.supplierId } } : {}),
        select: { supplier: { select: { name: true } } },
      },
    },
  }) as Array<SaleMovementRow['product'] & { id: string }>
  const partById = new Map(partProducts.map((product) => [product.id, product]))
  // Named whatever the report is filtered to, like the bundles that cannot be split. The whole recipe is checked: a nested
  // bundle is expanded into its parts, so it is never among the parts themselves.
  const soldBundles = new Map(parts.map((part) => [part.sale.product.sku, part.sale.productId]))
  const recipeIdsBySku = new Map([...soldBundles].map(([sku, bundleId]) => [sku, recipeComponentIds(bundleId, graph)]))
  const archived = await client.product.findMany({
    where: { id: { in: [...new Set([...recipeIdsBySku.values()].flatMap((ids) => [...ids]))] }, lifecycleStatus: 'ARCHIVED' },
    select: { id: true, sku: true, lifecycleStatus: true },
  }) as Array<{ id: string; sku: string; lifecycleStatus: string }>
  const archivedSkuById = new Map(archived.filter((product) => product.lifecycleStatus === 'ARCHIVED').map((product) => [product.id, product.sku]))
  for (const [bundleSku, ids] of recipeIdsBySku) {
    const skus = [...ids].flatMap((id) => archivedSkuById.get(id) ?? [])
    if (skus.length > 0) sources.archivedBundleParts.set(bundleSku, new Set(skus))
  }
  for (const part of parts) {
    const product = partById.get(part.partId)
    if (!product) continue
    sales.push({
      productId: part.partId,
      sku: product.sku,
      productName: product.name,
      categoryName: product.category?.name ?? null,
      supplierNames: supplierNames(product),
      qty: part.qty,
      occurredAt: part.sale.createdAt,
    })
    const bundles = sources.bundleSkusByPart.get(part.partId) ?? new Set<string>()
    bundles.add(part.sale.product.sku)
    sources.bundleSkusByPart.set(part.partId, bundles)
  }
  assertSourceLimit(sales.length, SOURCE_ROW_LIMIT, 'Replenishment velocity source rows')
  return sources
}

async function loadStockLevels(client: ReplenishmentReportClient, filters: StockPositionFilters, productId?: string): Promise<StockLevelRow[]> {
  const levels = await client.stockLevel.findMany({
    where: {
      ...(productId ? { productId } : {}),
      ...(filters.warehouseId ? { warehouseId: filters.warehouseId } : {}),
      product: productWhere(filters),
      // Switch return_condition_check_enabled: quarantine stock is not available, so it neither covers demand nor suppresses a
      // reorder (an empty filter with the switch off).
      ...sellableStockLevelWhere(await readReturnConditionCheckEnabled(client)),
    },
    select: {
      productId: true,
      warehouseId: true,
      quantity: true,
      reservedQty: true,
      warehouse: { select: { code: true, name: true } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as StockLevelRow[]
  assertSourceLimit(levels.length, SOURCE_ROW_LIMIT, 'Replenishment stock-level source rows')
  return levels
}

/**
 * The single-product source rows behind the Reorder Planning demand chart (o3d-s8n.4): the SAME
 * loaders the report uses, narrowed to one product so a drill-down does not scan the catalogue.
 * `windowDays` is the sales-history window ending today (UTC); `arrivals` are the dated open PO
 * quantities exactly as `getReorderReport` feeds them to the stock projection.
 */
export async function loadReorderChartSources(
  filters: StockPositionFilters,
  productId: string,
  windowDays: number,
  options: { deps?: ReplenishmentReportDeps } = {},
): Promise<{
  window: { dateFrom: Date; dateTo: Date; dateToExclusive: Date }
  sales: VelocitySaleInput[]
  availableQty: Prisma.Decimal
  openPoLines: OpenPoLineRow[]
  arrivals: InboundArrival[]
  undatedInboundQty: Prisma.Decimal
}> {
  const client = clientFromDeps(options.deps)
  const window = demandWindow(nowFromDeps(options.deps), windowDays)
  const [{ sales }, stockLevels, openPoLines] = await Promise.all([
    loadVelocityRows(client, filters, window, productId),
    loadStockLevels(client, filters, productId),
    loadOpenPoLines(client, filters, productId),
  ])
  let availableQty = new Prisma.Decimal(0)
  for (const level of stockLevels) {
    availableQty = availableQty.add(toDecimal(level.quantity).sub(toDecimal(level.reservedQty)))
  }
  let undatedInboundQty = new Prisma.Decimal(0)
  for (const line of openPoLines) {
    const qty = line.outstandingQty
    if (qty.gt(0) && !line.po.expectedDelivery) undatedInboundQty = undatedInboundQty.add(qty)
  }
  return {
    window,
    sales,
    availableQty,
    openPoLines,
    arrivals: inboundArrivalsByProduct(openPoLines).get(productId) ?? [],
    undatedInboundQty,
  }
}

/**
 * Stockout-adjusted velocity for the report: ONE aggregate query over the products that sold in the window
 * (only they have a rate to correct) plus a two-query coverage read for the disclosure notices.
 */
async function loadStockoutAdjustedVelocity(
  deps: ReplenishmentReportDeps | undefined,
  filters: StockPositionFilters,
  window: { dateFrom: Date; dateTo: Date },
  velocityInputs: VelocitySaleInput[],
): Promise<{
  rows: ReturnType<typeof calculateStockoutAdjustedVelocity>
  notices: string[]
  refused?: boolean
}> {
  const dateFrom = dateOnly(window.dateFrom)
  const dateTo = dateOnly(window.dateTo)
  const soldProductIds = [...new Set(velocityInputs.map((input) => input.productId))]
  const loadCounts = deps?.loadStockoutDayCounts ?? ((input) => getStockoutDayCounts(input))
  const loadCoverage = deps?.loadSnapshotCoverage ?? ((input) => getSnapshotCoverage(input))
  let counts: Map<string, StockoutDayCount>
  let coverage: SnapshotCoverage
  try {
    ;[counts, coverage] = await Promise.all([
    soldProductIds.length > 0
      ? loadCounts({ productIds: soldProductIds, warehouseId: filters.warehouseId, dateFrom, dateTo })
      : Promise.resolve(new Map<string, StockoutDayCount>()),
    loadCoverage({ dateFrom, dateTo }),
  ])
  } catch (error) {
    if (!isSourceScanTooLargeError(error)) throw error
    // Too many snapshot rows to read: keep demand unadjusted and say so. The report itself still computes.
    return {
      rows: calculateDailyVelocity(velocityInputs, window).map((row) => ({ ...row, stockoutDays: 0, effectiveDays: 0, clamped: false })),
      notices: ['Ignore stockouts is on but there are too many inventory snapshot rows to apply it for these filters, so demand is not adjusted. Narrow the filters (warehouse, category, supplier or a shorter demand window) and try again.'],
      refused: true,
    }
  }
  const stockoutDaysByProduct = new Map([...counts].map(([productId, count]) => [productId, count.stockoutDays]))
  const rows = calculateStockoutAdjustedVelocity(velocityInputs, window, stockoutDaysByProduct)

  const notices = [
    'Ignore stockouts is on: days the product had no on-hand stock (from the daily inventory snapshots) are removed from the demand window before averaging, so demand is units sold / (window days - stockout days). Lost sales are not estimated, and days without a snapshot are not treated as stockouts.',
  ]
  if (coverage.coveredDays < coverage.windowDays) {
    notices.push(
      coverage.firstCoveredDate == null
        ? `Daily inventory snapshots have never run, so none of the ${coverage.windowDays} demand-window days can be checked for stockouts and demand is unchanged.`
        : `Daily inventory snapshots cover ${coverage.coveredDays} of the ${coverage.windowDays} demand-window days (earliest snapshot ${coverage.firstCoveredDate}). The other days are unknown, not in stock, and stay in the average.`,
    )
  }
  const adjusted = rows.filter((row) => row.stockoutDays > 0 && !row.clamped)
  const clamped = rows.filter((row) => row.clamped)
  if (adjusted.length > 0) notices.push(`Demand was raised for ${adjusted.length} product(s) by excluding their stockout days.`)
  if (clamped.length > 0) {
    notices.push(`${clamped.length} product(s) were out of stock for 90% or more of the demand window, so the unadjusted demand was kept: ${clamped.slice(0, 10).map((row) => row.sku).join(', ')}${clamped.length > 10 ? ', ...' : ''}.`)
  }
  return { rows, notices }
}

export async function getReorderReport(
  filters: StockPositionFilters = {},
  options: { paginate?: boolean; deps?: ReplenishmentReportDeps } = {},
): Promise<ReorderReport> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const demandDays = parsePositiveInteger(filters.thresholdDays, DEFAULT_DEMAND_WINDOW_DAYS)
  const targetCoverWeeks = Math.min(
    MAX_TARGET_COVER_WEEKS,
    parsePositiveInteger(filters.targetCoverWeeks, DEFAULT_TARGET_COVER_WEEKS),
  )
  // audit-5f19: by default only show products needing at least one unit reordered.
  // includeZero (the "show all products" toggle / CSV export) keeps every candidate,
  // including those with a zero suggested quantity.
  const includeAll = filters.includeZero === true
  // growth factor on the daily sales rate. Validated here, server-side, whatever the caller
  // sent; 0 (the default) leaves every figure exactly as it was.
  const growth = resolveGrowthPercent(filters.growthPercent)
  const window = demandWindow(generatedAt, demandDays)
  const [products, stockLevels, velocity, openPoLines, latestMoRows, bomItemRows] = await Promise.all([
    client.product.findMany({
      where: productWhere(filters, REORDER_PRODUCT_TYPES),
      select: {
        id: true,
        sku: true,
        name: true,
        type: true,
        stockUnit: true,
        reorderPoint: true,
        reorderQty: true,
        safetyStockQty: true,
        leadTimeDays: true,
        observedLeadTimeDays: true,
        category: { select: { id: true, name: true } },
        preferredSupplierId: true,
        preferredSupplier: { select: { id: true, name: true } },
        supplierProducts: {
          ...(filters.supplierId ? { where: { supplierId: filters.supplierId } } : {}),
          select: {
            supplierId: true,
            supplierSku: true,
            lastUnitCost: true,
            leadTimeDays: true,
            supplier: { select: { name: true } },
          },
          orderBy: [{ lastUnitCost: 'asc' }, { updatedAt: 'desc' }],
        },
      },
      orderBy: { sku: 'asc' },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<ProductPlanningRow[]>,
    loadStockLevels(client, filters),
    loadVelocityRows(client, filters, window),
    loadOpenPoLines(client, filters),
    // Latest production order per BOM product, used both for the "Manufactured
    // by <name>" supplier-column label and as the warehouse fallback when
    // createReorderMOs creates a draft MO. Ordering is per-(outputProductId,
    // createdAt desc) and we keep only the first row seen per product.
    client.productionOrder.findMany({
      select: {
        outputProductId: true,
        warehouseId: true,
        manufacturerId: true,
        manufacturer: { select: { name: true } },
        outputProduct: { select: { type: true } },
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }],
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<Array<{
      outputProductId: string
      warehouseId: string
      manufacturerId: string | null
      manufacturer: { name: string } | null
      outputProduct: { type: ProductType }
      createdAt: Date
    }>>,
    // BOM-item rows of every active CLAIMED recipe whose parent is BOM-typed.
    // The map built from these drives component-demand expansion: when a BOM
    // parent needs N units, each of its components needs N × bomItem.qty more
    // on top of its own direct (sales-driven) demand. Only the recipe the
    // product CLAIMS (boms.productId = parent) is counted: a second active Bom
    // listing the same parent is a stray duplicate and must not double demand.
    client.bomItem.findMany({
      where: { bom: { active: true, ...CLAIMED_BOM_WHERE }, parentProduct: { type: ProductType.BOM } },
      select: {
        parentProductId: true,
        componentProductId: true,
        qty: true,
        bom: { select: CLAIMED_BOM_SELECT },
      },
    }) as Promise<Array<{
      parentProductId: string
      componentProductId: string
      qty: DecimalInput
      bom: { productId: string | null }
    }>>,
  ])
  assertSourceLimit(products.length, SOURCE_ROW_LIMIT, 'Replenishment product source rows')
  const velocityInputs = velocity.sales

  // Bundles that are on sale, and those a BOM recipe lists as a component. None gets a row; the first are named when their
  // recipe cannot be used, the second are replaced by their parts in that recipe.
  const bomComponentIds = [...new Set(claimedBomItems(bomItemRows).map((item) => item.componentProductId))]
  const bundles = (await client.product.findMany({
    where: {
      type: ProductType.KIT,
      AND: [{ OR: [{ lifecycleStatus: { in: REORDER_ELIGIBLE_PRODUCT_STATUSES } }, { id: { in: bomComponentIds } }] }],
    },
    select: { id: true, sku: true, type: true },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Array<{ id: string; sku: string; type: ProductType }>).filter((bundle) => bundle.type === ProductType.KIT)
  assertSourceLimit(bundles.length, SOURCE_ROW_LIMIT, 'Replenishment bundle source rows')
  const { recipes: bundleRecipes } = await loadBundleRecipes(bundleClient(client), bundles.map((bundle) => bundle.id))
  const unplannedBundles = new Map(velocity.unsplitBundles)
  for (const bundle of bundles) {
    const problem = bundleRecipes.get(bundle.id)?.problem
    if (problem) unplannedBundles.set(bundle.id, { sku: bundle.sku, problem })
  }

  const availableByProduct = new Map<string, Prisma.Decimal>()
  for (const level of stockLevels) {
    addToMap(availableByProduct, level.productId, toDecimal(level.quantity).sub(toDecimal(level.reservedQty)))
  }
  const warehouseBreakdown = availabilityBreakdownByProduct(stockLevels)
  const inboundByProduct = inboundOpenPoByProduct(openPoLines)
  const inboundArrivals = inboundArrivalsByProduct(openPoLines)
  const undatedInboundIds = undatedInboundProductIds(openPoLines)
  let undatedInboundRows = 0
  let lateInboundRows = 0
  // ignoreStockouts: days the product had no on-hand stock (per the daily inventory snapshots, covered
  // days only) leave the demand denominator. Off by default; off runs calculateDailyVelocity untouched.
  let stockoutNotices: string[] = []
  let velocityRows: Array<ReturnType<typeof calculateDailyVelocity>[number] & { stockoutDays?: number; effectiveDays?: number; clamped?: boolean }>
  if (filters.ignoreStockouts === true && demandDays > MAX_STOCKOUT_WINDOW_DAYS) {
    // The day-count query is bounded by the snapshot rows in the window; refuse an unbounded window rather
    // than scan years of snapshots. Demand stays unadjusted and the report says so.
    velocityRows = calculateDailyVelocity(velocityInputs, window)
    stockoutNotices = [`Ignore stockouts is on but the ${demandDays}-day demand window is longer than the ${MAX_STOCKOUT_WINDOW_DAYS} days it can check, so demand is not adjusted. Use a window of ${MAX_STOCKOUT_WINDOW_DAYS} days or fewer.`]
  } else if (filters.ignoreStockouts === true) {
    const adjusted = await loadStockoutAdjustedVelocity(options.deps, filters, window, velocityInputs)
    velocityRows = adjusted.rows
    stockoutNotices = adjusted.notices
  } else {
    velocityRows = calculateDailyVelocity(velocityInputs, window)
  }
  const velocityByProduct = new Map(velocityRows.map((row) => [row.productId, row]))
  const defaultLeadTimeSkus: string[] = []
  const derivedLeadTimeSkus: string[] = []

  // audit-ojp5: smarter lead-time default for products with no manual override and
  // no observed P95 (no PO history). Instead of jumping straight to the flat
  // DEFAULT_LEAD_TIME_DAYS, fall back to the MEDIAN observed lead time of the
  // product's supplier, then its category, derived from the catalogue rows already
  // loaded for this report. So a brand-new SKU inherits a realistic lead time from
  // its peers and can surface in the report, instead of always assuming 14 days.
  // (Computed from the loaded candidate set — no extra query; under a supplier/
  // category filter the medians are naturally scoped to that supplier/category.)
  const observedBySupplier = new Map<string, number[]>()
  const observedByCategory = new Map<string, number[]>()
  for (const product of products) {
    if (product.observedLeadTimeDays == null) continue
    const observed = product.observedLeadTimeDays
    for (const sp of product.supplierProducts) {
      const list = observedBySupplier.get(sp.supplierId) ?? []
      list.push(observed)
      observedBySupplier.set(sp.supplierId, list)
    }
    const categoryId = product.category?.id
    if (categoryId) {
      const list = observedByCategory.get(categoryId) ?? []
      list.push(observed)
      observedByCategory.set(categoryId, list)
    }
  }
  const supplierMedianLeadTime = new Map([...observedBySupplier].map(([k, v]) => [k, medianLeadTimeDays(v)!]))
  const categoryMedianLeadTime = new Map([...observedByCategory].map(([k, v]) => [k, medianLeadTimeDays(v)!]))

  // audit-dxcz: rank products by total units dispatched in the demand window, then
  // split into A/B/C with computeAbcByVolume. Reuses the velocity rows already loaded
  // above — no extra query, so the report's source-row limits still bound the work.
  const unitsByProduct = new Map<string, Prisma.Decimal>()
  for (const input of velocityInputs) {
    addToMap(unitsByProduct, input.productId, toDecimal(input.qty))
  }
  const abcByProduct = computeAbcByVolume(unitsByProduct)

  // Latest production order per product (most recent createdAt). Used to
  // derive the manufacturer label for BOM rows and as the warehouse fallback
  // when createReorderMOs creates a draft MO. Picked off the pre-sorted
  // findMany result so the first row seen per outputProductId wins.
  const latestMoByProduct = new Map<string, { manufacturerName: string | null; warehouseId: string }>()
  for (const row of latestMoRows) {
    if (!latestMoByProduct.has(row.outputProductId)) {
      latestMoByProduct.set(row.outputProductId, {
        manufacturerName: row.manufacturer?.name ?? null,
        warehouseId: row.warehouseId,
      })
    }
  }
  // BOM-item rows keyed by parent (the BOM-typed finished good). When that
  // parent needs replenishment we walk its items to add component demand.
  const bomItemsByParent = new Map<string, Array<{ componentProductId: string; qty: Prisma.Decimal }>>()
  // A bundle listed as a component stands for its parts (a bundle with no usable recipe stands for none, and is named).
  const bundlesByBomPart = new Map<string, Set<string>>()
  const bundleSkuById = new Map(bundles.map((bundle) => [bundle.id, bundle.sku]))
  for (const item of claimedBomItems(bomItemRows)) {
    const list = bomItemsByParent.get(item.parentProductId) ?? []
    const bundle = bundleRecipes.get(item.componentProductId)
    if (bundle) {
      const bundleSku = bundleSkuById.get(item.componentProductId) ?? item.componentProductId
      for (const part of bundle.parts) {
        list.push({ componentProductId: part.productId, qty: toDecimal(item.qty).mul(part.qty) })
        const key = `${item.parentProductId}|${part.productId}`
        bundlesByBomPart.set(key, (bundlesByBomPart.get(key) ?? new Set()).add(bundleSku))
      }
    } else {
      list.push({ componentProductId: item.componentProductId, qty: toDecimal(item.qty) })
    }
    bomItemsByParent.set(item.parentProductId, list)
  }

  type Candidate = {
    product: ProductPlanningRow
    displaySupplier: { id: string; name: string; sku: string | null } | null
    availableQty: Prisma.Decimal
    inboundOpenPoQty: Prisma.Decimal
    projectedAvailableQty: Prisma.Decimal
    averageDailyDemand: Prisma.Decimal
    stockoutAdjustment?: ReorderReportRow['stockoutAdjustment']
    leadTimeDays: number
    safetyStockQty: Prisma.Decimal
    /** Reorder point before BOM-driven demand is folded in. */
    baseReorderPoint: Prisma.Decimal
    configuredReorderQty: Prisma.Decimal | null
    /** Weeks-of-supply cover (targetCoverWeeks × 7 × avgDailyDemand) added on top
     * of the reorder point to form the order-up-to level. */
    targetCoverQty: Prisma.Decimal
    abcClass: ReorderReportRow['abcClass']
    thresholdOverrides: ReorderThresholdField[]
  }
  // Per-warehouse thresholds apply when the report is scoped to ONE warehouse: that warehouse's StockLevel
  // override, else the Product value. The unscoped report is a consolidated, product-level view (stock is summed
  // over every warehouse), so it keeps the Product thresholds. Overrides it does not apply are counted in a notice.
  const overrideByProduct = filters.warehouseId
    ? await loadWarehouseThresholdOverrides(client, filters.warehouseId, products.map((p) => p.id))
    : new Map<string, ThresholdOverrideRow>()
  const productsWithUnappliedOverrides = filters.warehouseId ? 0 : await countProductsWithThresholdOverrides(client, filters)
  const candidatesByProductId = new Map<string, Candidate>()
  for (const product of products) {
    const thresholds = resolveReorderThresholds(product, overrideByProduct.get(product.id))
    const configuredReorderQty = thresholds.reorderQty
    // reorderQty <= 0 used to be an immediate opt-out, but raw materials that
    // are pure components often never have one set. We still want them to
    // appear when a BOM parent drives demand into them, so the actual drop
    // happens in phase 2 once we know whether componentDemand fired.
    const preferredCatalog = product.preferredSupplierId
      ? product.supplierProducts.find((supplierProduct) => supplierProduct.supplierId === product.preferredSupplierId)
      : null
    const supplier = preferredCatalog ?? product.supplierProducts[0] ?? null
    const displaySupplier = supplier
      ? { id: supplier.supplierId, name: supplier.supplier.name, sku: supplier.supplierSku }
      : product.preferredSupplier
      ? { id: product.preferredSupplier.id, name: product.preferredSupplier.name, sku: null }
      : null
    const availableQty = availableByProduct.get(product.id) ?? new Prisma.Decimal(0)
    const inboundOpenPoQty = inboundByProduct.get(product.id) ?? new Prisma.Decimal(0)
    const projectedAvailableQty = availableQty.add(inboundOpenPoQty)
    const velocityRow = velocityByProduct.get(product.id)
    // Growth scales the rate BEFORE anything is derived from it (cover quantity, reorder point, suggestion,
    // BOM component demand, timing), so every figure on the row agrees.
    const averageDailyDemand = applyGrowth(toDecimal(velocityRow?.dailyQtyVelocity ?? 0), growth)
    // Product-level effective lead time. Precedence:
    //   1. manual override (Product.leadTimeDays)
    //   2. auto P95 from PO receipts (Product.observedLeadTimeDays, cron-maintained)
    //   3. smarter default for no-history products: supplier median, then category
    //      median, of observed lead times (audit-ojp5)
    //   4. flat DEFAULT_LEAD_TIME_DAYS as the final floor
    let leadTimeDays = product.leadTimeDays ?? product.observedLeadTimeDays ?? null
    if (leadTimeDays == null) {
      const supplierId = product.preferredSupplierId ?? product.supplierProducts[0]?.supplierId ?? null
      const supplierMedian = supplierId ? supplierMedianLeadTime.get(supplierId) ?? null : null
      const categoryMedian = product.category?.id ? categoryMedianLeadTime.get(product.category.id) ?? null : null
      const derived = supplierMedian ?? categoryMedian
      if (derived != null) {
        leadTimeDays = derived
        derivedLeadTimeSkus.push(product.sku)
      } else {
        leadTimeDays = DEFAULT_LEAD_TIME_DAYS
        defaultLeadTimeSkus.push(product.sku)
      }
    }
    const safetyStockQty = thresholds.safetyStockQty ?? new Prisma.Decimal(0)
    const demandDuringLeadTime = averageDailyDemand.mul(leadTimeDays)
    const computedReorderPoint = demandDuringLeadTime.add(safetyStockQty)
    const baseReorderPoint = thresholds.reorderPoint ?? computedReorderPoint
    const targetCoverQty = averageDailyDemand.mul(new Prisma.Decimal(targetCoverWeeks).mul(7))
    const abcClass = abcByProduct.get(product.id) ?? 'C'
    candidatesByProductId.set(product.id, {
      product,
      displaySupplier,
      availableQty,
      inboundOpenPoQty,
      projectedAvailableQty,
      averageDailyDemand,
      ...(velocityRow && velocityRow.stockoutDays !== undefined && (velocityRow.stockoutDays > 0 || velocityRow.clamped)
        ? { stockoutAdjustment: { stockoutDays: velocityRow.stockoutDays, effectiveDays: velocityRow.effectiveDays ?? 0, clamped: velocityRow.clamped === true } }
        : {}),
      leadTimeDays,
      safetyStockQty,
      baseReorderPoint,
      configuredReorderQty,
      targetCoverQty,
      abcClass,
      thresholdOverrides: thresholds.overridden,
    })
  }

  // Phase 1: for every BOM candidate that itself needs replenishment, derive
  // the additional demand its components inherit (suggestedReorderQty × bomItem.qty).
  //
  // Multi-level BOMs: a BOM's component can itself be a BOM, so demand must
  // cascade down. We process BOM candidates TOP-DOWN in topological order
  // (a parent BOM before any component BOM it drives) so that when we explode a
  // component BOM, the demand inherited from its parent(s) is already folded into
  // its reorder point — otherwise nested sub-components are understated. Ties
  // break by SKU for deterministic accumulation; any cycle remnant (BOMs should
  // be acyclic) is appended in SKU order so it's still processed once.
  const componentDemand = new Map<string, Prisma.Decimal>()
  const unplannedBomSkus: string[] = []
  const componentNeededFor = new Map<string, string[]>()
  const orderedCandidates = [...candidatesByProductId.values()].sort((a, b) => a.product.sku.localeCompare(b.product.sku))

  const bomCandidateIds = new Set(
    orderedCandidates.filter((c) => c.product.type === ProductType.BOM).map((c) => c.product.id),
  )
  // Adjacency (parent BOM → component BOMs) + in-degrees for a topological sort.
  const childBomsByParent = new Map<string, string[]>()
  const indegree = new Map<string, number>()
  for (const id of bomCandidateIds) indegree.set(id, 0)
  for (const parentId of bomCandidateIds) {
    const childBoms = [
      ...new Set(
        (bomItemsByParent.get(parentId) ?? [])
          .map((item) => item.componentProductId)
          .filter((cid) => bomCandidateIds.has(cid)),
      ),
    ]
    childBomsByParent.set(parentId, childBoms)
    for (const cid of childBoms) indegree.set(cid, (indegree.get(cid) ?? 0) + 1)
  }
  // Kahn topological order over BOM candidates (parents before components).
  const bomCandidateById = new Map(orderedCandidates.filter((c) => bomCandidateIds.has(c.product.id)).map((c) => [c.product.id, c]))
  const ready = orderedCandidates.filter((c) => bomCandidateIds.has(c.product.id) && (indegree.get(c.product.id) ?? 0) === 0).map((c) => c.product.id)
  const topoOrder: string[] = []
  const placed = new Set<string>()
  while (ready.length > 0) {
    const id = ready.shift()!
    if (placed.has(id)) continue
    placed.add(id)
    topoOrder.push(id)
    const children = (childBomsByParent.get(id) ?? []).slice().sort((a, b) =>
      (bomCandidateById.get(a)?.product.sku ?? '').localeCompare(bomCandidateById.get(b)?.product.sku ?? ''),
    )
    for (const cid of children) {
      indegree.set(cid, (indegree.get(cid) ?? 0) - 1)
      if ((indegree.get(cid) ?? 0) === 0) ready.push(cid)
    }
  }
  // Defensive: append any BOM not reached (cycle) so it's still exploded once.
  for (const c of orderedCandidates) {
    if (bomCandidateIds.has(c.product.id) && !placed.has(c.product.id)) topoOrder.push(c.product.id)
  }

  for (const productId of topoOrder) {
    const candidate = bomCandidateById.get(productId)
    if (!candidate) continue
    // Fold demand inherited from parent BOM(s) into this BOM's reorder point
    // BEFORE computing how many to build, so a sub-assembly driven by a parent
    // explodes the right quantity to ITS components. Ceil to whole units so
    // component demand matches the integer build quantity the parent row / a
    // draft MO would create.
    const inheritedDemand = componentDemand.get(productId) ?? new Prisma.Decimal(0)
    const ownSuggested = ceilInteger(suggestedOrderUpToQty(
      candidate.baseReorderPoint.add(inheritedDemand),
      candidate.projectedAvailableQty,
      candidate.targetCoverQty,
      candidate.configuredReorderQty,
    ))
    if (ownSuggested.lte(0)) continue
    const bomItems = bomItemsByParent.get(productId) ?? []
    // A BOM product that needs building but has no CLAIMED active recipe (its only Bom may be a legacy
    // unclaimed one) contributes no component demand. Say so instead of dropping it silently.
    if (!bomItemsByParent.has(productId)) unplannedBomSkus.push(candidate.product.sku)
    for (const item of bomItems) {
      const extra = ownSuggested.mul(item.qty)
      const existing = componentDemand.get(item.componentProductId) ?? new Prisma.Decimal(0)
      componentDemand.set(item.componentProductId, existing.add(extra))
      const tags = componentNeededFor.get(item.componentProductId) ?? []
      tags.push(`BOM ${candidate.product.sku}`)
      for (const bundleSku of bundlesByBomPart.get(`${productId}|${item.componentProductId}`) ?? []) tags.push(`Bundle ${bundleSku}`)
      componentNeededFor.set(item.componentProductId, tags)
    }
  }

  // Phase 2: build the final rows, folding any BOM-driven demand into the
  // candidate's reorder point and (re)computing the suggested quantity and
  // urgency band. Filter products that still don't need replenishment.
  const rows: ReorderReportRow[] = []
  for (const candidate of candidatesByProductId.values()) {
    const extraDemand = componentDemand.get(candidate.product.id) ?? new Prisma.Decimal(0)
    // Opt-out: reorderQty <= 0 means the operator explicitly told us not to
    // replenish this product, UNLESS a BOM parent is now driving demand into
    // it. In that case we still surface the shortfall so the operator can
    // act, even though no direct reorder cadence was configured.
    if (candidate.configuredReorderQty?.lte(0) && extraDemand.lte(0)) continue
    const reorderPoint = candidate.baseReorderPoint.add(extraDemand)
    // Round the order quantity UP to whole units — you can't order a fraction, and
    // it must cover the need. This integer drives the row, the totals, the "needs
    // reorder" filter, the sort, and downstream draft-PO creation.
    const suggestedReorderQty = ceilInteger(suggestedOrderUpToQty(
      reorderPoint,
      candidate.projectedAvailableQty,
      candidate.targetCoverQty,
      candidate.configuredReorderQty,
    ))
    // Date-domain restatement of the reorder point (see reorder-timing.ts). Opening stock is the
    // warehouse-scoped available quantity; inbound POs are stepped in on their expected delivery.
    // Rows are never dropped here: every edge case keeps the row with a timing basis.
    const timing = projectStockPosition({
      asOf: generatedAt,
      openingQty: candidate.availableQty,
      averageDailyDemand: candidate.averageDailyDemand,
      safetyStockQty: candidate.safetyStockQty,
      leadTimeDays: candidate.leadTimeDays,
      inbound: inboundArrivals.get(candidate.product.id) ?? [],
    })

    // Timing says action is needed even though the quantity is 0 (o3d-s8n.2): the PO date has passed, or
    // the stock is short today while a late PO is the only cover. Such rows stay in the default view.
    // The late PO is NOT netted out of the suggestion (it is on order, only late; re-ordering it would
    // double-buy), so the quantity may be 0 and no draft is generated: chase or cancel the late PO.
    const hasLatePo = timing.lateInboundQty.gt(0)
    const shortToday = timing.basis === 'already_below'
      || (timing.latestPoDate != null && timing.latestPoDate <= dateOnly(generatedAt))
    const needsAttention = timing.latestPoOverdue || (hasLatePo && shortToday)
    // Default view shows only products needing at least one unit (or needing attention, above); the
    // show-all toggle / CSV export (includeAll) keeps zero-reorder products too.
    if (!includeAll && suggestedReorderQty.lt(1) && !needsAttention) continue
    const baseUrgency: ReorderReportRow['urgency'] = candidate.projectedAvailableQty.lte(0)
      ? 'critical'
      : candidate.projectedAvailableQty.lte(reorderPoint)
        ? 'reorder'
        : 'watch'
    // An overdue PO date is urgent whatever the quantity says.
    const urgency: ReorderReportRow['urgency'] = timing.latestPoOverdue && baseUrgency === 'watch' ? 'reorder' : baseUrgency
    const reorderNote: string | null = suggestedReorderQty.lt(1) && needsAttention
      ? (hasLatePo
        ? 'Covered by a late PO: chase the supplier. IMS does not re-order stock already on order.'
        : 'Overdue, but dated inbound POs cover the quantity: check they will arrive in time.')
      : null
    if (undatedInboundIds.has(candidate.product.id)) undatedInboundRows += 1
    if (hasLatePo) lateInboundRows += 1

    // Supplier-column label policy: BOM rows surface manufacturer info from
    // the latest ProductionOrder; everything else shows the resolved supplier.
    const isBom = candidate.product.type === ProductType.BOM
    const mfg = isBom ? latestMoByProduct.get(candidate.product.id) : undefined
    const supplierName = isBom
      ? (mfg?.manufacturerName ? `Manufactured by ${mfg.manufacturerName}` : 'Manufactured in-house')
      : candidate.displaySupplier?.name ?? null
    const supplierId = isBom ? null : candidate.displaySupplier?.id ?? null
    const supplierSku = isBom ? null : candidate.displaySupplier?.sku ?? null

    // neededFor explains why this product is in the report. Direct sales
    // appears when there is any sales-driven daily demand; BOM tags come
    // from componentNeededFor (built above, may be empty for finished goods).
    const neededFor: string[] = []
    const soldInBundles = velocity.bundleSkusByPart.get(candidate.product.id)
    if (candidate.averageDailyDemand.gt(0) && (velocity.directProductIds.has(candidate.product.id) || !soldInBundles)) neededFor.push('Direct sales')
    if (candidate.averageDailyDemand.gt(0) && soldInBundles) neededFor.push(...[...soldInBundles].sort().map((sku) => `Bundle ${sku}`))
    const bomTags = componentNeededFor.get(candidate.product.id)
    if (bomTags) {
      // Stable-sort + dedupe so the column is deterministic across runs.
      const uniqueBoms = [...new Set(bomTags)].sort().filter((tag) => !neededFor.includes(tag))
      neededFor.push(...uniqueBoms)
    }
    // If neither direct sales nor BOM demand drives this row we still tag it
    // ("Stock policy") so the column never renders empty when a row is shown.
    if (neededFor.length === 0) neededFor.push('Stock policy')

    rows.push({
      productId: candidate.product.id,
      sku: candidate.product.sku,
      productName: candidate.product.name,
      productType: candidate.product.type,
      categoryName: candidate.product.category?.name ?? null,
      supplierId,
      supplierName,
      supplierSku,
      supplierOptions: isBom
        ? []
        : candidate.product.supplierProducts.map((sp) => ({
          supplierId: sp.supplierId,
          supplierName: sp.supplier.name,
          supplierSku: sp.supplierSku,
        })),
      stockUnit: candidate.product.stockUnit,
      availableQty: integerQuantityString(candidate.availableQty),
      warehouseAvailabilityBreakdown: warehouseBreakdown.get(candidate.product.id) ?? '',
      inboundOpenPoQty: integerQuantityString(candidate.inboundOpenPoQty),
      // Daily demand is a rate, not a stock quantity — keep its fractional precision.
      averageDailyDemand: quantityString(candidate.averageDailyDemand),
      ...(candidate.stockoutAdjustment ? { stockoutAdjustment: candidate.stockoutAdjustment } : {}),
      leadTimeDays: candidate.leadTimeDays,
      safetyStockQty: integerQuantityString(candidate.safetyStockQty),
      reorderPoint: integerQuantityString(reorderPoint),
      thresholdOverrides: candidate.thresholdOverrides,
      configuredReorderQty: integerQuantityString(candidate.configuredReorderQty ?? 0),
      suggestedReorderQty: suggestedReorderQty.toString(),
      abcClass: candidate.abcClass,
      urgency,
      requiredReceiptDate: timing.requiredReceiptDate,
      latestPoDate: timing.latestPoDate,
      latestPoOverdue: timing.latestPoOverdue,
      timingBasis: timing.basis,
      lateInboundQty: integerQuantityString(timing.lateInboundQty),
      lateInboundDueDate: timing.lateInboundEarliestDate,
      reorderNote,
      firstShortageDate: timing.firstShortageDate,
      neededFor,
    })
  }

  // audit-00o7: reorder-only filters (ABC class / urgency / text search) brought
  // over from the retired forecast page. Applied BEFORE sort/totals/pagination so
  // the summary cards, row count, pagination, and CSV all reflect the filtered set.
  const searchQuery = filters.search?.trim().toLowerCase()
  const displayRows = rows.filter((row) => {
    if (filters.abcClass && row.abcClass !== filters.abcClass) return false
    if (filters.urgency && row.urgency !== filters.urgency) return false
    if (searchQuery) {
      const haystack = `${row.sku} ${row.productName} ${row.supplierName ?? ''}`.toLowerCase()
      if (!haystack.includes(searchQuery)) return false
    }
    return true
  })

  // audit-5f19: highest suggested reorder quantity first so the products needing the
  // most reordering surface at the top; ties fall back to urgency then SKU.
  displayRows.sort((a, b) => {
    const urgencyOrder = { critical: 0, reorder: 1, watch: 2 }
    return toDecimal(b.suggestedReorderQty).cmp(toDecimal(a.suggestedReorderQty))
      || urgencyOrder[a.urgency] - urgencyOrder[b.urgency]
      || a.sku.localeCompare(b.sku)
  })
  const totals = displayRows.reduce(
    (total, row) => ({
      availableQty: total.availableQty.add(row.availableQty),
      inboundOpenPoQty: total.inboundOpenPoQty.add(row.inboundOpenPoQty),
      suggestedReorderQty: total.suggestedReorderQty.add(row.suggestedReorderQty),
    }),
    { availableQty: new Prisma.Decimal(0), inboundOpenPoQty: new Prisma.Decimal(0), suggestedReorderQty: new Prisma.Decimal(0) },
  )
  const pageSize = clampPageSize(filters.pageSize)
  const paged = paginate(displayRows, filters.page, pageSize, options.paginate !== false)
  if (filters.includeForecastMoney === true && paged.rows.length > 0) {
    const baseCurrency = options.deps?.baseCurrency ?? await getBaseCurrencyCode()
    const inputs = await (options.deps?.loadForecastMoneyInputs ?? defaultLoadForecastMoneyInputs)(paged.rows.map((row) => row.productId))
    for (const row of paged.rows) {
      const forecastQty = candidatesByProductId.get(row.productId)?.targetCoverQty ?? new Prisma.Decimal(0)
      const input = inputs.get(row.productId)
      const money = computeForecastMoney({
        forecastQty,
        salesPrice: input?.salesPrice ?? null,
        salesPriceTaxInclusive: input?.salesPriceTaxInclusive ?? false,
        salesVatRate: input?.salesVatRate ?? null,
        unitCostBase: input?.unitCostBase ?? null,
        baseCurrency,
      })
      row.forecastQty = integerQuantityString(forecastQty)
      row.forecastSales = money.forecastSales
      row.forecastMargin = money.forecastMargin
      row.forecastSalesUnavailable = money.forecastSalesUnavailable
      row.forecastMarginUnavailable = money.forecastMarginUnavailable
    }
  }
  return {
    generatedAt: generatedAt.toISOString(),
    demandWindowDateFrom: dateOnly(window.dateFrom),
    demandWindowDateTo: dateOnly(window.dateTo),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      availableQty: integerQuantityString(totals.availableQty),
      inboundOpenPoQty: integerQuantityString(totals.inboundOpenPoQty),
      suggestedReorderQty: integerQuantityString(totals.suggestedReorderQty),
    },
    notices: [
      `Demand velocity uses SALE_DISPATCH movements from ${dateOnly(window.dateFrom)} to ${dateOnly(window.dateTo)}; returns are not netted.`,
      ...(velocity.bundleSkusByPart.size > 0 ? [BUNDLE_SPLIT_NOTICE] : []),
      ...[unplannedBundleNotice([...unplannedBundles.values()]), archivedBundlePartNotice(velocity.archivedBundleParts)].filter((notice) => notice !== null),
      'Lead time uses the product manual override first, the auto P95 derived from PO receipts (Product.observedLeadTimeDays) second, then for products with no history the median observed lead time of their supplier (then category), and the flat 14-day default only when none of those exist.',
      'Suggested reorder quantity only applies the configured reorder quantity when projected available stock is below the reorder point; a configured reorderQty of 0 opts the SKU out of auto-reorder suggestions.',
      'ABC class is computed by demand volume over the window above (Pareto: top 80% of units = A, next 15% = B, remainder including no-movement = C), not the stored product field.',
      'When a product has multiple supplier-product rows, Reorder Planning chooses the lowest lastUnitCost supplier row as the default suggestion source.',
      'Required receipt is the day projected available stock falls to safety stock (to zero when safety stock is 0): current available, less daily demand, plus each open PO on its expected delivery date (POs already past due are left out and flagged as late). Latest PO date is that day minus the lead time; it is the same statement as the reorder point, in dates. BOM-driven component demand and a manually set reorder point change the reorder point but not these dates.',
      ...stockoutNotices,
      ...(growth.percent !== 0 ? [`Growth factor ${formatGrowthPercent(growth.percent)} is applied: the calculated daily demand is multiplied by ${growth.factor.toFixed()} before the reorder point, suggested quantity, dates and forecast figures are derived. It is a planning assumption for this view, not a recorded sales figure.`] : []),
      ...(growth.notice ? [growth.notice] : []),
      ...(filters.includeForecastMoney === true ? [`Forecast sales and forecast margin are forward-looking estimates, not booked sales: forecast quantity (daily demand x ${targetCoverWeeks} weeks of supply) at the product's list price ex-VAT, less current unit cost (open cost layers, else the latest layer). Margin is unavailable where a product has no cost layers or no usable list price.`] : []),
      'Reorder point, safety stock and reorder quantity use the selected warehouse\'s own override when one is set on the product (Inventory > product > Reorder thresholds by warehouse), otherwise the Product value. The all-warehouses view is consolidated and always uses the Product values.',
      ...(productsWithUnappliedOverrides > 0 ? [`${productsWithUnappliedOverrides} product(s) have a per-warehouse threshold override that this all-warehouses view does not apply. Filter by warehouse to plan against it.`] : []),
      ...(lateInboundRows > 0 ? [`${lateInboundRows} row(s) have open PO quantity past its expected delivery date (late POs). That stock is not yet received, so it is left out of Required receipt, Latest PO date and Overdue and shown separately as a Late PO badge.`] : []),
      ...(undatedInboundRows > 0 ? [`${undatedInboundRows} row(s) have open PO quantity with no expected delivery date. Those quantities are counted in Inbound PO but excluded from the dates, because an unknown arrival cannot rescue a run-out date.`] : []),
      ...(unplannedBomSkus.length > 0 ? [`No claimed recipe: component demand not planned for ${unplannedBomSkus.length} BOM product(s) that need building: ${unplannedBomSkus.slice(0, 10).join(', ')}${unplannedBomSkus.length > 10 ? ', ...' : ''}. Import or claim a recipe for them.`] : []),
      ...(derivedLeadTimeSkus.length > 0 ? [`Supplier/category median lead time used for ${derivedLeadTimeSkus.length} SKU(s) with no configured or observed lead time of their own: ${derivedLeadTimeSkus.slice(0, 10).join(', ')}${derivedLeadTimeSkus.length > 10 ? ', ...' : ''}.`] : []),
      ...(defaultLeadTimeSkus.length > 0 ? [`Default ${DEFAULT_LEAD_TIME_DAYS}-day lead time used for ${defaultLeadTimeSkus.length} SKU(s) with no configured/observed lead time and no supplier or category peers to derive one from: ${defaultLeadTimeSkus.slice(0, 10).join(', ')}${defaultLeadTimeSkus.length > 10 ? ', ...' : ''}.`] : []),
    ],
  }
}

export async function getBackorderDemandReport(
  filters: StockPositionFilters = {},
  options: { paginate?: boolean; deps?: ReplenishmentReportDeps } = {},
): Promise<BackorderDemandReport> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const [lines, openPoLines] = await Promise.all([
    client.salesOrderLine.findMany({
      where: {
        productId: { not: null },
        order: { status: { in: ACTIVE_SALES_ORDER_STATUSES }, refundStatus: { not: 'FULL' } },
        product: productWhere(filters),
      },
      select: {
        id: true,
        orderId: true,
        productId: true,
        sku: true,
        description: true,
        qty: true,
        // o3d-kouj: replenishment demand for a kit's components is only right in the units the
        // order's allocation rows are denominated in — the recipe it was allocated from.
        fulfillmentRequirements: true,
        order: { select: { orderNumber: true, createdAt: true, expectedDelivery: true, status: true } },
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            type: true,
            stockUnit: true,
            category: { select: { id: true, name: true } },
            supplierProducts: {
              ...(filters.supplierId ? { where: { supplierId: filters.supplierId } } : {}),
              select: { supplier: { select: { name: true } } },
            },
          },
        },
      },
      orderBy: [{ order: { createdAt: 'asc' } }, { id: 'asc' }],
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<BackorderSalesLineRow[]>,
    loadOpenPoLines(client, filters),
  ])
  assertSourceLimit(lines.length, SOURCE_ROW_LIMIT, 'Backorder demand source rows')
  const lineIds = new Set(lines.map((line) => line.id))
  const [allocations, shipmentLines] = lineIds.size === 0
    ? [[], []] as [AllocationRow[], ShipmentLineRow[]]
    : await Promise.all([
      client.orderAllocation.findMany({
        where: { lineId: { in: [...lineIds] } },
        // o3d-4kfh r3: productId + warehouseId, because both are load-bearing. The product is what
        // makes a COMPONENT row convertible into parent-line units; the warehouse is the grain a
        // shipment line is attributable to the allocation row it commits.
        select: { lineId: true, productId: true, warehouseId: true, qty: true },
        take: SOURCE_ROW_LIMIT + 1,
      }) as Promise<AllocationRow[]>,
      client.shipmentLine.findMany({
        where: { lineId: { in: [...lineIds] } },
        select: { lineId: true, productId: true, qty: true, shipment: { select: { status: true, warehouseId: true } } },
        take: SOURCE_ROW_LIMIT + 1,
      }) as Promise<ShipmentLineRow[]>,
    ])
  assertSourceLimit(Math.max(allocations.length, shipmentLines.length), SOURCE_ROW_LIMIT, 'Backorder coverage source rows')

  // o3d-4kfh r3: ALLOCATION AND SHIPMENT ROWS ARE LEAF-COMPONENT QUANTITIES; THE LINE IS IN PARENT
  // UNITS. Summing them by line and comparing against `line.qty` silently compares two different
  // units of measure. For a 10-kit line of 2xA + 1xB, a five-kit shipment contributes 15 component
  // units, which `Prisma.Decimal.min(orderedQty, ...)` then clamped to 10 — so the report claimed
  // all ten kits were committed and hid a genuine five-kit backorder, suppressing replenishment
  // demand for exactly the component-limited kits this report exists to surface.
  //
  // Converted through the same fulfillment-requirement graph the allocator and `backorder-report`
  // use: coverage is min over components of qty/factor, i.e. how many WHOLE parent units the rows
  // add up to. Non-kit lines are a single self-requirement of factor 1, so their arithmetic is
  // unchanged.
  const graph = await loadFulfillmentProductGraph(
    client as unknown as Parameters<typeof loadFulfillmentProductGraph>[0],
    [...new Set(lines.map((line) => line.productId).filter((id): id is string => !!id))],
  )
  const requirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
  for (const line of lines) {
    if (!line.productId) continue
    requirementsByLine.set(line.id, lineFulfillmentRequirements(line, graph))
  }

  const committedShipmentLines = shipmentLines.filter((shipmentLine) => (
    lineIds.has(shipmentLine.lineId) && shipmentLine.shipment.status !== 'PENDING'
  ))
  const committedByLine = calculateDecimalCoverageByLine(requirementsByLine, committedShipmentLines)
  // The rows retain their commitments (the contract in allocation-service.ts), and demand below is
  // already net of them — so they are netted off HERE, at the (line, warehouse, product) grain the
  // two tables share, before being converted to parent units.
  const committedByAllocationScope = new Map<string, Prisma.Decimal>()
  for (const shipmentLine of committedShipmentLines) {
    const key = `${shipmentLine.lineId}|${shipmentLine.shipment.warehouseId}|${shipmentLine.productId}`
    committedByAllocationScope.set(
      key,
      (committedByAllocationScope.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(shipmentLine.qty)),
    )
  }
  const openAllocations = allocations
    .filter((allocation) => lineIds.has(allocation.lineId))
    .map((allocation) => ({
      lineId: allocation.lineId,
      productId: allocation.productId,
      qty: Prisma.Decimal.max(
        new Prisma.Decimal(0),
        toDecimal(allocation.qty).sub(
          committedByAllocationScope.get(`${allocation.lineId}|${allocation.warehouseId}|${allocation.productId}`)
            ?? new Prisma.Decimal(0),
        ),
      ),
    }))
  const openAllocatedByLine = calculateDecimalCoverageByLine(requirementsByLine, openAllocations)
  const refundedByLine = await loadRefundedUnitsByOrderLine(client, lines)

  const inboundByProduct = inboundOpenPoByProduct(openPoLines)
  const fillDateByProduct = earliestInboundDateByProduct(openPoLines)
  const rowsByProduct = new Map<string, BackorderDemandReportRow & { orderIds: Set<string> }>()
  for (const line of lines) {
    if (!line.productId || !line.product) continue
    const orderedQty = toDecimal(line.qty)
    // Both sides are now in PARENT-LINE units, so the clamp is a genuine over-commitment guard
    // rather than the unit-mismatch absorber it used to be.
    const committedQty = Prisma.Decimal.min(orderedQty, committedByLine.get(line.id) ?? new Prisma.Decimal(0))
    const refundedQty = refundedByLine.get(line.id) ?? new Prisma.Decimal(0)
    const remainingAfterCommitted = Prisma.Decimal.max(new Prisma.Decimal(0), orderedQty.sub(refundedQty).sub(committedQty))
    const openAllocationQty = openAllocatedByLine.get(line.id) ?? new Prisma.Decimal(0)
    const allocatedQty = Prisma.Decimal.min(remainingAfterCommitted, openAllocationQty)
    const backorderQty = remainingAfterCommitted.sub(allocatedQty)
    if (backorderQty.lte(0)) continue
    const current = rowsByProduct.get(line.productId) ?? {
      productId: line.productId,
      sku: line.product.sku,
      productName: line.product.name,
      productType: line.product.type,
      categoryName: line.product.category?.name ?? null,
      supplierNames: supplierNames(line.product),
      stockUnit: line.product.stockUnit,
      orderCount: 0,
      orderedQty: '0',
      committedQty: '0',
      allocatedQty: '0',
      backorderQty: '0',
      inboundOpenPoQty: quantityString(inboundByProduct.get(line.productId) ?? 0),
      projectedFillDate: fillDateByProduct.get(line.productId) ?? null,
      oldestOrderAt: line.order.createdAt.toISOString(),
      orderIds: new Set<string>(),
    }
    current.orderIds.add(line.orderId)
    current.orderCount = current.orderIds.size
    current.orderedQty = quantityString(toDecimal(current.orderedQty).add(orderedQty))
    current.committedQty = quantityString(toDecimal(current.committedQty).add(committedQty))
    current.allocatedQty = quantityString(toDecimal(current.allocatedQty).add(allocatedQty))
    current.backorderQty = quantityString(toDecimal(current.backorderQty).add(backorderQty))
    if (line.order.createdAt.toISOString() < current.oldestOrderAt) current.oldestOrderAt = line.order.createdAt.toISOString()
    rowsByProduct.set(line.productId, current)
  }
  const rows = [...rowsByProduct.values()].map((row) => {
    const reportRow: BackorderDemandReportRow & { orderIds?: Set<string> } = { ...row }
    delete reportRow.orderIds
    return reportRow
  })
    .sort((a, b) => toDecimal(b.backorderQty).cmp(a.backorderQty) || a.sku.localeCompare(b.sku))
  const totals = rows.reduce(
    (total, row) => ({
      orderedQty: total.orderedQty.add(row.orderedQty),
      committedQty: total.committedQty.add(row.committedQty),
      allocatedQty: total.allocatedQty.add(row.allocatedQty),
      backorderQty: total.backorderQty.add(row.backorderQty),
    }),
    { orderedQty: new Prisma.Decimal(0), committedQty: new Prisma.Decimal(0), allocatedQty: new Prisma.Decimal(0), backorderQty: new Prisma.Decimal(0) },
  )
  const pageSize = clampPageSize(filters.pageSize)
  const paged = paginate(rows, filters.page, pageSize, options.paginate !== false)
  return {
    generatedAt: generatedAt.toISOString(),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      orderedQty: quantityString(totals.orderedQty),
      committedQty: quantityString(totals.committedQty),
      allocatedQty: quantityString(totals.allocatedQty),
      backorderQty: quantityString(totals.backorderQty),
    },
    notices: ['Backorder demand includes non-cancelled sales order lines where ordered qty, less refunded units, exceeds committed shipment qty plus still-open allocation qty. Units that shipped, came back and were refunded do not reduce what is still owed. Unassigned inbound POs are included in product totals but are not treated as warehouse-specific cover.'],
  }
}

function shortageComponentSelect(filters: StockPositionFilters) {
  return {
    id: true,
    sku: true,
    name: true,
    type: true,
    stockUnit: true,
    category: { select: { id: true, name: true } },
    supplierProducts: {
      ...(filters.supplierId ? { where: { supplierId: filters.supplierId } } : {}),
      select: { supplier: { select: { name: true } } },
    },
  }
}

type ShortageRequirementLine = { componentProductId: string; qty: DecimalInput; component: ShortageComponent }

/**
 * The per-output-unit component requirements the shortage report plans for one open production order.
 *   - a DRAFT order: the CLAIMED recipe of the output product. Never the Bom row the order points at,
 *     which can be an unclaimed duplicate;
 *   - a STARTED order: its frozen componentSnapshot, because that is what its reservation and its
 *     completion use, so a recipe re-import after the start cannot move the numbers. A snapshot of zero
 *     components is a real frozen recipe and plans nothing;
 *   - a STARTED order with NO usable snapshot (NULL on a legacy row, or present but malformed) is
 *     `unfrozen`: it is not planned from the live recipe and the caller names it in a notice. This is the
 *     same rule the production variance report applies, so the two reports cannot disagree about it.
 */
function shortageRequirementLines(
  order: ProductionOrderRow,
  snapshotComponents: Map<string, ShortageComponent>,
): { lines: ShortageRequirementLine[]; unfrozen: boolean; noClaimedRecipe: boolean } {
  if (order.status === 'DRAFT') {
    // A DRAFT order whose product has no claimed recipe (its only Bom may be an unclaimed legacy row)
    // has nothing to plan from. That is NOT "no shortage": it is named, not silently counted as covered.
    const claimed = (order.outputProduct.manufacturingBom?.items ?? []).filter((item) => item.parentProductId === order.outputProductId)
    return { lines: claimed, unfrozen: false, noClaimedRecipe: claimed.length === 0 }
  }
  if (Array.isArray(order.componentSnapshot) && order.componentSnapshot.length === 0) return { lines: [], unfrozen: false, noClaimedRecipe: false }
  const snapshot = parseProductionOrderComponentSnapshot(order.componentSnapshot)
  if (!snapshot) return { lines: [], unfrozen: true, noClaimedRecipe: false }
  const lines: ShortageRequirementLine[] = []
  for (const entry of snapshot) {
    const component = snapshotComponents.get(entry.componentId)
    if (component) lines.push({ componentProductId: entry.componentId, qty: entry.qty, component })
  }
  return { lines, unfrozen: false, noClaimedRecipe: false }
}

export async function getComponentShortageReport(
  filters: StockPositionFilters = {},
  options: { paginate?: boolean; deps?: ReplenishmentReportDeps } = {},
): Promise<ComponentShortageReport> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const [orders, stockLevels, openPoLines] = await Promise.all([
    client.productionOrder.findMany({
      where: {
        status: { in: ['DRAFT', 'IN_PROGRESS'] },
        ...(filters.warehouseId ? { warehouseId: filters.warehouseId } : {}),
      },
      select: {
        id: true,
        reference: true,
        status: true,
        warehouseId: true,
        outputProductId: true,
        qtyPlanned: true,
        qtyProduced: true,
        scheduledAt: true,
        componentSnapshot: true,
        outputProduct: {
          select: {
            sku: true,
            name: true,
            // The CLAIMED recipe of the product being built, never the Bom row the order happens to
            // point at: an order raised against a since-superseded or duplicate Bom must not plan
            // its components from it.
            manufacturingBom: {
              select: {
                items: {
                  select: {
                    parentProductId: true,
                    componentProductId: true,
                    qty: true,
                    component: { select: shortageComponentSelect(filters) },
                  },
                },
              },
            },
          },
        },
        warehouse: { select: { code: true, name: true } },
      },
      orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<ProductionOrderRow[]>,
    loadStockLevels(client, filters),
    loadOpenPoLines(client, filters),
  ])
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Component shortage production order source rows')
  const snapshotComponentIds = new Set<string>()
  for (const order of orders) {
    for (const entry of parseProductionOrderComponentSnapshot(order.componentSnapshot) ?? []) snapshotComponentIds.add(entry.componentId)
  }
  const snapshotComponents = new Map<string, ShortageComponent>()
  if (snapshotComponentIds.size > 0) {
    const rows = await client.product.findMany({
      where: { id: { in: [...snapshotComponentIds] } },
      select: shortageComponentSelect(filters),
    }) as ShortageComponent[]
    for (const row of rows) snapshotComponents.set(row.id, row)
  }
  const availableByStock = new Map<string, Prisma.Decimal>()
  for (const level of stockLevels) {
    addToMap(availableByStock, stockKey(level.productId, level.warehouseId), toDecimal(level.quantity).sub(toDecimal(level.reservedQty)))
  }
  const inboundByStock = inboundOpenPoByStock(openPoLines)
  const requirements = new Map<string, ComponentShortageReportRow & { orderIds: Set<string>; outputSet: Set<string> }>()
  const unfrozenReferences: string[] = []
  const noClaimedRecipeReferences: string[] = []
  for (const order of orders) {
    const remainingOutput = Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(order.qtyPlanned).sub(toDecimal(order.qtyProduced)))
    if (remainingOutput.lte(0)) continue
    const planned = shortageRequirementLines(order, snapshotComponents)
    if (planned.unfrozen) {
      unfrozenReferences.push(order.reference)
      continue
    }
    if (planned.noClaimedRecipe) {
      noClaimedRecipeReferences.push(order.reference)
      continue
    }
    for (const item of planned.lines) {
      const component = item.component
      if (!componentMatchesFilters(component, filters)) continue
      const key = stockKey(item.componentProductId, order.warehouseId)
      const requiredQty = remainingOutput.mul(toDecimal(item.qty))
      const current = requirements.get(key) ?? {
        productId: component.id,
        sku: component.sku,
        productName: component.name,
        productType: component.type,
        categoryName: component.category?.name ?? null,
        supplierNames: supplierNames(component),
        warehouseId: order.warehouseId,
        warehouseCode: order.warehouse.code,
        warehouseName: order.warehouse.name,
        stockUnit: component.stockUnit,
        productionOrderCount: 0,
        requiredQty: '0',
        availableQty: quantityString(availableByStock.get(key) ?? 0),
        inboundOpenPoQty: quantityString(inboundByStock.get(key) ?? 0),
        shortageQty: '0',
        earliestScheduledAt: order.scheduledAt?.toISOString() ?? null,
        outputProducts: [],
        orderIds: new Set<string>(),
        outputSet: new Set<string>(),
      }
      current.orderIds.add(order.id)
      current.outputSet.add(`${order.outputProduct.sku} ${order.outputProduct.name}`)
      current.productionOrderCount = current.orderIds.size
      current.outputProducts = [...current.outputSet].sort()
      current.requiredQty = quantityString(toDecimal(current.requiredQty).add(requiredQty))
      if (order.scheduledAt && (!current.earliestScheduledAt || order.scheduledAt.toISOString() < current.earliestScheduledAt)) current.earliestScheduledAt = order.scheduledAt.toISOString()
      requirements.set(key, current)
    }
  }
  const rows = [...requirements.values()]
    .map((row) => {
      const shortageQty = Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(row.requiredQty).sub(row.availableQty).sub(row.inboundOpenPoQty))
      return { ...row, shortageQty: quantityString(shortageQty) }
    })
    .filter((row) => toDecimal(row.shortageQty).gt(0))
    .map((row) => {
      const reportRow: ComponentShortageReportRow & { orderIds?: Set<string>; outputSet?: Set<string> } = { ...row }
      delete reportRow.orderIds
      delete reportRow.outputSet
      return reportRow
    })
    .sort((a, b) => toDecimal(b.shortageQty).cmp(a.shortageQty) || a.sku.localeCompare(b.sku))
  const totals = rows.reduce(
    (total, row) => ({
      requiredQty: total.requiredQty.add(row.requiredQty),
      availableQty: total.availableQty.add(row.availableQty),
      inboundOpenPoQty: total.inboundOpenPoQty.add(row.inboundOpenPoQty),
      shortageQty: total.shortageQty.add(row.shortageQty),
    }),
    { requiredQty: new Prisma.Decimal(0), availableQty: new Prisma.Decimal(0), inboundOpenPoQty: new Prisma.Decimal(0), shortageQty: new Prisma.Decimal(0) },
  )
  const pageSize = clampPageSize(filters.pageSize)
  const paged = paginate(rows, filters.page, pageSize, options.paginate !== false)
  return {
    generatedAt: generatedAt.toISOString(),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      requiredQty: quantityString(totals.requiredQty),
      availableQty: quantityString(totals.availableQty),
      inboundOpenPoQty: quantityString(totals.inboundOpenPoQty),
      shortageQty: quantityString(totals.shortageQty),
    },
    notices: [
      'Component shortages include draft and in-progress production orders and subtract current available stock plus inbound open PO quantity for the production warehouse. POs without a destination warehouse are not treated as warehouse-specific cover.',
      ...(unfrozenReferences.length > 0
        ? [`${unfrozenReferences.length} started order(s) have no usable frozen recipe (started before recipes were frozen, or the stored snapshot is unreadable) and are NOT planned, rather than planned from the live recipe: ${unfrozenReferences.slice(0, 20).join(', ')}${unfrozenReferences.length > 20 ? ', ...' : ''}.`]
        : []),
      ...(noClaimedRecipeReferences.length > 0
        ? [`${noClaimedRecipeReferences.length} draft order(s) have no claimed recipe for the product they build (its only recipe may be an unclaimed legacy one) and are NOT planned, so their shortages are not shown: ${noClaimedRecipeReferences.slice(0, 20).join(', ')}${noClaimedRecipeReferences.length > 20 ? ', ...' : ''}.`]
        : []),
    ],
  }
}
