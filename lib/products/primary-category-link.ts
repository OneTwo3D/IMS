import { Prisma, type PrismaClient } from '@/app/generated/prisma/client'

/**
 * `Product.categoryId` IS THE PRIMARY CATEGORY, AND ONE OF THE PRODUCT'S CATEGORY LINKS once it has any. A writer of `categoryId` on an existing product reads the primary first
 * (`readPrimaryCategories`, which locks the rows) and, after its write and in the same transaction, calls `movePrimaryCategories`: the link of the old primary goes, the new one comes, other links stay.
 *
 * CLEARING. A writer with a person in front of it (the product form, Edit by CSV) refuses it while the product is in other categories (`STILL_IN_OTHER_CATEGORIES`). A writer without a person that
 * finds no category (the WooCommerce import, a script) leaves primary and links as they are while the product has any link (`leaveLinkedUncleared`). Only the deletion of a category moves the
 * primary to the next link, in the order of the category ids. A product without links is untouched by all of this. A new product has no links.
 * The product import (lib/domain/product-master/import) goes further: finding no category it changes nothing, links or not.
 */
type Client = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>

/** Without a full stop: callers put it into their own sentence. */
export const STILL_IN_OTHER_CATEGORIES = "The product is also in other webshop categories: choose one of the product's webshop categories as its category, or remove those first"

/** Without a full stop, as above. */
export const CATEGORY_DELETED = 'The category was deleted in the meantime'

/** A write names a category that is not there (any more). */
export class CategoryDeletedError extends Error {
  constructor() { super(`${CATEGORY_DELETED}.`) }
}

/** Locks the categories a write is going to name, in the order of the ids, and returns those that are not there (any more). */
export async function lockTargetCategories(client: Client, targetCategoryIds: readonly unknown[]): Promise<string[]> {
  const targets = [...new Set(targetCategoryIds.filter((id): id is string => typeof id === 'string'))]
  if (targets.length === 0) return []
  const found = await client.$queryRaw<{ id: string }[]>`SELECT "id" FROM "product_categories" WHERE "id" = ANY(${targets}::text[]) ORDER BY "id" FOR KEY SHARE`
  const locked = new Set(found.map((row) => row.id))
  return targets.filter((id) => !locked.has(id))
}

/** `others`: the links to categories other than the primary; `links`: all of them. */
export type PrimaryBefore = { id: string; from: string | null; others: number; links: number }

/**
 * Locks the categories the write is going to name (refused with `CategoryDeletedError` where one is gone), then the products: categories first is the order a save and the deletion of a category lock in, so a product moved below a category that is
 * being deleted does not deadlock with the deletion. The links are read after the product is locked, so that they are those of this moment.
 */
