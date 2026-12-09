/**
 * UNPAID WOOCOMMERCE ORDERS KEEP THEIR RESERVATION AT IMPORT, BUT NOT FOR EVER (owner ruling 2026-12-09), BEHIND `wc_release_unpaid_pending_reservations_enabled` (OFF).
 *
 * An order WooCommerce still holds as `pending` (unpaid) is imported held (PENDING_PAYMENT) and auto-allocated, so its stock is reserved before the customer has paid. That is kept. What this adds is the
 * other half of WooCommerce's own rule: WooCommerce holds stock for an unpaid order only for "Hold stock (minutes)" (option `woocommerce_hold_stock_minutes`) and then cancels it. Once that period has passed
 * and the order is STILL unpaid in WooCommerce, IMS gives its reservation back.
 *
 *   - THE PERIOD IS READ, NEVER WRITTEN: `GET /wc/v3/settings/products/woocommerce_hold_stock_minutes`, cached in the setting `wc_hold_stock_minutes_cache` and refreshed at most every
 *     `HOLD_STOCK_CACHE_TTL_MS`. A failed read keeps the last known value; a period that was never read, or that is blank / 0 (WooCommerce never holds or cancels), releases NOTHING.
 *   - EVERY RELEASE IS PROVEN AGAINST THE STORE FIRST, BY ORDER ID (read-only): the order must still be `pending` or `failed` there, with no paid time, and its own clock (the later of created and last
 *     modified, which is the one WooCommerce's cancel job uses) plus the period plus a grace must have passed. Paid / processing / on-hold / completed: nothing is done (the ordinary sync moves the order).
 *     Cancelled: nothing is done here either (the ordinary cancellation path releases it). An unreadable answer: nothing is done.
 *   - THE RELEASE IS THE DEALLOCATION SERVICE (`releaseOrderAllocationsForDeallocationInTx`), exactly as a manual deallocate, under the order lock, so reservations, pending shipment drafts and the allocation
 *     accounting follow the one path. The order is NOT cancelled. It goes back from ALLOCATED to PENDING_PAYMENT (the state it was imported in), which is what keeps the reallocation sweep and the backorder
 *     allocator (PROCESSING / ALLOCATED only) from reserving it again while it is unpaid. When the payment arrives the ordinary status sync moves it to PROCESSING and the reallocation sweep (and the payment
 *     pollers' own allocation call) reserve it again.
 *   - NOTHING IS WRITTEN TO WOOCOMMERCE, THE WAREHOUSE SYSTEM OR THE LEDGER. The storefront stock push is queued for the released products, as for any release.
 *
 * Runs from the wc-withdrawal-sweep cron (every 15 minutes), bounded per run and walking a durable keyset cursor so a stable set of orders the store still reports paid cannot starve the rest.
 */
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { Prisma } from '@/app/generated/prisma/client'
import { wcFetch } from '../api'
import { normaliseWcOrderStatus } from '../order-status-filter'
import { parseWcGmtInstant } from './pre-cutover-order-read'

export const WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING = 'wc_release_unpaid_pending_reservations_enabled'
/** JSON `{ minutes: number | null, readAt: ISO }`; `minutes` null = the store holds no stock for unpaid orders (blank / 0). */
export const WC_HOLD_STOCK_CACHE_SETTING = 'wc_hold_stock_minutes_cache'
const CURSOR_SETTING = 'wc_unpaid_release_cursor'

/** The period is re-read from the store at most this often (it is a setting an operator changes rarely). */
export const HOLD_STOCK_CACHE_TTL_MS = 3 * 60 * 60_000
/** Added to the store's period so the store's own cancel job (which runs on its own schedule) gets there first. */
export const UNPAID_RELEASE_GRACE_MS = 10 * 60_000
export const UNPAID_RELEASE_BATCH = 25
export const UNPAID_RELEASE_BUDGET_MS = 25_000
const RELEASE_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

/** The store statuses that mean "not paid yet"; anything else is somebody else's to move. */
const UNPAID_WC_STATUSES: ReadonlySet<string> = new Set(['pending', 'failed'])

export type HoldStockRead = { kind: 'minutes'; minutes: number } | { kind: 'none' } | { kind: 'unreadable' }

