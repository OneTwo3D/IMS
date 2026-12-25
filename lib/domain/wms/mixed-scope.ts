import { createHash } from 'node:crypto'

/**
 * MIXED-WAREHOUSE SCOPE: WHAT THE WAREHOUSE (WMS) PART OF AN ORDER IS, AS A PURE FUNCTION OF THE ORDER'S ALLOCATIONS.
 *
 * An order IMS allocates across several warehouses has one warehouse (the WMS one, `wmsWarehouseId`) whose goods the WMS despatches and
 * others IMS ships by hand. The push must send the WMS only its own part, and the despatch must apply only that part. This module decides
 * the part; it touches no database, no clock and no network, so every rule here is pinned by a table test.
 *
 * THE RULES (owner answers 2026-11-18):
 *  - Single warehouse (no allocation or shipment outside the WMS warehouse): mode FULL. The caller sends the order exactly as it always
 *    has; nothing here changes a byte of that payload.
 *  - Q1 UNALLOCATED UNITS: while any unit of a mixed order is not yet allocated, the push HOLDS (nothing is sent or amended).
 *  - Q4 KITS ARE WHOLE UNITS: a kit unit is sent whole or not at all. A kit whose components are allocated across warehouses inside one
 *    unit is REFUSED (an operator reallocates); it is never split into components.
 *  - Q2 SHIPPING goes with whichever part ships FIRST: the WMS part carries all of the shipping (and the VAT that is not on a goods line)
 *    unless a shipment in another warehouse has already SHIPPED, in which case the WMS part carries none.
 *  - Q3 DISCOUNT is pro-rated by the net value each part sends.
 *  - Money is apportioned in minor units (pence) with the LARGEST-REMAINDER method, so the parts always add up to the order exactly.
 */

export type ScopeRequirement = { productId: string; perUnit: string }

export type ScopeLineInput = {
  lineId: string
  sku: string | null
  description: string
  orderedQty: number
  /** Units refunded on this line (already removed from demand). */
  refundedQty: number
  /** The line's net (ex-VAT) total and its VAT, in MINOR units of the order currency. */
  netMinor: number
  vatMinor: number
  /** One unit's leaf requirements (the fulfilment-requirement seam). Empty = a line IMS holds no stock for (it stays with the WMS part). */
  requirements: ScopeRequirement[]
  /** A mirrored fee line: never goods, never pushed. */
  isFee: boolean
}

export type ScopeAllocationInput = { lineId: string; productId: string; warehouseId: string; qty: string | number }
export type ScopeShipmentInput = { id: string; warehouseId: string; status: string; /** Lines the shipment holds; an empty shipment moves no goods and does not make the order mixed. Absent reads as non-empty. */ lineCount?: number }

export type ScopeOrderMoney = {
  /** Order-level amounts in minor units. */
  discountMinor: number
  shippingMinor: number
  totalVatMinor: number
}

export type ScopedLine = {
  lineId: string
  sku: string
  description: string | null
  quantity: number
  /** Per ORIGINAL unit, in major units, computed exactly as the full push computes them. */
  unitPriceExVat: number
  unitPriceVat: number
}

export type MixedScope =
  | { mode: 'FULL' }
  | { mode: 'HOLD'; reason: string; unallocated: Array<{ lineId: string; missingUnits: number }> }
  | { mode: 'REFUSED'; reason: string; code: 'SPLIT_KIT' | 'FRACTIONAL_KIT'; lineIds: string[] }
  | { mode: 'EMPTY'; reason: string }
  | {
      mode: 'MIXED'
      lines: ScopedLine[]
      discountMinor: number
      shippingMinor: number
      vatMinor: number
      /** True when this part carries the order's shipping (no other warehouse has shipped yet). */
      shippingCarried: boolean
      hash: string
      /**
       * The money of EVERY part and what the parts must add up to, in whole minor units (see MixedReconciliation). Absent on a scope rebuilt from the link's record
       * (loadRecordedScopeForOrder): that scope only re-sends what the warehouse already holds, and the money guard does not run on it.
       */
      reconciliation?: MixedReconciliation
    }

/**
 * The split of the order's money across its parts, for the money guard (mixed-part-total-guard.ts). Index 0 is the warehouse part this scope serves, then the
 * other warehouses in id order. A part's total is its goods net + its VAT + the shipping it carries - its discount share.
 */
