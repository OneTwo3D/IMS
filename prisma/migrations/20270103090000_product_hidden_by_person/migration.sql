-- expand-only
-- Who hid a product from the webshop and since when, and for a translation of a product's text what it was made from. Expand only: nullable columns and one with a constant default, so no table is
-- rewritten and the running release is not affected.
ALTER TABLE "products" ADD COLUMN "hidden_by_person_at" TIMESTAMP(3), ADD COLUMN "hidden_by_person_id" TEXT;
ALTER TABLE "product_copies" ADD COLUMN "source_parts" JSONB, ADD COLUMN "origin_unknown" BOOLEAN NOT NULL DEFAULT false;
