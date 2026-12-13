### Withheld refund release: every relief journal must be confirmed, quieter re-checks (accounting)
- A fully refunded order's Allocated Inventory credit is no longer raised while a Group B relief journal the order's shipments name is cancelled, failed or only asserted. Before, such a journal sat outside the check and its recorded relief was netted at face value, leaving money stranded in Allocated Inventory.
- The refund's note now lists every reason it is withheld, not only the first.
- The scheduled re-check logs a refused reversal only when the reason changes (it used to add an identical error row per order every 5 minutes). Retry release and confirmation still log immediately.
- One order whose release throws no longer stops the others in the re-check; the failure is reported in the sync run's errors with the order id.
- Tests: real-database test of a cron re-check racing Retry release (one reversal, right amount), the cancelled Group B case and the repeated-refusal logging; unit tests for failure isolation.
