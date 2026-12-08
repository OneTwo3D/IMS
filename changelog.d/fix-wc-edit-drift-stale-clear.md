### WooCommerce edit exception: an older retried webhook no longer clears a newer one

### Fixed
- An older WooCommerce webhook retried from the inbox can no longer clear (or replace) the "edited in WooCommerce after import" exception raised by a newer edit. The exception now records the order's WooCommerce modification time (`date_modified_gmt`), and only a payload at least that new may replace or clear it; a payload with no readable time leaves an open exception as it is. Only a strictly newer payload clears an exception (the time has one-second precision). The compare-and-write runs under the order row lock with an explicit lock wait, is retried once, and a failure is logged with the order id.
- Docs: none — corrects an internal compare-and-clear rule of an existing exception row; no setting, screen or procedure an operator follows changes.
