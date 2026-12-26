#!/usr/bin/env bash
set -euo pipefail

npm run db:migrate:status
npm run db:schema:diff
npm run db:schema:drift
node scripts/check-stock-quantity-constraints.mjs
npm run db:generate

# THE CONCURRENCY TIER NEEDS A DATABASE IT MAY DESTROY, and says so rather than failing at
# the end of every ordinary local run (o3d-zzgp r6). Its files seed rows and install DDL, so
# every one of them (o3d-yvn8: via the --import preload in `npm run test:concurrency`)
# refuses, through tests/concurrency/scratch-database-guard.ts, any database that is not
# stamped disposable AND named in IMS_CONCURRENCY_SCRATCH_DB -- which the ordinary local
# DATABASE_URL (onetwo3d_ims_dev) is not, and must not be.
#
# CI dependency: .github/workflows/schema-guardrails.yml (job `concurrency-regressions-part`, five
# parts) runs this same suite against per-run postgres service databases that each job stamps and declares.
# Since o3d-fuls0 that workflow is triggered by `paths-ignore: ["**/*.md"]` rather than by an
# allowlist of subjects -- the allowlist named the tests and seven hand-picked subjects, and
# most of what this tier pins was not on it -- so the suite is gated on every pull request
# that is not documentation-only. What this script decides is only whether it also runs here.
if [ -n "${IMS_CONCURRENCY_SCRATCH_DB:-}" ]; then
  npm run test:concurrency
else
  echo
  echo "SKIPPED: npm run test:concurrency"
  echo "  It seeds rows and installs DDL, so its guard refuses any database that is not marked"
  echo "  disposable for its own name AND declared in IMS_CONCURRENCY_SCRATCH_DB -- which your"
  echo "  ordinary local database is not."
  echo "  The setup (create, migrate, mark it by NAME, declare it) is in docs/development.md,"
  echo "  'Database-backed tiers'. CI runs this tier on every PR that touches it regardless."
  # o3d-zzgp r8 (review M-3): this used to print `DATABASE_URL=<scratch url> npm run
  # db:stamp-scratch`, the pre-r7 form, which the stamper now always refuses ("no database name
  # was given") -- and it taught exactly the "point the URL at it and stamp" shape r7 removed.
  # The remedy is deliberately a pointer, not a paste-ready command: the steps have to name a
  # database the operator created, which this script cannot know.
fi
