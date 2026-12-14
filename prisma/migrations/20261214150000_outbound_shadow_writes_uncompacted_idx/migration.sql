-- The retention scan only wants rows that are not yet compacted; the compacted prefix (the oldest rows, never deleted) only grows.
-- ADDITIVE ONLY: a partial index, no change to any row, reader or writer.
CREATE INDEX "outbound_shadow_writes_uncompacted_idx" ON "outbound_shadow_writes" ("destination", "last_produced_at") WHERE "compacted_at" IS NULL;
