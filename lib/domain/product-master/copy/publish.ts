import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '../groups'
import { getProductMasterMap } from '../settings'
import { mastersIn } from '../taxonomy/common'
import { sanitiseDescriptionHtml } from './sanitise'
import { fieldsOf, isTemporarySlug, lockProductRow, shareImageRefusal } from './service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type CopyResult, type PublishedProduct, type ShopLocale } from './types'

/**
 * PUBLISHING: the approved copies and the product's webshop facts, frozen as the next `product_publications` row. A row is never changed afterwards; the webshop shows the newest one. A
 * language whose copy is not APPROVED keeps what the previous publication held for it. A publish that would hold what the newest one already holds writes nothing.
 */

export const LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

/** The groups whose fields a publication holds: the import publishes only while WooCommerce masters all of them. */
export const PUBLISHED_GROUPS: readonly ProductMasterGroup[] = ['content', 'seo', 'translations', 'media', 'taxonomy']

/** The product's pictures and then its downloads, each in its order (the media store). */
async function mediaPart(tx: Prisma.TransactionClient, productId: string): Promise<Pick<PublishedProduct, 'mediaIds'>> {
  const rows = await tx.productMedia.findMany({ where: { productId }, orderBy: [{ kind: 'desc' }, { position: 'asc' }, { id: 'asc' }], select: { id: true } })
  return { mediaIds: rows.map((row) => row.id) }
}

/**
 * Brand, categories, tags and attributes (the taxonomy), in a fixed order (position, then id) so that an unchanged product reads the same every time. The primary category is always among the
 * categories, also for a product that has no links of its own yet.
 */
async function taxonomyParts(tx: Prisma.TransactionClient, productId: string): Promise<Pick<PublishedProduct, 'brandId' | 'categoryIds' | 'primaryCategoryId' | 'tagIds' | 'attributes'>> {
  const product = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { brandId: true, categoryId: true, categoryLinks: { select: { categoryId: true } }, tagLinks: { select: { tagId: true } } },
  })
  const rows = await tx.productAttributeAssignment.findMany({
    where: { productId },
    orderBy: [{ attribute: { position: 'asc' } }, { attributeId: 'asc' }, { value: { position: 'asc' } }, { valueId: 'asc' }],
    select: { attributeId: true, valueId: true, text: true, number: true, yesNo: true, linkedProductId: true },
  })
  const categories = new Set([...product.categoryLinks.map((link) => link.categoryId), ...(product.categoryId ? [product.categoryId] : [])])
  return {
    brandId: product.brandId,
    categoryIds: [...categories].sort(),
    primaryCategoryId: product.categoryId,
    tagIds: product.tagLinks.map((link) => link.tagId).sort(),
    attributes: rows.map((row) => ({ ...row, text: row.text as PublishedProduct['attributes'][number]['text'], number: row.number?.toFixed() ?? null })),
  }
}

/** Sanitised again on the way out: stored text is cleaned on every write, and what the public sees does not depend on that alone. */
const published = (fields: CopyFields): CopyFields => ({
  ...fields,
  shortDescription: fields.shortDescription === null ? null : sanitiseDescriptionHtml(fields.shortDescription),
  description: fields.description === null ? null : sanitiseDescriptionHtml(fields.description),
})

/**
 * Whether an address these languages would be published at is held by the newest publication of another product (R267).
 *
 * Race-free without a lock of its own: a publication takes an address from the product's own live copy, under the product's lock, or carries it over from its previous publication, which
 * this check then already sees. Two products cannot hold one live slug at once, so the other one can only have taken it after our copy left it, which needs our lock.
 * Whoever adds a writer of slugs: this holds only with the unique index per language and slug, and while no slug is written without the product's lock.
 */
