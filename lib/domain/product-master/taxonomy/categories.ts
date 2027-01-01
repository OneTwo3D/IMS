import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { canonicalJson } from '@/lib/first-load/snapshot'
import { SHOP_LOCALES, type ShopLocale } from '../copy/types'
import { getProductMasterMap } from '../settings'
import { description, done, EMPTY_TERM_SEO, heldByWoo, id, idList, invalid, lockRows, log, name, refuse, settle, slugSchema, termSeo, transaction, isImport, keptByIms, mastersIn, taxonomyGate, type Door, type TaxonomyResult } from './common'
import type { TermSeo } from './terms'

/** THE CATEGORIES A PRODUCT IS SHOWN IN, and each category's page per language. The tree itself is `ProductCategory` (app/actions/categories.ts). */
const setSchema = z.object({ productId: id, categoryIds: idList, primaryCategoryId: id.nullable(), userId: id })
const importSetSchema = setSchema.extend({ userId: id.optional() })
const copySchema = z.strictObject({ categoryId: id, locale: z.enum(SHOP_LOCALES), name, slug: slugSchema, description, seo: termSeo.default(EMPTY_TERM_SEO) })

export type CategoryCopyView = { locale: ShopLocale; name: string; slug: string; description: string | null; seo: TermSeo }

/**
 * The product's categories become exactly these; the primary, one of them, is written to `Product.categoryId`. `keepPrimaryPath`: a primary category that has this normalised path stays the
 * primary (and one of the categories), judged under the product's lock: the WooCommerce sync files a product under the category at the shop's path, which after a rename is another row.
 */
export async function setProductCategories(args: { productId: string; categoryIds: string[]; primaryCategoryId: string | null; userId: string | undefined; keepPrimaryPath?: string; expected?: { categoryIds: readonly string[]; primaryCategoryId: string | null } }, door: Door = 'person'): Promise<TaxonomyResult<void | { kept: string[] }>> {
  const parsed = (isImport(door) ? importSetSchema : setSchema).safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, userId } = parsed.data
  let { primaryCategoryId } = parsed.data
  let categoryIds = [...new Set(parsed.data.categoryIds)].sort()
  if (categoryIds.length === 0 ? primaryCategoryId !== null : primaryCategoryId === null || !categoryIds.includes(primaryCategoryId)) {
    return refuse('invalid', 'The primary category has to be one of the categories of the product, and there is none without categories.')
  }
  const gate = await taxonomyGate(door)
  if (gate.now) return gate.now
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void | { kept: string[] }>> => {
    changed = false
    const found = await lockRows(tx, 'product_categories', categoryIds, 'KEY SHARE')
    if ((await lockRows(tx, 'products', [productId], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    if (found.length !== categoryIds.length) return refuse('invalid', 'One of the categories does not exist.')
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, categoryLinks: { select: { categoryId: true } } } })
    primaryCategoryId = parsed.data.primaryCategoryId
    categoryIds = [...new Set(parsed.data.categoryIds)].sort()
    if (args.keepPrimaryPath && product.categoryId && primaryCategoryId && product.categoryId !== primaryCategoryId
      && (await tx.productCategory.count({ where: { id: product.categoryId, nameNormalized: args.keepPrimaryPath } })) > 0) {
      primaryCategoryId = product.categoryId
      categoryIds = [...new Set([...categoryIds, primaryCategoryId])].sort()
    }
    const linksSame = product.categoryLinks.map((link) => link.categoryId).sort().join() === categoryIds.join()
    // The import finding no category takes nothing away, whether or not the product has category links, and says where there was something to keep.
    if (isImport(door) && categoryIds.length === 0) return { ok: true, value: { kept: product.categoryId !== null || product.categoryLinks.length > 0 ? ['categories'] : [] } }
    if (linksSame && product.categoryId === primaryCategoryId) return done
    // A screen says what it showed: what another person has set since is not written over.
    if (args.expected) {
      const set = (ids: readonly string[], primary: string | null) => JSON.stringify([[...new Set([...ids, ...(primary ? [primary] : [])])].sort(), primary])
      if (set(product.categoryLinks.map((link) => link.categoryId), product.categoryId) !== set(args.expected.categoryIds, args.expected.primaryCategoryId)) {
        return refuse('conflict', 'The categories have changed since they were read. Nothing was saved.')
      }
    }
    const barred = await gate.onChange(tx)
    if (barred) return barred
    if (!linksSame) {
      await tx.productCategoryLink.deleteMany({ where: { productId } })
      await tx.productCategoryLink.createMany({ data: categoryIds.map((categoryId) => ({ productId, categoryId })) })
    }
    // Only where it moves: a product whose primary stays is untouched for everything that reads it.
    if (product.categoryId !== primaryCategoryId) await tx.product.update({ where: { id: productId }, data: { categoryId: primaryCategoryId } })
    changed = true
    return done
  })
  if (changed) await log({ entityType: 'PRODUCT', entityId: productId, action: 'updated', description: `Set the categories of the product (${categoryIds.length})`, userId })
  return result
}

