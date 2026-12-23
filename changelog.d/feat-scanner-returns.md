### Returns by RMA on the handheld scanner, IMS side (scanners)

- Scanner API: `GET /api/mobile/v1/returns/order` finds an order by its RMA number and lists what shipped and what is already booked back; `POST /api/mobile/v1/returns` books the returned items into the goods-in warehouse (one returns-inbox row per product and return reason, connector `cambridge-scan`). `GET /meta` gains `returns` and `returnReasons`.
- **One thing to set before it is offered:** Settings > Inventory > **Adjustment reason for scanned returns** (an active reason with a GL account), besides the goods-in warehouse and at least one return reason. It stays off while the condition check on returns is switched on.
- Units a refund already restocked are refused. Items not on the order can be confirmed on the scanner and raise a task under Sync > Exceptions > **Scanned returns to check**.
- No refund is made and no customer message is sent.
- With returns in transit switched off, a refund made after a scanned return still restocks the same units again; switch it on before using returns on the scanner.
- Expand-only migration: the operator task reason `SCANNED_RETURN_EXTRA`.
- Scanner API: confirming returned items that are not on the order (or more than is still out) needs the stock adjust permission and, while the scanner asks for one, a PIN sign-in; an ordinary return needs no PIN.
