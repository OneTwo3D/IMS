import type { Prisma } from '@/app/generated/prisma/client'
import { addMoney, toDecimal } from '@/lib/domain/math/decimal'
import { MINTSOFT_DISPATCHED_STATUSES } from '@/lib/connectors/mintsoft/api/orders'

/**
 * UNITS THE WAREHOUSE HAS DESPATCHED THAT IMS HAS NOT YET RECORDED AS SHIPPED (o3d-hqvrp.118).
 *
 * WHY IT EXISTS. Mintsoft takes a unit off `TotalStockLevel` when it despatches. IMS takes it off on-hand
 * only when the dispatch sweep applies the shipment, so for as long as the despatch is unrecorded the stock
 * sync sees "Mintsoft has fewer than IMS" by exactly those units. Aligning down in that window writes them
 * off, and the despatch then decrements stock a second time. The `reservedQty` gate cannot see it: it only
 * stops on-hand going BELOW the reservation, never on-hand being reduced BY the reserved units themselves.
 *
 * THE SOURCE. The units are still `order_allocations` rows (the reservation) on an order that is not yet
 * past SHIPPED in IMS. Two independent facts say the warehouse may already have despatched them:
 *   1. the cached WMS order status (`wms_order_status_snapshots`, written by the order-status sweep, a read
 *      of the WMS that does not depend on the dispatch sweep) is one of Mintsoft's despatched statuses; or
 *   2. the dispatch sweep has given up on the order (`dispatchDeadLetteredAt` / `dispatchUnresolvedAt`): its
 *      despatch state is UNKNOWN, which is not evidence that it has not shipped, so it holds the same way.
 *
 * Orders the warehouse has not despatched are NOT counted: their units are still on Mintsoft's shelves, so a
 * lower Mintsoft balance is not explained by them and the other gates still apply.
 *
 * STALE OR MISSING MEANS HOLD (Codex R1 HIGH). The cached status only proves "not despatched" while it is
 * FRESH. A live allocation on a pushed, unshipped order is therefore held for unless its snapshot is fresh and
 * not despatched. Fresh = fetched at or after the stock reading being acted on (`runStartedAt`), or within
 * `SNAPSHOT_FRESH_WINDOW_MINUTES` of the decision. The window is 45 minutes: the `wms-order-status` cron runs
 * every 15 minutes but only re-reads a snapshot older than the sweep's 30-minute stale threshold
 * (order-status-sweep.ts DEFAULT_STALE_MINUTES), so a healthy snapshot is at most 30 + 15 minutes old. No live
 * Mintsoft read is made here (reads are rate limited); a missing snapshot (cron off, order not yet swept)
 * holds. Hold-only: this can only ever delay an align-down, never apply one.
 */

/** DEFAULT_STALE_MINUTES (30) + the cron interval (15): the oldest a snapshot can be while the sweep is healthy. */
export const SNAPSHOT_FRESH_WINDOW_MINUTES = 45



/** IMS order statuses past which the shipment has been recorded (or the order is gone). */
const RECORDED_ORDER_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'] as const

type InFlightClient = Pick<Prisma.TransactionClient, 'orderAllocation'>

export type InFlightDispatchHold = {
  orderId: string
  orderNumber: string
  qty: number
  reason: 'despatched_at_wms' | 'despatch_state_unknown' | 'status_lookup_failed' | 'status_snapshot_missing' | 'status_snapshot_stale'
}

/** `orderDate` is when the order was placed (the storefront's date when known, else when IMS created it): how long it has been blocking is judged from it. */
export type UnlinkedOrderHold = { orderId: string; orderNumber: string; qty: number; orderDate: Date }

