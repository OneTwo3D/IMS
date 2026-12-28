import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { findBarcodeTwin, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { publishImportedProduct } from '../copy/publish'
import { lockProductRow, saveImportedCopy } from '../copy/service'
import { SOURCE_LOCALE } from '../copy/types'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '../groups'
import { ingestMediaFromUrl } from '../media/ingest'
import { setImportedAlt, usableStorageRoot } from '../media/store'
import { mastersIn, taxonomyWrites, transaction, type TaxonomyResult } from '../taxonomy/common'
import type { AttributeAssignmentInput } from '../taxonomy/attributes'
import { analyseProductMasterImport, type AttributeIntent, type FamilyIntent, type Finding, type Holding, type ImportAnalysis, type ImportPlan, type ItemIntent, type PlanOptions } from './plan'
import type { ProductMasterReadPort } from './read'
import { CONNECTOR } from './state'
import { importAttribute, importAttributeValue, importBrand, importCategoryText, importProductAttributes, importProductBrand, importProductCategories, importProductTags, importTag } from './taxonomy'
import { removeLinksOfGoneTerms } from './term-links'

/**
 * CARRIES OUT THE INTENTS OF plan.ts, one thing after another and one product after another. Every write is a whole step of its own, and a repeat of one writes nothing, so a run that was
 * stopped is started again. A step that fails is listed and the run goes on; it never stops for one product.
 */

export type ApplyOptions = PlanOptions & {
  limit?: number
  onlySkus?: readonly string[]
  /** The groups the IMS once mastered whose rows may be overwritten, by name (R253). */
  confirmOnceIms?: readonly string[]
  now?: () => Date
  /** Test seam: how a picture is taken. */
  ingest?: typeof ingestMediaFromUrl
  /** Test seam: the pause before a repeat. */
  pause?: (ms: number) => Promise<void>
}

/** The lists of a run, each with what it means. */
export const APPLY_LISTS = {
  failed: 'not imported: something has to be put right, then run again',
  busy: 'not imported because something else was writing: run again',
  keptByIms: 'kept: the IMS is the master',
  ownDiffers: "kept: a product's own attribute differs from the stored row (listed on every run)",
  keptByPerson: 'kept: a person has edited it',
  keptCategories: 'kept: the shop gives no category',
} as const
export type ApplyList = keyof typeof APPLY_LISTS

export type ImportReport = ImportPlan & {
  applied: number
  written: number
  unchanged: number
  published: number
  linksRemoved: number
  run: Record<ApplyList, Finding[]>
}

/** The run does not start; nothing is written. */
export class ImportRefused extends Error {
  constructor(message: string, readonly plan: ImportPlan) {
    super(message)
    this.name = 'ImportRefused'
  }
}

const TRIES = 3
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message?: string }
const busyError = (error: unknown) => (error as { code?: unknown } | null)?.code === 'P2028'
/** Never the message of a thrown error: it can carry an address or connection details. */
const errorName = (error: unknown) => [(error as Error | null)?.name ?? 'Error', (error as { code?: unknown } | null)?.code].filter((part) => typeof part === 'string').join(' ')

