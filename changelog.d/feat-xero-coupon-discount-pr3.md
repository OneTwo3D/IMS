### Coupon discounts on the Discounts Given account: EU-scheme credit notes, exact refund shares, hand discounts, runbook (Xero)

- A credit note on an EU IOSS/VOEC/DDP order whose invoice carries its coupon discount on the discount account is now raised in that shape instead of refused: the refunded share comes back on the discount account at the scheme's zero-rated tax type with a VAT amount of 0, so the total, the VAT line and the tax per tax type equal the netted scheme credit note.
- Each refund line's coupon-discount share is fixed the first time its credit note is built and stored on the refund line (new column `sales_order_refund_lines.coupon_discount_share`); later refunds take what was already handed back from those stored amounts, so deleting an earlier refund no longer moves a later share by a penny, and the refunds still sum to exactly the line's discount.
- The importer records the coupon part of each line discount (new column `sales_order_lines.coupon_discount_amount`). An update of a new-shape invoice, and the refund shares, now move only that part: a line discount an operator added by hand after import stays netted. Orders imported before the column existed (nothing recorded) behave as before. With the switch off nothing is posted differently.
- R12 test for a month mixing every coupon-discount shape. The VAT report reads stored VAT, not the posted shape.
- Runbook: the exact Xero demo-organisation checks behind `xero_coupon_demo_checks_passed` and the order of switching the shape on.

Docs: help-docs/xero-sync.md (Coupon discounts on the Discounts Given account).
