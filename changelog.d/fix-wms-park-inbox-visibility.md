### Warehouse push: orders parked as "not proved to be ours" now show in the exceptions inbox

- A warehouse link left at PENDING_VERIFY after its verification budget is spent (the systemic-failure breaker held the quarantine back, or the connector reports an unverified id but cannot verify one) is now listed under Sync → Exceptions → blocked order pushes, and in the needs-attention notification, with the operator message and instruction.
- A link that reports an unverified id with no way to verify it is now written at the budget so it is listed; links still inside the budget stay out of the inbox.
- Ambiguous-create links the reconcile pass could not prove were already listed (state AMBIGUOUS_CREATE with the message); tests now pin that.

Docs: help-docs/warehouse.md (new "Warehouse order not proved to be ours" entry).
