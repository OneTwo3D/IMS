-- Coupon discounts on the discount account: two nullable, additive columns (no default, no backfill, no table rewrite).
--
-- sales_order_lines.coupon_discount_amount: the part of the line discount that came from a storefront coupon, recorded at import. An update of a coupon-shaped invoice splits only this part;
-- a discount an operator adds by hand afterwards stays netted. NULL (every existing row) = the whole line discount is read as the coupon's, as before.
-- sales_order_refund_lines.coupon_discount_share: the coupon discount a refund line handed back, fixed when its credit note is first built, so later refunds of the line are based on what was
-- actually returned and a deleted refund cannot shift them. NULL = not decided.
ALTER TABLE "sales_order_lines" ADD COLUMN "coupon_discount_amount" DECIMAL(18,4);
ALTER TABLE "sales_order_refund_lines" ADD COLUMN "coupon_discount_share" DECIMAL(18,4);
