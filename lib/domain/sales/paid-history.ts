import type { Prisma } from '@/app/generated/prisma/client'

/**
 * THE ONE WRITER OF `SalesOrderPaidEvent`. Every statement that sets, moves or clears `SalesOrder.paidAt` calls this in the SAME transaction,
 * so the history can never disagree with the column (tests/accounting/paid-history-writers.test.ts fails on a writer that does not).
 *
 * `previousPaidAt` is what the column held before the write (the caller holds it under the order's lock, or knows it from the guard of a
 * conditional write); `paidAt` is what it holds after. Nothing is written when the two are the same instant (or both null).
 * `effectiveAt` is the paid date itself for a paid write (a report dated on or after it sees the order paid, as the column always did) and the
 * moment of the write for a clear.
 */
export async function recordPaidStateChange(
  tx: Pick<Prisma.TransactionClient, 'salesOrderPaidEvent'>,
  input: { orderId: string; previousPaidAt: Date | null; paidAt: Date | null; source: string; now?: Date },
): Promise<void> {
  const { orderId, previousPaidAt, paidAt, source } = input
  if ((previousPaidAt?.getTime() ?? null) === (paidAt?.getTime() ?? null)) return
  await tx.salesOrderPaidEvent.create({
    data: { orderId, paidAt, previousPaidAt, effectiveAt: paidAt ?? input.now ?? new Date(), source },
  })
}

/** The select that loads the history for `receivableBalance` / `paidAtAsOf`. */
export const PAID_EVENTS_SELECT = {
  select: { id: true, paidAt: true, previousPaidAt: true, effectiveAt: true, createdAt: true },
} as const
