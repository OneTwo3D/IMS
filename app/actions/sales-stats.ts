'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { loadBundleAvailability } from '@/lib/products/bundle-availability'
import { requirePermission } from '@/lib/auth/server'
import { assertOverviewAnalyticsAccess } from '@/lib/security/overview-analytics-access'
import { logActivity } from '@/lib/activity-log'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { REFUND_TURNOVER_SELECT, type TurnoverBound } from '@/lib/domain/sales/customer-turnover'
import { receivableBalance } from '@/lib/domain/sales/receivable-balance'
import { INVOICED_ORDER_WHERE, invoicedInPeriodWhere, invoicedPeriodDate, invoicedPeriodDateIsApproximate } from '@/lib/domain/sales/invoiced-revenue-basis'
import { orderDate, orderDateClause, refundDate, refundDateClause, type DateRange } from '@/lib/domain/sales/order-period'
import { isDeletedProductLine, isFeeLine, isGiftCardLine, isGiftCardOnlyOrder, isGiftCardRefundLine, lineLabel, orderSplit, refundOrderFacts, allocateRefund, unattributedRefund, withoutGiftCardLines } from '@/lib/domain/sales/order-figures'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { normalizeLineDiscountBase } from '@/lib/sales-currency'
import { HISTORICAL_ORDER_MARKER_SELECT, ordersWithCostOnRecord } from '@/lib/analytics/historical-orders'
import { loadOwedDespatchOrderIds } from '@/lib/analytics/historical-orders-server'
import { countCostEstimates, estimatedLineCost, hasUnknownCost } from '@/lib/analytics/unshipped-cost'
import { loadUnshippedCostEstimates } from '@/lib/analytics/unshipped-cost-server'
import { marginFigureBound, netLinearFigureBound, netOfRefunds, refundLineBucket, refundPctOfSale, refundTotalsBasis, type DerivedFigureBound, type RefundSetBasis, type RefundTotalsBasis } from '@/lib/domain/sales/refund-basis-analytics'
import { roundScaledForBound } from '@/lib/domain/sales/derived-figure-bound'
import { linearFigureBoundFromUnplacedCredit } from '@/lib/domain/sales/derived-figure-bound'
import { isFullyPaid, shortfallNow } from '@/lib/domain/sales/paid-state'
import { loadQuarantineQtyByProduct, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

// ---------------------------------------------------------------------------
// Products tab (line-level)
// ---------------------------------------------------------------------------

export type SalesStatRow = {
  productId: string
  sku: string
  name: string
  type: string
  stockUnit: string
  barcode: string | null
  mpn: string | null
  lifecycleStatus: ProductLifecycleStatus
  currentStock: number
  reservedQty: number
  availableStock: number
  customerName: string | null
  salesRep: string | null
  qtySold: number
  qtyRefunded: number
  netQty: number
  grossRevenue: number
  /**
   * NET-basis refund value only. o3d-iigc: `grossRevenue`/`netRevenue` are built from ex-VAT line
   * totals, so a GROSS or unstamped credit is not the same unit and is bucketed below instead.
   */
  refunds: number
  discounts: number
  /** Refund value recorded on the GROSS basis — reported, NOT subtracted from `netRevenue`. */
  refundsGrossBasis: number
  /** Refund value with no proven basis — reported, NOT subtracted from `netRevenue`. */
  refundsUnknownBasis: number
  /**
   * False when this product carried refund value that could not be placed on the net basis.
   *
   * o3d-7jfq: THIS FLAG IS NOT A BOUND, AND A CONSUMER MAY NOT TURN IT INTO ONE. It says credit was
   * left unsubtracted; it does not say which SIDE of the published figure the truth is on. Where
   * two opposite credits were left unsubtracted the figure can be too LOW, and `≤` is then a false
   * claim. `netRevenueBound` is the verdict; this stays because the columns beside it are what the
   * reader is being pointed at.
   */
  refundBasisComplete: boolean
  /**
   * WHICH RELATION `netRevenue`, `grossProfit` and `avgOrderValue` bear to the true figures — all
   * three, because all three are `netRevenue - k` for a basis-independent non-negative k and move
   * with it one for one.
   *
   * PUBLISHED BY THE PRODUCER, not derived downstream. Deriving it needs the unsubtracted credit's
   * INTERVAL, and the interval only exists while the individual credit entries do — which is here,
   * in the loop below, and nowhere after it. The two published bucket columns are signed sums; a
   * consumer that adds them gets the cancellation this field exists to prevent, and gets it from
   * ROUNDED numbers on top (the round-5 finding). Consumers read this.
   */
  netRevenueBound: DerivedFigureBound
  netRevenue: number
  /**
   * COGS, profit and margin are taken over the orders whose cost is on record: historical orders (completed before the opening stock
   * count, no cost booked, see lib/analytics/historical-orders.ts) are left out of them, and only of them.
   */
  cogs: number
  /** The net revenue of the orders `cogs`, `grossProfit` and `marginPct` are taken over. */
  profitNetRevenue: number
  grossProfit: number
  /** As netRevenueBound, for grossProfit, which is taken over a smaller set of orders. */
  grossProfitBound: DerivedFigureBound
  marginPct: number
  /**
   * o3d-iigc round 4: margin is a RATIO, and an unsubtracted credit moves its numerator and its
   * denominator together, so `refundBasisComplete === false` does NOT make it an upper bound the way
   * it does the three figures above. Classified by marginFigureBound; 'indeterminate' means the
   * figure stands but the direction of its error does not. Never marked from refundBasisComplete.
   */
  marginPctBound: DerivedFigureBound
  orderCount: number
  avgOrderValue: number
  salesPrice: number | null
  weight: number | null
}

export type SalesStatSummary = {
  totalOrders: number
  totalGrossRevenue: number
  totalDiscounts: number
  /** NET-basis refunds only — see SalesStatRow.refunds. */
  totalRefunds: number
  totalRefundsGrossBasis: number
  totalRefundsUnknownBasis: number
  /**
   * False when ANY row's refunds could not all be placed on the net basis. As on the row, this is
   * the EXISTENCE of unplaced credit and not a relation: read `netRevenueBound` for that (o3d-7jfq).
   */
  refundBasisComplete: boolean
  /** As SalesStatRow.netRevenueBound, for totalNetRevenue / totalGrossProfit / avgOrderValue. */
  netRevenueBound: DerivedFigureBound
  totalNetRevenue: number
  totalCogs: number
  /** The net revenue of the orders totalCogs, totalGrossProfit and avgMarginPct are taken over. */
  profitNetRevenue: number
  totalGrossProfit: number
  /** As netRevenueBound, for totalGrossProfit. */
  grossProfitBound: DerivedFigureBound
  /** Orders in the period that COGS, profit and margin leave out (historical, no cost recorded). */
  profitExcludedOrders: number
  /** Orders whose COGS, profit and margin include an estimated cost for units not shipped yet. */
  estimatedCostOrders: number
  /** Orders left out of COGS, profit and margin because a unit still to ship has no cost on record. */
  unknownCostOrders: number
  avgMarginPct: number
  /** As SalesStatRow.marginPctBound, for the whole-period Avg Margin figure. */
  avgMarginPctBound: DerivedFigureBound
  avgOrderValue: number
  totalQtySold: number
  /** Duty and fees charged to customers on the period's orders: not sales, and in no figure above. */
  totalDutyAndFees: number
  /** Gift cards sold: not sales. */
  totalGiftCards: number
  /** Refunded money on no refund line (order-figures.ts): in no product row, so the totals are not exact. Excluding VAT. */
  unattributedRefunds: number
  /** As `unattributedRefunds`, for what stored figures cannot convert: on the basis it was recorded on. */
  unattributedRefundsUnconverted: number
}

/** The picked days as a database date range; null when neither is picked. */
function dateRange(dateFrom?: string, dateTo?: string): DateRange | null {
  const range: DateRange = {}
  if (dateFrom) range.gte = new Date(dateFrom)
  if (dateTo) range.lte = new Date(dateTo + 'T23:59:59')
  return dateFrom || dateTo ? range : null
}

export async function getProductSalesStats(dateFrom?: string, dateTo?: string): Promise<{ rows: SalesStatRow[]; summary: SalesStatSummary }> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const dateFilter = dateRange(dateFrom, dateTo)

  const invoicedOrders = await db.salesOrder.findMany({
    where: {
      // Invoiced revenue basis, shared with the dashboard, Sales Analytics and AR Aging.
      ...INVOICED_ORDER_WHERE,
      ...(dateFilter ? { AND: [orderDateClause(dateFilter)] } : {}),
    },
    select: {
      id: true, refundStatus: true, totalBase: true, taxBase: true, shippingBase: true, storeCreditForeign: true, storeCreditAssessment: true, discountAmount: true, fxRateToBase: true, pricesIncludeVat: true, taxRatePercent: true, customerName: true, salesRep: true,
      ...HISTORICAL_ORDER_MARKER_SELECT,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { select: { id: true, productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, qty: true, totalBase: true, discountAmount: true, cogsBase: true, taxRate: { select: { rate: true } } } },
      // o3d-iigc: the basis was not even fetched before, so the report could not have respected it.
      refunds: { where: { deletedAt: null }, select: { totalsBasis: true, totalBase: true, totalForeign: true, lines: { select: { productId: true, qty: true, totalBase: true, totalForeign: true, salesOrderLineId: true, lineKind: true, chargedTaxForeign: true, postedTaxRate: true } } } },
    },
  })

  // An order of gift cards only is not a sales order: it adds to the duty, fees and gift card amounts and to nothing else.
  const allOrders = invoicedOrders.filter((order) => !isGiftCardOnlyOrder(order))
  const cardOnlySplits = invoicedOrders.filter(isGiftCardOnlyOrder).map((order) => orderSplit(order))
  const giftCardsSold = invoicedOrders.reduce((sum, order) => sum + Number(orderSplit(order).giftCards), 0)

  const products = await db.product.findMany({
    select: { id: true, sku: true, name: true, type: true, stockUnit: true, barcode: true, mpn: true, weight: true, salesPriceBase: true, lifecycleStatus: true,
      stockLevels: { select: { quantity: true, reservedQty: true } } },
  })
  const productInfo = new Map(products.map((p) => [p.id, p]))
  // Switch return_condition_check_enabled: quarantine stock is on hand but not available (an empty map with the switch off).
  const quarantineByProduct = await loadQuarantineQtyByProduct(db, await readReturnConditionCheckEnabled(db), null)
  // A bundle (KIT) holds no stock of its own: Qty Available is the whole bundles its parts allow. On Hand and Allocated stay its own.
  const bundleStock = await loadBundleAvailability(db, products.filter((p) => p.type === 'KIT').map((p) => p.id))
  const owedDespatches = await loadOwedDespatchOrderIds()
  const withCost = ordersWithCostOnRecord(allOrders, owedDespatches)
  // Units not shipped yet are costed at today's unit cost (lib/analytics/unshipped-cost.ts).
  const estimates = await loadUnshippedCostEstimates(withCost.map(withoutGiftCardLines))
  /**
   * Every figure of the report over ONE order list. Run over every order for revenue, quantities and counts, and again over the orders whose cost
   * is on record for COGS, profit and margin. A historical order (completed before the opening stock count, no cost booked) would otherwise
   * count as revenue at zero cost.
   */
  function buildStats(orders: typeof allOrders): { rows: SalesStatRow[]; summary: SalesStatSummary } {
  const productMap = new Map<string, SalesStatRow>()
  /**
   * o3d-7jfq: `Σ max(entry, 0)` for the two buckets a NET figure cannot place, recorded HERE
   * because the refund loop below is the last place the individual entries exist. The published
   * bucket columns are signed sums, and two opposite gross credits sum to a zero that reads as
   * "this figure cannot move". Kept beside the row rather than on it: the row is the PUBLISHED
   * shape, and what a consumer needs from this is the verdict, not the parts.
   */
  const unplacedPositive = new Map<string, { gross: number; unknown: number }>()
  const positiveParts = (productId: string) => {
    const existing = unplacedPositive.get(productId)
    if (existing) return existing
    const created = { gross: 0, unknown: 0 }
    unplacedPositive.set(productId, created)
    return created
  }

  let dutyAndFees = 0
  // Refunded money on no line: `total` and `positive` are the interval's endpoints, as for the unplaced buckets above.
  const unattributed = { net: 0, unconverted: 0, total: 0, positive: 0 }
  const possiblyUnattributed = new Map<string, { total: number; positive: number }>()
  for (const order of orders) {
    // Goods sales excluding VAT after every discount, the order's own included (order-figures.ts).
    const split = orderSplit(order)
    dutyAndFees += Number(split.fees)
    // A goods line whose shop product is gone has no product id: its row is keyed by name and labelled "Deleted product".
    const rowKey = (line: { productId: string | null; sku: string | null; description: string }) =>
      line.productId ?? (isDeletedProductLine(line) ? `deleted:${line.description}` : null)
    const keyByLineId = new Map(order.lines.map((line) => [line.id, rowKey(line)]))
    const orderFacts = refundOrderFacts(order)
    for (const [lineIndex, line] of order.lines.entries()) {
      const pid = rowKey(line)
      if (!pid || isGiftCardLine(line)) continue
      const info = productInfo.get(pid)
      const label = lineLabel(line)
      if (!productMap.has(pid)) {
        productMap.set(pid, {
          productId: pid, sku: info?.sku ?? label.sku, name: info?.name ?? label.name,
          type: info?.type ?? 'SIMPLE', stockUnit: info?.stockUnit ?? 'pcs', barcode: info?.barcode ?? null,
          mpn: info?.mpn ?? null,
          lifecycleStatus: info?.lifecycleStatus ?? 'ACTIVE',
          currentStock: info?.stockLevels.reduce((s, sl) => s + Number(sl.quantity), 0) ?? 0,
          reservedQty: info?.stockLevels.reduce((s, sl) => s + Number(sl.reservedQty), 0) ?? 0,
          availableStock: info?.type === 'KIT' ? bundleStock.get(pid)?.available ?? 0 : info ? info.stockLevels.reduce((s, sl) => s + Number(sl.quantity) - Number(sl.reservedQty), 0) - (quarantineByProduct.get(pid)?.toNumber() ?? 0) : 0,
          customerName: order.customerName, salesRep: order.salesRep,
          salesPrice: info?.salesPriceBase ? Number(info.salesPriceBase) : null,
          weight: info?.weight ? Number(info.weight) : null,
          qtySold: 0, qtyRefunded: 0, netQty: 0, grossRevenue: 0, discounts: 0, refunds: 0,
          refundsGrossBasis: 0, refundsUnknownBasis: 0, refundBasisComplete: true, netRevenueBound: 'exact',
          netRevenue: 0, cogs: 0, profitNetRevenue: 0, grossProfit: 0, grossProfitBound: 'exact', marginPct: 0, marginPctBound: 'exact', orderCount: 0, avgOrderValue: 0,
        })
      }
      const row = productMap.get(pid)!
      const lineDiscountBase = normalizeLineDiscountBase(order, line.discountAmount, line.taxRate?.rate)
      row.qtySold += Number(line.qty)
      const goods = Number(split.lineGoods[lineIndex])
      const discount = lineDiscountBase + (Number(line.totalBase) - goods)
      row.grossRevenue += goods + discount
      row.discounts += discount
      row.cogs += Number(line.cogsBase ?? 0) + estimatedLineCost(estimates, order.id, line.id)
      row.orderCount++
    }
    // o3d-iigc: `grossRevenue` above is built from ex-VAT line totals, so `netRevenue` is a NET
    // figure and only a NET-basis refund is the same unit. A GROSS credit carries its whole VAT and
    // would over-subtract; an unstamped one cannot be placed at all. Neither is CONVERTED — on a
    // mixed-rate order the rate that produced the gross figure is not recoverable — so both are
    // bucketed beside the figure and the row is flagged, which makes `netRevenue` an upper bound
    // rather than a number wrong in an undisclosed direction. Quantity is basis-independent, so
    // qtyRefunded keeps netting off EVERY refund line.
    for (const refund of order.refunds) {
      // The whole refund is converted first, then attributed line by line.
      const allocation = allocateRefund(refund, orderFacts)
      const rest = unattributedRefund(allocation.rest)
      if (rest) {
        const value = Number(rest.value)
        const positive = Math.max(value, 0)
        unattributed[rest.converted ? 'net' : 'unconverted'] += value
        unattributed.total += value
        unattributed.positive += positive
        // It could belong to any product of the refund's goods lines, or of the order where the refund has none.
        const keyOf = (rl: (typeof refund.lines)[number]) => rl.productId ?? (rl.salesOrderLineId ? keyByLineId.get(rl.salesOrderLineId) ?? null : null)
        const ofLines = refund.lines.flatMap((rl, i) => (allocation.lines[i]!.part === 'goods' && keyOf(rl) ? [keyOf(rl)!] : []))
        const ofOrder = order.lines.flatMap((line) => (rowKey(line) && !isGiftCardLine(line) ? [rowKey(line)!] : []))
        for (const key of new Set(ofLines.length > 0 ? ofLines : ofOrder)) {
          const possible = possiblyUnattributed.get(key) ?? { total: 0, positive: 0 }
          possiblyUnattributed.set(key, { total: possible.total + value, positive: possible.positive + positive })
        }
      }
      for (const [refundLineIndex, rl] of refund.lines.entries()) {
        const key = rl.productId ?? (rl.salesOrderLineId ? keyByLineId.get(rl.salesOrderLineId) ?? null : null)
        if (!key || isGiftCardRefundLine(rl, orderFacts)) continue
        const row = productMap.get(key)
        if (!row) continue
        row.qtyRefunded += Number(rl.qty)
        const share = allocation.lines[refundLineIndex]!
        // Shipping, duty or a fee is not this product's revenue.
        if (share.part !== 'goods' || (share.amount.isZero() && share.unconverted.isZero())) continue
        const converted = share.unconverted.isZero()
        const value = converted ? share.amount : share.unconverted
        const amount = Number(value)
        const placement = refundLineBucket(converted ? 'NET' : refund.totalsBasis, value)
        const positive = Math.max(amount, 0)
        if (placement.bucket === 'net') row.refunds += amount
        else if (placement.bucket === 'gross') { row.refundsGrossBasis += amount; positiveParts(key).gross += positive }
        else { row.refundsUnknownBasis += amount; positiveParts(key).unknown += positive }
        if (!placement.placeableOnNetBasis) row.refundBasisComplete = false
      }
    }
  }

  const rows: SalesStatRow[] = []
  /**
   * o3d-iigc round 5 (Codex finding 2): THE PERIOD TOTALS ARE ACCUMULATED BEFORE THE ROWS ARE
   * ROUNDED, and the period margin and its bound are both computed from these.
   *
   * They used to be re-summed from the ROUNDED row fields, which put the published summary margin
   * and marginFigureBound's model of it on different numbers — and the helper's whole case analysis
   * is about which side of the published figure the truth lies on. Worked, on one product with
   * 0.016 of revenue, 0.025 of COGS and 0.014 of UNKNOWN-basis credit: rounding each row field
   * first gives revenue 0.02, COGS 0.03, unplaced credit 0.01, so the summary published -50% and
   * case 3 (0.02 - 0.01 > 0) marked it `≤`. Place that credit on the net basis and revenue is 0.002,
   * which rounds to 0.00, so the report's own `> 0` guard publishes 0% — AND 0% IS NOT AT MOST -50%.
   * The `≤` was a false claim produced entirely by rounding twice.
   *
   * Summing unrounded and rounding once is also simply the module's stated rule ("rounding happens
   * once, in the caller-facing figure, never on the intermediate sums").
   */
  const period = {
    grossRevenue: 0, discounts: 0, refunds: 0, refundsGrossBasis: 0, refundsUnknownBasis: 0,
    // The interval's other endpoint for the whole period, summed over the same ENTRIES the rows
    // summed — not over the rows' signed totals, which have already cancelled (o3d-7jfq).
    refundsGrossBasisPositive: 0, refundsUnknownBasisPositive: 0,
    netRevenue: 0, cogs: 0, grossProfit: 0, netQty: 0, refundBasisComplete: true,
  }
  for (const row of productMap.values()) {
    row.netQty = row.qtySold - row.qtyRefunded
    row.netRevenue = row.grossRevenue - row.discounts - row.refunds
    row.grossProfit = row.netRevenue - row.cogs
    row.marginPct = row.netRevenue > 0 ? (row.grossProfit / row.netRevenue) * 100 : 0
    row.avgOrderValue = row.orderCount > 0 ? row.netRevenue / row.orderCount : 0
    // Classified from the UNROUNDED figures, before the roundings below, because the classification
    // is about which side of the published number the truth lies on, not about its last penny.
    //
    // o3d-7jfq: and from the INTERVAL, not from `refundsGrossBasis + refundsUnknownBasis`. That sum
    // is zero for a product credited +120 on the gross basis and −120 on it again, and zero is not
    // negative, so both classifiers answered `upper` — a printed "at most" about a figure that can
    // sit 120 either side of the published one.
    const rowParts = unplacedPositive.get(row.productId) ?? { gross: 0, unknown: 0 }
    const possible = possiblyUnattributed.get(row.productId)
    if (possible) row.refundBasisComplete = false
    const rowUnplaced = linearFigureBoundFromUnplacedCredit([
      { total: row.refundsGrossBasis, positive: rowParts.gross },
      { total: row.refundsUnknownBasis, positive: rowParts.unknown },
      ...(possible ? [possible] : []),
    ])
    row.marginPctBound = marginFigureBound({
      netRevenue: row.netRevenue,
      cogs: row.cogs,
      unplaced: rowUnplaced,
      basisComplete: row.refundBasisComplete,
    })
    // One verdict for the three figures that move with net revenue one for one. Published so no
    // consumer has to re-derive it — and so none of them can re-derive it wrongly.
    row.netRevenueBound = netLinearFigureBound({ basisComplete: row.refundBasisComplete, unplaced: rowUnplaced })
    period.grossRevenue += row.grossRevenue; period.discounts += row.discounts
    period.refunds += row.refunds; period.refundsGrossBasis += row.refundsGrossBasis
    period.refundsUnknownBasis += row.refundsUnknownBasis
    period.refundsGrossBasisPositive += rowParts.gross
    period.refundsUnknownBasisPositive += rowParts.unknown
    period.netRevenue += row.netRevenue; period.cogs += row.cogs; period.grossProfit += row.grossProfit
    period.netQty += row.netQty
    if (!row.refundBasisComplete) period.refundBasisComplete = false
    row.grossRevenue = Math.round(row.grossRevenue * 100) / 100; row.discounts = Math.round(row.discounts * 100) / 100
    // A marked figure is rounded toward its mark (`≤` up, `≥` down); an unmarked one to nearest.
    row.refunds = Math.round(row.refunds * 100) / 100; row.netRevenue = roundScaledForBound(row.netRevenue * 100, 100, row.netRevenueBound)
    row.refundsGrossBasis = Math.round(row.refundsGrossBasis * 100) / 100
    row.refundsUnknownBasis = Math.round(row.refundsUnknownBasis * 100) / 100
    // Profit is published under this pass's linear verdict (see the costed merge below).
    row.cogs = Math.round(row.cogs * 100) / 100; row.grossProfit = roundScaledForBound(row.grossProfit * 100, 100, row.netRevenueBound)
    row.marginPct = roundScaledForBound(row.marginPct * 10, 10, row.marginPctBound); row.avgOrderValue = roundScaledForBound(row.avgOrderValue * 100, 100, row.netRevenueBound)
    rows.push(row)
  }
  rows.sort((a, b) => b.netRevenue - a.netRevenue)

  if (unattributed.positive !== 0 || unattributed.total !== 0) period.refundBasisComplete = false
  const m2 = (v: number) => Math.round(v * 100) / 100
  const summary: SalesStatSummary = {
    totalOrders: orders.length, totalGrossRevenue: m2(period.grossRevenue),
    totalDiscounts: m2(period.discounts), totalRefunds: m2(period.refunds),
    totalRefundsGrossBasis: m2(period.refundsGrossBasis),
    totalRefundsUnknownBasis: m2(period.refundsUnknownBasis),
    refundBasisComplete: period.refundBasisComplete,
    netRevenueBound: 'exact',
    totalNetRevenue: 0, totalCogs: m2(period.cogs),
    totalGrossProfit: 0, profitNetRevenue: m2(period.netRevenue), grossProfitBound: 'exact', profitExcludedOrders: 0, estimatedCostOrders: 0, unknownCostOrders: 0, avgMarginPct: 0, avgMarginPctBound: 'exact', avgOrderValue: 0,
    // Quantity is left unrounded exactly as it was: it may carry fractional units, and rounding it
    // to two places here would be a change this finding did not call for.
    totalQtySold: period.netQty,
    totalDutyAndFees: m2(dutyAndFees + cardOnlySplits.reduce((sum, split) => sum + Number(split.fees), 0)),
    totalGiftCards: m2(giftCardsSold),
    unattributedRefunds: m2(unattributed.net),
    unattributedRefundsUnconverted: m2(unattributed.unconverted),
  }
  // The whole-period margin is the same ratio over the same two quantities, so it is classified the
  // same way — from the period's own COGS and its own unplaced credit, NOT by OR-ing the rows'
  // verdicts: a row whose margin is indeterminate can sit inside a period whose margin is a sound
  // upper bound, and the reverse.
  const periodUnplaced = linearFigureBoundFromUnplacedCredit([
    { total: period.refundsGrossBasis, positive: period.refundsGrossBasisPositive },
    { total: period.refundsUnknownBasis, positive: period.refundsUnknownBasisPositive },
    { total: unattributed.total, positive: unattributed.positive },
  ])
  summary.avgMarginPctBound = marginFigureBound({
    netRevenue: period.netRevenue,
    cogs: period.cogs,
    unplaced: periodUnplaced,
    basisComplete: period.refundBasisComplete,
  })
  // The period's three linear figures, from the period's OWN interval — not by OR-ing the rows'
  // verdicts, for the reason stated just above about the ratio.
  summary.netRevenueBound = netLinearFigureBound({ basisComplete: period.refundBasisComplete, unplaced: periodUnplaced })
  // Each marked figure is rounded once, from the UNROUNDED period figures, toward its own mark.
  summary.totalNetRevenue = roundScaledForBound(period.netRevenue * 100, 100, summary.netRevenueBound)
  summary.totalGrossProfit = roundScaledForBound(period.grossProfit * 100, 100, summary.netRevenueBound)
  summary.avgMarginPct = period.netRevenue > 0 ? roundScaledForBound((period.grossProfit / period.netRevenue) * 1000, 10, summary.avgMarginPctBound) : 0
  summary.avgOrderValue = summary.totalOrders > 0 ? roundScaledForBound((period.netRevenue / summary.totalOrders) * 100, 100, summary.netRevenueBound) : 0
  return { rows, summary }
  }
  const full = buildStats(allOrders)
  const costedOrders = withCost.filter((order) => !hasUnknownCost(estimates, order.id))
  const costed = buildStats(costedOrders)
  const costedByProduct = new Map(costed.rows.map((r) => [r.productId, r]))
  for (const row of full.rows) {
    const c = costedByProduct.get(row.productId)
    row.cogs = c?.cogs ?? 0
    row.profitNetRevenue = c?.netRevenue ?? 0
    row.grossProfit = c?.grossProfit ?? 0
    row.grossProfitBound = c?.netRevenueBound ?? 'exact'
    row.marginPct = c?.marginPct ?? 0
    row.marginPctBound = c?.marginPctBound ?? 'exact'
  }
  full.summary.totalCogs = costed.summary.totalCogs
  full.summary.profitNetRevenue = costed.summary.totalNetRevenue
  full.summary.totalGrossProfit = costed.summary.totalGrossProfit
  full.summary.grossProfitBound = costed.summary.netRevenueBound
  full.summary.avgMarginPct = costed.summary.avgMarginPct
  full.summary.avgMarginPctBound = costed.summary.avgMarginPctBound
  full.summary.profitExcludedOrders = allOrders.length - withCost.length
  const counts = countCostEstimates(estimates, withCost)
  full.summary.estimatedCostOrders = counts.estimated
  full.summary.unknownCostOrders = counts.unknown
  return full
}

