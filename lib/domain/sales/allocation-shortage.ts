/**
 * What the sales order screens say about units that are not allocated. Display only: nothing here allocates or ships.
 * Import-free: client components use it.
 *
 * "Not allocated" and "no stock" are different things. Units held back on purpose (an allocation reduced to ship part
 * now) have free stock; only units no warehouse can cover are a stock shortage.
 */

const EPSILON = 0.0001

export type CoverageRequirements = Map<string, ReadonlyArray<{ productId: string; factor: number }>>

/** Units of each order line that the rows cover: a kit line is covered by the least-covered of its components. */
export function calculateClientCoverageByLine(
  requirementsByLine: CoverageRequirements,
  rows: ReadonlyArray<{ lineId: string; productId: string; qty: number }>,
): Map<string, number> {
  const quantitiesByLine = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const lineQuantities = quantitiesByLine.get(row.lineId) ?? new Map<string, number>()
    lineQuantities.set(row.productId, (lineQuantities.get(row.productId) ?? 0) + row.qty)
    quantitiesByLine.set(row.lineId, lineQuantities)
  }

  const coverageByLine = new Map<string, number>()
  for (const [lineId, requirements] of requirementsByLine) {
    let coverage = Number.POSITIVE_INFINITY
    let hasRequirement = false
    const quantities = quantitiesByLine.get(lineId) ?? new Map<string, number>()
    for (const requirement of requirements) {
      if (!Number.isFinite(requirement.factor) || requirement.factor <= 0) {
        coverage = 0
        hasRequirement = true
        break
      }
      hasRequirement = true
      coverage = Math.min(coverage, (quantities.get(requirement.productId) ?? 0) / requirement.factor)
    }
    coverageByLine.set(lineId, hasRequirement && Number.isFinite(coverage) ? Math.max(0, coverage) : 0)
  }

  return coverageByLine
}

type FreeStock = ReadonlyMap<string, ReadonlyMap<string, number>>

/**
 * Free stock (on hand less reserved) per warehouse and product, over the warehouses the allocator would use for the order
 * (`getAllocatableWarehouseIds`). Kept per warehouse: a kit is put together in one warehouse, never from several.
 */
export function freeStockByWarehouse(
  stockLevels: Record<string, Record<string, { available: number }>>,
  warehouseIds: ReadonlyArray<string>,
): Map<string, Map<string, number>> {
  return new Map(warehouseIds.map((warehouseId) => [
    warehouseId,
    new Map(Object.entries(stockLevels).map(([productId, byWarehouse]) => [productId, Math.max(0, byWarehouse[warehouseId]?.available ?? 0)])),
  ]))
}

export type ShortLineTone = 'neutral' | 'warning' | 'danger'

export type ShortLineStatus = {
  label: 'Unallocated' | 'Backorder' | 'Backorder (component-limited)'
  tone: ShortLineTone
  detail: string
  /** Of the line's short units, how many free stock can cover. */
  coverable: number
}

/**
 * The status of each short line, sharing the free stock between lines of the same product in order.
 * A unit comes from one warehouse with everything it needs there; a line may take units from several.
 * A line with no recorded requirements is covered by its own product, one for one.
 */
export function shortLineStatuses(
  lines: ReadonlyArray<{ lineId: string; productId: string; short: number; oversellAllowed: boolean; isKit: boolean }>,
  requirementsByLine: CoverageRequirements,
  freeStock: FreeStock,
): Map<string, ShortLineStatus> {
  const pools = new Map([...freeStock].map(([warehouseId, byProduct]) => [warehouseId, new Map(byProduct)]))
  const statuses = new Map<string, ShortLineStatus>()
  for (const line of lines) {
    const requirements = requirementsByLine.get(line.lineId)?.filter((r) => r.factor > 0) ?? []
    const needs = requirements.length > 0 ? requirements : [{ productId: line.productId, factor: 1 }]
    const unitsIn = (pool: Map<string, number>, wanted: number) => {
      const units = Math.max(0, Math.min(wanted, ...needs.map((need) => (pool.get(need.productId) ?? 0) / need.factor)))
      return Number.isInteger(line.short) ? Math.floor(units + EPSILON) : Number(units.toFixed(4))
    }
    // As the allocator: one warehouse that holds the whole of it first, else spread over the warehouses.
    const whole = [...pools.values()].find((pool) => unitsIn(pool, line.short) >= line.short - EPSILON)
    let coverable = 0
    for (const pool of whole ? [whole] : pools.values()) {
      const take = unitsIn(pool, line.short - coverable)
      if (take <= 0) continue
      for (const need of needs) pool.set(need.productId, (pool.get(need.productId) ?? 0) - take * need.factor)
      coverable += take
    }
    coverable = Number(coverable.toFixed(4))

    if (coverable >= line.short - EPSILON) {
      statuses.set(line.lineId, { label: 'Unallocated', tone: 'neutral', coverable: line.short, detail: 'Stock is available but not allocated to this order.' })
      continue
    }
    const stock = coverable > 0 ? `Free stock covers only ${coverable} of these units.` : 'No free stock.'
    statuses.set(line.lineId, line.oversellAllowed
      ? { label: line.isKit ? 'Backorder (component-limited)' : 'Backorder', tone: 'warning', coverable, detail: `${stock} The product is set to "Continue selling", so the rest waits for stock.` }
      : { label: 'Unallocated', tone: 'danger', coverable, detail: `${stock} The product is set to "Stop selling", so this order cannot ship complete without more stock.` })
  }
  return statuses
}

