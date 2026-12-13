-- Keep a trace of the last "marked handled" on a refused posting that an operator unmarks.
--
-- The unmark clears resolvedBy / resolutionNote (the hand-posted ledger reference) so that the reopened refusal is
-- outstanding again; without a trace the reference and the name of the person who marked it are lost with the mistake.
-- Four nullable columns, no default, no backfill: NULL means "never unmarked", which is true of every row that exists
-- today. Expand-only and metadata-only; a predecessor binary that does not know them is unaffected.
ALTER TABLE "accounting_posting_refusals" ADD COLUMN "lastMarkedBy" TEXT;
ALTER TABLE "accounting_posting_refusals" ADD COLUMN "lastMarkedAt" TIMESTAMP(3);
ALTER TABLE "accounting_posting_refusals" ADD COLUMN "lastMarkNote" TEXT;
ALTER TABLE "accounting_posting_refusals" ADD COLUMN "unmarkedAt" TIMESTAMP(3);
