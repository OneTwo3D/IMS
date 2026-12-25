import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { splitReturnedProductsByProof } from '@/lib/domain/inventory/physical-return-proof'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'

/**
 * Backorder allocation after a REFUND's return booking, behind the physical-return proof (lib/domain/inventory/physical-return-proof.ts).
 *
 * A refund that books returned units into stock is not evidence the goods are back: only a booking into a quarantine or the restock
 * warehouse, or a logged Fulfillable return, is. So only PROVEN products are offered to waiting backorders here; an unproven one is
 * left alone and a warning is written to the order's activity so the hold is visible. (With refund_returns_in_transit_enabled ON a refund
 * books no stock at all, so there is nothing to allocate here; this guard is what stands between a refund-time booking into an ordinary
 * warehouse and a backorder when that switch is OFF.)
 *
 * Never throws (a failure is logged and the caller carries on, as the direct call it replaces did).
 */
export async function allocateBackordersForRefundReturn(params: {
  orderId: string
  orderRef: string
  warehouseId: string | null
  productIds: readonly string[]
  /** The units the refund returns per product, and the refund itself: with them the logged-return proof is quantity-aware (see physical-return-proof.ts). */
  quantities: ReadonlyMap<string, number | string>
  refundId: string
  referenceLabel: string
  /** The refund came from the storefront sync: its booking into the default return warehouse is automatic and is not proof by itself (physical-return-proof.ts). */
  automaticBooking?: boolean
}): Promise<{ allocatedFor: string[]; held: string[] }> {
  const outcome = { allocatedFor: [] as string[], held: [] as string[] }
  try {
    // The verdict is read UNDER THE ORDER LOCK, the same lock the arrival (a returns-inbox restock) holds while it clears documents, so the two never
    // read the parcel ledger half-way through each other's write.
    const split = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, params.orderId)
      return splitReturnedProductsByProof(tx, { orderId: params.orderId, warehouseId: params.warehouseId, productIds: params.productIds, quantities: params.quantities, refundId: params.refundId, automaticBooking: params.automaticBooking })
    })
    outcome.held = split.unproven
    outcome.allocatedFor = [...split.proven.keys()]
    if (split.unproven.length > 0) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: params.orderId,
        action: 'refund_return_allocation_held',
        tag: 'stock',
        level: 'WARNING',
        description: `${split.unproven.length} refunded product(s) on order ${params.orderRef} were not offered to backorders: a refund alone does not prove the goods are back. They count once booked into quarantine or the restock warehouse by a person, or once a Fulfillable return is logged (a storefront refund's automatic booking into the default return warehouse is not proof).`,
        metadata: { orderId: params.orderId, productIds: split.unproven, warehouseId: params.warehouseId },
      })
    }
    if (split.proven.size > 0) {
      await allocateBackordersForProducts([...split.proven.keys()], {
        source: 'customer_return',
        referenceId: params.orderId,
        referenceLabel: params.referenceLabel,
      })
    }
  } catch (error) {
    console.error(error)
  }
  return outcome
}
