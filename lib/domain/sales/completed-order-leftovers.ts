import { createHash } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * What a COMPLETED sales order can still be holding after its last dispatch: allocation rows that
 * claim more than shipped, and draft (PENDING) shipments that never left. Both keep the order's
 * trim out of the nightly Allocated Inventory reversal until a person clears them.
 *
 * This file is the ONE definition of "what is left", shared by the nightly retry (which waits while
 * anything is left) and the Admin/Manager release action (which clears it), so the two cannot
 * disagree about what a wait means.
 */

export { WAREHOUSE_CHECKED_ACKNOWLEDGEMENT } from '@/lib/domain/sales/completed-order-leftovers-text'

export type LeftoverAllocationRow = { id?: string; lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal | number | string }
export type LeftoverShipmentLine = { lineId: string; productId: string; qty: Prisma.Decimal | number | string }
export type LeftoverShipment = {
  id?: string
  status: string
  warehouseId: string
  trackingNumber?: string | null
  shippingService?: string | null
  lines: LeftoverShipmentLine[]
}

/** Allocation scope key: one allocation row per (line, product, warehouse). */
export function leftoverScopeKey(lineId: string, productId: string, warehouseId: string): string {
  return `${lineId}|${productId}|${warehouseId}`
}

function sumByScope(rows: Array<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal | number | string }>): Map<string, Prisma.Decimal> {
  const totals = new Map<string, Prisma.Decimal>()
  for (const row of rows) {
    const key = leftoverScopeKey(row.lineId, row.productId, row.warehouseId)
    totals.set(key, (totals.get(key) ?? toDecimal(0)).add(toDecimal(row.qty)))
  }
  return totals
}

function shipmentScopeLines(shipments: LeftoverShipment[], include: (shipment: LeftoverShipment) => boolean) {
  const rows: Array<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal | number | string }> = []
  for (const shipment of shipments) {
    if (!include(shipment)) continue
    for (const line of shipment.lines) rows.push({ lineId: line.lineId, productId: line.productId, warehouseId: shipment.warehouseId, qty: line.qty })
  }
  return rows
}

/**
 * True while a completed order still has something to ship: an allocation scope holding more than was dispatched (SHIPPED), or any
 * shipment that is not SHIPPED. Keyed per (line, product, warehouse) so an over-shipped sibling cannot hide a scope that still holds units.
 */
export function completedOrderStillHoldsUndispatched(allocations: LeftoverAllocationRow[], shipments: LeftoverShipment[]): boolean {
  const allocated = sumByScope(allocations)
  const dispatched = sumByScope(shipmentScopeLines(shipments, (shipment) => shipment.status === 'SHIPPED'))
  const undispatchedUnits = [...allocated].some(([key, qty]) => qty.greaterThan(dispatched.get(key) ?? 0))
  return undispatchedUnits || shipments.some((shipment) => shipment.status !== 'SHIPPED')
}

export type LeftoverDraft = {
  id: string
  warehouseId: string
  trackingNumber: string | null
  shippingService: string | null
  lineCount: number
  totalQty: string
}

export type LeftoverRelease = {
  allocationId: string
  lineId: string
  productId: string
  warehouseId: string
  allocatedQty: string
  /** What stays: the quantity committed to shipments (shipped, or picking / packed) from this scope. */
  keepQty: string
  releaseQty: string
}

export type LeftoverBlockedShipment = { id: string; status: string }

export type CompletedOrderLeftoverPlan = {
  drafts: LeftoverDraft[]
  /**
   * Why NOTHING here may be changed: the warehouse could still pick goods for this order (a warehouse order may exist and is not proven
   * finished, or the push left no link under the write hold). Null = no warehouse order is in the way. It refuses drafts AND allocation.
   */
  warehouseRefusal: string | null
  /**
   * True ONLY for the no-link case while warehouse writes are held (another writer may have created the warehouse order and IMS cannot see it): an
   * operator who has checked the warehouse system can acknowledge it. Never true for a refusal based on an IMS link state.
   */
  warehouseAcknowledgeable: boolean
  releases: LeftoverRelease[]
  /** Shipments in PICKING / PACKED: committed, never touched here. Allocation behind them stays. */
  blockedShipments: LeftoverBlockedShipment[]
}

