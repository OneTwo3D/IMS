-- expand-only
-- Which way an adjustment reason may move stock: scrap lists offer only reasons that can reduce it.
-- The default covers inserts from the previous release, which does not know the column.
CREATE TYPE "AdjustmentReasonDirection" AS ENUM ('REDUCES', 'ADDS', 'BOTH');
ALTER TABLE "adjustment_reasons" ADD COLUMN "direction" "AdjustmentReasonDirection" NOT NULL DEFAULT 'BOTH';
-- One-off classification of the existing "Found stock" reason; nothing reads the name at run time.
UPDATE "adjustment_reasons" SET "direction" = 'ADDS' WHERE lower(btrim("name", E' \t\r\n')) = 'found stock';
