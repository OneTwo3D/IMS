/**
 * UNPAID WOOCOMMERCE ORDERS KEEP THEIR RESERVATION AT IMPORT, BUT NOT FOR EVER (owner ruling 2026-12-09), BEHIND `wc_release_unpaid_pending_reservations_enabled` (OFF).
 *
 * An order WooCommerce still holds as `pending` (unpaid) is imported held (PENDING_PAYMENT) and auto-allocated, so its stock is reserved before the customer has paid. That is kept. What this adds is the
 * other half of WooCommerce's own rule: WooCommerce holds stock for an unpaid CHECKOUT order only for "Hold stock (minutes)" (option `woocommerce_hold_stock_minutes`) and then cancels it. WooCommerce does NOT cancel
 * orders that were not created through the checkout (admin, REST or pay-for-order orders): those keep their reservation here too (`created_via` must be `checkout`). Once the period has passed and a fresh read
 * shows the checkout order STILL unpaid (a payment gateway may veto the store's own cancel; IMS cannot see that filter, so it only acts on what the store shows), IMS gives its reservation back.
 *
 *   - THE PERIOD IS READ, NEVER WRITTEN: `GET /wc/v3/settings/products/woocommerce_hold_stock_minutes`, cached in the setting `wc_hold_stock_minutes_cache` and refreshed at most every
 *     `HOLD_STOCK_CACHE_TTL_MS`. A failed read keeps the last known value; a period that was never read, or that is blank / 0 (WooCommerce never holds or cancels), releases NOTHING.
 *   - EVERY RELEASE IS PROVEN AGAINST THE STORE FIRST, BY ORDER ID (read-only): the order must have been created through the checkout (`created_via` = `checkout`), still be `pending` or `failed` there, with no paid time, and its own clock (the later of created and last
 *     modified, which is the one WooCommerce's cancel job uses) plus the period plus a grace must have passed. Paid / processing / on-hold / completed: nothing is done (the ordinary sync moves the order).
 *     Cancelled: nothing is done here either (the ordinary cancellation path releases it). An unreadable answer: nothing is done.
 *   - THE RELEASE IS THE DEALLOCATION SERVICE (`releaseOrderAllocationsForDeallocationInTx`), exactly as a manual deallocate, under the order lock, so reservations, pending shipment drafts and the allocation
 *     accounting follow the one path. The order is NOT cancelled. It goes back from ALLOCATED to PENDING_PAYMENT (the state it was imported in), which is what keeps the reallocation sweep and the backorder
 *     allocator (PROCESSING / ALLOCATED only) from reserving it again while it is unpaid. When the payment arrives the ordinary status sync moves it to PROCESSING and the reallocation sweep (and the payment
 *     pollers' own allocation call) reserve it again.
 *   - OPERATOR DECISIONS STAND: an order with any shipment (draft included), or whose allocation a person made or changed after the last release, is left alone. AFTER THE RELEASE COMMITS the order is read once
 *     more and, if the store now shows it paid / processing / on-hold, it is allocated again at once. A released order that WooCommerce later moves to on-hold is allocated again by the status sync
 *     (`reallocateReleasedOrderOnHold`), as an order imported on-hold is.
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
/** The activity entry that records a release: the AUDIT trail only. The decisions read the order's own columns (unpaidReservationReleasedAt, reservationKeptByOperatorAt), which are not subject to log retention. */
export const RELEASED_ACTION = 'wc_unpaid_reservation_released'
const GONE_ACTION = 'wc_unpaid_order_gone_from_store'
/** After the release, a store answer in these statuses means the order holds (or is about to hold) stock again: reserve at once. */
const ALLOCATE_AGAIN_WC_STATUSES: ReadonlySet<string> = new Set(['processing', 'on-hold'])

