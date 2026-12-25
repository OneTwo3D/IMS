-- wms_order_push_links.double_postage_checked_at: when the double-postage check for the link's current merge completed. Null on a MERGED link = the check is
-- still due and the dispatch sweep re-evaluates it (a failure after the repoint used to leave a qualifying merge unflagged for ever).
-- Additive and nullable: a predecessor serving across the deploy never reads or writes it.
ALTER TABLE "wms_order_push_links" ADD COLUMN "double_postage_checked_at" TIMESTAMP(3);

-- Backfill: every link that is MERGED today is stamped as checked. The check ran (or failed unrecorded) at merge time and the two cannot be told apart, so
-- re-evaluating all history would raise spurious flags on old merges (and on ones an operator already judged and cleared). Only merges repointed after
-- this deploy are tracked.
UPDATE "wms_order_push_links" SET "double_postage_checked_at" = NOW() WHERE "state" = 'MERGED';

CREATE INDEX "wms_order_push_links_state_double_postage_checked_at_idx" ON "wms_order_push_links"("state", "double_postage_checked_at");
