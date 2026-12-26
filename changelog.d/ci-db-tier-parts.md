### The database test tier runs in three parallel parts (CI)

- The `tests/db` tier no longer fits one job's time limit. It now runs as three parallel `db-backed-regressions-part` jobs, each with its own database; `db-backed-regressions` passes only if all three did.
- `DB_TIER_SHARD=k/n` runs one part (`npm run test:db`); the skip census holds each part to its own files.
- Tests: the `tests/db` files that drain the Xero queue first clear jobs that earlier files left behind without a sync row (`tests/helpers/xero-orphan-jobs.ts`). They now need a database stamped disposable and declared in `IMS_CONCURRENCY_SCRATCH_DB`, as CI's already is.
