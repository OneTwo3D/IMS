### WooCommerce order import: VAT number and VAT-exempt orders

- The VAT number the shop stores in the order field `VAT Number` is now read. It is kept on the sales order and sent to the warehouse when the warehouse order is created.
- An order on which the shop charged no tax and which is marked VAT exempt now takes the `ZERORATEDOUTPUT` 0% rate instead of the destination country's rate. A zero-tax order without that mark is given no positive rate: its invoice is held with the reason. Orders already imported are not rewritten.
