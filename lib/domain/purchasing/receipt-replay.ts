import type { Prisma } from '@/app/generated/prisma/client'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

/** The `externalKey` of the receipt booked under a request token. */
export function manualReceiptKey(token: string): string {
  return `manual-receipt:${token}`
}

/**
 * Whether a purchase receipt was already booked under this request token, and whether it was THIS receipt: the same order,
 * the same order lines and the same quantities. `none` when nothing was booked under the token.
 *
 * The token is stored on the receipt's stock movements (`purchase-receipt:<token>:<line index>`, and `:r<k>` after it for the further parts
 * of a line that arrived as several cost layers, as supplier replacements do), which carry the order, the
 * product and the quantity of each line, and on the receipt record itself (`externalKey`), which carries the order lines.
 * Another receipt of the same order is never consulted: without the token's own record the answer is `conflict`.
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
  // The parts of one line add up to that line's quantity.
  const booked = new Map<number, { productId: string; qty: Prisma.Decimal }>()
  for (const movement of movements) {
    const part = /^(\d+)(?::r\d+)?$/.exec(movement.idempotencyKey!.slice(prefix.length))
    if (!part) return 'conflict'
    const index = Number(part[1])
    const soFar = booked.get(index)
    if (soFar && soFar.productId !== movement.productId) return 'conflict'
    booked.set(index, { productId: movement.productId, qty: (soFar?.qty ?? toDecimal(0)).add(toDecimal(movement.qty)) })
  }
  if (booked.size !== lines.length) return 'conflict'
  const sameMovements = lines.every((line, index) => {
    const movement = booked.get(index)
    return Boolean(movement)
      && movement!.productId === productByLine.get(line.poLineId)
      && roundQuantity(movement!.qty, 6).equals(roundQuantity(line.qtyReceived, 6))
  })
  if (!sameMovements) return 'conflict'

  const signature = (rows: Array<{ poLineId: string; qty: Prisma.Decimal | number }>) =>
    rows.map((row) => `${row.poLineId}=${roundQuantity(toDecimal(row.qty), 4).toString()}`).sort().join(',')
  const wanted = signature(lines.map((line) => ({ poLineId: line.poLineId, qty: line.qtyReceived })))
  const receipt = await client.purchaseReceipt.findUnique({
    where: { externalKey: manualReceiptKey(input.token) },
    select: { poId: true, lines: { select: { poLineId: true, qtyReceived: true } } },
  })
  if (!receipt || receipt.poId !== input.poId) return 'conflict'
  return signature(receipt.lines.map((l) => ({ poLineId: l.poLineId, qty: l.qtyReceived }))) === wanted ? 'same' : 'conflict'
}
