-- expand-only
ALTER TABLE "cart_checkouts" ADD COLUMN "business_id_to_check" BOOLEAN NOT NULL DEFAULT false;

-- What the list and the count of "Webshop checkouts to check" can hold: flagged, paid with no order yet, or an EORI number still to be checked.
-- Prisma cannot express a partial index.
CREATE INDEX "cart_checkouts_needing_staff_idx" ON "cart_checkouts" ("created_at", "id")
  WHERE "needs_attention_at" IS NOT NULL OR "status" = 'PAID' OR ("business_id_to_check" AND "business_id_checked_at" IS NULL);
