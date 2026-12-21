/**
 * o3d-hpeg — WHAT AN OPERATOR DOES WITH AN EMAIL ROW PARKED AT THE SEND CAP.
 *
 * The drain parks a row (`PARKED_SEND_CAP`) when its claim has gone stale after it was already
 * reclaimed `EMAIL_MAX_STALE_RECLAIMS` times: it has been claimed twice (up to two copies may have been sent), and
 * nothing in the table says whether either copy reached the customer. The drain never selects a parked
 * row again, and the partial unique index keeps a fresh row for the same reference from being queued
 * behind it (migration 20260918090100). Moving it on is a human decision, made after reading the mail
 * server or provider log, and these are the only two ways to make it:
 *
 *   RELEASE — the operator has established the email did NOT go out (or wants it sent regardless). The
 *     row returns to PENDING, available now, with its claim cleared, and the next drain sends it once.
 *     `attempts` and `staleReclaimCount` are left as they are: the release is not a fresh row, so a
 *     release that stalls again is parked again rather than reclaimed.
 *   CANCEL — the email went out, or should not. The row becomes FAILED with the reason recorded, which
 *     frees the reference so a deliberate re-send can be queued later through the normal buttons.
 *
 * Each is ONE conditional UPDATE that only matches a row still PARKED_SEND_CAP — a row that already
 * moved (another operator got there first) is refused, never overwritten — and the activity-log record
 * of it is written in the SAME transaction, so the change and its audit trail happen together or not
 * at all. `scripts/email-outbox-parked.ts` is the command-line front for these; nothing calls them
 * automatically.
 */
import { EMAIL_OUTBOX_PARKED_STATUS } from '@/lib/email-outbox'
import { readEmailAttemptHistory, type EmailOutboxAttemptDelegate, type EmailOutboxAttemptRow } from '@/lib/email-outbox-attempts'

export type ParkedEmailAction = 'release' | 'cancel'

export type ParkedEmailRow = {
  id: string
  kind: string
  toEmail: string
  subject: string
  referenceType: string | null
  referenceId: string | null
  attempts: number
  staleReclaimCount: number
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}

type ParkedEmailTx = {
  emailOutbox: { updateMany(args: unknown): Promise<{ count: number }> }
  activityLog: { create(args: unknown): Promise<unknown> }
}

export type ParkedEmailClient = {
  emailOutbox: { findMany(args: unknown): Promise<ParkedEmailRow[]> }
  /** Read-only attempt history (lib/email-outbox-attempts.ts); absent on a client that does not model it. */
  emailOutboxAttempt?: Pick<EmailOutboxAttemptDelegate, 'findMany'>
  $transaction<T>(fn: (tx: ParkedEmailTx) => Promise<T>): Promise<T>
}

