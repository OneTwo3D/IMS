-- expand-only
-- The coupon codes a webshop order was priced with, kept where staff cannot edit them: the first sales invoice is judged by them.
ALTER TABLE "cart_checkouts" ADD COLUMN "coupon_codes" TEXT[] NOT NULL DEFAULT '{}';
