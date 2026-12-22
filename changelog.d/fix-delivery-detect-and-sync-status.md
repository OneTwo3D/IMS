### Delivery detection, stock sync status and settings command messages (sales, stock, operations)
- Delivery tracking with the WooCommerce source now also checks a shipped order without a tracking number when no shipment carries a despatch date: the order's own despatch date counts towards the 45 days.
- A Mintsoft stock sync whose completion was saved but not acknowledged by the database is no longer reported as failed.
- `settings:get` and `settings:set` now say when `DATABASE_URL` is not set in their environment, and that `--env-file` does not load it, instead of failing with a bare `(Error)`.
