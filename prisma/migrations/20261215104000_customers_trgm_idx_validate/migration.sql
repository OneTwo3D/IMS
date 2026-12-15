-- Post-build validity check for the four CONCURRENTLY trigram indexes of migrations 20261215100000..20261215103000 (customers_first_name_trgm_idx, customers_last_name_trgm_idx, customers_company_trgm_idx, customers_email_trgm_idx).
-- It fails the deploy if ANY of them is missing or INVALID and names the EXACT repair. It reads pg_index and modifies nothing. The four build migrations are already pushed and are not edited; their in-file repair comments are incomplete (they omit the migrate resolve step), so THIS file holds the full procedure.
--
-- Why it matters: an interrupted CREATE INDEX CONCURRENTLY leaves an INVALID index, and `IF NOT EXISTS` then skips it, so a rerun goes green while Postgres maintains an index it never uses and the customer search stays a sequential scan.
--
-- REPAIR when a BUILD migration (20261215100000..103000) is recorded FAILED (P3009), or this migration fails (it is then recorded FAILED too):
--   1. psql "$DATABASE_URL" -c 'DROP INDEX CONCURRENTLY IF EXISTS "<index named in the error>";'
--   2. EITHER run that index's CREATE INDEX CONCURRENTLY statement from its build migration BY HAND (psql, not inside a transaction),
--      OR (build migration failed) skip step 2 and let step 3 re-run the build migration.
--   3. npx prisma migrate resolve --rolled-back <the FAILED migration: the build migration, or 20261215104000_customers_trgm_idx_validate>
--   4. npx prisma migrate deploy
--   If a build migration failed and was already resolved with --applied/--rolled-back and redeployed WITHOUT the DROP, this migration fails naming the INVALID index: follow steps 1-4 with this migration as the one to resolve.
-- prisma-schema-scope-ok: db-native index validity assertion | reason: nothing to represent: creates no object, asserts concurrent builds completed

DO $$
DECLARE
  v_name  text;
  v_oid   oid;
  v_valid boolean;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['customers_first_name_trgm_idx', 'customers_last_name_trgm_idx', 'customers_company_trgm_idx', 'customers_email_trgm_idx'] LOOP
    SELECT c.oid, i.indisvalid INTO v_oid, v_valid
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE c.relname = v_name AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema());

    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'index % is missing: run its CREATE INDEX CONCURRENTLY by hand, then resolve this migration as rolled back (see the REPAIR steps at the top of this migration)', v_name;
    END IF;
    IF NOT v_valid THEN
      RAISE EXCEPTION 'index % is INVALID (an interrupted concurrent build): DROP INDEX CONCURRENTLY IF EXISTS it, rebuild it by hand, then resolve this migration as rolled back (see the REPAIR steps at the top of this migration)', v_name;
    END IF;
  END LOOP;
END $$;
