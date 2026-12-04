### Fix: the Xero demo provisioner takes the same locks as the OAuth reconnect, and can clear an ownerless mapping
- `scripts/provision-xero-demo.ts` now takes the accounting selection lock and the account-mapping row locks before it reads or writes anything, in the same order as the OAuth bind, so a concurrent reconnect can no longer deadlock with it. It refuses to run outside a transaction.
- New `--clear-mapping` flag: after a Demo reset, a mapping with no recorded owner is cleared (as a known organisation change clears it) in the same transaction as the pin, instead of the refusal telling the operator to confirm an owner for stale values. The tax rate component clear now bumps its updated timestamp.
- Docs: docs/ops/full-chain-e2e-runbook.md
