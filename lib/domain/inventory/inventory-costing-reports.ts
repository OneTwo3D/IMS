import { businessDateYmd } from '@/lib/business-date'
import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { LandedCostMethod, Prisma, StockMovementType } from '@/app/generated/prisma/client'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import {
  calculateAccountBalanceVarianceBase,
  findLatestConfiguredAccountBalanceSnapshot,
  glLegProvenance,
  getAccountBalancePeriodMovement,
  AccountBalanceMovementWithheldError,
  MissingAccountBalanceSnapshotError,
} from '@/lib/domain/accounting/account-balance-snapshots'
import { getOnHandAsOf, type OnHandAsOfRow } from '@/lib/domain/inventory/get-on-hand-as-of'
import { businessDayWindow } from '@/lib/domain/inventory/inventory-snapshot'
import type { PageInfo } from '@/lib/domain/inventory/stock-position-reports'
import { calculateInventoryTurnover, normalizeVelocityWindow } from '@/lib/domain/inventory/velocity'
import { currencyMinorUnit, roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { bundleLineRevenue, bundleUnitKey, loadBundleLines, type BundleLine } from '@/lib/domain/inventory/cogs-bundle-loader'
import { splitByCost, type BundleSplitUnit } from '@/lib/domain/inventory/cogs-bundle-split'
import { allocateRefundRows, unattributedRefundReach, GIFT_CARD_NOTICE, isGiftCardLine, orderSplit, type FigureOrder, type PeriodUnattributedRefund } from '@/lib/domain/sales/order-figures'
import { unattributedRefundNote } from '@/lib/analytics/unattributed-refund-note'
import { loadPoLineReportCosts } from '@/lib/domain/purchasing/po-line-report-costs'
import { dateOnly as utcDateOnly, parseDateOnly as parseUtcDateOnly, subtractUtcDays } from '@/lib/domain/math/date-window'
import { londonPeriod } from '@/lib/domain/math/london-period'
import { assertSourceLimit, SourceScanTooLargeError, sourceLimitNotice } from '@/lib/security/source-scan-error'
import { getActiveAccountingConnectorInfo, syncAccountingAccountBalanceSnapshots, getAccountingSettingsFor } from '@/lib/accounting'
import { cache } from 'react'
import { DISPLAY_ROUNDING_NOTICE_COGS, REFUND_BASIS_NOTICE_COGS_MARGIN } from '@/lib/analytics/refund-figure-surfaces'
import type { DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import { ExactFigure, ExactRatio, type ExactRoundable } from '@/lib/domain/math/exact-figure'
import {
  creditPlacement,
  marginFigureBoundExact,
  netLinearFigureBoundExact,
} from '@/lib/domain/sales/refund-basis-analytics'
import { INVOICED_ORDER_WHERE } from '@/lib/domain/sales/invoiced-revenue-basis'
import { notHistoricalOrderWhere } from '@/lib/analytics/historical-orders'
import { loadOwedDespatchOrderIds } from '@/lib/analytics/historical-orders-server'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import { UNCOMMITTED_SHIPMENT_STATUS } from '@/lib/domain/inventory/reservation-residual'
import { refundLinesRaisedInPeriodWhere } from '@/lib/domain/sales/refund-credit-buckets'
import { compareProductName } from '@/lib/ui/by-product-name'

const DEFAULT_PAGE_SIZE = 100
const MIN_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
const INVENTORY_COSTING_EXPORT_ROW_LIMIT = 100000
const SOURCE_SCAN_PAGE_SIZE = 1000
const INVENTORY_TURNOVER_COGS_SOURCE_ROW_LIMIT = 100000
const INVENTORY_TURNOVER_SNAPSHOT_SOURCE_ROW_LIMIT = 100000
const COGS_REFUND_SOURCE_ROW_LIMIT = 100000
const COGS_REFUND_PRODUCT_SCOPE_LIMIT = 100000
const NEAR_ZERO_LANDED_GOODS_UNIT_COST_BASE = '0.01'
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

const COGS_GROUPS = ['product', 'category', 'warehouse', 'customer', 'channel'] as const
export const INVENTORY_TURNOVER_GROUP_OPTIONS = [
  { value: 'product', label: 'Product' },
  { value: 'category', label: 'Category' },
  { value: 'warehouse', label: 'Warehouse' },
  { value: 'supplier', label: 'Supplier' },
] as const
const INVENTORY_TURNOVER_GROUPS = INVENTORY_TURNOVER_GROUP_OPTIONS.map((option) => option.value)
const LANDED_COST_METHODS = new Set(Object.values(LandedCostMethod))

export type InventoryCostingReportType = 'inventory-valuation' | 'cogs' | 'landed-cost' | 'inventory-turnover'
export type CogsGroupBy = typeof COGS_GROUPS[number]
export type InventoryTurnoverGroupBy = typeof INVENTORY_TURNOVER_GROUPS[number]
export type InventoryCostingGroupBy = CogsGroupBy | InventoryTurnoverGroupBy

export type InventoryCostingSearchParams = Record<string, string | string[] | undefined>

export type InventoryCostingFilters = {
  asOf?: string
  dateFrom?: string
  dateTo?: string
  warehouseId?: string
  categoryId?: string
  supplierId?: string
  product?: string
  includeZero?: boolean
  groupBy?: InventoryCostingGroupBy
  landedCostMethod?: LandedCostMethod
  page?: number
  pageSize?: number
}

export type InventoryCostingFilterUiValues = {
  asOf?: string
  dateFrom?: string
  dateTo?: string
  warehouseId?: string
  categoryId?: string
  supplierId?: string
  product?: string
  includeZero?: boolean
  groupBy?: string
  landedCostMethod?: string
  pageSize?: string
}

export type InventoryValuationReportRow = {
  productId: string
  warehouseId: string
  sku: string
  productName: string
  categoryName: string | null
  supplierNames: string[]
  warehouseCode: string
  warehouseName: string
  stockUnit: string
  qty: string
  unitCostBase: string | null
  totalValueBase: string
  glBalanceBase: string | null
  glVarianceBase: string | null
}

export type InventoryValuationReport = {
  asOf: string
  generatedAt: string
  source: string
  anchorDate: string | null
  valueReplayReliable: boolean
  missingValueMovementCount: number
  orphanWarehouseMovementCount: number
  currentValueDriftCount: number
  postAsOfRevaluationCount: number
  staleSnapshotCount: number
  rows: InventoryValuationReportRow[]
  pageInfo: PageInfo
  totals: {
    qty: string
    totalValueBase: string
    glBalanceBase: string | null
    glVarianceBase: string | null
  }
  notices: string[]
}

export type CogsReportRow = {
  groupKey: string
  groupLabel: string
  sku: string | null
  productId: string | null
  productName: string | null
  categoryName: string | null
  warehouseCode: string | null
  customerName: string | null
  channel: string | null
  /** Set on a product row whose units were dispatched as components of this bundle; its revenue is its share of the bundle's. */
  bundleSku: string | null
  bundleName: string | null
  /**
   * EVERY FIGURE ON THIS ROW IS AN `ExactFigure`, UNROUNDED (o3d-rv4a r5, Codex round 5 HIGH). The page
   * rounds each one once to the base currency's digits and the CSV rounds each one once to its own
   * published precision; nothing between here and there rounds anything. Round 4 published six-decimal
   * strings from here and the page rounded them again, which is two roundings — see exact-figure.ts.
   */
  qty: ExactFigure
  cogsBase: ExactFigure
  /**
   * Ex-VAT sales-line revenue behind this group's dispatches, LESS the NET-basis credit against the
   * same lines (o3d-rv4a). `null` where the dispatch could not be matched to a sales line at all —
   * the null-not-zero discipline this report already had, now also covering the credit that
   * therefore had nothing to be subtracted from.
   */
  revenueBase: ExactFigure | null
  /**
   * WHAT THE FIGURE BESIDE IT IS, not a decoration on it. `null` travels with a `null` amount: a
   * withheld figure bears no relation to anything, and `'exact'` there would read as a measurement.
   * See lib/domain/sales/derived-figure-bound.ts for what each verdict claims.
   */
  revenueBaseBound: DerivedFigureBound | null
  grossMarginBase: ExactFigure | null
  grossMarginBaseBound: DerivedFigureBound | null
  /** `margin / revenue x 100` as an exact quotient, or an exact zero where revenue is not positive. */
  grossMarginPct: ExactRoundable | null
  /**
   * Separate from the two linear bounds ON PURPOSE. Margin is a RATIO, so unsubtracted credit moves
   * the numerator and the denominator together and the direction is decided case by case — a row
   * whose revenue and margin are sound ceilings can carry a margin % that is not one.
   */
  grossMarginPctBound: DerivedFigureBound | null
  /** Credit against this group's lines, on the basis it was recorded on. Only `net` was subtracted. */
  refundsNetBasis: ExactFigure
  refundsGrossBasis: ExactFigure
  refundsUnknownBasis: ExactFigure
  movementCount: number
  revenueCaptured: boolean
}

export type CogsReport = {
  dateFrom: string
  dateTo: string
  generatedAt: string
  groupBy: CogsGroupBy
  rows: CogsReportRow[]
  pageInfo: PageInfo
  totals: {
    qty: ExactFigure
    cogsBase: ExactFigure
    /**
     * UNROUNDED, LIKE EVERY FIGURE HERE (o3d-rv4a r5). Round 2 typed these `BoundedFigureString` so they
     * could not be rounded the wrong way; round 5 stops them being rounded here at all. The direction is
     * still enforced where the one rounding happens: `roundExact` takes the bound beside the figure.
     */
    revenueBase: ExactFigure
    revenueBaseBound: DerivedFigureBound
    grossMarginBase: ExactFigure
    grossMarginBaseBound: DerivedFigureBound
    /** o3d-002w: the COGS `grossMarginBase` was taken against (matched rows only): revenue - this = margin. */
    cogsBaseWithRevenue: ExactFigure
    refundsNetBasis: ExactFigure
    refundsGrossBasis: ExactFigure
    refundsUnknownBasis: ExactFigure
    /**
     * CREDIT THAT REACHED NO ROW, STATED ON ITS OWN BASIS AND NEVER AS ONE SUM. A net amount and a
     * gross amount added together are in no unit at all, and an operator reading that beside a NET
     * revenue column would take it for one. Three amounts per case:
     *   `Unattributed` — the credit line named no sales line and no product, so no revenue bucket
     *                    could own it (a shipping or monetary-only credit line).
     *   `OutsideReport` — it named one this report has no revenue row for: that dispatch is not in
     *                    the window, or its revenue could not be matched to a line.
     * Either makes the period figures bounded even where the credit is the figure's own unit — it is
     * real credit that nothing subtracted.
     */
    refundsUnattributedNetBasis: ExactFigure
    refundsUnattributedGrossBasis: ExactFigure
    refundsUnattributedUnknownBasis: ExactFigure
    refundsOutsideReportNetBasis: ExactFigure
    refundsOutsideReportGrossBasis: ExactFigure
    refundsOutsideReportUnknownBasis: ExactFigure
    revenueCapturedRows: number
    glBalanceBase: ExactFigure | null
    glVarianceBase: ExactFigure | null
  }
  notices: string[]
}

export type InventoryTurnoverReportRow = {
  groupKey: string
  groupLabel: string
  sku: string | null
  productId: string | null
  productName: string | null
  categoryName: string | null
  warehouseCode: string | null
  supplierName: string | null
  cogsBase: string
  averageInventoryValueBase: string
  turnoverRatio: string | null
  daysInventoryOutstanding: string | null
  cogsEntryCount: number
  snapshotDayCount: number
}

export type InventoryTurnoverReport = {
  dateFrom: string
  dateTo: string
  generatedAt: string
  groupBy: InventoryTurnoverGroupBy
  periodDays: number
  rows: InventoryTurnoverReportRow[]
  pageInfo: PageInfo
  totals: {
    cogsBase: string
    averageInventoryValueBase: string
    turnoverRatio: string | null
    daysInventoryOutstanding: string | null
    cogsEntryCount: number
    snapshotDayCount: number
  }
  notices: string[]
}

export class InventoryTurnoverSourceLimitError extends SourceScanTooLargeError {
  source: 'COGS' | 'snapshot'
  rowCount: number
  limit: number

  constructor(source: 'COGS' | 'snapshot', rowCount: number, limit: number) {
    super(`Inventory turnover ${source} scan`, limit, {
      rowCount,
      message: `Inventory turnover ${source} scan exceeds ${limit.toLocaleString()} rows. Narrow the date range or filters and retry.`,
    })
    this.name = 'InventoryTurnoverSourceLimitError'
    this.source = source
    this.rowCount = rowCount
    this.limit = limit
  }
}

export type LandedCostReportRow = {
  poId: string
  poReference: string
  supplierName: string
  status: string
  /** The UTC instant the order was placed (entered, if never placed). Operators read `orderDate`. */
  orderedAt: string
  /** The LONDON business day of `orderedAt` (YYYY-MM-DD): the day the Landed Cost window filtered on. */
  orderDate: string
  /** `received`: cost from the stock cost layers. `expected`: not yet received, costed as a receipt would cost it. */
  basis: 'received' | 'expected'
  productId: string
  sku: string
  productName: string
  categoryName: string | null
  qty: string
  goodsUnitCostBase: string
  landedUnitCostBase: string
  landedUpliftUnitBase: string
  landedUpliftPct: string | null
  goodsValueBase: string
  landedValueBase: string
  landedCostMethod: LandedCostMethod
  revaluationCount: number
}

export type LandedCostReport = {
  dateFrom: string
  dateTo: string
  generatedAt: string
  rows: LandedCostReportRow[]
  pageInfo: PageInfo
  totals: {
    qty: string
    goodsValueBase: string
    landedValueBase: string
    upliftBase: string
    revaluationRuns: number
  }
  methodSummary: Array<{ method: LandedCostMethod; poLineCount: number; goodsValueBase: string; landedValueBase: string; upliftBase: string }>
  notices: string[]
}

type ProductMeta = {
  id: string
  sku: string
  name: string
  stockUnit: string
  category: { name: string } | null
  supplierProducts: Array<{ supplier: { id: string; name: string } }>
}

type WarehouseMeta = {
  id: string
  code: string
  name: string
}

type CogsEntryRow = {
  id: string
  qty: DecimalInput
  totalCostBase: DecimalInput
  createdAt: Date
  movement: {
    id: string
    referenceType: string | null
    referenceId: string | null
    fromWarehouseId: string | null
    toWarehouseId: string | null
    product: ProductMeta
    fromWarehouse: WarehouseMeta | null
    toWarehouse: WarehouseMeta | null
    shipmentLine?: { lineId: string; line: { id: string; productId: string | null; giftCard?: boolean | null; qty?: DecimalInput } } | null
  }
}

type SalesOrderRevenueRow = Omit<FigureOrder, 'lines'> & {
  id: string
  customerName: string | null
  shoppingLinks: Array<{ connector: string }>
  lines: Array<FigureOrder['lines'][number] & { id: string; qty?: DecimalInput | null }>
}

type LandedCostLineRow = {
  id: string
  product: ProductMeta
  po: {
    id: string
    reference: string
    status: string
    createdAt: Date
    poSentAt: Date | null
    landedCostMethod: LandedCostMethod
    supplier: { name: string }
  }
}

type InventoryTurnoverSnapshotRow = {
  id: string
  snapshotDate: Date
  productId: string
  warehouseId: string
  valueBase: DecimalInput
  product: ProductMeta
  warehouse: WarehouseMeta
}

export type InventoryTurnoverCogsAggregationInput = {
  id: string
  cogsBase: DecimalInput
  productId: string
  sku: string
  productName: string
  categoryName: string | null
  warehouseId: string | null
  warehouseCode: string | null
  warehouseName: string | null
  suppliers: Array<{ id: string; name: string }>
}

export type InventoryTurnoverSnapshotAggregationInput = {
  id: string
  snapshotDate: string | Date
  inventoryValueBase: DecimalInput
  productId: string
  sku: string
  productName: string
  categoryName: string | null
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  suppliers: Array<{ id: string; name: string }>
}

type RevenueKey = {
  orderId: string
  productId: string
}

export type CogsAggregationInput = {
  id: string
  qty: DecimalInput
  cogsBase: DecimalInput
  productId: string
  sku: string
  productName: string
  categoryName: string | null
  warehouseId: string | null
  warehouseCode: string | null
  warehouseName: string | null
  customerName: string | null
  channel: string | null
  revenueKey?: string | null
  revenueBase: DecimalInput | null
  /**
   * o3d-002w: the quantity `revenueBase` is denominated in: the sales line's ordered qty LESS the units refunded and
   * never shipped (`cogsRevenueDenominatorQty`; for the blended order:product key, the sum over that product's lines).
   * With it a dispatch books `revenue x qty / revenueQty` and the period's credit comes off in full,
   * so a line shipped across two periods books only the in-window share in each. Absent: the share falls
   * back to the quantity dispatched inside the window, which books the WHOLE line in every window.
   */
  revenueQty?: DecimalInput | null
  /** The bundle this unit was dispatched for (its component), if any. */
  bundle?: { productId: string; sku: string; name: string } | null
  /** A bundle component's share of the bundle line's revenue and credit, already split (cogs-bundle-split.ts). Takes the place of `revenueBase`. */
  bundleShare?: { revenue: ExactFigure; credit: ExactCredit | null } | null
  /** Refunded money on no refund line that could belong to this dispatch: never subtracted, widens the row's bound. */
  possibleUnattributed?: Array<{ refundId: string; amount: ExactFigure }>
}

export type LandedCostAggregationInput = {
  method: LandedCostMethod
  qty: DecimalInput
  goodsValueBase: DecimalInput
  landedValueBase: DecimalInput
}

type ProductWhere = Prisma.ProductWhereInput
type InventoryTurnoverReportClient = Pick<typeof db, 'cogsEntry' | 'inventorySnapshot'>
type ReportOptions = {
  /** Screen order. Left out = SKU order, which the export keeps. */
  sortBy?: 'name'
  paginate?: boolean
  /** false: the figures as before bundles were split, for the before-and-after comparison script only. */
  bundleSplit?: boolean
  /** false: leave the COGS ledger comparison out (it can ask the accounting system for a balance), for the same script. */
  glComparison?: boolean
  client?: InventoryTurnoverReportClient
}

function pageInfo(totalRows: number, page: number, pageSize: number): PageInfo {
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)
  return {
    page: safePage,
    pageSize,
    totalRows,
    totalPages,
    hasNextPage: safePage < totalPages,
    hasPreviousPage: safePage > 1,
  }
}

function clampPage(value: number | undefined): number {
  return Number.isFinite(value) && value! > 0 ? Math.floor(value!) : 1
}

function clampPageSize(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.floor(value!)))
}

function oneSearchParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function isValidDateOnly(value: string | undefined): value is string {
  if (!value || !DATE_ONLY_RE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year!, month! - 1, day!))
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month! - 1 &&
    parsed.getUTCDate() === day
}

function dateSearchParam(value: string | string[] | undefined): string | undefined {
  const param = oneSearchParam(value)
  return isValidDateOnly(param) ? param : undefined
}

/** Today as a LONDON business day label (YYYY-MM-DD), the day convention as-of valuation, snapshots and the report windows below share. */
function today(): string {
  return businessDateYmd(new Date())
}

function daysAgo(days: number): string {
  return utcDateOnly(subtractUtcDays(parseUtcDateOnly(today(), new Date()), days))
}

/**
 * The half-open instant window of the LONDON business days `dateFrom`..`dateTo` (inclusive labels): [end of the day before dateFrom, end of dateTo), i.e.
 * [startOfNextBusinessDay(dateFrom - 1), startOfNextBusinessDay(dateTo)). An unreadable label falls back to the given default. This is the window that makes
 * opening valuation as-of D0 + ledger movements - COGS over (D0, D1] equal closing valuation as-of D1 (all three end at the same London midnights).
 */
function businessWindow(dateFrom: string | undefined, dateTo: string | undefined, fallbackFrom: string, fallbackTo: string): { from: Date; toExclusive: Date } {
  const label = (value: string | undefined, fallback: string) => parseUtcDateOnly(isValidDateOnly(value) ? value : fallback, parseUtcDateOnly(fallback, new Date()))
  const { gte, lt } = businessDayWindow(label(dateFrom, fallbackFrom), label(dateTo, fallbackTo))
  return { from: gte, toExclusive: lt }
}

function formatDateTime(value: Date): string {
  return value.toISOString()
}

function decimalString(value: DecimalInput, places = 4): string {
  return roundQuantity(value, places).toString()
}

function moneyString(value: DecimalInput): string {
  return roundQuantity(value, 6).toFixed(6)
}

function decimalZero(): Decimal {
  return toDecimal(0)
}

function productNameFilter(product: string | undefined): ProductWhere {
  const trimmed = product?.trim()
  if (!trimmed) return {}
  return {
    OR: [
      { sku: { contains: trimmed, mode: 'insensitive' } },
      { name: { contains: trimmed, mode: 'insensitive' } },
    ],
  }
}

function productWhere(filters: InventoryCostingFilters): ProductWhere {
  return {
    ...productNameFilter(filters.product),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.supplierId
      ? { supplierProducts: { some: { supplierId: filters.supplierId } } }
      : {}),
  }
}

function supplierNames(product: ProductMeta): string[] {
  return product.supplierProducts.map((entry) => entry.supplier.name).sort((a, b) => a.localeCompare(b))
}

function supplierMetas(product: ProductMeta): Array<{ id: string; name: string }> {
  return product.supplierProducts
    .map((entry) => entry.supplier)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

const loadConfiguredAccountingContext = cache(async (): Promise<{ connector: AccountingConnectorId | null; baseCurrency: string; inventoryAccountCode: string | null; allocatedInventoryAccountCode: string | null; cogsAccountCode: string | null }> => {
  // o3d-j625 r5 (review M-7) — ONE RESOLUTION, NOT TWO RUN IN PARALLEL.
  //
  // This is the same pair deleted elsewhere this round, and it is not read-only: the connector this context
  // reports is handed to `syncAccountingAccountBalanceSnapshots`, which PERSISTS snapshots. Resolved once
  // and the chart read FOR it, so the account codes and the connector the snapshots are written under
  // cannot be two different connectors' after a switch between the two reads. (The type is
  // `AccountingConnectorId` since o3d-remove-parked-connectors made the registry the roster.)
  const [baseCurrency, connectorInfo] = await Promise.all([getBaseCurrencyCode(), getActiveAccountingConnectorInfo()])
  const settings = await getAccountingSettingsFor(connectorInfo?.id ?? null)
  return {
    connector: connectorInfo?.id ?? null,
    baseCurrency,
    inventoryAccountCode: settings.inventoryAccount.trim() || null,
    allocatedInventoryAccountCode: settings.allocatedInventoryAccount?.trim() || null,
    cogsAccountCode: settings.cogsAccount.trim() || null,
  }
})

function hasInventoryValuationGlScope(filters: InventoryCostingFilters): boolean {
  return !filters.warehouseId &&
    !filters.categoryId &&
    !filters.supplierId &&
    !filters.product?.trim() &&
    !filters.includeZero
}

function hasCogsGlScope(filters: InventoryCostingFilters): boolean {
  return !filters.warehouseId &&
    !filters.categoryId &&
    !filters.supplierId &&
    !filters.product?.trim()
}

async function inventoryGlBalanceForDate(asOf: string, totalValueBase: Decimal, filters: InventoryCostingFilters): Promise<{ glBalanceBase: Decimal | null; glVarianceBase: Decimal | null; notices: string[] }> {
  if (!hasInventoryValuationGlScope(filters)) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['GL variance is account-level and is shown only for unfiltered inventory valuation totals.'],
    }
  }
  const context = await loadConfiguredAccountingContext()
  if (!context.connector) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['No accounting connector is enabled, so GL inventory variance is blank.'],
    }
  }
  if (!context.inventoryAccountCode) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['No inventory asset account is configured on the active accounting connector, so GL variance is blank.'],
    }
  }
  let snapshot
  try {
    snapshot = await findLatestConfiguredAccountBalanceSnapshot({
      connector: context.connector,
      accountCode: context.inventoryAccountCode,
      balanceDate: asOf,
      currency: context.baseCurrency,
    })
  } catch (error) {
    if (error instanceof AccountBalanceMovementWithheldError) {
      if (error.reason === 'balance_provenance_unproven') {
        return {
          glBalanceBase: null,
          glVarianceBase: null,
          notices: [`The stored GL balance for inventory asset account ${context.inventoryAccountCode} is not one Xero reported and not a zero from a Trial Balance that proved itself complete (a legacy unproven absent-from-tb zero, or an unlabelled row), so GL variance is blank (pull the Trial Balance again).`],
        }
      }
      return {
        glBalanceBase: null,
        glVarianceBase: null,
        notices: [`The stored GL balance cannot be shown to be inventory asset account ${context.inventoryAccountCode}'s own, from the connected organisation (the code may have been reassigned), so GL variance is blank.`],
      }
    }
    throw error
  }
  // The GL holds on-hand value in TWO accounts: Inventory, and the Allocated Inventory contra that Group A2 moves value into once an order
  // is allocated (the cost layers carry that stock until dispatch). Comparing the valuation with Inventory alone shows every allocated
  // order as a shortfall, so the balance it is compared with is the pair (the same basis as the inventory reconciliation).
  let allocated: { accountCode: string; snapshot: Awaited<ReturnType<typeof findLatestConfiguredAccountBalanceSnapshot>> } | null = null
  if (context.allocatedInventoryAccountCode) {
    try {
      allocated = {
        accountCode: context.allocatedInventoryAccountCode,
        snapshot: await findLatestConfiguredAccountBalanceSnapshot({
          connector: context.connector,
          accountCode: context.allocatedInventoryAccountCode,
          balanceDate: asOf,
          currency: context.baseCurrency,
        }),
      }
    } catch (error) {
      if (error instanceof AccountBalanceMovementWithheldError) {
        return {
          glBalanceBase: null,
          glVarianceBase: null,
          notices: [`The stored GL balance for the Allocated Inventory account ${context.allocatedInventoryAccountCode} cannot be relied on (${error.reason}), so GL variance is blank.`],
        }
      }
      throw error
    }
  }
  const variance = inventoryGlVarianceFromSnapshot(snapshot, asOf, totalValueBase, context.inventoryAccountCode, { allocated })
  // A proven-absent zero is compared as the real zero it is, and the figure says it is not a balance Xero reported.
  if (snapshot && variance.glBalanceBase !== null && glLegProvenance(snapshot) === 'proven-absent') {
    variance.notices.push(`The GL balance for inventory asset account ${context.inventoryAccountCode} is zero because the account is absent from a Xero Trial Balance that proved itself complete; Xero reported no row for it.`)
  }
  return variance
}

/**
 * The GL variance for the valuation AT `asOf`. The stored balance must be dated EXACTLY `asOf`: the latest balance on or before it
 * is the balance at an earlier date, and presenting it as the variance for `asOf` would compare today's stock with yesterday's
 * ledger. Otherwise the variance is blank, with a notice naming the dates.
 */
export function inventoryGlVarianceFromSnapshot(
  snapshot: { balanceDate: Date; amountBase: Decimal } | null,
  asOf: string,
  totalValueBase: Decimal,
  accountCode: string,
  options?: {
    /** The Allocated Inventory account and its stored balance. Null/absent: the account is not configured, Inventory alone is the GL on-hand value. */
    allocated?: { accountCode: string; snapshot: { balanceDate: Date; amountBase: Decimal } | null } | null
  },
): { glBalanceBase: Decimal | null; glVarianceBase: Decimal | null; notices: string[] } {
  if (!snapshot) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: [`No stored GL balance snapshot exists for inventory asset account ${accountCode} on or before ${asOf}, so GL variance is blank.`],
    }
  }
  const stored = utcDateOnly(snapshot.balanceDate)
  if (stored !== asOf) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: [`The latest stored GL balance for inventory asset account ${accountCode} is dated ${stored}, not ${asOf}, so GL variance is blank (pull the Trial Balance for ${asOf}).`],
    }
  }
  const allocated = options?.allocated ?? null
  let glBalanceBase = snapshot.amountBase
  const notices: string[] = []
  if (allocated) {
    const allocatedStored = allocated.snapshot ? utcDateOnly(allocated.snapshot.balanceDate) : null
    if (!allocated.snapshot || allocatedStored !== asOf) {
      return {
        glBalanceBase: null,
        glVarianceBase: null,
        notices: [`No stored GL balance dated ${asOf} exists for the Allocated Inventory account ${allocated.accountCode}${allocatedStored ? ` (the latest is dated ${allocatedStored})` : ''}, and the on-hand value is held across it and ${accountCode}, so GL variance is blank (pull the Trial Balance for ${asOf}).`],
      }
    }
    glBalanceBase = glBalanceBase.add(allocated.snapshot.amountBase)
  }
  return {
    glBalanceBase,
    glVarianceBase: calculateAccountBalanceVarianceBase(totalValueBase, glBalanceBase),
    notices,
  }
}

async function cogsGlMovementForPeriod(dateFrom: string, dateTo: string, cogsBase: ExactFigure, filters: InventoryCostingFilters): Promise<{ glBalanceBase: ExactFigure | null; glVarianceBase: ExactFigure | null; notices: string[] }> {
  if (!hasCogsGlScope(filters)) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['GL COGS variance is account-level and is shown only for unfiltered COGS totals.'],
    }
  }
  const context = await loadConfiguredAccountingContext()
  if (!context.connector) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['No accounting connector is enabled, so GL COGS variance is blank.'],
    }
  }
  if (!context.cogsAccountCode) {
    return {
      glBalanceBase: null,
      glVarianceBase: null,
      notices: ['No COGS account is configured on the active accounting connector, so GL COGS variance is blank.'],
    }
  }
  const movement = await loadCogsGlMovementWithOnDemandSnapshotSync({
    connector: context.connector,
    accountCode: context.cogsAccountCode,
    dateFrom,
    dateTo,
    currency: context.baseCurrency,
  })
  if (!movement.ok && movement.withheld) return { glBalanceBase: null, glVarianceBase: null, notices: [movement.notice!] }
  if (!movement.ok) return missingCogsGlMovementResult(context.cogsAccountCode, dateFrom, dateTo, movement.notice)
  const notices = movement.movementBase.lt(0)
    ? ['GL COGS movement is negative. This can be caused by period-end reclassification, year-end close, or refunds; investigate before relying on the variance.']
    : []
  // Exact, like the COGS total it is compared with (o3d-rv4a r5): IMS minus the ledger, the same
  // orientation as `calculateAccountBalanceVarianceBase`, without a 20-significant-digit Decimal
  // subtraction in between. `movementBase` is the ledger's own closing-minus-opening of two stored
  // balances, which needs at most nineteen significant digits and is therefore exact already.
  const ledger = ExactFigure.of(movement.movementBase)
  return {
    glBalanceBase: ledger,
    glVarianceBase: cogsBase.sub(ledger),
    notices,
  }
}

type CogsGlMovementLookup = Parameters<typeof getAccountBalancePeriodMovement>[0]

type CogsGlMovementResult =
  | { ok: true; movementBase: Decimal }
  | { ok: false; notice?: string; withheld?: true }

function cogsMovementWithheldNotice(error: AccountBalanceMovementWithheldError): string {
  switch (error.reason) {
    case 'window_crosses_financial_year_start':
      return 'The period crosses the start of a financial year, when the COGS account\'s year-to-date GL balance restarts from zero, so no GL COGS movement can be taken from two stored balances. The GL variance is blank.'
    case 'balance_provenance_unproven':
      return 'A stored GL COGS balance is not one Xero reported and not a zero from a Trial Balance that proved itself complete (a legacy unproven absent-from-tb zero, or an unlabelled row), so no movement is taken from it (pull the Trial Balance again). The GL variance is blank.'
    case 'account_identity_unproven':
    case 'account_identity_changed':
      return 'The two stored GL COGS balances cannot be shown to be the configured COGS account\'s own, from one organisation (the account code may have been reassigned), so no movement is taken from them. The GL variance is blank.'
    default:
      return 'The two stored GL COGS balances do not prove the same financial-year end for the same organisation (re-pull the Trial Balance for those dates), so a movement cannot be taken from two year-to-date balances. The GL variance is blank.'
  }
}

async function loadCogsGlMovementWithOnDemandSnapshotSync(lookup: CogsGlMovementLookup): Promise<CogsGlMovementResult> {
  try {
    const movement = await getAccountBalancePeriodMovement(lookup)
    return { ok: true, movementBase: movement.movementBase }
  } catch (error) {
    if (error instanceof AccountBalanceMovementWithheldError) return { ok: false, notice: cogsMovementWithheldNotice(error), withheld: true }
    if (!(error instanceof MissingAccountBalanceSnapshotError)) throw error

    // Connector-agnostic on-demand snapshot sync: dispatches to the active accounting
    // connector. Returns ok:false (with a notice) when the active connector can't
    // produce the snapshot.
    const syncResult = await syncAccountingAccountBalanceSnapshots({
      balanceDate: error.requiredBalanceDate,
      accountCodes: lookup.accountCode ? [lookup.accountCode] : undefined,
      syncRunId: `report-demand:${error.requiredBalanceDate}:${error.reason}`,
    })
    if (syncResult.errors.length > 0 || syncResult.persisted === 0) {
      return {
        ok: false,
        notice: `On-demand GL Trial Balance sync for ${error.requiredBalanceDate} did not create the required GL balance snapshot.`,
      }
    }

    try {
      const movement = await getAccountBalancePeriodMovement(lookup)
      return { ok: true, movementBase: movement.movementBase }
    } catch (retryError) {
      if (retryError instanceof MissingAccountBalanceSnapshotError) return { ok: false }
      if (retryError instanceof AccountBalanceMovementWithheldError) return { ok: false, notice: cogsMovementWithheldNotice(retryError), withheld: true }
      throw retryError
    }
  }
}

