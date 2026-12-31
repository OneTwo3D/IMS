/**
 * The operator alert for stock differences between IMS and Mintsoft.
 *
 * The stock sync hands over every difference of a run it is about to complete. A SKU is alerted when it has differed on two consecutive
 * completed runs and it is new or its difference has grown since it was last alerted. What was alerted is stored in `wms_stock_alert_states` IN
 * THE SAME TRANSACTION as the in-app notifications, the email_outbox rows and the run's completion, so a sighting or an alert exists exactly
 * when the run completed: a failed run, a lost lease, a restart or a rolled-back write neither loses nor repeats one. Delivery of the email (and
 * its retries) is the outbox's job.
 */

import { randomUUID } from 'node:crypto'

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { escapeHtml } from '@/lib/email-template'
import { formatDateTime } from '@/lib/format-datetime'
import { hasMintsoftThresholdBreach, parseMintsoftThresholds } from '@/lib/connectors/mintsoft/sync/stock-sync-helpers'

export const STOCK_ALERT_EMAIL_KIND = 'WMS_STOCK_ALERT'
export const STOCK_ALERT_EMAIL_REFERENCE_TYPE = 'WmsStockAlert'
/** A difference that a despatch or receipt in flight explains is held back this long; after that it is alerted anyway. */
export const STOCK_ALERT_TIMING_GRACE_MS = 24 * 60 * 60_000
const REQUIRED_CONSECUTIVE_RUNS = 2
const IN_APP_MAX_LINES = 30
const MAX_ORDERS_PER_SKU = 10
/** Order statuses whose allocations no longer reserve stock (the same set the in-flight despatch check uses). */
const CLOSED_ORDER_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'] as const

export type StockDifference = {
  productId: string | null
  sku: string
  name: string | null
  /** Null when IMS has no product for the SKU. */
  imsQty: number | null
  wmsQty: number
  /** Why this may be only timing (despatch or receipt in flight), or null. */
  timing: string | null
}

export type StockAlertState = {
  subjectKey: string
  sku: string
  delta: number
  consecutiveRuns: number
  firstSeenAt: Date
  lastSeenAt: Date
  alertedDelta: number | null
  alertedAt: Date | null
}

export type DueStockAlert = StockDifference & {
  subjectKey: string
  delta: number
  firstSeenAt: Date
  previouslyAlertedDelta: number | null
}

const subjectKeyOf = (difference: Pick<StockDifference, 'productId' | 'sku'>) => difference.productId ?? `sku:${difference.sku}`
const round4 = (value: number) => Math.round(value * 10_000) / 10_000
export const stockDifferenceDelta = (difference: Pick<StockDifference, 'imsQty' | 'wmsQty'>) => round4(difference.wmsQty - (difference.imsQty ?? 0))
const signed = (value: number) => (value > 0 ? `+${value}` : String(value))

/**
 * Pure: the next state of every differing SKU, the states to drop, and what is due for an alert. `due` rows are NOT yet marked alerted: the
 * caller marks them only when it actually sends.
 */
