### `next build` no longer refuses a non-ASCII database schema (deployment)
- The database client is now constructed on first use instead of when `lib/db` is imported, so build workers, which never run the startup probe, no longer fail on a `DATABASE_URL` naming a non-ASCII schema. The refusal still fires at run time, after the startup probe has had its say.
