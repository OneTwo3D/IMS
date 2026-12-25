import type { Prisma } from '@/app/generated/prisma/client'
import { AWAITING_SHOP_PAYMENT_WHERE, DEMOTION_FACTS_SELECT, demotionBlocker, demotionFactsOf } from '@/lib/domain/sales/awaiting-payment'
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

const PAGE_SIZE = 100

async function* candidateRows(db: Db, ids: string[]) {
  for (let start = 0; start < ids.length; start += PAGE_SIZE) {
    yield* await db.salesOrder.findMany({
      where: { ...CANDIDATE_WHERE, id: { in: ids.slice(start, start + PAGE_SIZE) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, status: true, orderNumber: true, externalOrderNumber: true,
        ...DEMOTION_FACTS_SELECT,
        _count: { select: { allocations: true, shipments: true } },
      },
    })
  }
}

export async function correctUnpaidShopOrders(db: Db, options: { apply: boolean; limit?: number }): Promise<UnpaidCorrectionResult> {
  // Ids only: the details are read a page at a time below, so a limited run stops without loading every candidate's relations.
  const ids = (await db.salesOrder.findMany({
    where: CANDIDATE_WHERE,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })).map((row) => row.id)
  const result: UnpaidCorrectionResult = { candidates: [], moved: [], skipped: [] }
  // `limit` counts orders moved (dry run: that would move). It is applied here, not in the query: a blocked order stays a candidate
  // for good, so counting it would let the oldest blocked ones fill every limited run.
  let taken = 0
  for await (const row of candidateRows(db, ids)) {
    if (options.limit && taken >= options.limit) break
    const candidate: UnpaidCorrectionCandidate = {
      id: row.id,
      reference: row.externalOrderNumber ?? row.orderNumber ?? row.id,
      status: row.status,
      allocationCount: row._count.allocations,
    }
    result.candidates.push(candidate)
    const skip = demotionBlocker(demotionFactsOf(row))
    if (skip) { result.skipped.push({ ...candidate, reason: skip }); continue }
    if (!options.apply) { taken++; continue }
    const moved = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, row.id)
      // The skip conditions are re-read under the lock too: a push, hold, shipment or outside-IMS settlement recorded since the scan stops the move.
      const fresh = await tx.salesOrder.findUnique({ where: { id: row.id }, select: DEMOTION_FACTS_SELECT })
      if (!fresh || demotionBlocker(demotionFactsOf(fresh))) return false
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
    if (moved) { result.moved.push(candidate); taken++ }
  }
  return result
}
