import { Prisma, type ProductCopy, type ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { webshopStatus, type ProductStatuses } from '@/lib/products/lifecycle'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '../groups'
import { getProductMasterMap } from '../settings'
import { mastersIn } from '../taxonomy/common'
import { sanitiseDescriptionHtml } from './sanitise'
import { SHOWN_TO_PUBLIC } from './shown'
import { fieldsOf, isTemporarySlug, lockProductRow } from './service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type CopyRefusal, type CopyResult, type LocaleTexts, type NotShown, type PublishedMedia, type PublishedProduct, type ShopLocale } from './types'

/**
 * PUBLISHING: the approved copies and the product's webshop facts, frozen as the next `product_publications` row. A row is never changed afterwards; the webshop shows the newest one. A
 * language whose copy is not APPROVED keeps what the previous publication held for it. A publish that would hold what the newest one already holds writes nothing.
 */

export const LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

/** The groups whose fields a publication holds: the import publishes only while WooCommerce masters all of them. */
export const PUBLISHED_GROUPS: readonly ProductMasterGroup[] = ['content', 'seo', 'translations', 'media', 'taxonomy']

/**
 * WHAT WOULD BE PUBLISHED NOW, the one function for it: publishing writes it, and "is anything waiting" (publicationDifferences) compares its hash with the newest publication's. It takes every
 * approved copy, carries over what the newest publication holds of a language without one, and reads the pictures, downloads and webshop facts as they stand. In bulk: the number of
 * queries does not grow with the number of products.
 */
type Inputs = {
  product: { id: string; sku: string; name: string; catalogueVisible: boolean; discontinuedRule: string | null; successorProductId: string | null; brandId: string | null; categoryId: string | null; lifecycleStatus: ProductLifecycleStatus; ownLifecycleStatus: ProductLifecycleStatus | null; hiddenByPersonAt: Date | null; shopHiddenSince: Date | null; parent: ParentState | null; categoryLinks: { categoryId: string }[]; tagLinks: { tagId: string }[] }
  copies: ProductCopy[]
  latest: { version: number; snapshot: PublishedProduct; snapshotHash: string } | null
  media: { id: string; kind: string; storageKey: string; mime: string; bytes: number; width: number | null; height: number | null; alt: Prisma.JsonValue; title: Prisma.JsonValue }[]
  attributes: PublishedProduct['attributes']
}
type ParentState = ProductStatuses & { hiddenByPersonAt: Date | null; shopHiddenSince: Date | null }

async function inputsOf(tx: Prisma.TransactionClient, productIds: readonly string[]): Promise<Map<string, Inputs>> {
  const ids = [...productIds]
  const where = { productId: { in: ids } }
  const products = await tx.product.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, sku: true, name: true, catalogueVisible: true, discontinuedRule: true, successorProductId: true, brandId: true, categoryId: true, lifecycleStatus: true, ownLifecycleStatus: true, hiddenByPersonAt: true, shopHiddenSince: true,
      parent: { select: { lifecycleStatus: true, ownLifecycleStatus: true, hiddenByPersonAt: true, shopHiddenSince: true } },
      categoryLinks: { select: { categoryId: true } }, tagLinks: { select: { tagId: true } },
    },
  })
  const result = new Map<string, Inputs>(products.map((product) => [product.id, { product, copies: [], latest: null, media: [], attributes: [] }]))
  for (const copy of await tx.productCopy.findMany({ where })) result.get(copy.productId)!.copies.push(copy)
  const media = await tx.productMedia.findMany({ where, orderBy: [{ kind: 'desc' }, { position: 'asc' }, { id: 'asc' }], select: { id: true, productId: true, kind: true, storageKey: true, mime: true, bytes: true, width: true, height: true, alt: true, title: true } })
  for (const { productId, ...row } of media) result.get(productId)!.media.push(row)
  // In a fixed order (position, then id) so that an unchanged product reads the same every time.
  const rows = await tx.productAttributeAssignment.findMany({
    where,
    orderBy: [{ attribute: { position: 'asc' } }, { attributeId: 'asc' }, { value: { position: 'asc' } }, { valueId: 'asc' }],
    select: { productId: true, attributeId: true, valueId: true, text: true, number: true, yesNo: true, linkedProductId: true },
  })
  for (const { productId, ...row } of rows) result.get(productId)!.attributes.push({ ...row, text: row.text as PublishedProduct['attributes'][number]['text'], number: row.number?.toFixed() ?? null })
  const latest = await tx.$queryRaw<{ productId: string; version: number; snapshot: PublishedProduct; snapshotHash: string }[]>`
    SELECT DISTINCT ON ("productId") "productId", "version", "snapshot", "snapshotHash" FROM "product_publications" WHERE "productId" = ANY(${ids}) ORDER BY "productId", "version" DESC`
  for (const { productId, ...row } of latest) result.get(productId)!.latest = row
  return result
}

