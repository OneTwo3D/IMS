/**
 * UNITS THAT CAME BACK ON A RETURN CASE AND THAT NO REFUND HAS USED, per order line, in line units. A refund of money
 * alone (a shop refund, or a refund recorded here without returning stock) is otherwise read as cancelling units still to
 * be sent; a unit booked in on a case is back, so the refund is for that unit and nothing is cancelled for it.
 *
 * A unit is used once: what earlier refunds took from SENT units without bringing goods back themselves is taken off.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { readLiveCaseReceipts } from '@/lib/domain/returns/case-receipts'

export async function loadFreeCaseReturnedUnits(
  tx: Prisma.TransactionClient,
  orderId: string,
  /** What one unit of each order line is made of. */
  requirementsOf: (salesOrderLineId: string) => Promise<ReadonlyArray<{ productId: string; factor: number }>>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const receipts = await readLiveCaseReceipts(tx, orderId)
  if (receipts.length === 0) return out
  const used = await tx.salesOrderRefundLine.findMany({
    where: { salesOrderLineId: { not: null }, refund: { orderId, deletedAt: null, returnWarehouseId: null, inboxAdoptions: { none: {} } } },
    select: { salesOrderLineId: true, qty: true, bookedUnshippedQty: true },
  })
  for (const lineId of new Set(receipts.map((receipt) => receipt.salesOrderLineId))) {
    const requirements = (await requirementsOf(lineId)).filter((requirement) => requirement.factor > 0)
    if (requirements.length === 0) continue
    // A kit counts once all of its parts are back.
    let units = Math.min(...requirements.map((requirement) =>
      receipts.filter((receipt) => receipt.salesOrderLineId === lineId && receipt.productId === requirement.productId)
        .reduce((sum, receipt) => sum + receipt.qty.toNumber(), 0) / requirement.factor))
    if (requirements.length > 1 || requirements.some((requirement) => requirement.factor !== 1)) units = Math.floor(units + 1e-9)
    for (const row of used) {
      if (row.salesOrderLineId === lineId) units -= Math.max(0, Number(row.qty ?? 0) - Number(row.bookedUnshippedQty ?? 0))
    }
    if (units > 0) out.set(lineId, units)
  }
  return out
}
