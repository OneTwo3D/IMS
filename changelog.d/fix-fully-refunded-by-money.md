### An order is fully refunded when the money left is rounding only (sales)

- "Fully refunded" was 99.9% of the net total, so on a large order a shipping charge or other amount still owed was counted as refunded: the page offered no refund of it, **Cancel** was accepted, and the credit note for an invoice rounded to the order total could be refused. It is now: no more than 0.1% of the net total left, at least 0.011 and at most 0.05 in the base currency.
- Such an order now reads **Partially refunded** until the rest is refunded. Orders already marked fully refunded with more left are reported by the daily refund check as money still to refund; nothing is changed by itself.
- The warehouse push does not create an order with no items when every unit has been refunded but the order is not fully refunded.
- No migration.
