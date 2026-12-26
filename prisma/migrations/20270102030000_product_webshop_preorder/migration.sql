-- expand-only
-- "Webshop pre-order": the webshop sells a sold-out product only where it carries this mark. No backfill: every product starts unmarked.
ALTER TABLE "products" ADD COLUMN "webshopPreorder" BOOLEAN NOT NULL DEFAULT false;
