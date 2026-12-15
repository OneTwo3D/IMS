### Hand-link heal follow-ups (accounting, WooCommerce)

- A parallel draft retired as possibly sent now also clears a stale "never sent" flag, so its ledger standing agrees with its message.
- The link-time module-load failure log names every skipped follow-up (including the check-it task) and no longer claims the push sweep heals it.
- DB tests cover the freshly-linked warehouse-id heal.

Docs: none — internal accounting and log wording; no user-facing behaviour change.
