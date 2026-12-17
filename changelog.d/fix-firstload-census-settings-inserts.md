### First load: write-census tolerates the settings rows the load inserts (first load)

- The write-census no longer fails with `1 unexpected: settings` on a target that lacks the settings rows the application's selection lock inserts (every `plugin_<id>_enabled` as `false`, `xero_inventory_account` and `xero_transit_account` as an empty string) the first time a load's posting path takes it, and a fresh installation has none of them. The tolerated set is derived from the lock's own key lists.
- The tolerance is narrow: the census baseline now records a settings probe, and `settings` is excused only when every other settings row is unchanged, each tolerated key was absent at the start and is absent or holds exactly the lock's value now, and any that existed is byte-identical. An update to an existing row, a different value, any other key, or a baseline without a usable probe still fails. The counts, digests and probe are read in one REPEATABLE READ transaction.
- Tests: `tests/first-load/apply-verify-core.test.ts` (absent then inserted passes; wrong value, changed existing row, other key, missing probe fail; strict probe parsing), `tests/first-load/apply-verify.test.ts` (the same against a real database).

Docs: docs/first-load-apply.md (census baseline: the settings rows a load inserts).
