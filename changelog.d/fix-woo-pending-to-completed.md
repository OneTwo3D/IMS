### WooCommerce orders that go straight from pending to completed

- An order held as Pending payment that WooCommerce reports as completed, with a paid date, is now released and completed instead of being refused on every retry.
- A completed WooCommerce order with nothing physical on it (non-inventory products and fees only) is now marked Shipped without a shipment, including one that was already Processing.
- With no paid date the order stays held; it is listed once under Sync > Exceptions instead of being retried.
