'use server'

import { countsForStockAlerts } from '@/lib/products/lifecycle'
import { loadBundleAvailability } from '@/lib/products/bundle-availability'
import { db } from '@/lib/db'
import { outstandingPoValueBase } from '@/lib/domain/purchasing/outstanding-po-value'
import { loadPurchaseOrderLineOutstandingQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { buildPurchaseOrderListWhere, buildSalesOrderListWhere, type PoListStatus } from '@/lib/domain/lists/order-list-query'
import { OPEN_SALES_STATUSES } from '@/lib/domain/needs-attention/work-items'
import { getSetting } from '@/app/actions/settings'
import { requirePermission } from '@/lib/auth/server'
import { canViewDashboardCostFigures, projectTopProduct, redactDashboardCostFigures } from '@/lib/security/dashboard-cost-redaction'
import { INVOICED_ORDER_WHERE } from '@/lib/domain/sales/invoiced-revenue-basis'
import { orderDate, orderDateClause } from '@/lib/domain/sales/order-period'
import { isDeletedProductLine, isFeeLine, isGiftCardLine, isGiftCardOnlyOrder, isGiftCardRefundLine, lineLabel, orderSplit, refundOrderFacts, splitRefund, allocateRefund, unattributedRefund, unattributedRefundReach, withoutGiftCardLines, type UnlinkedLineCandidate } from '@/lib/domain/sales/order-figures'
import { HISTORICAL_ORDER_MARKER_SELECT, isHistoricalOrder } from '@/lib/analytics/historical-orders'
import { loadOwedDespatchOrderIds } from '@/lib/analytics/historical-orders-server'
import { countCostEstimates, estimatedLineCost, hasUnknownCost, type OrderCostEstimate } from '@/lib/analytics/unshipped-cost'
import { loadUnshippedCostEstimates } from '@/lib/analytics/unshipped-cost-server'
import { mergeDateWindows, type DateWindow } from '@/lib/domain/dashboard/order-windows'
import { dashboardCustomRangeError } from '@/lib/domain/dashboard/custom-range'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { normalizeLineDiscountBase } from '@/lib/sales-currency'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { formatDateTime } from '@/lib/format-datetime'
import { marginFigureBound, netLinearFigureBound, refundLineBucket, type DerivedFigureBound } from '@/lib/domain/sales/refund-basis-analytics'
import { roundScaledForBound } from '@/lib/domain/sales/derived-figure-bound'
import { linearFigureBoundFromUnplacedCredit } from '@/lib/domain/sales/derived-figure-bound'
import { readReturnConditionCheckEnabled, sellableStockLevelWhere } from '@/lib/domain/inventory/quarantine-warehouse'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * o3d-iigc round 5: BEST SELLERS WAS THE SIXTH REFUND-BLIND SURFACE.
 *
 * Rounds 1-4 each declared an enumeration complete and each missed one. Round 4's own note reached
 * this figure and filed it as a NAMING problem — "`netRevenue` never subtracts refunds at all" —
 * which is exactly backwards: a figure called net revenue that has never seen a refund is the same
 * defect as one that subtracted a credit in the wrong unit, only louder. It was published bare, it
 * ranked the list, and the card links straight to the sales-statistics report where the same
 * product's net revenue IS refund-aware, so the two surfaces disagreed by the whole credit.
 *
 * It is now built exactly like that report's rows: refund LINES bucketed by their stamped basis,
 * only the NET bucket subtracted, the other two carried beside the figure, and the figure marked.
 * `qtyRefunded`/`netQty` are EXACT and carry no marker — quantity is basis-independent, so netting
 * it off needs no conversion and refusing it would be this branch's other failure mode.
 */
export type TopProduct = {
  productId: string
  sku: string
  name: string
  /**
   * Ex-VAT line revenue less its discounts less its NET-BASIS credits only. When
   * `refundBasisComplete` is false this is an UPPER BOUND, too high by at most
   * `refundsGrossBasis + refundsUnknownBasis` — and note that the LIST ORDER inherits that, since
   * the ranking is by this figure.
   */
  netRevenue: number
  /** NET-basis refund value, the only kind subtracted from `netRevenue`. */
  refundsNetBasis: number
  /** Refund value recorded on the GROSS basis. Reported, never subtracted from an ex-VAT figure. */
  refundsGrossBasis: number
  /** Refund value whose basis was never proved. Reported, never guessed at. */
  refundsUnknownBasis: number
  /** Refunded money on no refund line that could be this product's: not subtracted, and it leaves the figure not exact. */
  refundsUnattributed: number
  /** False when any of this product's credit could not be placed on the net basis. */
  refundBasisComplete: boolean
  /** Which way `netRevenue`'s error runs. `netRevenue - k` for non-negative k, so it is linear. */
  netRevenueBound: DerivedFigureBound
  /** Units sold in the period, BEFORE returns. */
  qtySold: number
  /** Units credited back. Basis-independent, so this is exact whatever the credits' basis. */
  qtyRefunded: number
  /** `qtySold - qtyRefunded`. Exact — never marked. */
  netQty: number
  marginPct: number
  /** Margin is a RATIO: see marginFigureBound. Never derived from `refundBasisComplete`. */
  marginPctBound: DerivedFigureBound
}

export type KpiSummary = {
  // Selected period
  ordersCurrent: number
  grossSalesCurrent: number
  discountsCurrent: number
  /**
   * NET-basis refund value only. o3d-iigc: this used to be every refund's totalBase regardless of
   * basis, subtracted from an ex-VAT sales figure — so a legacy GROSS credit removed its VAT too.
   */
  refundsCurrent: number
  /** Refund value recorded on the GROSS basis. EXCLUDED from netSalesCurrent — it is not net. */
  refundsGrossBasisCurrent: number
  /** Refund value whose basis was never proved. EXCLUDED rather than guessed at. */
  refundsUnknownBasisCurrent: number
  /**
   * False when the period carried refund value that could not be placed on the net basis. The
   * figures that move ONE-FOR-ONE with net sales — netSalesCurrent, profitCurrent, avgOrderValue —
   * are then UPPER BOUNDS, too high by at most refundsGrossBasisCurrent + refundsUnknownBasisCurrent.
   * marginCurrent is a RATIO and is NOT covered by this flag: see marginBoundCurrent.
   */
  refundBasisCompleteCurrent: boolean
  /**
   * o3d-7jfq: WHICH RELATION netSalesCurrent / profitCurrent / avgOrderValue bear to the true
   * figures. The flag above says unplaced credit EXISTS; it cannot say which side of the published
   * number the truth is on, and the cards used to read `≤` straight off it. Where the unsubtracted
   * credit contains a negative entry — two opposite gross credits, say — there is no ceiling, and
   * this is `indeterminate` rather than a claim the arithmetic does not support.
   */
  netSalesBoundCurrent: DerivedFigureBound
  netSalesCurrent: number
  cogsCurrent: number
  profitCurrent: number
  /** As netSalesBoundCurrent, for profitCurrent: profit is taken over the orders whose cost is on record, so its unsubtracted credit can differ. */
  profitBoundCurrent: DerivedFigureBound
  marginCurrent: number
  /**
   * o3d-iigc round 4: which way marginCurrent's error runs, or that it is not established. Marking
   * a ratio `≤` because its denominator is bounded is a claim the arithmetic does not support —
   * marginFigureBound carries the case analysis.
   */
  marginBoundCurrent: DerivedFigureBound
  /**
   * Orders in the period that profitCurrent / cogsCurrent / marginCurrent leave out: historical orders, completed before the
   * opening stock count, which carry no cost (lib/analytics/historical-orders.ts). Revenue, order counts and units keep them.
   */
  profitExcludedOrdersCurrent: number
  /** Orders in the period whose COGS, profit and margin include an estimated cost for units not shipped yet (lib/analytics/unshipped-cost.ts). */
  estimatedCostOrdersCurrent: number
  /** Orders in the period left out of COGS, profit and margin because a unit still to ship has no cost on record. */
  unknownCostOrdersCurrent: number
  /** Net sales of all the orders left out (historical and unknown cost): the step that carries the Cash Bridge from Net Sales to the profit, which is taken without them. */
  profitExcludedNetSalesCurrent: number
  /** As netSalesBoundCurrent, for profitExcludedNetSalesCurrent: from the excluded orders' own unsubtracted credit. */
  profitExcludedNetSalesBoundCurrent: DerivedFigureBound
  shippingCurrent: number
  /** Gift cards sold in the period: not sales. */
  giftCardsCurrent: number
  /** Duty and fees charged to customers on the period's orders: not sales, and in no sales, profit or margin figure. */
  dutyAndFeesCurrent: number
  // Comparison period
  ordersComparison: number
  grossSalesComparison: number
  /** As refundBasisCompleteCurrent, for the comparison period. */
  refundBasisCompleteComparison: boolean
  /** As netSalesBoundCurrent, for the comparison period. */
  netSalesBoundComparison: DerivedFigureBound
  netSalesComparison: number
  cogsComparison: number
  marginComparison: number
  /** As marginBoundCurrent, for the comparison period. */
  marginBoundComparison: DerivedFigureBound
  /** As profitExcludedOrdersCurrent, for the comparison period. */
  profitExcludedOrdersComparison: number
  // Other KPIs
  totalProducts: number
  activeProducts: number
  inventoryValue: number
  openPurchaseOrders: number
  openPOValue: number
  pendingSalesOrders: number
  pendingSalesValue: number
  avgOrderValue: number
  lowStockCount: number
  outOfStockCount: number
}

export type ChartPoint = {
  label: string
  grossSales: number
  netSales: number
  cogs: number
  marginPct: number
  /**
   * o3d-iigc: this bucket held refund value that is not on the net basis, so netSales left it out
   * rather than subtracting it in the wrong unit. It says NOTHING about marginPct; that is
   * marginPctBound's job.
   *
   * o3d-7jfq: WAS A BOOLEAN, AND A BOOLEAN COULD ONLY EVER SAY `≤`. A bucket whose unsubtracted
   * credit contains a negative entry has no ceiling — the true netSales may be ABOVE the published
   * one — and `netSalesUpperBound: !refundBasisComplete` printed one anyway. Three-valued now, from
   * the same interval the margin marker beside it is classified from.
   */
  netSalesBound: DerivedFigureBound
  /**
   * o3d-iigc round 4: the bucket's own margin classification. Carried PER BUCKET rather than taken
   * from the period, because a period whose margin is a sound upper bound can contain a day whose
   * margin is indeterminate, and the chart tooltip reads the bucket.
   */
  marginPctBound: DerivedFigureBound
  /** This bucket's COGS holds an estimated cost for orders not shipped yet. */
  estimated: boolean
  compEstimated: boolean
  compNetSales: number
  compCogs: number
  compMarginPct: number
  /** As netSalesBound, for the comparison bucket. */
  compNetSalesBound: DerivedFigureBound
  /** As marginPctBound, for the comparison bucket. */
  compMarginPctBound: DerivedFigureBound
}

export type IncomingPO = {
  id: string
  reference: string
  supplierName: string
  totalBase: number
  status: string
  expectedDelivery: string | null
  createdAt: string
  lineCount: number
}

export type RecentOrder = { id: string; orderNumber: string; customerName: string; totalBase: number; status: string; createdAt: string }

const RECENT_ORDER_SELECT = { id: true, orderNumber: true, externalOrderNumber: true, customerName: true, totalBase: true, status: true, createdAt: true, externalCreatedAt: true } as const

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startOfDay(d: Date): Date { return new Date(d.getFullYear(), d.getMonth(), d.getDate()) }
function startOfWeek(d: Date): Date { const day = d.getDay(); const diff = d.getDate() - day + (day === 0 ? -6 : 1); return new Date(d.getFullYear(), d.getMonth(), diff) }
function startOfMonth(d: Date): Date { return new Date(d.getFullYear(), d.getMonth(), 1) }
function startOfYear(d: Date): Date { return new Date(d.getFullYear(), 0, 1) }
function endOfDay(d: Date): Date { return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999) }
function addDays(d: Date, n: number): Date { const r = new Date(d); r.setDate(r.getDate() + n); return r }

