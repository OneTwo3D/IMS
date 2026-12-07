### Read-sync: first scheduled run in progress no longer reads never
- An optional read feed (Mintsoft returns sync, product verification) whose first scheduled run is still in progress stays `pending-first-run` for the rest of its grace instead of reading never (exit 2, gate fail, alarm); only a finished scheduled run (any outcome) ends the grace.
- The documentation now says a re-save of the scheduler or a new binding cannot renew the grace only once a finished scheduled run exists; switching a feed on by its binding alone still gets no grace (documented limit).
- The reconciliation pack no longer accepts a `pending-first-run` count of null; an absent count from an older producer is still accepted.
