-- ROLLBACK STEP for migration 20261205120000_wms_push_link_dispatched_call_floor (roll-forward-only migration).
--
-- Run BEFORE a predecessor build (one without wms_order_push_links.dispatched_call_floor) is started, with the service stopped:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/rollback-wms-dispatched-call-floor.sql
--
-- Why: a predecessor reads only `attempts` as "a create may have been dispatched". This build records that reading in the floor and leaves
-- `attempts` at 0 (a parked or converted claim spends no retry), so without this step the predecessor's hard-delete guard, erasure summary and
-- no-refund close would treat such a link as "provably no call" for an order the warehouse may hold. The column is left in place (harmless to the
-- predecessor); only the information is folded back into the column it reads. Idempotent.
UPDATE "wms_order_push_links"
   SET "attempts" = GREATEST("attempts", "dispatched_call_floor")
 WHERE "externalOrderId" IS NULL
   AND "pushedAt" IS NULL
   AND "dispatched_call_floor" > 0;
