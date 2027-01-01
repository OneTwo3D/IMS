### Guided booking of refunds of orders sent before IMS started (WooCommerce, switched off)

- Two new switches, both off by default. While off, no stock or journal can be booked from a task. Two additive database columns.
- `prestart_refund_booking_enabled`: on a shop refund task's record page a person says per line whether the goods came back; what did is added by stock adjustment (warehouse, quantity, unit cost), kits as their components. Never more of a line than was refunded, nor of a product than the order had over all its lines; where IMS does not know that number, or a kit part is above the recipe, you confirm you checked the shop order. A double submit books once. No sales order, invoice or credit note is made, and the task reminds you who makes the credit note.
- `prestart_refund_ims_is_master`: while off, the Qoblex return number, date and warehouse are asked and the journal takes the Qoblex date; once on, journals are dated today and goods default to the default return warehouse.
- The operator adds the adjustment reason "Return of an order sent before IMS" (cost of goods sold account); IMS does not create it.
- With booking on, an open task whose refund was deleted in the shop is closed; with goods already booked it stays open and no more can be booked from it.
- A Qoblex return dated on or before the day the opening stock was counted is refused (on that day: compare with the count).

### Fixed

- A record made late for a task IMS had closed itself now shows that outcome; the refunded amount shows in its currency's own precision; the ordered quantity is "not known", not a sum, when the refund does not name which of several order lines of a product it gives back.
