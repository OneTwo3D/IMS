-- The warehouse order a whole-order despatch application came from, so a re-pushed link's earlier warehouse order cannot satisfy the no-refund close. Additive, nullable, no default, no backfill (a null row never counts; the next despatch poll stamps it).
ALTER TABLE "wms_despatch_applications" ADD COLUMN "external_order_id" TEXT;
