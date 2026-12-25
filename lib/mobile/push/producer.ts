/**
 * THE PRODUCER: a scan of current state, not hooks in the writers.
 *
 * Order and ASN statuses have many writers, some inside other transactions. So each pass asks the database which things match
 * now and have no push_events row, and the unique (type, sourceKey) makes each happen once. The first pass after push is
 * switched on records every current match as suppressed (the baseline), so nothing from before is ever sent. While push is
 * off the pass only forgets that the baseline was taken and cancels what was still queued.
 *
 * The pairing warning (pairing-warning.ts) is the exception: it is for one scanner, needs no type switched on for itself and
 * is not part of the baseline, as it is about what is still to come.
 */
import { db } from '@/lib/db'
import type { Prisma } from '@/app/generated/prisma/client'
import { isDevicePairingLive } from '@/lib/mobile/device-auth'
import { bellNotificationWhere } from '@/lib/notification-bell'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { formatDateTime } from '@/lib/format-datetime'
import { clipTitle, orderLabel, orderValueText, purchaseOrderLabel, safePath } from '@/lib/mobile/push/content'
import { PAIRING_PUSH_TYPE, pairingWarning, pairingWarningText } from '@/lib/mobile/push/pairing-warning'
import { isPushSwitchedOn, PUSH_BASELINE_KEY } from '@/lib/mobile/push/settings'
import { mayReceivePushType, type PushTypeId } from '@/lib/mobile/push/types'

/** Storefront orders older than this when first seen are historical imports, not new work. */
export const HISTORICAL_ORDER_AGE_MS = 7 * 24 * 60 * 60_000
/** Per source and pass, outside the baseline. What is left is picked up by the next pass. */
const PASS_LIMIT = 500
const CHUNK = 1000

type Tx = Prisma.TransactionClient

type Candidate = {
  type: PushTypeId
  sourceKey: string
  title: string
  body?: string
  path: string | null
  occurredAt: Date
  userId?: string | null
  suppressed?: boolean
}

export type ProducerResult =
  | { enabled: false }
  | { enabled: true; baseline: boolean; events: number; queued: number }

