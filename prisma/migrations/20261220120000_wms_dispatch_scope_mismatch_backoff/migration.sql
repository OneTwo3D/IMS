-- Back-off and cap for the mixed-warehouse despatch scope mismatch re-poll. EXPAND-ONLY / ADDITIVE: two new columns on wms_order_push_links, one nullable and one NOT NULL with
-- a constant default (PostgreSQL adds it without rewriting the table). No existing row, column, index or constraint is changed; no backfill (0 / NULL is "no streak"); safe to
-- apply before the code that reads it ships, and a build from before it simply ignores both columns.
ALTER TABLE "wms_order_push_links" ADD COLUMN "dispatch_scope_mismatch_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "wms_order_push_links" ADD COLUMN "dispatch_scope_mismatch_next_at" TIMESTAMP(3);
