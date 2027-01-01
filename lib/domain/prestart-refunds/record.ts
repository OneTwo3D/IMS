import type { Prisma } from '@/app/generated/prisma/client'

/**
 * THE RECORD OF A SHOP REFUND IMS CANNOT BOOK: what the shop stated, kept beside the task (task.ts) so it can still be read once the task is closed.
 * Written only by `insertPrestartRefundTask`, under the refund's advisory lock, and never rewritten; only its close fields change, with the task.
 *
 * NO PERSONAL DATA: shop ids and order number, dates, SKUs, product names, quantities and the refunded amount. Nothing here books stock, cost, a journal or a
 * credit note.
 */

export type PrestartRefundRecordLine = {
  /** As the shop stated it; empty for a line with no SKU. */
  sku: string
  name: string | null
  refundedQuantity: number
  /** Null when the shop's order did not say which line this refunds. */
  orderedQuantity: number | null
  /** All the order's units of this product, over however many lines: the booking ceiling. Null when the order was not read. */
  orderQuantityLimit: number | null
  productId: string | null
  /** The shop's id of the refunded order line, when the refund names it. Null: not named, never guessed here. */
  externalLineItemId: number | null
  isGiftCard: boolean
  isKit: boolean
}

export type PrestartRefundRecordInput = {
  connector: string
  /** YYYY-MM-DD, null when unreadable. */
  saleSettledOn: string | null
  lines: PrestartRefundRecordLine[]
}

export type PrestartRefundRecordHeader = {
  shopRefundId: string
  shopOrderId: string
  orderNumber: string
  refundedOn: string | null
  amount: string | null
  currency: string | null
}

export type PrestartRefundTaskState = { resolvedAt: Date | null }

const dateOnly = (value: string | null): Date | null => {
  const at = value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null
  return at && !Number.isNaN(at.getTime()) ? at : null
}
/** A quantity the column (12,4) can hold; anything else is not a quantity of goods. */
const fits = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0 && value < 1e8

/** The input lines the record holds, in line-number order. */
const storedLines = (input: PrestartRefundRecordInput) => input.lines.filter((line) => fits(line.refundedQuantity))

/** Give a record made before line ids were stored the ids its refund names. Only a line that is the same as the refund's line, and has none yet. */
export async function fillPrestartRefundLineIds(tx: Prisma.TransactionClient, shopRefundId: string, input: PrestartRefundRecordInput): Promise<void> {
  for (const [index, line] of storedLines(input).entries()) {
    if (line.externalLineItemId === null) continue
    await tx.prestartRefundLine.updateMany({
      where: { record: { connector: input.connector, externalRefundId: shopRefundId }, lineNo: index + 1, sku: line.sku, refundedQuantity: line.refundedQuantity, externalLineItemId: null },
      data: { externalLineItemId: line.externalLineItemId },
    })
  }
}

/** The outcome and person of a close made before the refund had a record (the activity log is the only note of it). */
async function closeFromActivity(tx: Prisma.TransactionClient, shopRefundId: string): Promise<{ closeOutcome: string | null; closedByUserId: string | null }> {
  const entry = await tx.activityLog.findFirst({
    // A person's close, or IMS's own when the order arrived.
    where: { entityType: 'SYNC', entityId: shopRefundId, action: { in: ['prestart_refund_task_closed', 'prestart_refund_task_order_imported'] } },
    orderBy: { createdAt: 'desc' },
    select: { userId: true, metadata: true },
  })
  const outcome = entry?.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? (entry.metadata as { outcome?: unknown }).outcome : null
  return { closeOutcome: typeof outcome === 'string' ? outcome : null, closedByUserId: entry?.userId ?? null }
}

/** Write the record unless the refund has one. Call only while holding the refund's task lock. Returns whether this call made it. */
export async function ensurePrestartRefundRecord(
  tx: Prisma.TransactionClient,
  header: PrestartRefundRecordHeader,
  input: PrestartRefundRecordInput,
  task: PrestartRefundTaskState,
): Promise<boolean> {
  const key = { connector: input.connector, externalRefundId: header.shopRefundId }
  if (await tx.prestartRefund.findUnique({ where: { connector_externalRefundId: key }, select: { id: true } })) return false
  await tx.prestartRefund.create({
    data: {
      ...key,
      externalOrderId: header.shopOrderId,
      externalOrderNumber: header.orderNumber,
      refundedOn: dateOnly(header.refundedOn),
      saleSettledOn: dateOnly(input.saleSettledOn),
      currency: header.currency,
      amount: header.amount,
      ...(task.resolvedAt ? { state: 'CLOSED' as const, closedAt: task.resolvedAt, ...(await closeFromActivity(tx, header.shopRefundId)) } : {}),
      lines: {
        create: storedLines(input).map((line, index) => ({
          lineNo: index + 1,
          sku: line.sku,
          name: line.name,
          refundedQuantity: line.refundedQuantity,
          orderedQuantity: fits(line.orderedQuantity) ? line.orderedQuantity : null,
          orderQuantityLimit: fits(line.orderQuantityLimit) ? line.orderQuantityLimit : null,
          productId: line.productId,
          externalLineItemId: line.externalLineItemId,
          isGiftCard: line.isGiftCard,
          isKit: line.isKit,
        })),
      },
    },
  })
  return true
}
