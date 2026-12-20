/**
 * THE ONE DEFINITION OF A "HISTORICAL" ORDER FOR PROFIT, MARGIN AND COGS FIGURES.
 *
 * The storefront import marks an order `outsideImsFulfilmentAt` when IMS first sees it after its sale
 * was settled outside IMS. Two of those classes were despatched through the incumbent BEFORE the
 * opening stock was counted (the "historical" class, see
 * `lib/connectors/woocommerce/sync/outside-ims-despatch.ts`): IMS records them with no shipment, no
 * stock movement and no cost, because the opening stock already reflects the goods. Counted as
 * revenue with a zero cost they would overstate profit and margin.
 *
 * AN ORDER IS HISTORICAL WHEN ALL OF THESE HOLD:
 *   - `outsideImsFulfilmentAt` is set (a persisted marker the import writes once and never clears,
 *     so there is no date arithmetic against the opening-stock instant here);
 *   - it has NO SHIPPED shipment (an order IMS booked a despatch for, including an outside-IMS
 *     "despatched" booking, carries a shipped shipment and its cost);
 *   - no line carries a booked cost (`cogsBase` is null on every line).
 * An order created before the opening-stock instant but despatched through IMS afterwards has a shipment
 * and cost, so it is NOT historical and stays in every profit figure.
 *
 * WHAT IT AFFECTS: ONLY profit, margin and COGS-paired figures leave these orders out. Revenue,
 * order and unit counts, reorder demand / sales velocity and customer history keep them.
 *
 * Why not `cogs_entries`: the retention job hard-deletes old stock movements and their cost entries,
 * after which every old costed order would look cost-free. Shipments and the line cost survive.
 */
import type { Prisma } from '@/app/generated/prisma/client'

/** Prisma `where` for a SalesOrder that IS historical. For a relation filter use `{ order: HISTORICAL_ORDER_WHERE }`. */
export const HISTORICAL_ORDER_WHERE: Prisma.SalesOrderWhereInput = {
  outsideImsFulfilmentAt: { not: null },
  shipments: { none: { status: 'SHIPPED' } },
  lines: { none: { cogsBase: { not: null } } },
}

/** Prisma `where` for a SalesOrder that is NOT historical (its cost, when any, is on record). */
export const NOT_HISTORICAL_ORDER_WHERE: Prisma.SalesOrderWhereInput = { NOT: HISTORICAL_ORDER_WHERE }

/**
 * Select fragment for the order-level marker fields. Spread it into a `salesOrder` select, and select
 * `cogsBase` on the lines too. Only one shipped shipment is needed to prove cost exists.
 */
export const HISTORICAL_ORDER_MARKER_SELECT = {
  outsideImsFulfilmentAt: true,
  shipments: { where: { status: 'SHIPPED' as const }, select: { id: true }, take: 1 },
} as const

export type HistoricalOrderMarker = {
  outsideImsFulfilmentAt: Date | null
  /** Only the SHIPPED shipments need be present (see HISTORICAL_ORDER_MARKER_SELECT); any entry counts as shipped. */
  shipments: ReadonlyArray<unknown>
  lines: ReadonlyArray<{ cogsBase: unknown }>
}

/** In-memory twin of `HISTORICAL_ORDER_WHERE`. */
export function isHistoricalOrder(order: HistoricalOrderMarker): boolean {
  if (!order.outsideImsFulfilmentAt) return false
  if (order.shipments.length > 0) return false
  return order.lines.every((line) => line.cogsBase == null)
}

/** Keep the orders whose cost is on record: the set every profit / margin / COGS figure is taken over. */
export function ordersWithCostOnRecord<T extends HistoricalOrderMarker>(orders: readonly T[]): T[] {
  return orders.filter((order) => !isHistoricalOrder(order))
}

/** The visible note beside a profit figure; null when nothing was left out. */
export function historicalOrdersNote(excludedOrders: number): string | null {
  if (!Number.isFinite(excludedOrders) || excludedOrders <= 0) return null
  return `Profit excludes ${excludedOrders.toLocaleString('en-GB')} ${excludedOrders === 1 ? 'order' : 'orders'} completed before the opening stock count (no cost recorded).`
}
