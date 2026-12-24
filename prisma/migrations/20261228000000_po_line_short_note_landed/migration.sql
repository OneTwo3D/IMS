-- expand-only
-- What must have landed on the line for a "coming later" note to be over. Null on notes written before this column.
ALTER TABLE "po_line_short_notes" ADD COLUMN "coversLandedQty" DECIMAL(18,6);
