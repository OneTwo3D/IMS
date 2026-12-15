### Full-chain e2e rig: payment-account map for paid orders (e2e)

- Paid Woo orders created by the harness got their INVOICE_PAYMENT refused (`payment_account_unmapped`), leaving the sales invoice row PENDING and timing out OC-24 and every other spec that waits for a SYNCED invoice. The harness now gives its orders the `bacs` method and arms a per-test `accounting_payment_account_map` (shared helper, restored after every test, e2e database only); OC-09/15/21/22 use the same helper.

Docs: docs/ops/full-chain-e2e-runbook.md
