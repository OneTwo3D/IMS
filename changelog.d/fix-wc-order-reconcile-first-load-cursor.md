### WooCommerce order reconcile no longer walks the whole completed history after a first load (woocommerce)

- After a first load that imported only open orders, the hourly order reconcile had no position of its own and read every completed order the store ever had. It now starts at the opening-stock instant less the usual two-minute overlap.
- The first load now seeds the reconcile position beside the poll position, so a fresh install never reaches the no-position case. An install with no opening-stock instant on record keeps the full first walk.

Docs: help-docs/woocommerce.md describes where the first reconciliation starts.
