-- expand-only
-- The by-hand check of an EORI number that was accepted unchecked: who did it and when. No backfill: nothing has been checked.
ALTER TABLE "cart_checkouts" ADD COLUMN "business_id_checked_at" TIMESTAMP(3), ADD COLUMN "business_id_checked_by_id" TEXT;