/** The store's answer for the setting: `{ id, value }`. Blank / "0" = never held; a positive whole number = minutes; anything else is unreadable (never guessed). */
export function parseHoldStockMinutes(data: unknown): HoldStockRead {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'unreadable' }
  const record = data as Record<string, unknown>
  if (record.id !== 'woocommerce_hold_stock_minutes' || !('value' in record)) return { kind: 'unreadable' }
  const value = record.value
  if (value === null || value === undefined) return { kind: 'none' }
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null
  if (text === null) return { kind: 'unreadable' }
  if (text === '') return { kind: 'none' }
  if (!/^\d{1,7}$/.test(text)) return { kind: 'unreadable' }
  const minutes = Number(text)
  return minutes > 0 ? { kind: 'minutes', minutes } : { kind: 'none' }
}

type WcRead = { data: unknown; error?: string }
export type UnpaidReleaseDeps = {
  fetch: (path: string) => Promise<WcRead>
  now: () => Date
}
const defaultDeps = (): UnpaidReleaseDeps => ({ fetch: (path) => wcFetch(path), now: () => new Date() })

type HoldCache = { minutes: number | null; readAt: Date }

async function readHoldCache(): Promise<HoldCache | null> {
  const row = await db.setting.findUnique({ where: { key: WC_HOLD_STOCK_CACHE_SETTING } })
  if (!row?.value) return null
  try {
    const parsed = JSON.parse(row.value) as { minutes?: unknown; readAt?: unknown }
    const readAt = typeof parsed.readAt === 'string' ? new Date(parsed.readAt) : null
    if (!readAt || Number.isNaN(readAt.getTime())) return null
    if (parsed.minutes === null) return { minutes: null, readAt }
    if (typeof parsed.minutes === 'number' && Number.isInteger(parsed.minutes) && parsed.minutes > 0) return { minutes: parsed.minutes, readAt }
    return null
  } catch {
    return null
  }
}

/**
 * The period to apply, in minutes: null when nothing may be released (never known, or the store holds no stock). Fresh cache is used as is; a stale cache is refreshed, and on a failed read the last known value
 * stays in force (the cache is not touched, so the next run tries again).
 */
export async function resolveHoldStockMinutes(deps: UnpaidReleaseDeps = defaultDeps()): Promise<{ minutes: number | null; source: 'cache' | 'store' | 'stale-cache' | 'unknown' }> {
  const now = deps.now()
  const cached = await readHoldCache()
  if (cached && now.getTime() - cached.readAt.getTime() < HOLD_STOCK_CACHE_TTL_MS) return { minutes: cached.minutes, source: 'cache' }
  let read: HoldStockRead = { kind: 'unreadable' }
  try {
    const answer = await deps.fetch('/settings/products/woocommerce_hold_stock_minutes')
    if (!answer.error) read = parseHoldStockMinutes(answer.data)
  } catch {
    read = { kind: 'unreadable' }
  }
  if (read.kind === 'unreadable') return cached ? { minutes: cached.minutes, source: 'stale-cache' } : { minutes: null, source: 'unknown' }
  const minutes = read.kind === 'minutes' ? read.minutes : null
  const value = JSON.stringify({ minutes, readAt: now.toISOString() })
  await db.setting.upsert({ where: { key: WC_HOLD_STOCK_CACHE_SETTING }, create: { key: WC_HOLD_STOCK_CACHE_SETTING, value }, update: { value } })
  return { minutes, source: 'store' }
}

export type UnpaidOrderVerdict =
  | { release: true }
  | { release: false; reason: 'not-unpaid' | 'cancelled' | 'unreadable' | 'within-period' }

/**
 * Pure: may IMS release this order's reservation, judged on what the store shows RIGHT NOW. The order's clock is the later of the store's created and last-modified times (the store's own cancel job
 * measures from the last modification), plus the period, plus the grace. A date that cannot be read is "unreadable": nothing is released.
 */
