-- The storefront tax-mapping readiness check accepts an unadopted mapping row that the Woo tax writer kept when it deleted a store rate, unless the store has that rate id again.
-- Only an import REFRESH from the live store is evidence of that, so the import (and nothing else) stamps this column; a re-key, a re-point or a hand mapping change does not.
--
-- ADDITIVE ONLY: one nullable column. NULL (every existing row) means "never refreshed from the store", which the check reads as "no evidence the store has the id again".

-- AlterTable
ALTER TABLE "shopping_tax_rate_mappings" ADD COLUMN "last_seen_in_store_at" TIMESTAMP(3);
