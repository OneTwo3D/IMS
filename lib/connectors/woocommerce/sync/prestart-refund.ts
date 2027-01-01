/**
 * NOTICING SHOP REFUNDS IMS CANNOT BOOK (switch `wc_prestart_refund_tasks_enabled`, off by default).
 *
 * The WooCommerce half of lib/domain/prestart-refunds: it reads the shop and raises one task per refund. NOTHING IS WRITTEN TO THE SHOP, and no stock,
 * cost, invoice, credit note or ledger effect follows. Four places call in, so no single missed delivery hides a refund: the refused order webhook, the
 * two refund webhooks, and a daily read of changed orders that carry refunds. A fifth call warns when a refund is recorded on an order IMS holds as history;
 * with `prestart_refund_divert_historical_enabled` also on, the refund sync leaves such a refund to its task instead of recording it.
 *
 * Every function does nothing while the switch is off. The notice functions THROW when the task could not be written, so a caller can keep its error answer.
 */
import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { wcFetch } from '../api'
import type { WcFullOrder, WcLineItem, WcRefund } from './types'
import { mapWcLineItems, readWcGiftCardFlag } from './field-mapping'
import { refundedOrderLineId } from './refund-line-link'
import { readOpeningStockCutoff } from './opening-stock-cutoff'
import { parseWcGmtInstant } from './pre-cutover-order-read'
import { wcSaleSettledInstant } from './outside-ims-despatch'
import { WC_KEYSET_OVERLAP_MS, walkWcModifiedKeyset } from './modified-keyset-walk'
import { wcPartialAdvanceCursor, wcPullCursorCandidate, advancePullCursor } from './read-cursor'
import { PRESTART_REFUND_ACTION, PRESTART_REFUND_ENTITY, classifyPrestartRefund, closePrestartRefundTask, insertPrestartRefundTask, lockShopRefund, prestartRefundTaskIds, retellDivertedPrestartRefundTask, type PrestartRefundFacts, type PrestartRefundGate } from '@/lib/domain/prestart-refunds/task'
import { fillPrestartRefundLineIds, type PrestartRefundRecordInput } from '@/lib/domain/prestart-refunds/record'
import { readPrestartRefundBookingEnabled } from '@/lib/domain/prestart-refunds/booking'
import { HISTORICAL_ORDER_MARKER_SELECT, isHistoricalOrder } from '@/lib/analytics/historical-orders'
import { openWcCompletionRefusalWhere } from '@/lib/domain/sales/wc-sync-row-families'

export const WC_PRESTART_REFUND_TASKS_SETTING_KEY = 'wc_prestart_refund_tasks_enabled'
/** OFF (default): a refund of a historical order is recorded as an IMS refund. ON (with the task switch): it gets the task and record, and nothing else. */
export const PRESTART_REFUND_DIVERT_HISTORICAL_KEY = 'prestart_refund_divert_historical_enabled'
export const PRESTART_REFUND_DIVERTED_ACTION = 'prestart_refund_diverted'
/** How far the daily read has read (ISO instant of a shop modification time). Moves only after a read that wrote every task it owed. */
export const WC_PRESTART_REFUND_CURSOR_KEY = 'wc_prestart_refund_read_cursor'
export const WC_PRESTART_REFUND_LAST_RUN_KEY = 'wc_prestart_refund_read_last_run_at'
/** Requests per run of the daily read (100 orders a page). A longer backlog is finished by the next runs. */
export const WC_PRESTART_REFUND_MAX_PAGES = 20
/** Time the daily read may spend starting shop requests in one run. The proxy cuts a cron request at 60 s, and a read cut there would save nothing. */
export const WC_PRESTART_REFUND_READ_BUDGET_MS = 20_000
/** How long after the time budget a request already in flight is aborted: late enough for a slow answer, early enough to save what was read. */
export const WC_PRESTART_REFUND_ABORT_GRACE_MS = 10_000
/** Refunds of historical orders checked for a missing task per run; the next run goes on from there. */
export const WC_PRESTART_REFUND_SWEEP_BATCH = 50
/** The last historical refund the sweep looked at (an IMS refund id; empty: start again). */
export const WC_PRESTART_REFUND_HISTORICAL_CURSOR_KEY = 'wc_prestart_refund_historical_cursor'
/** The last open task the deleted-refund check looked at (a shop refund id; empty: start again). */
export const WC_PRESTART_REFUND_DELETED_CURSOR_KEY = 'wc_prestart_refund_deleted_cursor'
const CONNECTOR = 'woocommerce'
/** What the read needs of an order (line items: the ordered quantities and gift card flags); the customer's details are not asked for. */
const DAILY_READ_FIELDS = 'id,number,status,currency,date_created_gmt,date_modified_gmt,date_paid_gmt,date_completed_gmt,refunds,line_items'
/** Internal stop signal of the page walk, never reported. */
const OUT_OF_TIME = 'prestart-refund-read-out-of-time'

type SettingReader = { setting: { findUnique(args: { where: { key: string } }): PromiseLike<{ value: string } | null> } }

