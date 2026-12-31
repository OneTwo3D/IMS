-- expand-only
-- A new product lifecycle status: a part that is never sold on its own. The value is only added here; no row or default
-- may use it in this migration, because PostgreSQL refuses a new enum value in the transaction that adds it.
ALTER TYPE "ProductLifecycleStatus" ADD VALUE 'COMPONENT';
