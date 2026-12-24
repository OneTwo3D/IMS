-- expand-only
-- The cart comparison: one result per shop order and kind, and the product prices seen over time, which are the evidence that a price changed.
CREATE TABLE "cart_comparison_results" (
    "id" TEXT NOT NULL,
    "salesOrderId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "cause" TEXT,
    "skipReason" TEXT,
    "region" TEXT NOT NULL,
    "tradeAccount" BOOLEAN NOT NULL,
    "currency" TEXT NOT NULL,
    "orderCreatedAt" TIMESTAMP(3) NOT NULL,
    "parts" JSONB NOT NULL,
    "marks" JSONB NOT NULL,
    "recordedFxRate" DECIMAL(18,8),
    "imsFxRate" DECIMAL(18,8),
    "fxRateDiffers" BOOLEAN NOT NULL,
    "surchargePercent" DECIMAL(5,2),
    "surchargeDiffers" BOOLEAN NOT NULL DEFAULT false,
    "wooScheme" TEXT,
    "imsScheme" TEXT,
    "trace" JSONB,
    "engineVersion" INTEGER NOT NULL,
    "comparedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_comparison_results_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cart_comparison_results_salesOrderId_kind_key" ON "cart_comparison_results"("salesOrderId", "kind");
CREATE INDEX "cart_comparison_results_comparedAt_idx" ON "cart_comparison_results"("comparedAt");

ALTER TABLE "cart_comparison_results" ADD CONSTRAINT "cart_comparison_results_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "cart_price_observations" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "regularPrice" DECIMAL(12,4),
    "salePrice" DECIMAL(12,4),
    "firstSeenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_price_observations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "cart_price_observations_productId_firstSeenAt_idx" ON "cart_price_observations"("productId", "firstSeenAt");
