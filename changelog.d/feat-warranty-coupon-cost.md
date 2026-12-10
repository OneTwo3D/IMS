### Warranty replacement orders book their cost to the warranty account (xero)
- New settings `xero_warranty_coupon_codes` (empty by default = off) and `xero_warranty_cost_account` (default 360). A WooCommerce order line fully discounted by a configured warranty coupon is marked a warranty replacement at import: the sales invoice keeps it at zero value on the sales account, the daily shipment journal debits the warranty account instead of COGS for its dispatch cost (credit side unchanged), a return credits the warranty account, and the order is never moved to the Discounts Given account. Nothing changes until the owner sets the coupon codes.

Docs: help-docs/xero-sync.md, "Warranty replacement orders".
