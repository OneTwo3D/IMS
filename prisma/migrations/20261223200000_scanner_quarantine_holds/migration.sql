-- expand-only
-- Holds placed on quarantine stock from the handheld scanner. A new table only: the previous release does not know it.
CREATE TABLE "quarantine_holds" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "qty" DECIMAL(14,6) NOT NULL,
    "reason" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedById" TEXT,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "quarantine_holds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "quarantine_holds_requestId_key" ON "quarantine_holds"("requestId");
CREATE INDEX "quarantine_holds_warehouseId_productId_idx" ON "quarantine_holds"("warehouseId", "productId");
CREATE INDEX "quarantine_holds_productId_idx" ON "quarantine_holds"("productId");

ALTER TABLE "quarantine_holds" ADD CONSTRAINT "quarantine_holds_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quarantine_holds" ADD CONSTRAINT "quarantine_holds_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
