### Full-chain e2e: OC-24 receives stock where the order ships from (tests)
- The refund cost-basis spec (OC-24) receives its PO into the warehouse IMS assigns to imported WooCommerce orders (resolved from the DB), not the default warehouse.
- The allocate step no longer treats the per-line "Allocate" link as the allocate button, and fails fast with the page message when no allocation results.

Docs: none — test-harness only change, no product behaviour or documented feature affected.
