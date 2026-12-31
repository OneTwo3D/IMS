### Fixed

- **The nightly check no longer warns that Allocated Inventory was not checked while IMS is not posting to Xero.** It lists and notifies this only where the other comparisons with Xero are expected: a connector is connected, Xero sync is on and Xero writes are not held. The go-live checks see the warning as before.
- **The order language backfill writes an order whole or not at all.** If a line changed between planning and writing, nothing of that order is written, the script lists it as skipped, and the next run plans it again.