export async function readPrimaryCategories(client: Client, productIds: readonly string[], targetCategoryIds: readonly unknown[]): Promise<PrimaryBefore[]> {
  if (productIds.length === 0) return []
  // Deleted while this writer waited for it: refused here, in words, not by the foreign key at the write.
  if ((await lockTargetCategories(client, targetCategoryIds)).length > 0) throw new CategoryDeletedError()
  await client.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ANY(${[...productIds]}::text[]) ORDER BY "id" FOR NO KEY UPDATE`
  return client.$queryRaw<PrimaryBefore[]>`
    SELECT p."id", p."categoryId" AS "from",
      (SELECT COUNT(*)::int FROM "product_category_links" l WHERE l."productId" = p."id" AND l."categoryId" IS DISTINCT FROM p."categoryId") AS "others",
      (SELECT COUNT(*)::int FROM "product_category_links" l WHERE l."productId" = p."id") AS "links"
    FROM "products" p WHERE p."id" = ANY(${[...productIds]}::text[]) ORDER BY p."id"`
}

/** The write of a writer without a person: an empty category is left out while the product has any link, and then nothing is moved either. */
export function leaveLinkedUncleared<D extends { categoryId?: unknown }>(data: D, before: PrimaryBefore[]): { data: D; before: PrimaryBefore[] } {
  if (data.categoryId !== null || !before.some((row) => row.links > 0)) return { data, before }
  const kept = { ...data }
  delete kept.categoryId
  return { data: kept, before: [] }
}

const link = (client: Client, which: Prisma.Sql) => client.$executeRaw`
  INSERT INTO "product_category_links" ("productId", "categoryId")
  SELECT p."id", p."categoryId" FROM "products" p
  WHERE ${which} AND p."categoryId" IS NOT NULL AND EXISTS (SELECT 1 FROM "product_category_links" l WHERE l."productId" = p."id")
  ON CONFLICT DO NOTHING`

export async function movePrimaryCategories(client: Client, before: readonly Pick<PrimaryBefore, 'id' | 'from'>[]): Promise<void> {
  if (before.length === 0) return
  const ids = before.map((row) => row.id)
  const froms = before.map((row) => row.from)
  await link(client, Prisma.sql`p."id" = ANY(${ids}::text[])`)
  await client.$executeRaw`
    DELETE FROM "product_category_links" l USING unnest(${ids}::text[], ${froms}::text[]) AS m("id", "from"), "products" p
    WHERE l."productId" = m."id" AND p."id" = m."id" AND l."categoryId" = m."from" AND p."categoryId" IS DISTINCT FROM m."from"`
  // Reached by the deletion of a category only: the other writers either refuse to clear or leave the category.
  const had = before.filter((row) => row.from !== null).map((row) => row.id)
  await client.$executeRaw`
    UPDATE "products" p SET "updatedAt" = ${new Date()},
      "categoryId" = (SELECT l."categoryId" FROM "product_category_links" l WHERE l."productId" = p."id" ORDER BY l."categoryId" LIMIT 1)
    WHERE p."id" = ANY(${had}::text[]) AND p."categoryId" IS NULL AND EXISTS (SELECT 1 FROM "product_category_links" l WHERE l."productId" = p."id")`
}

/** A script's write of one product's category. */
export async function setPrimaryCategory(db: Pick<PrismaClient, '$transaction'>, productId: string, categoryId: string | null): Promise<void> {
  await db.$transaction(async (tx) => {
    const write = leaveLinkedUncleared({ categoryId }, await readPrimaryCategories(tx, [productId], [categoryId]))
    if (write.data.categoryId === undefined) return
    await tx.product.update({ where: { id: productId }, data: write.data })
    await movePrimaryCategories(tx, write.before)
  })
}

/** For a write that moved many products to one category. */
export async function linkPrimaryCategoryOf(client: Client, categoryId: string): Promise<void> {
  await link(client, Prisma.sql`p."categoryId" = ${categoryId}`)
}

/** For a category that is being deleted: the products shown in it are shown in its parent. */
export async function copyCategoryLinks(client: Client, fromCategoryId: string, toCategoryId: string): Promise<void> {
  await client.$executeRaw`
    INSERT INTO "product_category_links" ("productId", "categoryId")
    SELECT "productId", ${toCategoryId} FROM "product_category_links" WHERE "categoryId" = ${fromCategoryId}
    ON CONFLICT DO NOTHING`
}

/**
 * FIRST in the transaction that deletes a category: one such deletion at a time, and the category with everything below it locked in the order of the ids, which is the order a save that
 * assigns categories locks them in (lib/domain/product-master/taxonomy). Such a save then waits for the deletion, or the deletion for it.
 */
export async function lockCategoryForDeletion(client: Client, categoryId: string): Promise<void> {
  await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('product_category_delete'))`
  await client.$queryRaw`
    SELECT c."id" FROM "product_categories" c WHERE c."id" IN (
      WITH RECURSIVE tree AS (
        SELECT "id" FROM "product_categories" WHERE "id" = ${categoryId}
        UNION SELECT child."id" FROM "product_categories" child JOIN tree ON child."parentId" = tree."id"
      ) SELECT "id" FROM tree
    ) ORDER BY c."id" FOR UPDATE`
}
