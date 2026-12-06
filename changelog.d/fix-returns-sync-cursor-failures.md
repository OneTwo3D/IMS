### Mintsoft returns sync: several failing returns no longer move the cursor past them (operations)
- When two or more returns failed in the same run, the sync cursor moved to the run's start time and the failed returns were never polled again. The cursor now stays at the earliest failed return (or at the previous cursor if a failed return has no usable received time), so all of them are retried on the next run. Re-reading an already-imported return only updates its inbox row; it books no stock.
- A return that fails on every run keeps the cursor pinned; the run reads PARTIAL and each failure is in the sync log until it is fixed.

Docs: help-docs/troubleshooting.md.
