import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { findBarcodeTwin, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { PUBLISHED_GROUPS, notShownApproved, publishImportedProduct } from '../copy/publish'
import { lockProductRow, saveImportedCopy, TEMPORARY_SLUG_PREFIX } from '../copy/service'
import { SOURCE_LOCALE, type ShopLocale } from '../copy/types'
import { groupOfField, PRODUCT_MASTER_GROUPS } from '../groups'
import { ingestMediaFromUrl } from '../media/ingest'
import { setImportedAlt, usableStorageRoot } from '../media/store'
import { lockRows, mastersIn, taxonomyWrites, transaction, type TaxonomyResult } from '../taxonomy/common'
import type { AttributeAssignmentInput } from '../taxonomy/attributes'
import { analyseProductMasterImport, NEEDS_PERSON, pictureHostsOf, publishedBehindLines, selectedFamilies, withoutQueries, type AttributeIntent, type CopyIntent, type FamilyIntent, type Finding, type Holding, type ImportAnalysis, type ImportPlan, type ItemIntent, type PlanOptions, type SlugMove, type Visibility } from './plan'
import type { ProductMasterReadPort } from './read'
import { CONNECTOR } from './state'
import { importAttribute, importAttributeValue, importBrand, importCategory, importCategoryText, importProductAttributes, importProductBrand, importProductCategories, importProductTags, importTag } from './taxonomy'
import { removeLinksOfGoneTerms, unlinkTerms } from './term-links'

/**
 * CARRIES OUT THE INTENTS OF plan.ts, one thing after another and one product after another. Every write is a whole step of its own, and a repeat of one writes nothing, so a run that was
 * stopped is started again. A step that fails is listed and the run goes on; it never stops for one product.
 */

export type ApplyOptions = PlanOptions & {
  /** The groups the IMS once mastered whose rows may be overwritten, by name (R253). */
  confirmOnceIms?: readonly string[]
  /** How many shown products the run may stop showing, where that many brake it (R269): exactly the planned number. */
  confirmWithdrawals?: number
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
  keptByPerson: 'kept: a person has edited it in the IMS, or set its state',
  keptCategories: 'kept: the shop gives no category',
  approvalSetBack: 'set back to draft: an approval a person gave here (approve again once the shop shows the language)',
  notPublished: 'not published yet: a later run that completes the product makes the first publication',
  skipped: 'pictures refused for good: running again does not help, put them right in the shop',
  addressTaken: 'not published: the published page of another product has the address',
  refusedByIms: 'not imported: the IMS does not take what the shop gives, put it right in the shop',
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
/** Refused for good: running again gets the same answer. Listed, and the product is published without the picture (R297). Every other refusal may pass, and holds the first publication back. */
const REFUSED_FOR_GOOD = new Set(['too_large', 'bad_type', 'gone', 'unreadable', 'bad_url', 'redirect_refused'])
const refusedForGood = (code: string) => REFUSED_FOR_GOOD.has(code)
/** Refused for good as it is, yet a setting puts it right: a redirect to a host that is not named (R301). It holds the publication back. */
const HOLDS_ALL_THE_SAME = 'redirect_refused'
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

export function runner(options: ApplyOptions) {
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
        // `invalid` is refused every time: a person's case (exit 6), not a failure.
        note(result.code === 'busy' ? 'busy' : result.code === 'invalid' ? 'refusedByIms' : 'failed', subject, result.code === 'busy' ? detail : `${detail} (${result.code})`)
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
/** What one run remembers. `notMoved`: the copies, as `product\nlocale`, whose slug is not or could not be moved: nothing of them is written. */
type Seen = Pictures & { notMoved: Set<string> }

export async function applyProductMasterImport(port: ProductMasterReadPort, options: ApplyOptions = {}): Promise<ImportReport> {
  const analysis = await analyseProductMasterImport(port, options)
  const { plan, intents, state } = analysis

  if (!plan.complete) throw new ImportRefused(`The shop was not read completely, so nothing is applied: ${plan.incomplete.slice(0, 3).join(' ')}`, plan)
  const confirmed = new Set(options.confirmOnceIms ?? [])
  const unknown = [...confirmed].filter((name) => !(PRODUCT_MASTER_GROUPS as readonly string[]).includes(name))
  if (unknown.length > 0) throw new ImportRefused(`There is no group of product fields called ${unknown.join(', ')}.`, plan)
  const unconfirmed = plan.confirmationNeeded.filter((group) => !confirmed.has(group))
  const { losing, shown, brake } = plan.withdrawals
  if (brake && options.confirmWithdrawals !== losing) {
    throw new ImportRefused(`This run would take ${losing} of ${shown} products now shown out of the webshop. Where that is meant, give --confirm-withdrawals ${losing}.`, plan)
  }
  if (unconfirmed.length > 0) {
    throw new ImportRefused(`The IMS was once the master of ${unconfirmed.join(', ')}. The import would overwrite what was entered then (the plan lists the differences). Confirm by naming ${unconfirmed.length === 1 ? 'the group' : 'each group'}.`, plan)
  }
  const wanted = options.onlySkus && new Set(options.onlySkus)
  if (wanted) {
    const missing = [...wanted].filter((sku) => !intents.families.some((family) => family.sku === sku))
    if (missing.length > 0) throw new ImportRefused(`No product to import with the SKU ${missing.join(', ')} (a variant is imported with its parent; the plan says why a product is left out).`, plan)
  }
  const families = selectedFamilies(intents.families, options)
  const pictures = families.some((family) => [family, ...family.variants].some((item) => item.pictures.length > 0))
  if (pictures && state.masters.media === 'woo' && !(await usableStorageRoot())) throw new ImportRefused('PRODUCT_MEDIA_STORAGE_DIR is not set to a folder that exists, so no picture could be stored.', plan)

  const r = runner(options)
  let endedEarly = false
  let lockedSincePlan = 0
  const report = (): ImportReport => ({
    ...plan,
    ...r.counts,
    needsPerson: NEEDS_PERSON.reduce((count, list) => count + plan.findings[list].length, plan.orphans.length + r.run.skipped.length + r.run.addressTaken.length + r.run.refusedByIms.length + lockedSincePlan),
    endedEarly,
    run: r.run,
  })
  options.started?.(report)
  // First, so that no failure further on leaves a product shown that the shop has withdrawn.
  const now = (options.now ?? (() => new Date()))()
  for (const each of intents.visibility) {
    await r.step(each.subject, 'shop visibility', () => setShopVisibility(each, now), { wrote: (changed) => changed })
  }
  const ids = await applyTaxonomy(r, analysis)
  const seen: Seen = { cache: new PictureCache(), failed: new Map(), hosts: pictureHostsOf(options), notMoved: new Set(intents.held) }
  const items = new Map(intents.families.flatMap((family) => [family, ...family.variants]).map((item) => [item.productId, item]))
  for (const moves of intents.slugMoves) {
    const done = await r.step([...new Set(moves.map((move) => move.subject))].join(' and '), `slug ${moves.map((move) => `${move.from} to ${move.to}`).join(', ')}`, () => moveSlugs(moves, items, (subject, line) => r.note('approvalSetBack', subject, line)), { person: true, wrote: (changed) => changed })
    if (done.ok) continue
    // A lock taken after the plan was made: the plan did not list it.
    if (done.code === 'conflict') lockedSincePlan += 1
    for (const move of moves) {
      seen.notMoved.add(`${move.productId}\n${move.locale}`)
      if (done.code !== 'ims_master') r.block(move.productId, 'its slugs are not moved')
    }
  }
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
  // What the run wrote, and what it published, against the publications.
  plan.findings.publishedBehind = [...analysis.slugBehind, ...(await publishedBehindLines(intents, state.masters, plan.complete, options, analysis.slugBehind))]
  return report()
}

type ImportedCopyArgs = Parameters<typeof saveImportedCopy>[0]
/** The English copy as this run saved it: a translation says it was made from it only where the IMS took the text whole. */
type Source = { hash: string | null; whole: boolean } | null
function copyArgs(productId: string, englishSkipped: boolean, copy: CopyIntent, source: Source): ImportedCopyArgs {
  const sourceHash = copy.locale === SOURCE_LOCALE ? undefined : copy.sourceCurrent && source?.whole ? source.hash : null
  // Translations of an English text the IMS did not take are not approved.
  return { productId, locale: copy.locale, fields: copy.fields, origin: copy.origin, approve: copy.approve && !englishSkipped, sourceHash, originUnknown: copy.unknownOrigin }
}

/** R289: an approval a person gave here went with the shop's status. By SKU (the subject) and language. */
function setBackLine(copy: CopyIntent): string {
  const why = copy.approve ? 'the English text was not taken from the shop' : 'the shop does not show this language'
  return `${copy.locale} copy: the approval given here was set back, ${why}`
}

class NotMoved extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/**
 * SLUGS MOVE WITH THEIR TEXT, all together (M6): every language of a product that gives one up, and the products that exchange them. One transaction, every product locked, every copy and master
 * judged again there: all are written or none. The slugs are unique per language, so each copy is first given a name of its own; that name never leaves the transaction. True where something
 * was written.
 */
export async function moveSlugs(moves: readonly SlugMove[], items: ReadonlyMap<string, ItemIntent>, setBack: (subject: string, line: string) => void = () => {}): Promise<TaxonomyResult<boolean>> {
  const productIds = [...new Set(moves.map((move) => move.productId))]
  /** Told after the commit only: what is rolled back took nothing away. */
  const released: [string, string][] = []
  try {
    const result = await transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
      released.length = 0
      await lockRows(tx, 'products', productIds, 'NO KEY UPDATE')
      const masters = await mastersIn(tx)
      const held: string[] = []
      for (const move of moves) {
        const copy = await tx.productCopy.findUnique({ where: { productId_locale: { productId: move.productId, locale: move.locale } }, select: { id: true, slug: true, editedHere: true } })
        // Already there: another run was first.
        if (copy?.slug === move.to) continue
        if (copy?.editedHere) return { ok: false, code: 'conflict', message: `a person has edited the ${move.locale} copy of ${move.subject} in the IMS, so no slug is moved` }
        if (copy?.slug !== move.from) return { ok: false, code: 'busy', message: `the ${move.locale} slug of ${move.subject} has changed meanwhile` }
        if (masters[groupOfField('slug', move.locale)!] !== 'woo') return { ok: false, code: 'ims_master', message: 'The IMS is the master.' }
        held.push(copy.id)
      }
      if (held.length === 0) return { ok: true, value: false }
      for (const id of held) await tx.productCopy.update({ where: { id }, data: { slug: `${TEMPORARY_SLUG_PREFIX}${id}` } })
      for (const productId of productIds) {
        const item = items.get(productId)!
        const moved = new Set<string>(moves.filter((move) => move.productId === productId).map((move) => move.locale))
        let source: Source = null
        // The English copy first (the order of the intents): the translations say which English text they were made from.
        for (const copy of item.copies.filter((each) => each.locale === SOURCE_LOCALE || moved.has(each.locale))) {
          const saved = await saveImportedCopy(copyArgs(productId, item.englishSkipped, copy, source), tx)
          // Thrown, so that the temporary names and what was written are rolled back.
          if (!saved.ok && moved.has(copy.locale)) throw new NotMoved(saved.code, saved.message)
          // Only the English copy of a product whose own English slug does not move comes this far unsaved. Nothing is listed here: applyItem saves it again and lists why.
          if (!saved.ok) continue
          if (saved.value.approvalSetBack) released.push([moves.find((move) => move.productId === productId)!.subject, setBackLine(copy)])
          if (moved.has(copy.locale) && saved.value.keptFields.includes('slug')) throw new NotMoved('ims_master', 'The IMS is the master.')
          if (copy.locale === SOURCE_LOCALE) source = { hash: saved.value.currentSourceHash, whole: saved.value.keptFields.length === 0 }
        }
      }
      return { ok: true, value: true }
    })
    if (result.ok) for (const [subject, line] of released) setBack(subject, line)
    return result
  } catch (error) {
    if (error instanceof NotMoved) return { ok: false, code: error.code as 'conflict', message: error.message }
    if (!isUniqueConstraintViolation(error)) throw error
    return { ok: false, code: 'slug_taken', message: 'another product has taken one of the slugs meanwhile, so no slug is moved' }
  }
}

/** The mark that the shop does not show a product (R265), while WooCommerce masters `content`. Past Prisma on purpose: it does not move the product's `updatedAt`. */
async function setShopVisibility({ productId, hidden }: Visibility, now: Date): Promise<TaxonomyResult<boolean>> {
  return transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    if ((await mastersIn(tx)).content === 'ims') return { ok: false, code: 'ims_master', message: 'The IMS is the master.' }
    const changed = hidden
      ? await tx.$executeRaw`UPDATE "products" SET "shop_hidden_since" = ${now} WHERE "id" = ${productId} AND "shop_hidden_since" IS NULL`
      : await tx.$executeRaw`UPDATE "products" SET "shop_hidden_since" = NULL WHERE "id" = ${productId} AND "shop_hidden_since" IS NOT NULL`
    return { ok: true, value: changed > 0 }
  })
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
      // Refused by the plan, and listed there for a person: not a failure of the run, which would say the same every time.
      if (term.skip) continue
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
  // As a term: the plan has listed why, and so for a value below.
  if (attribute.skip) return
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
    if (value.skip) continue
    const link = value.unlink.length > 0 || value.terms.some((term) => !linked.has(`value\n${term.externalTermId}`))
    before = taxonomyWrites()
    const entered = await r.step(what, 'the value', async () => {
      // First off the value it shared, or the save would rename that one.
      if (value.unlinkFrom) await unlinkTerms({ connector: CONNECTOR, kind: 'value', externalTermIds: value.unlink, imsId: value.unlinkFrom })
      return importAttributeValue({ connector: CONNECTOR, terms: value.terms, value: { attributeId, label: value.label, swatchHex: value.swatchHex, position: value.position } })
    }, { own: value.terms.length === 0, again: true, wrote: () => link || taxonomyWrites() > before })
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
  if (categoryIds.length === 0) {
    const stored = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, _count: { select: { categoryLinks: true } } } })
    if (stored._count.categoryLinks > 0 || stored.categoryId) r.note('keptCategories', subject, 'categories')
    return
  }
  const primaryCategoryId = ids.category.get(primary!)!
  // After a rename in the shop the WooCommerce sync files the product under the category at the shop's new path, while the linked one keeps its name: what the sync chose stays, or the two
  // would move it back and forth.
  const keepPrimaryPath = analysis.intents.categories.find((category) => category.key === primary)?.path
  await r.step(subject, 'categories', () => importProductCategories({ productId, categoryIds: [...new Set([...(categoryIds as string[]), primaryCategoryId])], primaryCategoryId, keepPrimaryPath }), { item: productId })
}

