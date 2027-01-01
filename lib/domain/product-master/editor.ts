import { isSellableProductStatus, webshopStatus } from '@/lib/products/lifecycle'
import { compareNameSkuId } from '@/lib/ui/by-product-name'
import type { Prisma } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { planPublication, planTakeOff, publicationDifferences, publishProducts, takeLanguageOff, whyNotShown, type PublicationDifference, type PublicationPlan, type Published, type TakenOff, type TakeOffPlan } from './copy/publish'
import { changedSourceFields, fieldsOf, isTemporarySlug, markTranslationChecked, saveCopyDraft, setCopyState, sourceHashOf, unlockCopy } from './copy/service'
import { proposalApplies, SHOP_LOCALES, SOURCE_LOCALE, type ApprovedMediaText, type ProposedMediaText, type CopyFields, type CopyResult, type LocaleTexts, type NotShown, type ProductCopyView, type ShopLocale } from './copy/types'
import { IMAGE_WIDTHS, publicMediaUrl } from './media/naming'
import { cleanAlt } from './media/text'
import { setCatalogueVisible, setDiscontinued, setHiddenByPerson, type DiscontinuedRule } from './copy/visibility'
import { groupOfField, PRODUCT_MASTER_FIELDS, PRODUCT_MASTER_GROUPS, type ProductMasterGroup, type ProductMasterMap } from './groups'
import { checkSeo, type SeoFinding } from './seo/checks'
import { mastersIn } from './taxonomy/common'

/**
 * WHAT THE PRODUCT EDITOR READS AND DOES, for one person (app/actions/product-master.ts, which checks the switch and the permission: nothing here does). The writes are those of copy/ and
 * media/; this adds the read of everything the screen shows and the activity entries. AN ENTRY CARRIES VERSIONS AND FIELD NAMES, NEVER PRODUCT TEXT.
 */

export type CopyLock = null | 'edited_here' | 'edited_in_shop' | 'origin_unknown'
export type EditorCopy = ProductCopyView & {
  /** A slug an earlier import left while swapping two: it is not published like this. */
  temporarySlug: boolean
  /** Of a translation: the picture texts and download titles a machine draft proposes and nobody has written yet. */
  proposedTexts: number
  /**
   * Where the text comes from, where that keeps machine drafts off it: typed by a person here (the import does not replace that), edited in the shop's translation, or the shop could not say
   * where the translation comes from. An approval changes none of it.
   */
  lock: CopyLock
  /** A person in the IMS has saved or approved it, so the import leaves its state alone. */
  touchedHere: boolean
  /** Of a stale translation: the English texts that differ from what it was made from, by field name; null where that was not recorded. Empty where it is not stale. */
  changedSourceFields: string[] | null
}
/** The fields of a language that cannot be edited here, with their groups. */
export type ReadOnly = { fields: string[]; groups: ProductMasterGroup[]; note: string | null }
/** What the Product tab holds and the Webshop tab only shows. No cost price is read for it. Decimals as strings. */
export type ProductData = {
  status: 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'
  salesPrice: string | null
  salePrice: string | null
  taxInclusive: boolean
  taxCategory: 'STANDARD' | 'REDUCED' | 'SECOND_REDUCED' | 'ZERO' | 'EXEMPT'
  barcode: string | null
  mpn: string | null
  weight: string | null
  widthCm: string | null
  heightCm: string | null
  depthCm: string | null
  hsCode: string | null
  countryOfOrigin: string | null
  customsDescription: string | null
  oversellAllowed: boolean
  webshopPreorder: boolean
  /** `taxInclusive`: each variant has its own VAT basis. */
  variants: { id: string; sku: string; name: string; status: ProductData['status']; blockedByOwnStatus?: 'DRAFT' | 'ARCHIVED' | 'COMPONENT' | null; salesPrice: string | null; salePrice: string | null; taxInclusive: boolean; barcode: string | null }[]
  components: { id: string; sku: string; name: string; qty: string }[]
}
export type ProductEditor = {
  /** The webshop's host name (`wc_url`), for the addresses the screen shows; null where none is set. */
  shopHost: string | null
  data: ProductData
  product: { id: string; sku: string; name: string; type: string; parentId: string | null; catalogueVisible: boolean }
  masters: ProductMasterMap
  /** The groups WooCommerce masters: what belongs to them is read only here. */
  notMastered: ProductMasterGroup[]
  readOnly: Record<ShopLocale, ReadOnly>
  copies: Record<ShopLocale, EditorCopy | null>
  publication: { version: number; publishedAt: string; languages: ShopLocale[] } | null
  /** What would be published now against the newest publication; null where nothing differs or nothing is published. */
  changesWaiting: PublicationDifference | null
  /** Empty: shown to the public. */
  notShown: NotShown[]
  /** Why the webshop does not sell it although the status above would allow it: its own status. Null otherwise. */
  notSold: string | null
  /** A Component: publishing is refused and a page it has is not shown, so no change is offered to publish. */
  component: boolean
  hidden: { since: string; byUserId: string | null } | null
  discontinued: { rule: DiscontinuedRule | null; successorProductId: string | null }
  /** The successor, so that the screen can name it; null where there is none. */
  successor: { id: string; sku: string; name: string } | null
  /** `name`: the stored file's name. `width`, of a picture: which smaller copies there are. */
  /** `publicUrl`, of a picture: the https address a description may name, or null where the installation has none. */
  media: { version: number; items: { id: string; kind: 'image' | 'download'; position: number; name: string; bytes: number; width: number | null; alt: LocaleTexts; title: LocaleTexts; shareIn: ShopLocale[]; publicUrl: string | null; textIn?: ShopLocale[] }[] }
}

