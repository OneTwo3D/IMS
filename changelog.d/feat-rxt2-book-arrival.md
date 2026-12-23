### Book arrival: a customer return at the returns warehouse

- New **Book arrival** action on a sales order and on Stock Control > Returns in transit: book by hand a customer return that reached a returns warehouse (a binding's Returns go to) or goods-in. It clears returns held in transit. Needs the stock adjust permission.
- It uses the same setup as scanner returns; the setting is now called **Adjustment reason for scanned returns and booked arrivals**.
- Extra units need a second confirmation and raise a task; the task list under Sync > Exceptions is now called **Returns to check**.
- Scanner: units already booked into another warehouse when the return arrived are no longer offered for confirmation at goods-in; the scanner says to receive the stock transfer instead, so stock is not counted twice.
