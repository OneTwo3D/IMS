import { Prisma } from '@/app/generated/prisma/client'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'

/**
 * WHAT A WAITING REFUND KEEPS (SalesOrderRefund.heldEntries), and the one write of "paid" (settledAt).
 *
 * `unearned` holds the DR Unearned Revenue / CR Sales journal staged for the refund and not queued (at most one request, in the shape of
 * accountingRetrySyncs; empty when the refund took nothing out of Unearned Revenue). The credit note is not stored: it is built from the refund's
 * own lines when it is queued, on the same path and behind the same checks as any other credit note, so "waiting" alone records that it is owed.
 * `stampsBefore` are the order's "revenue deferred" and "inventory allocated" marks before this refund, put back if a smaller payment turns a full
 * refund into a partial one.
 */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The held journal's own key: the immediate allocation journal of the same refund already uses `...:unearned-reversal`. */
export const heldUnearnedReversalKey = (refundId: string) => `sales-order-refund:${refundId}:unearned-reversal-paid`

export const REFUND_ORDER_STAMP_FIELDS = [
  'revenueDeferredDate', 'revenueDeferredBatchRef', 'revenueDeferralBasis', 'revenueDeferralEventAt',
  'inventoryAllocatedDate', 'inventoryAllocatedBatchRef', 'allocationBatchSyncLogId', 'allocationBatchConnector', 'allocationBatchAccountCode',
] as const
export type RefundOrderStampField = typeof REFUND_ORDER_STAMP_FIELDS[number]

export const REFUND_ORDER_STAMP_SELECT = Object.fromEntries(REFUND_ORDER_STAMP_FIELDS.map((field) => [field, true])) as Record<RefundOrderStampField, true>

/** The marks to write back on an order that stops being refunded in full: those it has lost, from what a waiting refund saw before it. */
export function orderStampsToRestore(
  current: Partial<Record<RefundOrderStampField, unknown>>,
  marks: ReadonlyArray<RefundHeldEntries['stampsBefore']>,
): Pick<Prisma.SalesOrderUncheckedUpdateInput, RefundOrderStampField> {
  const restore: Partial<Record<RefundOrderStampField, Date | string>> = {}
  for (const field of REFUND_ORDER_STAMP_FIELDS) {
    if (current[field] != null) continue
    const value = marks.find((mark) => mark[field] != null)?.[field]
    if (value != null) restore[field] = field.endsWith('Date') || field.endsWith('At') ? new Date(value) : value
  }
  return restore as Pick<Prisma.SalesOrderUncheckedUpdateInput, RefundOrderStampField>
}

/**
 * A refund is about to clear the order's marks (the order is refunded in full). A refund still waiting on the order may be withdrawn or paid
 * smaller, which puts them back from what IT saw before it, and a mark the nightly batch set after it was made is not in that: record it now.
 */
export async function keepOrderStampsForWaitingRefunds(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  if ((await tx.returnCase.count({ where: { orderId } })) === 0) return // only a return case's refund waits
  const waiting = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null, paymentState: REFUND_PAYMENT_WAITING }, select: { id: true, heldEntries: true } })
  if (waiting.length === 0) return
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: REFUND_ORDER_STAMP_SELECT })
  for (const refund of waiting) {
    const held = parseRefundHeldEntries(refund.heldEntries)
    if (!held) continue
    const stampsBefore = { ...held.stampsBefore }
    for (const field of REFUND_ORDER_STAMP_FIELDS) {
      const value = order[field]
      if (stampsBefore[field] == null && value != null) stampsBefore[field] = value instanceof Date ? value.toISOString() : value
    }
    await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { heldEntries: refundHeldEntries({ unearned: held.unearned, stampsBefore, asked: held.asked }) } })
  }
}

export type RefundHeldEntries = {
  version: 1
  unearned: unknown[]
  /** Dates as ISO strings; absent or null where the order had no mark. */
  stampsBefore: Partial<Record<RefundOrderStampField, string | null>>
  /** What was asked for, kept when the amount paid differed (the refund's own totals then carry what was paid). */
  asked?: { totalForeign: string; totalBase: string }
}

export function refundHeldEntries(input: { unearned: unknown[]; stampsBefore: Record<string, unknown>; asked?: RefundHeldEntries['asked'] }): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify({ version: 1, unearned: input.unearned, stampsBefore: input.stampsBefore, ...(input.asked ? { asked: input.asked } : {}) })) as Prisma.InputJsonValue
}

export function parseRefundHeldEntries(value: unknown): RefundHeldEntries | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.unearned) || !isRecord(value.stampsBefore)) return null
  return value as unknown as RefundHeldEntries
}

export type RefundSettlementRoute = 'WOOCOMMERCE' | 'PROVIDER' | 'BY_HAND' | 'STORE_CREDIT'
export const REFUND_SETTLEMENT_ROUTES: readonly RefundSettlementRoute[] = ['WOOCOMMERCE', 'PROVIDER', 'BY_HAND', 'STORE_CREDIT']

/**
 * THE ONLY WRITE OF settledAt. Used by settleRefund (a refund that waited) and by the refund service for store credit (paid in the transaction that
 * creates the refund). The caller decides, under the order lock, that the refund may be marked.
 */
export async function markRefundSettledTx(
  tx: Prisma.TransactionClient,
  input: { refundId: string; how: RefundSettlementRoute; at: Date; data?: Omit<Prisma.SalesOrderRefundUpdateInput, 'paymentState' | 'settledAt' | 'settledBy'> },
): Promise<void> {
  await tx.salesOrderRefund.update({
    where: { id: input.refundId },
    data: { ...input.data, paymentState: REFUND_PAYMENT_SETTLED, settledAt: input.at, settledBy: input.how },
  })
}
