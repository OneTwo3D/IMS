/** What a scanner sees and changes through /api/mobile/v1/push, and the test message. */
import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'
import { MobileApiError } from '@/lib/mobile/route'
import { sendPushMessage } from '@/lib/mobile/push/fcm'
import { pushData } from '@/lib/mobile/push/message'
import { readServiceAccount } from '@/lib/mobile/push/service-account'
import { forgetUnregisteredToken, PUSH_EXPIRY_MS } from '@/lib/mobile/push/sender'
import { isPushAvailable, pushTitlePrefix } from '@/lib/mobile/push/settings'
import { mayReceivePushType, PUSH_TYPES, pushType } from '@/lib/mobile/push/types'
import { PUSH_TOKEN_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { checkRateLimit } from '@/lib/security/rate-limit'

export const PUSH_TOKEN_MAX_LENGTH = 4096
export const PUSH_TEST_RATE_LIMIT = { max: 5, windowMs: 60_000 } as const
export const pushTestRateLimitKey = (deviceId: string) => `mobile-push-test:${deviceId}`

export type PushState = {
  hasToken: boolean
  types: { id: string; name: string; hint: string; on: boolean }[]
}

export type PushUpdate = { token?: string; on: [string, boolean][] }

const refused = (message: string) => new MobileApiError(422, 'refused', message)

export async function requirePushAvailable(): Promise<void> {
  if (!(await isPushAvailable())) throw refused('Notifications are not available from this IMS.')
}

/** The device with the CURRENT role of the person who paired it: what they may see, not what a PIN operator may. */
async function loadDevice(deviceId: string) {
  return db.mobileDevice.findUniqueOrThrow({
    where: { id: deviceId },
    select: { id: true, pushToken: true, user: { select: { role: true } }, pushTypes: { select: { type: true } } },
  })
}

export async function loadPushState(deviceId: string): Promise<PushState> {
  const device = await loadDevice(deviceId)
  const on = new Set(device.pushTypes.map((t) => t.type))
  return {
    hasToken: device.pushToken !== null,
    types: PUSH_TYPES.filter((type) => mayReceivePushType(device.user.role, type.id))
      .map(({ id, name, hint }) => ({ id, name, hint, on: on.has(id) })),
  }
}

/** Validates the body of PUT /push. Never echoes the token. */
export function parsePushUpdate(body: Record<string, unknown>): PushUpdate {
  const invalid = (message: string) => new MobileApiError(400, 'invalid', message)
  const { token, on } = body
  if (token !== undefined && (typeof token !== 'string' || !token || token.length > PUSH_TOKEN_MAX_LENGTH || !/^[\x21-\x7e]+$/.test(token))) {
    throw invalid('token is not valid.')
  }
  if (on !== undefined && (!on || typeof on !== 'object' || Array.isArray(on) || Object.values(on).some((v) => typeof v !== 'boolean'))) {
    throw invalid('on must map type ids to true or false.')
  }
  return { ...(typeof token === 'string' ? { token } : {}), on: Object.entries((on ?? {}) as Record<string, boolean>) }
}

/** Changes only what is named, so it can be repeated. An unknown or unseeable type changes nothing at all. */
export async function updatePush(deviceId: string, update: PushUpdate): Promise<PushState> {
  const device = await loadDevice(deviceId)
  for (const [type] of update.on) {
    if (!pushType(type) || !mayReceivePushType(device.user.role, type)) throw refused('This IMS has no such notification type for you.')
  }
  await db.$transaction(async (tx) => {
    if (update.token !== undefined) {
      // One device per token: the phone was paired again, so it moves here. Serialised per token.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PUSH_TOKEN_LOCK_NAMESPACE}::int4, hashtext(${update.token}))`
      const holders = await tx.mobileDevice.findMany({ where: { pushToken: update.token, id: { not: deviceId } }, select: { id: true } })
      if (holders.length > 0) {
        const ids = holders.map((h) => h.id)
        await tx.mobileDevice.updateMany({ where: { id: { in: ids } }, data: { pushToken: null } })
        await tx.pushDelivery.updateMany({ where: { deviceId: { in: ids }, status: 'PENDING' }, data: { status: 'CANCELLED', claimToken: null, claimedAt: null } })
      }
      await tx.mobileDevice.update({ where: { id: deviceId }, data: { pushToken: update.token } })
    }
    for (const [type, on] of update.on) {
      if (on) {
        // Already on keeps its time: a repeated PUT must not move "on since".
        await tx.mobileDevicePushType.createMany({ data: [{ deviceId, type }], skipDuplicates: true })
      } else {
        await tx.mobileDevicePushType.deleteMany({ where: { deviceId, type } })
        await tx.pushDelivery.updateMany({ where: { deviceId, status: 'PENDING', event: { type } }, data: { status: 'CANCELLED', claimToken: null, claimedAt: null } })
      }
    }
  })
  return loadPushState(deviceId)
}

const TEST_REFUSALS: Record<string, string> = {
  unregistered: 'Google no longer knows this scanner. Open the app again so that it registers, then retry.',
  rejected: 'Google did not accept the message',
  retry: 'Google could not take the message just now. Try again in a minute',
  config: 'Google refused the sending key of this IMS',
}

export async function sendTestPush(deviceId: string): Promise<{ sent: true }> {
  const limit = await checkRateLimit(pushTestRateLimitKey(deviceId), PUSH_TEST_RATE_LIMIT.max, PUSH_TEST_RATE_LIMIT.windowMs, { failClosed: true })
  if (!limit.allowed) throw new MobileApiError(429, 'rate_limited', 'Too many test messages. Try again in a minute.')
  const device = await loadDevice(deviceId)
  if (!device.pushToken) throw refused('This IMS has no address for this scanner yet. Switch a notification type on, then retry.')
  const key = readServiceAccount()
  if (key.state !== 'ok') throw refused('Notifications are not available from this IMS.')
  const result = await sendPushMessage(key.account, device.pushToken, pushData({
    event: `test-${randomUUID()}`,
    deviceId,
    type: 'TEST',
    typeName: 'Test',
    title: 'Test notification',
    body: 'Notifications from the IMS reach this scanner.',
    path: null,
    po: null,
    at: new Date(),
  }, await pushTitlePrefix()), PUSH_EXPIRY_MS / 1000)
  if (result.kind === 'sent') return { sent: true }
  if (result.kind === 'unregistered') await forgetUnregisteredToken(deviceId, device.pushToken)
  throw refused(result.kind === 'unregistered' ? TEST_REFUSALS.unregistered : `${TEST_REFUSALS[result.kind]} (${result.code}).`)
}
