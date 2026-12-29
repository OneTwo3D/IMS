-- expand-only
-- A variation's own lifecycle status, kept while a parent that is not Active decides the status it shows.
-- "lifecycleStatus" stays the status every reader uses. NULL reads as "lifecycleStatus" (rows written by older code).
ALTER TABLE "products" ADD COLUMN "ownLifecycleStatus" "ProductLifecycleStatus";

UPDATE "products" SET "ownLifecycleStatus" = "lifecycleStatus";
