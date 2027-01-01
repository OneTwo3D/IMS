import { canonicalJson } from '@/lib/first-load/snapshot'
import { barcodeVariants, gtinCheck } from '@/lib/products/scan-code'
import { buildProductCategoryPathNormalized, cleanProductCategoryName } from '@/lib/products/categories'
import { webshopStatus } from '@/lib/products/lifecycle'
import { findShortcodes, safePublicAddress, sanitiseDescriptionHtml } from '../copy/sanitise'
import { LOCALE_NAMES, notShownBecause, publicationDifferences } from '../copy/publish'
import { changedFields, fieldsOf, storedForm } from '../copy/service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type ShopLocale } from '../copy/types'
import { groupOfField, type ProductMasterGroup } from '../groups'
import { cleanAlt } from '../media/store'
import { normalised } from '../taxonomy/common'
import type { TermCopy, TermSeo } from '../taxonomy/terms'
import { slugFrom } from '../copy/slug'
import { lossesOf, replaceEmbeds } from './content'
import { attributesFromOptions, codeOf } from './options'
import type { ProductMasterReadPort, WooProductRead, WooSeo, WooTermRead } from './read'
import { readShop, type ShopSnapshot } from './shop'
import { readState, type ImportState, type StoredProduct } from './state'
import type { ExternalTerm } from './term-links'
import { attributeSchema, valueSchema } from '../taxonomy/attributes'
import { attributeText, name as shownName } from '../taxonomy/common'
import { termCopySchema } from '../taxonomy/terms'

/**
 * WHAT AN IMPORT WOULD DO, from one complete read of the shop and what the IMS holds. NOTHING HERE WRITES. The result is two things: the plan a person reads (every case that needs a decision,
 * by SKU and name), and the intents that apply.ts carries out, so that what is listed and what is written come from the same reading.
 */

export type Labels = Partial<Record<ShopLocale, string>>
export type Finding = { subject: string; detail: string }

/** The lists of the plan, each with what it means. The words are printed by the script and explained in docs/product-master.md. */
export const PLAN_LISTS = {
  refused: 'records of the shop that could not be read and are left out',
  notInIms: 'products and variants whose SKU the IMS cannot match',
  nameTaken: 'shop terms that are not imported: their name or code belongs to another one (name_taken)',
  sameCode: 'different labels of one attribute, or of two attributes, that give one code',
  noCode: 'labels that give no code',
  equalLabels: 'equal English labels inside one attribute that are not made one value',
  mergedValues: 'terms of one attribute with the same English label, made one value (with what differs between them), and terms taken out of one again',
  attributeSameLabel: 'two shop attributes with one English label: rename one in the shop',
  attributesRefused: 'products whose old variant options cannot be read as attributes',
  ambiguousNames: 'variant names that read, or may read, as more than one combination: no values from the name',
  repeatedValues: 'variants with the same values as another variant of the product',
  noValues: 'variants that get no values',
  leftoverChoices: 'choices of variations for attributes their parent does not use for variations (ignored, as the shop ignores them)',
  notAssigned: 'what a product holds that is not written, because not all of it can be matched',
  storedDiffers: 'stored attributes that differ from what the shop says (type, use for variations, translations)',
  storedRefused: 'stored attributes whose type or use for variations cannot be changed as the shop says',
  ownTranslationsDiffer: "translations of a product's own attributes that differ between products (the most frequent is taken)",
  notImported: 'terms without what the import needs',
  slugTwoLanguages: 'attribute terms with one slug in two languages',
  variationsWithoutLanguage: 'variations without a language (read as their parent\'s)',
  noindex: 'pages the shop keeps out of search engines (noindex)',
  visibility: 'products the shop shows only in the catalogue or only in search (kept visible: the IMS has one flag)',
  unpublishedInShop: 'products, variants and languages that are not public in the shop, or archived in the IMS (texts that are not public are saved as drafts; no publication)',
  gtinRefused: 'GTINs that are not stored',
  gtinDifferent: 'GTINs that differ from the barcode the IMS holds (the barcode stays)',
  swatches: 'swatch settings found (only a plain colour of a value is taken)',
  severalBrands: 'products with more than one brand (one is taken)',
  shortcodesRemoved: 'shortcodes that are removed',
  shortcodesUnknown: 'brackets that look like a shortcode and stay as text',
  textLost: 'what the sanitiser would lose',
  videos: 'videos and frames replaced by their address',
  videosLeftOut: 'videos and frames left out (not https, or neither the shop, YouTube nor Vimeo)',
  slugChanged: 'slugs that are written differently',
  keptForVariants: 'values a parent keeps although the shop no longer gives them to it, because a variant that gets no new value still has them',
  slugTaken: 'slugs another product, brand, tag or category already uses in that language (that copy or page is not saved)',
  invalidText: 'texts the IMS refuses (that copy, brand, tag, category, attribute or value is not saved)',
  picturesWithoutFile: 'pictures the shop has no file for',
  picturesOnlyInCopy: 'pictures only a translation has (not imported)',
  translationStateUnknown: 'translations the shop cannot say anything about (locked against machine drafts, and marked outdated)',
  staleTranslations: 'translations made from an older English text (marked outdated)',
  categoryRenamed: 'categories the shop names differently from the IMS tree (the linked IMS category is kept)',
  primaryChanges: 'products whose primary category would change',
  imsDifferences: 'for groups the IMS masters or once mastered: the rows that differ from the shop',
  pictureHosts: 'pictures at a host that is neither the shop nor a named one (not fetched)',
  translationsNotPaired: "translations of a product's own values that cannot be matched to the English ones (left out)",
  keptNotInShop: 'what the IMS holds and the shop no longer has (it stays)',
  withdrawn: 'published products the shop no longer shows: marked, so that the webshop does not show them (the publication stays as it is)',
  neverPublic: 'products that are not public and were never published: marked like the others',
  stillMarked: 'products marked as not shown that this run cannot match with one product of the shop: the mark stays',
  skuChanged: 'products whose SKU changed in the shop: the shop product they are linked to says whether they are shown',
  returned: 'products the shop shows again: the mark is taken off',
  heldByLock: 'copies a person has edited in the IMS whose slug the shop has differently, with what waits for them: none of that is written',
  publishedBehind: 'published products whose publication is not what the shop has or what would be published now: the import does not publish again',
  temporarySlugs: 'copies left with a temporary slug: give them their own slug (they are not published like this)',
} as const
export type PlanList = keyof typeof PLAN_LISTS
/** The lists whose entries were left out and stay out until a person has put something right (in the shop or in the IMS). With the orphans and the pictures refused for good. */
export const NEEDS_PERSON: readonly PlanList[] = ['refused', 'notInIms', 'nameTaken', 'sameCode', 'noCode', 'equalLabels', 'attributeSameLabel', 'attributesRefused', 'ambiguousNames', 'repeatedValues', 'noValues', 'notAssigned', 'storedRefused', 'keptForVariants', 'notImported', 'slugTaken', 'invalidText', 'gtinRefused', 'picturesWithoutFile', 'pictureHosts', 'temporarySlugs', 'stillMarked', 'skuChanged', 'heldByLock']

export type OrphanReason = 'no_english_source' | 'sku_unknown_to_ims' | 'sku_differs_between_copies'
export type ImportPlan = {
  complete: boolean
  incomplete: string[]
  products: number
  variants: number
  copies: Record<ShopLocale, number>
  orphans: { externalId: string; sku: string | null; name: string; why: OrphanReason }[]
  missingLocales: { productId: string; sku: string; name: string; locales: ShopLocale[] }[]
  media: number
  brands: number
  tags: number
  categories: number
  attributes: number
  values: number
  /** Groups the IMS masters now (never written), and groups it once mastered that WooCommerce masters again (written only after confirmation, by name). */
  imsGroups: ProductMasterGroup[]
  confirmationNeeded: ProductMasterGroup[]
  /** Translations that are locked against machine drafts because the shop cannot say where they come from. */
  lockedUnknownOrigin: number
  /** How many of the products that are shown now the run would stop showing (R269). While `brake` is true, apply needs that number. */
  withdrawals: { losing: number; shown: number; brake: boolean }
  /** IMS products whose stored shop id is a translation, or a variation of one, not the English post (R276). */
  linksToTranslations: number
  findings: Record<PlanList, Finding[]>
}

export type TermIntent = { key: string; name: string; terms: ExternalTerm[]; copy: Partial<Record<ShopLocale, { name?: string; slug: string; description: string | null; seo: TermSeo }>>; skip: string | null; storedId: string | null }
export type CategoryIntent = {
  key: string; path: string; name: string; parentKey: string | null; storedId: string | null
  texts: { locale: ShopLocale; externalTermId: string; name: string; slug: string; description: string | null; seo: TermSeo }[]
}
/** `unlink`: shop terms to take off the stored value `unlinkFrom` first, because this value is theirs alone now. */
export type ValueIntent = { key: string; label: Labels; terms: ExternalTerm[]; swatchHex: string | null; position: number; skip: string | null; storedId: string | null; unlink: string[]; unlinkFrom: string | null }
export type AttributeIntent = {
  key: string; taxonomy: string | null; label: Labels; type: 'list' | 'text'; usedForVariations: boolean; swatchKind: 'none' | 'colour'; position: number
  skip: string | null; storedId: string | null; values: Map<string, ValueIntent>
}
/** `values`: the keys of the attribute's values. */
export type Holding = { attribute: string; values: string[] } | { attribute: string; text: Labels }
/** `approve`: false for a language that is not public in the shop: it is saved as a draft. */
export type CopyIntent = { locale: ShopLocale; fields: CopyFields; origin: 'imported' | 'machine' | 'person'; sourceCurrent: boolean; approve: boolean; unknownOrigin: boolean }
export type PictureIntent = { url: string; externalImageId: string; file: string; alt: Labels }
export type ItemIntent = {
  sku: string; name: string; productId: string
  copies: CopyIntent[]
  catalogueVisible: boolean | null
  barcode: string | null
  pictures: PictureIntent[]
  /** The attributes the shop lists for the product (by their keys), whether or not they could be matched: one it no longer lists is emptied. */
  lists: string[]
  /** Undefined: not written (a variant, a product the shop does not have, or a list that could not be matched whole). */
  brand?: string | null
  tags?: string[]
  categories?: { keys: string[]; primary: string | null }
  holds: Holding[]
  /** Public in the shop and neither archived nor a Component in the IMS, in either status (R260): only then is a first publication made. */
  publishable: boolean
  /** What the plan left out of the product: while there is any, no first publication is made (R261). */
  incompleteFor: string[]
  /** The shop has an English text, and the IMS does not take it: the translations are not approved without it. */
  englishSkipped: boolean
  /** The languages whose page of this product is public in the shop as this run read it (the variant's and its parent's, for a variant). */
  shownIn: ShopLocale[]
  /** The shop shows the product or variation itself to the public. */
  shown: boolean
}
export type FamilyIntent = ItemIntent & { /** Stored values the parent keeps for variants that get none (R305). */
  keeps: { attributeId: string; valueId: string }[]
  variants: ItemIntent[]; inShop: boolean }
/** A slug that one existing copy gives up and another takes (M6). `from` is what the copy holds now. */
export type SlugMove = { productId: string; locale: ShopLocale; from: string; to: string; subject: string }
/** Whether the shop shows the product (R265), only where the mark on it has to change. */
export type Visibility = { productId: string; subject: string; hidden: boolean }
/**
 * `slugMoves`: the copies that give up a slug, one list per group that is written together: every language of a product, and the products that exchange slugs. `held`: as `product\nlocale`, the
 * copies of such a group that is not moved because of a person's copy (`heldByLock`).
 */
export type ImportIntents = { brands: TermIntent[]; tags: TermIntent[]; categories: CategoryIntent[]; attributes: AttributeIntent[]; families: FamilyIntent[]; slugMoves: SlugMove[][]; held: string[]; visibility: Visibility[] }

/** `slugBehind`: the lines of publishedBehind about addresses, judged against the shop; the others are worked out again after a run (publishedBehindLines). */
export type ImportAnalysis = { plan: ImportPlan; intents: ImportIntents; snapshot: ShopSnapshot; state: ImportState; slugBehind: Finding[] }

export type PlanOptions = {
  /** Host names of the shop's own media: a video there may be embedded, and pictures are fetched from there (with and without www). */
  shopHosts?: readonly string[]
  /** Further hosts pictures may be fetched from. */
  pictureHosts?: readonly string[]
  /** Only these products (by the SKU of the parent or the simple product), and of them at most `limit`: the only ones that are written. */
  onlySkus?: readonly string[]
  limit?: number
  /** Test seam: the pause before a read is made again. */
  pause?: (ms: number) => Promise<void>
}

/** The products a run writes: the ones asked for by SKU, else all, and at most `limit` of them. */
export function selectedFamilies(families: readonly FamilyIntent[], { onlySkus, limit }: PlanOptions): FamilyIntent[] {
  const wanted = onlySkus && new Set(onlySkus)
  return families.filter((family) => !wanted || wanted.has(family.sku)).slice(0, limit)
}

/** So many at once are more likely a fault of the shop than a decision: more than 10 products AND more than 5 percent of those shown. */
export const withdrawalBrake = (losing: number, shown: number): boolean => losing > 10 && losing * 20 > shown