async function addressHolder(tx: Prisma.TransactionClient, productId: string, locales: PublishedProduct['locales']): Promise<{ id: string; sku: string; name: string; slug: string; locale: ShopLocale } | null> {
  for (const locale of SHOP_LOCALES) {
    const slug = locales[locale]?.slug
    if (!slug) continue
    // The language stands in the statement itself (one of four fixed words): only then does the index of that language serve it.
    const rows = await tx.$queryRaw<{ id: string; sku: string; name: string }[]>`
      SELECT p."id", p."sku", p."name" FROM "product_publications" held JOIN "products" p ON p."id" = held."productId"
      WHERE held."productId" <> ${productId} AND held."snapshot" -> 'locales' -> ${Prisma.raw(`'${locale}'`)} ->> 'slug' = ${slug}
        AND NOT EXISTS (SELECT 1 FROM "product_publications" newer WHERE newer."productId" = held."productId" AND newer."version" > held."version")
      LIMIT 1`
    if (rows[0]) return { ...rows[0], slug, locale }
  }
  return null
}

/** The refusal of an address that is held, with whether the holder is shown and, where not, why (R268). It keeps the address either way, until a person gives it another. */
async function addressTaken(tx: Prisma.TransactionClient, holder: { id: string; sku: string; name: string; slug: string; locale: ShopLocale }): Promise<string> {
  const row = await tx.product.findUniqueOrThrow({ where: { id: holder.id }, select: { lifecycleStatus: true, shopHiddenSince: true, parent: { select: { lifecycleStatus: true, shopHiddenSince: true } } } })
  const state = (each: { lifecycleStatus: string; shopHiddenSince: Date | null }) => ({ lifecycleStatus: each.lifecycleStatus, shopHidden: each.shopHiddenSince !== null })
  const why = notShownBecause({ ...state(row), parent: row.parent && state(row.parent) })
  return `Not published: the published page of ${holder.sku} (${holder.name}) has the address ${holder.slug} in ${LOCALE_NAMES[holder.locale]}. ${holder.sku} ${why ? `is not shown (${why}) and keeps the address` : 'is shown'}.`
}

/**
 * WHETHER A PRODUCT MAY BE SHOWN TO THE PUBLIC, the one answer for every page that shows one: it has a publication, the shop has not stopped showing it (R265), and neither it nor its parent
 * is archived.
 */
export async function isShownToPublic(productId: string): Promise<boolean> {
  return (await db.product.count({ where: { id: productId, ...SHOWN_TO_PUBLIC } })) > 0
}

/** The products that are shown to the public, as isShownToPublic judges one. */
export const SHOWN_TO_PUBLIC = {
  publications: { some: {} },
  shopHiddenSince: null,
  lifecycleStatus: { not: 'ARCHIVED' },
  OR: [{ parentId: null }, { parent: { is: { lifecycleStatus: { not: 'ARCHIVED' }, shopHiddenSince: null } } }],
} satisfies Prisma.ProductWhereInput

type Shown = { lifecycleStatus: string; shopHidden: boolean }
/** Why a product that has a publication, or a copy, is not shown; null where nothing stands in the way. The same conditions as SHOWN_TO_PUBLIC. */
export function notShownBecause(product: Shown & { parent: Shown | null }): string | null {
  if (product.lifecycleStatus === 'ARCHIVED') return 'it is archived in the IMS'
  if (product.parent?.lifecycleStatus === 'ARCHIVED') return 'its parent is archived in the IMS'
  if (product.shopHidden) return 'the shop does not show it'
  return product.parent?.shopHidden ? 'the shop does not show its parent' : null
}

export async function publishProduct(args: { productId: string; userId: string; now: Date }): Promise<CopyResult<{ version: number; changed: boolean }>> {
  const masters = await getProductMasterMap()
  if (PRODUCT_MASTER_GROUPS.every((group) => masters[group] === 'woo')) {
    return { ok: false, code: 'not_master', message: 'Not published: WooCommerce is still the master of every group of product fields.' }
  }
  return publish(args, false)
}

/**
 * THE IMPORT'S WAY TO A FIRST PUBLICATION, and nobody else's: no screen or action calls it. It is not refused while WooCommerce masters every group, and it writes only for a product that has no
 * publication at all. What the IMS holds is judged again here: a product (or its parent) that is archived, or a group the IMS has become the master of, gets no publication.
 */
