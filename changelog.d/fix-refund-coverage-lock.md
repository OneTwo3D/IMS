### Payment reversal alert and removal report now agree on the WooCommerce refund split (accounting)
- The refunded total that decides whether a WooCommerce refund covers a payment removal is now read after the order lock is taken, so a refund deleted in between no longer counts.
- The "Payment reversal detected" alert now splits the refund against the same figure as the removal report (the removals withdrawn ahead of the chargeback) (or the recorded shortfall when none was withdrawn, with the clear's own gates), read under the same lock. The alert is best effort: it is written before the clear, so the removal report stays authoritative.
- Tests: DB-backed tests for the lock order and the shared figure; a poller test that the poll window reaches the alert.

Docs: help-docs/xero-sync.md (when the Payment reversal detected alert names the refund split, and that the removal report is authoritative).
