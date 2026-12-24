### A waiting refund keeps its reservations, and its accounting is retried by itself (sales)

### Fixed

- A refund whose accounting did not finish now keeps the refunded units reserved until it has. Releasing them first left the retry with nothing to reverse, so their value could stay in Allocated Inventory. Actions that would rebuild or release the order's reservations meanwhile say that the refund is waiting.
- IMS now retries such a refund's accounting by itself, every 15 minutes (not while accounting sync is off), and releases the units when it succeeds. **Retry Accounting** does the same at once.
