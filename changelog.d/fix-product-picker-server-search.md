### Product pickers search the whole catalogue (stock, purchasing, sales)
- The product search in the stock transfer dialog, the transfer draft editor, the bulk stock adjustment dialog, the purchase order form, the sales order form and the return exchange dialog only searched the first 1000 products the page had loaded, so most of a 2000-product catalogue could not be found by SKU. Every picker now searches on the server as you type (SKU, name, barcode or MPN, any capitals, up to 20 matches, each picker keeping its own product-type and status rules), and the pages no longer load the product list at all. Stock, price, tax category and cost arrive for the products you pick.

Docs: help-docs/stock-control.md, help-docs/inventory.md, help-docs/purchasing.md, help-docs/sales.md.