export async function isWcPrestartRefundTasksEnabled(client: SettingReader = db): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: WC_PRESTART_REFUND_TASKS_SETTING_KEY } })
  return row?.value === 'true'
}

async function isHistoricalRefundDivertEnabled(client: SettingReader): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: PRESTART_REFUND_DIVERT_HISTORICAL_KEY } })
  return row?.value === 'true' && isWcPrestartRefundTasksEnabled(client)
}

/** A SKU or order number as the shop gave it, without control characters and bounded. */
function shopToken(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : ''
}

export type ShopOrderFacts = Pick<WcFullOrder, 'id' | 'number' | 'currency' | 'date_completed_gmt' | 'date_paid_gmt' | 'date_created_gmt'> & { line_items?: WcLineItem[] }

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

/** The order line id the refund line names (`_refunded_item_id`, read as the refund sync reads it); null when it names none (older or hand-made). */
function namedOrderLineId(line: WcRefund['line_items'][number]): number | null {
  // Without the meta entry the reader answers the refund line's own id, which is no order line.
  const id = refundedOrderLineId({ ...line, meta_data: line.meta_data ?? [] })
  return id !== line.id && Number.isInteger(id) && id <= 2_147_483_647 ? id : null
}

/** The order line a refund line gives back: WooCommerce names it in `_refunded_item_id`; else the order's lines of the same product. */
function orderedLines(order: ShopOrderFacts, line: WcRefund['line_items'][number]): WcLineItem[] {
  const all = order.line_items ?? []
  const named = Number((line.meta_data ?? []).find((entry) => entry.key === '_refunded_item_id')?.value)
  const byId = all.filter((item) => item.id === named)
  if (byId.length > 0) return byId
  // No product id (a custom or deleted product) says nothing about which line it was.
  return line.product_id > 0 ? all.filter((item) => item.product_id === line.product_id && item.variation_id === line.variation_id) : []
}

/** Every unit the order had of the goods a refund line gives back: its lines with the same SKU or the same product and variation. Null: none found. */
function orderedOfProduct(order: ShopOrderFacts, sku: string, matched: readonly WcLineItem[]): number | null {
  const same = (order.line_items ?? []).filter((item) => (sku !== '' && shopToken(item.sku) === sku)
    || matched.some((other) => other === item || (other.product_id > 0 && item.product_id === other.product_id && item.variation_id === other.variation_id)))
  return same.length > 0 ? same.reduce((sum, item) => sum + Number(item.quantity), 0) : null
}

/** The refund's lines as the shop stated them, each matched to a product by the rule the order import uses. */
async function recordInput(order: ShopOrderFacts, refund: WcRefund): Promise<PrestartRefundRecordInput> {
  const refunded = (refund.line_items ?? []).flatMap((line) => {
    const quantity = Math.abs(Number(line.quantity))
    return Number.isFinite(quantity) && quantity > 0 ? [{ line: { ...line, meta_data: line.meta_data ?? [] }, quantity }] : []
  })
  const mapped = refunded.length > 0 ? await mapWcLineItems(refunded.map(({ line }) => ({ ...line, price: 0, taxes: [] })), 1) : []
  const ids = [...new Set(mapped.flatMap((line) => (line.productId ? [line.productId] : [])))]
  const products = new Map((ids.length > 0 ? await db.product.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, giftCard: true } }) : []).map((product) => [product.id, product]))
  return {
    connector: CONNECTOR,
    saleSettledOn: wcSaleSettledInstant(order)?.toISOString().slice(0, 10) ?? null,
    lines: refunded.map(({ line, quantity }, index) => {
      const ordered = orderedLines(order, line)
      const product = products.get(mapped[index]?.productId ?? '')
      // The shop's own answer on the line first, else the product's.
      const said = [...ordered, line].map((item) => readWcGiftCardFlag({ meta_data: item.meta_data ?? [] })).find((flag) => flag !== null)
      return {
        sku: shopToken(line.sku),
        name: typeof line.name === 'string' ? line.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || null : null,
        refundedQuantity: quantity,
        // With several order lines of the product and no named one, which was refunded is not known, so neither is its ordered quantity.
        orderedQuantity: ordered.length === 1 ? Number(ordered[0]!.quantity) : null,
        orderQuantityLimit: orderedOfProduct(order, shopToken(line.sku), ordered),
        productId: product?.id ?? null,
        externalLineItemId: namedOrderLineId(line),
        isGiftCard: said ?? product?.giftCard === true,
        isKit: product?.type === 'KIT',
      }
    }),
  }
}

function gateFor(order: ShopOrderFacts, refund: WcRefund, openingStockCutoff: Date | null): PrestartRefundGate | null {
  return classifyPrestartRefund({ openingStockCutoff, orderSettledAt: wcSaleSettledInstant(order), refundedAt: parseWcGmtInstant(refund.date_created_gmt) })
}

/** One shop read. `signal` is the daily read's deadline; the delivery paths pass none. */
const shopRead = (path: string, signal?: AbortSignal) => (signal ? wcFetch(path, {}, undefined, { signal }) : wcFetch(path))

