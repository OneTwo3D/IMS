-- expand-only
-- The partial index of 20261214150000_outbound_shadow_writes_uncompacted_idx was built with a plain CREATE INDEX, which takes a SHARE lock: shadow recording
-- (inserts and upserts from the producer sweeps) waits while it builds, and the table holds one row per distinct piece of work since P1 began. That migration
-- has already been pushed and may have run, so it is left as it is. This one is the CONCURRENTLY form: a no-op where the index exists and is valid, the
-- non-blocking build where it does not (a database that skipped the earlier file, or one whose earlier build is dropped by the repair below). One statement in its
-- own file, because CONCURRENTLY cannot run in a transaction. If an interrupted build leaves it INVALID the validation migration after this one fails the deploy and
-- names the repair:
--   DROP INDEX CONCURRENTLY IF EXISTS "outbound_shadow_writes_uncompacted_idx";
--   then rerun `migrate deploy` (this file is recorded failed only if the build itself errors: `prisma migrate resolve --rolled-back` it first). ADDITIVE ONLY.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "outbound_shadow_writes_uncompacted_idx" ON "outbound_shadow_writes" ("destination", "last_produced_at") WHERE "compacted_at" IS NULL;
