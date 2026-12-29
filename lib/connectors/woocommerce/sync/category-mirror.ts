import { db } from '@/lib/db'
import { wcFetch } from '../api'
import type { ConnectorCredentials } from '@/lib/connectors/types'
import {
  buildProductCategoryPathNormalized,
  cleanProductCategoryName,
} from '@/lib/products/categories'
import { logActivity } from '@/lib/activity-log'
import { getWcSourceLanguage, readWcLanguage, readWcTranslations, WC_SOURCE_LANGUAGE_SETTING_KEY } from './shop-language'

export type WcCategory = {
  id: number
  name: string
  slug: string
  parent: number
  /** The term's language, only on a shop that has translations. */
  lang?: string
  /** Language to term id of the same category, only where the shop sends any. */
  translations?: Record<string, number>
}

export type WcCategoryMirror = {
  wcToIms: Map<number, string>
  wcDepth: Map<number, number>
  /** Terms of a translated shop that deliberately have no IMS category (no source-language term to stand for them). */
  unmapped?: Set<number>
}

const TREE_CACHE_TTL_MS = 5 * 60 * 1000
/**
 * Keyed on the WooCommerce settings VERSION as well as the time (o3d-mlc7). A rebind or
 * product-id cache reset bumps that version, and without it this cache would keep serving
 * the previous store's category tree for up to the TTL — so an import running under
 * store-B credentials would resolve store-A categories and link them onto store-B
 * products. Same class of leak as the mapping writes the fence protects, one layer up.
 */
let cached: { fetchedAt: number; mirror: WcCategoryMirror | null; settingsVersion: string | null } | null = null

export function clearWcCategoryMirrorCache(): void {
  cached = null
}

/**
 * A hard ceiling on the category walk (o3d-jcx).
 *
 * This loop was `while (true)` with `x-wp-totalpages` as its ONLY ending, which is unbounded twice
 * over: a header the API could not read arrived as NaN, `NaN <= page` is false, and the walk never
 * ended — it asked a store with no more categories for empty page after empty page, for ever.
 * Fifty pages is 5,000 categories at the size asked for, and still 500 against a store that caps
 * `per_page` at the WooCommerce default of ten.
 */
const MAX_WC_CATEGORY_PAGES = 50

export async function fetchWcCategoryTree(
  creds?: ConnectorCredentials | null,
): Promise<{ ok: true; categories: WcCategory[]; /** The X-WP-Total of the first page, when the store sent one. */ declaredTotal?: number } | { ok: false; error: string }> {
  const all: WcCategory[] = []
  let declaredTotal: number | undefined
  for (let page = 1; page <= MAX_WC_CATEGORY_PAGES; page += 1) {
    const res = await wcFetch('/products/categories', { per_page: '100', page: String(page) }, creds)
    if (res.error) return { ok: false, error: res.error }
    if (!Array.isArray(res.data)) return { ok: false, error: 'Unexpected response shape from WC categories endpoint' }
    if (page === 1 && res.totalItemsPresent && res.totalItems > 0) declaredTotal = res.totalItems
    const batch = res.data as Array<{ id: number; name: string; slug: string; parent?: number; lang?: unknown; translations?: unknown }>
    for (const raw of batch) {
      const lang = readWcLanguage(raw.lang)
      const translations = readWcTranslations(raw.translations)
      all.push({
        id: raw.id,
        name: raw.name,
        slug: raw.slug,
        parent: raw.parent ?? 0,
        ...(lang ? { lang } : {}),
        ...(Object.keys(translations).length > 0 ? { translations } : {}),
      })
    }
    // ONLY AN EMPTY PAGE ENDS A WALK — the rule `fetchAllWcRefundsForOrder` established (o3d-okbd).
    // `x-wp-totalpages` cannot: a store that never sends it is indistinguishable from one reporting
    // a single page, so ending on it takes "the store said nothing" for "there is no more". Nor can
    // a short page: `per_page` is a request, not a grant.
    if (batch.length === 0) return { ok: true, categories: all, ...(declaredTotal !== undefined ? { declaredTotal } : {}) }
  }
  // Reported as a failure rather than passed off as the whole tree: the caller fails OPEN (it
  // leaves categoryId untouched), and a truncated tree would instead link products to the wrong
  // ancestor — a wrong answer is worse than no answer here.
  return {
    ok: false,
    error: `The WooCommerce category list did not end within ${MAX_WC_CATEGORY_PAGES} pages`,
  }
}

/**
 * Build ancestor chain (root-most first) for a WC category id.
 * Cycle-safe via a `seen` guard.
 */
export function chainFor(id: number, byId: Map<number, WcCategory>): WcCategory[] {
  const chain: WcCategory[] = []
  const seen = new Set<number>()
  let cur = byId.get(id)
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    chain.unshift(cur)
    cur = cur.parent !== 0 ? byId.get(cur.parent) : undefined
  }
  return chain
}