const NO_PRODUCT = { ok: false, code: 'not_found', message: 'There is no such product.' } as const

function readOnlyOf(locale: ShopLocale, masters: ProductMasterMap): ReadOnly {
  // The fields a product has once are asked in any language; the per-language ones answer with the language's own group.
  const fields = PRODUCT_MASTER_FIELDS.filter((field) => masters[groupOfField(field, locale)!] === 'woo')
  const groups = PRODUCT_MASTER_GROUPS.filter((group) => fields.some((field) => groupOfField(field, locale) === group))
  const note = locale === SOURCE_LOCALE && masters.content === 'ims' && masters.seo === 'woo'
    ? 'The IMS is the master of content but not of seo: the address (slug) and the search fields are read only, and a copy that has no address yet cannot be started here.'
    : null
  return { fields, groups, note }
}

export async function getProductEditor(productId: string): Promise<CopyResult<ProductEditor>> {
  // One snapshot for everything the screen shows.
  return db.$transaction(async (tx) => readEditor(tx, productId), { isolationLevel: 'RepeatableRead' })
}

async function readEditor(tx: Prisma.TransactionClient, productId: string): Promise<CopyResult<ProductEditor>> {
  const masters = await mastersIn(tx)
  const found = await (async () => {
    const product = await tx.product.findUnique({
      where: { id: productId },
      select: {
        id: true, sku: true, name: true, type: true, parentId: true, catalogueVisible: true, discontinuedRule: true, successorProductId: true, hiddenByPersonAt: true, hiddenByPersonId: true, mediaVersion: true,
        lifecycleStatus: true, ownLifecycleStatus: true, salesPriceBase: true, salePriceBase: true, salesPriceTaxInclusive: true, taxCategory: true, barcode: true, mpn: true, weight: true, widthCm: true, heightCm: true, depthCm: true,
        hsCode: true, countryOfOrigin: true, customsDescription: true, oversellAllowed: true, webshopPreorder: true,
        variants: { select: { id: true, sku: true, name: true, lifecycleStatus: true, ownLifecycleStatus: true, salesPriceBase: true, salePriceBase: true, salesPriceTaxInclusive: true, barcode: true } },
        productComponents: { orderBy: { sortOrder: 'asc' }, select: { qty: true, component: { select: { id: true, sku: true, name: true } } } },
      },
    })
    if (!product) return null
    return {
      product,
      shopUrl: (await tx.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } }))?.value,
      copies: await tx.productCopy.findMany({ where: { productId } }),
      media: await tx.productMedia.findMany({ where: { productId }, orderBy: [{ kind: 'desc' }, { position: 'asc' }, { id: 'asc' }], select: { id: true, kind: true, position: true, storageKey: true, bytes: true, width: true, alt: true, title: true } }),
      successor: product.successorProductId ? await tx.product.findUnique({ where: { id: product.successorProductId }, select: { id: true, sku: true, name: true } }) : null,
      latest: await tx.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' }, select: { version: true, publishedAt: true, snapshot: true } }),
    }
  })()
  if (!found) return NO_PRODUCT
  const { product, copies, media, successor, latest, shopUrl } = found
  const english = copies.find((copy) => copy.locale === SOURCE_LOCALE)
  const englishFields: CopyFields | null = english ? fieldsOf(english) : null
  const currentSourceHash = englishFields ? sourceHashOf(englishFields) : null
  /** The languages whose description, in the working copy or on the newest published page, names a file of the picture's folder. */
  const shownIn = (storageKey: string) => {
    const folder = storageKey.slice(0, storageKey.lastIndexOf('/') + 1)
    return SHOP_LOCALES.filter((locale) => [copies.find((copy) => copy.locale === locale), snapshot?.locales?.[locale]].some((text) => [text?.description, text?.shortDescription].some((html) => html?.includes(folder))))
  }
  const view = (locale: ShopLocale): EditorCopy | null => {
    const copy = copies.find((row) => row.locale === locale)
    if (!copy) return null
    return {
      ...fieldsOf(copy),
      productId,
      locale,
      state: copy.state,
      origin: copy.origin as ProductCopyView['origin'],
      stale: copy.stale,
      sourceHash: copy.sourceHash,
      currentSourceHash,
      lockedByPerson: copy.lockedByPerson,
      version: copy.version,
      findings: (copy.findings ?? []) as ProductCopyView['findings'],
      temporarySlug: isTemporarySlug(copy.slug),
      // Counted as the Translations screen lists them (translate/review.ts).
      proposedTexts: locale === SOURCE_LOCALE || masters.translations !== 'ims' ? 0
        : ((copy.mediaTexts ?? []) as ProposedMediaText[]).filter((proposal) => proposalApplies(proposal, media.find((row) => row.id === proposal.mediaId), locale)).length,
      lock: copy.editedHere ? 'edited_here' : !copy.lockedByPerson ? null : copy.originUnknown ? 'origin_unknown' : 'edited_in_shop',
      touchedHere: copy.updatedById !== null,
      changedSourceFields: !copy.stale ? [] : englishFields ? changedSourceFields(copy.sourceParts, englishFields) : null,
    }
  }
  const differences = await publicationDifferences([productId], new Map(), tx)
  const snapshot = latest?.snapshot as { locales?: Partial<Record<ShopLocale, { description?: string | null; shortDescription?: string | null }>> } | undefined
  return {
    ok: true,
    value: {
      shopHost: URL.parse(shopUrl ?? '')?.hostname ?? null,
      data: dataOf(product),
      product: { id: product.id, sku: product.sku, name: product.name, type: product.type, parentId: product.parentId, catalogueVisible: product.catalogueVisible },
      masters,
      notMastered: PRODUCT_MASTER_GROUPS.filter((group) => masters[group] === 'woo'),
      readOnly: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, readOnlyOf(locale, masters)])) as Record<ShopLocale, ReadOnly>,
      copies: Object.fromEntries(SHOP_LOCALES.map((locale) => [locale, view(locale)])) as Record<ShopLocale, EditorCopy | null>,
      publication: latest ? { version: latest.version, publishedAt: latest.publishedAt.toISOString(), languages: SHOP_LOCALES.filter((locale) => snapshot?.locales?.[locale]) } : null,
      changesWaiting: differences.get(productId) ?? null,
      notShown: (await whyNotShown(productId, tx)) ?? [],
      notSold: notSoldFor(product),
      component: webshopStatus(product).component,
      hidden: product.hiddenByPersonAt ? { since: product.hiddenByPersonAt.toISOString(), byUserId: product.hiddenByPersonId } : null,
      discontinued: { rule: product.discontinuedRule as DiscontinuedRule | null, successorProductId: product.successorProductId },
      successor,
      media: {
        version: product.mediaVersion,
        items: media.map((row) => ({
          id: row.id, kind: row.kind as 'image' | 'download', position: row.position, name: row.storageKey.slice(row.storageKey.lastIndexOf('/') + 1), bytes: row.bytes, width: row.width,
          alt: row.alt as LocaleTexts, title: row.title as LocaleTexts,
          publicUrl: row.kind === 'image' ? textPictureAddress(row) : null,
          textIn: row.kind === 'image' ? shownIn(row.storageKey) : [],
          shareIn: SHOP_LOCALES.filter((locale) => (copies.find((copy) => copy.locale === locale)?.seo as { shareImageMediaId?: string } | undefined)?.shareImageMediaId === row.id),
        })),
      },
    },
  }
}

