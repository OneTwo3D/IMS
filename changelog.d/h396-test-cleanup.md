### Test runs stop the Postgres clusters they start and clean up on SIGTERM (tests)
- Throwaway Postgres clusters started by the unit and first-load rehearsal tests are now registered and stopped (`pg_ctl stop -m fast`) at process exit and on SIGTERM / SIGINT / SIGHUP, and the temp-dir sentinel removes their directories on a signal too; a cluster still running at exit fails the run. Developer docs now say how to prune the tsx compile cache.

Docs: docs/development.md (cleanup of test-started clusters; pruning the tsx cache). Test-only change.
