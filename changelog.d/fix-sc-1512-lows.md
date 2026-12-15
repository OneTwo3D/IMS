### Chargeback hold alert wording, store-credit check, hold stamp retention (accounting)

- The stalled-chargeback alert for a legacy hold whose time was never recorded now says the hold began "no earlier than" the date, and that the wait may be shorter than 72 hours, instead of "since at least".
- The nightly lost store-credit allocation check reads every line an unwritten-record row carries for an invoice, so a failed-allocation line after a fallback line counts.
- The chargeback hold stamp (live or backfilled) is exempt from activity-log retention, so the sweep no longer undoes the backfill.

Docs: updated help-docs/xero-sync.md for the alert wording.