/** Pure planner: what the release action would change, from the order's current rows. */
export function planCompletedOrderLeftovers(input: {
  allocations: Array<LeftoverAllocationRow & { id: string }>
  shipments: Array<LeftoverShipment & { id: string }>
  warehouseRefusal: string | null
  warehouseAcknowledgeable?: boolean
}): CompletedOrderLeftoverPlan {
  const drafts: LeftoverDraft[] = input.shipments
    .filter((shipment) => shipment.status === 'PENDING')
    .map((shipment) => ({
      id: shipment.id,
      warehouseId: shipment.warehouseId,
      trackingNumber: shipment.trackingNumber ?? null,
      shippingService: shipment.shippingService ?? null,
      lineCount: shipment.lines.length,
      totalQty: shipment.lines.reduce((sum, line) => sum.add(toDecimal(line.qty)), toDecimal(0)).toString(),
    }))
  const blockedShipments = input.shipments
    .filter((shipment) => shipment.status !== 'PENDING' && shipment.status !== 'SHIPPED')
    .map((shipment) => ({ id: shipment.id, status: shipment.status }))

  // Committed = every non-PENDING shipment line (the floor `updateAllocation` itself enforces); it includes what shipped.
  const committed = sumByScope(shipmentScopeLines(input.shipments, (shipment) => shipment.status !== 'PENDING'))
  const releases: LeftoverRelease[] = []
  for (const allocation of input.allocations) {
    const keep = committed.get(leftoverScopeKey(allocation.lineId, allocation.productId, allocation.warehouseId)) ?? toDecimal(0)
    const allocated = toDecimal(allocation.qty)
    const release = allocated.sub(keep)
    if (release.lte(0)) continue
    releases.push({
      allocationId: allocation.id,
      lineId: allocation.lineId,
      productId: allocation.productId,
      warehouseId: allocation.warehouseId,
      allocatedQty: allocated.toString(),
      keepQty: keep.toString(),
      releaseQty: release.toString(),
    })
  }
  return { drafts, warehouseRefusal: input.warehouseRefusal, warehouseAcknowledgeable: Boolean(input.warehouseRefusal && input.warehouseAcknowledgeable), releases, blockedShipments }
}

export function completedOrderLeftoversIsEmpty(plan: CompletedOrderLeftoverPlan): boolean {
  return plan.drafts.length === 0 && plan.releases.length === 0
}

/**
 * Fingerprint of what the release would change: the drafts it deletes, the allocation it releases (with what each row keeps) and the shipments
 * it leaves alone. The preview returns it and the confirm must send it back; the confirm recomputes the plan under the order lock and refuses
 * on any difference, so a change between the two (a reopen for repack, a dispatch, a re-allocation) cannot make the action delete or release
 * something the operator was not shown. The warehouse refusal is excluded on purpose: it is re-evaluated live by the confirm anyway.
 */
export function completedOrderLeftoverPlanFingerprint(plan: CompletedOrderLeftoverPlan): string {
  const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const canonical = {
    drafts: byId(plan.drafts).map((d) => [d.id, d.warehouseId, d.trackingNumber, d.shippingService, d.lineCount, d.totalQty]),
    releases: [...plan.releases]
      .sort((a, b) => (a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0))
      .map((r) => [r.allocationId, r.lineId, r.productId, r.warehouseId, r.allocatedQty, r.keepQty, r.releaseQty]),
    blocked: byId(plan.blockedShipments).map((b) => [b.id, b.status]),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export const LEFTOVER_PLAN_CHANGED_REFUSAL = 'The order changed since you opened this dialog (a shipment or allocation was changed, for example by reopening a shipment for repack), so nothing was changed. Review what is listed now and confirm again.'
