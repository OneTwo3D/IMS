// How many whole bundles (product type KIT) can be built from the parts in stock. A bundle never holds stock rows of its own, so
// every screen that shows a figure for one gets it here. Read-only.
import type { db } from '@/lib/db'
import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { isQuarantineWarehouseType, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'
import {
  expandFulfillmentRequirementsDecimal,
  loadFulfillmentProductGraph,
  type FulfillmentGraphNode,
} from '@/lib/products/kit-fulfillment'

type BundleClient = Prisma.TransactionClient | typeof db

/** Why a bundle has no parts to count: it shows 0, and a report that needs its parts must name it instead. */
export type BundleRecipeProblem = 'no-recipe' | 'circular' | 'unreadable'

export type BundleRecipe = {
  /** Stocked parts of ONE bundle, nested bundles expanded and non-inventory parts skipped; a part used twice is added up. */
  parts: Array<{ productId: string; qty: Prisma.Decimal }>
  problem: BundleRecipeProblem | null
}

export type BundleWarehouseStock = {
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  /** Active and available for sale (and not a quarantine warehouse): the only ones that count towards `available`. */
  counted: boolean
  calculatedQty: number
  /** SKU of the part that sets the figure. */
  limitingComponent: string | null
}

export type BundleAvailability = {
  /** Whole bundles over the counted warehouses; parts of two warehouses are never combined. */
  available: number
  warehouses: BundleWarehouseStock[]
  problem: BundleRecipeProblem | null
}

/**
 * Asks for the figure ONE BASKET of the shop can have, in place of the figure the IMS shows (`shortKits` in the cart's holds): only the warehouses
 * that serve the shop, and less the units of each part that somebody else has a claim on. Where the claimed units lie is not known, so they are taken
 * from the warehouses that could build the most of the bundle first, part by part. With all the parts in one warehouse the figure is exact. With parts
 * spread over two or more it is AN ESTIMATE, higher or lower than what can be built: a claim that is itself a bundle is not kept together in one
 * warehouse (docs/cart-engine.md, "Stock.").
 */
export type BundleShopView = {
  warehouses: Prisma.WarehouseWhereInput
  claimed: (bundleId: string) => ReadonlyMap<string, Prisma.Decimal>
}

type LoadedRecipes = { recipes: Map<string, BundleRecipe>; graph: Map<string, FulfillmentGraphNode> }

/**
 * The recipes of these bundles, from the kit-fulfilment graph. One query per level of nesting plus one, however many bundles.
 * A graph that cannot be walked as a whole (too deep, or edited while read) is retried bundle by bundle, so one bad recipe
 * never takes the screen down with it.
 */
export async function loadBundleRecipes(client: BundleClient, bundleIds: readonly string[]): Promise<LoadedRecipes> {
  const ids = [...new Set(bundleIds)]
  const recipes = new Map<string, BundleRecipe>()
  if (ids.length === 0) return { recipes, graph: new Map() }

  let graph: Map<string, FulfillmentGraphNode>
  try {
    graph = await loadFulfillmentProductGraph(client, ids)
  } catch {
    graph = new Map()
    for (const id of ids) {
      try {
        for (const [nodeId, node] of await loadFulfillmentProductGraph(client, [id])) graph.set(nodeId, node)
      } catch {
        recipes.set(id, { parts: [], problem: 'unreadable' })
      }
    }
  }

  for (const id of ids) {
    if (recipes.has(id)) continue
    if (!graph.get(id)?.productComponents.length) {
      recipes.set(id, { parts: [], problem: 'no-recipe' })
      continue
    }
    try {
      const expanded = [...expandFulfillmentRequirementsDecimal(id, 1, graph)]
      // A bundle left among the parts is one that cannot be built at all: no recipe of its own, or only non-inventory parts.
      const unbuildable = expanded.some(([partId]) => graph.get(partId)?.type === 'KIT')
      recipes.set(id, unbuildable
        ? { parts: [], problem: 'no-recipe' }
        : { parts: expanded.map(([productId, qty]) => ({ productId, qty })), problem: null })
    } catch (error) {
      recipes.set(id, { parts: [], problem: error instanceof Error && /^Circular/.test(error.message) ? 'circular' : 'unreadable' })
    }
  }
  return { recipes, graph }
}

/** Every product in a bundle's recipe, nested bundles and their parts included; non-inventory parts are left out. */
export function recipeComponentIds(bundleId: string, graph: ReadonlyMap<string, FulfillmentGraphNode>): Set<string> {
  const found = new Set<string>()
  const queue = [bundleId]
  while (queue.length > 0) {
    for (const component of graph.get(queue.pop()!)?.productComponents ?? []) {
      if (component.componentType === 'NON_INVENTORY' || found.has(component.componentId)) continue
      found.add(component.componentId)
      queue.push(component.componentId)
    }
  }
  return found
}

/**
 * THE figure for every screen that shows a bundle. The rule follows the shop stock push: per warehouse, the whole number of
 * bundles the free stock (quantity minus reserved, never below 0) of every part allows; an archived part allows none; then
 * summed. What the push takes off on top (location buffers, orders the shop has but IMS holds no reservation for) belongs to
 * the shop channel and is not applied here.
 *
 * Six queries for any number of bundles, plus one per level of nesting; none when there is no bundle. Screens pass no `shop`.
 */
export async function loadBundleAvailability(client: BundleClient, bundleIds: readonly string[], shop?: BundleShopView): Promise<Map<string, BundleAvailability>> {
  const out = new Map<string, BundleAvailability>()
  const { recipes, graph } = await loadBundleRecipes(client, bundleIds)
  if (recipes.size === 0) return out

  const componentIds = new Set<string>()
  const skuById = new Map<string, string>()
  for (const node of graph.values()) {
    for (const component of node.productComponents) {
      componentIds.add(component.componentId)
      skuById.set(component.componentId, component.componentSku)
    }
  }
  const partIds = [...new Set([...recipes.values()].flatMap((recipe) => recipe.parts.map((part) => part.productId)))]

  const [archived, warehouses, conditionCheck] = await Promise.all([
    client.product.findMany({ where: { id: { in: [...componentIds] }, lifecycleStatus: 'ARCHIVED' }, select: { id: true } }),
    client.warehouse.findMany({
      where: { AND: [{ active: true }, shop?.warehouses ?? {}] },
      select: { id: true, code: true, name: true, type: true, availableForSale: true },
      orderBy: { code: 'asc' },
    }),
    readReturnConditionCheckEnabled(client),
  ])
  const levels = await client.stockLevel.findMany({
    where: { productId: { in: partIds }, warehouseId: { in: warehouses.map((warehouse) => warehouse.id) } },
    select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
  })

  const zero = new Prisma.Decimal(0)
  const free = new Map<string, Prisma.Decimal>()
  for (const level of levels) {
    free.set(`${level.productId}|${level.warehouseId}`, Prisma.Decimal.max(zero, toDecimal(level.quantity).minus(toDecimal(level.reservedQty))))
  }

  const archivedIds = new Set(archived.map((row) => row.id))
  for (const [bundleId, recipe] of recipes) {
    // An archived part anywhere in the recipe, a nested bundle included.
    const blocked = recipe.parts.length === 0 || [...recipeComponentIds(bundleId, graph)].some((id) => archivedIds.has(id))
    const counted = (warehouse: (typeof warehouses)[number]) => warehouse.availableForSale && !(conditionCheck && isQuarantineWarehouseType(warehouse.type))
    const buildableAt = (warehouseId: string, levelOf: ReadonlyMap<string, Prisma.Decimal>) => {
      let buildable: Prisma.Decimal | null = null
      let limiting: string | null = null
      for (const part of blocked ? [] : recipe.parts) {
        const fromPart = part.qty.gt(0)
          ? (levelOf.get(`${part.productId}|${warehouseId}`) ?? zero).div(part.qty).floor()
          : zero
        if (buildable === null || fromPart.lt(buildable)) {
          buildable = fromPart
          limiting = skuById.get(part.productId) ?? null
        }
      }
      return { qty: buildable?.toNumber() ?? 0, limiting }
    }

    let left: ReadonlyMap<string, Prisma.Decimal> = free
    if (shop && !blocked) {
      const claimed = shop.claimed(bundleId)
      const reduced = new Map(free)
      // A stable sort: warehouses that could build as many keep the order of their codes.
      const order = warehouses.filter(counted)
        .map((warehouse) => ({ id: warehouse.id, qty: buildableAt(warehouse.id, free).qty }))
        .sort((a, b) => b.qty - a.qty)
      for (const part of recipe.parts) {
        let claim = claimed.get(part.productId) ?? zero
        for (const { id } of order) {
          if (!claim.gt(0)) break
          const key = `${part.productId}|${id}`
          const taken = Prisma.Decimal.min(claim, reduced.get(key) ?? zero)
          reduced.set(key, (reduced.get(key) ?? zero).minus(taken))
          claim = claim.minus(taken)
        }
      }
      left = reduced
    }

    const rows = warehouses.map((warehouse): BundleWarehouseStock => {
      const { qty, limiting } = buildableAt(warehouse.id, left)
      return {
        warehouseId: warehouse.id,
        warehouseCode: warehouse.code,
        warehouseName: warehouse.name,
        counted: counted(warehouse),
        calculatedQty: qty,
        limitingComponent: limiting,
      }
    })
    out.set(bundleId, {
      available: rows.reduce((sum, row) => sum + (row.counted ? row.calculatedQty : 0), 0),
      warehouses: rows,
      problem: recipe.problem,
    })
  }
  return out
}
