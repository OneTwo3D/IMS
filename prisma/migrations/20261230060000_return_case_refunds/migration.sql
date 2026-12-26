-- expand-only
-- Refunds from a return case: the case's own hold on an order, the units confirmed as not to be sent, why money went
-- back before the goods, which refund pays an amount without an item, and the reference of a payment made by hand.
ALTER TABLE "sales_orders" ADD COLUMN "returnHoldAt" TIMESTAMP(3);
ALTER TABLE "return_case_lines"
  ADD COLUMN "stoppedQty" DECIMAL(12,4) NOT NULL DEFAULT 0,
  ADD COLUMN "payBeforeGoodsReason" TEXT;
ALTER TABLE "return_case_amounts" ADD COLUMN "refundId" TEXT;
ALTER TABLE "sales_order_refunds" ADD COLUMN "settlement_reference" TEXT;
ALTER TABLE "sales_order_refunds" ADD COLUMN "return_case_cover" JSONB;
