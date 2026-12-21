### CI: tests that assert on Markdown now run on Markdown-only changes (ci)
- A change touching only Markdown, `docs/*` or `.gitignore` skips the Production Readiness `validate` job, which is where the unit tests that read `docs/`, `help-docs/` or other Markdown files ran, so such a change could break one with CI green. A new ungated `docs-subject-tests` job in `static-guards.yml` runs exactly those tests, found by scanning `tests/` (`scripts/docs-subject-tests.mjs`), so a new docs-asserting test is covered automatically.
Docs: `docs/development.md` ("Documentation Updates") describes the job.
Gate change: adds a new ungated docs-subject-tests job to static-guards.yml; the existing docs-required, env-var and changelog jobs are untouched, so no gate is weakened.
