import { accountingPostingKey, type AccountingPostingKey } from '@/lib/accounting/posting-key'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { lockPostingKey } from '@/lib/domain/accounting/posting-suppression'
import { classifyPriorAttempts, priorAttemptsWhere, PRIOR_ATTEMPT_SELECT, type PriorAttemptRow } from '@/lib/domain/accounting/prior-posting-evidence'
import { recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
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
 * HOW THE ROW CLOSES (no mechanism of its own): the next enqueue that finds the credit note queued or posted clears it (Retry Accounting, or the
 * retry's own credit-note hand-off once a waiting refund can finish, after the FAILED row was retried or settled as posted); "Mark as handled"
 * closes it; deleting the refund closes it (refund-delete-service.ts). Once the refund's accounting is finished no enqueue happens again, so a
 * row whose credit note is then recorded as posted is closed by the operator with "Close this row" (`closeRecordedRefundCreditNoteRefusal`).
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
 * Records the inbox row and returns the text to show beside the waiting text. It clears nothing: the hand-off that finishes the refund does.
 */
export async function reviewWaitingRefundCreditNote(
  db: RefundCreditNoteClient & PostingRefusalClient,
  refundId: string,
): Promise<string | null> {
  const key = refundCreditNotePostingKey(refundId)
  const blocker = await readRefundCreditNoteBlocker(db, refundId)
  if (!blocker) return null
  await recordRefundCreditNoteRefusal(db, key, blocker)
  return refundCreditNoteProblemText(blocker)
}

/** Whether the refund's credit note posting was marked as handled: an operator's statement that Xero has it, which IMS never posts over. */
export async function readRefundCreditNoteMarkedHandled(db: Pick<RefundCreditNoteClient, 'accountingPostingRefusal'>, refundId: string): Promise<boolean> {
  const inbox = await db.accountingPostingRefusal.findUnique({
    where: { type_referenceType_referenceId_scope: refundCreditNotePostingKey(refundId) }, select: { suppressedAt: true },
  })
  return Boolean(inbox?.suppressedAt)
}

/** Where a refund's credit note stands now, for the inbox row (which was written earlier). `null`: the stored row text is left to speak. */
export type RefundCreditNoteRowState =
  | { kind: 'failed'; syncLogId: string }
  | { kind: 'dead'; syncLogId: string | null }
  | { kind: 'queued'; syncLogId: string }
  | { kind: 'posted' }

export function refundCreditNoteRowState(rows: readonly PriorAttemptRow[], storedCreditNoteId: string | null): RefundCreditNoteRowState | null {
  // A row still on its way is asked first: nothing is recorded as posted while another attempt may yet be sent.
  const inFlight = rows.find((row) => row.status === 'PENDING' || row.status === 'PROCESSING')
  if (inFlight) return { kind: 'queued', syncLogId: inFlight.id }
  const documented = rows.some((row) => ['CONFIRMED_POSTED', 'ASSERTED_POSTED'].includes(ledgerStanding(row)))
  const verdict = classifyPriorAttempts(rows)
  if (storedCreditNoteId || documented || verdict.kind === 'posted') return { kind: 'posted' }
  if (verdict.kind === 'none') return { kind: 'dead', syncLogId: null }
  const blocker = refundCreditNoteBlocker(rows)
  if (!blocker) return null
  return { kind: blocker.failed ? 'failed' : 'dead', syncLogId: blocker.syncLogId }
}

export async function readRefundCreditNoteRowState(
  db: Pick<RefundCreditNoteClient, 'accountingSyncLog'>,
  refundId: string,
  storedCreditNoteId: string | null,
): Promise<RefundCreditNoteRowState | null> {
  return refundCreditNoteRowState(await readRefundCreditNoteAttempts(db, refundId), storedCreditNoteId)
}

/**
 * What the inbox row says INSTEAD of its stored remedy when that is no longer true: credit note posting is switched off, or the refund's
 * accounting is finished, so the order shows no "Retry Accounting" button. `null` while both are as they were.
 */
export function refundCreditNoteRowText(
  state: RefundCreditNoteRowState,
  { postingEnabled, retryShown }: { postingEnabled: boolean; retryShown: boolean },
): string | null {
  if (postingEnabled && retryShown) return null
  const now = [
    ...(postingEnabled ? [] : ['Credit note posting is switched off, so IMS will not queue this credit note.']),
    ...(retryShown ? [] : ['The refund\'s accounting is already finished, so its order shows no "Retry Accounting" button.']),
  ].join(' ')
  const closeWhenPosted = retryShown
    ? 'Once it reads as posted, use "Retry Accounting" on the refund, then "Close this row" here if it is still listed.'
    : 'Once it reads as posted, use "Close this row" here.'
  switch (state.kind) {
    case 'posted':
      return `${now} IMS records this credit note as posted, so nothing is left to send. `
        + (retryShown ? 'Use "Retry Accounting" on the refund, then "Close this row" here if it is still listed.' : 'Use "Close this row".')
    case 'queued':
      return `${now} Accounting sync row ${state.syncLogId} for this credit note is queued or being sent. Do not post it by hand. `
        + 'Wait until the sync log shows it as posted or failed, then come back to this row.'
    case 'failed':
      return `${now} An earlier attempt at this credit note (accounting sync row ${state.syncLogId}) FAILED, and may or may not have `
        + 'reached Xero. Look in Xero for the credit note first. Then, in the sync log under Integrations > Xero, deal with that row. '
        + `If Xero has the credit note, use its settle button, choose "It DID post" and give the Xero credit note id. ${closeWhenPosted} `
        + (postingEnabled
          ? 'If Xero does not have it, use "Retry this entry", which sends it once.'
          : 'If Xero does not have it, use the settle button, choose "It did NOT post", then follow the steps on this row. Do not use '
            + '"Retry this entry": it would send a credit note while credit note posting is switched off.')
    case 'dead':
      return withLedgerCheck(`${now} `
        + (state.syncLogId
          ? `An earlier attempt (accounting sync row ${state.syncLogId}) was cancelled or recorded as not posted, which does not prove Xero never received it. `
          : 'Nothing IMS holds says this credit note reached Xero. ')
        + 'Follow the steps on this row: take it for hand posting, add the credit note in Xero only if it is missing, then mark it handled.'
        + (retryShown ? ' Then use "Retry Accounting" on the refund to finish it; nothing is queued.' : ''))
  }
}

/**
 * THE REFUND'S CREDIT NOTE EXISTS (its ledger id is stored), so the refused-posting row of that credit note has nothing left to ask for. Closes it,
 * unless a person holds it for hand posting: their claim is theirs to release. A failed write THROWS, unlike the enqueue's own tidy-up: no later
 * enqueue of this posting will ever close the row, so the refund stays marked for retry and the retry tries again.
 */
export async function closeRefundCreditNoteRowOfExistingNote(
  db: Pick<typeof import('@/lib/db').db, '$transaction'>,
  refundId: string,
): Promise<{ heldForHandPosting: boolean }> {
  const key = refundCreditNotePostingKey(refundId)
  return db.$transaction(async (tx) => {
    await lockPostingKey(tx as never, key)
    const closed = await tx.accountingPostingRefusal.updateMany({
      where: { ...key, resolvedAt: null, handPostClaimedAt: null }, data: { resolvedAt: new Date(), resolution: 'queued' },
    })
    if (closed.count > 0) return { heldForHandPosting: false }
    const standing = await tx.accountingPostingRefusal.findUnique({
      where: { type_referenceType_referenceId_scope: key }, select: { resolvedAt: true, handPostClaimedAt: true },
    })
    return { heldForHandPosting: Boolean(standing && !standing.resolvedAt && standing.handPostClaimedAt) }
  })
}

/** What the inbox row of a refund that already has its credit note says: never anything that asks for a posting by hand. */
export function refundCreditNoteAlreadyPostedText(creditNote: string, { retryShown, claimed }: { retryShown: boolean; claimed: boolean }): string {
  const next = retryShown
    ? 'Use "Retry Accounting" on the refund (on the sales order), then "Close this row" here if it is still listed.'
    : claimed ? 'Use "Release", then "Close this row".' : 'Use "Close this row".'
  return `This refund already has credit note ${creditNote}. Do not add a second one in Xero. ${next}`
}

type CloseRecordedClient = RefundCreditNoteClient & {
  accountingPostingRefusal: Pick<Prisma.TransactionClient['accountingPostingRefusal'], 'findUnique' | 'updateMany'>
  salesOrderRefund: Pick<Prisma.TransactionClient['salesOrderRefund'], 'findUnique'>
  $executeRaw: Prisma.TransactionClient['$executeRaw']
}

/**
 * "Close this row". Only for a finished refund whose credit note is recorded as posted: no retry will ever run for it again, so nothing else
 * would clear the row (the take for hand posting is rightly refused over a posted row). Queues and posts nothing. Call inside a transaction.
 */
export async function closeRecordedRefundCreditNoteRefusal(tx: CloseRecordedClient, refusalId: string): Promise<
  { ok: true; refundId: string; orderId: string } | { ok: false; message: string }
> {
  const select = { kind: true, referenceId: true, resolvedAt: true, handPostClaimedAt: true } as const
  const found = await tx.accountingPostingRefusal.findUnique({ where: { id: refusalId }, select })
  if (!found || found.kind !== 'refund_credit_note') return { ok: false, message: 'This is not an open refund credit note row.' }
  await lockPostingKey(tx as never, refundCreditNotePostingKey(found.referenceId))
  const row = await tx.accountingPostingRefusal.findUnique({ where: { id: refusalId }, select })
  if (!row || row.resolvedAt) return { ok: false, message: 'This row is already resolved.' }
  if (row.handPostClaimedAt) return { ok: false, message: 'Somebody is settling this posting by hand. Release it first.' }
  const refund = await tx.salesOrderRefund.findUnique({
    where: { id: row.referenceId }, select: { orderId: true, deletedAt: true, accountingRetryRequired: true, accountingCreditNoteId: true },
  })
  if (!refund || refund.deletedAt) return { ok: false, message: 'The refund of this row no longer exists.' }
  if (refund.accountingRetryRequired) {
    return { ok: false, message: 'The refund\'s accounting is not finished. Use "Retry Accounting" on the refund (on the sales order) first.' }
  }
  const state = await readRefundCreditNoteRowState(tx, row.referenceId, refund.accountingCreditNoteId)
  if (state?.kind !== 'posted') return { ok: false, message: 'IMS does not record this credit note as posted, so the row stays open.' }
  const closed = await tx.accountingPostingRefusal.updateMany({
    where: { id: refusalId, resolvedAt: null, handPostClaimedAt: null }, data: { resolvedAt: new Date(), resolution: 'queued' },
  })
  return closed.count === 0
    ? { ok: false, message: 'This row changed while it was being closed. Reload the page.' }
    : { ok: true, refundId: row.referenceId, orderId: refund.orderId }
}
