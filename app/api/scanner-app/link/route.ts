import { NextResponse } from 'next/server'
import { isValidScannerAppLinkToken } from '@/lib/mobile/app-download-link'
import { latestScannerAppResponse } from '@/lib/mobile/app-download-response'

export const runtime = 'nodejs'

/**
 * The address in the QR code on Settings > Scanners. No session: the signed, short-lived token is the only authorisation, and all it
 * can fetch is the newest scanner app. Every refusal is the same, in words the person holding the device can act on.
 */
export async function GET(request: Request) {
  if (!isValidScannerAppLinkToken(new URL(request.url).searchParams.get('token'))) {
    return new NextResponse('This link has expired. Show a new QR code in Settings > Scanners.', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' },
    })
  }
  return latestScannerAppResponse(request)
}
