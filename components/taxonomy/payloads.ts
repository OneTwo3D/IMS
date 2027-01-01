/** WHAT THE TAXONOMY SCREENS SEND, built from what is typed. Each save takes exactly its own fields, so a row read for a screen never goes back as it is. */
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { AttributeInput, AttributeType, AttributeValueInput, AttributeValueView, AttributeView, SwatchKind } from '@/lib/domain/product-master/taxonomy/attributes'
import type { BrandView } from '@/lib/domain/product-master/taxonomy/brands'
import type { TagView } from '@/lib/domain/product-master/taxonomy/tags'
import type { TermSeo } from '@/lib/domain/product-master/taxonomy/terms'

export const LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

type Labels = Partial<Record<ShopLocale, string>>
export type AttributeDraft = { id?: string; code: string; label: Labels; type: AttributeType; unit: string; usedForVariations: boolean; filterable: boolean; swatchKind: SwatchKind; position: string }
export type ValueDraft = { id?: string; code: string; label: Labels; swatchHex: string; position: string }

export const attributeDraftOf = (row: AttributeView): AttributeDraft => ({
  id: row.id, code: row.code, label: row.label, type: row.type, unit: row.unit ?? '', usedForVariations: row.usedForVariations, filterable: row.filterable, swatchKind: row.swatchKind, position: String(row.position),
})

/** An emptied position is not 0: saved so, it would move the row to the front. */
const emptyPosition = 'The position is empty.'

export function attributeInputOf(draft: AttributeDraft): Payload<AttributeInput> {
  if (!draft.position.trim()) return { ok: false, message: emptyPosition }
  // Only a list has variations and swatches: a box ticked before the type was changed does not go along.
  const list = draft.type === 'list'
  return {
    ok: true,
    value: {
      id: draft.id, code: draft.code, label: draft.label, type: draft.type, unit: draft.unit || null, filterable: draft.filterable, position: Number(draft.position),
      usedForVariations: list && draft.usedForVariations, swatchKind: list ? draft.swatchKind : 'none',
    },
  }
}

export const valueDraftOf = (row: AttributeValueView): ValueDraft => ({ id: row.id, code: row.code, label: row.label, swatchHex: row.swatchHex ?? '', position: String(row.position) })

export function valueInputOf(draft: ValueDraft, attributeId: string): Payload<AttributeValueInput> {
  if (!draft.position.trim()) return { ok: false, message: emptyPosition }
  return { ok: true, value: { id: draft.id, attributeId, code: draft.code, label: draft.label, swatchHex: draft.swatchHex || null, position: Number(draft.position) } }
}

/** The web page of a brand or category in one language, as typed. */
export type TermDraft = { slug: string; description: string; titleOverride: string; seoDescription: string; noindex: boolean; canonicalOverride: string; focusKeyphrase: string }

export const EMPTY_DRAFT: TermDraft = { slug: '', description: '', titleOverride: '', seoDescription: '', noindex: false, canonicalOverride: '', focusKeyphrase: '' }

export function draftOf(entry: { slug: string; description: string | null; seo: TermSeo } | undefined): TermDraft {
  if (!entry) return EMPTY_DRAFT
  const { seo } = entry
  return {
    slug: entry.slug,
    description: entry.description ?? '',
    titleOverride: seo.titleOverride ?? '',
    seoDescription: seo.description ?? '',
    noindex: seo.noindex,
    canonicalOverride: seo.canonicalOverride ?? '',
    focusKeyphrase: seo.focusKeyphrase ?? '',
  }
}

export function entryOf(draft: TermDraft) {
  return {
    slug: draft.slug.trim(),
    description: draft.description || null,
    seo: {
      titleOverride: draft.titleOverride || null,
      description: draft.seoDescription || null,
      noindex: draft.noindex,
      canonicalOverride: draft.canonicalOverride || null,
      focusKeyphrase: draft.focusKeyphrase || null,
    },
  }
}

export type Payload<T> = { ok: true; value: T } | { ok: false; message: string }

