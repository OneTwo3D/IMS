### Storefront tax-mapping gate accepts zero rates across countries, and importer hardening (tax)
- The readiness check compares a store rate with its IMS rate by percentage, and by country only for a non-zero IMS rate: a WooCommerce 0% rate of any country now maps correctly to the UK "Zero Rated (0%)" rate. A blank store country matches. A country difference on a non-zero rate has its own finding wording (country / OSS attribution), apart from a percentage difference.
- For those findings the candidates are the active rates that match the store rate, and the remedy names the Sync page tax-rate mapper followed by `woo:tax-plan -- --adopt` (`tax:mapping-repoint` only swaps true duplicates).
- A writer-deleted mapping row is accepted only while it has not been written since the delete record; a refreshed row for a store rate that is live again is listed.
- The import's guarded write is a conditional UPDATE (a mapping removed meanwhile is not re-created); a rate the import creates is created in the same transaction and no longer left orphaned. The retired-namesake fallback filters by the same percentage and country rule and validates the rate it resolves to.
- Help docs, installation guide, comments and usage texts aligned.

Docs: updated help-docs/woocommerce.md (Tax Rates) and docs/installation.md.
