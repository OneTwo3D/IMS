import { Prisma, type PrismaClient } from '@/app/generated/prisma/client'

/**
 * `Product.categoryId` IS THE PRIMARY CATEGORY, AND ONE OF THE PRODUCT'S CATEGORY LINKS once it has any. A writer of `categoryId` on an existing product reads the primary first
 * (`readPrimaryCategories`, which locks the rows) and, after its write and in the same transaction, calls `movePrimaryCategories`: the link of the old primary goes, the new one comes, other links stay.
 * A writer that clears the primary takes the next link left, in the order of the category ids. A writer with a person in front of it (the product form, Edit by CSV) refuses the clearing instead
 * (`STILL_IN_OTHER_CATEGORIES`). A product without links is untouched by all of this. A new product has no links.
 */
type Client = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>

export const STILL_IN_OTHER_CATEGORIES = 'The product is still in other webshop categories: one of them has to be chosen as its category.'

/** `others`: the links to categories other than the primary. */
export type PrimaryBefore = { id: string; from: string | null; others: number }

export async function readPrimaryCategories(client: Client, productIds: readonly string[]): Promise<PrimaryBefore[]> {
  if (productIds.length === 0) return []
  return client.$queryRaw<PrimaryBefore[]>`
    SELECT p."id", p."categoryId" AS "from",
      (SELECT COUNT(*)::int FROM "product_category_links" l WHERE l."productId" = p."id" AND l."categoryId" IS DISTINCT FROM p."categoryId") AS "others"
    FROM "products" p WHERE p."id" = ANY(${[...productIds]}::text[]) ORDER BY p."id" FOR NO KEY UPDATE`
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
  const had = before.filter((row) => row.from !== null).map((row) => row.id)
  await client.$executeRaw`
    UPDATE "products" p SET "updatedAt" = ${new Date()},
      "categoryId" = (SELECT l."categoryId" FROM "product_category_links" l WHERE l."productId" = p."id" ORDER BY l."categoryId" LIMIT 1)
    WHERE p."id" = ANY(${had}::text[]) AND p."categoryId" IS NULL AND EXISTS (SELECT 1 FROM "product_category_links" l WHERE l."productId" = p."id")`
}

/** A script's write of one product's category. */
export async function setPrimaryCategory(db: Pick<PrismaClient, '$transaction'>, productId: string, categoryId: string | null): Promise<void> {
  await db.$transaction(async (tx) => {
    const before = await readPrimaryCategories(tx, [productId])
    await tx.product.update({ where: { id: productId }, data: { categoryId } })
    await movePrimaryCategories(tx, before)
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
