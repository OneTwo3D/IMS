-- expand-only
-- The media store: pictures and downloads of a product (files under PRODUCT_MEDIA_STORAGE_DIR).
-- AlterTable
ALTER TABLE "products" ADD COLUMN     "media_version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "product_media" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "bytesSha256" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "position" INTEGER NOT NULL DEFAULT 0,
    "alt" JSONB NOT NULL DEFAULT '{}',
    "title" JSONB NOT NULL DEFAULT '{}',
    "sourceUrl" TEXT,
    "externalImageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_media_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_media_storageKey_key" ON "product_media"("storageKey");

-- CreateIndex
CREATE INDEX "product_media_productId_kind_position_idx" ON "product_media"("productId", "kind", "position");

-- CreateIndex
CREATE UNIQUE INDEX "product_media_productId_bytesSha256_key" ON "product_media"("productId", "bytesSha256");

-- AddForeignKey
ALTER TABLE "product_media" ADD CONSTRAINT "product_media_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A kind is one of the two.
ALTER TABLE "product_media" ADD CONSTRAINT "product_media_kind_check" CHECK ("kind" IN ('image', 'download'));
