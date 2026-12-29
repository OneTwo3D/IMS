/**
 * The words about estimated costs (lib/analytics/unshipped-cost.ts). Its own file with NO imports: browser pages import it, and the
 * rule's decimal arithmetic must not reach the browser bundle.
 */

/** The visible note beside a cost or profit figure; null when nothing is estimated and nothing left out. Counts only. */
export function estimatedCostNote(estimatedOrders: number, unknownCostOrders: number): string | null {
  const orders = (count: number) => `${count.toLocaleString('en-GB')} ${count === 1 ? 'order' : 'orders'}`
  const parts = [
    estimatedOrders > 0 ? `Includes estimated cost for ${orders(estimatedOrders)} not shipped yet.` : null,
    unknownCostOrders > 0 ? `${orders(unknownCostOrders)} left out: no cost known.` : null,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : null
}
