-- Record which accounting sync rows of a posting key existed when an operator marked the refusal handled.
--
-- The unmark must tell "IMS queued or posted this again AFTER the mark" from "this was already here". A sync row's createdAt is the
-- inserting transaction's START time, so a payment enqueue that began before the mark and waited on the key lock inserts after the
-- mark with an earlier createdAt; comparing it with the mark's time misreads it as history. A set of ids has no clock in it.
-- One nullable JSONB column, no default, no backfill: NULL = the mark predates the column (the unmark fails closed).
-- Expand-only and metadata-only; a predecessor binary that does not know it is unaffected.
ALTER TABLE "accounting_posting_refusals" ADD COLUMN "markedSyncRowIds" JSONB;
