### No-refund close: a create with no read-back no longer blocks the close forever

- An order whose warehouse create could not be read back (the "line ids not trusted" mark) used to be refused for Close without refund permanently, even after the warehouse had despatched everything that was sent. That mark is now ignored once the warehouse's own despatch records prove the whole sent scope was despatched. It still blocks while the despatch is partial or unproven, while an amendment lease is live, after an amendment of unknown outcome, and for a frozen scope. The completed-order leftovers release uses the same rule.
- Docs: help-docs/sales.md (Closing a partly shipped order without a refund).
