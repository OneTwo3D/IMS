### Email outbox send cap: a delivered copy after the park is now visible, and the wording is accurate (Email)
- When the worker that held an email before it was parked at the send cap goes on to deliver its copy, the parked row's error text now says a copy was delivered, and an activity entry (`email_outbox_delivered_after_park`) is written for the row. The log line says the claim was parked, not "reclaimed by another worker".
- The park's activity metadata records the count the row is parked at, and the wording says the email was "claimed twice; up to two copies may have been sent" instead of "entered the sender twice".
- `scripts/email-outbox-parked.ts` now refuses unknown or repeated flags, a stray argument, and a missing or flag-shaped row id, instead of ignoring them.
- Tests: the check that a row just reclaimed by another worker is never parked is now deterministic (it fails if the staleness check is removed from the park), and a release is pinned to keep the reclaim count.

Docs: help-docs/documents-email.md (parked emails; the cancel bullet is scoped to the one row).
