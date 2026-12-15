### Storefront tax-mapping gate accepts zero rates across countries, and importer hardening (tax)
- The readiness check compares a store rate with its IMS rate by percentage, and by country only for a non-zero IMS rate: a WooCommerce 0% rate of any country now maps correctly to the UK "Zero Rated (0%)" rate. A blank store country matches. A country difference on a non-zero rate has its own finding wording (country / OSS attribution), apart from a percentage difference.
- For those findings the candidates are the active rates that match the store rate, and the remedy names the Sync page tax-rate mapper followed by `woo:tax-plan -- --adopt` (`tax:mapping-repoint` only swaps true duplicates).
- Only the UK zero-rated rate (0%, GB or global, ZERORATEDOUTPUT) takes 0% store rates of other countries; a store rate with no country matches only a global or GB IMS rate. The Woo tax writer plan follows the same rule: one counterpart per country for that rate, so no DELETE and no country change for the 30 EU 0% rates.
- A writer-deleted mapping row is accepted unless an import refreshed it from the live store after the delete (new column `last_seen_in_store_at`, set only by the import); a re-key or re-point no longer turns it into a failure. The remedy no longer tells the operator to delete a row old orders depend on.
- Inactive / replaced findings also list matching rates; `reusedRates` counts only mapped rows.
- The import's guarded write is a conditional UPDATE (a mapping removed meanwhile is not re-created); a rate the import creates is created in the same transaction and no longer left orphaned. The retired-namesake fallback filters by the same percentage and country rule and validates the rate it resolves to.
- Help docs, installation guide, comments and usage texts aligned.

Docs: updated help-docs/woocommerce.md (Tax Rates) and docs/installation.md.
