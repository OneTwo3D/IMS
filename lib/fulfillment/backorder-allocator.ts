import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { enqueueStockSync } from '@/lib/shopping'
import { selectOrdersNeedingAllocation } from '@/lib/fulfillment/order-allocation-coverage'
import { MOVED_STOCK_HOLD_REFUSAL } from '@/lib/domain/wms/moved-stock-hold'

const BACKORDER_ELIGIBLE_STATUSES = ['PROCESSING', 'ALLOCATED'] as const

const MAX_KIT_EXPANSION_DEPTH = 16

export type BackorderSource =
  | 'purchase_receipt'
  | 'transfer_receive'
  | 'transfer_cancel'
  | 'transfer_dispatch'
  | 'stock_adjustment'
  | 'customer_return'

/**
 * Auto-allocate backordered sales orders when stock becomes available.
 *
 * Finds open sales orders (PROCESSING / ALLOCATED) whose shortfall sits
 * on a line that references one of `productIds` — including any KIT/BOM
 * parent (at any nesting depth) whose descendant components match — and
 * re-runs autoAllocateOrder FIFO so the oldest waiting customer gets
 * stock first. Orders whose shortfall is on an unrelated SKU are left
 * alone so we don't churn their existing allocations.
 *
 * Call this after a stock-increase operation and BEFORE enqueueStockSync
 * so the shopping portal sees the post-reservation availability. Errors
 * are logged per-order; never throws. `queueStockSync: false` leaves the storefronts
 * untouched (a system actor whose outbound pushes are held).
 */
