import bcrypt from 'bcryptjs'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { checkRateLimit, clearRateLimit } from '@/lib/security/rate-limit'
import { OPERATOR_IDLE_MS, type DeviceContext } from '@/lib/mobile/device-auth'
import { MobileApiError } from '@/lib/mobile/route'

/** A hash nobody's PIN matches, compared against when the user has none so a missing PIN costs the same time as a wrong one. */
const DUMMY_BCRYPT_HASH = '$2b$12$Q7QxTQqR0p6vJY9Yx1m8JOkjH3J0mD6G4jY6YtV2v0mL4YvM1gM9S'

export const PIN_RATE_LIMIT = { max: 5, windowMs: 300_000 } as const
export const pinRateLimitKey = (deviceId: string) => `mobile-pin:${deviceId}`

/**
 * Sign the paired user in as the operator of this device. Only the user who paired the device can do so: the PIN is checked
 * against that user's hash and nobody else's. Every attempt counts against the device's bucket until one succeeds, so the
 * 6th wrong PIN inside the window is refused (429) and so is a correct one after it. Never logs or returns the PIN.
 */
export async function signInOperator(ctx: DeviceContext, pin: unknown, now: Date = new Date()): Promise<{ name: string; role: string; expiresAt: string }> {
  const key = pinRateLimitKey(ctx.deviceId)
  const limit = await checkRateLimit(key, PIN_RATE_LIMIT.max, PIN_RATE_LIMIT.windowMs, { failClosed: true })
  if (!limit.allowed) throw new MobileApiError(429, 'rate_limited', 'Too many wrong PINs. Try again in a few minutes.')

  const device = await db.mobileDevice.findUnique({
    where: { id: ctx.deviceId },
    select: { user: { select: { id: true, name: true, role: true, active: true, sessionVersion: true, mobilePinHash: true } } },
  })
  const user = device?.user
  const supplied = typeof pin === 'string' ? pin : ''
  const matches = await bcrypt.compare(supplied, user?.mobilePinHash ?? DUMMY_BCRYPT_HASH)
  if (!user || !user.active || !user.mobilePinHash || user.role === 'SUPPLIER' || !matches) {
    await logActivity({
      entityType: 'USER', entityId: user?.id ?? null, action: 'mobile_pin_failed', tag: 'auth', level: 'WARNING',
      description: `Wrong or unavailable scanner PIN on device ${ctx.deviceName}`,
      metadata: { deviceId: ctx.deviceId }, userId: user?.id ?? null,
    })
    throw new MobileApiError(401, 'unauthorized', 'Incorrect PIN.')
  }

  await clearRateLimit(key)
  await db.mobileDevice.update({
    where: { id: ctx.deviceId },
    data: { operatorUserId: user.id, operatorSessionVersion: user.sessionVersion, operatorSeenAt: now },
  })
  await logActivity({
    entityType: 'USER', entityId: user.id, action: 'mobile_operator_signed_in', tag: 'auth',
    description: `${user.name} signed in on scanner ${ctx.deviceName}`,
    metadata: { deviceId: ctx.deviceId }, userId: user.id,
  })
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
