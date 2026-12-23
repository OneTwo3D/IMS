### A failed sales invoice entry keeps its invoice number (Xero)

- When an order made in IMS has no invoice number yet and its accounting invoice entry has failed, generating the number now records the number that entry carries instead of a new one. A retry sends the entry as it was queued, so the invoice PDF no longer shows a different number from Xero.
- A new number is still minted when the failed entry can never be retried, was replaced by a later entry, had its document deleted, or its number is already on another order.
