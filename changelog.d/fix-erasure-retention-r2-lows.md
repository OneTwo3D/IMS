### Erasure retention: follow-ups (erasure)

- The storefront customer ids on a customer's links are now checked as the exact text (a positive whole number) instead of being converted to a number first, so values such as `1e3` or `0x1F` no longer count as a storefront id.
- The customer's links are read once and feed both the raw-payload scrub (every link) and the accounting verdict (WooCommerce links only), so the two cannot drift apart.
- Tests: a customer with no storefront id and no link whose order carries one is kept by law and dated from the erasure date; the single-order case now also checks the delete-by date.
- Docs: help-docs/erasure.md updated (orders imported before the storefront customer id was stored may not carry one).
