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
  /** What stays: the quantity committed to shipments (shipped, or picked / packed) from this scope. */
  keepQty: string
  releaseQty: string
}

export type LeftoverBlockedShipment = { id: string; status: string }

export type CompletedOrderLeftoverPlan = {
  drafts: LeftoverDraft[]
  /** Why the drafts cannot be discarded (a warehouse order was pushed, or a despatch was recorded). Null when they can. */
  draftRefusal: string | null
  releases: LeftoverRelease[]
  /** Shipments in PICKING / PACKED: committed, never touched here. Allocation behind them stays. */
  blockedShipments: LeftoverBlockedShipment[]
}

export type WmsLinkEvidence = {
  externalOrderId: string | null
  pushedAt: Date | null
  cancelledAt: Date | null
  despatchSettledAt: Date | null
  despatchApplicationCount: number
}

/** The refusal text when a warehouse order exists for the order. Null = no WMS evidence in the way of discarding a draft. */
export function wmsDraftDiscardRefusal(link: WmsLinkEvidence | null): string | null {
  if (!link) return null
  if (link.despatchApplicationCount > 0 || link.despatchSettledAt) {
    return 'This order has a recorded warehouse despatch, so its draft shipments are tied to warehouse evidence and are not discarded here.'
  }
  if ((link.externalOrderId || link.pushedAt) && !link.cancelledAt) {
    return 'This order has been sent to the warehouse (a live warehouse order exists), so its draft shipments are not discarded here. Cancel or resolve the warehouse order first.'
  }
  return null
}

/** Pure planner: what the release action would change, from the order's current rows. */
export function planCompletedOrderLeftovers(input: {
  allocations: Array<LeftoverAllocationRow & { id: string }>
  shipments: Array<LeftoverShipment & { id: string }>
  link: WmsLinkEvidence | null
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
  return { drafts, draftRefusal: drafts.length > 0 ? wmsDraftDiscardRefusal(input.link) : null, releases, blockedShipments }
}

export function completedOrderLeftoversIsEmpty(plan: CompletedOrderLeftoverPlan): boolean {
  return plan.drafts.length === 0 && plan.releases.length === 0
}

type LeftoverReadClient = Pick<Prisma.TransactionClient, 'orderAllocation' | 'shipment' | 'wmsOrderPushLink'>

/** Reads the order's rows and plans. Run inside the order-locked transaction for the action, or on `db` for the preview. */
export async function loadCompletedOrderLeftoverPlan(client: LeftoverReadClient, orderId: string): Promise<CompletedOrderLeftoverPlan> {
  const [allocations, shipments, link] = await Promise.all([
    client.orderAllocation.findMany({ where: { orderId }, select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true } }),
    client.shipment.findMany({
      where: { orderId },
      select: { id: true, status: true, warehouseId: true, trackingNumber: true, shippingService: true, lines: { select: { lineId: true, productId: true, qty: true } } },
    }),
    client.wmsOrderPushLink.findUnique({
      where: { orderId },
      select: { externalOrderId: true, pushedAt: true, cancelledAt: true, despatchSettledAt: true, _count: { select: { despatchApplications: true } } },
    }),
  ])
  return planCompletedOrderLeftovers({
    allocations,
    shipments: shipments.map((shipment) => ({ ...shipment, status: String(shipment.status) })),
    link: link
      ? {
        externalOrderId: link.externalOrderId,
        pushedAt: link.pushedAt,
        cancelledAt: link.cancelledAt,
        despatchSettledAt: link.despatchSettledAt,
        despatchApplicationCount: link._count.despatchApplications,
      }
      : null,
  })
}
