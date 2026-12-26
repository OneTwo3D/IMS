### The concurrency test tier runs in five parallel parts (CI)

- `tests/concurrency` was by far the slowest check, at the end of `fresh-db-drift`. It now runs as five parallel `concurrency-regressions-part` jobs, each with its own database; `concurrency-regressions` passes only if all five did. `fresh-db-drift` keeps the schema checks.
- A branch rule that requires `fresh-db-drift` no longer covers these tests: require `concurrency-regressions` as well.
- `DB_TIER_SHARD=k/n` runs one part (`npm run test:concurrency`), as for `npm run test:db`.
- Tests: the Xero queue cleanup used by `tests/db` now waits the drain's own 15 minutes before it treats a claim as abandoned.
- Tests: concurrency files that left a tax-rate list stamp or list behind now remove it, and the reverse-charge sales type save test clears the stored account mapping before it saves, so each file stands on its own in any part.