/** The shop's explicit answer that the order or refund does not exist. A 404 without such a code (a missing route) says nothing about it. */
const isShopGone = (error: string) => /^WC API error: 404 woocommerce_rest_(\w*_invalid_id|invalid_order_refund_id)\b/.test(error)

async function readShopOrder(externalOrderId: number | string, signal?: AbortSignal): Promise<WcFullOrder> {
  const order = await readShopOrderIfThere(externalOrderId, signal)
  if (!order) throw new Error(`Could not read WooCommerce order ${externalOrderId}: the shop says it does not exist`)
  return order
}

/** Null only when the shop says the order does not exist. */
async function readShopOrderIfThere(externalOrderId: number | string, signal?: AbortSignal): Promise<WcFullOrder | null> {
  const { data, error } = await shopRead(`/orders/${externalOrderId}`, signal)
  if (error && isShopGone(error)) return null
  if (error || !data || typeof data !== 'object' || (data as { id?: unknown }).id === undefined) {
    throw new Error(`Could not read WooCommerce order ${externalOrderId}: ${error ?? 'no order in the answer'}`)
  }
  return data as WcFullOrder
}

async function readShopRefunds(externalOrderId: number | string, signal?: AbortSignal): Promise<WcRefund[]> {
  const { fetchAllWcRefundsForOrder } = await import('./refund-sync')
  const { refunds, error } = await fetchAllWcRefundsForOrder(Number(externalOrderId), { signal })
  if (error !== undefined) throw new Error(`Could not read the refunds of WooCommerce order ${externalOrderId}: ${error}`)
  return refunds
}

/** One refund by id. Null only when the shop says it does not exist. */
async function readShopRefund(externalOrderId: number | string, id: number, signal?: AbortSignal): Promise<WcRefund | null> {
  const { data, error } = await shopRead(`/orders/${externalOrderId}/refunds/${id}`, signal)
  if (error && isShopGone(error)) return null
  if (error || !data || typeof data !== 'object' || (data as { id?: unknown }).id !== id) {
    throw new Error(`Could not read refund ${id} of WooCommerce order ${externalOrderId}: ${error ?? 'no refund in the answer'}`)
  }
  return data as WcRefund
}

/**
 * The named refunds of an order. A named refund missing from the shop's list is asked for by itself: an incomplete list must not pass for a deleted
 * refund, because the delivery would be acknowledged (or the daily read would move on) without its task.
 */
async function readNamedShopRefunds(externalOrderId: number | string, refundIds: readonly number[], signal?: AbortSignal): Promise<WcRefund[]> {
  const listed = (await readShopRefunds(externalOrderId, signal)).filter((refund) => refundIds.includes(refund.id))
  for (const id of refundIds) {
    if (listed.some((refund) => refund.id === id)) continue
    const refund = await readShopRefund(externalOrderId, id, signal)
    if (refund) listed.push(refund)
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
  input: { order?: ShopOrderFacts; refundIds?: readonly number[]; refunds?: readonly WcRefund[]; signal?: AbortSignal } = {},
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
    refunds = named.length === 0 ? await readShopRefunds(externalOrderId, input.signal) : await readNamedShopRefunds(externalOrderId, owed, input.signal)
  }
  if (refunds.length === 0) return { applies: true, created: 0 }
  const order = input.order ?? await readShopOrder(externalOrderId, input.signal)
  return { applies: true, created: await writeTasks(order, refunds, await readOpeningStockCutoff()) }
}

async function writeTasks(order: ShopOrderFacts, refunds: readonly WcRefund[], openingStockCutoff: Date | null): Promise<number> {
  let created = 0
  for (const refund of refunds) {
    const gate = gateFor(order, refund, openingStockCutoff)
    if (gate && await insertPrestartRefundTask(db, gate, refundFacts(order, refund), await recordInput(order, refund))) created++
  }
  return created
}

/** The IMS order of a shop order, when it is held only as history (lib/analytics/historical-orders.ts: marked, never shipped, no cost, no despatch owed). */
async function findHistoricalOrder(client: typeof db, externalOrderId: number | string): Promise<{ id: string } | null> {
  const order = await client.salesOrder.findFirst({
    where: { shoppingLinks: { some: { connector: CONNECTOR, externalOrderId: String(externalOrderId) } } },
    select: { id: true, ...HISTORICAL_ORDER_MARKER_SELECT, lines: { select: { cogsBase: true } } },
  })
  if (!order?.outsideImsFulfilmentAt) return null
  const owed = await client.shoppingSyncLog.findFirst({ where: { ...openWcCompletionRefusalWhere(), entityId: order.id }, select: { id: true } })
  return isHistoricalOrder(order, new Set(owed ? [order.id] : [])) ? { id: order.id } : null
}

/**
 * LEAVE A REFUND OF A HISTORICAL ORDER TO ITS TASK (switch `prestart_refund_divert_historical_enabled`, off by default). True: the task and record are
 * written and the caller must record NOTHING, so no credit note is asked for and no stock or money moves. The record keeps the mark, so a later delivery
 * answers the same even with the switch off again: a person may already have booked the goods from the task. False: the refund is handled as always (the
 * switch is off, the order is not held as history, or it was not sent before IMS started). THROWS when it cannot tell or cannot write: the caller must
 * then record nothing either, and try again.
 */
