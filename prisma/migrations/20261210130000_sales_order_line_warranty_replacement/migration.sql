-- Same column as 20261210090000_sales_order_line_warranty_replacement, restated idempotently: that migration sorts before the newest one on development and an earlier name of this one was pushed on the branch, so both directories stay. A no-op wherever the column already exists.
ALTER TABLE "sales_order_lines" ADD COLUMN IF NOT EXISTS "warranty_replacement" BOOLEAN NOT NULL DEFAULT false;
