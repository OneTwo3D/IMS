import type { Prisma } from '@/app/generated/prisma/client'
import { getPoLineAttributableLayerQty } from '@/lib/cost-layers'
import { openHeldQty, quantityNotOnHold } from '@/lib/domain/inventory/quarantine-hold-guard'
import { floorQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

const smaller = (a: Decimal, b: Decimal) => (a.lt(b) ? a : b)

/**
 * How much of each purchase order line the handheld scanner may return from one warehouse now: the smallest of
 *   - received minus returned on the line,
 *   - on hand minus reserved minus open quarantine holds in the warehouse,
 *   - the stock there that is still attributable to the line (the only stock the return engine will take).
 * Cut to 4 decimals. The one definition for both the list shown (GET /supplier-returns/sources) and the booking, which asks
 * again under its own locks. The purchase order page is not limited by it: it may return reserved stock.
 */
export async function loadReturnableQty(
  client: Prisma.TransactionClient,
  input: {
    productId: string
    warehouseId: string
    lines: ReadonlyArray<{ id: string; qtyReceived: DecimalInput; qtyReturned: DecimalInput }>
  },
): Promise<Map<string, Decimal>> {
  const { productId, warehouseId, lines } = input
  const level = await client.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true, reservedQty: true },
  })
  const free = quantityNotOnHold(level?.quantity ?? 0, level?.reservedQty ?? 0, await openHeldQty(client, productId, warehouseId))
  const result = new Map<string, Decimal>()
  // One after another: an interactive transaction has one connection.
  for (const line of lines) {
    let qty = smaller(toDecimal(line.qtyReceived).minus(toDecimal(line.qtyReturned)), free)
    if (qty.gt(0)) qty = smaller(qty, await getPoLineAttributableLayerQty(client, productId, warehouseId, line.id))
    result.set(line.id, qty.gt(0) ? floorQuantity(qty, 4) : toDecimal(0))
  }
  return result
}
