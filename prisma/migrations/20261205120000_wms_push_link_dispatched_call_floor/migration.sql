-- wms_order_push_links.dispatched_call_floor: separates "a create call MAY have been dispatched" (what the hard-delete guard needs)
-- from `attempts` ("retries spent against MAX_ATTEMPTS"). Until now one counter carried both, so parking or converting a claim as
-- ambiguous raised `attempts` to 1 and a link that in fact made no call dead-lettered one retry early.
--
-- Additive: a NOT NULL column with a constant default (metadata-only on PG11+, no table rewrite).
--
-- BACKFILL. Before this migration the guard read `attempts <> 0` on a link with no warehouse order as "a call may have been
-- dispatched", so the only rows that were already treated as ambiguous are those with attempts > 0. Copying attempts into the floor
-- keeps EXACTLY those rows ambiguous (they keep refusing a hard delete) and makes no previously-provable link ambiguous. It is deliberately
-- not capped at 1: the value is a floor, and for rows that already carry real failed creates attempts is the better lower bound. Rows with
-- attempts = 0 stay 0: an unclaimed or freshly validation-failed link proved no call, and an in-flight PENDING_CREATE claim at attempts 0
-- is still caught by the state and the dispatch stamp (decideCreateClaim, recordValidationFailure's conversion), which now raise the floor.
ALTER TABLE "wms_order_push_links" ADD COLUMN "dispatched_call_floor" INTEGER NOT NULL DEFAULT 0;

UPDATE "wms_order_push_links" SET "dispatched_call_floor" = "attempts" WHERE "attempts" > 0;
