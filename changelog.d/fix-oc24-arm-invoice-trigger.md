### Full-chain e2e: OC-24 arms invoice_trigger and registers posted Xero documents early (e2e)

- OC-24 now sets `invoice_trigger` to `on_shipped` for the run (as OC-21/OC-22 do) and restores the previous value in `finally`; on the rig, where the trigger is manual, IMS never queued the SALES_INVOICE and the spec timed out.
- New harness helper `trackSyncedXeroDocumentsSince` registers every Xero document the sync log recorded since a start time for teardown. OC-24 calls it after each sync drain and in `finally`, so a spec that aborts before its own `trackDocument` calls no longer strands a journal (a STOCK_RECEIPT journal was left unvoided in the Demo ledger).
- Runbook: documents `XERO_WRITE_ALLOWED_TENANT` (the Demo Company (UK) tenant id) next to `WC_WRITEBACK_ALLOWED_ORIGIN`, and that the rig needs a restart after setting it.
- Review round: the full-chain tier resets `invoice_trigger` to the rig baseline (row deleted) in the order-to-cash `afterAll` and in global teardown, so a hard abort or test timeout in OC-21/22/24 cannot leave the rig armed. `trackSyncedXeroDocumentsSince` now waits for the Xero sync queue to settle (bounded) and retries its connection and reads; its start time is the database `now()`. `xeroDocKindForSyncType` maps `ALLOCATION_REVERSAL`, `DAILY_BATCH_GRIR_RECLASS` and `PURCHASE_FX_VARIANCE` (journals) and `CREDIT_NOTE_ALLOCATION` (a refund cash-out payment). The runbook states the rig `.env` path and how the rig's Demo tenant differs from production's go-live grant.

Docs: docs/ops/full-chain-e2e-runbook.md