export function judgeUnpaidWcOrder(order: unknown, holdMinutes: number, now: Date, externalOrderId: string): UnpaidOrderVerdict {
  if (typeof order !== 'object' || order === null) return { release: false, reason: 'unreadable' }
  const wc = order as Record<string, unknown>
  if (String(wc.id) !== externalOrderId) return { release: false, reason: 'unreadable' }
  if (typeof wc.status !== 'string') return { release: false, reason: 'unreadable' }
  const status = normaliseWcOrderStatus(wc.status)
  if (status === 'cancelled') return { release: false, reason: 'cancelled' }
  if (!UNPAID_WC_STATUSES.has(status)) return { release: false, reason: 'not-unpaid' }
  const paid = wc.date_paid_gmt
  if (paid !== null && paid !== undefined && paid !== '') return { release: false, reason: 'not-unpaid' }
  const created = parseWcGmtInstant(wc.date_created_gmt)
  const modified = parseWcGmtInstant(wc.date_modified_gmt)
  if (!created || !modified) return { release: false, reason: 'unreadable' }
  const due = Math.max(created.getTime(), modified.getTime()) + holdMinutes * 60_000 + UNPAID_RELEASE_GRACE_MS
  return now.getTime() >= due ? { release: true } : { release: false, reason: 'within-period' }
}

export type UnpaidReleaseResult = {
  skipped?: string
  holdMinutes: number | null
  holdSource: string
  scanned: number
  released: number
  stillHeld: { notUnpaid: number; cancelled: number; withinPeriod: number; unreadable: number }
  raced: number
  failed: number
}

const emptyResult = (holdMinutes: number | null, holdSource: string): UnpaidReleaseResult => ({
  holdMinutes, holdSource, scanned: 0, released: 0, stillHeld: { notUnpaid: 0, cancelled: 0, withinPeriod: 0, unreadable: 0 }, raced: 0, failed: 0,
})

export async function isUnpaidReservationReleaseEnabled(): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING } }))?.value === 'true'
}

/** The candidates the DATABASE can name: unpaid, held or allocated-while-unpaid WooCommerce orders that hold a reservation and have nothing committed behind them. The store decides the rest. */
function candidateWhere(cutoff: Date, cursor: string): Prisma.SalesOrderWhereInput {
  return {
    status: { in: ['PENDING_PAYMENT', 'ALLOCATED'] },
    paidAt: null,
    refundStatus: 'NONE',
    outsideImsFulfilmentAt: null,
    externalCreatedAt: { lt: cutoff },
    allocations: { some: {} },
    shipments: { none: { status: { not: 'PENDING' } } },
    payments: { none: {} },
    wmsOrderPush: { is: null },
    shoppingLinks: { some: { connector: 'woocommerce' } },
    ...(cursor ? { id: { gt: cursor } } : {}),
  }
}

