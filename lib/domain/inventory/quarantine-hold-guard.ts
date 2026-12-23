import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

/**
 * Quarantine holds against stock leaving a warehouse. A hold is a note with a quantity: it reserves nothing, and only the paths that ask
 * (the handheld scanner's moves and write-offs, and placing a further hold) are limited by it.
 *
 * Both sides of that race take the SAME row lock: whoever places a hold and whoever takes stock out holds the stock_levels row of
 * (product, warehouse) FOR UPDATE while it reads the open holds, so the two run one after the other.
 */
type HoldReader = Pick<Prisma.TransactionClient, 'quarantineHold' | 'product' | 'warehouse'>

/** On hand minus reserved minus open holds, never below zero. */
export function quantityNotOnHold(onHand: DecimalInput, reserved: DecimalInput, held: DecimalInput): Decimal {
  const free = toDecimal(onHand).minus(toDecimal(reserved)).minus(toDecimal(held))
  return free.isNegative() ? toDecimal(0) : free
}

/** Open holds count only while the warehouse is of type quarantine: once it is an ordinary one, nobody can see or end them. */
export async function openHeldQty(client: Pick<HoldReader, 'quarantineHold'>, productId: string, warehouseId: string): Promise<Decimal> {
  const sum = await client.quarantineHold.aggregate({ where: { productId, warehouseId, endedAt: null, warehouse: { type: 'QUARANTINE' } }, _sum: { qty: true } })
  return toDecimal(sum._sum.qty ?? 0)
}

export class QuarantineHoldError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QuarantineHoldError'
  }
}

/**
 * Refuses to take `qty` out when it would reach into held units. The caller holds the stock_levels row FOR UPDATE, and passes the
 * figures of that row from before anything was taken. Without an open hold this says nothing: the ordinary stock checks apply.
 */
export async function assertNotTakingHeldStock(
  tx: HoldReader,
  request: { productId: string; warehouseId: string; qty: DecimalInput; onHand: DecimalInput; reserved: DecimalInput },
): Promise<void> {
  const held = await openHeldQty(tx, request.productId, request.warehouseId)
  if (held.isZero()) return
  const free = quantityNotOnHold(request.onHand, request.reserved, held)
  if (!toDecimal(request.qty).greaterThan(free)) return
  const [product, warehouse] = [
    await tx.product.findUnique({ where: { id: request.productId }, select: { sku: true } }),
    await tx.warehouse.findUnique({ where: { id: request.warehouseId }, select: { code: true } }),
  ]
  throw new QuarantineHoldError(
    `${held.toString()} × ${product?.sku ?? request.productId} is on hold in ${warehouse?.code ?? request.warehouseId}, so only ${free.toString()} can be taken. End the hold first.`,
  )
}
