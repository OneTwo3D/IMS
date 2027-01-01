-- expand-only
-- Since when the shop has not shown the product. Expand only: a nullable column with no default, so the table is not rewritten and the running release is not affected.
ALTER TABLE "products" ADD COLUMN "shop_hidden_since" TIMESTAMP(3);
