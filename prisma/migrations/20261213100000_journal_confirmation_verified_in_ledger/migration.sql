-- expand-only
-- THE AUDITED "VERIFIED IN LEDGER" ACTION REUSES accounting_journal_confirmations (no parallel table).
--
-- `kind` says what the row confirmed: ASSERTED_JOURNAL (the default, so every existing row keeps its meaning) or LEDGER_VERIFIED
-- (the operator also moved the sync row to settlement basis OPERATOR_CONFIRMED). `document_number` is the ledger document number the
-- operator read the journal under; `prior_status` / `prior_settlement_basis` record the sync row as it stood before the action.
-- Additive only: four nullable-or-defaulted columns; the previous release neither reads nor writes them.
ALTER TABLE "accounting_journal_confirmations" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'ASSERTED_JOURNAL';
ALTER TABLE "accounting_journal_confirmations" ADD COLUMN "document_number" TEXT;
ALTER TABLE "accounting_journal_confirmations" ADD COLUMN "prior_status" TEXT;
ALTER TABLE "accounting_journal_confirmations" ADD COLUMN "prior_settlement_basis" TEXT;
