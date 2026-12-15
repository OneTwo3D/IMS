### Full-chain e2e rig: invoice number and mapped tax rates (e2e)

- The harness now sets a unique, test-prefixed `_wcpdf_invoice_number` meta on every Woo order it creates, so IMS no longer holds the sales invoice for a missing invoice number.
- Preflight fails, naming the rates, when an IMS tax rate that a WooCommerce rate is mapped to is inactive; `provision-xero-demo.ts` activates such rates when they carry a live Demo tax type (e2e database only). Product posting guards are unchanged.

Docs: docs/ops/full-chain-e2e-runbook.md
