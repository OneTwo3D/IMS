'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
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
