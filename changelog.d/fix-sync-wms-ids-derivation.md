### Sync page WMS connector id derivation is now unit-tested (sync)
- The /sync page's lists of offered and ambiguous WMS connectors now come from one small exported function instead of inline code, with tests covering none, one, several enabled and unavailable connectors. No change to what the page shows.

Docs: none — internal refactor; the /sync page behaves exactly as before.
