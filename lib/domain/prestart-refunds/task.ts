import { randomUUID } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { PRESTART_REFUND_TASK_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { ensurePrestartRefundRecord, type PrestartRefundRecordInput } from './record'

/**
 * THE TASK FOR A SHOP REFUND IMS CANNOT BOOK.
 *
 * A refund of an order IMS does not hold (it was sent before IMS started) leaves no trace in IMS, and one recorded on an order held only as history brings
 * no stock back. Either way only a person knows whether goods arrived, so IMS raises one task per shop refund under Sync > Exceptions. It has no stock,
 * cost, invoice, credit note or ledger effect.
 *
 * ONE ROW PER SHOP REFUND, INSERTED ONCE. `recordRefusedAction` reopens a closed row when it is raised again; this writer never reopens one, so a task a
 * person closed stays closed however often the shop delivers the refund again. Only an OPEN task's wording is retold, when its refund is left to it.
 *
 * NO PERSONAL DATA AND NO SHOP FREE TEXT: order number, refund id, date, SKUs, quantities, amount and currency only.
 */

export const PRESTART_REFUND_ENTITY = 'SHOP_REFUND'
export const PRESTART_REFUND_ACTION = 'PRESTART_REFUND'

export type PrestartRefundGate = 'ORDER_BEFORE_START' | 'ORDER_NOT_HELD' | 'CUTOFF_MISSING'

/** How a person closes a task. */
export const PRESTART_REFUND_OUTCOMES = {
  BOOKED_BY_HAND: 'Goods booked in by hand',
  NOTHING_CAME_BACK: 'Nothing came back',
  ALREADY_CORRECTED: 'Already corrected',
} as const
export type PrestartRefundOutcome = keyof typeof PRESTART_REFUND_OUTCOMES

/** Every outcome a record can hold: the ones a person chooses with the buttons, the guided booking's, and the ones IMS sets itself. */
export const PRESTART_REFUND_CLOSE_LABELS: Record<string, string> = { ...PRESTART_REFUND_OUTCOMES, BOOKED: 'Goods booked into stock', ORDER_IMPORTED: 'Order imported', REFUND_DELETED: 'Refund deleted in the shop' }

/** Decided by the owner: IMS never credits an invoice it did not make. */
export const PRESTART_REFUND_CREDIT_NOTE_REMINDER = 'IMS makes no credit note for this refund. Check that Xero has one: Xeroom makes it while it is installed; after that finance makes it by hand in Xero.'

export const PRESTART_REFUND_GIFT_CARD_REMINDER = 'A gift card was on this refund: check that the card was cancelled.'

export type PrestartRefundFacts = {
  shopRefundId: string
  shopOrderId: string
  orderNumber: string
  /** The day the refund was made (YYYY-MM-DD), null when unreadable. */
  refundedOn: string | null
  lines: Array<{ sku: string; quantity: number }>
  amount: string | null
  currency: string | null
  /** The store never marked the order as sent. */
  neverCompleted: boolean
  /** Set only for an order IMS holds as history. */
  salesOrderId?: string
  /** The refund is left to this task: it is not recorded on the order. */
  diverted?: boolean
}

/**
 * Which task a shop refund of an order IMS does not book needs, or null for none.
 * With no opening-stock instant on record nothing is classed as sent before IMS started. A refund made before the instant is already in the opening count.
 */
export function classifyPrestartRefund(input: { openingStockCutoff: Date | null; orderSettledAt: Date | null; refundedAt: Date | null }): PrestartRefundGate | null {
  const { openingStockCutoff, orderSettledAt, refundedAt } = input
  if (openingStockCutoff === null) return 'CUTOFF_MISSING'
  if (orderSettledAt === null || orderSettledAt.getTime() >= openingStockCutoff.getTime()) return 'ORDER_NOT_HELD'
  if (refundedAt !== null && refundedAt.getTime() < openingStockCutoff.getTime()) return null
  return 'ORDER_BEFORE_START'
}

/** Said once, so a person looks before they book: the same goods may already have been corrected. */
const BOOK_IF_OWED = 'Check whether the stock was already corrected; if goods came back and it was not, book them into stock by hand.'

/** Fixed wording: what the task asks of the person. */
export function describePrestartRefundTask(gate: PrestartRefundGate, facts: Pick<PrestartRefundFacts, 'neverCompleted' | 'salesOrderId' | 'diverted'>, hasGiftCard = false): string {
  const text = gate === 'CUTOFF_MISSING'
    ? 'The opening-stock date is not recorded, so IMS cannot tell whether this order was sent before it started. Check the order before booking anything into stock.'
    : gate === 'ORDER_NOT_HELD'
      ? 'This order was not settled before IMS started, so it should be in IMS. Import the order instead of booking goods from this task, then check the refund on it. IMS closes this task once it holds the order with the refund recorded on it, unless it took the order in as history with no stock back.'
      : facts.diverted
        ? 'IMS holds this order as history only, so the refund is not recorded on the order and IMS asks for no credit note. ' + BOOK_IF_OWED
        : facts.salesOrderId
        ? 'IMS holds this order as history only. The refund is recorded on it, but the units were counted as cancelled before sending, so no stock came back. ' + BOOK_IF_OWED
        : 'This order was sent before IMS started, so IMS does not hold it. ' + BOOK_IF_OWED
  const sent = facts.neverCompleted ? `${text} The shop never marked this order as sent, so probably nothing needs to come back.` : text
  return hasGiftCard ? `${sent} ${PRESTART_REFUND_GIFT_CARD_REMINDER}` : sent
}

type TaskClient = { $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> }

type TaskKey = { entityType: string; entityId: string; action: string }
const taskKey = (shopRefundId: string): TaskKey => ({ entityType: PRESTART_REFUND_ENTITY, entityId: shopRefundId, action: PRESTART_REFUND_ACTION })

/** Also the lock of the guided booking (booking.ts). */
export const lockShopRefund = (tx: Prisma.TransactionClient, shopRefundId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(${PRESTART_REFUND_TASK_LOCK_NAMESPACE}::int4, hashtext(${shopRefundId}))`

/**
 * Write the task of a shop refund unless one exists (open or closed, whatever its gate), and its record unless that exists, in one transaction. Returns
 * whether this call made the task. Throws when it cannot be written.
 */
export async function insertPrestartRefundTask(db: TaskClient, gate: PrestartRefundGate, facts: PrestartRefundFacts, record: PrestartRefundRecordInput): Promise<boolean> {
  const hasGiftCard = record.lines.some((line) => line.isGiftCard)
  return db.$transaction(async (tx) => {
    await lockShopRefund(tx, facts.shopRefundId)
    const existing = await tx.refusedAction.findFirst({ where: taskKey(facts.shopRefundId), select: { id: true, resolvedAt: true, detail: true } })
    if (existing) {
      // A task made before records existed. Its wording gains the gift card reminder; whether it is open or closed does not change.
      const made = await ensurePrestartRefundRecord(tx, facts, record, existing)
      if (made && hasGiftCard && existing.detail && !existing.detail.includes(PRESTART_REFUND_GIFT_CARD_REMINDER)) {
        await tx.refusedAction.update({ where: { id: existing.id }, data: { detail: `${existing.detail} ${PRESTART_REFUND_GIFT_CARD_REMINDER}` } })
      }
      return false
    }
    const intent: Prisma.InputJsonObject = {
      orderNumber: facts.orderNumber,
      shopOrderId: facts.shopOrderId,
      refundedOn: facts.refundedOn,
      lines: facts.lines,
      amount: facts.amount,
      currency: facts.currency,
      ...(facts.salesOrderId ? { salesOrderId: facts.salesOrderId } : {}),
    }
    await tx.refusedAction.create({
      data: {
        id: randomUUID(),
        entityType: PRESTART_REFUND_ENTITY,
        entityId: facts.shopRefundId,
        action: PRESTART_REFUND_ACTION,
        gate,
        permanence: 'PERMANENT',
        severity: 'MEDIUM',
        intent,
        detail: describePrestartRefundTask(gate, facts, hasGiftCard),
      },
    })
    await ensurePrestartRefundRecord(tx, facts, record, { resolvedAt: null })
    return true
  })
}

/**
 * An OPEN task made before its order was held may say IMS does not hold it (or that it should be imported). Once the refund is left to the task, its opening
 * sentences, gate and order id say so; whatever was added to the text since stays. A closed task is not touched. Call while holding the refund's task lock.
 */
export async function retellDivertedPrestartRefundTask(tx: Prisma.TransactionClient, shopRefundId: string, salesOrderId: string): Promise<void> {
  const task = await tx.refusedAction.findFirst({ where: { ...taskKey(shopRefundId), resolvedAt: null }, select: { id: true, gate: true, detail: true, intent: true } })
  if (!task) return
  const opening = (gate: string, facts: { salesOrderId?: string; diverted?: boolean }) => describePrestartRefundTask(gate as PrestartRefundGate, { neverCompleted: false, ...facts })
  const now = opening('ORDER_BEFORE_START', { diverted: true })
  let detail = task.detail ?? ''
  if (!detail.includes(now)) {
    const before = [opening(task.gate, {}), opening(task.gate, { salesOrderId })].find((sentences) => detail.includes(sentences))
    detail = before ? detail.replace(before, now) : `${now} ${detail}`.trim()
  }
  const intent = task.intent && typeof task.intent === 'object' && !Array.isArray(task.intent) ? task.intent as Prisma.JsonObject : {}
  await tx.refusedAction.updateMany({
    where: { id: task.id, resolvedAt: null },
    data: { gate: 'ORDER_BEFORE_START', detail, intent: { ...intent, salesOrderId } as Prisma.InputJsonObject },
  })
}

/**
 * Close an open task and its record together, inside the caller's transaction (which writes the audit entry). Returns false when it was already closed.
 * `userId` is null when IMS closes it.
 */
export async function closePrestartRefundTask(
  tx: Prisma.TransactionClient,
  input: { taskId: string; shopRefundId: string; outcome: string; userId: string | null },
): Promise<boolean> {
  await lockShopRefund(tx, input.shopRefundId)
  const closedAt = new Date()
  const { count } = await tx.refusedAction.updateMany({
    where: { id: input.taskId, action: PRESTART_REFUND_ACTION, resolvedAt: null },
    data: { resolvedAt: closedAt, resolution: input.userId ? 'OPERATOR_CONFIRMED' : input.outcome },
  })
  if (count === 0) return false
  await tx.prestartRefund.updateMany({
    where: { externalRefundId: input.shopRefundId, state: 'OPEN' },
    data: { state: 'CLOSED', closeOutcome: input.outcome, closedByUserId: input.userId, closedAt },
  })
  return true
}

/** The shop refund ids (of those given) that already have a task, open or closed. */
export async function prestartRefundTaskIds(db: Pick<Prisma.TransactionClient, 'refusedAction'>, shopRefundIds: readonly string[]): Promise<Set<string>> {
  if (shopRefundIds.length === 0) return new Set()
  const rows = await db.refusedAction.findMany({
    where: { entityType: PRESTART_REFUND_ENTITY, entityId: { in: [...shopRefundIds] }, action: PRESTART_REFUND_ACTION },
    select: { entityId: true },
  })
  return new Set(rows.map((row) => row.entityId))
}

/** The one-line summary of a task's refund for the Exceptions page. */
export function prestartRefundSummary(entityId: string, intent: unknown): string {
  const record = intent && typeof intent === 'object' && !Array.isArray(intent) ? intent as { refundedOn?: unknown; lines?: unknown; amount?: unknown; currency?: unknown } : {}
  const lines = Array.isArray(record.lines)
    ? record.lines.flatMap((line) => (line && typeof line === 'object' && typeof (line as { sku?: unknown }).sku === 'string'
      ? [`${Number((line as { quantity?: unknown }).quantity)} x ${(line as { sku: string }).sku || 'item with no SKU'}`] : []))
    : []
  const date = typeof record.refundedOn === 'string' ? ` of ${record.refundedOn}` : ''
  const money = typeof record.amount === 'string' ? ` Amount: ${typeof record.currency === 'string' ? `${record.currency} ` : ''}${record.amount}.` : ''
  return `Shop refund ${entityId}${date}. ${lines.length > 0 ? `Items: ${lines.join(', ')}.` : 'No items named (money only).'}${money}`
}
