-- expand-only
-- "The rest is coming later" notes on purchase order lines, by request id, so that a repeat is recognised.
CREATE TABLE "po_line_short_notes" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "poLineId" TEXT NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "po_line_short_notes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "po_line_short_notes_requestId_key" ON "po_line_short_notes"("requestId");

CREATE INDEX "po_line_short_notes_poLineId_idx" ON "po_line_short_notes"("poLineId");

ALTER TABLE "po_line_short_notes" ADD CONSTRAINT "po_line_short_notes_poLineId_fkey" FOREIGN KEY ("poLineId") REFERENCES "purchase_order_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