export type MixedReconciliation = {
  /** The warehouse part's total: the figure the payload built from this scope has to add up to. */
  partTotalMinor: number
  /** Every part's total, the warehouse part first. */
  partTotalsMinor: number[]
  /** Shipping and its VAT when a part that has ALREADY SHIPPED carries them (this part carries none); 0 otherwise. */
  carriedElsewhereMinor: number
  /** What the parts (plus carriedElsewhereMinor) must add up to: the order's goods, shipping and VAT less the discount, less the units that belong to no part (refunded, shipped by hand). */
  expectedTotalMinor: number
  /** Every part's VAT as sent. A negative one (credit-type fee lines pushed the residual VAT below what the parts can carry) is not a sendable part: the guard refuses it. */
  partVatsMinor: number[]
}

/** Whole-number tolerance for decimal allocation quantities (the columns are Decimal(12,4)). */
const EPS = 1e-6

function toNumber(value: string | number): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * Split `total` minor units across `weights` so the parts sum to `total` exactly: each gets its floor share, and the units left over go one
 * each to the largest fractional remainders (ties: the lower index, so the answer is deterministic). Negative totals apportion their
 * magnitude and negate. All-zero weights give the whole amount to index 0.
 */
export function apportionMinor(total: number, weights: number[]): number[] {
  if (weights.length === 0) return []
  if (!Number.isInteger(total)) throw new Error(`apportionMinor needs whole minor units, got ${total}`)
  if (total < 0) return apportionMinor(-total, weights).map((part) => (part === 0 ? 0 : -part))
  const clean = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0))
  const sum = clean.reduce((a, b) => a + b, 0)
  if (sum <= 0) return weights.map((_, index) => (index === 0 ? total : 0))
  const raw = clean.map((weight) => (total * weight) / sum)
  const floors = raw.map((value) => Math.floor(value))
  let left = total - floors.reduce((a, b) => a + b, 0)
  const order = raw
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index)
  const out = [...floors]
  for (const { index } of order) {
    if (left <= 0) break
    if (clean[index] <= 0) continue
    out[index] += 1
    left -= 1
  }
  // Only reachable if every positive-weight slot was already topped up once, which cannot happen (left < number of positive slots).
  if (left > 0) out[0] += left
  return out
}

/**
 * Raise every negative figure to 0 and take the shortfall off the largest figure (ties: the lower index), so the sum is unchanged. A total that is itself negative
 * cannot be balanced this way: the first figure keeps the rest, and the money guard refuses the split.
 */
export function nonNegativeKeepingTotal(values: number[]): number[] {
  const out = [...values]
  let deficit = 0
  out.forEach((value, index) => { if (value < 0) { deficit += -value; out[index] = 0 } })
  while (deficit > 0) {
    let largest = -1
    out.forEach((value, index) => { if (value > 0 && (largest < 0 || value > out[largest])) largest = index })
    if (largest < 0) { out[0] -= deficit; break }
    const take = Math.min(deficit, out[largest])
    out[largest] -= take
    deficit -= take
  }
  return out
}

type PerWarehouseUnits = Map<string, number>

/** Units of one line held per warehouse, plus the diagnostics the HOLD / REFUSED answers need. */
function lineUnitsByWarehouse(
  line: ScopeLineInput,
  allocations: ScopeAllocationInput[],
): { byWarehouse: PerWarehouseUnits; componentTotalUnits: number; splitKit: boolean; fractionalKit: boolean } {
  const byWarehouse: PerWarehouseUnits = new Map()
  const isKit = line.requirements.length > 1 || line.requirements.some((r) => Math.abs(toNumber(r.perUnit) - 1) > EPS)
  const mine = allocations.filter((alloc) => alloc.lineId === line.lineId)
  const warehouses = [...new Set(mine.map((alloc) => alloc.warehouseId))]
  let splitKit = false
  let fractionalKit = false
  let componentTotalUnits = Number.POSITIVE_INFINITY

  // Per component: units covered in all warehouses.
  for (const requirement of line.requirements) {
    const perUnit = toNumber(requirement.perUnit)
    if (perUnit <= 0) continue
    const total = mine.filter((alloc) => alloc.productId === requirement.productId).reduce((sum, alloc) => sum + toNumber(alloc.qty), 0)
    componentTotalUnits = Math.min(componentTotalUnits, total / perUnit)
  }
  if (!Number.isFinite(componentTotalUnits)) componentTotalUnits = 0

  for (const warehouseId of warehouses) {
    const counts = line.requirements
      .filter((requirement) => toNumber(requirement.perUnit) > 0)
      .map((requirement) => {
        const qty = mine
          .filter((alloc) => alloc.warehouseId === warehouseId && alloc.productId === requirement.productId)
          .reduce((sum, alloc) => sum + toNumber(alloc.qty), 0)
        return qty / toNumber(requirement.perUnit)
      })
    if (counts.length === 0) continue
    const first = counts[0]
    const same = counts.every((count) => Math.abs(count - first) < EPS)
    if (isKit) {
      if (!same) splitKit = true
      else if (Math.abs(first - Math.round(first)) > EPS) fractionalKit = true
    }
    byWarehouse.set(warehouseId, same ? first : Math.min(...counts))
  }
  return { byWarehouse, componentTotalUnits, splitKit, fractionalKit }
}

