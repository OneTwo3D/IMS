### Purchase-order CSV import: review follow-ups (first load)

- User-visible: a purchase-order CSV row with no `orderKey` is now always an order of its own, even when another row's explicit `orderKey` is spelled like the generated one (for example `row-3`); before, the two could be merged into one order. An explicit `orderKey` that starts with `row-` is also now checked for an existing order with that reference (the "already exists" skip), which was missed before.
- User-visible: `taxRateValue` and `orderTaxRateValue` accept a trailing `%` (`20%` is 20). A value that is not a number is refused with "a number such as 20", and a negative tax rate is refused (with its whole order); zero is still accepted but, as before, resolves to no tax rate (the line falls back to the order's or the supplier's default). With a `%` the number is always a percent (`1%` is 1%, `0.5%` is half a percent); without one, 1 or less is read as a fraction.
- First load apply: the order-key grouping of the purchase-order calls ignores surrounding spaces, as the importer does, so two spellings of one key stay in one call.
- First load snapshot: the sku-exclusions file is decoded strictly as UTF-8, as prepare does, so invalid bytes are refused when the snapshot is made, not later in prepare.
- The "does not declare availableForPurchaseOrders" problem is now built with its row count in one step (same wording).

Docs: help-docs/purchasing.md (CSV import section and the whole-order bullet), docs/first-load-input-spec.md (taxRateValue).
