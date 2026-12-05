### Bill payment ledger guard: follow-ups (accounting sync)
- A bill payment refused because the ledger already shows the bill paid now cancels the entry and raises its Sync exceptions item in the same transaction. If the item cannot be written the entry is not cancelled and is retried, so a cancelled payment can no longer be left without its item.
- Sync exceptions now describes that item as "IMS cancelled this and does not retry it" (its own class) instead of "IMS retries this".
- A bill payment whose bill is still a draft or awaiting approval now waits (offered again after 30 minutes, with delays doubling up to 6 hours, no retry spent, 30-day cap) instead of running through its retries and failing during a long approval.
- An entry that was attempted before is now also checked against the bill after the ledger fence found no payment of its own: a payment recorded by hand after a failed attempt is no longer paid a second time (the entry fails with a message instead of being cancelled).
- The refusal line in the activity log is now scoped to the bill's purchase order.
- Docs: help-docs/xero-sync.md