// ---------------------------------------------------------------------------
// Shipments (line-level)
// ---------------------------------------------------------------------------

export type ShipmentRow = {
  orderId: string
  orderNumber: string
  shipmentNumber: string | null
  sku: string
  productName: string
  productId: string | null
  barcode: string | null
  mpn: string | null
  customerName: string
  salesRep: string | null
  shippedAt: string
  shippingService: string | null
  trackingNumber: string | null
  warehouse: string | null
  qty: number
  totalBase: number
}

export async function getShipments(dateFrom?: string, dateTo?: string): Promise<ShipmentRow[]> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const dateFilter: Record<string, unknown> = {}
  if (dateFrom) dateFilter.gte = new Date(dateFrom)
  if (dateTo) dateFilter.lte = new Date(dateTo + 'T23:59:59')

  const orders = await db.salesOrder.findMany({
    where: { shippedAt: { not: null, ...(Object.keys(dateFilter).length ? dateFilter : {}) } },
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, customerName: true, salesRep: true, shippedAt: true,
      trackingNumber: true, shippingService: true, shipFromWarehouse: { select: { code: true } },
      lines: { select: { productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, qty: true, totalBase: true, product: { select: { barcode: true, mpn: true } } } },
    },
    orderBy: { shippedAt: 'desc' },
  })

  const rows: ShipmentRow[] = []
  for (const o of orders) {
    for (const l of o.lines) {
      // Duty, fee and gift card lines are not goods.
      if (isFeeLine(l) || isGiftCardLine(l)) continue
      const label = lineLabel(l)
      rows.push({
        orderId: o.id, orderNumber: getSalesOrderReference(o),
        shipmentNumber: o.trackingNumber, sku: label.sku, productName: label.name,
        productId: l.productId, barcode: l.product?.barcode ?? null, mpn: l.product?.mpn ?? null,
        customerName: o.customerName ?? '—', salesRep: o.salesRep,
        shippedAt: o.shippedAt!.toISOString(), shippingService: o.shippingService,
        trackingNumber: o.trackingNumber, warehouse: o.shipFromWarehouse?.code ?? null,
        qty: Number(l.qty), totalBase: Number(l.totalBase),
      })
    }
  }
  return rows
}

