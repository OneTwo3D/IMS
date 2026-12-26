-- expand-only
-- prisma-schema-scope-ok: db-native CHECK constraints on po_line_short_closings and po_line_short_closing_bills; Prisma schema cannot represent CHECK predicates
-- Units of a purchase order line closed as never arriving, and the billed units of each closing per supplier bill. Two new, empty tables;
-- an older build reads and writes neither.
CREATE TYPE "PoShortResolution" AS ENUM ('SUPPLIER_REFUND', 'WRITTEN_OFF');

CREATE TABLE "po_line_short_closings" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "requestId" TEXT NOT NULL,
    "poLineId" TEXT NOT NULL,
    "resolution" "PoShortResolution" NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "billedQty" DECIMAL(12,4) NOT NULL,
    "note" TEXT,
    "source" TEXT NOT NULL,
    "reasonId" TEXT,
    "accountCode" TEXT,
    "journalKey" TEXT,
    "journalConnector" TEXT,
    "journalTransitAccount" TEXT,
    "journalBase" DECIMAL(18,6),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneById" TEXT,
    "undoRequestId" TEXT,
    "undoNote" TEXT,

    CONSTRAINT "po_line_short_closings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "po_line_short_closings_qty_check" CHECK ("qty" > 0 AND "billedQty" >= 0 AND "billedQty" <= "qty"),
    CONSTRAINT "po_line_short_closings_undo_check" CHECK (
        ("undoneAt" IS NULL AND "undoneById" IS NULL AND "undoRequestId" IS NULL)
        OR ("undoneAt" IS NOT NULL AND "undoneById" IS NOT NULL AND "undoRequestId" IS NOT NULL))
);

CREATE TABLE "po_line_short_closing_bills" (
    "id" TEXT NOT NULL,
    "closingId" TEXT NOT NULL,
    "purchaseInvoiceId" TEXT,
    "qty" DECIMAL(12,4) NOT NULL,
    "netForeign" DECIMAL(18,6) NOT NULL,
    "transitBase" DECIMAL(18,6) NOT NULL,
    "grirBase" DECIMAL(18,6) NOT NULL,
    "inTransit" BOOLEAN NOT NULL,
    "creditNoteId" TEXT,

    CONSTRAINT "po_line_short_closing_bills_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "po_line_short_closing_bills_qty_check" CHECK ("qty" > 0)
);

CREATE UNIQUE INDEX "po_line_short_closings_requestId_key" ON "po_line_short_closings"("requestId");
CREATE UNIQUE INDEX "po_line_short_closings_undoRequestId_key" ON "po_line_short_closings"("undoRequestId");
CREATE INDEX "po_line_short_closings_poLineId_idx" ON "po_line_short_closings"("poLineId");
CREATE UNIQUE INDEX "po_line_short_closing_bills_closingId_purchaseInvoiceId_key" ON "po_line_short_closing_bills"("closingId", "purchaseInvoiceId");
CREATE INDEX "po_line_short_closing_bills_purchaseInvoiceId_idx" ON "po_line_short_closing_bills"("purchaseInvoiceId");
CREATE INDEX "po_line_short_closing_bills_creditNoteId_idx" ON "po_line_short_closing_bills"("creditNoteId");

ALTER TABLE "po_line_short_closings" ADD CONSTRAINT "po_line_short_closings_poLineId_fkey" FOREIGN KEY ("poLineId") REFERENCES "purchase_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "po_line_short_closing_bills" ADD CONSTRAINT "po_line_short_closing_bills_closingId_fkey" FOREIGN KEY ("closingId") REFERENCES "po_line_short_closings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "po_line_short_closing_bills" ADD CONSTRAINT "po_line_short_closing_bills_purchaseInvoiceId_fkey" FOREIGN KEY ("purchaseInvoiceId") REFERENCES "purchase_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "po_line_short_closing_bills" ADD CONSTRAINT "po_line_short_closing_bills_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "supplier_credit_notes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
