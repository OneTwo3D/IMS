### Xero shared call budget: interrupt and give-back follow-ups (xero)
- When the give-back of a script's unused Xero reservation could not be confirmed, the warning now tells the operator to check the bucket's current count with a read-only query FIRST and only then run the printed `UPDATE`, because a release that had already committed would otherwise be given back twice.
- An interrupt that lands while `reconcile:pack` or an operator script is moving its held calls into the next hour now waits for the move, so the give-back and its message name the bucket the hold actually sits in.
- The three operator Xero scripts now exit 130 (Ctrl-C), 143 (terminate) or 129 (hang-up) after an interrupt, not 1, even when the run was stopped by its own refusal.
- The terminal prompt test now arms its kill timer from the start and fails, rather than hangs, when the child never reaches the prompt.

Docs: help-docs/xero-sync.md (what the give-back warning says and the exit codes).
