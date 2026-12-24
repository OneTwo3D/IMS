-- expand-only
-- Supplier return reasons (a configured list, with four to start with), and the reason and outcome of a return made on the handheld scanner.
-- Existing returns keep both null.
CREATE TYPE "SupplierReturnOutcome" AS ENUM ('CREDIT', 'REPLACEMENT');

CREATE TABLE "supplier_return_reasons" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_return_reasons_pkey" PRIMARY KEY ("id")
);

INSERT INTO "supplier_return_reasons" ("id", "name", "sortOrder", "updatedAt") VALUES
  ('srr_damaged', 'Damaged', 0, CURRENT_TIMESTAMP),
  ('srr_wrong_item', 'Wrong item', 1, CURRENT_TIMESTAMP),
  ('srr_poor_quality', 'Poor quality', 2, CURRENT_TIMESTAMP),
  ('srr_other', 'Other', 3, CURRENT_TIMESTAMP);

ALTER TABLE "purchase_returns" ADD COLUMN "reasonId" TEXT;
ALTER TABLE "purchase_returns" ADD COLUMN "outcome" "SupplierReturnOutcome";

CREATE INDEX "purchase_returns_reasonId_idx" ON "purchase_returns"("reasonId");

ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_reasonId_fkey" FOREIGN KEY ("reasonId") REFERENCES "supplier_return_reasons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
