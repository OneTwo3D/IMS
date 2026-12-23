### Send stock to the 3PL as a parcel from the handheld scanner, IMS side (scanners)

- Scanner API: `GET /api/mobile/v1/parcel`, `PUT /api/mobile/v1/parcel/lines/:productId`, `POST /api/mobile/v1/parcel/dispatch` and `POST /api/mobile/v1/parcel/:id/notice` pack Restock stock into a parcel, dispatch it as a stock transfer to the 3PL with courier and tracking number, and ask the warehouse connector for its goods-in notice. `GET /meta` gains `parcel`; errors gain `409 changed`.
- It is offered only with exactly one active Restock warehouse, exactly one connected 3PL warehouse and permission to send notices to the warehouse system.
- The Stock Control transfer list marks a scanner parcel and shows its courier and tracking number. A dispatched parcel whose notice is not confirmed can be retried from the scanner or handled with the transfer's ASN button.
- Expand-only migration: six columns on stock transfers. No backfill.
