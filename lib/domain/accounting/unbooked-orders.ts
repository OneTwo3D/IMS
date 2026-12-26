/**
 * ORDERS THE DAILY BATCH HAS NOT FINISHED WHOSE OUTCOME A STOCK TRACKING CHANGE WOULD ALTER
 * (a product switched between Simple and Non-Inventory in the product editor).
 *
 * Read from what the batch itself works from (the deferral stamp, or an invoice IMS posted), never from the posting
 * switch: an order that was never posted carries neither, so it blocks nothing, and one that was posted before posting
 * was switched off is still taken up when it is switched on again.
 *
 * A shipped order of the product itself is not listed: its shipment is journaled from the units on the shipment,
 * whatever the product type, and the no-shipment release never takes an order that has a shipment.
 */
import { Prisma } from '@/app/generated/prisma/client'

import {
  NEVER_SHIPS_LINE,
  NO_SHIPMENT_RELEASABLE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_ORDER_WHERE,
} from '@/lib/domain/accounting/no-shipment-release'

/**
 * Closed orders with a line of this product that the no-shipment release still owes, or would owe once the product
 * never ships. While it is Non-Inventory, switching it on leaves their revenue deferred for good; while it is Simple,
 * switching it off releases their revenue with no cost of goods and no relief of Allocated Inventory.
 */
export function unbookedNoShipmentOrderWhere(productId: string): Prisma.SalesOrderWhereInput {
  return {
    AND: [
      { lines: { some: { productId } } },
      { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, lines: { some: {}, every: { OR: [{ productId }, ...NEVER_SHIPS_LINE.OR, { refundLines: { some: {} } }] } } },
      {
        OR: [
          // Deferred and not yet released (before or after Group A2).
          {
            revenueDeferredDate: NO_SHIPMENT_RELEASE_ORDER_WHERE.revenueDeferredDate,
            unearnedRevenueAmount: NO_SHIPMENT_RELEASE_ORDER_WHERE.unearnedRevenueAmount,
          },
          // Invoiced by IMS and not yet deferred: Group A1 takes it up.
          { revenueDeferredDate: null, accountingInvoiceId: { not: null } },
        ],
      },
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