export async function loadInFlightDispatch(
  client: InFlightClient,
  input: { productId: string; warehouseId: string; connector?: string; now: Date; runStartedAt: Date },
): Promise<{ qty: number; holds: InFlightDispatchHold[]; unlinkedQty: number; unlinkedHolds: UnlinkedOrderHold[] }> {
  const connector = input.connector ?? 'mintsoft'
  // ORDERS IMS DID NOT PUSH (the woo-mintsoft bridge may have). The query below only sees orders carrying an IMS push link
  // (`wmsOrderPush.externalOrderId`). An order the bridge sent to Mintsoft has no such link, so Mintsoft can despatch it, and take the
  // units off its balance, with nothing here able to see it: a write-off now and the shipment IMS records later deduct the units twice.
  // Any open allocation without a live push link therefore holds the product. This is a HOLD with a reason, never an error.
  const unlinkedRows = await client.orderAllocation.findMany({
    where: {
      productId: input.productId,
      warehouseId: input.warehouseId,
      order: {
        status: { notIn: [...RECORDED_ORDER_STATUSES] },
        NOT: {
          wmsOrderPush: {
            is: {
              connector,
              externalOrderId: { not: null },
              state: { not: 'CANCELLED' },
            },
          },
        },
      },
    },
    select: { qty: true, order: { select: { id: true, orderNumber: true, externalCreatedAt: true, createdAt: true } } },
  })
  let unlinkedTotal = toDecimal(0)
  const unlinkedHolds: UnlinkedOrderHold[] = []
  for (const row of unlinkedRows) {
    unlinkedTotal = addMoney(unlinkedTotal, row.qty)
    unlinkedHolds.push({ orderId: row.order.id, orderNumber: row.order.orderNumber ?? row.order.id, qty: toDecimal(row.qty).toNumber(), orderDate: row.order.externalCreatedAt ?? row.order.createdAt })
  }
  const rows = await client.orderAllocation.findMany({
    where: {
      productId: input.productId,
      warehouseId: input.warehouseId,
      order: {
        status: { notIn: [...RECORDED_ORDER_STATUSES] },
        wmsOrderPush: {
          is: {
            connector,
            externalOrderId: { not: null },
            state: { not: 'CANCELLED' },
          },
        },
      },
    },
    select: {
      qty: true,
      order: {
        select: {
          id: true,
          orderNumber: true,
          wmsOrderStatus: { select: { status: true, fetchedAt: true, lastError: true } },
          wmsOrderPush: { select: { dispatchDeadLetteredAt: true, dispatchUnresolvedAt: true } },
        },
      },
    },
  })

  const freshCutoff = Math.min(
    input.runStartedAt.getTime(),
    input.now.getTime() - SNAPSHOT_FRESH_WINDOW_MINUTES * 60_000,
  )
  let total = toDecimal(0)
  const holds: InFlightDispatchHold[] = []
  for (const row of rows) {
    const snapshot = row.order.wmsOrderStatus
    const cachedStatus = snapshot?.status?.trim().toUpperCase() ?? ''
    let reason: InFlightDispatchHold['reason'] | null = null
    if (MINTSOFT_DISPATCHED_STATUSES.has(cachedStatus)) reason = 'despatched_at_wms'
    else if (row.order.wmsOrderPush?.dispatchDeadLetteredAt != null || row.order.wmsOrderPush?.dispatchUnresolvedAt != null) reason = 'despatch_state_unknown'
    // A FAILED REFRESH IS NOT A FRESH READ (Codex R2 HIGH). When a lookup throws, or cannot resolve the
    // order, the status sweep writes `fetchedAt = now` and `lastError` but KEEPS the old `status`
    // (order-status-sweep.ts, the two `update: { fetchedAt: new Date(), lastError }` writes), and a
    // successful read always writes `lastError: null`. So `lastError` set means the latest lookup is not
    // the last successful read, and `fetchedAt` is then the time of a FAILURE: the cached status is held
    // against, however recent that stamp is. When `lastError` is null `fetchedAt` is the successful read.
    else if (snapshot?.lastError != null) reason = 'status_lookup_failed'
    else if (!snapshot || cachedStatus === '') reason = 'status_snapshot_missing'
    else if (snapshot.fetchedAt.getTime() < freshCutoff) reason = 'status_snapshot_stale'
    if (reason) {
      total = addMoney(total, row.qty)
      holds.push({ orderId: row.order.id, orderNumber: row.order.orderNumber ?? row.order.id, qty: toDecimal(row.qty).toNumber(), reason })
    }
  }
  return { qty: total.toNumber(), holds, unlinkedQty: unlinkedTotal.toNumber(), unlinkedHolds }
}

export function describeUnlinkedHolds(holds: readonly UnlinkedOrderHold[]): string {
  return holds.slice(0, 10).map((hold) => `${hold.orderNumber} (${hold.qty})`).join('; ')
    + (holds.length > 10 ? `; and ${holds.length - 10} more` : '')
}

export function describeInFlightHolds(holds: readonly InFlightDispatchHold[]): string {
  return holds.slice(0, 10).map((hold) => `${hold.orderNumber} (${hold.qty}, ${hold.reason})`).join('; ')
    + (holds.length > 10 ? `; and ${holds.length - 10} more` : '')
}

/**
 * Of these orders, the ones that STILL block a product from aligning down: open, with an allocation, and no live IMS push link. The rest (linked,
 * shipped, cancelled, or no longer allocated) no longer block, so an operator row raised for them can be closed. Same predicate as `loadInFlightDispatch`'s
 * unlinked read, so the two cannot disagree.
 */
export async function orderIdsStillUnlinked(client: InFlightClient, orderIds: readonly string[], connector = 'mintsoft'): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set()
  const rows = await client.orderAllocation.findMany({
    where: {
      orderId: { in: [...orderIds] },
      order: {
        status: { notIn: [...RECORDED_ORDER_STATUSES] },
        NOT: { wmsOrderPush: { is: { connector, externalOrderId: { not: null }, state: { not: 'CANCELLED' } } } },
      },
    },
    select: { orderId: true },
    distinct: ['orderId'],
  })
  return new Set(rows.map((row) => row.orderId))
}
