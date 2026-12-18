### Purchase-order CSV import: an order is created whole or not at all (first load)

- User-visible: the purchase-order CSV importer now skips a whole order when any of its rows is refused (unknown supplier, SKU or warehouse, bad quantity, cost, `createdOn` or line date, unresolvable tax rate), in the preview and when importing. Before, only a restricted destination warehouse did that and the other row errors skipped just their row, so an order could be created from its remaining rows. Rows with no `orderKey` are still orders of their own. An order with rows past the 10,000-row import limit is skipped whole as well.
- User-visible: a non-numeric `taxRateValue`, `orderTaxRateValue`, `orderDiscountForeign` or `lineDiscountForeign` (for example a typo such as `abc`) is now refused, and so is its whole order, instead of being read as blank (which created the order at the gross price). Blank cells are still allowed.
- First load apply: the "does not declare availableForPurchaseOrders" problem now also says how many purchase-order rows load into that warehouse.
- The snapshot exclusion check reads its header exactly as prepare does (no extra normalisation), with a test that the two accept and refuse the same headers.
- Reconciliation pack R7: a fully received line no longer makes an order fall back to the exact order-level check, so the per-line discount allowance still applies; nothing else is more lenient.

Docs: docs/first-load-input-spec.md (purchase-orders output header), help-docs/purchasing.md (CSV import).