export async function divertHistoricalShopRefund(externalOrderId: number, shopRefund: WcRefund, client: typeof db = db, listedOrder?: ShopOrderFacts): Promise<boolean> {
  const shopRefundId = String(shopRefund.id)
  const key = { connector_externalRefundId: { connector: CONNECTOR, externalRefundId: shopRefundId } }
  if ((await client.prestartRefund.findUnique({ where: key, select: { divertedAt: true } }))?.divertedAt) return true
  if (!(await isHistoricalRefundDivertEnabled(client))) return false
  const order = await findHistoricalOrder(client, externalOrderId)
  if (!order) return false
  const shopOrder = listedOrder ?? await readShopOrder(externalOrderId)
  if (gateFor(shopOrder, shopRefund, await readOpeningStockCutoff()) !== 'ORDER_BEFORE_START') return false
  const facts: PrestartRefundFacts = { ...refundFacts(shopOrder, shopRefund, order.id), diverted: true }
  const input = await recordInput(shopOrder, shopRefund)
  await insertPrestartRefundTask(client, 'ORDER_BEFORE_START', facts, input)
  await client.$transaction(async (tx) => {
    await lockShopRefund(tx, shopRefundId)
    const { count } = await tx.prestartRefund.updateMany({ where: { connector: CONNECTOR, externalRefundId: shopRefundId, divertedAt: null }, data: { divertedAt: new Date() } })
    if (count === 0) return
    await fillPrestartRefundLineIds(tx, shopRefundId, input)
    await retellDivertedPrestartRefundTask(tx, shopRefundId, order.id)
    await logActivityInTransaction(tx, {
      userId: null,
      entityType: 'SALES_ORDER',
      entityId: order.id,
      action: PRESTART_REFUND_DIVERTED_ACTION,
      tag: 'sync',
      description: `Shop refund ${shopRefundId}${facts.amount ? ` (${facts.currency ? `${facts.currency} ` : ''}${facts.amount})` : ''} of order ${facts.orderNumber} is not recorded as an IMS refund: the order was sent before IMS started. IMS booked no stock and asks for no credit note. Answer its task under Sync > Exceptions.`,
      metadata: { externalRefundId: shopRefund.id, externalOrderId },
    })
  })
  return true
}

/**
 * The daily read's second try for an order IMS holds as history: a refund the delivery could not leave to its task (it could not be written, or no delivery
 * came) goes through the refund sync again. Only refunds of orders sent before IMS started, neither recorded nor left to a task yet. Throws on a failure that
 * a later run can clear, which holds the read's cursor.
 */
async function retryHeldHistoricalRefunds(order: ShopOrderFacts & Pick<WcFullOrder, 'refunds'>, openingStockCutoff: Date, signal: AbortSignal): Promise<void> {
  const ids = (order.refunds ?? []).map((refund) => refund.id)
  const settled = wcSaleSettledInstant(order)
  if (ids.length === 0 || !settled || settled.getTime() >= openingStockCutoff.getTime()) return
  if (!(await isHistoricalRefundDivertEnabled(db)) || !(await findHistoricalOrder(db, order.id))) return
  // soft-delete exception (identity check): a deleted refund was recorded once and must never be applied again.
  const recorded = await db.salesOrderRefund.findMany({ where: { externalRefundId: { in: ids } }, select: { externalRefundId: true } })
  const diverted = await db.prestartRefund.findMany({ where: { connector: CONNECTOR, externalRefundId: { in: ids.map(String) }, divertedAt: { not: null } }, select: { externalRefundId: true } })
  const done = new Set([...recorded.map((row) => String(row.externalRefundId)), ...diverted.map((row) => row.externalRefundId)])
  const owed = ids.filter((id) => !done.has(String(id)))
  if (owed.length === 0) return
  const { syncWcRefund } = await import('./refund-sync')
  for (const refund of await readNamedShopRefunds(order.id, owed, signal)) {
    // Made before the opening stock was counted: not this route's, and left as it always was.
    if (gateFor(order, refund, openingStockCutoff) !== 'ORDER_BEFORE_START') continue
    const result = await syncWcRefund(order.id, refund, { prestartShopOrder: order })
    if (result.outcome === 'retryable-failure') throw new Error(result.error ?? `Refund ${refund.id} could not be left to its task`)
  }
}

/**
 * A refund was recorded on an order IMS holds as history: every unit is counted as cancelled before sending, so no stock comes back and nothing else says so.
 * Raise its task when one is owed. Returns whether this call made it; throws when it cannot tell or cannot write. The database is asked first, so a refund
 * that owes nothing costs no shop read.
 */
