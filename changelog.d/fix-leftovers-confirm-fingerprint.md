### Completed-order leftovers release: confirm bound to the previewed list, ordered stock locks (sales)
- Confirming **Release leftover allocation / discard drafts** now refuses, changing nothing, if the order changed after the dialog was opened (for example a shipment was reopened for repack and would now be deleted instead of kept); the dialog reloads the current list so it can be reviewed and confirmed again.
- Bulk stock-level locks (allocation, transfers, stock counts) are now all taken in one explicit order (product, then warehouse), and the release plan is read in a stable order, which removes a source of transient deadlocks between those actions.
- Docs: help-docs/sales.md.
