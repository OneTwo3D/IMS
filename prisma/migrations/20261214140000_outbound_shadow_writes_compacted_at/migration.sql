-- Retention of outbound_shadow_writes COMPACTS a row to a tombstone instead of deleting it (the guards that read it must keep working).
-- ADDITIVE ONLY: one nullable column; no existing row, reader or writer is affected.
ALTER TABLE "outbound_shadow_writes" ADD COLUMN "compacted_at" TIMESTAMP(3);
