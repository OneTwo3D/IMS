-- Intentionally a no-op that guarantees the column: this migration was first committed under the earlier timestamp (20261207120000_wms_push_link_header_applied_for),
-- renamed, and renamed back; the repository guard forbids removing either directory once committed, so both stay and both are idempotent.
ALTER TABLE "wms_order_push_links" ADD COLUMN IF NOT EXISTS "header_applied_for" TIMESTAMP(3);
