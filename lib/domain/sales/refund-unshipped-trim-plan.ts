import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { floorFulfillmentQty } from '@/lib/products/fulfillment-coverage'

/**
 * Pure planning for the shipment-safe trim of a refund's UNSHIPPED reservation.
 *
 * A refund removes units from what an order still has to ship. When the order has no shipment the allocator simply
 * rebuilds its rows from the reduced demand. Once ANY shipment exists that rebuild refuses (rewriting rows under a
 * commitment is the original hazard), so the refunded units' reservation used to stay held. This plan answers one
 * question without rewriting anything: how many units may each allocation row give back?
 *
 * THE RULE, per sales line and per component (a kit allocates one row per component and warehouse):
 *
 *   target   = factor * max(0, lineQty - refundedQty)           (0 when the order has no demand left at all)
 *   current  = the line's allocation rows for that component, summed. Dispatch RETAINS a row and only lowers the stock
 *              level's reserved quantity, so `current` includes the units already shipped.
 *   floor    = what committed shipments (any status but PENDING) already cover, so a picked or packed shipment keeps
 *              the rows it needs.
 *   trim     = current - max(target, floor), never below zero.
 *
 * Refunded units come out of the UNSHIPPED part first (owner ruling): the trim never goes below what shipped, and a
 * refund larger than the unshipped part is simply clamped, never taken from shipped rows.
 *
 * IDEMPOTENT by construction: the answer is computed from the rows as they stand, so a replay finds `current` already at
 * `target` and trims nothing. A line whose rows name a component its requirements do not know is skipped whole: a stale
 * pin must never be read as "no demand".
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH: the rows' cost-layer snapshots and the order's posted allocation amount. Those
 * belong to the refund's accounting reversal, which consumes them for the units IT books as unshipped (and later refunds
 * replay that consumption), so shrinking them here would count the same units twice. That booking takes unshipped units
 * first, like this trim, for a refund that brought nothing back and is not a chargeback, and for a storefront refund (up to
 * the units not dispatched, less those a logged return covers); it records how many on the refund line,
 * `bookedUnshippedQty`. The others take SHIPPED units first.
 */
export type TrimLine = {
  id: string
  qty: DecimalInput
  /** Per-unit requirement of each component (a SIMPLE product requires itself at factor 1). */
  requirements: ReadonlyArray<{ productId: string; factor: Prisma.Decimal }>
}

export type TrimRow = { lineId: string; productId: string; warehouseId: string; qty: DecimalInput }

export type TrimCommittedRow = { lineId: string; productId: string; warehouseId: string; qty: DecimalInput }

export type TrimStep = { lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }

/**
 * Which row gives units back first: the most room (quantity not covered by committed shipments), then the warehouse id.
 * The trim and the shipment build both use it, so a draft built while the release is pending stays backed once it runs.
 */
export function compareRowsToReduce(
  a: { warehouseId: string; room: Prisma.Decimal },
  b: { warehouseId: string; room: Prisma.Decimal },
): number {
  return b.room.comparedTo(a.room) || a.warehouseId.localeCompare(b.warehouseId)
}

const EPSILON = new Prisma.Decimal('0.000001')
const rowKey = (row: { lineId: string; productId: string; warehouseId: string }) => `${row.lineId}\u0000${row.productId}\u0000${row.warehouseId}`

