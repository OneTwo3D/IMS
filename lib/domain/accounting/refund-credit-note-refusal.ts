import { accountingPostingKey, type AccountingPostingKey } from '@/lib/accounting/posting-key'
import { classifyPriorAttempts, priorAttemptsWhere, PRIOR_ATTEMPT_SELECT, type PriorAttemptRow } from '@/lib/domain/accounting/prior-posting-evidence'
import { clearAccountingPostingRefusal, recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import type { Prisma } from '@/app/generated/prisma/client'

/**
 * A REFUND CREDIT NOTE REFUSED BECAUSE AN EARLIER ATTEMPT MAY HAVE REACHED THE LEDGER NEEDS A ROW A PERSON CAN ACT ON.
 *
 * The enqueue refuses when the only earlier attempt FAILED, was cancelled without proof that it never left, or was settled "not posted" by an
 * operator. The refund then stays marked for retry, every retry is refused the same way, and until the refund is finished no further refund is
 * accepted on the order. This writes ONE exception-inbox row per posting key (kind `refund_credit_note`), so the existing steps work: take for
 * hand posting, mark handled, Retry Accounting. A FAILED row is different: the take is refused while it stands, so it is first retried or
 * settled in the sync log.
 *
 * HOW THE ROW CLOSES (no mechanism of its own): the next enqueue that finds the credit note queued or posted clears it (Retry Accounting after the
 * FAILED row was retried or settled as posted); "Mark as handled" closes it; deleting the refund closes it (refund-delete-service.ts).
 */
export const REFUND_CREDIT_NOTE_REFUSAL_REASON = 'refund_credit_note_prior_attempt'

export const refundCreditNoteIdempotencyKey = (refundId: string): string => `sales-order-refund:${refundId}:credit-note`

export function refundCreditNotePostingKey(refundId: string): AccountingPostingKey {
  return accountingPostingKey({
    type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId, idempotencyKey: refundCreditNoteIdempotencyKey(refundId),
  })
}

/** The earlier attempt that stands in the way. A FAILED one wins: it has to be dealt with in the sync log before anything else works. */
export type RefundCreditNoteBlocker = { syncLogId: string; failed: boolean }

/** `null` unless the enqueue of this refund's credit note would be refused over an earlier attempt. */
export function refundCreditNoteBlocker(rows: readonly PriorAttemptRow[]): RefundCreditNoteBlocker | null {
  const verdict = classifyPriorAttempts(rows)
  if (verdict.kind !== 'blocked' && verdict.kind !== 'unresolved') return null
  const failed = rows.find((row) => row.status === 'FAILED')
  return { syncLogId: failed?.id ?? verdict.syncLogId, failed: failed !== undefined }
}

/** What the refusal inbox row says to do. The take / mark steps themselves are rendered above it from hand-post-instruction.ts. */
export function refundCreditNoteRemedy({ syncLogId, failed }: RefundCreditNoteBlocker): string {
  return failed
    ? `An earlier attempt at this credit note (accounting sync row ${syncLogId}) FAILED, and may or may not have reached Xero. `
      + 'Look in Xero for the credit note first. Then, in the sync log under Integrations > Xero, deal with that row: if Xero has the credit '
      + 'note, use its settle button, choose "It DID post" and give the Xero credit note id; if Xero does not have it, use '
      + '"Retry this entry". Then use "Retry Accounting" on the refund (on the sales order).'
    : `An earlier attempt at this credit note (accounting sync row ${syncLogId}) was cancelled, or was recorded as not posted, and that does `
      + 'not prove Xero never received it, so IMS will not send it. Follow the steps on this row. When it is marked as handled, use '
      + '"Retry Accounting" on the refund (on the sales order).'
}

/** The same, for the refund itself (its stored warning and the answer to "Retry Accounting"). */
export function refundCreditNoteProblemText({ syncLogId, failed }: RefundCreditNoteBlocker): string {
  return failed
    ? `CREDIT NOTE NOT SENT: an earlier attempt (accounting sync row ${syncLogId}) FAILED, and may or may not have reached Xero. `
      + 'Look in Xero for it first. Then, in the sync log under Integrations > Xero, deal with that row: if Xero has the credit note, use its '
      + 'settle button, choose "It DID post" and give the Xero credit note id; if Xero does not have it, use "Retry this entry". Then use '
      + '"Retry Accounting" on the refund.'
    : `CREDIT NOTE NOT SENT: an earlier attempt (accounting sync row ${syncLogId}) was cancelled, or was recorded as not posted, and that does `
      + 'not prove Xero never received it. Open Sync > Exceptions, find this refund under "Accounting postings IMS refused to queue" and follow '
      + 'the steps on that row until it is marked as handled. Then use "Retry Accounting" on the refund.'
}

export async function recordRefundCreditNoteRefusal(
  client: PostingRefusalClient,
  posting: AccountingPostingKey,
  blocker: RefundCreditNoteBlocker,
): Promise<void> {
  if (posting.type !== 'CREDIT_NOTE' || posting.referenceType !== 'SalesOrderRefund') return
  await recordAccountingPostingRefusal(client, posting, {
    kind: 'refund_credit_note',
    chartConnector: 'xero',
    activeConnector: 'xero',
    reason: REFUND_CREDIT_NOTE_REFUSAL_REASON,
    committed: 'the refund is recorded in IMS, and its credit note was not queued',
    remedy: refundCreditNoteRemedy(blocker),
    detail: { syncLogId: blocker.syncLogId },
  })
}

type RefundCreditNoteClient = {
  accountingSyncLog: Pick<Prisma.TransactionClient['accountingSyncLog'], 'findMany'>
  accountingPostingRefusal: Pick<Prisma.TransactionClient['accountingPostingRefusal'], 'findUnique'>
}

/**
 * The credit-note problem of a refund, or `null` when there is none (or the posting was marked handled, so nothing is owed).
 */
export async function readRefundCreditNoteBlocker(db: RefundCreditNoteClient, refundId: string): Promise<RefundCreditNoteBlocker | null> {
  const key = refundCreditNotePostingKey(refundId)
  const blocker = refundCreditNoteBlocker(await readRefundCreditNoteAttempts(db, refundId))
  if (!blocker) return null
  const inbox = await db.accountingPostingRefusal.findUnique({
    where: { type_referenceType_referenceId_scope: key }, select: { suppressedAt: true },
  })
  return inbox?.suppressedAt ? null : blocker
}

function readRefundCreditNoteAttempts(db: Pick<RefundCreditNoteClient, 'accountingSyncLog'>, refundId: string) {
  return db.accountingSyncLog.findMany({
    where: priorAttemptsWhere({
      connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId,
      idempotencyKey: refundCreditNoteIdempotencyKey(refundId),
    }),
    select: PRIOR_ATTEMPT_SELECT,
  })
}

/**
 * FOR A WAITING REFUND, whose retry does not queue its credit note again once a row exists, so no enqueue says anything about a dead one.
 * Records the inbox row and returns the text to show beside the waiting text; clears the row once the credit note is queued or posted.
 */
export async function reviewWaitingRefundCreditNote(
  db: RefundCreditNoteClient & PostingRefusalClient,
  refundId: string,
): Promise<string | null> {
  const key = refundCreditNotePostingKey(refundId)
  const blocker = await readRefundCreditNoteBlocker(db, refundId)
  if (blocker) {
    await recordRefundCreditNoteRefusal(db, key, blocker)
    return refundCreditNoteProblemText(blocker)
  }
  const verdict = classifyPriorAttempts(await readRefundCreditNoteAttempts(db, refundId))
  if (verdict.kind === 'live' || verdict.kind === 'posted') await clearAccountingPostingRefusal(db, key)
  return null
}
