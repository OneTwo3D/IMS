import { NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { findLatestScannerApp } from '@/lib/mobile/app-download'
import { hasPermission } from '@/lib/permissions'
import { uploadFileResponse } from '@/lib/upload-file-response'

export const runtime = 'nodejs'

/** The newest Android scanner app on this server, for the same people as Settings > Scanners. Takes no input. */
export async function GET() {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'settings.users')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const app = await findLatestScannerApp()
  if (!app) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    return await uploadFileResponse(app.path, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${app.filename}"`,
      'Content-Length': String(app.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    })
  } catch (error) {
    console.error('[scanner-app] download failed', error)
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
}
