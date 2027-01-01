import { db } from '@/lib/db'
import { saveAttribute, saveAttributeValue, setProductAttributes, type AttributeAssignmentInput, type AttributeInput, type AttributeValueInput } from '../taxonomy/attributes'
import { saveBrand, setProductBrand } from '../taxonomy/brands'
import { saveCategoryCopy, setProductCategories } from '../taxonomy/categories'
import { log, mastersIn, normalised, refuse, settle, transaction, type TaxonomyResult } from '../taxonomy/common'
import { saveTag, setProductTags } from '../taxonomy/tags'
import type { TermInput, TermSeo } from '../taxonomy/terms'
import type { ShopLocale } from '../copy/types'
import { IMPORT_DOOR } from './door'
import { codeOf } from './options'
import { linkTerm, prepareLink, readTermLinks, type ExternalTerm, type TermLinkKind } from './term-links'

/**
 * THE IMPORT'S WAY INTO THE TAXONOMY, and nobody else's. Each entry is the setter a person uses, asked through the import's door (taxonomy/common.ts): the same validation, locks and guards,
 * exempt from `not_master` while WooCommerce is the master. What the IMS masters is not written. A repeat with the same input writes nothing.
 *
 * EVERY ENTRY SAYS WHAT IT KEPT (`kept`): an answer that is ok may have written only a part, or nothing, so a caller counts it.
 */
export type Imported = TaxonomyResult<{ kept: string[] }>
export type ImportedTerm = TaxonomyResult<{ id: string; kept: string[] }>

/** A setter's answer as an entry's. */
const keptOf = (result: TaxonomyResult<void | { kept: string[] }>): Imported => (result.ok ? { ok: true, value: { kept: (result.value || undefined)?.kept ?? [] } } : result)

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

/**
 * `taxonomy`: the attribute's taxonomy name in the shop (`pa_...`), which it is linked by; null for an attribute a product names in its own words, which has nothing to link. The code is made
 * from the English label (`codeOf`, the rule of the old options too); a row that is linked keeps the code it has.
 */
export async function importAttribute(args: { connector: string; taxonomy: string | null; attribute: Omit<AttributeInput, 'id' | 'code'>; userId?: string }): Promise<ImportedTerm> {
  const { connector, taxonomy, attribute, userId } = args
  const code = codeOf(attribute.label.en ?? '')
  return importTerm({
    connector, kind: 'attribute', terms: taxonomy === null ? [] : [{ locale: 'en', externalTermId: taxonomy }],
    holder: () => db.productAttribute.findUnique({ where: { code }, select: { id: true } }),
    save: async (id) => {
      const linked = id ? await db.productAttribute.findUnique({ where: { id }, select: { code: true } }) : null
      return saveAttribute({ ...attribute, code: linked?.code ?? code, id }, userId, IMPORT_DOOR, taxonomy === null)
    },
  })
}

/** As `importAttribute`: the code comes from the English label, never from the shop's slug, which loses what the label says ("PLA+" has the slug `pla`). */
export async function importAttributeValue(args: { connector: string; terms: readonly ExternalTerm[]; value: Omit<AttributeValueInput, 'id' | 'code'>; userId?: string }): Promise<ImportedTerm> {
  const { connector, terms, value, userId } = args
  const code = codeOf(value.label.en ?? '')
  return importTerm({
    connector, kind: 'value', terms,
    holder: () => db.productAttributeValue.findUnique({ where: { attributeId_code: { attributeId: value.attributeId, code } }, select: { id: true } }),
    save: async (id) => {
      const linked = id ? await db.productAttributeValue.findUnique({ where: { id }, select: { code: true } }) : null
      return saveAttributeValue({ ...value, code: linked?.code ?? code, id }, userId, IMPORT_DOOR, terms.length === 0)
    },
  })
}

/**
 * The page text of a category in one language, and the link of the shop's term in that language, in one transaction: a term that is linked to another category leaves the text as it is.
 * The category itself is the mirrored `ProductCategory`.
 */
export async function importCategoryText(args: {
  connector: string; externalTermId: string; categoryId: string; locale: ShopLocale
  name: string; slug: string; description: string | null; seo?: TermSeo; userId?: string
}): Promise<Imported> {
  const { connector, externalTermId, userId, ...text } = args
  return keptOf(await saveCategoryCopy(text, userId, IMPORT_DOOR, (tx) => prepareLink(tx, { connector, kind: 'category', locale: text.locale, externalTermId, imsId: text.categoryId })))
}

export async function importProductBrand(args: { productId: string; brandId: string | null; userId?: string }): Promise<Imported> {
  return keptOf(await setProductBrand(args.productId, args.brandId, args.userId, IMPORT_DOOR))
}

export async function importProductTags(args: { productId: string; tagIds: string[]; userId?: string }): Promise<Imported> {
  return keptOf(await setProductTags({ ...args, userId: args.userId }, IMPORT_DOOR))
}

/** No category at all changes nothing, whatever the product has: its category and its links stay, and `kept` names `categories`. */
export async function importProductCategories(args: { productId: string; categoryIds: string[]; primaryCategoryId: string | null; userId?: string; keepPrimaryPath?: string }): Promise<Imported> {
  return keptOf(await setProductCategories({ ...args, userId: args.userId }, IMPORT_DOOR))
}

/** The attributes named here get exactly what is given for them (`setProductAttributes`). A variant takes only what its parent holds, so the parent is written first. */
export async function importProductAttributes(args: { productId: string; assignments: AttributeAssignmentInput[]; userId?: string }): Promise<Imported> {
  return keptOf(await setProductAttributes(args.productId, args.assignments, args.userId, IMPORT_DOOR))
}

/** A category of the IMS tree by its normalised path: the one that is there, or a new one with its line in the log. Nothing while the IMS masters the taxonomy. */
export async function importCategory(args: { path: string; name: string; parentId: string | null }): Promise<TaxonomyResult<{ id: string; created: boolean }>> {
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string; created: boolean }>> => {
    const found = await tx.productCategory.findUnique({ where: { nameNormalized: args.path }, select: { id: true } })
    if (found) return { ok: true, value: { id: found.id, created: false } }
    if ((await mastersIn(tx)).taxonomy === 'ims') return refuse('ims_master', 'Not imported: the IMS is the master of what would change.')
    const made = await tx.productCategory.create({ data: { name: args.name, nameNormalized: args.path, parentId: args.parentId }, select: { id: true } })
    return { ok: true, value: { id: made.id, created: true } }
  }))
  if (result.ok && result.value.created) await log({ entityType: 'SETTING', entityId: result.value.id, action: 'created', description: `Created product category: ${args.name}`, userId: undefined })
  return result
}