async function applyFamily(r: Runner, analysis: ImportAnalysis, ids: Ids, family: FamilyIntent, seen: Seen, options: ApplyOptions) {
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
    if (!attributeId || wanted.has(attributeId) || !stored.some((row) => row.attributeId === attributeId)) return []
    const kept = family.keeps.filter((each) => each.attributeId === attributeId)
    return kept.length > 0 ? kept : [{ attributeId }]
  })
  // What a variant that gets no new value still has stays with it (R305).
  const kept = family.keeps.filter((each) => wanted.get(each.attributeId)?.every((entry) => entry.valueId !== each.valueId))
  const exact = [...[...wanted.values()].flat(), ...kept, ...gone]
  if (exact.length > 0 && (gone.length > 0 || union.length !== exact.length)) {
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
  if (problems.length === 0 && english !== 'approved') problems.push(english === 'draft_by_person' ? 'the English copy was left as a draft by a person' : 'the English copy is not approved')
  if (problems.length > 0) {
    // Where something else holds it back already, the languages are named too; the publishing transaction judges them again for itself.
    problems.push(...notShownApproved(await db.productCopy.findMany({ where: { productId }, select: { locale: true, state: true } }), item.shownIn))
    r.note('notPublished', subject, problems.join('; '))
    return
  }
  let held: string | null = null
  let addressHeld = false
  const done = await r.step(subject, 'first publication', async () => {
    const result = await publishImportedProduct({ productId, languages: item.shownIn, now: (options.now ?? (() => new Date()))() })
    if (result.ok) return result
    // Judged again in the writing transaction: what the IMS holds may have changed during the run.
    if (result.code !== 'invalid' && result.code !== 'not_master' && result.code !== 'address_taken') return result
    held = result.message
    addressHeld = result.code === 'address_taken'
    return { ok: true as const, value: { version: 0, changed: false } }
  }, { wrote: (value) => value.changed })
  if (held) r.note(addressHeld ? 'addressTaken' : 'notPublished', subject, held)
  if (done.ok && done.value.changed) r.counts.published += 1
}

