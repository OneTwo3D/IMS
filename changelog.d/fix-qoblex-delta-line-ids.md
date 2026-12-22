### Fixed
- **Qoblex delta sync.** A purchase order the sync creates keeps which line each Qoblex order line became, so a goods receipt is booked on the right line when the order carries the same SKU twice. Orders IMS already held are matched by SKU as before, and a repeated SKU is still refused there. The check of an existing freight order now compares amounts as exact decimals.
