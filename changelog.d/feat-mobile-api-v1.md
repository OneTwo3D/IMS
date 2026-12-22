### Scanner API: lookup, barcodes, goods-in, moves and purchase receiving
- New endpoints under `/api/mobile/v1`: `meta`, `lookup`, `products/changes`, `products/:id`, `products/:id/barcode`, `goods-in`, `moves`, `pos/expected`, `pos/:id` and `pos/:id/receive`. The API stays off until `mobile_api_enabled` is switched on.
- A repeated write with the same `requestId` answers the original success and books nothing more; with different content it is refused.
- A repeated stock write-off no longer releases allocations, pushes stock or writes the Activity log a second time.
- `POST /operator` is refused while the scanner's PIN switch is off.
