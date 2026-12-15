### Payment reversal alert and removal report now agree on the WooCommerce refund split (accounting)
- The refunded total that decides whether a WooCommerce refund covers a payment removal is now read after the order lock is taken, so a refund deleted in between no longer counts.
- The "Payment reversal detected" alert now splits the refund against the same figure as the removal report (the removals withdrawn ahead of the chargeback), read under the same lock, instead of the whole recorded shortfall.
- Tests: DB-backed tests for the lock order and the shared figure; a poller test that the poll window reaches the alert.

Docs: none — internal lock ordering and an alert figure aligned with the report; the help text already describes the split.
