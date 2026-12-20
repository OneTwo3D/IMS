import type { Prisma } from '@/app/generated/prisma/client'
import { AWAITING_SHOP_PAYMENT_WHERE } from '@/lib/domain/sales/awaiting-payment'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { logActivityInTransaction } from '@/lib/activity-log'

/**
 * EXISTING DATA: imported shop orders that were advanced to ALLOCATED (or sit in PROCESSING) while still unpaid are put back to PENDING_PAYMENT, KEEPING their allocations.
 *
 * Idempotent: the candidate query only matches orders still in ALLOCATED / PROCESSING with `paidAt` null and no shipment, and each order is re-checked under its row lock
 * before the one status write, so a second run (or a payment that arrives mid-run) changes nothing. Only the status moves: allocations, reservations, shipments (none by definition)
 * and the accounting stay as they are. One activity entry per order.
 *
 * Left alone, and reported as `skipped`: an order first seen already despatched / refunded outside IMS, one under an EU withdrawal request, and one the warehouse integration already holds a push for.
 */

export const UNPAID_CORRECTION_ACTION = 'unpaid_order_returned_to_pending_payment'
export const UNPAID_CORRECTION_FROM_STATUSES = ['ALLOCATED', 'PROCESSING'] as const

export type UnpaidCorrectionCandidate = {
  id: string
  reference: string
  status: string
  allocationCount: number
}

export type UnpaidCorrectionResult = {
  candidates: UnpaidCorrectionCandidate[]
  moved: UnpaidCorrectionCandidate[]
  skipped: Array<UnpaidCorrectionCandidate & { reason: string }>
}

type Db = {
  salesOrder: Pick<Prisma.TransactionClient['salesOrder'], 'findMany' | 'findUnique' | 'updateMany'>
  $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: { maxWait?: number; timeout?: number }) => Promise<T>
}

const CANDIDATE_WHERE = {
  ...AWAITING_SHOP_PAYMENT_WHERE,
  status: { in: [...UNPAID_CORRECTION_FROM_STATUSES] },
  shipments: { none: {} },
} satisfies Prisma.SalesOrderWhereInput

const SKIP_REASONS = (order: { outsideImsFulfilmentAt: Date | null; withdrawalHoldAt: Date | null; withdrawalApprovedAt: Date | null; hasWmsPush: boolean }): string | null => {
  if (order.outsideImsFulfilmentAt) return 'settled outside IMS'
  if (order.withdrawalHoldAt || order.withdrawalApprovedAt) return 'EU withdrawal request on the order'
  if (order.hasWmsPush) return 'the warehouse integration already holds a push for it'
  return null
}

export async function correctUnpaidShopOrders(db: Db, options: { apply: boolean; limit?: number }): Promise<UnpaidCorrectionResult> {
  const rows = await db.salesOrder.findMany({
    where: CANDIDATE_WHERE,
    orderBy: { createdAt: 'asc' },
    ...(options.limit ? { take: options.limit } : {}),
    select: {
      id: true, status: true, orderNumber: true, externalOrderNumber: true,
      outsideImsFulfilmentAt: true, withdrawalHoldAt: true, withdrawalApprovedAt: true,
      wmsOrderPush: { select: { id: true } },
      _count: { select: { allocations: true } },
    },
  })
  const result: UnpaidCorrectionResult = { candidates: [], moved: [], skipped: [] }
  for (const row of rows) {
    const candidate: UnpaidCorrectionCandidate = {
      id: row.id,
      reference: row.externalOrderNumber ?? row.orderNumber ?? row.id,
      status: row.status,
      allocationCount: row._count.allocations,
    }
    result.candidates.push(candidate)
    const skip = SKIP_REASONS({ ...row, hasWmsPush: row.wmsOrderPush != null })
    if (skip) { result.skipped.push({ ...candidate, reason: skip }); continue }
    if (!options.apply) continue
    const moved = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, row.id)
      // Re-proved under the lock: the one write only lands on an order that is still unpaid, still in the status the scan saw, and still has no shipment.
      const changed = await tx.salesOrder.updateMany({
        where: { id: row.id, ...CANDIDATE_WHERE, status: row.status as (typeof UNPAID_CORRECTION_FROM_STATUSES)[number] },
        data: { status: 'PENDING_PAYMENT' },
      })
      if (changed.count !== 1) return false
      await logActivityInTransaction(tx, {
        userId: null,
        entityType: 'SALES_ORDER',
        entityId: row.id,
        action: UNPAID_CORRECTION_ACTION,
        tag: 'sales',
        level: 'INFO',
        description: `Order ${candidate.reference} is a shop order with no payment recorded: moved back from ${row.status} to PENDING_PAYMENT. Its ${candidate.allocationCount} allocation row(s) and reservations were kept; it advances again when the store reports it paid.`,
        metadata: { fromStatus: row.status, allocationCount: candidate.allocationCount },
      })
      return true
    })
    if (moved) result.moved.push(candidate)
  }
  return result
}
