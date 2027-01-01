-- expand-only
-- The supplier's quote gets its own fields, so it no longer writes over the buyer's notes.
ALTER TABLE "purchase_orders"
  ADD COLUMN "supplierQuoteSupplierId" TEXT,
  ADD COLUMN "supplierQuotedAt" TIMESTAMP(3),
  ADD COLUMN "supplierRequestedDelivery" TIMESTAMP(3),
  ADD COLUMN "supplierQuoteShippingMethod" TEXT,
  ADD COLUMN "supplierQuoteNotes" TEXT;

ALTER TABLE "purchase_order_lines"
  ADD COLUMN "supplierRequestedQty" DECIMAL(12,4),
  ADD COLUMN "supplierQuotedQty" DECIMAL(12,4),
  ADD COLUMN "supplierQuoteNote" TEXT;
