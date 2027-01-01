-- expand-only
-- The products of a brand (the delete check, the shop's brand page). CONCURRENTLY, one statement in its own file: `products` is large and written all day. If this build is interrupted it
-- fails this migration: DROP INDEX CONCURRENTLY IF EXISTS "products_brandId_idx", `prisma migrate resolve --rolled-back` this migration, rerun `migrate deploy`.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "products_brandId_idx" ON "products"("brandId");