export async function publishImportedProduct(args: { productId: string; now: Date }): Promise<CopyResult<{ version: number; changed: boolean }>> {
  return publish({ ...args, userId: null }, true)
}

async function publish(args: { productId: string; userId: string | null; now: Date }, onlyFirst: boolean): Promise<CopyResult<{ version: number; changed: boolean }>> {
  const { productId, userId, now } = args
  return db.$transaction(async (tx): Promise<CopyResult<{ version: number; changed: boolean }>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const copies = await tx.productCopy.findMany({ where: { productId } })
    const source = copies.find((copy) => copy.locale === SOURCE_LOCALE)
    if (source?.state !== 'APPROVED') {
      return { ok: false, code: 'invalid', message: source ? 'The English copy is not approved.' : 'There is no English copy.' }
    }
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { catalogueVisible: true, discontinuedRule: true, successorProductId: true, lifecycleStatus: true, parent: { select: { lifecycleStatus: true } } } })
    if (onlyFirst) {
      if (product.lifecycleStatus === 'ARCHIVED' || product.parent?.lifecycleStatus === 'ARCHIVED') return { ok: false, code: 'invalid', message: 'The product is archived.' }
      const masters = await mastersIn(tx)
      if (PUBLISHED_GROUPS.some((group) => masters[group] !== 'woo')) return { ok: false, code: 'not_master', message: 'The IMS is the master of part of what would be published.' }
    }
    const latest = await tx.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' } })
    if (latest && onlyFirst) return { ok: true, value: { version: latest.version, changed: false } }
    const previous = latest ? (latest.snapshot as PublishedProduct) : null

    const locales: PublishedProduct['locales'] = {}
    const withoutPicture: string[] = []
    for (const locale of SHOP_LOCALES) {
      const copy = copies.find((row) => row.locale === locale)
      const fields = copy?.state === 'APPROVED' ? fieldsOf(copy) : previous?.locales[locale]
      if (!fields) continue
      // Also for a language carried over from the previous publication: its picture may have gone since.
      if (await shareImageRefusal(tx, productId, fields.seo.shareImageMediaId)) withoutPicture.push(LOCALE_NAMES[locale])
      locales[locale] = published(fields)
    }
    if (withoutPicture.length > 0) {
      return { ok: false, code: 'invalid', message: `Not published. seo.shareImageMediaId: the share picture is not a picture of this product (any more) in the copy in ${withoutPicture.join(', ')}.` }
    }
    const temporary = SHOP_LOCALES.filter((locale) => isTemporarySlug(locales[locale]?.slug ?? ''))
    if (temporary.length > 0) return { ok: false, code: 'invalid', message: `Not published: the copy in ${temporary.map((locale) => LOCALE_NAMES[locale]).join(', ')} has a temporary slug. Give it its own.` }
    const holder = await addressHolder(tx, productId, locales)
    if (holder) return { ok: false, code: 'address_taken', message: await addressTaken(tx, holder) }
    const content: Omit<PublishedProduct, 'version'> = {
      productId,
      catalogueVisible: product.catalogueVisible,
      locales,
      ...(await mediaPart(tx, productId)),
      ...(await taxonomyParts(tx, productId)),
      // The values the database allows are these three (a check constraint).
      discontinued: product.discontinuedRule ? { rule: product.discontinuedRule as 'keep' | 'redirect' | 'gone', targetProductId: product.successorProductId } : null,
    }
    const snapshotHash = sha256Hex(canonicalJson(content))
    if (latest?.snapshotHash === snapshotHash) return { ok: true, value: { version: latest.version, changed: false } }
    const version = (latest?.version ?? 0) + 1
    await tx.productPublication.create({ data: { productId, version, snapshot: { ...content, version }, snapshotHash, publishedById: userId, publishedAt: now } })
    return { ok: true, value: { version, changed: true } }
  })
}

export async function latestPublication(productId: string): Promise<PublishedProduct | null> {
  const latest = await db.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' }, select: { snapshot: true } })
  return latest ? (latest.snapshot as PublishedProduct) : null
}