function startOfFY(d: Date, fyMonth: number, fyDay: number): Date {
  const fyStart = new Date(d.getFullYear(), fyMonth - 1, fyDay)
  return d >= fyStart ? fyStart : new Date(d.getFullYear() - 1, fyMonth - 1, fyDay)
}

export type Period = 'today' | 'this_week' | 'this_month' | 'this_quarter' | 'this_year' | 'this_fy' | 'last_7d' | 'last_30d' | 'last_90d' | 'last_365d' | 'custom'
export type CompareMode = 'previous_period' | 'previous_year' | 'previous_fy'

function getPeriodRange(period: Period, now: Date, fyMonth: number, fyDay: number, customFrom?: string, customTo?: string): [Date, Date] {
  const today = startOfDay(now)
  switch (period) {
    case 'today': return [today, endOfDay(today)]
    case 'this_week': return [startOfWeek(now), endOfDay(today)]
    case 'this_month': return [startOfMonth(now), endOfDay(today)]
    case 'this_quarter': {
      const q = Math.floor(now.getMonth() / 3) * 3
      return [new Date(now.getFullYear(), q, 1), endOfDay(today)]
    }
    case 'this_year': return [startOfYear(now), endOfDay(today)]
    case 'this_fy': return [startOfFY(now, fyMonth, fyDay), endOfDay(today)]
    case 'last_7d': return [addDays(today, -6), endOfDay(today)]
    case 'last_30d': return [addDays(today, -29), endOfDay(today)]
    case 'last_90d': return [addDays(today, -89), endOfDay(today)]
    case 'last_365d': return [addDays(today, -364), endOfDay(today)]
    case 'custom': {
      const from = customFrom ? new Date(customFrom) : addDays(today, -29)
      const to = customTo ? new Date(customTo + 'T23:59:59.999') : endOfDay(today)
      return [from, to]
    }
  }
}