function missingCogsGlMovementResult(
  cogsAccountCode: string,
  dateFrom: string,
  dateTo: string,
  extraNotice?: string,
): { glBalanceBase: null; glVarianceBase: null; notices: string[] } {
  return {
    glBalanceBase: null,
    glVarianceBase: null,
    notices: [
      `No fresh opening and closing GL balance snapshots exist for COGS account ${cogsAccountCode} across ${dateFrom} to ${dateTo}. The opening snapshot must be from the day before the period start, so GL COGS variance is blank.`,
      ...(extraNotice ? [extraNotice] : []),
    ],
  }
}

function cogsGroupKey(input: CogsAggregationInput, groupBy: CogsGroupBy): string {
  // A component sold inside a bundle is never mixed with the same product sold on its own.
  if (groupBy === 'product' && input.bundle) return `${input.productId}|bundle:${input.bundle.productId}`
  switch (groupBy) {
    case 'category': return input.categoryName ?? 'Uncategorised'
    case 'warehouse': return input.warehouseId ?? 'unknown-warehouse'
    case 'customer': return input.customerName ?? 'Unknown customer'
    case 'channel': return input.channel ?? 'manual'
    case 'product':
    default: return input.productId
  }
}

function cogsGroupLabel(input: CogsAggregationInput, groupBy: CogsGroupBy): string {
  switch (groupBy) {
    case 'category': return input.categoryName ?? 'Uncategorised'
    case 'warehouse': return input.warehouseCode ? `${input.warehouseCode} — ${input.warehouseName ?? ''}`.trim() : 'Unknown warehouse'
    case 'customer': return input.customerName ?? 'Unknown customer'
    case 'channel': return input.channel ?? 'Manual'
    case 'product':
    default: return `${input.sku} — ${input.productName}`
  }
}

function isCogsGroupBy(value: InventoryCostingGroupBy | undefined): value is CogsGroupBy {
  return COGS_GROUPS.includes(value as CogsGroupBy)
}

function isInventoryTurnoverGroupBy(value: InventoryCostingGroupBy | undefined): value is InventoryTurnoverGroupBy {
  return INVENTORY_TURNOVER_GROUPS.includes(value as InventoryTurnoverGroupBy)
}

function dateOnly(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10)
  return value.toISOString().slice(0, 10)
}

