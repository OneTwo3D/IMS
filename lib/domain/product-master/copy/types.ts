import type { QaFinding } from '../translate/qa'

/** The shop's languages. English is the source the others are translated from. */
export const SHOP_LOCALES = ['en', 'de', 'fr', 'es'] as const
export type ShopLocale = (typeof SHOP_LOCALES)[number]
export const SOURCE_LOCALE: ShopLocale = 'en'

/**
 * THE PRODUCT'S WORKING COPY, ONE PER LANGUAGE (`product_copies`), AND WHAT IS PUBLISHED FROM IT (`product_publications`).
 *
 * `ProductContent` is not this: it keeps the storefront's descriptions as PLAIN TEXT for the warehouse, and the product editor does not write it. `description` and `shortDescription` here are the
 * FORMATTED text shown to customers, sanitised on every write (sanitise.ts); the WooCommerce import fills them from the shop's own HTML. Product text is data, never an instruction.
 */
export type SpecRow = { label: string; value: string }
export type SeoFields = { titleOverride: string | null; description: string | null; shareImageMediaId: string | null; noindex: boolean; canonicalOverride: string | null; focusKeyphrase: string | null }
export type CopyFields = { name: string; slug: string; shortDescription: string | null; description: string | null; specs: SpecRow[]; seo: SeoFields }

/** The names of the fields above, held to the types: a field added there does not compile until it is added here (and then needs a master group, groups.ts). */
export const COPY_FIELD_KEYS = Object.keys({ name: 0, slug: 0, shortDescription: 0, description: 0, specs: 0, seo: 0 } satisfies Record<keyof CopyFields, 0>) as (keyof CopyFields)[]
export const SEO_FIELD_KEYS = Object.keys({ titleOverride: 0, description: 0, shareImageMediaId: 0, noindex: 0, canonicalOverride: 0, focusKeyphrase: 0 } satisfies Record<keyof SeoFields, 0>) as (keyof SeoFields)[]

/** A picture's alt text (`alt`) or a download's title (`title`) that a machine draft proposes, with the English text it was made from. */
export type ProposedMediaText = { mediaId: string; field: 'alt' | 'title'; source: string; text: string }
/** Whether an approval would write this proposal now: the picture or download is there, the language still has no text, and the English one is the one the proposal was made from. */
export function proposalApplies(proposal: ProposedMediaText, row: { kind: string; alt?: unknown; title?: unknown } | null | undefined, locale: ShopLocale): boolean {
  if (!row || row.kind !== (proposal.field === 'alt' ? 'image' : 'download')) return false
  const texts = (row[proposal.field] ?? {}) as Partial<Record<ShopLocale, string>>
  return !texts[locale] && texts[SOURCE_LOCALE] === proposal.source
}
/** A proposed text as it was on the screen of whoever approves. */
export type ApprovedMediaText = { mediaId: string; field: 'alt' | 'title'; text: string }

export type CopyState = 'DRAFT' | 'IN_REVIEW' | 'APPROVED'
export type CopyOrigin = 'person' | 'machine' | 'imported'

export type ProductCopyView = CopyFields & { productId: string; locale: ShopLocale; state: CopyState; origin: CopyOrigin; stale: boolean; lockedByPerson: boolean; version: number } & {
  /** The English text this translation was made from; null for the English copy and where there was none. */
  sourceHash: string | null
  /** The English copy as it is now, or null where there is none: what a save of a translation made now names. */
  currentSourceHash: string | null
  /** Of a machine draft: what the checks found, until the text is changed; else empty. */
  findings: QaFinding[]
}

/** Why a product is not shown to the public (copy/publish.ts). */
export type NotShownCode = 'never_published' | 'archived' | 'component' | 'parent_not_shown' | 'hidden_by_person' | 'withdrawn_by_shop'
export type NotShown = { code: NotShownCode; why: string }

/** The address a publication was refused for: who holds it, and whether that product is shown. */
export type AddressTaken = { holderId: string; sku: string; name: string; slug: string; locale: ShopLocale; shown: boolean; notShown: NotShown[] }

export type CopyRefusal = {
  ok: false
  code: 'not_found' | 'conflict' | 'invalid' | 'slug_taken' | 'not_master' | 'address_taken' | 'findings_open'
  message: string
  /** The product refused, where one call names several. */
  productId?: string
  /** Of `address_taken`. */
  address?: AddressTaken
  /** Of an approval the checks refused. */
  findings?: readonly { code: string; severity: 'block' | 'warn'; detail: string }[]
}
export type CopyResult<T> = { ok: true; value: T } | CopyRefusal

export type LocaleTexts = Partial<Record<ShopLocale, string>>
/** The file's own facts are frozen with the texts, so that a page needs no row of the media store (R286); the files of a deleted picture stay. */
type PublishedFile = { id: string; storageKey: string; mime: string; bytes: number; width: number | null; height: number | null }
export type PublishedMedia = PublishedFile & ({ kind: 'image'; alt: LocaleTexts } | { kind: 'download'; title: LocaleTexts })

export type PublishedProduct = {
  productId: string
  version: number
  /** false: in no listing, search or sitemap, but the page still answers 200. */
  catalogueVisible: boolean
  locales: Partial<Record<ShopLocale, CopyFields>>
  /** The pictures and then the downloads, each in its order, with the texts they had when published (R281). */
  media: PublishedMedia[]
  brandId: string | null
  categoryIds: string[]
  primaryCategoryId: string | null
  tagIds: string[]
  /**
   * One entry per value of a list, else one per attribute, in the order of the attributes and their values. Exactly one of valueId, text, number, yesNo and linkedProductId is set, the one
   * that fits the attribute's type. A publication holds every language, so `text` is per language.
   */
  attributes: {
    attributeId: string
    valueId: string | null
    text: Partial<Record<ShopLocale, string>> | null
    /** A decimal, as a string; the unit is the attribute's. */
    number: string | null
    yesNo: boolean | null
    linkedProductId: string | null
  }[]
  discontinued: null | { rule: 'keep' | 'redirect' | 'gone'; targetProductId: string | null }
}
