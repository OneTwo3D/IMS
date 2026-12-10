### Xero rounding adjustment uses the currency's minor units (accounting)
- The "Rounding adjustment" planner and the predicted Xero document total now round line amounts, per-line tax and the adjustment to the document currency's minor unit (0 for JPY, 3 for KWD, 4 for CLF/UYW) instead of always two decimals. Two-decimal currencies, and any document that names no currency, behave exactly as before.
- A scheme (IOSS/VOEC/DDP) credit note now freezes the rate its lines actually post with (0%, the zero-rated scheme type or No VAT) on the payload line, so the credit-note PDF's Rounding row and total match the posted credit note instead of being sized at the pre-treatment VAT rate.

Docs: help-docs/xero-sync.md (rounding adjustment on documents).