/** The header chips: only units that free stock cannot cover. */
export function stockShortageChips(
  lines: ReadonlyArray<{ lineId: string; short: number }>,
  statuses: ReadonlyMap<string, ShortLineStatus>,
): Array<{ text: string; tone: ShortLineTone }> {
  let backorder = 0
  let unallocated = 0
  for (const line of lines) {
    const status = statuses.get(line.lineId)
    const uncovered = Math.max(0, line.short - (status?.coverable ?? 0))
    if (status?.tone === 'warning') backorder += uncovered
    else if (status?.tone === 'danger') unallocated += uncovered
  }
  const units = (n: number) => `${Number(n.toFixed(4))} ${Number(n.toFixed(4)) === 1 ? 'unit' : 'units'} short`
  return [
    ...(backorder > 0 ? [{ text: `Backorder: ${units(backorder)}`, tone: 'warning' as const }] : []),
    ...(unallocated > 0 ? [{ text: `Unallocated: ${units(unallocated)}`, tone: 'danger' as const }] : []),
  ]
}

type ShipmentLike = { status: string; warehouseId: string; lines: ReadonlyArray<{ lineId: string; productId: string; qty: number }> }

const allocationKey = (lineId: string, warehouseId: string, productId: string) => `${lineId}|${warehouseId}|${productId}`

/** Of each allocation row, the units already on a shipment that is past Pending (the key `confirmSalesOrderShipments` uses). */
export function allocationUnitsInShipments(
  allocations: ReadonlyArray<{ id: string; lineId: string; productId: string; warehouseId: string; qty: number }>,
  shipments: ReadonlyArray<ShipmentLike>,
): Map<string, number> {
  const committed = new Map<string, number>()
  for (const shipment of shipments) {
    if (shipment.status === 'PENDING') continue
    for (const line of shipment.lines) {
      const key = allocationKey(line.lineId, shipment.warehouseId, line.productId)
      committed.set(key, (committed.get(key) ?? 0) + line.qty)
    }
  }
  return new Map(allocations.map((a) => [a.id, Math.min(a.qty, committed.get(allocationKey(a.lineId, a.warehouseId, a.productId)) ?? 0)]))
}

/** True when every allocated unit is already on a shipment, so Create Shipments could only be refused. */
export function nothingLeftToShip(
  allocations: Parameters<typeof allocationUnitsInShipments>[0],
  shipments: ReadonlyArray<ShipmentLike>,
): boolean {
  const inShipments = allocationUnitsInShipments(allocations, shipments)
  return allocations.length > 0 && allocations.every((a) => a.qty - (inShipments.get(a.id) ?? 0) <= EPSILON)
}

/** The server's refusal, word for word (shipment-service.ts). */
export const NOTHING_LEFT_TO_SHIP_REASON = 'All allocated lines are already covered by active shipments or refunds'

/**
 * The line under a New Order row that asks for more than the chosen warehouse has free. The chosen warehouse is only the first
 * preference, so a shortage is stated only when all the warehouses that can fill the order are short together.
 *
 * A kit's figure is the whole kits each warehouse can build from its parts (the stock map supplies it); without that figure
 * nothing is said.
 */
export function orderFormStockNote(input: {
  productType: string
  qty: number
  warehouseId: string
  /** The product's stock per warehouse; undefined when there is no figure for it. */
  stockByWarehouse: Readonly<Record<string, { available: number }>> | undefined
  allocatableWarehouseIds: ReadonlyArray<string>
  oversellAllowed: boolean
}): string | null {
  // Only goods that are stocked, or built from stocked parts. A stocked product with no stock rows has none; a kit with no figure is unknown.
  if (!['SIMPLE', 'VARIANT', 'BOM', 'KIT'].includes(input.productType)) return null
  if (input.productType === 'KIT' && !input.stockByWarehouse) return null
  const freeIn = (id: string) => Math.max(0, input.stockByWarehouse?.[id]?.available ?? 0)
  const allocates = input.allocatableWarehouseIds.includes(input.warehouseId)
  const here = allocates ? freeIn(input.warehouseId) : 0
  if (allocates && input.qty <= here + EPSILON) return null
  const total = input.allocatableWarehouseIds.reduce((sum, id) => sum + freeIn(id), 0)
  const first = allocates ? `${Number(here.toFixed(4))} available in this warehouse` : 'This warehouse is not used for allocation'
  if (input.qty <= total + EPSILON) return `${first}. The rest can be allocated from another warehouse.`
  const short = Number((input.qty - total).toFixed(4))
  const lead = !allocates || total > here + EPSILON
    ? `${first}. ${Number(total.toFixed(4))} available in all warehouses that can fill this order: ${short} short.`
    : `${first}, ${short} short.`
  return `${lead} ` + (input.oversellAllowed
    ? 'The product is set to "Continue selling": the rest will be Backorder.'
    : 'The product is set to "Stop selling": the rest will stay Unallocated.')
}
