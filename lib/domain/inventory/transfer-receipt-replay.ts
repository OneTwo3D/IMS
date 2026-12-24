import type { Prisma } from '@/app/generated/prisma/client'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

/** The movement keys of one partial transfer receipt: all start with this. */
export function transferReceiptMovementPrefix(token: string): string {
  return `transfer-partial:${token}:`
}

export function transferReceiptMovementKey(token: string, transferLineId: string): string {
  return `${transferReceiptMovementPrefix(token)}${transferLineId}`
}

export type CommittedTransferReceipt = { result: 'none' } | { result: 'conflict' } | { result: 'same'; productIds: string[] }

/**
 * Whether a partial receipt was already booked under this request token, and whether it was THIS one: the same transfer, the same
 * transfer lines and the same quantities. Read from the receipt's own stock movements (one a line).
 *
 * Only for a receipt that books exactly what it was asked for or nothing (the scanner's): a receipt cut down to what was left
 * would not compare equal to its own request.
 */
export async function matchCommittedTransferReceipt(
  client: Pick<Prisma.TransactionClient, 'stockMovement'>,
  input: { token: string; transferId: string; lines: ReadonlyArray<{ lineId: string; qty: number }> },
): Promise<CommittedTransferReceipt> {
  const movements = await client.stockMovement.findMany({
    where: { idempotencyKey: { startsWith: transferReceiptMovementPrefix(input.token) } },
    select: { idempotencyKey: true, referenceId: true, productId: true, qty: true },
  })
  if (movements.length === 0) return { result: 'none' }
  if (movements.some((m) => m.referenceId !== input.transferId) || movements.length !== input.lines.length) return { result: 'conflict' }
  const booked = new Map(movements.map((m) => [m.idempotencyKey, m]))
  const same = input.lines.every((line) => {
    const movement = booked.get(transferReceiptMovementKey(input.token, line.lineId))
    return movement !== undefined && roundQuantity(toDecimal(movement.qty), 6).equals(roundQuantity(line.qty, 6))
  })
  return same ? { result: 'same', productIds: [...new Set(movements.map((m) => m.productId))] } : { result: 'conflict' }
}
