/**
 * NOTICING SHOP REFUNDS IMS CANNOT BOOK (switch `wc_prestart_refund_tasks_enabled`, off by default).
 *
 * The WooCommerce half of lib/domain/prestart-refunds: it reads the shop and raises one task per refund. NOTHING IS WRITTEN TO THE SHOP, and no stock,
 * cost, invoice, credit note or ledger effect follows. Four places call in, so no single missed delivery hides a refund: the refused order webhook, the
 * two refund webhooks, and a daily read of changed orders that carry refunds. A fifth call warns when a refund is recorded on an order IMS holds as history.
 *
 * Every function does nothing while the switch is off. The notice functions THROW when the task could not be written, so a caller can keep its error answer.
 */
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { wcFetch } from '../api'
import type { WcFullOrder, WcRefund } from './types'
import { readOpeningStockCutoff } from './opening-stock-cutoff'
import { parseWcGmtInstant } from './pre-cutover-order-read'
import { wcSaleSettledInstant } from './outside-ims-despatch'
import { WC_KEYSET_OVERLAP_MS, walkWcModifiedKeyset } from './modified-keyset-walk'
import { wcPartialAdvanceCursor, wcPullCursorCandidate, advancePullCursor } from './read-cursor'
import { classifyPrestartRefund, insertPrestartRefundTask, prestartRefundTaskIds, type PrestartRefundFacts, type PrestartRefundGate } from '@/lib/domain/prestart-refunds/task'
import { HISTORICAL_ORDER_MARKER_SELECT, isHistoricalOrder } from '@/lib/analytics/historical-orders'
import { openWcCompletionRefusalWhere } from '@/lib/domain/sales/wc-sync-row-families'

export const WC_PRESTART_REFUND_TASKS_SETTING_KEY = 'wc_prestart_refund_tasks_enabled'
/** How far the daily read has read (ISO instant of a shop modification time). Moves only after a read that wrote every task it owed. */
export const WC_PRESTART_REFUND_CURSOR_KEY = 'wc_prestart_refund_read_cursor'
export const WC_PRESTART_REFUND_LAST_RUN_KEY = 'wc_prestart_refund_read_last_run_at'
/** Requests per run of the daily read (100 orders a page). A longer backlog is finished by the next runs. */
export const WC_PRESTART_REFUND_MAX_PAGES = 20
/** Time the daily read may spend starting shop requests in one run. The proxy cuts a cron request at 60 s, and a read cut there would save nothing. */
export const WC_PRESTART_REFUND_READ_BUDGET_MS = 20_000
/** What the read needs of an order; the customer's details are not asked for. */
const DAILY_READ_FIELDS = 'id,number,status,currency,date_created_gmt,date_modified_gmt,date_paid_gmt,date_completed_gmt,refunds'
/** Internal stop signal of the page walk, never reported. */
const OUT_OF_TIME = 'prestart-refund-read-out-of-time'

type SettingReader = { setting: { findUnique(args: { where: { key: string } }): PromiseLike<{ value: string } | null> } }

export async function isWcPrestartRefundTasksEnabled(client: SettingReader = db): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: WC_PRESTART_REFUND_TASKS_SETTING_KEY } })
  return row?.value === 'true'
}

/** A SKU or order number as the shop gave it, without control characters and bounded. */
function shopToken(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : ''
}

type ShopOrderFacts = Pick<WcFullOrder, 'id' | 'number' | 'currency' | 'date_completed_gmt' | 'date_paid_gmt' | 'date_created_gmt'>

function refundFacts(order: ShopOrderFacts, refund: WcRefund, salesOrderId?: string): PrestartRefundFacts {
  const amount = String(refund.amount ?? '').trim().replace(/^-/, '')
  const currency = String(order.currency ?? '').trim().toUpperCase()
  return {
    shopRefundId: String(refund.id),
    shopOrderId: String(order.id),
    orderNumber: shopToken(order.number) || String(order.id),
    refundedOn: parseWcGmtInstant(refund.date_created_gmt)?.toISOString().slice(0, 10) ?? null,
    lines: (refund.line_items ?? []).flatMap((line) => {
      const quantity = Math.abs(Number(line.quantity))
      return Number.isFinite(quantity) && quantity > 0 ? [{ sku: shopToken(line.sku), quantity }] : []
    }),
    amount: /^\d{1,12}(\.\d{1,6})?$/.test(amount) ? amount : null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
    neverCompleted: !order.date_completed_gmt,
    ...(salesOrderId ? { salesOrderId } : {}),
  }
}

