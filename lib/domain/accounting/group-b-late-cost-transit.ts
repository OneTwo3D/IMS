import { Prisma } from '@/app/generated/prisma/client'
import {
  recordedPostedBasis,
  reduceSnapshotByQty,
  takeFromSnapshotEntries,
  type CostLayerSnapshotEntry,
} from '@/lib/cost-layer-snapshots'

/**
 * Group B and a LATE LANDED COST on units sold before the shipment was journaled.
 *
 * The freight bill debited Stock in Transit. A landed-cost revaluation that lands while the shipment is not yet
 * journaled rewrites the shipment's COGS and leaves the posting to Group B (refreshShipmentCogsForCostLayerChange
 * drops that share from the landed-cost COGS journal), so Group B has to clear the sold units' share of Transit,
 * exactly as the journaled path does (DR COGS / CR Transit). The share is recorded on the shipment while it is
 * un-journaled (`lateCostShares`).
 *
 *   DR COGS                      cogs
 *   CR Allocated Inventory       relief           (CR Inventory when the cost was relieved straight from it)
 *   CR / DR Transit              transit
 *   DR / CR Inventory            inventoryRestore (ordinary shipments only)
 *
 * balances because inventoryRestore = relief - (cogs - transit).
 *
 * WHAT `relief` IS, AND WHY IT IS READ AT BATCH TIME. It is what Group A2 actually debited to Allocated Inventory
 * for these units, read from the order's allocation entries (each carries the cost A2 posted for it) at the moment
 * Group B runs, under the cost-layer locks Group B already holds. Whether A2 valued the units before or after the
 * late cost, in one pass or several, or while the revaluation committed, is then a fact of the committed record and
 * not a guess made at revaluation time. When the units cannot be fully resolved against the entries, relief falls
 * back to cogs - transit (A2 valued them at the old cost), which is the unchanged-restore case.
 *
 * A shipment with nothing recorded (or whose split would relieve a negative amount) is left unsplit here:
 * relief = cogs, nothing else.
 *
 * On the LAST shipment of a finished order the batch then replaces `relief` with the order's whole open Allocated
 * Inventory balance and adds the difference to `inventoryRestore` (see allocated-close.ts), with or without a late cost.
 */

export type LateCostShare = { costLayerId: string; purchaseOrderId: string; amount: number }

export type LateCostTransitInput = {
  cogs: Prisma.Decimal | number
  transit: Prisma.Decimal | number | null | undefined
  /** What Group A2 debited for these units (see above), or null when it could not be resolved. */
  a2PostedBasis: Prisma.Decimal | number | null | undefined
  costedOnShipment: boolean
  /** The Stock in Transit account is mapped. Without it the share cannot be posted, so the journal stays as it was. */
  transitAccountMapped: boolean
}

export type LateCostTransitSplit = {
  relief: Prisma.Decimal
  transit: Prisma.Decimal
  inventoryRestore: Prisma.Decimal
}

const round2 = (value: Prisma.Decimal | number | string) => new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)

export function splitShipmentCogsForLateCost(input: LateCostTransitInput): LateCostTransitSplit {
  const cogs = round2(input.cogs)
  const unchanged: LateCostTransitSplit = { relief: cogs, transit: new Prisma.Decimal(0), inventoryRestore: new Prisma.Decimal(0) }
  if (!input.transitAccountMapped || input.transit == null) return unchanged
  const transit = round2(input.transit)
  if (transit.isZero() || cogs.lte(0)) return unchanged
  const oldCostRelief = cogs.sub(transit)
  // What a late cost can move between Inventory and Allocated Inventory lies between nothing and the share itself:
  // the A2 basis is a FIFO slice by quantity, so it can carry another shipment's pin/dispatch spread, which is not
  // this cost's to correct (it stays where it was before). Clamp the give-back to [0, share] (or [share, 0]).
  const rawRestore = !input.costedOnShipment && input.a2PostedBasis != null ? round2(input.a2PostedBasis).sub(oldCostRelief) : new Prisma.Decimal(0)
  const lower = Prisma.Decimal.min(0, transit)
  const upper = Prisma.Decimal.max(0, transit)
  const inventoryRestore = Prisma.Decimal.min(Prisma.Decimal.max(rawRestore, lower), upper)
  const relief = oldCostRelief.add(inventoryRestore)
  if (relief.lt(0)) return unchanged
  return { relief, transit, inventoryRestore }
}

