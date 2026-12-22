### WMS booked-in: the exchange-rate wait count no longer loses waits (Mintsoft)
- When two booked-in runs waited on the same purchase exchange rate at once, one wait could be lost from the count, and a late run could write wait details onto a receipt event that had already been processed, failed, held for review or discarded. Each wait is now counted once, and a late run leaves a moved-on event as it is.

### AR Aging: settled order history is no longer read
- The AR Aging report now leaves orders unread when the database can show they are fully settled at the report date, so a long history of paid invoices no longer slows it as much. Orders with a credit note, a removed payment, a payment in another currency, cash paid back, or payments above the total are still read. The figures and notices are unchanged.