const PARKED_ROW_SELECT = {
  id: true,
  kind: true,
  toEmail: true,
  subject: true,
  referenceType: true,
  referenceId: true,
  attempts: true,
  staleReclaimCount: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const

/** Every parked row, oldest first. Read-only. */
export async function listParkedEmails(client: ParkedEmailClient): Promise<ParkedEmailRow[]> {
  return client.emailOutbox.findMany({
    where: { status: EMAIL_OUTBOX_PARKED_STATUS },
    orderBy: { createdAt: 'asc' },
    select: PARKED_ROW_SELECT,
  })
}

export type ParkedEmailResolution =
  | { resolved: true; action: ParkedEmailAction; id: string }
  | { resolved: false; id: string; reason: string }

/**
 * Release or cancel ONE parked row, and record who did it, atomically. Refuses — changes nothing and
 * records nothing — when the row is not (or no longer) PARKED_SEND_CAP.
 */
export async function resolveParkedEmail(
  client: ParkedEmailClient,
  params: { id: string; action: ParkedEmailAction; operator: string; now: Date },
): Promise<ParkedEmailResolution> {
  return client.$transaction(async (tx) => {
    const data = params.action === 'release'
      ? {
          status: 'PENDING',
          availableAt: params.now,
          processingStartedAt: null,
          lockedBy: null,
          lastError: `Released from PARKED_SEND_CAP by ${params.operator} (o3d-hpeg)`,
        }
      : {
          status: 'FAILED',
          processingStartedAt: null,
          lockedBy: null,
          lastError: `Cancelled from PARKED_SEND_CAP by ${params.operator} (o3d-hpeg)`,
        }
    const updated = await tx.emailOutbox.updateMany({
      where: { id: params.id, status: EMAIL_OUTBOX_PARKED_STATUS },
      data,
    })
    if (updated.count === 0) {
      return {
        resolved: false as const,
        id: params.id,
        reason: `email_outbox row ${params.id} is not PARKED_SEND_CAP (it does not exist, or it has already been `
          + 'released or cancelled); nothing was changed',
      }
    }
    await tx.activityLog.create({
      data: {
        entityType: 'SYSTEM',
        entityId: params.id,
        action: params.action === 'release' ? 'email_outbox_parked_released' : 'email_outbox_parked_cancelled',
        tag: 'system',
        level: 'WARNING',
        description: params.action === 'release'
          ? `Email outbox row ${params.id} RELEASED from PARKED_SEND_CAP by ${params.operator}: the next drain sends it once (o3d-hpeg)`
          : `Email outbox row ${params.id} CANCELLED from PARKED_SEND_CAP by ${params.operator}: it will not be sent (o3d-hpeg)`,
        metadata: { emailOutboxId: params.id, action: params.action, operator: params.operator },
      },
    })
    return { resolved: true as const, action: params.action, id: params.id }
  })
}

/**
 * READ-ONLY: the append-only attempt history of one outbox row, oldest first (what the drain did on each claim: started, entered the
 * sender, accepted with the mail server's message id / rejected / unknown, suppressed or refused before dispatch). The row's own
 * status and lastError are only its CURRENT state; this is the record to read when asking "was a copy ever handed to a mail server?".
 */
export async function listEmailAttemptHistory(client: ParkedEmailClient, emailOutboxId: string): Promise<EmailOutboxAttemptRow[]> {
  return readEmailAttemptHistory(client.emailOutboxAttempt as EmailOutboxAttemptDelegate | undefined, emailOutboxId)
}

export function formatEmailAttemptHistory(events: readonly EmailOutboxAttemptRow[]): string[] {
  if (events.length === 0) return ['  attempt history: none recorded (the row predates the attempt history, or nothing was attempted)']
  return [
    '  attempt history (oldest first):',
    ...events.map((e) => `    ${e.createdAt.toISOString()}  ${e.event}${e.errorKind ? ` (${e.errorKind})` : ''}${e.providerMessageId ? `  message id ${e.providerMessageId}` : ''}  claim ${e.claimToken}`),
  ]
}

export type ParkedEmailCliArgs = { row: string | undefined; release: boolean; cancel: boolean; apply: boolean; history: boolean }

const PARKED_EMAIL_CLI_FLAGS = new Set(['--row', '--release', '--cancel', '--apply', '--history'])

/**
 * Parse the command line of scripts/email-outbox-parked.ts, REFUSING what it does not understand rather than ignoring it: an unknown flag (a typo
 * of `--apply` would otherwise read as a dry run, a typo of `--cancel` as a listing), a repeated flag, a stray positional argument, and a row id
 * that is missing or looks like a flag (`--row --release` would take `--release` as the id). Every one of those failed safe before; they now say so.
 */
export function parseParkedEmailArgs(argv: readonly string[]): ParkedEmailCliArgs {
  const seen = new Set<string>()
  let row: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (!PARKED_EMAIL_CLI_FLAGS.has(token)) {
      throw new Error(token.startsWith('-')
        ? `unknown option ${token} (known: ${[...PARKED_EMAIL_CLI_FLAGS].join(', ')})`
        : `unexpected argument "${token}": the row id follows --row`)
    }
    if (seen.has(token)) throw new Error(`${token} was given twice`)
    seen.add(token)
    if (token === '--row') {
      const value = argv[index + 1]
      if (value === undefined || value === '' || value.startsWith('-')) throw new Error('--row needs a row id')
      row = value
      index++
    }
  }
  return {
    row,
    release: seen.has('--release'),
    cancel: seen.has('--cancel'),
    apply: seen.has('--apply'),
    history: seen.has('--history'),
  }
}
