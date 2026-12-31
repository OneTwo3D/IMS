### Shop text is imported cleanly, and order lines read in English with the customer's wording kept

- Product names, options, descriptions and order line text from WooCommerce are stored without HTML codes or tags; descriptions keep their lines. A name that differs from the shop's only by this cleaning is not pushed back.
- An order stores the language it was placed in. A line of an order not in English that is linked to a product is named in English, with the shop's wording kept beside it (shown on the order page by a language button).
- Customer e-mails and the sales order, quote, invoice and credit note documents use the customer's wording. Accounting, warehouse, returns, exports and reports use the English text.
- Migration (expand-only): new columns `sales_orders.language` and `sales_order_lines.customer_description`.
- Two one-off scripts, both list-only unless `--apply` is given: `scripts/refresh-shop-text.ts` and `scripts/backfill-order-language.ts`.
