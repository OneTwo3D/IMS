### Runbook: stage proof no longer despatches on live client 89 (docs)

- Stage proof item 6 (attended test despatch with stock adjustment and billing reversal) is replaced by a post-M watch of the first real full and split despatches; a mismatch is a stop condition and triggers the M rollback. Item 1 now carries the owner's test-order rule (non-stocked SKU, placed while the warehouse is closed, deleted before 07:00).

Docs: docs/woocommerce-live-runbook.md "Stage proof" items 1 and 6 and the step M despatch checklist updated.
