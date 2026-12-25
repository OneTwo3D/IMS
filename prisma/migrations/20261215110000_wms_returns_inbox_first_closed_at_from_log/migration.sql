-- Corrects wms_returns_inbox.first_closed_at for rows that were closed more than once before the column existed. The backfill of 20261214130000 (pushed, not edited) used "resolvedAt", which the old code re-stamped on EVERY status change, so a row first closed Replaced / Refunded only on day 3 and re-closed on day 10 got day 10 and the parcel ledger's fence let it count for a refund made in between. The real first close is recorded by the "mintsoft_return_inbox_updated" activity log entry (nextStatus REPLACED or REFUNDED_ONLY) the status action writes; this takes the earliest one.
-- Only ever moves first_closed_at EARLIER, and only for rows that have one and whose status is still a close; rows with no such log entry (log pruned, or closed before the log existed) are left as they are. Idempotent: a second run matches nothing. Data-only, no schema change.
-- prisma-schema-scope-ok: db-native data-only correction of existing rows | reason: no object is created or altered; the column already exists in schema.prisma
UPDATE "wms_returns_inbox" AS w
SET "first_closed_at" = log.first_close
FROM (
  SELECT "entityId" AS inbox_id, MIN("createdAt") AS first_close
  FROM "activity_logs"
  WHERE "entityType" = 'SYNC'
    AND "action" = 'mintsoft_return_inbox_updated'
    AND "metadata" ->> 'nextStatus' IN ('REPLACED', 'REFUNDED_ONLY')
    AND "entityId" IS NOT NULL
  GROUP BY "entityId"
) AS log
WHERE w."id" = log.inbox_id
  AND w."status" IN ('REPLACED', 'REFUNDED_ONLY')
  AND w."first_closed_at" IS NOT NULL
  AND log.first_close < w."first_closed_at";