async function raiseHistoricalRefundTask(
  externalOrderId: number,
  shopRefundId: number,
  loadShopRefund: () => Promise<WcRefund | null>,
  client: typeof db,
  signal?: AbortSignal,
): Promise<boolean> {
  if ((await prestartRefundTaskIds(client, [String(shopRefundId)])).size > 0) return false
  const order = await findHistoricalOrder(client, externalOrderId)
  if (!order) return false
  const cancelled = await client.salesOrderRefundLine.findFirst({
    where: { bookedUnshippedQty: { gt: 0 }, refund: { orderId: order.id, externalRefundId: shopRefundId, deletedAt: null } },
    select: { id: true },
  })
  if (!cancelled) return false
  const shopRefund = await loadShopRefund()
  if (!shopRefund) return false
  const shopOrder = await readShopOrder(externalOrderId, signal)
  const gate = gateFor(shopOrder, shopRefund, await readOpeningStockCutoff())
  // Settled after the opening stock was counted and never despatched: counting its units as cancelled is right.
  if (gate === null || gate === 'ORDER_NOT_HELD') return false
  return insertPrestartRefundTask(client, gate, refundFacts(shopOrder, shopRefund, order.id), await recordInput(shopOrder, shopRefund))
}

/** The check above as a refund is recorded. Never throws: the refund is recorded, and the daily sweep asks again. */
export async function noticeHistoricalShopRefund(externalOrderId: number, shopRefund: WcRefund, client: typeof db = db): Promise<void> {
  // A switch that cannot be read is treated as off here: this check must not add anything to a refund's own handling while it is off.
  if (!(await isWcPrestartRefundTasksEnabled(client).catch(() => false))) return
  try {
    await raiseHistoricalRefundTask(externalOrderId, shopRefund.id, async () => shopRefund, client)
  } catch (error) {
    console.error('[wc-prestart-refund] could not check a refund recorded on a historical order', error)
    await logActivity({
      entityType: 'SYNC', tag: 'sync', level: 'WARNING', action: 'wc_prestart_refund_warning_failed', resolveUser: false,
      description: `IMS could not check whether refund ${shopRefund.id} of WooCommerce order ${externalOrderId} needs a stock check task. The daily check tries again.`,
      metadata: { externalOrderId, externalRefundId: shopRefund.id },
    }).catch(() => undefined)
  }
}

/** What the sweeps after the daily read share: the run's clock and deadline, and where failures are reported. */
type Sweep = { result: PrestartRefundReadResult; timeLeft: () => boolean; signal: AbortSignal }

/** Run one item of a sweep. False: the deadline stopped it, so it is still owed. A failure is reported and does not stop the others. */
async function sweepItem(sweep: Sweep, label: string, work: () => Promise<void>): Promise<boolean> {
  if (!sweep.timeLeft()) return false
  try {
    await work()
  } catch (error) {
    if (sweep.signal.aborted) {
      sweep.result.budgetStop = true
      return false
    }
    sweep.result.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240))
  }
  return true
}

const intentRecord = (intent: unknown): Record<string, unknown> => (intent && typeof intent === 'object' && !Array.isArray(intent) ? intent as Record<string, unknown> : {})
const textOr = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** A task for an order that should be in IMS closes once IMS holds the order with the refund recorded on it. DB only. */
async function closeImportedOrderTasks(sweep: Sweep): Promise<boolean> {
  const tasks = await db.refusedAction.findMany({
    where: { entityType: PRESTART_REFUND_ENTITY, action: PRESTART_REFUND_ACTION, gate: 'ORDER_NOT_HELD', resolvedAt: null },
    select: { id: true, entityId: true, intent: true },
    orderBy: { firstSeenAt: 'asc' },
  })
  for (const task of tasks) {
    const done = await sweepItem(sweep, `refund ${task.entityId}`, async () => {
      const shopOrderId = textOr(intentRecord(task.intent).shopOrderId)
      if (!shopOrderId) return
      const link = await db.shoppingOrderLink.findUnique({
        where: { connector_externalOrderId: { connector: CONNECTOR, externalOrderId: shopOrderId } },
        select: { orderId: true, order: { select: { outsideImsFulfilmentAt: true } } },
      })
      if (!link) return
      const refund = await db.salesOrderRefund.findFirst({
        where: { orderId: link.orderId, externalRefundId: Number(task.entityId), deletedAt: null },
        select: { lines: { where: { bookedUnshippedQty: { gt: 0 } }, select: { id: true }, take: 1 } },
      })
      // Held as history with units counted as cancelled: the stock question still stands.
      if (!refund || (link.order.outsideImsFulfilmentAt && refund.lines.length > 0)) return
      await db.$transaction(async (tx) => {
        if (!(await closePrestartRefundTask(tx, { taskId: task.id, shopRefundId: task.entityId, outcome: 'ORDER_IMPORTED', userId: null }))) return
        await logActivityInTransaction(tx, {
          userId: null,
          entityType: 'SYNC',
          entityId: task.entityId,
          action: 'prestart_refund_task_order_imported',
          tag: 'sync',
          description: `Closed the task for shop refund ${task.entityId}: the order is now in IMS with the refund recorded on it.`,
          metadata: { refusedActionId: task.id, externalRefundId: task.entityId, outcome: 'ORDER_IMPORTED' },
        })
      })
    })
    if (!done) return false
  }
  return true
}

