### Daily batch: a handled or claimed batch is reported once, not every night

- The nightly rebuild sweep no longer rolls back a hand-post claim's postponement record, and reports a batch whose posting key is marked handled (or held under a claim) once instead of every night; a handled key is then left alone. Nothing about which journals post or are refused changes.
- The GR/IR "marked handled, but already reclassed" error now says what happens when only some of the group's orders were already reclassed (their remaining movements post normally under a new reference) instead of saying they stay unconsumed.
- Docs: help-docs/xero-sync.md (exception inbox, handled items).
