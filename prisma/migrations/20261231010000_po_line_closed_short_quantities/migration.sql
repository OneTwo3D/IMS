-- expand-only
-- prisma-schema-scope-ok: db-native CHECK constraint (purchase_order_lines_closed_short_check); Prisma schema cannot represent CHECK predicates
-- Units of a purchase order line closed as never arriving, and of those the units the supplier had billed. Both are 0 on every existing
-- row, which the constraint accepts (no ordered quantity is negative), and an older build writes neither. NOT VALID then VALIDATE, as in
-- 20261208120000_wms_receipt_event_discarded_status.
ALTER TABLE "purchase_order_lines"
  ADD COLUMN "qtyClosedShort" DECIMAL(12,4) NOT NULL DEFAULT 0,
  ADD COLUMN "qtyClosedBilled" DECIMAL(12,4) NOT NULL DEFAULT 0;

ALTER TABLE "purchase_order_lines"
  ADD CONSTRAINT "purchase_order_lines_closed_short_check"
  CHECK ("qtyClosedBilled" >= 0 AND "qtyClosedBilled" <= "qtyClosedShort" AND "qtyClosedShort" <= "qty") NOT VALID;

ALTER TABLE "purchase_order_lines"
  VALIDATE CONSTRAINT "purchase_order_lines_closed_short_check";
