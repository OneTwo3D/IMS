import { z } from 'zod'

import { decodeHtmlEntities } from '@/lib/products/category-name'
import { cleanShopName } from '@/lib/products/shop-name'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '../copy/types'

/**
 * WHAT THE PRODUCT IMPORT READS FROM THE SHOP, as a port with no way to write.
 *
 * A port is built over a transport that answers with the raw objects of the helper plugin's three product master routes (plugin 1.8.1 or later): the signed one is
 * lib/connectors/woocommerce/product-master-read.ts, the fixed one here (`fixtureProductMasterTransport`). Every answer is validated strictly. A translation group or a term that does not hold
 * what it should is left out of its page and named in `refused`; a product that does not is a failure that names it. So one bad record does not end a run. No failure repeats a value of the
 * answer, only the names of the fields.
 *
 * Text is as the shop stores it: descriptions are not sanitised here (copy/sanitise.ts does that on the way in), and product text is data, never an instruction.
 */

export const REQUIRED_HELPER_VERSION = '1.8.1'

export type ProductMasterFailure = 'not_configured' | 'unreachable' | 'unauthorised' | 'unreadable' | 'helper_too_old' | 'not_found'
export type PortRead<T> = { ok: true; value: T } | { ok: false; code: ProductMasterFailure; message: string; transient?: boolean }
export type Refused = { externalId: string; why: string }

export type ProductMasterRoute = { route: 'translation-groups'; page: number } | { route: 'product'; externalId: string } | { route: 'terms'; page: number }

/** One signed read of the shop, or its stand-in: the `ok: true` object of the route. It has no method, body or anything else that could change the shop. */
export type ProductMasterTransport = (route: ProductMasterRoute) => Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; code: Exclude<ProductMasterFailure, 'not_found'>; transient?: boolean }>

export type WooTranslationGroup = {
  /** The English product of the group, or null where it has none. */
  source: { externalId: string; locale: 'en' } | null
  copies: { externalId: string; locale: Exclude<ShopLocale, 'en'> }[]
}

export type WooSeo = { title: string | null; description: string | null; focusKeyphrase: string | null; noindex: boolean; canonical: string | null }

export type WooAttributeRead = {
  /** The attribute's key on the product; a variation's choice names it. */
  key: string
  /** The attribute taxonomy (`pa_...`), or null for a text of the product's own. */
  taxonomy: string | null
  name: string
  /** A taxonomy attribute's values, in the shop's display order. */
  termExternalIds: string[]
  /** The values of an attribute that is no taxonomy. */
  values: string[]
  position: number
  visible: boolean
  variation: boolean
}

export type WooProductRead = {
  externalId: string
  /** Null only for a variation the shop has filed under no language: it is read as its parent's, and listed. */
  locale: ShopLocale | null
  /** `simple`, `variable`, `variation` or another product type of the shop. */
  type: string
  parentExternalId: string | null
  status: string
  /** The shop shows it only to who has the password. The password itself is never read. */
  passwordProtected: boolean
  visibility: 'visible' | 'catalog' | 'search' | 'hidden'
  menuOrder: number
  sku: string | null
  gtin: string | null
  name: string
  slug: string
  shortDescriptionHtml: string
  descriptionHtml: string
  /** The main picture first. `url` is null where the shop has no file for the picture. */
  images: { externalImageId: string; url: string | null; alt: string | null }[]
  categoryExternalIds: string[]
  primaryCategoryExternalId: string | null
  brandExternalIds: string[]
  primaryBrandExternalId: string | null
  tagExternalIds: string[]
  attributes: WooAttributeRead[]
  /** What a variation chose of its parent's attributes; an empty value stands for any value. */
  variationValues: { key: string; taxonomy: string | null; termExternalId: string | null; value: string }[]
  variationExternalIds: string[]
  /** The swatch plugin's setting for this product, as the shop stores it. */
  swatches: unknown
  seo: WooSeo
  /**
   * For a translated copy: whether its text is still what the translation pipeline wrote, and whether that was made from the English text as it is now.
   * Null for the English copy, and where the shop cannot say.
   */
  machine: { untouched: boolean; sourceCurrent: boolean } | null
  modifiedGmt: string | null
}

export type WooTermRead = {
  externalId: string
  /** `product_cat`, `pwb-brand`, `product_tag` or an attribute taxonomy `pa_...`. */
  taxonomy: string
  locale: ShopLocale | null
  /** One id of the translation group, the same on every member; null without a group. */
  groupExternalId: string | null
  parentExternalId: string | null
  slug: string
  name: string
  description: string
  order: number | null
  swatch: Record<string, unknown> | null
  seo: WooSeo
  /** Of a category only: the name before cleanShopName. */
  sentName?: string
}

