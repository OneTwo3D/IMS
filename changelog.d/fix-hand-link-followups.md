### Hand-linked orders: a Woo withdrawal no longer keeps the order from the warehouse (sales)
- A hand-made order linked to a refused WooCommerce order is no longer kept from the warehouse forever by a withdrawal recorded before the link. A cancellation or withdrawal (before or after the link) raises an exception row and HOLDS the order from the warehouse push until an operator marks it handled; the order page shows a badge. Raised at link time when WooCommerce already reports one.
- Sync > Exceptions has its own section, "Hand-linked orders — cancelled or withdrawn in WooCommerce", with a **Mark handled** action (sync permission) that releases the hold and keeps the row as resolved (who and when); the same status is not raised again.
- The reconciliation pack's VAT check (R12) keeps hand-linked orders in its WooCommerce currency reader so a non-GBP hand-linked order stays comparable.
- The withdrawal dispatch sweep counts a surfaced hand-linked order separately from applied withdrawals.
- The ledger invoice-PDF fetch, TrackShip refire, tracking reconcile, and EU VAT shadow check skip hand-linked orders.
- Retiring the pending-FX retry row of a hand-linked order is no longer counted as a failure.
