/**
 * WHEN A XERO POSTING IS HANDED BACK WITHOUT SPENDING A RETRY.
 *
 * Two failures are not failures of the posting and must not count toward MAX_RETRIES:
 *
 *  - a RATE LIMIT: Xero asked us to wait; the work is fine.
 *  - a WRITE THE OUTBOUND-WRITE HOLD REFUSED: this installation has not been granted the destination, so
 *    the posting never ran. Spending retries on it would turn every queued posting into a FAILED row (and
 *    an UNKNOWN standing) after five ticks of a hold, for a request that never left.
 *
 * The name of `isRateLimitError` is historical; both are "defer, do not spend".
 */

import { OUTBOUND_HELD_RETRY_DELAY_MS, isOutboundWriteHeldText } from '@/lib/security/outbound-write-hold-constants'

export const RATE_LIMIT_BACKOFF_BASE_MS = 60_000
export const RATE_LIMIT_BACKOFF_MAX_MS = 15 * 60_000

/**
 * IMS'S OWN CALL-BUDGET REFUSAL (the per-tenant day cap and minute cap in `api.ts`), AS A RECOGNISABLE TOKEN.
 *
 * The refusal crosses every connector boundary as an error STRING, so recognising it from its prose would break the
 * first time anyone reworded the sentence. It is therefore tagged at ONE place (`describeLocalBudgetRefusal`, called
 * where the limiter refuses) with a fixed machine-readable token that also carries the computed wait, and recognised at
 * ONE place (`parseLocalBudgetRefusal`). The refusal is additionally tagged `notSent: 'rate-budget-refused'` on the
 * transport response, which is the typed half for callers that hold the response itself.
 */
export const LOCAL_BUDGET_REFUSAL_TAG = 'ims-xero-local-budget'
export type LocalBudgetRefusalKind = 'day' | 'minute'

/** The least a refused row waits, so a refusal that names a tiny wait can never turn into a hot loop. */
export const LOCAL_BUDGET_MIN_DEFER_MS = 30_000
/** Added to the computed wait: the call that frees the slot has to be OUT of the window, not at its edge. */
export const LOCAL_BUDGET_DEFER_MARGIN_MS = 2_000

export function describeLocalBudgetRefusal(kind: LocalBudgetRefusalKind, waitMs: number): string {
  return `[${LOCAL_BUDGET_REFUSAL_TAG} kind=${kind} wait=${Math.max(0, Math.round(waitMs))}ms]`
}

/** The most a token may ask a row to wait: the whole rolling day (plus a minute) for `day`, the minute window (plus a second) for `minute`. */
export const LOCAL_BUDGET_MAX_WAIT_MS: Record<LocalBudgetRefusalKind, number> = { day: 86_400_000 + 60_000, minute: 61_000 }

/**
 * Recognised only in the exact shape `describeLocalBudgetRefusal` writes (at most 9 digits), and CLAMPED to what that kind of refusal can
 * legitimately ask, so a crafted or corrupt value can neither invent a deferral of years nor make a date invalid. Text that came FROM Xero is
 * neutralised in the transport (`neutraliseLocalBudgetToken`), so Xero's own bodies cannot carry it.
 */
export function parseLocalBudgetRefusal(message: string): { kind: LocalBudgetRefusalKind; waitMs: number } | null {
  const m = message.match(new RegExp(`\\[${LOCAL_BUDGET_REFUSAL_TAG} kind=(day|minute) wait=(\\d{1,9})ms\\]`))
  if (!m) return null
  const kind = m[1] as LocalBudgetRefusalKind
  return { kind, waitMs: Math.min(Number.parseInt(m[2] ?? '0', 10), LOCAL_BUDGET_MAX_WAIT_MS[kind]) }
}

/** Xero-originated text must never carry the token: it is defanged where the transport builds an error from a reply. */
export function neutraliseLocalBudgetToken(text: string): string {
  return text.split(`[${LOCAL_BUDGET_REFUSAL_TAG}`).join(`(${LOCAL_BUDGET_REFUSAL_TAG}`)
}

/** How long a row refused by IMS's own budget waits before it is offered again: until calls fall out of the window. */
export function localBudgetDeferMs(message: string, random: () => number = Math.random): number | null {
  const refusal = parseLocalBudgetRefusal(message)
  if (!refusal) return null
  // Jitter (up to 10% of the wait, at most 5 minutes) so every row refused in the same instant does not wake in the same instant.
  const jitter = Math.floor(random() * Math.min(refusal.waitMs * 0.1, 300_000))
  return Math.max(LOCAL_BUDGET_MIN_DEFER_MS, refusal.waitMs + LOCAL_BUDGET_DEFER_MARGIN_MS + jitter)
}

/** A Retry-After this long is Xero's DAILY limit (the transport refuses to sleep past 90s): the work waits at least a queue-level backoff, never a minute. */
export const DAILY_SHAPED_RETRY_AFTER_MS = 90_000
const MAX_HINTED_MS = 25 * 3_600_000

/**
 * `deferrals` is how many times this row has already been handed back (NOT its retry count: a deferral spends no retry, so the retry count never
 * moves and a backoff keyed on it would stay at its first step for ever).
 */
export function getRateLimitBackoffMs(deferrals: number, message: string): number {
  // A held write waits the hold's own delay, not an exponential one that nothing is escalating.
  if (isOutboundWriteHeldText(message)) return OUTBOUND_HELD_RETRY_DELAY_MS
  // Our own budget knows exactly when a slot frees; an exponential guess would be wrong in both directions.
  const budgetDefer = localBudgetDeferMs(message)
  if (budgetDefer != null) return budgetDefer
  const hinted = message.match(/retry after (\d{1,12})ms/i)
  const hintedMs = Math.min(hinted ? Number.parseInt(hinted[1] ?? '0', 10) : 0, MAX_HINTED_MS)
  const exponential = Math.min(RATE_LIMIT_BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(deferrals, 20)), RATE_LIMIT_BACKOFF_MAX_MS)
  const dailyFloor = hintedMs > DAILY_SHAPED_RETRY_AFTER_MS ? RATE_LIMIT_BACKOFF_MAX_MS : 0
  return Math.max(hintedMs, exponential, dailyFloor)
}

/** How many times a row has been handed back without spending a retry: every claim bumps the attempt revision, a spent retry bumps the retry count. */
export function rateLimitDeferralsOf(entry: { attemptRevision?: number | null; retryCount: number }): number {
  return Math.max(0, (entry.attemptRevision ?? 0) - entry.retryCount)
}

export function isRateLimitError(message: string): boolean {
  return /rate limit|rate limited|http 429|status 429/i.test(message) || isOutboundWriteHeldText(message) || parseLocalBudgetRefusal(message) != null
}

/** A 429 that waiting a minute will not clear: IMS's own day budget, or a Retry-After long enough to be Xero's daily limit. */
export function isDailyShapedRateLimit(message: string): boolean {
  if (parseLocalBudgetRefusal(message)?.kind === 'day') return true
  const hinted = message.match(/retry after (\d{1,12})ms/i)
  return hinted != null && Number.parseInt(hinted[1] ?? '0', 10) > DAILY_SHAPED_RETRY_AFTER_MS
}
