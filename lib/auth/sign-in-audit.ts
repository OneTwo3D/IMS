/**
 * Audit trail for web sign-ins, written to the activity log under the `auth` tag.
 *
 *  - Never records a password, code or token. An address that matches no account is recorded only as a keyed hash
 *    (`attemptRef`), so it can be correlated across entries but not read back.
 *  - A failure is an event ABOUT an account, not an action BY it: `userId` stays empty and the account is the entity.
 *  - Refusals are bounded (see below), because anyone who can reach the sign-in page can cause them.
 *  - Nothing here throws. A sign-in never fails because its record could not be written.
 */
import { createHmac } from 'node:crypto'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getClientIp } from '@/lib/request-ip'

export type SignInMethod = 'password' | 'password_totp' | 'passkey' | 'totp' | 'step_up'

export type SignInFailureReason =
  | 'bad_credentials'
  | 'account_inactive'
  | 'human_check_failed'
  | 'throttled'
  | 'bad_code'
  | 'replayed_code'
  | 'bad_passkey'

export type SignInAccount = { id: string; name?: string | null }

type HeaderSource = Pick<Headers, 'get'>

export const SIGN_IN_AUDIT_WINDOW_MS = 15 * 60_000
/** Entries per window for one account (or one source, for unknown addresses) and one kind of event. */
export const SIGN_IN_AUDIT_PER_SUBJECT_MAX = 5
/** Entries per window, all together, for attempts that match no account. Attempts on real accounts have their own room. */
export const SIGN_IN_AUDIT_ANONYMOUS_MAX = 50

// Per process. The map only ever holds admitted keys, so it is bounded by the limits above and the number of accounts.
let windowStartMs = 0
let counts = new Map<string, number>()
let anonymousCount = 0
let suppressed = 0

export function resetSignInAuditForTests(): void {
  windowStartMs = 0
  counts = new Map()
  anonymousCount = 0
  suppressed = 0
}

/** Takes one place in the current window. `carried` is what the previous window dropped, to be reported once. */
function admit(key: string, anonymous: boolean, nowMs: number): { admitted: boolean; carried: number } {
  let carried = 0
  if (nowMs - windowStartMs >= SIGN_IN_AUDIT_WINDOW_MS) {
    carried = suppressed
    windowStartMs = nowMs
    counts = new Map()
    anonymousCount = 0
    suppressed = 0
  }
  const used = counts.get(key) ?? 0
  if (used >= SIGN_IN_AUDIT_PER_SUBJECT_MAX || (anonymous && anonymousCount >= SIGN_IN_AUDIT_ANONYMOUS_MAX)) {
    suppressed += 1
    return { admitted: false, carried }
  }
  counts.set(key, used + 1)
  if (anonymous) anonymousCount += 1
  return { admitted: true, carried }
}

function attemptReference(email: string | null | undefined): string | undefined {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET
  if (!email || !secret) return undefined
  return createHmac('sha256', secret).update(`sign-in-audit:${email.trim().toLowerCase()}`, 'utf8').digest('hex').slice(0, 16)
}

const METHOD_LABEL: Record<SignInMethod, string> = {
  password: 'password',
  password_totp: 'password and authenticator code',
  passkey: 'passkey',
  totp: 'authenticator code',
  step_up: 're-authentication',
}

const REASON_LABEL: Record<SignInFailureReason, string> = {
  bad_credentials: 'wrong e-mail or password',
  account_inactive: 'account is inactive',
  human_check_failed: 'human check not passed',
  throttled: 'too many attempts, refused without checking',
  bad_code: 'wrong authenticator code',
  replayed_code: 'authenticator code already used',
  bad_passkey: 'passkey not accepted',
}

async function write(entry: Parameters<typeof logActivity>[0]): Promise<void> {
  try {
    // resolveUser: false - the actor is stated here; a session lookup from inside authorize() would be wrong.
    await logActivity({ ...entry, resolveUser: false })
  } catch (error) {
    console.error('[sign-in-audit] could not write an entry:', error instanceof Error ? error.message : String(error))
  }
}

