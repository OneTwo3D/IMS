import type { Prisma } from '@/app/generated/prisma/client'
import { CLAIMS_TO_HAVE_POSTED_WHERE } from '@/lib/domain/accounting/ledger-standing'

/**
 * THE POSTED ROWS OF A RECORD THAT CAN STILL QUEUE THEM AGAIN.
 *
 * A refund marked for retry (`accountingRetryRequired`) hands its recorded journals to the queue again on "Retry Accounting" (and on the automatic
 * retry), and a journal has no ledger id on the refund: the old sync row, found by its idempotency key, is all that stops a second posting. So data
 * retention must not delete it while the mark stands. It is emptied like the other retained evidence (the key and the per-account net stay, the
 * content goes), and expires once the refund is finished.
 *
 * No other path is known to queue a journal that was already posted (a finished refund that were marked again after its rows expired would be staged
 * again, but every caller looks for an existing refund first): a redelivered shop refund hands off only the credit note (held off by the refund's stored
 * ledger id), and recording a payment queues only the entry held back until then. A soft-deleted refund cannot be retried, so it keeps nothing.
 */
export async function requeueableRecordEvidenceWhere(client: {
  salesOrderRefund: { findMany(args: { where: Prisma.SalesOrderRefundWhereInput; select: { id: true } }): Promise<Array<{ id: string }>> }
}): Promise<Prisma.AccountingSyncLogWhereInput> {
  const refunds = await client.salesOrderRefund.findMany({ where: { accountingRetryRequired: true, deletedAt: null }, select: { id: true } })
  return { AND: [{ referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } }, CLAIMS_TO_HAVE_POSTED_WHERE] }
}
