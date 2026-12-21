### CI refuses new migrations the production deploy would refuse (deploy)
- `npm run check:migration-conventions` now also fails when a migration added by the PR does not have `-- expand-only` as the first line of its `migration.sql`, the same rule `deploy/bin/deploy.sh` applies while a release is serving. The recogniser is read from `deploy/bin/lib.sh`, so the two cannot drift. A deliberate contract migration carries `-- contract-migration: <reason>` instead. The first line is read untrimmed, so a leading blank line or space before the marker fails as the deploy would, and a migration renamed or copied into a new path is examined. Migrations already merged are not examined.

Docs: docs/migration-conventions.md, deploy/README.md and CLAUDE.md describe the check.
