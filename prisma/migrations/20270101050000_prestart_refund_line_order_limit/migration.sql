-- expand-only
-- The most of a shop refund line's product that may be booked over all refunds of its order: the sum of the order's lines with that product.
-- Empty when the record was made without the order.
ALTER TABLE "prestart_refund_lines" ADD COLUMN "order_quantity_limit" DECIMAL(12,4);
-- When the shop stopped having a refund that goods were already booked from. Empty: not known to be deleted.
ALTER TABLE "prestart_refunds" ADD COLUMN "shop_deleted_at" TIMESTAMP(3);
