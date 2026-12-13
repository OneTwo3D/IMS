### Hand-linked orders: a Woo withdrawal no longer keeps the order from the warehouse (sales)
- A hand-made order linked to a refused WooCommerce order is now sent to the warehouse like any IMS order even when the WooCommerce order was withdrawn before the link. The live withdrawal screen, the post-create check and the local evidence screens ignore hand-linked links; the withdrawal is only surfaced.
- Sync > Exceptions has its own section, "Hand-linked orders — cancelled or withdrawn in WooCommerce", with a **Mark handled** action (sync permission). The row never clears by itself and is kept until dismissed.
- The withdrawal dispatch sweep counts a surfaced hand-linked order separately from applied withdrawals.
- The ledger invoice-PDF fetch, TrackShip refire, tracking reconcile, EU VAT shadow check and the reconciliation pack's WooCommerce currency reader skip hand-linked orders.
- Retiring the pending-FX retry row of a hand-linked order is no longer counted as a failure.
