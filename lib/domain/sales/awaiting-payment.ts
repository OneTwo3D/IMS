import type { Prisma } from '@/app/generated/prisma/client'

/**
 * AN UNPAID SHOP ORDER MUST NOT LOOK READY TO FULFIL.
 *
 * A storefront order WooCommerce still holds as `pending` (unpaid) is imported PENDING_PAYMENT and its stock is reserved at once. Allocation used to advance
 * that order to ALLOCATED, the status that reads "ready to ship", and the status sync then refused ALLOCATED -> PENDING_PAYMENT as a move backwards, so an
 * unpaid order sat in the fulfilment queue looking releasable. Now:
 *   - allocation still reserves the stock, but an unpaid shop order keeps its PENDING_PAYMENT / PROCESSING status (no advance to ALLOCATED);
 *   - the in-app fulfilment actions (create shipments, pick, pack, dispatch, mark shipped) refuse it;
 *   - the screens show "Awaiting payment".
 *
 * HOW A SHOP ORDER IS TOLD FROM A MANUAL ONE: a shop order carries a `ShoppingOrderLink` that the storefront import wrote (`handLinked = false`). A manual /
 * B2B order made in IMS has no link, and keeps its behaviour exactly: it is fulfilled on invoice / credit terms with `paidAt` null by design. An order an
 * operator hand-linked to a storefront order (`handLinked = true`) is handled outside the import, so it is treated as a manual order as well.
 *
 * Once payment arrives (`paidAt` set) every reader below answers "not awaiting" and the order behaves exactly as any paid order.
 */

/** The relation filter that says "this order came from the storefront import". */
export const SHOP_IMPORTED_LINK_FILTER = { shoppingLinks: { some: { handLinked: false } } } satisfies Prisma.SalesOrderWhereInput

/** Where-clause: an imported shop order whose payment has not arrived. */
export const AWAITING_SHOP_PAYMENT_WHERE = { paidAt: null, ...SHOP_IMPORTED_LINK_FILTER } satisfies Prisma.SalesOrderWhereInput

/** Statuses an awaiting-payment order can be in before anything physical has happened. Terminal / post-dispatch orders are never "awaiting". */
export const AWAITING_PAYMENT_STATUSES: ReadonlySet<string> = new Set(['PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'ON_HOLD'])

export type AwaitingPaymentFacts = {
  paidAt: Date | string | null | undefined
  status?: string | null
  /** True when the order has a non-hand-linked storefront link. */
  shopImported: boolean
}

/** Pure decision: an imported shop order, no payment recorded, not yet past fulfilment. */
export function isAwaitingShopPayment(order: AwaitingPaymentFacts): boolean {
  if (!order.shopImported) return false
  if (order.paidAt != null) return false
  if (order.status != null && !AWAITING_PAYMENT_STATUSES.has(order.status)) return false
  return true
}

export const AWAITING_PAYMENT_ACTION_REFUSAL =
  'This shop order is awaiting payment, so it cannot be fulfilled yet. It is released automatically when the storefront reports it paid; '
  + 'if it was paid another way (bank transfer, cash on delivery), record the payment or use Mark paid first, then try again.'

type Reader = {
  salesOrder: {
    findUnique(args: { where: { id: string }; select: { paidAt: true; status: true; shoppingLinks: { where: { handLinked: false }; select: { id: true }; take: 1 } } }): Promise<{
      paidAt: Date | null
      status: string
      shoppingLinks: Array<{ id: string }>
    } | null>
  }
}

/** Reads the order (use the caller's transaction, under the order lock, to decide at the instant of the write) and answers the refusal text, or null when the action may go on. */
export async function awaitingShopPaymentRefusal(client: unknown, orderId: string): Promise<string | null> {
  const order = await (client as Reader).salesOrder.findUnique({
    where: { id: orderId },
    select: { paidAt: true, status: true, shoppingLinks: { where: { handLinked: false }, select: { id: true }, take: 1 } },
  })
  if (!order) return null
  return isAwaitingShopPayment({ paidAt: order.paidAt, status: order.status, shopImported: (order.shoppingLinks?.length ?? 0) > 0 })
    ? AWAITING_PAYMENT_ACTION_REFUSAL
    : null
}

/** What is read, under the order lock, to decide whether an unpaid order may be put BACK to PENDING_PAYMENT. */
export type DemotionFacts = {
  shipmentCount: number
  hasWmsPush: boolean
  withdrawalHoldAt: Date | null
  withdrawalApprovedAt: Date | null
  outsideImsFulfilmentAt: Date | null
}

/** The select that loads {@link DemotionFacts}. */
export const DEMOTION_FACTS_SELECT = {
  withdrawalHoldAt: true, withdrawalApprovedAt: true, outsideImsFulfilmentAt: true,
  wmsOrderPush: { select: { id: true } },
  _count: { select: { shipments: true } },
} satisfies Prisma.SalesOrderSelect

export function demotionFactsOf(row: {
  withdrawalHoldAt: Date | null; withdrawalApprovedAt: Date | null; outsideImsFulfilmentAt: Date | null
  wmsOrderPush: { id: string } | null; _count: { shipments: number }
}): DemotionFacts {
  return {
    shipmentCount: row._count.shipments, hasWmsPush: row.wmsOrderPush != null,
    withdrawalHoldAt: row.withdrawalHoldAt, withdrawalApprovedAt: row.withdrawalApprovedAt, outsideImsFulfilmentAt: row.outsideImsFulfilmentAt,
  }
}

/** Why an unpaid order must NOT be moved back to PENDING_PAYMENT (null = it may). One rule for the status sync and the correction script. */
export function demotionBlocker(facts: DemotionFacts): string | null {
  if (facts.shipmentCount > 0) return 'it already has a shipment'
  if (facts.outsideImsFulfilmentAt) return 'settled outside IMS'
  if (facts.withdrawalHoldAt || facts.withdrawalApprovedAt) return 'EU withdrawal request on the order'
  if (facts.hasWmsPush) return 'the warehouse integration already holds a push for it'
  return null
}