function paginate<Row>(rows: Row[], filters: InventoryCostingFilters, options: ReportOptions = {}): { rows: Row[]; pageInfo: PageInfo } {
  if (options.paginate === false) {
    return {
      rows,
      pageInfo: {
        page: 1,
        pageSize: rows.length,
        totalRows: rows.length,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    }
  }
  const page = clampPage(filters.page)
  const pageSize = clampPageSize(filters.pageSize)
  const info = pageInfo(rows.length, page, pageSize)
  return {
    rows: rows.slice((info.page - 1) * info.pageSize, info.page * info.pageSize),
    pageInfo: info,
  }
}

export function inventoryCostingFiltersFromSearch(searchParams: InventoryCostingSearchParams): InventoryCostingFilters {
  const groupBy = oneSearchParam(searchParams.groupBy)
  const landedCostMethod = oneSearchParam(searchParams.landedCostMethod)
  const validGroupBy = COGS_GROUPS.includes(groupBy as CogsGroupBy) || INVENTORY_TURNOVER_GROUPS.includes(groupBy as InventoryTurnoverGroupBy)
    ? groupBy as InventoryCostingGroupBy
    : undefined
  return {
    asOf: dateSearchParam(searchParams.asOf),
    dateFrom: dateSearchParam(searchParams.dateFrom),
    dateTo: dateSearchParam(searchParams.dateTo),
    warehouseId: oneSearchParam(searchParams.warehouseId),
    categoryId: oneSearchParam(searchParams.categoryId),
    supplierId: oneSearchParam(searchParams.supplierId),
    product: oneSearchParam(searchParams.product),
    includeZero: oneSearchParam(searchParams.includeZero) === '1',
    groupBy: validGroupBy,
    landedCostMethod: LANDED_COST_METHODS.has(landedCostMethod as LandedCostMethod) ? landedCostMethod as LandedCostMethod : undefined,
    page: Number(oneSearchParam(searchParams.page) ?? 1),
    pageSize: Number(oneSearchParam(searchParams.pageSize) ?? 100),
  }
}

export function inventoryCostingFiltersForUi(filters: InventoryCostingFilters): InventoryCostingFilterUiValues {
  return {
    asOf: filters.asOf,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    warehouseId: filters.warehouseId,
    categoryId: filters.categoryId,
    supplierId: filters.supplierId,
    product: filters.product,
    includeZero: filters.includeZero,
    groupBy: filters.groupBy,
    landedCostMethod: filters.landedCostMethod,
    pageSize: String(filters.pageSize ?? DEFAULT_PAGE_SIZE),
  }
}

/**
 * o3d-rv4a: THE CREDIT THIS REPORT HAS TO ACCOUNT FOR, ATTRIBUTED THROUGH ITS OWN REVENUE KEYS.
 *
 * `byRevenueKey` is keyed exactly as `resolveCogsRevenueKeys` keys revenue — `L:<salesLineId>` where
 * the report attributes at line granularity, `<orderId>:<productId>` where it falls back to the
 * blended pair — so the credit lands in the same bucket as the revenue it reverses and is split
 * across groups by the same quantity share. The other two hold what could not be keyed at all.
 */
export type CogsCreditInput = {
  byRevenueKey: Map<string, ExactCredit>
  /** Named a sales line or product this report holds no revenue key for. */
  outsideReport: ExactCredit
  /** Named nothing keyable: no sales line, no product, or no order behind it. */
  unattributed: ExactCredit
}

/**
 * CREDIT ON EACH RECORDED BASIS, HELD EXACTLY — THE AMOUNTS AND EVERY VERDICT INPUT (o3d-rv4a r5).
 *
 * Round 5 first kept a second, Prisma.Decimal copy of this credit (`CreditBuckets`, shared by quantity
 * through a Decimal scaling helper since deleted) for the verdict, and the independent review found the two disagreeing where it
 * matters (H1): a credit share that equals the revenue share EXACTLY came out a nineteenth-digit sliver
 * smaller in Decimal, and the margin-% verdict's case 3 fired on it. So there is one copy, exact, and the
 * verdicts read it: `positive` is `Σ max(entry, 0)` per bucket, carried beside the signed total because a
 * signed total cannot bound anything on its own (o3d-la3n) — the same fields `CreditBuckets` carries,
 * with the same meaning, built by the same placement rule.
 */
export type ExactCredit = {
  net: ExactFigure
  gross: ExactFigure
  unknown: ExactFigure
  netPositive: ExactFigure
  grossPositive: ExactFigure
  unknownPositive: ExactFigure
  /** False when any entry could not be placed on a NET figure's basis (`creditPlacement`). */
  netBasisComplete: boolean
  grossBasisComplete: boolean
}

// The helpers below are exported for tests/analytics/cogs-exact-credit-parity.test.ts, which ties them to
// their Decimal originals in refund-credit-buckets.ts; nothing else should need them.
export function emptyExactCredit(): ExactCredit {
  const zero = ExactFigure.zero()
  return { net: zero, gross: zero, unknown: zero, netPositive: zero, grossPositive: zero, unknownPositive: zero, netBasisComplete: true, grossBasisComplete: true }
}

/** `addCredit` (refund-credit-buckets.ts), entry for entry, over exact figures. */
export function addExactCredit(into: ExactCredit, totalsBasis: string | null, amount: DecimalInput): void {
  const onNet = creditPlacement('NET', totalsBasis, amount)
  const onGross = creditPlacement('GROSS', totalsBasis, amount)
  const value = ExactFigure.of(amount)
  const positive = value.sign() > 0 ? value : ExactFigure.zero()
  const bucket = onNet.bucket
  into[bucket] = into[bucket].add(value)
  const positiveKey = `${bucket}Positive` as 'netPositive' | 'grossPositive' | 'unknownPositive'
  into[positiveKey] = into[positiveKey].add(positive)
  if (!onNet.placeable) into.netBasisComplete = false
  if (!onGross.placeable) into.grossBasisComplete = false
}

/** A quantity share of the credit — every bucket and every positive part scaled by the same exact q/Q. */
function shareExactCredit(credit: ExactCredit, part: ExactFigure, whole: ExactFigure): ExactCredit {
  return {
    net: credit.net.mulDiv(part, whole),
    gross: credit.gross.mulDiv(part, whole),
    unknown: credit.unknown.mulDiv(part, whole),
    netPositive: credit.netPositive.mulDiv(part, whole),
    grossPositive: credit.grossPositive.mulDiv(part, whole),
    unknownPositive: credit.unknownPositive.mulDiv(part, whole),
    netBasisComplete: credit.netBasisComplete,
    grossBasisComplete: credit.grossBasisComplete,
  }
}

export function sumExactCredits(parts: ExactCredit[]): ExactCredit {
  return {
    net: ExactFigure.sum(parts.map((part) => part.net)),
    gross: ExactFigure.sum(parts.map((part) => part.gross)),
    unknown: ExactFigure.sum(parts.map((part) => part.unknown)),
    netPositive: ExactFigure.sum(parts.map((part) => part.netPositive)),
    grossPositive: ExactFigure.sum(parts.map((part) => part.grossPositive)),
    unknownPositive: ExactFigure.sum(parts.map((part) => part.unknownPositive)),
    netBasisComplete: parts.every((part) => part.netBasisComplete),
    grossBasisComplete: parts.every((part) => part.grossBasisComplete),
  }
}

/** The credit that is this report's figures' own unit — NET, as `COGS_FIGURE_BASIS` says. */
function comparableExactCredit(credit: ExactCredit, basis: 'NET' | 'GROSS'): ExactFigure {
  return basis === 'NET' ? credit.net : credit.gross
}

function exactBasisComplete(credit: ExactCredit, basis: 'NET' | 'GROSS'): boolean {
  return basis === 'NET' ? credit.netBasisComplete : credit.grossBasisComplete
}

/** `[lower, upper]`, in the figure's unit, of credit left unsubtracted. Exact at both ends. */
export type ExactCreditInterval = { lower: ExactFigure; upper: ExactFigure }

/**
 * `unplacedCreditInterval` over exact figures: the buckets that are NOT the figure's unit, each worth
 * somewhere in `[Σ min(e, 0), Σ max(e, 0)]` — `total - positive` and `positive`.
 */
export function exactUnplacedInterval(credit: ExactCredit, basis: 'NET' | 'GROSS'): ExactCreditInterval {
  const parts: Array<[ExactFigure, ExactFigure]> = basis === 'NET'
    ? [[credit.gross, credit.grossPositive], [credit.unknown, credit.unknownPositive]]
    : [[credit.net, credit.netPositive], [credit.unknown, credit.unknownPositive]]
  return {
    lower: ExactFigure.sum(parts.map(([total, positive]) => total.sub(positive))),
    upper: ExactFigure.sum(parts.map(([, positive]) => positive)),
  }
}

/**
 * The credit a row could not absorb at all, because it publishes no figure (an `Unmatched` row) or because
 * the credit reached no row: even the same-basis part is missing, so it is added at BOTH endpoints.
 * (`offRowCreditSummary`'s interval in refund-credit-buckets.ts is the same formula.)
 */
export function exactUnabsorbedInterval(credit: ExactCredit, basis: 'NET' | 'GROSS'): ExactCreditInterval {
  const comparable = comparableExactCredit(credit, basis)
  const rest = exactUnplacedInterval(credit, basis)
  return { lower: comparable.add(rest.lower), upper: comparable.add(rest.upper) }
}

function sumExactIntervals(parts: ExactCreditInterval[]): ExactCreditInterval {
  return { lower: ExactFigure.sum(parts.map((part) => part.lower)), upper: ExactFigure.sum(parts.map((part) => part.upper)) }
}

/**
 * WHAT THE PERIOD FIGURES COULD NOT ABSORB, CARRIED UNROUNDED SO THE TOTALS CLASSIFY FROM THE FACT.
 *
 * o3d-la3n's finding, applied here: a bound is an INTERVAL, the endpoints ADD when figures are
 * summed, and the verdict is derived LAST, at the point of display. Reconstructing it from the rows'
 * published `refunds*Basis` strings would be the defect that issue is named for twice over — those
 * are SIGNED sums (a +120 and a -120 of gross credit cancel into a zero that is not negative) and
 * they are ROUNDED (summing rounded rows can publish a ceiling below the truth, o3d-l4zz).
 */
export type CogsCreditSummary = {
  /** Every row's credit, attributed. */
  attributed: ExactCredit
  unattributed: ExactCredit
  outsideReport: ExactCredit
  /** The interval, in NET terms, of credit missing from the period revenue/margin. Exact. */
  unaccountedInterval: ExactCreditInterval
  /** False when ANY credit was left out of the period figures, for any reason. */
  basisComplete: boolean
}

/** THIS REPORT'S REVENUE IS EX-VAT `SalesOrderLine.totalBase`, so a NET-basis credit is its unit. */
const COGS_FIGURE_BASIS = 'NET' as const

function emptyCogsCreditInput(): CogsCreditInput {
  return { byRevenueKey: new Map(), outsideReport: emptyExactCredit(), unattributed: emptyExactCredit() }
}

/**
 * Back-compatible wrapper: the rows alone, for callers that publish no bound.
 *
 * `aggregateCogsReport` is what `getCogsReport` uses, because the totals need the unrounded credit
 * interval and a row list cannot carry it.
 */
export function aggregateCogsRows(inputs: CogsAggregationInput[], groupBy: CogsGroupBy, credits?: CogsCreditInput): CogsReportRow[] {
  return aggregateCogsReport(inputs, groupBy, credits).rows
}

/**
 * THE PERIOD TOTALS, UNROUNDED — the only shape in which they can be summed soundly (o3d-rv4a r2,
 * Codex round 2 HIGH 2).
 *
 * o3d-la3n (#678) settled this rule and round 1 of this branch broke it: endpoints ADD when figures
 * are summed, and the verdict is derived LAST, from the unrounded interval. Round 1 derived the
 * verdict from the unrounded interval and then rebuilt the AMOUNTS by parsing the rows' own
 * six-decimal strings back into Decimals — so the `≤` was about one number and the figure beside it
 * was another. Codex's counterexample: a £1 line split across 300 groups rounds to 0.003333 per row,
 * whose 300 strings sum to 0.999900, while the true completed-basis total with £0.0001 of gross-basis
 * credit is 0.999916667. The published ceiling sat BELOW the truth — which is not a loose bound, it is
 * a false statement wearing a `≤`.
 *
 * So the aggregate travels unrounded — as `ExactFigure`, since o3d-rv4a r5 found Prisma.Decimal's own
 * twenty-significant-digit arithmetic to be a rounding too — and is rounded exactly once, by the page or
 * the CSV, toward its bound.
 * A consequence: the rows need not add up to the total on screen, because each is rounded on its own.
 * That is what DISPLAY_ROUNDING_NOTICE_COGS tells the reader. (Round 3 also claimed that making them
 * tally would falsify a figure; round 4 showed raising a ceiled total to the sum of ceiled rows is a
 * looser ceiling, not a false one, so that claim is withdrawn.)
 */
export type CogsUnroundedTotals = {
  qty: ExactFigure
  cogsBase: ExactFigure
  revenueBase: ExactFigure
  grossMarginBase: ExactFigure
  /**
   * o3d-002w: the COGS of the rows that carry a revenue figure, i.e. the cost `grossMarginBase` was taken
   * against. `revenueBase - cogsBaseWithRevenue === grossMarginBase` always; it equals `cogsBase` only when
   * every row is matched.
   */
  cogsBaseWithRevenue: ExactFigure
  revenueCapturedRows: number
}

export function aggregateCogsReport(
  inputs: CogsAggregationInput[],
  groupBy: CogsGroupBy,
  credits: CogsCreditInput = emptyCogsCreditInput(),
): { rows: CogsReportRow[]; credits: CogsCreditSummary; totals: CogsUnroundedTotals } {
  // A sales-order line (revenueKey = orderId:productId) can be fulfilled from
  // more than one group (e.g. split-warehouse dispatch produces two COGS
  // movements with the same revenueKey in different warehouse groups). Counting
  // the full line revenue in each group double-counts the report total
  // (cogs-audit scjz.50). Build per-line totals first, then allocate each line's
  // revenue across its groups in proportion to the qty fulfilled by that group.
  // Revenue and quantity held exactly: the share `revenue x q / Q` is kept as a quotient (o3d-rv4a r5).
  const lineRevenueByKey = new Map<string, { revenue: ExactFigure; totalQty: ExactFigure; revenueQty: ExactFigure | null }>()
  for (const input of inputs) {
    if (!input.revenueKey || input.revenueBase == null) continue
    const existing = lineRevenueByKey.get(input.revenueKey)
    if (existing) {
      existing.totalQty = existing.totalQty.add(ExactFigure.of(input.qty))
    } else {
      const revenueQty = input.revenueQty != null && ExactFigure.of(input.revenueQty).sign() === 1 ? ExactFigure.of(input.revenueQty) : null
      lineRevenueByKey.set(input.revenueKey, { revenue: ExactFigure.of(input.revenueBase), totalQty: ExactFigure.of(input.qty), revenueQty })
    }
  }

  const groups = new Map<string, {
    first: CogsAggregationInput
    qty: ExactFigure
    cogsBase: ExactFigure
    revenueCaptured: boolean
    unkeyedRevenue: ExactFigure
    qtyByRevenueKey: Map<string, ExactFigure>
    movementIds: Set<string>
    bundleRevenue: ExactFigure[]
    bundleCredit: ExactCredit[]
    possibleUnattributed: Map<string, ExactFigure>
  }>()

  for (const input of inputs) {
    const key = cogsGroupKey(input, groupBy)
    const existing = groups.get(key) ?? {
      first: input,
      qty: ExactFigure.zero(),
      cogsBase: ExactFigure.zero(),
      revenueCaptured: true,
      unkeyedRevenue: ExactFigure.zero(),
      qtyByRevenueKey: new Map<string, ExactFigure>(),
      movementIds: new Set<string>(),
      bundleRevenue: [] as ExactFigure[],
      bundleCredit: [] as ExactCredit[],
      possibleUnattributed: new Map<string, ExactFigure>(),
    }
    for (const rest of input.possibleUnattributed ?? []) existing.possibleUnattributed.set(rest.refundId, rest.amount)
    existing.qty = existing.qty.add(ExactFigure.of(input.qty))
    existing.cogsBase = existing.cogsBase.add(ExactFigure.of(input.cogsBase))
    if (input.bundleShare) {
      existing.bundleRevenue.push(input.bundleShare.revenue)
      if (input.bundleShare.credit) existing.bundleCredit.push(input.bundleShare.credit)
    } else if (input.revenueBase == null) {
      existing.revenueCaptured = false
    } else if (input.revenueKey) {
      existing.qtyByRevenueKey.set(input.revenueKey, (existing.qtyByRevenueKey.get(input.revenueKey) ?? ExactFigure.zero()).add(ExactFigure.of(input.qty)))
    } else {
      // Unkeyed revenue cannot be cross-group-deduped or qty-allocated; preserve
      // the prior per-row behaviour of summing it directly into the group.
      existing.unkeyedRevenue = existing.unkeyedRevenue.add(ExactFigure.of(input.revenueBase))
    }
    existing.movementIds.add(input.id)
    groups.set(key, existing)
  }

  // How many groups hold each line: what a line with no dispatched quantity is split by, below.
  const groupCountByRevenueKey = new Map<string, number>()
  for (const group of groups.values()) {
    for (const revKey of group.qtyByRevenueKey.keys()) groupCountByRevenueKey.set(revKey, (groupCountByRevenueKey.get(revKey) ?? 0) + 1)
  }

  // o3d-rv4a: the credit that reached a row, and the interval of credit nothing subtracted.
  const attributed: ExactCredit[] = []
  const unaccounted: ExactCreditInterval[] = []
  // The period totals, accumulated from the UNROUNDED group figures as each row is built — never
  // reconstructed afterwards from the rows' published strings (Codex round 2 HIGH 2, above).
  // Collected as parts and summed ONCE at the end: ExactFigure addition copies its quotient terms, so a
  // running total over thousands of groups would be quadratic in them.
  const totalParts = { qty: [] as ExactFigure[], cogsBase: [] as ExactFigure[], revenueBase: [] as ExactFigure[], grossMarginBase: [] as ExactFigure[], cogsWithRevenue: [] as ExactFigure[] }
  let revenueCapturedRows = 0
  const rows = [...groups.entries()]
    .map(([key, group]) => {
      // Sum this group's qty-proportional share of each line's revenue. When a
      // line's total fulfilled qty is zero or less (degenerate, e.g. fully reversed)
      // there is no quantity to share by, so it is split equally between the groups
      // holding the line: not dropped, and counted once in the totals.
      //
      // THE CREDIT AGAINST THAT LINE IS SHARED OUT BY THE SAME FACTOR, including the degenerate
      // split. Two halves of one subtraction have to be on one denominator: allocating revenue by
      // quantity share while charging every group the whole credit would understate margin by the
      // credit once per extra group — the mirror of the double-count scjz.50 fixed for revenue.
      const shares: ExactFigure[] = [group.unkeyedRevenue, ...group.bundleRevenue]
      const creditShares: ExactCredit[] = [...group.bundleCredit]
      for (const [revKey, groupQty] of group.qtyByRevenueKey) {
        const line = lineRevenueByKey.get(revKey)
        if (!line) continue
        const degenerate = line.totalQty.sign() <= 0
        // The denominator of the share: the quantity the line's revenue is denominated in when known (o3d-002w),
        // else the quantity dispatched in the window. A dispatch bigger than the line (kit/overship) is capped at
        // the whole line, never above it.
        const denominator = !degenerate && line.revenueQty != null && line.revenueQty.sub(line.totalQty).sign() > 0 ? line.revenueQty : line.totalQty
        // THE SHARE STAYS A QUOTIENT (o3d-rv4a r5). Round 4 computed `revenue x q / Q` as a Decimal, which
        // rounds it to twenty significant digits, and then published it at six decimals, rounding again.
        const equalPart = ExactFigure.of(1)
        const equalWhole = ExactFigure.of(groupCountByRevenueKey.get(revKey)!)
        shares.push(degenerate ? line.revenue.mulDiv(equalPart, equalWhole) : line.revenue.mulDiv(groupQty, denominator))
        // The credit raised in this period is subtracted IN FULL across the line's groups, shared by the quantity
        // dispatched in the window (not by the revenue denominator): the denominator already excludes refunded
        // units, so prorating the credit by it as well would take a never-shipped unit off twice.
        // The share is an exact quotient too (review H1: a Decimal share of it made an exactly-equal credit
        // and revenue unequal in the nineteenth digit).
        const credit = credits.byRevenueKey.get(revKey)
        if (credit) creditShares.push(degenerate ? shareExactCredit(credit, equalPart, equalWhole) : shareExactCredit(credit, groupQty, line.totalQty))
      }
      const groupRevenue = ExactFigure.sum(shares)
      const exactGroupCredits = sumExactCredits(creditShares)
      // Only the credit on this figure's OWN basis is the same unit as it, so only that is taken off.
      // Nothing is converted: on a mixed-rate order the rate behind a gross credit is not recoverable
      // from stored data (refund-basis-analytics.ts, o3d-w00's fail-closed conclusion).
      const revenueBase = group.revenueCaptured ? groupRevenue.sub(comparableExactCredit(exactGroupCredits, COGS_FIGURE_BASIS)) : null
      const grossMarginBase = revenueBase ? revenueBase.sub(group.cogsBase) : null
      // The ratio guard is `revenue > 0`, matching the Gross Margin report's `pctString` exactly
      // (o3d-kyey), so `marginFigureBoundExact`'s published case analysis is true OF THIS REPORT
      // and not merely of a report shaped like it. Its case 2 reasons that a non-positive revenue
      // pins published and true margin both to zero, which is a claim about that guard. Before
      // o3d-rv4a this report divided by a NEGATIVE revenue and published the sign-flipped quotient
      // (revenue -20 against 40 of cost printed +300%), which no case of that analysis covers — and
      // a negative revenue was unreachable then and is routine now that credit is subtracted.
      const grossMarginPct: ExactRoundable | null = revenueBase == null
        ? null
        : revenueBase.sign() === 1 ? new ExactRatio(grossMarginBase!, revenueBase, 100) : ExactFigure.zero()
      attributed.push(exactGroupCredits)
      const possible = [...group.possibleUnattributed.values()]
      const basisComplete = possible.length === 0 && exactBasisComplete(exactGroupCredits, COGS_FIGURE_BASIS)
      const ownUnplaced = exactUnplacedInterval(exactGroupCredits, COGS_FIGURE_BASIS)
      const unplaced = {
        lower: ExactFigure.sum([ownUnplaced.lower, ...possible.filter((amount) => amount.sign() < 0)]),
        upper: ExactFigure.sum([ownUnplaced.upper, ...possible.filter((amount) => amount.sign() > 0)]),
      }
      // There is no figure on an Unmatched row to subtract from, so even the same-basis credit is missing
      // from the period totals. `Unmatched` is the honest cell; a bounded zero would not be.
      unaccounted.push(group.revenueCaptured ? ownUnplaced : exactUnabsorbedInterval(exactGroupCredits, COGS_FIGURE_BASIS))
      // EVERY VERDICT INPUT IS EXACT (review H1): revenue, COGS and both ends of the credit interval.
      const linearBound = netLinearFigureBoundExact({ basisComplete, unplacedLower: unplaced.lower, unplacedUpper: unplaced.upper })
      const pctBound = grossMarginPct == null
        ? null
        : marginFigureBoundExact({ netRevenue: revenueBase!, cogs: group.cogsBase, unplacedLower: unplaced.lower, unplacedUpper: unplaced.upper, basisComplete })
      totalParts.qty.push(group.qty)
      totalParts.cogsBase.push(group.cogsBase)
      // A withheld figure contributes NOTHING, which is what its null has always meant to the totals —
      // and the credit that reached it is carried in `unaccounted` above, so it bounds them instead.
      if (revenueBase) totalParts.revenueBase.push(revenueBase)
      if (grossMarginBase) totalParts.grossMarginBase.push(grossMarginBase)
      if (revenueBase) totalParts.cogsWithRevenue.push(group.cogsBase)
      if (group.revenueCaptured) revenueCapturedRows += 1
      return {
        groupKey: key,
        groupLabel: cogsGroupLabel(group.first, groupBy),
        sku: groupBy === 'product' ? group.first.sku : null,
        productId: groupBy === 'product' ? group.first.productId : null,
        productName: groupBy === 'product' ? group.first.productName : null,
        categoryName: groupBy === 'category' ? group.first.categoryName : null,
        warehouseCode: groupBy === 'warehouse' ? group.first.warehouseCode : null,
        customerName: groupBy === 'customer' ? group.first.customerName : null,
        channel: groupBy === 'channel' ? group.first.channel : null,
        bundleSku: groupBy === 'product' ? group.first.bundle?.sku ?? null : null,
        bundleName: groupBy === 'product' ? group.first.bundle?.name ?? null : null,
        qty: group.qty,
        cogsBase: group.cogsBase,
        // Unrounded. Each figure is rounded once, where it is shown, toward ITS OWN bound — and the
        // ratio's bound is not the amounts'.
        revenueBase,
        revenueBaseBound: revenueBase ? linearBound : null,
        grossMarginBase,
        grossMarginBaseBound: grossMarginBase ? linearBound : null,
        grossMarginPct,
        grossMarginPctBound: pctBound,
        refundsNetBasis: exactGroupCredits.net,
        refundsGrossBasis: exactGroupCredits.gross,
        refundsUnknownBasis: exactGroupCredits.unknown,
        movementCount: group.movementIds.size,
        revenueCaptured: group.revenueCaptured,
      }
    })
    .sort((a, b) => {
      // Highest COGS first, compared exactly.
      const order = b.cogsBase.sub(a.cogsBase).sign()
      if (order !== 0) return order
      return a.groupLabel.localeCompare(b.groupLabel)
    })
  const totals: CogsUnroundedTotals = {
    qty: ExactFigure.sum(totalParts.qty),
    cogsBase: ExactFigure.sum(totalParts.cogsBase),
    revenueBase: ExactFigure.sum(totalParts.revenueBase),
    grossMarginBase: ExactFigure.sum(totalParts.grossMarginBase),
    cogsBaseWithRevenue: ExactFigure.sum(totalParts.cogsWithRevenue),
    revenueCapturedRows,
  }
  // Credit that reached no row at all bounds the period figures WHATEVER BASIS IT IS ON. A NET credit
  // is `placeable` — it is the figure's own unit — so a completeness flag read off the basis alone
  // would publish the period revenue as exact with a credit note missing from it. Existence is
  // decided from the INTERVAL, never a sum: +100 NET against -100 GROSS cancels across bases, and
  // +120 GROSS against -120 GROSS cancels within one while their ex-VAT values need not.
  // `offRowCreditSummary`'s interval, exactly: none of it was subtracted, so it is unabsorbed.
  const outsideReportCredit = credits.outsideReport
  const offRow = exactUnabsorbedInterval(sumExactCredits([credits.unattributed, outsideReportCredit]), COGS_FIGURE_BASIS)
  const unaccountedInterval = sumExactIntervals([...unaccounted, offRow])
  const attributedCredit = sumExactCredits(attributed)
  return {
    rows,
    totals,
    credits: {
      attributed: attributedCredit,
      unattributed: credits.unattributed,
      outsideReport: outsideReportCredit,
      unaccountedInterval,
      // Both halves, as o3d-kyey's totals do it: the per-entry placeability flag (which a signed sum
      // cannot reproduce — a +5 and a -5 of unplaceable credit sum to zero while neither was
      // placeable) AND an all-zero interval, which is the only statement that nothing at all was
      // left out. Either one false makes the period figures bounded.
      basisComplete: exactBasisComplete(attributedCredit, COGS_FIGURE_BASIS)
        && unaccountedInterval.lower.sign() === 0 && unaccountedInterval.upper.sign() === 0,
    },
  }
}

type TurnoverGroupMeta = {
  key: string
  label: string
  share: Decimal
  sku: string | null
  productId: string | null
  productName: string | null
  categoryName: string | null
  warehouseCode: string | null
  supplierName: string | null
}

function turnoverGroupMetas(
  input: InventoryTurnoverCogsAggregationInput | InventoryTurnoverSnapshotAggregationInput,
  groupBy: InventoryTurnoverGroupBy,
): TurnoverGroupMeta[] {
  switch (groupBy) {
    case 'category':
      return [{
        key: input.categoryName ?? 'uncategorised',
        label: input.categoryName ?? 'Uncategorised',
        share: new Prisma.Decimal(1),
        sku: null,
        productId: null,
        productName: null,
        categoryName: input.categoryName,
        warehouseCode: null,
        supplierName: null,
      }]
    case 'warehouse':
      return [{
        key: input.warehouseId ?? 'unknown-warehouse',
        label: input.warehouseCode ? `${input.warehouseCode} — ${input.warehouseName ?? ''}`.trim() : 'Unknown warehouse',
        share: new Prisma.Decimal(1),
        sku: null,
        productId: null,
        productName: null,
        categoryName: null,
        warehouseCode: input.warehouseCode,
        supplierName: null,
      }]
    case 'supplier': {
      if (input.suppliers.length === 0) return []
      const share = new Prisma.Decimal(1).div(input.suppliers.length)
      return input.suppliers.map((supplier) => ({
        key: supplier.id,
        label: supplier.name,
        share,
        sku: null,
        productId: null,
        productName: null,
        categoryName: null,
        warehouseCode: null,
        supplierName: supplier.name,
      }))
    }
    case 'product':
    default:
      return [{
        key: input.productId,
        label: `${input.sku} — ${input.productName}`,
        share: new Prisma.Decimal(1),
        sku: input.sku,
        productId: input.productId,
        productName: input.productName,
        categoryName: input.categoryName,
        warehouseCode: null,
        supplierName: null,
      }]
  }
}

export function aggregateInventoryTurnoverRows(
  cogsInputs: InventoryTurnoverCogsAggregationInput[],
  snapshotInputs: InventoryTurnoverSnapshotAggregationInput[],
  groupBy: InventoryTurnoverGroupBy,
  periodDays: number,
): InventoryTurnoverReportRow[] {
  const groups = new Map<string, {
    meta: TurnoverGroupMeta
    cogsBase: Decimal
    cogsEntryIds: Set<string>
    snapshotValueByDay: Map<string, Decimal>
  }>()

  const getGroup = (meta: TurnoverGroupMeta) => {
    const existing = groups.get(meta.key)
    if (existing) return existing
    const created = {
      meta,
      cogsBase: decimalZero(),
      cogsEntryIds: new Set<string>(),
      snapshotValueByDay: new Map<string, Decimal>(),
    }
    groups.set(meta.key, created)
    return created
  }

  for (const input of cogsInputs) {
    for (const meta of turnoverGroupMetas(input, groupBy)) {
      const group = getGroup(meta)
      group.cogsBase = group.cogsBase.add(toDecimal(input.cogsBase).mul(meta.share))
      group.cogsEntryIds.add(input.id)
    }
  }

  for (const input of snapshotInputs) {
    const day = dateOnly(input.snapshotDate)
    for (const meta of turnoverGroupMetas(input, groupBy)) {
      const group = getGroup(meta)
      group.snapshotValueByDay.set(day, (group.snapshotValueByDay.get(day) ?? decimalZero()).add(toDecimal(input.inventoryValueBase).mul(meta.share)))
    }
  }

  return [...groups.values()]
    .map((group) => {
      const snapshotValueTotal = [...group.snapshotValueByDay.values()].reduce((sum, value) => sum.add(value), decimalZero())
      const averageInventoryValueBase = group.snapshotValueByDay.size > 0 ? snapshotValueTotal.div(group.snapshotValueByDay.size) : decimalZero()
      const turnover = calculateInventoryTurnover({
        cogsBase: group.cogsBase,
        averageInventoryValueBase,
        periodDays,
      })
      return {
        groupKey: group.meta.key,
        groupLabel: group.meta.label,
        sku: group.meta.sku,
        productId: group.meta.productId,
        productName: group.meta.productName,
        categoryName: group.meta.categoryName,
        warehouseCode: group.meta.warehouseCode,
        supplierName: group.meta.supplierName,
        cogsBase: moneyString(group.cogsBase),
        averageInventoryValueBase: moneyString(averageInventoryValueBase),
        turnoverRatio: turnover.turnoverRatio,
        daysInventoryOutstanding: turnover.daysInventoryOutstanding,
        cogsEntryCount: group.cogsEntryIds.size,
        snapshotDayCount: group.snapshotValueByDay.size,
      }
    })
    .sort((a, b) => {
      const aRatio = a.turnoverRatio == null ? new Prisma.Decimal(-1) : toDecimal(a.turnoverRatio)
      const bRatio = b.turnoverRatio == null ? new Prisma.Decimal(-1) : toDecimal(b.turnoverRatio)
      if (aRatio.lt(bRatio)) return 1
      if (aRatio.gt(bRatio)) return -1
      return a.groupLabel.localeCompare(b.groupLabel)
    })
}

/**
 * Window-wide average inventory value for the turnover report total row.
 *
 * The per-group rows each divide their snapshot value total by that group's own
 * distinct-day count, so summing the per-group averages (different denominators)
 * yields a wrong portfolio daily average and turnover ratio (cogs-audit scjz.46).
 * Instead, build a single window-wide day→value map (summing every group's share
 * onto the same day) and divide by the distinct snapshot days across the window —
 * mirroring getAverageInventoryValueBase in inventory-snapshot.ts.
 */
export function aggregateInventoryTurnoverTotalAverage(
  snapshotInputs: InventoryTurnoverSnapshotAggregationInput[],
  groupBy: InventoryTurnoverGroupBy,
): { averageInventoryValueBase: Decimal; snapshotDayCount: number } {
  const valueByDay = new Map<string, Decimal>()
  for (const input of snapshotInputs) {
    const day = dateOnly(input.snapshotDate)
    for (const meta of turnoverGroupMetas(input, groupBy)) {
      valueByDay.set(day, (valueByDay.get(day) ?? decimalZero()).add(toDecimal(input.inventoryValueBase).mul(meta.share)))
    }
  }
  if (valueByDay.size === 0) {
    return { averageInventoryValueBase: decimalZero(), snapshotDayCount: 0 }
  }
  const total = [...valueByDay.values()].reduce((sum, value) => sum.add(value), decimalZero())
  return { averageInventoryValueBase: total.div(valueByDay.size), snapshotDayCount: valueByDay.size }
}

export function aggregateLandedCostMethods(inputs: LandedCostAggregationInput[]): LandedCostReport['methodSummary'] {
  const groups = new Map<LandedCostMethod, { count: number; goodsValueBase: Decimal; landedValueBase: Decimal }>()
  for (const input of inputs) {
    const existing = groups.get(input.method) ?? {
      count: 0,
      goodsValueBase: decimalZero(),
      landedValueBase: decimalZero(),
    }
    existing.count += 1
    existing.goodsValueBase = existing.goodsValueBase.add(toDecimal(input.goodsValueBase))
    existing.landedValueBase = existing.landedValueBase.add(toDecimal(input.landedValueBase))
    groups.set(input.method, existing)
  }
  return [...groups.entries()]
    .map(([method, group]) => ({
      method,
      poLineCount: group.count,
      goodsValueBase: moneyString(group.goodsValueBase),
      landedValueBase: moneyString(group.landedValueBase),
      upliftBase: moneyString(group.landedValueBase.sub(group.goodsValueBase)),
    }))
    .sort((a, b) => a.method.localeCompare(b.method))
}

async function loadProductMetas(productIds: string[]): Promise<Map<string, ProductMeta>> {
  const rows = productIds.length === 0
    ? []
    : await db.product.findMany({
        where: { id: { in: [...new Set(productIds)] } },
        select: {
          id: true,
          sku: true,
          name: true,
          stockUnit: true,
          category: { select: { name: true } },
          supplierProducts: { select: { supplier: { select: { id: true, name: true } } } },
        },
      })
  return new Map(rows.map((row) => [row.id, row]))
}

async function loadWarehouseMetas(warehouseIds: string[]): Promise<Map<string, WarehouseMeta>> {
  const rows = warehouseIds.length === 0
    ? []
    : await db.warehouse.findMany({
        where: { id: { in: [...new Set(warehouseIds)] } },
        select: { id: true, code: true, name: true },
      })
  return new Map(rows.map((row) => [row.id, row]))
}

export async function getInventoryValuationReport(filters: InventoryCostingFilters = {}, options: ReportOptions = {}): Promise<InventoryValuationReport> {
  // Default "today" is the London business day, the day convention getOnHandAsOf names its date-only as-of by.
  const asOf = filters.asOf ?? businessDateYmd(new Date())
  const snapshot = await getOnHandAsOf({
    asOf,
    warehouseId: filters.warehouseId,
    categoryId: filters.categoryId,
    supplierId: filters.supplierId,
    productSearch: filters.product?.trim() || undefined,
    excludeZero: !filters.includeZero,
  })
  const [productMetas, warehouseMetas] = await Promise.all([
    loadProductMetas(snapshot.rows.map((row) => row.productId)),
    loadWarehouseMetas(snapshot.rows.map((row) => row.warehouseId)),
  ])
  const allRows = snapshot.rows
    .map((row: OnHandAsOfRow): InventoryValuationReportRow | null => {
      const product = productMetas.get(row.productId)
      const warehouse = warehouseMetas.get(row.warehouseId)
      if (!product || !warehouse) return null
      return {
        productId: row.productId,
        warehouseId: row.warehouseId,
        sku: product.sku,
        productName: product.name,
        categoryName: product.category?.name ?? null,
        supplierNames: supplierNames(product),
        warehouseCode: warehouse.code,
        warehouseName: warehouse.name,
        stockUnit: product.stockUnit,
        qty: row.qty,
        unitCostBase: row.unitCostBase,
        totalValueBase: row.valueBase,
        glBalanceBase: null,
        glVarianceBase: null,
      }
    })
    .filter((row): row is InventoryValuationReportRow => row !== null)
    .sort((a, b) => a.sku.localeCompare(b.sku) || a.warehouseCode.localeCompare(b.warehouseCode))
  if (options.sortBy === 'name') allRows.sort(compareProductName) // stable: SKU and warehouse break ties

  const totals = allRows.reduce(
    (sum, row) => ({
      qty: sum.qty.add(toDecimal(row.qty)),
      totalValueBase: sum.totalValueBase.add(toDecimal(row.totalValueBase)),
    }),
    { qty: decimalZero(), totalValueBase: decimalZero() },
  )
  // The ledger balance is dated by LONDON day label (YYYY-MM-DD), never by the report's instant (snapshot.asOf is e.g. 2026-07-01T22:59:59.999Z, the last ms of that
  // London day): the lookup accepts only a date label and the stored balance is compared with it by label.
  const gl = await inventoryGlBalanceForDate(businessDateYmd(new Date(snapshot.asOf)), totals.totalValueBase, filters)
  const paged = paginate(allRows, filters, options)
  return {
    asOf: snapshot.asOf,
    generatedAt: snapshot.generatedAt,
    source: snapshot.source,
    anchorDate: snapshot.anchorDate,
    valueReplayReliable: snapshot.valueReplayReliable,
    missingValueMovementCount: snapshot.missingValueMovementCount,
    orphanWarehouseMovementCount: snapshot.orphanWarehouseMovementCount,
    currentValueDriftCount: snapshot.currentValueDriftCount,
    postAsOfRevaluationCount: snapshot.postAsOfRevaluationCount,
    staleSnapshotCount: snapshot.staleSnapshotCount,
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      qty: decimalString(totals.qty, 4),
      totalValueBase: moneyString(totals.totalValueBase),
      glBalanceBase: gl.glBalanceBase ? moneyString(gl.glBalanceBase) : null,
      glVarianceBase: gl.glVarianceBase ? moneyString(gl.glVarianceBase) : null,
    },
    // Reason-specific reliability notices so a revaluation/drift cause is not
    // misreported as missing value evidence (scjz.43/.44).
    notices: [
      ...gl.notices,
      (snapshot.missingValueMovementCount > 0 || snapshot.orphanWarehouseMovementCount > 0)
        ? 'This as-of valuation includes movements without value evidence or orphan warehouse movement rows.'
        : '',
      snapshot.postAsOfRevaluationCount > 0
        ? 'This as-of valuation draws on a cost basis affected by a later cost-layer revaluation that the as-of replay did not apply, so it is not point-in-time accurate.'
        : '',
      snapshot.staleSnapshotCount > 0
        ? 'This as-of valuation uses snapshot rows flagged not point-in-time accurate when written (backfilled from a later cost basis or with a missing-value movement baked in).'
        : '',
      snapshot.currentValueDriftCount > 0
        ? 'This valuation has cost-layer quantities that diverge from stock levels (orphan layers or stock/cost-layer desync).'
        : '',
    ].filter(Boolean),
  }
}