function gateFor(order: ShopOrderFacts, refund: WcRefund, openingStockCutoff: Date | null): PrestartRefundGate | null {
  return classifyPrestartRefund({ openingStockCutoff, orderSettledAt: wcSaleSettledInstant(order), refundedAt: parseWcGmtInstant(refund.date_created_gmt) })
}

async function readShopOrder(externalOrderId: number | string): Promise<WcFullOrder> {
  const { data, error } = await wcFetch(`/orders/${externalOrderId}`)
  if (error || !data || typeof data !== 'object' || (data as { id?: unknown }).id === undefined) {
    throw new Error(`Could not read WooCommerce order ${externalOrderId}: ${error ?? 'no order in the answer'}`)
  }
  return data as WcFullOrder
}

async function readShopRefunds(externalOrderId: number | string): Promise<WcRefund[]> {
  const { fetchAllWcRefundsForOrder } = await import('./refund-sync')
  const { refunds, error } = await fetchAllWcRefundsForOrder(Number(externalOrderId))
  if (error !== undefined) throw new Error(`Could not read the refunds of WooCommerce order ${externalOrderId}: ${error}`)
  return refunds
}

/** The shop's explicit answer that the refund does not exist. A 404 without such a code (a missing route) says nothing about the refund. */
const isShopRefundGone = (error: string) => /^WC API error: 404 woocommerce_rest_(\w*_invalid_id|invalid_order_refund_id)\b/.test(error)

/**
 * The named refunds of an order. A named refund missing from the shop's list is asked for by itself: an incomplete list must not pass for a deleted
 * refund, because the delivery would be acknowledged (or the daily read would move on) without its task.
 */
async function readNamedShopRefunds(externalOrderId: number | string, refundIds: readonly number[]): Promise<WcRefund[]> {
  const listed = (await readShopRefunds(externalOrderId)).filter((refund) => refundIds.includes(refund.id))
  for (const id of refundIds) {
    if (listed.some((refund) => refund.id === id)) continue
    const { data, error } = await wcFetch(`/orders/${externalOrderId}/refunds/${id}`)
    if (error && isShopRefundGone(error)) continue
    if (error || !data || typeof data !== 'object' || (data as { id?: unknown }).id !== id) {
      throw new Error(`Could not read refund ${id} of WooCommerce order ${externalOrderId}: ${error ?? 'no refund in the answer'}`)
    }
    listed.push(data as WcRefund)
  }
  return listed
}

/** IMS holds the order (imported, or linked by hand): the ordinary paths own its refunds. */
async function isShopOrderHeld(externalOrderId: number | string): Promise<boolean> {
  const link = await db.shoppingOrderLink.findUnique({
    where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(externalOrderId) } },
    select: { orderId: true },
  })
  return link !== null
}

export type UnheldRefundNotice = {
  /** False: the switch is off or IMS holds the order. The caller answers exactly as it did before. */
  applies: boolean
  /** Tasks made by this call (a refund already listed, or made before the opening-stock instant, makes none). */
  created: number
}

const NOT_APPLICABLE: UnheldRefundNotice = { applies: false, created: 0 }

/**
 * Raise the tasks of an order IMS does not hold. `refundIds` are the refunds the delivery names; `refunds` are refund payloads it carried in full.
 * Without either a full one, the shop is read. Refunds that already have a task cost no shop read.
 */
export async function noticeUnheldShopOrderRefunds(
  externalOrderId: number | string,
  input: { order?: ShopOrderFacts; refundIds?: readonly number[]; refunds?: readonly WcRefund[] } = {},
): Promise<UnheldRefundNotice> {
  if (!(await isWcPrestartRefundTasksEnabled())) return NOT_APPLICABLE
  if (await isShopOrderHeld(externalOrderId)) return NOT_APPLICABLE
  const full = (input.refunds ?? []).filter((refund) => typeof refund.date_created_gmt === 'string' && Array.isArray(refund.line_items))
  const named = input.refundIds ?? (input.refunds ?? []).map((refund) => refund.id)
  const known = await prestartRefundTaskIds(db, named.map(String))
  const owed = named.filter((id) => !known.has(String(id)))
  if (named.length > 0 && owed.length === 0) return { applies: true, created: 0 }
  let refunds: readonly WcRefund[] = full
  if (named.length === 0 || owed.some((id) => !full.some((refund) => refund.id === id))) {
    // A named refund that was deleted in the shop is left out: nothing to check.
    refunds = named.length === 0 ? await readShopRefunds(externalOrderId) : await readNamedShopRefunds(externalOrderId, owed)
  }
  if (refunds.length === 0) return { applies: true, created: 0 }
  const order = input.order ?? await readShopOrder(externalOrderId)
  return { applies: true, created: await writeTasks(order, refunds, await readOpeningStockCutoff()) }
}

