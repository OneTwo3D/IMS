import type { WcProductPushDecision } from '@/lib/connectors/woocommerce/sync/product-push-gate'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from './copy/types'

/**
 * THE ONE PLACE THAT SAYS WHICH PRODUCT FIELD BELONGS TO WHICH MASTER GROUP.
 *
 * Product data moves from WooCommerce to the IMS one group at a time: for each group, one system is the master (docs/product-master.md).
 * A writer, the import and the push all ask `groupOfField`, so a field cannot be in one group for one of them and in another for the next.
 */
export const PRODUCT_MASTER_GROUPS = ['identity', 'content', 'media', 'taxonomy', 'seo', 'translations', 'prices', 'identifiers', 'customs'] as const
export type ProductMasterGroup = (typeof PRODUCT_MASTER_GROUPS)[number]
export type ProductMasterMap = Record<ProductMasterGroup, 'woo' | 'ims'>

/** Fields written once per language, with the group of the English one. In every other language they are all `translations`. */
const PER_LANGUAGE_FIELDS: Readonly<Record<string, ProductMasterGroup>> = {
  name: 'content',
  shortDescription: 'content',
  description: 'content',
  specs: 'content',
  slug: 'seo',
  seo: 'seo',
  'seo.titleOverride': 'seo',
  'seo.description': 'seo',
  'seo.shareImageMediaId': 'seo',
  'seo.noindex': 'seo',
  'seo.canonicalOverride': 'seo',
  'seo.focusKeyphrase': 'seo',
  'media.alt': 'media',
  'media.title': 'media',
}

/** Fields a product has once: the same group whatever language is asked about. */
const SHARED_FIELDS: Readonly<Record<string, ProductMasterGroup>> = {
  sku: 'identity',
  type: 'identity',
  parentId: 'identity',
  lifecycleStatus: 'identity',
  active: 'identity',
  catalogueVisible: 'content',
  discontinuedRule: 'content',
  successorProductId: 'content',
  mediaIds: 'media',
  imageUrl: 'media',
  downloads: 'media',
  brandId: 'taxonomy',
  categoryId: 'taxonomy',
  categoryIds: 'taxonomy',
  primaryCategoryId: 'taxonomy',
  tagIds: 'taxonomy',
  attributes: 'taxonomy',
  salesPriceBase: 'prices',
  salePriceBase: 'prices',
  salesPriceTaxInclusive: 'prices',
  saleStartsAt: 'prices',
  saleEndsAt: 'prices',
  barcode: 'identifiers',
  mpn: 'identifiers',
  hsCode: 'customs',
  countryOfOrigin: 'customs',
  customsDescription: 'customs',
  wcUsHsCode: 'customs',
  weight: 'customs',
  widthCm: 'customs',
  heightCm: 'customs',
  depthCm: 'customs',
}

/** Every field the map knows. */
export const PRODUCT_MASTER_FIELDS: readonly string[] = [...Object.keys(PER_LANGUAGE_FIELDS), ...Object.keys(SHARED_FIELDS)]

/** The group of `field` in `locale`, or null for a field or a language the map does not know. */
export function groupOfField(field: string, locale: ShopLocale): ProductMasterGroup | null {
  if (!SHOP_LOCALES.includes(locale)) return null
  if (Object.hasOwn(PER_LANGUAGE_FIELDS, field)) return locale === SOURCE_LOCALE ? PER_LANGUAGE_FIELDS[field] : 'translations'
  return Object.hasOwn(SHARED_FIELDS, field) ? SHARED_FIELDS[field] : null
}

/**
 * The stored map. A group is mastered by the IMS only where the value is a JSON object that names it with exactly `ims`; an absent or unreadable value
 * gives every group `woo`, so nothing is ever pushed by mistake.
 */
export function parseProductMasterMap(value: string | null | undefined): ProductMasterMap {
  let stored: unknown = null
  try {
    stored = JSON.parse(value ?? 'null')
  } catch {
    // Unreadable reads as not stored.
  }
  const named = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {}
  return Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, named[group] === 'ims' ? 'ims' : 'woo'])) as ProductMasterMap
}

/** The groups the IMS may master only while it is allowed to push product fields to WooCommerce. */
const HELD_BY_PUSH_GATE: readonly ProductMasterGroup[] = ['identity', 'prices', 'identifiers']

export function canMasterInIms(group: ProductMasterGroup, push: WcProductPushDecision): { ok: true } | { ok: false; why: string } {
  return !push.allowed && HELD_BY_PUSH_GATE.includes(group) ? { ok: false, why: push.message } : { ok: true }
}