const textsOf = (value: Prisma.JsonValue): LocaleTexts => Object.fromEntries(SHOP_LOCALES.flatMap((locale) => {
  const text = (value as Record<string, unknown> | null)?.[locale]
  return typeof text === 'string' && text ? [[locale, text]] : []
}))

/** Sanitised again on the way out: stored text is cleaned on every write, and what the public sees does not depend on that alone. */
const published = (fields: CopyFields): CopyFields => ({
  ...fields,
  shortDescription: fields.shortDescription === null ? null : sanitiseDescriptionHtml(fields.shortDescription),
  description: fields.description === null ? null : sanitiseDescriptionHtml(fields.description),
})

/**
 * The content of the next publication, less its version. `without`: languages to leave out although the newest publication holds them (ones the shop no longer shows). The primary category is
 * always among the categories, also for a product that has no links of its own yet.
 */
function contentOf(input: Inputs, without: readonly ShopLocale[] = []): Omit<PublishedProduct, 'version'> {
  const { product, copies, latest, media, attributes } = input
  const locales: PublishedProduct['locales'] = {}
  for (const locale of SHOP_LOCALES) {
    if (without.includes(locale)) continue
    const copy = copies.find((row) => row.locale === locale)
    const fields = copy?.state === 'APPROVED' ? fieldsOf(copy) : latest?.snapshot.locales[locale]
    if (fields) locales[locale] = published(fields)
  }
  const categories = new Set([...product.categoryLinks.map((link) => link.categoryId), ...(product.categoryId ? [product.categoryId] : [])])
  return {
    productId: product.id,
    catalogueVisible: product.catalogueVisible,
    locales,
    media: media.map(({ id, kind, storageKey, mime, bytes, width, height, alt, title }): PublishedMedia => {
      const file = { id, storageKey, mime, bytes, width, height }
      return kind === 'image' ? { ...file, kind: 'image', alt: textsOf(alt) } : { ...file, kind: 'download', title: textsOf(title) }
    }),
    brandId: product.brandId,
    categoryIds: [...categories].sort(),
    primaryCategoryId: product.categoryId,
    tagIds: product.tagLinks.map((link) => link.tagId).sort(),
    attributes,
    // The values the database allows are these three (a check constraint).
    discontinued: product.discontinuedRule ? { rule: product.discontinuedRule as 'keep' | 'redirect' | 'gone', targetProductId: product.successorProductId } : null,
  }
}

const hashOf = (content: Omit<PublishedProduct, 'version'>) => sha256Hex(canonicalJson(content))

/** What of a publication differs from another, by kind. */
function differencesOf(before: Omit<PublishedProduct, 'version'>, next: Omit<PublishedProduct, 'version'>, gone: readonly ShopLocale[]) {
  const differs = (a: unknown, b: unknown) => canonicalJson(a ?? null) !== canonicalJson(b ?? null)
  return {
    /** Languages whose texts differ (also one that would be added). */
    texts: SHOP_LOCALES.filter((locale) => !gone.includes(locale) && differs(before.locales[locale], next.locales[locale])),
    media: differs(before.media, next.media),
    taxonomy: differs([before.brandId, before.categoryIds, before.primaryCategoryId, before.tagIds, before.attributes], [next.brandId, next.categoryIds, next.primaryCategoryId, next.tagIds, next.attributes]),
    product: differs([before.catalogueVisible, before.discontinued], [next.catalogueVisible, next.discontinued]),
  }
}

