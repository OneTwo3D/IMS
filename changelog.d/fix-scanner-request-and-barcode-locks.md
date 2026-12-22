### One barcode on one product in either spelling; one scanner request, one booking

- A UPC-A code and its leading-zero EAN-13 form can no longer be given to two products by the product editor, either CSV import, the WooCommerce import or the Mintsoft barcode backfill. The row or field is refused and reported; no existing barcode is cleared, and products that already share one can still be edited.
- A scanner move, write-off and purchase receipt sent at the same moment with the same `requestId` can no longer both be booked: one succeeds and the other gets `409 conflict`.