export async function releaseExpiredUnpaidReservations(partial: Partial<UnpaidReleaseDeps> = {}): Promise<UnpaidReleaseResult> {
  const deps = { ...defaultDeps(), ...partial }
  if (!(await isUnpaidReservationReleaseEnabled())) return { ...emptyResult(null, 'switch-off'), skipped: 'switch off' }
  const hold = await resolveHoldStockMinutes(deps)
  if (hold.minutes === null) return { ...emptyResult(null, hold.source), skipped: hold.source === 'unknown' ? 'hold period never read' : 'store holds no stock for unpaid orders' }
  const holdMinutes = hold.minutes
  const result = emptyResult(holdMinutes, hold.source)
  const startedAt = Date.now()
  const now = deps.now()
  const cutoff = new Date(now.getTime() - (holdMinutes * 60_000 + UNPAID_RELEASE_GRACE_MS))

  const cursor = (await db.setting.findUnique({ where: { key: CURSOR_SETTING } }))?.value ?? ''
  const rows = await db.salesOrder.findMany({
    where: candidateWhere(cutoff, cursor),
    orderBy: { id: 'asc' },
    take: UNPAID_RELEASE_BATCH,
    select: { id: true, orderNumber: true, externalOrderNumber: true, shoppingLinks: { where: { connector: 'woocommerce' }, select: { externalOrderId: true }, take: 1 } },
  })
  let lastId = cursor
  let budgetHit = false
  for (const row of rows) {
    if (Date.now() - startedAt > UNPAID_RELEASE_BUDGET_MS) { budgetHit = true; break }
    lastId = row.id
    result.scanned++
    const externalOrderId = row.shoppingLinks[0]?.externalOrderId
    if (!externalOrderId) { result.stillHeld.unreadable++; continue }
    try {
      let answer: WcRead
      try {
        answer = await deps.fetch(`/orders/${encodeURIComponent(externalOrderId)}`)
      } catch {
        result.failed++
        continue
      }
      if (answer.error) { result.failed++; continue }
      const verdict = judgeUnpaidWcOrder(answer.data, holdMinutes, deps.now(), externalOrderId)
      if (!verdict.release) {
        if (verdict.reason === 'not-unpaid') result.stillHeld.notUnpaid++
        else if (verdict.reason === 'cancelled') result.stillHeld.cancelled++
        else if (verdict.reason === 'within-period') result.stillHeld.withinPeriod++
        else result.stillHeld.unreadable++
        continue
      }
      const outcome = await releaseOne(row.id, cutoff)
      if (outcome === null) { result.raced++; continue }
      result.released++
      await logActivity({
        entityType: 'SALES_ORDER', entityId: row.id, action: 'wc_unpaid_reservation_released', tag: 'sync', level: 'INFO', resolveUser: false,
        description: `Released the stock reserved for unpaid order ${row.orderNumber ?? row.externalOrderNumber}: WooCommerce still shows it unpaid after its hold-stock period (${holdMinutes} min). `
          + `${outcome.allocations.length} allocation(s) released${outcome.deletedPendingShipmentCount > 0 ? ` and ${outcome.deletedPendingShipmentCount} pending shipment(s) deleted` : ''}; the order stays open and is reserved again when it is paid.`,
        metadata: { orderNumber: row.orderNumber ?? row.externalOrderNumber, holdMinutes, externalOrderId, allocations: outcome.allocations.length, deletedPendingShipmentCount: outcome.deletedPendingShipmentCount },
      })
      try {
        const { enqueueStockSync } = await import('@/lib/shopping')
        await enqueueStockSync([...new Set(outcome.allocations.map((a) => a.productId))], 'IMS_CHANGE')
      } catch (error) {
        console.error('[wc-unpaid-release] stock sync enqueue failed:', error)
      }
    } catch (error) {
      result.failed++
      console.error('[wc-unpaid-release] release failed:', error)
    }
  }
  const exhausted = !budgetHit && rows.length < UNPAID_RELEASE_BATCH
  const nextCursor = exhausted ? '' : lastId
  if (nextCursor !== cursor) {
    await db.setting.upsert({ where: { key: CURSOR_SETTING }, create: { key: CURSOR_SETTING, value: nextCursor }, update: { value: nextCursor } })
  }
  return result
}

/** Under the order lock, re-asks the database's half of the question, then releases. Null when the order moved on (paid, shipped, deallocated, edited) between the read and the lock. */
async function releaseOne(orderId: string, cutoff: Date): Promise<{ allocations: Array<{ productId: string }>; deletedPendingShipmentCount: number } | null> {
  const { lockSalesOrder, releaseOrderAllocationsForDeallocationInTx } = await import('@/lib/domain/sales/allocation-service')
  return db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const still = await tx.salesOrder.findFirst({ where: { id: orderId, ...candidateWhere(cutoff, '') }, select: { status: true } })
    if (!still) return null
    const released = await releaseOrderAllocationsForDeallocationInTx(tx, orderId, { cause: 'releasing the reservation of an unpaid WooCommerce order after its hold-stock period', userId: null })
    // Back to the status the import gave it. The state machine has no ALLOCATED -> PENDING_PAYMENT edge on purpose (allocation moves an order forward), so this is the one scoped write that undoes the
    // promotion allocation made; it is scoped to the status read under the lock.
    if (still.status === 'ALLOCATED') await tx.salesOrder.updateMany({ where: { id: orderId, status: 'ALLOCATED' }, data: { status: 'PENDING_PAYMENT' } })
    return { allocations: released.allocations, deletedPendingShipmentCount: released.deletedPendingShipmentCount }
  }, RELEASE_TX_OPTIONS)
}
