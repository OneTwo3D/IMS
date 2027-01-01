import { unattributedRefundNote } from '@/lib/analytics/unattributed-refund-note'
import {
  ActivityEntityType,
  Prisma,
  ProductType,
  SalesOrderStatus,
  ShipmentStatus,
  StockMovementType,
} from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { currencyMinorUnit, roundMoney, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { businessDateYmd } from '@/lib/business-date'
import { dateOnly } from '@/lib/domain/math/date-window'
import { londonPeriod, type LondonPeriod } from '@/lib/domain/math/london-period'
import type { PageInfo } from '@/lib/domain/inventory/stock-position-reports'
import { DEFAULT_BASE_CURRENCY, getBaseCurrencyCode } from '@/lib/base-currency'
import { SourceScanTooLargeError, assertSourceLimit, sourceLimitNotice } from '@/lib/security/source-scan-error'
import {
  calculateDecimalCoverageByLine,
  type DecimalFulfillmentRequirement,
} from '@/lib/products/fulfillment-coverage'
// o3d-4gh9: `expandFulfillmentRequirementsDecimal` is deliberately NOT imported here any more. Every
// requirement expansion in this file goes through `lineFulfillmentRequirements`, which answers from
// the line's pin when it has one — and scripts/check-fulfillment-requirement-seam.mjs makes a direct
// call from this module (or any other) a build failure rather than a review comment.
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'
import {
  marginFigureBoundDecimal,
  netLinearFigureBoundDecimal,
  refundTotalsBasis,
  shareFigureBound,
  type DerivedFigureBound,
} from '@/lib/domain/sales/refund-basis-analytics'
import {
  addCredit,
  addUnplacedIntervals,
  comparableCredit,
  creditBasisComplete,
  emptyCredits,
  mergeCredits,
  offRowCreditSummary,
  unplacedCreditInterval,
  type CreditBuckets,
} from '@/lib/domain/sales/refund-credit-buckets'
import {
  REFUND_BASIS_NOTICE_CUSTOMER_MIX,
  REFUND_BASIS_NOTICE_GROSS_MARGIN,
  REFUND_BASIS_NOTICE_SALES,
  RETURNS_MIXED_BASIS_MARKER,
  RETURNS_EXCHANGE_NOTICE,
  RETURNS_MIXED_BASIS_NOTICE,
} from '@/lib/analytics/refund-figure-surfaces'
import { INVOICED_ORDER_WHERE } from '@/lib/domain/sales/invoiced-revenue-basis'
import { orderDate, orderDateClause, refundDateClause, refundLinesInPeriodWhere } from '@/lib/domain/sales/order-period'
import {
  DELETED_PRODUCT_PREFIX,
  isDeletedProductLine,
  GIFT_CARD_NOTICE,
  isFeeLine,
  isGiftCardLine,
  refundOrderFacts,
  giftCardRefundFacts,
  isGiftCardRefundLine,
  allocateRefundRows,
  unattributedRefundReach,
  type PeriodRefundLineRow,
  withoutGiftCardLines,
  lineLabel,
  orderSplit,
  refundLinePart,
  splitRefund,
  type FigureRefundLine,
} from '@/lib/domain/sales/order-figures'
import { HISTORICAL_ORDER_MARKER_SELECT, isHistoricalOrder, notHistoricalOrderWhere } from '@/lib/analytics/historical-orders'
import { owedDespatchOrderIdsFrom } from '@/lib/analytics/historical-orders-server'
import { countCostEstimates, type OrderCostEstimate } from '@/lib/analytics/unshipped-cost'
import { estimatedCostNote } from '@/lib/analytics/unshipped-cost-note'
import { loadUnshippedCostEstimates } from '@/lib/analytics/unshipped-cost-server'

const DEFAULT_PAGE_SIZE = 100
const MIN_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
const SOURCE_ROW_LIMIT = 50000
const DEFAULT_PERIOD_DAYS = 30

type FindManyDelegate = {
  findMany(args?: unknown): Promise<unknown[]>
}

export type SalesFulfillmentAnalyticsClient = {
  // o3d-4kfh r3: the fulfillment graph loader reads this to expand a KIT line into the leaf
  // components its shipment lines are actually denominated in.
  product: FindManyDelegate
  salesOrder: FindManyDelegate
  salesOrderRefund: FindManyDelegate
  salesOrderRefundLine: FindManyDelegate
  /** Returns report: what physically came back. Absent in a fixture means nothing did. */
  returnCaseReceipt?: FindManyDelegate
  wmsReturnsInbox?: FindManyDelegate
  cogsEntry: FindManyDelegate
  stockMovement: FindManyDelegate
  shipment: FindManyDelegate
  activityLog: FindManyDelegate
  /** Read only for the open completion-refusal rows (owed despatches); absent in a fixture means none. */
  shoppingSyncLog?: FindManyDelegate
}

export type SalesFulfillmentAnalyticsDeps = {
  client?: SalesFulfillmentAnalyticsClient
  now?: () => Date
  baseCurrency?: () => Promise<string>
  paginate?: boolean
}

export type SalesAnalyticsGroupBy = 'product' | 'category' | 'customer' | 'channel'
export type SalesCurrencyMode = 'base' | 'foreign'

export type SalesAnalyticsFilters = {
  dateFrom?: string
  dateTo?: string
  groupBy?: SalesAnalyticsGroupBy
  currencyMode?: SalesCurrencyMode
  page?: number
  pageSize?: number
}

export type SalesAnalyticsReport<Row> = {
  generatedAt: string
  dateFrom: string
  dateTo: string
  rows: Row[]
  pageInfo: PageInfo
  totals: Record<string, string>
  /**
   * Sales Analytics in original currency only: the same figures as `totals`, once per currency and never added
   * across currencies. The page and the CSV export use these instead of `totals`, which adds the currencies.
   */
  totalsByCurrency?: Array<{ currency: string; totals: Record<string, string> }>
  /** Sales Analytics by product only: name and SKU per row key, for the screen. The CSV keeps its `label`. */
  productByKey?: Record<string, { name: string; sku: string | null }>
  notices: string[]
}

export type SalesReportRow = {
  key: string
  label: string
  groupBy: SalesAnalyticsGroupBy
  currency: string
  orderCount: number
  lineCount: number
  /**
   * AS INVOICED, and deliberately still so after o3d-kyey. This report's contract — stated in its
   * own notices, and the reason the product/category views allocate order totals across lines at all
   * — is that its grand totals reconcile to `SalesOrder` totals. A figure that reconciles to the
   * invoices cannot also be net of credit notes, so the refund-aware figure is `netRevenue` beside
   * it rather than a redefinition of this one. `tax`, `shipping` and `discount` are as invoiced for
   * the same reason.
   */
  revenue: string
  tax: string
  shipping: string
  discount: string
  /**
   * `revenue` less the credit recorded on the SAME (gross, VAT-inclusive) basis. Not `revenue` minus
   * every refund: a NET-basis credit is ex-VAT and subtracting it from a VAT-inclusive figure
   * under-credits by its VAT, and an unproven one cannot be placed at all. Both sit in the buckets
   * below and make this an upper bound — see `netRevenueBound`.
   */
  netRevenue: string
  /** What `netRevenue` is: `exact`, `upper` (`≤`), or `indeterminate` (`?`). */
  netRevenueBound: DerivedFigureBound
  /** Credit stamped GROSS — the comparable one, already subtracted from `netRevenue`. */
  refundsGrossBasis: string
  /** Credit stamped NET — reported, NOT subtracted. */
  refundsNetBasis: string
  /** Credit with no proven basis — reported, NOT subtracted. */
  refundsUnknownBasis: string
}

/**
 * THE STATE OF A CUSTOMER'S COST EVIDENCE — and therefore why their gross profit is or is not there.
 *
 * `incomplete` and `inconsistent` both withhold, and an operator handles them differently. See
 * `dispatchCostEvidenceByOrder` for why excess evidence is not a gap.
 */
export type CostEvidenceStatus =
  /** Every in-period order's posted cost covers, exactly, the revenue the profit is measured against. */
  | 'complete'
  /** Some cost is missing or unknowable. It may arrive: the rest ships, the rest is costed. */
  | 'incomplete'
  /** Some dispatch is costed for MORE units than it moved. Cost evidence that contradicts itself. */
  | 'inconsistent'
  /** Every in-period order is historical or has a unit still to ship with no known cost, so there is nothing to measure profit over. */
  | 'excluded'

export type CustomerReportRow = {
  customerId: string | null
  customerName: string
  customerEmail: string | null
  /**
   * THE ROW'S OWN COPY OF THE IDENTITY THE NOTICE NAMES IT BY (o3d-7jfq r9).
   *
   * `customerGroupKey` put through `identityLabelField` — the same value, from the same field, that
   * `inconsistentCustomerLabel` prints as `group=`. It is on the row because the notice's token was
   * previously the ONLY place it existed: an operator holding one had no mechanical way to reach
   * the row it identifies, and was left comparing hex digits by eye against a name — which is not
   * a route, it is a hope. Carried here it reaches the table cell and the `groupToken` CSV column,
   * so the token is COPIED and MATCHED, or JOINED, and never read.
   *
   * ONE SOURCE, NOT TWO EQUAL ONES. The label takes this field rather than re-deriving the key, so
   * the notice and the row cannot disagree about which row is meant — the same discipline the count
   * and the names already follow, where both are taken from the one sorted, unpaginated array.
   */
  groupToken: string
  orderCount: number
  /** AS INVOICED, unchanged, so this column still agrees with Sales Analytics' customer grouping. */
  revenueBase: string
  /** `revenueBase` less the GROSS-basis credit — the only credit on the same basis as it. */
  netRevenueBase: string
  netRevenueBaseBound: DerivedFigureBound
  /**
   * The EX-VAT revenue gross profit is actually computed from: `Σ(totalBase - taxBase)` less the
   * NET-basis credit. Published because otherwise the profit below is a number with no visible
   * arithmetic — `revenueBase - grossProfitBase` is not COGS and never was.
   */
  netRevenueExVatBase: string
  netRevenueExVatBaseBound: DerivedFigureBound
  /**
   * `netRevenueExVatBase - cogs`, or NULL when this customer has an order in the period with no
   * posted COGS at all.
   *
   * o3d-kyey. It used to be `Σ SalesOrder.totalBase - Σ CogsEntry.totalCostBase`, which was wrong
   * twice over. It subtracted an EX-TAX cost from a VAT-INCLUSIVE revenue, so it overstated profit
   * by the whole VAT on every taxable order; and `cogsByOrder.get(id) ?? 0` turned "this order has
   * not dispatched yet, so its cost is not known" into "this order cost nothing", which published
   * an order's entire revenue as profit. A missing cost is not a zero cost, so the figure is
   * WITHHELD for that customer rather than published wrong — see `costCaptured`.
   */
  grossProfitBase: string | null
  grossProfitBaseBound: DerivedFigureBound
  /**
   * False when at least one of this customer's in-period orders has no COGS posted in the period.
   * `grossProfitBase` is null exactly when this is false, and this is `costEvidence === 'complete'`.
   */
  costCaptured: boolean
  /** This customer's in-period orders that gross profit leaves out: historical orders (completed before the opening stock count, no cost recorded). Revenue, orders and credit include them. */
  profitExcludedOrderCount: number
  /**
   * WHY, when `costCaptured` is false. The decision and the reason are separate fields because they
   * are read by different people: a reader who only wants to know whether a number is there reads
   * the boolean, and one who has to DO something about a blank needs to know which thing to do.
   * Derived from this in the projection, so the two cannot drift.
   */
  costEvidence: CostEvidenceStatus
  /** Unpaid order value, less the GROSS-basis credit raised against those unpaid orders. */
  arExposureBase: string
  /**
   * AR exposure nets credit too, so it is bounded on the same terms as every other figure here. A
   * NET-basis credit against an unpaid order is real relief this figure could not apply, which
   * leaves the published exposure at most the true one.
   */
  arExposureBaseBound: DerivedFigureBound
  /** Share of the period's REFUND-AWARE revenue, so a customer who returned everything ranks on it. */
  shareOfRevenuePct: string
  /** A ratio moves both its parts; it is never an upper bound. See `shareFigureBound`. */
  shareOfRevenuePctBound: DerivedFigureBound
  refundsGrossBasis: string
  refundsNetBasis: string
  refundsUnknownBasis: string
}

export type MarginReportRow = {
  productId: string | null
  sku: string
  productName: string
  categoryName: string | null
  lineCount: number
  /**
   * Dispatched ex-VAT line revenue LESS the NET-basis credit raised in the period. Corrected in
   * place rather than published beside an as-invoiced twin (the way Sales Analytics' is), because
   * this figure reconciles to nothing: it is already prorated away from the order totals to the
   * quantity each line dispatched inside the window, so there is no invoiced number for it to agree
   * with. Its basis is NET, so the NET-basis credit is the comparable one.
   */
  revenueBase: string
  revenueBaseBound: DerivedFigureBound
  cogsBase: string
  grossProfitBase: string
  grossProfitBaseBound: DerivedFigureBound
  marginPct: string
  /** Margin is a RATIO: `refundBasisComplete === false` does not make it an upper bound. */
  marginPctBound: DerivedFigureBound
  contributionPct: string
  contributionPctBound: DerivedFigureBound
  /** Credit stamped NET — the comparable one, already subtracted from `revenueBase`. */
  refundsNetBasis: string
  /** Credit stamped GROSS — reported, NOT subtracted. */
  refundsGrossBasis: string
  /** Credit with no proven basis — reported, NOT subtracted. */
  refundsUnknownBasis: string
}

export type ReturnsReportRow = {
  productId: string | null
  sku: string
  productName: string
  customerName: string
  reason: string
  refundCount: number
  /** Units of goods on the refunds made in the period, whether or not anything came back. */
  refundedQty: string
  /** Units that physically came back (booked into a warehouse or received on a return case) of the orders shipped in the period. */
  returnedQty: string
  /**
   * o3d-iigc round 5. The credit on this row, ON ITS OWN BASIS — and `null` when the row's credits
   * are not all on one basis, because a NET amount added to a GROSS one is a number with no unit.
   * Round 4 flagged this producer and left it; it was summing all three bases into one figure AND
   * SORTING THE REPORT BY IT, so a row of legacy gross credits outranked a larger net one purely
   * on the VAT it still carried.
   *
   * A null here is an ADMISSION, never a zero: a zero would read as "nothing was credited", which
   * is the opposite of what is being said. The three buckets below always add up to the whole
   * credit, so how much credit exists is never in doubt even when its unit is.
   */
  refundValueBase: string | null
  /** Which basis `refundValueBase` is expressed on, or why it could not be expressed. */
  refundValueBasis: 'NONE' | 'NET' | 'GROSS' | 'UNKNOWN' | 'MIXED'
  /** Credit stamped NET (ex-VAT). Always reported, whatever the row's overall basis. */
  refundValueNetBasis: string
  /** Credit stamped GROSS (VAT-inclusive). */
  refundValueGrossBasis: string
  /** Credit whose basis was never proved. Never guessed at, never converted. */
  refundValueUnknownBasis: string
  shippedQty: string
  /** `returnedQty` of `shippedQty`; null when nothing was shipped in the period. */
  returnRatePct: string | null
  /** Refunded units whose refund came with an exchange (replaced by other items on the same order): not a lost sale. */
  exchangedQty: string
  /** The credit of those exchanged returns, on its own basis (null where its credits are not all on one basis, the same admission as refundValueBase). */
  exchangedRefundValueBase: string | null
  /** The credit NOT exchanged: what really left the business as a refund (null where mixed). */
  lostRefundValueBase: string | null
  /** Return rate counting only the returns that were not exchanged. */
  returnRateExcludingExchangesPct: string | null
}

export type FulfillmentReportRow = {
  metric: string
  value: string
  numerator: string
  denominator: string
}

export type ThroughputReportRow = {
  date: string
  userName: string
  orderCount: number
  shipmentCount: number
  lineCount: number
}

type SalesOrderLineRow = {
  id: string
  productId: string | null
  sku: string | null
  description: string
  qty: DecimalInput
  /** With `sku` and `productId`, what tells a duty or fee line from goods (order-figures.ts). */
  externalLineItemId: number | null
  wclcFeeKind: string | null
  /** The line sold a gift card (not a sale); null = not recorded, an ordinary line. */
  giftCard: boolean | null
  /**
   * o3d-4gh9: the line's PINNED fulfilment requirements (o3d-kouj). Optional in the type because
   * `lineFulfillmentRequirements` treats an absent snapshot as "expand the current graph", which is
   * exactly the pre-snapshot behaviour — but every loader in this file selects it, because a reader
   * that silently omits the column reports an in-flight line against a recipe it was never allocated
   * from, and does it without an error.
   */
  fulfillmentRequirements?: unknown
  /** The cost booked on the line; read only to tell a historical order (no cost on record) from a costed one. */
  cogsBase?: DecimalInput | null
  totalForeign: DecimalInput
  totalBase: DecimalInput
  taxForeign: DecimalInput
  taxBase: DecimalInput
  discountAmount: DecimalInput
  product: {
    id: string
    sku: string
    /**
     * What the line SELLS, which is what says whether it has a cost to post at all. Loaded for
     * `orderCostCoverage`; see the distinction it draws between a line with no cost and a line
     * whose cost is unknown.
     */
    type: ProductType
    name: string
    category: { name: string } | null
  } | null
}

type SalesOrderRow = {
  id: string
  status: SalesOrderStatus
  currency: string
  customerId: string | null
  customerName: string | null
  customerEmail: string | null
  createdAt: Date
  externalCreatedAt?: Date | null
  storeCreditForeign: DecimalInput | null
  storeCreditAssessment: string | null
  fxRateToBase: DecimalInput | null
  expectedDelivery: Date | null
  paidAt: Date | null
  totalForeign: DecimalInput
  totalBase: DecimalInput
  taxForeign: DecimalInput
  taxBase: DecimalInput
  shippingForeign: DecimalInput
  shippingBase: DecimalInput
  discountAmount: DecimalInput
  lines: SalesOrderLineRow[]
  shoppingLinks: Array<{ connector: string }>
  refundStatus?: string | null
  /** Historical-order markers (lib/analytics/historical-orders.ts); absent on loaders that do not need them. */
  outsideImsFulfilmentAt?: Date | null
  shipments?: ReadonlyArray<unknown>
}

/** A historical order (completed before the opening stock count, no cost recorded): profit figures leave it out. */
function isHistoricalSalesOrder(order: SalesOrderRow, owedDespatches: ReadonlySet<string>): boolean {
  return isHistoricalOrder({
    id: order.id,
    outsideImsFulfilmentAt: order.outsideImsFulfilmentAt ?? null,
    shipments: order.shipments ?? [],
    lines: order.lines.map((line) => ({ cogsBase: line.cogsBase ?? null })),
  }, owedDespatches)
}

type MarginProductRef = {
  sku: string
  name: string
  category: { name: string } | null
}

type CogsEntryRow = {
  id: string
  totalCostBase: DecimalInput
  movement: {
    referenceType: string | null
    referenceId: string | null
    productId: string
    createdAt: Date
    product: MarginProductRef
    /**
     * o3d-7r6x: the sales line the dispatch was for. For a KIT the movement's own product is a leaf
     * COMPONENT, so this is the only way to bucket the cost under the product the order line —
     * and therefore the revenue — is denominated in. Null for unlinked/legacy rows.
     */
    shipmentLine: {
      line: { productId: string | null; giftCard?: boolean | null; product: MarginProductRef | null } | null
    } | null
  }
}

/**
 * o3d-7r6x: which product a COGS row belongs to for REVENUE-COMPARABLE bucketing. A linked dispatch
 * reports the sales line's product (the kit), everything else the movement's own product. For a
 * SIMPLE product the two are the same id, so non-kit bucketing is byte-for-byte unchanged.
 */
function marginCogsBucket(row: CogsEntryRow): { productId: string; product: MarginProductRef } {
  const line = row.movement.shipmentLine?.line
  if (line?.productId && line.product) return { productId: line.productId, product: line.product }
  return { productId: row.movement.productId, product: row.movement.product }
}

// o3d-rv4a: the credit-bucket substrate that used to live here is now
// `@/lib/domain/sales/refund-credit-buckets`, imported above; nothing about it changed in the move.
// The COGS report ended up keeping an EXACT copy of it (it shares credit by quantity, and a Decimal
// share flipped a verdict — review of o3d-rv4a r5); the two are tied by a parity test,
// tests/analytics/cogs-exact-credit-parity.test.ts. See refund-credit-buckets.ts.

/** An order's whole credit, as Sales Analytics and Customer Mix attribute it: by order id. */
type OrderRefundRow = {
  orderId: string
  totalBase: DecimalInput
  totalForeign: DecimalInput
  /** NET / GROSS / null. Governs what the two totals above MEAN. */
  totalsBasis: string | null
  lines?: Array<FigureRefundLine & { totalForeign?: DecimalInput | null }>
}

/**
 * A refund LINE as Gross Margin attributes it: to the sales line's product, which is the bucket the
 * revenue it credits was booked into. `salesOrderLine.productId` is preferred over the refund line's
 * own `productId` for the same reason `marginCogsBucket` prefers the shipment line's — the sales
 * line is what the revenue is denominated in, and for a KIT the two differ.
 */
type MarginRefundLineRow = FigureRefundLine & {
  productId: string | null
  totalBase: DecimalInput
  refundId: string
  salesOrderLine: { productId: string | null; sku?: string | null; externalLineItemId?: number | null; wclcFeeKind?: string | null } | null
  refund: PeriodRefundLineRow['refund']
}

async function loadOrderRefunds(client: SalesFulfillmentAnalyticsClient, orderIds: string[]): Promise<OrderRefundRow[]> {
  if (orderIds.length === 0) return []
  const rows = await client.salesOrderRefund.findMany({
    where: { orderId: { in: [...new Set(orderIds)] }, deletedAt: null },
    select: {
      orderId: true, totalBase: true, totalForeign: true, totalsBasis: true,
      lines: { select: { salesOrderLineId: true, productId: true, lineKind: true, totalBase: true, totalForeign: true, chargedTaxForeign: true, postedTaxRate: true } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as OrderRefundRow[]
  assertSourceLimit(rows.length, SOURCE_ROW_LIMIT, 'Sales analytics refund source rows')
  return rows
}

type RefundLineRow = {
  id: string
  refundId: string
  productId: string | null
  description: string
  qty: DecimalInput
  totalBase: DecimalInput
  product: { id: string; sku: string; name: string } | null
  lineKind?: string | null
  salesOrderLineId?: string | null
  salesOrderLine?: { productId: string | null; sku: string | null; externalLineItemId: number | null; wclcFeeKind: string | null; giftCard: boolean | null } | null
  refund: {
    id: string
    reason: string | null
    totalBase: DecimalInput
    /** o3d-iigc round 5: NET / GROSS / null. Governs the line amounts under it. */
    totalsBasis: string | null
    refundedAt: Date
    /** The replacement lines an exchange added to the order for this refund (Return exchanges); empty or absent for a refund that is not part of one. */
    exchangeLines?: Array<{ qty: DecimalInput }>
    order: {
      customerName: string | null
      lines: Array<{ id: string; productId: string | null; sku: string | null; externalLineItemId: number | null; wclcFeeKind: string | null; giftCard: boolean | null; qty: DecimalInput }>
    }
  }
}

/**
 * A SALE_DISPATCH movement as the returns reader needs it: `productId` is the leaf component that
 * physically left, `shipmentLine.line.productId` the parent product its sales line is priced in.
 */
type DispatchMovementRow = {
  productId: string
  qty: DecimalInput
  referenceType?: string | null
  referenceId?: string | null
  /**
   * o3d-4gh9: the SALES LINE, not just its product. The returns denominator converts a kit's leaf
   * dispatch movements back into whole ordered units, and that conversion is the line's fulfilment
   * requirements — which for an in-flight or shipped line are PINNED (o3d-kouj), not whatever the
   * catalogue expands to now. Keyed by product alone, this reader could not reach the pin at all;
   * that is the "thread the line through, or state why returns should use the live graph" decision
   * o3d-4gh9 left open, and it is threaded.
   */
  shipmentLine: {
    lineId: string
    line: { id: string; orderId?: string; productId: string | null; giftCard?: boolean | null; fulfillmentRequirements?: unknown; description?: string; product?: { sku: string; name: string } | null } | null
  } | null
}

type ShipmentRow = {
  id: string
  orderId: string
  status: ShipmentStatus
  shippedAt: Date | null
  createdAt: Date
  updatedAt: Date
  lines: Array<{ lineId: string; productId: string; qty: DecimalInput }>
  order: {
    id: string
    createdAt: Date
    externalCreatedAt?: Date | null
    expectedDelivery: Date | null
    lines: Array<{ id: string; productId: string | null; qty: DecimalInput; fulfillmentRequirements?: unknown }>
  }
}

type ActivityLogRow = {
  userId: string | null
  createdAt: Date
  metadata: Prisma.JsonValue | null
  user: { name: string } | null
}

function clientFromDeps(deps?: SalesFulfillmentAnalyticsDeps): SalesFulfillmentAnalyticsClient {
  return (deps?.client ?? db) as unknown as SalesFulfillmentAnalyticsClient
}

function nowFromDeps(deps?: SalesFulfillmentAnalyticsDeps): Date {
  return deps?.now?.() ?? new Date()
}

async function baseCurrencyFromDeps(deps?: SalesFulfillmentAnalyticsDeps): Promise<string> {
  if (deps?.baseCurrency) return deps.baseCurrency()
  return deps?.client ? DEFAULT_BASE_CURRENCY : getBaseCurrencyCode()
}

function period(filters: SalesAnalyticsFilters, now: Date): LondonPeriod {
  return londonPeriod(filters, now, DEFAULT_PERIOD_DAYS)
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

export function emptySalesAnalyticsReportForSourceLimit<Row>(
  filters: SalesAnalyticsFilters,
  error: SourceScanTooLargeError,
  totals: Record<string, string>,
  now = new Date(),
): SalesAnalyticsReport<Row> {
  const window = period(filters, now)
  const pageSize = clampPageSize(filters.pageSize)
  return {
    generatedAt: now.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: [],
    pageInfo: pageInfo(0, filters.page, pageSize),
    totals,
    notices: [sourceLimitNotice(error)],
  }
}

function paginate<T>(rows: T[], filters: SalesAnalyticsFilters, enabled = true): { rows: T[]; pageInfo: PageInfo } {
  const pageSize = clampPageSize(filters.pageSize)
  const info = pageInfo(rows.length, filters.page, pageSize)
  if (!enabled) return { rows, pageInfo: { ...info, page: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } }
  const start = (info.page - 1) * pageSize
  return { rows: rows.slice(start, start + pageSize), pageInfo: info }
}

function moneyString(value: DecimalInput, currency = DEFAULT_BASE_CURRENCY): string {
  return roundMoney(value, currency).toString()
}

/**
 * A figure published with a bound mark is rounded TOWARD the bound (`≤` up, `≥` down), or the printed
 * claim can be false by part of the last digit. The value is first snapped nine places further out, so
 * the twenty-digit noise of a Decimal quotient cannot move it by a whole unit. Unmarked: unchanged.
 */
function roundTowardBound(value: DecimalInput, places: number, bound: 'upper' | 'lower'): Prisma.Decimal {
  return toDecimal(value)
    .toDecimalPlaces(places + 9, Prisma.Decimal.ROUND_HALF_UP)
    .toDecimalPlaces(places, bound === 'upper' ? Prisma.Decimal.ROUND_CEIL : Prisma.Decimal.ROUND_FLOOR)
}

function boundedMoneyString(value: DecimalInput, currency: string, bound: DerivedFigureBound): string {
  if (bound !== 'upper' && bound !== 'lower') return moneyString(value, currency)
  return roundTowardBound(value, currencyMinorUnit(currency).decimalPlaces(), bound).toString()
}

function boundedPctString(numerator: DecimalInput, denominator: DecimalInput, bound: DerivedFigureBound): string {
  const den = toDecimal(denominator)
  if ((bound !== 'upper' && bound !== 'lower') || den.lte(0)) return pctString(numerator, den)
  return roundTowardBound(toDecimal(numerator).div(den).mul(100), 2, bound).toString()
}

function qtyString(value: DecimalInput): string {
  return roundQuantity(value, 4).toString()
}

function pctString(numerator: DecimalInput, denominator: DecimalInput): string {
  const den = toDecimal(denominator)
  if (den.lte(0)) return '0'
  return roundQuantity(toDecimal(numerator).div(den).mul(100), 2).toString()
}

function channel(order: Pick<SalesOrderRow, 'shoppingLinks'>): string {
  return order.shoppingLinks[0]?.connector ?? 'manual'
}

function customerName(order: Pick<SalesOrderRow, 'customerName' | 'customerEmail' | 'customerId'>): string {
  return order.customerName ?? order.customerEmail ?? order.customerId ?? 'Unknown customer'
}

function groupBy(filters: SalesAnalyticsFilters): SalesAnalyticsGroupBy {
  const value = filters.groupBy
  return value === 'category' || value === 'customer' || value === 'channel' ? value : 'product'
}

function currencyMode(filters: SalesAnalyticsFilters): SalesCurrencyMode {
  return filters.currencyMode === 'foreign' ? 'foreign' : 'base'
}

async function loadSalesOrders(client: SalesFulfillmentAnalyticsClient, filters: SalesAnalyticsFilters, window: LondonPeriod): Promise<SalesOrderRow[]> {
  return client.salesOrder.findMany({
    where: {
      ...INVOICED_ORDER_WHERE,
      AND: [orderDateClause({ gte: window.dateFrom, lt: window.dateToExclusive })],
    },
    select: {
      id: true,
      status: true,
      currency: true,
      customerId: true,
      customerName: true,
      customerEmail: true,
      createdAt: true,
      externalCreatedAt: true,
      storeCreditForeign: true,
      storeCreditAssessment: true,
      fxRateToBase: true,
      expectedDelivery: true,
      paidAt: true,
      refundStatus: true,
      ...HISTORICAL_ORDER_MARKER_SELECT,
      totalForeign: true,
      totalBase: true,
      taxForeign: true,
      taxBase: true,
      shippingForeign: true,
      shippingBase: true,
      discountAmount: true,
      lines: {
        select: {
          id: true,
          productId: true,
          sku: true,
          externalLineItemId: true,
          wclcFeeKind: true,
          giftCard: true,
          description: true,
          qty: true,
          totalForeign: true,
          totalBase: true,
          taxForeign: true,
          taxBase: true,
          discountAmount: true,
          cogsBase: true,
          // o3d-4gh9: the pin. Gross Margin prorates revenue to what actually shipped, and that
          // conversion is a component expansion — so it has to be the expansion the order was
          // ALLOCATED against, not whatever the catalogue says today.
          fulfillmentRequirements: true,
          product: { select: { id: true, sku: true, type: true, name: true, category: { select: { name: true } } } },
        },
      },
      shoppingLinks: { select: { connector: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
    orderBy: { createdAt: 'asc' },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Promise<SalesOrderRow[]>
}

async function loadSalesOrdersByIds(client: SalesFulfillmentAnalyticsClient, orderIds: string[]): Promise<SalesOrderRow[]> {
  if (orderIds.length === 0) return []
  assertSourceLimit(orderIds.length, SOURCE_ROW_LIMIT, 'Sales analytics source orders')
  return client.salesOrder.findMany({
    where: {
      id: { in: [...new Set(orderIds)] },
      ...INVOICED_ORDER_WHERE,
    },
    select: {
      id: true,
      status: true,
      currency: true,
      customerId: true,
      customerName: true,
      customerEmail: true,
      createdAt: true,
      externalCreatedAt: true,
      storeCreditForeign: true,
      storeCreditAssessment: true,
      fxRateToBase: true,
      expectedDelivery: true,
      paidAt: true,
      totalForeign: true,
      totalBase: true,
      taxForeign: true,
      taxBase: true,
      shippingForeign: true,
      shippingBase: true,
      discountAmount: true,
      lines: {
        select: {
          id: true,
          productId: true,
          sku: true,
          externalLineItemId: true,
          wclcFeeKind: true,
          giftCard: true,
          description: true,
          qty: true,
          totalForeign: true,
          totalBase: true,
          taxForeign: true,
          taxBase: true,
          discountAmount: true,
          // o3d-4gh9: the pin. Gross Margin prorates revenue to what actually shipped, and that
          // conversion is a component expansion — so it has to be the expansion the order was
          // ALLOCATED against, not whatever the catalogue says today.
          fulfillmentRequirements: true,
          product: { select: { id: true, sku: true, type: true, name: true, category: { select: { name: true } } } },
        },
      },
      shoppingLinks: { select: { connector: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
    orderBy: { createdAt: 'asc' },
  }) as Promise<SalesOrderRow[]>
}

function orderLineTotal(order: SalesOrderRow, mode: SalesCurrencyMode): Prisma.Decimal {
  return order.lines.reduce((sum, line) => sum.add(toDecimal(mode === 'foreign' ? line.totalForeign : line.totalBase)), new Prisma.Decimal(0))
}

function allocatedOrderAmount(orderAmount: DecimalInput, lineAmount: DecimalInput, lineTotal: DecimalInput, fallbackShare: Prisma.Decimal): Prisma.Decimal {
  const total = toDecimal(lineTotal)
  if (total.gt(0)) return toDecimal(orderAmount).mul(toDecimal(lineAmount)).div(total)
  return toDecimal(orderAmount).mul(fallbackShare)
}

/** An order in the report's currency mode: the stored base figures, or the stored foreign ones under the same names. */
function orderInMode(order: SalesOrderRow, mode: SalesCurrencyMode) {
  if (mode !== 'foreign') return order
  return {
    ...order,
    totalBase: order.totalForeign,
    taxBase: order.taxForeign,
    shippingBase: order.shippingForeign,
    fxRateToBase: 1,
    lines: order.lines.map((line) => ({ ...line, totalBase: line.totalForeign, taxBase: line.taxForeign })),
  }
}

function refundInMode(refund: OrderRefundRow, mode: SalesCurrencyMode): OrderRefundRow {
  if (mode !== 'foreign') return refund
  return { ...refund, totalBase: refund.totalForeign, lines: (refund.lines ?? []).map((line) => ({ ...line, totalBase: line.totalForeign ?? 0 })) }
}

type OrderCredit = {
  /** Refunds of GOODS: excluding VAT (basis NET), and any the stored figures cannot convert, on their own basis. */
  goods: Array<{ basis: string | null; amount: Prisma.Decimal }>
  /** Refunds of shipping, duty and fees, excluding VAT. */
  shippingAndFees: Prisma.Decimal
}

/** An order's refunds as the reports subtract them: excluding VAT, goods apart from shipping, duty and fees. Gift cards given back are neither. */
function orderCredit(order: Parameters<typeof refundOrderFacts>[0] & { lines: SalesOrderLineRow[] }, refunds: OrderRefundRow[]): OrderCredit {
  const facts = refundOrderFacts(order)
  const credit: OrderCredit = { goods: [], shippingAndFees: new Prisma.Decimal(0) }
  for (const refund of refunds) {
    const split = splitRefund(refund, facts)
    if (!split.goods.isZero()) credit.goods.push({ basis: 'NET', amount: split.goods })
    if (!split.unconverted.isZero()) credit.goods.push({ basis: refund.totalsBasis, amount: split.unconverted })
    credit.shippingAndFees = credit.shippingAndFees.add(split.shipping).add(split.fees)
  }
  return credit
}

/**
 * WHY A FIGURE IS NOT EXACT, IN WORDS: the sentence the report states beside an "at most" figure.
 */
function unsubtractedRefundNotice(label: string, published: string, credits: CreditBuckets): string[] {
  const left = [credits.gross, credits.unknown].filter((amount) => !amount.isZero())
  if (left.length === 0) return []
  const amount = credits.gross.add(credits.unknown)
  const ceiling = credits.gross.gte(0) && credits.unknown.gte(0)
  return [`${label} is ${ceiling ? 'at most' : 'about'} ${published}, because refunds of ${moneyString(amount)} could not be subtracted: they are recorded including VAT, or on a basis nobody recorded, and IMS holds no VAT figure to convert them.`]
}

export async function getSalesAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<SalesReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const baseCurrency = await baseCurrencyFromDeps(deps)
  const window = period(filters, generatedAt)
  type Group = SalesReportRow & { revenueDecimal: Prisma.Decimal; taxDecimal: Prisma.Decimal; shippingDecimal: Prisma.Decimal; discountDecimal: Prisma.Decimal; credits: CreditBuckets; orderIds: Set<string> }
  const rowsByKey = new Map<string, Group>()
  const orders = await loadSalesOrders(client, filters, window)
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Sales analytics source orders')
  const grouping = groupBy(filters)
  const mode = currencyMode(filters)
  // o3d-kyey: the credit raised against these orders, WHENEVER it was raised. The report's rows are
  // an ORDER COHORT (orders placed in the window), so its refund-aware figure is "what these orders
  // were finally worth" — the same reading `getProductSalesStats` takes.
  const refunds = await loadOrderRefunds(client, orders.map((order) => order.id))
  const refundsByOrder = new Map<string, OrderRefundRow[]>()
  for (const refund of refunds) {
    const existing = refundsByOrder.get(refund.orderId)
    if (existing) existing.push(refund)
    else refundsByOrder.set(refund.orderId, [refund])
  }
  const zero = () => new Prisma.Decimal(0)
  // Totals are summed over ORDERS, not rows: an order with no goods line still has shipping, fees and VAT.
  const emptyTotals = () => ({ revenue: zero(), giftCards: zero(), tax: zero(), shipping: zero(), fees: zero(), orderTotal: zero(), discount: zero(), shippingAndFeesRefunded: zero(), credits: emptyCredits() })
  const totals = emptyTotals()
  // Original-currency view: the same sums once per order currency.
  const currencyTotals = new Map<string, ReturnType<typeof emptyTotals>>()
  const productByKey = new Map<string, { name: string; sku: string | null }>()

  function group(key: string, label: string, currency: string): Group {
    const current = rowsByKey.get(key) ?? {
      key,
      label,
      groupBy: grouping,
      currency,
      orderCount: 0,
      lineCount: 0,
      revenue: '0',
      tax: '0',
      shipping: '0',
      discount: '0',
      netRevenue: '0',
      netRevenueBound: 'exact' as const,
      refundsGrossBasis: '0',
      refundsNetBasis: '0',
      refundsUnknownBasis: '0',
      revenueDecimal: zero(),
      taxDecimal: zero(),
      shippingDecimal: zero(),
      discountDecimal: zero(),
      credits: emptyCredits(),
      orderIds: new Set<string>(),
    }
    rowsByKey.set(key, current)
    return current
  }

  for (const stored of orders) {
    const order = orderInMode(stored, mode)
    const split = orderSplit(order)
    const credit = orderCredit(order, (refundsByOrder.get(stored.id) ?? []).map((refund) => refundInMode(refund, mode)))
    const goodsLines = order.lines.map((line, index) => ({ line, goods: split.lineGoods[index]! })).filter(({ line }) => !isFeeLine(line) && !isGiftCardLine(line))
    const discount = goodsLines.reduce((sum, { line }) => sum.add(toDecimal(line.discountAmount)), toDecimal(order.discountAmount))
    const buckets = [totals]
    if (mode === 'foreign') {
      const own = currencyTotals.get(order.currency) ?? emptyTotals()
      currencyTotals.set(order.currency, own)
      buckets.push(own)
    }
    for (const sum of buckets) {
      sum.revenue = sum.revenue.add(split.goods)
      sum.giftCards = sum.giftCards.add(split.giftCards)
      sum.tax = sum.tax.add(split.vat)
      sum.shipping = sum.shipping.add(split.shipping)
      sum.fees = sum.fees.add(split.fees)
      sum.orderTotal = sum.orderTotal.add(split.total)
      sum.discount = sum.discount.add(discount)
      sum.shippingAndFeesRefunded = sum.shippingAndFeesRefunded.add(credit.shippingAndFees)
      for (const entry of credit.goods) addCredit(sum.credits, entry.basis, entry.amount)
    }
    // In the totals above, so that they still add up to the order totals, but it is not a sales order: no row, no count.
    if (split.giftCardOnly) continue
    const currencyKey = mode === 'foreign' ? `:${order.currency}` : ''
    const currency = mode === 'foreign' ? order.currency : baseCurrency

    if (grouping === 'customer' || grouping === 'channel') {
      const key = grouping === 'customer'
        ? `${order.customerId ?? (order.customerEmail ? `guest-email:${order.customerEmail.toLowerCase()}` : `guest-name:${customerName(order)}`)}${currencyKey}`
        : `${channel(order)}${currencyKey}`
      const current = group(key, grouping === 'customer' ? customerName(order) : channel(order), currency)
      current.orderIds.add(order.id)
      current.orderCount = current.orderIds.size
      current.lineCount += goodsLines.length
      for (const entry of credit.goods) addCredit(current.credits, entry.basis, entry.amount)
      current.revenueDecimal = current.revenueDecimal.add(split.goods)
      current.taxDecimal = current.taxDecimal.add(split.vat)
      current.shippingDecimal = current.shippingDecimal.add(split.shipping)
      current.discountDecimal = current.discountDecimal.add(discount)
      current.currency = current.currency === currency ? current.currency : 'Multiple'
      continue
    }

    const lineTotal = goodsLines.reduce((sum, { goods }) => sum.add(goods), zero())
    const fallbackShare = goodsLines.length > 0 ? new Prisma.Decimal(1).div(goodsLines.length) : zero()
    for (const { line, goods } of goodsLines) {
      const deleted = isDeletedProductLine(line)
      const identity = line.productId ?? (deleted ? `deleted:${line.description}` : `sku:${line.sku ?? line.description}`)
      const key = `${grouping === 'category' ? (line.product?.category?.name ?? 'Uncategorised') : identity}${currencyKey}`
      const label = grouping === 'category'
        ? key
        : deleted
          ? `${DELETED_PRODUCT_PREFIX}${line.description}`
          : `${line.sku ?? line.product?.sku ?? 'No SKU'} ${line.product?.name ?? line.description}`.trim()
      const current = group(key, label, currency)
      if (grouping !== 'category' && !deleted) {
        productByKey.set(key, productByKey.get(key) ?? { name: line.product?.name ?? line.description, sku: line.sku ?? line.product?.sku ?? null })
      }
      current.orderIds.add(order.id)
      current.orderCount = current.orderIds.size
      current.lineCount += 1
      // This line's share of the order's refunds, shipping, VAT and order discount, by line value.
      const share = (amount: DecimalInput) => allocatedOrderAmount(amount, goods, lineTotal, fallbackShare)
      for (const entry of credit.goods) addCredit(current.credits, entry.basis, share(entry.amount))
      current.revenueDecimal = current.revenueDecimal.add(goods)
      current.taxDecimal = current.taxDecimal.add(share(split.vat))
      current.shippingDecimal = current.shippingDecimal.add(share(split.shipping))
      current.discountDecimal = current.discountDecimal.add(toDecimal(line.discountAmount).add(share(order.discountAmount)))
      current.currency = current.currency === currency ? current.currency : 'Multiple'
    }
  }

  // Revenue is goods excluding VAT, so NET is the basis and the refunds converted to it are subtracted.
  const FIGURE_BASIS = 'NET' as const
  const rows = [...rowsByKey.values()]
    .map((row) => {
      const currency = row.currency === 'Multiple' ? baseCurrency : row.currency
      // Classified from the UNROUNDED figures: the claim is about which side of the published number
      // the truth lies on, and the figure below is then rounded toward that side.
      const netRevenueBound = netLinearFigureBoundDecimal({
        basisComplete: creditBasisComplete(row.credits, FIGURE_BASIS),
        unplacedCredit: unplacedCreditInterval(row.credits, FIGURE_BASIS),
      })
      return {
        key: row.key,
        label: row.label,
        groupBy: row.groupBy,
        currency: row.currency,
        orderCount: row.orderCount,
        lineCount: row.lineCount,
        revenue: moneyString(row.revenueDecimal, currency),
        tax: moneyString(row.taxDecimal, currency),
        shipping: moneyString(row.shippingDecimal, currency),
        discount: moneyString(row.discountDecimal, currency),
        netRevenue: boundedMoneyString(row.revenueDecimal.sub(comparableCredit(row.credits, FIGURE_BASIS)), currency, netRevenueBound),
        netRevenueBound,
        refundsGrossBasis: moneyString(row.credits.gross, currency),
        refundsNetBasis: moneyString(row.credits.net, currency),
        refundsUnknownBasis: moneyString(row.credits.unknown, currency),
      }
    })
    .sort((a, b) => toDecimal(b.netRevenue).cmp(a.netRevenue) || a.label.localeCompare(b.label))

  const paged = paginate(rows, filters, deps?.paginate !== false)
  const publishTotals = (sum: ReturnType<typeof emptyTotals>, currency: string): Record<string, string> => {
    const netRevenueBound = netLinearFigureBoundDecimal({
      basisComplete: creditBasisComplete(sum.credits, FIGURE_BASIS),
      unplacedCredit: unplacedCreditInterval(sum.credits, FIGURE_BASIS),
    })
    return {
      revenue: moneyString(sum.revenue, currency),
      tax: moneyString(sum.tax, currency),
      shipping: moneyString(sum.shipping, currency),
      dutyAndFees: moneyString(sum.fees, currency),
      giftCards: moneyString(sum.giftCards, currency),
      orderTotal: moneyString(sum.orderTotal, currency),
      discount: moneyString(sum.discount, currency),
      netRevenue: boundedMoneyString(sum.revenue.sub(comparableCredit(sum.credits, FIGURE_BASIS)), currency, netRevenueBound),
      netRevenueBound,
      shippingAndFeesRefunded: moneyString(sum.shippingAndFeesRefunded, currency),
      refundsGrossBasis: moneyString(sum.credits.gross, currency),
      refundsNetBasis: moneyString(sum.credits.net, currency),
      refundsUnknownBasis: moneyString(sum.credits.unknown, currency),
    }
  }
  const published = publishTotals(totals, baseCurrency)
  const totalsNetRevenueBound = published.netRevenueBound!
  const totalNetRevenue = published.netRevenue!
  const byCurrency = [...currencyTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, sum]) => ({ currency, sum, totals: publishTotals(sum, currency) }))

  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: { ...published, netRevenueBound: totalsNetRevenueBound },
    ...(mode === 'foreign' ? { totalsByCurrency: byCurrency.map(({ currency, totals: own }) => ({ currency, totals: own })) } : {}),
    ...(productByKey.size > 0 ? { productByKey: Object.fromEntries(productByKey) } : {}),
    notices: [
      // Original-currency view: one notice per currency, so that no amounts of two currencies are added.
      ...(mode === 'foreign'
        ? byCurrency.flatMap(({ currency, sum, totals: own }) => unsubtractedRefundNotice(`Net revenue (${currency})`, own.netRevenue!, sum.credits))
        : unsubtractedRefundNotice('Net revenue', totalNetRevenue, totals.credits)),
      'Orders are counted on the day the shop took them. Cancelled orders are left out.',
      'Revenue is goods sold, excluding VAT, after discounts. Shipping is not in it. Duty and fees charged to customers are not sales and are shown separately. Revenue + shipping + duty and fees + VAT + gift cards sold is the order total.',
      GIFT_CARD_NOTICE,
      REFUND_BASIS_NOTICE_SALES,
      mode === 'foreign' ? 'Foreign-currency rows are split by original order currency, and each total is given once per currency.' : `Base-currency rows use ${baseCurrency} amounts recorded on the order.`,
    ],
  }
}

/**
 * The in-window SALE_DISPATCH cost, TOGETHER WITH WHICH DISPATCH MOVEMENT EACH PART OF IT COSTS.
 *
 * The amount alone cannot answer the caller's question. A cost total says a cost was posted; it
 * cannot say WHICH of the order's dispatches it covers, and an order whose every unit shipped but
 * whose lines only partly posted their cost produces a perfectly ordinary-looking total. So the
 * costed QUANTITY is carried per movement beside it, and `ordersWithEveryDispatchCosted` joins the
 * two populations — these entries and the dispatch movements they hang off — into the only
 * statement that supports a profit figure: every unit this order dispatched is a unit whose cost
 * was posted.
 */
type OrderDispatchCostEvidence = {
  /** Cost posted per order, summed over the in-window dispatch entries. */
  costByOrder: Map<string, Prisma.Decimal>
  /** Quantity COSTED per dispatch movement — `Σ CogsEntry.qty`, keyed by `movementId`. */
  costedQtyByMovement: Map<string, Prisma.Decimal>
}

async function loadCogsByOrder(client: SalesFulfillmentAnalyticsClient, window: LondonPeriod): Promise<OrderDispatchCostEvidence> {
  const rows = await client.cogsEntry.findMany({
    where: {
      movement: {
        type: StockMovementType.SALE_DISPATCH,
        createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
        referenceType: 'SalesOrder',
        referenceId: { not: null },
      },
    },
    select: {
      totalCostBase: true,
      qty: true,
      movement: { select: { id: true, referenceId: true } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Array<{ totalCostBase: DecimalInput; qty: DecimalInput; movement: { id: string; referenceId: string | null } }>
  assertSourceLimit(rows.length, SOURCE_ROW_LIMIT, 'Sales COGS source rows')
  const costByOrder = new Map<string, Prisma.Decimal>()
  const costedQtyByMovement = new Map<string, Prisma.Decimal>()
  for (const row of rows) {
    costedQtyByMovement.set(row.movement.id, (costedQtyByMovement.get(row.movement.id) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
    if (!row.movement.referenceId) continue
    costByOrder.set(row.movement.referenceId, (costByOrder.get(row.movement.referenceId) ?? new Prisma.Decimal(0)).add(toDecimal(row.totalCostBase)))
  }
  return { costByOrder, costedQtyByMovement }
}

/** How many contradicted customers the Customer Mix notice names before it points at the export. */
const INCONSISTENT_NOTICE_NAME_LIMIT = 10

/**
 * THE ONE PLACE A CUSTOMER GROUP'S IDENTITY IS COMPUTED.
 *
 * A registered customer is its `customerId`. A guest is its LOWER-CASED email — so the same address
 * typed in two cases is one customer — and, with no email to go on, its name. Both guest forms are
 * namespaced so that the two of them cannot be confused with each other.
 *
 * It lives here rather than inline at the grouping loop because the row carries it onward: the
 * projection encodes the MAP KEY into `CustomerReportRow.groupToken`, and the notice, the table
 * cell and the CSV column all read that one field. Grouping and labelling therefore cannot drift
 * apart, and the label's uniqueness is a property of the key rather than a claim about it.
 */
function customerGroupKey(row: Pick<CustomerReportRow, 'customerId' | 'customerName' | 'customerEmail'>): string {
  return row.customerId ?? (row.customerEmail ? `guest-email:${row.customerEmail.toLowerCase()}` : `guest-name:${row.customerName}`)
}

/**
 * THE CHARACTERS A RENDERED LABEL CANNOT SHOW, so the label spells them out instead (r6).
 *
 * A label is only an identifier once the OPERATOR can tell two of them apart, and the operator sees
 * HTML: this notice reaches them through `ReportPageTitle` -> `TooltipContent`, which is
 * `whitespace-normal`. HTML COLLAPSES WHITESPACE. A tab, a newline, a form feed and a run of spaces
 * all arrive as ONE space; a zero-width or bidi format character arrives as nothing at all; and
 * NBSP and the fixed-width spaces arrive looking exactly like the ordinary space they are not.
 *
 * So round 5's escaping was injective in the STRING and not in what is SEEN, which is the property
 * that was wanted. Two emailless guests named `Acme Ltd` and `Acme\nLtd` are two Map keys and two
 * distinct raw labels — and rendered they were ONE label: the collision this labelling exists to
 * remove, surviving one layer further out.
 *
 * Every character below is therefore emitted as a visible ASCII escape rather than raw. The
 * ordinary U+0020 is the one exception and is emitted as itself, because a label an operator cannot
 * read against the Customer column is no better than one they cannot tell apart — but only where it
 * is a LONE space: a second consecutive space is escaped too, since `A  B` and `A B` render alike.
 */
function rendersInvisiblyOrCollapses(codePoint: number): boolean {
  return (
    codePoint <= 0x1f // C0 controls, including TAB, LF, FF and CR
    || (codePoint >= 0x7f && codePoint <= 0x9f) // DEL and the C1 controls
    || codePoint === 0xa0 // NO-BREAK SPACE
    || codePoint === 0xad // SOFT HYPHEN
    || codePoint === 0x61c // ARABIC LETTER MARK
    || codePoint === 0x1680 // OGHAM SPACE MARK
    || codePoint === 0x180e // MONGOLIAN VOWEL SEPARATOR
    || (codePoint >= 0x2000 && codePoint <= 0x200f) // EN QUAD..RLM, including ZWSP/ZWNJ/ZWJ
    || (codePoint >= 0x2028 && codePoint <= 0x202f) // line/para separators, bidi embedding, NNBSP
    || (codePoint >= 0x205f && codePoint <= 0x206f) // MMSP, word joiner, invisible operators, isolates
    || codePoint === 0x3000 // IDEOGRAPHIC SPACE
    || codePoint === 0xfeff // ZERO WIDTH NO-BREAK SPACE (BOM)
    || (codePoint >= 0xfff9 && codePoint <= 0xfffb) // interlinear annotation controls
    || codePoint === 0xe0001 // LANGUAGE TAG
    || (codePoint >= 0xe0020 && codePoint <= 0xe007f) // the invisible TAG block
  )
}

/** The three escapes a reader already knows; everything else is spelled by code point. */
const NAMED_LABEL_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x09, '\\t'],
  [0x0a, '\\n'],
  [0x0d, '\\r'],
])

function visibleLabelEscape(codePoint: number): string {
  return NAMED_LABEL_ESCAPES.get(codePoint)
    ?? (codePoint <= 0xffff
      ? `\\u${codePoint.toString(16).padStart(4, '0')}`
      : `\\u{${codePoint.toString(16)}}`)
}

/**
 * ONE READABLE FIELD OF A LABEL: a present value quoted and escaped, an absent one a token no
 * present value can be — kept legible, because this half of the label exists to be READ (r5, r6).
 *
 * `<none>` is unquoted and every present value is quoted, so the two live in disjoint spaces: a
 * customer whose stored email is literally `<none>` renders `email="<none>"` and is still not the
 * customer who has no email at all. That is the whole of the round-5 fix — a sentinel drawn from
 * the value space could not do it, because a value can hold it.
 *
 * Round 6 adds the escapes above. A backslash doubles, so an escape sequence in the output can only
 * have come from the character it names and never from a name that spells it; a quote doubles,
 * CSV-style, so a reader tracking quote state can still find the field boundaries.
 *
 * WHAT THIS ENCODING IS AND IS NOT. It escapes a LIST of code-point ranges and emits every other
 * code point as itself, which is what makes `name=` printable next to the Customer column and
 * `email=` next to the Email cell — the whole reason those fields are in the notice. It is NOT an
 * identity: a list only covers the characters somebody thought of, and round 7 found the next class
 * out — NFC `Café` and NFD `Café` pass through it unchanged, as two strings a renderer is REQUIRED
 * to draw identically. Uniqueness is `identityLabelField`'s job, on `group=`, and the two fields
 * are separate precisely so that neither has to be both.
 */
function labelField(value: string | null | undefined): string {
  if (value == null) return '<none>'
  let encoded = ''
  let previousWasLoneSpace = false
  for (const char of value) {
    const codePoint = char.codePointAt(0)!
    if (char === '\\') encoded += '\\\\'
    else if (char === '"') encoded += '""'
    else if (char === ' ' && !previousWasLoneSpace) encoded += ' '
    else if (char === ' ' || rendersInvisiblyOrCollapses(codePoint)) encoded += visibleLabelEscape(codePoint)
    else encoded += char
    previousWasLoneSpace = char === ' ' && !previousWasLoneSpace
  }
  return `"${encoded}"`
}

/** Four, so every UTF-16 code unit occupies the same width and a POSITION means something. */
const IDENTITY_HEX_WIDTH = 4

/** Says what the rest of the field is, so `group=` is not mistaken for a name or a value. */
const IDENTITY_TOKEN_PREFIX = 'utf16hex:'

/**
 * THE IDENTITY FIELD OF A LABEL: the group key as a MACHINE TOKEN, not as text (o3d-7jfq r8).
 *
 * A RULE, NOT A LIST. Rounds 5 and 6 both widened `rendersInvisiblyOrCollapses` after a collision
 * got through it, and round 7 was the third: canonical equivalence. NFC and NFD spellings of one
 * accented name are two group keys and two raw labels, and Unicode does not merely permit a
 * renderer to draw them identically - it REQUIRES it, so on screen they were one label. Homoglyphs
 * are the same defect with no normalisation form to appeal to: GREEK CAPITAL ALPHA U+0391 and
 * CYRILLIC CAPITAL A U+0410 stay distinct under NFC, NFD, NFKC and NFKD and are one glyph in every
 * font that carries both. There is no list that ends, so this field stopped listing.
 *
 * AND THEN NOT A RANGE EITHER (r8). Round 7 escaped everything OUTSIDE printable ASCII and emitted
 * printable ASCII as itself, on the stated argument that printable ASCII holds no two code points
 * that draw alike. THAT ARGUMENT IS FALSE, and it is the same defect retreated one range inward:
 * `O` and `0`, and `I` and `l` and `1`, draw alike in the 11px UI font this notice is rendered in,
 * and `r` followed by `n` draws as `m`. The round-7 field was injective as a string and still not
 * injective ON SCREEN, which is the only injectivity an operator has. So nothing is emitted as
 * itself any more.
 *
 * WHAT IT EMITS. Every UTF-16 code unit of the key becomes exactly four lowercase hex digits,
 * after the literal prefix `utf16hex:` that names what follows. A JavaScript string IS a sequence
 * of UTF-16 code units, so this is a fixed-width block code over the whole domain - injective by
 * arithmetic, appealing to nothing about well-formedness, normalisation, or which characters
 * anybody remembered. Two distinct keys differ in a code unit or in length, hence in a hex digit
 * or in length. Nothing needs quoting, escaping or a lone-space rule: the alphabet holds no quote,
 * no backslash, no space and no `;`, so this field cannot break the list it sits in.
 *
 * WHY HEX. Its alphabet is `0`-`9` and `a`-`f` and nothing else, which excludes BY CONSTRUCTION
 * every confusable the round-8 finding named: there is no letter `O` to confuse with `0`, no `I`
 * and no `l` to confuse with `1`, and no `m`, `n` or `r`, so `rn` cannot be drawn as `m`.
 *
 * THE RESIDUE, AND WHY IT NO LONGER DECIDES ANYTHING (r9). This does not make the field
 * unmistakable in every font, and no alphabet would be. Within `0`-`9` and `a`-`f` the pair `6`/`b`
 * - and in some faces `1`/`7` or `0`/`8` - are font-dependent shapes, so two tokens whose ONLY
 * difference is one such pair at one position can still be MISREAD. Round 8 answered that with a
 * fixed width and with ligature suppression at the render site, and both were the wrong kind of
 * answer: they make the token easier to READ, and reading is the step that fails. Neither one can
 * separate `6` from `b`, so the mitigation did not address the collision it was named against.
 *
 * The answer is that nobody has to read it. The same token is carried on the row
 * (`CustomerReportRow.groupToken`), rendered in the report's Group token cell, and exported as the
 * `groupToken` CSV column, so the route from a notice entry to the row it names is COPY AND MATCH,
 * or a join on the export - both exact, both blind to what a glyph looks like. The fixed width and
 * the ligature suppression stay because they cost nothing and help an operator who does glance at
 * one; they are aids, and this comment no longer offers them as the mitigation.
 *
 * WHAT IT COSTS, AND WHY THE SPLIT PAYS FOR IT. The emailless guest `Acme Ltd` keys on
 * `guest-name:Acme Ltd` and is printed `group=utf16hex:0067007500650073...`, which no operator
 * reads - and it is not meant to be read. It exists solely to tell two otherwise identical rows
 * apart, which a fixed-width token does better than a quasi-readable one. That is affordable only
 * because the other three fields are untouched: `name=`, `email=` and `customerId=` go through
 * `labelField` and still print exactly what the Customer and Email cells print, in the name's own
 * script. The operator FINDS the row by reading those and uses this field only to tell two of them
 * apart once they have. Encoding both halves this way, or neither, would trade one unusable notice
 * for another.
 */
function identityLabelField(value: string): string {
  let encoded = ''
  // BY CODE UNIT, not by code point: a JS string is a code-unit sequence, and iterating it as one
  // is what fixes the width at four and keeps the mapping injective even over a lone surrogate.
  for (let index = 0; index < value.length; index += 1) {
    encoded += value.charCodeAt(index).toString(16).padStart(IDENTITY_HEX_WIDTH, '0')
  }
  return `${IDENTITY_TOKEN_PREFIX}${encoded}`
}

/**
 * ONE CONTRADICTED CUSTOMER, LABELLED SO THAT NO OTHER GROUP CAN WEAR THE SAME LABEL (o3d-7jfq r5).
 *
 * A NAME IS NOT AN IDENTIFIER. Round 3 handed the notice `customerName` alone, on the reasoning
 * that the Customer column renders it and so it is what an operator reads down the page for. The
 * first half of that is right and the second half does not follow: rows are grouped on
 * `customerGroupKey`, and `customerName` is neither unique across those keys nor non-empty. Two
 * guests called `John Smith` are two rows and one label, and a notice that says `John Smith` when a
 * clean John Smith is also on the page names a row the operator cannot find — which is the off-page
 * failure this list exists to close, arrived at from the other side.
 *
 * AND A SENTINEL IS NOT AN IDENTIFIER EITHER. Round 4 separated the groups by printing the name,
 * the email and the id, and rendered a missing email as the words `(no email)` — a string a
 * customer can hold. A guest with no email keys on `guest-name:`, a guest whose stored email IS
 * `(no email)` keys on `guest-email:`, and the two of them wore ONE label: the collision round 4
 * set out to remove, re-entered through the fix. A label that must be unique cannot be built out of
 * unescaped user data, and absence cannot be spelled with a value. So absence is encoded
 * STRUCTURALLY — `labelField` above — and every present component is quoted and escaped.
 *
 * INJECTIVE BY CONSTRUCTION, NOT BY ARGUMENT. The label carries `group=`, the map key the row was
 * grouped under, which is distinct for distinct groups by definition of a Map - and distinct keys
 * stay distinct once encoded, because the encoding is reversible. Round 4 instead proved uniqueness
 * by exhausting the cases the key is built from, a proof that has to be redone, correctly, every
 * time the key changes. Carrying the key cannot go stale.
 *
 * TWO FIELDS, TWO JOBS, TWO ENCODINGS (r7). `name=` is the Customer column, `email=` is the Email
 * column and `customerId=` is a column of the CSV export this notice already points at: they exist
 * to be READ against the row on screen, so they go through `labelField` and stay legible - a
 * non-Latin name is printed as the name. `group=` exists to be UNIQUE: it is the map key the row
 * was grouped under, and it goes through `identityLabelField`, which is not text at all.
 *
 * Those jobs were fighting while one encoder did both. An encoder legible enough for `name=` emits
 * most code points unchanged, and rounds 5, 6, 7 and 8 each found another pair it therefore let
 * through - quote, whitespace, canonical equivalence, and finally the ASCII confusables `O`/`0`,
 * `I`/`l`/`1` and `rn`/`m`. Splitting ends the recurrence rather than postponing it: `group=` no
 * longer depends on which characters anybody remembered to escape, and `name=` no longer has to
 * carry a burden that would make it unreadable. See both for why.
 *
 * AND THE IDENTITY HALF IS THE ROW'S, NOT THIS FUNCTION'S (r9). `group=` is `row.groupToken` read
 * straight off the row — no second call to `customerGroupKey`, no second encode. It used to be
 * re-derived here, which was correct and still wrong in shape: a token that exists ONLY in a
 * notice names a row the operator cannot mechanically reach, and two derivations of one identity
 * are two things that can be changed apart. The row, the Group token cell and the `groupToken` CSV
 * column now print the same string this label does, from the one field, so the notice and the row
 * cannot disagree and a token can be COPIED from one to the other instead of read.
 *
 * AND INJECTIVE WHERE IT IS READ, NOT ONLY WHERE IT IS BUILT (r8). The notice is rendered as
 * collapsing HTML in an 11px proportional font, so a label distinct only before rendering is not
 * distinct to the operator - and neither is one whose distinguishing character is `O` where the
 * other's is `0`. `group=` is therefore not printed as characters anybody could read as a name: it
 * is `utf16hex:` followed by four lowercase hex digits per code unit, a MACHINE TOKEN compared
 * position against position. `identityLabelField` states what that leaves and what it does not.
 *
 * QUOTED CSV-STYLE, WITH INNER QUOTES DOUBLED - THE READABLE FIELDS. Entries are separated by `; `
 * because a company name may contain a comma - and it may contain a semicolon too, at which point
 * an unquoted list is a list a reader cannot split. Every READ value is delimited, with any quote
 * inside it doubled, so a reader tracking quote state always knows whether a `; ` is inside a value
 * or between two entries. An empty stored name renders `name=""`: the honest label for a row whose
 * Customer cell is empty, and visibly a value rather than a gap. `group=` needs none of this and
 * carries no quotes: its alphabet has no quote, no space and no `;` to be confused by.
 */
function inconsistentCustomerLabel(row: Pick<CustomerReportRow, 'customerId' | 'customerName' | 'customerEmail' | 'groupToken'>): string {
  return `name=${labelField(row.customerName)} email=${labelField(row.customerEmail)} customerId=${labelField(row.customerId)} group=${row.groupToken}`
}

/**
 * THE CONTRADICTED CUSTOMERS, SO THE NOTICE CAN BE ACTED ON FROM ANY PAGE (o3d-7jfq r3).
 *
 * The count is computed over every group and the rows are then PAGINATED, so on a report longer
 * than a page the customers the notice is about can all rank outside the slice on screen — the
 * notice then announces a problem with nothing visible that carries it. That is the same complaint
 * that made over-costing its own status rather than a line in a summary: a count cannot tell an
 * operator WHICH customer to go and look at, and a count on page 1 about a row on page 4 is that
 * failure with an extra step. What each one is called is `inconsistentCustomerLabel`.
 *
 * Capped, because a notice is one line of prose and a data incident could contradict hundreds. The
 * overflow is not dropped: it is COUNTED, said out loud, and pointed at the CSV export, which is
 * built with `paginate: false` and carries `costEvidence` on every row - so the complete answer
 * always exists somewhere the notice names, however long the list gets.
 *
 * AND THE LIST SAYS HOW TO USE ITSELF (r8). `group=` stopped being readable text when it became a
 * fixed-width hex token, and an operator meeting one for the first time would otherwise reasonably
 * read it as a corrupted name. So the notice says, in its own words and BEFORE the list rather
 * than after it, which fields are for finding the row and which one is for telling two rows apart.
 * Before the list because the entries end the sentence: the overflow clause is the last thing the
 * notice says, so that where all of them can be found is what an operator reads last.
 *
 * AND IT NAMES A MECHANICAL ROUTE, NOT AN INSTRUCTION TO SQUINT (r9). Round 8's wording ended
 * `compare their tokens digit against digit at the same position`, which asks the operator's EYES
 * to be the authority over a hex alphabet that still holds `6` against `b`. The token now exists
 * on the row and in the CSV as well as here, so the notice says to COPY one and match it against
 * the Group token cell, or against the `groupToken` column of the unpaginated export. That is a
 * route a person can follow without comparing a single glyph.
 */
const IDENTITY_FIELD_NOTICE =
  'Find the row by reading name= and email=, which show exactly what the Customer and Email cells '
  + 'show. group= is not a name and is not meant to be read: it is the identity the row was grouped '
  + `under, written as a machine token — the literal ${IDENTITY_TOKEN_PREFIX} followed by `
  + `${IDENTITY_HEX_WIDTH} lowercase hex digits for each UTF-16 code unit of it. Do not compare `
  + 'tokens by eye: copy one whole and match it against the Group token cell on the row, or against '
  + 'the groupToken column of the CSV export, which is not paginated.'

function namedInconsistentCustomers(labels: string[]): string {
  const shown = labels.slice(0, INCONSISTENT_NOTICE_NAME_LIMIT)
  const rest = labels.length - shown.length
  const overflow = rest > 0
    ? `, and ${rest} more not named here — the CSV export is not paginated and stamps every one of them costEvidence=inconsistent`
    : ''
  return `${IDENTITY_FIELD_NOTICE} They are, highest-ranked first: ${shown.join('; ')}${overflow}.`
}

/**
 * THE COSTED-QUANTITY SHORTFALL A DISPATCH MAY CARRY AND STILL COUNT AS COSTED.
 *
 * SHORTFALL ONLY. There is no excess counterpart and deliberately none — see the closing
 * paragraph of `dispatchCostEvidenceByOrder`.
 *
 * `consumeFifoLayersStrict` (lib/cost-layers) absorbs a FIFO shortfall of at most this, and throws
 * above it. Using the SAME figure means a movement is treated as costed here exactly when the
 * costing engine treated it as costed there — a looser tolerance would let a real uncosted
 * fraction through, and a tighter one would withhold profit for float-to-Decimal noise the engine
 * has already ruled acceptable.
 */
const COSTED_QTY_TOLERANCE = new Prisma.Decimal('0.000001')

/**
 * The orders whose EVERY in-window dispatch movement is costed for its whole quantity.
 *
 * `cogsByOrder.has(orderId)` — the test this replaced — asks whether ANY cost was posted, which is
 * the missing-cost defect one step along and the exact mirror of what `orderCostCoverage` fixed on
 * the dispatch side. Coverage proves every ordered unit SHIPPED; this proves every shipped unit was
 * COSTED. A profit figure needs both, because either one alone lets a real cost be silently treated
 * as zero: coverage alone accepts an order that shipped in full and posted one line's cost, and
 * `.has` alone accepts an order that posted one line's cost and shipped nothing else at all.
 *
 * Matched at the MOVEMENT, not summed per order. The sum would let one over-costed movement cover
 * another's shortfall — and while the FIFO engine never consumes more than a movement's quantity,
 * relying on that is relying on the writer whose output this function exists to check.
 *
 * SO THE MATCH IS TWO-SIDED, AND THE TWO SIDES DO NOT MEAN THE SAME THING (o3d-7jfq round 2). A
 * one-sided `movement.qty - costedQty > tolerance` rejects only a SHORTFALL; a movement costed
 * BEYOND its own quantity gives a negative difference and reads as fully costed — which is the very
 * thing the paragraph above refuses to take on trust, granted anyway by the shape of the
 * comparison. `Σ CogsEntry.qty > StockMovement.qty` cannot be a real event: `consumeFifoLayersStrict`
 * consumes at most the requested quantity, so the consumed layers it writes entries from can never
 * exceed the movement. Nothing in the schema ties the two together, and the deferred COGS-evidence
 * guard checks only that an entry EXISTS — so a double-posted entry set is exactly what excess
 * looks like, and it lands in `costByOrder` twice while the gate calls the order complete.
 *
 * AND EXCESS IS NOT A GAP — it is CONTRADICTORY EVIDENCE, so it is reported apart from a shortfall.
 * Both withhold, because neither supports a profit figure. But an incomplete order resolves itself:
 * the rest ships, the rest is costed, and next month's report publishes. Contradictory evidence
 * never resolves and is acted on by examining the entries, not by waiting. Folding the two into one
 * boolean would send an operator looking for a missing entry that is not missing, and the report's
 * own notice names its causes: an unnamed third cause makes that notice a false statement about the
 * row in front of them.
 *
 * WHAT THIS PROVES IS A QUANTITY, AND ONLY A QUANTITY (o3d-7jfq r4). `Σ CogsEntry.qty >
 * StockMovement.qty` is a fact about units; nothing here reads `totalCostBase` at all. The natural
 * next sentence — "so every report summing COGS overstates cost by the duplicate" — is one step
 * further than the comparison goes, and this function's own callers show why: a positive-quantity
 * dispatch costed at ZERO is explicitly permitted upstream, so a doubled entry set for one of those
 * is contradictory on quantity while the money it sums to is correct. Malformed quantity beside a
 * correct total has the same shape. Nor is there a cheap PROVEN excess to publish instead: which
 * entries are the spurious ones is not recoverable from the sums, and an assignment of the total
 * that puts all of it on the legitimate units is always available, so the greatest overstatement
 * this evidence *proves* is zero. The status therefore reports the quantity contradiction, and the
 * notice offers duplicated money as the usual cause rather than asserting it.
 *
 * AND THE TOLERANCE BELONGS TO ONE SIDE ONLY (o3d-7jfq round 3). Carrying the same band into both
 * arms looked like symmetry and was not. The band exists to absorb the FIFO engine's own
 * arithmetic, and on the SHORTFALL side there is arithmetic to absorb: `consumeFifoLayersStrict`
 * really does leave a residue that small and treats the movement as costed, so a match tighter
 * than the engine's would withhold profit the engine has already ruled complete. On the EXCESS
 * side there is nothing to absorb, by the paragraph above — the engine consumes at most the
 * requested quantity, so it cannot produce excess AT ALL, and any excess that exists was written
 * by something else. Nor is 0.000001 sub-storage noise: `StockMovement.qty` and `CogsEntry.qty`
 * are both `Decimal(14,6)`, so it is the smallest quantity the schema can represent — one whole
 * unit of the stored scale, a real posted figure and not a rounding artefact. So the excess arm
 * rejects at `> 0`, and the tolerance survives only on `excess.neg()`.
 *
 * Kit-safe by construction: both quantities are the MOVEMENT's own, so the parent-vs-component unit
 * mismatch that `loadInWindowDispatchedQtyByLine` has to convert around never arises here.
 */
type DispatchCostEvidence = {
  /** Orders whose every in-window dispatch is costed for its whole quantity — and for no more. */
  fullyCosted: Set<string>
  /** Orders carrying a dispatch costed BEYOND its own quantity. Withheld, and separately named. */
  inconsistent: Set<string>
  /** Orders carrying a dispatch costed for less than it moved. */
  short: Set<string>
}

function dispatchCostEvidenceByOrder(
  dispatchMovements: InWindowDispatchMovement[],
  costedQtyByMovement: Map<string, Prisma.Decimal>,
): DispatchCostEvidence {
  const fullyCosted = new Set<string>()
  const shortOrders = new Set<string>()
  const inconsistent = new Set<string>()
  for (const movement of dispatchMovements) {
    if (!movement.orderId) continue
    fullyCosted.add(movement.orderId)
    const costed = costedQtyByMovement.get(movement.id) ?? new Prisma.Decimal(0)
    // Excess POSITIVE, shortfall NEGATIVE. `excess.neg()` is the old `qty - costed`, so the
    // shortfall arm is unchanged to the digit — tolerance and all — while the excess arm, which
    // has no engine arithmetic to forgive, rejects the first storage unit of it.
    const excess = costed.sub(toDecimal(movement.qty))
    if (excess.gt(0)) inconsistent.add(movement.orderId)
    else if (excess.neg().gt(COSTED_QTY_TOLERANCE)) shortOrders.add(movement.orderId)
  }
  for (const orderId of shortOrders) fullyCosted.delete(orderId)
  for (const orderId of inconsistent) fullyCosted.delete(orderId)
  return { fullyCosted, inconsistent, short: shortOrders }
}

export async function getCustomerAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<CustomerReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const baseCurrency = await baseCurrencyFromDeps(deps)
  const window = period(filters, generatedAt)
  const [orders, { costByOrder: cogsByOrder, costedQtyByMovement }] = await Promise.all([
    loadSalesOrders(client, filters, window),
    loadCogsByOrder(client, window),
  ])
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Customer analytics source orders')
  const owedDespatches = await owedDespatchOrderIdsFrom(client.shoppingSyncLog)
  // What each line actually shipped inside the window — the evidence that the cost posted for an
  // order covers the revenue this report measures it against. See `orderCostCoverage`.
  const { byLine: dispatchedQtyByLine, dispatchMovements } = await loadInWindowDispatchedQtyByLine(client, window, orders, 'Customer analytics')
  // ...and, from the SAME movements, which orders had every one of those dispatches costed — and
  // which carry a dispatch costed for more units than it moved, which is a different answer.
  const { fullyCosted: fullyCostedOrders, inconsistent: inconsistentOrders, short: shortCostedOrders } = dispatchCostEvidenceByOrder(dispatchMovements, costedQtyByMovement)
  // Units not shipped yet are costed at today's unit cost (lib/analytics/unshipped-cost.ts): this report measures by order date.
  const estimates = await loadUnshippedCostEstimates(orders.filter((order) => !isHistoricalSalesOrder(order, owedDespatches)).map(withoutGiftCardLines), client)
  // As in Sales Analytics: an order cohort, so ALL of these orders' credit counts, whenever raised.
  const refunds = await loadOrderRefunds(client, orders.map((order) => order.id))
  const refundsByOrder = new Map<string, OrderRefundRow[]>()
  for (const refund of refunds) {
    const existing = refundsByOrder.get(refund.orderId)
    if (existing) existing.push(refund)
    else refundsByOrder.set(refund.orderId, [refund])
  }

  // `costCaptured` is OMITTED, not carried and ignored: it is derived from `costEvidence` at the
  // projection, and a group field of the same name would be a second place to get it wrong.
  // `groupToken` is omitted alongside `costCaptured`: both are DERIVED in the projection below —
  // the token from the Map key this group is filed under, so there is no second place it could
  // be set to something else. See `CustomerReportRow.groupToken`.
  type CustomerGroup = Omit<CustomerReportRow, 'costCaptured' | 'groupToken'> & {
    revenue: Prisma.Decimal
    revenueExVat: Prisma.Decimal
    cogs: Prisma.Decimal
    arExposure: Prisma.Decimal
    credits: CreditBuckets
    /** Credit on the orders that are UNPAID, which is the only credit AR exposure may net off. */
    unpaidCredits: CreditBuckets
    /** Credit on the orders gross profit is measured over (historical orders left out): the NET basis one is the comparable one. */
    profitCredits: CreditBuckets
    /** Orders gross profit is measured over; the rest are historical (no cost recorded) and leave profit alone. */
    profitOrderIds: Set<string>
    profitExcludedOrderCount: number
    orderIds: Set<string>
  }
  const groups = new Map<string, CustomerGroup>()
  let totalDutyAndFees = new Prisma.Decimal(0)
  let totalGiftCards = new Prisma.Decimal(0)
  let totalShipping = new Prisma.Decimal(0)
  for (const order of orders) {
    const split = orderSplit(order)
    totalDutyAndFees = totalDutyAndFees.add(split.fees)
    totalShipping = totalShipping.add(split.shipping)
    totalGiftCards = totalGiftCards.add(split.giftCards)
    // An order of gift cards only is not a sales order: it appears only as money still owed, when it is unpaid.
    if (split.giftCardOnly && order.paidAt) continue
    // Through the same function the notice's `group=` is printed from, so the label the operator is
    // sent after is the identity the row was actually grouped under and not a re-derivation of it.
    const key = customerGroupKey({ customerId: order.customerId, customerName: customerName(order), customerEmail: order.customerEmail })
    const current: CustomerGroup = groups.get(key) ?? {
      customerId: order.customerId,
      customerName: customerName(order),
      customerEmail: order.customerEmail,
      orderCount: 0,
      revenueBase: '0',
      netRevenueBase: '0',
      netRevenueBaseBound: 'exact',
      netRevenueExVatBase: '0',
      netRevenueExVatBaseBound: 'exact',
      grossProfitBase: '0',
      grossProfitBaseBound: 'exact',
      costEvidence: 'complete',
      arExposureBase: '0',
      arExposureBaseBound: 'exact',
      shareOfRevenuePct: '0',
      shareOfRevenuePctBound: 'exact',
      refundsGrossBasis: '0',
      refundsNetBasis: '0',
      refundsUnknownBasis: '0',
      revenue: new Prisma.Decimal(0),
      revenueExVat: new Prisma.Decimal(0),
      cogs: new Prisma.Decimal(0),
      arExposure: new Prisma.Decimal(0),
      credits: emptyCredits(),
      unpaidCredits: emptyCredits(),
      profitCredits: emptyCredits(),
      profitOrderIds: new Set<string>(),
      profitExcludedOrderCount: 0,
      orderIds: new Set<string>(),
    }
    const orderRefunds = refundsByOrder.get(order.id) ?? []
    const credit = orderCredit(order, orderRefunds)
    const addExposure = () => {
      if (order.paidAt) return
      current.arExposure = current.arExposure.add(toDecimal(order.totalBase))
      // Only an UNPAID order's credit reduces exposure: a credit note against an order already paid
      // is a debt to the customer, not less money owed by them.
      // What is owed includes VAT, so here the credit is taken INCLUDING it.
      const facts = refundOrderFacts(order)
      for (const refund of orderRefunds) {
        const gross = splitRefund(refund, facts, 'GROSS')
        addCredit(current.unpaidCredits, 'GROSS', gross.goods.add(gross.shipping).add(gross.fees).add(gross.giftCards))
        addCredit(current.unpaidCredits, refund.totalsBasis, gross.unconverted)
      }
    }
    if (split.giftCardOnly) {
      addExposure()
      groups.set(key, current)
      continue
    }
    current.orderIds.add(order.id)
    current.orderCount = current.orderIds.size
    current.revenue = current.revenue.add(split.goods)
    // The EX-VAT revenue gross profit is measured against. `SalesOrder.totalBase` is VAT-INCLUSIVE
    // and `CogsEntry.totalCostBase` is ex-tax, so the old `totalBase - cogs` was a subtraction
    // between two different units and overstated profit by the whole VAT on every taxable order.
    //
    // A HISTORICAL ORDER (completed before the opening stock count, no cost recorded) is left out of everything gross profit is made of:
    // its ex-VAT revenue, its cost evidence and its credit. Invoiced revenue, order count, net revenue, AR and credit keep it.
    const historical = isHistoricalSalesOrder(order, owedDespatches)
    const estimate = estimates.get(order.id)
    // As a historical order, one whose cost cannot be estimated is left out of everything gross profit is made of.
    const leftOut = historical || estimate?.kind === 'unknown'
    if (historical) current.profitExcludedOrderCount += 1
    if (!leftOut) {
      current.profitOrderIds.add(order.id)
      current.revenueExVat = current.revenueExVat.add(split.goods)
    }
    // A MISSING COST IS NOT A ZERO COST, AND A PARTIAL COST IS NOT A COMPLETE ONE.
    //
    // `cogsByOrder` is keyed on orders with a SALE_DISPATCH COGS entry inside the window; an order
    // created near the end of the period and dispatched after it has none, and the old `?? 0`
    // published its entire revenue as profit. `.has` is the right question for THAT — `.get() ?? 0`
    // cannot tell "no cost posted" from "cost posted, and it was zero".
    //
    // But `.has` only asks whether ANY cost exists. A partially dispatched order has some, so it
    // passed, and one dispatched unit's cost was then set against the whole order's revenue. The
    // question the figure needs is whether the cost is COMPLETE for the revenue being measured, and
    // that is `orderCostCoverage`: every dispatchable ordered unit shipped inside the window.
    //
    // COVERAGE IS ONLY HALF OF IT, AND `.has` WAS STILL THE OTHER HALF UNTIL NOW. Coverage proves
    // every ordered unit was DISPATCHED; `.has` then proved only that the order carries at least
    // one COGS row. An order whose every unit shipped but whose lines only PARTLY posted their cost
    // satisfies both — and publishes a profit built from part of its cost, which is the same defect
    // as the `?? 0` and the partial dispatch, arrived at from the third side. Nothing about a cost
    // TOTAL can rule it out: the total is the thing that is short. So the second half now matches
    // the posted cost to the DISPATCHED UNITS it is being set against, movement by movement —
    // `ordersWithEveryDispatchCosted`. It subsumes `.has`: an order that is `covered` dispatched at
    // least one unit, and a costed dispatch has a COGS entry by construction.
    //
    // AND NEITHER IS THE RIGHT SECOND HALF FOR EVERY ORDER. A service-only order — one
    // whose lines are all NON_INVENTORY — has no COGS entry BY DESIGN, so requiring one would
    // withhold that customer's profit permanently for an order whose cost is a known zero. That is
    // `nothing-to-dispatch`, and it is complete on its own evidence. The `?? 0` there is not the
    // one this branch removed: that one could not tell an absent cost from a zero one, while this
    // has just established there is nothing on the order that could post a cost at all.
    const coverage = orderCostCoverage(order, dispatchedQtyByLine, estimate)
    if (leftOut) {
      // No cost is recorded and none is expected: it is not a gap in the evidence, it is not part of the profit at all.
    } else if (inconsistentOrders.has(order.id)) {
      // FIRST, ahead of coverage: a dispatch costed beyond its own quantity contradicts itself, and
      // nothing coverage can say about the order repairs that. `nothing-to-dispatch` in particular
      // must not publish here — an order with no dispatchable line that nonetheless carries an
      // over-costed dispatch movement is contradictory twice over, not "costed at zero".
      current.costEvidence = 'inconsistent'
    } else if (estimate?.kind === 'estimated' && coverage === 'covered' && !shortCostedOrders.has(order.id)) {
      // The posted cost of what left in the window, plus the estimate for what has not left at all.
      current.cogs = [...estimate.lines.values()].reduce((sum, line) => sum.add(line.cost), current.cogs.add(cogsByOrder.get(order.id) ?? new Prisma.Decimal(0)))
    } else if (coverage === 'nothing-to-dispatch') {
      current.cogs = current.cogs.add(cogsByOrder.get(order.id) ?? new Prisma.Decimal(0))
    } else if (coverage === 'covered' && fullyCostedOrders.has(order.id)) {
      // `?? 0` is sound HERE and nowhere else in this block: membership of `fullyCostedOrders`
      // requires a costed dispatch movement, so an absent total would be an order whose entries
      // cost a positive quantity at no cost at all — a genuine zero, not an unknown.
      current.cogs = current.cogs.add(cogsByOrder.get(order.id) ?? new Prisma.Decimal(0))
    } else if (current.costEvidence !== 'inconsistent') {
      // A customer's other order may already have contradicted itself. The graver answer stands:
      // downgrading it to `incomplete` would send the operator after the wrong thing.
      current.costEvidence = 'incomplete'
    }
    for (const entry of credit.goods) {
      addCredit(current.credits, entry.basis, entry.amount)
      if (!leftOut) addCredit(current.profitCredits, entry.basis, entry.amount)
    }
    addExposure()
    groups.set(key, current)
  }

  // Accumulated UNROUNDED and rounded exactly once, at the figure. Summing the rounded row strings
  // would put the published totals and the counterfactual their bounds are classified against on
  // different numbers — the o3d-iigc round-5 finding in the sales-stats summary.
  const period_ = {
    revenue: new Prisma.Decimal(0),
    netRevenue: new Prisma.Decimal(0),
    revenueExVat: new Prisma.Decimal(0),
    netRevenueExVat: new Prisma.Decimal(0),
    cogs: new Prisma.Decimal(0),
    grossProfit: new Prisma.Decimal(0),
    arExposure: new Prisma.Decimal(0),
    credits: emptyCredits(),
    unpaidCredits: emptyCredits(),
    // The ex-VAT credit of the CAPTURED rows only: the population `netRevenueExVat` and `grossProfit` sum.
    capturedProfitCredits: emptyCredits(),
    profitExcludedOrders: 0,
    costCapturedRows: 0,
  }
  const netRevenueByGroup = new Map<string, Prisma.Decimal>()
  for (const [key, group] of groups) {
    const netRevenue = group.revenue.sub(comparableCredit(group.credits, 'NET'))
    netRevenueByGroup.set(key, netRevenue)
    period_.revenue = period_.revenue.add(group.revenue)
    period_.netRevenue = period_.netRevenue.add(netRevenue)
    period_.revenueExVat = period_.revenueExVat.add(group.revenueExVat)
    period_.arExposure = period_.arExposure.add(group.arExposure.sub(comparableCredit(group.unpaidCredits, 'GROSS')))
    mergeCredits(period_.credits, group.credits)
    mergeCredits(period_.unpaidCredits, group.unpaidCredits)
    period_.profitExcludedOrders += group.profitExcludedOrderCount
    if (group.costEvidence === 'complete' && group.profitOrderIds.size > 0) {
      period_.costCapturedRows += 1
      const netRevenueExVat = group.revenueExVat.sub(comparableCredit(group.profitCredits, 'NET'))
      period_.netRevenueExVat = period_.netRevenueExVat.add(netRevenueExVat)
      mergeCredits(period_.capturedProfitCredits, group.profitCredits)
      period_.cogs = period_.cogs.add(group.cogs)
      period_.grossProfit = period_.grossProfit.add(netRevenueExVat.sub(group.cogs))
    }
  }
  // A ratio is bounded by the WHOLE report's completeness, not the row's: a row with no unplaced
  // credit of its own still had its denominator moved by another row's.
  const shareBound = shareFigureBound({ reportBasisComplete: creditBasisComplete(period_.credits, 'NET') })

  const rows: CustomerReportRow[] = [...groups.entries()]
    .map(([key, row]) => {
      const netRevenue = netRevenueByGroup.get(key)!
      const netRevenueExVat = row.revenueExVat.sub(comparableCredit(row.profitCredits, 'NET'))
      const grossProfit = netRevenueExVat.sub(row.cogs)
      // A customer whose every order is historical has no cost basis at all, which is neither 'complete' nor a gap.
      const costEvidence: CostEvidenceStatus = row.profitOrderIds.size > 0 ? row.costEvidence : 'excluded'
      // The single derivation of the decision from the reason — see `CustomerReportRow.costEvidence`.
      const costCaptured = costEvidence === 'complete'
      const netRevenueBaseBound = netLinearFigureBoundDecimal({
        basisComplete: creditBasisComplete(row.credits, 'NET'),
        unplacedCredit: unplacedCreditInterval(row.credits, 'NET'),
      })
      const exVatBound = netLinearFigureBoundDecimal({
        basisComplete: creditBasisComplete(row.profitCredits, 'NET'),
        unplacedCredit: unplacedCreditInterval(row.profitCredits, 'NET'),
      })
      const arExposureBaseBound = netLinearFigureBoundDecimal({
        basisComplete: creditBasisComplete(row.unpaidCredits, 'GROSS'),
        unplacedCredit: unplacedCreditInterval(row.unpaidCredits, 'GROSS'),
      })
      return {
        customerId: row.customerId,
        customerName: row.customerName,
        customerEmail: row.customerEmail,
        // THE MAP KEY ITSELF, encoded once. `key` is the identity this group was actually filed
        // under, so the token on the row is not a re-derivation that could drift from the grouping
        // — and `inconsistentCustomerLabel` reads it back off the row rather than encoding again.
        groupToken: identityLabelField(key),
        orderCount: row.orderCount,
        revenueBase: moneyString(row.revenue, baseCurrency),
        netRevenueBase: boundedMoneyString(netRevenue, baseCurrency, netRevenueBaseBound),
        netRevenueBaseBound,
        netRevenueExVatBase: boundedMoneyString(netRevenueExVat, baseCurrency, exVatBound),
        netRevenueExVatBaseBound: exVatBound,
        grossProfitBase: costCaptured ? boundedMoneyString(grossProfit, baseCurrency, exVatBound) : null,
        // A withheld figure carries no bound: there is no published number for a relation to be
        // about, and marking it would read as a claim about something that was not published.
        grossProfitBaseBound: costCaptured ? exVatBound : 'indeterminate',
        costCaptured,
        costEvidence,
        profitExcludedOrderCount: row.profitExcludedOrderCount,
        arExposureBase: boundedMoneyString(row.arExposure.sub(comparableCredit(row.unpaidCredits, 'GROSS')), baseCurrency, arExposureBaseBound),
        arExposureBaseBound,
        shareOfRevenuePct: pctString(netRevenue, period_.netRevenue),
        shareOfRevenuePctBound: shareBound,
        refundsGrossBasis: moneyString(row.credits.gross, baseCurrency),
        refundsNetBasis: moneyString(row.credits.net, baseCurrency),
        refundsUnknownBasis: moneyString(row.credits.unknown, baseCurrency),
      }
    })
    // Ranked on the refund-aware figure, so a customer who returned everything no longer outranks
    // one who kept a smaller order.
    .sort((a, b) => toDecimal(b.netRevenueBase).cmp(a.netRevenueBase) || a.customerName.localeCompare(b.customerName))
  // ONE derivation of both the count and the list, taken from the SORTED, UNPAGINATED rows: the
  // only place where "which customers" and "in the order the operator will page through them" are
  // both true. A second walk over `groups` for the count would be a second thing to get wrong, and
  // a count that disagreed with the names beneath it would be worse than either alone.
  const inconsistentCustomers = rows.filter((row) => row.costEvidence === 'inconsistent').map(inconsistentCustomerLabel)
  const paged = paginate(rows, filters, deps?.paginate !== false)
  const totalNetRevenueBound = netLinearFigureBoundDecimal({
    basisComplete: creditBasisComplete(period_.credits, 'NET'),
    unplacedCredit: unplacedCreditInterval(period_.credits, 'NET'),
  })
  const totalExVatBound = netLinearFigureBoundDecimal({
    basisComplete: creditBasisComplete(period_.capturedProfitCredits, 'NET'),
    unplacedCredit: unplacedCreditInterval(period_.capturedProfitCredits, 'NET'),
  })
  const totalArExposureBound = netLinearFigureBoundDecimal({
    basisComplete: creditBasisComplete(period_.unpaidCredits, 'GROSS'),
    unplacedCredit: unplacedCreditInterval(period_.unpaidCredits, 'GROSS'),
  })
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      revenueBase: moneyString(period_.revenue, baseCurrency),
      netRevenueBase: boundedMoneyString(period_.netRevenue, baseCurrency, totalNetRevenueBound),
      netRevenueBaseBound: totalNetRevenueBound,
      netRevenueExVatBase: boundedMoneyString(period_.netRevenueExVat, baseCurrency, totalExVatBound),
      netRevenueExVatBaseBound: totalExVatBound,
      // The period profit sums the CAPTURED rows only, which is why the count travels with it: a
      // total over a subset that does not say it is a subset is the withheld-figure defect again,
      // one level up.
      grossProfitBase: boundedMoneyString(period_.grossProfit, baseCurrency, totalExVatBound),
      grossProfitBaseBound: totalExVatBound,
      costCapturedRows: String(period_.costCapturedRows),
      dutyAndFees: moneyString(totalDutyAndFees, baseCurrency),
      giftCards: moneyString(totalGiftCards, baseCurrency),
      shipping: moneyString(totalShipping, baseCurrency),
      profitExcludedOrders: String(period_.profitExcludedOrders),
      // Travels beside the count it is NOT part of: an inconsistent customer is withheld like an
      // incomplete one, and unlike one it will still be withheld next month if nobody acts.
      costInconsistentRows: String(inconsistentCustomers.length),
      arExposureBase: boundedMoneyString(period_.arExposure, baseCurrency, totalArExposureBound),
      arExposureBaseBound: totalArExposureBound,
      refundsGrossBasis: moneyString(period_.credits.gross, baseCurrency),
      refundsNetBasis: moneyString(period_.credits.net, baseCurrency),
      refundsUnknownBasis: moneyString(period_.credits.unknown, baseCurrency),
    },
    notices: [
      ...unsubtractedRefundNotice('Net revenue', boundedMoneyString(period_.netRevenue, baseCurrency, totalNetRevenueBound), period_.credits),
      'Revenue is goods sold, excluding VAT, after discounts, on orders the shop took in the period. Shipping is not in it. Duty and fees charged to customers are not sales and are shown separately.',
      GIFT_CARD_NOTICE,
      'AR exposure is unpaid sales-order totalBase (including VAT) for the selected period, less the refunds against those unpaid orders including VAT. COGS comes from CogsEntry rows linked to SALE_DISPATCH movements.',
      `Gross profit is withheld for a customer with an in-period order whose posted cost does not cover the revenue it is measured against — no COGS posted in the period, not every ordered stock unit dispatched within it, or a dispatch costed for more units than it moved — and the period total covers ${period_.costCapturedRows} of ${groups.size} customers. A missing cost is not a zero cost, and a partially dispatched order's cost is not the whole order's cost.`,
      // Named separately, and only when there is one: it is the cause an operator has to ACT on,
      // and the only one of the three that will still be here next month if nobody does.
      ...(inconsistentCustomers.length > 0
        ? [`${inconsistentCustomers.length} of ${groups.size} customers are withheld as INCONSISTENT rather than incomplete: an in-period dispatch carries COGS entries for more units than the movement moved, which the FIFO engine cannot produce. What is proven here is the QUANTITY — the costed quantity exceeds the quantity that moved. Nothing here is proven about the MONEY: this check compares CogsEntry.qty against the movement and never reads CogsEntry.totalCostBase. The monetary correctness of those entries is UNMEASURED — here, and anywhere else this report shows. Duplicate entries are the usual cause of the excess quantity. Read the entries against the dispatch before altering any posted cost. Nothing further will ship to resolve this; it stands until somebody corrects the entries. ${namedInconsistentCustomers(inconsistentCustomers)}`]
        : []),
      ...[estimatedCostNote(countCostEstimates(estimates, orders).estimated, countCostEstimates(estimates, orders).unknown)].filter((note): note is string => note !== null),
      'Non-inventory lines — services, fees, delivery charges — book no stock movement and post no cost, so they are not asked to show a dispatch and an order made only of them is fully costed at zero. A variable-parent line is not exempt: goods do leave for it and cannot be traced to it, so its cost is unknown and the order is withheld.',
      ...(period_.profitExcludedOrders > 0 ? [`Gross profit, and the ex-VAT revenue it is measured against, exclude ${period_.profitExcludedOrders} historical ${period_.profitExcludedOrders === 1 ? 'order' : 'orders'} completed before the opening stock count (no cost recorded). Invoiced revenue, net revenue, order counts, AR exposure and credit include them.`] : []),
      REFUND_BASIS_NOTICE_CUSTOMER_MIX,
    ],
  }
}

export type MarginDispatchLinkRow = {
  /** movement.referenceId when referenceType === 'SalesOrder', else null */
  orderId: string | null
  /** movement.productId (== shipmentLine.productId for a real dispatch) */
  productId: string
  qty: DecimalInput
  /** shipmentLine.lineId for a linked dispatch, null for legacy/unlinked rows */
  shipmentLineLineId: string | null
}

export type MarginLineRef = {
  id: string
  orderId: string
  productId: string | null
  qty: DecimalInput
}

/**
 * In-window dispatched quantity attributed to each sales-order line, keyed by
 * `${lineId}|${productId}`, so margin revenue can be prorated to units actually
 * dispatched in the reporting window (fixes the scjz.51 period mismatch where a
 * line shipped across periods booked its full revenue against in-window COGS).
 *
 * Linked dispatch movements (StockMovement.shipmentLineId set — the common case
 * after the 4pz6.1 backfill) attribute exactly to their sales line. Any legacy
 * unlinked residual for an (order, product) is distributed across that order's
 * lines of the product proportionally to line quantity — never worse than the
 * old full-revenue behaviour, and exact once every movement is linked.
 *
 * o3d-7r6x: LINKED DISPATCH IS IN COMPONENT UNITS, THE LINE IS IN PARENT UNITS.
 * A KIT line's dispatch movements carry the leaf component productIds, so keying
 * the linked quantity on `(lineId, movement.productId)` and reading it back with
 * `(lineId, salesOrderLine.productId)` never matched: every kit line contributed
 * ZERO dispatched quantity and silently dropped out of margin altogether. Linked
 * quantities are now converted to WHOLE ORDERED units through the same
 * fulfillment-requirement graph the fill-rate and backorder readers use
 * (`requirementsByLine`), i.e. min over components of qty/factor. A non-kit line
 * is one self-requirement of factor 1, so its arithmetic is unchanged.
 *
 * The unlinked residual stays keyed on the movement's own productId: with no
 * shipment-line link there is nothing to convert through, so a kit's legacy
 * unlinked component rows still find no matching line and contribute nothing —
 * exactly as before, and the only remaining gap here.
 */
export function computeInWindowDispatchedQtyByLine(
  dispatchRows: MarginDispatchLinkRow[],
  orderLines: MarginLineRef[],
  requirementsByLine: Map<string, DecimalFulfillmentRequirement[]>,
): Map<string, Prisma.Decimal> {
  const lineKey = (lineId: string, productId: string) => `${lineId}|${productId}`
  const orderProductKey = (orderId: string, productId: string) => `${orderId}|${productId}`

  const linkedRows: Array<{ lineId: string; productId: string; qty: DecimalInput }> = []
  const totalByOrderProduct = new Map<string, Prisma.Decimal>()
  const linkedByOrderProduct = new Map<string, Prisma.Decimal>()
  for (const row of dispatchRows) {
    const qty = toDecimal(row.qty)
    if (row.orderId) {
      const opk = orderProductKey(row.orderId, row.productId)
      totalByOrderProduct.set(opk, (totalByOrderProduct.get(opk) ?? new Prisma.Decimal(0)).add(qty))
      if (row.shipmentLineLineId) {
        linkedByOrderProduct.set(opk, (linkedByOrderProduct.get(opk) ?? new Prisma.Decimal(0)).add(qty))
      }
    }
    if (row.shipmentLineLineId) {
      linkedRows.push({ lineId: row.shipmentLineLineId, productId: row.productId, qty })
    }
  }

  // Fall back to a factor-1 self-requirement for any line the caller did not
  // resolve through the graph, so the conversion is total and a non-kit line
  // behaves identically to the pre-o3d-7r6x arithmetic.
  const effectiveRequirements = new Map<string, DecimalFulfillmentRequirement[]>()
  for (const line of orderLines) {
    if (!line.productId) continue
    const requirements = requirementsByLine.get(line.id)
    effectiveRequirements.set(
      line.id,
      requirements && requirements.length > 0
        ? requirements
        : [{ productId: line.productId, factor: new Prisma.Decimal(1) }],
    )
  }
  const linkedCoverageByLine = calculateDecimalCoverageByLine(effectiveRequirements, linkedRows)

  const lineQtySumByOrderProduct = new Map<string, Prisma.Decimal>()
  for (const line of orderLines) {
    if (!line.productId) continue
    const opk = orderProductKey(line.orderId, line.productId)
    lineQtySumByOrderProduct.set(opk, (lineQtySumByOrderProduct.get(opk) ?? new Prisma.Decimal(0)).add(toDecimal(line.qty)))
  }

  const effective = new Map<string, Prisma.Decimal>()
  for (const line of orderLines) {
    if (!line.productId) continue
    const opk = orderProductKey(line.orderId, line.productId)
    let qty = linkedCoverageByLine.get(line.id) ?? new Prisma.Decimal(0)
    const residual = (totalByOrderProduct.get(opk) ?? new Prisma.Decimal(0))
      .sub(linkedByOrderProduct.get(opk) ?? new Prisma.Decimal(0))
    if (residual.gt(0)) {
      const lineQtySum = lineQtySumByOrderProduct.get(opk) ?? new Prisma.Decimal(0)
      if (lineQtySum.gt(0)) {
        qty = qty.add(residual.mul(toDecimal(line.qty)).div(lineQtySum))
      }
    }
    if (qty.gt(0)) effective.set(lineKey(line.id, line.productId), qty)
  }
  return effective
}

/**
 * The in-window dispatched quantity of every line of `orders`, keyed `${lineId}|${productId}`.
 *
 * ONE loader for the questions that all need it, so they cannot drift on what "dispatched in this
 * window" means: Gross Margin PRORATES a line's revenue to it, and Customer Mix asks whether the
 * cost posted for an order covers the revenue that order is publishing (see `orderCostCoverage`).
 * Both are the same measurement — how much of what was ordered was actually shipped, and therefore
 * costed, inside the period being reported.
 *
 * The unaggregated movements come back beside the map for the third question, which the aggregate
 * cannot answer: whether each of those dispatches actually posted its cost
 * (`ordersWithEveryDispatchCosted`).
 */
type InWindowDispatchMovement = { id: string; orderId: string | null; qty: DecimalInput }

async function loadInWindowDispatchedQtyByLine(
  client: SalesFulfillmentAnalyticsClient,
  window: LondonPeriod,
  orders: SalesOrderRow[],
  sourceLabel: string,
): Promise<{ byLine: Map<string, Prisma.Decimal>; dispatchMovements: InWindowDispatchMovement[] }> {
  // In-window dispatch movements carry the line-granularity link (scjz.51/4pz6).
  const dispatchRows = await client.stockMovement.findMany({
    where: {
      type: StockMovementType.SALE_DISPATCH,
      referenceType: 'SalesOrder',
      createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
    },
    select: { id: true, qty: true, referenceId: true, productId: true, shipmentLine: { select: { lineId: true } } },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Array<{ id: string; qty: DecimalInput; referenceId: string | null; productId: string; shipmentLine: { lineId: string } | null }>
  assertSourceLimit(dispatchRows.length, SOURCE_ROW_LIMIT, `${sourceLabel} dispatch source rows`)
  // o3d-7r6x: a KIT line's dispatch movements are denominated in leaf components, the line in
  // parent units. Resolve each line's component requirements so the linked dispatch can be
  // converted to whole ordered units before it is matched back to the line.
  const graph = await loadFulfillmentProductGraph(
    client as unknown as Parameters<typeof loadFulfillmentProductGraph>[0],
    [...new Set(orders.flatMap((order) => order.lines.map((line) => line.productId)).filter((id): id is string => Boolean(id)))],
  )
  //
  // o3d-4gh9: THE PIN, NOT THE CURRENT GRAPH. This expanded `line.productId` against the graph it
  // had just loaded, which is the very inconsistency o3d-kouj exists to remove: for an in-flight
  // line the current recipe is not what the order was allocated against, so a kit re-composed after
  // the order shipped moved this figure retroactively. The line object was in hand the whole time
  // and `lineFulfillmentRequirements` is the seam every other reader already goes through — the only
  // thing missing was `fulfillmentRequirements` on the SELECT, which is now there.
  const requirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
  for (const order of orders) {
    for (const line of order.lines) {
      if (!line.productId || requirementsByLine.has(line.id)) continue
      requirementsByLine.set(line.id, lineFulfillmentRequirements(line, graph))
    }
  }
  return {
    byLine: computeInWindowDispatchedQtyByLine(
      dispatchRows.map((row) => ({
        orderId: row.referenceId,
        productId: row.productId,
        qty: row.qty,
        shipmentLineLineId: row.shipmentLine?.lineId ?? null,
      })),
      orders.flatMap((order) => order.lines.map((line) => ({
        id: line.id,
        orderId: order.id,
        productId: line.productId,
        qty: line.qty,
      }))),
      requirementsByLine,
    ),
    // The SAME rows, unaggregated. `ordersWithEveryDispatchCosted` has to ask about each movement
    // individually, and the per-line map has already added them up — so the population that
    // establishes coverage and the population that establishes costedness are one query, and can
    // never drift on what "dispatched in this window" means.
    dispatchMovements: dispatchRows.map((row) => ({ id: row.id, orderId: row.referenceId, qty: row.qty })),
  }
}

/**
 * IS THE POSTED COST COMPLETE FOR THE REVENUE BEING MEASURED?
 *
 * Customer Mix measures gross profit against the WHOLE order's ex-VAT revenue — `SalesOrder.
 * totalBase` less tax, every ordered unit of it. The question "was a cost posted for this order?"
 * is therefore the wrong question, and answering it with `cogsByOrder.has(order.id)` is the
 * missing-cost defect one step along: an order that dispatched one of ten units has a COGS entry,
 * passes that test, and gets ONE unit's cost set against TEN units' revenue. The profit that comes
 * out is plausible, confident and far too high — the same shape as the `?? 0` it replaced.
 *
 * COMPLETE therefore means: every ordered unit of every line THAT CAN BE DISPATCHED was dispatched
 * INSIDE THE WINDOW. The in-window part is not a detail. Orders are selected by `createdAt`, so a
 * dispatch can never fall before the window, but it can fall after it: an order created on the 30th
 * and shipped on the 2nd has cost in NEXT period's `cogsByOrder` and revenue in THIS one. Measuring
 * coverage with the same in-window dispatched quantity Gross Margin prorates by makes both leaks
 * one rule.
 *
 * AND THE "THAT CAN BE DISPATCHED" IS THE WHOLE OF THE REST OF IT. Withholding is right when a
 * figure cannot be supported and wrong when it can, so this has to separate two things a naive
 * "every line must show dispatch" rule folds together:
 *
 *   NO COST TO POST. A NON_INVENTORY line — a service, a fee, a delivery charge — is by definition
 *   not stock-tracked. It books no stock movement, so it can never carry a dispatch and never
 *   produces a `CogsEntry`; its contribution to the order's cost is a KNOWN ZERO. Requiring a
 *   dispatch for it would withhold that customer's gross profit for as long as the order exists,
 *   and an order carrying a delivery charge is the ordinary case, not the exotic one. It is skipped
 *   here, and an order whose only quantity-bearing lines are of this kind is `nothing-to-dispatch`:
 *   completely costed, at zero, with no COGS entry needed to prove it.
 *
 *   COST UNKNOWN. Everything else that cannot show coverage fails closed, because "no dispatch
 *   found" is then not evidence of no cost:
 *     - a line with no `productId` (the schema's "product deleted / not found") has no product for
 *       a dispatch movement to be attributed through, so what it shipped is not knowable;
 *     - a line whose product row did not load, for the same reason — the type that would decide
 *       this is the thing that is missing;
 *     - a VARIABLE line. VARIABLE is a parent of stock-tracked variants: goods really will leave
 *       for it, and `external-fulfillment` records that such a line can never receive shipment
 *       coverage. So its cost is real and permanently untraceable — the opposite of NON_INVENTORY,
 *       and the case where publishing profit would silently treat a cost as zero. Naming the two
 *       types together (as `isStockTrackedProductType` does, for a question about STOCK) would put
 *       a real unposted cost into the same bucket as a service line's absent one.
 *
 * A line ordered at zero quantity has no units to cover and is skipped. An order with no
 * quantity-bearing line at all is `incomplete`, not `nothing-to-dispatch`: it sold nothing this
 * report can see while carrying revenue that says otherwise, and that is an absence of evidence.
 *
 * Note this is about COVERAGE, not amount: an order whose posted cost is genuinely zero is complete
 * as long as its units shipped, which is the "cost posted, and it was zero" evidence `.has` was
 * introduced to preserve.
 *
 * AND `dispatched < ordered` IS ONE-SIDED ON PURPOSE — unlike the costed-quantity match beside it,
 * which o3d-7jfq round 2 had to make symmetric. Asked and answered, so it is not re-litigated:
 *
 *   - The two sides here are not the same measurement. `costedQty` and `movement.qty` are one
 *     movement's own two fields in one unit; `dispatched` is DERIVED — a kit conversion plus the
 *     proration of unlinked legacy movements across a line's quantity share, which
 *     `computeInWindowDispatchedQtyByLine` documents as its remaining gap. A line already covered
 *     by a linked dispatch that also picks up a share of a legacy unlinked movement for the same
 *     product exceeds its ordered quantity with nothing wrong anywhere. That is an imprecise
 *     estimate, not evidence contradicting itself.
 *   - The writers differ in what they can be trusted for. `StockMovement.idempotencyKey` is UNIQUE
 *     and `validateActiveShipmentTotalsWithinOrder` caps a shipment at ordered − refunded − already-shipped, so
 *     a duplicated or oversized dispatch is refused by a constraint. `CogsEntry` carries no unique
 *     constraint at all — which is exactly why the costed side needs the two-sided check and this
 *     side does not.
 *   - The failure modes are opposite. Withholding for an over-estimate would withhold a profit that
 *     IS supported, and this branch's other failure mode is refusing figures it can stand behind.
 */
type OrderCostCoverage =
  /** Every dispatchable unit shipped in the window. The caller must still prove they were COSTED. */
  | 'covered'
  /** Nothing on this order could ever dispatch or post a cost. Complete, at zero, on its own. */
  | 'nothing-to-dispatch'
  /** Some line's cost is short or unknowable. No profit may be published for this order. */
  | 'incomplete'

function orderCostCoverage(order: SalesOrderRow, dispatchedQtyByLine: Map<string, Prisma.Decimal>, estimate?: OrderCostEstimate): OrderCostCoverage {
  let sawDispatchable = false
  let sawNonStock = false
  for (const line of order.lines) {
    const ordered = toDecimal(line.qty)
    if (ordered.lte(0)) continue
    // A duty, fee or gift card line is not a sale: it has no goods and no cost to wait for.
    if (isFeeLine(line) || isGiftCardLine(line)) continue
    if (!line.productId || !line.product) return 'incomplete'
    if (line.product.type === ProductType.NON_INVENTORY) {
      sawNonStock = true
      continue
    }
    if (!isStockTrackedProductType(line.product.type)) return 'incomplete'
    sawDispatchable = true
    const dispatched = dispatchedQtyByLine.get(`${line.id}|${line.productId}`) ?? new Prisma.Decimal(0)
    // Units still to ship are estimated, so only those already dispatched have to show a dispatch in the window.
    const expected = (estimate?.kind === 'estimated' ? estimate.lines.get(line.id)?.shippedUnits : undefined) ?? ordered
    if (dispatched.lt(expected)) return 'incomplete'
  }
  if (sawDispatchable) return 'covered'
  return sawNonStock ? 'nothing-to-dispatch' : 'incomplete'
}

export async function getMarginAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<MarginReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const baseCurrency = await baseCurrencyFromDeps(deps)
  const window = period(filters, generatedAt)
  const allCogsRows = await client.cogsEntry.findMany({
    where: { createdAt: { gte: window.dateFrom, lt: window.dateToExclusive }, movement: { type: StockMovementType.SALE_DISPATCH } },
    select: {
      id: true,
      totalCostBase: true,
      movement: {
        select: {
          referenceType: true,
          referenceId: true,
          productId: true,
          createdAt: true,
          product: { select: { sku: true, name: true, category: { select: { name: true } } } },
          // o3d-7r6x: a KIT dispatches its leaf components, so movement.productId is a component
          // and never matches the sales line's kit product. Carry the line's product through so
          // cost and revenue land in the SAME bucket.
          shipmentLine: {
            select: {
              line: {
                select: {
                  productId: true,
                  giftCard: true,
                  product: { select: { sku: true, name: true, category: { select: { name: true } } } },
                },
              },
            },
          },
        },
      },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as CogsEntryRow[]
  assertSourceLimit(allCogsRows.length, SOURCE_ROW_LIMIT, 'Margin analytics COGS source rows')
  const cogsOrderIds = allCogsRows
    .map((row) => row.movement.referenceType === 'SalesOrder' ? row.movement.referenceId : null)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  // ONE COHORT FOR REVENUE, COST AND CREDIT: only invoiced orders (invoiced-revenue-basis.ts).
  // `loadSalesOrdersByIds` already applies the basis, so its ids ARE the cohort; a dispatch of any
  // other sales order is dropped here, so its cost cannot be set against revenue that was never
  // counted. The refund lines below are restricted to the same orders.
  const orders = await loadSalesOrdersByIds(client, cogsOrderIds)
  const invoicedOrderIds = new Set(orders.map((order) => order.id))
  const cogsRows = allCogsRows.filter((row) => row.movement.shipmentLine?.line?.giftCard !== true
    && (row.movement.referenceType !== 'SalesOrder' || (row.movement.referenceId != null && invoicedOrderIds.has(row.movement.referenceId))))
  const cogsProductIds = new Set(cogsRows.map((row) => marginCogsBucket(row).productId))
  // o3d-kyey: the credit RAISED IN THE WINDOW, which is the period this report already measures —
  // it is anchored to CogsEntry.createdAt and prorates revenue to the quantity dispatched inside the
  // window, so it is a DISPATCH-PERIOD report, not an order cohort. A credit note therefore belongs
  // to the period it was raised in, exactly as the Returns report reads it. A credit raised here
  // against a dispatch from an earlier period consequently reduces this period's revenue, which is
  // the same thing a credit note does to a month's accounts.
  const owedForRefunds = await owedDespatchOrderIdsFrom(client.shoppingSyncLog)
  const marginRefundLines = await client.salesOrderRefundLine.findMany({
    // The shared period clause (`refund-credit-buckets.ts`), so this report and the COGS report cannot
    // drift on which period a credit belongs to. o3d-rv4a r2 is what that drift looks like.
    // The shop's refund date (order-period.ts). Goods only, below: a refund of shipping, duty or a fee is not goods.
    where: { AND: [refundLinesInPeriodWhere({ gte: window.dateFrom, lt: window.dateToExclusive }), { refund: { order: { AND: [INVOICED_ORDER_WHERE, notHistoricalOrderWhere([...owedForRefunds])] } } }] },
    select: {
      refundId: true,
      productId: true,
      lineKind: true,
      salesOrderLineId: true,
      totalBase: true,
      totalForeign: true,
      chargedTaxForeign: true,
      postedTaxRate: true,
      // The sales line the credit reverses. Its product is the bucket the revenue was booked into;
      // for a KIT it differs from the refund line's own product, exactly as in marginCogsBucket.
      salesOrderLine: { select: { productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true } },
      refund: { select: { totalsBasis: true, totalBase: true, totalForeign: true, order: { select: { totalBase: true, taxBase: true, shippingBase: true, fxRateToBase: true, storeCreditForeign: true, storeCreditAssessment: true, lines: { select: { id: true, productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, totalBase: true, taxBase: true } } } } } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as MarginRefundLineRow[]
  assertSourceLimit(marginRefundLines.length, SOURCE_ROW_LIMIT, 'Margin analytics refund source rows')
  // A refund with an amount and no lines is credit of the period too.
  const creditsWithoutLines = await client.salesOrderRefund.findMany({
    where: { AND: [refundDateClause({ gte: window.dateFrom, lt: window.dateToExclusive }), { deletedAt: null, lines: { none: {} }, order: { AND: [INVOICED_ORDER_WHERE, notHistoricalOrderWhere([...owedForRefunds])] } }] },
    select: { id: true, totalsBasis: true, totalBase: true, totalForeign: true, order: { select: { totalBase: true, taxBase: true, shippingBase: true, fxRateToBase: true, storeCreditForeign: true, storeCreditAssessment: true, lines: { select: { id: true, productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, totalBase: true, taxBase: true } } } } },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Array<NonNullable<Parameters<typeof allocateRefundRows>[1]>[number]>
  assertSourceLimit(creditsWithoutLines.length, SOURCE_ROW_LIMIT, 'Margin analytics refund source rows')
  const { byLine: dispatchedQtyByLine } = await loadInWindowDispatchedQtyByLine(client, window, orders, 'Margin analytics')
  type MarginGroup = MarginReportRow & { revenue: Prisma.Decimal; cogs: Prisma.Decimal; credits: CreditBuckets; lineIds: Set<string> }
  const emptyMarginGroup = (productId: string, sku: string, productName: string, categoryName: string | null): MarginGroup => ({
    productId,
    sku,
    productName,
    categoryName,
    lineCount: 0,
    revenueBase: '0',
    revenueBaseBound: 'exact',
    cogsBase: '0',
    grossProfitBase: '0',
    grossProfitBaseBound: 'exact',
    marginPct: '0',
    marginPctBound: 'exact',
    contributionPct: '0',
    contributionPctBound: 'exact',
    refundsNetBasis: '0',
    refundsGrossBasis: '0',
    refundsUnknownBasis: '0',
    revenue: new Prisma.Decimal(0),
    cogs: new Prisma.Decimal(0),
    credits: emptyCredits(),
    lineIds: new Set<string>(),
  })
  const groups = new Map<string, MarginGroup>()
  let dutyAndFees = new Prisma.Decimal(0)
  for (const order of orders) {
    const split = orderSplit(order)
    dutyAndFees = dutyAndFees.add(split.fees)
    for (const [lineIndex, line] of order.lines.entries()) {
      if (!line.productId || !cogsProductIds.has(line.productId) || isGiftCardLine(line)) continue
      const key = line.productId ?? `sku:${line.sku ?? line.description}`
      const current = groups.get(key) ?? emptyMarginGroup(
        line.productId,
        line.sku ?? line.product?.sku ?? 'No SKU',
        line.product?.name ?? line.description,
        line.product?.category?.name ?? null,
      )
      current.lineIds.add(line.id)
      current.lineCount = current.lineIds.size
      const dispatchedQty = dispatchedQtyByLine.get(`${line.id}|${line.productId}`) ?? new Prisma.Decimal(0)
      const lineQty = toDecimal(line.qty)
      // After the order-level discount too.
      const unitRevenue = lineQty.gt(0) ? split.lineGoods[lineIndex]!.div(lineQty) : new Prisma.Decimal(0)
      current.revenue = current.revenue.add(unitRevenue.mul(dispatchedQty))
      groups.set(key, current)
    }
  }
  for (const row of cogsRows) {
    const bucket = marginCogsBucket(row)
    const key = bucket.productId
    const current = groups.get(key) ?? emptyMarginGroup(
      key,
      bucket.product.sku,
      bucket.product.name,
      bucket.product.category?.name ?? null,
    )
    current.cogs = current.cogs.add(toDecimal(row.totalCostBase))
    groups.set(key, current)
  }

  // THE CREDIT THAT COULD NOT REACH A ROW IS STATED, NEVER DROPPED. Two ways it can fail to:
  //   - the refund line names no product at all (a shipping or monetary-only credit line), so there
  //     is no revenue bucket it could belong to;
  //   - it names a product this report has no row for, because that product posted no COGS inside
  //     the window. A row is invented for it NOT: this report's rows are "what was dispatched in
  //     the window", and a bucket with credit and no cost cannot support a margin — publishing one
  //     would be the missing-cost defect wearing a minus sign.
  // Both are published in the totals and both make the report's ratio bounds indeterminate.
  const refundsUnattributed = emptyCredits()
  const refundsOutsideReport = emptyCredits()
  // Each refund is converted as a whole (order-figures.ts), then read line by line.
  const periodCredit = allocateRefundRows(marginRefundLines, creditsWithoutLines)
  for (const { row: refundLine, share } of periodCredit.lines) {
    if (share.part !== 'goods') continue
    const goods = share.amount.add(share.unconverted)
    if (goods.isZero()) continue
    const productId = refundLine.salesOrderLine?.productId ?? refundLine.productId
    const target = productId ? groups.get(productId) : undefined
    const buckets = target ? target.credits : productId ? refundsOutsideReport : refundsUnattributed
    addCredit(buckets, share.unconverted.isZero() ? 'NET' : refundLine.refund.totalsBasis, goods)
  }
  // Money no refund line carries: stated with the credit on no product, and it widens the bound of every row it could belong to.
  const unattributedRest = { net: new Prisma.Decimal(0), unconverted: new Prisma.Decimal(0) }
  const possibleByProduct = new Map<string, { lower: Prisma.Decimal; upper: Prisma.Decimal }>()
  for (const rest of periodCredit.unattributed) {
    addCredit(refundsUnattributed, rest.converted ? 'NET' : rest.totalsBasis, rest.value)
    const key = rest.converted ? 'net' : 'unconverted'
    unattributedRest[key] = unattributedRest[key].add(rest.value)
    for (const productId of unattributedRefundReach(rest.orderLines, (line) => line.productId ?? `sku:${line.sku ?? line.description}`).keys) {
      const interval = possibleByProduct.get(productId) ?? { lower: new Prisma.Decimal(0), upper: new Prisma.Decimal(0) }
      possibleByProduct.set(productId, { lower: interval.lower.add(Prisma.Decimal.min(rest.value, 0)), upper: interval.upper.add(Prisma.Decimal.max(rest.value, 0)) })
    }
  }
  // Line revenue here is `SalesOrderLine.totalBase`, which is ex-VAT, so this report's basis is NET
  // and the NET-basis credit is the comparable one. Every net figure is computed from the UNROUNDED
  // Decimal and rounded once, at the string.
  const MARGIN_FIGURE_BASIS = 'NET' as const
  const netRevenueByKey = new Map<string, Prisma.Decimal>()
  for (const [key, row] of groups) {
    netRevenueByKey.set(key, row.revenue.sub(comparableCredit(row.credits, MARGIN_FIGURE_BASIS)))
  }
  const totalGrossProfit = [...groups.entries()].reduce((sum, [key, row]) => sum.add(netRevenueByKey.get(key)!.sub(row.cogs)), new Prisma.Decimal(0))
  // The report-wide credit: every row's, plus the credit that reached no row at all.
  const reportCredits = emptyCredits()
  for (const row of groups.values()) mergeCredits(reportCredits, row.credits)
  const rowBasisComplete = creditBasisComplete(reportCredits, MARGIN_FIGURE_BASIS)
  const rowUnplacedInterval = unplacedCreditInterval(reportCredits, MARGIN_FIGURE_BASIS)
  mergeCredits(reportCredits, refundsUnattributed)
  mergeCredits(reportCredits, refundsOutsideReport)
  /**
   * OFF-ROW CREDIT BOUNDS THE PERIOD FIGURES WHATEVER BASIS IT IS ON, and this is the one place the
   * basis test is not enough on its own. A NET-basis credit that reached no row is `placeable` by
   * `creditPlacement` — it is the same unit as the figure — so the basis flag stays true while the
   * credit sits unsubtracted. Reading completeness off the basis alone would publish the period
   * revenue as EXACT with a credit note missing from it. Existence is decided by the AMOUNTS here
   * because that is what "reached no row" means — but from the INTERVAL those amounts occupy, never
   * from a sum. A cross-basis sum lets a negative credit on one basis cancel a real one on another;
   * a per-bucket sum lets two opposite credits on the SAME basis cancel, though their ex-VAT values
   * need not. Either restores the exactness claim this whole mechanism exists to withhold. See
   * `offRowCreditSummary`.
   */
  const offRow = offRowCreditSummary(refundsUnattributed, refundsOutsideReport)
  const contributionBound = shareFigureBound({ reportBasisComplete: rowBasisComplete && !offRow.present })
  const rows: MarginReportRow[] = [...groups.entries()]
    .map(([key, row]) => {
      const netRevenue = netRevenueByKey.get(key)!
      const grossProfit = netRevenue.sub(row.cogs)
      const possible = possibleByProduct.get(key)
      const basisComplete = !possible && creditBasisComplete(row.credits, MARGIN_FIGURE_BASIS)
      const ownUnplaced = unplacedCreditInterval(row.credits, MARGIN_FIGURE_BASIS)
      const unplaced = possible ? addUnplacedIntervals(ownUnplaced, possible) : ownUnplaced
      const linearBound = netLinearFigureBoundDecimal({ basisComplete, unplacedCredit: unplaced })
      const marginPctBound = marginFigureBoundDecimal({ netRevenue, cogs: row.cogs, unplacedCredit: unplaced, basisComplete })
      return {
        productId: row.productId,
        sku: row.sku,
        productName: row.productName,
        categoryName: row.categoryName,
        lineCount: row.lineCount,
        revenueBase: boundedMoneyString(netRevenue, baseCurrency, linearBound),
        revenueBaseBound: linearBound,
        cogsBase: moneyString(row.cogs, baseCurrency),
        grossProfitBase: boundedMoneyString(grossProfit, baseCurrency, linearBound),
        grossProfitBaseBound: linearBound,
        marginPct: boundedPctString(grossProfit, netRevenue, marginPctBound),
        marginPctBound,
        contributionPct: pctString(grossProfit, totalGrossProfit),
        contributionPctBound: contributionBound,
        refundsNetBasis: moneyString(row.credits.net, baseCurrency),
        refundsGrossBasis: moneyString(row.credits.gross, baseCurrency),
        refundsUnknownBasis: moneyString(row.credits.unknown, baseCurrency),
      }
    })
    .sort((a, b) => toDecimal(b.grossProfitBase).cmp(a.grossProfitBase) || a.sku.localeCompare(b.sku))
  const paged = paginate(rows, filters, deps?.paginate !== false)
  const totalRevenue = [...netRevenueByKey.values()].reduce((sum, revenue) => sum.add(revenue), new Prisma.Decimal(0))
  const totalCogs = [...groups.values()].reduce((sum, row) => sum.add(row.cogs), new Prisma.Decimal(0))
  // The two intervals ADD, endpoint by endpoint — both are in NET terms, and the credit missing
  // from the totals is the row credit no row could absorb plus the credit that reached no row at
  // all. Both ends survive the addition, so the classifiers print a ceiling only where one holds.
  const totalUnplaced = addUnplacedIntervals(rowUnplacedInterval, offRow.interval)
  const totalBasisComplete = rowBasisComplete && !offRow.present
  const totalLinearBound: DerivedFigureBound = netLinearFigureBoundDecimal({
    basisComplete: totalBasisComplete,
    unplacedCredit: totalUnplaced,
  })
  const totalMarginPctBound = marginFigureBoundDecimal({
    netRevenue: totalRevenue,
    cogs: totalCogs,
    unplacedCredit: totalUnplaced,
    basisComplete: totalBasisComplete,
  })
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      revenueBase: boundedMoneyString(totalRevenue, baseCurrency, totalLinearBound),
      revenueBaseBound: totalLinearBound,
      cogsBase: moneyString(totalCogs, baseCurrency),
      dutyAndFees: moneyString(dutyAndFees, baseCurrency),
      grossProfitBase: boundedMoneyString(totalGrossProfit, baseCurrency, totalLinearBound),
      grossProfitBaseBound: totalLinearBound,
      marginPct: boundedPctString(totalGrossProfit, totalRevenue, totalMarginPctBound),
      marginPctBound: totalMarginPctBound,
      refundsNetBasis: moneyString(reportCredits.net, baseCurrency),
      refundsGrossBasis: moneyString(reportCredits.gross, baseCurrency),
      refundsUnknownBasis: moneyString(reportCredits.unknown, baseCurrency),
      // Credit that reached no row, stated separately from credit that did, and ON ITS BASIS. Both
      // are inside refunds*Basis above; these say how much of it no product row could account for.
      // A single combined figure would be the one thing this report refuses to publish — a number
      // adding NET, GROSS and unproven amounts is in no unit at all, and the operator reading it
      // beside a NET revenue column would take it for one.
      refundsUnattributedNetBasis: moneyString(refundsUnattributed.net, baseCurrency),
      refundsUnattributedGrossBasis: moneyString(refundsUnattributed.gross, baseCurrency),
      refundsUnattributedUnknownBasis: moneyString(refundsUnattributed.unknown, baseCurrency),
      refundsOutsideReportNetBasis: moneyString(refundsOutsideReport.net, baseCurrency),
      refundsOutsideReportGrossBasis: moneyString(refundsOutsideReport.gross, baseCurrency),
      refundsOutsideReportUnknownBasis: moneyString(refundsOutsideReport.unknown, baseCurrency),
    },
    notices: [
      'Gross margin is anchored to CogsEntry.createdAt, matches the inventory COGS report period semantics, and uses source SalesOrderLine revenue without recalculating FIFO.',
      'Margin rows are product-level buckets: COGS is grouped by the sales line product behind the dispatch (the movement product for unlinked rows) and revenue is grouped from sales-order lines for COGS-linked orders. Duplicate SKU lines share the same product bucket; this report is not line-level COGS attribution.',
      'Line revenue is prorated to the quantity each line dispatched within the window (via the shipment-line link on dispatch movements), so a line shipped across periods books only its in-window revenue against in-window COGS.',
    'Kit lines are converted from component dispatch quantities to whole ordered units through the fulfillment-requirement graph, so a kit contributes revenue in the same units its line is priced in.',
      'Revenue is goods excluding VAT, after discounts. Shipping is not in it. Duty and fees charged on these orders are not sales and are shown separately.',
      GIFT_CARD_NOTICE,
      ...unsubtractedRefundNotice('Revenue', boundedMoneyString(totalRevenue, baseCurrency, totalLinearBound), reportCredits),
      ...[unattributedRefundNote(
        unattributedRest.net.isZero() ? null : moneyString(unattributedRest.net, baseCurrency),
        unattributedRest.unconverted.isZero() ? null : moneyString(unattributedRest.unconverted, baseCurrency),
      )].filter((note) => note != null),
      REFUND_BASIS_NOTICE_GROSS_MARGIN,
    ],
  }
}


/**
 * o3d-iigc round 5: state a period's (or a row's) credit ON ITS BASIS, or refuse to state it.
 *
 * A NET amount and a GROSS amount differ by VAT, so adding them yields a number that is on neither
 * basis — the same reason `netOfRefunds` returns null for a mixed set rather than a plausible-looking
 * total. EXACTLY-ZERO buckets are skipped: zero is identical on both bases, so it carries no basis
 * information and must not turn an otherwise unanimous set into a mixed one. The test is `isZero()`
 * rather than a tolerance, for the reason refundSetBasis gives — dust is still value.
 */
function statedRefundValue(
  net: Prisma.Decimal,
  gross: Prisma.Decimal,
  unknown: Prisma.Decimal,
): { value: Prisma.Decimal | null; basis: 'NONE' | 'NET' | 'GROSS' | 'UNKNOWN' | 'MIXED' } {
  const present: Array<['NET' | 'GROSS' | 'UNKNOWN', Prisma.Decimal]> = []
  if (!net.isZero()) present.push(['NET', net])
  if (!gross.isZero()) present.push(['GROSS', gross])
  if (!unknown.isZero()) present.push(['UNKNOWN', unknown])
  if (present.length === 0) return { value: new Prisma.Decimal(0), basis: 'NONE' }
  if (present.length > 1) return { value: null, basis: 'MIXED' }
  const [basis, value] = present[0]!
  // A single UNPROVEN bucket is a stated AMOUNT on an unstated basis. The amount is real — that much
  // credit exists — so it is published, with `basis: 'UNKNOWN'` saying what is not known about it.
  return { value, basis }
}

type BasisSums = { net: Prisma.Decimal; gross: Prisma.Decimal; unknown: Prisma.Decimal }

function emptyBasisSums(): BasisSums {
  return { net: new Prisma.Decimal(0), gross: new Prisma.Decimal(0), unknown: new Prisma.Decimal(0) }
}

function addToBasis(sums: BasisSums, totalsBasis: string | null | undefined, amount: DecimalInput): void {
  const basis = refundTotalsBasis(totalsBasis ?? null)
  const key = basis === 'NET' ? 'net' : basis === 'GROSS' ? 'gross' : 'unknown'
  sums[key] = sums[key].add(toDecimal(amount))
}

/** What a refund line gives back that is not goods: shipping, or a duty or fee line. */
type GiftCardJudgedRefundLine = Pick<RefundLineRow, 'salesOrderLineId' | 'productId' | 'salesOrderLine'> & { refund: { order?: { lines?: Parameters<typeof giftCardRefundFacts>[0] } | null } }

function isGoodsRefundLine(line: GiftCardJudgedRefundLine & Pick<RefundLineRow, 'totalBase' | 'lineKind'>): boolean {
  const feeLineIds = new Set(line.salesOrderLineId && line.salesOrderLine && isFeeLine(line.salesOrderLine) ? [line.salesOrderLineId] : [])
  return !isGiftCardSalesRefundLine(line) && refundLinePart(line, feeLineIds) === 'goods'
}

/** A refund line of a gift card: neither goods nor shipping, duty or a fee. */
function isGiftCardSalesRefundLine(line: GiftCardJudgedRefundLine): boolean {
  if (line.salesOrderLine) return line.salesOrderLine.giftCard === true
  // A line with no link to a sales line: a product the order sold only as a gift card.
  return isGiftCardRefundLine(line, giftCardRefundFacts(line.refund.order?.lines ?? []))
}

type ShippedUnits = { orderId: string | null; line: NonNullable<NonNullable<DispatchMovementRow['shipmentLine']>['line']> | null; productId: string; qty: Prisma.Decimal }

type ReturnedUnits = { productId: string; orderId: string; customerName: string | null; qty: Prisma.Decimal }

/**
 * The units of the given shipped orders that PHYSICALLY CAME BACK, in the units the sales line is priced in and never more than was shipped:
 * return-case receipts not taken back, and returned stock booked against a refund or a returns-inbox parcel of those orders. A refund on its own is
 * not a return.
 */
async function loadReturnedUnits(
  client: SalesFulfillmentAnalyticsClient,
  shipped: ShippedUnits[],
  requirementsByLine: Map<string, DecimalFulfillmentRequirement[]>,
): Promise<ReturnedUnits[]> {
  const orderIds = [...new Set(shipped.flatMap((units) => (units.orderId ? [units.orderId] : [])))]
  if (orderIds.length === 0) return []
  const [receipts, refunds, parcels] = await Promise.all([
    (client.returnCaseReceipt?.findMany({
      where: { reversedAt: null, caseLine: { returnCase: { orderId: { in: orderIds } } } },
      select: { productId: true, qty: true, caseLine: { select: { returnCase: { select: { orderId: true } } } } },
      take: SOURCE_ROW_LIMIT + 1,
    }) ?? Promise.resolve([])) as Promise<Array<{ productId: string; qty: DecimalInput; caseLine: { returnCase: { orderId: string } } }>>,
    client.salesOrderRefund.findMany({
      where: { orderId: { in: orderIds }, deletedAt: null },
      select: { id: true, orderId: true, order: { select: { customerName: true } } },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<Array<{ id: string; orderId: string }>>,
    (client.wmsReturnsInbox?.findMany({
      where: { orderId: { in: orderIds } },
      select: { id: true, orderId: true },
      take: SOURCE_ROW_LIMIT + 1,
    }) ?? Promise.resolve([])) as Promise<Array<{ id: string; orderId: string }>>,
  ])
  const orderByReference = new Map<string, string>([
    ...refunds.map((refund) => [`SalesOrderRefund:${refund.id}`, refund.orderId] as const),
    ...parcels.map((parcel) => [`WmsReturnsInbox:${parcel.id}`, parcel.orderId] as const),
  ])
  const movements = orderByReference.size === 0 ? [] : await (client.stockMovement.findMany({
    where: {
      type: StockMovementType.RETURN_INBOUND,
      OR: [
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
        { referenceType: 'WmsReturnsInbox', referenceId: { in: parcels.map((parcel) => parcel.id) } },
      ],
    },
    select: { productId: true, qty: true, referenceType: true, referenceId: true },
    take: SOURCE_ROW_LIMIT + 1,
  }) as Promise<Array<{ productId: string; qty: DecimalInput; referenceType?: string | null; referenceId?: string | null }>>)
  assertSourceLimit(Math.max(receipts.length, refunds.length, parcels.length, movements.length), SOURCE_ROW_LIMIT, 'Returned goods source rows')

  const pools = new Map<string, Map<string, Prisma.Decimal>>()
  const add = (orderId: string, productId: string, qty: DecimalInput) => {
    const pool = pools.get(orderId) ?? new Map<string, Prisma.Decimal>()
    pool.set(productId, (pool.get(productId) ?? new Prisma.Decimal(0)).add(toDecimal(qty)))
    pools.set(orderId, pool)
  }
  for (const receipt of receipts) add(receipt.caseLine.returnCase.orderId, receipt.productId, receipt.qty)
  for (const movement of movements) {
    const orderId = orderByReference.get(`${movement.referenceType}:${movement.referenceId}`)
    if (orderId) add(orderId, movement.productId, movement.qty)
  }

  const customers = new Map((refunds as Array<{ orderId: string; order?: { customerName: string | null } }>).map((refund) => [refund.orderId, refund.order?.customerName ?? null]))
  const unnamed = [...pools.keys()].filter((orderId) => !customers.has(orderId))
  if (unnamed.length > 0) {
    const orders = await (client.salesOrder.findMany({ where: { id: { in: unnamed } }, select: { id: true, customerName: true } }) as Promise<Array<{ id: string; customerName: string | null }>>)
    for (const order of orders) customers.set(order.id, order.customerName)
  }

  const returned: ReturnedUnits[] = []
  for (const units of shipped) {
    const pool = units.orderId ? pools.get(units.orderId) : undefined
    if (!pool || !units.orderId) continue
    // The line's recipe turns returned parts of a kit back into whole units; anything else is one for one.
    const requirements = (units.line && requirementsByLine.get(units.line.id)) ?? [{ productId: units.productId, factor: new Prisma.Decimal(1) }]
    const key = units.line?.id ?? units.productId
    const covered = calculateDecimalCoverageByLine(
      new Map([[key, requirements]]),
      [...pool].map(([productId, qty]) => ({ lineId: key, productId, qty })),
    ).get(key) ?? new Prisma.Decimal(0)
    const qty = Prisma.Decimal.min(covered, units.qty)
    if (qty.lte(0)) continue
    for (const requirement of requirements) {
      pool.set(requirement.productId, Prisma.Decimal.max((pool.get(requirement.productId) ?? new Prisma.Decimal(0)).sub(qty.mul(requirement.factor)), 0))
    }
    returned.push({ productId: units.productId, orderId: units.orderId, customerName: customers.get(units.orderId) ?? null, qty })
  }
  return returned
}

const RETURN_RATE_SENTENCE = 'Return rate: of the units shipped in the period, the share that has physically come back since (booked into a warehouse or received on a return case); a refund on its own does not count.'

export async function getReturnsAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<ReturnsReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const baseCurrency = await baseCurrencyFromDeps(deps)
  const window = period(filters, generatedAt)
  const dateRange = { gte: window.dateFrom, lt: window.dateToExclusive }
  const [refundLines, allShippedMovements, refundHeaders] = await Promise.all([
    client.salesOrderRefundLine.findMany({
      where: refundLinesInPeriodWhere(dateRange),
      select: {
        id: true,
        refundId: true,
        productId: true,
        description: true,
        qty: true,
        totalBase: true,
        lineKind: true,
        salesOrderLineId: true,
        salesOrderLine: { select: { productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true } },
        product: { select: { id: true, sku: true, name: true } },
        refund: {
          select: {
            id: true,
            reason: true,
            totalBase: true,
            // o3d-iigc round 5: the basis was not fetched, so the report could not have respected it.
            totalsBasis: true,
            refundedAt: true,
            // An exchange recorded with the return adds replacement lines linked to this refund.
            exchangeLines: { select: { qty: true } },
            order: { select: { customerName: true, lines: { select: { id: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, qty: true } } } },
          },
        },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<RefundLineRow[]>,
    client.stockMovement.findMany({
      where: {
        type: StockMovementType.SALE_DISPATCH,
        createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
      },
      // o3d-7r6x: productId is the DISPATCHED (leaf component) product; the sales line behind the
      // shipment line carries the PARENT product the refund line is denominated in. Both are needed
      // to state the denominator in the numerator's units.
      select: {
        productId: true,
        qty: true,
        referenceType: true,
        referenceId: true,
        shipmentLine: {
          select: {
            lineId: true,
            // o3d-4gh9: `fulfillmentRequirements` — a shipped line is converted through the recipe
            // it actually shipped under.
            line: { select: { id: true, orderId: true, productId: true, giftCard: true, fulfillmentRequirements: true, description: true, product: { select: { sku: true, name: true } } } },
          },
        },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<DispatchMovementRow[]>,
    // The refund totals themselves, so that money on no line is not lost from the reconciliation.
    client.salesOrderRefund.findMany({
      where: { AND: [refundDateClause(dateRange)], deletedAt: null },
      select: { id: true, totalBase: true, totalsBasis: true, lines: { select: { totalBase: true } } },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<Array<{ id: string; totalBase: DecimalInput; totalsBasis?: string | null; lines?: Array<{ totalBase: DecimalInput }> }>>,
  ])
  assertSourceLimit(Math.max(refundLines.length, allShippedMovements.length, refundHeaders.length), SOURCE_ROW_LIMIT, 'Returns analytics source rows')
  // A gift card is not goods shipped, so it is in no return rate.
  const shippedMovements = allShippedMovements.filter((movement) => movement.shipmentLine?.line?.giftCard !== true)

  // o3d-7r6x: RETURN RATE DIVIDED PARENT UNITS BY COMPONENT UNITS.
  //
  // `SalesOrderRefundLine.qty` is in the sales line's PARENT product units, while a SALE_DISPATCH
  // movement for a kit is in LEAF COMPONENT units keyed on the component's productId. Summing the
  // movements by movement.productId therefore produced a denominator that a kit refund line could
  // never match: `shippedByProduct.get(kitProductId)` was 0, so every kit's return rate read 0%
  // (and its "Shipped qty" column read 0) no matter how much had shipped or come back.
  //
  // Linked movements are converted to WHOLE ORDERED units through the same fulfillment-requirement
  // graph as the fill-rate reader — coverage is min over components of qty/factor — and then
  // attributed to the parent product of the sales line they shipped against. A non-kit line is one
  // self-requirement of factor 1, so non-kit arithmetic is unchanged.
  //
  // o3d-4gh9: THE SALES LINE IS CARRIED, NOT JUST ITS PRODUCT, so this expansion can read the same
  // pin the fill-rate reader below already reads. Keyed by parentProductId it could not: a pin lives
  // on a LINE, and two lines of the same product can legitimately hold snapshots taken at different
  // graph versions. Everything downstream still needs the parent product, so it is taken off the
  // line rather than tracked in a second map that could disagree with it.
  const parentLineByShipmentLine = new Map<string, NonNullable<NonNullable<DispatchMovementRow['shipmentLine']>['line']> & { productId: string }>()
  for (const movement of shippedMovements) {
    const lineId = movement.shipmentLine?.lineId
    const line = movement.shipmentLine?.line
    if (lineId && line?.productId) parentLineByShipmentLine.set(lineId, { ...line, productId: line.productId })
  }
  const returnsGraph = await loadFulfillmentProductGraph(
    client as unknown as Parameters<typeof loadFulfillmentProductGraph>[0],
    [...new Set([...parentLineByShipmentLine.values()].map((line) => line.productId))],
  )
  const returnsRequirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
  for (const [lineId, line] of parentLineByShipmentLine) {
    returnsRequirementsByLine.set(lineId, lineFulfillmentRequirements(line, returnsGraph))
  }
  const dispatchedCoverageByLine = calculateDecimalCoverageByLine(
    returnsRequirementsByLine,
    shippedMovements.flatMap((movement) => movement.shipmentLine
      ? [{ lineId: movement.shipmentLine.lineId, productId: movement.productId, qty: movement.qty }]
      : []),
  )
  const shippedByProduct = new Map<string, Prisma.Decimal>()
  for (const [lineId, coverage] of dispatchedCoverageByLine) {
    const parentProductId = parentLineByShipmentLine.get(lineId)?.productId
    if (!parentProductId) continue
    shippedByProduct.set(parentProductId, (shippedByProduct.get(parentProductId) ?? new Prisma.Decimal(0)).add(coverage))
  }
  // Legacy/unlinked dispatch rows (no shipment-line link, so nothing to convert through) keep the
  // historical raw attribution on the movement's own product. Correct for the simple products these
  // rows are in practice; a kit's unlinked rows still cannot reach their parent line.
  for (const movement of shippedMovements) {
    if (movement.shipmentLine) continue
    shippedByProduct.set(movement.productId, (shippedByProduct.get(movement.productId) ?? new Prisma.Decimal(0)).add(toDecimal(movement.qty)))
  }
  const shippedUnits: ShippedUnits[] = [...dispatchedCoverageByLine].flatMap(([lineId, coverage]) => {
    const line = parentLineByShipmentLine.get(lineId)
    return line ? [{ orderId: line.orderId ?? null, line, productId: line.productId, qty: coverage }] : []
  })
  for (const movement of shippedMovements) {
    if (movement.shipmentLine) continue
    shippedUnits.push({ orderId: movement.referenceType === 'SalesOrder' ? movement.referenceId ?? null : null, line: null, productId: movement.productId, qty: toDecimal(movement.qty) })
  }
  const returnedUnits = await loadReturnedUnits(client, shippedUnits, returnsRequirementsByLine)
  type ReturnsGroup = ReturnsReportRow & {
    refundIds: Set<string>
    refunded: Prisma.Decimal
    returned: Prisma.Decimal
    net: Prisma.Decimal
    gross: Prisma.Decimal
    unknown: Prisma.Decimal
    /** The same figures for the part of the returns that came with an exchange. */
    exchanged: Prisma.Decimal
    exchangedNet: Prisma.Decimal
    exchangedGross: Prisma.Decimal
    exchangedUnknown: Prisma.Decimal
  }
  // Replacement units per refund that carries an exchange, counted once however many return lines the refund has.
  const replacementQtyByRefund = new Map<string, Prisma.Decimal>()
  const groups = new Map<string, ReturnsGroup>()
  const newGroup = (identity: Pick<ReturnsReportRow, 'productId' | 'sku' | 'productName' | 'customerName' | 'reason'>): ReturnsGroup => ({
    ...identity,
    refundCount: 0,
    refundedQty: '0',
    returnedQty: '0',
    refundValueBase: '0',
    refundValueBasis: 'NONE',
    refundValueNetBasis: '0',
    refundValueGrossBasis: '0',
    refundValueUnknownBasis: '0',
    shippedQty: '0',
    returnRatePct: null,
    exchangedQty: '0',
    exchangedRefundValueBase: '0',
    lostRefundValueBase: '0',
    returnRateExcludingExchangesPct: null,
    refundIds: new Set<string>(),
    refunded: new Prisma.Decimal(0),
    returned: new Prisma.Decimal(0),
    net: new Prisma.Decimal(0),
    gross: new Prisma.Decimal(0),
    unknown: new Prisma.Decimal(0),
    exchanged: new Prisma.Decimal(0),
    exchangedNet: new Prisma.Decimal(0),
    exchangedGross: new Prisma.Decimal(0),
    exchangedUnknown: new Prisma.Decimal(0),
  })
  const shippingAndFeesRefunded = emptyBasisSums()
  let giftCardsRefunded = new Prisma.Decimal(0)
  for (const line of refundLines) {
    if (isGiftCardSalesRefundLine(line)) {
      giftCardsRefunded = giftCardsRefunded.add(toDecimal(line.totalBase))
      continue
    }
    if (!isGoodsRefundLine(line)) {
      addToBasis(shippingAndFeesRefunded, line.refund.totalsBasis, line.totalBase)
      continue
    }
    const deleted = line.salesOrderLine ? isDeletedProductLine(line.salesOrderLine) : false
    const productKey = line.productId ?? `desc:${line.description}`
    const reason = line.refund.reason ?? 'Unspecified'
    const customer = line.refund.order.customerName ?? 'Unknown customer'
    const key = `${productKey}:${customer}:${reason}`
    const current: ReturnsGroup = groups.get(key) ?? newGroup({
      productId: line.productId,
      sku: line.product?.sku ?? (deleted ? '' : 'No SKU'),
      productName: line.product?.name ?? (deleted ? `${DELETED_PRODUCT_PREFIX}${line.description}` : line.description),
      customerName: customer,
      reason,
    })
    current.refundIds.add(line.refundId)
    current.refundCount = current.refundIds.size
    // Quantity is basis-independent, so it keeps taking EVERY line whatever the basis.
    current.refunded = current.refunded.add(toDecimal(line.qty))
    const amount = toDecimal(line.totalBase)
    const bucket = refundTotalsBasis(line.refund.totalsBasis)
    if (bucket === 'NET') current.net = current.net.add(amount)
    else if (bucket === 'GROSS') current.gross = current.gross.add(amount)
    else current.unknown = current.unknown.add(amount)
    // A return that came with an exchange is returned AND replaced: its units and its credit are also counted on the exchanged side, so the report can show what was not a lost sale.
    const replacements = line.refund.exchangeLines ?? []
    if (replacements.length > 0) {
      current.exchanged = current.exchanged.add(toDecimal(line.qty))
      if (bucket === 'NET') current.exchangedNet = current.exchangedNet.add(amount)
      else if (bucket === 'GROSS') current.exchangedGross = current.exchangedGross.add(amount)
      else current.exchangedUnknown = current.exchangedUnknown.add(amount)
      if (!replacementQtyByRefund.has(line.refundId)) {
        replacementQtyByRefund.set(line.refundId, replacements.reduce((sum, replacement) => sum.add(toDecimal(replacement.qty)), new Prisma.Decimal(0)))
      }
    }
    groups.set(key, current)
  }
  // Returned units join the row of this product and customer (its refund of the period), else a row of their own.
  const productLabels = new Map(shippedUnits.flatMap((units) => (units.line ? [[units.productId, units.line.product ?? { sku: 'No SKU', name: units.line.description ?? units.productId }] as const] : [])))
  for (const units of returnedUnits) {
    const customer = units.customerName ?? 'Unknown customer'
    let target = [...groups.values()].find((row) => row.productId === units.productId && row.customerName === customer)
    if (!target) {
      const label = productLabels.get(units.productId)
      target = newGroup({ productId: units.productId, sku: label?.sku ?? 'No SKU', productName: label?.name ?? units.productId, customerName: customer, reason: 'No refund in this period' })
      groups.set(`${units.productId}:${customer}:returned`, target)
    }
    target.returned = target.returned.add(units.qty)
  }
  const rate = (returned: Prisma.Decimal, shippedQty: Prisma.Decimal) => (shippedQty.gt(0) ? pctString(returned, shippedQty) : null)
  const rows = [...groups.values()]
    .map((row) => {
      const shippedQty = row.productId ? shippedByProduct.get(row.productId) ?? new Prisma.Decimal(0) : new Prisma.Decimal(0)
      const stated = statedRefundValue(row.net, row.gross, row.unknown)
      const exchangedStated = statedRefundValue(row.exchangedNet, row.exchangedGross, row.exchangedUnknown)
      const lostStated = statedRefundValue(row.net.sub(row.exchangedNet), row.gross.sub(row.exchangedGross), row.unknown.sub(row.exchangedUnknown))
      return {
        productId: row.productId,
        sku: row.sku,
        productName: row.productName,
        customerName: row.customerName,
        reason: row.reason,
        refundCount: row.refundCount,
        refundedQty: qtyString(row.refunded),
        returnedQty: qtyString(row.returned),
        refundValueBase: stated.value == null ? null : moneyString(stated.value, baseCurrency),
        refundValueBasis: stated.basis,
        refundValueNetBasis: moneyString(row.net, baseCurrency),
        refundValueGrossBasis: moneyString(row.gross, baseCurrency),
        refundValueUnknownBasis: moneyString(row.unknown, baseCurrency),
        shippedQty: qtyString(shippedQty),
        returnRatePct: rate(row.returned, shippedQty),
        exchangedQty: qtyString(row.exchanged),
        exchangedRefundValueBase: exchangedStated.value == null ? null : moneyString(exchangedStated.value, baseCurrency),
        lostRefundValueBase: lostStated.value == null ? null : moneyString(lostStated.value, baseCurrency),
        returnRateExcludingExchangesPct: rate(row.returned.sub(Prisma.Decimal.min(row.exchanged, row.returned)), shippedQty),
      }
    })
    // o3d-iigc round 3's rule, applied to the report that was RANKED by the mixed figure: a row
    // whose value could not be stated has no position in the ordering, so it goes LAST rather than
    // being coerced to zero and sorted in among the rows that genuinely returned nothing.
    .sort((a, b) => {
      if (a.refundValueBase == null || b.refundValueBase == null) {
        if (a.refundValueBase == null && b.refundValueBase == null) return a.sku.localeCompare(b.sku)
        return a.refundValueBase == null ? 1 : -1
      }
      return toDecimal(b.refundValueBase).cmp(a.refundValueBase) || a.sku.localeCompare(b.sku)
    })
  const paged = paginate(rows, filters, deps?.paginate !== false)
  const totalRefunded = [...groups.values()].reduce((sum, row) => sum.add(row.refunded), new Prisma.Decimal(0))
  const totalReturned = [...groups.values()].reduce((sum, row) => sum.add(row.returned), new Prisma.Decimal(0))
  const totalShipped = [...shippedByProduct.values()].reduce((sum, qty) => sum.add(qty), new Prisma.Decimal(0))
  const totalExchangedReturned = [...groups.values()].reduce((sum, row) => sum.add(Prisma.Decimal.min(row.exchanged, row.returned)), new Prisma.Decimal(0))
  // Net and VAT-inclusive amounts are never added: each total is kept per recorded basis and stated only where one basis holds it all.
  const unlined = emptyBasisSums()
  const refunded = emptyBasisSums()
  for (const refund of refundHeaders) {
    addToBasis(unlined, refund.totalsBasis, (refund.lines ?? []).reduce((left, line) => left.sub(toDecimal(line.totalBase)), toDecimal(refund.totalBase)))
    addToBasis(refunded, refund.totalsBasis, refund.totalBase)
  }
  const statedSums = (sums: BasisSums) => {
    const stated = statedRefundValue(sums.net, sums.gross, sums.unknown)
    return stated.value == null ? RETURNS_MIXED_BASIS_MARKER : moneyString(stated.value, baseCurrency)
  }
  const totalNet = [...groups.values()].reduce((sum, row) => sum.add(row.net), new Prisma.Decimal(0))
  const totalGross = [...groups.values()].reduce((sum, row) => sum.add(row.gross), new Prisma.Decimal(0))
  const totalUnknown = [...groups.values()].reduce((sum, row) => sum.add(row.unknown), new Prisma.Decimal(0))
  const statedTotal = statedRefundValue(totalNet, totalGross, totalUnknown)
  const totalExchanged = [...groups.values()].reduce((sum, row) => sum.add(row.exchanged), new Prisma.Decimal(0))
  const totalExchangedNet = [...groups.values()].reduce((sum, row) => sum.add(row.exchangedNet), new Prisma.Decimal(0))
  const totalExchangedGross = [...groups.values()].reduce((sum, row) => sum.add(row.exchangedGross), new Prisma.Decimal(0))
  const totalExchangedUnknown = [...groups.values()].reduce((sum, row) => sum.add(row.exchangedUnknown), new Prisma.Decimal(0))
  const exchangedTotalStated = statedRefundValue(totalExchangedNet, totalExchangedGross, totalExchangedUnknown)
  const lostTotalStated = statedRefundValue(totalNet.sub(totalExchangedNet), totalGross.sub(totalExchangedGross), totalUnknown.sub(totalExchangedUnknown))
  const totalReplacementQty = [...replacementQtyByRefund.values()].reduce((sum, qty) => sum.add(qty), new Prisma.Decimal(0))
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      refundedQty: qtyString(totalRefunded),
      returnedQty: qtyString(totalReturned),
      shippedQty: qtyString(totalShipped),
      returnRatePct: rate(totalReturned, totalShipped) ?? '—',
      returnRateExcludingExchangesPct: rate(totalReturned.sub(totalExchangedReturned), totalShipped) ?? '—',
      // Refunded shipping, duty and fees, and gift cards given back: in no product row. Goods rows + these + amounts on no line = the refunds of the period.
      giftCardsRefunded: moneyString(giftCardsRefunded, baseCurrency),
      shippingAndFeesRefunded: statedSums(shippingAndFeesRefunded),
      unlinedRefunded: statedSums(unlined),
      refundedTotal: statedSums(refunded),
      refundedTotalNetBasis: moneyString(refunded.net, baseCurrency),
      refundedTotalGrossBasis: moneyString(refunded.gross, baseCurrency),
      refundedTotalUnknownBasis: moneyString(refunded.unknown, baseCurrency),
      exchangedQty: qtyString(totalExchanged),
      replacementQty: qtyString(totalReplacementQty),
      exchangedRefundValueBase: exchangedTotalStated.value == null ? RETURNS_MIXED_BASIS_MARKER : moneyString(exchangedTotalStated.value, baseCurrency),
      lostRefundValueBase: lostTotalStated.value == null ? RETURNS_MIXED_BASIS_MARKER : moneyString(lostTotalStated.value, baseCurrency),
      // `refundValueBase` is the whole period on ONE basis, or the MIXED marker. The three buckets
      // are always present, so a reader always sees how much credit exists.
      refundValueBase: statedTotal.value == null ? RETURNS_MIXED_BASIS_MARKER : moneyString(statedTotal.value, baseCurrency),
      refundValueBasis: statedTotal.basis,
      refundValueNetBasis: moneyString(totalNet, baseCurrency),
      refundValueGrossBasis: moneyString(totalGross, baseCurrency),
      refundValueUnknownBasis: moneyString(totalUnknown, baseCurrency),
    },
    notices: [
      RETURN_RATE_SENTENCE,
      'Refunded quantity and value are of the refunds made in the period, on the shop\'s date. Refunds of shipping, duty and fees are not in the product rows; they are one separate total.',
      'Dispatched quantity for kit products is converted from component movements to whole ordered units via the fulfillment-requirement graph, so the return rate divides like units by like units.',
      RETURNS_EXCHANGE_NOTICE,
      `${GIFT_CARD_NOTICE} Refunds of gift cards are one separate total.`,
      RETURNS_MIXED_BASIS_NOTICE,
    ],
  }
}

/** One row of the returns-by-reason summary: the structured ReturnReason (or "Unspecified" for refunds with none), how many refunds, and what they credited. */
export type ReturnsByReasonRow = {
  reasonId: string | null
  reason: string
  refundCount: number
  refundedQty: string
  /** The credit on its own basis, or null when the group's credits are not all on one basis (the same admission as ReturnsReportRow.refundValueBase). */
  refundValueBase: string | null
  refundValueBasis: string
  refundValueNetBasis: string
  refundValueGrossBasis: string
  refundValueUnknownBasis: string
}

export const RETURN_REASON_UNSPECIFIED = 'Unspecified'

/**
 * Returns by configured return reason: refund counts, returned quantity and credit value per ReturnReason, over the same refund lines and period as the
 * Returns report. A refund counts once however many lines it has. Refunds with no reason (everything before reasons existed, manual refunds where none was
 * picked, WooCommerce text that matched no reason) are grouped as "Unspecified". The free-text refund reason is not consulted.
 */
export async function getReturnsByReasonReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<{ rows: ReturnsByReasonRow[] }> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const baseCurrency = await baseCurrencyFromDeps(deps)
  const window = period(filters, generatedAt)
  const lines = await client.salesOrderRefundLine.findMany({
    where: refundLinesInPeriodWhere({ gte: window.dateFrom, lt: window.dateToExclusive }),
    select: {
      refundId: true,
      qty: true,
      totalBase: true,
      productId: true,
      lineKind: true,
      salesOrderLineId: true,
      salesOrderLine: { select: { productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true } },
      refund: { select: { totalsBasis: true, returnReasonId: true, returnReason: { select: { name: true } }, order: { select: { lines: { select: { id: true, productId: true, sku: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true } } } } } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as unknown as Array<Pick<RefundLineRow, 'productId' | 'lineKind' | 'salesOrderLineId' | 'salesOrderLine'> & { refundId: string; qty: DecimalInput; totalBase: DecimalInput; refund: { totalsBasis: string | null; returnReasonId: string | null; returnReason: { name: string } | null; order?: { lines?: Parameters<typeof giftCardRefundFacts>[0] } } }>
  assertSourceLimit(lines.length, SOURCE_ROW_LIMIT, 'Returns-by-reason source rows')
  type Group = { reasonId: string | null; reason: string; refundIds: Set<string>; returned: Prisma.Decimal; net: Prisma.Decimal; gross: Prisma.Decimal; unknown: Prisma.Decimal }
  const groups = new Map<string, Group>()
  for (const line of lines) {
    if (!isGoodsRefundLine(line)) continue
    const reasonId = line.refund.returnReasonId
    const key = reasonId ?? ''
    const group: Group = groups.get(key) ?? {
      reasonId,
      reason: line.refund.returnReason?.name ?? RETURN_REASON_UNSPECIFIED,
      refundIds: new Set<string>(),
      returned: new Prisma.Decimal(0),
      net: new Prisma.Decimal(0),
      gross: new Prisma.Decimal(0),
      unknown: new Prisma.Decimal(0),
    }
    group.refundIds.add(line.refundId)
    group.returned = group.returned.add(toDecimal(line.qty))
    const amount = toDecimal(line.totalBase)
    const bucket = refundTotalsBasis(line.refund.totalsBasis)
    if (bucket === 'NET') group.net = group.net.add(amount)
    else if (bucket === 'GROSS') group.gross = group.gross.add(amount)
    else group.unknown = group.unknown.add(amount)
    groups.set(key, group)
  }
  const rows = [...groups.values()].map((group): ReturnsByReasonRow => {
    const stated = statedRefundValue(group.net, group.gross, group.unknown)
    return {
      reasonId: group.reasonId,
      reason: group.reason,
      refundCount: group.refundIds.size,
      refundedQty: qtyString(group.returned),
      refundValueBase: stated.value == null ? null : moneyString(stated.value, baseCurrency),
      refundValueBasis: stated.basis,
      refundValueNetBasis: moneyString(group.net, baseCurrency),
      refundValueGrossBasis: moneyString(group.gross, baseCurrency),
      refundValueUnknownBasis: moneyString(group.unknown, baseCurrency),
    }
  }).sort((a, b) => b.refundCount - a.refundCount || a.reason.localeCompare(b.reason))
  return { rows }
}

export async function getFulfillmentAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<FulfillmentReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const window = period(filters, generatedAt)
  const shipments = await client.shipment.findMany({
    where: {
      status: ShipmentStatus.SHIPPED,
      shippedAt: { gte: window.dateFrom, lt: window.dateToExclusive },
      releaseOnly: false,
    },
    select: {
      id: true,
      orderId: true,
      status: true,
      shippedAt: true,
      createdAt: true,
      updatedAt: true,
      // o3d-4kfh r3: productId on BOTH sides. Without it there is no way to tell that a shipment
      // line's quantity is in a different unit from the order line's.
      lines: { select: { lineId: true, productId: true, qty: true } },
      // o3d-kouj: `fulfillmentRequirements` — a shipped order is reported against the recipe it
      // SHIPPED under, not against whatever the kit contains at report time. This was the residual
      // o3d-4kfh r5 left open when it stopped freezing the catalogue: completed history was still
      // read from the current graph, so editing a KIT rewrote what past orders appeared to require
      // and moved their shipped-coverage figures with it.
      order: { select: { id: true, createdAt: true, externalCreatedAt: true, expectedDelivery: true, lines: { select: { id: true, productId: true, qty: true, fulfillmentRequirements: true } } } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as ShipmentRow[]
  assertSourceLimit(shipments.length, SOURCE_ROW_LIMIT, 'Fulfillment analytics source rows')

  // o3d-4kfh r3: FILL RATE WAS COMPONENT UNITS OVER PARENT UNITS.
  //
  // `ShipmentLine.qty` is a LEAF-COMPONENT quantity; `SalesOrderLine.qty` is in parent product
  // units. Summing both by order and dividing gave 300% fill rate for a one-kit order whose kit
  // expands to three components — and, because `shipmentQty.lt(orderQty)` was then false, that
  // order was never counted as partial no matter how short it actually shipped. With fractional
  // component factors the error runs the other way and a fully shipped kit order reads as partial.
  // Both the KPI and the "Shipped qty" total (and the CSV export that carries them) were wrong for
  // any order containing a kit.
  //
  // Converted through the same fulfillment-requirement graph as the backorder reports: coverage is
  // min over components of qty/factor, i.e. how many WHOLE ordered units the shipment lines add up
  // to. A non-kit line is a single self-requirement of factor 1, so its arithmetic is unchanged.
  const orderLineProductIds = [...new Set(
    shipments.flatMap((shipment) => shipment.order.lines.map((line) => line.productId))
      .filter((productId): productId is string => Boolean(productId)),
  )]
  const graph = await loadFulfillmentProductGraph(
    client as unknown as Parameters<typeof loadFulfillmentProductGraph>[0],
    orderLineProductIds,
  )
  const requirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
  for (const shipment of shipments) {
    for (const line of shipment.order.lines) {
      if (!line.productId || requirementsByLine.has(line.id)) continue
      requirementsByLine.set(line.id, lineFulfillmentRequirements(line, graph))
    }
  }
  // Line ids are unique across orders, so one pass covers every shipment of every order.
  const shippedCoverageByLine = calculateDecimalCoverageByLine(
    requirementsByLine,
    shipments.flatMap((shipment) => shipment.lines.map((line) => ({
      lineId: line.lineId,
      productId: line.productId,
      qty: line.qty,
    }))),
  )
  const orders = new Map<string, { order: ShipmentRow['order']; shipments: ShipmentRow[] }>()
  for (const shipment of shipments) {
    const current = orders.get(shipment.orderId) ?? { order: shipment.order, shipments: [] }
    current.shipments.push(shipment)
    orders.set(shipment.orderId, current)
  }
  let onTime = 0
  let shippedOrders = 0
  let partialOrders = 0
  let orderedQty = new Prisma.Decimal(0)
  let shippedQty = new Prisma.Decimal(0)
  let totalDays = new Prisma.Decimal(0)
  const lateOutliers: Array<{ orderId: string; lateDays: Prisma.Decimal }> = []
  for (const group of orders.values()) {
    const firstShipped = group.shipments.map((shipment) => shipment.shippedAt).filter((date): date is Date => Boolean(date)).sort((a, b) => a.getTime() - b.getTime())[0]
    if (!firstShipped) continue
    shippedOrders += 1
    if (group.order.expectedDelivery && firstShipped.getTime() <= group.order.expectedDelivery.getTime()) onTime += 1
    if (group.order.expectedDelivery && firstShipped.getTime() > group.order.expectedDelivery.getTime()) {
      lateOutliers.push({
        orderId: group.order.id,
        lateDays: new Prisma.Decimal(firstShipped.getTime() - group.order.expectedDelivery.getTime()).div(86_400_000),
      })
    }
    const orderQty = group.order.lines.reduce((sum, line) => sum.add(toDecimal(line.qty)), new Prisma.Decimal(0))
    // Both sides in ORDERED units now. A line whose product has been deleted has no requirements
    // and so contributes nothing shipped — the same as its allocation coverage everywhere else.
    const shipmentQty = group.order.lines.reduce(
      (sum, line) => sum.add(shippedCoverageByLine.get(line.id) ?? new Prisma.Decimal(0)),
      new Prisma.Decimal(0),
    )
    orderedQty = orderedQty.add(orderQty)
    shippedQty = shippedQty.add(shipmentQty)
    if (group.shipments.length > 1 || shipmentQty.lt(orderQty)) partialOrders += 1
    totalDays = totalDays.add(new Prisma.Decimal(firstShipped.getTime() - orderDate(group.order).getTime()).div(86_400_000))
  }
  const avgDays = shippedOrders > 0 ? totalDays.div(shippedOrders) : new Prisma.Decimal(0)
  const rows: FulfillmentReportRow[] = [
    { metric: 'On-time ship rate', value: `${pctString(onTime, shippedOrders)}%`, numerator: String(onTime), denominator: String(shippedOrders) },
    { metric: 'Fill rate', value: `${pctString(shippedQty, orderedQty)}%`, numerator: qtyString(shippedQty), denominator: qtyString(orderedQty) },
    { metric: 'Average order-to-ship days', value: roundQuantity(avgDays, 2).toString(), numerator: roundQuantity(totalDays, 2).toString(), denominator: String(shippedOrders) },
    { metric: 'Partial ship rate', value: `${pctString(partialOrders, shippedOrders)}%`, numerator: String(partialOrders), denominator: String(shippedOrders) },
  ]
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows,
    pageInfo: pageInfo(rows.length, 1, rows.length || 1),
    totals: {
      shippedOrders: String(shippedOrders),
      shippedQty: qtyString(shippedQty),
    },
    notices: [
      'Fulfillment metrics use Shipment.shippedAt and ShipmentLine quantity; SalesOrder dates are used only for elapsed-day and expected-delivery comparisons.',
      ...(lateOutliers.length > 0
        ? [`Slowest late shipments: ${lateOutliers.sort((a, b) => b.lateDays.cmp(a.lateDays)).slice(0, 5).map((row) => `${row.orderId} (${roundQuantity(row.lateDays, 2)} days late)`).join(', ')}.`]
        : []),
    ],
  }
}

function activityShipmentId(metadata: Prisma.JsonValue | null): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const value = (metadata as Record<string, Prisma.JsonValue>).shipmentId
  return typeof value === 'string' ? value : null
}

export async function getThroughputAnalyticsReport(filters: SalesAnalyticsFilters = {}, deps?: SalesFulfillmentAnalyticsDeps): Promise<SalesAnalyticsReport<ThroughputReportRow>> {
  const client = clientFromDeps(deps)
  const generatedAt = nowFromDeps(deps)
  const window = period(filters, generatedAt)
  const [activities, shipments, pendingShipments] = await Promise.all([
    client.activityLog.findMany({
      where: {
        entityType: ActivityEntityType.SALES_ORDER,
        action: 'shipment_status_changed',
        createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
      },
      select: {
        userId: true,
        createdAt: true,
        metadata: true,
        user: { select: { name: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<ActivityLogRow[]>,
    client.shipment.findMany({
      where: { shippedAt: { gte: window.dateFrom, lt: window.dateToExclusive }, releaseOnly: false },
      select: { id: true, orderId: true, lines: { select: { lineId: true, qty: true } } },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<Array<{ id: string; orderId: string; lines: Array<{ lineId: string; qty: DecimalInput }> }>>,
    client.shipment.findMany({
      where: { status: { in: [ShipmentStatus.PENDING, ShipmentStatus.PICKING, ShipmentStatus.PACKED] } },
      select: { id: true },
    }) as Promise<Array<{ id: string }>>,
  ])
  assertSourceLimit(Math.max(activities.length, shipments.length), SOURCE_ROW_LIMIT, 'Throughput analytics source rows')
  const shipmentById = new Map(shipments.map((shipment) => [shipment.id, shipment]))
  const groups = new Map<string, ThroughputReportRow & { orderIds: Set<string>; shipmentIds: Set<string>; lineIds: Set<string> }>()
  for (const activity of activities) {
    const shipmentId = activityShipmentId(activity.metadata)
    const shipment = shipmentId ? shipmentById.get(shipmentId) : undefined
    const date = businessDateYmd(activity.createdAt)
    const userName = activity.user?.name ?? 'System'
    const key = `${date}:${activity.userId ?? 'system'}`
    const current = groups.get(key) ?? {
      date,
      userName,
      orderCount: 0,
      shipmentCount: 0,
      lineCount: 0,
      orderIds: new Set<string>(),
      shipmentIds: new Set<string>(),
      lineIds: new Set<string>(),
    }
    if (shipment) {
      current.orderIds.add(shipment.orderId)
      current.shipmentIds.add(shipment.id)
      for (const line of shipment.lines) current.lineIds.add(line.lineId)
    }
    current.orderCount = current.orderIds.size
    current.shipmentCount = current.shipmentIds.size
    current.lineCount = current.lineIds.size
    groups.set(key, current)
  }
  const rows = [...groups.values()]
    .map((row) => ({
      date: row.date,
      userName: row.userName,
      orderCount: row.orderCount,
      shipmentCount: row.shipmentCount,
      lineCount: row.lineCount,
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.userName.localeCompare(b.userName))
  const paged = paginate(rows, filters, deps?.paginate !== false)
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals: {
      orders: String(rows.reduce((sum, row) => sum + row.orderCount, 0)),
      shipments: String(rows.reduce((sum, row) => sum + row.shipmentCount, 0)),
      lines: String(rows.reduce((sum, row) => sum + row.lineCount, 0)),
      queueDepth: String(pendingShipments.length),
    },
    notices: ['Throughput uses shipment_status_changed ActivityLog rows linked to Shipment metadata. Current queue depth is exposed only in totals because it is a live snapshot, not a historical per-day value.'],
  }
}