const emptyAddress = (locale: ShopLocale) => `${LOCALE_NAMES[locale]}: the address part (slug) is empty while other texts are filled in.`

export type BrandDraft = { id?: string; name: string; copy: Record<ShopLocale, TermDraft> }

export const brandDraftOf = (brand?: BrandView): BrandDraft => ({
  id: brand?.id,
  name: brand?.name ?? '',
  copy: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, draftOf(brand?.copy[locale])])) as Record<ShopLocale, TermDraft>,
})

/** A language with every field empty has no page; an emptied address beside other texts is refused, not taken as removing them. */
export function brandInputOf(draft: BrandDraft): Payload<{ id?: string; name: string; copy: Partial<Record<ShopLocale, ReturnType<typeof entryOf> | null>> }> {
  const copy: Partial<Record<ShopLocale, ReturnType<typeof entryOf> | null>> = {}
  for (const locale of SHOP_LOCALES) {
    const page = draft.copy[locale]
    if (page.slug.trim()) copy[locale] = entryOf(page)
    else if (Object.values(page).some((field) => (typeof field === 'string' ? field.trim() !== '' : field))) return { ok: false, message: `${emptyAddress(locale)} The page of a language is removed when all its fields are empty.` }
    else copy[locale] = null
  }
  return { ok: true, value: { id: draft.id, name: draft.name, copy } }
}

export function categoryCopyInputOf(categoryId: string, locale: ShopLocale, draft: TermDraft & { name: string }) {
  if (!draft.slug.trim()) return { ok: false as const, message: emptyAddress(locale) }
  return { ok: true as const, value: { categoryId, locale, name: draft.name, ...entryOf(draft) } }
}

/** A tag is named in the other languages too (its English name is the tag's own). */
export type TagPageDraft = TermDraft & { name: string }
export type TagDraft = { id?: string; name: string; copy: Record<ShopLocale, TagPageDraft> }

export const tagDraftOf = (tag?: TagView): TagDraft => ({
  id: tag?.id,
  name: tag?.name ?? '',
  copy: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, { ...draftOf(tag?.copy[locale]), name: tag?.copy[locale]?.name ?? '' }])) as Record<ShopLocale, TagPageDraft>,
})

/** Only the languages whose texts were changed are sent: what WooCommerce masters in another language is not named by a save, and so not refused for it. */
export function tagInputOf(draft: TagDraft, stored: TagDraft): Payload<{ id?: string; name: string; copy: Partial<Record<ShopLocale, (ReturnType<typeof entryOf> & { name?: string }) | null>> }> {
  const copy: Partial<Record<ShopLocale, (ReturnType<typeof entryOf> & { name?: string }) | null>> = {}
  for (const locale of SHOP_LOCALES) {
    const page = draft.copy[locale]
    if (draft.id && JSON.stringify(page) === JSON.stringify(stored.copy[locale])) continue
    if (page.slug.trim()) copy[locale] = { ...entryOf(page), ...(locale !== SOURCE_LOCALE && page.name.trim() ? { name: page.name.trim() } : {}) }
    else if (Object.values(page).some((field) => (typeof field === 'string' ? field.trim() !== '' : field))) return { ok: false, message: `${emptyAddress(locale)} The page of a language is removed when all its fields are empty.` }
    else copy[locale] = null
  }
  return { ok: true, value: { id: draft.id, name: draft.name, copy } }
}

/** Of a term's texts in a dialog: the languages with nothing written, and those with something typed that is not saved. English is the one that is always there. */
export function localeMarks<T>(typed: Record<ShopLocale, T>, stored: Record<ShopLocale, T>): Partial<Record<ShopLocale, { missing: boolean; unsaved: boolean }>> {
  const empty = (draft: T) => Object.values(draft as object).every((value) => value === '' || value === false)
  return Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, { missing: empty(typed[locale]), unsaved: JSON.stringify(typed[locale]) !== JSON.stringify(stored[locale]) }]))
}
