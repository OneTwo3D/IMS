/**
 * WAS THIS ORDER'S REVENUE EVER DEFERRED? A full refund clears the `revenueDeferredDate` mark and keeps the amount Group A1
 * stored. An order that later stops being fully refunded is therefore deferred-with-no-mark: Group A1 must not defer it
 * again, and whatever Group A1 or its shipments posted before still counts. `revenueDeferredDate` alone answers only
 * "is the deferral open on the order now?".
 */
export function wasRevenueDeferred(order: { revenueDeferredDate: Date | string | null; unearnedRevenueAmount?: unknown }): boolean {
  return order.revenueDeferredDate != null || order.unearnedRevenueAmount != null
}

/** Deferred once, mark since cleared by a full refund. */
export function isDeferralMarkCleared(order: { revenueDeferredDate: Date | string | null; unearnedRevenueAmount?: unknown }): boolean {
  return order.revenueDeferredDate == null && wasRevenueDeferred(order)
}
