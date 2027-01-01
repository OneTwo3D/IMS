import type { Prisma, PrismaClient, ProductType } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { businessDateYmd } from '@/lib/business-date'
import { getAverageUnitCost, getHistoricalAverageUnitCost } from '@/lib/cost-layers'
import { canAddStock } from '@/lib/domain/inventory/adjustment-reason-direction'
import { readDefaultReturnWarehouses } from '@/lib/domain/inventory/default-return-warehouse'
import { applyStockAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { closePrestartRefundTask, lockShopRefund, PRESTART_REFUND_ACTION, PRESTART_REFUND_CLOSE_LABELS, PRESTART_REFUND_ENTITY, PRESTART_REFUND_OUTCOMES } from './task'

/**
 * BOOKING THE GOODS OF A SHOP REFUND IMS COULD NOT BOOK BY ITSELF (switch `prestart_refund_booking_enabled`, off by default).
 *
 * A person says, per line of the refund record, whether the goods came back. What came back is added with the ordinary stock adjustment
 * (`applyStockAdjustment`), so movement, cost layer and journal are made together, under the adjustment reason named below. No sales order,
 * invoice or credit note row is ever written.
 *
 * CEILINGS. A line is never booked over what was refunded, nor a product over what the order had of it (all its order lines together) across the
 * order's refunds. Where that total is not known, and where a kit's parts go above today's recipe, the person must confirm the quantity was checked
 * against the shop order.
 *
 * ONCE ONLY. One transaction under the order's and the refund's advisory locks: the booking rows are read, the ceilings are checked, and the movements
 * and booking rows are written together. A repeated submission is recognised by its token and answers with what that submission booked, so the caller's
 * follow-ups (backorders, shop stock) still run when the first attempt stopped after its commit; they are safe to run twice.
 */

export const PRESTART_REFUND_BOOKING_SETTING_KEY = 'prestart_refund_booking_enabled'
/** OFF (default): the old stock system is the master and books returns first; IMS mirrors it. ON: IMS is the only place a return is booked. */
export const PRESTART_REFUND_IMS_MASTER_SETTING_KEY = 'prestart_refund_ims_is_master'
/** The adjustment reason the booked value goes to. IMS does not create it: an operator adds it, with the cost of goods sold account. */
export const PRESTART_REFUND_REASON_NAME = 'Return of an order sent before IMS'
export const PRESTART_REFUND_MOVEMENT_REFERENCE = 'PrestartRefund'
export const PRESTART_REFUND_BOOKED_ACTION = 'prestart_refund_booked'

const STOCKED: ReadonlySet<ProductType> = new Set(['SIMPLE', 'VARIANT', 'BOM'])
const TX_OPTIONS = { maxWait: 5000, timeout: 30000 }
const TOKEN_RE = /^[A-Za-z0-9-]{1,100}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const QUANTITY_RE = /^\d{1,7}(\.\d{1,4})?$/
const COST_RE = /^\d{1,9}(\.\d{1,6})?$/

type SettingClient = { setting: { findUnique(args: { where: { key: string } }): PromiseLike<{ value: string } | null> } }

const readFlag = async (client: SettingClient, key: string) => (await client.setting.findUnique({ where: { key } }))?.value === 'true'
export const readPrestartRefundBookingEnabled = (client: SettingClient) => readFlag(client, PRESTART_REFUND_BOOKING_SETTING_KEY)
export const readPrestartRefundImsIsMaster = (client: SettingClient) => readFlag(client, PRESTART_REFUND_IMS_MASTER_SETTING_KEY)

export type PrestartReturnReason = { ok: true; id: string; accountCode: string } | { ok: false; message: string }

const REASON_SETUP = `Add it under Settings → Inventory → Stock Adjustment Reasons: name "${PRESTART_REFUND_REASON_NAME}", adds stock, account = the cost of goods sold account.`

export async function readPrestartReturnReason(client: Pick<Prisma.TransactionClient, 'adjustmentReason'>): Promise<PrestartReturnReason> {
  const reasons = await client.adjustmentReason.findMany({
    where: { active: true, name: { equals: PRESTART_REFUND_REASON_NAME, mode: 'insensitive' } },
    select: { id: true, direction: true, accountCode: true },
  })
  const [reason] = reasons
  if (!reason) return { ok: false, message: `There is no active adjustment reason "${PRESTART_REFUND_REASON_NAME}". ${REASON_SETUP}` }
  if (reasons.length > 1) return { ok: false, message: `There are several active adjustment reasons called "${PRESTART_REFUND_REASON_NAME}". Keep one.` }
  if (!canAddStock(reason.direction)) return { ok: false, message: `The reason "${PRESTART_REFUND_REASON_NAME}" only removes stock. Let it add stock.` }
  const accountCode = reason.accountCode?.trim()
  if (!accountCode) return { ok: false, message: `The reason "${PRESTART_REFUND_REASON_NAME}" has no account. Give it the cost of goods sold account.` }
  return { ok: true, id: reason.id, accountCode }
}

type ItemProduct = { productId: string; sku: string; name: string; perUnit: Decimal }
export type PrestartLineKind = 'product' | 'kit' | 'unmatched' | 'gift_card' | 'no_stock'
type LineShape = { kind: PrestartLineKind; items: ItemProduct[] }

type ProductClient = Pick<Prisma.TransactionClient, 'product'>

/** The stocked products one unit of `productId` is made of, by today's recipes. */
async function kitComponents(client: ProductClient, productId: string, factor: Decimal, into: Map<string, ItemProduct>, depth: number): Promise<void> {
  const kit = await client.product.findUnique({
    where: { id: productId },
    select: { productComponents: { orderBy: { sortOrder: 'asc' }, select: { qty: true, component: { select: { id: true, sku: true, name: true, type: true, giftCard: true } } } } },
  })
  for (const { qty, component } of kit?.productComponents ?? []) {
    const perUnit = factor.times(qty.toString())
    // A gift card is never stock, also as a part of a kit: it is neither offered nor accepted.
    if (component.giftCard) continue
    if (component.type === 'KIT') {
      if (depth < 5) await kitComponents(client, component.id, perUnit, into, depth + 1)
    } else if (STOCKED.has(component.type)) {
      const seen = into.get(component.id)
      into.set(component.id, { productId: component.id, sku: component.sku, name: component.name, perUnit: seen ? seen.perUnit.plus(perUnit) : perUnit })
    }
  }
}

/** What a record line can bring back. */
async function lineShape(client: ProductClient, line: { productId: string | null; isGiftCard: boolean }): Promise<LineShape> {
  const product = line.productId
    ? await client.product.findUnique({ where: { id: line.productId }, select: { id: true, sku: true, name: true, type: true, giftCard: true } })
    : null
  if (line.isGiftCard || product?.giftCard) return { kind: 'gift_card', items: [] }
  // A parent product holds no stock: the person names the variant, as for a line that matched nothing.
  if (!product || product.type === 'VARIABLE') return { kind: 'unmatched', items: [] }
  if (product.type === 'KIT') {
    const into = new Map<string, ItemProduct>()
    await kitComponents(client, product.id, toDecimal(1), into, 1)
    return into.size > 0 ? { kind: 'kit', items: [...into.values()] } : { kind: 'no_stock', items: [] }
  }
  if (!STOCKED.has(product.type)) return { kind: 'no_stock', items: [] }
  return { kind: 'product', items: [{ productId: product.id, sku: product.sku, name: product.name, perUnit: toDecimal(1) }] }
}

/** The units of a line booked so far, and whether there is nothing left to ask about it. A kit line is answered once: its components are not kit units. */
function lineProgress(kind: PrestartLineKind, refunded: Decimal, bookings: ReadonlyArray<{ quantity: { toString(): string } }>): { booked: Decimal; done: boolean } {
  const booked = bookings.reduce((sum, row) => sum.plus(row.quantity.toString()), toDecimal(0))
  return { booked, done: bookings.length > 0 && (kind === 'kit' || booked.gte(refunded)) }
}

/**
 * The goods each line of one order is, by line id. Lines are the same goods when they share the shop's SKU or the matched product, directly or through
 * another line, so a line whose SKU is empty or unmatched on one refund still counts with the same product on another.
 */
function goodsKeys(lines: ReadonlyArray<{ id: string; sku: string; productId: string | null }>): Map<string, string> {
  const keys = new Map(lines.map((line) => [line.id, line.id]))
  const seen = new Map<string, string>()
  for (const line of lines) {
    for (const name of [line.sku && `sku:${line.sku}`, line.productId && `product:${line.productId}`]) {
      if (!name) continue
      const before = seen.get(name)
      if (before === undefined) { seen.set(name, line.id); continue }
      const from = keys.get(line.id)!
      const into = keys.get(before)!
      for (const [id, key] of keys) if (key === from) keys.set(id, into)
    }
  }
  return keys
}

/**
 * The most of a line's goods its order had, from the records of the same goods over the order's refunds. Never `orderedQuantity`: it is the quantity of
 * ONE order line, and the order may have more of the product on others. Null: not known.
 */
function orderLimit(line: { id: string }, orderLines: ReadonlyArray<{ id: string; orderQuantityLimit: { toString(): string } | null }>, goods: ReadonlyMap<string, string>): Decimal | null {
  return orderLines.reduce<Decimal | null>((most, row) => {
    if (row.orderQuantityLimit === null || goods.get(row.id) !== goods.get(line.id)) return most
    const value = toDecimal(row.orderQuantityLimit.toString())
    return most === null || value.gt(most) ? value : most
  }, null)
}

/** What today's recipe gives for a number of kits, at the precision a booking has. */
const recipeQuantity = (perUnit: Decimal, kits: Decimal): Decimal => roundQuantity(perUnit.times(kits), 4)

const orderLinesOf = (client: Pick<Prisma.TransactionClient, 'prestartRefundLine'>, record: { connector: string; externalOrderId: string }) =>
  client.prestartRefundLine.findMany({
    where: { record: { connector: record.connector, externalOrderId: record.externalOrderId } },
    select: { id: true, sku: true, productId: true, orderQuantityLimit: true, bookings: { select: { productId: true, quantity: true } } },
  })

const recordInclude = { lines: { orderBy: { lineNo: 'asc' as const }, include: { bookings: true } } }

/** The default unit cost: the warehouse's average, else the product's average over everything received; null when IMS holds no cost. */
async function averageUnitCost(client: Prisma.TransactionClient, productId: string, warehouseId: string): Promise<{ cost: Decimal; source: 'WAREHOUSE_AVERAGE' | 'PRODUCT_AVERAGE' } | null> {
  const here = await getAverageUnitCost(client, productId, warehouseId)
  if (here > 0) return { cost: roundQuantity(toDecimal(here), 6), source: 'WAREHOUSE_AVERAGE' }
  const ever = await getHistoricalAverageUnitCost(client, productId)
  return ever > 0 ? { cost: roundQuantity(toDecimal(ever), 6), source: 'PRODUCT_AVERAGE' } : null
}

type TaskRow = { id: string; gate: string; resolvedAt: Date | null }

const readTask = (client: Pick<Prisma.TransactionClient, 'refusedAction'>, shopRefundId: string): Promise<TaskRow | null> =>
  client.refusedAction.findFirst({ where: { entityType: PRESTART_REFUND_ENTITY, entityId: shopRefundId, action: PRESTART_REFUND_ACTION }, select: { id: true, gate: true, resolvedAt: true } })

/** Why this record cannot be booked from here, or null. */
async function bookingRefusal(
  client: Pick<Prisma.TransactionClient, 'shoppingOrderLink'>,
  record: { state: string; shopDeletedAt: Date | null; connector: string; externalOrderId: string },
  task: TaskRow | null,
): Promise<string | null> {
  if (record.state !== 'OPEN' || !task || task.resolvedAt) return 'This task is closed. Nothing more can be booked from it.'
  if (record.shopDeletedAt) return 'The refund no longer exists in the shop, so nothing more can be booked from it. Check what was booked (the stock history of the product names the order and refund), correct it with a stock adjustment if it is wrong, then close the task with its buttons on Sync > Exceptions.'
  if (task.gate === 'ORDER_NOT_HELD') return 'This order was not settled before IMS started: import the order instead of booking goods here.'
  if (task.gate !== 'ORDER_BEFORE_START') return 'IMS could not tell whether this order was sent before it started, so nothing can be booked here.'
  const link = await client.shoppingOrderLink.findUnique({
    // The connector column is an enum; the record holds the same value as text.
    where: { connector_externalOrderId: { connector: record.connector as never, externalOrderId: record.externalOrderId } },
    select: { order: { select: { outsideImsFulfilmentAt: true } } },
  })
  if (link && !link.order.outsideImsFulfilmentAt) return 'IMS now holds this order. Handle its refund on the order itself.'
  return null
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

export type PrestartBookingForm = {
  /** Why nothing can be booked; the rest is then empty. */
  refusal: string | null
  imsIsMaster: boolean
  /** The account the value is credited to; null when the reason is not set up. */
  reasonAccountCode: string | null
  /** Why nothing that came back can be booked yet: the adjustment reason is missing or wrong. */
  reasonProblem: string | null
  warehouses: Array<{ id: string; label: string }>
  /** Set only once IMS is the master. Before that the warehouse is where the old system booked the return, which only the person knows. */
  defaultWarehouseId: string | null
  lines: Array<{
    id: string
    label: string
    kind: PrestartLineKind
    refunded: string
    /** The quantity of the order line; null when not known. */
    ordered: string | null
    /** The most of this product the order had, over all its lines: what can be booked. Null: not known, so the person confirms. */
    limit: string | null
    /** Units of the line booked so far (0 for a kit line, which is answered once). */
    bookedUnits: number
    /** What is booked so far, in words: a kit's parts are listed, never summed (they are not kits). */
    progress: string
    done: boolean
    items: Array<{ productId: string; label: string; quantity: string; costs: Record<string, string | null> }>
  }>
  recentAdditions: Array<{ id: string; date: string; sku: string; quantity: string; warehouse: string; note: string | null }>
}

export async function loadPrestartRefundBookingForm(db: PrismaClient, recordId: string, options: { showCosts: boolean }): Promise<PrestartBookingForm | null> {
  const record = await db.prestartRefund.findUnique({ where: { id: recordId }, include: recordInclude })
  if (!record) return null
  const imsIsMaster = await readPrestartRefundImsIsMaster(db)
  const empty: PrestartBookingForm = { refusal: null, imsIsMaster, reasonAccountCode: null, reasonProblem: null, warehouses: [], defaultWarehouseId: null, lines: [], recentAdditions: [] }
  const refusal = await bookingRefusal(db, record, await readTask(db, record.externalRefundId))
  if (refusal) return { ...empty, refusal }
  // Without the reason no goods can be booked, but "did not come back" and "already corrected" need none.
  const reason = await readPrestartReturnReason(db)

  const warehouses = await db.warehouse.findMany({ where: { active: true }, orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } })
  const defaults = imsIsMaster ? (await readDefaultReturnWarehouses(db)).filter((row) => row.active) : []
  const productIds = new Set<string>()
  const orderLines = await orderLinesOf(db, record)
  const goods = goodsKeys(orderLines)
  const lines: PrestartBookingForm['lines'] = []
  for (const line of record.lines) {
    const shape = await lineShape(db, line)
    const refunded = toDecimal(line.refundedQuantity.toString())
    const { booked, done } = lineProgress(shape.kind, refunded, line.bookings)
    let progress = `booked ${booked.toString()}`
    if (shape.kind === 'kit') {
      const parts = new Map<string, Decimal>()
      for (const row of line.bookings) parts.set(row.productId, toDecimal(row.quantity.toString()).plus(parts.get(row.productId) ?? 0))
      const named = parts.size === 0 ? [] : await db.product.findMany({ where: { id: { in: [...parts.keys()] } }, select: { id: true, sku: true }, orderBy: { sku: 'asc' } })
      progress = named.length === 0 ? 'no parts booked' : `parts booked: ${named.map((row) => `${parts.get(row.id)!.toString()} x ${row.sku}`).join(', ')}`
    }
    const items: PrestartBookingForm['lines'][number]['items'] = []
    for (const item of shape.items) {
      productIds.add(item.productId)
      const costs: Record<string, string | null> = {}
      if (options.showCosts) {
        for (const warehouse of warehouses) costs[warehouse.id] = (await averageUnitCost(db, item.productId, warehouse.id))?.cost.toString() ?? null
      }
      const quantity = shape.kind === 'kit' ? recipeQuantity(item.perUnit, refunded) : refunded.minus(booked)
      items.push({ productId: item.productId, label: `${item.sku} ${item.name}`, quantity: quantity.toString(), costs })
    }
    lines.push({
      id: line.id,
      label: `${line.sku || 'no SKU'} ${line.name ?? ''}`.trim(),
      kind: shape.kind,
      refunded: refunded.toString(),
      ordered: line.orderedQuantity?.toString() ?? null,
      limit: orderLimit(line, orderLines, goods)?.toString() ?? null,
      bookedUnits: shape.kind === 'kit' ? 0 : booked.toNumber(),
      progress,
      done,
      items,
    })
  }
  const additions = productIds.size === 0 ? [] : await db.stockMovement.findMany({
    where: {
      productId: { in: [...productIds] },
      type: { in: ['ADJUSTMENT', 'RETURN_INBOUND'] },
      toWarehouseId: { not: null },
      createdAt: { gte: record.refundedOn ?? record.createdAt },
    },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: { id: true, createdAt: true, qty: true, note: true, product: { select: { sku: true } }, toWarehouse: { select: { code: true } } },
  })
  return {
    refusal: null,
    imsIsMaster,
    reasonAccountCode: reason.ok ? reason.accountCode : null,
    reasonProblem: reason.ok ? null : reason.message,
    warehouses: warehouses.map((row) => ({ id: row.id, label: `${row.code} ${row.name}` })),
    defaultWarehouseId: defaults[0]?.id ?? null,
    lines,
    recentAdditions: additions.map((row) => ({
      id: row.id,
      date: businessDateYmd(row.createdAt),
      sku: row.product.sku,
      quantity: toDecimal(row.qty.toString()).toString(),
      warehouse: row.toWarehouse?.code ?? '',
      note: row.note,
    })),
  }
}

// ---------------------------------------------------------------------------
// The booking
// ---------------------------------------------------------------------------

export const PRESTART_LINE_ANSWERS = ['CAME_BACK', 'DID_NOT_COME_BACK', 'ALREADY_CORRECTED', 'LATER'] as const
export type PrestartLineAnswer = (typeof PRESTART_LINE_ANSWERS)[number]

export type PrestartBookingItemInput = {
  /** The matched product or kit component; left out for a line that matched nothing, which names `sku`. */
  productId?: string
  sku?: string
  warehouseId: string
  quantity: string
  /** Blank: IMS's average cost. Zero is booked only when typed. */
  unitCost?: string
}

export type PrestartBookingInput = {
  recordId: string
  /** One per filled-in form; a repeat of the same submission books nothing more. */
  token: string
  externalReturnNumber?: string
  returnDate?: string
  /** `quantityChecked`: the person checked the quantity against the shop order; asked for where IMS cannot check it. */
  lines: Array<{ lineId: string; answer: PrestartLineAnswer; keepOpen?: boolean; quantityChecked?: boolean; items?: PrestartBookingItemInput[] }>
}

/** One stock addition of a submission: what the follow-ups of a stock adjustment need. */
export type PrestartBookedItem = { productId: string; warehouseId: string; warehouseName: string; quantity: number }

export type PrestartBookingResult =
  | { success: true; replayed: boolean; closed: boolean; booked: PrestartBookedItem[] }
  | { success: false; error: string }

class BookingRefused extends Error {}
const refuse = (message: string): never => { throw new BookingRefused(message) }

type PlannedItem = {
  lineId: string
  productId: string
  warehouseId: string
  quantity: Decimal
  unitCost: Decimal
  costSource: 'ENTERED' | 'WAREHOUSE_AVERAGE' | 'PRODUCT_AVERAGE'
}

const text = (value: unknown): string => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '')