/**
 * The address a picture is named by inside a description: the largest stored copy up to 960 pixels, under the public address. Only https: the cleaning of texts drops any other, and a path
 * of the IMS would not load for the public.
 */
function textPictureAddress(media: { storageKey: string; width: number | null }): string | null {
  const width = [...IMAGE_WIDTHS].reverse().find((each) => each <= 960 && each <= (media.width ?? 0))
  try {
    const url = publicMediaUrl(media, width)
    return url.startsWith('https://') ? url : null
  } catch {
    return null
  }
}

/** Where the status shown would sell the product and its own status does not. */
function notSoldFor(product: { lifecycleStatus: ProductData['status']; ownLifecycleStatus: ProductData['status'] | null }): string | null {
  const own = webshopStatus(product).ownBlocks
  return own !== null && isSellableProductStatus(product.lifecycleStatus) ? `its own status in the IMS is ${OWN_STATUS_NAMES[own]}` : null
}
const OWN_STATUS_NAMES = { DRAFT: 'Draft', ARCHIVED: 'Archived', COMPONENT: 'Component' } as const

type Decimalish = { toString(): string } | null
const text = (value: Decimalish) => (value === null ? null : value.toString())

function dataOf(product: {
  lifecycleStatus: ProductData['status']; ownLifecycleStatus: ProductData['status'] | null; salesPriceBase: Decimalish; salePriceBase: Decimalish; salesPriceTaxInclusive: boolean; taxCategory: ProductData['taxCategory']; barcode: string | null; mpn: string | null
  weight: Decimalish; widthCm: Decimalish; heightCm: Decimalish; depthCm: Decimalish; hsCode: string | null; countryOfOrigin: string | null; customsDescription: string | null; oversellAllowed: boolean; webshopPreorder: boolean
  variants: { id: string; sku: string; name: string; lifecycleStatus: ProductData['status']; ownLifecycleStatus: ProductData['status'] | null; salesPriceBase: Decimalish; salePriceBase: Decimalish; salesPriceTaxInclusive: boolean; barcode: string | null }[]
  productComponents: { qty: { toString(): string }; component: { id: string; sku: string; name: string } }[]
}): ProductData {
  return {
    status: product.lifecycleStatus,
    salesPrice: text(product.salesPriceBase),
    salePrice: text(product.salePriceBase),
    taxInclusive: product.salesPriceTaxInclusive,
    taxCategory: product.taxCategory,
    barcode: product.barcode,
    mpn: product.mpn,
    weight: text(product.weight),
    widthCm: text(product.widthCm),
    heightCm: text(product.heightCm),
    depthCm: text(product.depthCm),
    hsCode: product.hsCode,
    countryOfOrigin: product.countryOfOrigin,
    customsDescription: product.customsDescription,
    oversellAllowed: product.oversellAllowed,
    webshopPreorder: product.webshopPreorder,
    // Sorted here, not by the database: its order of capitals and accents is not that of the other lists.
    variants: [...product.variants].sort(compareNameSkuId).map((variant) => ({
      id: variant.id, sku: variant.sku, name: variant.name, status: variant.lifecycleStatus, blockedByOwnStatus: webshopStatus(variant).ownBlocks, salesPrice: text(variant.salesPriceBase), salePrice: text(variant.salePriceBase), taxInclusive: variant.salesPriceTaxInclusive, barcode: variant.barcode,
    })),
    components: product.productComponents.map((row) => ({ ...row.component, qty: row.qty.toString() })),
  }
}

