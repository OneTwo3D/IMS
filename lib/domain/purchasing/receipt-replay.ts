import type { Prisma } from '@/app/generated/prisma/client'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

/**
 * Whether a purchase receipt was already booked under this request token, and whether it was THIS receipt: the same order,
 * the same order lines and the same quantities. `none` when nothing was booked under the token.
 *
 * The token is stored on the receipt's stock movements (`purchase-receipt:<token>:<line index>`), which carry the order, the
 * product and the quantity of each line; the order-line identity is checked against the order's receipt records.
 */
export async function matchCommittedPoReceipt(
  client: Pick<Prisma.TransactionClient, 'stockMovement' | 'purchaseOrderLine' | 'purchaseReceipt'>,
  input: { token: string; poId: string; lines: Array<{ poLineId: string; qtyReceived: number }> },
): Promise<'none' | 'same' | 'conflict'> {
  const prefix = `purchase-receipt:${input.token}:`
  const movements = await client.stockMovement.findMany({
    where: { idempotencyKey: { startsWith: prefix } },
    select: { idempotencyKey: true, referenceId: true, productId: true, qty: true },
  })
  if (movements.length === 0) return 'none'
  if (movements.some((m) => m.referenceId !== input.poId)) return 'conflict'

  const lines = input.lines.filter((line) => line.qtyReceived > 0)
  const poLines = await client.purchaseOrderLine.findMany({
    where: { poId: input.poId, id: { in: lines.map((line) => line.poLineId) } },
    select: { id: true, productId: true },
  })
  const productByLine = new Map(poLines.map((line) => [line.id, line.productId]))
  const booked = new Map(movements.map((m) => [m.idempotencyKey, m]))
  if (booked.size !== lines.length) return 'conflict'
  const sameMovements = lines.every((line, index) => {
    const movement = booked.get(`${prefix}${index}`)
    return Boolean(movement)
      && movement!.productId === productByLine.get(line.poLineId)
      && roundQuantity(toDecimal(movement!.qty), 6).equals(roundQuantity(line.qtyReceived, 6))
  })
  if (!sameMovements) return 'conflict'

  const signature = (rows: Array<{ poLineId: string; qty: Prisma.Decimal | number }>) =>
    rows.map((row) => `${row.poLineId}=${roundQuantity(toDecimal(row.qty), 4).toString()}`).sort().join(',')
  const wanted = signature(lines.map((line) => ({ poLineId: line.poLineId, qty: line.qtyReceived })))
  const receipts = await client.purchaseReceipt.findMany({
    where: { poId: input.poId, lines: { some: { poLineId: { in: lines.map((line) => line.poLineId) } } } },
    select: { lines: { select: { poLineId: true, qtyReceived: true } } },
  })
  return receipts.some((receipt) => signature(receipt.lines.map((l) => ({ poLineId: l.poLineId, qty: l.qtyReceived }))) === wanted)
    ? 'same'
    : 'conflict'
}
