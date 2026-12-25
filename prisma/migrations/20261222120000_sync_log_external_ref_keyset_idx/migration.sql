-- expand-only
-- The reconciliation duplicate-reference check walks accounting_sync_logs in (connector, externalTransactionId, id) order with a keyset cursor
-- (collectDuplicateSyncLogReferences). No index had that order, so every page sorted the whole eligible set again. The name is Prisma's default for the
-- @@index in schema.prisma. CONCURRENTLY, in its own file (cannot run in a transaction), so it does not block accounting sync writes while it builds.
-- Additive only: it changes no row and no query result. An interrupted build is caught by 20261222121000_sync_log_external_ref_keyset_idx_validate
-- (the repair steps are at the top of that migration).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "accounting_sync_logs_connector_externalTransactionId_id_idx"
  ON "accounting_sync_logs" ("connector", "externalTransactionId", "id");
