import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { globalSearch } from '@/lib/shell/global-search'

// GET ?q= : read-only navigation search for the top-bar search field.
export async function GET(request: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'internal')) return NextResponse.json({ groups: [] })
  const groups = await globalSearch(session.user.role, request.nextUrl.searchParams.get('q') ?? '')
  return NextResponse.json({ groups }, { headers: { 'Cache-Control': 'no-store' } })
}