async function record(productId: string, userId: string, action: string, what: string, metadata: Record<string, unknown>): Promise<void> {
  const product = await db.product.findUnique({ where: { id: productId }, select: { sku: true } })
  await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action, description: `${what} of product ${product?.sku ?? productId}`, metadata })
}

export async function saveProductCopy(args: { productId: string; locale: ShopLocale; fields: CopyFields; expectedVersion: number; sourceHash?: string | null; userId: string }): Promise<CopyResult<ProductCopyView>> {
  let changed: string[] = []
  // A person's save: a machine draft has its own way in (the service), so no input of a screen can claim to be one.
  const { productId, locale, fields, expectedVersion, sourceHash, userId } = args
  const result = await saveCopyDraft({ productId, locale, fields, expectedVersion, sourceHash, userId, report: (names) => { changed = names } })
  // A save that changes nothing writes nothing, and no entry.
  if (result.ok && result.value.version !== expectedVersion) await record(result.value.productId, userId, 'copy_saved', 'Saved the webshop text', { locale: result.value.locale, version: result.value.version, fields: changed })
  return result
}

type StateArgs = { productId: string; locale: ShopLocale; expectedVersion: number; userId: string }

/** Rolls the transaction of `saveProductCopyForReview` back with the answer the second step gave. */
class NotSentToReview extends Error {
  constructor(readonly refusal: Extract<CopyResult<ProductCopyView>, { ok: false }>) {
    super(refusal.message)
  }
}

