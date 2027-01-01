### WooCommerce order import: VAT number and VAT-exempt orders

- The VAT number the shop stores in the order field `VAT Number` is now read. It is kept on the sales order and sent to the warehouse when the warehouse order is created.
- An order on which the shop charged no tax and which is marked VAT exempt now takes the `ZERORATEDOUTPUT` 0% rate instead of the destination country's rate. If no such rate decides it, the invoice is held, also when some other 0% rate would make the tax agree. A zero-tax order without that mark is handled as before (its invoice is held for the tax mismatch). Orders already imported are not rewritten.
- On an order in another currency, shipping tax that differs from net x rate only by the shop's penny rounding before conversion is accepted, and the sales invoice is made to total the order with a rounding line (the Rounding difference account has to be set).
