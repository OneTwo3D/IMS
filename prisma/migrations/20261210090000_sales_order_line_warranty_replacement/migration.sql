-- Warranty replacement lines: set at import when a line is fully discounted by a configured warranty coupon. Additive, default false (behaviour unchanged).
ALTER TABLE "sales_order_lines" ADD COLUMN "warranty_replacement" BOOLEAN NOT NULL DEFAULT false;
