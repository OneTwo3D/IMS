### Mintsoft align-down: reactivation re-arms; quieter "cleared" notice (WMS)
- A binding that was deactivated and later reactivated could write off on its first run, using a weeks-old sync as the "previous run". The deactivation handover job is now a barrier (only the alignment-exit handover is skipped when choosing the previous run), and a previous run older than 3x the sync frequency plus 60 minutes re-arms. Normal cadences are unaffected.
- The "circuit breaker cleared" notice is sent only by a run that actually wrote off stock, and the breaker's notification state is read from the latest live completed run, so a failed run mid-trip no longer re-pages.
- The run start time comes from the job reservation instead of an extra query.
- No migration. Not done: rolling daily write-off cap, unlinked-order age filter.