// ---------------------------------------------------------------------------
// Details (line-level order details)
// ---------------------------------------------------------------------------

export type DetailRow = {
  orderId: string
  orderNumber: string
  productId: string | null
  sku: string
  productName: string
  barcode: string | null
  mpn: string | null
  type: string | null
  customerName: string
  customerEmail: string | null
  salesRep: string | null
  status: string
  qty: number
  totalBase: number
  createdAt: string
}

export async function getDetails(dateFrom?: string, dateTo?: string): Promise<DetailRow[]> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const dateFilter = dateRange(dateFrom, dateTo)

  const orders = await db.salesOrder.findMany({
    // Invoiced sales details: the same basis as every revenue figure, so drafts, cancelled and un-invoiced orders are not listed.
    where: { ...INVOICED_ORDER_WHERE, ...(dateFilter ? { AND: [orderDateClause(dateFilter)] } : {}) },
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, status: true, customerName: true, customerEmail: true, salesRep: true, createdAt: true, externalCreatedAt: true,
      lines: { select: { productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, qty: true, totalBase: true, product: { select: { barcode: true, mpn: true, type: true } } } },
    },
    orderBy: { createdAt: 'desc' },
  })

  const rows: DetailRow[] = []
  for (const o of [...orders].sort((a, b) => orderDate(b).getTime() - orderDate(a).getTime())) {
    for (const l of o.lines) {
      if (isFeeLine(l) || isGiftCardLine(l)) continue
      const label = lineLabel(l)
      rows.push({
        orderId: o.id, orderNumber: getSalesOrderReference(o),
        productId: l.productId, sku: label.sku, productName: label.name,
        barcode: l.product?.barcode ?? null, mpn: l.product?.mpn ?? null, type: l.product?.type ?? null,
        customerName: o.customerName ?? '—', customerEmail: o.customerEmail,
        salesRep: o.salesRep, status: o.status,
        qty: Number(l.qty), totalBase: Number(l.totalBase), createdAt: orderDate(o).toISOString(),
      })
    }
  }
  return rows
}

