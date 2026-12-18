### The ASN booked-in callback no longer stores the raw request body (stock)

- From this release the warehouse's ASN booked-in callback is stored as an allowlisted projection (ids, references, timestamps, statuses, warehouse ids, and per item SKU, product id, line-correlation keys and quantities). Other fields a callback happens to carry, such as a name, email or address, are dropped before they reach the database. Free-text reference and status strings that are kept (for example Reference, POReference, ExternalReference) are stored up to 200 characters and could carry whatever the warehouse puts there. Receipt processing is unchanged: it never read the stored body, and re-reads the ASN from the warehouse.
- Rows stored before this release keep their raw body until retention compacts them, and retention compacts only processed rows: dead-lettered, held, pending, requires-review and discarded rows keep theirs indefinitely. There is no data migration.

Docs: docs/wms-connector-boundary.md updated.
