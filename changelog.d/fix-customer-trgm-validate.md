### Customer search indexes validated, search errors shown (search)
- New migration `20261215104000_customers_trgm_idx_validate` fails the deploy if any of the four customer trigram indexes is missing or INVALID, and holds the full repair steps.
- The top-bar search now says when it is busy (rate limit) or unavailable instead of "No results", and does not reuse an error for the same query.
- The sales and purchase order list search treats `%` and `_` literally, like the top-bar search.
- Removed an unneeded schema drift allowlist entry for the customer trigram indexes.

Docs: none — internal migration, a comment fix and an error message in the existing top-bar search; the concurrent-index list in docs/development.md is updated.
