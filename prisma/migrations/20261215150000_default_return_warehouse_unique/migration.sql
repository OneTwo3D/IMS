-- expand-only
-- At most ONE warehouse is the default return warehouse. Until now nothing enforced it: refund sync picked the flagged warehouse with findFirst,
-- so with two flagged the warehouse a refund restocked into was arbitrary.
--
-- This migration does NOT choose between flagged warehouses: which one returns belong in is the operator's decision. If more than one is flagged
-- it stops here with a message naming them, and nothing is changed. scripts/deploy.sh refuses BEFORE it stops anything (scripts/check-default-return-warehouse.mjs),
-- so the flag must be fixed BEFORE deploying, on the running build: Settings > Warehouses, edit the warehouse returns belong in (the quarantine warehouse)
-- and save it with "Default return warehouse" ticked; the save clears the flag on the others. Backward compatible with the running release: the old code
-- clears the other flags before setting one, so it can never create a second.
DO $$
DECLARE
  flagged TEXT;
  n INTEGER;
BEGIN
  SELECT count(*), string_agg("code", ', ' ORDER BY "code") INTO n, flagged FROM "warehouses" WHERE "defaultReturnWarehouse";
  IF n > 1 THEN
    RAISE EXCEPTION 'default return warehouse: % warehouses are flagged (%), there must be at most one. Open Settings > Warehouses, edit the one returns belong in and save it with "Default return warehouse" ticked (the save clears the flag on the others), then re-run the deploy.', n, flagged;
  END IF;
END $$;

CREATE UNIQUE INDEX "warehouses_default_return_warehouse_key" ON "warehouses" ("defaultReturnWarehouse") WHERE "defaultReturnWarehouse";