function revenueKey(input: RevenueKey): string {
  return `${input.orderId}:${input.productId}`
}

async function loadRevenueByOrderProduct(orderIds: string[]): Promise<{
  /** The orders among `orderIds` that count as invoiced revenue (invoiced-revenue-basis.ts). */
  invoicedOrderIds: Set<string>
  revenueByOrderProduct: Map<string, Decimal>
  /** o3d-002w: the ordered qty behind each revenue key's figure (sum over the product's lines). */
  qtyByOrderProduct: Map<string, Decimal>
  /** The same denominator per sales line, for the line-level revenue key (`L:<lineId>`). */
  qtyByLineId: Map<string, Decimal>
  orderMetaById: Map<string, { customerName: string | null; channel: string | null }>
  /** Units refunded per sales line. */
  refundedByLine: Map<string, Decimal>
  /** Each sales line's goods value: ex VAT, after every discount (order-figures.ts). */
  goodsByLineId: Map<string, Decimal>
}> {
  const rows: SalesOrderRevenueRow[] = orderIds.length === 0
    ? []
    : await db.salesOrder.findMany({
        where: { id: { in: [...new Set(orderIds)] } },
        select: {
          id: true,
          customerName: true,
          shoppingLinks: { select: { connector: true } },
          totalBase: true,
          taxBase: true,
          shippingBase: true,
          storeCreditForeign: true,
          storeCreditAssessment: true,
          fxRateToBase: true,
          lines: { select: { id: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, totalBase: true, qty: true } },
        },
      })
  // The revenue cohort. A dispatch of any other order keeps its COST in this report but gets no
  // revenue, so its row reads Unmatched instead of a margin set against revenue the other reports
  // do not count.
  const invoicedRows: Array<{ id: string }> = orderIds.length === 0
    ? []
    : await db.salesOrder.findMany({
        where: { id: { in: [...new Set(orderIds)] }, ...INVOICED_ORDER_WHERE },
        select: { id: true },
      })
  const invoicedOrderIds = new Set(invoicedRows.map((row) => row.id))
  // Units the line can still ever ship: ordered - refunded, never below what committed shipments already
  // cover (the rule allocation shrinks by, refund-unshipped-trim-plan). A refunded unit that never shipped
  // must leave the revenue denominator, because the credit for it is then subtracted IN FULL.
  const refundedByLine = new Map<string, Decimal>()
  const shippedByLine = new Map<string, Decimal>()
  if (invoicedOrderIds.size > 0) {
    const invoicedIds = [...invoicedOrderIds]
    const refundLines = await loadNettedRefundLines(db, { refund: { orderId: { in: invoicedIds } } })
    for (const refundLine of refundLines) {
      if (!refundLine.salesOrderLineId) continue
      refundedByLine.set(refundLine.salesOrderLineId, (refundedByLine.get(refundLine.salesOrderLineId) ?? toDecimal(0)).add(toDecimal(refundLine.qty)))
    }
    const committed = await db.shipmentLine.findMany({
      where: { shipment: { orderId: { in: invoicedIds }, status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
      select: { lineId: true, productId: true, qty: true, line: { select: { productId: true } } },
    })
    for (const shipped of committed) {
      if (shipped.line.productId !== shipped.productId) continue
      shippedByLine.set(shipped.lineId, (shippedByLine.get(shipped.lineId) ?? toDecimal(0)).add(toDecimal(shipped.qty)))
    }
  }
  const qtyByLineExact = new Map<string, ExactFigure>()
  // Summed EXACTLY and handed on as a Decimal holding every digit (a Decimal constructor does not round;
  // only Decimal arithmetic does). `.add` here would round a sum past twenty significant digits.
  const exactRevenueByOrderProduct = new Map<string, ExactFigure>()
  const revenueByOrderProduct = new Map<string, Decimal>()
  const exactQtyByOrderProduct = new Map<string, ExactFigure>()
  const orderMetaById = new Map<string, { customerName: string | null; channel: string | null }>()
  const goodsByLineId = new Map<string, Decimal>()
  for (const order of rows) {
    const channel = [...new Set(order.shoppingLinks.map((link) => link.connector))]
      .sort((a, b) => a.localeCompare(b))
      .join(',')
    orderMetaById.set(order.id, {
      customerName: order.customerName,
      channel: channel || 'manual',
    })
    if (!invoicedOrderIds.has(order.id)) continue
    const split = orderSplit(order)
    for (const [lineIndex, line] of order.lines.entries()) {
      const goods = split.lineGoods[lineIndex]!
      goodsByLineId.set(line.id, goods)
      if (!line.productId || isGiftCardLine(line)) continue
      const key = revenueKey({ orderId: order.id, productId: line.productId })
      exactRevenueByOrderProduct.set(key, (exactRevenueByOrderProduct.get(key) ?? ExactFigure.zero()).add(ExactFigure.of(goods)))
      if (line.qty != null) {
        const denominator = cogsRevenueDenominatorQty({ ordered: line.qty, refunded: line.id ? refundedByLine.get(line.id) : null, shipped: line.id ? shippedByLine.get(line.id) : null })
        if (line.id) qtyByLineExact.set(line.id, denominator)
        exactQtyByOrderProduct.set(key, (exactQtyByOrderProduct.get(key) ?? ExactFigure.zero()).add(denominator))
      }
    }
  }
  for (const [key, sum] of exactRevenueByOrderProduct) revenueByOrderProduct.set(key, toDecimal(sum.exactString()))
  const qtyByOrderProduct = new Map<string, Decimal>()
  for (const [key, sum] of exactQtyByOrderProduct) qtyByOrderProduct.set(key, toDecimal(sum.exactString()))
  const qtyByLineId = new Map<string, Decimal>()
  for (const [id, qty] of qtyByLineExact) qtyByLineId.set(id, toDecimal(qty.exactString()))
  return { invoicedOrderIds, revenueByOrderProduct, qtyByOrderProduct, qtyByLineId, orderMetaById, refundedByLine, goodsByLineId }
}

/**
 * The quantity a line's revenue is denominated in for the dispatch share: ordered minus refunded, but never
 * below what has shipped. WooCommerce keeps the line at the ORDERED qty and books a refund as a refund line,
 * so a 4 x 100 line with one unit refunded before dispatch ships 3 against a 400 line total and a 100 credit:
 * 400 x 3/3 - 100 = 300. Prorating over the ordered 4 as well would take the unit off twice (225).
 * A refund AFTER dispatch leaves shipped at 4, so the denominator stays 4 and the credit is still 100.
 */
export function cogsRevenueDenominatorQty(input: { ordered: DecimalInput; refunded?: DecimalInput | null; shipped?: DecimalInput | null }): ExactFigure {
  const ordered = ExactFigure.of(input.ordered)
  const refunded = input.refunded == null ? ExactFigure.zero() : ExactFigure.of(input.refunded)
  const shipped = input.shipped == null ? ExactFigure.zero() : ExactFigure.of(input.shipped)
  const remaining = ordered.sub(refunded)
  return remaining.sub(shipped).sign() >= 0 ? remaining : shipped
}

export type CogsRevenueRowInput = {
  orderId: string | null
  /** movement.productId (the consumed product — component for kit dispatch) */
  productId: string
  shipmentLine: { lineId: string; lineProductId: string | null; lineTotalBase: DecimalInput; lineQty?: DecimalInput | null } | null
}

/**
 * Resolve the revenue key + base for each COGS row, attributing revenue at
 * sales-LINE granularity where the shipment-line link makes it unambiguous, so
 * an order with two same-product lines at different prices/warehouses reports
 * each line's actual revenue instead of one qty-blended figure (scjz.67).
 *
 * Switch is all-or-nothing per (order, product): line-level keys are used only
 * when EVERY COGS row of that pair links to a sales line of the same product —
 * otherwise the blended order:product fallback is kept for the whole pair. This
 * avoids mixing the two keying schemes (which would double-count) and preserves
 * today's behaviour for kit-component dispatch (line product = kit ≠ component)
 * and legacy unlinked rows. Returned array is aligned to `rows`.
 */
export function resolveCogsRevenueKeys(
  rows: CogsRevenueRowInput[],
  revenueByOrderProduct: Map<string, Decimal>,
  qtyByOrderProduct: Map<string, Decimal> = new Map(),
  qtyByLineId: Map<string, Decimal> = new Map(),
): Array<{ revenueKey: string | null; revenueBase: Decimal | null; revenueQty: Decimal | null }> {
  const lineLevelByOrderProduct = new Map<string, boolean>()
  for (const row of rows) {
    if (!row.orderId) continue
    const opk = revenueKey({ orderId: row.orderId, productId: row.productId })
    const lineLinked = row.shipmentLine != null && row.shipmentLine.lineProductId === row.productId
    lineLevelByOrderProduct.set(opk, (lineLevelByOrderProduct.get(opk) ?? true) && lineLinked)
  }

  return rows.map((row) => {
    if (!row.orderId) return { revenueKey: null, revenueBase: null, revenueQty: null }
    const opk = revenueKey({ orderId: row.orderId, productId: row.productId })
    if (lineLevelByOrderProduct.get(opk) && row.shipmentLine) {
      return {
        revenueKey: `L:${row.shipmentLine.lineId}`,
        revenueBase: toDecimal(row.shipmentLine.lineTotalBase),
        revenueQty: qtyByLineId.get(row.shipmentLine.lineId) ?? (row.shipmentLine.lineQty == null ? null : toDecimal(row.shipmentLine.lineQty)),
      }
    }
    return { revenueKey: opk, revenueBase: revenueByOrderProduct.get(opk) ?? null, revenueQty: qtyByOrderProduct.get(opk) ?? null }
  })
}

/**
 * A REFUND LINE AS THIS REPORT HAS TO ATTRIBUTE IT (o3d-rv4a).
 *
 * `salesOrderLine` is preferred over the refund line's own `productId` for the same reason
 * `resolveCogsRevenueKeys` prefers the shipment line's: the sales line is what the revenue being
 * reversed is denominated in, and for a KIT the two products differ.
 */
export type CogsRefundLineInput = {
  totalBase: DecimalInput
  productId: string | null
  salesOrderLine: { id: string; orderId: string; productId: string | null } | null
  refund: { orderId: string; totalsBasis: string | null }
}

/**
 * THE PRODUCTS THIS VIEW IS ABOUT — `null` when no product filter is set, so everything is in scope
 * (o3d-rv4a r2, Codex round 2 HIGH 1).
 *
 * Round 1 tried to keep an operator's own filters out of the off-report credit buckets by narrowing
 * the refund QUERY to the orders behind the window's dispatches, and that conflated two questions.
 * The period is one question, answered identically for every basis-aware report by
 * `refundLinesRaisedInPeriodWhere`. WHICH PRODUCTS the view covers is the other, and the order test
 * could not answer it: a credit for a filtered-out sibling product sits on an INCLUDED order, so it
 * passed and landed in `outsideReport`, stamping a filtered view `≤` for a reason that has nothing to
 * do with the view. A marker that appears on every filtered view is a marker that stops being read.
 *
 * It is the set of product ids the filter ADMITS, resolved from `productWhere` — not the set of
 * products with a row in this window, which is a different and much smaller set. The difference is
 * load-bearing: a credit raised in this period against a product whose only dispatch was LAST period
 * has no row here and must still be loaded, because it is real credit against this view's subject
 * matter that this view's figures do not reflect. That is the other half of Codex's finding.
 */
export type CogsRefundProductScope = ReadonlySet<string> | null

/**
 * KEEP A CREDIT LINE UNLESS ITS PRODUCT IS PROVABLY ONE THE FILTER EXCLUDED — fail closed.
 *
 * The effective product is the SALES LINE's, falling back to the refund line's own, exactly as
 * `resolveCogsRefundCreditKeys` and `resolveCogsRevenueKeys` resolve it: for a kit the two differ, and
 * the sales line's is the one the reversed revenue was booked into.
 *
 * WHEN NO PRODUCT CAN BE RESOLVED THE LINE IS KEPT. A shipping or monetary-only credit line names no
 * product, so it cannot be shown to be about something the filter removed — and on an order holding
 * the filtered product it is partly about it. Only what is PROVABLY another product is dropped; what
 * cannot be proved out stays in and bounds the totals as `unattributed`. The same fail-closed rule the
 * basis buckets apply to a credit whose basis was never stamped, and the reason this is a named
 * function with its own test rather than a condition inside a loop.
 */
export function cogsRefundLineInProductScope(line: CogsRefundLineInput, scope: CogsRefundProductScope): boolean {
  if (scope == null) return true
  const productId = line.salesOrderLine?.productId ?? line.productId
  if (productId == null) return true
  return scope.has(productId)
}

/**
 * PUT EACH REFUND LINE IN THE BUCKET THE REVENUE IT REVERSES IS IN — or say it reached no bucket.
 *
 * `reportKeys` is the set of keys `resolveCogsRevenueKeys` actually produced for rows that carry
 * revenue, so this function never invents a key the report does not hold. It tries the line-level key
 * FIRST and the blended `<orderId>:<productId>` key second, because the two schemes are mutually
 * exclusive per (order, product): when the report is keying that pair by line, the pair key exists
 * nowhere in it, and attributing credit to a key no row holds would silently drop the credit while
 * the report claimed exactness.
 *
 * THE THREE OUTCOMES ARE DISTINCT AND ALL THREE ARE PUBLISHED. `attributed` reduces a row's revenue.
 * `outsideReport` named something real that this window has no revenue row for — a dispatch in
 * another period, or one whose revenue could not be matched — so it bounds the totals without
 * touching a row. `unattributed` named nothing keyable at all (a shipping or monetary-only credit
 * line), and bounds the totals for a different reason worth keeping separate: no product row could
 * EVER own it, so it will not appear on a widened date range either.
 */
export function resolveCogsRefundCreditKeys(
  lines: CogsRefundLineInput[],
  reportKeys: ReadonlySet<string>,
  productScope: CogsRefundProductScope,
): CogsCreditInput {
  const result = emptyCogsCreditInput()
  for (const line of lines) {
    // The report's own product filter, applied BEFORE attribution. A required parameter rather than an
    // optional one: round 1's whole failure was a scope decision nobody had to state.
    if (!cogsRefundLineInProductScope(line, productScope)) continue
    const lineKey = line.salesOrderLine ? `L:${line.salesOrderLine.id}` : null
    const productId = line.salesOrderLine?.productId ?? line.productId
    const orderId = line.salesOrderLine?.orderId ?? line.refund.orderId
    const pairKey = productId && orderId ? revenueKey({ orderId, productId }) : null
    const key = lineKey && reportKeys.has(lineKey)
      ? lineKey
      : pairKey && reportKeys.has(pairKey) ? pairKey : null
    if (key) {
      const credit = result.byRevenueKey.get(key) ?? emptyExactCredit()
      addExactCredit(credit, line.refund.totalsBasis, line.totalBase)
      result.byRevenueKey.set(key, credit)
      continue
    }
    addExactCredit(lineKey || pairKey ? result.outsideReport : result.unattributed, line.refund.totalsBasis, line.totalBase)
  }
  return result
}

/**
 * The period's credit, on the SAME window boundary the report's COGS entries use.
 *
 * ANCHORED TO `refundedAt`, NOT TO THE DISPATCH DATE, and the same PERIOD rule Gross Margin applies
 * (o3d-kyey) — literally the same expression, `refundLinesRaisedInPeriodWhere`, because round 1 of
 * o3d-rv4a claimed that agreement in a docstring and then broke it on the line below.
 *
 * EVERY REFUND RAISED IN THE PERIOD IS LOADED, and nothing else narrows this query. Round 1 added
 * `orderId: { in: sourceOrderIds }` — the orders behind this window's dispatches — reasoning that a
 * credit against any other order could never reach a row. It could not, and that is not the point: it
 * is still credit raised in this period that this period's published revenue does not reflect, so what
 * the report owes it is a BOUND, not silence. With that clause the report answered `exact` over a
 * period holding a credit note it had never loaded, while Gross Margin deducted the same credit from
 * the same product. The clause also failed at the job it was added for, since a credit for a
 * filtered-out sibling product rides on an INCLUDED order; the product filter is applied separately,
 * by `cogsRefundLineInProductScope`, where it can actually see the product.
 */
async function loadCogsRefundLines(from: Date, toExclusive: Date): Promise<{ lines: CogsRefundLineInput[]; unattributed: PeriodUnattributedRefund[] }> {
  const owedDespatches = await loadOwedDespatchOrderIds()
  const rows = await db.salesOrderRefundLine.findMany({
    where: { AND: [refundLinesRaisedInPeriodWhere(from, toExclusive), { refund: { order: { AND: [INVOICED_ORDER_WHERE, notHistoricalOrderWhere([...owedDespatches])] } } }] },
    select: {
      refundId: true,
      totalBase: true,
      totalForeign: true,
      productId: true,
      lineKind: true,
      salesOrderLineId: true,
      chargedTaxForeign: true,
      postedTaxRate: true,
      salesOrderLine: { select: { id: true, orderId: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true } },
      // The parent refund's basis marker governs what `totalBase` MEANS (o3d-w00/o3d-n8p). It is read
      // off the persisted column and never inferred from a note or a date.
      refund: {
        select: {
          orderId: true, totalsBasis: true, totalBase: true, totalForeign: true,
          order: { select: { totalBase: true, taxBase: true, shippingBase: true, fxRateToBase: true, storeCreditForeign: true, storeCreditAssessment: true, lines: { select: { id: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, totalBase: true, taxBase: true } } } },
        },
      },
    },
    take: COGS_REFUND_SOURCE_ROW_LIMIT + 1,
  })
  // Refuse rather than silently truncate: a dropped credit line is a revenue figure that is too high
  // and a bound marker that says it is exact.
  assertSourceLimit(rows.length, COGS_REFUND_SOURCE_ROW_LIMIT, 'COGS report refund source rows')
  // A refund with an amount and no lines is credit of the period too.
  const withoutLines = await db.salesOrderRefund.findMany({
    where: { AND: [refundLinesRaisedInPeriodWhere(from, toExclusive).refund, { deletedAt: null, lines: { none: {} }, order: { AND: [INVOICED_ORDER_WHERE, notHistoricalOrderWhere([...owedDespatches])] } }] },
    select: { id: true, orderId: true, totalsBasis: true, totalBase: true, totalForeign: true, order: { select: { totalBase: true, taxBase: true, shippingBase: true, fxRateToBase: true, storeCreditForeign: true, storeCreditAssessment: true, lines: { select: { id: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, totalBase: true, taxBase: true } } } } },
    take: COGS_REFUND_SOURCE_ROW_LIMIT + 1,
  })
  assertSourceLimit(withoutLines.length, COGS_REFUND_SOURCE_ROW_LIMIT, 'COGS report refund source rows')
  // The same split as Gross Margin (order-figures.ts): only refunds of goods, excluding VAT where the stored figures allow. Shipping, duty, fees
  // and gift cards are not sales. What cannot be converted keeps its recorded basis, and bounds the figures.
  const allocation = allocateRefundRows(rows, withoutLines)
  const lines = allocation.lines.flatMap(({ row, share }) => {
    const converted = share.unconverted.isZero()
    const amount = converted ? share.amount : share.unconverted
    if (share.part !== 'goods' || amount.isZero()) return []
    return [{ totalBase: amount, productId: row.productId, salesOrderLine: row.salesOrderLine, refund: { orderId: row.refund.orderId, totalsBasis: converted ? 'NET' : row.refund.totalsBasis } }]
  })
  return { lines, unattributed: allocation.unattributed }
}

/**
 * WHICH PRODUCTS THE REPORT'S OWN FILTER ADMITS, for scoping the period's credit to the view.
 *
 * Resolved from `productWhere(filters)` — the SAME predicate the COGS-entry query applies to its
 * movements — so the credit and the cost are scoped by one expression and cannot disagree about what
 * the operator asked for. `null` when no product filter is set, which is the common case and costs no
 * query at all.
 *
 * IT IS NOT THE SET OF PRODUCTS WITH A ROW IN THIS WINDOW. A credit raised this period against a
 * product last dispatched in an earlier one has no row here and must still be loaded; scoping to the
 * rows would reinstate exactly the blindness Codex round 2 found. The `warehouseId` filter has no
 * counterpart here because a credit line records no warehouse: a warehouse-filtered view can
 * therefore carry off-report credit for a dispatch from another warehouse, which makes its bound
 * WIDER than necessary. That is the safe direction — a loose bound is still a bound — and it is stated
 * rather than silently narrowed, which is the mistake round 1 made.
 */
async function cogsRefundProductScope(filters: InventoryCostingFilters): Promise<CogsRefundProductScope> {
  const where = productWhere(filters)
  if (Object.keys(where).length === 0) return null
  const rows = await db.product.findMany({
    where,
    select: { id: true },
    take: COGS_REFUND_PRODUCT_SCOPE_LIMIT + 1,
  })
  // Refuse rather than truncate, for the reason the refund-line load does: a product silently missing
  // from this set drops its credit, which is a revenue figure that is too high under an `exact`.
  assertSourceLimit(rows.length, COGS_REFUND_PRODUCT_SCOPE_LIMIT, 'COGS report refund product scope rows')
  return new Set(rows.map((row) => row.id))
}

/**
 * The COGS report when its refund-line or product-scope scan hit the row limit. Not a report of
 * zeros: it carries the row-limit notice, which makes every layout show dashes and "not computed".
 */
export function emptyCogsReportForSourceLimit(filters: InventoryCostingFilters, error: SourceScanTooLargeError): CogsReport {
  const zero = ExactFigure.zero()
  return {
    dateFrom: cogsPeriod(filters).dateFrom,
    dateTo: cogsPeriod(filters).dateTo,
    generatedAt: new Date().toISOString(),
    groupBy: isCogsGroupBy(filters.groupBy) ? filters.groupBy : 'product',
    rows: [],
    pageInfo: { page: 1, pageSize: filters.pageSize ?? DEFAULT_PAGE_SIZE, totalRows: 0, totalPages: 1, hasNextPage: false, hasPreviousPage: false },
    totals: {
      qty: zero, cogsBase: zero, revenueBase: zero, revenueBaseBound: 'exact', grossMarginBase: zero, grossMarginBaseBound: 'exact', cogsBaseWithRevenue: zero,
      refundsNetBasis: zero, refundsGrossBasis: zero, refundsUnknownBasis: zero,
      refundsUnattributedNetBasis: zero, refundsUnattributedGrossBasis: zero, refundsUnattributedUnknownBasis: zero,
      refundsOutsideReportNetBasis: zero, refundsOutsideReportGrossBasis: zero, refundsOutsideReportUnknownBasis: zero,
      revenueCapturedRows: 0, glBalanceBase: null, glVarianceBase: null,
    },
    notices: [sourceLimitNotice(error)],
  }
}

/**
 * Give each bundle component row its share of its bundle line's revenue and credit. A credit that names the bundle's product but no line goes to the
 * first line of that product in the order. The amounts are split by (component, warehouse), and the first row of each takes its share.
 */
async function shareBundleLines(
  inputs: CogsAggregationInput[],
  bundleLineIdByRow: Array<string | null>,
  lines: BundleLine[],
  refundedByLine: Map<string, Decimal>,
  credits: CogsCreditInput,
): Promise<void> {
  if (lines.length === 0) return
  const places = currencyMinorUnit(await getBaseCurrencyCode()).decimalPlaces()
  for (const line of lines) {
    const revenue = bundleLineRevenue(line, cogsRevenueDenominatorQty({ ordered: line.orderedQty, refunded: refundedByLine.get(line.lineId), shipped: line.shippedQty }))
    const keys = [`L:${line.lineId}`, revenueKey({ orderId: line.orderId, productId: line.productId })]
    const found = keys.flatMap((key) => {
      const credit = credits.byRevenueKey.get(key)
      credits.byRevenueKey.delete(key)
      return credit ? [credit] : []
    })
    const credit = found.length > 0 ? sumExactCredits(found) : null
    const revenueShares = splitByCost(line.units, revenue, places)
    const creditShares = credit ? splitExactCredit(credit, line.units, places) : null
    const given = new Set<string>()
    inputs.forEach((input, index) => {
      if (bundleLineIdByRow[index] !== line.lineId) return
      const key = bundleUnitKey(input.productId, input.warehouseId)
      const first = !given.has(key)
      given.add(key)
      input.bundleShare = {
        revenue: (first ? revenueShares.get(key) : undefined) ?? ExactFigure.zero(),
        credit: (first ? creditShares?.get(key) : undefined) ?? null,
      }
    })
  }
}

/** Each basis of a credit split the same way as the revenue; its positive and negative entries separately, so no bound changes sign. */
function splitExactCredit(credit: ExactCredit, units: BundleSplitUnit[], places: number): Map<string, ExactCredit> {
  const part = (total: ExactFigure, positive: ExactFigure) => {
    const positives = splitByCost(units, positive, places)
    const negatives = splitByCost(units, total.sub(positive), places)
    return new Map(units.map((unit) => [unit.key, { total: positives.get(unit.key)!.add(negatives.get(unit.key)!), positive: positives.get(unit.key)! }]))
  }
  const net = part(credit.net, credit.netPositive)
  const gross = part(credit.gross, credit.grossPositive)
  const unknown = part(credit.unknown, credit.unknownPositive)
  return new Map(units.map((unit) => [unit.key, {
    net: net.get(unit.key)!.total,
    netPositive: net.get(unit.key)!.positive,
    gross: gross.get(unit.key)!.total,
    grossPositive: gross.get(unit.key)!.positive,
    unknown: unknown.get(unit.key)!.total,
    unknownPositive: unknown.get(unit.key)!.positive,
    netBasisComplete: credit.netBasisComplete,
    grossBasisComplete: credit.grossBasisComplete,
  }]))
}

/**
 * The COGS period, resolved by the SAME function the Gross Margin (sales analytics) report uses, so the two agree for every input: the default is the 30 London days
 * ending London today (not 31), a From after the To collapses to the To day, and a To-only request whose default From is later than the To collapses the same way.
 */
function cogsPeriod(filters: { dateFrom?: string; dateTo?: string }): { dateFrom: string; dateTo: string; from: Date; toExclusive: Date } {
  const period = londonPeriod(filters, new Date(), 30)
  return { dateFrom: utcDateOnly(period.fromLabel), dateTo: utcDateOnly(period.toLabel), from: period.dateFrom, toExclusive: period.dateToExclusive }
}

export async function getCogsReport(filters: InventoryCostingFilters = {}, options: ReportOptions = {}): Promise<CogsReport> {
  const { dateFrom, dateTo, from, toExclusive } = cogsPeriod(filters)
  // The CREDIT window is the SAME London-day window as the cost/revenue window above (o3d-bo89l): it is the expression the Gross Margin report loads
  // (refundLinesRaisedInPeriodWhere over the sales-analytics London period), so the two agree on the credit they subtract
  // (tests/analytics/cogs-report-refund-basis.test.ts) and a refund raised in the boundary hour is netted against the revenue booked in the same period.
  const creditFrom = from
  const creditToExclusive = toExclusive
  const groupBy = isCogsGroupBy(filters.groupBy) ? filters.groupBy : 'product'
  const cogsWhere: Prisma.CogsEntryWhereInput = {
    createdAt: { gte: from, lt: toExclusive },
    movement: {
      // COGS currently comes from outbound inventory consumption. Those
      // movements leave stock through fromWarehouseId; extend this if a future
      // COGS-producing movement records the warehouse on another side.
      ...(filters.warehouseId ? { fromWarehouseId: filters.warehouseId } : {}),
      // COGS/margin must be SALES cost only. cogs_entries are also written for
      // PRODUCTION_OUT (capitalised into the output layer, not expensed),
      // negative ADJUSTMENT write-offs, supplier returns (ADJUSTMENT) and
      // PURCHASE_REVERSAL — none of which are customer COGS and none of which
      // carry sales revenue. Restricting to SALE_DISPATCH (consistent with the
      // turnover and margin-analytics reports) avoids understating gross margin
      // by netting revenue-less consumption cost against sales.
      type: StockMovementType.SALE_DISPATCH,
      product: productWhere(filters),
    },
  }
  const allRows: CogsEntryRow[] = []
  let cursor: { id: string } | undefined
  while (true) {
    const chunk: CogsEntryRow[] = await db.cogsEntry.findMany({
      where: cogsWhere,
      select: {
        id: true,
        qty: true,
        totalCostBase: true,
        createdAt: true,
        movement: {
          select: {
            id: true,
            referenceType: true,
            referenceId: true,
            fromWarehouseId: true,
            toWarehouseId: true,
            product: {
              select: {
                id: true,
                sku: true,
                name: true,
                stockUnit: true,
                category: { select: { name: true } },
                supplierProducts: { select: { supplier: { select: { id: true, name: true } } } },
              },
            },
            fromWarehouse: { select: { id: true, code: true, name: true } },
            toWarehouse: { select: { id: true, code: true, name: true } },
            // Line-granularity revenue link (4pz6.1): when present, attribute each
            // sales line's actual revenue instead of the blended order:product
            // figure (scjz.67).
            shipmentLine: { select: { lineId: true, line: { select: { id: true, productId: true, giftCard: true, qty: true } } } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SOURCE_SCAN_PAGE_SIZE,
      ...(cursor ? { cursor, skip: 1 } : {}),
    })
    allRows.push(...chunk)
    if (chunk.length < SOURCE_SCAN_PAGE_SIZE) break
    cursor = { id: chunk[chunk.length - 1]!.id }
  }
  // Selling a gift card is not a sale (order-figures.ts): its dispatch is in no figure here, as in Gross Margin.
  const isGiftCardDispatch = (row: CogsEntryRow) => row.movement.shipmentLine?.line.giftCard === true
  const rows = allRows.filter((row) => !isGiftCardDispatch(row))
  const giftCardCost = ExactFigure.sum(allRows.filter(isGiftCardDispatch).map((row) => ExactFigure.of(row.totalCostBase)))
  const sourceOrderIds = rows
    .map((row) => row.movement.referenceType === 'SalesOrder' ? row.movement.referenceId : null)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const { invoicedOrderIds, revenueByOrderProduct, qtyByOrderProduct, qtyByLineId, orderMetaById, refundedByLine, goodsByLineId } = await loadRevenueByOrderProduct(sourceOrderIds)
  // A dispatch of a product other than its sales line's is a bundle component: the line's value is split over the components (below), and these
  // rows take no part in the matching of the other rows, so a component also sold on its own line is not mixed with it.
  const bundleLineIdByRow = rows.map((row) => {
    const link = row.movement.shipmentLine
    if (options.bundleSplit === false || !link?.line.productId || link.line.productId === row.movement.product.id) return null
    return link.lineId
  })
  const bundleLines = new Map((await loadBundleLines([...new Set(bundleLineIdByRow.filter((id): id is string => id != null))], from, toExclusive))
    .map((line) => [line.lineId, line]))
  const resolvedRevenue = resolveCogsRevenueKeys(
    rows.map((row, index) => ({
      // Revenue (including the shipment-line link, which carries its own line total) only for invoiced orders.
      orderId: !bundleLineIdByRow[index] && row.movement.referenceType === 'SalesOrder' && row.movement.referenceId != null && invoicedOrderIds.has(row.movement.referenceId) ? row.movement.referenceId : null,
      productId: row.movement.product.id,
      shipmentLine: row.movement.shipmentLine && goodsByLineId.has(row.movement.shipmentLine.lineId)
        ? {
            lineId: row.movement.shipmentLine.lineId,
            lineProductId: row.movement.shipmentLine.line.productId,
            lineTotalBase: goodsByLineId.get(row.movement.shipmentLine.lineId)!,
            lineQty: row.movement.shipmentLine.line.qty,
          }
        : null,
    })),
    revenueByOrderProduct,
    qtyByOrderProduct,
    qtyByLineId,
  )
  const inputs: CogsAggregationInput[] = rows.map((row, index) => {
    const product = row.movement.product
    const warehouse = row.movement.fromWarehouse ?? row.movement.toWarehouse
    const orderId = row.movement.referenceType === 'SalesOrder' ? row.movement.referenceId : null
    const meta = orderId ? orderMetaById.get(orderId) : undefined
    const { revenueKey: key, revenueBase, revenueQty } = resolvedRevenue[index]!
    const bundleLine = bundleLineIdByRow[index] ? bundleLines.get(bundleLineIdByRow[index]!) : undefined
    return {
      bundle: bundleLine ? { productId: bundleLine.productId, sku: bundleLine.sku, name: bundleLine.name } : null,
      id: row.movement.id,
      qty: row.qty,
      cogsBase: row.totalCostBase,
      productId: product.id,
      sku: product.sku,
      productName: product.name,
      categoryName: product.category?.name ?? null,
      warehouseId: warehouse?.id ?? null,
      warehouseCode: warehouse?.code ?? null,
      warehouseName: warehouse?.name ?? null,
      customerName: meta?.customerName ?? null,
      channel: meta?.channel ?? null,
      revenueKey: key,
      revenueBase,
      revenueQty,
    }
  })
  // o3d-rv4a: the period's credit, keyed through the SAME revenue keys the rows are built from, so a
  // credit lands in the bucket of the revenue it reverses. The PERIOD decides what is loaded and the
  // report's own product filter decides what is in scope — two questions, two mechanisms (Codex r2).
  const [periodRefunds, productScope] = await Promise.all([
    loadCogsRefundLines(creditFrom, creditToExclusive),
    cogsRefundProductScope(filters),
  ])
  // The bundle lines that have revenue in this view, and the keys their refunds arrive under.
  const sharedLines = [...bundleLines.values()]
    .filter((line) => invoicedOrderIds.has(line.orderId))
    .sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0))
  // ONLY the keys that actually carry revenue. A key whose revenue could not be resolved holds no
  // figure for a credit to reduce, so credit naming it belongs in the off-report buckets, not on a
  // row that would then publish a bounded number it never computed.
  const reportRevenueKeys = new Set<string>(
    resolvedRevenue
      .filter((resolved) => resolved.revenueKey != null && resolved.revenueBase != null)
      .map((resolved) => resolved.revenueKey!),
  )
  for (const line of sharedLines) reportRevenueKeys.add(`L:${line.lineId}`).add(revenueKey({ orderId: line.orderId, productId: line.productId }))
  // A view filtered to a component still takes that component's share of the bundle's refunds.
  const scope = productScope ? new Set([...productScope, ...sharedLines.map((line) => line.productId)]) : null
  const credits = resolveCogsRefundCreditKeys(periodRefunds.lines, reportRevenueKeys, scope)
  // Money no refund line carries reaches no row: it is credit on no product, and it widens the bound of every dispatch it could belong to.
  const unattributedRest = { net: ExactFigure.zero(), unconverted: ExactFigure.zero() }
  const possibleByOrderProduct = new Map<string, Array<{ refundId: string; amount: ExactFigure }>>()
  for (const rest of periodRefunds.unattributed) {
    // The report's product filter applies to this money as it does to refund lines.
    const reach = unattributedRefundReach(rest.orderLines, (line) => line.productId ?? null, scope)
    if (!reach.counted) continue
    const amount = ExactFigure.of(rest.value)
    addExactCredit(credits.unattributed, rest.converted ? 'NET' : rest.totalsBasis, rest.value)
    const basis = rest.converted ? 'net' : 'unconverted'
    unattributedRest[basis] = unattributedRest[basis].add(amount)
    for (const productId of reach.keys) {
      const key = revenueKey({ orderId: rest.orderId, productId })
      possibleByOrderProduct.set(key, [...(possibleByOrderProduct.get(key) ?? []), { refundId: rest.refundId, amount }])
    }
  }
  inputs.forEach((input, index) => {
    const movement = rows[index]!.movement
    if (movement.referenceType !== 'SalesOrder' || !movement.referenceId) return
    input.possibleUnattributed = possibleByOrderProduct.get(revenueKey({ orderId: movement.referenceId, productId: input.bundle?.productId ?? input.productId }))
  })
  await shareBundleLines(inputs, bundleLineIdByRow, sharedLines.map((line) => ({ ...line, totalBase: goodsByLineId.get(line.lineId) ?? 0 })), refundedByLine, credits)
  // THE TOTALS COME UP UNROUNDED (Codex round 2 HIGH 2). They used to be rebuilt here by parsing the
  // rows' own six-decimal strings back into Decimals, so the amount was a sum of 300 roundings while
  // the `≤` beside it was derived from the unrounded credit interval — and the advertised ceiling came
  // out below the truth. o3d-la3n's rule, applied: sum unrounded, derive the verdict last, round once.
  const { rows: groupRows, credits: creditSummary, totals } = aggregateCogsReport(inputs, groupBy, credits)
  // The verdict is derived HERE, once, from the interval the rows carried up unrounded — not folded
  // from the rows' own verdicts and not rebuilt from their published (signed, rounded) credit
  // columns. That is o3d-la3n's whole finding: endpoints add, magnitudes matter, classify last.
  const totalsBound = netLinearFigureBoundExact({
    basisComplete: creditSummary.basisComplete,
    unplacedLower: creditSummary.unaccountedInterval.lower,
    unplacedUpper: creditSummary.unaccountedInterval.upper,
  })
  // The credit footers: every row's credit PLUS the credit that reached no row. That second part is
  // why a credit footer can differ from its column by more than rounding (Codex r5 MEDIUM 1).
  const reportCredits = sumExactCredits([creditSummary.attributed, creditSummary.unattributed, creditSummary.outsideReport])
  const gl = options.glComparison === false
    ? { glBalanceBase: null, glVarianceBase: null, notices: [] as string[] }
    : await cogsGlMovementForPeriod(dateFrom, dateTo, totals.cogsBase, filters)
  const paged = paginate(groupRows, filters, options)
  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    groupBy,
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      // UNROUNDED (o3d-rv4a r5). Each is rounded once by the page or the CSV, toward the bound beside it.
      qty: totals.qty,
      cogsBase: totals.cogsBase,
      revenueBase: totals.revenueBase,
      revenueBaseBound: totalsBound,
      grossMarginBase: totals.grossMarginBase,
      grossMarginBaseBound: totalsBound,
      cogsBaseWithRevenue: totals.cogsBaseWithRevenue,
      refundsNetBasis: reportCredits.net,
      refundsGrossBasis: reportCredits.gross,
      refundsUnknownBasis: reportCredits.unknown,
      refundsUnattributedNetBasis: creditSummary.unattributed.net,
      refundsUnattributedGrossBasis: creditSummary.unattributed.gross,
      refundsUnattributedUnknownBasis: creditSummary.unattributed.unknown,
      refundsOutsideReportNetBasis: creditSummary.outsideReport.net,
      refundsOutsideReportGrossBasis: creditSummary.outsideReport.gross,
      refundsOutsideReportUnknownBasis: creditSummary.outsideReport.unknown,
      revenueCapturedRows: totals.revenueCapturedRows,
      glBalanceBase: gl.glBalanceBase,
      glVarianceBase: gl.glVarianceBase,
    },
    notices: [
      ...gl.notices,
      groupRows.some((row) => !row.revenueCaptured)
        // o3d-rv4a r5, Codex round 5 MEDIUM 2: what the report DOES with credit around an Unmatched row. A
        // row is withheld if ANY of its movements cannot be matched; credit against a line it DID match is
        // still attributed to the row (its credit columns), and only credit naming a line or product the
        // report holds no revenue for goes to the off-report totals.
        ? 'Revenue and margin are shown only where every COGS movement in a row can be matched to a sales order line for the same product; otherwise the row reads Unmatched. The Gross margin total covers only those matched rows: it is the revenue total less the COGS of the matched rows, not less the whole COGS total. Credit against a line such a row did match still appears in that row\u2019s credit columns, with no revenue to come off; credit naming a line or product the report has no revenue for is shown in the off-report credit totals.'
        : '',
      // o3d-rv4a: this report is no longer refund-blind. Revenue is the dispatch's ex-VAT sales-line
      // revenue LESS the net-basis credit raised in the period; the gross-basis and unproven-basis
      // credit is published beside it and bounds the figures rather than being converted or guessed.
      unattributedRefundNote(
        unattributedRest.net.sign() === 0 ? null : unattributedRest.net.exactString(),
        unattributedRest.unconverted.sign() === 0 ? null : unattributedRest.unconverted.exactString(),
      ) ?? '',
      REFUND_BASIS_NOTICE_COGS_MARGIN,
      GIFT_CARD_NOTICE,
      giftCardCost.sign() === 0 ? '' : `Cost of ${giftCardCost.exactString()} booked against dispatches of gift card lines is left out of this report.`,
      bundleLines.size > 0
        ? 'A bundle is sold as one product and dispatched as its components: its net sales value and its refunds are split over the components by their share of cost (by quantity where all cost nothing), and each such row names the bundle.'
        : '',
      // o3d-rv4a r3/r4: rows and totals are each rounded for display on their own, and the totals cover
      // every page, so the visible column may not add up to the footer. Shown always, because the
      // sentence claims nothing that depends on the currency, the bounds or the page (Codex r4 MEDIUM 1).
      DISPLAY_ROUNDING_NOTICE_COGS,
    ].filter(Boolean),
  }
}

export function assertInventoryTurnoverSourceLimit(rowCount: number, limit: number, source: 'COGS' | 'snapshot'): void {
  if (rowCount <= limit) return
  throw new InventoryTurnoverSourceLimitError(source, rowCount, limit)
}

export function emptyInventoryTurnoverReportForSourceLimit(filters: InventoryCostingFilters, error: SourceScanTooLargeError): InventoryTurnoverReport {
  const dateFrom = filters.dateFrom ?? daysAgo(90)
  const dateTo = filters.dateTo ?? today()
  const window = normalizeVelocityWindow({ dateFrom, dateTo })
  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    groupBy: isInventoryTurnoverGroupBy(filters.groupBy) ? filters.groupBy : 'product',
    periodDays: window.days,
    rows: [],
    pageInfo: {
      page: 1,
      pageSize: filters.pageSize ?? DEFAULT_PAGE_SIZE,
      totalRows: 0,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
    },
    totals: {
      cogsBase: '0.000000',
      averageInventoryValueBase: '0.000000',
      turnoverRatio: null,
      daysInventoryOutstanding: null,
      cogsEntryCount: 0,
      snapshotDayCount: 0,
    },
    notices: [sourceLimitNotice(error)],
  }
}

export async function getInventoryTurnoverReport(filters: InventoryCostingFilters = {}, options: ReportOptions = {}): Promise<InventoryTurnoverReport> {
  const client = options.client ?? db
  const dateFrom = filters.dateFrom ?? daysAgo(90)
  const dateTo = filters.dateTo ?? today()
  const window = normalizeVelocityWindow({ dateFrom, dateTo })
  // COGS is windowed on the London business days the snapshots are labelled by; the snapshot range below is by LABEL (date-only), which needs no instant.
  const { from, toExclusive } = businessWindow(dateFrom, dateTo, daysAgo(90), today())
  const snapshotFrom = window.dateFrom
  const snapshotTo = window.dateTo
  const groupBy = isInventoryTurnoverGroupBy(filters.groupBy) ? filters.groupBy : 'product'
  const periodDays = window.days
  const productFilter = productWhere(filters)

  const cogsRows: CogsEntryRow[] = await client.cogsEntry.findMany({
    where: {
      createdAt: { gte: from, lt: toExclusive },
      movement: {
        type: StockMovementType.SALE_DISPATCH,
        ...(filters.warehouseId ? { fromWarehouseId: filters.warehouseId } : {}),
        product: productFilter,
      },
    },
    select: {
      id: true,
      qty: true,
      totalCostBase: true,
      createdAt: true,
      movement: {
        select: {
          id: true,
          referenceType: true,
          referenceId: true,
          fromWarehouseId: true,
          toWarehouseId: true,
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              stockUnit: true,
              category: { select: { name: true } },
              supplierProducts: { select: { supplier: { select: { id: true, name: true } } } },
            },
          },
          fromWarehouse: { select: { id: true, code: true, name: true } },
          toWarehouse: { select: { id: true, code: true, name: true } },
        },
      },
    },
    // Newest-first keeps the limit probe deterministic; LIMIT + 1 always
    // rejects before any truncated newest-only sample can be reported.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: INVENTORY_TURNOVER_COGS_SOURCE_ROW_LIMIT + 1,
  })
  assertInventoryTurnoverSourceLimit(cogsRows.length, INVENTORY_TURNOVER_COGS_SOURCE_ROW_LIMIT, 'COGS')

  const snapshotRows: InventoryTurnoverSnapshotRow[] = await client.inventorySnapshot.findMany({
    where: {
      snapshotDate: { gte: snapshotFrom, lte: snapshotTo },
      ...(filters.warehouseId ? { warehouseId: filters.warehouseId } : {}),
      product: productFilter,
    },
    select: {
      id: true,
      snapshotDate: true,
      productId: true,
      warehouseId: true,
      valueBase: true,
      product: {
        select: {
          id: true,
          sku: true,
          name: true,
          stockUnit: true,
          category: { select: { name: true } },
          supplierProducts: { select: { supplier: { select: { id: true, name: true } } } },
        },
      },
      warehouse: { select: { id: true, code: true, name: true } },
    },
    orderBy: [{ snapshotDate: 'desc' }, { id: 'desc' }],
    take: INVENTORY_TURNOVER_SNAPSHOT_SOURCE_ROW_LIMIT + 1,
  })
  assertInventoryTurnoverSourceLimit(snapshotRows.length, INVENTORY_TURNOVER_SNAPSHOT_SOURCE_ROW_LIMIT, 'snapshot')

  const cogsInputs: InventoryTurnoverCogsAggregationInput[] = cogsRows.map((row) => {
    const product = row.movement.product
    const warehouse = row.movement.fromWarehouse ?? row.movement.toWarehouse
    return {
      id: row.id,
      cogsBase: row.totalCostBase,
      productId: product.id,
      sku: product.sku,
      productName: product.name,
      categoryName: product.category?.name ?? null,
      warehouseId: warehouse?.id ?? null,
      warehouseCode: warehouse?.code ?? null,
      warehouseName: warehouse?.name ?? null,
      suppliers: supplierMetas(product),
    }
  })
  const snapshotInputs: InventoryTurnoverSnapshotAggregationInput[] = snapshotRows.map((row) => ({
    id: row.id,
    snapshotDate: row.snapshotDate,
    inventoryValueBase: row.valueBase,
    productId: row.product.id,
    sku: row.product.sku,
    productName: row.product.name,
    categoryName: row.product.category?.name ?? null,
    warehouseId: row.warehouse.id,
    warehouseCode: row.warehouse.code,
    warehouseName: row.warehouse.name,
    suppliers: supplierMetas(row.product),
  }))
  const allRows = aggregateInventoryTurnoverRows(cogsInputs, snapshotInputs, groupBy, periodDays)
  const mappedSupplierCogsEntryCount = cogsInputs.filter((row) => groupBy !== 'supplier' || row.suppliers.length > 0).length
  const missingSupplierCogsEntryCount = groupBy === 'supplier'
    ? cogsInputs.filter((row) => row.suppliers.length === 0).length
    : 0
  const missingSupplierSnapshotRowCount = groupBy === 'supplier'
    ? snapshotInputs.filter((row) => row.suppliers.length === 0).length
    : 0
  // Total average inventory value must use a window-wide daily total / distinct
  // snapshot days, not the sum of per-group averages (those divide by different
  // per-group day counts) (cogs-audit scjz.46).
  const totalAverage = aggregateInventoryTurnoverTotalAverage(snapshotInputs, groupBy)
  const totals = {
    cogsBase: allRows.reduce((sum, row) => sum.add(toDecimal(row.cogsBase)), decimalZero()),
    averageInventoryValueBase: totalAverage.averageInventoryValueBase,
  }
  const turnover = calculateInventoryTurnover({
    cogsBase: totals.cogsBase,
    averageInventoryValueBase: totals.averageInventoryValueBase,
    periodDays,
  })
  const paged = paginate(allRows, filters, options)
  const multiSupplierRows = groupBy === 'supplier'
    ? cogsInputs.filter((row) => row.suppliers.length > 1).length + snapshotInputs.filter((row) => row.suppliers.length > 1).length
    : 0
  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    groupBy,
    periodDays,
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      cogsBase: moneyString(totals.cogsBase),
      averageInventoryValueBase: moneyString(totals.averageInventoryValueBase),
      turnoverRatio: turnover.turnoverRatio,
      daysInventoryOutstanding: turnover.daysInventoryOutstanding,
      cogsEntryCount: mappedSupplierCogsEntryCount,
      snapshotDayCount: totalAverage.snapshotDayCount,
    },
    notices: [
      cogsRows.length === 0
        ? 'No sales-dispatch COGS exists in this period, so turnover is based on zero sales COGS.'
        : '',
      snapshotRows.length === 0
        ? 'No inventory snapshots exist in this period, so turnover ratios and days-inventory-outstanding are blank.'
        : '',
      allRows.some((row) => row.turnoverRatio == null)
        ? 'Rows with zero observed average inventory value show blank turnover ratios to avoid division by zero.'
        : '',
      groupBy === 'supplier' && multiSupplierRows > 0
        ? 'Supplier grouping splits multi-supplier SKU COGS and snapshot value evenly across linked suppliers.'
        : '',
      missingSupplierCogsEntryCount > 0 || missingSupplierSnapshotRowCount > 0
        ? `${missingSupplierCogsEntryCount.toLocaleString()} COGS rows and ${missingSupplierSnapshotRowCount.toLocaleString()} snapshot rows are excluded from supplier grouping because the product has no supplier mapping.`
        : '',
    ].filter(Boolean),
  }
}

