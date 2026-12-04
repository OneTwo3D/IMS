### Bill payments are no longer sent onto a bill the ledger already shows as paid (accounting sync)
- Before the sync worker sends a bill payment for the first time, it reads the bill's amount due from the accounting connector (read-only). A bill that is already fully paid, or that has less due than the payment (an overpayment), is not paid again: nothing is sent, the entry is cancelled with a message naming the bill and both amounts (it is never marked as posted; an operator decides), and an error is logged. A bill that cannot be read is not sent and is retried.
- This closes the double payment that a payment recorded by hand in the ledger followed by Mark as paid in IMS could cause.
- Docs: help-docs/xero-sync.md
