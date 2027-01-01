### Refunds of orders held as history can be left to a task (WooCommerce, switched off)

- `prestart_refund_divert_historical_enabled` (off by default, needs `wc_prestart_refund_tasks_enabled`): a shop refund of an order IMS holds only as history, sent before IMS started, is no longer recorded on the order. It gets the shop refund task and record, IMS asks for no credit note, and the order page lists it. Refunds already recorded are left as they are. One additive database column.

### Fixed

- Saving the goods answer of a shop refund again after an interrupted first attempt now still runs the backorder allocation and the shop stock update, without booking anything twice.
- The booking form lists the booked parts of a kit line instead of adding the part quantities together.
