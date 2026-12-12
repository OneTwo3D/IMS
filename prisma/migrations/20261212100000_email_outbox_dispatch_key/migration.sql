-- expand-only
-- A LIFETIME dispatch key on the email outbox. `email_outbox_undelivered_reference_uq` is a PARTIAL unique index whose predicate ends at
-- delivery, so an enqueue replayed after the first copy reached SENT (a Xero INVOICE_EMAIL entry reclaimed after a stale lock) was accepted
-- and the customer was emailed twice. A caller that can be replayed now mints a key where it chooses the effect (the accounting entry id),
-- and this unique index, which has no status predicate, refuses the second insert for ever.
--
-- ADDITIVE ONLY. One nullable column with no default and one unique index on it. Every existing row has NULL, and Postgres treats NULLs as
-- distinct in a unique index, so the index cannot meet a duplicate and the migration succeeds on any database, including one that already
-- holds duplicate (kind, referenceType, referenceId) rows. Nothing is backfilled: only new enqueues that pass a key are covered, and a
-- deliberate send (an operator's resend, dispatch and storefront mail) passes none, so it is unaffected. email_outbox is a small queue
-- table, so a plain (non-concurrent) CREATE UNIQUE INDEX is acceptable and the previous release, which never writes the column, keeps working.
ALTER TABLE "email_outbox" ADD COLUMN "dispatchKey" TEXT;

CREATE UNIQUE INDEX "email_outbox_dispatchKey_key" ON "email_outbox"("dispatchKey");
