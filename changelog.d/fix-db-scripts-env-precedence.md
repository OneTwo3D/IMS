### Database helper scripts keep an explicitly set DATABASE_URL (development tooling)
- `npm run db:migrate:status|deploy`, `db:schema:diff`, `db:pull`, `db:generate` (and `validate:db`) used to read `.env.local` / `.env` OVER a `DATABASE_URL` already exported by the caller, so a rehearsal or scratch database could be silently replaced by the checkout's own database. A variable already set in the environment now always wins; the env files only fill variables that are unset. The script prints where the URL came from (environment or the env file) with host and database name only, never the password.
- `IMS_GENERATE_OUTPUT_DIR=<dir>` makes `db:generate` write the client into that directory instead of `app/generated`. The fresh-install rehearsal uses it, so its `validate:db` step runs inside the rehearsal test without rewriting the shared client mid-run.

Docs: `docs/development.md` and `docs/installation.md` updated.
