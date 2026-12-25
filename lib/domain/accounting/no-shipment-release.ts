/**
 * RELEASING THE DEFERRED REVENUE OF AN ORDER THAT SHIPS NOTHING (gift cards, services, fees only).
 *
 * The daily batch releases Unearned Revenue per shipment (Group B), so an order that reaches Shipped with no shipment
 * would keep its deferred amount for ever. Before its release pass the batch records one RELEASE-ONLY shipment for such
 * an order: SHIPPED, no lines, dated by the order's completion, marked `releaseOnly`. Group B then releases
 * the open deferred amount on it exactly as on any final shipment (same journal, reference, stamps, refund netting and
 * rebuild), with no cost of goods. It is not a parcel, so the screens and reports that list shipments leave it out.
 */
import { Prisma } from '@/app/generated/prisma/client'

import { FULLY_SHIPPED_TERMINAL_STATUSES } from '@/lib/domain/accounting/revenue-recognition'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'

/**
 * A line that never ships: a NON_INVENTORY product, or a mirrored storefront fee line. A goods line with no product
 * (not matched in IMS) may be physical, so it does not count. The same rule as `hasNoPhysicalLines` in the storefront completion.
 */
export const NEVER_SHIPS_LINE = {
  OR: [
    { productId: { not: null }, product: { is: { type: 'NON_INVENTORY' } } },
    { productId: null, externalFeeItemId: { not: null } },
  ],
} satisfies Prisma.SalesOrderLineWhereInput

/** Orders with at least one line and nothing physical on any of them. */
export const NOTHING_TO_SHIP_ORDER_WHERE = {
  lines: { some: {}, every: NEVER_SHIPS_LINE },
} satisfies Prisma.SalesOrderWhereInput

/**
 * What a release needs apart from the A1 and A2 stamps: completed, nothing to ship, no shipment of any kind. A fully
 * refunded order is reversed by its refund, and a deferral being unwound because its invoice is gone is left to the unwind.
 * The batch preview also uses this for the orders the same run will defer and stamp first.
 */
export const NO_SHIPMENT_RELEASABLE_ORDER_WHERE = {
  ...NOTHING_TO_SHIP_ORDER_WHERE,
  status: { in: [...FULLY_SHIPPED_TERMINAL_STATUSES] },
  refundStatus: { not: 'FULL' },
  revenueDeferralUnwindOwedAt: null,
  shipments: { none: {} },
} satisfies Prisma.SalesOrderWhereInput

/** The orders owed a release record: releasable, deferred (and past Group A2, which Group B requires), still holding a deferred amount. */
export const NO_SHIPMENT_RELEASE_ORDER_WHERE = {
  ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE,
  revenueDeferredDate: { not: null },
  inventoryAllocatedDate: { not: null },
  unearnedRevenueAmount: { gt: 0 },
} satisfies Prisma.SalesOrderWhereInput

export const NO_SHIPMENT_RELEASE_SELECTION_ORDER: Prisma.SalesOrderOrderByWithRelationInput[] = [
  { shippedAt: 'asc' },
  { id: 'asc' },
]

/** The day a release record is dated: the completion, or, where none was recorded, the payment (else the order's creation). */
export function noShipmentCompletionInstant(order: { shippedAt: Date | null; paidAt: Date | null; createdAt: Date }): Date {
  return order.shippedAt ?? order.paidAt ?? order.createdAt
}

/**
 * Record the release-only shipments owed, oldest completion first. Call under the daily-batch lock. The orders are
 * row-locked and re-read before the insert, so a repeat run, or a shipment created meanwhile, adds nothing.
 */
export async function recordNoShipmentReleases(
  tx: Prisma.TransactionClient,
  limit: number,
): Promise<{ recorded: number; hasMore: boolean; withoutWarehouse: number }> {
  const candidates = await tx.salesOrder.findMany({
    where: NO_SHIPMENT_RELEASE_ORDER_WHERE,
    select: { id: true },
    orderBy: NO_SHIPMENT_RELEASE_SELECTION_ORDER,
    take: limit + 1,
  })
  const ids = candidates.slice(0, limit).map((order) => order.id).sort()
  const hasMore = candidates.length > limit
  if (ids.length === 0) return { recorded: 0, hasMore, withoutWarehouse: 0 }
  for (const id of ids) await lockSalesOrder(tx, id)
  const orders = await tx.salesOrder.findMany({
    where: { ...NO_SHIPMENT_RELEASE_ORDER_WHERE, id: { in: ids } },
    select: { id: true, shipFromWarehouseId: true, shippedAt: true, paidAt: true, createdAt: true },
  })
  // A shipment row needs a warehouse; nothing leaves it.
  const fallback = await tx.warehouse.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }], select: { id: true } })
  let recorded = 0
  let withoutWarehouse = 0
  for (const order of orders) {
    const warehouseId = order.shipFromWarehouseId ?? fallback?.id
    if (!warehouseId) { withoutWarehouse++; continue }
    await tx.shipment.create({
      data: { orderId: order.id, warehouseId, status: 'SHIPPED', shippedAt: noShipmentCompletionInstant(order), releaseOnly: true },
    })
    recorded++
  }
  return { recorded, hasMore, withoutWarehouse }
}
