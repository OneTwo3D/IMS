### Read-sync: grace for optional feeds switched on, and two small liveness fixes (operations)
- An optional read feed (the Mintsoft returns sync and product verification) that is switched on, or back on, no longer reads never/stale at once: for one limit after the switch-on it shows as `pending-first-run`. That state gives exit code 0, raises no alarm, and the go/no-go gate lists it as awaiting a first run (not fresh, not failing). Required feeds are unchanged.
- A returns-sync run that ended PARTIAL but handled at least one return now counts as alive, so one return that keeps failing no longer holds the feed stale. A PARTIAL product verification still does not count (its error count is not per product).
- Product verification with no eligible product now records a SUCCEEDED run with zero items instead of writing no run.
- The 6 h and 36 h limits stay fixed (not derived from the editable schedule); this is documented.

Docs: docs/installation.md (read-sync liveness blocks, go/no-go gate), help-docs/settings.md.