/** Tasks made before records existed get their record from the shop; from the task itself when the shop no longer has the order or refund. */
async function writeMissingRecords(sweep: Sweep): Promise<boolean> {
  const tasks = await db.refusedAction.findMany({
    where: { entityType: PRESTART_REFUND_ENTITY, action: PRESTART_REFUND_ACTION },
    select: { entityId: true, gate: true, intent: true },
    orderBy: { firstSeenAt: 'asc' },
  })
  const recorded = new Set((await db.prestartRefund.findMany({
    where: { connector: CONNECTOR, externalRefundId: { in: tasks.map((task) => task.entityId) } },
    select: { externalRefundId: true },
  })).map((row) => row.externalRefundId))
  for (const task of tasks.filter((row) => !recorded.has(row.entityId))) {
    const done = await sweepItem(sweep, `refund ${task.entityId}`, async () => {
      const intent = intentRecord(task.intent)
      const shopOrderId = textOr(intent.shopOrderId)
      if (!shopOrderId) return
      const order = await readShopOrderIfThere(shopOrderId, sweep.signal)
      const refund = order ? await readShopRefund(shopOrderId, Number(task.entityId), sweep.signal) : null
      const gate = task.gate as PrestartRefundGate
      if (order && refund) {
        await insertPrestartRefundTask(db, gate, refundFacts(order, refund, textOr(intent.salesOrderId) ?? undefined), await recordInput(order, refund))
        return
      }
      const lines = (Array.isArray(intent.lines) ? intent.lines as Array<{ sku?: unknown; quantity?: unknown }> : [])
        .map((line) => ({ sku: shopToken(line.sku), quantity: Number(line.quantity) }))
      const facts: PrestartRefundFacts = {
        shopRefundId: task.entityId, shopOrderId, orderNumber: textOr(intent.orderNumber) ?? shopOrderId, refundedOn: textOr(intent.refundedOn),
        lines, amount: textOr(intent.amount), currency: textOr(intent.currency), neverCompleted: false,
      }
      await insertPrestartRefundTask(db, gate, facts, {
        connector: CONNECTOR, saleSettledOn: null,
        lines: lines.map((line) => ({ sku: line.sku, name: null, refundedQuantity: line.quantity, orderedQuantity: null, orderQuantityLimit: null, productId: null, externalLineItemId: null, isGiftCard: false, isKit: false })),
      })
    })
    if (!done) return false
  }
  return true
}

/**
 * Refunds already recorded on historical orders that have no task (the write failed, or they were recorded while the switch was off). A bounded batch per
 * run, going round: a refund that fails or owes nothing is looked at again on a later round, and holds up no other.
 */
async function sweepHistoricalRefunds(sweep: Sweep): Promise<boolean> {
  const stored = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_HISTORICAL_CURSOR_KEY } })
  const refunds = await db.salesOrderRefund.findMany({
    where: {
      id: { gt: stored?.value ?? '' },
      externalRefundId: { not: null },
      deletedAt: null,
      lines: { some: { bookedUnshippedQty: { gt: 0 } } },
      order: { outsideImsFulfilmentAt: { not: null }, shoppingLinks: { some: { connector: CONNECTOR } } },
    },
    orderBy: { id: 'asc' },
    take: WC_PRESTART_REFUND_SWEEP_BATCH,
    select: { id: true, externalRefundId: true, order: { select: { shoppingLinks: { where: { connector: CONNECTOR }, select: { externalOrderId: true } } } } },
  })
  for (const row of refunds) {
    const shopRefundId = row.externalRefundId!
    const externalOrderId = Number(row.order.shoppingLinks[0]?.externalOrderId)
    const done = await sweepItem(sweep, `refund ${shopRefundId}`, async () => {
      if (!Number.isSafeInteger(externalOrderId)) return
      if (await raiseHistoricalRefundTask(externalOrderId, shopRefundId, () => readShopRefund(externalOrderId, shopRefundId, sweep.signal), db, sweep.signal)) sweep.result.created++
    })
    if (!done) return false
    await writeSetting(WC_PRESTART_REFUND_HISTORICAL_CURSOR_KEY, row.id)
  }
  if (stored && refunds.length < WC_PRESTART_REFUND_SWEEP_BATCH) await writeSetting(WC_PRESTART_REFUND_HISTORICAL_CURSOR_KEY, '')
  return true
}

/** Said on an open task whose refund is gone from the shop after goods were booked from it: IMS reverses nothing by itself. */
const DELETED_AFTER_BOOKING = 'The shop has since deleted this refund. Goods are booked in from it and no more can be: check that stock, correct it by a stock adjustment if it is wrong, then close this task.'

/**
 * An open task whose refund was deleted in the shop is closed as such, while nothing is booked from it (switch `prestart_refund_booking_enabled`; off: nothing
 * is read). With goods booked it stays open, says so, and its record is marked so that no more is booked; a refund the shop answers with again loses the mark.
 * Only the shop's explicit "no such refund" on an order that still exists counts. A bounded batch per run.
 */
