import { randomBytes, randomInt } from 'node:crypto'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { consumeAuthToken } from '@/lib/auth/token-store'
import { hashMobileSecret, MOBILE_API_VERSION } from '@/lib/mobile/device-auth'
import { MobileApiError } from '@/lib/mobile/route'
import { checkRateLimit } from '@/lib/security/rate-limit'

export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const PAIRING_CODE_LENGTH = 10
export const PAIRING_CODE_TTL_MS = 600_000
export const PAIR_RATE_LIMIT = { max: 5, windowMs: 300_000 } as const
export const DEVICE_NAME_MAX_LENGTH = 60

export const pairingTokenKey = (code: string) => `mobile-pair:${hashMobileSecret(code)}`
export const pairRateLimitKey = (ip: string | null) => `mobile-pair:${ip ?? 'unknown'}`

export function generatePairingCode(): string {
  let code = ''
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) code += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)]
  return code
}

/** What the scanner typed or scanned, normalised: upper case, no spaces or dashes. */
export function normalisePairingCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const code = raw.replace(/[\s-]/g, '').toUpperCase()
  if (code.length !== PAIRING_CODE_LENGTH) return null
  return [...code].every((ch) => PAIRING_CODE_ALPHABET.includes(ch)) ? code : null
}

/** Counts one pairing attempt against the caller's IP bucket; the 6th inside the window throws 429. Fail-closed, so a limiter outage refuses. */
export async function limitPairAttempts(ip: string | null): Promise<void> {
  const limit = await checkRateLimit(pairRateLimitKey(ip), PAIR_RATE_LIMIT.max, PAIR_RATE_LIMIT.windowMs, { failClosed: true })
  if (!limit.allowed) throw new MobileApiError(429, 'rate_limited', 'Too many pairing attempts. Try again in a few minutes.')
}

export type PairResult = { token: string; deviceId: string; deviceName: string; apiVersion: number }

/**
 * Exchange a one-time pairing code for a device token. The code is consumed on first use, so it pairs one device once
 * (callers count every attempt with limitPairAttempts first). The token is returned here and nowhere else: only its SHA-256 hash is stored. Never logs the code or the token.
 */
export async function pairDevice(input: { code: unknown; deviceName: unknown }): Promise<PairResult> {
  const deviceName = typeof input.deviceName === 'string' ? input.deviceName.trim() : ''
  if (!deviceName || deviceName.length > DEVICE_NAME_MAX_LENGTH) {
    throw new MobileApiError(400, 'invalid', `deviceName is required and at most ${DEVICE_NAME_MAX_LENGTH} characters.`)
  }

  const code = normalisePairingCode(input.code)
  const userId = code ? await consumeAuthToken(pairingTokenKey(code)) : null
  const user = userId ? await db.user.findUnique({ where: { id: userId }, select: { id: true, active: true, role: true } }) : null
  if (!user || !user.active || user.role === 'SUPPLIER') {
    throw new MobileApiError(401, 'unauthorized', 'The pairing code is invalid or has expired.')
  }

  const token = randomBytes(32).toString('base64url')
  const device = await db.mobileDevice.create({
    data: { name: deviceName, tokenHash: hashMobileSecret(token), userId: user.id },
    select: { id: true, name: true },
  })
  await logActivity({
    entityType: 'USER', entityId: user.id, action: 'mobile_device_paired', tag: 'auth',
    description: `Paired scanner ${device.name}`,
    metadata: { deviceId: device.id }, userId: user.id,
  })
  return { token, deviceId: device.id, deviceName: device.name, apiVersion: MOBILE_API_VERSION }
}