function runner(options: ApplyOptions) {
  const run = Object.fromEntries(Object.keys(APPLY_LISTS).map((list) => [list, []])) as unknown as Record<ApplyList, Finding[]>
  const counts = { applied: 0, written: 0, unchanged: 0, published: 0, linksRemoved: 0 }
  const listed = new Set<string>()
  const note = (list: ApplyList, subject: string, detail: string) => {
    const key = `${list}\n${subject}\n${detail}`
    if (listed.has(key)) return
    listed.add(key)
    run[list].push({ subject, detail })
  }
  const pause = options.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  /**
   * One step. `busy` (and a transaction that ran out of time) is repeated; a `conflict` once more where a repeat can help (`again`). `wrote` says whether a step that succeeded wrote; without it
   * the setters' own count does. Null where the step did not succeed; it is then listed.
   */
  async function step<T>(subject: string, what: string, call: () => Promise<Outcome<T>>, extra: { again?: boolean; wrote?: (value: T) => boolean; person?: boolean; own?: boolean } = {}): Promise<{ value: T } | null> {
    for (let attempt = 1; ; attempt += 1) {
      const before = taxonomyWrites()
      let result: Outcome<T>
      try {
        result = await call()
      } catch (error) {
        if (!busyError(error)) {
          note('failed', subject, `${what}: ${errorName(error)}`)
          return null
        }
        result = { ok: false, code: 'busy' }
      }
      if (result.ok) {
        if (extra.wrote ? extra.wrote(result.value) : taxonomyWrites() > before) counts.written += 1
        else counts.unchanged += 1
        const kept = (result.value as { kept?: unknown } | null)?.kept
        if (Array.isArray(kept) && kept.length > 0) note(extra.own ? 'ownDiffers' : 'keptByIms', subject, `${what}: ${kept.join(', ')}`)
        return { value: result.value }
      }
      if (result.code === 'busy' && attempt < TRIES) {
        await pause(200 * attempt)
        continue
      }
      if (result.code === 'conflict' && extra.again && attempt === 1) continue
      const detail = `${what}: ${result.message ?? result.code}`
      if (result.code === 'busy') note('busy', subject, detail)
      else if (result.code === 'ims_master' || result.code === 'not_master') note('keptByIms', subject, what)
      else if (result.code === 'conflict' && extra.person) note('keptByPerson', subject, what)
      else note('failed', subject, `${detail} (${result.code})`)
      return null
    }
  }
  return { run, counts, note, step }
}
type Runner = ReturnType<typeof runner>

export async function applyProductMasterImport(port: ProductMasterReadPort, options: ApplyOptions = {}): Promise<ImportReport> {
  const analysis = await analyseProductMasterImport(port, options)
  const { plan, intents, state } = analysis

  if (!plan.complete) throw new ImportRefused(`The shop was not read completely, so nothing is applied: ${plan.incomplete.slice(0, 3).join(' ')}`, plan)
  const confirmed = new Set(options.confirmOnceIms ?? [])
  const unknown = [...confirmed].filter((name) => !(PRODUCT_MASTER_GROUPS as readonly string[]).includes(name))
  if (unknown.length > 0) throw new ImportRefused(`There is no group of product fields called ${unknown.join(', ')}.`, plan)
  const unconfirmed = plan.confirmationNeeded.filter((group) => !confirmed.has(group))
  if (unconfirmed.length > 0) {
    throw new ImportRefused(`The IMS was once the master of ${unconfirmed.join(', ')}. The import would overwrite what was entered then (the plan lists the differences). Confirm by naming ${unconfirmed.length === 1 ? 'the group' : 'each group'}.`, plan)
  }
  const wanted = options.onlySkus && new Set(options.onlySkus)
  if (wanted) {
    const missing = [...wanted].filter((sku) => !intents.families.some((family) => family.sku === sku))
    if (missing.length > 0) throw new ImportRefused(`No product to import with the SKU ${missing.join(', ')} (a variant is imported with its parent; the plan says why a product is left out).`, plan)
  }
  const families = intents.families.filter((family) => !wanted || wanted.has(family.sku)).slice(0, options.limit)
  const pictures = families.some((family) => [family, ...family.variants].some((item) => item.pictures.length > 0))
  if (pictures && state.masters.media === 'woo' && !(await usableStorageRoot())) throw new ImportRefused('PRODUCT_MEDIA_STORAGE_DIR is not set to a folder that exists, so no picture could be stored.', plan)

  const r = runner(options)
  const ids = await applyTaxonomy(r, analysis)
  for (const family of families) {
    try {
      await applyFamily(r, analysis, ids, family, options)
      r.counts.applied += 1
    } catch (error) {
      r.note('failed', `${family.sku} (${family.name})`, errorName(error))
    }
  }
  return { ...plan, ...r.counts, run: r.run }
}

type Ids = {
  brand: Map<string, string>
  tag: Map<string, string>
  category: Map<string, string>
  attribute: Map<string, string>
  /** By attribute key and value key. */
  value: Map<string, string>
}
const valueKey = (attribute: string, value: string) => `${attribute}\n${value}`

