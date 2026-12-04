### Completed-order leftovers release: confirm bound to the previewed list, ordered stock locks (sales)
- Confirming **Release leftover allocation / discard drafts** now refuses, changing nothing, if the order changed after the dialog was opened (for example a shipment was reopened for repack and would now be deleted instead of kept); the dialog reloads the current list so it can be reviewed and confirmed again.
- Stock-level locks are now taken in a fixed order (by row id) so two stock-touching actions no longer deadlock transiently, and the release plan is read in a stable order.
- Draft shipments retired by this release are logged with the right cause instead of "a manual allocation edit".
- Docs: help-docs/sales.md.