/** The period is re-read from the store at most this often (it is a setting an operator changes rarely). */
export const HOLD_STOCK_CACHE_TTL_MS = 3 * 60 * 60_000
/** A last known period is trusted for this long when the store cannot be read; beyond it nothing is released. */
export const HOLD_STOCK_STALE_MAX_MS = 24 * 60 * 60_000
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
export async function resolveHoldStockMinutes(deps: UnpaidReleaseDeps = defaultDeps()): Promise<{ minutes: number | null; source: 'cache' | 'store' | 'stale-cache' | 'expired-cache' | 'unknown' }> {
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
  if (read.kind === 'unreadable') {
    if (!cached) return { minutes: null, source: 'unknown' }
    return now.getTime() - cached.readAt.getTime() <= HOLD_STOCK_STALE_MAX_MS ? { minutes: cached.minutes, source: 'stale-cache' } : { minutes: null, source: 'expired-cache' }
  }
  const minutes = read.kind === 'minutes' ? read.minutes : null
  const value = JSON.stringify({ minutes, readAt: now.toISOString() })
  await db.setting.upsert({ where: { key: WC_HOLD_STOCK_CACHE_SETTING }, create: { key: WC_HOLD_STOCK_CACHE_SETTING, value }, update: { value } })
  return { minutes, source: 'store' }
}

export type UnpaidOrderVerdict =
  | { release: true }
  | { release: false; reason: 'not-unpaid' | 'not-checkout' | 'cancelled' | 'unreadable' | 'within-period' }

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
  if (wc.created_via !== 'checkout') return { release: false, reason: 'not-checkout' }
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
  stillHeld: { notUnpaid: number; notCheckout: number; cancelled: number; withinPeriod: number; unreadable: number; operatorDecision: number }
  raced: number
  /** The order is gone from the store (404 / 410): counted and logged once, its reservation left alone, NOT a failure. */
  gone: number
  /** Released, but the store showed it paid / processing / on-hold straight after, so it was allocated again. */
  compensated: number
  failed: number
  /** Set when the switch is on but the hold period cannot be trusted (never read, or unreadable for over 24 h): a failure for the cron, never silent. */
  holdPeriodProblem: string | null
}

const emptyResult = (holdMinutes: number | null, holdSource: string): UnpaidReleaseResult => ({
  holdMinutes, holdSource, scanned: 0, released: 0, stillHeld: { notUnpaid: 0, notCheckout: 0, cancelled: 0, withinPeriod: 0, unreadable: 0, operatorDecision: 0 }, raced: 0, gone: 0, compensated: 0, failed: 0, holdPeriodProblem: null,
})

/** The store's answer for a deleted order: a 404/410 that carries WooCommerce's order-not-found code. A 404 for a missing route (`rest_no_route`: plugin off, REST blocked) and everything else (auth, 5xx, timeouts) stays a failure. */
export function isGoneError(error: string): boolean {
  return /^WC API error: (404|410) woocommerce_rest_(shop_order_)?invalid_id\b/.test(error)
}

/** Did a person allocate / process this order (and not give the reservation back since)? Their decision is not undone. Read from the order's durable marker; `client` is a transaction to read under its lock. */
async function allocatedByAPerson(orderId: string, client: Pick<typeof db, 'salesOrder'> = db): Promise<boolean> {
  const row = await client.salesOrder.findUnique({ where: { id: orderId }, select: { reservationKeptByOperatorAt: true, unpaidReservationReleasedAt: true } })
  if (!row?.reservationKeptByOperatorAt) return false
  return !row.unpaidReservationReleasedAt || row.reservationKeptByOperatorAt > row.unpaidReservationReleasedAt
}

/** An order gone from the store keeps its reservation; one warning entry per order (not one per run) tells the operator it needs a decision. */
async function noteGone(orderId: string, orderRef: string | null, externalOrderId: string): Promise<void> {
  try {
    if (await db.activityLog.count({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: GONE_ACTION } }) > 0) return
    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: GONE_ACTION, tag: 'sync', level: 'WARNING', resolveUser: false,
      description: `Unpaid order ${orderRef ?? externalOrderId} no longer exists in WooCommerce (it answered not found). Its stock reservation was NOT released: cancel the order in IMS if it is abandoned.`,
      metadata: { externalOrderId },
    })
  } catch (error) {
    console.error('[wc-unpaid-release] gone-order entry failed:', error)
  }
}

