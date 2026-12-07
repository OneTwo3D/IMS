### Read-sync: grace for optional feeds never yet run, and an empty product verify records a run (operations)
- An optional read feed (the Mintsoft returns sync and product verification) for which no scheduled run (of any outcome) has ever been recorded no longer reads never at once after it is switched on: for one limit after the switch-on it shows as `pending-first-run`. That state gives exit code 0, raises no alarm, the go/no-go gate lists it as awaiting a first run (not fresh, not failing), and the reconciliation pack reads it as not fresh for items that depend on it. A feed that has had any scheduled run gets no grace (once a finished run exists a later settings write or new binding cannot renew it; before that they can); switched back on after a long time it reads stale until its next success (accepted). Required feeds are unchanged.
- Only a SUCCEEDED returns-sync run counts as a success; a PARTIAL run (one return keeps failing) lets the feed read stale after its limit. This is documented.
- Product verification with no eligible product now records a SUCCEEDED run with zero items instead of writing no run.
- The 6 h and 36 h limits stay fixed (not derived from the editable schedule); this is documented.

Docs: docs/installation.md (read-sync liveness blocks, go/no-go gate), help-docs/settings.md.