/**
 * Which terms of a translated shop are the source language's, and which source term each other one stands for.
 *
 *   - A shop whose terms carry no language has one language: every term is its own source.
 *   - `wrong_source`: terms have languages but none has the source language. That is a wrong setting.
 *   - A term of another language stands for the term its `translations` names under the source language, when the
 *     list holds that term and it is of the source language. Otherwise it has no source and is left out.
 *     A term without a language among terms that have one is left out too.
 */
export function splitWcCategoriesByLanguage(
  categories: readonly WcCategory[],
  sourceLanguage: string,
): { kind: 'ok'; translated: boolean; sourceIdOf: Map<number, number> } | { kind: 'wrong_source'; languages: string[] } {
  const translated = categories.some((c) => c.lang !== undefined)
  if (!translated) return { kind: 'ok', translated, sourceIdOf: new Map(categories.map((c) => [c.id, c.id])) }
  const sourceIds = new Set(categories.filter((c) => c.lang === sourceLanguage).map((c) => c.id))
  if (sourceIds.size === 0) {
    return { kind: 'wrong_source', languages: [...new Set(categories.flatMap((c) => c.lang ?? []))].sort() }
  }
  const sourceIdOf = new Map<number, number>()
  for (const c of categories) {
    const source = sourceIds.has(c.id) ? c.id : c.lang !== undefined ? c.translations?.[sourceLanguage] : undefined
    if (source !== undefined && sourceIds.has(source)) sourceIdOf.set(c.id, source)
  }
  return { kind: 'ok', translated, sourceIdOf }
}

/**
 * The source-language terms as a tree of their own. A parent of another language is replaced by the source term
 * it stands for. A term whose parent has none cannot be placed, and neither can anything under it: it would
 * otherwise be put at a level the shop does not have it at.
 */
export function sourceLanguageCategoryTree(
  categories: readonly WcCategory[],
  sourceIdOf: ReadonlyMap<number, number>,
): WcCategory[] {
  const listed = new Set(categories.map((c) => c.id))
  const sources = categories
    .filter((c) => sourceIdOf.get(c.id) === c.id)
    .map((c) => {
      // A parent the list does not hold ends the chain, as it always has.
      if (c.parent === 0 || !listed.has(c.parent)) return c
      return { ...c, parent: sourceIdOf.get(c.parent) ?? -1 }
    })
  const byId = new Map(sources.map((c) => [c.id, c] as const))
  return sources.filter((c) => chainFor(c.id, byId)[0].parent !== -1)
}

/**
 * Mirror WC's product category tree into IMS' ProductCategory model. Each WC
 * category becomes an IMS ProductCategory whose nameNormalized is the full
 * normalized path (matches the Phase 1 storage strategy). Returns:
 *   - wcToIms: Map<WC category id, IMS category id>
 *   - wcDepth: Map<WC category id, ancestor count> for picking the deepest leaf
 *
 * Result is cached per-process for TREE_CACHE_TTL_MS so repeated single-product
 * webhook calls don't hammer the WC categories endpoint.
 *
 * On a translated shop (Polylang) only the source-language terms become IMS categories; the id of every other
 * language's term leads to the category of its source-language term.
 *
 * Returns null on failure to fetch/build, or when no term is of the source language, so callers can skip
 * category linkage and leave the product's categoryId untouched.
 */
export async function ensureWcCategoryTreeMirrored(
  creds?: ConnectorCredentials | null,
  settingsVersion: string | null = null,
): Promise<WcCategoryMirror | null> {
  if (
    cached
    && Date.now() - cached.fetchedAt < TREE_CACHE_TTL_MS
    && cached.settingsVersion === settingsVersion
  ) {
    return cached.mirror
  }
  const fetched = await fetchWcCategoryTree(creds)
  if (!fetched.ok) return null

  const translated = fetched.categories.some((c) => c.lang !== undefined)
  const sourceLanguage = translated ? await getWcSourceLanguage() : ''
  const split = splitWcCategoriesByLanguage(fetched.categories, sourceLanguage)
  if (split.kind === 'wrong_source') {
    // Cached like a mirror, so that one wrong setting is reported once per TTL and not once per product.
    cached = { fetchedAt: Date.now(), mirror: null, settingsVersion }
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_category_source_language_missing',
      tag: 'sync',
      level: 'ERROR',
      description: `WooCommerce categories were not imported: none of them is in the source language "${sourceLanguage}" `
        + `(the shop has: ${split.languages.join(', ')}). Product categories are left as they are. Correct the setting `
        + `${WC_SOURCE_LANGUAGE_SETTING_KEY}.`,
      metadata: { sourceLanguage, shopLanguages: split.languages },
      resolveUser: false,
    })
    return null
  }
  const wcCategories = split.translated
    ? sourceLanguageCategoryTree(fetched.categories, split.sourceIdOf)
    : fetched.categories
  const byId = new Map(wcCategories.map((c) => [c.id, c] as const))

  // Order parents before children so each upsert can resolve its parentId.
  const sorted = [...wcCategories].sort((a, b) => chainFor(a.id, byId).length - chainFor(b.id, byId).length)

  const wcToIms = new Map<number, string>()
  const wcDepth = new Map<number, number>()
  for (const wc of sorted) {
    const chain = chainFor(wc.id, byId)
    const cleanedSegments = chain
      .map((c) => cleanProductCategoryName(c.name))
      .filter((s): s is string => s !== null && s.length > 0)
    if (cleanedSegments.length === 0) continue
    const nameNormalized = buildProductCategoryPathNormalized(cleanedSegments)
    const parentImsId = wc.parent !== 0 ? wcToIms.get(wc.parent) ?? null : null
    const leafName = cleanedSegments[cleanedSegments.length - 1]
    const node: { id: string } = await db.productCategory.upsert({
      where: { nameNormalized },
      create: { name: leafName, nameNormalized, parentId: parentImsId },
      update: {},
      select: { id: true },
    })
    wcToIms.set(wc.id, node.id)
    wcDepth.set(wc.id, chain.length - 1)
  }

  const unmapped = new Set<number>()
  if (split.translated) {
    for (const wc of fetched.categories) {
      const sourceId = split.sourceIdOf.get(wc.id)
      const imsId = sourceId === undefined ? undefined : wcToIms.get(sourceId)
      if (sourceId === undefined || imsId === undefined) {
        unmapped.add(wc.id)
        continue
      }
      wcToIms.set(wc.id, imsId)
      wcDepth.set(wc.id, wcDepth.get(sourceId) ?? 0)
    }
  }

  const mirror: WcCategoryMirror = { wcToIms, wcDepth, ...(unmapped.size > 0 ? { unmapped } : {}) }
  cached = { fetchedAt: Date.now(), mirror, settingsVersion }
  return mirror
}

