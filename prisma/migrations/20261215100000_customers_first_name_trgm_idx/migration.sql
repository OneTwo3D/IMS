-- expand-only
-- Trigram index for the top-bar customer search (ILIKE '%q%' on "firstName"), built with CREATE INDEX CONCURRENTLY so customer writes are not blocked.
-- One statement in its own file because CONCURRENTLY cannot run in a transaction. pg_trgm already exists (migration 20261210170000). A no-op where the index exists.
-- If an interrupted build leaves it INVALID: DROP INDEX CONCURRENTLY IF EXISTS "customers_first_name_trgm_idx"; then rerun `migrate deploy`. ADDITIVE ONLY.
-- prisma-schema-scope-ok: db-native trigram index | reason: declared in schema.prisma with gin_trgm_ops; built CONCURRENTLY, which Prisma cannot express
CREATE INDEX CONCURRENTLY IF NOT EXISTS "customers_first_name_trgm_idx" ON "customers" USING gin ("firstName" gin_trgm_ops);
