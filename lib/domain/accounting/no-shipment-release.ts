/**
 * RELEASING THE DEFERRED REVENUE OF AN ORDER THAT SHIPS NOTHING (gift cards, services and fees, and goods refunded before
 * anything was sent).
 *
 * The daily batch releases Unearned Revenue per shipment (Group B), so an order that reaches Shipped with no shipment
 * would keep its deferred amount for ever. Before its release pass the batch records one RELEASE-ONLY shipment for such
 * an order: SHIPPED, no lines, dated by the order's completion, marked `releaseOnly`. Group B then releases
 * the open deferred amount on it exactly as on any final shipment (same journal, reference, stamps, refund netting and
 * rebuild), with no cost of goods. It is not a parcel, so the screens and reports that list shipments leave it out.
 */
import { toDecimal, roundQuantity } from '@/lib/domain/math/decimal'
import { loadRefundedUnitsByOrderLine } from '@/lib/domain/sales/refund-demand-netting'
import { Prisma } from '@/app/generated/prisma/client'

import { FULLY_SHIPPED_TERMINAL_STATUSES } from '@/lib/domain/accounting/revenue-recognition'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'

/**
 * A line that never ships: a NON_INVENTORY product, or a fee line with no product (a mirrored storefront one has the shop's fee item id, a webshop
 * one its fee kind). A goods line with no product (not matched in IMS) may be physical, so it does not count. The one rule, also for the storefront
 * completion.
 */
export const NEVER_SHIPS_LINE = {
  OR: [
    { productId: { not: null }, product: { is: { type: 'NON_INVENTORY' } } },
    { productId: null, externalFeeItemId: { not: null } },
    { productId: null, wclcFeeKind: { not: null } },
  ],
} satisfies Prisma.SalesOrderLineWhereInput

/** The same test as {@link NEVER_SHIPS_LINE}, on a row already read. */
export function neverShips(line: { productId: string | null; externalFeeItemId: number | null; wclcFeeKind: string | null; product?: { type: string } | null }): boolean {
  return line.productId ? line.product?.type === 'NON_INVENTORY' : line.externalFeeItemId !== null || line.wclcFeeKind !== null
}

/**
 * The orders that MAY have nothing left to ship: every line never ships or has been refunded at least in part. A where
 * clause cannot add up refunded quantities, so the answer is {@link findNothingToShipOrderIds}; never use this alone.
 */
export const NOTHING_TO_SHIP_CANDIDATE_WHERE = {
  lines: { some: {}, every: { OR: [...NEVER_SHIPS_LINE.OR, { refundLines: { some: {} } }] } },
} satisfies Prisma.SalesOrderWhereInput

/**
 * What a release needs apart from the A1 and A2 stamps: completed, nothing to ship, no shipment of any kind. A fully
 * refunded order is reversed by its refund, and a deferral being unwound because its invoice is gone is left to the unwind.
 * The batch preview also uses this for the orders the same run will defer and stamp first.
 */
