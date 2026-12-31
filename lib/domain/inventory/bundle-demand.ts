// A bundle (product type KIT) is never bought or made: what was sold as a bundle is demand for its parts. Every planning
// screen that reads sales history splits it here, so they cannot disagree.
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { ExactFigure } from '@/lib/domain/math/exact-figure'
import { splitByCost } from '@/lib/domain/inventory/cogs-bundle-split'
import type { BundleRecipe, BundleRecipeProblem } from '@/lib/products/bundle-availability'

export type BundleSalePart<T> = { sale: T; partId: string; qty: Prisma.Decimal }

/** Sales booked on bundles, as sales of their parts (quantity x recipe). A bundle that cannot be split is returned, never dropped. */
export function splitBundleSales<T extends { productId: string; qty: DecimalInput }>(
  sales: readonly T[],
  recipes: ReadonlyMap<string, BundleRecipe>,
): { parts: Array<BundleSalePart<T>>; unsplit: T[] } {
  const parts: Array<BundleSalePart<T>> = []
  const unsplit: T[] = []
  for (const sale of sales) {
    const recipe = recipes.get(sale.productId)
    if (!recipe || recipe.problem) {
      unsplit.push(sale)
      continue
    }
    for (const part of recipe.parts) parts.push({ sale, partId: part.productId, qty: toDecimal(sale.qty).mul(part.qty) })
  }
  return { parts, unsplit }
}

/**
 * Revenue booked on bundles, moved to their parts. The parts are those of today's recipe (as for demand above) and each one's
 * share is its share of their cost, by quantity where all cost nothing (the COGS report's rule, at today's unit cost). The
 * revenue of a bundle that cannot be split is left out: no product earned it.
 */
export function splitBundleRevenue(
  revenueByProduct: ReadonlyMap<string, number>,
  recipes: ReadonlyMap<string, BundleRecipe>,
  unitCosts: ReadonlyMap<string, Decimal | null>,
): Map<string, number> {
  const out = new Map<string, number>()
  const add = (productId: string, value: number) => out.set(productId, (out.get(productId) ?? 0) + value)
  for (const [productId, revenue] of revenueByProduct) {
    const recipe = recipes.get(productId)
    if (!recipe) {
      add(productId, revenue)
      continue
    }
    if (recipe.problem) continue
    const units = recipe.parts.map((part) => ({ key: part.productId, qty: part.qty, cost: part.qty.mul(unitCosts.get(part.productId) ?? 0) }))
    for (const [partId, share] of splitByCost(units, ExactFigure.of(revenue), 4)) add(partId, Number(share.roundTo(4, 'halfUp')))
  }
  return out
}

/** The notice naming the sold bundles with an archived part or nested bundle in the recipe; null when there is none. */
export function archivedBundlePartNotice(bundles: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  if (bundles.size === 0) return null
  const named = [...bundles].sort(([a], [b]) => a.localeCompare(b))
  const shown = named.slice(0, 10).map(([sku, parts]) => `${sku} (archived: ${[...parts].sort().join(', ')})`).join(', ')
  return `Past sales of ${named.length} bundle(s) involve an archived part or nested bundle. An archived part's share is not counted; the parts of an archived nested bundle still are: ${shown}${named.length > 10 ? ', ...' : ''}. Correct the recipe on the bundle's product page, or restore the part.`
}

const PROBLEM_TEXT: Record<BundleRecipeProblem, string> = {
  'no-recipe': 'no recipe',
  circular: 'circular recipe',
  unreadable: 'recipe could not be read',
}

/** The notice naming the bundles whose parts cannot be planned; null when there is none. */
export function unplannedBundleNotice(bundles: ReadonlyArray<{ sku: string; problem: BundleRecipeProblem }>): string | null {
  if (bundles.length === 0) return null
  const named = [...bundles].sort((a, b) => a.sku.localeCompare(b.sku))
  const shown = named.slice(0, 10).map((bundle) => `${bundle.sku} (${PROBLEM_TEXT[bundle.problem]})`).join(', ')
  return `Parts are not planned for ${named.length} bundle(s) that cannot be split, and their past sales are not counted: ${shown}${named.length > 10 ? ', ...' : ''}. Correct the recipe on the bundle's product page.`
}

export const BUNDLE_SPLIT_NOTICE = 'Past sales booked on a bundle are counted as demand for its parts, split into parts with the recipe the bundle has today: a recipe changed since a sale is not taken into account.'
