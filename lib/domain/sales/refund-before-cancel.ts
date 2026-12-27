/**
 * Whether an unshipped order can only be cancelled after a refund made IN IMS: its invoice is posted (so Cancel is refused until the
 * order is refunded in full, see cancelSalesOrderFulfillmentState), no shop can refund it (an imported shop order is refunded in the
 * shop) and return cases are off (on, a case is the way). The order page passes the answer to `canRefundOrder`, which adds the
 * server's own status rule, and offers the refund of the shipping charge with it.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { isInvoiceGoneDeferral } from '@/lib/domain/accounting/invoice-basis-deferral'
import { findPostedSalesInvoiceSync } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'

const NOT_UNSHIPPED_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']

export async function readRefundBeforeCancel(client: Prisma.TransactionClient, orderId: string): Promise<boolean> {
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      refundStatus: true,
      accountingInvoiceId: true,
      revenueDeferralBasis: true,
      revenueDeferredDate: true,
      revenueDeferralUnwindOwedAt: true,
      revenueDeferralUnwoundAmount: true,
      revenueDeferralUnwindInvoiceId: true,
      // A hand-linked order is handled outside the import, so a refund made in the shop never reaches it.
      _count: { select: { shoppingLinks: { where: { handLinked: false } } } },
    },
  })
  if (!order || order.refundStatus === 'FULL' || NOT_UNSHIPPED_STATUSES.includes(order.status)) return false
  if (order._count.shoppingLinks > 0 || isInvoiceGoneDeferral(order)) return false
  if (await readReturnCasesEnabled(client)) return false
  if ((await client.shipment.count({ where: { orderId, status: 'SHIPPED' } })) > 0) return false
  return (await findPostedSalesInvoiceSync(client, orderId)) !== null
}