/** The old system's return number and date, required while it is the stock master. */
function externalReturn(input: PrestartBookingInput, facts: { saleSettledOn: Date | null; openingStockCutoff: Date | null; now: Date }): { number: string; date: string } {
  const number = text(input.externalReturnNumber)
  const date = text(input.returnDate)
  if (!number || number.length > 64) refuse('Enter the Qoblex return number (64 characters at most): Qoblex books the return first.')
  const at = DATE_RE.test(date) ? new Date(`${date}T00:00:00Z`) : null
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== date) refuse('Enter the date of the Qoblex return.')
  if (date > businessDateYmd(facts.now)) refuse('The Qoblex return date is in the future.')
  if (facts.saleSettledOn && date < facts.saleSettledOn.toISOString().slice(0, 10)) refuse('The Qoblex return date is before the sale.')
  // A return Qoblex booked before the opening stock was counted is already in that count. Only its date is known, so the counting day itself is refused too.
  const countedOn = facts.openingStockCutoff ? businessDateYmd(facts.openingStockCutoff) : null
  if (countedOn && date < countedOn) refuse('A return booked before the opening stock was counted is already in IMS. Close the task as already corrected.')
  if (countedOn && date === countedOn) {
    refuse(`IMS cannot tell whether the opening stock count of ${countedOn} already included a return booked that day. Compare it with the count. If it was included, close the task on Sync > Exceptions with "${PRESTART_REFUND_OUTCOMES.ALREADY_CORRECTED}". If not, add it with a stock adjustment and close the task with "${PRESTART_REFUND_OUTCOMES.BOOKED_BY_HAND}".`)
  }
  return { number, date }
}

