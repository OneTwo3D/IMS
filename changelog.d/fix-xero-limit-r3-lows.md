### Xero shared call budget: interrupt and give-back follow-ups (xero)
- When the give-back of a script's unused Xero reservation could not be confirmed, the warning now says that if unsure the operator should NOT run the printed `UPDATE` (an over-count only blocks calls until the hour rolls over; a release that had already committed would be given back twice), and shows a read-only `SELECT`. The scripts now print the bucket they hold their calls in, and its `used`, right after reserving and after each hourly move.
- An interrupt that lands while `reconcile:pack` or an operator script is moving its held calls into the next hour now waits for the move, so the give-back and its message name the bucket the hold actually sits in.
- The three operator Xero scripts now exit 130 (Ctrl-C), 143 (terminate) or 129 (hang-up) after an interrupt, not 1, even when the run was stopped by its own refusal.
- The terminal prompt test now arms its kill timer from the start and fails, rather than hangs, when the child never reaches the prompt.

Docs: help-docs/xero-sync.md (what the give-back warning says and the exit codes).