export type ComputeMixedScopeInput = {
  wmsWarehouseId: string
  lines: ScopeLineInput[]
  allocations: ScopeAllocationInput[]
  shipments: ScopeShipmentInput[]
  /**
   * Units of each line already shipped OUTSIDE the warehouse before this part is built, per IMS warehouse (see pre-shipped.ts). The part sends what is allocated to its
   * warehouse LESS what was shipped from that warehouse, so the warehouse is never asked to ship a unit that has already gone. Absent = none.
   */
  preShipped?: Array<{ lineId: string; warehouseId: string; units: number; unreadable?: string }>
  money: ScopeOrderMoney
  /**
   * Q2 FROZEN: whether the part carries the shipping, as decided when the part was FIRST sent (null/absent: decide now from the shipments). A later ship by
   * another warehouse never changes it, so a part with unchanged lines keeps its hash and is never amended or frozen for money alone.
   */
  shippingCarried?: boolean | null
  /** 10^minorUnits of the order currency, to turn the minor figures back into major units exactly as the full push does. */
  minorFactor: number
}

function roundHalfUp(value: number): number {
  return Math.round(value + Math.sign(value) * 1e-9)
}

export function computeMixedScope(input: ComputeMixedScopeInput): MixedScope {
  const { wmsWarehouseId } = input
  const otherWarehouses = new Set<string>()
  // A zero-quantity allocation row or an empty shipment moves no goods: it does not make a single-warehouse order mixed.
  for (const alloc of input.allocations) if (alloc.warehouseId !== wmsWarehouseId && toNumber(alloc.qty) > EPS) otherWarehouses.add(alloc.warehouseId)
  for (const shipment of input.shipments) if (shipment.warehouseId !== wmsWarehouseId && (shipment.lineCount === undefined || shipment.lineCount > 0)) otherWarehouses.add(shipment.warehouseId)
  // A single-warehouse order is not this module's business.
  if (otherWarehouses.size === 0) return { mode: 'FULL' }

  const goods = input.lines.filter((line) => !line.isFee)
  const tracked = goods.filter((line) => line.requirements.length > 0)
  const perLine = new Map<string, ReturnType<typeof lineUnitsByWarehouse> & { demand: number }>()
  const unallocated: Array<{ lineId: string; missingUnits: number }> = []
  for (const line of tracked) {
    const demand = Math.max(0, line.orderedQty - line.refundedQty)
    if (demand <= 0) continue
    const units = lineUnitsByWarehouse(line, input.allocations)
    perLine.set(line.lineId, { ...units, demand })
    if (units.componentTotalUnits + EPS < demand) unallocated.push({ lineId: line.lineId, missingUnits: demand - units.componentTotalUnits })
  }
  // Q1: hold until every unit is allocated.
  if (unallocated.length > 0) {
    return {
      mode: 'HOLD',
      unallocated,
      reason: `${unallocated.length} line(s) still have unallocated units, so the warehouse order is held until every unit is allocated`,
    }
  }
  // Q4: a kit is whole units.
  const splitKitLines = [...perLine.entries()].filter(([, v]) => v.splitKit).map(([lineId]) => lineId)
  if (splitKitLines.length > 0) {
    return { mode: 'REFUSED', code: 'SPLIT_KIT', lineIds: splitKitLines, reason: 'A kit is allocated across warehouses inside one unit; reallocate it to a single warehouse' }
  }
  const fractionalKitLines = [...perLine.entries()].filter(([, v]) => v.fractionalKit).map(([lineId]) => lineId)
  if (fractionalKitLines.length > 0) {
    return { mode: 'REFUSED', code: 'FRACTIONAL_KIT', lineIds: fractionalKitLines, reason: 'A kit is allocated in part of a unit; reallocate it in whole units' }
  }

  // Units per line per part. Parts: the WMS warehouse (index 0) then the other warehouses in id order.
  const parts = [wmsWarehouseId, ...[...otherWarehouses].sort()]
  // Units of a line the WMS part would send but that already shipped from its warehouse by hand: not sent again.
  // `warehouseId` '*' entries sum every warehouse: they apply to a line IMS holds no stock for (no other part owns it). An entry that could not be counted throws: the caller fails closed.
  const shippedFor = (lineId: string, warehouseId: string): number => (input.preShipped ?? []).filter((entry) => entry.lineId === lineId && entry.warehouseId === warehouseId).reduce((sum, entry) => {
    if (entry.unreadable) throw new Error(entry.unreadable)
    return sum + toNumber(entry.units)
  }, 0)
  const shippedFromWms = (lineId: string): number => shippedFor(lineId, wmsWarehouseId)
  let shippedAwayFromWms = false
  const unitsFor = (line: ScopeLineInput): number[] => {
    const info = perLine.get(line.lineId)
    if (!info) {
      const shippedAny = shippedFor(line.lineId, '*')
      // A line IMS holds no stock for (or fully refunded): the WMS part sends what the full push would (net of refunds) and no other part owns it.
      const demand = Math.max(0, line.orderedQty - line.refundedQty)
      const left = Math.max(0, demand - shippedAny)
      if (shippedAny > EPS && demand > EPS && left <= EPS) shippedAwayFromWms = true
      return parts.map((_, index) => (index === 0 ? left : 0))
    }
    const shipped = shippedFromWms(line.lineId)
    return parts.map((warehouseId, index) => {
      const units = Math.min(info.byWarehouse.get(warehouseId) ?? 0, info.demand)
      if (index !== 0) return units
      const left = Math.max(0, units - shipped)
      if (shipped > EPS && units > EPS && left <= EPS) shippedAwayFromWms = true
      return left
    })
  }

  // Per part, in WHOLE minor units: each line's net and VAT are apportioned across the parts (and the units in no part) by largest remainder, so the parts
  // plus the units in no part add up to the line exactly.
  const partNet = parts.map(() => 0)
  const partVat = parts.map(() => 0)
  const sentLines: ScopedLine[] = []
  let goodsVatAll = 0
  let goodsNetAll = 0
  let outsideNet = 0
  let outsideVat = 0
  const wmsLines: Array<{ line: ScopeLineInput; qty: number; netShare: number; vatShare: number }> = []

  for (const line of goods) {
    const units = unitsFor(line)
    const ordered = line.orderedQty || 1
    goodsVatAll += line.vatMinor
    goodsNetAll += line.netMinor
    // The last bucket is the units in no part (refunded, or shipped by hand from the warehouse): their money belongs to no part.
    const unitsInParts = units.reduce((a, b) => a + b, 0)
    const weights = [...units, Math.max(0, ordered - unitsInParts)]
    const netShares = apportionMinor(line.netMinor, weights)
    const vatShares = apportionMinor(line.vatMinor, weights)
    netShares.slice(0, units.length).forEach((share, index) => { partNet[index] += share })
    vatShares.slice(0, units.length).forEach((share, index) => { partVat[index] += share })
    outsideNet += netShares[units.length]
    outsideVat += vatShares[units.length]
    if (units[0] > 0) wmsLines.push({ line, qty: units[0], netShare: netShares[0], vatShare: vatShares[0] })
  }

  if (wmsLines.length === 0) {
    if (shippedAwayFromWms) return { mode: 'EMPTY', reason: 'Every unit allocated to the warehouse this link serves has already shipped outside the warehouse; there is nothing left to send it' }
    return { mode: 'EMPTY', reason: 'No unit of this order is allocated to the warehouse this link serves' }
  }

  // The warehouse takes a unit price in WHOLE minor units (the connector rounds it to 2 decimals), so a share that does not divide by the units sent (3p over 2 units)
  // cannot be sent as a fractional price: the unit price is rounded UP to a whole penny and the penny or two this adds to the line goes onto the discount, which is a
  // whole-penny figure of its own. The part's total is unchanged (net up by the excess, discount up by the same), and the discount can only grow, never turn negative.
  let priceRoundingExcess = 0
  for (const { line, qty, netShare, vatShare } of wmsLines) {
    if (!line.sku) throw new Error('Sales order has a line with no SKU; cannot push to WMS')
    const wholeUnits = Math.abs(qty - Math.round(qty)) < EPS && Math.round(qty) > 0
    const unitMinor = wholeUnits ? Math.ceil(netShare / Math.round(qty) - 1e-9) : netShare / qty
    if (wholeUnits) priceRoundingExcess += unitMinor * Math.round(qty) - netShare
    sentLines.push({
      lineId: line.lineId,
      sku: line.sku,
      description: line.description || null,
      quantity: qty,
      unitPriceExVat: unitMinor / input.minorFactor,
      unitPriceVat: (wholeUnits ? roundHalfUp(vatShare / Math.round(qty)) : vatShare / qty) / input.minorFactor,
    })
  }

  // Q3: the discount is pro-rated by the net each part sends.
  const discountShares = apportionMinor(input.money.discountMinor, partNet)
  // Q2: shipping, and the VAT that is not on a goods line, go with whichever part ships first.
  const otherShipped = input.shipments.some((shipment) => shipment.warehouseId !== wmsWarehouseId && shipment.status === 'SHIPPED')
  const shippingCarried = input.shippingCarried ?? !otherShipped
  // The VAT that is not on a goods line is the shipping's VAT less the VAT of the discount (line VAT is stored before the order-level discount, the order's VAT after it).
  // The discount's VAT goes with the discount, part by part, at each part's OWN VAT content (its VAT over its net, so zero-rated goods carry none); only the shipping's VAT
  // rides with the shipping. Without a discount this is exactly the old rule.
  const residualVat = input.money.totalVatMinor - goodsVatAll
  // A part never carries more discount than the net it sends.
  const discounts = parts.map((_, index) => Math.min(discountShares[index], Math.max(0, partNet[index])))
  const discountVats = parts.map((_, index) => (partNet[index] > 0 && discounts[index] > 0 ? roundHalfUp((discounts[index] * partVat[index]) / partNet[index]) : 0))
  const discountVatTotal = discountVats.reduce((a, b) => a + b, 0)
  const shippingVat = residualVat + discountVatTotal
  // A part never carries negative VAT (rounding of the order's VAT against its lines' can leave a part with a penny too little, and a credit-type fee line can make the
  // residual negative): the shortfall comes off the part with the most VAT, so the parts still add up to the order.
  const rawVat = parts.map((_, index) => partVat[index] - discountVats[index] + (index === 0 && shippingCarried ? shippingVat : 0))
  const vats = nonNegativeKeepingTotal(rawVat)
  const partFigures = parts.map((_, index) => {
    const shipping = index === 0 && shippingCarried ? input.money.shippingMinor : 0
    const vat = vats[index]
    const discount = discounts[index]
    return { vat, shipping, discount, total: partNet[index] + vat + shipping - discount }
  })
  const vatMinor = partFigures[0].vat
  const shippingMinor = partFigures[0].shipping
  // What is sent as the discount carries the rounding of the unit prices (see above); the part's total (reconciliation) does not change.
  const discountMinor = partFigures[0].discount + priceRoundingExcess
  const reconciliation: MixedReconciliation = {
    partTotalMinor: partFigures[0].total,
    partTotalsMinor: partFigures.map((figures) => figures.total),
    partVatsMinor: partFigures.map((figures) => figures.vat),
    carriedElsewhereMinor: shippingCarried ? 0 : input.money.shippingMinor + shippingVat,
    expectedTotalMinor: goodsNetAll - outsideNet + (input.money.totalVatMinor - outsideVat) + input.money.shippingMinor - input.money.discountMinor,
  }

  const canonical = JSON.stringify({
    lines: sentLines.map((line) => [line.lineId, line.sku, line.quantity]),
    discountMinor,
    shippingMinor,
    vatMinor,
  })
  const hash = createHash('sha256').update(canonical).digest('hex')
  return { mode: 'MIXED', lines: sentLines, discountMinor, shippingMinor, vatMinor, shippingCarried, hash, reconciliation }
}

/** Minor units from a major-unit amount (a Decimal string/number), half-up. */
export function toMinorUnits(value: number, minorFactor: number): number {
  return roundHalfUp(value * minorFactor)
}
