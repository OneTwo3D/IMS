### A WooCommerce order set to "Delivered" now counts as delivered (storefront)

- With the WooCommerce delivery source, a Woo order status of `delivered` (set by TrackShip or by hand) is delivery evidence, even when the order has no TrackShip status. It moves an order IMS holds as Shipped to Delivered and wins over a stale in-transit TrackShip status. It never forces Delivered onto an order IMS has not shipped, and no status mapping was added.

Docs: help-docs/settings.md (Delivery Tracking).
