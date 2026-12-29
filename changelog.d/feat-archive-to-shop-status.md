### Archiving a product switches it off in the shop

- A product set to Archived (product editor, CSV import or bulk edit, automatic archive) is set to draft in WooCommerce; a variation archived itself under an Active parent is set to private. Only the status is written, whatever the product sync direction. Product sync must be switched on, and the outbound-write and producer holds apply.
- Back to Active publishes it again only where IMS had switched it off. A status changed in the shop afterwards stands.
- Queued in the integration outbox (`woocommerce/product.status`): retried, parked on Sync > Exceptions after 8 attempts, kept without spending attempts while held, or while product sync or the WooCommerce integration is off. With the producer hold enforced and the switch-over step not live, it is recorded as a shadow and not sent.
- A WooCommerce import does not read the draft IMS set as a Draft status, and ignores a delivery older than IMS's last status write.
- New writer-ownership row `woocommerce / product.status` (switch-over step M).
- Migration (expand-only): new columns `products.shopHiddenByImsAt` and `products.shopStatusWrittenAt`.
- The IMS to WooCommerce product push no longer sends a status, in any direction. Changing Draft/Active in IMS is not sent to the shop; only archiving (and coming back from it) writes a shop status.
- One status write per product at a time. After a write whose answer was lost, IMS waits up to 15 minutes before trusting a shop reading that needs no write (new column `products.shopWriteUnconfirmedAt`, in the same expand-only migration).
- A stored shop ID the store answers "no such product" for is looked up by SKU.
