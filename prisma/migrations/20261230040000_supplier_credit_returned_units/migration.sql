-- expand-only
-- The units of each order line a return-generated supplier credit note was drafted for. NULL on credits raised before this column and on
-- credits whose units cannot be told (manual credits, a draft cut short by other credits).
ALTER TABLE "supplier_credit_notes" ADD COLUMN "returned_units" JSONB;