// ---------------------------------------------------------------------------
// Invoices (line-level)
// ---------------------------------------------------------------------------

export type InvoiceRow = {
  orderId: string
  orderNumber: string
  invoiceNumber: string
  productId: string | null
  sku: string
  productName: string
  customerName: string
  salesRep: string | null
  invoicedAt: string
  /** True when `invoicedAt` is the order date because the order has neither an invoice date nor a paid date. */
  invoicedAtApproximate: boolean
  status: string
  qty: number
  totalBase: number
  paidAt: string | null
  /** Signed: positive owed to us, negative a customer credit balance. The same figure Customer Aging and AR Aging use. */
  balance: number
  /** `exact`, or `upper`/`indeterminate` when a credit or payment could not be placed exactly. */
  balanceBound: TurnoverBound
}

export async function getInvoiceStats(dateFrom?: string, dateTo?: string): Promise<InvoiceRow[]> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const dateFilter: Record<string, unknown> = {}
  if (dateFrom) dateFilter.gte = new Date(dateFrom)
  if (dateTo) dateFilter.lte = new Date(dateTo + 'T23:59:59')

  const orders = await db.salesOrder.findMany({
    // Dated by invoicedPeriodDate (invoicedAt, else the order date), so Xeroom-era orders land in a period.
    where: Object.keys(dateFilter).length ? invoicedInPeriodWhere(dateFilter as { gte?: Date; lte?: Date }) : INVOICED_ORDER_WHERE,
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, invoiceNumber: true, accountingInvoiceId: true, customerName: true, salesRep: true,
      invoicedAt: true, createdAt: true, externalCreatedAt: true, status: true, totalBase: true, totalForeign: true, currency: true, paidAt: true, paymentRemovedForeign: true, paymentRemovals: { select: { kind: true, amountForeign: true, createdAt: true } },
      lines: { select: { productId: true, sku: true, description: true, qty: true, totalBase: true } },
      payments: { select: { amount: true, currency: true, paidAt: true, refundId: true, settlementRateToBase: true } },
      refunds: { where: { deletedAt: null }, select: { ...REFUND_TURNOVER_SELECT.select, refundedAt: true } },
    },
  })

  const rows: InvoiceRow[] = []
  for (const o of orders) {
    // One receivables arithmetic for every screen (receivable-balance.ts): invoice less credits less receipts, in base,
    // an order held as paid counting as settled even with no Payment row.
    const { markedBalance: balance, bound: balanceBound } = receivableBalance(o, new Date())
    for (const l of o.lines) {
      rows.push({
        orderId: o.id, orderNumber: getSalesOrderReference(o),
        // An order can be invoiced by an IMS-posted Xero invoice with no invoice number: show the
        // Xero id, or a dash when neither exists, rather than a blank or a crash.
        invoiceNumber: o.invoiceNumber ?? o.accountingInvoiceId ?? '—', productId: l.productId, sku: lineLabel(l).sku,
        productName: lineLabel(l).name, customerName: o.customerName ?? '—', salesRep: o.salesRep,
        invoicedAt: invoicedPeriodDate(o).toISOString(), invoicedAtApproximate: invoicedPeriodDateIsApproximate(o), status: o.status,
        qty: Number(l.qty), totalBase: Number(l.totalBase),
        paidAt: isFullyPaid({ paidAt: o.paidAt, paymentRemovedForeign: shortfallNow(o) }) ? (o.paidAt?.toISOString() ?? null) : null, balance, balanceBound,
      })
    }
  }
  // Newest first by the report date. The date is never null (it falls back to the order date), so no row sorts oddly.
  return rows.sort((a, b) => b.invoicedAt.localeCompare(a.invoicedAt))
}

