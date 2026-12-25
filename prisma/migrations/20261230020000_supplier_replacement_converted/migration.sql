-- expand-only
-- Supplier replacements the supplier will credit instead: how many units of a value row were given up for a credit. The column is 0 on every
-- existing row, so the widened check reads the same for them as the one it replaces.
ALTER TABLE "purchase_return_replacement_values" ADD COLUMN "qtyCancelled" DECIMAL(14,6) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_return_replacement_values" DROP CONSTRAINT "purchase_return_replacement_values_qty_check";
ALTER TABLE "purchase_return_replacement_values" ADD CONSTRAINT "purchase_return_replacement_values_qty_check" CHECK (0 <= "qtyReplaced" AND 0 <= "qtyCancelled" AND "qtyReplaced" + "qtyCancelled" <= "qty");
