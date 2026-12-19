### First load: the preconditions production hit, and a specific refusal for a missing privilege (ops)

- `first-load:apply` now says so when the runner's role may not read the server settings (`data_directory`; SQLSTATE 42501), naming `pg_read_all_settings` and `pg_read_all_stats`, instead of the generic "could not be read". Same exit code (3).
- `docs/first-load-apply.md` gains "Preparing the target": the temporary runner role, FX refresh before the ECB backfill, resetting `base_currency_locked`, disabling (not deleting) connectors, git readability and re-running prepare, rehearsal and record after a new snapshot.

Docs: docs/first-load-apply.md ("Preparing the target"), docs/installation.md ("First load (phase P0)").
