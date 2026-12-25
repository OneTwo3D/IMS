import type { Prisma } from '@/app/generated/prisma/client'

/**
 * The open ASN rows of one kind of source that belong to a connector OTHER than the active one and can still block it: the manual
 * receipt guard and the transfer dispatch cancel read every connector's rows, so the views must too. A never-claimed CREATE_PENDING
 * placeholder without received units blocks nothing and is left out; with received units it still blocks the dispatch cancel.
 */
export async function findOtherConnectorBlockingAsnRows(
  client: Pick<Prisma.TransactionClient, 'wmsAsnMap'>,
  input: { sourceType: 'PURCHASE_ORDER' | 'STOCK_TRANSFER'; sourceIds: readonly string[]; activeConnector: string | null },
): Promise<Array<{ id: string; connector: string; sourceId: string }>> {
  if (input.sourceIds.length === 0) return []
  return client.wmsAsnMap.findMany({
    where: {
      sourceType: input.sourceType,
      sourceId: { in: [...input.sourceIds] },
      closedAt: null,
      ...(input.activeConnector === null ? {} : { connector: { not: input.activeConnector } }),
      NOT: {
        status: 'CREATE_PENDING',
        remoteCreateAttemptedAt: null,
        lines: {
          none: {
            OR: [
              { lastProcessedReceivedQty: { gt: 0 } },
              { qtyAccountedViaReceipt: { gt: 0 } },
              { qtyAccountedViaSnapshot: { gt: 0 } },
            ],
          },
        },
      },
    },
    select: { id: true, connector: true, sourceId: true },
  })
}
