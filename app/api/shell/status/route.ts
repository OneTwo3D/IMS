import { NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { getNeedsAttentionView } from '@/app/actions/needs-attention'
import { getShellStatusSummary } from '@/lib/shell/status-summary'

// GET: the header status pills. Polled by the shell every minute; counts are shared through a 60 s cache.
export async function GET() {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  const summary = await getShellStatusSummary(session.user.role, async () => (await getNeedsAttentionView()).total)
  return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } })
}
