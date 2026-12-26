import { fetchWooCatalogueMap, type CartReferenceDeps, type ReferenceFailure, type WooCatalogueRead } from '@/lib/connectors/woocommerce/cart-reference'
import type { WooIdMaps } from '../rules/parse-woo-rules'

/**
 * THE SHOP'S CATALOGUE AS THE ENGINE'S IDS. Discount rules, coupons and the fixed-price list name shop ids: every language copy of a product,
 * category terms and brand terms. The IMS holds one shop id per product, no shop category ids and no brands, so these are read from the shop.
 *
 * PRODUCTS. A shop id's own IMS product wins. Any other copy of its translation group takes the one IMS product linked to a member of the
 * group; if members are linked to different IMS products, the unlinked ones stay unmapped. Nothing is matched by SKU.
 * `sellableProductIds` holds every copy of something the shop sells, also a copy that is not published itself: left unmapped, naming it
 * means a link is missing.
 *
 * TERMS. Every existing category and brand id maps to ONE canonical id: the group the shop read gives (the default language's copy where
 * there is one, else the lowest id of the group), else the term's own id. ProductFact carries these canonical ids.
 *
 * TERMS OF A PRODUCT come from the shop product the IMS product is linked to; a variation's from its parent. `categoryIds` are its own,
 * `categoryIdsWithAncestors` those and all the parents of the CANONICAL category (not of the linked copy's). A product that is not in `termsByProductId` has terms that are NOT KNOWN, which is
 * not the same as none: take them with `wooTermsOf` and treat null as missing.
 */

export type WooProductTerms = {
  categoryIds: string[]; categoryIdsWithAncestors: string[]; brandIds: string[]
  // Of the shop's shipping: origin codes (null: not known, the helper plugin is older than 1.7.0; []: the shop has none) and shipping class slug.
  originCodes: string[] | null; shippingClass: string | null
  virtual: boolean | null // of the linked product or variation itself: WooCommerce does not inherit it
}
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
  /** A canonical category and its canonical parents; a loop in the shop's tree ends where it closes. */
  const withAncestors = (id: string): string[] => {
    const seen = new Set<string>()
    let current: string | null = id
    while (current !== null && !seen.has(current)) {
      seen.add(current)
      const parent: string | null = parents.get(current) ?? null
      current = parent === null ? null : categoryIdByExternal.get(parent) ?? parent
    }
    return [...seen]
  }
  const canonical = (ids: string[], map: Map<string, string>) => unique(ids.map((id) => map.get(id) ?? id))

  const products = new Map(read.products.map((product) => [product.id, product]))
  const termsByProductId = new Map<string, WooProductTerms>()
  for (const { productId, externalProductId } of links) {
    const linked = products.get(externalProductId)
    // A variation whose parent is not listed, or that has none, has terms nobody can tell.
    const holder = linked?.variation ? (linked.parentId === null ? undefined : products.get(linked.parentId)) : linked
    if (!holder) continue
    const categoryIds = canonical(holder.categoryIds, categoryIdByExternal)
    termsByProductId.set(productId, {
      categoryIds,
      categoryIdsWithAncestors: unique(categoryIds.flatMap(withAncestors)),
      brandIds: canonical(holder.brandIds, brandIdByExternal),
      // The plugin gives each row its own values already: a variation's origins are its parent's, and its class its own or else the parent's.
      originCodes: linked!.originCodes ?? null,
      shippingClass: linked!.shippingClass ?? null,
      virtual: linked!.virtual ?? null,
    })
  }

  const sellableGroups = new Set(read.products.flatMap((product) => (product.sellable && product.group !== null ? [product.group] : [])))
  const sellableProductIds = new Set(read.products.filter((product) => product.sellable || (product.group !== null && sellableGroups.has(product.group))).map((product) => product.id))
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

/** Reads the shop and the IMS each time it is called. A failed read of either is a failure, never an empty catalogue; `ours`: the IMS's failed. */
export function wooCatalogueSource(
  deps: { read?: CartReferenceDeps; links?: () => Promise<WooProductLink[]> } = {},
): () => Promise<{ ok: true; value: WooCatalogue } | { ok: false; code: ReferenceFailure; ours?: true }> {
  return async () => {
    const read = await fetchWooCatalogueMap(deps.read)
    if (!read.ok) return read
    let links: WooProductLink[]
    try {
      links = await (deps.links ?? productLinks)()
    } catch {
      return { ok: false, code: 'unreadable', ours: true }
    }
    return { ok: true, value: buildWooCatalogue(read.value, links) }
  }
}
