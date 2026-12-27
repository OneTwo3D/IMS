-- expand-only
-- Supplier credits entered by hand, linked to closed missing units: which linked notes a person entered (an undo keeps those), and the
-- request ids of the writes that link them.
ALTER TABLE "po_line_short_closing_bills" ADD COLUMN "creditNoteByHand" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "po_short_credit_requests" (
    "requestId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "creditNoteId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "po_short_credit_requests_pkey" PRIMARY KEY ("requestId")
);
