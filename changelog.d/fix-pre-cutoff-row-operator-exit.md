### Live operator exit for accounting rows queued before the writer-side cut-off (Xero, coupon back-fill)

- New `npm run retire:pre-cutoff-row -- --order <id> | --row <id>`: a dry run by default; `--apply --yes --by <name> --note <why>` closes a PENDING, FAILED or stale PROCESSING Xero row created before the cut-off as CANCELLED with the operator-assertion basis ("the incumbent system owns this period"), so it can never be delivered even if the cut-off later moves, and the WooCommerce coupon back-fill no longer counts it as live work. It refuses any row with a document id, a create-dispatch marker or a remote-attempt record, makes no Xero call, and writes a WARNING activity-log entry in the same transaction.
- The coupon back-fill `PRE_CUTOFF_QUEUED` remedy now names this command (and says `retire:held-backlog` is scratch/development only and parks a claimed row as FAILED, which still blocks); the `LIVE_*` declines point at it while a cut-off is in force, which covers a pre-cut-off FAILED or stale PROCESSING row.
- The shadow-reader census reasons for `readLiveInvoiceEvidence` and `readWcCouponShadowedDeferralBatches` now state the durable-record condition.

Docs: `docs/installation.md` (new section "Closing a row queued before the cut-off", open-findings text).
