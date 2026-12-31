-- expand-only
-- Whether a sales order line sold a gift card. NULL: not recorded.
ALTER TABLE "sales_order_lines" ADD COLUMN "gift_card" BOOLEAN;
