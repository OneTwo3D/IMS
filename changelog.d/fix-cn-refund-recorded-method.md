### Xero refund payment uses the recorded refund method (accounting)

- Xero: a sales credit-note refund payment IMS records from an operator-recorded refund payment now posts from the account mapped to the method recorded on that refund payment (for example a Stripe-paid order refunded by BACS leaves the BACS account, not Stripe clearing), provided every refund payment recorded for the refund carries that one method and it is in the payment account map; otherwise the original receipt's method is used as before. A refund the gateway paid back still uses the original receipt's method, and a row already pinned keeps its account.
Docs: help-docs/xero-sync.md (refund payment account choice).
