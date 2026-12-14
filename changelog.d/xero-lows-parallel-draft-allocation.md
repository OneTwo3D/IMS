### Xero parallel drafts and supplier credit note allocation: review follow-ups (accounting)

- The sweep that retires queued comparison drafts when the draft switch is turned off now reads the switch again inside each retirement, with the setting row locked, so turning the switch on at that instant no longer cancels one draft.
- An existing draft under the order's `IMS-` number is adopted by the order's next draft row only when a sibling draft row's post may have reached Xero (it was retried, has a stale Processing claim, or reached the send point and was not retired as never sent). A draft made by hand with the order's reference is no longer overwritten.
- The record written just before a supplier credit note allocation request is now refused, and nothing is sent, when the row's lease has already run out during the preparation reads.
- Help docs: the supplier credit note allocation note now says that only rows whose latest error still carried "Allocation not confirmed" were given the record by the one-time update.
- Tests: the claim-before-remote-write census now covers the remote helper calls anywhere in the sync processor, checks the store-credit fence by structure rather than by name and count, and rejects aliased fence calls.
