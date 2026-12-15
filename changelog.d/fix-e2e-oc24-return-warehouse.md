### Full-chain e2e: OC-24 arms a default return warehouse (e2e)

- OC-24 never set a default return warehouse, so its refund did not restock and correctly queued no COGS reversal. It now sets one (the storefront ship-from warehouse), asserts exactly one RETURN_INBOUND movement before looking for the reversal, and restores the flag in its finally and, for an aborted run, in the describe's afterAll. The default-return-warehouse helper is now behind the exact-name e2e database guard.
- The payment-map hook cancels every PENDING INVOICE_PAYMENT row on the e2e database, not only those since the arm time. Stale comments corrected.

Docs: docs/ops/full-chain-e2e-runbook.md
