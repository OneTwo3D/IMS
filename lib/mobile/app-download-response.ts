import { NextResponse } from 'next/server'
import { findLatestScannerApp } from '@/lib/mobile/app-download'
import { uploadFileResponse } from '@/lib/upload-file-response'

/** The newest scanner app as an uncached download, or 404. Takes no input. The caller has already authorised the request. */
export async function latestScannerAppResponse(): Promise<NextResponse> {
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
