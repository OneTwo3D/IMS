import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { findBarcodeTwin, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { PUBLISHED_GROUPS, publishImportedProduct } from '../copy/publish'
import { lockProductRow, saveImportedCopy } from '../copy/service'
import { SOURCE_LOCALE } from '../copy/types'
import { PRODUCT_MASTER_GROUPS } from '../groups'
import { ingestMediaFromUrl } from '../media/ingest'
import { setImportedAlt, usableStorageRoot } from '../media/store'
import { mastersIn, taxonomyWrites, transaction, type TaxonomyResult } from '../taxonomy/common'
import type { AttributeAssignmentInput } from '../taxonomy/attributes'
import { analyseProductMasterImport, NEEDS_PERSON, pictureHostsOf, withoutQueries, type AttributeIntent, type FamilyIntent, type Finding, type Holding, type ImportAnalysis, type ImportPlan, type ItemIntent, type PlanOptions } from './plan'
import type { ProductMasterReadPort } from './read'
import { CONNECTOR } from './state'
import { importAttribute, importAttributeValue, importBrand, importCategory, importCategoryText, importProductAttributes, importProductBrand, importProductCategories, importProductTags, importTag } from './taxonomy'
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
  /** Ends the run between two products, when aborted. */
  signal?: AbortSignal
  /** Given, once the writing starts, a way to take the report as it is; `progress` is called after each product. */
  started?: (report: () => ImportReport) => void
  progress?: () => Promise<void>
}

/** The lists of a run, each with what it means. */
export const APPLY_LISTS = {
  failed: 'not imported: something has to be put right, then run again',
  busy: 'not imported because something else was writing: run again',
  keptByIms: 'kept: the IMS is the master',
  ownDiffers: "kept: a product's own attribute differs from the stored row (listed on every run)",
  keptByPerson: 'kept: a person has edited it',
  keptCategories: 'kept: the shop gives no category',
  notPublished: 'not published yet: a later run that completes the product makes the first publication',
  skipped: 'pictures refused for good: running again does not help, put them right in the shop',
} as const
export type ApplyList = keyof typeof APPLY_LISTS

