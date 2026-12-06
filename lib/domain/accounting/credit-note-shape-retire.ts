import type { Prisma } from '@/app/generated/prisma/client'
import { heldClaimWhere, type HeldClaim } from '@/lib/domain/accounting/sync-claim-fence'

/**
 * THE REMEDY FOR A CREDIT NOTE THE POSTER REFUSED FOR A SHAPE MISMATCH (lib/domain/accounting/coupon-discount-shape.ts `couponShapePostingRefusal`).
 *
 * A credit note is queued once under the fixed key `sales-order-refund:<refund>:credit-note`. If it is refused at the poster (the order's invoice changed shape after it was built) and simply left FAILED, a
 * rebuild finds that prior attempt (a FAILED row with no document id reads as unknown) and queues nothing, so "retry the refund's accounting" would do nothing. So the refusal does what the orphan sweep does for a
 * row that provably made no request (lib/domain/accounting/orphan-sweep.ts): the claimed row is retired CANCELLED with `abandonedBeforeRemoteCall: true`, which frees the key (a proven-not-posted row), and the
 * refund's accounting is marked retry-required, so the ordinary retry (`retryRefundAccounting`) rebuilds the credit note in the order's current shape under the same key. No new key scheme.
 *
 * ONLY WHEN NOTHING CAN HAVE LEFT: the row must carry no document id, no create-dispatch marker and no remote-attempt stamp. Anything else is left as a plain refusal (FAILED, reported), never retired.
 * Claim-fenced: a row this attempt no longer holds is not touched.
 */
export async function retireShapeMismatchedCreditNote(
  client: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrderRefund'>,
  input: { entryId: string; claim: HeldClaim; attemptRevision: number; refundId: string; reason: string },
): Promise<boolean> {
  const own = await client.accountingSyncLog.findUnique({
    where: { id: input.entryId },
    select: { externalTransactionId: true, createDispatchedAt: true, remoteAttemptedAt: true },
  })
  if (!own || (own.externalTransactionId ?? '').trim() !== '' || own.createDispatchedAt || own.remoteAttemptedAt) return false
  const retired = await client.accountingSyncLog.updateMany({
    where: { ...heldClaimWhere(input.entryId, input.claim), attemptRevision: input.attemptRevision, externalTransactionId: null, createDispatchedAt: null, remoteAttemptedAt: null },
    data: { status: 'CANCELLED', errorMessage: input.reason, processingStartedAt: null, abandonedBeforeRemoteCall: true },
  })
  if (retired.count !== 1) return false
  // updateMany + deletedAt: null: a soft-deleted refund is never re-armed.
  await client.salesOrderRefund.updateMany({
    where: { id: input.refundId, deletedAt: null },
    data: { accountingRetryRequired: true, accountingWarning: input.reason },
  })
  return true
}