async function newOrders(tx: Tx, now: Date, limit: number | null): Promise<Candidate[]> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT s."id" FROM "sales_orders" s
     WHERE s."status" IN ('PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING')
       AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'NEW_ORDER' AND e."source_key" = s."id")
     ORDER BY s."createdAt" DESC
     LIMIT ${limit}::bigint`
  if (rows.length === 0) return []
  const orders = await tx.salesOrder.findMany({
    where: { id: { in: rows.map((row) => row.id) } },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      externalCreatedAt: true,
      createdAt: true,
      currency: true,
      totalForeign: true,
      outsideImsFulfilmentAt: true,
      shoppingLinks: { where: { handLinked: false }, select: { id: true }, take: 1 },
    },
  })
  const currencies = await tx.currency.findMany({ where: { code: { in: [...new Set(orders.map((o) => o.currency))] } }, select: { code: true, symbol: true } })
  const symbols = new Map(currencies.map((c) => [c.code, c.symbol]))
  return orders.map((order) => {
    const fromStorefront = order.externalCreatedAt !== null || order.shoppingLinks.length > 0
    const orderedAt = order.externalCreatedAt ?? order.createdAt
    return {
      type: 'NEW_ORDER' as const,
      sourceKey: order.id,
      title: `New order ${orderLabel(order, fromStorefront)}`,
      body: orderValueText(order.totalForeign, symbols.get(order.currency) ?? order.currency),
      path: `/sales/${order.id}`,
      occurredAt: now,
      // Despatched or refunded before IMS first saw it: not work, whatever its age.
      suppressed: order.outsideImsFulfilmentAt !== null || (fromStorefront && orderedAt.getTime() < now.getTime() - HISTORICAL_ORDER_AGE_MS),
    }
  })
}

async function openActions(tx: Tx, limit: number | null): Promise<Candidate[]> {
  const rows = await tx.$queryRaw<Array<{ id: string; userId: string | null; title: string; actionUrl: string | null; createdAt: Date }>>`
    SELECT n."id", n."userId", n."title", n."actionUrl", n."createdAt" FROM "notifications" n
     WHERE n."type" IN ('warning', 'error')
       AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'OPEN_ACTION' AND e."source_key" = n."id")
     ORDER BY n."createdAt" DESC
     LIMIT ${limit}::bigint`
  return rows.map((row) => ({
    type: 'OPEN_ACTION' as const,
    sourceKey: row.id,
    title: clipTitle(row.title),
    path: safePath(row.actionUrl),
    occurredAt: row.createdAt,
    userId: row.userId,
  }))
}

async function bookedIn(tx: Tx, now: Date, limit: number | null): Promise<Candidate[]> {
  // Purchase order ASNs only. Once ":complete" exists no ":part" follows. A partly booked ASN with no booked units yet
  // (a discrepancy status, say) is left until it has some.
  // BOOKED_IN counts only once closedAt is set: before that it is the warehouse's word and the receipt is not in the IMS yet
  // (lib/domain/wms/asn-awaiting-units.ts), and it can still turn out to be a part receipt.
  const rows = await tx.$queryRaw<Array<{ id: string; status: string; sourceType: string; sourceId: string; expected: Prisma.Decimal; booked: Prisma.Decimal }>>`
    SELECT a."id", a."status"::text AS "status", a."sourceType"::text AS "sourceType", a."sourceId",
           COALESCE(SUM(l."expectedQty"), 0) AS "expected", COALESCE(SUM(l."lastProcessedReceivedQty"), 0) AS "booked"
      FROM "wms_asn_maps" a
      LEFT JOIN "wms_asn_line_maps" l ON l."asnMapId" = a."id"
     WHERE a."sourceType" IN ('PURCHASE_ORDER', 'PURCHASE_ORDER_LINE')
       AND ((a."status" = 'BOOKED_IN' AND a."closedAt" IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'PO_BOOKED_IN' AND e."source_key" = a."id" || ':complete'))
         OR (a."status" = 'PARTIALLY_BOOKED_IN'
             AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'PO_BOOKED_IN' AND e."source_key" IN (a."id" || ':part', a."id" || ':complete'))))
     GROUP BY a."id"
    HAVING a."status" = 'BOOKED_IN' OR COALESCE(SUM(l."lastProcessedReceivedQty"), 0) > 0
     ORDER BY a."updatedAt" DESC
     LIMIT ${limit}::bigint`
  if (rows.length === 0) return []
  const lineIds = rows.filter((r) => r.sourceType === 'PURCHASE_ORDER_LINE').map((r) => r.sourceId)
  const lines = lineIds.length ? await tx.purchaseOrderLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, poId: true } }) : []
  const poOfLine = new Map(lines.map((line) => [line.id, line.poId]))
  const poOf = (row: (typeof rows)[number]) => (row.sourceType === 'PURCHASE_ORDER' ? row.sourceId : poOfLine.get(row.sourceId))
  const orders = await tx.purchaseOrder.findMany({
    where: { id: { in: rows.map(poOf).filter((id): id is string => Boolean(id)) } },
    select: { id: true, reference: true },
  })
  const references = new Map(orders.map((po) => [po.id, po.reference]))
  return rows.flatMap((row) => {
    const poId = poOf(row)
    const reference = poId ? references.get(poId) : undefined
    if (!reference) return []
    const complete = row.status === 'BOOKED_IN'
    return [{
      type: 'PO_BOOKED_IN' as const,
      sourceKey: `${row.id}:${complete ? 'complete' : 'part'}`,
      title: `${purchaseOrderLabel(reference)}: ${complete ? 'all booked in' : `${row.booked.toString()} of ${row.expected.toString()} booked in`}`,
      // No `po`: these are booked in at the 3PL and cannot be received on a scanner.
      path: `/purchase-orders/${poId}`,
      occurredAt: now,
    }]
  })
}

/**
 * A submission is recorded by the withdrawal sync as withdrawalHoldGeneration > 0 (approval alone never raises it). The
 * storefront's request id is recorded only when the outcome writer is on; without it the order counts as one request.
 */
async function returnRequests(tx: Tx, now: Date, limit: number | null): Promise<Candidate[]> {
  const rows = await tx.$queryRaw<Array<{ id: string; orderNumber: string | null; externalOrderNumber: string | null; requestId: string | null; adopted: boolean }>>`
    SELECT s."id", s."orderNumber", s."externalOrderNumber", s."withdrawalRequestId" AS "requestId",
           -- The id of a request already announced without one has just been recorded: the same request.
           (s."withdrawalRequestId" IS NOT NULL
              AND EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'RETURN_REQUEST' AND e."source_key" = s."id" || ':u')
              AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'RETURN_REQUEST' AND e."source_key" LIKE s."id" || ':r%')) AS "adopted"
      FROM "sales_orders" s
     WHERE s."withdrawalHoldGeneration" > 0
       AND NOT EXISTS (SELECT 1 FROM "push_events" e WHERE e."type" = 'RETURN_REQUEST'
                        AND e."source_key" = s."id" || COALESCE(':r' || s."withdrawalRequestId", ':u'))
     ORDER BY s."createdAt" DESC
     LIMIT ${limit}::bigint`
  return rows.map((row) => ({
    type: 'RETURN_REQUEST' as const,
    sourceKey: `${row.id}${row.requestId ? `:r${row.requestId}` : ':u'}`,
    title: `Return request, order ${orderLabel(row, true)}`,
    path: `/sales/${row.id}`,
    occurredAt: now,
    suppressed: row.adopted,
  }))
}

type InsertedEvent = { id: string; type: string; sourceKey: string; occurredAt: Date; suppressed: boolean }

/** One delivery per event for each scanner that had the type on when it happened and whose paired user may see it. */
async function queueDeliveries(tx: Tx, events: InsertedEvent[], now: Date): Promise<number> {
  if (events.length === 0) return 0
  const devices = await tx.mobileDevice.findMany({
    where: { revokedAt: null, pushFid: { not: null }, pushTypes: { some: {} } },
    select: {
      id: true,
      userId: true,
      revokedAt: true,
      createdAt: true,
      lastSeenAt: true,
      pairedSessionVersion: true,
      pushTypes: { select: { type: true, enabledAt: true } },
      user: { select: { active: true, role: true, sessionVersion: true, forceLogoutAt: true } },
    },
  })
  const rows: Array<{ eventId: string; deviceId: string }> = []
  const actionIds = events.filter((event) => event.type === 'OPEN_ACTION').map((event) => event.sourceKey)
  for (const device of devices) {
    if (!isDevicePairingLive(device, now)) continue
    const since = new Map(device.pushTypes.filter((t) => mayReceivePushType(device.user.role, t.type)).map((t) => [t.type, t.enabledAt]))
    const onBell = since.has('OPEN_ACTION') && actionIds.length > 0
      ? new Set((await tx.notification.findMany({ where: { id: { in: actionIds }, ...bellNotificationWhere(device.userId) }, select: { id: true } })).map((n) => n.id))
      : new Set<string>()
    for (const event of events) {
      const enabledAt = since.get(event.type)
      if (!enabledAt || enabledAt.getTime() > event.occurredAt.getTime()) continue
      if (event.type === 'OPEN_ACTION' && !onBell.has(event.sourceKey)) continue
      rows.push({ eventId: event.id, deviceId: device.id })
    }
  }
  for (let i = 0; i < rows.length; i += CHUNK) await tx.pushDelivery.createMany({ data: rows.slice(i, i + CHUNK), skipDuplicates: true })
  return rows.length
}

/** Each scanner that can be sent something, and whose pairing is about to end, is told once (see pairingWarning). */
async function queuePairingWarnings(tx: Tx, now: Date, timeZone: string): Promise<number> {
  const devices = await tx.mobileDevice.findMany({
    where: { revokedAt: null, pushFid: { not: null }, pushTypes: { some: {} } },
    select: {
      id: true,
      revokedAt: true,
      createdAt: true,
      lastSeenAt: true,
      pairedSessionVersion: true,
      pushTypes: { select: { type: true } },
      user: { select: { active: true, role: true, sessionVersion: true, forceLogoutAt: true } },
    },
  })
  let queued = 0
  for (const device of devices) {
    const warning = pairingWarning(device, now)
    if (!warning || !isDevicePairingLive(device, now) || !device.pushTypes.some((t) => mayReceivePushType(device.user.role, t.type))) continue
    const endDate = formatDateTime(warning.endsAt, { day: 'numeric', month: 'short', year: 'numeric' }, timeZone)
    const [event] = await tx.pushEvent.createManyAndReturn({
      data: [{ type: PAIRING_PUSH_TYPE.id, sourceKey: warning.sourceKey, ...pairingWarningText(warning.limit, endDate), occurredAt: now }],
      skipDuplicates: true,
      select: { id: true },
    })
    if (!event) continue
    await tx.pushDelivery.create({ data: { eventId: event.id, deviceId: device.id } })
    queued++
  }
  return queued
}

/** Push is off: take the baseline afresh next time, and drop what was still waiting to be sent. */
export async function forgetPushState(client: Pick<Tx, 'setting' | 'pushDelivery'> = db): Promise<void> {
  await client.setting.deleteMany({ where: { key: PUSH_BASELINE_KEY } })
  await client.pushDelivery.updateMany({ where: { status: 'PENDING' }, data: { status: 'CANCELLED', claimToken: null, claimedAt: null } })
}

export async function runPushProducer(now: Date = new Date()): Promise<ProducerResult> {
  if (!(await isPushSwitchedOn())) {
    await forgetPushState()
    return { enabled: false }
  }
  const timeZone = await getDisplayTimeZone()
  return db.$transaction(async (tx) => {
    const baseline = !(await tx.setting.findUnique({ where: { key: PUSH_BASELINE_KEY } }))
    const limit = baseline ? null : PASS_LIMIT
    const candidates = [
      ...(await newOrders(tx, now, limit)),
      ...(await openActions(tx, limit)),
      ...(await bookedIn(tx, now, limit)),
      ...(await returnRequests(tx, now, limit)),
    ]
    let events = 0
    const toQueue: InsertedEvent[] = []
    for (let i = 0; i < candidates.length; i += CHUNK) {
      const inserted = await tx.pushEvent.createManyAndReturn({
        data: candidates.slice(i, i + CHUNK).map((c) => ({ ...c, body: c.body ?? '', userId: c.userId ?? null, suppressed: baseline || c.suppressed === true })),
        skipDuplicates: true,
        select: { id: true, type: true, sourceKey: true, occurredAt: true, suppressed: true },
      })
      events += inserted.length
      toQueue.push(...inserted.filter((event) => !event.suppressed))
    }
    const warned = await queuePairingWarnings(tx, now, timeZone)
    events += warned
    const queued = warned + await queueDeliveries(tx, toQueue, now)
    if (baseline) await tx.setting.create({ data: { key: PUSH_BASELINE_KEY, value: now.toISOString() } })
    return { enabled: true as const, baseline, events, queued }
  }, { maxWait: 10_000, timeout: 120_000 })
}