/** A completed sign-in: stamps `User.lastLoginAt` and records it. */
export async function recordSignInSuccess(input: {
  account: SignInAccount
  method: 'password' | 'password_totp' | 'passkey'
  headers: HeaderSource
}): Promise<void> {
  try {
    await db.user.update({ where: { id: input.account.id }, data: { lastLoginAt: new Date() } })
  } catch (error) {
    console.error('[sign-in-audit] could not update lastLoginAt:', error instanceof Error ? error.message : String(error))
  }
  const clientIp = getClientIp(input.headers) ?? 'unknown'
  await write({
    entityType: 'USER',
    entityId: input.account.id,
    userId: input.account.id,
    action: 'sign_in_succeeded',
    tag: 'auth',
    description: `${input.account.name ?? 'User'} signed in with ${METHOD_LABEL[input.method]} from ${clientIp}`,
    metadata: { method: input.method, clientIp },
  })
}

/** The password was right but a second factor is still owed, so this is not yet a sign-in. Bounded like a failure. */
export async function recordPasswordAccepted(input: { account: SignInAccount; headers: HeaderSource; now?: () => number }): Promise<void> {
  await recordBounded({
    action: 'sign_in_password_accepted',
    level: 'INFO',
    method: 'password',
    account: input.account,
    headers: input.headers,
    now: input.now,
    describe: (who, clientIp) => `Password accepted for ${who} from ${clientIp}; authenticator code still required`,
  })
}

/** A refused sign-in, 2FA or re-authentication attempt. */
export async function recordSignInFailure(input: {
  method: SignInMethod
  reason: SignInFailureReason
  account?: SignInAccount | null
  /** The address that was typed, used only when there is no account. Never stored. */
  attemptedEmail?: string | null
  headers: HeaderSource
  now?: () => number
}): Promise<void> {
  const action = input.reason === 'throttled'
    ? 'sign_in_throttled'
    : input.method === 'totp'
      ? 'two_factor_failed'
      : input.method === 'step_up' ? 'step_up_failed' : 'sign_in_failed'
  const what = input.method === 'totp'
    ? 'Two-factor check failed'
    : input.method === 'step_up' ? 'Re-authentication failed' : `Sign-in with ${METHOD_LABEL[input.method]} failed`
  await recordBounded({
    action,
    level: 'WARNING',
    method: input.method,
    reason: input.reason,
    account: input.account,
    attemptedEmail: input.attemptedEmail,
    headers: input.headers,
    now: input.now,
    describe: (who, clientIp) => `${what} for ${who} from ${clientIp}: ${REASON_LABEL[input.reason]}`,
  })
}

async function recordBounded(input: {
  action: string
  level: 'INFO' | 'WARNING'
  method: SignInMethod
  reason?: SignInFailureReason
  account?: SignInAccount | null
  attemptedEmail?: string | null
  headers: HeaderSource
  now?: () => number
  describe: (who: string, clientIp: string) => string
}): Promise<void> {
  try {
    const clientIp = getClientIp(input.headers) ?? 'unknown'
    const account = input.account ?? null
    const attemptRef = account ? undefined : attemptReference(input.attemptedEmail)
    // Without a trusted proxy every client is 'unknown', so fall back to the address reference to tell sources apart.
    const subject = account ? `account:${account.id}` : `source:${clientIp === 'unknown' ? attemptRef ?? 'unknown' : clientIp}`
    const { admitted, carried } = admit(`${input.action}:${subject}`, !account, (input.now ?? Date.now)())

    if (carried > 0) {
      await write({
        entityType: 'SYSTEM',
        action: 'sign_in_entries_suppressed',
        tag: 'auth',
        level: 'WARNING',
        description: `${carried} further sign-in attempts were not recorded individually (too many in a short time)`,
        metadata: { suppressed: carried },
      })
    }
    if (!admitted) return

    await write({
      entityType: 'USER',
      entityId: account?.id ?? null,
      userId: null,
      action: input.action,
      tag: 'auth',
      level: input.level,
      description: input.describe(account ? account.name ?? 'a user' : 'an unknown account', clientIp),
      metadata: {
        method: input.method,
        clientIp,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(attemptRef ? { attemptRef } : {}),
      },
    })
  } catch (error) {
    console.error('[sign-in-audit] could not record an attempt:', error instanceof Error ? error.message : String(error))
  }
}
