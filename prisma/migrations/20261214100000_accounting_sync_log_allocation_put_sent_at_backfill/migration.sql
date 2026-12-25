-- prisma-schema-scope-ok: db-native data backfill | reason: Prisma schema cannot represent a one-time data update of existing rows; the column itself is already in the schema
-- BOUNDED ONE-TIME BACKFILL (rows mid-retry at deploy). A purchase credit-note allocation row that already failed with the "Allocation not confirmed" mark was
-- retried before "allocationPutSentAt" existed, so it carries no record that its PUT was sent, and the retry's completion proof (gated on that record) would stay
-- off for it, leaving the row to the duplicate check that refuses it. The mark is only ever written after a PUT was sent and answered, so for exactly those rows
-- the record is true: set it (now() stands in for the unknown send time; only its presence is read). Touches only PURCHASE_CREDIT_NOTE_ALLOCATION rows with no
-- value yet whose last error carries the mark; idempotent (a second run matches nothing). ADDITIVE: data only, no schema change.
UPDATE "accounting_sync_logs" SET "allocationPutSentAt" = now() WHERE "type" = 'PURCHASE_CREDIT_NOTE_ALLOCATION' AND "allocationPutSentAt" IS NULL AND "errorMessage" LIKE '%Allocation not confirmed%';
