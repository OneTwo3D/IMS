import { randomBytes, randomInt } from 'node:crypto'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { consumeAuthToken } from '@/lib/auth/token-store'
import { hashMobileSecret, MOBILE_API_VERSION } from '@/lib/mobile/device-auth'
import { MobileApiError } from '@/lib/mobile/route'
import { checkRateLimit, clearRateLimit } from '@/lib/security/rate-limit'

export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const PAIRING_CODE_LENGTH = 10
export const PAIRING_CODE_TTL_MS = 600_000
export const PAIR_RATE_LIMIT = { max: 5, windowMs: 300_000 } as const
/** One shared flood cap across every caller, far above what real pairing needs, so it only bites when something is hammering the endpoint. */
export const PAIR_GLOBAL_RATE_LIMIT = { max: 300, windowMs: 300_000 } as const
export const DEVICE_NAME_MAX_LENGTH = 60

export const pairingTokenKey = (code: string) => `mobile-pair:${hashMobileSecret(code)}`
export const pairRateLimitKey = (ip: string) => `mobile-pair:${ip}`
export const pairCodeRateLimitKey = (code: string) => `mobile-pair-code:${hashMobileSecret(code)}`
export const PAIR_GLOBAL_RATE_LIMIT_KEY = 'mobile-pair-global'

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

const tooMany = () => new MobileApiError(429, 'rate_limited', 'Too many pairing attempts. Try again in a few minutes.')

/**
 * Throttle before the body is read. Always counts against the global flood cap; counts against the caller's IP bucket only
 * when there IS a client IP. An unknown IP is NOT pooled into one shared bucket (that would let one attacker lock every
 * scanner out): such callers are held back by the per-code bucket in pairDevice and the global cap. Fail-closed.
 */
export async function limitPairAttempts(ip: string | null): Promise<void> {
  const global = await checkRateLimit(PAIR_GLOBAL_RATE_LIMIT_KEY, PAIR_GLOBAL_RATE_LIMIT.max, PAIR_GLOBAL_RATE_LIMIT.windowMs, { failClosed: true })
  if (!global.allowed) throw tooMany()
  if (ip) {
    const perIp = await checkRateLimit(pairRateLimitKey(ip), PAIR_RATE_LIMIT.max, PAIR_RATE_LIMIT.windowMs, { failClosed: true })
    if (!perIp.allowed) throw tooMany()
  }
}

export type PairResult = { token: string; deviceId: string; deviceName: string; apiVersion: number }

/**
 * Exchange a one-time pairing code for a device token. The code is consumed on first use, so it pairs one device once
 * (callers count every attempt with limitPairAttempts first). The token is returned here and nowhere else: only its SHA-256 hash is stored. Never logs the code or the token.
 */
export async function pairDevice(input: { code: unknown; deviceName: unknown; ip?: string | null }): Promise<PairResult> {
  const deviceName = typeof input.deviceName === 'string' ? input.deviceName.trim() : ''
  if (!deviceName || deviceName.length > DEVICE_NAME_MAX_LENGTH) {
    throw new MobileApiError(400, 'invalid', `deviceName is required and at most ${DEVICE_NAME_MAX_LENGTH} characters.`)
  }

  const code = normalisePairingCode(input.code)
  // Per-code bucket: the same wrong code tried over and over (from any address) is refused, without costing anyone else.
  if (code) {
    const perCode = await checkRateLimit(pairCodeRateLimitKey(code), PAIR_RATE_LIMIT.max, PAIR_RATE_LIMIT.windowMs, { failClosed: true })
    if (!perCode.allowed) throw tooMany()
  }
  const userId = code ? await consumeAuthToken(pairingTokenKey(code)) : null
  const user = userId ? await db.user.findUnique({ where: { id: userId }, select: { id: true, active: true, role: true, sessionVersion: true } }) : null
  if (!user || !user.active || user.role === 'SUPPLIER') {
    throw new MobileApiError(401, 'unauthorized', 'The pairing code is invalid or has expired.')
  }

  // Only FAILED attempts count: a success clears the caller's failure streak (the global flood cap is left alone).
  if (input.ip) await clearRateLimit(pairRateLimitKey(input.ip))
  const token = randomBytes(32).toString('base64url')
  const device = await db.mobileDevice.create({
    data: { name: deviceName, tokenHash: hashMobileSecret(token), userId: user.id, pairedSessionVersion: user.sessionVersion },
    select: { id: true, name: true },
  })
  await logActivity({
    entityType: 'USER', entityId: user.id, action: 'mobile_device_paired', tag: 'auth',
    description: `Paired scanner ${device.name}`,
    metadata: { deviceId: device.id }, userId: user.id,
  })
  return { token, deviceId: device.id, deviceName: device.name, apiVersion: MOBILE_API_VERSION }
}
