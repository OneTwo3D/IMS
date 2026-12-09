### Unpaid WooCommerce orders give their reserved stock back after the store's hold-stock period
- New switch `wc_release_unpaid_pending_reservations_enabled` (off by default; the owner asked for it on). An unpaid (pending) WooCommerce order still reserves stock when it is imported. With the switch on, once WooCommerce's own **Hold stock (minutes)** period (read-only from the store, cached, re-read every few hours) plus 10 minutes has passed and WooCommerce still shows the order unpaid, IMS releases the reservation exactly as **Deallocate** does and puts the order back to **Pending payment**. The order is not cancelled.
- When the order is paid later the ordinary sync moves it to Processing and the reallocation sweep reserves it again. A blank or 0 period, or one that has never been read, releases nothing. Nothing is written to WooCommerce, the warehouse or the ledger.

Docs: help-docs/woocommerce.md (Releasing the stock held for unpaid orders), docs/installation.md (system switches).
