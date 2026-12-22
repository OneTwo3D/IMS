### Tests for two-ledger accounting rules restored (internal)
- A test-only second accounting connector drives the daily-batch cross-ledger rules, the payment-reversal decision for a ledger that lists no payments, and enqueue routing to a second queue again. No behaviour change.
- The two accounting enqueues gained an empty table a test can add a second route to, and the daily-batch sweep list is exported for the same reason.
- Docs: none — no behaviour, setting or operator text changes; the code changes only give tests a place to plug in.