/**
 * From the categories array WC attaches to a product (id, name, slug only),
 * pick the IMS id corresponding to the deepest WC category. Falls back to
 * null if no WC category on the product maps to a mirrored entry.
 */
export function pickDeepestImsCategoryId(
  productWcCategories: ReadonlyArray<{ id: number }>,
  mirror: WcCategoryMirror,
): string | null {
  if (productWcCategories.length === 0) return null
  let bestWcId: number | null = null
  let bestDepth = -1
  for (const c of productWcCategories) {
    if (!mirror.wcToIms.has(c.id)) continue
    const depth = mirror.wcDepth.get(c.id) ?? 0
    if (depth > bestDepth) {
      bestWcId = c.id
      bestDepth = depth
    }
  }
  return bestWcId !== null ? mirror.wcToIms.get(bestWcId) ?? null : null
}

// WooCommerce itself has no "primary category" concept; the dominant SEO plugins
// store it in product meta — Yoast as `_yoast_wpseo_primary_product_cat`, Rank Math
// as `rank_math_primary_product_cat`. Both hold the primary term (category) id.
// Yoast is checked first: if a store somehow carries both, Yoast wins (intentional).
const PRIMARY_CATEGORY_META_KEYS = ['_yoast_wpseo_primary_product_cat', 'rank_math_primary_product_cat']

// WC term ids are positive integers; the meta value arrives as a digit string (Yoast)
// or occasionally a number. Reject blanks, decimals, padded junk, and unsafe integers.
function toWcTermId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const id = Number(trimmed)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  }
  return null
}

/**
 * Read the WC primary product-category id from a product's meta_data, if a
 * supported SEO plugin set one. Returns null when absent/blank/non-numeric.
 */
export function pickPrimaryWcCategoryId(
  metaData: ReadonlyArray<{ key: string; value: unknown }> | undefined | null,
): number | null {
  if (!Array.isArray(metaData)) return null
  for (const key of PRIMARY_CATEGORY_META_KEYS) {
    const entry = metaData.find((m) => m?.key === key)
    if (!entry) continue
    const id = toWcTermId(entry.value)
    if (id !== null) return id
  }
  return null
}

/**
 * Resolve a product's IMS category id. Prefer the WC primary category (Yoast /
 * Rank Math) when it's set, is actually one of THIS product's categories, and maps
 * to a mirrored IMS category — that's the one the operator marked primary for a
 * multi-category product. Otherwise (no primary, stale primary pointing at a category
 * the product no longer has, or an unmirrored term) fall back to the deepest mapped
 * WC category. The fallback is intentional: a sensible category beats none.
 */
export function resolveImsCategoryId(
  productWcCategories: ReadonlyArray<{ id: number }>,
  metaData: ReadonlyArray<{ key: string; value: unknown }> | undefined | null,
  mirror: WcCategoryMirror,
): string | null {
  const primaryWcId = pickPrimaryWcCategoryId(metaData)
  const primaryImsId = primaryWcId === null ? undefined : mirror.wcToIms.get(primaryWcId)
  // Compared as IMS categories: on a translated shop the primary may be another language's term of one the product has.
  if (primaryImsId !== undefined && productWcCategories.some((c) => mirror.wcToIms.get(c.id) === primaryImsId)) {
    return primaryImsId
  }
  return pickDeepestImsCategoryId(productWcCategories, mirror)
}