async function allocateAgain(orderId: string): Promise<void> {
  const { autoAllocateOrder } = await import('@/app/actions/allocation')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const allocation = await autoAllocateOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  if (!allocation.success && !allocation.waitingForRefund && allocation.error !== 'No stock available for allocation') {
    const message = `allocation after the release failed: ${allocation.error ?? 'unknown'}`
    // The order keeps its release marker, so the reallocation sweep retries it; the failure is also on its timeline.
    await logActivity({ entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_unpaid_reallocation_failed', tag: 'sync', level: 'WARNING', resolveUser: false, description: `Could not reserve stock again for an order released from its unpaid hold: ${allocation.error ?? 'unknown'}. The reallocation sweep will retry.` })
    throw new Error(message)
  }
}

/**
 * Called by the status sync after it moved an order to ON_HOLD (whatever status the sync read before the write: the decision is the order's marker and its lack of allocations, read now). An order this sweep released and WooCommerce now holds on-hold (a payment under review, bank transfer chosen on the pay page) holds stock in the
 * store, and an order imported on-hold is allocated at import: so a released one is allocated again, here. A no-op for any order with allocations, or never released by this sweep. Never throws.
 */
export async function reallocateReleasedOrderOnHold(orderId: string): Promise<boolean> {
  try {
    const [order, allocations] = await Promise.all([
      db.salesOrder.findUnique({ where: { id: orderId }, select: { status: true, unpaidReservationReleasedAt: true } }),
      db.orderAllocation.count({ where: { orderId } }),
    ])
    if (order?.status !== 'ON_HOLD' || allocations > 0 || !order.unpaidReservationReleasedAt) return false
    await allocateAgain(orderId)
    return true
  } catch (error) {
    // Not lost: the order keeps its marker, and the reallocation sweep takes released on-hold orders.
    console.error('[wc-unpaid-release] re-allocation of a released order moved on-hold failed:', error)
    return false
  }
}

export async function isUnpaidReservationReleaseEnabled(): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: WC_RELEASE_UNPAID_PENDING_RESERVATIONS_SETTING } }))?.value === 'true'
}

