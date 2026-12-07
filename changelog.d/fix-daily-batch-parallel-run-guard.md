### Parallel run: daily batches never post work of the incumbent's era (xero)

- The rebuild verdict of the Xero daily batches (the recreate sweep and the three reconciliation sweeps) now reads the durable shadow record of a batch (`outbound_shadow_writes`, subject `DailyBatch`) instead of relying only on its retention-bound sync row: a batch the record names is never rebuilt after the hold lifts, and one exception-inbox entry is raised.
- The GR/IR reclass no longer posts, after the hold lifts, a day that a durable shadow record names. Its movements are consumed terminally (`INCUMBENT-SHADOW:<record id>`), nothing is queued, and one inbox entry is raised. Days with no shadow on record post exactly as before.
- A fresh A1/A2/B batch for a day a durable record names is recorded as a shadow after the hold lifts (never queued); the GR/IR refusal is per order, so a purchase order straddling the lift is never posted by halves.
- New refusal kinds `daily_batch_<group>_incumbent_era` (check Xero, post by hand only if missing, mark handled). Batch keys and amounts of IMS-era work are unchanged.
- Docs: `docs/installation.md` (parallel-run daily-batch guard, per-group table) and `help-docs/xero-sync.md` (daily batches during the parallel run, GR/IR section, refusal kinds table) updated.
