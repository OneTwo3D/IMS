-- Additive: a nullable marker, set before a store-credit invoice is sent and cleared when its credit-note allocation is confirmed.
ALTER TABLE "accounting_sync_logs" ADD COLUMN "store_credit_allocation_pending_at" TIMESTAMP(3);
