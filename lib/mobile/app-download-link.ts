/**
 * The signed link behind the "Show QR code" button on Settings > Scanners: it lets a device with no IMS session download the newest
 * scanner app. Stateless (expiry + HMAC with the auth secret) and deliberately not single use, because Android browsers and download
 * managers may request the file twice. The token names no file and is never logged.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const SCANNER_APP_LINK_TTL_SECONDS = 15 * 60
// Allowance for clocks that differ between the instance that signed and the one that checks.
const CLOCK_SKEW_SECONDS = 60
/** Starts every signed text, so a signature made with the same secret for another feature never verifies here, nor this one there. */
const PURPOSE = 'scanner-app-link:v1:'

function signature(expiresAtSeconds: string): Buffer {
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET
  if (!secret) throw new Error('AUTH_SECRET (or NEXTAUTH_SECRET) must be set to sign scanner app download links')
  return Buffer.from(createHmac('sha256', secret).update(PURPOSE + expiresAtSeconds, 'utf8').digest('hex'), 'utf8')
}

export function signScannerAppLinkToken(now = Date.now()): { token: string; expiresAt: Date } {
  const expiresAt = Math.floor(now / 1000) + SCANNER_APP_LINK_TTL_SECONDS
  return { token: `${expiresAt}.${signature(String(expiresAt)).toString('utf8')}`, expiresAt: new Date(expiresAt * 1000) }
}

export function isValidScannerAppLinkToken(token: string | null, now = Date.now()): boolean {
  const match = /^([1-9]\d{0,11})\.([0-9a-f]{64})$/.exec(token ?? '')
  if (!match) return false
  if (!timingSafeEqual(signature(match[1]), Buffer.from(match[2], 'utf8'))) return false
  const nowSeconds = Math.floor(now / 1000)
  const expiresAt = Number(match[1])
  return expiresAt > nowSeconds && expiresAt <= nowSeconds + SCANNER_APP_LINK_TTL_SECONDS + CLOCK_SKEW_SECONDS
}