// ---------------------------------------------------------------------------
// Refunds (line-level)
// ---------------------------------------------------------------------------

export type RefundRow = {
  id: string
  orderId: string
  orderNumber: string
  creditNoteNumber: string | null
  productId: string | null
  sku: string
  productName: string
  customerName: string
  salesRep: string | null
  reason: string | null
  refundedAt: string
  qty: number
  totalBase: number
  /**
   * What this credit's stored totals MEAN — NET (ex-VAT), GROSS (VAT-inclusive), or UNKNOWN for a
   * row that was never stamped (o3d-lvk).
   *
   * It exists because `pctOfSale` below is withheld on an unproven basis, and a withheld figure
   * with no stated cause is just a gap. In the UI the cause is a tooltip; in the CSV there are no
   * tooltips at all — the same reason o3d-iigc round 3 renamed `netAmount` to `netAmountExVat` —
   * so the basis travels as its own column and the blank is legible in a spreadsheet too.
   */
  totalsBasis: RefundTotalsBasis
  /**
   * The credit as a proportion of the order total ON THE CREDIT'S OWN BASIS.
   *
   * o3d-iigc: `null` when the refund's basis is unproven, or when no comparable order total exists.
   * It is NOT 0 — a zero here would read as "refunded nothing", which is the opposite of "we cannot
   * say what fraction this is".
   */
  pctOfSale: number | null
}