export type ImportReport = ImportPlan & {
  applied: number
  written: number
  unchanged: number
  published: number
  linksRemoved: number
  /** Entries that were left out and need a person (NEEDS_PERSON, the orphans, the pictures refused for good). */
  needsPerson: number
  /** The run was stopped before its last product. */
  endedEarly: boolean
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
/** A transaction that ran out of time, a serialisation failure or a deadlock: the database ended it, and it can be repeated. */
const PASSING = ['P2028', 'P2034', '40001', '40P01']
const busyError = (error: unknown) => {
  const record = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null
  return [record?.code, record?.meta?.code, record?.meta?.driverAdapterError?.cause?.originalCode].some((code) => PASSING.includes(code as string))
}
/** A picture with one of these will not be taken by running again. */
const REFUSED_FOR_GOOD = new Set(['too_large', 'bad_type', 'unreadable', 'gone', 'bad_url', 'redirect_refused'])
const CACHE_BYTES = 100 * 1024 * 1024

/** Picture bytes by address, the oldest dropped beyond `limit`. */
export class PictureCache extends Map<string, Buffer> {
  private held = 0
  constructor(private readonly limit: number = CACHE_BYTES) {
    super()
  }
  set(key: string, value: Buffer): this {
    this.delete(key)
    super.set(key, value)
    this.held += value.length
    for (const oldest of this.keys()) {
      if (this.held <= this.limit) break
      this.delete(oldest)
    }
    return this
  }
  delete(key: string): boolean {
    this.held -= this.get(key)?.length ?? 0
    return super.delete(key)
  }
}
/** Never the message of a thrown error: it can carry an address or connection details. */
const errorName = (error: unknown) => [(error as Error | null)?.name ?? 'Error', (error as { code?: unknown } | null)?.code].filter((part) => typeof part === 'string').join(' ')

function runner(options: ApplyOptions) {
  const run = Object.fromEntries(Object.keys(APPLY_LISTS).map((list) => [list, []])) as unknown as Record<ApplyList, Finding[]>
  const counts = { applied: 0, written: 0, unchanged: 0, published: 0, linksRemoved: 0 }
  const listed = new Set<string>()
  const note = (list: ApplyList, said: string, told: string) => {
    const [subject, detail] = [withoutQueries(said), withoutQueries(told)]
    const key = `${list}\n${subject}\n${detail}`
    if (listed.has(key)) return
    listed.add(key)
    run[list].push({ subject, detail })
  }
  /** By product id: the steps of it that did not get through. While there is one, no first publication (R261). */
  const blocked = new Map<string, Set<string>>()
  const block = (productId: string | undefined, what: string) => {
    if (productId !== undefined) blocked.set(productId, (blocked.get(productId) ?? new Set()).add(what))
  }
  const pause = options.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  /**
   * One step. `busy` (and what the database ends on its own) is repeated; a `conflict` once more where a repeat can help (`again`). `wrote` says whether a step that succeeded wrote; without
   * it the setters' own count does. A step that does not succeed is listed, and holds the publication of `item` back unless it was refused because of who masters or who edited it.
   */
  async function step<T>(subject: string, what: string, call: () => Promise<Outcome<T>>, extra: { again?: boolean; wrote?: (value: T) => boolean; person?: boolean; own?: boolean; item?: string } = {}): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
    for (let attempt = 1; ; attempt += 1) {
      const before = taxonomyWrites()
      let result: Outcome<T>
      try {
        result = await call()
      } catch (error) {
        if (!busyError(error)) {
          note('failed', subject, `${what}: ${errorName(error)}`)
          block(extra.item, what)
          return { ok: false, code: 'failed' }
        }
        result = { ok: false, code: 'busy' }
      }
      if (result.ok) {
        if (extra.wrote ? extra.wrote(result.value) : taxonomyWrites() > before) counts.written += 1
        else counts.unchanged += 1
        const kept = (result.value as { kept?: unknown } | null)?.kept
        if (Array.isArray(kept) && kept.length > 0) note(extra.own ? 'ownDiffers' : 'keptByIms', subject, `${what}: ${kept.join(', ')}`)
        return { ok: true, value: result.value }
      }
      if (result.code === 'busy' && attempt < TRIES) {
        await pause(200 * attempt)
        continue
      }
      // Made by another run between the lookup and the save: the repeat finds it.
      if (extra.again && attempt === 1 && ['conflict', 'slug_taken', 'name_taken'].includes(result.code)) continue
      const detail = `${what}: ${result.message ?? result.code}`
      if (result.code === 'ims_master' || result.code === 'not_master') note('keptByIms', subject, what)
      else if (result.code === 'conflict' && extra.person) note('keptByPerson', subject, what)
      else {
        note(result.code === 'busy' ? 'busy' : 'failed', subject, result.code === 'busy' ? detail : `${detail} (${result.code})`)
        block(extra.item, what)
      }
      return { ok: false, code: result.code }
    }
  }
  return { run, counts, note, step, block, blocked }
}
type Runner = ReturnType<typeof runner>
/** What one run remembers of the pictures: the bytes already taken, and the addresses that did not give any (each is tried once). */
type Pictures = { cache: PictureCache; failed: Map<string, string>; hosts: ReadonlySet<string> }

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
  let endedEarly = false
  const report = (): ImportReport => ({
    ...plan,
    ...r.counts,
    needsPerson: NEEDS_PERSON.reduce((count, list) => count + plan.findings[list].length, plan.orphans.length + r.run.skipped.length),
    endedEarly,
    run: r.run,
  })
  options.started?.(report)
  const ids = await applyTaxonomy(r, analysis)
  const seen: Pictures = { cache: new PictureCache(), failed: new Map(), hosts: pictureHostsOf(options) }
  const freed = await freeSlugs(analysis, families)
  try {
    for (const family of families) {
      if (options.signal?.aborted) {
        endedEarly = true
        break
      }
      try {
        await applyFamily(r, analysis, ids, family, seen, options)
        r.counts.applied += 1
      } catch (error) {
        r.note('failed', `${family.sku} (${family.name})`, errorName(error))
      }
      await options.progress?.()
    }
  } finally {
    await restoreSlugs(r, freed)
  }
  return report()
}

type Freed = { id: string; slug: string; moving: string }

/**
 * A slug that one product gives up and another takes in this run (M6): the holder's copy is moved out of the way first, to a name that says so, and gets its own new slug when its turn
 * comes. A run that is stopped in between leaves that name, which the next run replaces.
 */