export function planUnshippedTrim(input: {
  lines: readonly TrimLine[]
  rows: readonly TrimRow[]
  committed: readonly TrimCommittedRow[]
  refundedByLine: ReadonlyMap<string, DecimalInput>
  /** The order is cancelled or refunded in full: it has no demand, whatever the quantities say. */
  noDemand: boolean
  /**
   * The completed-order release: ignores recipes, pins and demand and trims EACH ROW to its own committed quantity (allocated less what shipments from
   * that very (line, warehouse, product) cover). No pooling across warehouses and no line is skipped, so it plans exactly what the nightly wait rule
   * (`completedOrderStillHoldsUndispatched`, per scope) counts as left. Refund and close callers leave it off and keep the planning above.
   */
  perRowFloor?: boolean
}): TrimStep[] {
  const committedAtRow = new Map<string, Prisma.Decimal>()
  for (const row of input.committed) {
    committedAtRow.set(rowKey(row), (committedAtRow.get(rowKey(row)) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }
  const steps: TrimStep[] = []
  if (input.perRowFloor) {
    for (const row of input.rows) {
      const excess = floorFulfillmentQty(toDecimal(row.qty).sub(committedAtRow.get(rowKey(row)) ?? 0))
      if (excess.gt(EPSILON)) steps.push({ lineId: row.lineId, productId: row.productId, warehouseId: row.warehouseId, qty: excess })
    }
    return steps
  }
  for (const line of input.lines) {
    const lineRows = input.rows.filter((row) => row.lineId === line.id)
    if (lineRows.length === 0) continue
    const factorByProduct = new Map<string, Prisma.Decimal>()
    for (const requirement of line.requirements) {
      factorByProduct.set(requirement.productId, (factorByProduct.get(requirement.productId) ?? new Prisma.Decimal(0)).add(requirement.factor))
    }
    // A row for a component the requirements do not name: the recipe is not what the rows were written from.
    if (lineRows.some((row) => !factorByProduct.has(row.productId))) continue

    const refunded = toDecimal(input.refundedByLine.get(line.id) ?? 0)
    const remainingUnits = input.noDemand ? new Prisma.Decimal(0) : Prisma.Decimal.max(0, toDecimal(line.qty).sub(refunded))

    for (const [productId, factor] of factorByProduct) {
      const rows = lineRows.filter((row) => row.productId === productId)
      if (rows.length === 0) continue
      const current = rows.reduce((sum, row) => sum.add(toDecimal(row.qty)), new Prisma.Decimal(0))
      const floor = rows.reduce((sum, row) => sum.add(committedAtRow.get(rowKey(row)) ?? 0), new Prisma.Decimal(0))
      const keep = Prisma.Decimal.max(factor.mul(remainingUnits), floor)
      // Floored to the column scale: a trim must never take more than the arithmetic allows.
      let excess = floorFulfillmentQty(current.sub(keep))
      if (excess.lte(EPSILON)) continue

      const trimmable = rows
        .map((row) => ({
          row,
          room: toDecimal(row.qty).sub(committedAtRow.get(rowKey(row)) ?? 0),
        }))
        .filter((entry) => entry.room.gt(EPSILON))
        .sort((a, b) => compareRowsToReduce({ warehouseId: a.row.warehouseId, room: a.room }, { warehouseId: b.row.warehouseId, room: b.room }))
      for (const { row, room } of trimmable) {
        if (excess.lte(EPSILON)) break
        const take = Prisma.Decimal.min(excess, room)
        steps.push({ lineId: row.lineId, productId: row.productId, warehouseId: row.warehouseId, qty: take })
        excess = excess.sub(take)
      }
    }
  }
  return steps
}

/**
 * Does the order still OWE units that no committed shipment covers? Per line and per component requirement (a kit owes its components):
 * needed = factor x max(0, lineQty - refundedQty); shipped = what committed shipments of that line carry for that component. A line with no requirements
 * (a fee or note line, or one whose recipe is unknown) owes nothing measurable and is skipped. Pure; the same arithmetic as the trim plan's `keep`.
 */
export function unshippedDemandRemains(input: {
  lines: readonly TrimLine[]
  committed: readonly TrimCommittedRow[]
  refundedByLine: ReadonlyMap<string, DecimalInput>
}): boolean {
  for (const line of input.lines) {
    const factorByProduct = new Map<string, Prisma.Decimal>()
    for (const requirement of line.requirements) {
      factorByProduct.set(requirement.productId, (factorByProduct.get(requirement.productId) ?? new Prisma.Decimal(0)).add(requirement.factor))
    }
    if (factorByProduct.size === 0) continue
    const remainingUnits = Prisma.Decimal.max(0, toDecimal(line.qty).sub(toDecimal(input.refundedByLine.get(line.id) ?? 0)))
    for (const [productId, factor] of factorByProduct) {
      const shipped = input.committed
        .filter((row) => row.lineId === line.id && row.productId === productId)
        .reduce((sum, row) => sum.add(toDecimal(row.qty)), new Prisma.Decimal(0))
      if (factor.mul(remainingUnits).sub(shipped).gt(EPSILON)) return true
    }
  }
  return false
}
