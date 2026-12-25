-- expand-only
-- Exactly-once record for the Qoblex delta sync (parallel run only). EXPAND-ONLY / ADDITIVE: one new table, nothing existing is changed, no backfill, no foreign key, nothing reads it
-- until the code that ships with it runs; safe to apply before that code is deployed, and a build from before it simply ignores the table.
CREATE TABLE "qoblex_delta_applied" (
    "id" TEXT NOT NULL,
    "source_kind" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "line_key" TEXT NOT NULL DEFAULT '',
    "source_revision" TEXT,
    "ims_ref" TEXT,
    "run_id" TEXT NOT NULL,
    "applied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qoblex_delta_applied_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "qoblex_delta_applied_source_kind_source_id_line_key_key" ON "qoblex_delta_applied"("source_kind", "source_id", "line_key");

CREATE INDEX "qoblex_delta_applied_run_id_idx" ON "qoblex_delta_applied"("run_id");
