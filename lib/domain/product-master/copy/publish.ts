import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '../groups'
import { getProductMasterMap } from '../settings'
import { mastersIn } from '../taxonomy/common'
import { sanitiseDescriptionHtml } from './sanitise'
import { fieldsOf, lockProductRow, shareImageRefusal } from './service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type CopyResult, type PublishedProduct, type ShopLocale } from './types'

/**
 * PUBLISHING: the approved copies and the product's webshop facts, frozen as the next `product_publications` row. A row is never changed afterwards; the webshop shows the newest one. A
 * language whose copy is not APPROVED keeps what the previous publication held for it. A publish that would hold what the newest one already holds writes nothing.
 */

const LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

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
