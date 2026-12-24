import type { Prisma } from '@/app/generated/prisma/client'
import { refundRelievedEntriesByAllocation, type CostLayerSnapshotEntry } from '@/lib/cost-layer-snapshots'

/**
 * The pins refunds have relieved from each allocation row of an order (see
 * {@link refundRelievedEntriesByAllocation}), from the live refund lines. Read it under the order lock.
 */
export async function loadRefundRelievedEntriesByAllocation(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefundLine'>,
  orderId: string,
): Promise<Map<string, CostLayerSnapshotEntry[]>> {
  const lines = await client.salesOrderRefundLine.findMany({
    where: { refund: { orderId, deletedAt: null } },
    select: { costLayerSnapshot: true },
  })
  return refundRelievedEntriesByAllocation(lines)
}
