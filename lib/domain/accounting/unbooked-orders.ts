/**
 * ORDERS THE DAILY BATCH HAS NOT FINISHED WHOSE OUTCOME A STOCK TRACKING CHANGE WOULD ALTER
 * (a product switched between Simple and Non-Inventory in the product editor).
 *
 * Read from what the batch itself works from (the deferral stamp, or an invoice IMS posted), never from the posting
 * switch: an order that was never posted carries neither, so it blocks nothing, and one that was posted before posting
 * was switched off is still taken up when it is switched on again.
 *
 * A shipped order of the product itself is not listed for its cost: its shipment is journaled from the units on the
 * shipment, whatever the product type, and the no-shipment release never takes an order that has a shipment. It is
 * listed where the change would hold back its revenue (see {@link unjournaledPartialOrderWhere}).
 */
import { Prisma } from '@/app/generated/prisma/client'

import {
  NEVER_SHIPS_LINE,
  neverShips,
  NO_SHIPMENT_RELEASABLE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_ORDER_WHERE,
  NOTHING_TO_SHIP_PAGE,
  refundedInFull,
} from '@/lib/domain/accounting/no-shipment-release'
import { loadRefundedUnitsByOrderLine } from '@/lib/domain/sales/refund-demand-netting'

/** Revenue still to be released: deferred and open, or invoiced by IMS and not yet deferred (Group A1 takes it up). */
const UNRELEASED_REVENUE_WHERE: Prisma.SalesOrderWhereInput = {
  OR: [
    // Deferred and not yet released (before or after Group A2).
    {
      revenueDeferredDate: NO_SHIPMENT_RELEASE_ORDER_WHERE.revenueDeferredDate,
      unearnedRevenueAmount: NO_SHIPMENT_RELEASE_ORDER_WHERE.unearnedRevenueAmount,
    },
    { revenueDeferredDate: null, unearnedRevenueAmount: null, accountingInvoiceId: { not: null } },
  ],
}

/**
 * Closed orders with a line of this product that the no-shipment release still owes, or would owe once the product
 * never ships. While it is Non-Inventory, switching it on leaves their revenue deferred for good; while it is Simple,
 * switching it off releases their revenue with no cost of goods and no relief of Allocated Inventory. A where clause
 * cannot add up refunded quantities, so its hits are confirmed by {@link findUnbookedOrders}.
 */
export function unbookedNoShipmentOrderWhere(productId: string): Prisma.SalesOrderWhereInput {
  return {
    AND: [
      { lines: { some: { productId } } },
      { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, lines: { some: {}, every: { OR: [{ productId }, ...NEVER_SHIPS_LINE.OR, { refundLines: { some: {} } }] } } },
      UNRELEASED_REVENUE_WHERE,
    ],
  }
}

/**
 * Partly refunded orders with a shipment not yet journaled and a line of this product: the true-up on that shipment
 * waits for every goods unit, passes over a Non-Inventory line, and never runs where no goods line is left. Made
 * stock-tracked, a line not refunded in full would be waited for and never sent; made Non-Inventory, the order's only
 * goods would leave nothing for the true-up to run on. Either way the revenue stays held back.
 */
export function unjournaledPartialOrderWhere(productId: string): Prisma.SalesOrderWhereInput {
  return {
    AND: [
      { lines: { some: { productId } } },
      { refundStatus: 'PARTIAL', shipments: { some: { status: 'SHIPPED', releaseOnly: false, shipmentJournalDate: null } } },
      UNRELEASED_REVENUE_WHERE,
    ],
  }
}

/**
 * Orders with a kit line (of a kit containing the product) that has no stored recipe and a shipment not yet journaled:
 * the shipment's revenue share is worked out from the kit's current stock-tracked components.
 */
export function unjournaledKitOrderWhere(kitIds: string[]): Prisma.SalesOrderWhereInput {
  return {
    lines: { some: { productId: { in: kitIds }, fulfillmentRequirements: { equals: Prisma.DbNull } } },
    shipments: { some: { status: 'SHIPPED', shipmentJournalDate: null } },
    OR: [{ revenueDeferredDate: { not: null } }, { accountingInvoiceId: { not: null } }],
  }
}

type UnbookedOrder = { id: string; orderNumber: string | null; externalOrderNumber: string | null }

/**
 * The closed orders (`closed` narrows the status) that stop this product starting or stopping stock tracking: the two
 * where clauses above, each confirmed by quantity, and the kit orders.
 */
export async function findUnbookedOrders(
  client: unknown,
  input: { productId: string; change: 'start' | 'stop'; kitIds: string[]; closed: Prisma.SalesOrderWhereInput },
): Promise<UnbookedOrder[]> {
  const db = client as Prisma.TransactionClient
  const { productId, change, kitIds, closed } = input
  const select = {
    id: true,
    orderNumber: true,
    externalOrderNumber: true,
    lines: { select: { id: true, orderId: true, productId: true, externalFeeItemId: true, wclcFeeKind: true, qty: true, product: { select: { type: true } } } },
  } satisfies Prisma.SalesOrderSelect
  const confirmed = async (where: Prisma.SalesOrderWhereInput, blocks: (lines: Array<{ id: string; qty: unknown; productId: string | null; externalFeeItemId: number | null; wclcFeeKind: string | null; product: { type: string } | null }>, refunded: Map<string, Prisma.Decimal>) => boolean) => {
    const ids = (await db.salesOrder.findMany({ where: { AND: [closed, where] }, select: { id: true } })).map((order) => order.id)
    const hits: UnbookedOrder[] = []
    for (let at = 0; at < ids.length; at += NOTHING_TO_SHIP_PAGE) {
      const orders = await db.salesOrder.findMany({ where: { id: { in: ids.slice(at, at + NOTHING_TO_SHIP_PAGE) } }, select })
      const refunded = await loadRefundedUnitsByOrderLine(db, orders.flatMap((order) => order.lines))
      hits.push(...orders.filter((order) => blocks(order.lines, refunded)))
    }
    return hits
  }
  const found = [
    // Every OTHER goods line must be refunded in full, or the order owes no release either way.
    ...await confirmed(unbookedNoShipmentOrderWhere(productId), (lines, refunded) =>
      lines.every((line) => line.productId === productId || neverShips(line) || refundedInFull(line, refunded))),
    ...(change === 'start'
      ? await confirmed(unjournaledPartialOrderWhere(productId), (lines, refunded) =>
          lines.some((line) => line.productId === productId && !refundedInFull(line, refunded)))
      : await confirmed(unjournaledPartialOrderWhere(productId), (lines) =>
          lines.every((line) => line.productId === productId || !line.productId || line.product?.type === 'NON_INVENTORY'))),
    ...(kitIds.length > 0
      ? await db.salesOrder.findMany({ where: { AND: [closed, unjournaledKitOrderWhere(kitIds)] }, select: { id: true, orderNumber: true, externalOrderNumber: true } })
      : []),
  ]
  return [...new Map(found.map((order) => [order.id, order])).values()]
}
