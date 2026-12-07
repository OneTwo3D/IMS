### Xero: a lost store-credit allocation is flagged even after the row is settled by hand
- A store-credit sales invoice that still has a refund credit note to allocate now records that on its sync row before the invoice is sent, and clears it only once the allocation is confirmed. If the worker stops between the post and the allocation and an operator then settles the row by hand, the nightly check still raises its Sync > Exceptions row (it used to skip every hand-settled row). The row's remedy reads: apply the credit note by hand (or, if the credit was booked on a liability line, do nothing), then mark the row handled. Only applies with the store-credit settlement switch on (off by default).

Docs: help-docs/xero-sync.md.