export type WooTranslationGroupsPage = { page: number; pages: number; total: number; groups: WooTranslationGroup[]; refused: Refused[] }
export type WooTermsPage = {
  page: number
  pages: number
  total: number
  terms: WooTermRead[]
  refused: Refused[]
  /** The attribute list and the registered shortcodes: on page 1, null on the others. */
  attributes: { taxonomy: string; label: string; type: string; orderBy: string }[] | null
  shortcodes: string[] | null
}

export interface ProductMasterReadPort {
  translationGroups(page: number): Promise<PortRead<WooTranslationGroupsPage>>
  product(externalId: string): Promise<PortRead<WooProductRead>>
  terms(page: number): Promise<PortRead<WooTermsPage>>
}

// --- the answers, as the plugin sends them ---

const externalId = z.string().regex(/^[1-9][0-9]{0,17}$/)
const short = z.string().max(2000)
const optional = short.nullable()
const count = z.number().int().min(0)
const html = z.string().max(2_000_000)
const ids = z.array(externalId).max(2000)
const taxonomy = z.string().regex(/^(product_cat|product_tag|pwb-brand|pa_[^\s]{1,100})$/)
const seo = z.strictObject({ title: optional, description: z.string().max(10_000).nullable(), focus_keyphrase: optional, noindex: z.boolean(), canonical: optional })

const paged = { ok: z.literal(true), default_language: z.string().nullable(), page: count, pages: count, total: count }
const groupsPage = z.strictObject({ ...paged, groups: z.array(z.unknown()).max(500) })
const group = z.strictObject({ members: z.array(z.strictObject({ id: externalId, locale: z.string().max(20).nullable() })).min(1).max(50) })

const termsPage = z.strictObject({
  ...paged,
  terms: z.array(z.unknown()).max(1000),
  attributes: z.array(z.strictObject({ taxonomy, label: short, type: short, order_by: short })).max(1000).optional(),
  shortcodes: z.array(z.string().min(1).max(200)).max(5000).optional(),
  helper_version: z.string().max(20).optional(),
})
const term = z.strictObject({
  id: externalId,
  taxonomy,
  locale: z.enum(SHOP_LOCALES).nullable(),
  group: externalId.nullable(),
  parent_id: externalId.nullable(),
  slug: short,
  name: short,
  description: html,
  order: z.number().int().nullable(),
  swatch: z.record(z.string(), z.unknown()).nullable(),
  seo,
})

const product = z.strictObject({
  id: externalId,
  locale: z.enum(SHOP_LOCALES).nullable(),
  type: z.string().min(1).max(40),
  parent_id: externalId.nullable(),
  status: z.string().min(1).max(40),
  password_protected: z.boolean(),
  visibility: z.enum(['visible', 'catalog', 'search', 'hidden']),
  menu_order: z.number().int(),
  sku: optional,
  gtin: optional,
  name: short,
  slug: short,
  short_description: html,
  description: html,
  images: z.array(z.strictObject({ id: externalId, url: optional, alt: optional })).max(100),
  category_ids: ids,
  primary_category_id: externalId.nullable(),
  brand_ids: ids,
  primary_brand_id: externalId.nullable(),
  tag_ids: ids,
  attributes: z.array(z.strictObject({
    key: short,
    taxonomy: taxonomy.nullable(),
    name: short,
    term_ids: ids,
    values: z.array(z.string().max(100_000)).max(1000),
    position: z.number().int(),
    visible: z.boolean(),
    variation: z.boolean(),
  })).max(500),
  variation_values: z.array(z.strictObject({ key: short, taxonomy: taxonomy.nullable(), term_id: externalId.nullable(), value: short })).max(500),
  variation_ids: z.array(externalId).max(1000),
  swatches: z.unknown(),
  seo,
  machine: z.strictObject({ untouched: z.boolean(), source_current: z.boolean() }).nullable(),
  modified_gmt: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/).nullable(),
})
const productAnswer = z.strictObject({ ok: z.literal(true), product: z.unknown() })

const FAILURES: Record<Exclude<ProductMasterFailure, 'not_found'>, string> = {
  not_configured: 'The shop address or the shared secret is not set up.',
  unreachable: 'The shop did not answer.',
  unauthorised: 'The shop refused the signed request.',
  unreadable: 'The answer of the shop could not be read.',
  helper_too_old: `The onetwoInventory Helper plugin of the shop is older than ${REQUIRED_HELPER_VERSION}, which the product import needs, or is not active.`,
}

const atLeast = (version: string | undefined, required: string) => version !== undefined && version.localeCompare(required, 'en', { numeric: true }) >= 0

/** The fields an answer got wrong. Never a value. */
const fields = (error: z.ZodError) => [...new Set(error.issues.map((issue) => (issue.code === 'unrecognized_keys' ? [...issue.path, ...issue.keys] : issue.path).join('.') || 'answer'))].slice(0, 10).join(', ')

