/**
 * RETURNED UNITS PAID BACK FROM A RETURN CASE. Their refund row records money and no quantity (the units were sent, nothing is cancelled), so every
 * reader that asks "how many units of this line can still be refunded" adds them here. They are not cancelled-to-ship units and move no stock.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'

export const PAID_UNITS_SELECT = { paidForQty: true, returnCaseLine: { select: { componentProductId: true } } } as const

/** Units of a refund row that are paid back without being its quantity. Single parts of a kit are not units of the order line. */
export function paidUnitsOf(row: { qty?: unknown; paidForQty?: unknown; returnCaseLine?: { componentProductId: string | null } | null }): number {
  if (row.returnCaseLine?.componentProductId) return 0
  return toDecimal((row.qty ?? 0) as never).gt(0) ? 0 : Math.max(0, toDecimal((row.paidForQty ?? 0) as never).toNumber())
}

/** Those units on an order's live refunds (a waiting one counts: its money is promised). Read under the order lock. */
export async function readPaidUnits(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefundLine'>,
  orderId: string,
): Promise<Array<{ salesOrderLineId: string | null; productId: string | null; units: number }>> {
  const rows = await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId } },
    select: { salesOrderLineId: true, productId: true, qty: true, ...PAID_UNITS_SELECT },
  })
  return rows.flatMap((row) => {
    const units = paidUnitsOf(row)
    return units > 0 ? [{ salesOrderLineId: row.salesOrderLineId, productId: row.productId, units }] : []
  })
}