async function writeTasks(order: ShopOrderFacts, refunds: readonly WcRefund[], openingStockCutoff: Date | null): Promise<number> {
  let created = 0
  for (const refund of refunds) {
    const gate = gateFor(order, refund, openingStockCutoff)
    if (gate && await insertPrestartRefundTask(db, gate, refundFacts(order, refund))) created++
  }
  return created
}

/**
 * A refund was recorded on an order IMS holds as history: every unit is counted as cancelled before sending, so no stock comes back and nothing else says so.
 * A warning only; the refund is not changed. Never throws: the refund is recorded, and a later delivery of it asks again.
 */
export async function noticeHistoricalShopRefund(externalOrderId: number, shopRefund: WcRefund, client: typeof db = db): Promise<void> {
  // A switch that cannot be read is treated as off here: this check must not add anything to a refund's own handling while it is off.
  if (!(await isWcPrestartRefundTasksEnabled(client).catch(() => false))) return
  try {
    if ((await prestartRefundTaskIds(client, [String(shopRefund.id)])).size > 0) return
    const order = await client.salesOrder.findFirst({
      where: { shoppingLinks: { some: { connector: 'woocommerce', externalOrderId: String(externalOrderId) } } },
      select: { id: true, ...HISTORICAL_ORDER_MARKER_SELECT, lines: { select: { cogsBase: true } } },
    })
    if (!order?.outsideImsFulfilmentAt) return
    const owed = await client.shoppingSyncLog.findFirst({ where: { ...openWcCompletionRefusalWhere(), entityId: order.id }, select: { id: true } })
    if (!isHistoricalOrder(order, new Set(owed ? [order.id] : []))) return
    const cancelled = await client.salesOrderRefundLine.findFirst({
      where: { bookedUnshippedQty: { gt: 0 }, refund: { orderId: order.id, externalRefundId: shopRefund.id, deletedAt: null } },
      select: { id: true },
    })
    if (!cancelled) return
    const shopOrder = await readShopOrder(externalOrderId)
    const gate = gateFor(shopOrder, shopRefund, await readOpeningStockCutoff())
    // Settled after the opening stock was counted and never despatched: counting its units as cancelled is right.
    if (gate === null || gate === 'ORDER_NOT_HELD') return
    await insertPrestartRefundTask(client, gate, refundFacts(shopOrder, shopRefund, order.id))
  } catch (error) {
    console.error('[wc-prestart-refund] could not check a refund recorded on a historical order', error)
    await logActivity({
      entityType: 'SYNC', tag: 'sync', level: 'WARNING', action: 'wc_prestart_refund_warning_failed', resolveUser: false,
      description: `IMS could not check whether refund ${shopRefund.id} of WooCommerce order ${externalOrderId} needs a stock check task. Open the order and check the refund.`,
      metadata: { externalOrderId, externalRefundId: shopRefund.id },
    }).catch(() => undefined)
  }
}

