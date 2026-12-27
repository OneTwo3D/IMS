/**
 * Whether a person settled a shop refund's parked row as handled outside IMS. Such a refund is never recorded, linked or parked again, so
 * every writer asks this under the refund's own `wc_refund:<id>` lock.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { SETTLED_OUTSIDE_IMS_NOTE_PREFIX } from '@/lib/domain/sales/refund-cn-parity'
import { WC_REFUND_PARK_RECORD_KIND } from '@/lib/domain/sales/wc-sync-row-families'

export async function isShopRefundSettledOutside(db: Pick<Prisma.TransactionClient, 'shoppingSyncLog'>, orderId: string, externalRefundId: string): Promise<boolean> {
  const settled = await db.shoppingSyncLog.findFirst({
    where: { recordKind: WC_REFUND_PARK_RECORD_KIND, entityId: orderId, externalId: externalRefundId, status: 'SYNCED', errorMessage: { startsWith: SETTLED_OUTSIDE_IMS_NOTE_PREFIX } },
    select: { errorMessage: true },
  })
  // The note is checked again here: a test's stand-in client ignores the filter.
  return settled?.errorMessage?.startsWith(SETTLED_OUTSIDE_IMS_NOTE_PREFIX) ?? false
}
