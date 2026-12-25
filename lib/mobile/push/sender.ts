/**
 * THE SENDER: drains push_deliveries through FCM.
 *
 * A row is claimed with a per-claim token and every terminal write names it (as lib/email-outbox.ts does). A pass that dies
 * between sending and recording leaves the row PENDING under its claim; it is taken again after PUSH_CLAIM_STALE_MS and sent
 * a second time, which the app shows once because the event id is the same. Losing it would be worse.
 */
import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { isDevicePairingLive } from '@/lib/mobile/device-auth'
import { bellNotificationWhere } from '@/lib/notification-bell'
import { sendPushMessage, type PushSendResult } from '@/lib/mobile/push/fcm'
import { pushData } from '@/lib/mobile/push/message'
import { PAIRING_PUSH_LIFETIME_MS, PAIRING_PUSH_TYPE, pairingWarning } from '@/lib/mobile/push/pairing-warning'
import { readServiceAccount, SERVICE_ACCOUNT_MESSAGES } from '@/lib/mobile/push/service-account'
import { isPushSwitchedOn, pushTitlePrefix, PUSH_CONFIG_WARNED_KEY } from '@/lib/mobile/push/settings'
import { mayReceivePushType, pushType } from '@/lib/mobile/push/types'

export const PUSH_EXPIRY_MS = 6 * 60 * 60_000
export const PUSH_CLAIM_STALE_MS = 2 * 60_000
const BATCH = 100
/** No new message is started after this long, so a slow Google cannot stretch a pass without end. */
const PASS_BUDGET_MS = 45_000
const MAX_CONSECUTIVE_RETRIES = 3
const BACKOFF_BASE_MS = 30_000
const BACKOFF_MAX_MS = 15 * 60_000

export type PushSendPassResult = {
  sent: number
  retried: number
  failed: number
  expired: number
  cancelled: number
  unregistered: number
  /** Set when nothing can be sent because of the sending key: a plain text, without any part of it. */
  configProblem?: string
}

export function retryDelayMs(attempts: number, retryAfterMs: number | null): number {
  const backoff = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS)
  return Math.max(backoff, retryAfterMs ?? 0)
}

async function warnAboutConfiguration(problem: string): Promise<void> {
  const { count } = await db.setting.createMany({ data: [{ key: PUSH_CONFIG_WARNED_KEY, value: new Date().toISOString() }], skipDuplicates: true })
  if (count === 0) return
  await logActivity({
    entityType: 'SYSTEM', tag: 'system', action: 'mobile_push_configuration_refused', level: 'WARNING',
    description: `Scanner notifications are not being sent. ${problem}`,
    resolveUser: false,
  })
}

/** Google no longer knows the installation: forget its id, if the device has not sent a new one meanwhile. */
export async function forgetUnregisteredFid(deviceId: string, fid: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.mobileDevice.updateMany({ where: { id: deviceId, pushFid: fid }, data: { pushFid: null } })
    if (count === 0) return false
    await tx.pushDelivery.updateMany({
      where: { deviceId, status: 'PENDING' },
      data: { status: 'FAILED', lastError: 'UNREGISTERED', claimToken: null, claimedAt: null },
    })
    return true
  })
}

const DELIVERY_SELECT = {
  id: true,
  attempts: true,
  event: true,
  device: {
    select: {
      id: true,
      userId: true,
      pushFid: true,
      revokedAt: true,
      createdAt: true,
      lastSeenAt: true,
      pairedSessionVersion: true,
      pushTypes: { select: { type: true } },
      user: { select: { active: true, role: true, sessionVersion: true, forceLogoutAt: true } },
    },
  },
} as const

/** Everything that may have changed between queueing and now. Null: do not send. */
async function sendable(deliveryId: string, now: Date) {
  const delivery = await db.pushDelivery.findUnique({ where: { id: deliveryId }, select: DELIVERY_SELECT })
  if (!delivery) return null
  const { device, event } = delivery
  if (!(await isPushSwitchedOn())) return null
  if (!device.pushFid || !isDevicePairingLive(device, now)) return null
  let endsAt: number | null = null
  if (event.type === PAIRING_PUSH_TYPE.id) {
    // Still the warning due now: a scanner used since it was queued is no longer about to expire.
    const warning = pairingWarning(device, now)
    if (warning?.sourceKey !== event.sourceKey || !device.pushTypes.some((t) => mayReceivePushType(device.user.role, t.type))) return null
    endsAt = warning.endsAt.getTime()
  } else if (!device.pushTypes.some((t) => t.type === event.type) || !mayReceivePushType(device.user.role, event.type)) return null
  if (event.type === 'OPEN_ACTION') {
    const onBell = await db.notification.count({ where: { id: event.sourceKey, ...bellNotificationWhere(device.userId) } })
    if (onBell === 0) return null
  }
  const expiresAt = endsAt === null
    ? event.occurredAt.getTime() + PUSH_EXPIRY_MS
    : Math.min(event.occurredAt.getTime() + PAIRING_PUSH_LIFETIME_MS, endsAt)
  return { delivery, fid: device.pushFid, expiresAt }
}

