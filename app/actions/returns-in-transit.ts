'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { listArrivalWarehouses, type ArrivalWarehouse } from '@/lib/domain/inventory/arrival-warehouses'
import { readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { bookManualArrival, ScannedReturnExistsError, type ReturnExtra } from '@/lib/domain/inventory/scanned-return-booking'
import { getReturnBookingReasons } from '@/lib/domain/inventory/scanned-return-setup'
import { MANUAL_ARRIVAL_CONNECTOR, mergeSameReason, scannedReturnIdPrefix, scannedReturnLineKey } from '@/lib/domain/inventory/scanned-return-source'
import { toDecimal } from '@/lib/domain/math/decimal'
import { findOrdersByShopNumber, loadReturnQuantities, SCANNED_ORDER_SELECT, shopOrderNumber, shopOrderNumberFromRma } from '@/lib/domain/sales/scanned-return-order'
import { requireAuth, requirePermission } from '@/lib/auth/server'
import { readReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import {
  WRITE_OFF_REASON_MAX_LENGTH,
  WRITE_OFF_REASON_MIN_LENGTH,
  describeWriteOffRefusal,
  listReturnsInTransit,
  writeOffReturnExpectationTx,
} from '@/lib/domain/sales/return-expectation-writeoff'

/**
 * STOCK CONTROL > RETURNS IN TRANSIT: refunded goods whose parcel has not arrived, and the operator's write-off of those that never will.
 *
 * Reading is `stock_control` OR `returns.write_off`. The write-off moves money (DR Cost of goods sold / CR Stock in Transit) and needs the dedicated
 * `returns.write_off` permission (ADMIN, MANAGER, FINANCE). FINANCE holds neither `stock_control` nor `stock_control.adjust`, so it can write off a
 * return that never arrived without being able to make any other stock adjustment.
 */

export type ReturnsInTransitRow = {
  lineId: string
  expectationId: string
  reference: string
  orderId: string
  orderReference: string
  productId: string
  sku: string
  status: string
  valued: boolean
  ageDays: number
  overdue: boolean
  createdAt: string
  qty: string
  qtyReceived: string
  qtyWrittenOff: string
  qtyProvenReturned: string
  qtyInTransit: string
  valueInTransit: string
}

export type ReturnsInTransitOverview = {
  rows: ReturnsInTransitRow[]
  alertDays: number
  totals: { lines: number; qtyInTransit: string; valueInTransit: string; overdueLines: number }
  truncated: boolean
  canWriteOff: boolean
  canBookArrival: boolean
}

const FilterSchema = z.object({
  query: z.string().max(100).optional(),
  minAgeDays: z.coerce.number().int().min(0).max(3650).optional(),
  overdueOnly: z.boolean().optional(),
  includeProven: z.boolean().optional(),
}).strict()

export async function getReturnsInTransit(rawFilter: unknown = {}): Promise<ReturnsInTransitOverview> {
  // stock_control OR returns.write_off: a role that may write returns off (FINANCE) reads the list it writes off from.
  const { hasPermission } = await import('@/lib/permissions')
  const { user } = await requireAuth()
  const session = await requirePermission(hasPermission(user.role, 'stock_control') ? 'stock_control' : 'returns.write_off')
  const filter = FilterSchema.parse(rawFilter ?? {})
  const result = await listReturnsInTransit(db, filter)
  return {
    rows: result.rows.map((row) => ({
      lineId: row.lineId,
      expectationId: row.expectationId,
      reference: row.reference,
      orderId: row.orderId,
      orderReference: row.orderReference,
      productId: row.productId,
      sku: row.sku,
      status: row.status,
      valued: row.valued,
      ageDays: row.ageDays,
      overdue: row.ageDays >= result.alertDays,
      createdAt: row.createdAt.toISOString(),
      qty: row.qty.toFixed(0) === row.qty.toString() ? row.qty.toFixed(0) : row.qty.toString(),
      qtyReceived: row.qtyReceived.toString(),
      qtyWrittenOff: row.qtyWrittenOff.toString(),
      qtyProvenReturned: row.qtyProvenReturned.toString(),
      qtyInTransit: row.qtyInTransit.toString(),
      valueInTransit: row.valueInTransit.toFixed(2),
    })),
    alertDays: result.alertDays,
    totals: {
      lines: result.totals.lines,
      qtyInTransit: result.totals.qtyInTransit.toString(),
      valueInTransit: result.totals.valueInTransit.toFixed(2),
      overdueLines: result.totals.overdueLines,
    },
    truncated: result.truncated,
    canWriteOff: hasPermission(session.user.role, 'returns.write_off'),
    canBookArrival: hasPermission(session.user.role, 'stock_control.adjust'),
  }
}

const WriteOffSchema = z.object({
  expectationId: z.string().min(1).max(64),
  /** One token per opened confirmation dialog: a replay (double click, retried request) finds the first write-off and posts nothing twice. */
  requestKey: z.string().min(8).max(100),
  reason: z.string().trim().min(WRITE_OFF_REASON_MIN_LENGTH, `Give a reason of at least ${WRITE_OFF_REASON_MIN_LENGTH} characters.`).max(WRITE_OFF_REASON_MAX_LENGTH),
  /** The operator ticked "I understand this posts to the ledger and cannot be undone". */
  confirm: z.literal(true, { error: 'Confirm the write-off.' }),
  lines: z.array(z.object({ lineId: z.string().min(1).max(64), qty: z.union([z.string(), z.number()]) })).min(1).max(100),
}).strict()

export async function writeOffReturnInTransit(
  input: unknown,
): Promise<{ success: boolean; error?: string; message?: string; replayed?: boolean }> {
  // The permission is checked before anything is read; a denial throws like every other gated action.
  const session = await requirePermission('returns.write_off')

  const parsed = WriteOffSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid write-off request.' }
  const data = parsed.data

  // Pool read before the transaction: which ledger a write-off would post to and whether sync is on.
  const accounting = await readReceiptAccounting()
  try {
    const doc = await db.returnExpectation.findUnique({ where: { id: data.expectationId }, select: { orderId: true } })
    if (!doc) return { success: false, error: 'Return document not found.' }
    const result = await db.$transaction(async (tx) => {
      // Order lock first, then the document's lines: the refund and the arrival take them in the same order.
      await lockSalesOrder(tx, doc.orderId)
      return writeOffReturnExpectationTx(tx, {
        expectationId: data.expectationId,
        requestKey: data.requestKey,
        userId: session.user.id,
        reason: data.reason,
        lines: data.lines,
        accounting,
      })
    }, { timeout: 30_000 })
    revalidatePath('/stock-control/returns-in-transit')
    return {
      success: true,
      replayed: result.replayed,
      message: result.replayed
        ? 'This write-off was already recorded; nothing was posted again.'
        : result.ledgerOutcome === 'journalled' && Number(result.journalAmount) > 0
          ? `Written off. Journal queued: DR Cost of goods sold / CR Stock in Transit ${result.journalAmount}.`
          : 'Written off. No journal was needed or sent for it (see the activity log).',
    }
  } catch (error) {
    if (error instanceof ReturnExpectationError) {
      return { success: false, error: describeWriteOffRefusal(error.code) ?? `Write-off refused (${error.code}). Nothing was written off.` }
    }
    return { success: false, error: error instanceof Error ? error.message : 'Failed to write off the return.' }
  }
}

/*
 * BOOK ARRIVAL: an operator books, by hand, a customer return that has reached a returns warehouse (or goods-in). Same booking as the handheld
 * scanner (lib/domain/inventory/scanned-return-booking.ts). It adds stock, so it needs `stock_control.adjust`.
 */

export type BookArrivalLine = {
  productId: string
  sku: string
  name: string
  shipped: string
  returned: string
  /** Units a refund still holds in transit (what the panel shows). */
  inTransit: string
}

export type BookArrivalContext =
  | { ok: false; error: string }
  | {
      ok: true
      orderId: string
      orderNumber: string
      lines: BookArrivalLine[]
      warehouses: ArrivalWarehouse[]
      reasons: Array<{ id: string; name: string }>
    }

const CONDITION_CHECK_REFUSAL = 'The return condition check is switched on in the IMS. Book arrival does not record the condition, so it cannot be used while that check is on.'

const NO_ARRIVAL_WAREHOUSE = 'There is no warehouse an arrival can be booked into. Set a returns warehouse (Returns go to) on the warehouse binding, or a goods-in warehouse under Settings → Inventory.'

/** Why nothing can be booked right now, or the adjustment reason that values units no refund covers. */
async function arrivalSetup() {
  if (await readReturnConditionCheckEnabled(db)) return { ok: false as const, message: CONDITION_CHECK_REFUSAL }
  return getReturnBookingReasons()
}

const ContextSchema = z.union([
  z.object({ orderId: z.string().min(1).max(64) }).strict(),
  z.object({ orderNumber: z.string().trim().min(1).max(60) }).strict(),
])

export async function getBookArrivalContext(input: unknown): Promise<BookArrivalContext> {
  await requirePermission('stock_control.adjust')
  const parsed = ContextSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'Give the order number.' }
  let order
  if ('orderId' in parsed.data) {
    order = await db.salesOrder.findUnique({ where: { id: parsed.data.orderId }, select: SCANNED_ORDER_SELECT })
    if (!order) return { ok: false, error: 'Order not found.' }
  } else {
    const number = shopOrderNumberFromRma(parsed.data.orderNumber)
    const orders = await findOrdersByShopNumber(db, number)
    if (orders.length === 0) return { ok: false, error: `No order ${number}.` }
    if (orders.length > 1) return { ok: false, error: `More than one order has the number ${number}. Open the order and use Book arrival there.` }
    order = orders[0]
  }
  const setup = await arrivalSetup()
  if (!setup.ok) return { ok: false, error: setup.message }
  const warehouses = await listArrivalWarehouses()
  if (warehouses.length === 0) return { ok: false, error: NO_ARRIVAL_WAREHOUSE }

  const found = order
  const quantities = await db.$transaction((tx) => loadReturnQuantities(tx, found))
  const shippedIds = [...quantities].filter(([, entry]) => entry.shipped.gt(0)).map(([productId]) => productId)
  if (shippedIds.length === 0) return { ok: false, error: `Order ${shopOrderNumber(order)} has not shipped anything, so nothing can come back from it.` }
  const products = await db.product.findMany({ where: { id: { in: shippedIds } }, select: { id: true, sku: true, name: true }, orderBy: [{ name: 'asc' }, { sku: 'asc' }, { id: 'asc' }] })
  const transit = await listReturnsInTransit(db, { orderId: order.id, limit: Number.MAX_SAFE_INTEGER })
  const inTransit = new Map<string, ReturnType<typeof toDecimal>>()
  for (const row of transit.rows) inTransit.set(row.productId, (inTransit.get(row.productId) ?? toDecimal(0)).add(row.qtyInTransit))
  const reasons = await db.returnReason.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
  return {
    ok: true,
    orderId: order.id,
    orderNumber: shopOrderNumber(order),
    warehouses,
    reasons,
    lines: products.map((product) => {
      const entry = quantities.get(product.id)!
      return {
        productId: product.id,
        sku: product.sku,
        name: product.name,
        shipped: entry.shipped.toString(),
        returned: entry.returned.toString(),
        inTransit: (inTransit.get(product.id) ?? toDecimal(0)).toString(),
      }
    }),
  }
}

/** The returns inbox stores a quantity as Decimal(12, 4). */
const MAX_ARRIVAL_QTY = 10_000_000
const arrivalQty = z.number().min(0.0001).max(MAX_ARRIVAL_QTY).refine((value) => toDecimal(value).decimalPlaces() <= 4, 'At most 4 decimal places.')

const BookArrivalSchema = z.object({
  /** One per opened dialog: a double click or a retry books once; other content under the same key is refused. */
  requestKey: z.uuid(),
  orderId: z.string().min(1).max(64),
  warehouseId: z.string().min(1, 'Choose the warehouse.').max(64),
  lines: z.array(z.object({
    productId: z.string().min(1).max(64),
    qty: arrivalQty,
    reasonId: z.string().min(1, 'Choose a return reason on every line.').max(64),
  })).min(1, 'Enter a quantity on at least one line.').max(100).transform(mergeSameReason)
    // Checked again: lines merged into one must still fit the column.
    .refine((lines) => lines.every((line) => line.qty <= MAX_ARRIVAL_QTY), 'The quantity is too large.'),
  /** The extra units the operator has seen and confirmed; no more than these are booked over what the order accounts for. */
  confirmedExtras: z.array(z.object({ productId: z.string().min(1).max(64), quantity: z.string().max(30).regex(/^\d+(\.\d+)?$/) })).max(100).optional(),
}).strict()

export type BookArrivalResult =
  | { success: true; message: string; replayed: boolean }
  | { success: false; error: string; /** Set when the only thing missing is the confirmation of these extra units. */ extras?: ReturnExtra[] }

const KEY_CONFLICT = 'This form was already used to book something else, so nothing more was booked. A new Book arrival form is needed.'

/** Null when nothing is booked under this key; otherwise whether what is booked is exactly this request. */
async function bookedUnderKey(data: z.infer<typeof BookArrivalSchema>): Promise<BookArrivalResult | null> {
  const prefix = scannedReturnIdPrefix(data.requestKey)
  const rows = await db.wmsReturnsInbox.findMany({
    where: { connector: MANUAL_ARRIVAL_CONNECTOR, externalReturnId: { startsWith: prefix } },
    select: { externalReturnId: true, orderId: true, warehouseId: true, qty: true },
  })
  if (rows.length === 0) return null
  const byId = new Map(rows.map((row) => [row.externalReturnId, row]))
  const same = rows.length === data.lines.length && data.lines.every((line) => {
    const row = byId.get(`${prefix}${scannedReturnLineKey(line.productId, line.reasonId)}`)
    if (!row?.qty || !toDecimal(row.qty).eq(toDecimal(line.qty))) return false
    return (row.orderId === null || row.orderId === data.orderId) && row.warehouseId === data.warehouseId
  })
  return same
    ? { success: true, replayed: true, message: 'This arrival was already booked; nothing was booked again.' }
    : { success: false, error: KEY_CONFLICT }
}

export async function bookReturnArrival(input: unknown): Promise<BookArrivalResult> {
  const session = await requirePermission('stock_control.adjust')
  const parsed = BookArrivalSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid arrival.' }
  const data = parsed.data
  try {
    // A repeat is answered first, also when the setup has changed since.
    const replay = await bookedUnderKey(data)
    if (replay) return replay
    const setup = await arrivalSetup()
    if (!setup.ok) return { success: false, error: setup.message }
    const warehouse = (await listArrivalWarehouses()).find((candidate) => candidate.id === data.warehouseId)
    if (!warehouse) return { success: false, error: 'An arrival can only be booked into a returns warehouse (Returns go to) or the goods-in warehouse. Nothing was booked.' }
    const order = await db.salesOrder.findUnique({ where: { id: data.orderId }, select: SCANNED_ORDER_SELECT })
    if (!order) return { success: false, error: 'Order not found.' }
    const confirmed = new Map((data.confirmedExtras ?? []).map((extra) => [extra.productId, toDecimal(extra.quantity)]))
    let result
    try {
      result = await bookManualArrival({
        requestId: data.requestKey,
        orderId: order.id,
        rma: shopOrderNumber(order),
        lines: data.lines,
        confirmsExtra: (productId, excess) => confirmed.get(productId)?.gte(excess) === true,
        // Goods-in is where a transfer of units already booked in elsewhere arrives.
        refuseBookedElsewhere: warehouse.kind === 'goods_in',
        warehouse,
        adjustmentReasonId: setup.adjustmentReasonId,
        userId: session.user.id,
      })
    } catch (error) {
      if (!(error instanceof RequestIdClaimedError || error instanceof ScannedReturnExistsError)) throw error
      // The same key committed while this one ran (a double click): answer with what is booked.
      return (await bookedUnderKey(data)) ?? { success: false, error: KEY_CONFLICT }
    }
    if (!result.ok) {
      return result.code === 'not_on_order'
        ? { success: false, error: result.message, extras: result.extras }
        : { success: false, error: result.message }
    }
    await pushArrivalStock(data.lines.map((line) => line.productId))
    revalidatePath('/stock-control/returns-in-transit')
    revalidatePath(`/sales/${order.id}`)
    revalidatePath('/sync')
    return { success: true, replayed: false, message: `Arrival booked into ${warehouse.code}.` }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Failed to book the arrival.' }
  }
}

/** The store's stock figures catch up after a booking; a failure here never turns a booked arrival into an error. */
async function pushArrivalStock(productIds: string[]) {
  try {
    const { enqueueStockSync } = await import('@/lib/shopping')
    await enqueueStockSync([...new Set(productIds)], 'IMS_CHANGE')
  } catch (error) {
    console.error('[returns] arrival stock sync failed', error instanceof Error ? error.name : typeof error)
  }
}
