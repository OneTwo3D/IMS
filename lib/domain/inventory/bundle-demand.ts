// A bundle (product type KIT) is never bought or made: what was sold as a bundle is demand for its parts. Every planning
// screen that reads sales history splits it here, so they cannot disagree.
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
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
