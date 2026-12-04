### Fix: the Xero demo provisioner no longer leaves the previous organisation's account mapping active
- Re-pinning to a new Xero organisation through `scripts/provision-xero-demo.ts` now applies the same rule as the OAuth reconnect: a known organisation change clears the account codes, payment-account map, tax types and cached chart and stamps the new owner; the same organisation keeps them; a mapping with no recorded owner makes the script refuse before writing the pin.
- Docs: docs/ops/full-chain-e2e-runbook.md
