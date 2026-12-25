import type { Prisma } from '@/app/generated/prisma/client'

/**
 * When the new state takes effect for reports. A clear: the moment of the write. A paid write: the paid date, except that moving an existing
 * paid date takes effect from the EARLIER of the old and the new date, so the newer write governs from the old date on (a later correction
 * does not leave the old date in force in between, and a future-dated move reads as the column does today).
 */
function effectiveAtFor(previousPaidAt: Date | null, paidAt: Date | null, now: Date): Date {
  if (paidAt == null) return now
  return previousPaidAt != null && previousPaidAt.getTime() < paidAt.getTime() ? previousPaidAt : paidAt
}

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
    data: { orderId, paidAt, previousPaidAt, effectiveAt: effectiveAtFor(previousPaidAt, paidAt, input.now ?? new Date()), source },
  })
}

/** The select that loads the history for `receivableBalance` / `paidAtAsOf`. */
export const PAID_EVENTS_SELECT = {
  select: { id: true, paidAt: true, previousPaidAt: true, effectiveAt: true, createdAt: true },
} as const
