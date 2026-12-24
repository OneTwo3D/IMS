### Scanner API: return to supplier for credit (mobile)

- Scanner API: `GET /supplier-returns/sources` and `POST /supplier-returns` return goods from goods-in or quarantine to the supplier for credit, and `supplierReturnOutcomes` and `supplierReturnReasons` are in `GET /meta`. It books the purchase order page's return, limited to stock that is free and still attributable to the order line. A scanner return cannot be undone.
- Settings > Inventory has a list of supplier return reasons (Damaged, Wrong item, Poor quality, Other to start with).
- Purchase order return: a repeated submission with the same key and different content is now refused instead of answering success, and the return button is no longer offered on a shipped order.
- A "coming later" note is hidden once as much has arrived as was short when it was written, also if the line is raised afterwards. `comingLater` has `qty`, and the purchase order page shows it.
