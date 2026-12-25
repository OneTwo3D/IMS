import { logActivity } from '@/lib/activity-log'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { enqueueStockSync } from '@/lib/shopping'

// cv67: post-commit side effects (backorder allocation, over-allocation release,
// WooCommerce stock-sync enqueue) run best-effort AFTER the adjustment commits, so
// a failure can't roll the adjustment back. Previously these were swallowed with
// console.error only — invisible to operators, so a failed enqueue silently drifted
// store stock. Surface them to the activity log (WARNING) so they're auditable and
// the operator can re-sync. Never throws (the adjustment already committed).
export async function logStockSideEffectFailure(action: string, error: unknown): Promise<void> {
  console.error(error)
  try {
    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      action,
      tag: 'sync',
      level: 'WARNING',
      description: `Post-commit ${action} failed; stock/orders may need re-sync: ${error instanceof Error ? error.message : String(error)}`,
    })
  } catch (logError) {
    console.error(logError)
  }
}

/**
 * The work that follows a committed single stock adjustment. Never throws.
 *
 * Also run when the same submission is repeated, because the first attempt may have stopped between its commit and here.
 * That is safe without recording what already ran: each step reads CURRENT stock under its own locks and does nothing when
 * there is nothing left to do (release: only while reserved exceeds on hand; allocation: only orders still short; stock sync:
 * queues the product, and the push sends the quantity of that moment). So a repeat may also arrive while the first attempt is
 * still in here. `qty` only chooses which steps apply; it is never booked again.
 */
export async function runStockAdjustmentFollowUps(adjustment: {
  productId: string
  warehouseId: string
  qty: number
  warehouseName: string
}): Promise<void> {
  const { productId, warehouseId, qty, warehouseName } = adjustment
  if (qty > 0) {
    try {
      await allocateBackordersForProducts([productId], {
        source: 'stock_adjustment',
        referenceId: productId,
        referenceLabel: `stock adjustment (+${qty}) at ${warehouseName}`,
      })
    } catch (allocError) {
      await logStockSideEffectFailure('backorder_allocation', allocError)
    }
  } else if (qty < 0) {
    try {
      await releaseOverallocations(
        [{ productId, warehouseId }],
        { source: 'stock_adjustment', referenceId: productId, referenceLabel: `stock adjustment (${qty}) at ${warehouseName}` },
      )
    } catch (rebalanceError) {
      await logStockSideEffectFailure('overallocation_release', rebalanceError)
    }
  }

  try {
    await enqueueStockSync([productId], 'IMS_CHANGE')
  } catch (syncError) {
    await logStockSideEffectFailure('stock_sync_enqueue', syncError)
  }
}