async function freeSlugs({ state }: ImportAnalysis, families: readonly FamilyIntent[]): Promise<Freed[]> {
  const items = families.flatMap((family) => [family, ...family.variants])
  const wanted = new Map<string, string>(items.flatMap((item) => item.copies.map((copy) => [`${copy.locale}\n${copy.fields.slug}`, item.productId] as const)))
  const freed: Freed[] = []
  for (const item of items) {
    for (const held of state.copies.get(item.productId) ?? []) {
      const taker = wanted.get(`${held.locale}\n${held.slug}`)
      if (taker === undefined || taker === item.productId || !item.copies.some((copy) => copy.locale === held.locale && copy.fields.slug !== held.slug)) continue
      const moving = `moving-${held.id}`
      if ((await db.$executeRaw`UPDATE "product_copies" SET "slug" = ${moving} WHERE "id" = ${held.id} AND "slug" = ${held.slug}`) > 0) freed.push({ id: held.id, slug: held.slug, moving })
    }
  }
  return freed
}

/** A holder whose own new slug was not written after all gets its old one back, where that is still free. */
async function restoreSlugs(r: Runner, freed: readonly Freed[]) {
  for (const each of freed) {
    try {
      await db.$executeRaw`UPDATE "product_copies" SET "slug" = ${each.slug} WHERE "id" = ${each.id} AND "slug" = ${each.moving}`
    } catch (error) {
      r.note('failed', `slug ${each.slug}`, `a copy is left under ${each.moving}, run again: ${errorName(error)}`)
    }
  }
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
    await guarded(r, 'links of terms the shop no longer has', async () => {
      const removed = await removeLinksOfGoneTerms({ connector: CONNECTOR, kinds: ['brand', 'tag', 'category', 'value'], externalTermIds: snapshot.terms.map((term) => term.externalId), total: snapshot.terms.length })
      if (removed.ok) r.counts.linksRemoved = removed.value.removed
      else r.note(removed.code === 'busy' ? 'busy' : 'failed', 'links of terms the shop no longer has', removed.message)
    })
  }
  const linked = new Set(state.links.map((link) => `${link.kind}\n${link.externalTermId}`))

  for (const category of intents.categories) {
    const subject = `category ${category.name}`
    await guarded(r, subject, async () => {
      let categoryId = category.storedId
      if (!categoryId) {
        if (state.masters.taxonomy === 'ims') { r.note('keptByIms', subject, 'the category'); return }
        const parentId = category.parentKey === null ? null : (ids.category.get(category.parentKey) ?? null)
        const made = await r.step(subject, 'the category', async () => {
          if (category.parentKey !== null && parentId === null) return { ok: false as const, code: 'invalid', message: 'its parent category is not there' }
          return importCategory({ path: category.path, name: category.name, parentId })
        }, { again: true, wrote: (value) => value.created })
        if (!made.ok) return
        categoryId = made.value.id
      }
      ids.category.set(category.key, categoryId)
      for (const { externalTermId, locale, name, slug, description, seo } of category.texts) {
        const newLink = !linked.has(`category\n${externalTermId}`)
        const before = taxonomyWrites()
        await r.step(subject, `${locale} page`, () => importCategoryText({ connector: CONNECTOR, externalTermId, categoryId: categoryId!, locale, name, slug, description, seo }), { again: true, wrote: () => newLink || taxonomyWrites() > before })
      }
    })
  }

  for (const [kind, list, enter] of [['brand', intents.brands, importBrand], ['tag', intents.tags, importTag]] as const) {
    for (const term of list) {
      const subject = `${kind} ${term.name}`
      if (term.skip) { r.note('failed', subject, term.skip); continue }
      const newLink = term.terms.some((each) => !linked.has(`${kind}\n${each.externalTermId}`))
      const before = taxonomyWrites()
      const saved = await r.step(subject, kind, () => enter({ connector: CONNECTOR, terms: term.terms, name: term.name, copy: term.copy }), { again: true, wrote: () => newLink || taxonomyWrites() > before })
      if (!saved.ok) continue
      ids[kind].set(term.key, saved.value.id)
    }
  }

  // The shop's own attributes are first in the list: their type, labels and position make the row a product's own attribute of the same name then finds.
  for (const attribute of intents.attributes) await guarded(r, `attribute ${attribute.label.en}`, () => applyAttribute(r, ids, attribute, linked))
  return ids
}

