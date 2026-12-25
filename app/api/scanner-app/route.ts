import { NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { latestScannerAppResponse } from '@/lib/mobile/app-download-response'
import { hasPermission } from '@/lib/permissions'

export const runtime = 'nodejs'

/** The newest Android scanner app on this server, for the same people as Settings > Scanners. Takes no input. */
export async function GET(request?: Request) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'settings.users')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  return latestScannerAppResponse(request)
}
