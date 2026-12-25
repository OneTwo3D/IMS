-- expand-only
-- Supplier replacements: how many returned units of a purchase-order line are to be replaced, and how many of those have arrived again.
-- Existing rows are 0 and 0: nothing has been asked for, so every figure stays as it was.
ALTER TABLE "purchase_order_lines"
  ADD COLUMN "qtyReopened" DECIMAL(12,4) NOT NULL DEFAULT 0,
  ADD COLUMN "qtyReplaced" DECIMAL(12,4) NOT NULL DEFAULT 0;

ALTER TABLE "purchase_order_lines"
  ADD CONSTRAINT "purchase_order_lines_replacement_qty_check" CHECK (0 <= "qtyReplaced" AND "qtyReplaced" <= "qtyReopened");
