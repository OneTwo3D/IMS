import type { SearchGroup } from '@/lib/shell/global-search'

/** What the search box last heard back from the server: the groups, and the (trimmed) query they answer. */
export type SearchError = 'busy' | 'failed'
export type SearchSettled = { q: string; groups: SearchGroup[]; error?: SearchError }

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

/** The settled answer for a response: a 429 is `busy`, any other non-OK status is `failed`, and an OK body carries its groups. Errors are never an empty result. */
export function settleFromResponse(q: string, status: number, groups: SearchGroup[] | null): SearchSettled {
  if (status === 429) return { q, groups: [], error: 'busy' }
  if (status < 200 || status > 299 || groups === null) return { q, groups: [], error: 'failed' }
  return { q, groups }
}
