-- expand-only
-- Durable derived-copy reconcile: an erased order stays a subject of the reconcile until a completed pass proves no derived copy is left.
-- NULL = not verified. No backfill on purpose: every already-erased order starts unverified and is re-checked once.
ALTER TABLE "sales_orders" ADD COLUMN "derivedCopiesVerifiedAt" TIMESTAMP(3);
ALTER TABLE "sales_orders" ADD COLUMN "derivedCopiesAttemptedAt" TIMESTAMP(3);
