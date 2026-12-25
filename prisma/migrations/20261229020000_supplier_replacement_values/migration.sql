-- expand-only
-- Supplier replacements: the value that left on a return the supplier is to replace (one row per return line and consumed cost layer), and the
-- mark on the cost layers a replacement lays, and how many of a receipt line's units were replacements. No existing row's values change: the
-- table is new, the cost layer column is NULL and the receipt line column is 0.
CREATE TABLE "purchase_return_replacement_values" (
  "id" TEXT NOT NULL,
  "returnLineId" TEXT NOT NULL,
  "poLineId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "sourceCostLayerId" TEXT,
  "qty" DECIMAL(14,6) NOT NULL,
  "qtyReplaced" DECIMAL(14,6) NOT NULL DEFAULT 0,
  "unitCostBase" DECIMAL(18,6) NOT NULL,
  "goodsUnitCostBase" DECIMAL(18,6),
  "fxRateToBase" DECIMAL(18,8),
  "fxRateSource" TEXT,
  "postedBase" DECIMAL(18,2) NOT NULL,
  "grirBase" DECIMAL(18,6) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_return_replacement_values_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_return_replacement_values_qty_check" CHECK (0 <= "qtyReplaced" AND "qtyReplaced" <= "qty")
);

CREATE UNIQUE INDEX "purchase_return_replacement_values_returnLineId_seq_key" ON "purchase_return_replacement_values"("returnLineId", "seq");
CREATE INDEX "purchase_return_replacement_values_poLineId_idx" ON "purchase_return_replacement_values"("poLineId");
CREATE INDEX "purchase_return_replacement_values_returnLineId_idx" ON "purchase_return_replacement_values"("returnLineId");
CREATE INDEX "purchase_return_replacement_values_sourceCostLayerId_idx" ON "purchase_return_replacement_values"("sourceCostLayerId");

ALTER TABLE "purchase_return_replacement_values" ADD CONSTRAINT "purchase_return_replacement_values_returnLineId_fkey" FOREIGN KEY ("returnLineId") REFERENCES "purchase_return_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_return_replacement_values" ADD CONSTRAINT "purchase_return_replacement_values_poLineId_fkey" FOREIGN KEY ("poLineId") REFERENCES "purchase_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_return_replacement_values" ADD CONSTRAINT "purchase_return_replacement_values_sourceCostLayerId_fkey" FOREIGN KEY ("sourceCostLayerId") REFERENCES "cost_layers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "cost_layers" ADD COLUMN "replacementValueId" TEXT;
CREATE INDEX "cost_layers_replacementValueId_idx" ON "cost_layers"("replacementValueId");
ALTER TABLE "cost_layers" ADD CONSTRAINT "cost_layers_replacementValueId_fkey" FOREIGN KEY ("replacementValueId") REFERENCES "purchase_return_replacement_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "purchase_receipt_lines" ADD COLUMN "qtyReplacement" DECIMAL(12,4) NOT NULL DEFAULT 0;
