### Completed-order Allocated reversal retry: waits no longer use the batch limit (xero)
- A completed order that still holds allocated units or an undispatched shipment waits for its trim's Allocated reversal. That wait no longer counts against the nightly batch limit, so orders that wait for good cannot crowd out the cancelled and closed orders behind them.
- The nightly error line now says plainly that the order needs a person (it still holds allocated units or an undispatched shipment), and the Xero sync help page says what to do.
- Allocated and dispatched units are compared per line, product and warehouse, so a sibling component shipped over its allocation no longer hides a scope that still holds units.
