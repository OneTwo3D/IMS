-- expand-only
-- The other addresses a shop has for the same picture bytes. A new column with a default, on a table only the product editor and the product import write.
ALTER TABLE "product_media" ADD COLUMN "source_aliases" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
