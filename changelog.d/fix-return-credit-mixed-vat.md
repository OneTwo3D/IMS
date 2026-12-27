### Fixed

- Supplier returns on a bill with more than one VAT rate: the draft supplier credit note now takes the VAT of the returned units' own bill line instead of the bill's average, which made it too low for goods billed with freight without VAT. Such a draft can be posted when the returned units share one VAT treatment. Drafts saved earlier keep their amount.
- Closed missing units: while writes to the accounting system are on hold, the warning says so instead of saying posting is off, and undoing a closing is no longer advised where it would be refused.
