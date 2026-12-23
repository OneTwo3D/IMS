import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { checkRateLimit, releaseRateLimit } from '@/lib/security/rate-limit'
import { OPERATOR_IDLE_MS, type DeviceContext } from '@/lib/mobile/device-auth'
import { runAsMobilePrincipal } from '@/lib/mobile/principal'
import { MobileApiError } from '@/lib/mobile/route'

/** A hash nobody's PIN matches, compared against when the user has none so a missing PIN costs the same time as a wrong one. */
const DUMMY_BCRYPT_HASH = '$2b$12$Q7QxTQqR0p6vJY9Yx1m8JOkjH3J0mD6G4jY6YtV2v0mL4YvM1gM9S'

/** Wrong PINs per device, all users together. */
export const PIN_RATE_LIMIT = { max: 5, windowMs: 300_000 } as const
/** Wrong PINs against one user, all devices together: guesses spread over several scanners do not multiply without limit. */
export const PIN_USER_RATE_LIMIT = { max: 10, windowMs: 300_000 } as const
export const pinRateLimitKey = (deviceId: string) => `mobile-pin:${deviceId}`
export const pinUserRateLimitKey = (userId: string) => `mobile-pin-user:${userId}`

const tooManyPins = () => new MobileApiError(429, 'rate_limited', 'Too many wrong PINs. Try again in a few minutes.')

/** Who a paired scanner offers on its sign-in screen: every active internal user with a PIN. Nothing while it asks for none. */
export async function listOperators(ctx: DeviceContext): Promise<{ id: string; name: string }[]> {
  if (!ctx.requirePin) return []
  return db.user.findMany({
    where: { active: true, role: { not: 'SUPPLIER' }, mobilePinHash: { not: null } },
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
}

/**
 * Sign a user in as the operator of this device: any active internal user with a scanner PIN. The PIN is checked against ONE
 * user's hash: `userId`, or without it the person who paired the device. An unknown user, an inactive one, a Supplier, one
 * without a PIN and a wrong PIN all get the same answer after the same work.
 *
 * Both buckets count wrong PINs: the count is taken before the PIN is checked (so attempts in parallel cannot exceed it) and
 * given back on success. It is not cleared on success, or anyone with a PIN of their own could reset it between guesses at
 * someone else's. Never logs or returns the PIN.
 */
export async function signInOperator(
  ctx: DeviceContext,
  input: { pin: unknown; userId?: unknown },
  now: Date = new Date(),
): Promise<{ name: string; role: string; expiresAt: string }> {
  const { pin, userId } = input
  if (userId !== undefined && (typeof userId !== 'string' || userId.length === 0 || userId.length > 64)) {
    throw new MobileApiError(400, 'invalid', 'userId must be the id of a user from the list.')
  }

  // Names the count this attempt takes in each bucket, so that a success gives back its own and not another attempt's.
  const reservationId = randomUUID()
  const deviceKey = pinRateLimitKey(ctx.deviceId)
  const deviceLimit = await checkRateLimit(deviceKey, PIN_RATE_LIMIT.max, PIN_RATE_LIMIT.windowMs, { failClosed: true, reservationId })
  if (!deviceLimit.allowed) throw tooManyPins()

  const targetId = userId ?? (await db.mobileDevice.findUniqueOrThrow({ where: { id: ctx.deviceId }, select: { userId: true } })).userId
  const userKey = pinUserRateLimitKey(targetId)
  const userLimit = await checkRateLimit(userKey, PIN_USER_RATE_LIMIT.max, PIN_USER_RATE_LIMIT.windowMs, { failClosed: true, reservationId })
  if (!userLimit.allowed) {
    await releaseRateLimit(deviceKey, reservationId) // no PIN was checked
    throw tooManyPins()
  }

  const user = await db.user.findUnique({
    where: { id: targetId },
    select: { id: true, name: true, role: true, active: true, sessionVersion: true, mobilePinHash: true },
  })
  const supplied = typeof pin === 'string' ? pin : ''
  const matches = await bcrypt.compare(supplied, user?.mobilePinHash ?? DUMMY_BCRYPT_HASH)
  const signedIn = Boolean(user && user.active && user.mobilePinHash && user.role !== 'SUPPLIER' && matches)
    && await db.$transaction(async (tx) => {
      // A PIN changed while it was being checked must not sign in: setMobilePin updates this row, then ends the sessions.
      const [current] = await tx.$queryRaw<{ pin: string | null }[]>`SELECT mobile_pin_hash AS pin FROM users WHERE id = ${targetId} FOR SHARE`
      if (current?.pin !== user!.mobilePinHash) return false
      await tx.mobileDevice.update({
        where: { id: ctx.deviceId },
        data: { operatorUserId: targetId, operatorSessionVersion: user!.sessionVersion, operatorSeenAt: now },
      })
      return true
    })

  if (!user || !signedIn) {
    await logActivity({
      entityType: 'USER', entityId: user?.id ?? null, action: 'mobile_pin_failed', tag: 'auth', level: 'WARNING',
      description: `Wrong or unavailable scanner PIN for ${user?.name ?? 'an unknown user'} on device ${ctx.deviceName}`,
      // Nobody is signed in by a wrong PIN, so the entry has no acting user.
      metadata: { deviceId: ctx.deviceId }, userId: null, resolveUser: false,
    })
    throw new MobileApiError(401, 'unauthorized', 'Incorrect PIN.')
  }

  await releaseRateLimit(deviceKey, reservationId)
  await releaseRateLimit(userKey, reservationId)
  // This request arrived with nobody signed in; its entry is about the person who now is.
  await runAsMobilePrincipal(ctx.session, () => logActivity({
    entityType: 'USER', entityId: user.id, action: 'mobile_operator_signed_in', tag: 'auth',
    description: `${user.name} signed in on scanner ${ctx.deviceName}`,
    metadata: { deviceId: ctx.deviceId }, userId: user.id,
  }), { ...ctx, operator: true })
  return { name: user.name, role: user.role, expiresAt: new Date(now.getTime() + OPERATOR_IDLE_MS).toISOString() }
}

export async function signOutOperator(ctx: DeviceContext): Promise<void> {
  await db.mobileDevice.update({
    where: { id: ctx.deviceId },
    data: { operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null },
  })
  await logActivity({
    entityType: 'USER', entityId: ctx.session.user.id, action: 'mobile_operator_signed_out', tag: 'auth',
    description: `Operator signed out of scanner ${ctx.deviceName}`,
    metadata: { deviceId: ctx.deviceId }, userId: ctx.session.user.id,
  })
}
