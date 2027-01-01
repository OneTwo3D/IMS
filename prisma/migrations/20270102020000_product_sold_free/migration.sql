-- expand-only
-- "Sold free of charge": the webshop refuses a product with a price of 0 unless it carries this mark. No backfill: every product starts unmarked.
ALTER TABLE "products" ADD COLUMN "soldFree" BOOLEAN NOT NULL DEFAULT false;
