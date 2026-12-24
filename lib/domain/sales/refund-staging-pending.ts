import { Prisma } from '@/app/generated/prisma/client'
import { REVERSAL_STAGING_NOT_STAGED } from '@/lib/domain/sales/refund-reversal-record'

/**
 * A WAITING REFUND: the refund is saved, but its accounting reversals and returned stock are not yet booked (that second
 * step failed). Until a retry succeeds, the order's reservations and posted batch amounts are still what that retry reads.
 *
 * `accountingRetryRequired` alone is too wide: it also covers a refund whose reversals are staged and whose credit note
 * alone is held.
 */
export const WAITING_REFUND_WHERE = {
  deletedAt: null,
  accountingRetryRequired: true,
  accountingRetrySyncs: { equals: Prisma.DbNull },
  reversalStagingState: REVERSAL_STAGING_NOT_STAGED,
} satisfies Prisma.SalesOrderRefundWhereInput

/** The same test on a row already read (the three columns plus the retry record). Keep in step with WAITING_REFUND_WHERE. */
export function isWaitingRefund(refund: {
  deletedAt?: Date | null
  accountingRetryRequired?: boolean | null
  accountingRetrySyncs?: Prisma.JsonValue | null
  reversalStagingState?: string | null
}): boolean {
  return refund.deletedAt == null
    && refund.accountingRetryRequired === true
    && refund.accountingRetrySyncs == null
    && refund.reversalStagingState === REVERSAL_STAGING_NOT_STAGED
}

export async function findWaitingRefund(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefund'>,
  orderId: string,
): Promise<{ id: string } | null> {
  return tx.salesOrderRefund.findFirst({ where: { orderId, ...WAITING_REFUND_WHERE }, select: { id: true } })
}