export async function getRefundStats(dateFrom?: string, dateTo?: string): Promise<RefundRow[]> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const dateFilter = dateRange(dateFrom, dateTo)

  const refunds = await db.salesOrderRefund.findMany({
    where: dateFilter ? { AND: [refundDateClause(dateFilter)], deletedAt: null } : { deletedAt: null },
    select: {
      id: true, creditNoteNumber: true, reason: true, totalBase: true, refundedAt: true, shopRefundedAt: true, totalsBasis: true,
      // taxBase is what makes the order's NET total derivable, so a NET credit can be measured
      // against a NET total instead of against the VAT-inclusive one.
      order: { select: { id: true, orderNumber: true, externalOrderNumber: true, customerName: true, salesRep: true, totalBase: true, taxBase: true } },
      lines: { select: { id: true, productId: true, description: true, qty: true, totalBase: true } },
    },
    orderBy: { refundedAt: 'desc' },
  })

  const rows: RefundRow[] = []
  for (const r of [...refunds].sort((a, b) => refundDate(b).getTime() - refundDate(a).getTime())) {
    for (const l of r.lines) {
      const lineTotal = Number(l.totalBase)
      rows.push({
        id: l.id, orderId: r.order.id, orderNumber: getSalesOrderReference(r.order),
        creditNoteNumber: r.creditNoteNumber, productId: l.productId,
        sku: '', productName: l.description,
        customerName: r.order.customerName ?? '—', salesRep: r.order.salesRep,
        reason: r.reason, refundedAt: refundDate(r).toISOString(),
        qty: Number(l.qty), totalBase: lineTotal,
        // o3d-lvk: the same classifier `pctOfSale` consults, so the stated basis and the decision to
        // withhold the proportion can never disagree about the same row.
        totalsBasis: refundTotalsBasis(r.totalsBasis),
        // o3d-iigc: divided by the order total on the CREDIT'S basis. Against the GROSS total a
        // full NET refund of a 20%-taxable order read as 83.3% — a full credit shown as partial.
        pctOfSale: refundPctOfSale(l.totalBase, r.order, r.totalsBasis),
      })
    }
  }
  return rows
}

