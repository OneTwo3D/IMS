### An order is fully refunded when the money left is rounding only (sales)

- "Fully refunded" was 99.9% of the net total, so on a large order a shipping charge or other amount still owed was counted as refunded: the page offered no refund of it, **Cancel** was accepted, and the credit note for an invoice rounded to the order total could be refused. It is now: no more than 0.1% of the net total left, at least 0.011 and at most 0.05 in the base currency.
- Such an order now reads **Partially refunded** until the rest is refunded. Orders already marked fully refunded with more left are reported by the daily refund check as money still to refund; nothing is changed by itself.
- The warehouse push does not create an order with no items when every unit has been refunded but the order is not fully refunded.
- Money refunded without items that covers the goods still to be sent: a new warehouse order is not created (send by hand with Create Shipments, or refund the rest and cancel); an order already at the warehouse gets a task asking to cancel it if the goods must not go. Smaller amounts change nothing.
- Store credit used on an order counts as payment when judging whether such amounts cover the goods.
- A parked order that never reached the warehouse no longer shows under Sync > Exceptions once it is cancelled, fully refunded, shipped, delivered or completed.
- No migration.
