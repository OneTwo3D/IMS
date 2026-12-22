### Qoblex delta sync checks freight tax and valuation before accepting a freight order (inventory)
- A Qoblex freight PO whose tax total is missing or not a number is now report-only; only a known zero tax is copied.
- When a freight order with the Qoblex reference already exists in IMS, it is recorded as synced only if its exchange rate, cost-line base amounts, distribution methods, VAT flags, tax amounts and totals also match what the sync would set; otherwise it is reported and not recorded.

Docs: docs/first-load-apply.md (Qoblex delta sync, Freight POs).
