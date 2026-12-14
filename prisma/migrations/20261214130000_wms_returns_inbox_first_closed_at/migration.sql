-- When an operator FIRST closed a returns-inbox row as Replaced or Refunded only, and never cleared: the parcel ledger's fence ("a row closed before a refund existed was an earlier return's") reads it, so a re-close, or a trip back through New, cannot move a row past a refund made in between. ADDITIVE ONLY: one nullable column.
ALTER TABLE "wms_returns_inbox" ADD COLUMN "first_closed_at" TIMESTAMP(3);
-- Backfill: the existing Replaced / Refunded only rows keep the time they were resolved at (the best record of their close).
UPDATE "wms_returns_inbox" SET "first_closed_at" = "resolved_at" WHERE "status" IN ('REPLACED', 'REFUNDED_ONLY') AND "resolved_at" IS NOT NULL;