/** The categories the product is in, and which of them is its primary one (`Product.categoryId`, which a product may have without a link). */
export async function productCategoriesOf(productId: string): Promise<{ selected: string[]; primaryId: string | null }> {
  const product = await db.product.findUnique({ where: { id: productId }, select: { categoryId: true, categoryLinks: { select: { categoryId: true } } } })
  const primaryId = product?.categoryId ?? null
  const selected = new Set([...(primaryId ? [primaryId] : []), ...(product?.categoryLinks.map((link) => link.categoryId) ?? [])])
  return { selected: [...selected].sort(), primaryId }
}

/** What is written with a category's text, in its transaction: asked first, so that a refusal leaves the text as it is, and written once the text is as it should be. */
export type Alongside = (tx: Prisma.TransactionClient) => Promise<TaxonomyResult<() => Promise<unknown>>>

export async function saveCategoryCopy(input: { categoryId: string; locale: ShopLocale; name: string; slug: string; description: string | null; seo?: TermSeo }, userId: string | undefined, door: Door = 'person', alongside?: Alongside): Promise<TaxonomyResult<void | { kept: string[] }>> {
  const parsed = copySchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { categoryId, locale, ...given } = parsed.data
  let changed = false
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<void | { kept: string[] }>> => {
    changed = false
    const masters = await mastersIn(tx)
    if ((await lockRows(tx, 'product_categories', [categoryId], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such category.')
    const beside = alongside ? await alongside(tx) : null
    if (beside && !beside.ok) return beside
    const current = await tx.productCategoryCopy.findUnique({ where: { categoryId_locale: { categoryId, locale } } })
    const stored = current && { name: current.name, slug: current.slug, description: current.description, seo: current.seo }
    // Search fields that the import does not give stay.
    const fields = isImport(door) && input.seo === undefined && current ? { ...given, seo: current.seo as TermSeo } : given
    const finish = async (value: { kept: string[] } | undefined): Promise<TaxonomyResult<void | { kept: string[] }>> => {
      if (beside) await beside.value()
      return { ok: true, value }
    }
    if (stored && canonicalJson(stored) === canonicalJson(fields)) return finish(undefined)
    if (isImport(door)) {
      // What the IMS masters is not written; the category is there to be linked.
      if (keptByIms(masters, false, [locale]).languages.length > 0) return finish({ kept: [locale] })
    } else {
      const held = heldByWoo(masters, false, [locale])
      if (held) return held
    }
    const holder = await tx.productCategoryCopy.findUnique({ where: { locale_slug: { locale, slug: fields.slug } } })
    if (holder && holder.categoryId !== categoryId) return refuse('slug_taken', `Another category already uses the slug ${fields.slug} in this language.`)
    const data = { ...fields, seo: fields.seo as Prisma.InputJsonValue }
    await tx.productCategoryCopy.upsert({ where: { categoryId_locale: { categoryId, locale } }, create: { categoryId, locale, ...data }, update: data })
    changed = true
    return finish(undefined)
  }))
  if (changed) await log({ entityType: 'SETTING', entityId: categoryId, action: 'updated', description: `Saved the webshop text of a product category (${locale})`, userId })
  return result
}

/** The category's page in one language is removed. */
export async function removeCategoryCopy(categoryId: string, locale: ShopLocale, userId: string): Promise<TaxonomyResult<void>> {
  if (!id.safeParse(categoryId).success || !SHOP_LOCALES.includes(locale)) return refuse('invalid', 'There is no such category text.')
  const held = heldByWoo(await getProductMasterMap(), false, [locale])
  if (held) return held
  let removed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    removed = false
    await lockRows(tx, 'product_categories', [categoryId], 'NO KEY UPDATE')
    removed = (await tx.productCategoryCopy.deleteMany({ where: { categoryId, locale } })).count > 0
    return done
  })
  if (removed) await log({ entityType: 'SETTING', entityId: categoryId, action: 'deleted', description: `Removed the webshop text of a product category (${locale})`, userId })
  return result
}

export async function getCategoryCopies(categoryId: string): Promise<CategoryCopyView[]> {
  const rows = await db.productCategoryCopy.findMany({ where: { categoryId: String(categoryId) }, orderBy: { locale: 'asc' } })
  return rows.map((row) => ({ locale: row.locale as ShopLocale, name: row.name, slug: row.slug, description: row.description, seo: { ...EMPTY_TERM_SEO, ...(row.seo as Partial<TermSeo>) } }))
}
