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
  // Per-user cap on top of the client debounce (about 4 requests a second in bursts, 120 a minute sustained).
  const limit = await checkRateLimit(`shell-search:${session.user.id}`, 120, 60_000)
  if (!limit.allowed) {
    return NextResponse.json({ groups: [] }, { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec), 'Cache-Control': 'no-store' } })
  }
  const groups = await globalSearch(session.user.role, request.nextUrl.searchParams.get('q') ?? '')
  return NextResponse.json({ groups }, { headers: { 'Cache-Control': 'no-store' } })
}
