/**
 * The email outbox attempt history: an APPEND-ONLY record of what the drain did with each outbox row.
 *
 * WHY. `email_outbox` keeps one status and one lastError per row, and every attempt overwrites the one before. A FAILED row therefore
 * could not prove a copy was never handed to a mail server: an accepted send whose SENT update failed went back to PENDING, and a
 * suppression added before the retry then stamped it `Suppressed recipient: ...`, which reads as a refusal BEFORE dispatch. Each
 * event below is its own INSERT (never an update), so an accepted send is on record even when the later SENT write failed. HISTORY IS
 * BEST-EFFORT: a failed write is logged and the send proceeds, so a MISSING event proves nothing; only a recorded one does. On the
 * purchase-order send-guard path the events are buffered and written when the guard returns, so `createdAt` is the flush time there.
 *
 * `claimToken` is the drain's per-claim token, so the events of one attempt group together. No mail-server free text is stored (it can
 * echo the recipient address); `errorKind` is a closed code and the row's lastError keeps the text.
 */
export const EMAIL_OUTBOX_ATTEMPT_EVENTS = [
  /** The drain claimed the row (an attempt began). Nothing has been prepared or sent. */
  'CLAIMED',
  /** The recipient is suppressed: the attempt ended before any dispatch. */
  'SUPPRESSED_BEFORE_DISPATCH',
  /** The attempt ended before any dispatch (recipient erased, kind disabled, guard refused). */
  'REFUSED_BEFORE_DISPATCH',
  /** Written (best-effort) just before the sender is called, or after the guard returns on the PO guard path: from here a copy may reach a mail server. */
  'SEND_ENTERED',
  /** The sender returned success: a mail server accepted the message. `providerMessageId` when it gave one. */
  'ACCEPTED',
  /** The sender returned a definite failure. `errorKind` says which. */
  'REJECTED',
  /** The sender, or the send guard, reported that the outcome is unknown (the message may have been accepted). */
  'UNKNOWN_OUTCOME',
  /** The sender threw without answering after SEND_ENTERED: the outcome is unknown. */
  'SEND_THREW',
] as const

export type EmailOutboxAttemptEvent = (typeof EMAIL_OUTBOX_ATTEMPT_EVENTS)[number]

export const EMAIL_OUTBOX_ATTEMPT_ERROR_KINDS = ['TRANSIENT', 'PERMANENT', 'INVALID_RECIPIENT'] as const
export type EmailOutboxAttemptErrorKind = (typeof EMAIL_OUTBOX_ATTEMPT_ERROR_KINDS)[number]

export type EmailOutboxAttemptRow = {
  id?: string
  emailOutboxId: string
  claimToken: string
  event: string
  errorKind: string | null
  providerMessageId: string | null
  createdAt: Date
}

/** The slice of the Prisma delegate the drain uses. Optional on the drain's client: a harness without it records nothing. */
export type EmailOutboxAttemptDelegate = {
  create(args: unknown): Promise<unknown>
  findMany(args: unknown): Promise<EmailOutboxAttemptRow[]>
}

/** Events that close an attempt that entered the sender with a DEFINITE answer. UNKNOWN_OUTCOME and SEND_THREW are not answers: a copy may have been sent. */
const ANSWER_EVENTS: ReadonlySet<string> = new Set(['ACCEPTED', 'REJECTED'])

export type EmailOutboxSendHistory = {
  /** Any attempt on this row was ACCEPTED by a mail server. */
  accepted: boolean
  /** When the first ACCEPTED attempt happened. */
  acceptedAt: Date | null
  /** An attempt entered the sender and nothing records its answer (a crash, or a thrown sender): a copy may have been sent. */
  enteredWithoutAnswer: boolean
  /** The row has no recorded events at all (an attempt made before the history existed cannot be read backwards). */
  empty: boolean
}

export function summariseSendHistory(events: readonly EmailOutboxAttemptRow[]): EmailOutboxSendHistory {
  const accepted = events.filter((e) => e.event === 'ACCEPTED')
  const answered = new Set(events.filter((e) => ANSWER_EVENTS.has(e.event)).map((e) => e.claimToken))
  const enteredWithoutAnswer = events.some((e) => (e.event === 'SEND_ENTERED' || e.event === 'SEND_THREW') && !answered.has(e.claimToken))
  return {
    accepted: accepted.length > 0,
    acceptedAt: accepted.length > 0 ? accepted[0].createdAt : null,
    enteredWithoutAnswer,
    empty: events.length === 0,
  }
}

export const SENT_EARLIER_LATER_SUPPRESSED_PREFIX = 'Sent earlier; later suppressed'
export const SUPPRESSED_BEFORE_DISPATCH_PREFIX = 'Suppressed recipient'

/**
 * The lastError for a row whose recipient is suppressed at claim time, read from the row's own attempt history rather than assumed to
 * be a refusal before dispatch. `priorAttempts` is the row's attempts counter, used only to notice a row that has a past but no history.
 */
export function describeSuppressedRow(history: EmailOutboxSendHistory | null, suppressionReason: string, priorAttempts: number, priorSendEntered = false): string {
  if (history === null) return `${SUPPRESSED_BEFORE_DISPATCH_PREFIX}: ${suppressionReason} (no attempt history could be read, so whether an earlier attempt was sent is not established).`
  if (history.accepted) {
    return `${SENT_EARLIER_LATER_SUPPRESSED_PREFIX}: a mail server ACCEPTED an earlier attempt${history.acceptedAt ? ` (${history.acceptedAt.toISOString()})` : ''}; `
      + `the recipient was suppressed afterwards (${suppressionReason}). A copy WAS handed over - this is not an undelivered email.`
  }
  if (history.enteredWithoutAnswer || priorSendEntered) {
    return `${SUPPRESSED_BEFORE_DISPATCH_PREFIX}: ${suppressionReason} - but an earlier attempt entered the sender and never recorded a definite answer, `
      + 'so a copy may already have been handed to a mail server. Not proven undelivered.'
  }
  if (history.empty && priorAttempts > 0) {
    return `${SUPPRESSED_BEFORE_DISPATCH_PREFIX}: ${suppressionReason} (no attempt history recorded for earlier attempts, so whether one was sent is not established).`
  }
  return `${SUPPRESSED_BEFORE_DISPATCH_PREFIX}: ${suppressionReason} (history records no send attempt)`
}

export async function readEmailAttemptHistory(delegate: EmailOutboxAttemptDelegate | undefined, emailOutboxId: string): Promise<EmailOutboxAttemptRow[]> {
  if (!delegate) return []
  return delegate.findMany({ where: { emailOutboxId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200 })
}
