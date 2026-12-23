import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { ensureCurrentReleaseNotification } from '@/lib/release-notifications'
import { hasPermission } from '@/lib/permissions'
import { bellNotificationWhere } from '@/lib/notification-bell'
import { announceNeedsAttentionThrottled } from '@/lib/domain/needs-attention/loader'

function jsonNoStore(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers)
  headers.set('Cache-Control', 'no-store')
  return NextResponse.json(body, { ...init, headers })
}

// GET — fetch notifications for current user (+ broadcasts with per-user read state, for internal roles)
export async function GET() {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session

  const userId = session.user.id!

  await ensureCurrentReleaseNotification()

  // Needs-attention bell: announces newly failed rows once each (deduped by a Setting claim) and is
  // throttled to one pass per minute per process. Internal users only; never breaks this response.
  const internal = hasPermission(session.user.role, 'internal')
  if (internal) await announceNeedsAttentionThrottled()

  // Load both user-owned and broadcast rows (latest 50).
  const rows = await db.notification.findMany({
    where: bellNotificationWhere(userId, { broadcasts: internal }),
    orderBy: { createdAt: 'desc' },
    take: 50,
  })

  // Find which of those rows are broadcasts and look up this user's receipts.
  const broadcastIds = rows.filter(r => r.userId === null).map(r => r.id)
  const receipts = broadcastIds.length
    ? await db.notificationReadReceipt.findMany({
        where: { userId, notificationId: { in: broadcastIds } },
        select: { notificationId: true },
      })
    : []
  const receiptSet = new Set(receipts.map(r => r.notificationId))

  // Compute per-user `read` — for broadcasts read = a receipt exists,
  // for user-owned rows use the row's own read flag.
  const notifications = rows.map(r =>
    r.userId === null ? { ...r, read: receiptSet.has(r.id) } : r,
  )

  // Unread count: all user-owned unread + broadcasts this user has not acknowledged.
  const [ownedUnread, broadcastUnread] = await Promise.all([
    db.notification.count({ where: { userId, read: false } }),
    internal ? db.notification.count({
      where: {
        userId: null,
        readReceipts: { none: { userId } },
      },
    }) : 0,
  ])
  const unreadCount = ownedUnread + broadcastUnread

  return jsonNoStore({ notifications, unreadCount })
}

// PATCH — mark notification(s) as read for the current user
export async function PATCH(req: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session

  const userId = session.user.id!
  const internal = hasPermission(session.user.role, 'internal')
  const body = await req.json()

  if (body.all === true) {
    // Mark every user-owned notification as read.
    await db.notification.updateMany({
      where: { userId, read: false },
      data: { read: true, readAt: new Date() },
    })
    // Insert a receipt for every broadcast that has no receipt yet.
    const broadcasts = internal
      ? await db.notification.findMany({
          where: { userId: null },
          select: { id: true },
        })
      : []
    if (broadcasts.length > 0) {
      await db.notificationReadReceipt.createMany({
        data: broadcasts.map(b => ({ notificationId: b.id, userId })),
        skipDuplicates: true,
      })
    }
    return jsonNoStore({ ok: true })
  }

  if (Array.isArray(body.ids) && body.ids.length > 0) {
    // Validate the requested IDs belong to this user or are broadcasts.
    const ids = body.ids.filter((x: unknown): x is string => typeof x === 'string')
    if (ids.length === 0) {
      return jsonNoStore({ error: 'Invalid ids' }, { status: 400 })
    }
    const rows = await db.notification.findMany({
      where: { id: { in: ids }, ...bellNotificationWhere(userId, { broadcasts: internal }) },
      select: { id: true, userId: true },
    })
    const ownedIds = rows.filter(r => r.userId === userId).map(r => r.id)
    const broadcastIds = rows.filter(r => r.userId === null).map(r => r.id)

    if (ownedIds.length > 0) {
      await db.notification.updateMany({
        where: { id: { in: ownedIds }, userId, read: false },
        data: { read: true, readAt: new Date() },
      })
    }
    if (broadcastIds.length > 0) {
      await db.notificationReadReceipt.createMany({
        data: broadcastIds.map(id => ({ notificationId: id, userId })),
        skipDuplicates: true,
      })
    }
    return jsonNoStore({ ok: true })
  }

  return jsonNoStore({ error: 'Provide { ids: [...] } or { all: true }' }, { status: 400 })
}
