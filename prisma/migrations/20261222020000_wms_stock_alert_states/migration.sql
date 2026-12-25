-- expand-only
-- One row per SKU that currently differs between IMS and the WMS: how long it has differed and what was last alerted.
CREATE TABLE "wms_stock_alert_states" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "delta" DECIMAL(12,4) NOT NULL,
    "consecutiveRuns" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "alertedDelta" DECIMAL(12,4),
    "alertedAt" TIMESTAMP(3),

    CONSTRAINT "wms_stock_alert_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "wms_stock_alert_states_connector_warehouseId_subjectKey_key" ON "wms_stock_alert_states"("connector", "warehouseId", "subjectKey");