/**
 * What one publication would be: the version it follows and what it would hold. The screen shows what goes out and gives this back with the click (R295): where it no longer matches, nothing
 * is published.
 */
const tokenOf = (input: Inputs, content: Omit<PublishedProduct, 'version'>) => sha256Hex(canonicalJson([input.latest?.version ?? 0, hashOf(content)]))

/** `new`: not on the page yet. `address`: only the address moves. `kept`: its copy is not approved, and the page keeps what it holds. */
export type PlannedLanguage = { locale: ShopLocale; what: 'new' | 'changed' | 'address' | 'same' | 'kept' }
export type LanguageLeftOut = { locale: ShopLocale; why: 'not_approved' | 'no_text' }
/** What publishing one product would put out now. `changed` false: it holds what the page already holds, so no new version is written. */
export type PublicationPlan = {
  productId: string
  sku: string
  name: string
  first: boolean
  changed: boolean
  token: string
  languages: PlannedLanguage[]
  stayOut: LanguageLeftOut[]
  media: boolean
  taxonomy: boolean
  product: boolean
}

function planOf(input: Inputs): PublicationPlan {
  const { product, latest, copies } = input
  const content = contentOf(input)
  const differences = latest && differencesOf(latest.snapshot, content, [])
  const languages = SHOP_LOCALES.flatMap((locale): PlannedLanguage[] => {
    const next = content.locales[locale]
    if (!next) return []
    const before = latest?.snapshot.locales[locale]
    if (!before) return [{ locale, what: 'new' }]
    if (canonicalJson(before) !== canonicalJson(next)) return [{ locale, what: canonicalJson({ ...before, slug: '' }) === canonicalJson({ ...next, slug: '' }) ? 'address' : 'changed' }]
    return [{ locale, what: copies.find((copy) => copy.locale === locale)?.state === 'APPROVED' ? 'same' : 'kept' }]
  })
  return {
    productId: product.id,
    sku: product.sku,
    name: product.name,
    first: !latest,
    changed: latest?.snapshotHash !== hashOf(content),
    token: tokenOf(input, content),
    languages,
    stayOut: SHOP_LOCALES.filter((locale) => !content.locales[locale]).map((locale) => ({ locale, why: copies.some((copy) => copy.locale === locale) ? 'not_approved' : 'no_text' })),
    media: differences?.media ?? false,
    taxonomy: differences?.taxonomy ?? false,
    product: differences?.product ?? false,
  }
}

/** What publishing these products would put out, read in one snapshot. Writes nothing. Addresses are judged by the publication itself. */
export async function planPublication(productIds: readonly string[]): Promise<CopyResult<PublicationPlan[]>> {
  const masters = await getProductMasterMap()
  if (PRODUCT_MASTER_GROUPS.every((group) => masters[group] === 'woo')) return masteredByWoo
  const ids = [...new Set(productIds)].sort()
  if (ids.length === 0) return { ok: false, code: 'invalid', message: 'No product was named.' }
  if (ids.length > MAX_TOGETHER) return { ok: false, code: 'invalid', message: `At most ${MAX_TOGETHER} products are published at once.` }
  const inputs = await db.$transaction((tx) => inputsOf(tx, ids), { isolationLevel: 'RepeatableRead', timeout: 60_000 })
  const plans: PublicationPlan[] = []
  for (const productId of ids) {
    const input = inputs.get(productId)
    if (!input) return { ok: false, code: 'not_found', productId, message: 'There is no such product.' }
    const source = input.copies.find((copy) => copy.locale === SOURCE_LOCALE)
    const named = ids.length > 1 ? ` (${input.product.sku})` : ''
    if (source?.state !== 'APPROVED') return { ok: false, code: 'invalid', productId, message: source ? `The English copy${named} is not approved.` : `There is no English copy${named}.` }
    const component = componentRefusal(input)
    if (component) return { ok: false, code: 'invalid', productId, message: component }
    plans.push(planOf(input))
  }
  return { ok: true, value: plans }
}

/** A Component gets no publication: the sentence that says so, for the preview and for the click, or nothing. */
function componentRefusal({ product }: Inputs): string | null {
  if (!webshopStatus(product).component) return null
  const whose = product.parent && webshopStatus(product.parent).component ? `the parent of ${product.sku}` : product.sku
  return `Not published: ${whose} is a Component in the IMS, a part that is never sold on its own.`
}

