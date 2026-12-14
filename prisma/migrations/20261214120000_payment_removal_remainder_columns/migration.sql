-- The part of a partly restored partial payment removal that is still missing, and when a later restoration was reported against it. ADDITIVE ONLY: two nullable columns on
-- payment_removal_reconciliations, NULL for every existing row (they are written only while the setting xero_partial_payment_removal_credit_note_enabled has been on). No backfill.
ALTER TABLE "payment_removal_reconciliations" ADD COLUMN "missing_foreign" DECIMAL(18,4);
ALTER TABLE "payment_removal_reconciliations" ADD COLUMN "hand_credit_reported_at" TIMESTAMP(3);
