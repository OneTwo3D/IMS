import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { checkRateLimit } from '@/lib/rate-limit'
import { readLimitedRequestBody } from '@/lib/security/read-limited-request-body'
import { globalSearch } from '@/lib/shell/global-search'

const MAX_BODY_BYTES = 2048
const NO_STORE = { 'Cache-Control': 'no-store' }

// POST { q }: read-only navigation search for the top-bar search field. A POST so that what is typed (a customer's
// name, say) is in the body and not in a URL that access logs and error reports keep.
export async function POST(request: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'internal')) return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  // Per-user soft cap on top of the client debounce: 120 requests per 60 s sliding window, which may all arrive at once (it is not smoothed to 2 a second). The default memory backend counts per process, so with several processes the effective cap is 120 times that, and a backend error fails open. A cost guard, not a hard limit.
  const limit = await checkRateLimit(`shell-search:${session.user.id}`, 120, 60_000)
  if (!limit.allowed) {
    return NextResponse.json({ groups: [], error: 'rate_limited' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': String(limit.retryAfterSec) } })
  }
  const read = await readLimitedRequestBody(request, { maxBytes: MAX_BODY_BYTES, timeoutMs: 5_000 })
  if (!read.ok) return read.response
  let q: unknown
  try {
    q = (JSON.parse(read.body) as { q?: unknown } | null)?.q
  } catch {
    // Not JSON: answered below without quoting what was sent.
    q = undefined
  }
  if (typeof q !== 'string') return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: NO_STORE })
  try {
    return NextResponse.json({ groups: await globalSearch(session.user.role, q) }, { headers: NO_STORE })
  } catch (error) {
    // Only the error's name: a database error's message can quote the query, and with it what was typed.
    console.error('Top-bar search failed', error instanceof Error ? error.name : typeof error)
    return NextResponse.json({ error: 'Search failed' }, { status: 500, headers: NO_STORE })
  }
}