export function planStockAlerts(input: {
  states: readonly StockAlertState[]
  differences: readonly StockDifference[]
  /** SKUs the run could not evaluate: their state is left as it was. */
  unevaluatedSkus: ReadonlySet<string>
  thresholds: unknown
  now: Date
  /** When the open discrepancy rows first saw a SKU, by subject key: a difference older than its alert state keeps its real date. */
  firstSeen?: ReadonlyMap<string, Date>
}): { next: StockAlertState[]; removeKeys: string[]; due: DueStockAlert[] } {
  const thresholds = parseMintsoftThresholds(input.thresholds as Parameters<typeof parseMintsoftThresholds>[0])
  const limited = thresholds.absoluteDelta != null || thresholds.percentDelta != null
  const previous = new Map(input.states.map((state) => [state.subjectKey, state]))
  const next: StockAlertState[] = []
  const due: DueStockAlert[] = []

  for (const difference of input.differences) {
    const delta = stockDifferenceDelta(difference)
    if (delta === 0) continue
    const subjectKey = subjectKeyOf(difference)
    const before = previous.get(subjectKey)
    // A difference that changed direction is a different difference.
    const continued = before && Math.sign(before.delta) === Math.sign(delta) ? before : null
    const state: StockAlertState = {
      subjectKey,
      sku: difference.sku,
      delta,
      consecutiveRuns: (continued?.consecutiveRuns ?? 0) + 1,
      firstSeenAt: continued?.firstSeenAt ?? (before ? input.now : input.firstSeen?.get(subjectKey) ?? input.now),
      lastSeenAt: input.now,
      alertedDelta: continued?.alertedDelta ?? null,
      alertedAt: continued?.alertedAt ?? null,
    }
    next.push(state)

    if (state.consecutiveRuns < REQUIRED_CONSECUTIVE_RUNS) continue
    if (state.alertedDelta != null && Math.abs(delta) <= Math.abs(state.alertedDelta)) continue
    if (difference.timing && input.now.getTime() - state.firstSeenAt.getTime() < STOCK_ALERT_TIMING_GRACE_MS) continue
    if (limited && !hasMintsoftThresholdBreach(difference.imsQty ?? 0, difference.wmsQty, thresholds)) continue
    due.push({ ...difference, subjectKey, delta, firstSeenAt: state.firstSeenAt, previouslyAlertedDelta: state.alertedDelta })
  }

  const kept = new Set(next.map((state) => state.subjectKey))
  const removeKeys = input.states
    .filter((state) => !kept.has(state.subjectKey) && !input.unevaluatedSkus.has(state.sku))
    .map((state) => state.subjectKey)

  // Largest difference first: the in-app text stops after a set number of lines.
  due.sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta) || left.sku.localeCompare(right.sku))
  return { next, removeKeys, due }
}

/**
 * SKUs whose difference is exactly the opposite of this one: possibly stock booked under the wrong SKU. A hint only.
 * Small quantities match by chance, so it is offered only between variants of one product, or when this SKU and one other are the ONLY two
 * of all the run's differences with that quantity, one short and one over.
 */
export function misBookingPartners(
  alert: DueStockAlert,
  differences: readonly StockDifference[],
  /** The parent product of each variant, by product id. */
  parentIds: ReadonlyMap<string, string> = new Map(),
): string[] {
  const others = differences.filter((other) => subjectKeyOf(other) !== alert.subjectKey)
  const opposite = others.filter((other) => stockDifferenceDelta(other) === -alert.delta)
  const parentId = alert.productId ? parentIds.get(alert.productId) : undefined
  const variants = parentId ? opposite.filter((other) => other.productId && parentIds.get(other.productId) === parentId) : []
  const onlyPair = opposite.length === 1 && !others.some((other) => stockDifferenceDelta(other) === alert.delta)
  return (variants.length > 0 ? variants : onlyPair ? opposite : []).map((other) => other.sku).slice(0, 3)
}

type AlertOrder = { orderNumber: string; qty: number }

export type StockAlertLine = DueStockAlert & { orders: AlertOrder[]; partners: string[] }

function describeOrders(orders: readonly AlertOrder[]): string {
  if (orders.length === 0) return 'none'
  const shown = orders.slice(0, MAX_ORDERS_PER_SKU).map((order) => `${order.orderNumber} x${order.qty}`).join(', ')
  return orders.length > MAX_ORDERS_PER_SKU ? `${shown}, and ${orders.length - MAX_ORDERS_PER_SKU} more` : shown
}

function describeHint(line: StockAlertLine): string | null {
  if (line.partners.length === 0) return null
  const own = `${line.sku} is ${line.delta < 0 ? 'short' : 'over'} by ${Math.abs(line.delta)}`
  return `Possible mis-booking: ${own} and ${line.partners.join(', ')} ${line.partners.length === 1 ? 'is' : 'are'} ${line.delta < 0 ? 'over' : 'short'} by the same quantity.`
}

