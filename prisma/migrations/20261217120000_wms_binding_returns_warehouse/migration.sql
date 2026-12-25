-- expand-only
-- Additive: a nullable per-binding returns warehouse. Null keeps today's behaviour (returns land in the binding's own warehouse).
ALTER TABLE "external_wms_bindings" ADD COLUMN "returnsWarehouseId" TEXT;

CREATE INDEX "external_wms_bindings_returnsWarehouseId_idx" ON "external_wms_bindings"("returnsWarehouseId");

ALTER TABLE "external_wms_bindings"
  ADD CONSTRAINT "external_wms_bindings_returnsWarehouseId_fkey"
  FOREIGN KEY ("returnsWarehouseId") REFERENCES "warehouses"("id")
  ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

-- New nullable column: no existing row references a warehouse, so validation is instant.
ALTER TABLE "external_wms_bindings" VALIDATE CONSTRAINT "external_wms_bindings_returnsWarehouseId_fkey";
