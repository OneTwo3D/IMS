### A refund can wait for its payment (sales, accounting; groundwork, nothing creates one yet)

- A refund can now be recorded as waiting for its payment: the stock entry for the cancelled units is sent at once, while the credit note and the entry out of Unearned Revenue are held and sent together, with the credit note number, once the payment is recorded. No screen, sync or automatic route creates such a refund yet, so refunds behave as before.
- While a refund waits, no retry, scheduled job, credit note PDF or document fetch sends or shows its credit note, and it cannot be deleted. The control reports do not treat waiting as a fault.
- One small change for every refund: the order's ceiling for refunds is now worked out in exact decimals, so an amount exactly on the 1.1p rounding allowance is no longer decided by floating point.
