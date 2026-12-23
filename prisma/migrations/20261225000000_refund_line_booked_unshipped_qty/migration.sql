-- expand-only
-- How many of a refund line's units were booked as unshipped. NULL on every existing row: booked before the column, which reads as shipped-first. No backfill, no default, no table rewrite.
ALTER TABLE "sales_order_refund_lines" ADD COLUMN "booked_unshipped_qty" DECIMAL(12,4);