/** The id a refused record names, where it can be read at all. */
const idOf = (value: unknown, pick: (record: Record<string, unknown>) => unknown): string => {
  const found = value !== null && typeof value === 'object' ? pick(value as Record<string, unknown>) : null
  return externalId.safeParse(found).success ? (found as string) : 'unknown'
}

// WordPress stores some characters of plain text as HTML entities. Names, labels and values are cleaned as the product sync cleans them (cleanShopName); other plain text loses its entities only. HTML fields, slugs and addresses stay as they are.
const plain = (value: string | null) => (value === null ? null : decodeHtmlEntities(value))

const camelSeo = (value: z.output<typeof seo>): WooSeo => ({ title: plain(value.title), description: plain(value.description), focusKeyphrase: plain(value.focus_keyphrase), noindex: value.noindex, canonical: value.canonical })

/** A group as one English source and at most one copy per language, or why it is not one. */
function groupOf(members: z.output<typeof group>['members']): WooTranslationGroup | string {
  const byLocale = new Map<ShopLocale, string>()
  for (const member of members) {
    const locale = SHOP_LOCALES.find((known) => known === member.locale)
    if (!locale) return `product ${member.id} has no shop language`
    if (byLocale.has(locale)) return `two products of the group are in the language ${locale}`
    byLocale.set(locale, member.id)
  }
  const source = byLocale.get(SOURCE_LOCALE)
  return {
    source: source === undefined ? null : { externalId: source, locale: SOURCE_LOCALE as 'en' },
    copies: SHOP_LOCALES.flatMap((locale) => (locale !== 'en' && byLocale.has(locale) ? [{ externalId: byLocale.get(locale)!, locale }] : [])),
  }
}

