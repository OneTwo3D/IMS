### Coupon back-fill reads a shadowed deferral batch as a shadow (Xero parallel run)

- The WooCommerce coupon back-fill (`applyWcCouponCorrection`, the ledger hand-off and `scripts/backfill-wc-coupon-order-discount.ts` report) no longer reads a revenue-deferral batch that was held as a shadow during the parallel run as a posted IMS journal. It is reported, and written to the activity log, as held as a shadow with the incumbent accounting system owning the journal, and it does not by itself raise a ledger hand-off.
- A queued invoice or deferral row created before the writer-side cut-off (which IMS never sends) no longer makes the order decline for ever; it is counted apart, listed in the report and recorded in the activity log.
- Nothing new is sent to Xero; no queue row is created, changed or cancelled.

Docs: docs/installation.md (readers of sync rows under a shadow: the finding is closed).
