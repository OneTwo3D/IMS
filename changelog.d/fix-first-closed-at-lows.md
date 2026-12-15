### Return proof: first-close time is written atomically and the backfill is corrected (returns)
- The first Replaced / Refunded only close of a returns-inbox row is now stamped in the same transaction as the status change, with a guard that only fills an empty value. Two operators changing the same row at the same moment can no longer overwrite the first close with the later one.
- A new data migration corrects rows that were closed more than once before the first-close column existed: their first-close time is taken from the earliest close in the activity log instead of the last status change. It only ever moves the time earlier, and leaves rows without a log entry alone.
- Documented: a mistaken first Replaced or Refunded only close cannot be undone by re-closing (the row stays fenced, the refund stays unproven, never a double booking); ask an administrator.
- Tests: db tests for the stamp guard (including two real concurrent transactions) and for the correction migration.
- Docs: help-docs/sales.md (returns inbox, wrong first close)