async function closeDeletedRefundTasks(sweep: Sweep): Promise<boolean> {
  if (!(await readPrestartRefundBookingEnabled(db))) return true
  const stored = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_DELETED_CURSOR_KEY } })
  const tasks = await db.refusedAction.findMany({
    where: { entityType: PRESTART_REFUND_ENTITY, action: PRESTART_REFUND_ACTION, resolvedAt: null, entityId: { gt: stored?.value ?? '' } },
    select: { id: true, entityId: true, intent: true, detail: true },
    orderBy: { entityId: 'asc' },
    take: WC_PRESTART_REFUND_SWEEP_BATCH,
  })
  for (const task of tasks) {
    const done = await sweepItem(sweep, `refund ${task.entityId}`, async () => {
      const shopOrderId = textOr(intentRecord(task.intent).shopOrderId)
      if (!shopOrderId) return
      if (await readShopRefund(shopOrderId, Number(task.entityId), sweep.signal)) return unmarkDeletedRefund(task.entityId, task.id)
      if (!(await readShopOrderIfThere(shopOrderId, sweep.signal))) return
      await db.$transaction(async (tx) => {
        // The booking holds the same lock, so what is booked cannot change under this check.
        await lockShopRefund(tx, task.entityId)
        if (await tx.prestartRefundBooking.count({ where: { line: { record: { connector: CONNECTOR, externalRefundId: task.entityId } } } })) {
          await tx.prestartRefund.updateMany({ where: { connector: CONNECTOR, externalRefundId: task.entityId, state: 'OPEN', shopDeletedAt: null }, data: { shopDeletedAt: new Date() } })
          if (!task.detail?.includes(DELETED_AFTER_BOOKING)) {
            await tx.refusedAction.updateMany({ where: { id: task.id, resolvedAt: null }, data: { detail: `${task.detail ?? ''} ${DELETED_AFTER_BOOKING}`.trim() } })
          }
          return
        }
        if (!(await closePrestartRefundTask(tx, { taskId: task.id, shopRefundId: task.entityId, outcome: 'REFUND_DELETED', userId: null }))) return
        await logActivityInTransaction(tx, {
          userId: null,
          entityType: 'SYNC',
          entityId: task.entityId,
          action: 'prestart_refund_task_refund_deleted',
          tag: 'sync',
          description: `Closed the task for shop refund ${task.entityId}: the refund was deleted in the shop.`,
          metadata: { refusedActionId: task.id, externalRefundId: task.entityId, outcome: 'REFUND_DELETED' },
        })
      })
    })
    if (!done) return false
    await writeSetting(WC_PRESTART_REFUND_DELETED_CURSOR_KEY, task.entityId)
  }
  if (tasks.length < WC_PRESTART_REFUND_SWEEP_BATCH) await writeSetting(WC_PRESTART_REFUND_DELETED_CURSOR_KEY, '')
  return true
}

/** The shop answers with a refund marked as deleted (an earlier "no such refund" was wrong): take the mark and its warning off again. */
async function unmarkDeletedRefund(shopRefundId: string, taskId: string): Promise<void> {
  const marked = { connector: CONNECTOR, externalRefundId: shopRefundId, shopDeletedAt: { not: null } }
  if ((await db.prestartRefund.count({ where: marked })) === 0) return
  await db.$transaction(async (tx) => {
    await lockShopRefund(tx, shopRefundId)
    await tx.prestartRefund.updateMany({ where: marked, data: { shopDeletedAt: null } })
    const task = await tx.refusedAction.findUnique({ where: { id: taskId }, select: { detail: true } })
    if (task?.detail?.includes(DELETED_AFTER_BOOKING)) {
      await tx.refusedAction.updateMany({ where: { id: taskId, resolvedAt: null }, data: { detail: task.detail.replace(DELETED_AFTER_BOOKING, '').trim() } })
    }
  })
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
 * could not be handled. No shop request starts after `deadlineAtMs`, and one in flight is aborted shortly after it: the run then keeps what it proved and
 * the next pass continues. The sweeps follow (imported orders, missing records, historical refunds without a task).
 */
export async function runWcPrestartRefundDailyRead(
  now: Date = new Date(),
  options: { deadlineAtMs?: number; clock?: () => number; abortGraceMs?: number } = {},
): Promise<PrestartRefundReadResult | null> {
  const clock = options.clock ?? Date.now
  const deadlineAtMs = Math.min(clock() + WC_PRESTART_REFUND_READ_BUDGET_MS, options.deadlineAtMs ?? Number.POSITIVE_INFINITY)
  if (!(await isWcPrestartRefundTasksEnabled())) return null
  const lastRun = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_LAST_RUN_KEY } })
  const lastRunMs = lastRun ? Date.parse(lastRun.value) : Number.NaN
  // An hour of slack, so a daily job that starts a little early is not pushed to the next day.
  if (Number.isFinite(lastRunMs) && now.getTime() - lastRunMs < DAY_MS - 60 * 60 * 1000) return null

  const result: PrestartRefundReadResult = { orders: 0, created: 0, errors: [] }
  const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadlineAtMs + (options.abortGraceMs ?? WC_PRESTART_REFUND_ABORT_GRACE_MS) - clock())))
  let outOfTime = false
  const timeLeft = () => { if (clock() >= deadlineAtMs || signal.aborted) outOfTime = true; return !outOfTime }

  const openingStockCutoff = await readOpeningStockCutoff()
  let walked = true
  if (openingStockCutoff === null) {
    await logActivity({
      entityType: 'SYNC', tag: 'sync', level: 'WARNING', action: 'wc_prestart_refund_read_no_cutoff', resolveUser: false,
      description: 'The daily check for refunds of orders sent before IMS started did not run: the opening-stock date is not recorded.',
    })
    result.reason = 'opening_stock_date_not_recorded'
  } else {
    walked = await readOrdersWithRefunds(openingStockCutoff, now, result, { timeLeft, signal })
  }

  const sweep: Sweep = { result, timeLeft, signal }
  const swept = (await closeImportedOrderTasks(sweep)) && (await writeMissingRecords(sweep)) && (await sweepHistoricalRefunds(sweep)) && (await closeDeletedRefundTasks(sweep))
  if (outOfTime) result.budgetStop = true
  // Only a finished run is stamped: after a stop or a read error the next cron pass goes on.
  if (walked && swept) await writeLastRun(now)
  return result
}