/**
 * Book what a person says came back for one refund record, and close the task when no line is left open. Refusals come back as `success: false`
 * with nothing written.
 */
export async function bookPrestartRefund(
  db: PrismaClient,
  input: PrestartBookingInput,
  context: { userId: string; openingStockCutoff: Date | null; now?: Date },
): Promise<PrestartBookingResult> {
  const now = context.now ?? new Date()
  const token = text(input.token)
  if (!TOKEN_RE.test(token)) return { success: false, error: 'Reload the page and try again.' }
  const head = await db.prestartRefund.findUnique({ where: { id: input.recordId }, select: { connector: true, externalOrderId: true, externalRefundId: true } })
  if (!head) return { success: false, error: 'That refund record does not exist.' }

  try {
    return await db.$transaction(async (tx): Promise<PrestartBookingResult> => {
      // The order first (two refunds of one order share a ceiling), then the refund (the task's own close buttons).
      await lockShopRefund(tx, `order:${head.connector}:${head.externalOrderId}`)
      await lockShopRefund(tx, head.externalRefundId)
      if (!(await readPrestartRefundBookingEnabled(tx))) refuse('Booking from a refund task is switched off.')
      const repeat = await tx.activityLog.findFirst({
        where: { entityType: 'SYNC', entityId: head.externalRefundId, action: PRESTART_REFUND_BOOKED_ACTION, metadata: { path: ['submission'], equals: token } },
        select: { metadata: true },
      })
      if (repeat) {
        const saved = repeat.metadata as { closed?: boolean; booked?: PrestartBookedItem[] }
        return { success: true, replayed: true, closed: saved.closed === true, booked: saved.booked ?? [] }
      }

      const record = await tx.prestartRefund.findUniqueOrThrow({ where: { id: input.recordId }, include: recordInclude })
      const task = await readTask(tx, record.externalRefundId)
      const blocked = await bookingRefusal(tx, record, task)
      if (blocked) refuse(blocked)
      const imsIsMaster = await readPrestartRefundImsIsMaster(tx)

      const orderLines = await orderLinesOf(tx, record)
      const goods = goodsKeys(orderLines)
      /** Units booked over every record of this order, per goods as the shop named them; and per kit part, which is counted in its own units. */
      const bookedOnOrder = new Map<string, Decimal>()
      const partsOnOrder = new Map<string, Decimal>()
      const addTo = (map: Map<string, Decimal>, key: string, quantity: Decimal) => map.set(key, quantity.plus(map.get(key) ?? 0))
      for (const line of orderLines) {
        for (const row of line.bookings) {
          addTo(bookedOnOrder, goods.get(line.id)!, toDecimal(row.quantity.toString()))
          addTo(partsOnOrder, `${goods.get(line.id)!}/${row.productId}`, toDecimal(row.quantity.toString()))
        }
      }

      const answers = new Map(input.lines.map((line) => [line.lineId, line]))
      if (answers.size !== input.lines.length || input.lines.some((answer) => !record.lines.some((line) => line.id === answer.lineId))) {
        refuse('The form does not match this refund. Reload the page.')
      }
      const planned: PlannedItem[] = []
      const answered: Array<{ lineId: string; answer: PrestartLineAnswer; quantityChecked?: boolean }> = []
      let open = false
      for (const line of record.lines) {
        const shape = await lineShape(tx, line)
        const refunded = toDecimal(line.refundedQuantity.toString())
        const progress = lineProgress(shape.kind, refunded, line.bookings)
        const label = line.sku || line.name || `line ${line.lineNo}`
        const answer = answers.get(line.id)
        if (progress.done) {
          if (answer && answer.answer !== 'LATER') refuse(`${label}: already booked. Reload the page.`)
          continue
        }
        if (!answer || !PRESTART_LINE_ANSWERS.includes(answer.answer)) refuse(`${label}: say whether it came back.`)
        const said = answer!.answer
        const checked = answer!.quantityChecked === true
        answered.push({ lineId: line.id, answer: said, ...(checked && said === 'CAME_BACK' ? { quantityChecked: true } : {}) })
        if (said === 'LATER') { open = true; continue }
        if (shape.kind === 'gift_card' && said !== 'DID_NOT_COME_BACK') refuse(`${label}: a gift card is never stock. Answer "did not come back".`)
        if (said !== 'CAME_BACK') continue
        if (shape.kind === 'no_stock') refuse(`${label}: this is not a stock item, so nothing can be booked for it.`)
        const items = (answer!.items ?? []).filter((item) => !(shape.kind === 'kit' && /^0*(\.0*)?$/.test(text(item.quantity))))
        if (items.length === 0) refuse(`${label}: enter what came back.`)
        if (shape.kind !== 'kit' && items.length !== 1) refuse(`${label}: book one quantity into one warehouse at a time.`)
        const limit = orderLimit(line, orderLines, goods)
        if (limit === null && !checked) {
          refuse(`${label}: IMS does not know how many the order had. Check the quantity against the order in the shop, and tick that you did.`)
        }
        const used = new Set<string>()
        for (const item of items) {
          let productId: string
          if (shape.kind === 'unmatched') {
            const sku = text(item.sku)
            const product = sku ? await tx.product.findUnique({ where: { sku }, select: { id: true, type: true, giftCard: true } }) : null
            if (!product) refuse(`${label}: no product with SKU "${sku}". Enter the SKU of the product that came back.`)
            if (!STOCKED.has(product!.type) || product!.giftCard) refuse(`${label}: "${sku}" does not hold stock.`)
            productId = product!.id
          } else {
            const match = shape.items.find((row) => row.productId === item.productId)
            if (!match) refuse(`${label}: that product is not part of this line. Reload the page.`)
            productId = match!.productId
          }
          if (used.has(productId)) refuse(`${label}: the same product is entered twice.`)
          used.add(productId)
          const quantityText = text(item.quantity)
          if (!QUANTITY_RE.test(quantityText) || toDecimal(quantityText).lte(0)) refuse(`${label}: enter a quantity above zero, with 4 decimal places at most.`)
          const quantity = toDecimal(quantityText)
          const key = goods.get(line.id)!
          if (shape.kind === 'kit') {
            const perUnit = shape.items.find((row) => row.productId === productId)!.perUnit
            const onOrder = quantity.plus(partsOnOrder.get(`${key}/${productId}`) ?? 0)
            // The recipe may have changed since the sale, so more than it gives is possible: but only after a look at the order.
            if (!checked && (quantity.gt(recipeQuantity(perUnit, refunded)) || (limit !== null && onOrder.gt(recipeQuantity(perUnit, limit))))) {
              refuse(`${label}: this is more than today's recipe gives for the kits refunded. Check it against the order in the shop, and tick that you did.`)
            }
            addTo(partsOnOrder, `${key}/${productId}`, quantity)
          } else {
            if (progress.booked.plus(quantity).gt(refunded)) {
              refuse(`${label}: ${refunded.toString()} was refunded and ${progress.booked.toString()} is booked already.`)
            }
            const total = quantity.plus(bookedOnOrder.get(key) ?? 0)
            if (limit !== null && total.gt(limit)) {
              refuse(`${label}: the order had ${limit.toString()} of this product, and with this ${total.toString()} would be booked over its refunds. Nothing was booked.`)
            }
            addTo(bookedOnOrder, key, quantity)
          }
          const warehouseId = text(item.warehouseId)
          const warehouse = warehouseId ? await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { active: true } }) : null
          if (!warehouse?.active) refuse(`${label}: choose the warehouse that has the goods.`)
          const typed = text(item.unitCost)
          let unitCost: Decimal
          let costSource: PlannedItem['costSource']
          if (typed) {
            if (!COST_RE.test(typed)) refuse(`${label}: the unit cost is a number of pounds, zero or more, with 6 decimal places at most.`)
            unitCost = toDecimal(typed)
            costSource = 'ENTERED'
          } else {
            const average = await averageUnitCost(tx, productId, warehouseId)
            if (!average) refuse(`${label}: IMS holds no cost for this product. Enter a unit cost (0 only if it really cost nothing).`)
            unitCost = average!.cost
            costSource = average!.source
          }
          planned.push({ lineId: line.id, productId, warehouseId, quantity, unitCost, costSource })
          // A line booked only in part stays open when the person says more is coming.
          if (answer!.keepOpen === true && shape.kind !== 'kit' && progress.booked.plus(quantity).lt(refunded)) open = true
        }
      }
      if (answered.every((row) => row.answer === 'LATER') && answered.length > 0) refuse('Answer at least one line.')
      if (answered.length === 0 && record.lines.length === 0) refuse('No goods are named on this refund. Close the task with its buttons.')
      const returned = !imsIsMaster && planned.length > 0
        ? externalReturn(input, { saleSettledOn: record.saleSettledOn, openingStockCutoff: context.openingStockCutoff, now })
        : null
      const reason = planned.length > 0 ? await readPrestartReturnReason(tx) : null
      if (reason && !reason.ok) refuse(reason.message)

      // One order of stock-level locks for every booking.
      planned.sort((a, b) => `${a.productId}/${a.warehouseId}`.localeCompare(`${b.productId}/${b.warehouseId}`))
      const booked: PrestartBookedItem[] = []
      for (const item of planned) {
        const applied = await applyStockAdjustment({
          tx,
          productId: item.productId,
          warehouseId: item.warehouseId,
          qty: item.quantity.toNumber(),
          reasonId: (reason as Extract<PrestartReturnReason, { ok: true }>).id,
          note: `order ${record.externalOrderNumber}, shop refund ${record.externalRefundId}${returned ? `, Qoblex return ${returned.number}` : ''}`,
          unitCostBase: item.unitCost.toNumber(),
          referenceType: PRESTART_REFUND_MOVEMENT_REFERENCE,
          referenceId: record.id,
          idempotencyToken: `prestart-refund.${token}.${item.lineId}.${item.productId}`,
          // The journal belongs to the day the return was first booked: one before IMS took the journals over is never sent (the old system sent it).
          ...(returned ? { journalDate: returned.date } : {}),
        })
        if (applied.replayed) refuse('This booking was already made. Reload the page.')
        await tx.prestartRefundBooking.create({
          data: {
            lineId: item.lineId,
            productId: item.productId,
            warehouseId: item.warehouseId,
            quantity: item.quantity.toString(),
            unitCostBase: item.unitCost.toString(),
            costSource: item.costSource,
            externalReturnNumber: returned?.number ?? null,
            movementId: applied.movementId,
          },
        })
        await logActivityInTransaction(tx, {
          userId: context.userId,
          entityType: 'STOCK_ADJUSTMENT',
          entityId: item.productId,
          action: 'adjusted',
          tag: 'stock',
          description: `Booked a return for order ${record.externalOrderNumber}: ${applied.productSku} +${item.quantity.toString()} at ${applied.warehouseName}`,
        })
        booked.push({ productId: item.productId, warehouseId: item.warehouseId, warehouseName: applied.warehouseName, quantity: item.quantity.toNumber() })
      }

      let closed = false
      if (!open) {
        const hasBooking = planned.length > 0 || record.lines.some((line) => line.bookings.length > 0)
        const outcome = hasBooking ? 'BOOKED' : answered.some((row) => row.answer === 'ALREADY_CORRECTED') ? 'ALREADY_CORRECTED' : 'NOTHING_CAME_BACK'
        closed = await closePrestartRefundTask(tx, { taskId: task!.id, shopRefundId: record.externalRefundId, outcome, userId: context.userId })
        if (!closed) refuse('This task was closed meanwhile. Nothing was booked.')
        await logActivityInTransaction(tx, {
          userId: context.userId,
          entityType: 'SYNC',
          entityId: record.externalRefundId,
          action: 'prestart_refund_task_closed',
          tag: 'sync',
          description: `Closed the task for shop refund ${record.externalRefundId} (order ${record.externalOrderNumber}): ${PRESTART_REFUND_CLOSE_LABELS[outcome]!.toLowerCase()}.`,
          metadata: { refusedActionId: task!.id, externalRefundId: record.externalRefundId, outcome },
        })
      }
      await logActivityInTransaction(tx, {
        userId: context.userId,
        entityType: 'SYNC',
        entityId: record.externalRefundId,
        action: PRESTART_REFUND_BOOKED_ACTION,
        tag: 'stock',
        description: `Saved the goods answer for shop refund ${record.externalRefundId} (order ${record.externalOrderNumber}): ${planned.length} stock booking(s).`,
        metadata: { submission: token, closed, booked, answers: answered, ...(returned ? { externalReturnNumber: returned.number, returnDate: returned.date } : {}) },
      })
      return { success: true, replayed: false, closed, booked }
    }, TX_OPTIONS)
  } catch (error) {
    if (error instanceof BookingRefused) return { success: false, error: error.message }
    throw error
  }
}
