-- prisma-schema-scope-ok: db-native CHECK constraint on a TEXT column (processingStatus); Prisma schema cannot represent CHECK predicates
-- WIDENING (not purely additive): the processing-status CHECK on wms_inbound_receipt_events gains one allowed value, 'DISCARDED' (an operator closed a held
-- unknown-ASN booked-in event without applying it). The new set is a strict superset of the old one, so every existing row stays valid and an older build,
-- which never writes the new value, is unaffected. NOT VALID then VALIDATE, as in 20260527220000_wms_receipt_review_state.
ALTER TABLE "wms_inbound_receipt_events"
  DROP CONSTRAINT "wms_inbound_receipt_events_processing_status_check";

ALTER TABLE "wms_inbound_receipt_events"
  ADD CONSTRAINT "wms_inbound_receipt_events_processing_status_check"
  CHECK ("processingStatus" IN ('PENDING', 'PENDING_RETRY', 'FAILED_RETRY', 'REQUIRES_REVIEW', 'DEAD', 'PROCESSED', 'DISCARDED')) NOT VALID;

ALTER TABLE "wms_inbound_receipt_events"
  VALIDATE CONSTRAINT "wms_inbound_receipt_events_processing_status_check";
