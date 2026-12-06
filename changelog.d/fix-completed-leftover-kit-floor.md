### Completed-order leftover release: partially shipped kit lines (sales)

- Releasing leftover allocation on a COMPLETED or DELIVERED order no longer refuses when a kit line shipped only some of its components. Each row is still trimmed to what shipped from it; when the full bundle component-set check then fails on that line, the completed-order release falls back to "every row covers what its shipments commit" (nothing shipped is un-reserved). The fallback is written to the activity log entry. Open-order trims, refunds and closes keep the full check, and an uncovered shipment still refuses.

Docs: help-docs/sales.md (releasing leftover allocation on a completed order).
