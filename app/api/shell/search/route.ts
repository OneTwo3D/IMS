import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { checkRateLimit } from '@/lib/rate-limit'
import { globalSearch } from '@/lib/shell/global-search'

// GET ?q= : read-only navigation search for the top-bar search field.
export async function GET(request: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'internal')) return NextResponse.json({ groups: [] })
  // Per-user soft cap on top of the client debounce: 120 requests per 60 s sliding window, which may all arrive at once (it is not smoothed to 2 a second). The default memory backend counts per process, so with several processes the effective cap is 120 times that, and a backend error fails open. A cost guard, not a hard limit.
  const limit = await checkRateLimit(`shell-search:${session.user.id}`, 120, 60_000)
  if (!limit.allowed) {
    return NextResponse.json({ groups: [], error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec), 'Cache-Control': 'no-store' } })
  }
  const groups = await globalSearch(session.user.role, request.nextUrl.searchParams.get('q') ?? '')
  return NextResponse.json({ groups }, { headers: { 'Cache-Control': 'no-store' } })
}
