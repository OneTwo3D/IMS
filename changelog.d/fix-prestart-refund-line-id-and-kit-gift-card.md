### Fixes for refunds of orders sent before IMS started (WooCommerce, switched off)

- A refund of a historical order that is left to its task now keeps which order line each refunded line belongs to, so the order-change comparison no longer waits for ever when an order has two lines of the same SKU, or a line without SKU or product. A refund that does not name its line is matched only when a single order line fits. One additive database column.
- A gift card that is part of a refunded kit is no longer offered or accepted as returned stock.
