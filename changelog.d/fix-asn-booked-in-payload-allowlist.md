### The ASN booked-in callback no longer stores the raw request body (stock)

- The warehouse's ASN booked-in callback is now stored as an allowlisted projection (ids, references, timestamps, statuses, warehouse ids, and per item SKU, product id and quantities). Any other field a callback happens to carry, such as a name, email or address, is dropped before it reaches the database, so no personal data can sit in a receipt event with no subject key to erase it by. Receipt processing is unchanged: it never read the stored body, and re-reads the ASN from the warehouse.

Docs: docs/wms-connector-boundary.md updated.