/**
 * The translations screen's save: a person's save, and the copy sent to review, IN ONE TRANSACTION. Where the second step fails nothing is saved. A save that changes nothing sends a draft
 * on to review and leaves a text that is in review or approved as it is.
 */
export async function saveProductCopyForReview(
  args: StateArgs & { fields: CopyFields; sourceHash?: string | null },
  deps: { submit: typeof setCopyState } = { submit: setCopyState },
): Promise<CopyResult<ProductCopyView & { unchanged: boolean }>> {
  const { productId, locale, fields, expectedVersion, sourceHash, userId } = args
  let changed: string[] = []
  let savedVersion = expectedVersion
  let submitted = false
  let result: CopyResult<ProductCopyView>
  try {
    result = await db.$transaction(async (tx): Promise<CopyResult<ProductCopyView>> => {
      const saved = await saveCopyDraft({ productId, locale, fields, expectedVersion, sourceHash, userId, tx, report: (names) => { changed = names } })
      if (!saved.ok) return saved
      savedVersion = saved.value.version
      if (saved.value.state !== 'DRAFT') return saved
      const sent = await deps.submit({ productId, locale, expectedVersion: savedVersion, userId, to: 'IN_REVIEW', tx })
      if (!sent.ok) throw new NotSentToReview(sent)
      submitted = true
      return sent
    })
  } catch (error) {
    if (error instanceof NotSentToReview) return error.refusal
    // Another product took the slug between the check and the write: the two hold different product locks.
    if (isUniqueConstraintViolation(error)) return { ok: false, code: 'slug_taken', message: `Another product already uses the slug ${fields.slug} in this language.` }
    throw error
  }
  if (!result.ok) return result
  if (savedVersion !== expectedVersion) await record(productId, userId, 'copy_saved', 'Saved the webshop text', { locale, version: savedVersion, fields: changed })
  if (submitted) await record(productId, userId, 'copy_submitted', 'Sent the webshop text to review', { locale, version: result.value.version })
  // `unchanged`: no text was written, whatever the state did.
  return { ok: true, value: { ...result.value, unchanged: savedVersion === expectedVersion } }
}

