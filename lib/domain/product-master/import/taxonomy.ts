import { db } from '@/lib/db'
import { saveAttribute, saveAttributeValue, setProductAttributes, type AttributeAssignmentInput, type AttributeInput, type AttributeValueInput } from '../taxonomy/attributes'
import { saveBrand, setProductBrand } from '../taxonomy/brands'
import { saveCategoryCopy, setProductCategories } from '../taxonomy/categories'
import { normalised, refuse, type TaxonomyResult } from '../taxonomy/common'
import { saveTag, setProductTags } from '../taxonomy/tags'
import type { TermInput, TermSeo } from '../taxonomy/terms'
import type { ShopLocale } from '../copy/types'
import { IMPORT_DOOR } from './door'
import { linkTerm, readTermLinks, type ExternalTerm, type TermLinkKind } from './term-links'

/**
 * THE IMPORT'S WAY INTO THE TAXONOMY, and nobody else's. Each entry is the setter a person uses, asked through the import's door (taxonomy/common.ts): the same validation, locks and guards,
 * exempt from `not_master` while WooCommerce is the master, refused what the IMS masters. A repeat with the same input writes nothing.
 */
export type ImportedTerm = TaxonomyResult<{ id: string; kept: string[] }>

type Saved = TaxonomyResult<{ id: string; kept?: string[] }>

/** Finds the row by the links, else lets `save` find it by name or code; saves; links every term given. */
async function importTerm(args: {
  connector: string
  kind: TermLinkKind
  terms: readonly ExternalTerm[]
  /** The row that `save` would take where no term is linked yet. */
  holder: () => Promise<{ id: string } | null>
  save: (id: string | undefined) => Promise<Saved>
}): Promise<ImportedTerm> {
  const { connector, kind, terms } = args
  const links = await readTermLinks(connector, kind, terms.map((term) => term.externalTermId))
  const linked = [...new Set([...links.values()].map((link) => link.imsId))]
  if (linked.length > 1) return refuse('conflict', `The ${kind} terms ${terms.map((term) => term.externalTermId).join(', ')} of the shop are linked to different rows.`)
  if (linked.length === 0) {
    const holder = await args.holder()
    // Two terms of one language under one name: the second is not the first renamed, and must not overwrite it.
    const taken = holder && (await db.shoppingTermLink.findFirst({
      where: { connector, kind, imsId: holder.id, OR: terms.map((term) => ({ locale: term.locale, externalTermId: { not: term.externalTermId } })) },
    }))
    if (taken) return refuse('name_taken', `The shop term ${taken.externalTermId} already has that name.`)
  }
  const saved = await args.save(linked[0])
  if (!saved.ok) return saved
  for (const term of terms) {
    const link = await linkTerm({ connector, kind, imsId: saved.value.id, ...term })
    if (!link.ok) return link
  }
  return { ok: true, value: { id: saved.value.id, kept: saved.value.kept ?? [] } }
}

type TermArgs = { connector: string; terms: readonly ExternalTerm[]; name: string; copy?: TermInput['copy']; userId?: string }

export async function importBrand({ connector, terms, name, copy, userId }: TermArgs): Promise<ImportedTerm> {
  return importTerm({
    connector, kind: 'brand', terms,
    holder: () => db.brand.findUnique({ where: { nameNormalized: normalised(name) }, select: { id: true } }),
    save: (id) => saveBrand({ id, name, copy }, userId, IMPORT_DOOR),
  })
}

export async function importTag({ connector, terms, name, copy, userId }: TermArgs): Promise<ImportedTerm> {
  return importTerm({
    connector, kind: 'tag', terms,
    holder: () => db.productTag.findUnique({ where: { nameNormalized: normalised(name) }, select: { id: true } }),
    save: (id) => saveTag({ id, name, copy }, userId, IMPORT_DOOR),
  })
}

/** `taxonomy`: the attribute's taxonomy name in the shop (`pa_...`), which it is linked by; null for an attribute a product names in its own words, which has nothing to link. */
export async function importAttribute(args: { connector: string; taxonomy: string | null; attribute: Omit<AttributeInput, 'id'>; userId?: string }): Promise<ImportedTerm> {
  const { connector, taxonomy, attribute, userId } = args
  return importTerm({
    connector, kind: 'attribute', terms: taxonomy === null ? [] : [{ locale: 'en', externalTermId: taxonomy }],
    holder: () => db.productAttribute.findUnique({ where: { code: attribute.code }, select: { id: true } }),
    save: (id) => saveAttribute({ ...attribute, id }, userId, IMPORT_DOOR),
  })
}

export async function importAttributeValue(args: { connector: string; terms: readonly ExternalTerm[]; value: Omit<AttributeValueInput, 'id'>; userId?: string }): Promise<ImportedTerm> {
  const { connector, terms, value, userId } = args
  return importTerm({
    connector, kind: 'value', terms,
    holder: () => db.productAttributeValue.findUnique({ where: { attributeId_code: { attributeId: value.attributeId, code: value.code } }, select: { id: true } }),
    save: (id) => saveAttributeValue({ ...value, id }, userId, IMPORT_DOOR),
  })
}

/** The page text of a category in one language, and the link of the shop's term in that language. The category itself is the mirrored `ProductCategory`. */
export async function importCategoryText(args: {
  connector: string; externalTermId: string; categoryId: string; locale: ShopLocale
  name: string; slug: string; description: string | null; seo?: TermSeo; userId?: string
}): Promise<TaxonomyResult<void>> {
  const { connector, externalTermId, userId, ...text } = args
  const saved = await saveCategoryCopy(text, userId, IMPORT_DOOR)
  if (!saved.ok) return saved
  const link = await linkTerm({ connector, kind: 'category', locale: text.locale, externalTermId, imsId: text.categoryId })
  return link.ok ? saved : link
}

export async function importProductBrand(args: { productId: string; brandId: string | null; userId?: string }): Promise<TaxonomyResult<void>> {
  return setProductBrand(args.productId, args.brandId, args.userId, IMPORT_DOOR)
}

export async function importProductTags(args: { productId: string; tagIds: string[]; userId?: string }): Promise<TaxonomyResult<void>> {
  return setProductTags({ ...args, userId: args.userId }, IMPORT_DOOR)
}

/** No category at all leaves a product that is in categories as it is. */
export async function importProductCategories(args: { productId: string; categoryIds: string[]; primaryCategoryId: string | null; userId?: string }): Promise<TaxonomyResult<void>> {
  return setProductCategories({ ...args, userId: args.userId }, IMPORT_DOOR)
}

/** The attributes named here get exactly what is given for them (`setProductAttributes`). A variant takes only what its parent holds, so the parent is written first. */
export async function importProductAttributes(args: { productId: string; assignments: AttributeAssignmentInput[]; userId?: string }): Promise<TaxonomyResult<void>> {
  return setProductAttributes(args.productId, args.assignments, args.userId, IMPORT_DOOR)
}
