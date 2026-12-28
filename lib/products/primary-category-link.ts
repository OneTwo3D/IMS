import { Prisma } from '@/app/generated/prisma/client'

/**
 * `Product.categoryId` IS THE PRIMARY CATEGORY, AND ONE OF THE PRODUCT'S CATEGORY LINKS once it has any. EVERY WRITER of `categoryId` on an existing product calls this after its write, in the
 * same transaction where it has one. It only adds the missing link: a product without links gets none, and a cleared primary leaves the links as they are. A new product has no links.
 */
type Client = Pick<Prisma.TransactionClient, '$executeRaw'>

const link = (client: Client, which: Prisma.Sql) => client.$executeRaw`
  INSERT INTO "product_category_links" ("productId", "categoryId")
  SELECT p."id", p."categoryId" FROM "products" p
  WHERE ${which} AND p."categoryId" IS NOT NULL AND EXISTS (SELECT 1 FROM "product_category_links" l WHERE l."productId" = p."id")
  ON CONFLICT DO NOTHING`

export async function linkPrimaryCategories(client: Client, productIds: readonly string[]): Promise<void> {
  if (productIds.length > 0) await link(client, Prisma.sql`p."id" = ANY(${[...productIds]}::text[])`)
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
