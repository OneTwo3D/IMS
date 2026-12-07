### Mintsoft kit amendments: a transient failure no longer resets the "order change not applied" row; a kit not yet a bundle no longer blocks the header (warehouse)
- A temporary failure (a failed Mintsoft read, a 5xx, a timeout) on a later sweep no longer closes the standing "order change not applied" row, so its age is kept and it still escalates. It closes only when the change is applied (or partly applied), or Mintsoft says the order can no longer be amended.
- A kit linked to a Mintsoft product that is not a bundle yet no longer refuses the whole order change: the header change (address, service, notes) is sent again, as before kit amendments, while the order's items are left untouched (no item is added, updated or deleted for that order in that pass) and the row tells you to create the bundle in Mintsoft or link the kit to its bundle.
- The row no longer keeps a stale reason when a change is skipped only because an earlier courier note could not be recorded.

Docs: docs/mintsoft.md, help-docs/warehouse.md.
