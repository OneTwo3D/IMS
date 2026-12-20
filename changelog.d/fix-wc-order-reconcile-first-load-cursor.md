### WooCommerce order reconcile no longer walks the whole completed history after a first load (woocommerce)

- After a first load that imported only open orders, the hourly order reconcile had no position of its own and read every completed order the store ever had. It now starts at the opening-stock instant less the usual two-minute overlap.
- The first load now seeds the reconcile position beside the poll position, so a fresh install never reaches the no-position case. An install with no opening-stock instant on record keeps the full first walk.
- Adding an order status to the import selection now makes the next reconciliation read that status in full once, even with no refused order on record, so old orders in it are not hidden behind the seeded position.
- The first load reads and validates the opening-stock instant before it stamps completion, and writes completion and both positions in one transaction, so a failed read leaves the import retryable.

Docs: help-docs/woocommerce.md describes where the first reconciliation starts.
