-- expand-only
-- Brands, tags, category links and category pages, attributes and what products hold of them. Every new table is empty; `products` gets one nullable column without a default and no foreign key
-- (a brand in use is kept by row locks, lib/domain/product-master/taxonomy/). Its index is in the next migration, built concurrently.
-- AlterTable
ALTER TABLE "products" ADD COLUMN     "brandId" TEXT;

-- CreateTable
CREATE TABLE "brands" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "name_normalized" TEXT NOT NULL,
    "copy" JSONB NOT NULL DEFAULT '{}',
    "logoMediaKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_tags" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "name_normalized" TEXT NOT NULL,
    "copy" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_tag_links" (
    "productId" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,

    CONSTRAINT "product_tag_links_pkey" PRIMARY KEY ("productId","tagId")
);

-- CreateTable
CREATE TABLE "product_category_links" (
    "productId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,

    CONSTRAINT "product_category_links_pkey" PRIMARY KEY ("productId","categoryId")
);

-- CreateTable
CREATE TABLE "product_category_copies" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "seo" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "product_category_copies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_attributes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" JSONB NOT NULL,
    "type" TEXT NOT NULL,
    "unit" TEXT,
    "usedForVariations" BOOLEAN NOT NULL DEFAULT false,
    "filterable" BOOLEAN NOT NULL DEFAULT false,
    "swatchKind" TEXT NOT NULL DEFAULT 'none',
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_attributes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_attribute_values" (
    "id" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" JSONB NOT NULL,
    "swatchHex" TEXT,
    "swatchMediaKey" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "product_attribute_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_attribute_assignments" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "attributeType" TEXT NOT NULL,
    "valueId" TEXT,
    "text" JSONB,
    "number" DECIMAL(18,6),
    "yesNo" BOOLEAN,
    "linkedProductId" TEXT,

    CONSTRAINT "product_attribute_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "brands_name_normalized_key" ON "brands"("name_normalized");

-- CreateIndex
CREATE UNIQUE INDEX "product_tags_name_normalized_key" ON "product_tags"("name_normalized");

-- CreateIndex
CREATE INDEX "product_tag_links_tagId_idx" ON "product_tag_links"("tagId");

-- CreateIndex
CREATE INDEX "product_category_links_categoryId_idx" ON "product_category_links"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "product_category_copies_categoryId_locale_key" ON "product_category_copies"("categoryId", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "product_category_copies_locale_slug_key" ON "product_category_copies"("locale", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "product_attributes_code_key" ON "product_attributes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "product_attributes_id_type_key" ON "product_attributes"("id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "product_attribute_values_attributeId_code_key" ON "product_attribute_values"("attributeId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "product_attribute_values_id_attributeId_key" ON "product_attribute_values"("id", "attributeId");

-- CreateIndex
CREATE INDEX "product_attribute_assignments_productId_idx" ON "product_attribute_assignments"("productId");

-- CreateIndex
CREATE INDEX "product_attribute_assignments_attributeId_valueId_idx" ON "product_attribute_assignments"("attributeId", "valueId");

-- CreateIndex
CREATE INDEX "product_attribute_assignments_linkedProductId_idx" ON "product_attribute_assignments"("linkedProductId");

-- CreateIndex
CREATE UNIQUE INDEX "product_attribute_assignments_productId_attributeId_valueId_key" ON "product_attribute_assignments"("productId", "attributeId", "valueId");

-- AddForeignKey
ALTER TABLE "product_tag_links" ADD CONSTRAINT "product_tag_links_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_tag_links" ADD CONSTRAINT "product_tag_links_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "product_tags"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_category_links" ADD CONSTRAINT "product_category_links_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_category_links" ADD CONSTRAINT "product_category_links_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "product_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_category_copies" ADD CONSTRAINT "product_category_copies_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "product_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_attribute_values" ADD CONSTRAINT "product_attribute_values_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "product_attributes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_linkedProductId_fkey" FOREIGN KEY ("linkedProductId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_attributeId_attributeType_fkey" FOREIGN KEY ("attributeId", "attributeType") REFERENCES "product_attributes"("id", "type") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_valueId_attributeId_fkey" FOREIGN KEY ("valueId", "attributeId") REFERENCES "product_attribute_values"("id", "attributeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One assignment holds exactly the column that fits its attribute's type (held equal to the attribute's type by the composite foreign key).
ALTER TABLE "product_attributes" ADD CONSTRAINT "product_attributes_type_check" CHECK ("type" IN ('list', 'text', 'number', 'yes_no', 'product'));
ALTER TABLE "product_attributes" ADD CONSTRAINT "product_attributes_swatchKind_check" CHECK ("swatchKind" IN ('none', 'colour', 'image'));
ALTER TABLE "product_attribute_values" ADD CONSTRAINT "product_attribute_values_swatchHex_check" CHECK ("swatchHex" ~ '^#[0-9a-f]{6}$');
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_fits_type_check" CHECK (
  num_nonnulls("valueId", "text", "number", "yesNo", "linkedProductId") = 1
  AND CASE "attributeType"
    WHEN 'list' THEN "valueId" IS NOT NULL
    WHEN 'text' THEN "text" IS NOT NULL
    WHEN 'number' THEN "number" IS NOT NULL
    WHEN 'yes_no' THEN "yesNo" IS NOT NULL
    WHEN 'product' THEN "linkedProductId" IS NOT NULL
    ELSE false
  END
);
ALTER TABLE "product_attribute_assignments" ADD CONSTRAINT "product_attribute_assignments_not_itself_check" CHECK ("linkedProductId" <> "productId");
-- Every type but a list holds one row per product and attribute.
CREATE UNIQUE INDEX "product_attribute_assignments_one_without_value_key" ON "product_attribute_assignments"("productId", "attributeId") WHERE "valueId" IS NULL;

-- A slug is unique per language among the brands, and among the tags.
CREATE UNIQUE INDEX "brands_slug_en_key" ON "brands" (("copy" -> 'en' ->> 'slug'));
CREATE UNIQUE INDEX "brands_slug_de_key" ON "brands" (("copy" -> 'de' ->> 'slug'));
CREATE UNIQUE INDEX "brands_slug_fr_key" ON "brands" (("copy" -> 'fr' ->> 'slug'));
CREATE UNIQUE INDEX "brands_slug_es_key" ON "brands" (("copy" -> 'es' ->> 'slug'));
CREATE UNIQUE INDEX "product_tags_slug_en_key" ON "product_tags" (("copy" -> 'en' ->> 'slug'));
CREATE UNIQUE INDEX "product_tags_slug_de_key" ON "product_tags" (("copy" -> 'de' ->> 'slug'));
CREATE UNIQUE INDEX "product_tags_slug_fr_key" ON "product_tags" (("copy" -> 'fr' ->> 'slug'));
CREATE UNIQUE INDEX "product_tags_slug_es_key" ON "product_tags" (("copy" -> 'es' ->> 'slug'));
