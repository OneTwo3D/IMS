### Editing an order no longer reads coupon codes as a discount (sales, purchasing)

- **Sales order edit:** the order discount and line discount fields show the stored text only when it works out to the stored discount; otherwise they show the amount. A WooCommerce coupon code that starts with a digit no longer becomes a discount, and an order-level amount beside a letter code is no longer dropped on save. Saving an untouched field keeps the codes.
- **Discount text is no longer guessed at:** text that is not a number or a percentage is marked on the sales order form and saving is refused. A comma (`10,50`) is refused as well; it was read as 10.
- **Editing a WooCommerce order:** prices open ex-VAT with Incl. VAT unticked, as they are stored; net prices were read as VAT-inclusive when the shop displays prices with VAT.
- **Purchase order edit:** a line discount amount with no readable discount text (CSV import) is no longer dropped on save.
