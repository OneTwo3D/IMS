-- The Xero HTTP attempts spent against one organisation, per UTC hour, shared by every IMS process (blue and green slots, CLI and cron processes).
-- Summed over the last 24 hours to enforce the organisation's rolling daily cap across processes. Purged by the data-retention job.
-- Expand-only: a new table, nothing existing changes, and a predecessor binary that never heard of it is unaffected.
CREATE TABLE "xero_api_call_budget" (
  "tenant_id"    TEXT         NOT NULL,
  "bucket_start" TIMESTAMP(3) NOT NULL,
  "used"         INTEGER      NOT NULL DEFAULT 0,
  CONSTRAINT "xero_api_call_budget_pkey" PRIMARY KEY ("tenant_id", "bucket_start"),
  CONSTRAINT "xero_api_call_budget_used_nonneg" CHECK ("used" >= 0)
);
