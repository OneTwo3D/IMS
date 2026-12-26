/**
 * The database side of receiving a supplier replacement: the value rows of the lines being received, and the booking of what arrived against
 * them. Both run inside the receipt's transaction, under the purchase order's row lock.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import type { Decimal } from '@/lib/domain/math/decimal'
import type { ReplacementRowState } from '@/lib/domain/purchasing/replacement-value'

/** The open value rows of the given order lines, per line, oldest return first: the order in which replacements are taken to arrive. */
export async function loadReplacementRows(
  tx: Pick<Prisma.TransactionClient, 'purchaseReturnReplacementValue'>,
  poLineIds: string[],
): Promise<Map<string, ReplacementRowState[]>> {
  const out = new Map<string, ReplacementRowState[]>()
  if (poLineIds.length === 0) return out
  const rows = await tx.purchaseReturnReplacementValue.findMany({
    where: { poLineId: { in: poLineIds } },
    orderBy: [{ returnLine: { return: { returnedAt: 'asc' } } }, { returnLine: { returnId: 'asc' } }, { returnLineId: 'asc' }, { seq: 'asc' }],
    select: {
      id: true, poLineId: true, qty: true, qtyReplaced: true, qtyCancelled: true, unitCostBase: true, goodsUnitCostBase: true, fxRateToBase: true, fxRateSource: true,
      postedBase: true, grirBase: true,
    },
  })
  for (const { poLineId, ...row } of rows) {
    const bucket = out.get(poLineId)
    if (bucket) bucket.push(row)
    else out.set(poLineId, [row])
  }
  return out
}

/**
 * Book `qty` units as arrived against one value row. The update only matches while the row still has that much open, so two receipts can
 * never take the same unit (the database check backs it).
 */
export async function markReplacementRowReplaced(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  rowId: string,
  qty: Decimal,
): Promise<void> {
  const amount = qty.toFixed(6)
  const changed = await tx.$executeRaw`
    UPDATE "purchase_return_replacement_values"
    SET "qtyReplaced" = "qtyReplaced" + ${amount}::decimal
    WHERE id = ${rowId} AND "qtyReplaced" + "qtyCancelled" + ${amount}::decimal <= "qty"
  `
  if (changed !== 1) throw new Error('These replacement units were already received. Reload the page and try again.')
}