// ---------------------------------------------------------------------------
// Customer Aging (order-level with aging buckets)
// ---------------------------------------------------------------------------

export type CustomerAgingRow = {
  orderId: string
  orderNumber: string
  customerId: string
  customerName: string
  salesRep: string | null
  warehouse: string | null
  createdAt: string
  currency: string
  /** The order's GROSS (VAT-inclusive) invoice total. */
  salesTotal: number
  /** Total credit raised against the order, whatever basis each credit carries. */
  refundsTotal: number
  /**
   * The order total less its refunds, expressed on `netTotalBasis`.
   *
   * o3d-iigc: `null` when the credits are not all on one proven basis. Subtracting a NET credit
   * from the GROSS invoice total understated the credit by its VAT; subtracting a mixed set is not
   * a subtraction at all. Neither is converted — the rate behind a legacy gross total is not
   * recoverable on a mixed-rate order — so the figure is withheld rather than guessed.
   */
  netTotal: number | null
  /**
   * Which total `netTotal` is: `NONE` (no credits — the gross invoice total), `GROSS`
   * (VAT-inclusive), `NET` (ex-VAT), or `UNKNOWN` (netTotal is null).
   */
  netTotalBasis: RefundSetBasis
  dueAmount: number
  /** `exact`, or `upper`/`indeterminate` when a credit's basis could not be established, so what is owed is at most / only roughly the figure shown. */
  dueBound: TurnoverBound
  avgDso: number
  overdue0_30: number
  overdue31_60: number
  overdue61_90: number
  overdue91plus: number
}

