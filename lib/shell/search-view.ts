import type { SearchGroup } from '@/lib/shell/global-search'

/** What the search box last heard back from the server: the groups, and the (trimmed) query they answer. */
export type SearchError = 'busy' | 'expired' | 'failed'
export type SearchSettled = { q: string; groups: SearchGroup[]; error?: SearchError; retryAfterSeconds?: number }

/**
 * The part of the search box a user can see and act on, derived from the current query and the last settled answer.
 * A failed or rate-limited answer carries `error` (never shown as an empty result). Results are shown only while they answer exactly the query in the box, so hits from an earlier query are neither
 * visible nor clickable during the debounce and the request for a new one, and `loading` is true exactly while a
 * searchable query has no answer yet (it can never stay stuck after the query drops below the minimum length).
 */
export function deriveSearchView(q: string, minChars: number, settled: SearchSettled | null): { searchable: boolean; groups: SearchGroup[]; loading: boolean; error: SearchError | null } {
  const searchable = q.length >= minChars
  const answered = searchable && settled !== null && settled.q === q
  return { searchable, groups: answered ? settled.groups : [], loading: searchable && !answered, error: answered ? (settled.error ?? null) : null }
}

/** The settled answer for a response: a 429 is `busy` (with its Retry-After in seconds, capped at 60), a 401 is `expired`, any other non-OK status is `failed`, and an OK body carries its groups. Errors are never an empty result. */
export function settleFromResponse(q: string, status: number, groups: SearchGroup[] | null, retryAfter?: string | null): SearchSettled {
  if (status === 429) {
    const seconds = Number(retryAfter)
    return { q, groups: [], error: 'busy', ...(retryAfter && Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: Math.min(Math.ceil(seconds), 60) } : {}) }
  }
  if (status === 401) return { q, groups: [], error: 'expired' }
  if (status < 200 || status > 299 || groups === null) return { q, groups: [], error: 'failed' }
  return { q, groups }
}

/**
 * How an error is shown: one message, announced once (the visible line is not a live region; the status region carries the text),
 * a busy answer in amber (attention, not yet an error; docs/ui-guidelines.md), and only the errors a retry can fix offer one
 * (an expired session needs a new sign-in).
 */
export function searchErrorView(error: SearchError): { text: string; tone: 'warning' | 'danger'; canRetry: boolean; signIn?: boolean } {
  if (error === 'busy') return { text: 'Search is busy. Wait a moment and try again.', tone: 'warning', canRetry: true }
  if (error === 'expired') return { text: "You're signed out or need to finish signing in. Sign in to search.", tone: 'danger', canRetry: false, signIn: true }
  return { text: 'Search is unavailable. Try again.', tone: 'danger', canRetry: true }
}

/** At most this many automatic retries of a rate-limited search per query. */
export const MAX_AUTO_RETRIES = 2

/** The wait before the next automatic retry of a busy answer (its Retry-After, else 5 s), or null once `done` retries have been made. */
export function autoRetryDelayMs(done: number, retryAfterSeconds: number | undefined): number | null {
  return done >= MAX_AUTO_RETRIES ? null : (retryAfterSeconds ?? 5) * 1000
}
