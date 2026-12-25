### Supplier replacements (purchasing, scanner)

Must not be released without the follow-up change that adds "Supplier will credit instead": without it, an order with a replacement the supplier never sends cannot be closed or cancelled.

- **Return Items** asks whether the supplier is to credit the goods or replace them, on the purchase order page and on the scanner.
- A replacement reopens the order line. It is received on the same purchase order and comes back into stock at exactly the value it left at, with no new bill and no credit note. Later landed costs do not change it.
- Close and Cancel are refused while a replacement is awaited.
- The Supplier Returns list and returns note say what was asked of the supplier.
- Scanner API: `supplierReturnOutcomes` includes `REPLACEMENT`; purchase order lines and incomplete lines carry `qtyAwaitingReplacement`.
- A receipt keeps the order's first received date, and no longer re-stamps a linked freight order that is already received, invoiced or closed.
- Replacements are not counted in supplier performance, lead time or on-time figures, or in the observed lead time used for reorder points.