/** How what would be published now differs from the newest publication. */
export type PublicationDifference = {
  version: number
  /** Languages whose texts differ (also one that would be added). */
  texts: ShopLocale[]
  /** Languages the publication holds and the shop no longer shows: only where the caller says so. */
  removed: ShopLocale[]
  /** Pictures and downloads: which there are, their order or their texts. */
  media: boolean
  /** Of `texts`, the languages in which the address is all that differs. */
  slugOnly: ShopLocale[]
  /** Published languages whose working copy is no longer approved: publishing keeps what was published of them. */
  notApproved: ShopLocale[]
  /** Brand, categories, tags or attributes. */
  taxonomy: boolean
  /** Visibility in the catalogue or the discontinued rule. */
  product: boolean
}

/**
 * The published products among these that have something waiting: by the hash of what would be published now. `removed`: the published languages each no longer has in the shop. A product
 * without a publication is not named. About seven queries and, per published product, one snapshot read and one hash, whatever the number of products.
 */
export async function publicationDifferences(productIds: readonly string[], removed: ReadonlyMap<string, readonly ShopLocale[]> = new Map(), within?: Prisma.TransactionClient): Promise<Map<string, PublicationDifference>> {
  if (productIds.length === 0) return new Map()
  const inputs = within ? await inputsOf(within, productIds) : await db.$transaction((tx) => inputsOf(tx, productIds), { isolationLevel: 'RepeatableRead', timeout: 60_000 })
  const result = new Map<string, PublicationDifference>()
  for (const [productId, input] of inputs) {
    const latest = input.latest
    if (!latest) continue
    const gone = SHOP_LOCALES.filter((locale) => removed.get(productId)?.includes(locale) && latest.snapshot.locales[locale])
    const next = contentOf(input, gone)
    const notApproved = SHOP_LOCALES.filter((locale) => !gone.includes(locale) && latest.snapshot.locales[locale] && input.copies.find((copy) => copy.locale === locale)?.state !== 'APPROVED')
    if (hashOf(next) === latest.snapshotHash && notApproved.length === 0) continue
    const differs = (a: unknown, b: unknown) => canonicalJson(a ?? null) !== canonicalJson(b ?? null)
    const before = latest.snapshot
    const { texts, media, taxonomy, product } = differencesOf(before, next, gone)
    result.set(productId, {
      version: latest.version,
      texts,
      slugOnly: texts.filter((locale) => !differs({ ...before.locales[locale], slug: '' }, { ...next.locales[locale], slug: '' })),
      notApproved,
      removed: gone,
      media,
      taxonomy,
      product,
    })
  }
  return result
}

/**
 * Whether an address these languages would be published at is held by the newest publication of a product outside `ownIds` (R267). The products of `ownIds` are published together and are judged
 * against each other by the caller, by what each is about to hold.
 *
 * Race-free without a lock of its own: a publication takes an address from the product's own live copy, under the product's lock, or carries it over from its previous publication, which
 * this check then already sees. Two products cannot hold one live slug at once, so the other one can only have taken it after our copy left it, which needs our lock.
 * Whoever adds a writer of slugs: this holds only with the unique index per language and slug, and while no slug is written without the product's lock.
 */
type Holder = { id: string; sku: string; name: string; slug: string; locale: ShopLocale }
async function addressHolder(tx: Prisma.TransactionClient, ownIds: readonly string[], locales: PublishedProduct['locales']): Promise<Holder | null> {
  for (const locale of SHOP_LOCALES) {
    const slug = locales[locale]?.slug
    if (!slug) continue
    // The language stands in the statement itself (one of four fixed words): only then does the index of that language serve it.
    const rows = await tx.$queryRaw<{ id: string; sku: string; name: string }[]>`
      SELECT p."id", p."sku", p."name" FROM "product_publications" held JOIN "products" p ON p."id" = held."productId"
      WHERE held."productId" <> ALL(${[...ownIds]}) AND held."snapshot" -> 'locales' -> ${Prisma.raw(`'${locale}'`)} ->> 'slug' = ${slug}
        AND NOT EXISTS (SELECT 1 FROM "product_publications" newer WHERE newer."productId" = held."productId" AND newer."version" > held."version")
      LIMIT 1`
    if (rows[0]) return { ...rows[0], slug, locale }
  }
  return null
}