/** Categories (parents first), brands, tags, the shop's attributes with their values, then the products' own. */
async function applyTaxonomy(r: Runner, { snapshot, state, intents }: ImportAnalysis): Promise<Ids> {
  const ids: Ids = { brand: new Map(), tag: new Map(), category: new Map(), attribute: new Map(), value: new Map() }

  // The list of terms is whole (an incomplete one was refused above); a term the port refused keeps every link.
  if (snapshot.terms.length > 0 && snapshot.refusedTerms.length === 0) {
    const removed = await removeLinksOfGoneTerms({ connector: CONNECTOR, kinds: ['brand', 'tag', 'category', 'value'], externalTermIds: snapshot.terms.map((term) => term.externalId), total: snapshot.terms.length })
    if (removed.ok) r.counts.linksRemoved = removed.value.removed
  }
  const linked = new Set(state.links.map((link) => `${link.kind}\n${link.externalTermId}`))

  for (const category of intents.categories) {
    const subject = `category ${category.name}`
    let categoryId = category.storedId
    if (!categoryId) {
      if (state.masters.taxonomy === 'ims') { r.note('keptByIms', subject, 'the category'); continue }
      const made = await r.step(subject, 'the category', async () => {
        const parentId = category.parentKey === null ? null : (ids.category.get(category.parentKey) ?? null)
        if (category.parentKey !== null && parentId === null) return { ok: false as const, code: 'invalid', message: 'its parent category is not there' }
        const row = await db.productCategory.upsert({ where: { nameNormalized: category.path }, create: { name: category.name, nameNormalized: category.path, parentId }, update: {}, select: { id: true } })
        return { ok: true as const, value: row.id }
      }, { wrote: () => true })
      if (!made) continue
      categoryId = made.value
    }
    ids.category.set(category.key, categoryId)
    for (const { externalTermId, locale, name, slug, description, seo } of category.texts) {
      const newLink = !linked.has(`category\n${externalTermId}`)
      const before = taxonomyWrites()
      await r.step(subject, `${locale} page`, () => importCategoryText({ connector: CONNECTOR, externalTermId, categoryId: categoryId!, locale, name, slug, description, seo }), { wrote: () => newLink || taxonomyWrites() > before })
    }
  }

  for (const [kind, list, enter] of [['brand', intents.brands, importBrand], ['tag', intents.tags, importTag]] as const) {
    for (const term of list) {
      const subject = `${kind} ${term.name}`
      if (term.skip) { r.note('failed', subject, term.skip); continue }
      const newLink = term.terms.some((each) => !linked.has(`${kind}\n${each.externalTermId}`))
      const before = taxonomyWrites()
      const saved = await r.step(subject, kind, () => enter({ connector: CONNECTOR, terms: term.terms, name: term.name, copy: term.copy }), { wrote: () => newLink || taxonomyWrites() > before })
      if (!saved) continue
      ids[kind].set(term.key, saved.value.id)
    }
  }

  // The shop's own attributes are first in the list: their type, labels and position make the row a product's own attribute of the same name then finds.
  for (const attribute of intents.attributes) await applyAttribute(r, ids, attribute, linked)
  return ids
}