export type PrestartRefundReadResult = {
  orders: number
  created: number
  errors: string[]
  /** The run stopped on its time budget; the next pass of the job continues. */
  budgetStop?: true
  /** Set when the read did not run: no opening-stock instant, so there is no date to read from. */
  reason?: 'opening_stock_date_not_recorded'
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * THE DAILY READ: shop orders with a refund (full or partial, so in any status), modified since the last run (first run: since the opening-stock instant), not
 * held in IMS. A finished read runs again a day later. Returns null while the switch is off or the read is not due. The cursor is held whenever any order
 * could not be handled. No shop request starts after `deadlineAtMs`: the run then keeps what it proved and the next pass continues.
 */
export async function runWcPrestartRefundDailyRead(
  now: Date = new Date(),
  options: { deadlineAtMs?: number; clock?: () => number } = {},
): Promise<PrestartRefundReadResult | null> {
  const clock = options.clock ?? Date.now
  const deadlineAtMs = Math.min(clock() + WC_PRESTART_REFUND_READ_BUDGET_MS, options.deadlineAtMs ?? Number.POSITIVE_INFINITY)
  if (!(await isWcPrestartRefundTasksEnabled())) return null
  const lastRun = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_LAST_RUN_KEY } })
  const lastRunMs = lastRun ? Date.parse(lastRun.value) : Number.NaN
  // An hour of slack, so a daily job that starts a little early is not pushed to the next day.
  if (Number.isFinite(lastRunMs) && now.getTime() - lastRunMs < DAY_MS - 60 * 60 * 1000) return null

  const result: PrestartRefundReadResult = { orders: 0, created: 0, errors: [] }
  const openingStockCutoff = await readOpeningStockCutoff()
  if (openingStockCutoff === null) {
    await logActivity({
      entityType: 'SYNC', tag: 'sync', level: 'WARNING', action: 'wc_prestart_refund_read_no_cutoff', resolveUser: false,
      description: 'The daily check for refunds of orders sent before IMS started did not run: the opening-stock date is not recorded.',
    })
    await writeLastRun(now)
    return { ...result, reason: 'opening_stock_date_not_recorded' }
  }

  const stored = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_CURSOR_KEY } })
  const storedMs = stored ? Date.parse(stored.value) : Number.NaN
  const startMs = Number.isFinite(storedMs) ? storedMs : openingStockCutoff.getTime()
  const readStartedAtMs = now.getTime()
  let outOfTime = false
  const timeLeft = () => { if (clock() >= deadlineAtMs) outOfTime = true; return !outOfTime }
  // The oldest modification time of an order the stop left unhandled: the cursor must stay before it.
  let oldestSkippedMs = Number.POSITIVE_INFINITY
  type ListedOrder = ShopOrderFacts & Pick<WcFullOrder, 'status' | 'refunds' | 'date_modified_gmt'>
  const modifiedOf = (order: ListedOrder) => parseWcGmtInstant(order.date_modified_gmt)?.getTime() ?? null
  const walk = await walkWcModifiedKeyset<ListedOrder>({
    baseParams: { status: 'any', _fields: DAILY_READ_FIELDS },
    startPosition: startMs,
    maxPages: WC_PRESTART_REFUND_MAX_PAGES,
    fetchPage: async (params) => {
      if (!timeLeft()) return { rows: null, error: OUT_OF_TIME }
      const { data, error, totalItems } = await wcFetch('/orders', params)
      if (error || !Array.isArray(data)) return { rows: null, error: error ?? 'WooCommerce returned no order list' }
      return { rows: data as ListedOrder[], error: null, total: totalItems }
    },
    getId: (order) => order.id,
    getModified: modifiedOf,
    handle: async (order) => {
      // A `refunded` order whose list is empty is asked for its refunds; any other order without refunds has nothing to check.
      if (!order.refunds?.length && order.status !== 'refunded') return
      if (!timeLeft()) {
        oldestSkippedMs = Math.min(oldestSkippedMs, modifiedOf(order) ?? startMs)
        return
      }
      result.orders++
      try {
        const notice = await noticeUnheldShopOrderRefunds(order.id, { order, refundIds: order.refunds?.length ? order.refunds.map((refund) => refund.id) : undefined })
        result.created += notice.created
      } catch (error) {
        result.errors.push(`order ${order.id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240))
      }
    },
  })
  if (walk.error && walk.error !== OUT_OF_TIME) result.errors.push(walk.error.slice(0, 240))
  if (outOfTime) result.budgetStop = true

  if (result.errors.length === 0) {
    const ceiling = wcPullCursorCandidate(readStartedAtMs)
    const finished = walk.endedOnEmptyPage && walk.ordered && !outOfTime
    // A read that ended moves to its own start; one that ran out of pages or time moves only as far as it proved.
    const provenMs = walk.position === null ? null : Math.min(walk.position, oldestSkippedMs - WC_KEYSET_OVERLAP_MS)
    const next = finished ? ceiling : wcPartialAdvanceCursor(provenMs, stored?.value ?? new Date(startMs).toISOString(), Date.parse(ceiling))
    if (next) await advancePullCursor(db, WC_PRESTART_REFUND_CURSOR_KEY, next)
    if (!finished && !next) result.errors.push('The read of orders with refunds could not finish or move forward within its limits.')
    // Only a finished read is stamped: after a stop or an error the next cron pass goes on.
    if (finished) await writeLastRun(now)
  }
  return result
}

async function writeLastRun(now: Date): Promise<void> {
  await db.setting.upsert({
    where: { key: WC_PRESTART_REFUND_LAST_RUN_KEY },
    create: { key: WC_PRESTART_REFUND_LAST_RUN_KEY, value: now.toISOString() },
    update: { value: now.toISOString() },
  })
}
