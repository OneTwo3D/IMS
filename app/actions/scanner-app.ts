'use server'

import QRCode from 'qrcode'
import { requirePermission } from '@/lib/auth/server'
import { findLatestScannerApp } from '@/lib/mobile/app-download'
import { SCANNER_APP_LINK_TTL_SECONDS, signScannerAppLinkToken } from '@/lib/mobile/app-download-link'
import { getPublicAppUrl } from '@/lib/public-app-url'

/**
 * A QR code holding a plain https link to the newest scanner app, which works without sign-in for 15 minutes. Not the pairing
 * code: it pairs nothing. Same permission as the Scanners page.
 */
export async function createScannerAppLinkQr(): Promise<
  { ok: true; qrDataUrl: string; expiresAt: string; validForSeconds: number } | { ok: false; message: string }
> {
  await requirePermission('settings.users')
  const url = await getPublicAppUrl()
  if (!url || !/^https:\/\//i.test(url)) {
    return { ok: false, message: 'Set the public app URL to an https address in Settings > Company to use a QR code.' }
  }
  if (!(await findLatestScannerApp())) return { ok: false, message: 'No scanner app has been uploaded to this server yet.' }

  const { token, expiresAt } = signScannerAppLinkToken()
  const qrDataUrl = await QRCode.toDataURL(`${url}/api/scanner-app/link?token=${token}`, { width: 280 })
  return { ok: true, qrDataUrl, expiresAt: expiresAt.toISOString(), validForSeconds: SCANNER_APP_LINK_TTL_SECONDS }
}