/** The walk over changed shop orders. Returns whether it finished without error; moves the cursor as far as it proved. */
async function readOrdersWithRefunds(
  openingStockCutoff: Date,
  now: Date,
  result: PrestartRefundReadResult,
  { timeLeft, signal }: { timeLeft: () => boolean; signal: AbortSignal },
): Promise<boolean> {
  const stored = await db.setting.findUnique({ where: { key: WC_PRESTART_REFUND_CURSOR_KEY } })
  const storedMs = stored ? Date.parse(stored.value) : Number.NaN
  const startMs = Number.isFinite(storedMs) ? storedMs : openingStockCutoff.getTime()
  const readStartedAtMs = now.getTime()
  let stopped = false
  const mayRequest = () => { if (!timeLeft()) stopped = true; return !stopped }
  // The oldest modification time of an order the stop left unhandled: the cursor must stay before it.
  let oldestSkippedMs = Number.POSITIVE_INFINITY
  type ListedOrder = ShopOrderFacts & Pick<WcFullOrder, 'status' | 'refunds' | 'date_modified_gmt'>
  const modifiedOf = (order: ListedOrder) => parseWcGmtInstant(order.date_modified_gmt)?.getTime() ?? null
  const skip = (order: ListedOrder) => { oldestSkippedMs = Math.min(oldestSkippedMs, modifiedOf(order) ?? startMs) }
  const walk = await walkWcModifiedKeyset<ListedOrder>({
    baseParams: { status: 'any', _fields: DAILY_READ_FIELDS },
    startPosition: startMs,
    maxPages: WC_PRESTART_REFUND_MAX_PAGES,
    fetchPage: async (params) => {
      if (!mayRequest()) return { rows: null, error: OUT_OF_TIME }
      try {
        const { data, error, totalItems } = await wcFetch('/orders', params, undefined, { signal })
        if (signal.aborted) { stopped = true; return { rows: null, error: OUT_OF_TIME } }
        if (error || !Array.isArray(data)) return { rows: null, error: error ?? 'WooCommerce returned no order list' }
        return { rows: data as ListedOrder[], error: null, total: totalItems }
      } catch (error) {
        if (!signal.aborted) throw error
        stopped = true
        return { rows: null, error: OUT_OF_TIME }
      }
    },
    getId: (order) => order.id,
    getModified: modifiedOf,
    handle: async (order) => {
      // A `refunded` order whose list is empty is asked for its refunds; any other order without refunds has nothing to check.
      if (!order.refunds?.length && order.status !== 'refunded') return
      if (!mayRequest()) return skip(order)
      result.orders++
      try {
        const notice = await noticeUnheldShopOrderRefunds(order.id, { order, signal, refundIds: order.refunds?.length ? order.refunds.map((refund) => refund.id) : undefined })
        result.created += notice.created
        if (!notice.applies) await retryHeldHistoricalRefunds(order, openingStockCutoff, signal)
      } catch (error) {
        if (signal.aborted) { stopped = true; return skip(order) }
        result.errors.push(`order ${order.id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240))
      }
    },
  })
  if (walk.error && walk.error !== OUT_OF_TIME) result.errors.push(walk.error.slice(0, 240))
  if (stopped) result.budgetStop = true
  if (result.errors.length > 0) return false

  const ceiling = wcPullCursorCandidate(readStartedAtMs)
  const finished = walk.endedOnEmptyPage && walk.ordered && !stopped
  // A read that ended moves to its own start; one that ran out of pages or time moves only as far as it proved.
  const provenMs = walk.position === null ? null : Math.min(walk.position, oldestSkippedMs - WC_KEYSET_OVERLAP_MS)
  const next = finished ? ceiling : wcPartialAdvanceCursor(provenMs, stored?.value ?? new Date(startMs).toISOString(), Date.parse(ceiling))
  if (next) await advancePullCursor(db, WC_PRESTART_REFUND_CURSOR_KEY, next)
  if (!finished && !next) result.errors.push('The read of orders with refunds could not finish or move forward within its limits.')
  return finished
}

const writeLastRun = (now: Date) => writeSetting(WC_PRESTART_REFUND_LAST_RUN_KEY, now.toISOString())

async function writeSetting(key: string, value: string): Promise<void> {
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}