/** An exception in one item of the taxonomy ends that item only. */
async function guarded(r: Runner, subject: string, work: () => Promise<void>) {
  try {
    await work()
  } catch (error) {
    r.note(busyError(error) ? 'busy' : 'failed', subject, errorName(error))
  }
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
  }), { own, again: true, wrote: () => newLink || taxonomyWrites() > before })
  // A change that is refused (a use for variations that cannot change any more) leaves the linked row, which the products can still use.
  const attributeId = saved.ok ? saved.value.id : attribute.storedId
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
    const entered = await r.step(what, 'the value', () => importAttributeValue({ connector: CONNECTOR, terms: value.terms, value: { attributeId, label: value.label, swatchHex: value.swatchHex, position: value.position } }), { own: value.terms.length === 0, again: true, wrote: () => link || taxonomyWrites() > before })
    if (!entered.ok) {
      if (value.storedId) ids.value.set(valueKey(attribute.key, value.key), value.storedId)
      continue
    }
    ids.value.set(valueKey(attribute.key, value.key), entered.value.id)
  }
}

/** Something that could not be written because a term of it is not there: kept where the IMS is the master of the terms, else a failure. */
function lacking(r: Runner, { state }: ImportAnalysis, productId: string, subject: string, detail: string) {
  if (state.masters.taxonomy === 'ims') return r.note('keptByIms', subject, detail)
  r.note('failed', subject, detail)
  r.block(productId, detail)
}

/** The holdings as assignments, one list per stored attribute. An attribute with a value that did not get there is left as it is. */
function assignmentsOf(r: Runner, analysis: ImportAnalysis, ids: Ids, productId: string, subject: string, holds: readonly Holding[]): Map<string, AttributeAssignmentInput[]> {
  const result = new Map<string, AttributeAssignmentInput[]>()
  const broken = new Set<string>()
  for (const hold of holds) {
    const attributeId = ids.attribute.get(hold.attribute)
    const values = 'values' in hold ? hold.values.map((value) => ids.value.get(valueKey(hold.attribute, value))) : []
    if (!attributeId || values.some((value) => !value)) {
      lacking(r, analysis, productId, subject, `what it holds of ${hold.attribute.replace(/^own:/, '')} is not written: the attribute or a value of it was not imported`)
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

/** The categories of a product: the import takes none away (R252). */
async function applyCategories(r: Runner, analysis: ImportAnalysis, ids: Ids, family: FamilyIntent, subject: string) {
  const { keys, primary } = family.categories!
  const { productId } = family
  const categoryIds = keys.map((key) => ids.category.get(key))
  if (categoryIds.some((categoryId) => !categoryId)) return lacking(r, analysis, productId, subject, 'the categories are not written: not every one was imported')
  const stored = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, category: { select: { nameNormalized: true } }, _count: { select: { categoryLinks: true } } } })
  if (categoryIds.length === 0) {
    if (stored._count.categoryLinks > 0 || stored.categoryId) r.note('keptCategories', subject, 'categories')
    return
  }
  let primaryCategoryId = ids.category.get(primary!)!
  // After a rename in the shop the WooCommerce sync files the product under the category at the shop's new path, while the linked one keeps its name: what the sync chose stays, or the two
  // would move it back and forth.
  if (stored.categoryId && stored.categoryId !== primaryCategoryId && stored.category?.nameNormalized === analysis.intents.categories.find((category) => category.key === primary)?.path) {
    primaryCategoryId = stored.categoryId
  }
  await r.step(subject, 'categories', () => importProductCategories({ productId, categoryIds: [...new Set([...(categoryIds as string[]), primaryCategoryId])], primaryCategoryId }), { item: productId })
}

