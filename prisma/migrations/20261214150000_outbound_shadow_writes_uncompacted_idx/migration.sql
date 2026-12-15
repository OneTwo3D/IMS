-- prisma-schema-scope-ok: no-op migration, index is db-native partial | reason: this file now changes nothing; the partial index is built by 20261214180000
-- No-op (intentionally empty). This migration originally built the partial index "outbound_shadow_writes_uncompacted_idx" with a plain CREATE INDEX, which
-- takes a SHARE lock and blocks shadow recording while it builds. The index is now built by 20261214180000_outbound_shadow_writes_uncompacted_idx_concurrent
-- with CREATE INDEX CONCURRENTLY, which cannot run inside this migration's transaction. This file keeps its name because a migration directory is never renamed
-- once pushed; its content was changed while it was in no release. A database that already ran the original plain build keeps the (valid) index, and the
-- concurrent migration is then a no-op there.
SELECT 1;
