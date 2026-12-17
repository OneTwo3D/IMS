### First load: write-census tolerates the four settings rows the load inserts (first load)

- The write-census no longer fails with `1 unexpected: settings` on a target that lacks `plugin_mintsoft_enabled`, `plugin_xero_enabled`, `xero_inventory_account` and `xero_transit_account`. The application's selection lock inserts these rows (the plugin switches as `false`, the account mappings as an empty string) the first time a load's posting path takes it, and a fresh installation has none of them.
- The tolerance is narrow: the census baseline now records a settings probe, and `settings` is excused only when every other settings row is unchanged, each of the four was absent at the start and is absent or holds exactly the lock's value now, and any of the four that existed is byte-identical. An update to an existing row, a different value, any other key, or a baseline recorded by an earlier build still fails.
- Tests: `tests/first-load/apply-verify-core.test.ts` (absent then inserted passes; wrong value, changed existing row, other key, missing probe fail; strict probe parsing), `tests/first-load/apply-verify.test.ts` (the same against a real database).

Docs: docs/first-load-apply.md (census baseline: the four settings rows a load inserts).
