-- expand-only
-- The product editor's working copy (one per language) and the immutable publications the webshop shows. A product's copies and publications go with the product.
-- Product.discontinuedRule and successorProductId: what becomes of a discontinued product's page.
-- CreateEnum
CREATE TYPE "CopyState" AS ENUM ('DRAFT', 'IN_REVIEW', 'APPROVED');

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "catalogueVisible" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "discontinuedRule" TEXT,
ADD COLUMN     "successorProductId" TEXT;

-- CreateTable
CREATE TABLE "product_copies" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "shortDescription" TEXT,
    "description" TEXT,
    "specs" JSONB NOT NULL DEFAULT '[]',
    "seo" JSONB NOT NULL DEFAULT '{}',
    "state" "CopyState" NOT NULL DEFAULT 'DRAFT',
    "origin" TEXT NOT NULL DEFAULT 'person',
    "sourceHash" TEXT,
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "lockedByPerson" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_copies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_publications" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_publications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_copies_productId_locale_key" ON "product_copies"("productId", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "product_copies_locale_slug_key" ON "product_copies"("locale", "slug");

-- CreateIndex
CREATE INDEX "product_publications_publishedAt_idx" ON "product_publications"("publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "product_publications_productId_version_key" ON "product_publications"("productId", "version");

-- CreateIndex
CREATE INDEX "products_successorProductId_idx" ON "products"("successorProductId");

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_successorProductId_fkey" FOREIGN KEY ("successorProductId") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_copies" ADD CONSTRAINT "product_copies_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_publications" ADD CONSTRAINT "product_publications_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "products" ADD CONSTRAINT "products_discontinuedRule_check" CHECK ("discontinuedRule" IN ('keep', 'redirect', 'gone'));
ALTER TABLE "products" ADD CONSTRAINT "products_successorProductId_not_itself_check" CHECK ("successorProductId" <> "id");