/** `none`: the shop gives no English text of the product's own. */
type English = 'approved' | 'not' | 'draft_by_person' | 'none'

/** Copies, pictures and barcode of a product or a variant. */
async function applyItem(r: Runner, { state }: ImportAnalysis, item: ItemIntent, subject: string, seen: Seen, options: ApplyOptions): Promise<English> {
  const { productId } = item
  const stayed = (locale: ShopLocale) => seen.notMoved.has(`${productId}\n${locale}`)
  const englishSkipped = item.englishSkipped || stayed(SOURCE_LOCALE)
  let english: English = englishSkipped ? 'not' : 'none'
  let source: Source = null
  let englishFailed = false
  let englishRefused = false
  for (const copy of item.copies) {
    const isSource = copy.locale === SOURCE_LOCALE
    if (isSource) english = 'not'
    // Listed by the plan, or where the move was tried.
    if (stayed(copy.locale)) continue
    if (!isSource && englishFailed) { r.note(englishRefused ? 'refusedByIms' : 'failed', subject, `${copy.locale} copy: not saved because the English copy was not`); continue }
    // Made from an English text the IMS did not take: a translation that is there stays as it is.
    if (!isSource && englishSkipped && state.copies.get(productId)?.some((held) => held.locale === copy.locale)) continue
    const args = copyArgs(productId, englishSkipped, copy, source)
    const saved: Awaited<ReturnType<typeof r.step<Extract<Awaited<ReturnType<typeof saveImportedCopy>>, { ok: true }>['value']>>> = await r.step(subject, `${copy.locale} copy`, () => saveImportedCopy(args), { again: true, person: true, wrote: (value) => value.written, item: productId })
    if (!saved.ok) {
      // Kept by a person or by the IMS, there is an English copy or none is to be made; anything else leaves the translations out.
      if (isSource && !['conflict', 'not_master', 'ims_master'].includes(saved.code)) englishFailed = true
      if (isSource && saved.code === 'invalid') englishRefused = true
      // A conflict here is a person's lock on a copy whose text is not the shop's: what would be published is not what the shop shows (R278). It waits until a person publishes it here.
      if (saved.code === 'conflict') r.block(productId, `the ${copy.locale} copy is held by a person's edit and is not as the shop has it`)
      continue
    }
    if (saved.value.keptFields.length > 0) r.note('keptByIms', subject, `${copy.locale} copy: ${saved.value.keptFields.join(', ')}`)
    if (saved.value.approvalSetBack) r.note('approvalSetBack', subject, setBackLine(copy))
    if (args.approve && saved.value.state !== 'APPROVED') {
      const held = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale: copy.locale } }, select: { updatedById: true } })
      if (held?.updatedById) r.note('keptByPerson', subject, `${copy.locale} copy stays draft: a person set it`)
      else r.note('keptByIms', subject, `${copy.locale} copy stays draft: the IMS is the master of ${isSource ? 'content' : 'translations'} now`)
    }
    if (isSource) {
      source = { hash: saved.value.currentSourceHash, whole: saved.value.keptFields.length === 0 }
      if (saved.value.state === 'APPROVED') english = 'approved'
    }
  }

  // A person's approval counts, whatever the shop's text says since, and whether or not the copy is locked.
  if (english === 'not') {
    const held = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale: SOURCE_LOCALE } }, select: { state: true, updatedById: true } })
    if (held?.state === 'APPROVED') english = 'approved'
    else if (held?.updatedById) english = 'draft_by_person'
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
      /** A refusal for good is `skipped`; what may pass is `failed`, by the step itself at the first try. */
      const refused = (why: string, listed: boolean) => {
        if (refusedForGood(why)) r.note('skipped', subject, `${what}: ${why}`)
        else if (!listed) r.note('failed', subject, `${what}: ${why}`)
        if (!refusedForGood(why) || why === HOLDS_ALL_THE_SAME) r.block(productId, `${what} is not there (${why})`)
      }
      if (code === undefined) {
        const taken = await r.step<{ mediaId: string; deduplicated: boolean; restored?: boolean } | { refused: string }>(subject, what, async () => {
          const result = await ingest({ productId, url: picture.url, externalImageId: picture.externalImageId, alt: picture.alt.en ?? null }, { cache: seen.cache, allowedHosts: seen.hosts })
          if (result.ok) return { ok: true as const, value: result }
          return refusedForGood(result.code) ? { ok: true as const, value: { refused: result.code as string } } : { ok: false as const, code: result.code }
        }, { wrote: (value) => !('refused' in value) && (!value.deduplicated || value.restored === true), item: productId })
        if (taken.ok && !('refused' in taken.value)) mediaId = taken.value.mediaId
        else {
          code = taken.ok ? (taken.value as { refused: string }).refused : taken.code
          seen.failed.set(picture.url, code)
          refused(code, !taken.ok)
          if (!mediaId) continue
        }
      } else {
        refused(code, false)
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
export async function setImportedVisibility(productId: string, visible: boolean): Promise<TaxonomyResult<boolean>> {
  return transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const masters = await mastersIn(tx)
    const row = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { catalogueVisible: true } })
    if (row.catalogueVisible === visible) return { ok: true, value: false }
    if (masters.content === 'ims') return { ok: false, code: 'ims_master', message: 'The IMS is the master.' }
    await tx.$executeRaw`UPDATE "products" SET "catalogueVisible" = ${visible} WHERE "id" = ${productId}`
    return { ok: true, value: true }
  })
}

/** Only where the IMS has no barcode, while WooCommerce masters `identifiers`. */
export async function setImportedBarcode(productId: string, barcode: string): Promise<TaxonomyResult<boolean>> {
  try {
    return await transaction(async (tx): Promise<TaxonomyResult<boolean>> => {
      await lockProductBarcodes(tx, [barcode])
      if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
      const masters = await mastersIn(tx)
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