async function applyAttribute(r: Runner, ids: Ids, attribute: AttributeIntent, linked: ReadonlySet<string>) {
  const subject = `attribute ${attribute.label.en}`
  if (attribute.skip) { r.note('failed', subject, attribute.skip); return }
  const own = attribute.taxonomy === null
  const newLink = !own && !linked.has(`attribute\n${attribute.taxonomy}`)
  let before = taxonomyWrites()
  const saved = await r.step(subject, 'the attribute', () => importAttribute({
    connector: CONNECTOR,
    taxonomy: attribute.taxonomy,
    attribute: { label: attribute.label, type: attribute.type, unit: null, usedForVariations: attribute.usedForVariations, filterable: false, swatchKind: attribute.swatchKind, position: attribute.position },
  }), { own, wrote: () => newLink || taxonomyWrites() > before })
  // A change that is refused (a use for variations that cannot change any more) leaves the linked row, which the products can still use.
  const attributeId = saved?.value.id ?? attribute.storedId
  if (!attributeId) return
  const row = await db.productAttribute.findUnique({ where: { id: attributeId }, select: { type: true } })
  if (row?.type !== attribute.type) {
    r.note('failed', subject, `the stored attribute is of the type ${row?.type ?? 'unknown'}, not ${attribute.type}: its values are not written`)
    return
  }
  ids.attribute.set(attribute.key, attributeId)
  for (const value of attribute.values.values()) {
    const what = `value ${value.label.en} of ${attribute.label.en}`
    if (value.skip) { r.note('failed', what, value.skip); continue }
    const link = value.terms.some((term) => !linked.has(`value\n${term.externalTermId}`))
    before = taxonomyWrites()
    const entered = await r.step(what, 'the value', () => importAttributeValue({ connector: CONNECTOR, terms: value.terms, value: { attributeId, label: value.label, swatchHex: value.swatchHex, position: value.position } }), { own: value.terms.length === 0, wrote: () => link || taxonomyWrites() > before })
    if (!entered) {
      if (value.storedId) ids.value.set(valueKey(attribute.key, value.key), value.storedId)
      continue
    }
    ids.value.set(valueKey(attribute.key, value.key), entered.value.id)
  }
}

/** Something that could not be written because a term of it is not there: kept where the IMS is the master of the terms, else a failure. */
function lacking(r: Runner, { state }: ImportAnalysis, subject: string, detail: string) {
  r.note(state.masters.taxonomy === 'ims' ? 'keptByIms' : 'failed', subject, detail)
}

/** The holdings as assignments, one list per stored attribute. An attribute with a value that did not get there is left as it is. */
function assignmentsOf(r: Runner, analysis: ImportAnalysis, ids: Ids, subject: string, holds: readonly Holding[]): Map<string, AttributeAssignmentInput[]> {
  const result = new Map<string, AttributeAssignmentInput[]>()
  const broken = new Set<string>()
  for (const hold of holds) {
    const attributeId = ids.attribute.get(hold.attribute)
    const values = 'values' in hold ? hold.values.map((value) => ids.value.get(valueKey(hold.attribute, value))) : []
    if (!attributeId || values.some((value) => !value)) {
      lacking(r, analysis, subject, `what it holds of ${hold.attribute.replace(/^own:/, '')} is not written: the attribute or a value of it was not imported`)
      if (attributeId) broken.add(attributeId)
      continue
    }
    const entries = result.get(attributeId) ?? []
    if ('text' in hold) entries.splice(0, entries.length, { attributeId, text: hold.text })
    else for (const valueId of values) if (!entries.some((entry) => entry.valueId === valueId)) entries.push({ attributeId, valueId: valueId! })
    result.set(attributeId, entries)
  }
  for (const attributeId of broken) result.delete(attributeId)
  return result
}

