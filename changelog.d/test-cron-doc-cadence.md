### Cron cadence in the docs is checked against the schedule (tests)
- New test `tests/cron/doc-cadence-matches-registry.test.ts` reads every cron table in `help-docs/settings.md`, `help-docs/xero-sync.md` and `docs/installation.md` and fails when a stated cadence differs from the job's default schedule in the registry, or when `help-docs/settings.md` omits a registered job. No schedule changed.

Docs: none — test-only change; the three tables already matched the registry, so no help-docs text was corrected.
