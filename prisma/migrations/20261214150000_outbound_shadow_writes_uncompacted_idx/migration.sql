-- prisma-schema-scope-ok: db-native partial index | reason: this file is now a no-op; the partial index (not representable in the Prisma schema) is built by 20261214180000
-- No-op (intentionally empty). This migration originally built the partial index "outbound_shadow_writes_uncompacted_idx" with a plain CREATE INDEX, which
-- takes a SHARE lock and blocks shadow recording while it builds. The index is now built by 20261214180000_outbound_shadow_writes_uncompacted_idx_concurrent
-- with CREATE INDEX CONCURRENTLY, which cannot run inside this migration's transaction. This file keeps its name because a migration directory is never renamed
-- once pushed; its content was changed while it was in no release. A database that already ran the original plain build keeps the (valid) index, and the
-- concurrent migration is then a no-op there.
-- Checksum impact: this file's checksum changed after the rig had already applied the original (plain CREATE INDEX) content, so that database's recorded
-- _prisma_migrations checksum no longer matches this file. This is the documented not-live remediation (docs/development.md, Schema Workflow); the SQL is
-- unchanged apart from being a no-op, and the rig needs its recorded checksum reconciled or the database recreated.
SELECT 1;
