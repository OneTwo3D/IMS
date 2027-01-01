### Dependency security updates (build)

- Updated packages that had open security advisories, without a major upgrade of any direct dependency: `tsx` (brings `esbuild` 0.28), `typescript-eslint` and `minimatch`, and pinned overrides for the `glob` used by the Sentry build plugin, the `postcss-selector-parser` used by the typography plugin and the `mysql2` that the Prisma CLI installs.
- The newer `tsx` keeps its compile cache in `tsx-cache-<uid>` instead of `tsx-<uid>`; the test temp-directory check and `docs/development.md` follow.
