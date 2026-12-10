import { Prisma } from '@/app/generated/prisma/client'

/**
 * Group B and a LATE LANDED COST on units sold before the shipment was journaled.
 *
 * The freight bill debited Stock in Transit. A landed-cost revaluation that lands while the shipment is not yet
 * journaled rewrites the shipment's COGS and leaves the posting to Group B (refreshShipmentCogsForCostLayerChange
 * drops that share from the landed-cost COGS journal), so Group B has to clear the sold units' share of Transit,
 * exactly as the journaled path does (DR COGS / CR Transit). The share is recorded on the shipment while it is
 * un-journaled: `transit` is all of it, `preAllocation` the part that landed before Group A2 reclassified the order
 * (A2 then valued the units at the revalued cost, so it also relieved Inventory by that share).
 *
 *   DR COGS                      cogs
 *   CR Allocated Inventory       relief           (CR Inventory when the cost was relieved straight from it)
 *   CR / DR Transit              transit
 *   DR Inventory                 inventoryRestore (ordinary shipments only: gives back what A2 over-relieved)
 *
 * balances because relief = cogs - transit + inventoryRestore. A shipment with nothing recorded (or whose split
 * would relieve a negative amount) keeps the journal exactly as it was: relief = cogs, nothing else.
 */

export type LateCostTransitInput = {
  cogs: Prisma.Decimal | number
  transit: Prisma.Decimal | number | null | undefined
  preAllocation: Prisma.Decimal | number | null | undefined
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
  const preAllocation = input.costedOnShipment ? new Prisma.Decimal(0) : round2(input.preAllocation ?? 0)
  const relief = cogs.sub(transit).add(preAllocation)
  if (relief.lt(0)) return unchanged
  return { relief, transit, inventoryRestore: preAllocation }
}
