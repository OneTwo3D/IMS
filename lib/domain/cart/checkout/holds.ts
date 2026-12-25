import { Prisma, type CartCheckoutStatus } from '@/app/generated/prisma/client'
import { readReturnConditionCheckEnabled, sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { lineFulfillmentRequirementQuantities } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'

/**
 * THE STOCK A CHECKOUT HOLDS (docs/cart-engine.md, "Checkout start and stock holds"). A hold is a row of `cart_stock_holds` that ends by itself. Only
 * baskets count it: nothing here writes `stock_levels`, so staff allocation and the live shop do not see it. A kit holds its components.
 *
 * LOCK ORDER, FOR ALL CODE OF THE WEBSHOP: the customer's row, the basket's row, the checkout's row, then the advisory locks of the products held,
 * in plain string order of their ids. Code that takes some of these takes them in this order.
 */

/** A checkout in one of these has a claim on its basket: at most one per basket (a partial unique index). */
export const LIVE_CHECKOUT_STATUSES = ['STARTED', 'PAYMENT_PENDING', 'PAID'] as const satisfies readonly CartCheckoutStatus[]

/** Locks the basket's live checkouts, so that their status cannot move under the caller, and reads them. The basket's row is locked already. */
export async function lockLiveCheckouts(tx: Prisma.TransactionClient, cartId: string) {
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "cart_id" = ${cartId} AND "status" IN ('STARTED', 'PAYMENT_PENDING', 'PAID') FOR UPDATE`
  return tx.cartCheckout.findMany({ where: { cartId, status: { in: [...LIVE_CHECKOUT_STATUSES] } } })
}

/**
 * THE ONE WAY a checkout ends without an order: its status, no frozen input (it holds the person's data) and no holds. Compare-and-set on the status:
 * false, and nothing is done, where it is in none of `from`.
 */
export async function endCheckout(
  tx: Prisma.TransactionClient,
  checkoutId: string,
  from: readonly CartCheckoutStatus[],
  to: 'CANCELLED' | 'EXPIRED' | 'FAILED',
): Promise<boolean> {
  const { count } = await tx.cartCheckout.updateMany({ where: { id: checkoutId, status: { in: [...from] } }, data: { status: to, frozenInput: Prisma.DbNull } })
  if (count === 0) return false
  await tx.cartStockHold.deleteMany({ where: { checkoutId } })
  return true
}

export type HeldProduct = {
  productId: string
  quantity: Decimal // of all lines of the basket together
  lineIndexes: number[] // the lines that need it, by their position in the basket
  oversellAllowed: boolean
}

/**
 * What the lines need of each product that keeps stock: a kit its leaf components, times the quantity. A product without stock keeping
 * (NON_INVENTORY) is not held and never short. Rounded up to the 6 decimals a hold has. In plain string order of the product id.
 */
export async function heldProducts(tx: Prisma.TransactionClient, lines: { productId: string; quantity: number }[]): Promise<HeldProduct[]> {
  const graph = await loadFulfillmentProductGraph(tx, lines.map((line) => line.productId))
  const needed = new Map<string, { quantity: Decimal; lineIndexes: number[] }>()
  lines.forEach((line, index) => {
    for (const [productId, quantity] of lineFulfillmentRequirementQuantities({ productId: line.productId }, line.quantity, graph)) {
      if (!quantity.gt(0)) continue
      const entry = needed.get(productId) ?? { quantity: toDecimal(0), lineIndexes: [] }
      needed.set(productId, { quantity: entry.quantity.add(quantity), lineIndexes: [...entry.lineIndexes, index] })
    }
  })
  // Read here, not taken from the priced facts: what may be oversold is judged under the locks.
  const products = new Map(
    (await tx.product.findMany({ where: { id: { in: [...needed.keys()] } }, select: { id: true, type: true, oversellAllowed: true } })).map((row) => [row.id, row]),
  )
  return [...needed.keys()].sort().flatMap((productId) => {
    const product = products.get(productId)
    if (product?.type === 'NON_INVENTORY') return []
    const { quantity, lineIndexes } = needed.get(productId)!
    return [{ productId, quantity: quantity.toDecimalPlaces(6, Prisma.Decimal.ROUND_UP), lineIndexes, oversellAllowed: product?.oversellAllowed ?? false }]
  })
}

/** One advisory lock per product until the transaction ends, one after another in plain string order: what is held of them does not change meanwhile. */
export async function lockHeldProducts(tx: Prisma.TransactionClient, productIds: string[]): Promise<void> {
  for (const productId of [...productIds].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cart_hold:${productId}`}))`
  }
}

/**
 * What a basket can still get of each product: `quantity - reservedQty`, never below 0 per warehouse, over the warehouses a storefront order is
 * allocated from, less the live holds of other checkouts; never below 0.
 */
export async function availableForBaskets(
  tx: Prisma.TransactionClient,
  productIds: string[],
  now: Date,
  excludeCheckoutId?: string,
): Promise<Map<string, Decimal>> {
  // The warehouses `allocateSalesOrder` takes for a storefront order.
  const warehouse = { active: true, availableForSale: true, syncToStore: true, ...sellableWarehouseWhere(await readReturnConditionCheckEnabled(tx)) }
  const levels = await tx.stockLevel.findMany({ where: { productId: { in: productIds }, warehouse }, select: { productId: true, quantity: true, reservedQty: true } })
  const holds = await tx.cartStockHold.findMany({
    where: { productId: { in: productIds }, expiresAt: { gt: now }, ...(excludeCheckoutId ? { checkoutId: { not: excludeCheckoutId } } : {}) },
    select: { productId: true, quantity: true },
  })
  const zero = toDecimal(0)
  const available = new Map<string, Decimal>(productIds.map((id) => [id, zero]))
  for (const level of levels) {
    const free = toDecimal(level.quantity).sub(toDecimal(level.reservedQty))
    if (free.gt(0)) available.set(level.productId, available.get(level.productId)!.add(free))
  }
  for (const hold of holds) available.set(hold.productId, available.get(hold.productId)!.sub(toDecimal(hold.quantity)))
  for (const [id, quantity] of available) if (quantity.lt(0)) available.set(id, zero)
  return available
}
