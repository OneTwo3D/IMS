import { randomBytes, randomInt } from 'node:crypto'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { consumeAuthToken } from '@/lib/auth/token-store'
import { hashMobileSecret, MOBILE_API_VERSION } from '@/lib/mobile/device-auth'
import { MobileApiError } from '@/lib/mobile/route'
import { checkRateLimit, clearRateLimit } from '@/lib/security/rate-limit'

export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const PAIRING_CODE_LENGTH = 10
const PAIRING_CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]+$/
export const PAIRING_CODE_TTL_MS = 600_000
export const PAIR_RATE_LIMIT = { max: 5, windowMs: 300_000 } as const
/**
 * Shared caps that count FAILED attempts only (a valid code is never refused because of them, so a flood of bad guesses cannot
 * lock real pairing out through them): one across every caller, and a smaller one for callers with no known client IP.
 */
export const PAIR_GLOBAL_RATE_LIMIT = { max: 300, windowMs: 300_000 } as const
export const PAIR_NOIP_RATE_LIMIT = { max: 30, windowMs: 300_000 } as const
/**
 * Hard cap on EVERY well-formed code (right or wrong) from callers with no known client IP, taken before the code is looked up,
 * so their guesses stop being evaluated once it is spent. Above the failure cap, so a valid code still pairs after that one is.
 */
export const PAIR_NOIP_ATTEMPT_LIMIT = { max: 60, windowMs: 300_000 } as const
export const DEVICE_NAME_MAX_LENGTH = 60

export const pairingTokenKey = (code: string) => `mobile-pair:${hashMobileSecret(code)}`
export const pairRateLimitKey = (ip: string) => `mobile-pair:${ip}`
export const pairCodeRateLimitKey = (code: string) => `mobile-pair-code:${hashMobileSecret(code)}`
export const PAIR_GLOBAL_RATE_LIMIT_KEY = 'mobile-pair-global'
export const PAIR_NOIP_RATE_LIMIT_KEY = 'mobile-pair-noip'
export const PAIR_NOIP_ATTEMPT_LIMIT_KEY = 'mobile-pair-noip-attempts'

/** What a pairing code stores: who issued it, their sessionVersion and the instant, so a later logout or version bump voids it. */
export type PairingCodeGrant = { u: string; v: number; t: number }

export function encodePairingGrant(grant: PairingCodeGrant): string {
  return JSON.stringify(grant)
}

function decodePairingGrant(value: string | null): PairingCodeGrant | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<PairingCodeGrant>
    return typeof parsed.u === 'string' && Number.isInteger(parsed.v) && typeof parsed.t === 'number' ? (parsed as PairingCodeGrant) : null
  } catch {
    return null
  }
}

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
  return PAIRING_CODE_PATTERN.test(code) ? code : null
}

const tooMany = () => new MobileApiError(429, 'rate_limited', 'Too many pairing attempts. Try again in a few minutes.')

/**
 * Throttle before the body is read: the caller's IP bucket, when there IS a client IP. The shared caps are applied in
 * pairDevice: the hard cap for an unknown IP before the code is looked up, the failure-only ones after. Fail-closed.
 */
export async function limitPairAttempts(ip: string | null): Promise<void> {
  if (!ip) return
  const perIp = await checkRateLimit(pairRateLimitKey(ip), PAIR_RATE_LIMIT.max, PAIR_RATE_LIMIT.windowMs, { failClosed: true })
  if (!perIp.allowed) throw tooMany()
}

/** A wrong or expired code: counts against the failure-only caps (no-IP bucket when the IP is unknown, and the global one), then 401, or 429 once a cap is spent. */
async function refuseBadCode(ip: string | null | undefined): Promise<never> {
  if (!ip) {
    const noIp = await checkRateLimit(PAIR_NOIP_RATE_LIMIT_KEY, PAIR_NOIP_RATE_LIMIT.max, PAIR_NOIP_RATE_LIMIT.windowMs, { failClosed: true })
    if (!noIp.allowed) throw tooMany()
  }
  const global = await checkRateLimit(PAIR_GLOBAL_RATE_LIMIT_KEY, PAIR_GLOBAL_RATE_LIMIT.max, PAIR_GLOBAL_RATE_LIMIT.windowMs, { failClosed: true })
  if (!global.allowed) throw tooMany()
  throw new MobileApiError(401, 'unauthorized', 'The pairing code is invalid or has expired.')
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
    if (!input.ip) {
      const attempts = await checkRateLimit(PAIR_NOIP_ATTEMPT_LIMIT_KEY, PAIR_NOIP_ATTEMPT_LIMIT.max, PAIR_NOIP_ATTEMPT_LIMIT.windowMs, { failClosed: true })
      if (!attempts.allowed) throw tooMany()
    }
  }
  const grant = code ? decodePairingGrant(await consumeAuthToken(pairingTokenKey(code))) : null
  const user = grant ? await db.user.findUnique({ where: { id: grant.u }, select: { id: true, active: true, role: true, sessionVersion: true, forceLogoutAt: true } }) : null
  // A code issued before a force logout, or before the issuer's sessionVersion moved (password, role, deactivation...), is void.
  if (
    !grant || !user || !user.active || user.role === 'SUPPLIER'
    || user.sessionVersion !== grant.v
    || (user.forceLogoutAt && user.forceLogoutAt.getTime() > grant.t)
  ) {
    return refuseBadCode(input.ip)
  }

  // Only FAILED attempts count: a success clears the caller's failure streak.
  if (input.ip) await clearRateLimit(pairRateLimitKey(input.ip))
  const token = randomBytes(32).toString('base64url')
  const device = await db.mobileDevice.create({
    data: { name: deviceName, tokenHash: hashMobileSecret(token), userId: user.id, pairedSessionVersion: grant.v, createdAt: new Date(grant.t) },
    select: { id: true, name: true },
  })
  await logActivity({
    entityType: 'USER', entityId: user.id, action: 'mobile_device_paired', tag: 'auth',
    description: `Paired scanner ${device.name}`,
    metadata: { deviceId: device.id }, userId: user.id,
  })
  return { token, deviceId: device.id, deviceName: device.name, apiVersion: MOBILE_API_VERSION }
}
