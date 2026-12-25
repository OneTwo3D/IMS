-- sales_order_lines.coupon_discount_amount: a line written from now on without a recorded coupon part stores 0, not NULL (NULL reads as "the whole discount is the coupon's").
-- Rows that exist stay as they are (NULL = written before the column existed).
ALTER TABLE "sales_order_lines" ALTER COLUMN "coupon_discount_amount" SET DEFAULT 0;