/** The candidates the DATABASE can name: unpaid, held or allocated-while-unpaid WooCommerce orders that hold a reservation and have no shipment of any kind (a draft is an operator's work). The store decides the rest. */
function candidateWhere(cutoff: Date, cursor: string): Prisma.SalesOrderWhereInput {
  return {
    status: { in: ['PENDING_PAYMENT', 'ALLOCATED'] },
    paidAt: null,
    refundStatus: 'NONE',
    outsideImsFulfilmentAt: null,
    externalCreatedAt: { lt: cutoff },
    allocations: { some: {} },
    shipments: { none: {} },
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
  if (hold.minutes === null) {
    const unusable = hold.source === 'unknown' || hold.source === 'expired-cache'
    return {
      ...emptyResult(null, hold.source),
      skipped: hold.source === 'unknown' ? 'hold period never read' : hold.source === 'expired-cache' ? 'hold period unreadable for over 24 hours' : 'store holds no stock for unpaid orders',
      holdPeriodProblem: unusable ? (hold.source === 'unknown' ? 'the hold-stock period has never been read from WooCommerce (check the API key can read Settings > Products)' : 'the hold-stock period could not be read from WooCommerce for over 24 hours, so nothing is released') : null,
    }
  }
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
      if (await allocatedByAPerson(row.id)) { result.stillHeld.operatorDecision++; continue }
      let answer: WcRead
      try {
        answer = await deps.fetch(`/orders/${encodeURIComponent(externalOrderId)}`)
      } catch {
        result.failed++
        continue
      }
      if (answer.error) {
        if (isGoneError(answer.error)) { result.gone++; await noteGone(row.id, row.orderNumber ?? row.externalOrderNumber, externalOrderId); continue }
        result.failed++
        continue
      }
      const verdict = judgeUnpaidWcOrder(answer.data, holdMinutes, deps.now(), externalOrderId)
      if (!verdict.release) {
        if (verdict.reason === 'not-unpaid') result.stillHeld.notUnpaid++
        else if (verdict.reason === 'not-checkout') result.stillHeld.notCheckout++
        else if (verdict.reason === 'cancelled') result.stillHeld.cancelled++
        else if (verdict.reason === 'within-period') result.stillHeld.withinPeriod++
        else result.stillHeld.unreadable++
        continue
      }
      const outcome = await releaseOne(row.id, cutoff)
      if (outcome === null) { result.raced++; continue }
      result.released++
      // The stock push first, in its own try: a failing activity write below must never lose it.
      try {
        const { enqueueStockSync } = await import('@/lib/shopping')
        await enqueueStockSync([...new Set(outcome.allocations.map((a) => a.productId))], 'IMS_CHANGE')
      } catch (error) {
        console.error('[wc-unpaid-release] stock sync enqueue failed:', error)
      }
      try {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: row.id, action: RELEASED_ACTION, tag: 'sync', level: 'INFO', resolveUser: false,
          description: `Released the stock reserved for unpaid order ${row.orderNumber ?? row.externalOrderNumber}: WooCommerce still shows it unpaid after its hold-stock period (${holdMinutes} min). `
            + `${outcome.allocations.length} allocation(s) released; the order stays open and is reserved again when it is paid.`,
          metadata: { orderNumber: row.orderNumber ?? row.externalOrderNumber, holdMinutes, externalOrderId, allocations: outcome.allocations.length, deletedPendingShipmentCount: outcome.deletedPendingShipmentCount },
        })
      } catch (error) {
        console.error('[wc-unpaid-release] activity log write failed after the release:', error)
      }
      // COMPENSATE: the store was read BEFORE the release. Read it once more; if a payment (or an on-hold) landed meanwhile, reserve again now instead of waiting for the sync.
      try {
        const again = await deps.fetch(`/orders/${encodeURIComponent(externalOrderId)}`)
        const status = !again.error && typeof again.data === 'object' && again.data !== null ? (again.data as Record<string, unknown>).status : null
        if (typeof status === 'string' && ALLOCATE_AGAIN_WC_STATUSES.has(normaliseWcOrderStatus(status))) {
          await allocateAgain(row.id)
          result.compensated++
        }
      } catch (error) {
        console.error('[wc-unpaid-release] post-release re-read / re-allocation failed:', error)
        result.failed++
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
    if (await allocatedByAPerson(orderId, tx)) return null
    const released = await releaseOrderAllocationsForDeallocationInTx(tx, orderId, { cause: 'releasing the reservation of an unpaid WooCommerce order after its hold-stock period', userId: null })
    // Back to the status the import gave it. The state machine has no ALLOCATED -> PENDING_PAYMENT edge on purpose (allocation moves an order forward), so this is the one scoped write that undoes the
    // promotion allocation made; it is scoped to the status read under the lock.
    if (still.status === 'ALLOCATED') await tx.salesOrder.updateMany({ where: { id: orderId, status: 'ALLOCATED' }, data: { status: 'PENDING_PAYMENT' } })
    // The durable marker, in the SAME transaction as the release (so a later on-hold move, or the reallocation sweep, can always tell the order was released).
    const { stampUnpaidReservationReleased } = await import('@/lib/domain/sales/unpaid-reservation-markers')
    await stampUnpaidReservationReleased(tx, orderId)
    return { allocations: released.allocations, deletedPendingShipmentCount: released.deletedPendingShipmentCount }
  }, RELEASE_TX_OPTIONS)
}
