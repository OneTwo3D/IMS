-- expand-only
-- Records whether a supplier return has been posted to the supplier. Existing rows stay NULL: they are never listed as waiting.
CREATE TYPE "SupplierReturnState" AS ENUM ('AWAITING_SHIPMENT', 'SHIPPED');

ALTER TABLE "purchase_returns"
  ADD COLUMN "state" "SupplierReturnState",
  ADD COLUMN "shippedAt" TIMESTAMP(3),
  ADD COLUMN "carrier" TEXT,
  ADD COLUMN "trackingNumber" TEXT,
  ADD COLUMN "shippedById" TEXT;

CREATE INDEX "purchase_returns_state_shippedAt_idx" ON "purchase_returns"("state", "shippedAt");
