### Prisma drift check ignores npm update notices (deploy)

- `scripts/check-prisma-drift.mjs` no longer reports npm's own `npm notice` / `npm warn` stderr lines (for example the "New major version of npm available" notice) as schema drift, and runs the Prisma child with the npm update notifier off. Real drift and any other unrecognised output still fail the check. The output parsing now lives in `scripts/lib/prisma-drift-output.mjs` with unit tests.

Docs: none — internal deploy-check bugfix; the check's documented usage and exit behaviour are unchanged.