/** The refusal of an address that is held: the holder, whether it is shown and, where not, why (R268). It keeps the address either way, until a person gives it another. */
async function addressTaken(tx: Prisma.TransactionClient, productId: string, holder: Holder): Promise<CopyRefusal> {
  const row = await tx.product.findUniqueOrThrow({ where: { id: holder.id }, select: { ...STATE, parent: { select: STATE } } })
  const notShown = notShownReasons({ ...shownState(row), parent: row.parent && shownState(row.parent) })
  const why = notShown[0]?.why
  return {
    ok: false,
    code: 'address_taken',
    productId,
    message: `Not published: the published page of ${holder.sku} (${holder.name}) has the address ${holder.slug} in ${LOCALE_NAMES[holder.locale]}. ${holder.sku} ${why ? `is not shown (${why}) and keeps the address` : 'is shown'}.`,
    address: { holderId: holder.id, sku: holder.sku, name: holder.name, slug: holder.slug, locale: holder.locale, shown: notShown.length === 0, notShown },
  }
}

/**
 * WHETHER A PRODUCT MAY BE SHOWN TO THE PUBLIC, the one answer for every page that shows one: it has a publication, neither the shop (R265) nor a person (R282) has stopped showing it, and
 * it is not archived; and the same of its parent, which needs no publication.
 */
export { SHOWN_TO_PUBLIC }

export async function isShownToPublic(productId: string): Promise<boolean> {
  return (await db.product.count({ where: { id: productId, ...SHOWN_TO_PUBLIC } })) > 0
}

const STATE = { lifecycleStatus: true, ownLifecycleStatus: true, shopHiddenSince: true, hiddenByPersonAt: true } as const
type Shown = ProductStatuses & { shopHidden: boolean; hiddenByPerson: boolean }
const shownState = (row: ParentState): Shown => ({ lifecycleStatus: row.lifecycleStatus, ownLifecycleStatus: row.ownLifecycleStatus, shopHidden: row.shopHiddenSince !== null, hiddenByPerson: row.hiddenByPersonAt !== null })

/** Every reason a product that has a publication, or a copy, is not shown; empty where nothing stands in the way. The same conditions as SHOWN_TO_PUBLIC, less the publication. */
export function notShownReasons(product: Shown & { parent: Shown | null }): NotShown[] {
  const { parent } = product
  // The product's own status, where the effective one does not hide it already.
  const own = webshopStatus(product).ownBlocks
  const reasons: (NotShown | false | null | undefined)[] = [
    // The parent first: a variation under an archived parent shows as archived because of it.
    parent?.lifecycleStatus === 'ARCHIVED' && { code: 'parent_not_shown', why: 'its parent is archived in the IMS' },
    product.lifecycleStatus === 'ARCHIVED' && { code: 'archived', why: 'it is archived in the IMS' },
    parent?.lifecycleStatus === 'COMPONENT' && { code: 'parent_not_shown', why: 'its parent is a Component in the IMS' },
    product.lifecycleStatus === 'COMPONENT' && { code: 'component', why: 'it is a Component in the IMS, a part that is never sold on its own' },
    own === 'ARCHIVED' && { code: 'archived', why: 'its own status in the IMS is Archived' },
    own === 'COMPONENT' && { code: 'component', why: 'its own status in the IMS is Component, a part that is never sold on its own' },
    product.hiddenByPerson && { code: 'hidden_by_person', why: 'a person has hidden it' },
    parent?.hiddenByPerson && { code: 'parent_not_shown', why: 'a person has hidden its parent' },
    product.shopHidden && { code: 'withdrawn_by_shop', why: 'the shop does not show it' },
    parent?.shopHidden && { code: 'parent_not_shown', why: 'the shop does not show its parent' },
  ]
  return reasons.filter((reason): reason is NotShown => Boolean(reason))
}