function getComparisonRange(from: Date, to: Date, mode: CompareMode, fyMonth: number, fyDay: number): [Date, Date] {
  const durationMs = to.getTime() - from.getTime()
  switch (mode) {
    case 'previous_period': {
      const compTo = new Date(from.getTime() - 1)
      const compFrom = new Date(compTo.getTime() - durationMs)
      return [startOfDay(compFrom), endOfDay(compTo)]
    }
    case 'previous_year': {
      const compFrom = new Date(from.getFullYear() - 1, from.getMonth(), from.getDate())
      const compTo = new Date(to.getFullYear() - 1, to.getMonth(), to.getDate(), 23, 59, 59, 999)
      return [compFrom, compTo]
    }
    case 'previous_fy': {
      const currentFYStart = startOfFY(from, fyMonth, fyDay)
      const prevFYStart = new Date(currentFYStart.getFullYear() - 1, fyMonth - 1, fyDay)
      const prevFYEnd = new Date(currentFYStart.getTime() - 1)
      return [prevFYStart, endOfDay(prevFYEnd)]
    }
  }
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// ---------------------------------------------------------------------------
// Main dashboard data fetcher
// ---------------------------------------------------------------------------

export async function getDashboardData(
  period: Period = 'this_month',
  compareMode: CompareMode = 'previous_period',
  customFrom?: string,
  customTo?: string,
): Promise<{
  kpi: KpiSummary
  chartData: ChartPoint[]
  topProducts: TopProduct[]
  /** Refunded money on no refund line in the period: in no Best Sellers row. */
  topProductsUnattributed: { net: number; unconverted: number }
  recentOrders: RecentOrder[]
  incomingPOs: IncomingPO[]
  periodLabel: string
  compLabel: string
  /** False when the caller's role may not see COGS, profit, margin or inventory value: those figures are zeroed. */
  costFiguresVisible: boolean
}> {
  const session = await requirePermission('dashboard')
  const costFiguresVisible = canViewDashboardCostFigures(session.user.role)
  // Before any read: the chart builds one bucket per month of the range.
  if (period === 'custom') {
    const rangeError = dashboardCustomRangeError(customFrom, customTo)
    if (rangeError) throw new Error(rangeError)
  }
  const tz = await getDisplayTimeZone()
  const fyStartStr = await getSetting('financial_year_start') ?? '04-06'
  const [fyMonth, fyDay] = fyStartStr.split('-').map(Number)

  const now = new Date()
  const [periodFrom, periodTo] = getPeriodRange(period, now, fyMonth, fyDay, customFrom, customTo)
  const [compFrom, compTo] = getComparisonRange(periodFrom, periodTo, compareMode, fyMonth, fyDay)

  // Chart buckets, auto-selecting granularity based on period length. Built before the read: the monthly ones are whole months, which
  // reach outside the period and the comparison period, so they decide part of what is loaded.
  const durationDays = Math.round((periodTo.getTime() - periodFrom.getTime()) / 86400000)
  const compDurationDays = Math.round((compTo.getTime() - compFrom.getTime()) / 86400000)
  const buckets: { label: string; current: DateWindow; comparison: DateWindow }[] = []
  if (durationDays <= 1) {
    for (let h = 0; h < 24; h++) {
      const hStart = new Date(periodFrom.getFullYear(), periodFrom.getMonth(), periodFrom.getDate(), h)
      const hEnd = new Date(periodFrom.getFullYear(), periodFrom.getMonth(), periodFrom.getDate(), h, 59, 59, 999)
      const chStart = new Date(compFrom.getFullYear(), compFrom.getMonth(), compFrom.getDate(), h)
      const chEnd = new Date(compFrom.getFullYear(), compFrom.getMonth(), compFrom.getDate(), h, 59, 59, 999)
      buckets.push({ label: `${h}:00`, current: [hStart, hEnd], comparison: [chStart, chEnd] })
    }
  } else if (durationDays <= 90) {
    for (let i = 0; i < durationDays; i++) {
      const d = addDays(periodFrom, i)
      const cd = addDays(compFrom, Math.min(i, compDurationDays - 1))
      buckets.push({ label: `${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`, current: [d, endOfDay(d)], comparison: [cd, endOfDay(cd)] })
    }
  } else {
    const startMonth = new Date(periodFrom.getFullYear(), periodFrom.getMonth(), 1)
    const endMonth = new Date(periodTo.getFullYear(), periodTo.getMonth() + 1, 0)
    let cursor = startMonth
    while (cursor <= endMonth) {
      const mEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0, 23, 59, 59, 999)
      let cm: Date
      if (compareMode === 'previous_year' || compareMode === 'previous_fy') {
        cm = new Date(cursor.getFullYear() - 1, cursor.getMonth(), 1)
      } else {
        const monthsOffset = (periodFrom.getFullYear() - compFrom.getFullYear()) * 12 + (periodFrom.getMonth() - compFrom.getMonth())
        cm = new Date(cursor.getFullYear(), cursor.getMonth() - monthsOffset, 1)
      }
      const cmEnd = new Date(cm.getFullYear(), cm.getMonth() + 1, 0, 23, 59, 59, 999)
      buckets.push({ label: `${MONTH_NAMES[cursor.getMonth()]} ${String(cursor.getFullYear()).slice(2)}`, current: [cursor, mEnd], comparison: [cm, cmEnd] })
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
    }
  }

  // Only the orders inside a window shown here: the period, its comparison, the recent two years and the chart buckets. Nothing before
  // the earliest of the first three is read, which also cuts a first monthly bucket off at that date.
  const recentFrom = new Date(now.getTime() - 2 * 365 * 86400000)
  const fetchFrom = new Date(Math.min(compFrom.getTime(), periodFrom.getTime(), recentFrom.getTime()))
  const orderWindows = mergeDateWindows([
    [periodFrom, periodTo],
    [compFrom, compTo],
    [recentFrom, endOfDay(now)],
    ...buckets.flatMap((bucket) => [bucket.current, bucket.comparison]),
  ], fetchFrom)

  // Switch return_condition_check_enabled: stock in a quarantine warehouse is not sellable, so the stock KPIs leave it out (an empty filter with the switch off).
  const sellableLevels = sellableStockLevelWhere(await readReturnConditionCheckEnabled(db))
  const [orders, products, openPOs, pendingSales, , costLayers, incomingPOData, allRecent] = await Promise.all([
    db.salesOrder.findMany({
      where: {
        // Invoiced revenue basis, shared with Sales Stats, Sales Analytics and AR Aging.
        ...INVOICED_ORDER_WHERE,
        // Added to any AND of its own, so neither replaces the other.
        AND: [
          ...[INVOICED_ORDER_WHERE.AND ?? []].flat(),
          { OR: orderWindows.flatMap(({ from, to }) => orderDateClause({ gte: from, lte: to }).OR ?? []) },
        ],
      },
      select: {
        id: true, externalOrderNumber: true, customerName: true, status: true, createdAt: true, externalCreatedAt: true,
        ...HISTORICAL_ORDER_MARKER_SELECT,
        refundStatus: true,
        totalBase: true, subtotalBase: true, taxBase: true, shippingBase: true, storeCreditForeign: true, storeCreditAssessment: true, discountAmount: true, fxRateToBase: true, pricesIncludeVat: true, taxRatePercent: true,
        shoppingLinks: { select: { connector: true, handLinked: true } },
        lines: { select: { id: true, cogsBase: true, qty: true, totalBase: true, taxBase: true, discountAmount: true, productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, taxRate: { select: { rate: true } } } },
        // o3d-iigc round 5: the refund LINES are what Best Sellers needs — the header total says
        // nothing about which product was credited. `totalsBasis` lives on the header and governs
        // its lines (verified in round 2: the basis audit requires header/line reconciliation).
        refunds: { where: { deletedAt: null }, select: { totalsBasis: true, totalBase: true, totalForeign: true, lines: { select: { productId: true, qty: true, totalBase: true, totalForeign: true, salesOrderLineId: true, lineKind: true, chargedTaxForeign: true, postedTaxRate: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    db.product.findMany({
      // o3d-iigc round 5: sku/name are read by the Best Sellers list so a product that appears there
      // ONLY through a refund line still has a label. Without them such a row rendered blank.
      select: { id: true, sku: true, name: true, type: true, lifecycleStatus: true, stockLevels: { where: sellableLevels, select: { quantity: true, reservedQty: true } } },
    }),
    // Open POs KPI (o3d-1di): the canonical COMMITTED-incoming set (includes SHIPPED, excludes the
    // RFQ_SENT/QUOTE_RECEIVED quote pipeline). The rows are exactly the ones the tile's link lists
    // (the purchase order list's own filter); the value below is taken over the goods orders only, so
    // it agrees with the incoming card and the product/replenishment views. Line qty/received drive
    // the outstanding (not whole) value.
    db.purchaseOrder.findMany({
      where: buildPurchaseOrderListWhere({ statuses: INCOMING_PO_STATUSES as PoListStatus[] }),
      select: {
        type: true,
        subtotalBase: true,
        status: true,
        lines: { select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, unitCostBase: true } },
      },
    }),
    // The Open Orders tile: the sales order list's own filter for the statuses its link opens.
    db.salesOrder.findMany({
      where: buildSalesOrderListWhere({ statuses: OPEN_SALES_STATUSES }),
      select: { totalBase: true },
    }),
    db.salesOrderRefund.findMany({
      where: { refundedAt: { gte: periodFrom, lte: periodTo }, deletedAt: null },
      select: { totalBase: true },
    }),
    db.costLayer.findMany({
      where: { remainingQty: { gt: 0 } },
      select: { remainingQty: true, unitCostBase: true },
    }),
    // Next 5 incoming purchase orders (o3d-s8n.8: use the canonical incoming set so a SHIPPED PO does
    // not vanish from this card while still counting as Incoming on the product/replenishment views).
    db.purchaseOrder.findMany({
      // The list's own filter, as the Open POs tile above: an archived order is in neither.
      where: { AND: [{ type: 'GOODS' }, buildPurchaseOrderListWhere({ statuses: INCOMING_PO_STATUSES as PoListStatus[] })] },
      select: {
        id: true, reference: true, status: true, totalBase: true, expectedDelivery: true, createdAt: true,
        supplier: { select: { name: true } },
        lines: { select: { id: true } },
      },
      orderBy: [{ expectedDelivery: 'asc' }, { createdAt: 'asc' }],
      take: 5,
    }),
    // Recent 10 orders, by the shop's order date else createdAt: two indexed reads, merged below.
    Promise.all([
      db.salesOrder.findMany({ where: { externalCreatedAt: { not: null } }, orderBy: { externalCreatedAt: 'desc' }, take: 10, select: RECENT_ORDER_SELECT }),
      db.salesOrder.findMany({ where: { externalCreatedAt: null }, orderBy: { createdAt: 'desc' }, take: 10, select: RECENT_ORDER_SELECT }),
    ]).then(([shop, own]) => [...shop, ...own].sort((a, b) => orderDate(b).getTime() - orderDate(a).getTime()).slice(0, 10)),
  ])

  const openGoodsPOs = openPOs.filter((po) => po.type !== 'FREIGHT')

  // One batched read: units the warehouse stock sync booked in are no longer still to come.
  const openPoOutstanding = await loadPurchaseOrderLineOutstandingQty(
    db,
    openGoodsPOs.flatMap((po) => po.lines.map((l) => ({ id: l.id, qty: l.qty, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled, qtyReceived: l.qtyReceived, poStatus: po.status }))),
  )

  const inventoryValue = costLayers.reduce((s, cl) => s + Number(cl.remainingQty) * Number(cl.unitCostBase), 0)

  // Period helpers
  function ordersInRange(from: Date, to: Date) { return orders.filter((o) => orderDate(o) >= from && orderDate(o) <= to) }

  type OrderAgg = {
    gross: number; discounts: number; refunds: number
    refundsGrossBasis: number; refundsUnknownBasis: number; refundBasisComplete: boolean
    /**
     * o3d-7jfq: `Σ max(entry, 0)` for the two buckets a NET figure cannot place. The signed totals
     * beside them cancel — +120 and −120 of gross-basis credit make a bucket of zero, and zero is
     * not negative, so every classifier fed that sum answered `upper` about a figure that can move
     * 120 either way. The positive part is recorded AT THE ENTRY, in the loop below, because that
     * is the last place an individual credit exists.
     */
    refundsGrossBasisPositive: number; refundsUnknownBasisPositive: number
    net: number; cogs: number; shipping: number
    /** Customer-paid duty and fees: not sales, in no figure above, shown as one amount. */
    dutyAndFees: number
    /** Gift cards sold: not sales, in no figure above, shown as one amount. */
    giftCards: number
  }
  function aggregate(list: typeof orders): OrderAgg {
    let gross = 0, discounts = 0, refunds = 0, cogs = 0, shipping = 0, dutyAndFees = 0, giftCards = 0
    let refundsGrossBasis = 0, refundsUnknownBasis = 0, refundBasisComplete = true
    let refundsGrossBasisPositive = 0, refundsUnknownBasisPositive = 0
    for (const o of list) {
      // Goods sales excluding VAT, after discounts (order-figures.ts): no shipping, no duty or fees.
      const split = orderSplit(o)
      const lineDisc = o.lines.reduce((sum, line) => (isFeeLine(line) || isGiftCardLine(line) ? sum : sum + normalizeLineDiscountBase(o, line.discountAmount, line.taxRate?.rate)), 0)
      const discount = lineDisc + Number(split.orderDiscount)
      gross += Number(split.goods) + discount
      discounts += discount
      shipping += Number(split.shipping)
      dutyAndFees += Number(split.fees)
      giftCards += Number(split.giftCards)
      // Refunds of goods, excluding VAT. One that the stored figures cannot convert is counted beside the figure and left OUT of `net`,
      // which is then "at most" rather than quietly wrong. Refunds of shipping, duty and fees are not goods.
      const facts = refundOrderFacts(o)
      for (const r of o.refunds) {
        const part = splitRefund(r, facts)
        refunds += Number(part.goods)
        if (part.unconverted.isZero()) continue
        const amount = Number(part.unconverted)
        const placement = refundLineBucket(r.totalsBasis, part.unconverted)
        const positive = Math.max(amount, 0)
        if (placement.bucket === 'gross') { refundsGrossBasis += amount; refundsGrossBasisPositive += positive }
        else { refundsUnknownBasis += amount; refundsUnknownBasisPositive += positive }
        refundBasisComplete = false
      }
      cogs += o.lines.reduce((s, l) => (isGiftCardLine(l) ? s : s + Number(l.cogsBase ?? 0) + estimatedLineCost(estimates, o.id, l.id)), 0)
    }
    const net = gross - discounts - refunds
    return { gross, discounts, refunds, refundsGrossBasis, refundsUnknownBasis, refundBasisComplete, refundsGrossBasisPositive, refundsUnknownBasisPositive, net, cogs, shipping, dutyAndFees, giftCards }
  }

  /** The interval an aggregate's unplaced credit leaves, both ends. */
  const unplacedOf = (agg: OrderAgg) => linearFigureBoundFromUnplacedCredit([
    { total: agg.refundsGrossBasis, positive: agg.refundsGrossBasisPositive },
    { total: agg.refundsUnknownBasis, positive: agg.refundsUnknownBasisPositive },
  ])

  // Units not shipped yet are costed at today's unit cost; read for the orders of the windows shown only.
  const owedDespatches = await loadOwedDespatchOrderIds()
  const shownWindows: DateWindow[] = [[periodFrom, periodTo], [compFrom, compTo], ...buckets.flatMap((bucket) => [bucket.current, bucket.comparison])]
  const estimates: ReadonlyMap<string, OrderCostEstimate> = await loadUnshippedCostEstimates(orders.filter((o) =>
    !isHistoricalOrder(o, owedDespatches) && shownWindows.some(([from, to]) => orderDate(o) >= from && orderDate(o) <= to)).map(withoutGiftCardLines))

  const currentOrders = ordersInRange(periodFrom, periodTo)
  const compOrders = ordersInRange(compFrom, compTo)
  const cur = aggregate(currentOrders)
  const comp = aggregate(compOrders)
  // PROFIT, MARGIN AND COGS are taken over the orders whose cost is on record: historical orders (completed before the opening stock count, no
  // cost booked) would otherwise count as revenue at zero cost, and so would an order with a unit still to ship that has no cost on record.
  // Revenue, counts and units above keep them.
  const costedOf = (list: typeof orders) => list.filter((o) => !isHistoricalOrder(o, owedDespatches) && !hasUnknownCost(estimates, o.id))
  const curCosted = aggregate(costedOf(currentOrders))
  const compCosted = aggregate(costedOf(compOrders))
  const curCostedOrders = new Set(costedOf(currentOrders))
  const curExcluded = aggregate(currentOrders.filter((o) => !curCostedOrders.has(o)))
  const curEstimates = countCostEstimates(estimates, currentOrders)

  const r2 = (v: number) => Math.round(v * 100) / 100
  // A figure published with a bound mark is rounded toward it (`≤` up, `≥` down); unmarked, as r2 / one decimal.
  const money = (v: number, bound: DerivedFigureBound) => roundScaledForBound(v * 100, 100, bound)
  const marginPctOf = (net: number, cogs: number, bound: DerivedFigureBound) => (net > 0 ? roundScaledForBound(((net - cogs) / net) * 1000, 10, bound) : 0)

  const netSalesBoundCurrent = netLinearFigureBound({ basisComplete: cur.refundBasisComplete, unplaced: unplacedOf(cur) })
  const netSalesBoundComparison = netLinearFigureBound({ basisComplete: comp.refundBasisComplete, unplaced: unplacedOf(comp) })
  const profitBoundCurrent = netLinearFigureBound({ basisComplete: curCosted.refundBasisComplete, unplaced: unplacedOf(curCosted) })
  const profitExcludedNetSalesBoundCurrent = netLinearFigureBound({ basisComplete: curExcluded.refundBasisComplete, unplaced: unplacedOf(curExcluded) })
  const marginBoundCurrent = marginFigureBound({
    netRevenue: curCosted.net, cogs: curCosted.cogs,
    unplaced: unplacedOf(curCosted),
    basisComplete: curCosted.refundBasisComplete,
  })
  const marginBoundComparison = marginFigureBound({
    netRevenue: compCosted.net, cogs: compCosted.cogs,
    unplaced: unplacedOf(compCosted),
    basisComplete: compCosted.refundBasisComplete,
  })

  // An order of gift cards only is not a sales order: it is in no count.
  const salesOrdersOf = (list: typeof orders) => list.filter((o) => !isGiftCardOnlyOrder(o))

  const kpi: KpiSummary = {
    ordersCurrent: salesOrdersOf(currentOrders).length,
    grossSalesCurrent: r2(cur.gross),
    discountsCurrent: r2(cur.discounts),
    refundsCurrent: r2(cur.refunds),
    refundsGrossBasisCurrent: r2(cur.refundsGrossBasis),
    refundsUnknownBasisCurrent: r2(cur.refundsUnknownBasis),
    refundBasisCompleteCurrent: cur.refundBasisComplete,
    netSalesBoundCurrent,
    netSalesCurrent: money(cur.net, netSalesBoundCurrent),
    cogsCurrent: r2(curCosted.cogs),
    profitCurrent: money(curCosted.net - curCosted.cogs, profitBoundCurrent),
    profitBoundCurrent,
    marginCurrent: marginPctOf(curCosted.net, curCosted.cogs, marginBoundCurrent),
    marginBoundCurrent,
    profitExcludedOrdersCurrent: salesOrdersOf(currentOrders).filter((o) => isHistoricalOrder(o, owedDespatches)).length,
    estimatedCostOrdersCurrent: curEstimates.estimated,
    unknownCostOrdersCurrent: curEstimates.unknown,
    profitExcludedNetSalesCurrent: money(cur.net - curCosted.net, profitExcludedNetSalesBoundCurrent),
    profitExcludedNetSalesBoundCurrent,
    shippingCurrent: r2(cur.shipping),
    giftCardsCurrent: r2(cur.giftCards),
    dutyAndFeesCurrent: r2(cur.dutyAndFees),
    ordersComparison: salesOrdersOf(compOrders).length,
    grossSalesComparison: r2(comp.gross),
    refundBasisCompleteComparison: comp.refundBasisComplete,
    netSalesBoundComparison,
    netSalesComparison: money(comp.net, netSalesBoundComparison),
    cogsComparison: r2(compCosted.cogs),
    marginComparison: marginPctOf(compCosted.net, compCosted.cogs, marginBoundComparison),
    marginBoundComparison,
    profitExcludedOrdersComparison: salesOrdersOf(compOrders).filter((o) => isHistoricalOrder(o, owedDespatches)).length,
    totalProducts: products.length,
    activeProducts: products.filter((p) => p.lifecycleStatus === 'ACTIVE').length,
    inventoryValue: r2(inventoryValue),
    openPurchaseOrders: openPOs.length,
    openPOValue: r2(outstandingPoValueBase(openGoodsPOs, openPoOutstanding)),
    pendingSalesOrders: pendingSales.length,
    pendingSalesValue: r2(pendingSales.reduce((s, so) => s + Number(so.totalBase), 0)),
    avgOrderValue: currentOrders.length > 0 ? money(cur.net / currentOrders.length, netSalesBoundCurrent) : 0,
    lowStockCount: 0,
    outOfStockCount: 0,
  }

  // A bundle (KIT) holds no stock of its own: it is out or low by the whole bundles its parts allow. These are counts of
  // products, never of units, so the parts are not counted twice.
  const bundleStock = await loadBundleAvailability(db, products.filter((p) => p.type === 'KIT' && countsForStockAlerts(p.lifecycleStatus)).map((p) => p.id))
  for (const p of products) {
    if (!countsForStockAlerts(p.lifecycleStatus)) continue
    const buildable = p.type === 'KIT' ? bundleStock.get(p.id)?.available ?? 0 : null
    const totalStock = buildable ?? p.stockLevels.reduce((s, sl) => s + Number(sl.quantity), 0)
    const available = buildable ?? p.stockLevels.reduce((s, sl) => s + Number(sl.quantity) - Number(sl.reservedQty), 0)
    if (totalStock <= 0) kpi.outOfStockCount++
    else if (available > 0 && available <= 5) kpi.lowStockCount++
  }

  // ---------------------------------------------------------------------------
  // Chart data — auto-select granularity based on period length
  // ---------------------------------------------------------------------------
  const chartData: ChartPoint[] = []

  function makePoint(label: string, curOrders: typeof orders, compOrders: typeof orders): ChartPoint {
    const c = aggregate(curOrders)
    const p = aggregate(compOrders)
    // Margin and COGS over the orders whose cost is on record (see curCosted above); sales keep every order.
    const cc = aggregate(costedOf(curOrders))
    const pc = aggregate(costedOf(compOrders))
    const netSalesBound = netLinearFigureBound({ basisComplete: c.refundBasisComplete, unplaced: unplacedOf(c) })
    const marginPctBound = marginFigureBound({
      netRevenue: cc.net, cogs: cc.cogs,
      unplaced: unplacedOf(cc),
      basisComplete: cc.refundBasisComplete,
    })
    const compNetSalesBound = netLinearFigureBound({ basisComplete: p.refundBasisComplete, unplaced: unplacedOf(p) })
    const compMarginPctBound = marginFigureBound({
      netRevenue: pc.net, cogs: pc.cogs,
      unplaced: unplacedOf(pc),
      basisComplete: pc.refundBasisComplete,
    })
    return {
      label,
      grossSales: r2(c.gross), netSales: money(c.net, netSalesBound), cogs: r2(cc.cogs),
      marginPct: marginPctOf(cc.net, cc.cogs, marginPctBound),
      netSalesBound,
      marginPctBound,
      estimated: countCostEstimates(estimates, curOrders).estimated > 0,
      compEstimated: countCostEstimates(estimates, compOrders).estimated > 0,
      compNetSales: money(p.net, compNetSalesBound), compCogs: r2(pc.cogs),
      compMarginPct: marginPctOf(pc.net, pc.cogs, compMarginPctBound),
      compNetSalesBound,
      compMarginPctBound,
    }
  }

  for (const bucket of buckets) {
    chartData.push(makePoint(bucket.label, ordersInRange(...bucket.current), ordersInRange(...bucket.comparison)))
  }

  // ---------------------------------------------------------------------------
  // Top 10 products (in selected period)
  // ---------------------------------------------------------------------------
  /**
   * What the accumulation needs and the published row does not carry.
   *
   * `totalCogs` is the margin's numerator offset; the two `*Positive` fields are `Σ max(entry, 0)`
   * for the buckets a NET figure cannot place — the interval's other endpoint, recorded at the
   * entry because the published bucket columns are signed sums that have already cancelled
   * (o3d-7jfq). They stay OFF `TopProduct`: what a consumer needs is the verdict, and the verdict
   * is `netRevenueBound`.
   */
  type TopProductWorking = { totalCogs: number; refundsGrossBasisPositive: number; refundsUnknownBasisPositive: number; refundsUnattributedPositive: number }
  const productLabels = new Map(products.map((p) => [p.id, p]))
  /**
   * The per-product accumulation over ONE order list. Run over every order for the ranking, revenue and units, and again over the orders whose cost
   * is on record for the ratio; a historical order carries revenue and no cost, so it must not sit in its denominator.
   */
  function buildTopProducts(list: typeof currentOrders) {
  const productMap = new Map<string, TopProduct & TopProductWorking>()
  function topProductRow(productId: string, sku: string, name: string): TopProduct & TopProductWorking {
    const existing = productMap.get(productId)
    // A row created by a refund line before its sales line was seen (or with no sales line at all)
    // starts unlabelled; fill the label in the moment one becomes available rather than leaving the
    // blank row the first writer happened to create.
    if (existing) {
      if (!existing.sku && sku) existing.sku = sku
      if (!existing.name && name) existing.name = name
      return existing
    }
    const info = productLabels.get(productId)
    const created: TopProduct & TopProductWorking = {
      productId, sku: sku || info?.sku || '', name: name || info?.name || '',
      netRevenue: 0, refundsNetBasis: 0, refundsGrossBasis: 0, refundsUnknownBasis: 0,
      refundBasisComplete: true, netRevenueBound: 'exact',
      qtySold: 0, qtyRefunded: 0, netQty: 0, marginPct: 0, marginPctBound: 'exact', totalCogs: 0,
      refundsGrossBasisPositive: 0, refundsUnknownBasisPositive: 0, refundsUnattributed: 0, refundsUnattributedPositive: 0,
    }
    productMap.set(productId, created)
    return created
  }
  // A goods line with no product (gone from the shop, or a SKU that matches none) is keyed by name and labelled "Deleted product".
  const lineKey = (l: UnlinkedLineCandidate & { description: string }) => l.productId ?? (isDeletedProductLine(l) ? `deleted:${l.description}` : null)
  for (const o of list) {
    const split = orderSplit(o)
    const orderFacts = refundOrderFacts(o)
    const keyByLineId = new Map(o.lines.map((l) => [l.id, lineKey(l)]))
    for (const [lineIndex, l] of o.lines.entries()) {
      const key = lineKey(l)
      if (!key || isGiftCardLine(l)) continue
      const label = lineLabel(l)
      const row = topProductRow(key, label.sku, label.name)
      row.netRevenue += Number(split.lineGoods[lineIndex])
      row.qtySold += Number(l.qty)
      row.totalCogs += Number(l.cogsBase ?? 0) + estimatedLineCost(estimates, o.id, l.id)
    }
    // o3d-iigc round 5. `netRevenue` above is a sum of ex-VAT line totals, so only a NET-basis
    // credit is the same unit. A GROSS one carries its whole VAT; an unstamped one cannot be placed
    // at all. Neither is converted — on a mixed-rate order the rate that produced the gross figure
    // is not recoverable — so both are bucketed beside the figure and the row is flagged.
    //
    // A refund line for a product with NO sales line in this period creates its own row rather than
    // being dropped: dropping it would silently restore the blindness for exactly the product whose
    // whole period was credited back, and a product that is all returns is precisely what a
    // best-sellers list must not rank on gross sales alone.
    for (const refund of o.refunds) {
      // The whole refund is converted first, then attributed line by line.
      const allocation = allocateRefund(refund, orderFacts)
      const rest = unattributedRefund(allocation.rest)
      if (rest) {
        for (const key of unattributedRefundReach(o.lines, lineKey).keys) {
          const row = topProductRow(key, '', '')
          row.refundsUnattributed += Number(rest.value)
          row.refundsUnattributedPositive += Math.max(Number(rest.value), 0)
          row.refundBasisComplete = false
        }
      }
      for (const [refundLineIndex, rl] of refund.lines.entries()) {
        const key = rl.productId ?? (rl.salesOrderLineId ? keyByLineId.get(rl.salesOrderLineId) ?? null : null)
        if (!key || isGiftCardRefundLine(rl, orderFacts)) continue
        const row = topProductRow(key, '', '')
        row.qtyRefunded += Number(rl.qty)
        const share = allocation.lines[refundLineIndex]!
        // Shipping, duty or a fee refunded against a product line's id is not this product's revenue.
        if (share.part !== 'goods' || (share.amount.isZero() && share.unconverted.isZero())) continue
        const converted = share.unconverted.isZero()
        const value = converted ? share.amount : share.unconverted
        const amount = Number(value)
        const placement = refundLineBucket(converted ? 'NET' : refund.totalsBasis, value)
        const positive = Math.max(amount, 0)
        if (placement.bucket === 'net') { row.refundsNetBasis += amount; row.netRevenue -= amount }
        else if (placement.bucket === 'gross') { row.refundsGrossBasis += amount; row.refundsGrossBasisPositive += positive }
        else { row.refundsUnknownBasis += amount; row.refundsUnknownBasisPositive += positive }
        if (!placement.placeableOnNetBasis) row.refundBasisComplete = false
      }
    }
  }
  return Array.from(productMap.values())
    .map((p) => {
      // Classified from the UNROUNDED figures: the classification is about which side of the
      // published number the truth lies on, and the figure is then rounded toward that side.
      // o3d-7jfq: and from the INTERVAL, not from `refundsGrossBasis + refundsUnknownBasis` — a
      // product credited +120 on the gross basis and −120 on it again summed to zero, and a `≤` came
      // out of a figure that may be 120 above the published one. The list is RANKED on that figure,
      // so the false claim reached the ordering too.
      const unplaced = linearFigureBoundFromUnplacedCredit([
        { total: p.refundsGrossBasis, positive: p.refundsGrossBasisPositive },
        { total: p.refundsUnknownBasis, positive: p.refundsUnknownBasisPositive },
        { total: p.refundsUnattributed, positive: p.refundsUnattributedPositive },
      ])
      const netRevenueBound = netLinearFigureBound({ basisComplete: p.refundBasisComplete, unplaced })
      const marginPctBound = marginFigureBound({
        netRevenue: p.netRevenue, cogs: p.totalCogs,
        unplaced,
        basisComplete: p.refundBasisComplete,
      })
      return {
        ...p,
        netRevenueBound,
        marginPctBound,
        netQty: Math.round((p.qtySold - p.qtyRefunded) * 1000) / 1000,
        netRevenue: money(p.netRevenue, netRevenueBound),
        refundsNetBasis: r2(p.refundsNetBasis),
        refundsGrossBasis: r2(p.refundsGrossBasis),
        refundsUnknownBasis: r2(p.refundsUnknownBasis),
        refundsUnattributed: r2(p.refundsUnattributed),
        marginPct: marginPctOf(p.netRevenue, p.totalCogs, marginPctBound),
      }
    })
  }
  const topProductsCosted = new Map(buildTopProducts(costedOf(currentOrders)).map((p) => [p.productId, p]))
  const topProducts = buildTopProducts(currentOrders)
    .map((p) => {
      // The margin comes from the cost-on-record set; a product sold ONLY through historical orders has no cost basis, so it shows no margin.
      const costed = topProductsCosted.get(p.productId)
      return { ...p, marginPct: costed?.marginPct ?? 0, marginPctBound: costed?.marginPctBound ?? ('exact' as DerivedFigureBound) }
    })
    .sort((a, b) => b.netRevenue - a.netRevenue)
    .slice(0, 10)

  // ---------------------------------------------------------------------------
  // Incoming POs
  // ---------------------------------------------------------------------------
  const incomingPOs: IncomingPO[] = incomingPOData.map((po) => ({
    id: po.id,
    reference: po.reference,
    supplierName: po.supplier.name,
    totalBase: Number(po.totalBase),
    status: po.status,
    expectedDelivery: po.expectedDelivery?.toISOString() ?? null,
    createdAt: po.createdAt.toISOString(),
    lineCount: po.lines.length,
  }))

  // ---------------------------------------------------------------------------
  // Recent orders
  // ---------------------------------------------------------------------------
  const recentOrders: RecentOrder[] = allRecent.map((o) => ({
    id: o.id,
    orderNumber: getSalesOrderReference(o),
    customerName: o.customerName ?? '—',
    totalBase: Number(o.totalBase),
    status: o.status,
    createdAt: orderDate(o).toISOString(),
  }))

  // Period labels
  const periodLabels: Record<Period, string> = {
    today: 'Today', this_week: 'This Week', this_month: 'This Month', this_quarter: 'This Quarter',
    this_year: 'This Year', this_fy: 'Financial Year', last_7d: 'Last 7 Days', last_30d: 'Last 30 Days',
    last_90d: 'Last 90 Days', last_365d: 'Last 365 Days',
    custom: `${formatDateTime(periodFrom, { dateStyle: 'short' }, tz)} – ${formatDateTime(periodTo, { dateStyle: 'short' }, tz)}`,
  }
  const compLabels: Record<CompareMode, string> = {
    previous_period: 'Previous Period', previous_year: 'Previous Year', previous_fy: 'Previous FY',
  }

  // Refunded money on no line, over the period's orders: in no product row, so the Best Sellers list states it.
  const unattributed = { net: 0, unconverted: 0 }
  for (const o of currentOrders) {
    const facts = refundOrderFacts(o)
    for (const refund of o.refunds) {
      const rest = unattributedRefund(allocateRefund(refund, facts).rest)
      if (rest) unattributed[rest.converted ? 'net' : 'unconverted'] += Number(rest.value)
    }
  }
  const topProductsUnattributed = { net: r2(unattributed.net), unconverted: r2(unattributed.unconverted) }

  const safeTopProducts = topProducts.map(projectTopProduct) as TopProduct[]
  const visible = costFiguresVisible ? { kpi, chartData, topProducts: safeTopProducts } : redactDashboardCostFigures({ kpi, chartData, topProducts: safeTopProducts })
  // Purchase order values are supplier-cost figures too: withheld (0) with the other cost figures, and the page draws no amount for them.
  if (!costFiguresVisible) visible.kpi = { ...visible.kpi, openPOValue: 0 }
  const shownIncomingPOs = costFiguresVisible ? incomingPOs : incomingPOs.map((po) => ({ ...po, totalBase: 0 }))
  return { ...visible, topProductsUnattributed, recentOrders, incomingPOs: shownIncomingPOs, periodLabel: periodLabels[period], compLabel: compLabels[compareMode], costFiguresVisible }
}
