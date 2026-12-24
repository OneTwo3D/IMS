import { fetchWooCatalogueMap, type CartReferenceDeps, type ReferenceFailure, type WooCatalogueRead } from '@/lib/connectors/woocommerce/cart-reference'
import type { WooIdMaps } from '../rules/parse-woo-rules'

/**
 * THE SHOP'S CATALOGUE AS THE ENGINE'S IDS. Discount rules, coupons and the fixed-price list name shop ids: every language copy of a product,
 * category terms and brand terms. The IMS holds one shop id per product, no shop category ids and no brands, so these are read from the shop.
 *
 * PRODUCTS. A shop id's own IMS product wins. Any other copy of its translation group takes the one IMS product linked to a member of the
 * group; if members are linked to different IMS products, the unlinked ones stay unmapped. Nothing is matched by SKU.
 *
 * TERMS. Every existing category and brand id maps to ONE canonical id: the group the shop read gives (the default language's copy where
 * there is one, else the lowest id of the group), else the term's own id. ProductFact carries these canonical ids.
 *
 * TERMS OF A PRODUCT come from the shop product the IMS product is linked to; a variation's from its parent. `categoryIds` are its own,
 * `categoryIdsWithAncestors` those and all their parents. A product that is not in `termsByProductId` has terms that are NOT KNOWN, which is
 * not the same as none: take them with `wooTermsOf` and treat null as missing.
 */

export type WooProductTerms = { categoryIds: string[]; categoryIdsWithAncestors: string[]; brandIds: string[] }
export type WooCatalogue = { maps: WooIdMaps; termsByProductId: Map<string, WooProductTerms> } // key: IMS product id
export type WooProductLink = { productId: string; externalProductId: string }

/** The terms of an IMS product, or null where the shop's catalogue does not tell. */
export const wooTermsOf = (catalogue: WooCatalogue, productId: string): WooProductTerms | null => catalogue.termsByProductId.get(productId) ?? null

const unique = <T,>(values: T[]): T[] => [...new Set(values)]

const canonicalIds = (terms: { id: string; group: string | null }[]) => new Map(terms.map((term) => [term.id, term.group ?? term.id]))

export function buildWooCatalogue(read: WooCatalogueRead, links: WooProductLink[]): WooCatalogue {
  const own = new Map(links.map((link) => [link.externalProductId, link.productId]))
  const linkedByGroup = new Map<string, Set<string>>()
  for (const { id, group } of read.products) {
    const linked = own.get(id)
    if (group !== null && linked !== undefined) linkedByGroup.set(group, (linkedByGroup.get(group) ?? new Set()).add(linked))
  }
  const productIdByExternal = new Map(own)
  for (const { id, group } of read.products) {
    const linked = group === null ? undefined : linkedByGroup.get(group)
    if (!own.has(id) && linked?.size === 1) productIdByExternal.set(id, [...linked][0]!)
  }

  const categoryIdByExternal = canonicalIds(read.categories)
  const brandIdByExternal = canonicalIds(read.brands)
  const parents = new Map(read.categories.map((category) => [category.id, category.parentId]))
  /** The category and its parents; a loop in the shop's tree ends where it closes. */
  const withAncestors = (id: string): string[] => {
    const seen = new Set<string>()
    for (let current: string | null = id; current !== null && !seen.has(current); current = parents.get(current) ?? null) seen.add(current)
    return [...seen]
  }
  const canonical = (ids: string[], map: Map<string, string>) => unique(ids.map((id) => map.get(id) ?? id))

  const products = new Map(read.products.map((product) => [product.id, product]))
  const termsByProductId = new Map<string, WooProductTerms>()
  for (const { productId, externalProductId } of links) {
    const linked = products.get(externalProductId)
    const holder = linked && linked.parentId !== null ? products.get(linked.parentId) : linked
    if (!holder) continue
    termsByProductId.set(productId, {
      categoryIds: canonical(holder.categoryIds, categoryIdByExternal),
      categoryIdsWithAncestors: canonical(holder.categoryIds.flatMap(withAncestors), categoryIdByExternal),
      brandIds: canonical(holder.brandIds, brandIdByExternal),
    })
  }

  const sellableProductIds = new Set(read.products.filter((product) => product.sellable).map((product) => product.id))
  return { maps: { productIdByExternal, categoryIdByExternal, brandIdByExternal, sellableProductIds }, termsByProductId }
}

/**
 * The shop id each IMS product holds: `Product.externalProductId`, which the product import and the stock sync keep. (The table
 * ShoppingProductLink was filled once by its migration and nothing has written it since.)
 */
async function productLinks(): Promise<WooProductLink[]> {
  const { db } = await import('@/lib/db')
  const rows = await db.product.findMany({ where: { externalProductId: { not: null } }, select: { id: true, externalProductId: true } })
  return rows.map((row) => ({ productId: row.id, externalProductId: String(row.externalProductId) }))
}

/** Reads the shop and the IMS each time it is called. A failed read of either is a failure, never an empty catalogue. */
export function wooCatalogueSource(
  deps: { read?: CartReferenceDeps; links?: () => Promise<WooProductLink[]> } = {},
): () => Promise<{ ok: true; value: WooCatalogue } | { ok: false; code: ReferenceFailure }> {
  return async () => {
    const read = await fetchWooCatalogueMap(deps.read)
    if (!read.ok) return read
    let links: WooProductLink[]
    try {
      links = await (deps.links ?? productLinks)()
    } catch {
      return { ok: false, code: 'unreadable' }
    }
    return { ok: true, value: buildWooCatalogue(read.value, links) }
  }
}
