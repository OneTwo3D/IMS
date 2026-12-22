import { createHash } from 'node:crypto'

export type RateLimitResult = {
  allowed: boolean
  retryAfterSec: number
  remaining: number
}

export type RateLimitBackend = {
  /** `reservationId` (unique per attempt) names the count this call takes, so that `release` can give back that one. */
  check(key: string, max?: number, windowMs?: number, reservationId?: string): Promise<RateLimitResult>
  clear(key: string): Promise<void>
  /** Takes the count reserved as `reservationId` back out of a bucket. */
  release(key: string, reservationId: string): Promise<void>
}

export type RateLimitBackendName = 'memory' | 'redis'

let backendPromise: Promise<RateLimitBackend> | null = null
let backendSignature: string | null = null

export function getConfiguredRateLimitBackendName(
  env?: { RATE_LIMIT_BACKEND?: string },
): RateLimitBackendName {
  const source = env ?? (process.env as { RATE_LIMIT_BACKEND?: string })
  const value = (source.RATE_LIMIT_BACKEND ?? 'memory').trim().toLowerCase()
  if (value === '' || value === 'memory') return 'memory'
  if (value === 'redis') return 'redis'
  throw new Error(`Unsupported RATE_LIMIT_BACKEND "${source.RATE_LIMIT_BACKEND}"`)
}

function getBackendSignature(): string {
  const backendName = getConfiguredRateLimitBackendName()
  const redisUrl = process.env.REDIS_URL ?? ''
  const redisUrlHash = redisUrl
    ? createHash('sha256').update(redisUrl).digest('hex').slice(0, 16)
    : ''
  // REDIS_PASSWORD and REDIS_KEY_PREFIX change the connection and the keyspace,
  // so they must be part of the signature or the memoised backend outlives them.
  const redisPassword = process.env.REDIS_PASSWORD ?? ''
  const redisPasswordHash = redisPassword
    ? createHash('sha256').update(redisPassword).digest('hex').slice(0, 16)
    : ''
  return [
    backendName,
    redisUrlHash,
    redisPasswordHash,
    process.env.REDIS_KEY_PREFIX ?? '',
  ].join(':')
}

async function createRateLimitBackend(): Promise<RateLimitBackend> {
  const name = getConfiguredRateLimitBackendName()
  if (name === 'memory') {
    const { memoryRateLimitBackend } = await import('./rate-limit-memory')
    return memoryRateLimitBackend
  }

  const redisUrl = process.env.REDIS_URL
  if (!redisUrl) throw new Error('RATE_LIMIT_BACKEND=redis requires REDIS_URL')

  const { RedisRateLimitBackend } = await import('./rate-limit-redis')
  return new RedisRateLimitBackend(redisUrl, undefined, {
    password: process.env.REDIS_PASSWORD ?? '',
    keyPrefix: process.env.REDIS_KEY_PREFIX ?? '',
  })
}

export async function getRateLimitBackend(): Promise<RateLimitBackend> {
  const signature = getBackendSignature()
  if (!backendPromise || backendSignature !== signature) {
    backendSignature = signature
    backendPromise = createRateLimitBackend()
  }
  return backendPromise
}

export type CheckRateLimitOptions = {
  /**
   * When true, a backend failure denies the request instead of allowing it.
   * Use for auth-critical buckets (login, TOTP, step-up, password reset) so a
   * rate-limit backend outage cannot silently disable brute-force protection.
   */
  failClosed?: boolean
  /** A unique id for this attempt. Needed to give the count back with `releaseRateLimit`. */
  reservationId?: string
}

export async function checkRateLimit(
  key: string,
  max = 5,
  windowMs = 5 * 60_000,
  options: CheckRateLimitOptions = {},
): Promise<RateLimitResult> {
  try {
    const backend = await getRateLimitBackend()
    return await backend.check(key, max, windowMs, options.reservationId)
  } catch (error) {
    await logRateLimitBackendFailure('check', error)
    if (options.failClosed) {
      return { allowed: false, retryAfterSec: Math.ceil(windowMs / 1000), remaining: 0 }
    }
    return { allowed: true, retryAfterSec: 0, remaining: max }
  }
}

export async function clearRateLimit(key: string): Promise<void> {
  try {
    const backend = await getRateLimitBackend()
    await backend.clear(key)
  } catch (error) {
    await logRateLimitBackendFailure('clear', error)
  }
}

/**
 * Give one count back: for a bucket that counts FAILURES, whose count had to be taken before the outcome was known. It is the
 * count taken with `reservationId`, so the other counts keep their own times; unlike `clearRateLimit` they all stay. If it
 * fails, the count stays.
 */
export async function releaseRateLimit(key: string, reservationId: string): Promise<void> {
  try {
    const backend = await getRateLimitBackend()
    await backend.release(key, reservationId)
  } catch (error) {
    await logRateLimitBackendFailure('release', error)
  }
}

export function resetRateLimitBackendForTests(): void {
  backendPromise = null
  backendSignature = null
}

async function logRateLimitBackendFailure(operation: 'check' | 'clear' | 'release', error: unknown): Promise<void> {
  try {
    const { logActivity } = await import('@/lib/activity-log')
    await logActivity({
      entityType: 'SYSTEM',
      action: 'rate_limit_backend_error',
      tag: 'auth',
      level: 'WARNING',
      description: `Rate-limit ${operation} failed open: ${String(error)}`,
      resolveUser: false,
    })
  } catch {
    console.warn(`[rate-limit] ${operation} failed open:`, error)
  }
}