/** The recorded shares of a shipment, tolerant of anything that is not the shape written by the recorder. */
export function parseLateCostShares(value: unknown): LateCostShare[] {
  if (!Array.isArray(value)) return []
  const shares: LateCostShare[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object') continue
    const { costLayerId, purchaseOrderId, amount } = row as Record<string, unknown>
    if (typeof costLayerId !== 'string' || typeof purchaseOrderId !== 'string' || typeof amount !== 'number' || !Number.isFinite(amount)) continue
    shares.push({ costLayerId, purchaseOrderId, amount })
  }
  return shares
}

export function lateCostTransitTotal(shares: LateCostShare[]): Prisma.Decimal {
  return shares.reduce((sum, share) => sum.add(share.amount), new Prisma.Decimal(0))
}

/**
 * The recorded shares summed per funding purchase order, each rounded to the penny, so that they add up to `total`
 * (the rounding remainder goes on the last purchase order). The Transit sub-ledger row of each is keyed to its order.
 */
export function transitSharesByPurchaseOrder(shares: LateCostShare[], total: Prisma.Decimal): Array<{ purchaseOrderId: string; amount: Prisma.Decimal }> {
  const byPo = new Map<string, Prisma.Decimal>()
  for (const share of shares) byPo.set(share.purchaseOrderId, (byPo.get(share.purchaseOrderId) ?? new Prisma.Decimal(0)).add(share.amount))
  const rows = [...byPo].map(([purchaseOrderId, amount]) => ({ purchaseOrderId, amount: round2(amount) }))
  if (rows.length === 0) return rows
  const remainder = round2(total).sub(rows.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0)))
  if (!remainder.isZero()) rows[rows.length - 1]!.amount = rows[rows.length - 1]!.amount.add(remainder)
  return rows.filter((row) => !row.amount.isZero())
}

type AllocationRow = { id: string; lineId: string; productId: string | null; warehouseId: string }

/**
 * What Group A2 debited to Allocated Inventory for the units of ONE shipment, from the order's allocation entries
 * (`availability`: the entries still standing per allocation row once earlier JOURNALED shipments were netted by
 * quantity, which is how Group B itself relieves the contra). Takes the shipment's quantity out of the rows at its
 * scope, FIFO, valuing each entry at what A2 posted for it; null when any entry has no recorded posted cost. `availability` is CONSUMED, so a later shipment of the same order starts
 * after this one. Null when the rows cannot cover the shipment's quantity.
 */
export function a2PostedBasisForShipment(input: {
  warehouseId: string
  lines: Array<{ lineId: string; productId: string | null; qty: Prisma.Decimal | number | string }>
  allocations: AllocationRow[]
  availability: Map<string, CostLayerSnapshotEntry[]>
}): Prisma.Decimal | null {
  let basis = new Prisma.Decimal(0)
  let covered = true
  let unevidenced = false
  for (const line of input.lines) {
    let remaining = new Prisma.Decimal(line.qty)
    if (remaining.lte(0)) continue
    const rows = input.allocations.filter((allocation) => (
      allocation.lineId === line.lineId && allocation.productId === line.productId && allocation.warehouseId === input.warehouseId
    ))
    for (const row of rows) {
      if (remaining.lte(0)) break
      const entries = input.availability.get(row.id) ?? []
      const { taken, remainingQty } = takeFromSnapshotEntries(entries, remaining.toNumber())
      if (taken.length === 0) continue
      // An entry with no recorded posted cost (written before A2 stamped it) can only be valued at its pin, which a
      // revaluation rewrites: it cannot say what A2 debited, so the shipment takes the old-cost path instead.
      if (taken.some((entry) => entry.postedUnitCostBase == null)) unevidenced = true
      basis = basis.add(recordedPostedBasis(taken))
      const takenQty = remaining.sub(remainingQty)
      input.availability.set(row.id, reduceSnapshotByQty(entries, takenQty.toNumber()))
      remaining = new Prisma.Decimal(remainingQty)
    }
    if (remaining.gt(0.0000001)) covered = false
  }
  return covered && !unevidenced ? basis : null
}
