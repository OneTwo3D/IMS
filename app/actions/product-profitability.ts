'use server'

import { db } from '@/lib/db'
import { loadBundleAvailability } from '@/lib/products/bundle-availability'
import { requirePermission } from '@/lib/auth/server'
import { assertOverviewAnalyticsAccess } from '@/lib/security/overview-analytics-access'
import { orderDateClause } from '@/lib/domain/sales/order-period'
import { isDeletedProductLine, isGiftCardLine, isGiftCardOnlyOrder, isGiftCardRefundLine, lineLabel, orderSplit, refundOrderFacts, allocateRefund, unattributedRefund, withoutGiftCardLines } from '@/lib/domain/sales/order-figures'
import { Prisma, type ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { INVOICED_ORDER_WHERE } from '@/lib/domain/sales/invoiced-revenue-basis'
import { HISTORICAL_ORDER_MARKER_SELECT, ordersWithCostOnRecord } from '@/lib/analytics/historical-orders'
import { loadOwedDespatchOrderIds } from '@/lib/analytics/historical-orders-server'
import { countCostEstimates, estimatedLineCost, hasUnknownCost } from '@/lib/analytics/unshipped-cost'
import { loadUnshippedCostEstimates } from '@/lib/analytics/unshipped-cost-server'
import { refundLineBucket } from '@/lib/domain/sales/refund-basis-analytics'
import { sumDecimalStrings } from '@/lib/domain/sales/decimal-string'
import {
  linearFigureBoundFromUnplacedCredit,
  sumLinearFigureBounds,
  type LinearFigureBoundInterval,
} from '@/lib/domain/sales/derived-figure-bound'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * ONE FINANCIAL YEAR'S FIGURES FOR ONE PRODUCT — THE PUBLIC VIEW MODEL (o3d-la3n r2).
 *
 * WHAT THIS TYPE DELIBERATELY NO LONGER CARRIES. Until round 2 a row published
 * `…RefundBasisComplete` — a boolean — beside `refundsGrossBasis` and `refundsUnknownBasis`, the
 * two ROUNDED signed buckets. Those three fields are precisely the inputs of the broken rule this
 * branch removed (`!complete && gross + unknown >= 0 ⇒ ≤`), so while they remained on the wire the
 * old classification was still reconstructible by any current or future reader, and its absence was
 * a convention rather than a property of the type. The boolean is gone. It was redundant anyway:
 * an exactly-zero credit entry is placeable on either basis and contributes nothing to `bound`,
 * while every UNPLACEABLE entry is non-zero and moves an endpoint — so `bound` is
 * `EXACT_LINEAR_FIGURE_BOUND` exactly when the flag would have been true, and it says strictly more.
 *
 * EVERY AMOUNT HERE IS UNROUNDED, and that is a contract, not an oversight (o3d-l4zz, folded in).
 * The page re-sums an arbitrary filtered subset in the browser. Round the rows to cents first and
 * the subtotal inherits every row's rounding error: two products with raw revenue £0.014 and £0.001
 * of positive unplaced credit each publish £0.01, sum to £0.02, and the page prints "at most £0.02"
 * over a completed-basis truth that lies in [£0.026, £0.028]. The relation itself fails, not merely
 * the last penny. Sum these figures unrounded and round ONCE, at display, through
 * `roundBoundedAmountForDisplay`, which rounds in the direction the relation allows.
 */
export type ProfitabilityFyFigures = {
  /**
   * Revenue net of NET-BASIS refunds only. o3d-iigc: this is built from ex-VAT line totals, so a
   * GROSS-basis credit is not the same unit and an unstamped one cannot be placed at all; both are
   * reported in the two fields below and left OUT of this figure rather than subtracted on a guess.
   */
  revenue: number
  /**
   * o3d-0868: THE EXACT `revenue` AND `profit`, as decimal strings. `revenue` and `profit` above are float64, which
   * is exact only below 2^53 units of the last place; above ~9e13 a ceiling rounded from one can print BELOW the
   * truth it bounds, and by then the precision is gone at the wire, not at the renderer. Every BOUNDED display (cell,
   * footer, card, CSV, and the browser's filtered subtotal) therefore sums and rounds THESE, with no Number in
   * the display path. THE LIMIT: the stored line totals and refunds are added as decimals, but the per-line
   * discount add-back and the order-discount allocation come from float helpers, and the running sum is a
   * 20-significant-digit Decimal, so the figure is exact only while it stays below about 1e14 (sub-cent
   * beyond that, never more). It is not claimed exact above that. The numbers stay for sorting, filtering and tone, where a ~1e-16 relative error cannot matter.
   */
  revenueExact: string
  profitExact: string
  /** Basis-independent — no refund line reduces COGS — so it carries no bound of its own. */
  cogs: number
  /** `revenue - cogs`. Carries `bound` unchanged: COGS is fixed, so profit moves with revenue. */
  profit: number
  /** Basis-independent: quantity nets off every refund line whatever basis it was stamped with. */
  qtySold: number
  /**
   * WHERE THE COMPLETE-BASIS `revenue` AND `profit` LIE RELATIVE TO THE ONES PUBLISHED HERE:
   * `true = published + δ` for `δ` anywhere in this interval. The producer's finding, published so
   * that no consumer re-derives it — and so that none of them can re-derive it wrongly.
   *
   * The INTERVAL and not a verdict, because a filtered subtotal's bound is the SUM of its rows'
   * bounds and endpoints are what add. Fold with `sumLinearFigureBounds`, classify with
   * `classifyLinearFigureBound` at the point of display.
   */
  bound: LinearFigureBoundInterval
  /**
   * As `bound`, for `profit` and `profitExact`. Profit, COGS and margin are taken over the orders whose cost is on record: historical
   * orders (completed before the opening stock count, no cost booked, see lib/analytics/historical-orders.ts) are left out of them, so
   * the profit's own refund credit, and therefore its own bound, can differ from the revenue's.
   */
  profitBound: LinearFigureBoundInterval
  /** Orders in the FY that `profit` and `cogs` leave out (historical, no cost recorded). Revenue and `qtySold` include them. */
  profitExcludedOrders: number
  /** Orders in the FY whose `profit` and `cogs` include an estimated cost for units not shipped yet. */
  estimatedCostOrders: number
  /** Orders in the FY that `profit` and `cogs` leave out because a unit still to ship has no cost on record. */
  unknownCostOrders: number
  /**
   * Refund value bucketed on the GROSS basis and left unsubtracted — DISCLOSURE ONLY, and a SIGNED
   * total: +£120 and −£120 of gross-basis credit appear here as £0.00. No relation may be derived
   * from it; that is what `bound` is for, and `bound` alone can tell those two cases apart.
   */
  refundsGrossBasis: number
  /** As `refundsGrossBasis`, for credit whose basis was never proved. Disclosure only. */
  refundsUnknownBasis: number
}

export type ProfitabilityRow = {
  productId: string
  sku: string
  name: string
  type: string
  lifecycleStatus: ProductLifecycleStatus
  // Stock
  totalStock: number
  // Pricing
  salesPrice: number | null   // list / regular price
  salePrice: number | null    // discounted price
  latestCogs: number | null   // most recent cost layer unit cost
  // Computed margin (from list price vs latest COGS) — a RATIO, and no refund line touches either
  // of its inputs, so it is deliberately unbounded and unmarked.
  unitMargin: number | null
  unitMarginPct: number | null
  currentFy: ProfitabilityFyFigures
  previousFy: ProfitabilityFyFigures
}

export type ProfitabilitySummary = {
  totalProducts: number
  /**
   * The WHOLE table's figures — the unfiltered total, summed unrounded from the rows with its
   * bound folded through the same `sumLinearFigureBounds` the browser's filtered subtotal uses, so
   * a subtotal and the grand total cannot disagree about what a mark means.
   */
  currentFy: ProfitabilityFyFigures
  previousFy: ProfitabilityFyFigures
  /** Duty and fees charged to customers on the FY's orders: not sales, and in no figure here. */
  currentFyDutyAndFees: number
  previousFyDutyAndFees: number
  /** Gift cards sold: not sales. */
  currentFyGiftCards: number
  previousFyGiftCards: number
  /** Refunded money on no refund line (order-figures.ts): in no product row. Excluding VAT, and what cannot be converted. */
  currentFyUnattributedRefunds: { net: number; unconverted: number }
  previousFyUnattributedRefunds: { net: number; unconverted: number }
  fyLabel: string       // e.g. "May 2025 – Apr 2026"
  prevFyLabel: string   // e.g. "May 2024 – Apr 2025"
}

// ---------------------------------------------------------------------------
// FY helpers
// ---------------------------------------------------------------------------

function getFyBoundaries(startMonth: number, startDay: number): {
  currentFyStart: Date; currentFyEnd: Date
  previousFyStart: Date; previousFyEnd: Date
  fyLabel: string; prevFyLabel: string
} {
  const now = new Date()
  const year = now.getFullYear()

  // Determine if we're already past the FY start date this calendar year
  const fyStartThisYear = new Date(year, startMonth - 1, startDay)
  let currentFyStart: Date
  if (now >= fyStartThisYear) {
    currentFyStart = fyStartThisYear
  } else {
    currentFyStart = new Date(year - 1, startMonth - 1, startDay)
  }

  const currentFyEnd = new Date(currentFyStart.getFullYear() + 1, startMonth - 1, startDay)
  const previousFyStart = new Date(currentFyStart.getFullYear() - 1, startMonth - 1, startDay)
  const previousFyEnd = new Date(currentFyStart)

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const endMonth = startMonth === 1 ? 12 : startMonth - 1
  const fyLabel = `${monthNames[startMonth - 1]} ${currentFyStart.getFullYear()} – ${monthNames[endMonth - 1]} ${currentFyEnd.getFullYear()}`
  const prevFyLabel = `${monthNames[startMonth - 1]} ${previousFyStart.getFullYear()} – ${monthNames[endMonth - 1]} ${previousFyEnd.getFullYear()}`

  return { currentFyStart, currentFyEnd, previousFyStart, previousFyEnd, fyLabel, prevFyLabel }
}

// ---------------------------------------------------------------------------
// Main query
// ---------------------------------------------------------------------------

export async function getProductProfitability(): Promise<{
  rows: ProfitabilityRow[]
  summary: ProfitabilitySummary
}> {
  assertOverviewAnalyticsAccess((await requirePermission('analytics')).user.role)

  // 1. Organisation FY settings
  const org = await db.organisation.findFirst({
    select: { financialYearStartMonth: true, financialYearStartDay: true },
  })
  const startMonth = org?.financialYearStartMonth ?? 5
  const startDay = org?.financialYearStartDay ?? 1
  const { currentFyStart, currentFyEnd, previousFyStart, previousFyEnd, fyLabel, prevFyLabel } = getFyBoundaries(startMonth, startDay)

  // 2. All products (excluding VARIABLE parents — they're just grouping containers)
  const products = await db.product.findMany({
    where: { type: { not: 'VARIABLE' } },
    select: {
      id: true, sku: true, name: true, type: true, lifecycleStatus: true,
      salesPriceBase: true, salePriceBase: true,
      stockLevels: { select: { quantity: true } },
    },
  })

  // 3. Latest COGS per product — most recent cost layer with remaining qty > 0
  const costLayers = await db.costLayer.findMany({
    where: { remainingQty: { gt: 0 } },
    select: { productId: true, unitCostBase: true, receivedAt: true },
    orderBy: { receivedAt: 'desc' },
  })
  const latestCostMap = new Map<string, number>()
  for (const cl of costLayers) {
    if (!latestCostMap.has(cl.productId)) {
      latestCostMap.set(cl.productId, Number(cl.unitCostBase))
    }
  }

  // 4. Sales data — invoiced orders (shared invoiced-revenue basis) in both FY windows, by the shop's order date
  const fyOrders = (from: Date, to: Date) => db.salesOrder.findMany({
    where: { ...INVOICED_ORDER_WHERE, AND: [orderDateClause({ gte: from, lt: to })] },
    select: {
      id: true, refundStatus: true, ...HISTORICAL_ORDER_MARKER_SELECT,
      totalBase: true, taxBase: true, shippingBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { select: { id: true, productId: true, sku: true, description: true, externalLineItemId: true, wclcFeeKind: true, giftCard: true, qty: true, totalBase: true, cogsBase: true } },
      refunds: { where: { deletedAt: null }, select: { totalsBasis: true, totalBase: true, totalForeign: true, lines: { select: { productId: true, qty: true, totalBase: true, totalForeign: true, salesOrderLineId: true, lineKind: true, chargedTaxForeign: true, postedTaxRate: true } } } },
    },
  })
  const [currentFyInvoiced, previousFyInvoiced] = await Promise.all([
    fyOrders(currentFyStart, currentFyEnd),
    fyOrders(previousFyStart, previousFyEnd),
  ])
  // An order of gift cards only is not a sales order: it adds to the duty, fees and gift card amounts and to nothing else.
  const currentFyOrders = currentFyInvoiced.filter((order) => !isGiftCardOnlyOrder(order))
  const previousFyOrders = previousFyInvoiced.filter((order) => !isGiftCardOnlyOrder(order))
  /** Deleted shop products met in either year: row key to label. */
  const deletedProducts = new Map<string, string>()

  // 5. Aggregate by product for each FY
  /**
   * THE INTERNAL AGGREGATION TYPE, which is where the bookkeeping the public view model must not
   * carry now lives (o3d-la3n r2).
   *
   * `…Positive` is the unplaced credit's other interval endpoint, `Σ max(entry, 0)`, accumulated
   * beside the signed bucket AT THE ENTRY. It has to be recorded here because by the time a bucket
   * is a total there is no entry left to look at, and the signed total alone cannot tell "no
   * credit" from "+£120 and −£120 of credit".
   *
   * There is no `refundBasisComplete` any more. `refundLineBucket` reports an exactly-zero amount
   * as placeable on either basis and everything else on a foreign basis as unplaceable, so a
   * non-placeable entry is by construction non-zero and moves one of these endpoints: the flag
   * carried no information the two endpoints do not, and one fewer parallel fact is one fewer thing
   * that can disagree with the other.
   */
  type FyAgg = {
    revenue: number; cogs: number; qtySold: number
    revenueExact: Prisma.Decimal; cogsExact: Prisma.Decimal
    refundsGrossBasis: number; refundsUnknownBasis: number
    refundsGrossBasisPositive: number; refundsUnknownBasisPositive: number
    /** Refunded money on no line that could be this product's: never subtracted, widens the bound. */
    possibleUnattributed: number; possibleUnattributedPositive: number
  }
  const unattributedOf = (orders: typeof currentFyOrders) => {
    const total = { net: 0, unconverted: 0 }
    for (const order of orders) {
      const orderFacts = refundOrderFacts(order)
      for (const refund of order.refunds) {
        const rest = unattributedRefund(allocateRefund(refund, orderFacts).rest)
        if (rest) total[rest.converted ? 'net' : 'unconverted'] += Number(rest.value)
      }
    }
    return total
  }
  function aggregateOrders(orders: typeof currentFyOrders): Map<string, FyAgg> {
    const map = new Map<string, FyAgg>()
    for (const order of orders) {
      // Goods sales excluding VAT, after every discount (order-figures.ts).
      const split = orderSplit(order)
      const keyByLineId = new Map<string, string>()
      for (const [lineIndex, line] of order.lines.entries()) {
        if (isGiftCardLine(line)) continue
        const deleted = isDeletedProductLine(line)
        const key = line.productId ?? (deleted ? `deleted:${line.description}` : null)
        if (!key) continue
        keyByLineId.set(line.id, key)
        if (deleted) deletedProducts.set(key, lineLabel(line).name)
        const agg = map.get(key) ?? { revenue: 0, cogs: 0, qtySold: 0, revenueExact: new Prisma.Decimal(0), cogsExact: new Prisma.Decimal(0), refundsGrossBasis: 0, refundsUnknownBasis: 0, refundsGrossBasisPositive: 0, refundsUnknownBasisPositive: 0, possibleUnattributed: 0, possibleUnattributedPositive: 0 }
        const goods = split.lineGoods[lineIndex]!
        const estimate = estimatedLineCost(estimates, order.id, line.id)
        agg.revenue += Number(goods)
        agg.cogs += Number(line.cogsBase ?? 0) + estimate
        agg.qtySold += Number(line.qty)
        // The exact twin (o3d-0868): the stored decimals are added as decimals.
        agg.revenueExact = agg.revenueExact.add(goods)
        agg.cogsExact = agg.cogsExact.add(new Prisma.Decimal(line.cogsBase ?? 0)).add(estimate)
        map.set(key, agg)
      }
      // Subtract refunds of goods, excluding VAT. A refund the stored figures cannot convert is bucketed beside the revenue,
      // which is then "at most" the figure shown. Quantity nets off every refunded unit whatever the basis.
      const orderFacts = refundOrderFacts(order)
      for (const refund of order.refunds) {
        // The whole refund is converted first, then attributed line by line.
        const allocation = allocateRefund(refund, orderFacts)
        const rest = unattributedRefund(allocation.rest)
        if (rest) {
          // It could belong to any product of the refund's goods lines, or of the order where the refund has none.
          const keyOf = (rl: (typeof refund.lines)[number]) => rl.productId ?? (rl.salesOrderLineId ? keyByLineId.get(rl.salesOrderLineId) : undefined)
          const ofLines = refund.lines.flatMap((rl, i) => (allocation.lines[i]!.part === 'goods' && keyOf(rl) ? [keyOf(rl)!] : []))
          for (const key of new Set(ofLines.length > 0 ? ofLines : keyByLineId.values())) {
            const agg = map.get(key)
            if (!agg) continue
            agg.possibleUnattributed += Number(rest.value)
            agg.possibleUnattributedPositive += Math.max(Number(rest.value), 0)
          }
        }
        for (const [refundLineIndex, rl] of refund.lines.entries()) {
          const key = rl.productId ?? (rl.salesOrderLineId ? keyByLineId.get(rl.salesOrderLineId) : undefined)
          const agg = key ? map.get(key) : undefined
          if (!agg || isGiftCardRefundLine(rl, orderFacts)) continue
          agg.qtySold -= Number(rl.qty)
          const share = allocation.lines[refundLineIndex]!
          // Shipping, duty or a fee is not this product's revenue.
          if (share.part !== 'goods') continue
          if (share.unconverted.isZero()) {
            agg.revenue -= Number(share.amount)
            agg.revenueExact = agg.revenueExact.sub(share.amount)
            continue
          }
          const amount = Number(share.unconverted)
          const placement = refundLineBucket(refund.totalsBasis, share.unconverted)
          // The positive part is taken from the ENTRY, beside the signed bucket (o3d-la3n).
          const positive = Math.max(amount, 0)
          if (placement.bucket === 'gross') { agg.refundsGrossBasis += amount; agg.refundsGrossBasisPositive += positive }
          else { agg.refundsUnknownBasis += amount; agg.refundsUnknownBasisPositive += positive }
        }
      }
    }
    return map
  }

  const owedDespatches = await loadOwedDespatchOrderIds()
  const currentFyWithCost = ordersWithCostOnRecord(currentFyOrders, owedDespatches)
  const previousFyWithCost = ordersWithCostOnRecord(previousFyOrders, owedDespatches)
  // Units not shipped yet are costed at today's unit cost (lib/analytics/unshipped-cost.ts).
  const estimates = await loadUnshippedCostEstimates([...currentFyWithCost, ...previousFyWithCost].map(withoutGiftCardLines))

  const currentFyMap = aggregateOrders(currentFyOrders)
  const previousFyMap = aggregateOrders(previousFyOrders)
  // Profit and COGS are taken over the orders whose cost is on record (historical orders have none); revenue and quantity keep every order.
  const currentFyCostedOrders = currentFyWithCost.filter((order) => !hasUnknownCost(estimates, order.id))
  const previousFyCostedOrders = previousFyWithCost.filter((order) => !hasUnknownCost(estimates, order.id))
  const currentFyCostedMap = aggregateOrders(currentFyCostedOrders)
  const previousFyCostedMap = aggregateOrders(previousFyCostedOrders)
  const orderCounts = (all: typeof currentFyOrders, withCost: typeof currentFyOrders) => {
    const counts = countCostEstimates(estimates, withCost)
    return { profitExcludedOrders: all.length - withCost.length, estimatedCostOrders: counts.estimated, unknownCostOrders: counts.unknown }
  }
  const currentFyCounts = orderCounts(currentFyOrders, currentFyWithCost)
  const previousFyCounts = orderCounts(previousFyOrders, previousFyWithCost)

  // 6. Build rows

  /**
   * ONE FY'S PUBLIC FIGURES FROM ONE FY'S INTERNAL AGGREGATE.
   *
   * Nothing is rounded here. The bound is minted from the ENTRY-LEVEL endpoints — never from
   * `refundsGrossBasis + refundsUnknownBasis`, a signed sum in which +£120 and −£120 of gross-basis
   * credit cancel to a zero that is not negative — and the amounts travel to the browser exactly as
   * computed, because the page sums an arbitrary filtered subset of them and a sum of rounded rows
   * can breach the very relation the bound publishes.
   */
  function fyFigures(agg: FyAgg | undefined, costed: FyAgg | undefined, counts: ReturnType<typeof orderCounts>): ProfitabilityFyFigures {
    const revenue = agg?.revenue ?? 0
    const revenueExact = agg?.revenueExact ?? new Prisma.Decimal(0)
    // COGS and profit over the orders whose cost is on record.
    const cogs = costed?.cogs ?? 0
    const profitRevenue = costed?.revenue ?? 0
    const profitRevenueExact = costed?.revenueExact ?? new Prisma.Decimal(0)
    return {
      revenue,
      revenueExact: revenueExact.toFixed(),
      profitExact: profitRevenueExact.sub(costed?.cogsExact ?? 0).toFixed(),
      cogs,
      profit: profitRevenue - cogs,
      qtySold: agg?.qtySold ?? 0,
      bound: linearFigureBoundFromUnplacedCredit([
        { total: agg?.refundsGrossBasis ?? 0, positive: agg?.refundsGrossBasisPositive ?? 0 },
        { total: agg?.refundsUnknownBasis ?? 0, positive: agg?.refundsUnknownBasisPositive ?? 0 },
        { total: agg?.possibleUnattributed ?? 0, positive: agg?.possibleUnattributedPositive ?? 0 },
      ]),
      profitBound: linearFigureBoundFromUnplacedCredit([
        { total: costed?.refundsGrossBasis ?? 0, positive: costed?.refundsGrossBasisPositive ?? 0 },
        { total: costed?.refundsUnknownBasis ?? 0, positive: costed?.refundsUnknownBasisPositive ?? 0 },
        { total: costed?.possibleUnattributed ?? 0, positive: costed?.possibleUnattributedPositive ?? 0 },
      ]),
      ...counts,
      refundsGrossBasis: agg?.refundsGrossBasis ?? 0,
      refundsUnknownBasis: agg?.refundsUnknownBasis ?? 0,
    }
  }

  /** The whole table's figures: amounts summed unrounded, bounds folded endpoint by endpoint. */
  function totalFyFigures(pick: (r: ProfitabilityRow) => ProfitabilityFyFigures): ProfitabilityFyFigures {
    const parts = rows.map(pick)
    const sum = (get: (f: ProfitabilityFyFigures) => number) => parts.reduce((s, f) => s + get(f), 0)
    return {
      revenue: sum((f) => f.revenue),
      revenueExact: sumDecimalStrings(parts.map((f) => f.revenueExact)),
      profitExact: sumDecimalStrings(parts.map((f) => f.profitExact)),
      cogs: sum((f) => f.cogs),
      profit: sum((f) => f.profit),
      qtySold: sum((f) => f.qtySold),
      bound: sumLinearFigureBounds(parts.map((f) => f.bound)),
      profitBound: sumLinearFigureBounds(parts.map((f) => f.profitBound)),
      profitExcludedOrders: parts.length > 0 ? parts[0].profitExcludedOrders : 0,
      estimatedCostOrders: parts.length > 0 ? parts[0].estimatedCostOrders : 0,
      unknownCostOrders: parts.length > 0 ? parts[0].unknownCostOrders : 0,
      refundsGrossBasis: sum((f) => f.refundsGrossBasis),
      refundsUnknownBasis: sum((f) => f.refundsUnknownBasis),
    }
  }

  const rows: ProfitabilityRow[] = []
  // A bundle (KIT) holds no stock of its own: its Stock is the whole bundles its parts allow. The column is never totalled.
  const bundleStock = await loadBundleAvailability(db, products.filter((p) => p.type === 'KIT').map((p) => p.id))

  for (const p of products) {
    const latestCogs = latestCostMap.get(p.id) ?? null
    const salesPrice = p.salesPriceBase ? Number(p.salesPriceBase) : null
    const salePrice = p.salePriceBase ? Number(p.salePriceBase) : null
    const effectivePrice = salePrice ?? salesPrice

    let unitMargin: number | null = null
    let unitMarginPct: number | null = null
    if (effectivePrice != null && latestCogs != null && effectivePrice > 0) {
      unitMargin = effectivePrice - latestCogs
      unitMarginPct = (unitMargin / effectivePrice) * 100
    }

    rows.push({
      productId: p.id,
      sku: p.sku,
      name: p.name,
      type: p.type,
      lifecycleStatus: p.lifecycleStatus,
      totalStock: p.type === 'KIT'
        ? bundleStock.get(p.id)?.available ?? 0
        : p.stockLevels.reduce((s, sl) => s + Number(sl.quantity), 0),
      salesPrice,
      salePrice,
      // Unit pricing is not summed by anything and carries no bound, so it is rounded at the source
      // as it always was.
      latestCogs: latestCogs != null ? Math.round(latestCogs * 100) / 100 : null,
      unitMargin: unitMargin != null ? Math.round(unitMargin * 100) / 100 : null,
      unitMarginPct: unitMarginPct != null ? Math.round(unitMarginPct * 10) / 10 : null,
      currentFy: fyFigures(currentFyMap.get(p.id), currentFyCostedMap.get(p.id), currentFyCounts),
      previousFy: fyFigures(previousFyMap.get(p.id), previousFyCostedMap.get(p.id), previousFyCounts),
    })
  }

  for (const [key, name] of deletedProducts) {
    rows.push({
      productId: key, sku: '', name, type: 'SIMPLE', lifecycleStatus: 'ARCHIVED', totalStock: 0,
      salesPrice: null, salePrice: null, latestCogs: null, unitMargin: null, unitMarginPct: null,
      currentFy: fyFigures(currentFyMap.get(key), currentFyCostedMap.get(key), currentFyCounts),
      previousFy: fyFigures(previousFyMap.get(key), previousFyCostedMap.get(key), previousFyCounts),
    })
  }

  rows.sort((a, b) => b.currentFy.revenue - a.currentFy.revenue)

  const summary: ProfitabilitySummary = {
    totalProducts: rows.length,
    currentFy: totalFyFigures((r) => r.currentFy),
    previousFy: totalFyFigures((r) => r.previousFy),
    currentFyGiftCards: currentFyInvoiced.reduce((sum, order) => sum + Number(orderSplit(order).giftCards), 0),
    previousFyGiftCards: previousFyInvoiced.reduce((sum, order) => sum + Number(orderSplit(order).giftCards), 0),
    currentFyDutyAndFees: currentFyInvoiced.reduce((sum, order) => sum + Number(orderSplit(order).fees), 0),
    previousFyDutyAndFees: previousFyInvoiced.reduce((sum, order) => sum + Number(orderSplit(order).fees), 0),
    currentFyUnattributedRefunds: unattributedOf(currentFyOrders),
    previousFyUnattributedRefunds: unattributedOf(previousFyOrders),
    fyLabel,
    prevFyLabel,
  }

  return { rows, summary }
}
