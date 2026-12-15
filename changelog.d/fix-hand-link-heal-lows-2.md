### Hand-link warehouse-task heal follow-ups (sync)
- The draft-retirement sweep and the claim-boundary wording no longer treat a stamped draft as "never sent" because of an `abandonedBeforeRemoteCall` flag: that flag only ever sits on a cancelled row, so a flag on a claimable row would be a leftover and a possibly-sent draft is now always worded as possibly sent.
- Linking a hand-made order to WooCommerce logs a distinct line when the warehouse-task heal is skipped because a module failed to load, and the heal no longer takes the order lock for every link: it only locks when a task still saying the warehouse id is not yet known is actually open.
- A failed activity-log write while pointing a hand-linked warehouse task at its recorded warehouse id no longer produces a misleading "could not look up link" warning.
- Tests: the heal is asserted to run after the link transaction commits; the retirement sweep now covers a stamped row with a stale unsent flag.
Docs: none — internal sync hardening with no operator-visible screen or workflow change