/** The first of them, in words; null where nothing stands in the way. */
export function notShownBecause(product: Shown & { parent: Shown | null }): string | null {
  return notShownReasons(product)[0]?.why ?? null
}

/** As notShownReasons, of a stored product, with `never_published` first where it has no publication. */
export async function whyNotShown(productId: string, within: Prisma.TransactionClient = db): Promise<NotShown[] | null> {
  const row = await within.product.findUnique({ where: { id: productId }, select: { ...STATE, parent: { select: STATE }, _count: { select: { publications: true } } } })
  if (!row) return null
  const never: NotShown[] = row._count.publications === 0 ? [{ code: 'never_published', why: 'it has never been published' }] : []
  return [...never, ...notShownReasons({ ...shownState(row), parent: row.parent && shownState(row.parent) })]
}

export type Published = { productId: string; version: number; changed: boolean; also?: AlsoPublished[] }
/** Kinds of change that went public together with another: names only. */
export type AlsoPublished = 'texts' | 'media' | 'taxonomy' | 'product'
export type TakenOff = { version: number; changed: boolean; also: AlsoPublished[] }

const alsoPublished = (before: PublishedProduct, next: Omit<PublishedProduct, 'version'>, gone: ShopLocale): AlsoPublished[] => {
  const { texts, media, taxonomy, product } = differencesOf(before, next, [gone])
  const changed: [AlsoPublished, boolean][] = [['texts', texts.length > 0], ['media', media], ['taxonomy', taxonomy], ['product', product]]
  return changed.filter(([, differs]) => differs).map(([name]) => name)
}

const masteredByWoo: CopyRefusal = { ok: false, code: 'not_master', message: 'Not published: WooCommerce is still the master of every group of product fields.' }

/**
 * Publishes a set of products in one transaction: all of them or none (R283). For products whose addresses were exchanged: each address is judged against the publications outside the set and
 * against what the others of the set are about to hold. A product named twice is one. Products with nothing new get no new version.
 */
export async function publishProducts(args: { productIds: readonly string[]; userId: string; now: Date; expected?: Readonly<Record<string, string>> }): Promise<CopyResult<Published[]>> {
  const masters = await getProductMasterMap()
  if (PRODUCT_MASTER_GROUPS.every((group) => masters[group] === 'woo')) return masteredByWoo
  if (new Set(args.productIds).size > MAX_TOGETHER) return { ok: false, code: 'invalid', message: `At most ${MAX_TOGETHER} products are published at once.` }
  return publish(args, { expected: args.expected })
}

/** All of them stay locked until the last is written. */
const MAX_TOGETHER = 50

/** Why this language cannot be taken off any page, or nothing. */
async function takeOffRefusal(locale: ShopLocale): Promise<CopyRefusal | null> {
  if (locale === SOURCE_LOCALE) return { ok: false, code: 'invalid', message: 'English cannot be taken off a page: hide the product instead.' }
  if (!SHOP_LOCALES.includes(locale)) return { ok: false, code: 'invalid', message: 'This is not a language of the webshop.' }
  const masters = await getProductMasterMap()
  return PRODUCT_MASTER_GROUPS.every((group) => masters[group] === 'woo') ? masteredByWoo : null
}

/** What waits to be published, shown before a language is taken off, and the token of the publication that would be made. */
export type TakeOffPlan = { waiting: PublicationDifference | null; token: string }

/** What taking this language off would publish, for the person to see before the click, which gives the token back (R298). Writes nothing. */
export async function planTakeOff(args: { productId: string; locale: ShopLocale }): Promise<CopyResult<TakeOffPlan>> {
  const refusal = await takeOffRefusal(args.locale)
  if (refusal) return refusal
  return db.$transaction(async (tx): Promise<CopyResult<TakeOffPlan>> => {
    const input = (await inputsOf(tx, [args.productId])).get(args.productId)
    if (!input) return { ok: false, code: 'not_found', productId: args.productId, message: 'There is no such product.' }
    const waiting = (await publicationDifferences([args.productId], new Map(), tx)).get(args.productId) ?? null
    return { ok: true, value: { waiting, token: tokenOf(input, contentOf(input, [args.locale])) } }
  }, { isolationLevel: 'RepeatableRead', timeout: 60_000 })
}