export function productMasterReadPort(transport: ProductMasterTransport): ProductMasterReadPort {
  const failed = (code: keyof typeof FAILURES, subject: string, transient?: boolean) => ({ ok: false as const, code, message: `${subject}: ${FAILURES[code]}`, ...(transient && { transient }) })
  const invalid = (subject: string, error: z.ZodError) => ({ ok: false as const, code: 'unreadable' as const, message: `${subject}: the answer of the shop does not hold what it should in ${fields(error)}.` })

  return {
    async translationGroups(page) {
      const subject = `Translation groups, page ${page}`
      const read = await transport({ route: 'translation-groups', page })
      if (!read.ok) return failed(read.code, subject, read.transient)
      const parsed = groupsPage.safeParse(read.value)
      if (!parsed.success) return invalid(subject, parsed.error)
      if (parsed.data.page !== page) return failed('unreadable', subject)
      const groups: WooTranslationGroup[] = []
      const refused: Refused[] = []
      for (const raw of parsed.data.groups) {
        const named = () => idOf(raw, (record) => (Array.isArray(record.members) ? (record.members[0] as { id?: unknown } | undefined)?.id : null))
        const one = group.safeParse(raw)
        if (!one.success) { refused.push({ externalId: named(), why: `the group does not hold what it should in ${fields(one.error)}` }); continue }
        const built = groupOf(one.data.members)
        if (typeof built === 'string') refused.push({ externalId: named(), why: built })
        else groups.push(built)
      }
      return { ok: true, value: { page, pages: parsed.data.pages, total: parsed.data.total, groups, refused } }
    },

    async product(id) {
      const subject = `Product ${id}`
      if (!externalId.safeParse(id).success) return { ok: false, code: 'unreadable', message: 'The product id is not a number.' }
      const read = await transport({ route: 'product', externalId: id })
      if (!read.ok) return failed(read.code, subject, read.transient)
      const answer = productAnswer.safeParse(read.value)
      if (!answer.success) return invalid(subject, answer.error)
      if (answer.data.product === null) return { ok: false, code: 'not_found', message: `${subject}: the shop has no such product.` }
      const parsed = product.safeParse(answer.data.product)
      if (!parsed.success) return invalid(subject, parsed.error)
      const p = parsed.data
      if (p.locale === null && p.type !== 'variation') return { ok: false, code: 'unreadable', message: `${subject}: the answer of the shop does not hold what it should in locale.` }
      // Another product's answer would be taken over as this one's.
      if (p.id !== id) return failed('unreadable', subject)
      return {
        ok: true,
        value: {
          externalId: p.id,
          locale: p.locale,
          type: p.type,
          parentExternalId: p.parent_id,
          status: p.status,
          passwordProtected: p.password_protected,
          visibility: p.visibility,
          menuOrder: p.menu_order,
          sku: p.sku,
          gtin: p.gtin,
          name: cleanShopName(p.name),
          slug: p.slug,
          shortDescriptionHtml: p.short_description,
          descriptionHtml: p.description,
          images: p.images.map((image) => ({ externalImageId: image.id, url: image.url, alt: plain(image.alt) })),
          categoryExternalIds: p.category_ids,
          primaryCategoryExternalId: p.primary_category_id,
          brandExternalIds: p.brand_ids,
          primaryBrandExternalId: p.primary_brand_id,
          tagExternalIds: p.tag_ids,
          attributes: p.attributes.map(({ term_ids, ...attribute }) => ({ ...attribute, name: cleanShopName(attribute.name), values: attribute.values.map((each) => cleanShopName(each)), termExternalIds: term_ids })),
          // A taxonomy attribute's value is a slug; another's is the text the product lists.
          variationValues: p.variation_values.map(({ term_id, ...value }) => ({ ...value, value: value.taxonomy === null ? cleanShopName(value.value) : value.value, termExternalId: term_id })),
          variationExternalIds: p.variation_ids,
          swatches: p.swatches ?? null,
          seo: camelSeo(p.seo),
          machine: p.machine && { untouched: p.machine.untouched, sourceCurrent: p.machine.source_current },
          modifiedGmt: p.modified_gmt,
        },
      }
    },

    async terms(page) {
      const subject = `Product terms, page ${page}`
      const read = await transport({ route: 'terms', page })
      if (!read.ok) return failed(read.code, subject, read.transient)
      const parsed = termsPage.safeParse(read.value)
      if (!parsed.success) return invalid(subject, parsed.error)
      const data = parsed.data
      // Asked on the first page, before any product: an older plugin answers in another shape, and would be refused once for every product.
      if (page === 1 && !atLeast(data.helper_version, REQUIRED_HELPER_VERSION)) return failed('helper_too_old', subject)
      // Without the attribute list and the shortcode names the import would read every attribute as unknown and every shortcode as text.
      if (data.page !== page || (page === 1 && (!data.attributes || !data.shortcodes))) return failed('unreadable', subject)
      const terms: WooTermRead[] = []
      const refused: Refused[] = []
      for (const raw of data.terms) {
        const one = term.safeParse(raw)
        if (!one.success) { refused.push({ externalId: idOf(raw, (record) => record.id), why: `the term does not hold what it should in ${fields(one.error)}` }); continue }
        const t = one.data
        terms.push({
          externalId: t.id,
          taxonomy: t.taxonomy,
          locale: t.locale,
          groupExternalId: t.group,
          parentExternalId: t.parent_id,
          slug: t.slug,
          name: cleanShopName(t.name),
          // A category's name also as the shop sends it: the plan cleans that with the one function the category mirror uses.
          ...(t.taxonomy === 'product_cat' ? { sentName: t.name } : {}),
          description: t.description,
          order: t.order,
          swatch: t.swatch,
          seo: camelSeo(t.seo),
        })
      }
      return {
        ok: true,
        value: {
          page,
          pages: data.pages,
          total: data.total,
          terms,
          refused,
          attributes: data.attributes?.map(({ order_by, ...attribute }) => ({ ...attribute, label: cleanShopName(attribute.label), orderBy: order_by })) ?? null,
          shortcodes: data.shortcodes ?? null,
        },
      }
    },
  }
}

/** The answers of the three routes held in memory, in the plugin's own shapes: for tests, and for a run over a recorded shop. */
export type ProductMasterFixtures = {
  groups: unknown[]
  products: Record<string, unknown>
  terms: unknown[]
  attributes: unknown[]
  shortcodes: string[]
}

const FIXTURE_GROUPS_PER_PAGE = 100
const FIXTURE_TERMS_PER_PAGE = 200

export function fixtureProductMasterTransport(shop: ProductMasterFixtures): ProductMasterTransport {
  return async (request) => {
    if (request.route === 'product') return { ok: true, value: { ok: true, product: Object.hasOwn(shop.products, request.externalId) ? structuredClone(shop.products[request.externalId]) : null } }
    const [rows, size] = request.route === 'terms' ? [shop.terms, FIXTURE_TERMS_PER_PAGE] : [shop.groups, FIXTURE_GROUPS_PER_PAGE]
    const paged = { ok: true, default_language: SOURCE_LOCALE, page: request.page, pages: Math.ceil(rows.length / size), total: rows.length }
    const slice = structuredClone(rows.slice((request.page - 1) * size, request.page * size))
    if (request.route === 'translation-groups') return { ok: true, value: { ...paged, groups: slice } }
    return { ok: true, value: { ...paged, terms: slice, ...(request.page === 1 ? { helper_version: REQUIRED_HELPER_VERSION, attributes: structuredClone(shop.attributes), shortcodes: [...shop.shortcodes] } : {}) } }
  }
}
