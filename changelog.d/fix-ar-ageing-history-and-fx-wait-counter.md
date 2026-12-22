### WMS booked-in: the exchange-rate wait count no longer loses waits (Mintsoft)
- When two booked-in runs waited on the same purchase exchange rate at once, one wait could be lost from the count, and a late run could write wait details onto a receipt event that had already been processed, failed, held for review or discarded. Each wait is now counted once, and a late run leaves a moved-on event as it is.

Docs: none — no screen, setting or operator step changes; only which concurrent write wins.
