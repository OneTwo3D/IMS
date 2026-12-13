-- expand-only
-- OPERATOR CONFIRMATION OF AN OPERATOR-ASSERTED JOURNAL, AND THE PARKED UNEARNED-REVENUE REVERSAL IT RELEASES.
--
-- A refund whose unearned-revenue reversal rests on an UNEARNED_REV_REVERSAL journal an operator only typed a document
-- id for no longer counts that journal silently: it parks its own reversal (sales_order_refunds.unearned_reversal_parked_amount
-- holds what it would have reversed) and the daily-batch deferred-revenue true-up holds the order out, until an operator
-- confirms the journal in the ledger. The confirmation is one row per sync row (UNIQUE sync_log_id, which is what makes
-- the action idempotent). No foreign key: retention hard-deletes sync rows.
-- Additive only: a new table and a nullable column; the previous release neither reads nor writes either (it keeps
-- counting asserted journals, its old behaviour). No backfill: nothing is parked until a refund is staged.
CREATE TABLE "accounting_journal_confirmations" (
    "id" TEXT NOT NULL,
    "sync_log_id" TEXT NOT NULL,
    "confirmed_amount" DECIMAL(18,4) NOT NULL,
    "confirmed_by_user_id" TEXT NOT NULL,
    "confirmed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,

    CONSTRAINT "accounting_journal_confirmations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "accounting_journal_confirmations_sync_log_id_key" ON "accounting_journal_confirmations"("sync_log_id");

ALTER TABLE "sales_order_refunds" ADD COLUMN "unearned_reversal_parked_amount" DECIMAL(18,4);

-- Partial index: the accounting invariants read refunds with a parked reversal (OR'd with allocation_basis_unresolved, which has its own
-- partial index); the column is NULL on almost every refund, so only the parked ones are indexed.
CREATE INDEX "sales_order_refunds_unearned_reversal_parked_idx" ON "sales_order_refunds"("unearned_reversal_parked_amount") WHERE "unearned_reversal_parked_amount" IS NOT NULL;