async function applyFamily(r: Runner, analysis: ImportAnalysis, ids: Ids, family: FamilyIntent, options: ApplyOptions) {
  const { state, intents } = analysis
  const subject = `${family.sku} (${family.name})`
  const cache = new Map<string, Buffer>()
  const english = await applyItem(r, analysis, family, subject, cache, options)

  if (family.brand !== undefined) {
    const brandId = family.brand === null ? null : ids.brand.get(family.brand)
    if (brandId === undefined) lacking(r, analysis, subject, 'the brand was not imported')
    else await r.step(subject, 'brand', () => importProductBrand({ productId: family.productId, brandId }))
  }
  if (family.tags) {
    const tagIds = family.tags.map((key) => ids.tag.get(key))
    if (tagIds.some((tagId) => !tagId)) lacking(r, analysis, subject, 'the tags are not written: not every one was imported')
    else await r.step(subject, 'tags', () => importProductTags({ productId: family.productId, tagIds: tagIds as string[] }))
  }
  if (family.categories) {
    const { keys, primary } = family.categories
    const categoryIds = keys.map((key) => ids.category.get(key))
    if (categoryIds.some((categoryId) => !categoryId)) lacking(r, analysis, subject, 'the categories are not written: not every one was imported')
    else if (categoryIds.length === 0) {
      // The import takes no category away (R252).
      if ((state.categoryLinks.get(family.productId)?.length ?? 0) > 0 || state.products.find((row) => row.id === family.productId)?.categoryId) r.note('keptCategories', subject, 'categories')
    } else await r.step(subject, 'categories', () => importProductCategories({ productId: family.productId, categoryIds: categoryIds as string[], primaryCategoryId: ids.category.get(primary!)! }))
  }

  // Parent before variants (R245): first every value it had and gets, then the variants, then exactly what the shop says.
  const wanted = assignmentsOf(r, analysis, ids, subject, family.holds)
  const stored = await db.productAttributeAssignment.findMany({ where: { productId: family.productId }, select: { attributeId: true, valueId: true } })
  const union = [...wanted].flatMap(([attributeId, entries]) => [
    ...entries,
    ...stored.flatMap((row) => (row.attributeId === attributeId && row.valueId && !entries.some((entry) => entry.valueId === row.valueId) && entries.some((entry) => entry.valueId) ? [{ attributeId, valueId: row.valueId }] : [])),
  ])
  if (union.length > 0) await r.step(subject, 'attributes', () => importProductAttributes({ productId: family.productId, assignments: union }))

  const published: { productId: string; subject: string }[] = english ? [{ productId: family.productId, subject }] : []
  for (const variant of family.variants) {
    const what = `${variant.sku} (${variant.name})`
    try {
      const own = await applyItem(r, analysis, variant, what, cache, options)
      const assignments = [...assignmentsOf(r, analysis, ids, what, variant.holds).values()].flat()
      if (assignments.length > 0) await r.step(what, 'attributes', () => importProductAttributes({ productId: variant.productId, assignments }))
      if (own) published.push({ productId: variant.productId, subject: what })
    } catch (error) {
      r.note('failed', what, errorName(error))
    }
  }

  // An attribute of the shop (one linked by its taxonomy) that the product no longer lists is emptied.
  const listed = new Set(family.lists)
  const gone = intents.attributes.flatMap((attribute) => {
    const attributeId = attribute.taxonomy && family.inShop && !listed.has(attribute.key) ? ids.attribute.get(attribute.key) : undefined
    return attributeId && !wanted.has(attributeId) && stored.some((row) => row.attributeId === attributeId) ? [{ attributeId }] : []
  })
  const exact = [...[...wanted.values()].flat(), ...gone]
  if (exact.length > 0 && (gone.length > 0 || union.length !== [...wanted.values()].flat().length)) {
    await r.step(subject, 'attributes the product no longer has', () => importProductAttributes({ productId: family.productId, assignments: exact }))
  }

  // A first publication, only where the shop masters everything a publication holds.
  if ((['content', 'seo', 'translations', 'media', 'taxonomy'] as ProductMasterGroup[]).every((group) => state.masters[group] === 'woo')) {
    for (const item of published) {
      const done = await r.step(item.subject, 'first publication', () => publishImportedProduct({ productId: item.productId, now: (options.now ?? (() => new Date()))() }), { wrote: (value) => value.changed })
      if (done?.value.changed) r.counts.published += 1
    }
  }
}

