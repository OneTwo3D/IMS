### Fixed

- The product page can now change a product between Simple and Non-Inventory, so a stock product loaded as non-inventory can be corrected without editing the database. The change is refused while stock history, open documents, an open kit order or a closed order not yet fully booked in the accounts stand in the way, is confirmed before saving, keeps the shop link and is recorded in the activity log. The CSV import and the WooCommerce sync still refuse it.
- After a refused save on the product form, the dropdowns keep what you chose. Before, a second save without touching a field could change the status, type, supplier or country to the first entry of its list.
