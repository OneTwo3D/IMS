import { createHash } from 'node:crypto'
import { db } from '@/lib/db'
import type { AuthSession } from '@/lib/auth/session-gates'

export const MOBILE_API_VERSION = 1
export const OPERATOR_IDLE_MS = 30 * 60_000
/** A paired device acts as this role until an operator signs in with a PIN. */
export const DEVICE_ROLE = 'WAREHOUSE'
/** `lastSeenAt` is written at most this often. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000

export function hashMobileSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export type DeviceContext = {
  deviceId: string
  deviceName: string
  session: AuthSession
  operator: { name: string; role: string; expiresAt: string } | null
}

function bearerToken(authorization: string | null): string | null {
  if (!authorization) return null
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(authorization.trim())
  return match ? match[1] : null
}

/**
 * Resolve a device token to the session the request acts as, or null when the request is not authenticated.
 *
 * Null covers every refusal alike (no token, unknown token, revoked device, deactivated user) so the response never tells a
 * caller which one it was. The device acts as role WAREHOUSE under the paired user's identity; while an operator session is
 * live (PIN signed in, not idle for more than OPERATOR_IDLE_MS, and the operator's sessionVersion unchanged) it acts as the
 * operator's own role instead, and every request inside that window moves the idle clock forward.
 */
export async function authenticateDevice(authorization: string | null, now: Date = new Date()): Promise<DeviceContext | null> {
  const token = bearerToken(authorization)
  if (!token) return null

  const device = await db.mobileDevice.findUnique({
    where: { tokenHash: hashMobileSecret(token) },
    select: {
      id: true,
      name: true,
      revokedAt: true,
      lastSeenAt: true,
      operatorUserId: true,
      operatorSessionVersion: true,
      operatorSeenAt: true,
      user: { select: { id: true, email: true, name: true, active: true, supplierId: true } },
      operator: { select: { id: true, email: true, name: true, role: true, active: true, sessionVersion: true, supplierId: true } },
    },
  })
  if (!device || device.revokedAt || !device.user.active) return null

  const operator = device.operator
  const operatorLive = Boolean(
    operator
    && operator.active
    && operator.role !== 'SUPPLIER'
    && device.operatorSeenAt
    && device.operatorSessionVersion === operator.sessionVersion
    && now.getTime() - device.operatorSeenAt.getTime() <= OPERATOR_IDLE_MS,
  )

  const writeLastSeen = !device.lastSeenAt || now.getTime() - device.lastSeenAt.getTime() >= LAST_SEEN_WRITE_INTERVAL_MS
  if (operatorLive || writeLastSeen) {
    await db.mobileDevice.update({
      where: { id: device.id },
      data: {
        ...(writeLastSeen ? { lastSeenAt: now } : {}),
        ...(operatorLive ? { operatorSeenAt: now } : {}),
      },
    })
  }

  const actingUser = operatorLive && operator ? operator : device.user
  const session: AuthSession = {
    user: {
      id: actingUser.id,
      email: actingUser.email,
      name: actingUser.name,
      role: operatorLive && operator ? operator.role : DEVICE_ROLE,
      // The device token is the second factor, so there is no TOTP to ask for; and no sessionAuthTime, so every step-up
      // (`requireFreshAuth` and friends) refuses a scanner.
      supplierId: null,
      totpEnabled: false,
      totpVerified: true,
    },
  }

  return {
    deviceId: device.id,
    deviceName: device.name,
    session,
    operator: operatorLive && operator
      ? { name: operator.name, role: operator.role, expiresAt: new Date(now.getTime() + OPERATOR_IDLE_MS).toISOString() }
      : null,
  }
}
