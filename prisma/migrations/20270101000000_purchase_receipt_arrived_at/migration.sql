-- expand-only
-- When the goods of a receipt arrived, where that is not when IMS booked it (receivedAt). Read by reports only.
ALTER TABLE "purchase_receipts" ADD COLUMN "arrived_at" TIMESTAMP(3);

-- Receipts already copied from Qoblex: the copy recorded each one's Qoblex receipt instant as its revision. Only the new column is written.
UPDATE "purchase_receipts" AS r
SET "arrived_at" = (a."source_revision"::timestamptz AT TIME ZONE 'UTC')
FROM "qoblex_delta_applied" AS a
WHERE a."source_kind" = 'goods-receipt'
  AND a."line_key" = ''
  AND a."source_revision" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
  AND r."externalKey" = 'manual-receipt:qoblex-grn-' || a."source_id";
