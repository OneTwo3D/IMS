'use server'

import bcrypt from 'bcryptjs'
import QRCode from 'qrcode'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { freshAuthFailureResult, requireAdmin, requireFreshAdmin, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import { setAuthToken } from '@/lib/auth/token-store'
import { getPublicAppUrl } from '@/lib/public-app-url'
import { isPairingIdle, MOBILE_API_VERSION, pairingAgeState, type PairingAgeState } from '@/lib/mobile/device-auth'
import { isMobilePinLocked, validateMobilePin } from '@/lib/mobile/pin-policy'
import { encodePairingGrant, generatePairingCode, pairingTokenKey, PAIRING_CODE_TTL_MS } from '@/lib/mobile/pairing'
import { readServiceAccount, SERVICE_ACCOUNT_MESSAGES } from '@/lib/mobile/push/service-account'
import { forgetPushState } from '@/lib/mobile/push/producer'
import { PUSH_ENABLED_KEY, PUSH_TITLE_PREFIX_KEY, PUSH_TITLE_PREFIX_MAX_LENGTH } from '@/lib/mobile/push/settings'

type FreshAuthFailure = { ok: false; success: false; message: string; code: 'fresh_auth_required'; reason: string }

function freshFailure(error: unknown): FreshAuthFailure | null {
  const failure = freshAuthFailureResult(error)
  return failure ? { ok: false, success: false, message: failure.error, code: failure.code, reason: failure.reason } : null
}

/**
 * Mint a one-time pairing code for the Devices page. The code (10 minutes, consumed on first use) is bound to the admin who
 * made it: the device it pairs acts under that user. The QR holds exactly {"v":1,"url":"<public app url>","code":"<code>"}.
 * Refuses unless the public app URL is set and is https, because the scanner will keep a bearer token for that address.
 */
export async function createPairingCode(): Promise<
  { ok: true; code: string; qrDataUrl: string; expiresAt: string } | { ok: false; message: string } | FreshAuthFailure
> {
  try {
    const session = await requireFreshAdmin()
    const url = await getPublicAppUrl()
    if (!url || !/^https:\/\//i.test(url)) {
      return { ok: false, message: 'Set the public app URL to an https address in Settings > Company before pairing a scanner.' }
    }
    const code = generatePairingCode()
    const issuer = await db.user.findUnique({ where: { id: session.user.id }, select: { sessionVersion: true } })
    if (!issuer) return { ok: false, message: 'Your account could not be found.' }
    await setAuthToken(pairingTokenKey(code), encodePairingGrant({ u: session.user.id, v: issuer.sessionVersion, t: Date.now() }), PAIRING_CODE_TTL_MS)
    const qrDataUrl = await QRCode.toDataURL(JSON.stringify({ v: MOBILE_API_VERSION, url, code }), { width: 280 })
    await logActivity({
      entityType: 'USER', entityId: session.user.id, action: 'mobile_pairing_code_created', tag: 'auth',
      description: 'Created a scanner pairing code', userId: session.user.id,
    })
    return { ok: true, code, qrDataUrl, expiresAt: new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString() }
  } catch (error) {
    const failure = freshFailure(error)
    if (failure) return failure
    throw error
  }
}

export async function listMobileDevices(): Promise<
  { id: string; name: string; pairedBy: string; lastSeenAt: string | null; revokedAt: string | null; requirePin: boolean; expiry: PairingAgeState; idle: boolean }[]
> {
  await requireAdmin()
  const devices = await db.mobileDevice.findMany({
    orderBy: [{ revokedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
    select: { id: true, name: true, createdAt: true, lastSeenAt: true, revokedAt: true, requirePin: true, user: { select: { name: true } } },
  })
  const now = new Date()
  return devices.map((device) => ({
    id: device.id,
    name: device.name,
    pairedBy: device.user.name,
    lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
    revokedAt: device.revokedAt?.toISOString() ?? null,
    requirePin: device.requirePin,
    expiry: pairingAgeState(device, now),
    idle: isPairingIdle(device, now),
  }))
}

/** Revoke a scanner: its next request is 401, and any operator session on it ends. Revoking twice is a no-op. */
export async function revokeMobileDevice(id: string): Promise<{ ok: boolean } | FreshAuthFailure> {
  try {
    const session = await requireFreshAdmin()
    const device = await db.mobileDevice.findUnique({ where: { id }, select: { id: true, name: true, revokedAt: true } })
    if (!device) return { ok: false }
    if (!device.revokedAt) {
      // The push address and everything queued for it go with the pairing.
      await db.$transaction([
        db.mobileDevice.update({
          where: { id },
          data: { revokedAt: new Date(), operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null, pushFid: null },
        }),
        db.pushDelivery.deleteMany({ where: { deviceId: id, status: 'PENDING' } }),
        db.mobileDevicePushType.deleteMany({ where: { deviceId: id } }),
      ])
      await logActivity({
        entityType: 'USER', entityId: session.user.id, action: 'mobile_device_revoked', tag: 'auth',
        description: `Revoked scanner ${device.name}`, metadata: { deviceId: device.id }, userId: session.user.id,
      })
    }
    revalidatePath('/settings/devices')
    return { ok: true }
  } catch (error) {
    const failure = freshFailure(error)
    if (failure) return failure
    throw error
  }
}

/**
 * Turn "Ask for a PIN" on or off for one scanner; it applies from the scanner's next request. Any change also ends the
 * operator session on it, so nothing signed in beforehand survives into the new setting. Setting the current value is a no-op.
 */
export async function setMobileDeviceRequirePin(id: string, requirePin: boolean): Promise<{ ok: boolean } | FreshAuthFailure> {
  try {
    const session = await requireFreshAdmin()
    if (typeof id !== 'string' || typeof requirePin !== 'boolean') return { ok: false }
    const device = await db.mobileDevice.findUnique({ where: { id }, select: { id: true, name: true, revokedAt: true, requirePin: true } })
    if (!device || device.revokedAt) return { ok: false }
    // Conditional on the old value, so of two identical concurrent changes only one is applied and logged.
    const changed = await db.mobileDevice.updateMany({
      where: { id, revokedAt: null, requirePin: !requirePin },
      data: { requirePin, operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null },
    })
    if (changed.count > 0) {
      await logActivity({
        entityType: 'USER', entityId: session.user.id, action: 'mobile_device_require_pin_changed', tag: 'auth',
        level: requirePin ? 'INFO' : 'WARNING',
        description: `Turned "Ask for a PIN" ${requirePin ? 'on' : 'off'} for scanner ${device.name}`,
        metadata: { deviceId: device.id, deviceName: device.name, requirePin: { from: !requirePin, to: requirePin } },
        userId: session.user.id,
      })
    }
    revalidatePath('/settings/devices')
    return { ok: true }
  } catch (error) {
    const failure = freshFailure(error)
    if (failure) return failure
    throw error
  }
}

/** Whether the caller's own scanner PIN is locked, for the pages where they set it. */
export async function isOwnMobilePinLocked(): Promise<boolean> {
  const session = await requirePermission('internal')
  const user = await db.user.findUnique({ where: { id: session.user.id }, select: { mobilePinFailures: true } })
  return isMobilePinLocked(user?.mobilePinFailures ?? 0)
}

/**
 * Set the caller's own scanner PIN (the one a scanner paired by them accepts). Only the caller's row is touched, and any
 * operator session on a scanner under the old PIN ends. Never logs the PIN.
 */
export async function setMobilePin(pin: string): Promise<{ ok: boolean; message?: string } | FreshAuthFailure> {
  try {
    const session = await requireFreshPermission('internal')
    const problem = validateMobilePin(pin)
    if (problem) return { ok: false, message: problem }
    const mobilePinHash = await bcrypt.hash(pin, 12)
    await db.$transaction([
      db.user.update({ where: { id: session.user.id }, data: { mobilePinHash, mobilePinFailures: 0 } }),
      db.mobileDevice.updateMany({
        where: { operatorUserId: session.user.id },
        data: { operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null },
      }),
    ])
    await logActivity({
      entityType: 'USER', entityId: session.user.id, action: 'mobile_pin_set', tag: 'auth',
      description: 'Set a scanner PIN', userId: session.user.id,
    })
    return { ok: true }
  } catch (error) {
    const failure = freshFailure(error)
    if (failure) return failure
    throw error
  }
}

/** The notification settings on Settings > Scanners. Says whether the sending key is configured, never the key. */
export async function getMobilePushSettings(): Promise<{ enabled: boolean; titlePrefix: string; keyConfigured: boolean; keyMessage: string }> {
  await requireAdmin()
  const rows = await db.setting.findMany({ where: { key: { in: [PUSH_ENABLED_KEY, PUSH_TITLE_PREFIX_KEY] } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value ?? ''
  const { state } = readServiceAccount()
  return {
    enabled: value(PUSH_ENABLED_KEY) === 'true',
    titlePrefix: value(PUSH_TITLE_PREFIX_KEY),
    keyConfigured: state === 'ok',
    keyMessage: SERVICE_ACCOUNT_MESSAGES[state],
  }
}

/** Turning it off also forgets the baseline and the queue, so that nothing from the off time is ever sent. */
export async function setMobilePushSettings(input: { enabled: boolean; titlePrefix: string }): Promise<{ ok: boolean; message?: string } | FreshAuthFailure> {
  try {
    const session = await requireFreshAdmin()
    if (typeof input?.enabled !== 'boolean' || typeof input.titlePrefix !== 'string') return { ok: false, message: 'Those settings are not valid.' }
    const titlePrefix = input.titlePrefix.trim()
    if (titlePrefix.length > PUSH_TITLE_PREFIX_MAX_LENGTH) return { ok: false, message: `The title prefix is at most ${PUSH_TITLE_PREFIX_MAX_LENGTH} characters.` }
    await db.$transaction(async (tx) => {
      for (const [key, value] of [[PUSH_ENABLED_KEY, String(input.enabled)], [PUSH_TITLE_PREFIX_KEY, titlePrefix]] as const) {
        await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
      }
      if (!input.enabled) await forgetPushState(tx)
    })
    await logActivity({
      entityType: 'USER', entityId: session.user.id, action: 'mobile_push_settings_changed', tag: 'auth',
      description: `Scanner notifications ${input.enabled ? 'on' : 'off'}`,
      metadata: { enabled: input.enabled, titlePrefix }, userId: session.user.id,
    })
    revalidatePath('/settings/devices')
    return { ok: true }
  } catch (error) {
    const failure = freshFailure(error)
    if (failure) return failure
    throw error
  }
}