export async function runPushSender(options: { now?: Date; budgetMs?: number } = {}): Promise<PushSendPassResult> {
  const now = options.now ?? new Date()
  const result: PushSendPassResult = { sent: 0, retried: 0, failed: 0, expired: 0, cancelled: 0, unregistered: 0 }
  const expired = await db.pushDelivery.updateMany({
    where: {
      status: 'PENDING',
      OR: [
        { event: { type: { not: PAIRING_PUSH_TYPE.id }, occurredAt: { lte: new Date(now.getTime() - PUSH_EXPIRY_MS) } } },
        { event: { type: PAIRING_PUSH_TYPE.id, occurredAt: { lte: new Date(now.getTime() - PAIRING_PUSH_LIFETIME_MS) } } },
      ],
    },
    data: { status: 'EXPIRED', claimToken: null, claimedAt: null },
  })
  result.expired = expired.count

  const due = await db.pushDelivery.findMany({
    where: {
      status: 'PENDING',
      availableAt: { lte: now },
      OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(now.getTime() - PUSH_CLAIM_STALE_MS) } }],
    },
    orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    take: BATCH,
    select: { id: true, claimToken: true },
  })
  if (due.length === 0) return result

  const key = readServiceAccount()
  if (key.state !== 'ok') {
    result.configProblem = SERVICE_ACCOUNT_MESSAGES[key.state]
    await warnAboutConfiguration(result.configProblem)
    return result
  }
  const prefix = await pushTitlePrefix()
  const startedAt = Date.now()
  let consecutiveRetries = 0

  for (const row of due) {
    if (Date.now() - startedAt > (options.budgetMs ?? PASS_BUDGET_MS)) break
    const claim = randomUUID()
    const claimed = await db.pushDelivery.updateMany({
      where: { id: row.id, status: 'PENDING', claimToken: row.claimToken },
      data: { claimToken: claim, claimedAt: new Date(), attempts: { increment: 1 } },
    })
    if (claimed.count === 0) continue
    /** The terminal write of this claim: it changes nothing once the row has been taken or ended by someone else. */
    const settle = (data: { status?: string; availableAt?: Date; sentAt?: Date; lastError?: string | null }) =>
      db.pushDelivery.updateMany({ where: { id: row.id, status: 'PENDING', claimToken: claim }, data: { ...data, claimToken: null, claimedAt: null } })

    const current = await sendable(row.id, now)
    if (!current) {
      await settle({ status: 'CANCELLED' })
      result.cancelled++
      continue
    }
    const { delivery, fid, expiresAt } = current
    const event = delivery.event
    const ttlSeconds = (expiresAt - now.getTime()) / 1000
    const outcome: PushSendResult = await sendPushMessage(key.account, fid, pushData({
      event: event.id,
      deviceId: delivery.device.id,
      type: event.type,
      typeName: event.type === PAIRING_PUSH_TYPE.id ? PAIRING_PUSH_TYPE.name : pushType(event.type)?.name ?? event.type,
      title: event.title,
      body: event.body,
      path: event.path,
      po: event.po,
      at: event.occurredAt,
    }, prefix), ttlSeconds)

    if (outcome.kind === 'sent') {
      await settle({ status: 'SENT', sentAt: new Date(), lastError: null })
      await db.setting.deleteMany({ where: { key: PUSH_CONFIG_WARNED_KEY } })
      result.sent++
      consecutiveRetries = 0
      continue
    }
    if (outcome.kind === 'config') {
      // Kept until they expire. One warning, and no further attempts this pass.
      result.configProblem = `Google refused the sending key or project (${outcome.code}).`
      await settle({ availableAt: new Date(now.getTime() + 5 * 60_000), lastError: outcome.code })
      await warnAboutConfiguration(result.configProblem)
      break
    }
    if (outcome.kind === 'unregistered') {
      // An id replaced meanwhile: this delivery stays queued and goes to the new one.
      if (await forgetUnregisteredFid(delivery.device.id, fid)) result.unregistered++
      else await settle({ lastError: outcome.code })
      continue
    }
    if (outcome.kind === 'rejected') {
      await settle({ status: 'FAILED', lastError: outcome.code })
      result.failed++
      continue
    }
    await settle({ availableAt: new Date(now.getTime() + retryDelayMs(delivery.attempts, outcome.retryAfterMs)), lastError: outcome.code })
    result.retried++
    consecutiveRetries++
    if (outcome.rateLimited || consecutiveRetries >= MAX_CONSECUTIVE_RETRIES) break
  }
  return result
}