/**
 * TAKES A LANGUAGE OFF THE PUBLISHED PAGE (R284): under the product's lock its copy becomes a draft and the product is published without it. Not English, which every page has: a product is
 * hidden instead. Where the publication does not hold the language, nothing is written; where it cannot be made, the copy is left as it is. The copy is written whatever its state was, so that
 * it is a draft a person set and the import leaves it one. A publication is always the whole page, so `also` names what else it changed. `expected`: the token of the plan a person was shown;
 * where it no longer matches, nothing is written.
 */
export async function takeLanguageOff(args: { productId: string; locale: ShopLocale; userId: string; now: Date; expected?: string }): Promise<CopyResult<TakenOff>> {
  const refusal = await takeOffRefusal(args.locale)
  if (refusal) return refusal
  const expected = args.expected === undefined ? undefined : { [args.productId]: args.expected }
  const result = await publish({ productIds: [args.productId], userId: args.userId, now: args.now }, { without: args.locale, expected })
  if (!result.ok) return result
  const { version, changed, also = [] } = result.value[0]!
  return { ok: true, value: { version, changed, also } }
}

export async function publishProduct(args: { productId: string; userId: string; now: Date }): Promise<CopyResult<{ version: number; changed: boolean }>> {
  return one(await publishProducts({ productIds: [args.productId], userId: args.userId, now: args.now }))
}

const one = (result: CopyResult<Published[]>): CopyResult<{ version: number; changed: boolean }> =>
  (result.ok ? { ok: true, value: { version: result.value[0]!.version, changed: result.value[0]!.changed } } : result)

/**
 * THE IMPORT'S WAY TO A FIRST PUBLICATION, and nobody else's: no screen or action calls it. It is not refused while WooCommerce masters every group, and it writes only for a product that has no
 * publication at all. What the IMS holds is judged again here: a product (or its parent) that is archived, or a group the IMS has become the master of, gets no publication.
 */
export async function publishImportedProduct(args: { productId: string; languages: readonly ShopLocale[]; now: Date }): Promise<CopyResult<{ version: number; changed: boolean }>> {
  return one(await publish({ productIds: [args.productId], userId: null, now: args.now }, { onlyFirstIn: args.languages }))
}

/**
 * Publishing takes every approved copy, so one in a language the shop does not show the product in (set to draft, deleted, or without a text of its own any more) would go public with a first
 * publication (R278). One line for each such copy.
 */
export function notShownApproved(copies: readonly { locale: string; state: string }[], languages: readonly ShopLocale[]): string[] {
  return SHOP_LOCALES.filter((locale) => !languages.includes(locale) && copies.some((copy) => copy.locale === locale && copy.state === 'APPROVED'))
    .map((locale) => `the ${LOCALE_NAMES[locale]} copy is approved here but the shop does not show that language`)
}

