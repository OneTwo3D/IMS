import { createHash } from 'node:crypto'
import { db } from '@/lib/db'
import type { AuthSession } from '@/lib/auth/session-gates'

export const MOBILE_API_VERSION = 1
export const OPERATOR_IDLE_MS = 30 * 60_000
/** A paired device acts as this role until an operator signs in with a PIN. */
export const DEVICE_ROLE = 'WAREHOUSE'
const DAY_MS = 24 * 60 * 60_000
/** A pairing ends by itself when the scanner has not been used for longer than this ... */
export const PAIRING_UNUSED_LIMIT_DAYS = 30
/** ... or was paired longer ago than this, however often it is used. */
export const PAIRING_MAX_AGE_DAYS = 365
/** The Scanners page marks an active scanner that has been unused for longer than this. */
export const PAIRING_IDLE_WARNING_DAYS = 7
/** A scanner that gets notifications is sent one this long before its pairing ends (lib/mobile/push/pairing-warning.ts). */
export const PAIRING_EXPIRY_WARNING_DAYS = 5
/** `lastSeenAt` is written at most this often. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000

/**
 * The role a device acts as before PIN sign-in: the lesser of WAREHOUSE and the paired user's CURRENT role, so demoting the
 * person also narrows their scanner. ADMIN, MANAGER and WAREHOUSE hold at least the warehouse powers, so they get WAREHOUSE;
 * READONLY stays READONLY; FINANCE is not comparable with WAREHOUSE, so it is capped to the stricter READONLY.
 */
export function deviceRoleFor(userRole: string): string {
  if (userRole === 'ADMIN' || userRole === 'MANAGER' || userRole === DEVICE_ROLE) return DEVICE_ROLE
  return 'READONLY'
}

export function hashMobileSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export type DeviceContext = {
  deviceId: string
  deviceName: string
  session: AuthSession
  /** The device's "Ask for a PIN" switch. While false, routes never answer pin_required and `operator` is always null. */
  requirePin: boolean
  operator: { name: string; role: string; expiresAt: string } | null
}

export type PairingAgeState = 'active' | 'unused' | 'too_old'
type PairingAge = { createdAt: Date; lastSeenAt: Date | null }

/** How long since the scanner was last used; one that has never called counts from its pairing. */
export function pairingUnusedMs(device: PairingAge, now: Date): number {
  return now.getTime() - (device.lastSeenAt ?? device.createdAt).getTime()
}

/** The one definition of an expired pairing, for authentication, push and the Scanners page. Expired is for good: pair again. */
export function pairingAgeState(device: PairingAge, now: Date): PairingAgeState {
  if (now.getTime() - device.createdAt.getTime() > PAIRING_MAX_AGE_DAYS * DAY_MS) return 'too_old'
  return pairingUnusedMs(device, now) > PAIRING_UNUSED_LIMIT_DAYS * DAY_MS ? 'unused' : 'active'
}

/** When the pairing runs out as things stand, and which limit it is: use moves the unused one on, nothing moves the age one. */
export function pairingEnd(device: PairingAge): { at: Date; limit: 'unused' | 'age' } {
  const unused = (device.lastSeenAt ?? device.createdAt).getTime() + PAIRING_UNUSED_LIMIT_DAYS * DAY_MS
  const age = device.createdAt.getTime() + PAIRING_MAX_AGE_DAYS * DAY_MS
  return unused < age ? { at: new Date(unused), limit: 'unused' } : { at: new Date(age), limit: 'age' }
}

export function isPairingIdle(device: PairingAge, now: Date): boolean {
  return pairingUnusedMs(device, now) > PAIRING_IDLE_WARNING_DAYS * DAY_MS
}

/**
 * Whether the pairing behind a device still holds: not revoked, not expired (pairingAgeState), its user active and internal, and no change to that user since
 * pairing. The same two signals the web session uses (lib/auth/session-state.ts): the user's sessionVersion moved on since
 * pairing (password, role, email or active change), or an administrator forced a logout after the device was paired.
 * Also asked by the push sender, so a scanner that may not call the API is not sent anything either.
 */
export function isDevicePairingLive(device: {
  revokedAt: Date | null
  createdAt: Date
  lastSeenAt: Date | null
  pairedSessionVersion: number | null
  user: { active: boolean; role: string; sessionVersion: number; forceLogoutAt: Date | null }
}, now: Date = new Date()): boolean {
  if (device.revokedAt || !device.user.active || device.user.role === 'SUPPLIER') return false
  // Read before authenticateDevice writes lastSeenAt, so a request on an expired pairing cannot bring it back.
  if (pairingAgeState(device, now) !== 'active') return false
  if (device.pairedSessionVersion === null || device.user.sessionVersion !== device.pairedSessionVersion) return false
  return !(device.user.forceLogoutAt && device.user.forceLogoutAt.getTime() > device.createdAt.getTime())
}

function bearerToken(authorization: string | null): string | null {
  if (!authorization) return null
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(authorization.trim())
  return match ? match[1] : null
}

/**
 * Resolve a device token to the session the request acts as, or null when the request is not authenticated.
 *
 * Null covers every refusal alike (no token, unknown token, revoked device, expired pairing, deactivated user) so the response never tells a
 * caller which one it was. The device acts as role WAREHOUSE under the paired user's identity; while an operator session is
 * live (PIN signed in, not idle for more than OPERATOR_IDLE_MS, and the operator's sessionVersion unchanged) it acts as the
 * operator's own role instead, and every request inside that window moves the idle clock forward.
 * With the device's requirePin switch off, any stored operator session is ignored: the device always acts with its capped role.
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
      createdAt: true,
      pairedSessionVersion: true,
      lastSeenAt: true,
      operatorUserId: true,
      operatorSessionVersion: true,
      operatorSeenAt: true,
      requirePin: true,
      user: { select: { id: true, email: true, name: true, role: true, active: true, sessionVersion: true, forceLogoutAt: true } },
      operator: { select: { id: true, email: true, name: true, role: true, active: true, sessionVersion: true, forceLogoutAt: true } },
    },
  })
  if (!device || !isDevicePairingLive(device, now)) return null

  const operator = device.operator
  const operatorLive = Boolean(
    device.requirePin
    && operator
    && operator.active
    && operator.role !== 'SUPPLIER'
    && device.operatorSeenAt
    && device.operatorSessionVersion === operator.sessionVersion
    && !(operator.forceLogoutAt && operator.forceLogoutAt.getTime() > device.operatorSeenAt.getTime())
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
      role: operatorLive && operator ? operator.role : deviceRoleFor(device.user.role),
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
    requirePin: device.requirePin,
    operator: operatorLive && operator
      ? { name: operator.name, role: operator.role, expiresAt: new Date(now.getTime() + OPERATOR_IDLE_MS).toISOString() }
      : null,
  }
}
