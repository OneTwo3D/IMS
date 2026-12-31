-- expand-only
-- The shop's own refund time, for reports. NULL on every existing row.
ALTER TABLE "sales_order_refunds" ADD COLUMN "shop_refunded_at" TIMESTAMP(3);

-- Sales reports filter by the shop's order date (else createdAt, which is already indexed).
CREATE INDEX "sales_orders_externalCreatedAt_idx" ON "sales_orders"("externalCreatedAt");
