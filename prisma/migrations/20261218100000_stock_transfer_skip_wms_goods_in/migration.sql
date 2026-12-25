-- expand-only
-- Additive: a per-transfer "book only, no goods-in notice" flag (default false = today's behaviour) and who set it.
ALTER TABLE "stock_transfers" ADD COLUMN "skipWmsGoodsIn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "stock_transfers" ADD COLUMN "skipWmsGoodsInById" TEXT;
