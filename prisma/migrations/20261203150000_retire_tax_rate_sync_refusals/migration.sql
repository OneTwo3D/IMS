-- prisma-schema-scope-ok: db-native data-only update | reason: closes open rows of an existing table; no schema change
-- The accounting system is the tax-rate master and IMS no longer queues a TAX_RATE_SYNC (lib/accounting/tax-rate-master.ts), so a refused
-- tax-rate push recorded earlier can never clear itself: nothing raises that posting again. Close the open ones as no longer open
-- (`not_open`, the existing resolution for "there is nothing left to post"), so the exception inbox does not keep an alarm for a write that
-- will never happen. Idempotent: only rows still outstanding are touched.
UPDATE "accounting_posting_refusals"
SET "resolvedAt" = now(), "resolution" = 'not_open'
WHERE "type" = 'TAX_RATE_SYNC' AND "resolvedAt" IS NULL;
