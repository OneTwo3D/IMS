/**
 * THE ONE RULE FOR THE COST OF AN ORDER THAT HAS NOT SHIPPED YET, for reports that measure sales by ORDER date.
 *
 * A line's cost is booked (`cogsBase`) only at despatch, so an order placed in the last days would read as 100% margin. Until it
 * ships, its cost is ESTIMATED:
 *
 *   cost of a line = booked cost of the units shipped + estimate for the units still to ship
 *   units still to ship = ordered - shipped - units refunded before they shipped
 *
 * The estimate is the current unit cost (lib/domain/inventory/reorder-forecast-money.ts), for a kit the sum of its components as
 * despatch expands them. It is worked out when a page is read and is NEVER stored, so after despatch the booked cost is used with
 * nothing to clean up. A product with no cost history gives no estimate: never a zero cost, the whole order is left out of COGS,
 * profit and margin instead (revenue, counts and units keep it). Services and lines with no product hold no stock and cost nothing.
 *
 * Reports that measure by despatch date (COGS, Gross Margin, Inventory Turnover), the order screens and accounting do not use it.
 */
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

export type LineRequirement = { productId: string; factor: DecimalInput }

export type UnshippedCostLine = {
  id: string
  qty: DecimalInput
  /** Units of the line's product that refunds cancelled (netted: goods that came back are not in it). */
  refundedUnits: DecimalInput
  /** Component units one unit of the line needs; null when the recipe cannot be read. */
  requirements: ReadonlyArray<LineRequirement> | null
  /** Dispatched component units, by product. */
  shipped: ReadonlyMap<string, DecimalInput>
}

export type OrderCostEstimate =
  | {
    kind: 'estimated'
    /** Every line looked at: each one not dispatched in full (a line that is absent was). */
    lines: Map<string, {
      /** Base currency, the cost of the units still to ship (to four places, as a booked line cost is); 0 when none are. */
      cost: number
      /** Units of the line already dispatched, whose cost is the booked one. */
      shippedUnits: number
    }>
  }
  /** Some unit still to ship has no cost on record: the order stays out of COGS, profit and margin. */
  | { kind: 'unknown' }

/** Component units a line still has to send. Empty when there are none. */
export function componentsStillToShip(line: UnshippedCostLine): Map<string, Decimal> {
  const units = toDecimal(line.qty).sub(toDecimal(line.refundedUnits))
  const left = new Map<string, Decimal>()
  if (units.lte(0)) return left
  for (const requirement of line.requirements ?? []) {
    // Shipment quantities are stored to four places, so a smaller remainder is rounding and not a unit to send.
    const remaining = roundQuantity(units.mul(toDecimal(requirement.factor)).sub(toDecimal(line.shipped.get(requirement.productId) ?? 0)), 4)
    if (remaining.gt(0)) left.set(requirement.productId, remaining)
  }
  return left
}

function shippedLineUnits(line: UnshippedCostLine): number {
  let units: Decimal | null = null
  for (const requirement of line.requirements ?? []) {
    const factor = toDecimal(requirement.factor)
    if (factor.lte(0)) continue
    const covered = toDecimal(line.shipped.get(requirement.productId) ?? 0).div(factor)
    units = units === null || covered.lt(units) ? covered : units
  }
  return units?.toNumber() ?? 0
}

/**
 * The estimate for one order's lines that are not dispatched in full (lines that hold no stock are not passed in). Null when
 * nothing is left to send: the booked cost is all there is.
 */
export function estimateOrderCost(lines: ReadonlyArray<UnshippedCostLine>, unitCosts: ReadonlyMap<string, DecimalInput | null>): OrderCostEstimate | null {
  const estimated = new Map<string, { cost: number; shippedUnits: number }>()
  let anythingLeft = false
  for (const line of lines) {
    const owed = toDecimal(line.qty).sub(toDecimal(line.refundedUnits)).gt(0)
    if (owed && (!line.requirements || line.requirements.length === 0)) return { kind: 'unknown' }
    let cost = toDecimal(0)
    for (const [productId, units] of componentsStillToShip(line)) {
      const unitCost = unitCosts.get(productId)
      if (unitCost == null || !toDecimal(unitCost).gt(0)) return { kind: 'unknown' }
      cost = cost.add(units.mul(toDecimal(unitCost)))
      anythingLeft = true
    }
    estimated.set(line.id, { cost: roundQuantity(cost, 4).toNumber(), shippedUnits: shippedLineUnits(line) })
  }
  return anythingLeft ? { kind: 'estimated', lines: estimated } : null
}

/** The estimated cost of one line, to add to its booked cost. */
export function estimatedLineCost(estimates: ReadonlyMap<string, OrderCostEstimate>, orderId: string, lineId: string): number {
  const estimate = estimates.get(orderId)
  return estimate?.kind === 'estimated' ? estimate.lines.get(lineId)?.cost ?? 0 : 0
}

export function hasUnknownCost(estimates: ReadonlyMap<string, OrderCostEstimate>, orderId: string): boolean {
  return estimates.get(orderId)?.kind === 'unknown'
}

export function countCostEstimates(estimates: ReadonlyMap<string, OrderCostEstimate>, orders: ReadonlyArray<{ id: string }>): { estimated: number; unknown: number } {
  let estimated = 0
  let unknown = 0
  for (const order of orders) {
    const kind = estimates.get(order.id)?.kind
    if (kind === 'estimated') estimated += 1
    else if (kind === 'unknown') unknown += 1
  }
  return { estimated, unknown }
}

/** The visible note beside a cost or profit figure; null when nothing is estimated and nothing left out. Counts only. */
export function estimatedCostNote(estimatedOrders: number, unknownCostOrders: number): string | null {
  const orders = (count: number) => `${count.toLocaleString('en-GB')} ${count === 1 ? 'order' : 'orders'}`
  const parts = [
    estimatedOrders > 0 ? `Includes estimated cost for ${orders(estimatedOrders)} not shipped yet.` : null,
    unknownCostOrders > 0 ? `${orders(unknownCostOrders)} left out: no cost known.` : null,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : null
}
