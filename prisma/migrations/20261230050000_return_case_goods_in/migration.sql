-- expand-only
-- Booking returned goods in on a return case: the question a case can be asking, why units never arrived, and what a
-- booking needs to be retried safely and taken back.
ALTER TABLE "return_cases" ADD COLUMN "openQuestion" TEXT;
ALTER TABLE "return_case_lines" ADD COLUMN "notArrivedReason" TEXT;
ALTER TABLE "return_case_receipts"
  ADD COLUMN "requestFingerprint" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "reversedAt" TIMESTAMP(3),
  ADD COLUMN "reversedById" TEXT,
  ADD COLUMN "reversalRequestId" TEXT;
CREATE UNIQUE INDEX "return_case_receipts_reversalRequestId_key" ON "return_case_receipts"("reversalRequestId");