const named = (sku: string, name: string) => `${sku} (${name})`
/** Products that have to be written together: `groups` gives each product the set it is in. */
function joined() {
  const groups = new Map<string, Set<string>>()
  const together = (one: string, other: string) => {
    const [a, b] = [groups.get(one) ?? new Set([one]), groups.get(other) ?? new Set([other])]
    for (const each of b) a.add(each)
    for (const each of a) groups.set(each, a)
  }
  return { groups, together }
}
const lower = (text: string | undefined) => (text ?? '').trim().toLowerCase()
/** The choices of a variation that count: those for an attribute its parent uses for variations. The shop ignores the others, which are left over from an earlier set-up. */
const choicesFor = (parent: WooProductRead, variation: WooProductRead) => variation.variationValues.filter((choice) => parent.attributes.some((each) => each.variation && each.key === choice.key))
/** Shop term id to the number of times products and variations name it. */
function countTermNames(products: ReadonlyMap<string, WooProductRead>): Map<string, number> {
  const uses = new Map<string, number>()
  const count = (id: string | null) => { if (id !== null) uses.set(id, (uses.get(id) ?? 0) + 1) }
  for (const read of products.values()) {
    for (const attribute of read.attributes) attribute.termExternalIds.forEach(count)
    for (const id of read.variationExternalIds) {
      const variation = products.get(id)
      if (variation) for (const choice of choicesFor(read, variation)) count(choice.termExternalId)
    }
  }
  return uses
}
const file = (url: string) => url.split(/[?#]/)[0]!.split('/').pop() || 'picture'
const hex = /^#[0-9a-fA-F]{6}$/

/** Each host as named and with or without `www.`. */
export function withWww(hosts: readonly string[]): string[] {
  return [...new Set(hosts.flatMap((host) => {
    const name = host.trim().toLowerCase()
    return name ? [name, name.startsWith('www.') ? name.slice(4) : `www.${name}`] : []
  }))]
}
/** The hosts pictures are fetched from (R264): the shop's own, and the ones named in addition. */
export const pictureHostsOf = (options: PlanOptions): ReadonlySet<string> => new Set([...withWww(options.shopHosts ?? []), ...(options.pictureHosts ?? []).map((host) => host.trim().toLowerCase())])

/** An address in a list carries no query and no fragment: they can hold a token. */
export const withoutQueries = (text: string): string => text.replace(/(https?:(?:\\?\/){2}[^\s"'<>?#]+)[?#][^\s"'<>,)]*/g, '$1')

/** The shop shows it to everybody: published, with no password. Any other state, known or not, is not public. */
const isPublic = (read: WooProductRead) => read.status === 'publish' && !read.passwordProtected
const stateOf = (read: WooProductRead) => (read.passwordProtected ? 'password protected' : read.status)

/** A picture's address as the media store keeps it (media/ingest.ts): normalised, without a fragment. */
function address(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return url
  }
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname
  } catch {
    return null
  }
}

function termSeoOf(seo: WooSeo): TermSeo {
  const line = (text: string | null, max: number) => text?.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, max) || null
  return { titleOverride: line(seo.title, 500), description: line(seo.description, 2000), noindex: seo.noindex, canonicalOverride: seo.canonical ? safePublicAddress(seo.canonical) : null, focusKeyphrase: line(seo.focusKeyphrase, 200) }
}

/** The terms of one taxonomy as translation groups. A taxonomy in which no term has a language is not translated: every term is English. */
function termGroups(terms: readonly WooTermRead[], note: (list: PlanList, subject: string, detail: string) => void) {
  const translated = terms.some((term) => term.locale !== null)
  const groups = new Map<string, Partial<Record<ShopLocale, WooTermRead>>>()
  for (const term of terms) {
    if (translated && term.locale === null) {
      note('notImported', `${term.taxonomy} term ${term.externalId} (${term.name})`, 'it has no language, but the other terms of its kind have')
      continue
    }
    const key = translated ? (term.groupExternalId ?? `alone-${term.externalId}`) : term.externalId
    const group = groups.get(key) ?? {}
    const locale = term.locale ?? SOURCE_LOCALE
    if (group[locale]) note('notImported', `${term.taxonomy} term ${term.externalId} (${term.name})`, `its translation group has another term in ${locale}`)
    else group[locale] = term
    groups.set(key, group)
  }
  return [...groups.values()].flatMap((locales) => {
    const en = locales[SOURCE_LOCALE]
    if (!en) {
      const any = Object.values(locales)[0]!
      note('notImported', `${any.taxonomy} term ${any.externalId} (${any.name})`, 'no English term in its translation group')
      return []
    }
    return [{ en, locales, terms: SHOP_LOCALES.flatMap((locale) => (locales[locale] ? [{ locale, externalTermId: locales[locale]!.externalId }] : [])) }]
  })
}

/** Those of one bucket (one name or code) that may not be imported: all of them, unless one is already linked or stored under exactly its label, which goes on. */
function clashes<T>(items: readonly T[], keyOf: (item: T) => string, settled: (item: T) => boolean, report: (bucket: T[], refused: T[]) => void): Set<T> {
  const buckets = new Map<string, T[]>()
  for (const item of items) buckets.set(keyOf(item), [...(buckets.get(keyOf(item)) ?? []), item])
  const skipped = new Set<T>()
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    const kept = bucket.filter(settled)
    const refused = kept.length === 1 ? bucket.filter((item) => item !== kept[0]) : bucket
    for (const item of refused) skipped.add(item)
    report(bucket, refused)
  }
  return skipped
}

/**
 * The categories the run can import: a new one needs its parent, and a page needs a slug no other category has and a term that is not linked elsewhere. What the save would refuse every time is
 * taken out here and listed for a person (R299). `categories`: parents first; changed in place.
 */
function importableCategories(
  categories: CategoryIntent[], state: ImportState, fromShop: (locale: ShopLocale) => boolean,
  linked: (kind: string, terms: readonly ExternalTerm[]) => string | null, note: (list: PlanList, subject: string, detail: string) => void,
) {
  if (state.masters.taxonomy === 'woo') {
    const byKey = new Map(categories.map((category) => [category.key, category]))
    const reachable = (category: CategoryIntent, seen = new Set<string>()): boolean => {
      if (category.storedId !== null || category.parentKey === null) return true
      const parent = byKey.get(category.parentKey)
      if (!parent || seen.has(parent.key)) return false
      return reachable(parent, seen.add(category.key))
    }
    const unreachable = categories.filter((category) => !reachable(category))
    for (const category of unreachable) {
      note('notImported', `category ${category.name}`, 'its parent category is not imported')
      categories.splice(categories.indexOf(category), 1)
    }
  }
  const slugs = new Map(state.categoryCopies.map((copy) => [`${copy.locale}\n${copy.slug}`, copy.categoryId]))
  for (const category of categories) {
    const id = category.storedId ?? `new:${category.key}`
    category.texts = category.texts.filter((text) => {
      if (!fromShop(text.locale)) return true
      const why = refusalOf(termCopySchema.safeParse({ [text.locale]: { name: text.name, slug: text.slug, description: text.description, seo: text.seo } }))
      if (why) {
        note('invalidText', `category ${category.name} ${text.locale} (shop term ${text.externalTermId})`, why)
        return false
      }
      const elsewhere = linked('category', [text])
      if (elsewhere !== null && elsewhere !== category.storedId) {
        note('nameTaken', `category ${category.name} ${text.locale} (shop term ${text.externalTermId})`, 'its term is linked to another category: that page is not saved')
        return false
      }
      const key = `${text.locale}\n${text.slug}`
      if ((slugs.get(key) ?? id) !== id) {
        note('slugTaken', `category ${category.name} ${text.locale}`, `${text.slug}: another category has it, so that page is not saved`)
        return false
      }
      for (const [each, owner] of slugs) if (owner === id && each.startsWith(`${text.locale}\n`)) slugs.delete(each)
      slugs.set(key, id)
      return true
    })
  }
}

/** Why a schema of a setter refuses what it is given, or null: what only a person can put right is decided before the save (R299). */
const refusalOf = (result: { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }): string | null =>
  result.success ? null : result.error.issues.map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('; ')

export async function analyseProductMasterImport(port: ProductMasterReadPort, options: PlanOptions = {}): Promise<ImportAnalysis> {
  const snapshot = await readShop(port, options.pause)
  const all = [...snapshot.products.values()]
  const skus = [...new Set(all.flatMap((read) => read.sku?.trim() || []))]
  const gtins = [...new Set(all.flatMap((read) => (read.gtin ? barcodeVariants(read.gtin.trim()) : [])))]
  const state = await readState(skus, gtins)
  const analysis = analyse(snapshot, state, options)
  const slugBehind = [...analysis.plan.findings.publishedBehind]
  analysis.plan.findings.publishedBehind = [...slugBehind, ...(await publishedBehindLines(analysis.intents, state.masters, analysis.plan.complete, options, slugBehind, state.published))]
  return { snapshot, state, slugBehind, ...analysis }
}

/**
 * The published products of this run whose publication is not what would be published now, by the one function the editor asks too (publicationDifferences): texts, pictures and downloads,
 * brand, categories, tags and attributes, and a language the publication holds that the shop no longer shows. Judged on what the IMS holds at the time of asking.
 */
export async function publishedBehindLines(intents: ImportIntents, masters: ImportState['masters'], complete: boolean, options: PlanOptions, slugBehind: readonly Finding[], published?: ReadonlySet<string>): Promise<Finding[]> {
  // `published`: the products known to have a publication, where the caller has read that; nothing is asked of the others.
  const items = selectedFamilies(intents.families, options).filter((family) => family.inShop).flatMap((family) => [family, ...family.variants])
    .filter((item) => !published || published.has(item.productId))
  // Only from a complete read, only of a product the shop shows at all (one it does not is listed as withdrawn), and only of a language whose text the shop masters.
  const removed = new Map(items.map((item) => [item.productId, complete && item.shown
    ? SHOP_LOCALES.filter((locale) => !item.shownIn.includes(locale) && masters[locale === SOURCE_LOCALE ? 'content' : 'translations'] === 'woo')
    : []]))
  const differences = await publicationDifferences(items.map((item) => item.productId), removed)
  const inWords = (locales: readonly ShopLocale[]) => locales.map((locale) => LOCALE_NAMES[locale]).join(', ')
  return items.flatMap((item) => {
    const difference = differences.get(item.productId)
    if (!difference) return []
    // A language whose address alone differs is listed once, by its address line.
    const texts = difference.texts.filter((locale) => !(difference.slugOnly.includes(locale) && slugBehind.some((line) => line.subject === `${named(item.sku, item.name)} ${locale}`)))
    const parts = [
      texts.length > 0 && `the texts in ${inWords(texts)}`,
      difference.media && 'pictures or downloads',
      difference.taxonomy && 'brand, categories, tags or attributes',
      difference.product && 'visibility or the discontinued rule',
    ].filter(Boolean)
    const subject = named(item.sku, item.name)
    return [
      ...(parts.length > 0 ? [{ subject, detail: `publication ${difference.version} is not what would be published now: ${parts.join('; ')}` }] : []),
      ...(difference.removed.length > 0 ? [{ subject, detail: `the shop no longer shows ${inWords(difference.removed)}, and publication ${difference.version} still holds it` }] : []),
    ]
  })
}

export async function planProductMasterImport(port: ProductMasterReadPort, options: PlanOptions = {}): Promise<ImportPlan> {
  return (await analyseProductMasterImport(port, options)).plan
}

function analyse(snapshot: ShopSnapshot, state: ImportState, options: PlanOptions): { plan: ImportPlan; intents: ImportIntents } {
  const findings = Object.fromEntries(Object.keys(PLAN_LISTS).map((list) => [list, []])) as unknown as Record<PlanList, Finding[]>
  const noted = new Set<string>()
  const note = (list: PlanList, said: string, told: string) => {
    const [subject, detail] = [withoutQueries(said), withoutQueries(told)]
    const key = `${list}\n${subject}\n${detail}`
    if (noted.has(key)) return
    noted.add(key)
    findings[list].push({ subject, detail })
  }

  for (const refused of snapshot.refusedGroups) note('refused', `translation group of product ${refused.externalId}`, refused.why)
  for (const refused of snapshot.refusedTerms) note('refused', `term ${refused.externalId}`, refused.why)
  for (const failure of snapshot.failures) note('refused', `product ${failure.externalId}`, failure.why)

  /** By product id: what was left out of it. */
  const incompleteFor = new Map<string, Set<string>>()
  const holdBack = (productId: string, why: string) => incompleteFor.set(productId, (incompleteFor.get(productId) ?? new Set()).add(why))
  const storedBySku = new Map(state.products.map((row) => [row.sku.trim(), row]))
  const linkId = new Map(state.links.map((row) => [`${row.kind}\n${row.externalTermId}`, row]))
  // A link to a term the shop no longer has is removed before anything is applied, where the list of terms is whole.
  const termsWhole = snapshot.incomplete.length === 0 && snapshot.refusedTerms.length === 0 && snapshot.terms.length > 0
  const present = new Set(snapshot.terms.map((term) => term.externalId))
  const links = state.links.filter((row) => row.kind === 'attribute' || !termsWhole || present.has(row.externalTermId))
  const linked = (kind: string, terms: readonly ExternalTerm[]) => {
    for (const term of terms) {
      const row = linkId.get(`${kind}\n${term.externalTermId}`)
      if (row && links.includes(row)) return row.imsId
    }
    return null
  }
  /** Another shop term of the same language is linked to this row. */
  const heldByOther = (kind: string, imsId: string, terms: readonly ExternalTerm[]) =>
    links.some((row) => row.kind === kind && row.imsId === imsId && terms.some((term) => term.locale === row.locale && term.externalTermId !== row.externalTermId))

  // --- text ---
  const shortcodes = snapshot.shortcodes
  const clean = (subject: string, html: string): string | null => {
    const embeds = replaceEmbeds(html, options.shopHosts ?? [])
    for (const address of embeds.kept) note('videos', subject, address)
    for (const address of embeds.leftOut) note('videosLeftOut', subject, address)
    const found = findShortcodes(embeds.html, shortcodes)
    if (found.removed.length > 0) note('shortcodesRemoved', subject, found.removed.join(', '))
    if (found.unknown.length > 0) note('shortcodesUnknown', subject, found.unknown.join(', '))
    const stored = sanitiseDescriptionHtml(embeds.html, shortcodes)
    const lost = lossesOf(embeds.html, stored, found.removed)
    if (lost) note('textLost', subject, lost)
    return stored || null
  }

  // --- brands and tags ---
  const terms = (taxonomy: string) => snapshot.terms.filter((term) => term.taxonomy === taxonomy)
  const nameKey = (name: string) => normalised(name)
  /** The language's text is taken from the shop: the IMS does not master it. */
  const fromShop = (locale: ShopLocale) => state.masters[locale === SOURCE_LOCALE ? 'taxonomy' : 'translations'] === 'woo'
  const termIntents = (taxonomy: 'pwb-brand' | 'product_tag', kind: 'brand' | 'tag', rows: { id: string; nameNormalized: string; copy: unknown }[]): TermIntent[] => {
    const intents = termGroups(terms(taxonomy), note).map((group): TermIntent => {
      const copy: TermIntent['copy'] = {}
      for (const locale of SHOP_LOCALES) {
        const term = group.locales[locale]
        if (!term) continue
        const slug = slugFrom(term.slug) || slugFrom(term.name)
        if (!slug) { note('notImported', `${kind} ${term.name}`, `its ${locale} page has no usable slug`); continue }
        if (slug !== term.slug) note('slugChanged', `${kind} ${term.name} ${locale}`, `${term.slug} is written ${slug}`)
        copy[locale] = {
          ...(kind === 'tag' && locale !== SOURCE_LOCALE ? { name: term.name } : {}),
          slug, description: term.description ? clean(`${kind} ${term.name} ${locale}`, term.description) : null, seo: termSeoOf(term.seo),
        }
      }
      const byName = rows.find((row) => row.nameNormalized === nameKey(group.en.name))
      const byLink = linked(kind, group.terms)
      let skip: string | null = null
      if (new Set(group.terms.flatMap((term) => linked(kind, [term]) ?? [])).size > 1) skip = `its terms are linked to different ${kind}s`
      else if (!nameKey(group.en.name)) skip = 'it has no name'
      else if (byLink && byName && byName.id !== byLink) skip = `renamed in the shop to the name of another ${kind}`
      else if (!byLink && byName && heldByOther(kind, byName.id, group.terms)) skip = `another shop term already has that name`
      if (skip) note('nameTaken', `${kind} ${group.en.name} (shop term ${group.en.externalId})`, skip)
      return { key: group.en.externalId, name: group.en.name, terms: group.terms, copy, skip, storedId: byLink ?? byName?.id ?? null }
    })
    clashes(intents.filter((intent) => !intent.skip), (intent) => nameKey(intent.name), (intent) => linked(kind, intent.terms) !== null, (_, refused) => {
      for (const intent of refused) {
        intent.skip = 'another shop term has that name'
        note('nameTaken', `${kind} ${intent.name} (shop term ${intent.key})`, intent.skip)
      }
    })
    // A slug another one keeps, judged in the order the run saves in: the save would be refused every time.
    const slugs = new Map(rows.map((row) => [row.id, Object.fromEntries(Object.entries((row.copy ?? {}) as TermCopy).map(([locale, text]) => [locale, text?.slug])) as Partial<Record<ShopLocale, string>>]))
    for (const intent of intents.filter((each) => !each.skip)) {
      const why = refusalOf(shownName.safeParse(intent.name)) ?? refusalOf(termCopySchema.safeParse(intent.copy))
      if (why) {
        intent.skip = `the IMS does not take it: ${why}`
        note('invalidText', `${kind} ${intent.name} (shop term ${intent.key})`, why)
        continue
      }
      const id = intent.storedId ?? `new:${intent.key}`
      const now = slugs.get(id) ?? {}
      const next = { ...now }
      for (const locale of SHOP_LOCALES) if (intent.copy[locale] && fromShop(locale)) next[locale] = intent.copy[locale].slug
      const taken = SHOP_LOCALES.find((locale) => next[locale] && next[locale] !== now[locale] && [...slugs].some(([other, held]) => other !== id && held[locale] === next[locale]))
      if (!taken) { slugs.set(id, next); continue }
      intent.skip = `another ${kind} has its ${taken} slug`
      note('slugTaken', `${kind} ${intent.name} (shop term ${intent.key}) ${taken}`, `${next[taken]}: another ${kind} has it`)
    }
    return intents
  }
  const brands = termIntents('pwb-brand', 'brand', state.brands)
  const tags = termIntents('product_tag', 'tag', state.tags)

  // --- categories ---
  const categoryGroups = termGroups(terms('product_cat'), note)
  const englishCategory = new Map(categoryGroups.map((group) => [group.en.externalId, group]))
  const categories = categoryGroups.flatMap((group): (CategoryIntent & { depth: number })[] => {
    const segments: string[] = []
    const seen = new Set<string>()
    for (let at: typeof group | undefined = group; at && !seen.has(at.en.externalId); at = at.en.parentExternalId ? englishCategory.get(at.en.parentExternalId) : undefined) {
      seen.add(at.en.externalId)
      const segment = cleanProductCategoryName(at.en.sentName ?? at.en.name)
      if (segment) segments.unshift(segment)
    }
    const name = cleanProductCategoryName(group.en.sentName ?? group.en.name)
    if (!name) { note('notImported', `category term ${group.en.externalId}`, 'it has no name'); return [] }
    const path = buildProductCategoryPathNormalized(segments)
    const byPath = state.categories.find((row) => row.nameNormalized === path)
    const byLink = linked('category', group.terms)
    if (byLink && byLink !== byPath?.id) note('categoryRenamed', `category ${name} (shop term ${group.en.externalId})`, `the shop has ${path}, the linked IMS category is ${state.categories.find((row) => row.id === byLink)?.nameNormalized}`)
    const texts = SHOP_LOCALES.flatMap((locale) => {
      const term = group.locales[locale]
      if (!term) return []
      const shownName = cleanProductCategoryName(term.sentName ?? term.name)
      const slug = slugFrom(term.slug) || slugFrom(shownName ?? '')
      if (!slug || !shownName) { note('notImported', `category ${name}`, `its ${locale} page has no usable name or slug`); return [] }
      if (slug !== term.slug) note('slugChanged', `category ${name} ${locale}`, `${term.slug} is written ${slug}`)
      return [{ locale, externalTermId: term.externalId, name: shownName, slug, description: term.description ? clean(`category ${name} ${locale}`, term.description) : null, seo: termSeoOf(term.seo) }]
    })
    return [{ key: group.en.externalId, name, path, parentKey: group.en.parentExternalId, storedId: byLink ?? byPath?.id ?? null, texts, depth: segments.length }]
  }).sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))
  // A new category takes its name, and its path of names, into columns of 100 characters.
  for (const category of state.masters.taxonomy === 'woo' ? [...categories] : []) {
    if (category.storedId !== null || (category.name.length <= 100 && category.path.length <= 100)) continue
    note('invalidText', `category ${category.name}`, 'its name, or the names of it and its parents together, are longer than 100 characters')
    categories.splice(categories.indexOf(category), 1)
  }
  importableCategories(categories, state, fromShop, linked, note)

  // --- which shop product is which IMS product ---
  const orphans: ImportPlan['orphans'] = []
  type Member = { read: WooProductRead; copies: Map<ShopLocale, WooProductRead>; stored: StoredProduct }
  const members: Member[] = []
  const skuUse = new Map<string, number>()
  for (const group of snapshot.groups) {
    const sku = group.source && snapshot.products.get(group.source.externalId)?.sku?.trim()
    if (sku) skuUse.set(sku, (skuUse.get(sku) ?? 0) + 1)
  }
  for (const group of snapshot.groups) {
    const first = snapshot.products.get((group.source ?? group.copies[0]!).externalId)
    // A product that could not be read is already listed, and makes the read incomplete.
    if (!first) continue
    const orphan = (why: OrphanReason) => orphans.push({ externalId: first.externalId, sku: first.sku, name: first.name, why })
    if (!group.source) { orphan('no_english_source'); continue }
    const sku = first.sku?.trim()
    const copies = new Map(group.copies.flatMap((copy) => {
      const read = snapshot.products.get(copy.externalId)
      return read ? [[copy.locale as ShopLocale, read] as const] : []
    }))
    if ([...copies.values()].some((copy) => (copy.sku?.trim() ?? '') !== (sku ?? ''))) { orphan('sku_differs_between_copies'); continue }
    const stored = sku ? storedBySku.get(sku) : undefined
    if (!sku || !stored) { orphan('sku_unknown_to_ims'); continue }
    if (skuUse.get(sku)! > 1) { note('notInIms', named(sku, first.name), 'more than one product of the shop has this SKU: none of them is imported'); continue }
    if (stored.parentId) { note('notInIms', named(sku, first.name), 'the shop has it as a product of its own, the IMS as a variant'); continue }
    members.push({ read: first, copies, stored })
  }
  members.sort((a, b) => a.stored.sku.localeCompare(b.stored.sku))

  // --- attributes, decided over every product before anything is assigned ---
  const shopAttributes = snapshot.attributes.map((attribute, index): AttributeIntent => ({
    key: attribute.taxonomy, taxonomy: attribute.taxonomy, label: { en: attribute.label }, type: 'list', usedForVariations: false, swatchKind: 'none', position: index, skip: null, storedId: null, values: new Map(),
  }))
  const byTaxonomy = new Map(shopAttributes.map((attribute) => [attribute.key, attribute]))
  /** Shop term id to the value it is. */
  const valueOfTerm = new Map<string, { attribute: string; value: string }>()
  const uses = countTermNames(snapshot.products)
  /** Keys (attribute, value) of values that have equal labels and stay apart, because their terms are linked to two stored values. */
  const linkedApart = new Set<string>()
  type Group = ReturnType<typeof termGroups>[number]
  const mostUsedFirst = (terms: WooTermRead[]) => terms.sort((a, b) => (uses.get(b.externalId) ?? 0) - (uses.get(a.externalId) ?? 0) || Number(a.externalId) - Number(b.externalId) || a.externalId.localeCompare(b.externalId))
  const colourOf = (term: WooTermRead) => (Object.entries(term.swatch ?? {}).find(([key, value]) => /colou?r/i.test(key) && typeof value === 'string' && hex.test(value))?.[1] as string | undefined)?.toLowerCase()
  for (const attribute of shopAttributes) {
    // Terms with one English label become one value: nobody can tell them apart. Not where they are linked to two stored values already: which to keep is a person's decision.
    const sameLabel = new Map<string, { group: Group; index: number }[]>()
    for (const [index, group] of termGroups(terms(attribute.key), note).entries()) {
      const key = lower(group.en.name) || `\n${group.en.externalId}`
      sameLabel.set(key, [...(sameLabel.get(key) ?? []), { group, index }])
    }
    const bundles = [...sameLabel.values()].flatMap((same) => {
      const stored = new Set(same.flatMap(({ group }) => group.terms.flatMap((term) => linked('value', [term]) ?? [])))
      if (same.length < 2 || stored.size < 2) return [same]
      for (const { group } of same) linkedApart.add(`${attribute.key}\n${group.en.externalId}`)
      return same.map((each) => [each])
    }).sort((a, b) => a[0]!.index - b[0]!.index)
    for (const bundle of bundles) {
      const english = mostUsedFirst(bundle.map(({ group }) => group.en))
      const main = bundle.find(({ group }) => group.en === english[0])!
      const label: Labels = {}
      const differ: string[] = []
      for (const locale of SHOP_LOCALES) {
        const names = [...new Set(mostUsedFirst(bundle.flatMap(({ group }) => (group.locales[locale]?.name.trim() ? [group.locales[locale]!] : []))).map((term) => term.name))]
        if (names.length > 0) label[locale] = names[0]!
        if (names.length > 1) differ.push(`${locale} ${names.join(', ')}`)
      }
      const colours = [...new Set(english.flatMap((term) => colourOf(term) ?? []))]
      if (colours.length > 0) attribute.swatchKind = 'colour'
      if (colours.length > 1) differ.push(`colour ${colours.join(', ')}`)
      const key = main.group.en.externalId
      const members = bundle.flatMap(({ group }) => group.terms)
      attribute.values.set(key, { key, label, terms: members, swatchHex: colours[0] ?? null, position: Math.max(0, main.group.en.order ?? main.index), skip: null, storedId: null, unlink: [], unlinkFrom: null })
      for (const term of members) valueOfTerm.set(term.externalTermId, { attribute: attribute.key, value: key })
      if (bundle.length > 1) note('mergedValues', `${attribute.label.en}: ${label.en} (shop terms ${english.map((term) => term.externalId).join(' and ')})`, `one value${differ.length > 0 ? `; the first of each is taken: ${differ.join('; ')}` : ''}`)
    }
  }
  for (const term of snapshot.terms.filter((each) => each.swatch)) note('swatches', `${term.taxonomy} term ${term.name}`, JSON.stringify(term.swatch).slice(0, 300))
  for (const taxonomy of new Set(snapshot.terms.filter((term) => term.taxonomy.startsWith('pa_')).map((term) => term.taxonomy))) {
    const languages = new Map<string, Set<string>>()
    for (const term of terms(taxonomy)) if (term.locale) languages.set(term.slug, (languages.get(term.slug) ?? new Set()).add(term.locale))
    for (const [slug, locales] of languages) if (locales.size > 1) note('slugTwoLanguages', `${taxonomy} ${slug}`, [...locales].sort().join(', '))
  }

  // A product's own attributes, by the code of their name: they have no term in the shop.
  type Own = { code: string; names: Map<string, string>; used: boolean; values: Map<string, Map<string, string>> }
  const own = new Map<string, Own>()
  const ownOf = (name: string): Own | null => {
    const code = codeOf(name)
    if (!code) { note('noCode', name, "a product's own attribute"); return null }
    const entry = own.get(code) ?? { code, names: new Map(), used: false, values: new Map() }
    if (!entry.names.has(lower(name))) entry.names.set(lower(name), name)
    own.set(code, entry)
    return entry
  }
  const codeless: { entry: Own; value: string }[] = []
  const ownValue = (entry: Own, value: string) => {
    const code = codeOf(value)
    if (!code) { codeless.push({ entry, value }); return }
    const labels = entry.values.get(code) ?? new Map<string, string>()
    if (!labels.has(lower(value))) labels.set(lower(value), value)
    entry.values.set(code, labels)
  }
  /** Votes for the translations of own labels and values, by code. */
  const votes = new Map<string, Map<string, number>>()
  const vote = (key: string, text: string) => {
    const counts = votes.get(key) ?? new Map<string, number>()
    counts.set(text, (counts.get(text) ?? 0) + 1)
    votes.set(key, counts)
  }
  const variationsOf = (read: WooProductRead) => read.variationExternalIds.flatMap((id) => snapshot.products.get(id) ?? [])
  type Read = { read: WooProductRead; copies: ReadonlyMap<ShopLocale, WooProductRead> }
  type OwnAttribute = WooProductRead['attributes'][number]
  /**
   * A translated product's own attributes paired with the English ones, by identity: the same key. Never by position. A value is paired through the variations of one SKU (which value the
   * English one chose, and which the translated one), or is written the same.
   */
  const paired = ({ read, copies }: Read) => {
    const english = read.attributes.filter((attribute) => attribute.taxonomy === null)
    return [...copies].flatMap(([locale, copy]) => {
      const translated = copy.attributes.filter((attribute) => attribute.taxonomy === null)
      // The same key, and nothing else: being the only one left says nothing about which it is.
      const pairs = english.flatMap((attribute) => { const found = translated.find((other) => other.key === attribute.key); return found ? [{ english: attribute, translated: found }] : [] })
      for (const attribute of english.filter((each) => !pairs.some((pair) => pair.english === each))) {
        note('translationsNotPaired', `${named(read.sku?.trim() || 'no SKU', read.name)} ${locale}`, `${attribute.name}: the translation has no attribute with its key`)
      }
      const bySku = new Map(variationsOf(copy).map((variation) => [variation.sku?.trim() ?? '', variation]))
      const chosen = (variation: WooProductRead, attribute: OwnAttribute) => variation.variationValues.find((choice) => choice.taxonomy === null && choice.key === attribute.key)?.value || undefined
      return pairs.map((pair) => {
        const found = new Map<string, Set<string>>()
        const say = (from: string, to: string) => found.set(codeOf(from), (found.get(codeOf(from)) ?? new Set()).add(to))
        // Only an attribute used for variations is chosen by them: a left-over choice pairs nothing.
        for (const variation of pair.english.variation && pair.translated.variation ? variationsOf(read) : []) {
          const other = variation.sku?.trim() ? bySku.get(variation.sku.trim()) : undefined
          const [from, to] = [chosen(variation, pair.english), other && chosen(other, pair.translated)]
          if (from && to) say(from, to)
        }
        for (const value of pair.english.values) {
          if (found.has(codeOf(value))) continue
          if (pair.translated.values.includes(value)) say(value, value)
        }
        const values = new Map([...found].flatMap(([code, texts]) => (texts.size === 1 ? [[code, [...texts][0]!] as const] : [])))
        return { locale, ...pair, values }
      })
    })
  }
  /** Every product the shop has in English, whether or not the IMS has it: what an attribute of a product's own becomes is decided over all of them (R259). */
  const everyone: Read[] = snapshot.groups.flatMap((group) => {
    const read = group.source && snapshot.products.get(group.source.externalId)
    if (!read) return []
    return [{ read, copies: new Map(group.copies.flatMap((copy) => { const found = snapshot.products.get(copy.externalId); return found ? [[copy.locale as ShopLocale, found] as const] : [] })) }]
  })
  /** What a product the IMS has holds: only that is written. By `code` and `code\nvalue code`. */
  const needed = new Set<string>()
  const need = (read: WooProductRead) => {
    for (const attribute of read.attributes.filter((each) => each.taxonomy === null)) {
      const code = codeOf(attribute.name)
      needed.add(code)
      const chosen = variationsOf(read).flatMap((variation) => choicesFor(read, variation).filter((choice) => choice.key === attribute.key && choice.taxonomy === null && choice.value).map((choice) => choice.value))
      for (const value of [...attribute.values, ...chosen]) needed.add(`${code}\n${codeOf(value)}`)
    }
  }
  for (const member of members) need(member.read)
  const unpaired: { code: string; subject: string; detail: string }[] = []
  for (const product of everyone) {
    for (const attribute of product.read.attributes) {
      if (attribute.taxonomy !== null) {
        const shop = byTaxonomy.get(attribute.taxonomy)
        if (shop && attribute.variation) shop.usedForVariations = true
        continue
      }
      const entry = ownOf(attribute.name)
      if (!entry) continue
      entry.used ||= attribute.variation
      for (const value of attribute.values) ownValue(entry, value)
      for (const variation of variationsOf(product.read)) {
        for (const choice of choicesFor(product.read, variation)) if (choice.key === attribute.key && choice.taxonomy === null && choice.value) ownValue(entry, choice.value)
      }
    }
    for (const { locale, english, translated, values } of paired(product)) {
      const code = codeOf(english.name)
      vote(`${code}\n\n${locale}`, translated.name)
      for (const [value, text] of values) vote(`${code}\n${value}\n${locale}`, text)
      const missing = english.values.filter((value) => !values.has(codeOf(value)))
      if (missing.length > 0 && translated.values.length > 0) unpaired.push({ code, subject: `${named(product.read.sku?.trim() || 'no SKU', product.read.name)} ${locale}`, detail: `${english.name}: ${missing.join(', ')}` })
    }
  }

  // Products the shop does not have: their old variant options, read from the variants' names.
  const shopSkus = new Set([...snapshot.products.values()].flatMap((read) => read.sku?.trim() || []))
  type Mapped = { parent: StoredProduct; result: Extract<ReturnType<typeof attributesFromOptions>, { ok: true }>; variants: StoredProduct[] }
  const mapped: Mapped[] = []
  for (const parent of state.optionParents) {
    // Only where the shop's complete list really lacks the product and each of its variants: their names say nothing where the shop can be read.
    if (snapshot.incomplete.length > 0 || parent.type !== 'VARIABLE' || [parent, ...parent.variants].some((each) => shopSkus.has(each.sku.trim()))) continue
    const result = attributesFromOptions(parent.name, parent.options, parent.variants)
    if (!result.ok) { note('attributesRefused', named(parent.sku, parent.name), result.why); continue }
    for (const attribute of result.attributes) {
      const entry = ownOf(attribute.label)
      if (!entry) continue
      entry.used = true
      for (const value of attribute.values) ownValue(entry, value.label)
      needed.add(entry.code)
      for (const value of attribute.values) needed.add(`${entry.code}\n${codeOf(value.label)}`)
    }
    mapped.push({ parent, result, variants: parent.variants })
  }

  const mostFrequent = (key: string, what: string): string | undefined => {
    const counts = [...(votes.get(key) ?? [])].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    if (counts.length > 1) note('ownTranslationsDiffer', what, counts.map(([text, count]) => `${text} (${count})`).join(', '))
    return counts[0]?.[0]
  }
  const attributeCode = (attribute: AttributeIntent) => codeOf(attribute.label.en!)
  for (const attribute of shopAttributes) if (!attributeCode(attribute)) { attribute.skip = 'its label gives no code'; note('noCode', attribute.label.en!, `shop attribute ${attribute.key}`) }
  clashes(shopAttributes.filter((attribute) => !attribute.skip), attributeCode, (attribute) => linked('attribute', [{ locale: 'en', externalTermId: attribute.key }]) !== null, (bucket, refused) => {
    const same = new Set(bucket.map((attribute) => lower(attribute.label.en))).size === 1
    for (const attribute of refused) attribute.skip = 'another shop attribute gives the same code'
    note(same ? 'attributeSameLabel' : 'sameCode', bucket.map((attribute) => `${attribute.label.en} (${attribute.key})`).join(' and '), `not imported: ${refused.map((attribute) => attribute.key).join(', ')}`)
  })
  for (const attribute of shopAttributes.filter((each) => !each.skip)) {
    const code = attributeCode(attribute)
    const byLink = linked('attribute', [{ locale: 'en', externalTermId: attribute.key }])
    const byCode = state.attributes.find((row) => row.code === code)
    if (!byLink && byCode) {
      const label = (byCode.label as Labels).en
      if (label && lower(label) !== lower(attribute.label.en)) attribute.skip = `the code ${code} belongs to the attribute ${label}`
      else if (heldByOther('attribute', byCode.id, [{ locale: 'en', externalTermId: attribute.key }])) attribute.skip = `another shop attribute is already linked to ${label}`
      if (attribute.skip) note('nameTaken', `attribute ${attribute.label.en} (${attribute.key})`, attribute.skip)
    }
    attribute.storedId = byLink ?? byCode?.id ?? null
  }

  const ownIntents: AttributeIntent[] = []
  for (const [order, entry] of [...own.values()].entries()) {
    const stored = state.attributes.find((row) => row.code === entry.code)
    const storedLabel = lower((stored?.label as Labels | undefined)?.en)
    const names = [...entry.names.values()]
    const label = entry.names.get(storedLabel) ?? (names.length === 1 ? names[0]! : null)
    if (names.length > 1) note('sameCode', names.join(' and '), label ? `${label} is stored; the others are not imported` : 'none of them is imported')
    const shop = shopAttributes.find((attribute) => !attribute.skip && attributeCode(attribute) === entry.code)
    if (entry.used || shop) {
      for (const each of codeless.filter((value) => value.entry === entry)) note('noCode', each.value, `a value of ${names[0]}`)
      for (const each of unpaired.filter((value) => value.code === entry.code)) note('translationsNotPaired', each.subject, each.detail)
    }
    if (!needed.has(entry.code)) continue
    const intent: AttributeIntent = {
      key: `own:${entry.code}`, taxonomy: null, label: { en: label ?? names[0]! }, type: entry.used || shop ? 'list' : 'text', usedForVariations: entry.used, swatchKind: 'none',
      position: shopAttributes.length + order, skip: label ? null : 'two names give one code', storedId: stored?.id ?? null, values: new Map(),
    }
    for (const locale of SHOP_LOCALES) {
      const translated = locale === SOURCE_LOCALE ? undefined : mostFrequent(`${entry.code}\n\n${locale}`, `attribute ${intent.label.en} ${locale}`)
      if (translated) intent.label[locale] = translated
    }
    if (intent.type === 'list') {
      const storedValues = state.attributes.find((row) => row.id === stored?.id)?.values ?? []
      for (const [index, [code, labels]] of [...entry.values].entries()) {
        if (!needed.has(`${entry.code}\n${code}`)) continue
        const texts = [...labels.values()]
        const held = storedValues.find((value) => value.code === code)
        const text = labels.get(lower((held?.label as Labels | undefined)?.en)) ?? (texts.length === 1 ? texts[0]! : null)
        if (texts.length > 1) note('sameCode', `${intent.label.en}: ${texts.join(' and ')}`, text ? `${text} is stored; the others are not imported` : 'none of them is imported')
        const value: ValueIntent = { key: code, label: { en: text ?? texts[0]! }, terms: [], swatchHex: null, position: index, skip: text ? null : 'two labels give one code', storedId: held?.id ?? null, unlink: [], unlinkFrom: null }
        for (const locale of SHOP_LOCALES) {
          const translated = locale === SOURCE_LOCALE ? undefined : mostFrequent(`${entry.code}\n${code}\n${locale}`, `value ${value.label.en} of ${intent.label.en} ${locale}`)
          if (translated) value.label[locale] = translated
        }
        intent.values.set(code, value)
      }
    }
    ownIntents.push(intent)
  }
  const attributes = [...shopAttributes, ...ownIntents]

  // The values of the shop's attributes, against each other and against what is stored.
  /** The values taken off a shared one; what is said of them waits for the refusals below. */
  const split: { value: ValueIntent; subject: string; held: string }[] = []
  for (const attribute of shopAttributes) {
    const values = [...attribute.values.values()]
    const stored = state.attributes.find((row) => row.id === attribute.storedId)?.values ?? []
    for (const value of values) {
      const code = codeOf(value.label.en!)
      if (!code) { value.skip = 'its label gives no code'; note('noCode', value.label.en!, `a value of ${attribute.label.en}`) }
    }
    // Terms that were one value and no longer share a label: where exactly one still has the stored label, the others leave the value and become their own (R300). Judged before the codes,
    // so that a respelling with the same code does not take the value from the term that kept it.
    for (const row of state.masters.taxonomy === 'woo' && !attribute.skip ? stored : []) {
      const linkedHere = (value: ValueIntent) => value.terms.filter((term) => linked('value', [term]) === row.id)
      const claimants = values.filter((value) => linkedHere(value).length > 0)
      const held = (row.label as Labels).en
      const kept = claimants.filter((value) => lower(value.label.en) === lower(held))
      if (claimants.length < 2 || kept.length !== 1) continue
      for (const value of claimants.filter((each) => each !== kept[0])) {
        value.unlink = linkedHere(value).map((term) => term.externalTermId)
        value.unlinkFrom = row.id
        for (const id of value.unlink) links.splice(links.findIndex((link) => link.kind === 'value' && link.externalTermId === id), 1)
        split.push({ value, subject: `${attribute.label.en}: ${value.label.en} (shop term ${value.key})`, held: held! })
      }
    }
    for (const value of values.filter((each) => !each.skip)) {
      if (new Set(value.terms.flatMap((term) => linked('value', [term]) ?? [])).size < 2) continue
      value.skip = 'its terms are linked to different values'
      note('nameTaken', `value ${value.label.en} of ${attribute.label.en} (shop term ${value.key})`, value.skip)
    }
    clashes(values.filter((value) => !value.skip), (value) => codeOf(value.label.en!), (value) => linked('value', value.terms) !== null, (bucket, refused) => {
      const same = new Set(bucket.map((value) => lower(value.label.en))).size === 1
      for (const value of refused) value.skip = 'another value of the attribute gives the same code'
      const apart = same && bucket.some((value) => linkedApart.has(`${attribute.key}\n${value.key}`)) ? '; their terms are linked to two stored values, so they are not made one' : ''
      note(same ? 'equalLabels' : 'sameCode', `${attribute.label.en}: ${bucket.map((value) => `${value.label.en} (shop term ${value.key})`).join(' and ')}`, `not imported: ${refused.map((value) => value.key).join(', ')}${apart}`)
    })
    for (const value of values.filter((each) => !each.skip)) {
      const code = codeOf(value.label.en!)
      const byLink = linked('value', value.terms)
      const byCode = stored.find((row) => row.code === code)
      if (!byLink && byCode) {
        const label = (byCode.label as Labels).en
        if (label && lower(label) !== lower(value.label.en)) value.skip = `the code ${code} belongs to the value ${label}`
        else if (heldByOther('value', byCode.id, value.terms)) value.skip = `another shop term is already linked to ${label}`
        if (value.skip) note('nameTaken', `value ${value.label.en} of ${attribute.label.en} (shop term ${value.key})`, value.skip)
      }
      value.storedId = byLink ?? byCode?.id ?? null
      // A label another stored value of the attribute has, under another code: after a rename in the shop one value would show twice.
      const twin = stored.find((row) => row.id !== value.storedId && lower((row.label as Labels).en) === lower(value.label.en))
      if (twin) note('equalLabels', `${attribute.label.en}: ${value.label.en} (shop term ${value.key})`, `a stored value with the code ${twin.code} already has that label`)
    }
    // Terms that were one value and no longer share a label still have their links to it: only the one with its label may write it, or it would be renamed back and forth.
    for (const row of stored) {
      const claimants = values.filter((value) => !value.skip && value.storedId === row.id)
      if (claimants.length < 2) continue
      const held = (row.label as Labels).en
      const kept = claimants.filter((value) => lower(value.label.en) === lower(held))
      for (const value of claimants) {
        if (kept.length === 1 && value === kept[0]) continue
        value.skip = `its term is linked to the stored value ${held}, as is a term with another label`
        note('nameTaken', `value ${value.label.en} of ${attribute.label.en} (shop term ${value.key})`, value.skip)
      }
    }
  }
  // What the setters would refuse is judged by their own rules. A place in an order that is too large is only cut off.
  for (const attribute of state.masters.taxonomy === 'woo' ? attributes : []) {
    if (attribute.skip) continue
    attribute.position = Math.min(attribute.position, 100_000)
    const why = refusalOf(attributeSchema.safeParse({
      code: codeOf(attribute.label.en!), label: attribute.label, type: attribute.type, unit: null, usedForVariations: attribute.usedForVariations, filterable: false, swatchKind: attribute.swatchKind, position: attribute.position,
    }))
    if (why) {
      attribute.skip = `the IMS does not take it: ${why}`
      note('invalidText', `attribute ${attribute.label.en}`, why)
      continue
    }
    for (const value of attribute.values.values()) {
      if (value.skip) continue
      value.position = Math.min(value.position, 100_000)
      const refused = refusalOf(valueSchema.safeParse({ attributeId: 'new', code: codeOf(value.label.en!), label: value.label, swatchHex: value.swatchHex, position: value.position }))
      if (!refused) continue
      value.skip = `the IMS does not take it: ${refused}`
      note('invalidText', `value ${value.label.en} of ${attribute.label.en} (shop term ${value.key})`, refused)
    }
  }
  for (const { value, subject, held } of split) {
    note('mergedValues', subject, `no longer has the label of the stored value ${held}: ${value.skip ? `it is not written, because ${value.skip}` : 'it becomes a value of its own'}`)
  }
  for (const attribute of attributes) {
    const stored = state.attributes.find((row) => row.id === attribute.storedId)
    if (!stored || attribute.skip) continue
    const differs = [
      ...(stored.type !== attribute.type ? [`type ${stored.type}, not ${attribute.type}`] : []),
      ...(stored.usedForVariations !== attribute.usedForVariations ? [`${stored.usedForVariations ? '' : 'not '}used for variations`] : []),
      ...SHOP_LOCALES.filter((locale) => attribute.label[locale] && (stored.label as Labels)[locale] && (stored.label as Labels)[locale] !== attribute.label[locale]).map((locale) => `label ${locale} ${(stored.label as Labels)[locale]}`),
    ]
    if (differs.length > 0) note('storedDiffers', attribute.label.en!, `stored: ${differs.join('; ')}`)
    // What the save would refuse every time is decided here, for a person (R299).
    if (state.masters.taxonomy !== 'woo') continue
    const own = attribute.taxonomy === null
    const inUse = state.usedAttributes.has(stored.id)
    if (stored.type !== attribute.type) {
      // A product's own attribute never changes the stored row; the shop's attribute of the same code does, before it, where it can.
      const refused = own ? !shopAttributes.some((shop) => !shop.skip && shop.storedId === stored.id) : inUse || stored.values.length > 0
      if (refused) {
        attribute.skip = `it is stored with the type ${stored.type}, which cannot be changed`
        note('storedRefused', attribute.label.en!, `stored with the type ${stored.type}, and the shop's is ${attribute.type}: neither it nor what products hold of it is written`)
        continue
      }
    }
    if (!own && inUse && stored.usedForVariations !== attribute.usedForVariations) {
      note('storedRefused', attribute.label.en!, `the shop ${attribute.usedForVariations ? 'uses' : 'does not use'} it for variations; it is in use, so it stays ${stored.usedForVariations ? '' : 'not '}used for variations`)
      attribute.usedForVariations = stored.usedForVariations
    }
  }

  // --- what each product and variant becomes ---
  const gtinTaken = new Map<string, string>()
  const barcodeFor = (subject: string, gtin: string | null, stored: StoredProduct): string | null => {
    const code = gtin?.trim()
    if (!code) return null
    if (stored.barcode) {
      if (!barcodeVariants(stored.barcode).includes(code)) note('gtinDifferent', subject, `the shop has ${code}, the IMS ${stored.barcode}`)
      return null
    }
    if (gtinCheck(code) !== 'valid') { note('gtinRefused', subject, `${code} is not a GTIN with a right check digit`); return null }
    const twins = barcodeVariants(code)
    const holder = state.barcodes.find((row) => row.id !== stored.id && row.barcode !== null && twins.includes(row.barcode))
    const other = holder?.sku ?? twins.map((twin) => gtinTaken.get(twin)).find((sku) => sku !== undefined && sku !== stored.sku)
    if (other) { note('gtinRefused', subject, `${code} is already the barcode of ${other}`); return null }
    gtinTaken.set(code, stored.sku)
    return code
  }

  const copyOfRead = (stored: StoredProduct, locale: ShopLocale, read: WooProductRead, parts: { short: string | null; description: string | null; seo: boolean; approve: boolean }): CopyIntent | null => {
    const subject = `${named(stored.sku, read.name)} ${locale}`
    const slug = slugFrom(read.slug) || slugFrom(`${read.name} ${stored.sku}`)
    if (read.slug && slug !== read.slug) note('slugChanged', subject, `${read.slug} is written ${slug}`)
    const held = state.copies.get(stored.id)?.find((copy) => copy.locale === locale)
    const kept = held ? fieldsOf(held) : null
    const line = (text: string | null) => (text === null ? null : text.replace(/[\p{Cc}]+/gu, ' '))
    const canonical = parts.seo && read.seo.canonical ? safePublicAddress(read.seo.canonical) : null
    const fields = storedForm({
      name: read.name,
      slug,
      shortDescription: parts.short,
      description: parts.description,
      // The shop has no specifications and no share picture of its own: what is stored stays.
      specs: kept?.specs ?? [],
      seo: {
        titleOverride: parts.seo ? line(read.seo.title) : null,
        description: parts.seo ? line(read.seo.description) : null,
        shareImageMediaId: kept?.seo.shareImageMediaId ?? null,
        noindex: parts.seo && read.seo.noindex,
        canonicalOverride: canonical,
        focusKeyphrase: parts.seo ? line(read.seo.focusKeyphrase) : null,
      },
    })
    if (!fields) {
      note('invalidText', subject, 'the name, the slug or a search field is refused')
      holdBack(stored.id, `the ${locale} copy is not saved (a text is refused)`)
      return null
    }
    if (parts.seo && fields.seo.noindex) note('noindex', subject, 'noindex')
    const approve = parts.approve
    if (locale === SOURCE_LOCALE) return { locale, fields, origin: 'imported', sourceCurrent: false, approve, unknownOrigin: false }
    if (!read.machine) note('translationStateUnknown', subject, 'the shop says nothing about it')
    else if (!read.machine.sourceCurrent) note('staleTranslations', subject, 'made from an older English text')
    return { locale, fields, origin: read.machine?.untouched ? 'machine' : 'person', sourceCurrent: read.machine?.sourceCurrent ?? false, approve, unknownOrigin: !read.machine }
  }

  const allowedHosts = pictureHostsOf(options)
  const picturesOf = (subject: string, productId: string, read: WooProductRead, copies: ReadonlyMap<ShopLocale, WooProductRead>): PictureIntent[] => {
    const pictures: PictureIntent[] = []
    for (const image of read.images) {
      // The shop shows the product without a picture it has no file for, so it is published without it too (R297). Listed for a person.
      if (!image.url) {
        note('picturesWithoutFile', subject, `shop picture ${image.externalImageId}`)
        continue
      }
      // A picture the run cannot take for a reason that can be put right holds the first publication back (R266).
      const url = address(image.url)
      const host = hostOf(url)
      if (host !== null && !allowedHosts.has(host)) {
        note('pictureHosts', host, `${subject}: ${file(image.url)}`)
        holdBack(productId, `picture ${file(image.url)} is at a host that is not named`)
        continue
      }
      if (pictures.some((picture) => picture.url === url)) continue
      const alt: Labels = {}
      if (cleanAlt(image.alt)) alt.en = cleanAlt(image.alt)
      for (const [locale, copy] of copies) {
        const text = cleanAlt(copy.images.find((other) => other.url === image.url)?.alt)
        if (text) alt[locale] = text
      }
      pictures.push({ url, externalImageId: image.externalImageId, file: file(image.url), alt })
    }
    const urls = new Set(read.images.map((image) => image.url))
    for (const [locale, copy] of copies) {
      for (const image of copy.images) if (image.url && !urls.has(image.url)) note('picturesOnlyInCopy', `${subject} ${locale}`, file(image.url))
    }
    return pictures
  }

  const attributeOfKey = new Map(attributes.map((attribute) => [attribute.key, attribute]))
  /** The holdings of a parent or a simple product; an attribute that cannot be matched whole is not written. */
  const holdingsOf = (subject: string, member: Member, refused: Set<string>): Holding[] => {
    const translations = paired(member)
    const values = new Map<string, Set<string> | null>()
    const texts = new Map<string, Labels>()
    for (const attribute of member.read.attributes) {
      const key = attribute.taxonomy ?? `own:${codeOf(attribute.name)}`
      const intent = attributeOfKey.get(key)
      const unmatched = (why: string) => {
        const what = `attribute ${attribute.taxonomy ? (intent?.label.en ?? attribute.taxonomy) : attribute.name}`
        note('notAssigned', subject, `${what}: ${why}`)
        holdBack(member.stored.id, `${what} is not written`)
        refused.add(key)
        values.set(key, null)
        texts.delete(key)
      }
      if (!intent || intent.skip) { unmatched(intent?.skip ?? 'it is not an attribute of the shop'); continue }
      if (values.get(key) === null) continue
      if (intent.type === 'text') {
        const text: Labels = { en: attribute.values.join(', ') }
        for (const { locale, english, translated } of translations) if (english === attribute && translated.values.length > 0) text[locale] = translated.values.join(', ')
        if (!text.en) continue
        if (Object.values(text).some((each) => each.length > 2000)) { unmatched('the text is longer than 2,000 characters'); continue }
        const why = refusalOf(attributeText.safeParse(text))
        if (why) { unmatched(`the IMS does not take the text: ${why}`); continue }
        texts.set(key, text)
        continue
      }
      const keys = attribute.taxonomy ? attribute.termExternalIds.map((id) => valueOfTerm.get(id)?.value) : attribute.values.map(codeOf)
      if (keys.some((value) => value === undefined || !intent.values.get(value) || intent.values.get(value)!.skip)) { unmatched('not every value of it can be imported'); continue }
      const held = values.get(key) ?? new Set<string>()
      for (const value of keys) held.add(value!)
      values.set(key, held)
    }
    return [
      ...[...values].flatMap(([attribute, keys]): Holding[] => (keys && keys.size > 0 ? [{ attribute, values: [...keys] }] : [])),
      ...[...texts].map(([attribute, text]): Holding => ({ attribute, text })),
    ]
  }
  /** What a variation chose, by the variation the shop has: its values, never its name. All of them, or none (M4). */
  const choicesOf = (subject: string, parent: WooProductRead, variation: WooProductRead): Holding[] => {
    const holds: Holding[] = []
    const choices = choicesFor(parent, variation)
    let whole = parent.attributes.every((each) => !each.variation || choices.some((choice) => choice.key === each.key))
    if (!whole && choices.length > 0) note('noValues', subject, 'the shop gives a value for only some of the attributes: none is written')
    for (const choice of choices) {
      const attribute = parent.attributes.find((each) => each.variation && each.key === choice.key)!
      const key = choice.taxonomy ?? `own:${codeOf(attribute.name)}`
      const intent = attributeOfKey.get(key)
      const what = intent?.label.en ?? choice.key
      if (!choice.value) { note('noValues', subject, `any ${what}: the variation stands for every value, so no value is written`); whole = false; continue }
      const value = choice.taxonomy ? (choice.termExternalId ? valueOfTerm.get(choice.termExternalId)?.value : undefined) : codeOf(choice.value)
      if (!intent || intent.skip || intent.type !== 'list' || value === undefined || !intent.values.get(value) || intent.values.get(value)!.skip) { note('noValues', subject, `the value of ${what} cannot be matched, so no value is written`); whole = false; continue }
      holds.push({ attribute: key, values: [value] })
    }
    return whole ? holds : []
  }

  const brandOfTerm = new Map(brands.flatMap((brand) => brand.terms.map((term) => [term.externalTermId, brand] as const)))
  const tagOfTerm = new Map(tags.flatMap((tag) => tag.terms.map((term) => [term.externalTermId, tag] as const)))
  const categoryByKey = new Map(categories.map((category) => [category.key, category]))
  const depthOf = (key: string) => categoryByKey.get(key)?.depth ?? 0

  /**
   * A variant holds only what its parent has. Where the parent's attribute is refused, a variant that names a value the parent does not already hold is not tried (the save would refuse it each
   * time): the parent's line says why, and the variant gets no values, since it never gets some of them.
   */
  const leaveWithParent = (parentId: string, refused: ReadonlySet<string>, variants: readonly ItemIntent[]) => {
    const stored = state.assignments.get(parentId) ?? []
    const onParent = (hold: Holding) => {
      const intent = attributeOfKey.get(hold.attribute)
      return 'values' in hold && hold.values.every((value) => stored.some((row) => row.attributeId === intent?.storedId && row.valueId === intent.values.get(value)?.storedId))
    }
    for (const variant of variants) {
      if (!variant.holds.some((hold) => refused.has(hold.attribute) && !onParent(hold))) continue
      variant.holds = []
      holdBack(variant.productId, 'an attribute of its parent is not written')
    }
  }

  const families: FamilyIntent[] = []
  for (const member of members) {
    const { read, stored, copies } = member
    const subject = named(stored.sku, read.name)
    const texts = new Map<ShopLocale, { short: string | null; description: string | null }>()
    const versions = [[SOURCE_LOCALE as ShopLocale, read] as const, ...copies]
    for (const [locale, each] of versions) {
      texts.set(locale, { short: each.shortDescriptionHtml ? clean(`${subject} ${locale} short description`, each.shortDescriptionHtml) : null, description: each.descriptionHtml ? clean(`${subject} ${locale} description`, each.descriptionHtml) : null })
    }
    const open = isPublic(read)
    const hidden = webshopStatus(stored).hidden // of either of its statuses
    const shownIn = SHOP_LOCALES.filter((locale) => { const each = locale === SOURCE_LOCALE ? read : copies.get(locale); return open && each !== undefined && isPublic(each) })
    const intents = SHOP_LOCALES.flatMap((locale) => {
      const each = locale === SOURCE_LOCALE ? read : copies.get(locale)
      const intent = each && copyOfRead(stored, locale, each, { ...texts.get(locale)!, seo: true, approve: open && isPublic(each) })
      return intent ? [intent] : []
    })
    if (read.visibility === 'catalog' || read.visibility === 'search') note('visibility', subject, read.visibility)
    for (const [locale, each] of versions) if (!isPublic(each)) note('unpublishedInShop', `${subject} ${locale}`, stateOf(each))
    if (hidden === 'ARCHIVED') note('unpublishedInShop', subject, 'archived in the IMS')
    if (hidden === 'COMPONENT') note('unpublishedInShop', subject, 'a Component in the IMS')
    for (const [locale, each] of versions) if (each.swatches !== null && each.swatches !== undefined) note('swatches', `${subject} ${locale}`, JSON.stringify(each.swatches).slice(0, 300))

    const brandIds = read.primaryBrandExternalId ? [read.primaryBrandExternalId, ...read.brandExternalIds] : read.brandExternalIds
    if (read.brandExternalIds.length > 1) note('severalBrands', subject, read.brandExternalIds.map((id) => brandOfTerm.get(id)?.name ?? id).join(', '))
    const brand = brandIds.length === 0 ? null : brandOfTerm.get(brandIds[0]!)
    if (brandIds.length > 0 && (!brand || brand.skip)) { note('notAssigned', subject, 'the brand cannot be imported'); holdBack(stored.id, 'the brand is not written') }
    const productTags = read.tagExternalIds.map((id) => tagOfTerm.get(id))
    if (productTags.some((tag) => !tag || tag.skip)) { note('notAssigned', subject, 'the tags: not every one can be imported'); holdBack(stored.id, 'the tags are not written') }
    const categoryKeys = read.categoryExternalIds.filter((id) => categoryByKey.has(id))
    const wholeCategories = categoryKeys.length === read.categoryExternalIds.length
    if (!wholeCategories) { note('notAssigned', subject, 'the categories: not every one can be imported'); holdBack(stored.id, 'the categories are not written') }
    const primary = read.primaryCategoryExternalId && categoryKeys.includes(read.primaryCategoryExternalId)
      ? read.primaryCategoryExternalId
      : [...categoryKeys].sort((a, b) => depthOf(b) - depthOf(a) || a.localeCompare(b))[0] ?? null
    if (wholeCategories && primary !== null) {
      const next = categoryByKey.get(primary)!
      // One filed under the category at the shop's own path (the WooCommerce sync does that after a rename) is left there.
      const where = state.categories.find((row) => row.id === stored.categoryId)?.nameNormalized
      if (next.storedId === null || (next.storedId !== stored.categoryId && where !== next.path)) note('primaryChanges', subject, `from ${state.categories.find((row) => row.id === stored.categoryId)?.nameNormalized ?? 'none'} to ${next.path}`)
    }

    // Variations: matched by SKU, with their own text only where it differs from the parent's.
    const translatedBySku = new Map([...copies].map(([locale, copy]) => [locale, new Map(variationsOf(copy).map((variation) => [variation.sku?.trim() ?? '', variation]))]))
    const variants: ItemIntent[] = []
    const seen = new Set<string>()
    const combinations = new Map<string, string[]>()
    /** The choices of the variations that are ignored, and what they are for. */
    const leftover = { choices: 0, names: new Set<string>() }
    for (const variation of variationsOf(read)) {
      const sku = variation.sku?.trim()
      const what = named(sku || `shop variation ${variation.externalId}`, variation.name)
      if (variation.locale === null) note('variationsWithoutLanguage', what, `of ${stored.sku}`)
      const row = sku ? storedBySku.get(sku) : undefined
      if (!sku || !row) { note('notInIms', what, `a variation of ${stored.sku}`); continue }
      if (row.parentId !== stored.id) { note('notInIms', what, `the shop has it under ${stored.sku}, the IMS does not`); continue }
      if (seen.has(sku)) { note('notInIms', what, `two variations of ${stored.sku} have this SKU: only the first is imported`); continue }
      seen.add(sku)
      const translated = new Map([...translatedBySku].flatMap(([locale, map]) => { const found = map.get(sku); return found ? [[locale, found] as const] : [] }))
      for (const [locale, each] of translated) if (each.locale === null) note('variationsWithoutLanguage', `${what} ${locale}`, `of ${stored.sku}`)
      let englishSkipped = false
      /** The languages the shop has a text of the variation's own in. */
      const own = new Set<ShopLocale>()
      const variantCopies = SHOP_LOCALES.flatMap((locale) => {
        const each = locale === SOURCE_LOCALE ? variation : translated.get(locale)
        if (!each?.descriptionHtml) return []
        const description = clean(`${what} ${locale} description`, each.descriptionHtml)
        if (description === null || description === texts.get(locale)?.description) return []
        own.add(locale)
        const parentInLanguage = locale === SOURCE_LOCALE ? read : copies.get(locale)
        const approve = open && isPublic(variation) && isPublic(each) && parentInLanguage !== undefined && isPublic(parentInLanguage)
        const intent = copyOfRead(row, locale, each, { short: null, description, seo: false, approve })
        if (!intent && locale === SOURCE_LOCALE) englishSkipped = true
        return intent ? [intent] : []
      })
      const holds = choicesOf(what, read, variation)
      const counted = choicesFor(read, variation)
      for (const choice of variation.variationValues.filter((each) => !counted.includes(each))) {
        leftover.choices += 1
        leftover.names.add((choice.taxonomy && byTaxonomy.get(choice.taxonomy)?.label.en) || (read.attributes.find((each) => each.key === choice.key)?.name ?? choice.key))
      }
      for (const [locale, each] of [[SOURCE_LOCALE, variation] as const, ...translated]) if (!isPublic(each)) note('unpublishedInShop', `${what} ${locale}`, stateOf(each))
      if (!open) note('unpublishedInShop', what, `its parent is ${stateOf(read)}`)
      const rowHidden = webshopStatus(row).hidden
      if (hidden === 'ARCHIVED' || rowHidden === 'ARCHIVED') note('unpublishedInShop', what, 'archived in the IMS')
      else if (hidden || rowHidden) note('unpublishedInShop', what, 'a Component in the IMS')
      if (holds.length === 0) holdBack(row.id, 'it has no values')
      if (holds.length === 0) note('noValues', what, counted.length === 0 ? 'the shop gives no value for it' : 'none of its values is written')
      else {
        const key = holds.map((hold) => `${hold.attribute}=${'values' in hold ? hold.values.join() : ''}`).sort().join(' ')
        combinations.set(key, [...(combinations.get(key) ?? []), sku])
      }
      const barcode = barcodeFor(what, variation.gtin, row)
      variants.push({
        sku, name: variation.name, productId: row.id, copies: variantCopies, catalogueVisible: null, barcode, pictures: picturesOf(what, row.id, variation, translated), lists: [], holds,
        publishable: open && isPublic(variation) && !hidden && !rowHidden,
        incompleteFor: [], englishSkipped,
        shownIn: SHOP_LOCALES.filter((locale) => {
          const each = locale === SOURCE_LOCALE ? variation : translated.get(locale)
          const parent = locale === SOURCE_LOCALE ? read : copies.get(locale)
          return open && isPublic(variation) && own.has(locale) && each !== undefined && isPublic(each) && parent !== undefined && isPublic(parent)
        }),
        shown: open && isPublic(variation),
      })
    }
    if (leftover.choices > 0) note('leftoverChoices', subject, `${leftover.choices} choices of its variations are for attributes it does not use for variations, and are ignored: ${[...leftover.names].sort((a, b) => a.localeCompare(b)).join(', ')}`)
    for (const same of combinations.values()) {
      if (same.length < 2) continue
      note('repeatedValues', subject, `${same.join(', ')}: the same values, so none of them gets any`)
      for (const variant of variants.filter((each) => same.includes(each.sku))) {
        variant.holds = []
        holdBack(variant.productId, 'it has the same values as another variant')
      }
    }
    for (const row of state.products.filter((each) => each.parentId === stored.id && !seen.has(each.sku.trim()) && webshopStatus(each).hidden !== 'ARCHIVED')) {
      note('noValues', named(row.sku, row.name), 'the shop has no such variation')
    }

    const refused = new Set<string>()
    const holds = holdingsOf(subject, member, refused)
    leaveWithParent(stored.id, refused, variants)

    families.push({
      sku: stored.sku, name: read.name, productId: stored.id, inShop: true, copies: intents,
      catalogueVisible: read.visibility !== 'hidden',
      barcode: barcodeFor(subject, read.gtin, stored),
      pictures: picturesOf(subject, stored.id, read, copies),
      lists: read.attributes.map((attribute) => attribute.taxonomy ?? `own:${codeOf(attribute.name)}`),
      ...(brand === null ? { brand: null } : brand && !brand.skip ? { brand: brand.key } : {}),
      ...(productTags.every((tag) => tag && !tag.skip) ? { tags: productTags.map((tag) => tag!.key) } : {}),
      ...(wholeCategories ? { categories: { keys: categoryKeys, primary } } : {}),
      holds,
      keeps: [],
      publishable: open && !hidden,
      incompleteFor: [],
      shownIn,
      shown: open,
      englishSkipped: !intents.some((intent) => intent.locale === SOURCE_LOCALE),
      variants,
    })
  }

  for (const { parent, result, variants } of mapped) {
    const subject = named(parent.sku, parent.name)
    const codes = new Map(result.attributes.map((attribute) => [attribute.code, attribute]))
    /** The option's attribute and value as the intents name them. */
    const holding = (attribute: string, values: string[]): Holding | null => {
      const option = codes.get(attribute)!
      const intent = attributeOfKey.get(`own:${codeOf(option.label)}`)
      const keys = values.map((code) => codeOf(option.values.find((value) => value.code === code)!.label))
      if (!intent || intent.skip || keys.some((key) => !intent.values.get(key) || intent.values.get(key)!.skip)) {
        note('notAssigned', subject, `attribute ${option.label}: not every value of it can be imported`)
        refused.add(`own:${codeOf(option.label)}`)
        return null
      }
      return { attribute: intent.key, values: keys }
    }
    for (const { sku, readings } of result.ambiguous) {
      note('ambiguousNames', `${sku} (of ${parent.sku})`, `reads, or may read, as ${readings.map((reading) => reading.map(({ attribute, value }) => `${codes.get(attribute)!.label} ${value}`).join(' + ')).join(' or ')}`)
    }
    for (const sku of result.repeated) note('repeatedValues', subject, sku)
    const refused = new Set<string>()
    const items = result.variants.map((variant): ItemIntent => {
      const row = variants.find((each) => each.sku === variant.sku)!
      if (!variant.values) note('noValues', named(row.sku, row.name), result.repeated.includes(row.sku) ? 'another variant reads as the same values' : result.ambiguous.some((each) => each.sku === row.sku) ? 'its name has more than one reading' : 'its name is no combination of the options')
      return { sku: row.sku, name: row.name, productId: row.id, copies: [], catalogueVisible: null, barcode: null, pictures: [], lists: [], publishable: false, incompleteFor: [], englishSkipped: false, shownIn: [], shown: false, holds: (variant.values ?? []).flatMap(({ attribute, value }) => holding(attribute, [value]) ?? []) }
    })
    const holds = result.attributes.flatMap((attribute) => holding(attribute.code, attribute.values.map((value) => value.code)) ?? [])
    leaveWithParent(parent.id, refused, items)
    families.push({
      sku: parent.sku, name: parent.name, productId: parent.id, inShop: false, copies: [], catalogueVisible: null, barcode: null, pictures: [], lists: [], publishable: false, incompleteFor: [], englishSkipped: false, shownIn: [], shown: false,
      holds,
      keeps: [],
      variants: items,
    })
  }
  // A parent cannot drop a value a variant of it still has, and the run changes nothing of a variant it gives no value: such a value stays on the parent, and a person is told (R305).
  for (const family of state.masters.taxonomy === 'woo' ? families : []) {
    const idOf = (hold: Holding) => attributeOfKey.get(hold.attribute)?.storedId
    /** The values the shop gives the parent, of every attribute the run writes or empties. */
    const given = new Map<string, Set<string>>()
    for (const hold of family.holds) {
      const id = idOf(hold)
      if (!id) continue
      const values = given.get(id) ?? new Set<string>()
      if ('values' in hold) for (const value of hold.values) values.add(attributeOfKey.get(hold.attribute)!.values.get(value)?.storedId ?? '')
      given.set(id, values)
    }
    for (const attribute of family.inShop ? attributes : []) {
      if (attribute.taxonomy && !attribute.skip && attribute.storedId && !family.lists.includes(attribute.key) && !given.has(attribute.storedId)) given.set(attribute.storedId, new Set())
    }
    const onParent = state.assignments.get(family.productId) ?? []
    const keeps = new Map<string, { attributeId: string; valueId: string; skus: string[] }>()
    const replaced = new Map(family.variants.map((variant) => [variant.productId, new Set(variant.holds.map(idOf))]))
    for (const { productId, attributeId, valueId, product } of state.childAssignments) {
      if (product.parentId !== family.productId || !valueId || replaced.get(productId)?.has(attributeId) || given.get(attributeId)?.has(valueId) !== false) continue
      if (!state.attributes.find((row) => row.id === attributeId)?.usedForVariations || !onParent.some((row) => row.attributeId === attributeId && row.valueId === valueId)) continue
      const key = `${attributeId}\n${valueId}`
      const kept = keeps.get(key) ?? { attributeId, valueId, skus: [] }
      kept.skus.push(product.sku)
      keeps.set(key, kept)
    }
    if (keeps.size === 0) continue
    family.keeps = [...keeps.values()].map(({ attributeId, valueId }) => ({ attributeId, valueId }))
    const told = [...keeps.values()].map(({ attributeId, valueId, skus }) => {
      const attribute = state.attributes.find((row) => row.id === attributeId)!
      const value = attribute.values.find((row) => row.id === valueId)
      return `${(value?.label as Labels | undefined)?.en ?? value?.code} of ${(attribute.label as Labels).en} (held by ${skus.sort().join(', ')})`
    })
    note('keptForVariants', named(family.sku, family.name), `keeps ${told.sort().join('; ')}: the shop no longer gives it, and the variants that have it get no new value`)
  }
  families.sort((a, b) => a.sku.localeCompare(b.sku))
  const items = families.flatMap((family) => [family, ...family.variants])

  const writable = selectedFamilies(families, options).flatMap((family) => [family, ...family.variants])
  // Whether the shop shows each product (R265). Only while WooCommerce masters the copy, and only from a complete list.
  const visibility: Visibility[] = []
  const withdrawals = { losing: 0, shown: state.shown.length, brake: false }
  /** The mark as it will be after the run. */
  const marked = new Map(state.webshop.map((row) => [row.id, row.shopHiddenSince !== null]))
  if (snapshot.incomplete.length === 0 && state.masters.content === 'woo') {
    const decided = new Map<string, { hidden: boolean; why: string }>()
    const decide = (productId: string, why: string | null) => decided.set(productId, { hidden: why !== null, why: why ?? 'public' })
    for (const { read, stored } of members) {
      const open = isPublic(read) ? null : stateOf(read)
      decide(stored.id, open)
      for (const variation of variationsOf(read)) {
        const row = storedBySku.get(variation.sku?.trim() ?? '')
        if (row && row.parentId === stored.id) decide(row.id, open !== null ? `its parent is ${open}` : isPublic(variation) ? null : stateOf(variation))
      }
    }
    // What was not matched one to one: hidden only where nothing of that SKU is public. The English product decides, as above, and a variation is public only under a public parent.
    const idsOf = (externalId: string) => [externalId, ...(snapshot.products.get(externalId)?.variationExternalIds ?? [])]
    const translations = new Set(snapshot.groups.flatMap((group) => (group.source ? group.copies.flatMap((copy) => idsOf(copy.externalId)) : [])))
    const shownSkus = new Set<string>()
    const underHidden = new Map<string, string>()
    for (const read of snapshot.products.values()) {
      const sku = read.sku?.trim()
      if (!sku || translations.has(read.externalId) || !isPublic(read)) continue
      const parent = read.parentExternalId ? snapshot.products.get(read.parentExternalId) : undefined
      if (parent && !isPublic(parent)) underHidden.set(sku, stateOf(parent))
      else shownSkus.add(sku)
    }
    /** What is judged for a linked post (R276): the English post of its translation group, and of a variation the English variation; where there is none, the post itself. */
    const judged = (linked: WooProductRead) => {
      const postId = linked.parentExternalId ?? linked.externalId
      const source = snapshot.groups.find((group) => group.source?.externalId === postId || group.copies.some((copy) => copy.externalId === postId))?.source
      const post = source ? snapshot.products.get(source.externalId) : undefined
      if (post && linked.parentExternalId === null) return { read: post, parent: undefined, english: true }
      const variation = post && (post.externalId === postId ? linked : variationsOf(post).find((each) => each.sku?.trim() && each.sku.trim() === linked.sku?.trim()))
      if (variation) return { read: variation, parent: post, english: true }
      return { read: linked, parent: linked.parentExternalId ? snapshot.products.get(linked.parentExternalId) : undefined, english: false }
    }
    const whole = !options.onlySkus && options.limit === undefined
    for (const row of state.webshop) {
      if (decided.has(row.id)) continue
      const sku = row.sku.trim()
      if (!shopSkus.has(sku)) {
        const linked = row.externalProductId === null ? undefined : snapshot.products.get(String(row.externalProductId))
        if (linked) {
          // The link says which product it is, so it is judged like any other (R271).
          const { read, parent, english } = judged(linked)
          const why = parent && !isPublic(parent) ? `its parent is ${stateOf(parent)}` : isPublic(read) ? null : stateOf(read)
          const newSku = read.sku?.trim()
          // Public again, under the SKU of another IMS product: which of the two the shop shows is not known, so nothing is changed (R275).
          const other = why === null && newSku ? storedBySku.get(newSku) : undefined
          const post = `the shop product ${linked.externalId}${!english ? ' (it has no English source in the shop, so it is judged itself)' : read.externalId === linked.externalId ? '' : ` (a translation: its English source ${read.externalId} is judged)`}`
          const isMarked = row.shopHiddenSince !== null
          const outcome = other
            ? `, but the IMS product ${named(other.sku, other.name)} has that SKU: nothing is changed, and this one ${isMarked ? 'stays marked as not shown' : 'is not marked as not shown'}`
            : `${why === null ? ', so it is not to be marked as not shown' : ''}${!whole && (why !== null) !== isMarked ? '; a run of part of the shop does not change the mark' : ''}`
          note('skuChanged', named(row.sku, row.name), `${post} now has the SKU ${newSku || '(none)'}, and ${why === null ? 'is public' : why.startsWith('its parent') ? why : `is ${why}`}${outcome}`)
          if (!other) decide(row.id, why)
        } else if (whole) decide(row.id, 'the shop does not have it')
      } else if (!shownSkus.has(sku)) decide(row.id, underHidden.has(sku) ? `its parent is ${underHidden.get(sku)}` : 'nothing of this SKU is public in the shop')
      if (!decided.has(row.id) && row.shopHiddenSince !== null && (whole || shopSkus.has(sku))) note('stillMarked', named(row.sku, row.name), `not shown since ${row.shopHiddenSince.toISOString()}`)
    }
    const rows = new Map([...state.products, ...state.webshop].map((row) => [row.id, row]))
    const chosen = new Set(writable.map((item) => item.productId))
    for (const [productId, { hidden, why }] of decided) {
      const row = rows.get(productId)!
      if (hidden === (row.shopHiddenSince !== null) || (!whole && !chosen.has(productId))) continue
      const subject = named(row.sku, row.name)
      note(!hidden ? 'returned' : state.published.has(productId) ? 'withdrawn' : 'neverPublic', subject, why)
      visibility.push({ productId, subject, hidden })
      marked.set(productId, hidden)
    }
    const hide = new Set(visibility.filter((each) => each.hidden).map((each) => each.productId))
    withdrawals.losing = state.shown.filter((row) => hide.has(row.id) || (row.parentId !== null && hide.has(row.parentId))).length
    withdrawals.brake = withdrawalBrake(withdrawals.losing, withdrawals.shown)
  }

  // Slugs are judged as they will be after the run (M6), and only of what this run writes: one that its holder gives up in the same run is free. apply.ts moves those together.
  const slugKey = (locale: string, slug: string) => `${locale}\n${slug}`
  const holder = new Map(state.slugs.map((row) => [slugKey(row.locale, row.slug), row.productId]))
  const current = new Map(state.slugs.map((row) => [`${row.productId}\n${row.locale}`, row.slug]))
  const byProduct = new Map(writable.map((item) => [item.productId, item]))
  const everyItem = new Map(items.map((item) => [item.productId, item]))
  /** A translation that is there stays as it is while the English text is not taken: nothing of it is written. */
  const writes = (item: ItemIntent, copy: CopyIntent) => !(copy.locale !== SOURCE_LOCALE && item.englishSkipped && current.has(`${item.productId}\n${copy.locale}`))
  const movable = (productId: string, locale: ShopLocale) => {
    const held = state.copies.get(productId)?.find((copy) => copy.locale === locale)
    return held !== undefined && !held.editedHere && state.masters[groupOfField('slug', locale)!] === 'woo'
  }
  // A variant has no page address of its own in the shop, so products have first right to a slug (R293): where one is wanted or kept by another, a variant takes it with its SKU behind it.
  const variantIds = new Set(families.flatMap((family) => family.variants.map((variant) => variant.productId)))
  const productsFirst = [...writable.filter((item) => !variantIds.has(item.productId)), ...writable.filter((item) => variantIds.has(item.productId))]
  const wantedSlugs = new Set<string>()
  // The slugs of every product of the shop count (R302): also of those a run of a part does not write, and of those the IMS does not have.
  for (const item of items.filter((each) => !variantIds.has(each.productId))) for (const copy of item.copies) wantedSlugs.add(slugKey(copy.locale, copy.fields.slug))
  for (const group of snapshot.groups) {
    for (const { externalId, locale } of [...(group.source ? [{ externalId: group.source.externalId, locale: SOURCE_LOCALE as ShopLocale }] : []), ...group.copies]) {
      const slug = slugFrom(snapshot.products.get(externalId)?.slug ?? '')
      if (slug) wantedSlugs.add(slugKey(locale as ShopLocale, slug))
    }
  }
  /** The copies the shop has under another slug. The slugs of one product move together, each with its text (apply.ts), or none of them does. */
  const renamed = (item: ItemIntent) => item.copies.filter((copy) => {
    const from = current.get(`${item.productId}\n${copy.locale}`)
    return from !== undefined && from !== copy.fields.slug && writes(item, copy) && state.masters[groupOfField('slug', copy.locale)!] === 'woo'
  })
  // Where a person's copy holds one move, nothing that has to move with it moves: neither the product's other slugs nor those of the products it exchanges slugs with.
  const stuck = new Set<string>()
  const trades = joined()
  for (const item of writable) {
    for (const copy of renamed(item)) {
      trades.together(item.productId, item.productId)
      const by = holder.get(slugKey(copy.locale, copy.fields.slug))
      const other = by === undefined || by === item.productId ? undefined : byProduct.get(by)
      if (other && renamed(other).some((each) => each.locale === copy.locale)) trades.together(item.productId, other.productId)
    }
  }
  for (const group of new Set(trades.groups.values())) {
    const locked = [...group].some((productId) => renamed(byProduct.get(productId)!).some((copy) => state.copies.get(productId)?.some((held) => held.locale === copy.locale && held.editedHere)))
    if (locked) for (const productId of group) stuck.add(productId)
  }
  const keptByAnother = (productId: string, locale: ShopLocale, slug: string) => {
    const by = holder.get(slugKey(locale, slug))
    if (by === undefined || by === productId) return false
    if (stuck.has(by)) return true
    const other = byProduct.get(by)
    const next = other?.copies.find((each) => each.locale === locale)
    return !(next && writes(other!, next) && next.fields.slug !== current.get(`${by}\n${locale}`) && movable(by, locale))
  }
  for (const item of productsFirst) {
    for (const copy of item.copies.filter((each) => writes(item, each))) {
      const { slug } = copy.fields
      const tail = slugFrom(item.sku)
      if (variantIds.has(item.productId) && tail) {
        const own = `${slug.slice(0, Math.max(0, 199 - tail.length)).replace(/-+$/, '')}-${tail}`.slice(0, 200)
        const now = current.get(`${item.productId}\n${copy.locale}`)
        // Once stored it stays, also when the other has let go of the address: nothing is written for that.
        const taken = now === own || ((now === undefined || movable(item.productId, copy.locale)) && (wantedSlugs.has(slugKey(copy.locale, slug)) || keptByAnother(item.productId, copy.locale, slug)))
        if (taken) {
          note('slugChanged', `${named(item.sku, copy.fields.name)} ${copy.locale}`, `${slug} is written ${own}: a variant gives way to another's address`)
          copy.fields = { ...copy.fields, slug: own }
        }
      }
      wantedSlugs.add(slugKey(copy.locale, copy.fields.slug))
    }
  }
  // A copy a person has edited in the IMS is not moved, and nothing that has to move with it (R272): judged here as apply.ts judges it, so that the plan names the cause.
  const held = new Set<string>()
  const renames = new Map(writable.map((item) => [item.productId, renamed(item)]))
  const exchange = joined()
  for (const item of writable) {
    for (const copy of renames.get(item.productId)!) {
      exchange.together(item.productId, item.productId)
      const by = holder.get(slugKey(copy.locale, copy.fields.slug))
      if (by !== undefined && by !== item.productId && renames.get(by)?.some((each) => each.locale === copy.locale)) exchange.together(item.productId, by)
    }
  }
  for (const group of new Set(exchange.groups.values())) {
    const causes: { key: string; subject: string; detail: string }[] = []
    const waiting: { key: string; told: string }[] = []
    for (const productId of group) {
      const item = byProduct.get(productId)!
      const subject = named(item.sku, item.name)
      const moves = renames.get(productId)!
      for (const copy of moves) {
        const key = `${productId}\n${copy.locale}`
        const from = current.get(key)!
        waiting.push({ key, told: `${subject} ${copy.locale} ${from} to ${copy.fields.slug}` })
        if (state.copies.get(productId)?.some((each) => each.locale === copy.locale && each.editedHere)) {
          causes.push({ key, subject: `${subject} ${copy.locale}`, detail: `a person has edited this copy in the IMS: its slug is ${from}, the shop's is ${copy.fields.slug}` })
        }
      }
      // Where the English text stays, the translations that are there stay with it.
      if (!moves.some((copy) => copy.locale === SOURCE_LOCALE)) continue
      for (const copy of item.copies.filter((each) => !moves.includes(each) && current.has(`${productId}\n${each.locale}`))) waiting.push({ key: `${productId}\n${copy.locale}`, told: `${subject} ${copy.locale} (its text)` })
    }
    if (causes.length === 0) continue
    // Nor is such a product published for the first time: the address would be one the shop no longer uses (R274).
    for (const productId of group) {
      for (const copy of renames.get(productId)!) {
        held.add(`${productId}\n${copy.locale}`)
        holdBack(productId, `the ${copy.locale} copy is held by a person's edit`)
      }
    }
    for (const cause of causes) {
      const others = waiting.filter((each) => each.key !== cause.key).map((each) => each.told)
      note('heldByLock', cause.subject, `${cause.detail}${others.length > 0 ? `; waiting for it: ${others.join(', ')}` : ''}`)
    }
  }
  const isHeld = (productId: string, locale: ShopLocale) => held.has(`${productId}\n${locale}`)
  /** The copies that give up a slug in this run. */
  const changes = (item: ItemIntent) => renamed(item).filter((copy) => !isHeld(item.productId, copy.locale))
  const rowOf = new Map(state.webshop.map((row) => [row.id, row]))
  /** Who has the slug, and why that one is not shown where it is not (R268). */
  const holderOf = (productId: string) => {
    const row = rowOf.get(productId)
    if (!row) return ''
    const why = notShownBecause({ lifecycleStatus: row.lifecycleStatus, ownLifecycleStatus: row.ownLifecycleStatus, shopHidden: marked.get(row.id)!, hiddenByPerson: row.hiddenByPersonAt !== null, parent: row.parent && { lifecycleStatus: row.parent.lifecycleStatus, ownLifecycleStatus: row.parent.ownLifecycleStatus, shopHidden: marked.get(row.parentId!) ?? row.parent.shopHiddenSince !== null, hiddenByPerson: row.parent.hiddenByPersonAt !== null } })
    return `: held by ${row.sku} (${row.name})${why ? `, which is not shown (${why})` : ''}${byProduct.has(productId) || !everyItem.has(productId) ? '' : ', which this run does not import'}`
  }
  const drop = (item: ItemIntent, copy: CopyIntent, why: string) => {
    note('slugTaken', `${named(item.sku, copy.fields.name)} ${copy.locale}`, `${copy.fields.slug}${why}`)
    holdBack(item.productId, `the ${copy.locale} copy is not saved (its slug is taken)`)
    item.copies.splice(item.copies.indexOf(copy), 1)
    if (copy.locale === SOURCE_LOCALE) item.englishSkipped = true
  }
  const refuseSlug = (item: ItemIntent, copy: CopyIntent, why: string) => {
    const moves = changes(item)
    const others = moves.includes(copy) ? moves.filter((each) => each !== copy) : []
    drop(item, copy, why)
    for (const other of others) drop(item, other, `: not moved, because the ${copy.locale} slug of the product cannot move`)
  }
  const claimed = new Map<string, string>()
  // A variant's copy that already holds the slug and cannot be moved keeps it.
  for (const item of writable.filter((each) => variantIds.has(each.productId))) {
    for (const copy of item.copies) {
      if (current.get(`${item.productId}\n${copy.locale}`) === copy.fields.slug && !movable(item.productId, copy.locale)) claimed.set(slugKey(copy.locale, copy.fields.slug), item.productId)
    }
  }
  for (const item of productsFirst) {
    for (const copy of [...item.copies]) {
      if (!item.copies.includes(copy) || isHeld(item.productId, copy.locale)) continue
      const key = slugKey(copy.locale, copy.fields.slug)
      const first = claimed.get(key) ?? item.productId
      if (first !== item.productId) refuseSlug(item, copy, holderOf(holder.get(key) ?? first))
      else claimed.set(key, item.productId)
    }
  }
  for (let settled = false; !settled;) {
    settled = true
    for (const item of writable) {
      for (const copy of [...item.copies]) {
        const by = holder.get(slugKey(copy.locale, copy.fields.slug))
        if (!item.copies.includes(copy) || isHeld(item.productId, copy.locale) || by === undefined || by === item.productId) continue
        const other = byProduct.get(by)
        const next = other?.copies.find((each) => each.locale === copy.locale)
        if (next && writes(other!, next) && next.fields.slug !== current.get(`${by}\n${copy.locale}`) && movable(by, copy.locale) && !isHeld(by, copy.locale)) continue
        refuseSlug(item, copy, holderOf(by))
        settled = false
      }
    }
  }
  // What has to be written together: every language of a product, and each product with the one that takes a slug it gives up.
  const { groups, together } = joined()
  const moving = new Map<string, SlugMove[]>()
  for (const item of writable) {
    for (const copy of changes(item)) {
      const from = current.get(`${item.productId}\n${copy.locale}`)!
      moving.set(item.productId, [...(moving.get(item.productId) ?? []), { productId: item.productId, locale: copy.locale, from, to: copy.fields.slug, subject: named(item.sku, item.name) }])
      together(item.productId, item.productId)
    }
  }
  for (const item of writable) {
    for (const copy of item.copies) {
      const by = holder.get(slugKey(copy.locale, copy.fields.slug))
      if (by !== undefined && by !== item.productId && moving.has(item.productId)) together(item.productId, by)
    }
  }
  const slugMoves = [...new Set(groups.values())].map((group) => [...group].flatMap((productId) => moving.get(productId) ?? [])).filter((moves) => moves.length > 0)

  // Left with a temporary slug by a run that was stopped.
  for (const row of state.temporarySlugs) note('temporarySlugs', `${named(row.product.sku, row.product.name)} ${row.locale}`, row.slug)

  for (const item of items) item.incompleteFor = [...(incompleteFor.get(item.productId) ?? [])]

  // A publication is made once: what the shop has moved since, also after a person's copy held it, is listed until it is published again.
  for (const item of writable) {
    const published = state.publishedSlugs.get(item.productId)
    for (const copy of item.copies) {
      const slug = published?.[copy.locale]?.slug
      if (slug && slug !== copy.fields.slug && state.masters[groupOfField('slug', copy.locale)!] === 'woo') note('publishedBehind', `${named(item.sku, item.name)} ${copy.locale}`, `published at ${slug}, the shop has ${copy.fields.slug}`)
    }
  }

  // What the IMS holds and the shop no longer has stays (M5, M21).
  for (const family of families.filter((each) => each.inShop)) {
    for (const item of [family, ...family.variants]) {
      const subject = named(item.sku, item.name)
      const media = (state.media.get(item.productId) ?? []).filter((row) => row.sourceUrl !== null && !item.pictures.some((picture) => picture.url === row.sourceUrl || row.sourceAliases.includes(picture.url)))
      for (const row of media) note('keptNotInShop', subject, `picture ${file(row.sourceUrl!)}`)
      // Pictures in another order than the shop's: the order stored stays.
      const places = item.pictures.flatMap((picture) => state.media.get(item.productId)?.find((row) => row.sourceUrl === picture.url || row.sourceAliases.includes(picture.url))?.position ?? [])
      if (places.some((place, index) => index > 0 && place < places[index - 1]!)) note('keptNotInShop', subject, 'the order of the pictures is not the shop\'s')
      for (const attributeId of new Set((state.assignments.get(item.productId) ?? []).map((row) => row.attributeId))) {
        if (item.holds.some((hold) => attributes.find((attribute) => attribute.key === hold.attribute)?.storedId === attributeId)) continue
        const intent = attributes.find((attribute) => attribute.storedId === attributeId)
        const stored = state.attributes.find((row) => row.id === attributeId)
        // One the shop still lists is named elsewhere; a shop attribute a parent no longer lists is emptied.
        if (item.lists.includes(intent?.key ?? '') || item.lists.includes(`own:${stored?.code}`) || (item === family && intent?.taxonomy)) continue
        note('keptNotInShop', subject, `value of ${(stored?.label as Labels | undefined)?.en ?? attributeId}`)
      }
      if (item === family) continue
      for (const copy of state.copies.get(item.productId) ?? []) if (!item.copies.some((each) => each.locale === copy.locale)) note('keptNotInShop', subject, `its own ${copy.locale} copy`)
    }
  }

  const intents: ImportIntents = { brands, tags, categories, attributes, families, slugMoves, held: [...held], visibility }
  const imsGroups = [...new Set(Object.entries(state.masters).filter(([, master]) => master === 'ims').map(([group]) => group as ProductMasterGroup))]
  const confirmationNeeded = state.onceIms.filter((group) => state.masters[group] === 'woo')
  differences(intents, state, new Set([...imsGroups, ...state.onceIms]), note)

  const inShop = families.filter((family) => family.inShop)
  const translationPosts = new Set(snapshot.groups.flatMap((group) => group.copies.flatMap((copy) => [copy.externalId, ...(snapshot.products.get(copy.externalId)?.variationExternalIds ?? [])])))
  const plan: ImportPlan = {
    complete: snapshot.incomplete.length === 0,
    incomplete: snapshot.incomplete,
    products: inShop.length,
    variants: inShop.reduce((count, family) => count + family.variants.length, 0),
    copies: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, inShop.filter((family) => family.copies.some((copy) => copy.locale === locale)).length])) as Record<ShopLocale, number>,
    orphans,
    missingLocales: members.flatMap((member) => {
      const locales = SHOP_LOCALES.filter((locale) => locale !== SOURCE_LOCALE && !member.copies.has(locale))
      return locales.length > 0 ? [{ productId: member.stored.id, sku: member.stored.sku, name: member.read.name, locales }] : []
    }),
    media: new Set(items.flatMap((item) => item.pictures.map((picture) => picture.url))).size,
    brands: brands.filter((brand) => !brand.skip).length,
    tags: tags.filter((tag) => !tag.skip).length,
    categories: categories.length,
    attributes: attributes.filter((attribute) => !attribute.skip).length,
    values: attributes.reduce((count, attribute) => count + (attribute.skip ? 0 : [...attribute.values.values()].filter((value) => !value.skip).length), 0),
    imsGroups,
    confirmationNeeded,
    lockedUnknownOrigin: items.flatMap((item) => item.copies).filter((copy) => copy.unknownOrigin).length,
    withdrawals,
    linksToTranslations: state.shopIds.filter((id) => translationPosts.has(id)).length,
    findings,
  }
  return { plan, intents }
}

