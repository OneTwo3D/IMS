import type { Prisma } from '@/app/generated/prisma/client'
import { refundRelievedQtyByAllocation } from '@/lib/cost-layer-snapshots'

/**
 * The units refunds have relieved from each allocation row of an order (see
 * {@link refundRelievedQtyByAllocation}), from the live refund lines. Read it under the order lock.
 */
export async function loadRefundRelievedQtyByAllocation(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefundLine'>,
  orderId: string,
): Promise<Map<string, Prisma.Decimal>> {
  const lines = await client.salesOrderRefundLine.findMany({
    where: { refund: { orderId, deletedAt: null } },
    select: { costLayerSnapshot: true },
  })
  return refundRelievedQtyByAllocation(lines)
}