export const NO_SHIPMENT_RELEASABLE_ORDER_WHERE = {
  ...NOTHING_TO_SHIP_CANDIDATE_WHERE,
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

/** How many candidate orders are read at once: a page's ids and its refunds stay well inside the database's parameter limit. */
export const NOTHING_TO_SHIP_PAGE = 1_000

/** A line's quantity is gone when refunds have taken all of it: the quantity half of the nothing-to-ship rule. */
export function refundedInFull(line: { id: string; qty: unknown }, refunded: ReadonlyMap<string, Prisma.Decimal>): boolean {
  const qty = toDecimal(line.qty as never)
  return qty.gt(0) && roundQuantity(qty.sub(refunded.get(line.id) ?? 0), 4).lte(0)
}

/**
 * Of the orders matching `where`, those with nothing left to ship, in selection order. THE rule, shared by the release,
 * its preview, the accounting checks and Mark as shipped: every line either never ships or has been refunded in full.
 * A refunded goods line counts only while nothing of the order has been sent, the order is not refunded in full (a
 * full refund reverses its own accounting) and no refund still waits for its journals. `limit` counts MATCHES: an order
 * that only looks like a candidate does not use up a slot. The candidates' ids are read first, in one stable order, and
 * judged a page at a time, so any number of them can be waiting.
 */
export async function findNothingToShipOrderIds(
  client: Prisma.TransactionClient,
  where: Prisma.SalesOrderWhereInput,
  limit = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  const candidateIds = (await client.salesOrder.findMany({ where, orderBy: NO_SHIPMENT_RELEASE_SELECTION_ORDER, select: { id: true } }))
    .map((order) => order.id)
  const matches: string[] = []
  for (let at = 0; at < candidateIds.length && matches.length < limit; at += NOTHING_TO_SHIP_PAGE) {
    const orders = await client.salesOrder.findMany({
      where: { AND: [where, { id: { in: candidateIds.slice(at, at + NOTHING_TO_SHIP_PAGE) } }] },
      orderBy: NO_SHIPMENT_RELEASE_SELECTION_ORDER,
      select: {
        id: true,
        refundStatus: true,
        lines: { select: { id: true, orderId: true, productId: true, externalFeeItemId: true, wclcFeeKind: true, qty: true, product: { select: { type: true } } } },
        shipments: { where: { releaseOnly: false }, select: { id: true }, take: 1 },
        refunds: { where: { deletedAt: null, accountingRetryRequired: true }, select: { id: true }, take: 1 },
      },
    })
    const goods = orders.flatMap((order) => (order.lines ?? []).filter((line) => !neverShips(line)))
    const refunded = await loadRefundedUnitsByOrderLine(client, goods)
    for (const order of orders) {
      const lines = order.lines ?? []
      if (lines.length === 0) continue
      const open = lines.filter((line) => !neverShips(line))
      if (open.length > 0) {
        if (order.refundStatus === 'FULL' || order.shipments.length > 0 || order.refunds.length > 0) continue
        if (!open.every((line) => refundedInFull(line, refunded))) continue
      }
      matches.push(order.id)
    }
  }
  return matches.length > limit ? matches.slice(0, limit) : matches
}

/**
 * ORDERS WHOSE DEFERRAL WOULD NEVER BE RELEASED: every physical line was refunded in full before anything was sent, money was kept (refunded in
 * part), and the order is not completed, so it gets no release record either. With the return cases on, the daily batch does not defer them: what
 * was kept stays in Sales.
 */
export async function findNeverReleasableOrderIds(client: Prisma.TransactionClient, deferrable: Prisma.SalesOrderWhereInput): Promise<string[]> {
  if (!(await readReturnCasesEnabled(client))) return []
  const orders = await client.salesOrder.findMany({
    where: {
      AND: [deferrable, {
        ...NOTHING_TO_SHIP_CANDIDATE_WHERE,
        AND: [{ lines: { some: { refundLines: { some: {} } } } }],
        refundStatus: 'PARTIAL',
        status: { notIn: [...FULLY_SHIPPED_TERMINAL_STATUSES] },
        shipments: { none: {} },
      }],
    },
    select: { id: true, lines: { select: { id: true, orderId: true, productId: true, externalFeeItemId: true, wclcFeeKind: true, qty: true, product: { select: { type: true } } } } },
  })
  if (orders.length === 0) return []
  const refunded = await loadRefundedUnitsByOrderLine(client, orders.flatMap((order) => order.lines.filter((line) => !neverShips(line))))
  return orders.flatMap((order) => {
    const goods = order.lines.filter((line) => !neverShips(line))
    // A service or gift card still owed is delivered when the order completes, and is released then.
    const others = order.lines.filter((line) => neverShips(line) && line.productId !== null)
    return goods.length > 0 && [...goods, ...others].every((line) => refundedInFull(line, refunded)) ? [order.id] : []
  })
}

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
  const candidates = await findNothingToShipOrderIds(tx, NO_SHIPMENT_RELEASE_ORDER_WHERE, limit + 1)
  const ids = candidates.slice(0, limit).sort()
  const hasMore = candidates.length > limit
  if (ids.length === 0) return { recorded: 0, hasMore, withoutWarehouse: 0 }
  for (const id of ids) await lockSalesOrder(tx, id)
  const stillOwed = await findNothingToShipOrderIds(tx, { ...NO_SHIPMENT_RELEASE_ORDER_WHERE, id: { in: ids } })
  const orders = await tx.salesOrder.findMany({
    where: { ...NO_SHIPMENT_RELEASE_ORDER_WHERE, id: { in: stillOwed } },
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