export function renderStockAlert(warehouseCode: string, lines: readonly StockAlertLine[]): { title: string; message: string; subject: string; html: string } {
  const count = `${lines.length} SKU${lines.length === 1 ? '' : 's'}`
  const facts = (line: StockAlertLine) => ({
    name: line.name ?? 'Not in IMS',
    ims: line.imsQty == null ? 'not in IMS' : String(line.imsQty),
    change: line.previouslyAlertedDelta == null ? signed(line.delta) : `${signed(line.delta)} (was ${signed(line.previouslyAlertedDelta)})`,
    seen: formatDateTime(line.firstSeenAt, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    note: [line.timing, describeHint(line)].filter(Boolean).join(' '),
  })
  const text = lines.slice(0, IN_APP_MAX_LINES).map((line) => {
    const f = facts(line)
    return `${line.sku} ${f.name}: IMS ${f.ims}, Mintsoft ${line.wmsQty}, difference ${f.change}, first seen ${f.seen}, open orders: ${describeOrders(line.orders)}.${f.note ? ` ${f.note}` : ''}`
  })
  if (lines.length > IN_APP_MAX_LINES) text.push(`And ${lines.length - IN_APP_MAX_LINES} more: the email lists them all.`)
  const cell = (value: string) => `<td style="border:1px solid #ddd;padding:4px 8px;vertical-align:top">${escapeHtml(value)}</td>`
  const headings = ['SKU', 'Product', 'IMS', 'Mintsoft', 'Difference', 'First seen', 'Open orders reserving it', 'Note']
  const rows = lines.map((line) => {
    const f = facts(line)
    return `<tr>${[line.sku, f.name, f.ims, String(line.wmsQty), f.change, f.seen, describeOrders(line.orders), f.note].map(cell).join('')}</tr>`
  })
  return {
    title: `Stock difference at ${warehouseCode}: ${count} (IMS vs Mintsoft)`,
    message: text.join('\n'),
    subject: `Stock difference at ${warehouseCode}: ${count} between IMS and Mintsoft`,
    html: `<p>These stock differences at ${escapeHtml(warehouseCode)} are new or have grown. Difference is Mintsoft minus IMS. They are not repeated unless they grow.</p>`
      + `<table style="border-collapse:collapse;font-size:13px"><tr>${headings.map((heading) => `<th style="border:1px solid #ddd;padding:4px 8px;text-align:left">${heading}</th>`).join('')}</tr>${rows.join('')}</table>`,
  }
}

export type StockAlertResult = { alerted: number; notifiedUsers: number; emailsQueued: number }

/** Record this run's differences, send what is due and complete the run. Everything is one transaction. */
export async function recordStockDifferencesAndAlert(input: {
  warehouseId: string
  warehouseCode: string
  reportRecipients: readonly string[]
  thresholds: unknown
  differences: readonly StockDifference[]
  unevaluatedSkus: ReadonlySet<string>
  now?: Date
  /** Marks the run completed, as the last write of the same transaction. Throwing rolls the alert back with it. */
  completeRun: (tx: Prisma.TransactionClient, result: StockAlertResult) => Promise<void>
}): Promise<StockAlertResult> {
  const connector = 'mintsoft'
  const now = input.now ?? new Date()
  const recipients = Array.from(new Set(input.reportRecipients.map((recipient) => recipient.trim().toLowerCase()).filter(Boolean)))

  const record = async (tx: Prisma.TransactionClient): Promise<StockAlertResult> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wms-stock-alert:${input.warehouseId}`}))`
    const rows = await tx.wmsStockAlertState.findMany({ where: { connector, warehouseId: input.warehouseId } })
    const openRows = await tx.wmsStockDiscrepancy.findMany({
      where: { connector, warehouseId: input.warehouseId, status: 'OPEN' },
      select: { productId: true, sku: true, firstSeenAt: true },
      orderBy: { firstSeenAt: 'desc' },
    })
    // Newest first, so the oldest row of a SKU is the one that stays in the map.
    const firstSeen = new Map(openRows.map((row) => [subjectKeyOf({ productId: row.productId, sku: row.sku ?? '' }), row.firstSeenAt]))
    const plan = planStockAlerts({
      firstSeen,
      states: rows.map((row) => ({
        subjectKey: row.subjectKey,
        sku: row.sku,
        delta: Number(row.delta),
        consecutiveRuns: row.consecutiveRuns,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        alertedDelta: row.alertedDelta == null ? null : Number(row.alertedDelta),
        alertedAt: row.alertedAt,
      })),
      differences: input.differences,
      unevaluatedSkus: input.unevaluatedSkus,
      thresholds: input.thresholds,
      now,
    })
    // With nobody to tell, nothing is marked alerted: the first run after recipients are added sends it.
    const sending = recipients.length > 0 ? plan.due : []
    const sendingKeys = new Set(sending.map((alert) => alert.subjectKey))

    if (plan.removeKeys.length > 0) {
      await tx.wmsStockAlertState.deleteMany({ where: { connector, warehouseId: input.warehouseId, subjectKey: { in: plan.removeKeys } } })
    }
    for (const state of plan.next) {
      const data = sendingKeys.has(state.subjectKey) ? { ...state, alertedDelta: state.delta, alertedAt: now } : state
      await tx.wmsStockAlertState.upsert({
        where: { connector_warehouseId_subjectKey: { connector, warehouseId: input.warehouseId, subjectKey: state.subjectKey } },
        create: { connector, warehouseId: input.warehouseId, ...data },
        update: data,
      })
    }
    if (sending.length === 0) return { alerted: 0, notifiedUsers: 0, emailsQueued: 0 }

    const productIds = sending.flatMap((alert) => (alert.productId ? [alert.productId] : []))
    const allocations = productIds.length > 0
      ? await tx.orderAllocation.findMany({
          where: { productId: { in: productIds }, warehouseId: input.warehouseId, order: { status: { notIn: [...CLOSED_ORDER_STATUSES] } } },
          select: { productId: true, qty: true, order: { select: { id: true, orderNumber: true } } },
        })
      : []
    const orders = new Map<string, Map<string, AlertOrder>>()
    for (const allocation of allocations) {
      const forProduct = orders.get(allocation.productId) ?? new Map<string, AlertOrder>()
      orders.set(allocation.productId, forProduct)
      const order = forProduct.get(allocation.order.id) ?? { orderNumber: allocation.order.orderNumber ?? allocation.order.id, qty: 0 }
      order.qty = round4(order.qty + Number(allocation.qty))
      forProduct.set(allocation.order.id, order)
    }
    // Every difference of the run, not only those being sent: a partner or a rival match may have been alerted earlier or not be due yet.
    const variantRows = await tx.product.findMany({
      where: { id: { in: input.differences.flatMap((difference) => (difference.productId ? [difference.productId] : [])) }, parentId: { not: null } },
      select: { id: true, parentId: true },
    })
    const parentIds = new Map(variantRows.map((row) => [row.id, row.parentId!]))
    const lines: StockAlertLine[] = sending.map((alert) => ({
      ...alert,
      orders: Array.from((alert.productId ? orders.get(alert.productId) : undefined)?.values() ?? []),
      partners: misBookingPartners(alert, input.differences, parentIds),
    }))
    const rendered = renderStockAlert(input.warehouseCode, lines)

    const users = await tx.user.findMany({ where: { email: { in: recipients, mode: 'insensitive' } }, select: { id: true } })
    for (const user of users) {
      await tx.notification.create({
        data: { userId: user.id, type: 'warning', title: rendered.title, message: rendered.message, actionUrl: '/sync?connector=mintsoft&show=stock-discrepancies' },
      })
    }
    // Staff mail through the outbox (retries, attempt history). Keys are per batch and address, so no row can be queued twice.
    const batchId = randomUUID()
    for (const email of recipients) {
      const reference = `${batchId}:${email}`
      await tx.emailOutbox.create({
        data: {
          kind: STOCK_ALERT_EMAIL_KIND,
          toEmail: email,
          subject: rendered.subject,
          html: rendered.html,
          referenceType: STOCK_ALERT_EMAIL_REFERENCE_TYPE,
          referenceId: reference,
          dispatchKey: `wms-stock-alert:${reference}`,
        },
      })
    }
    return { alerted: sending.length, notifiedUsers: users.length, emailsQueued: recipients.length }
  }

  return db.$transaction(async (tx) => {
    const result = await record(tx)
    await input.completeRun(tx, result)
    return result
  }, { maxWait: 5000, timeout: 60_000 })
}