/** For the groups the IMS masters or once mastered: every stored row that the shop says differently. */
function differences(intents: ImportIntents, state: ImportState, watched: ReadonlySet<ProductMasterGroup>, note: (list: PlanList, subject: string, detail: string) => void) {
  if (watched.size === 0) return
  const differs = (group: ProductMasterGroup, subject: string, what: string) => { if (watched.has(group)) note('imsDifferences', subject, `${group}: ${what}`) }
  const language = (locale: ShopLocale, english: ProductMasterGroup): ProductMasterGroup => (locale === SOURCE_LOCALE ? english : 'translations')
  const ids = (rows: readonly (string | null | undefined)[]) => rows.map((row) => row ?? 'new').sort().join()

  const other = (held: unknown, next: unknown) => canonicalJson(held ?? null) !== canonicalJson(next ?? null)
  for (const [kind, list, rows] of [['brand', intents.brands, state.brands], ['tag', intents.tags, state.tags]] as const) {
    for (const intent of list) {
      if (intent.skip) continue
      const row = rows.find((each) => each.id === intent.storedId)
      if (!row) { differs('taxonomy', `${kind} ${intent.name}`, 'new'); continue }
      if (row.name !== intent.name) differs('taxonomy', `${kind} ${row.name}`, `name ${intent.name}`)
      for (const [locale, copy] of Object.entries(intent.copy) as [ShopLocale, NonNullable<TermIntent['copy'][ShopLocale]>][]) {
        const held = (row.copy as TermCopy)[locale]
        if (!held) differs(language(locale, 'taxonomy'), `${kind} ${row.name}`, `${locale} page: new`)
        else if (other(held.slug, copy.slug) || other(held.description, copy.description) || other(held.name, copy.name) || other(held.seo, copy.seo)) differs(language(locale, 'taxonomy'), `${kind} ${row.name}`, `${locale} page`)
      }
    }
  }
  for (const category of intents.categories) {
    if (category.storedId === null) differs('taxonomy', `category ${category.name}`, 'new')
    for (const text of category.texts) {
      const held = state.categoryCopies.find((copy) => copy.categoryId === category.storedId && copy.locale === text.locale)
      if (!held) differs(language(text.locale, 'taxonomy'), `category ${category.name}`, `${text.locale} page: new`)
      else if (held.name !== text.name || held.slug !== text.slug || other(held.description, text.description) || other(held.seo, text.seo)) differs(language(text.locale, 'taxonomy'), `category ${category.name}`, `${text.locale} page`)
    }
  }
  for (const attribute of intents.attributes) {
    if (attribute.skip) continue
    const row = state.attributes.find((each) => each.id === attribute.storedId)
    if (!row) { differs('taxonomy', `attribute ${attribute.label.en}`, 'new'); continue }
    if (!attribute.taxonomy) continue
    const name = (row.label as Labels).en
    for (const locale of SHOP_LOCALES) if (attribute.label[locale] && (row.label as Labels)[locale] !== attribute.label[locale]) differs(language(locale, 'taxonomy'), `attribute ${name}`, `label ${locale}`)
    if (row.position !== attribute.position) differs('taxonomy', `attribute ${name}`, 'position')
    if (row.swatchKind !== attribute.swatchKind) differs('taxonomy', `attribute ${name}`, 'swatch kind')
    if (row.usedForVariations !== attribute.usedForVariations) differs('taxonomy', `attribute ${name}`, 'use for variations')
    for (const value of attribute.values.values()) {
      if (value.skip) continue
      const held = row.values.find((each) => each.id === value.storedId)
      if (!held) { differs('taxonomy', `value ${value.label.en} of ${name}`, 'new'); continue }
      const what = `value ${(held.label as Labels).en} of ${name}`
      for (const locale of SHOP_LOCALES) if (value.label[locale] && (held.label as Labels)[locale] !== value.label[locale]) differs(language(locale, 'taxonomy'), what, `label ${locale}`)
      if (held.swatchHex !== value.swatchHex) differs('taxonomy', what, 'swatch')
      if (held.position !== value.position) differs('taxonomy', what, 'position')
    }
  }

  const brandId = new Map(intents.brands.map((brand) => [brand.key, brand.storedId]))
  const tagId = new Map(intents.tags.map((tag) => [tag.key, tag.storedId]))
  const categoryId = new Map(intents.categories.map((category) => [category.key, category.storedId]))
  const attributeByKey = new Map(intents.attributes.map((attribute) => [attribute.key, attribute]))
  const stored = new Map(state.products.map((row) => [row.id, row]))
  for (const item of intents.families.flatMap((family) => [family, ...family.variants])) {
    const row = stored.get(item.productId)!
    const subject = named(item.sku, item.name)
    for (const copy of item.copies) {
      const held = state.copies.get(item.productId)?.find((each) => each.locale === copy.locale)
      if (!held) { differs(copy.locale === SOURCE_LOCALE ? 'content' : 'translations', `${subject} ${copy.locale}`, 'new copy'); continue }
      for (const field of changedFields(fieldsOf(held), copy.fields)) differs(groupOfField(field, copy.locale)!, `${subject} ${copy.locale}`, field)
    }
    if (item.barcode !== null) differs('identifiers', subject, `barcode set to ${item.barcode}`)
    if (item.catalogueVisible !== null && row.catalogueVisible !== item.catalogueVisible) differs('content', subject, 'catalogueVisible')
    if (item.brand !== undefined && row.brandId !== (item.brand === null ? null : (brandId.get(item.brand) ?? 'new'))) differs('taxonomy', subject, 'brand')
    if (item.tags && ids((state.tagLinks.get(row.id) ?? []).map((link) => link.tagId)) !== ids([...new Set(item.tags)].map((key) => tagId.get(key)))) differs('taxonomy', subject, 'tags')
    if (item.categories && item.categories.keys.length > 0) {
      if (ids((state.categoryLinks.get(row.id) ?? []).map((link) => link.categoryId)) !== ids(item.categories.keys.map((key) => categoryId.get(key)))) differs('taxonomy', subject, 'categories')
      if (row.categoryId !== categoryId.get(item.categories.primary!)) differs('taxonomy', subject, 'primary category')
    }
    for (const hold of item.holds) {
      const attribute = attributeByKey.get(hold.attribute)!
      const rows = (state.assignments.get(row.id) ?? []).filter((each) => each.attributeId === attribute.storedId)
      if (rows.length === 0) { differs('taxonomy', subject, `attribute ${attribute.label.en}: nothing is stored`); continue }
      const same = 'values' in hold
        ? ids(rows.map((each) => each.valueId)) === ids(hold.values.map((key) => attribute.values.get(key)!.storedId))
        : SHOP_LOCALES.every((locale) => (rows[0]!.text as Labels | null)?.[locale] === hold.text[locale])
      if (!same) differs('taxonomy', subject, `attribute ${attribute.label.en}`)
    }
    for (const attribute of intents.attributes) {
      if (!attribute.taxonomy || !('inShop' in item) || !item.inShop || item.lists.includes(attribute.key) || item.holds.some((hold) => hold.attribute === attribute.key)) continue
      if ((state.assignments.get(row.id) ?? []).some((each) => each.attributeId === attribute.storedId)) differs('taxonomy', subject, `attribute ${attribute.label.en} is emptied`)
    }
    for (const picture of item.pictures) {
      const held = state.media.get(row.id)?.find((each) => each.sourceUrl === picture.url || each.sourceAliases.includes(picture.url))
      if (!held) { differs('media', subject, `picture ${picture.file}`); continue }
      for (const locale of SHOP_LOCALES) if (picture.alt[locale] && (held.alt as Labels)[locale] !== picture.alt[locale]) differs(language(locale, 'media'), subject, `alt text ${locale} of ${picture.file}`)
    }
  }
}