export async function submitProductCopy(args: StateArgs): Promise<CopyResult<ProductCopyView>> {
  const { productId, locale, expectedVersion, userId } = args
  const result = await setCopyState({ productId, locale, expectedVersion, userId, to: 'IN_REVIEW' })
  // A repeat changes nothing, and writes no second entry.
  if (result.ok && result.value.version !== expectedVersion) await record(result.value.productId, userId, 'copy_submitted', 'Sent the webshop text to review', { locale, version: result.value.version })
  return result
}

/** Takes a copy out of review or out of the next publication. What is published of it stays on the page. */
export async function returnCopyToDraft(args: StateArgs): Promise<CopyResult<ProductCopyView>> {
  const { productId, locale, expectedVersion, userId } = args
  const result = await setCopyState({ productId, locale, expectedVersion, userId, to: 'DRAFT' })
  if (result.ok && result.value.version !== expectedVersion) await record(result.value.productId, userId, 'copy_returned_to_draft', 'Set the webshop text back to draft', { locale, version: result.value.version })
  return result
}

export async function confirmTranslationChecked(args: StateArgs & { sourceHash: string | null }): Promise<CopyResult<ProductCopyView>> {
  const { productId, locale, expectedVersion, userId, sourceHash } = args
  const result = await markTranslationChecked({ productId, locale, expectedVersion, userId, sourceHash })
  if (result.ok && result.value.version !== expectedVersion) await record(result.value.productId, userId, 'copy_checked', 'Checked a translation against the English text', { locale, version: result.value.version })
  return result
}

export type SkippedMediaText = { mediaId: string; field: 'alt' | 'title' }

/**
 * Approves a copy unless the checks block it (seo/checks.ts). `sourceHash`, for a translation: the English text the approver had in front of them (the `currentSourceHash` of the copy that was
 * read); refused where the English text has changed since, and recorded as what the translation was made from. The version named holds the copy itself still between the checks and the write.
 */
export async function approveProductCopy(args: StateArgs & { sourceHash?: string | null; mediaTexts?: ApprovedMediaText[]; acceptFindings?: boolean }, deps: { checkSeo: typeof checkSeo } = { checkSeo }): Promise<CopyResult<ProductCopyView & { warnings: SeoFinding[]; skippedMediaTexts: SkippedMediaText[] }>> {
  const { productId, locale, expectedVersion, userId, sourceHash, mediaTexts, acceptFindings } = args
  if (!SHOP_LOCALES.includes(locale)) return { ok: false, code: 'invalid', message: 'This is not a language of the webshop.' }
  const findings = await deps.checkSeo({ kind: 'product', id: productId }, locale)
  const blocking = findings.filter((finding) => finding.severity === 'block')
  if (blocking.length > 0) return { ok: false, code: 'invalid', message: `Not approved: ${blocking.map((finding) => `${finding.code}: ${finding.detail}`).join('; ')}.`, findings }
  let written: string[] = []
  const result = await setCopyState({ productId, locale, expectedVersion, userId, to: 'APPROVED', sourceHash, sourceHashMustBeCurrent: true, guardFindings: true, acceptFindings, mediaTexts, wroteMediaTexts: (names) => { written = names } })
  if (!result.ok) return result
  if (result.value.version !== expectedVersion) await record(productId, userId, 'copy_approved', 'Approved the webshop text', { locale, version: result.value.version, ...(written.length > 0 ? { mediaTexts: written } : {}) })
  // What was sent with a text and did not reach its picture or download: the approver is told.
  const skippedMediaTexts = (mediaTexts ?? []).filter((each) => cleanAlt(each.text) && !written.includes(`${each.field}.${locale}:${each.mediaId}`)).map(({ mediaId, field }) => ({ mediaId, field }))
  return { ok: true, value: { ...result.value, warnings: findings, skippedMediaTexts } }
}

