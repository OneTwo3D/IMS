-- expand-only
-- Whether a product is a gift card. NULL: nobody has said (read as not).
ALTER TABLE "products" ADD COLUMN "gift_card" BOOLEAN;

-- Products that already sold a line recorded as a gift card (from the shop's own line flag or an operator's answer) are gift cards.
-- Writes only the new column, only where it is empty; no order line is touched.
UPDATE "products" AS p SET "gift_card" = true
WHERE p."gift_card" IS NULL
  AND EXISTS (SELECT 1 FROM "sales_order_lines" AS l WHERE l."productId" = p."id" AND l."gift_card" IS TRUE);
