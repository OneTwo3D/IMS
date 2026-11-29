### Sales credit notes: an unreadable duplicate-check switch no longer waits silently for ever (both credit-note switches stay off)
- A credit note held back because IMS cannot read the duplicate-check switch now has its own wait reason (awaiting switch), leaves one evidence entry a day, and fails for a person after 3 days of continuous waiting with a message saying what to check. Nothing is read from Xero while the switch state is unknown.
- A missing switch definition is treated as a programming error (the read throws) rather than as an unknown switch.
- Tests: the create-path unknown-switch wait and the duplicate-hold call site are now tested by behaviour instead of by reading the source.
Docs: help-docs/xero-sync.md (Settling a credit note).