async function applyFamily(r: Runner, analysis: ImportAnalysis, ids: Ids, family: FamilyIntent, seen: Pictures, options: ApplyOptions) {
  const { state, intents } = analysis
  const { productId } = family
  const subject = `${family.sku} (${family.name})`
  const english = await applyItem(r, analysis, family, subject, seen, options)

  if (family.brand !== undefined) {
    const brandId = family.brand === null ? null : ids.brand.get(family.brand)
    if (brandId === undefined) lacking(r, analysis, productId, subject, 'the brand was not imported')
    else await r.step(subject, 'brand', () => importProductBrand({ productId, brandId }), { item: productId })
  }
  if (family.tags) {
    const tagIds = family.tags.map((key) => ids.tag.get(key))
    if (tagIds.some((tagId) => !tagId)) lacking(r, analysis, productId, subject, 'the tags are not written: not every one was imported')
    else await r.step(subject, 'tags', () => importProductTags({ productId, tagIds: tagIds as string[] }), { item: productId })
  }
  if (family.categories) await applyCategories(r, analysis, ids, family, subject)

  // Parent before variants (R245): first every value it had and gets, then the variants, then exactly what the shop says.
  const wanted = assignmentsOf(r, analysis, ids, productId, subject, family.holds)
  const stored = await db.productAttributeAssignment.findMany({ where: { productId }, select: { attributeId: true, valueId: true } })
  const union = [...wanted].flatMap(([attributeId, entries]) => [
    ...entries,
    ...stored.flatMap((row) => (row.attributeId === attributeId && row.valueId && !entries.some((entry) => entry.valueId === row.valueId) && entries.some((entry) => entry.valueId) ? [{ attributeId, valueId: row.valueId }] : [])),
  ])
  if (union.length > 0) await r.step(subject, 'attributes', () => importProductAttributes({ productId, assignments: union }), { item: productId })

  const items: { item: ItemIntent; subject: string; english: English }[] = [{ item: family, subject, english }]
  for (const variant of family.variants) {
    const what = `${variant.sku} (${variant.name})`
    try {
      const own = await applyItem(r, analysis, variant, what, seen, options)
      const assignments = [...assignmentsOf(r, analysis, ids, variant.productId, what, variant.holds).values()].flat()
      if (assignments.length > 0) await r.step(what, 'attributes', () => importProductAttributes({ productId: variant.productId, assignments }), { item: variant.productId })
      items.push({ item: variant, subject: what, english: own })
    } catch (error) {
      r.note('failed', what, errorName(error))
      r.block(variant.productId, errorName(error))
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
    await r.step(subject, 'attributes the product no longer has', () => importProductAttributes({ productId, assignments: exact }), { item: productId })
  }

  // A first publication, only where the shop masters everything a publication holds.
  if (!PUBLISHED_GROUPS.every((group) => state.masters[group] === 'woo')) return
  for (const each of items) await firstPublication(r, family, each, options)
}

/** Only for a product that is public (R260) and complete (R261). What holds it back is listed, and a later run makes it. */
async function firstPublication(r: Runner, family: FamilyIntent, { item, subject, english }: { item: ItemIntent; subject: string; english: English }, options: ApplyOptions) {
  // A variant without a text of its own is shown with its parent's: it has no publication.
  if (!item.publishable || english === 'none') return
  const { productId } = item
  if ((await db.productPublication.count({ where: { productId } })) > 0) return
  const problems = [...new Set([...item.incompleteFor, ...(r.blocked.get(productId) ?? []), ...(item === family ? [] : [...family.incompleteFor, ...(r.blocked.get(family.productId) ?? [])])])]
  if (problems.length === 0 && english !== 'approved') problems.push('the English copy is not approved')
  if (problems.length > 0) {
    r.note('notPublished', subject, problems.join('; '))
    return
  }
  let held: string | null = null
  const done = await r.step(subject, 'first publication', async () => {
    const result = await publishImportedProduct({ productId, now: (options.now ?? (() => new Date()))() })
    if (result.ok) return result
    // Judged again in the writing transaction: what the IMS holds may have changed during the run.
    if (result.code !== 'invalid' && result.code !== 'not_master') return result
    held = result.message
    return { ok: true as const, value: { version: 0, changed: false } }
  }, { wrote: (value) => value.changed })
  if (held) r.note('notPublished', subject, held)
  if (done.ok && done.value.changed) r.counts.published += 1
}

/** `none`: the shop gives no English text of the product's own. */
type English = 'approved' | 'not' | 'none'

/** Copies, pictures and barcode of a product or a variant. */
async function applyItem(r: Runner, { state }: ImportAnalysis, item: ItemIntent, subject: string, seen: Pictures, options: ApplyOptions): Promise<English> {
  const { productId } = item
  let english: English = item.englishSkipped ? 'not' : 'none'
  let source = null as { hash: string | null; whole: boolean } | null
  let englishFailed = false
  for (const copy of item.copies) {
    const isSource = copy.locale === SOURCE_LOCALE
    if (isSource) english = 'not'
    if (!isSource && englishFailed) { r.note('failed', subject, `${copy.locale} copy: not saved because the English copy was not`); continue }
    const sourceHash: string | null | undefined = isSource ? undefined : copy.sourceCurrent && source?.whole ? source.hash : null
    // Translations of an English text the IMS did not take are not approved.
    const approve = copy.approve && !item.englishSkipped
    const saved: Awaited<ReturnType<typeof r.step<Extract<Awaited<ReturnType<typeof saveImportedCopy>>, { ok: true }>['value']>>> = await r.step(subject, `${copy.locale} copy`, () => saveImportedCopy({ productId, locale: copy.locale, fields: copy.fields, origin: copy.origin, approve, sourceHash }), { again: true, person: true, wrote: (value) => value.written, item: productId })
    if (!saved.ok) {
      // Kept by a person or by the IMS, there is an English copy or none is to be made; anything else leaves the translations out.
      if (isSource && !['conflict', 'not_master', 'ims_master'].includes(saved.code)) englishFailed = true
      continue
    }
    if (saved.value.keptFields.length > 0) r.note('keptByIms', subject, `${copy.locale} copy: ${saved.value.keptFields.join(', ')}`)
    if (approve && saved.value.state !== 'APPROVED') r.note('keptByPerson', subject, `${copy.locale} copy stays draft: a person set it`)
    if (isSource) {
      source = { hash: saved.value.currentSourceHash, whole: saved.value.keptFields.length === 0 }
      if (saved.value.state === 'APPROVED') english = 'approved'
    }
  }

  if (item.pictures.length > 0 && state.masters.media === 'ims') r.note('keptByIms', subject, 'pictures')
  else await applyPictures(r, item, subject, seen, options)

  if (item.catalogueVisible !== null) {
    const visible = item.catalogueVisible
    await r.step(subject, 'catalogue visibility', () => setImportedVisibility(productId, visible), { wrote: (changed) => changed, item: productId })
  }
  if (item.barcode !== null) {
    const barcode = item.barcode
    await r.step(subject, `barcode ${barcode}`, () => setImportedBarcode(productId, barcode), { wrote: (changed) => changed, item: productId })
  }
  return english
}

async function applyPictures(r: Runner, item: ItemIntent, subject: string, seen: Pictures, options: ApplyOptions) {
  const { productId } = item
  const ingest = options.ingest ?? ingestMediaFromUrl
  const done = new Set<string>()
  for (const picture of item.pictures) {
    // Read as they are now: one may have been removed, or stored by another run, since the plan was made.
    const rows = await db.productMedia.findMany({ where: { productId, kind: 'image' }, select: { id: true, sourceUrl: true, sourceAliases: true, externalImageId: true } })
    let mediaId = (rows.find((row) => row.sourceUrl === picture.url || row.sourceAliases.includes(picture.url)) ?? rows.find((row) => row.externalImageId === picture.externalImageId))?.id
    if (!mediaId) {
      const what = `picture ${picture.file}`
      let code = seen.failed.get(picture.url)
      if (code === undefined) {
        const taken = await r.step<{ mediaId: string; deduplicated: boolean; restored?: boolean } | { refused: string }>(subject, what, async () => {
          const result = await ingest({ productId, url: picture.url, externalImageId: picture.externalImageId, alt: picture.alt.en ?? null }, { cache: seen.cache, allowedHosts: seen.hosts })
          if (result.ok) return { ok: true as const, value: result }
          // One that will not be taken by running again is listed and holds nothing back.
          return REFUSED_FOR_GOOD.has(result.code) ? { ok: true as const, value: { refused: result.code as string } } : { ok: false as const, code: result.code }
        }, { wrote: (value) => !('refused' in value) && (!value.deduplicated || value.restored === true), item: productId })
        if (taken.ok && !('refused' in taken.value)) mediaId = taken.value.mediaId
        else {
          code = taken.ok ? (taken.value as { refused: string }).refused : taken.code
          seen.failed.set(picture.url, code)
          if (REFUSED_FOR_GOOD.has(code)) r.note('skipped', subject, `${what}: ${code}`)
          if (!mediaId) continue
        }
      } else {
        if (REFUSED_FOR_GOOD.has(code)) r.note('skipped', subject, `${what}: ${code}`)
        else {
          r.note('failed', subject, `${what}: ${code}`)
          r.block(productId, what)
        }
        continue
      }
    }
    // Two addresses with the same bytes are one picture here: the first gives its texts.
    if (done.has(mediaId!)) continue
    done.add(mediaId!)
    await r.step(subject, `alt text of ${picture.file}`, async () => ({ ok: true as const, value: await setImportedAlt(productId, mediaId!, picture.alt) }), { wrote: (changed) => changed, item: productId })
  }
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