export async function allocateBackordersForProducts(
  productIds: string[],
  context: { source: BackorderSource; referenceId?: string; referenceLabel?: string; queueStockSync?: boolean },
): Promise<{ orderIds: string[]; allocated: number; skipped: number; errors: number }> {
  const result = { orderIds: [] as string[], allocated: 0, skipped: 0, errors: 0 }
  const directIds = [...new Set(productIds.filter(Boolean))]
  if (directIds.length === 0) return result

  // SO-to-PO pegging: stock that has just landed on a purchase-order line goes to the order pegged to it FIRST; the
  // oldest-order-first pass below then hands out the remainder (and the pegged order is already covered, so it is skipped there).
  if (context.source === 'purchase_receipt') {
    const { allocatePeggedOrdersForProducts } = await import('@/lib/fulfillment/peg-allocator')
    const pegPass = await allocatePeggedOrdersForProducts(directIds, { source: 'purchase_receipt', referenceId: context.referenceId, referenceLabel: context.referenceLabel })
    // Counted into this result: the receipt's caller sees the failure, and the reallocation sweep retries the order.
    result.errors += pegPass.errors
  }

  // Walk only through KIT parents to every depth. BOM parents are treated
  // as leaf stock by expandFulfillmentRequirementsDecimal — receiving a BOM's
  // component doesn't improve BOM-line coverage (BOM orders need the
  // assembled BOM, not its components), so chasing through BOMs would
  // retry orders whose fulfillable qty didn't actually increase.
  const expandedSet = new Set(directIds)
  let frontier: string[] = directIds
  for (let depth = 0; depth < MAX_KIT_EXPANSION_DEPTH && frontier.length > 0; depth++) {
    const parents = await db.productComponent.findMany({
      where: {
        componentId: { in: frontier },
        product: { type: 'KIT' },
      },
      select: { productId: true },
    })
    const next: string[] = []
    for (const row of parents) {
      if (!expandedSet.has(row.productId)) {
        expandedSet.add(row.productId)
        next.push(row.productId)
      }
    }
    frontier = next
  }
  const expanded = [...expandedSet]
  const directIdsSet = new Set(directIds)

  // Exclude orders that hold a COMMITTED (non-PENDING) shipment. Rebuilding OrderAllocation
  // underneath a picked, packed or shipped commitment is the original hazard: the dispatch would
  // decrement stock against rows that no longer match it.
  //
  // o3d-4kfh r5 (Codex finding 4): PENDING DRAFTS NO LONGER EXCLUDE THE ORDER. They used to —
  // `shipments: { none: {} }` — because `autoAllocateOrder` rebuilt the rows without touching the
  // draft ShipmentLines. `reconcilePendingShipments` closed that at the source: the rewrite retires
  // exactly the drafts it unbacks and leaves the rest, tracking metadata included.
  //
  // Keeping the blanket exclusion after that actively broke the repair path it was written to
  // protect. The overallocation rebalancer releases ONE (product, warehouse) row at a time, so
  // trimming leaf A of an A+B kit leaves sibling B disproportionate, and THIS pass is what rebuilds
  // it. Since the reconciler now RETAINS an unrelated still-backed PENDING draft, that retained
  // draft made this filter skip the order entirely — B's reservation stranded, surfacing only as an
  // integrity failure at confirm-for-picking, invisible to the flat census.
  const candidates = await db.salesOrder.findMany({
    where: {
      status: { in: [...BACKORDER_ELIGIBLE_STATUSES] },
      lines: { some: { productId: { in: expanded } } },
      shipments: { none: { status: { not: 'PENDING' } } },
      // o3d-hqvrp.92: settled outside IMS: never backorder-allocated.
      outsideImsFulfilmentAt: null,
    },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      // o3d-jby: the shared coverage selector treats FULL as zero demand, matching
      // allocateSalesOrder. Both callers must supply it or they disagree again.
      refundStatus: true,
      lines: { select: { id: true, qty: true, productId: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  if (candidates.length === 0) return result

  // Keep only orders with outstanding demand on a line whose leaf requirements touch a
  // directly-replenished product — otherwise a KIT parent whose bottleneck component is elsewhere
  // would get its allocation needlessly rewritten without improving fulfillable qty. Coverage is the
  // shared, KIT-aware computation used by the periodic reallocation sweep too (o3d-9lx).
  const needsAllocation = await selectOrdersNeedingAllocation(
    candidates,
    (_line, reqs) => reqs.some((r) => directIdsSet.has(r.productId)),
  )
  if (needsAllocation.length === 0) return result

  const { autoAllocateOrder } = await import('@/app/actions/allocation')

  // autoAllocateOrder normally emits a stock sync per call. When we
  // re-allocate many backordered orders after a single stock increase,
  // the fanout of per-order syncs creates a burst of redundant storefront
  // updates. Defer each inner sync, then coalesce into one sync at the
  // end across the union of affected product IDs.
  // autoAllocateOrder catches its own exceptions and reports them via
  // { success: false, error }. The benign "No stock available" case is
  // expected here — the order simply couldn't be covered by the current
  // replenishment. Any other error (lock timeout, validation, etc.) is
  // a real failure and must be logged so replenishment flows don't
  // silently miss eligible backorders.
  const BENIGN_ALLOC_ERRORS = new Set([
    'No stock available for allocation',
    'Order has existing shipments; reallocation refused',
    // A transfer took this order's stock while the warehouse holds it: held until its operator task is done.
    MOVED_STOCK_HOLD_REFUSAL,
  ])
  const syncProductIds = new Set<string>()
  const skippedOrders: Array<{ orderId: string; orderRef: string; status: string | null }> = []
  for (const order of needsAllocation) {
    const orderRef = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
    try {
      const res = await autoAllocateOrder(order.id, {
        internalBypassToken: INTERNAL_ACTION_BYPASS,
        deferStockSync: true,
        // o3d-4kfh r5: matches the candidate filter above — the under-lock re-check must ask the
        // SAME question, or an order selected because its only shipment is a draft would be refused
        // the moment the lock is granted and the strand would survive the fix.
        refuseIfCommittedShipmentsExist: true,
        // o3d-6ab: candidates were selected by status OUTSIDE the order lock. Re-assert it under the
        // lock so an order that moved to ON_HOLD (or past PROCESSING) in that window is skipped rather
        // than silently re-reserved. A skip returns no error, so it is counted as neither done nor failed.
        requireStatusUnderLock: BACKORDER_ELIGIBLE_STATUSES,
        logOnlyIfChanged: true,
      })
      for (const productId of res.syncProductIds ?? []) syncProductIds.add(productId)
      if (res.success && (res.allocationCount ?? 0) > 0 && !res.unchanged) {
        result.allocated += 1
        result.orderIds.push(order.id)
      } else if (res.waitingForRefund) {
        // A refund of the order still owes its accounting: its reservations wait. Neither done nor failed.
      } else if (res.skipped) {
        skippedOrders.push({ orderId: order.id, orderRef, status: res.skippedStatus ?? null })
        // The order left the eligible set between selection and the lock. Nothing was written, so
        // this is neither a success nor a failure — but it DOES consume this one-shot replenishment
        // trigger, and the status-transition path does not re-run allocation. The periodic
        // reallocation sweep (o3d-9lx) is what picks the order up once it returns to PROCESSING;
        // without it this skip would strand the order until an unrelated future stock event
        // (o3d-lvcb). Counted so a repeatedly-skipped order is visible rather than invisible.
        result.skipped += 1
      } else if (res.error && !BENIGN_ALLOC_ERRORS.has(res.error)) {
        result.errors += 1
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: order.id,
          action: 'backorder_allocation_failed',
          tag: 'sales',
          level: 'ERROR',
          description: `Backorder allocation failed for ${orderRef}: ${res.error}`,
          metadata: { source: context.source, referenceId: context.referenceId ?? null },
        })
      }
    } catch (e) {
      result.errors += 1
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'backorder_allocation_failed',
        tag: 'sales',
        level: 'ERROR',
        description: `Backorder allocation failed for ${orderRef}: ${e instanceof Error ? e.message : String(e)}`,
        metadata: { source: context.source, referenceId: context.referenceId ?? null },
      })
    }
  }

  if (syncProductIds.size > 0 && context.queueStockSync !== false) {
    try {
      await enqueueStockSync([...syncProductIds], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
      // The storefront keeps its old quantities: reported in the result (the reallocation sweep's peg pass folds it into its run).
      result.errors += 1
    }
  }

  // Publish the skips rather than only returning them: EVERY production caller awaits this
  // function without reading its result, so a returned counter is discarded and a repeated
  // eligibility race would leave no durable trace at all — the opposite of the visibility
  // o3d-lvcb is claiming. WARNING, not ERROR: the reallocation sweep is expected to recover these,
  // and a run of them showing up here is the signal that it is not.
  if (skippedOrders.length > 0) {
    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: context.referenceId ?? context.source,
      action: 'backorder_allocation_skipped',
      tag: 'sales',
      level: 'WARNING',
      description: `Skipped ${skippedOrders.length} backordered order(s) that left the eligible set before the lock, after ${context.referenceLabel ?? context.source}; the reallocation sweep should pick them up`,
      metadata: {
        source: context.source,
        referenceId: context.referenceId ?? null,
        skippedCount: skippedOrders.length,
        skipped: skippedOrders,
      },
    })
  }

  if (result.allocated > 0) {
    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: context.referenceId ?? context.source,
      action: 'backorder_allocated',
      tag: 'sales',
      level: 'INFO',
      description: `Auto-allocated ${result.allocated} backordered order(s) after ${context.referenceLabel ?? context.source}`,
      metadata: {
        source: context.source,
        referenceId: context.referenceId ?? null,
        productIds: expanded,
        orderCount: result.allocated,
      },
    })
  }

  return result
}
