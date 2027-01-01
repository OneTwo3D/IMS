import type { Prisma } from '@/app/generated/prisma/client'

/** Says that a product's pictures or their texts changed. Not `product.update`: a picture is not a change of the product, and updatedAt stays for the scanner feed and an open CSV edit. */
export async function raiseMediaVersion(tx: Prisma.TransactionClient, productId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "products" SET "media_version" = "media_version" + 1 WHERE "id" = ${productId}`
}
