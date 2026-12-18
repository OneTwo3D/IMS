### A transfer can be booked without a goods-in notice, to move returned units from the returns warehouse into the bound warehouse (stock)

- A new **Book only, no goods-in notice** box on a stock transfer (new transfer form and draft edit), shown only when the source is a warehouse binding's **Returns go to** warehouse (for example RXT2) and the destination is that binding's own warehouse (for example MIL1); any other pair is refused by the server. A flagged transfer books the stock move in IMS exactly like an ordinary transfer (dispatch and receipt, FIFO cost moving with the units), but never raises a goods-in notice (ASN): the ASN button is hidden and the ASN create is refused for every warehouse connector. Use it after the warehouse has moved returned units out of the returns location inside Mintsoft, so Mintsoft's MIL1 count rose and IMS still held the units in RXT2; once the transfer is received the discrepancy clears at the next stock sync.
- Who set the flag is stored on the transfer and shown on its detail, and the activity log records that the transfer was booked without a goods-in notice. The flag is checked again at dispatch.
- Schema: two additive columns on `stock_transfers` (`skipWmsGoodsIn`, default false, and `skipWmsGoodsInById`); no operator action.

Docs: help-docs/stock-control.md (Warehouse Transfers) and help-docs/warehouse.md (Returns go to) updated.
