### Fixed

- **The nightly check no longer warns that Allocated Inventory was not checked while IMS is not posting to Xero.** It lists and notifies this only where the other comparisons with Xero are expected: a connector is connected, Xero sync is on and Xero writes are not held. The go-live checks see the warning as before.