export async function unlockProductCopy(args: StateArgs): Promise<CopyResult<ProductCopyView>> {
  const result = await unlockCopy(args)
  if (result.ok && result.value.changed) await record(args.productId, args.userId, 'copy_unlocked', 'Gave the webshop text back to the import', { locale: args.locale, version: result.value.version })
  return result
}

export async function takeLanguageOffPublication(args: { productId: string; locale: ShopLocale; userId: string; now: Date; expected: string }): Promise<CopyResult<TakenOff>> {
  const result = await takeLanguageOff(args)
  if (result.ok && result.value.changed) await record(args.productId, args.userId, 'language_unpublished', 'Took a language off the webshop page', { locale: args.locale, version: result.value.version, also: result.value.also })
  return result
}

/** What taking a language off would publish, for the person to see before it goes (R298). */
export async function readTakeOffPlan(args: { productId: string; locale: ShopLocale }): Promise<CopyResult<TakeOffPlan>> {
  return planTakeOff(args)
}

/** What publishing would put out now, for the person to see before it goes (R295). */
export async function readPublicationPlan(productIds: readonly string[]): Promise<CopyResult<PublicationPlan[]>> {
  return planPublication(productIds)
}

/** One product or a set, all of them or none. `expected`: the token of each product as its plan gave it. */
export async function publishByPerson(productIds: readonly string[], userId: string, now: Date, expected: Readonly<Record<string, string>>): Promise<CopyResult<Published[]>> {
  const result = await publishProducts({ productIds, userId, now, expected })
  if (result.ok) {
    for (const each of result.value.filter((published) => published.changed)) await record(each.productId, userId, 'published', 'Published the webshop page', { version: each.version })
  }
  return result
}

export async function hideByPerson(productId: string, hidden: boolean, userId: string, now: Date): Promise<CopyResult<{ changed: boolean }>> {
  const result = await setHiddenByPerson({ productId, hidden, userId, now })
  if (result.ok && result.value.changed) await record(productId, userId, hidden ? 'webshop_hidden' : 'webshop_shown', hidden ? 'Hid from the webshop the page' : 'Took the hiding off the webshop page', { hidden })
  return result
}

export async function showInShopLists(productId: string, shown: boolean, userId: string): Promise<CopyResult<{ changed: boolean }>> {
  const result = await setCatalogueVisible({ productId, shown })
  if (result.ok && result.value.changed) await record(productId, userId, 'shop_lists_changed', shown ? 'Put back into the shop lists' : 'Kept out of the shop lists', { catalogueVisible: shown })
  return result
}

export async function changeDiscontinued(args: { productId: string; rule: DiscontinuedRule | null; successorProductId: string | null; userId: string }): Promise<CopyResult<{ changed: boolean }>> {
  const result = await setDiscontinued(args)
  if (result.ok && result.value.changed) await record(args.productId, args.userId, 'discontinued_rule_changed', 'Changed what the discontinued page does', { fields: ['discontinuedRule', 'successorProductId'] })
  return result
}
