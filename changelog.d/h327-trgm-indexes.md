### Order list search indexes (sales, purchasing)
- Adds pg_trgm GIN indexes so the substring search on the sales and purchase order lists no longer has to scan every row: sales orders (order number, storefront order number, customer name, customer email, tracking number), sales order line SKU, shipment tracking number, storefront order links (order number, id) and purchase orders (reference, supplier reference, tracking number). Supplier name and product SKU were already indexed.
- Additive migration only; no behaviour change.

Docs: none — database indexes only, no change to what the lists show or how search behaves.