/** `onlyFirstIn`: the import's first publication, with the languages it found public. `without`: the language to take off. */
async function publish(args: { productIds: readonly string[]; userId: string | null; now: Date }, mode: { onlyFirstIn?: readonly ShopLocale[]; without?: ShopLocale; expected?: Readonly<Record<string, string>> } = {}): Promise<CopyResult<Published[]>> {
  const { userId, now } = args
  const { onlyFirstIn, without, expected } = mode
  // The one order every writer of several products locks in (lockRows).
  const ids = [...new Set(args.productIds)].sort()
  if (ids.length === 0) return { ok: false, code: 'invalid', message: 'No product was named.' }
  return db.$transaction(async (tx): Promise<CopyResult<Published[]>> => {
    for (const productId of ids) {
      if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', productId, message: 'There is no such product.' }
    }
    const inputs = await inputsOf(tx, ids)
    const named = (input: Inputs) => (ids.length > 1 ? ` (${input.product.sku})` : '')
    const next: { input: Inputs; content: Omit<PublishedProduct, 'version'>; hash: string }[] = []
    for (const productId of ids) {
      const input = inputs.get(productId)!
      const refuse = (code: CopyRefusal['code'], message: string): CopyRefusal => ({ ok: false, code, productId, message })
      // A Component gets no publication. Taking a language off the page it already has stays possible.
      const component = without ? null : componentRefusal(input)
      if (component) return refuse('invalid', component)
      const source = input.copies.find((copy) => copy.locale === SOURCE_LOCALE)
      if (source?.state !== 'APPROVED') return refuse('invalid', source ? `The English copy${named(input)} is not approved.` : `There is no English copy${named(input)}.`)
      const { product, latest } = input
      if (without && !latest?.snapshot.locales[without]) return { ok: true, value: [{ productId, version: latest?.version ?? 0, changed: false }] }
      if (onlyFirstIn) {
        if (webshopStatus(product).hidden || (product.parent && webshopStatus(product.parent).hidden)) return refuse('invalid', 'The product is archived or is a Component.')
        const masters = await mastersIn(tx)
        if (PUBLISHED_GROUPS.some((group) => masters[group] !== 'woo')) return refuse('not_master', 'The IMS is the master of part of what would be published.')
        if (latest) return { ok: true, value: [{ productId, version: latest.version, changed: false }] }
        const hidden = notShownApproved(input.copies, onlyFirstIn)
        if (hidden.length > 0) return refuse('invalid', `Not published: ${hidden.join('; ')}.`)
      }
      const content = contentOf(input, without ? [without] : [])
      if (expected && expected[productId] !== tokenOf(input, content)) {
        return refuse('conflict', `The product ${product.sku} has changed since what would be published was shown. Nothing was published.`)
      }
      // Also for a language carried over from the previous publication: its picture may have gone since.
      const pictures = new Set(input.media.filter((row) => row.kind === 'image').map((row) => row.id))
      const withoutPicture = SHOP_LOCALES.filter((locale) => {
        const share = content.locales[locale]?.seo.shareImageMediaId
        return share && !pictures.has(share)
      })
      if (withoutPicture.length > 0) {
        return refuse('invalid', `Not published${named(input)}. seo.shareImageMediaId: the share picture is not a picture of this product (any more) in the copy in ${withoutPicture.map((locale) => LOCALE_NAMES[locale]).join(', ')}.`)
      }
      const temporary = SHOP_LOCALES.filter((locale) => isTemporarySlug(content.locales[locale]?.slug ?? ''))
      if (temporary.length > 0) return refuse('invalid', `Not published${named(input)}: the copy in ${temporary.map((locale) => LOCALE_NAMES[locale]).join(', ')} has a temporary slug. Give it its own.`)
      // Against the others of the set: two of them cannot be published at one address.
      for (const other of next) {
        const shared = SHOP_LOCALES.find((locale) => content.locales[locale] && other.content.locales[locale]?.slug === content.locales[locale]!.slug)
        if (shared) return addressTaken(tx, productId, { id: other.input.product.id, sku: other.input.product.sku, name: other.input.product.name, slug: content.locales[shared]!.slug, locale: shared })
      }
      const holder = await addressHolder(tx, ids, content.locales)
      if (holder) return addressTaken(tx, productId, holder)
      next.push({ input, content, hash: hashOf(content) })
    }
    // Only now that nothing refuses the publication: a refusal returns, and what was written before it would stay.
    if (without) await tx.productCopy.updateMany({ where: { productId: { in: ids }, locale: without }, data: { state: 'DRAFT', approvedById: null, approvedAt: null, updatedById: userId, version: { increment: 1 } } })
    const result: Published[] = []
    for (const { input, content, hash } of next) {
      const { latest } = input
      const productId = content.productId
      if (latest?.snapshotHash === hash) {
        result.push({ productId, version: latest.version, changed: false })
        continue
      }
      const version = (latest?.version ?? 0) + 1
      await tx.productPublication.create({ data: { productId, version, snapshot: { ...content, version }, snapshotHash: hash, publishedById: userId, publishedAt: now } })
      result.push({ productId, version, changed: true, ...(without && latest && { also: alsoPublished(latest.snapshot, content, without) }) })
    }
    return { ok: true, value: result }
  }, { maxWait: 10_000, timeout: 60_000 })
}

export async function latestPublication(productId: string): Promise<PublishedProduct | null> {
  const latest = await db.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' }, select: { snapshot: true } })
  return latest ? (latest.snapshot as PublishedProduct) : null
}