export async function getLandedCostReport(filters: InventoryCostingFilters = {}, options: ReportOptions = {}): Promise<LandedCostReport> {
  const dateFrom = filters.dateFrom ?? daysAgo(90)
  const dateTo = filters.dateTo ?? today()
  const { from, toExclusive } = businessWindow(dateFrom, dateTo, daysAgo(90), today())
  const landedCostWhere: Prisma.PurchaseOrderLineWhereInput = {
    po: {
      // The order's date: when it was placed with the supplier; an order not yet placed, when it was entered.
      OR: [{ poSentAt: { gte: from, lt: toExclusive } }, { poSentAt: null, createdAt: { gte: from, lt: toExclusive } }],
      ...(filters.landedCostMethod ? { landedCostMethod: filters.landedCostMethod } : {}),
      ...(filters.supplierId ? { supplierId: filters.supplierId } : {}),
      ...(filters.warehouseId ? { destinationWarehouseId: filters.warehouseId } : {}),
    },
    product: productWhere(filters),
  }
  const rows: LandedCostLineRow[] = []
  let cursor: { id: string } | undefined
  while (true) {
    const chunk: LandedCostLineRow[] = await db.purchaseOrderLine.findMany({
      where: landedCostWhere,
      select: {
        id: true,
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            stockUnit: true,
            category: { select: { name: true } },
            supplierProducts: { select: { supplier: { select: { id: true, name: true } } } },
          },
        },
        po: {
          select: {
            id: true,
            reference: true,
            status: true,
            createdAt: true,
            poSentAt: true,
            landedCostMethod: true,
            supplier: { select: { name: true } },
          },
        },
      },
      orderBy: [{ po: { createdAt: 'desc' } }, { sortOrder: 'asc' }, { id: 'asc' }],
      take: SOURCE_SCAN_PAGE_SIZE,
      ...(cursor ? { cursor, skip: 1 } : {}),
    })
    rows.push(...chunk)
    if (chunk.length < SOURCE_SCAN_PAGE_SIZE) break
    cursor = { id: chunk[chunk.length - 1]!.id }
  }
  const orderedAt = (row: LandedCostLineRow) => row.po.poSentAt ?? row.po.createdAt
  rows.sort((a, b) => orderedAt(b).getTime() - orderedAt(a).getTime())
  const poIds = [...new Set(rows.map((row) => row.po.id))]
  const costs = await loadPoLineReportCosts(db, poIds)
  const revaluationRows = poIds.length === 0
    ? []
    : await db.landedCostRevaluationRun.findMany({
        where: { primaryPoId: { in: poIds } },
        select: { primaryPoId: true },
      })
  const revaluationCountByPo = new Map<string, number>()
  for (const run of revaluationRows) {
    if (!run.primaryPoId) continue
    revaluationCountByPo.set(run.primaryPoId, (revaluationCountByPo.get(run.primaryPoId) ?? 0) + 1)
  }
  let nearZeroGoodsUnitCostRows = 0
  let uncostedReceivedRows = 0
  const methodInputs: LandedCostAggregationInput[] = []
  // A line gives one row for what has been received (at its stock cost) and one for what is still to come (at the expected cost).
  const allRows: LandedCostReportRow[] = rows.flatMap((row) => {
    const cost = costs.get(row.id)
    if (!cost) return []
    const parts = [
      { basis: cost.costedQty.gt(0) ? 'received' as const : 'expected' as const, qty: cost.receivedQty, goodsUnit: cost.actualGoodsUnit, landedUnit: cost.actualLandedUnit },
      { basis: 'expected' as const, qty: cost.outstandingQty, goodsUnit: cost.expectedGoodsUnit, landedUnit: cost.expectedLandedUnit },
    ].filter((part) => part.qty.gt(0))
    if (parts.length === 0) return []
    if (cost.receivedQty.gt(0) && !cost.costedQty.gt(0)) uncostedReceivedRows += 1
    let lineGoods = decimalZero()
    let lineLanded = decimalZero()
    const lineRows = parts.map((part) => {
      const goodsValue = part.qty.mul(part.goodsUnit)
      const landedValue = part.qty.mul(part.landedUnit)
      const upliftUnit = part.landedUnit.sub(part.goodsUnit)
      const nearZero = part.goodsUnit.abs().lt(NEAR_ZERO_LANDED_GOODS_UNIT_COST_BASE)
      const upliftPct = nearZero ? null : upliftUnit.div(part.goodsUnit).mul(100)
      if (nearZero) nearZeroGoodsUnitCostRows += 1
      lineGoods = lineGoods.add(goodsValue)
      lineLanded = lineLanded.add(landedValue)
      return {
        poId: row.po.id,
        poReference: row.po.reference,
        supplierName: row.po.supplier.name,
        status: row.po.status,
        orderedAt: formatDateTime(orderedAt(row)),
        orderDate: businessDateYmd(orderedAt(row)),
        basis: part.basis,
        productId: row.product.id,
        sku: row.product.sku,
        productName: row.product.name,
        categoryName: row.product.category?.name ?? null,
        qty: decimalString(part.qty, 4),
        goodsUnitCostBase: moneyString(part.goodsUnit),
        landedUnitCostBase: moneyString(part.landedUnit),
        landedUpliftUnitBase: moneyString(upliftUnit),
        landedUpliftPct: upliftPct ? decimalString(upliftPct, 2) : null,
        goodsValueBase: moneyString(goodsValue),
        landedValueBase: moneyString(landedValue),
        landedCostMethod: row.po.landedCostMethod,
        revaluationCount: revaluationCountByPo.get(row.po.id) ?? 0,
      }
    })
    methodInputs.push({
      method: row.po.landedCostMethod,
      qty: parts.reduce((sum, part) => sum.add(part.qty), decimalZero()),
      goodsValueBase: lineGoods,
      landedValueBase: lineLanded,
    })
    return lineRows
  })
  const totals = allRows.reduce(
    (sum, row) => ({
      qty: sum.qty.add(toDecimal(row.qty)),
      goodsValueBase: sum.goodsValueBase.add(toDecimal(row.goodsValueBase)),
      landedValueBase: sum.landedValueBase.add(toDecimal(row.landedValueBase)),
    }),
    { qty: decimalZero(), goodsValueBase: decimalZero(), landedValueBase: decimalZero() },
  )
  const methodSummary = aggregateLandedCostMethods(methodInputs)
  const paged = paginate(allRows, filters, options)
  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      qty: decimalString(totals.qty, 4),
      goodsValueBase: moneyString(totals.goodsValueBase),
      landedValueBase: moneyString(totals.landedValueBase),
      upliftBase: moneyString(totals.landedValueBase.sub(totals.goodsValueBase)),
      // Per order line, however many rows the line shows.
      revaluationRuns: rows.reduce((sum, row) => sum + (costs.has(row.id) ? revaluationCountByPo.get(row.po.id) ?? 0 : 0), 0),
    },
    methodSummary,
    notices: [
      'Received units show what they cost in stock (their cost layers); units still to come show the expected landed cost, at the order\u2019s exchange rate. Goods cost is after the order discount. The period is by order date.',
      uncostedReceivedRows > 0
        ? `${uncostedReceivedRows.toLocaleString()} order lines were received with no stock cost on record, so the expected cost is shown for them.`
        : '',
      nearZeroGoodsUnitCostRows > 0
        ? `${nearZeroGoodsUnitCostRows.toLocaleString()} landed-cost rows have near-zero goods unit cost, so uplift percentage is left blank.`
        : '',
    ].filter(Boolean),
  }
}

export const INVENTORY_COSTING_CSV_ROW_LIMIT = INVENTORY_COSTING_EXPORT_ROW_LIMIT
