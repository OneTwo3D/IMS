### Fixed

- **The Allocated Inventory check no longer says it could not run while IMS is not posting to Xero.** Its "was not checked" warning is now raised only where the other comparisons with Xero are expected: a connector is connected, Xero sync is on and Xero writes are not held. A warning that no longer appears also no longer needs a written acceptance in the go-live checks.
