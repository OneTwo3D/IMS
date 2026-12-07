### Coupon back-fill reads a shadowed deferral batch as a shadow (Xero parallel run)

- The WooCommerce coupon back-fill (`applyWcCouponCorrection`, the ledger hand-off and `scripts/backfill-wc-coupon-order-discount.ts` report) no longer reads a revenue-deferral batch that was held as a shadow during the parallel run as a posted IMS journal. It is reported, and written to the activity log, as held as a shadow with the incumbent accounting system owning the journal, and it does not by itself raise a ledger hand-off. "Held" needs the batch's surviving rows to be all shadows and the durable shadow record to exist; otherwise it reads as before.
- A queued invoice or deferral row created before the writer-side cut-off (which IMS never sends and which never drains) still stops the order being corrected, but the outcome is now terminal and named (`PRE_CUTOFF_QUEUED`) with the remedy, instead of "re-run once the queue drains". Nothing is corrected past such a row.
- Nothing new is sent to Xero; no queue row is created, changed or cancelled.

Docs: docs/installation.md (readers of sync rows under a shadow: the finding is closed; pre-cutoff outcome and remedy).
