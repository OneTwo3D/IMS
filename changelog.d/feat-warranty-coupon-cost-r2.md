### Warranty replacement: in-transit returns, per-line attribution, stamp upkeep, readiness (xero)
- An in-transit return of a warranty line now debits Stock in Transit, records the transit row and links the return document for the full amount (only the credit side splits between COGS and the warranty account), so the arrival clears it all.
- A return before the shipment is journaled, and a staged refund, split warranty and COGS by the order line whose cost is actually returned, not by the shipment ratio or the refund line's own link.
- The warranty mark follows edits (cleared when an IMS edit charges for the line; re-derived by the WooCommerce unpaid-order rewrite). The COGS sub-ledger cross-check no longer goes inconclusive for warranty-only journals. Readiness names a missing or archived warranty account while codes are configured.

Docs: help-docs/xero-sync.md, "Warranty replacement orders".
