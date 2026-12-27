/**
 * The shop refunds parked for a person to answer on a return case. While one is open, the shop may already have paid part or all of what a
 * case asked for, so nothing else may record that money as paid a second time.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { activeRefundParkWhere } from '@/lib/domain/sales/refund-park-recovery'

/** Ends every message of a shop refund parked because of a return case: the case page shows exactly these rows. */
export const CASE_PARK_MARK = 'Answer it on the return case page.'
export const STORE_CREDIT_PARK_MARK = 'is store credit in the shop, not money'

export type OpenShopQuestion = {
  id: string
  orderId: string
  wcRefundId: string
  /** What the shop paid, VAT included, order currency, as it said it; null when the row does not carry it. */
  amount: string | null
  storeCredit: boolean
  /** Sync > Exceptions has put the row back to be read again: still unanswered, and not to be answered until it is read. */
  retrying: boolean
}

/**
 * The parked shop refunds of these orders that wait for an answer on a return case. `includeRetrying` also takes a row that Sync >
 * Exceptions has put back to PENDING while it reads the refund again: still unanswered, so the guard on recording money counts it.
 */
export async function readOpenShopQuestions(
  client: Pick<Prisma.TransactionClient, 'shoppingSyncLog'>,
  orderIds: readonly string[],
  opts: { includeRetrying?: boolean } = {},
): Promise<OpenShopQuestion[]> {
  if (orderIds.length === 0) return []
  const parks = await client.shoppingSyncLog.findMany({
    where: { ...activeRefundParkWhere(), status: { in: opts.includeRetrying ? ['QUARANTINED', 'PENDING'] : ['QUARANTINED'] }, entityId: { in: [...orderIds] }, errorMessage: { contains: CASE_PARK_MARK } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, entityId: true, externalId: true, payload: true, errorMessage: true, status: true },
  })
  return parks.flatMap((park) => {
    if (!park.entityId || !park.externalId) return []
    const stated = (park.payload as { amount?: unknown } | null)?.amount
    const amount = (typeof stated === 'string' || typeof stated === 'number') && String(stated).trim() !== '' && Number.isFinite(Number(stated)) ? String(stated).trim() : null
    // A refund of nothing is no question and holds nothing up.
    if (amount !== null && Number(amount) === 0) return []
    return [{ id: park.id, orderId: park.entityId, wcRefundId: park.externalId, amount, storeCredit: park.errorMessage?.includes(STORE_CREDIT_PARK_MARK) === true, retrying: park.status === 'PENDING' }]
  })
}
