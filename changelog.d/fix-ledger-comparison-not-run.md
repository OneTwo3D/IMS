### Fixed

- **The nightly check now says when a comparison with Xero could not run.** If the stock value, cost of goods sold or stock in transit cannot be compared (for example no account is mapped or there is no Xero balance yet), the check lists it under "Could not be checked" with the reason and what to do, and notifies once. It stays silent while no accounting connector is connected, sync is off or Xero writes are held.
