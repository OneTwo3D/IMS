import { Prisma, type CartCheckoutStatus } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { readReturnConditionCheckEnabled, sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { loadBundleAvailability, loadBundleRecipes } from '@/lib/products/bundle-availability'
import { lineFulfillmentRequirementQuantities } from '@/lib/products/fulfillment-requirement-snapshot'
import {
  FulfillmentGraphCycleError,
  FulfillmentGraphDepthError,
  FulfillmentGraphExpansionError,
  FulfillmentGraphSnapshotError,
  loadFulfillmentProductGraph,
} from '@/lib/products/kit-fulfillment'
import type { CheckoutCode } from './codes'

/**
 * THE STOCK A CHECKOUT HOLDS (docs/cart-engine.md, "Checkout start and stock holds"). A hold is a row of `cart_stock_holds` that ends by itself. Only
 * baskets count it: nothing here writes `stock_levels`, so staff allocation and the live shop do not see it. A kit holds its components.
 *
 * LOCK ORDER, FOR ALL CODE OF THE WEBSHOP: the customer's row, the basket's row, the checkout's row, then the advisory locks of the products held,
 * in the order of their lock keys (`lockHeldProducts`). Code that takes some of these takes them in this order.
 */

/** A checkout in one of these has a claim on its basket: at most one per basket (a partial unique index). */
export const LIVE_CHECKOUT_STATUSES = ['STARTED', 'PAYMENT_PENDING', 'PAID'] as const satisfies readonly CartCheckoutStatus[]

/** Locks the basket's live checkouts, so that their status cannot move under the caller, and reads them. The basket's row is locked already. */
export async function lockLiveCheckouts(tx: Prisma.TransactionClient, cartId: string) {
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "cart_id" = ${cartId} AND "status" IN ('STARTED', 'PAYMENT_PENDING', 'PAID') FOR UPDATE`
  return tx.cartCheckout.findMany({ where: { cartId, status: { in: [...LIVE_CHECKOUT_STATUSES] } } })
}

/** The codes of a flag under which money of a checkout is in question: the customer may have paid something that is not settled. */
export const MONEY_IN_QUESTION: readonly (string | null)[] = ['duplicate_payment', 'payment_mismatch', 'payment_unclear'] satisfies CheckoutCode[]

/**
 * The first checkout of the basket that is flagged for staff with money in question, or null. While there is one, no checkout of the basket is started
 * and no STARTED one is paid. Flags are set under the basket's row lock, so under that lock the answer holds.
 */
export async function checkoutInQuestion(client: Prisma.TransactionClient, cartId: string): Promise<string | null> {
  const row = await client.cartCheckout.findFirst({
    where: { cartId, needsAttentionAt: { not: null }, lastErrorCode: { in: MONEY_IN_QUESTION as string[] } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })
  return row?.id ?? null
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
  also: Prisma.CartCheckoutWhereInput = {}, // further conditions of the same update
): Promise<boolean> {
  const { count } = await tx.cartCheckout.updateMany({ where: { AND: [{ id: checkoutId, status: { in: [...from] } }, also] }, data: { status: to, frozenInput: Prisma.DbNull } })
  if (count === 0) return false
  await tx.cartStockHold.deleteMany({ where: { checkoutId } })
  return true
}

export type HeldProduct = {
  productId: string
  quantity: Decimal // of all lines of the basket together
  lineIndexes: number[] // the lines that need it, by their position in the basket
  unmarkedLineIndexes: number[] // those of them whose product has no pre-order mark: with none, the product may be short
}

/** What the component graph throws for a kit it cannot expand. Anything else is a fault, and stays one. */
const GRAPH_ERRORS = [FulfillmentGraphCycleError, FulfillmentGraphDepthError, FulfillmentGraphExpansionError, FulfillmentGraphSnapshotError]
const isGraphError = (error: unknown) => GRAPH_ERRORS.some((type) => error instanceof type)

type BasketLine = { productId: string; quantity: number; index: number }

/** What each of the lines needs of the leaf products, from one reading of the component graph. */
async function requirementsOf(tx: Prisma.TransactionClient, lines: BasketLine[]) {
  const graph = await loadFulfillmentProductGraph(tx, lines.map((line) => line.productId))
  return lines.map((line) => ({ index: line.index, quantities: lineFulfillmentRequirementQuantities({ productId: line.productId }, line.quantity, graph) }))
}

/**
 * The second reading, after the lines together could not be expanded: each product's graph alone, once however many lines name it. `unusable` are
 * the lines that fail; with none, the recipe moved and has settled since, and `requirements` is what this reading gives.
 */
async function requirementsLineByLine(tx: Prisma.TransactionClient, lines: BasketLine[]) {
  const readings = new Map<string, Awaited<ReturnType<typeof loadFulfillmentProductGraph>> | null>()
  const requirements: Awaited<ReturnType<typeof requirementsOf>> = []
  const unusable: number[] = []
  for (const line of lines) {
    try {
      let graph = readings.get(line.productId)
      if (graph === undefined) {
        readings.set(line.productId, null) // stays so where the load throws
        readings.set(line.productId, (graph = await loadFulfillmentProductGraph(tx, [line.productId])))
      }
      if (graph === null) unusable.push(line.index)
      else requirements.push({ index: line.index, quantities: lineFulfillmentRequirementQuantities({ productId: line.productId }, line.quantity, graph) })
    } catch (error) {
      if (!isGraphError(error)) throw error
      unusable.push(line.index)
    }
  }
  return { unusable, requirements }
}

/**
 * What the lines need of each product that keeps stock: a kit its leaf components, times the quantity. A line of a virtual product needs nothing, and
 * a component follows the line of its kit. A product without stock keeping (NON_INVENTORY) is not held and never short. Rounded up to the 6 decimals
 * a hold has. In plain string order of the product id. Not ok: the positions of the lines whose kit cannot be expanded.
 *
 * The pre-order mark (`Product.webshopPreorder`) is that of the product of each LINE: a kit takes none from its components, and a component none
 * covers it but that of every line that needs it.
 */
export async function heldProducts(
  tx: Prisma.TransactionClient,
  lines: { productId: string; quantity: number }[],
  virtualProductIds: ReadonlySet<string> = new Set(),
): Promise<{ ok: true; products: HeldProduct[] } | { ok: false; lineIndexes: number[] }> {
  const shipped = lines.map((line, index) => ({ ...line, index })).filter((line) => !virtualProductIds.has(line.productId))
  let requirements: Awaited<ReturnType<typeof requirementsOf>>
  try {
    requirements = await requirementsOf(tx, shipped)
  } catch (error) {
    if (!isGraphError(error)) throw error
    const again = await requirementsLineByLine(tx, shipped)
    if (again.unusable.length > 0) return { ok: false, lineIndexes: again.unusable }
    requirements = again.requirements
  }
  const needed = new Map<string, { quantity: Decimal; lineIndexes: number[] }>()
  for (const { index, quantities } of requirements) {
    for (const [productId, quantity] of quantities) {
      if (!quantity.gt(0)) continue
      const entry = needed.get(productId) ?? { quantity: toDecimal(0), lineIndexes: [] }
      needed.set(productId, { quantity: entry.quantity.add(quantity), lineIndexes: [...entry.lineIndexes, index] })
    }
  }
  // The marks are read in the transaction, not taken from the priced facts.
  const ids = [...new Set([...needed.keys(), ...shipped.map((line) => line.productId)])]
  const products = new Map(
    (await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, webshopPreorder: true } })).map((row) => [row.id, row]),
  )
  const held = [...needed.keys()].sort().flatMap((productId) => {
    const product = products.get(productId)
    if (product?.type === 'NON_INVENTORY') return []
    const { quantity, lineIndexes } = needed.get(productId)!
    const unmarkedLineIndexes = lineIndexes.filter((index) => !products.get(lines[index]!.productId)?.webshopPreorder)
    return [{ productId, quantity: quantity.toDecimalPlaces(6, Prisma.Decimal.ROUND_UP), lineIndexes, unmarkedLineIndexes }]
  })
  return { ok: true, products: held }
}

/**
 * One advisory lock per product until the transaction ends: what is held of them does not change meanwhile. Taken one after another in the order of
 * the lock KEY, not of the product id: two ids can share a 32-bit key, and only the key's order is then the same for every caller.
 */
export async function lockHeldProducts(tx: Prisma.TransactionClient, productIds: string[]): Promise<void> {
  if (productIds.length === 0) return
  const keys = await tx.$queryRaw<{ key: number }[]>`SELECT DISTINCT hashtext('cart_hold:' || "id") AS "key" FROM unnest(${productIds}::text[]) AS "id" ORDER BY 1`
  for (const { key } of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`
}

/** The warehouses `allocateSalesOrder` takes for a storefront order. */
async function shopWarehouses(tx: Prisma.TransactionClient): Promise<Prisma.WarehouseWhereInput> {
  return { active: true, availableForSale: true, syncToStore: true, ...sellableWarehouseWhere(await readReturnConditionCheckEnabled(tx)) }
}

/** What other checkouts hold of each product at `now`: the live holds. A product none holds is not in the map. */
async function heldByOthers(tx: Prisma.TransactionClient, productIds: string[], now: Date, excludeCheckoutId?: string): Promise<Map<string, Decimal>> {
  const holds = await tx.cartStockHold.findMany({
    where: { productId: { in: productIds }, expiresAt: { gt: now }, ...(excludeCheckoutId ? { checkoutId: { not: excludeCheckoutId } } : {}) },
    select: { productId: true, quantity: true },
  })
  const held = new Map<string, Decimal>()
  for (const hold of holds) held.set(hold.productId, (held.get(hold.productId) ?? toDecimal(0)).add(toDecimal(hold.quantity)))
  return held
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
  const levels = await tx.stockLevel.findMany({ where: { productId: { in: productIds }, warehouse: await shopWarehouses(tx) }, select: { productId: true, quantity: true, reservedQty: true } })
  const held = await heldByOthers(tx, productIds, now, excludeCheckoutId)
  const zero = toDecimal(0)
  const available = new Map<string, Decimal>(productIds.map((id) => [id, zero]))
  for (const level of levels) {
    const free = toDecimal(level.quantity).sub(toDecimal(level.reservedQty))
    if (free.gt(0)) available.set(level.productId, available.get(level.productId)!.add(free))
  }
  for (const [id, quantity] of held) available.set(id, available.get(id)!.sub(quantity))
  for (const [id, quantity] of available) if (quantity.lt(0)) available.set(id, zero)
  return available
}

/**
 * THE KITS ASKED FOR BEYOND WHAT THE BASKET CAN HAVE OF THEM. The components' own sums alone would put a kit together from parts in two
 * warehouses, or out of an archived one. So the figure is that of `loadBundleAvailability` (whole kits per warehouse, then summed; an archived part
 * allows none), over the warehouses a storefront order is allocated from, less what the live holds of other checkouts and the other lines of this
 * basket (a part by itself, another kit) need of its parts. It only ever refuses more than the components do. A virtual line and a kit with the
 * pre-order mark are not asked. `needed`: what `heldProducts` gave for these lines.
 *
 * LOCK ORDER: it takes no lock. The caller holds the customer's, the basket's and the checkout's rows and then the advisory locks of every product in
 * `needed` (`lockHeldProducts`), the kits' parts among them, so the holds read here do not change until its transaction ends.
 */
export async function shortKits(
  tx: Prisma.TransactionClient,
  lines: { productId: string; quantity: number }[],
  virtualProductIds: ReadonlySet<string>,
  needed: readonly HeldProduct[],
  now: Date,
  excludeCheckoutId?: string,
): Promise<{ productId: string; available: string; lineIndexes: number[] }[]> {
  const shipped = lines.map((line, index) => ({ ...line, index })).filter((line) => !virtualProductIds.has(line.productId))
  const rows = await tx.product.findMany({ where: { id: { in: shipped.map((line) => line.productId) }, type: 'KIT', webshopPreorder: false }, select: { id: true } })
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const held = await heldByOthers(tx, needed.map((product) => product.productId), now, excludeCheckoutId)
  const asked = (productId: string) => shipped.filter((line) => line.productId === productId).reduce((sum, line) => sum + line.quantity, 0)
  const { recipes } = await loadBundleRecipes(tx, ids)
  const bundles = await loadBundleAvailability(tx, ids, {
    warehouses: await shopWarehouses(tx),
    claimed: (bundleId) => {
      const own = new Map(recipes.get(bundleId)!.parts.map((part) => [part.productId, part.qty.mul(asked(bundleId))]))
      // The rest of the basket: all it needs of the part, less what the kit's own lines need of it.
      return new Map(needed.map((product) => {
        const rest = product.quantity.sub(own.get(product.productId) ?? 0)
        return [product.productId, (held.get(product.productId) ?? toDecimal(0)).add(rest.gt(0) ? rest : 0)]
      }))
    },
  })
  return [...bundles.keys()].sort().flatMap((productId) => {
    const { available } = bundles.get(productId)!
    const lineIndexes = shipped.filter((line) => line.productId === productId).map((line) => line.index)
    return asked(productId) > available ? [{ productId, available: String(available), lineIndexes }] : []
  })
}

/**
 * CLEANS UP HOLDS NOTHING NEEDS ANY MORE, at most `limit` of each kind: those whose time has passed, whatever their checkout is, and those of a
 * completed checkout whose order has reserved all the units held of the product, which counts them itself (the release after the completion did not
 * happen, and the order was reserved later). While the order has reserved less, the hold is what keeps the units from other baskets, so it stays
 * until it lapses. The second kind is judged and deleted under the products' locks, as the release after a completion is.
 */
export async function deleteSpentHolds(now: Date, limit = 500): Promise<number> {
  // MATERIALIZED: as a plain subquery the DELETE may run it again for every row it joins, and each run locks and returns `limit` further rows.
  const lapsed = await db.$executeRaw`
    WITH "due" AS MATERIALIZED (
      SELECT "id" FROM "cart_stock_holds" WHERE "expires_at" <= (${now}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY "expires_at" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    DELETE FROM "cart_stock_holds" WHERE "id" IN (SELECT "id" FROM "due")`
  const reserved = await coveredHolds(db, limit)
  if (reserved.length === 0) return lapsed
  const count = await db.$transaction(async (tx) => {
    await lockHeldProducts(tx, reserved.map((hold) => hold.productId))
    // Again under the locks: a reservation can be given back while they are waited for.
    const still = await coveredHolds(tx, limit, reserved.map((hold) => hold.id))
    return (await tx.cartStockHold.deleteMany({ where: { id: { in: still.map((hold) => hold.id) } } })).count
  })
  return lapsed + count
}

/**
 * The holds of completed checkouts whose order has reserved at least what the checkout holds of the product, to the 4 decimals a reservation has.
 * `among`: only of these.
 */
function coveredHolds(client: Prisma.TransactionClient | typeof db, limit: number, among?: string[]) {
  return client.$queryRaw<{ id: string; productId: string }[]>`
    SELECT h."id", h."product_id" AS "productId" FROM "cart_stock_holds" h JOIN "cart_checkouts" c ON c."id" = h."checkout_id"
    WHERE c."status" = 'COMPLETED' ${among ? Prisma.sql`AND h."id" = ANY(${among}::text[])` : Prisma.empty}
      AND (SELECT SUM(a."qty") FROM "order_allocations" a WHERE a."orderId" = c."sales_order_id" AND a."productId" = h."product_id")
        >= (SELECT ROUND(SUM(o."quantity"), 4) FROM "cart_stock_holds" o WHERE o."checkout_id" = h."checkout_id" AND o."product_id" = h."product_id")
    ORDER BY h."expires_at" LIMIT ${limit}`
}
