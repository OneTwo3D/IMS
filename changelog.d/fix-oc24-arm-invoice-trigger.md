### Full-chain e2e: OC-24 arms invoice_trigger and registers posted Xero documents early (e2e)

- OC-24 now sets `invoice_trigger` to `on_shipped` for the run (as OC-21/OC-22 do) and restores the previous value in `finally`; on the rig, where the trigger is manual, IMS never queued the SALES_INVOICE and the spec timed out.
- New harness helper `trackSyncedXeroDocumentsSince` registers every Xero document the sync log recorded since a start time for teardown. OC-24 calls it after each sync drain and in `finally`, so a spec that aborts before its own `trackDocument` calls no longer strands a journal (a STOCK_RECEIPT journal was left unvoided in the Demo ledger).
- Runbook: documents `XERO_WRITE_ALLOWED_TENANT` (the Demo Company (UK) tenant id) next to `WC_WRITEBACK_ALLOWED_ORIGIN`, and that the rig needs a restart after setting it.

Docs: docs/ops/full-chain-e2e-runbook.md