/** Copies, pictures and barcode of a product or a variant. True where its English copy is there as the import has it. */
async function applyItem(r: Runner, { state }: ImportAnalysis, item: ItemIntent & { variants?: unknown }, subject: string, cache: Map<string, Buffer>, options: ApplyOptions): Promise<boolean> {
  const { productId } = item
  let english = null as { hash: string | null; whole: boolean } | null
  let englishFailed = false
  for (const copy of item.copies) {
    const source = copy.locale === SOURCE_LOCALE
    if (!source && englishFailed) { r.note('failed', subject, `${copy.locale} copy: not saved because the English copy was not`); continue }
    const sourceHash: string | null | undefined = source ? undefined : copy.sourceCurrent && english?.whole ? english.hash : null
    const keptBefore = r.run.keptByPerson.length
    const saved: { value: Extract<Awaited<ReturnType<typeof saveImportedCopy>>, { ok: true }>['value'] } | null = await r.step(subject, `${copy.locale} copy`, () => saveImportedCopy({ productId, locale: copy.locale, fields: copy.fields, origin: copy.origin, approve: true, sourceHash }), { again: true, person: true, wrote: (value) => value.written })
    if (!saved) {
      if (source && r.run.keptByPerson.length === keptBefore) englishFailed = true
      continue
    }
    if (saved.value.keptFields.length > 0) r.note('keptByIms', subject, `${copy.locale} copy: ${saved.value.keptFields.join(', ')}`)
    if (source) english = { hash: saved.value.currentSourceHash, whole: saved.value.keptFields.length === 0 }
  }

  if (item.pictures.length > 0 && state.masters.media === 'ims') r.note('keptByIms', subject, 'pictures')
  else {
    const ingest = options.ingest ?? ingestMediaFromUrl
    const rows = state.media.get(productId) ?? []
    const seen = new Set<string>()
    for (const picture of item.pictures) {
      let mediaId = (rows.find((row) => row.sourceUrl === picture.url) ?? rows.find((row) => row.externalImageId === picture.externalImageId))?.id
      if (!mediaId) {
        const taken = await r.step(subject, `picture ${picture.file}`, async () => {
          const result = await ingest({ productId, url: picture.url, externalImageId: picture.externalImageId, alt: picture.alt.en ?? null }, { cache })
          return result.ok ? { ok: true as const, value: result } : { ok: false as const, code: result.code }
        }, { again: true, wrote: (value) => !value.deduplicated || value.restored === true })
        if (!taken) continue
        mediaId = taken.value.mediaId
      }
      // Two addresses with the same bytes are one picture here: the first gives its texts.
      if (seen.has(mediaId)) continue
      seen.add(mediaId)
      await r.step(subject, `alt text of ${picture.file}`, async () => ({ ok: true as const, value: await setImportedAlt(productId, mediaId!, picture.alt) }), { wrote: (changed) => changed })
    }
  }

  if (item.catalogueVisible !== null) {
    const visible = item.catalogueVisible
    await r.step(subject, 'catalogue visibility', () => setImportedVisibility(productId, visible), { wrote: (changed) => changed })
  }
  if (item.barcode !== null) {
    const barcode = item.barcode
    await r.step(subject, `barcode ${barcode}`, () => setImportedBarcode(productId, barcode), { wrote: (changed) => changed })
  }
  return english !== null
}

/** While WooCommerce masters `content`. Past Prisma on purpose: it does not move the product's `updatedAt`. */
async function setImportedVisibility(productId: string, visible: boolean): Promise<TaxonomyResult<boolean>> {
  return transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
    const masters = await mastersIn(tx)
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const row = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { catalogueVisible: true } })
    if (row.catalogueVisible === visible) return { ok: true, value: false }
    if (masters.content === 'ims') return { ok: false, code: 'ims_master', message: 'The IMS is the master.' }
    await tx.$executeRaw`UPDATE "products" SET "catalogueVisible" = ${visible} WHERE "id" = ${productId}`
    return { ok: true, value: true }
  })
}

/** Only where the IMS has no barcode, while WooCommerce masters `identifiers`. */
async function setImportedBarcode(productId: string, barcode: string): Promise<TaxonomyResult<boolean>> {
  try {
    return await transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
      const masters = await mastersIn(tx)
      await lockProductBarcodes(tx, [barcode])
      if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
      const row = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { barcode: true } })
      if (row.barcode) return { ok: true, value: false }
      if (masters.identifiers === 'ims') return { ok: false, code: 'ims_master', message: 'The IMS is the master.' }
      const twin = await findBarcodeTwin(tx, barcode, productId)
      if (twin) return { ok: false, code: 'invalid', message: `${twin.sku} already has the same barcode` }
      await tx.product.update({ where: { id: productId }, data: { barcode } })
      return { ok: true, value: true }
    })
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error
    return { ok: false, code: 'invalid', message: 'another product already has it' }
  }
}