export async function getCustomerAging(): Promise<CustomerAgingRow[]> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)
  const orders = await db.salesOrder.findMany({
    // Paid orders are not excluded in the query: receivableBalance (one arithmetic shared with AR Aging and the
    // Invoices tab) decides what is still owed, including orders held as paid with no Payment row.
    where: INVOICED_ORDER_WHERE,
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, customerId: true, customerName: true, salesRep: true,
      currency: true, totalBase: true, totalForeign: true, taxBase: true, invoicedAt: true, paidAt: true, paymentRemovedForeign: true, paymentRemovals: { select: { kind: true, amountForeign: true, createdAt: true } }, createdAt: true, externalCreatedAt: true,
      shipFromWarehouse: { select: { code: true } },
      payments: { select: { amount: true, currency: true, paidAt: true, refundId: true, settlementRateToBase: true } },
      // o3d-iigc: the basis was not fetched before, so the report could not have respected it.
      refunds: { where: { deletedAt: null }, select: { ...REFUND_TURNOVER_SELECT.select, refundedAt: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  const now = Date.now()
  // The shared invoiced filter admits paid orders; aging lists only what is still owed (same 0.01 tolerance as the buckets).
  return [...orders].sort((a, b) => orderDate(b).getTime() - orderDate(a).getTime()).map((o) => {
    const total = Number(o.totalBase)
    const credits = netOfRefunds(o, o.refunds)
    const { balance: signedBalance, markedBalance, bound: dueBound } = receivableBalance(o, new Date(now))
    const balance = Math.max(0, signedBalance)
    const ageDays = Math.round((now - invoicedPeriodDate(o).getTime()) / 86400000)
    // A bucket holds this one order's balance, so it carries the same bound as `dueAmount` and prints the same figure.
    const dueAmount = Math.max(0, markedBalance)
    let o0 = 0, o31 = 0, o61 = 0, o91 = 0
    if (balance > 0.01) {
      if (ageDays > 90) o91 = dueAmount
      else if (ageDays > 60) o61 = dueAmount
      else if (ageDays > 30) o31 = dueAmount
      else o0 = dueAmount
    }
    // Membership is decided on the nearest-rounded balance. An indeterminate zero balance (an unplaceable credit valued at 0) is
    // possibly owed, not settled: keep it, flagged by dueBound.
    if (balance <= 0.01 && dueBound !== 'indeterminate') return null
    return {
      orderId: o.id, orderNumber: getSalesOrderReference(o),
      customerId: o.customerId ?? '', customerName: o.customerName ?? '—',
      salesRep: o.salesRep, warehouse: o.shipFromWarehouse?.code ?? null,
      createdAt: orderDate(o).toISOString(), currency: o.currency,
      salesTotal: Math.round(total * 100) / 100,
      refundsTotal: credits.refundsTotal,
      netTotal: credits.netTotal,
      netTotalBasis: credits.basis,
      dueAmount, dueBound, avgDso: ageDays,
      overdue0_30: o0, overdue31_60: o31,
      overdue61_90: o61, overdue91plus: o91,
    }
  }).filter((row) => row !== null)
}

// ---------------------------------------------------------------------------
// Saved Views (shared across all analytics)
// ---------------------------------------------------------------------------

export type SavedView = {
  id: string
  name: string
  tab: string
  columns: string[]
  filters: { field: string; operator: string; value: string }[]
}

export async function getSavedViews(): Promise<SavedView[]> {
  await requirePermission('analytics')
  const row = await db.setting.findUnique({ where: { key: 'sales_stats_views' } })
  if (row?.value) { try { return JSON.parse(row.value) } catch {} }
  return []
}

export async function saveView(view: SavedView): Promise<void> {
  // Saved views are shared by everyone; a write needs more than the read-only `analytics` permission.
  await requirePermission('analytics')
  await requirePermission('purchasing.create')
  const views = await getSavedViews()
  const existing = views.findIndex((v) => v.id === view.id)
  if (existing >= 0) views[existing] = view; else views.push(view)
  await db.setting.upsert({ where: { key: 'sales_stats_views' }, create: { key: 'sales_stats_views', value: JSON.stringify(views) }, update: { value: JSON.stringify(views) } })
  await logActivity({
    entityType: 'SETTING',
    tag: 'analytics',
    action: existing >= 0 ? 'updated' : 'created',
    description: `${existing >= 0 ? 'Updated' : 'Created'} sales stats view: ${view.name}`,
  })
  revalidatePath('/analytics/sales-stats')
}

export async function deleteView(viewId: string): Promise<void> {
  // Saved views are shared by everyone; a write needs more than the read-only `analytics` permission.
  await requirePermission('analytics')
  await requirePermission('purchasing.create')
  const views = await getSavedViews()
  const deleted = views.find((v) => v.id === viewId)
  await db.setting.upsert({ where: { key: 'sales_stats_views' }, create: { key: 'sales_stats_views', value: JSON.stringify(views.filter((v) => v.id !== viewId)) }, update: { value: JSON.stringify(views.filter((v) => v.id !== viewId)) } })
  await logActivity({
    entityType: 'SETTING',
    tag: 'analytics',
    action: 'deleted',
    description: `Deleted sales stats view: ${deleted?.name ?? viewId}`,
  })
  revalidatePath('/analytics/sales-stats')
}
