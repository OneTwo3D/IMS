-- expand-only
-- Invoice PDFs that IMS renders itself: who made each stored document, its language, version and frozen facts. Every column has a default
-- or is nullable, so the previous release keeps reading and writing these tables unchanged.
ALTER TABLE "sales_order_invoice_documents"
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'LEDGER',
  ADD COLUMN "language" TEXT,
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "facts" JSONB;

ALTER TABLE "invoice_document_fetch_states"
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'LEDGER';
