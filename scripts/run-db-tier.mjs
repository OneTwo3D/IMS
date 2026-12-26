// `npm run test:db` (o3d-dzsd / o3d-7zes). Runs tests/db/** against the DATABASE_URL in the environment,
// then holds the run to the skip census in scripts/db-tier-census.mjs: every file on disk must have
// executed at least one test and skipped none.
//
// The gate variables below stay (some RUN_DB_RETENTION_TESTS files also throw on load if handed the
// REQUIRE_ half alone), but nothing DEPENDS on them any more: a renamed pair, or both halves dropped, makes
// the gated files skip, and the census fails the run for it.
//
// `DB_TIER_SHARD=k/n` runs one part of the tier's files (shardFiles in the census module); the census then
// expects that part. Unset runs everything.
//
// FAIL-CLOSED ON THE CENSUS ITSELF. The verdict is read back from a file the reporter writes. A reporter
// that did not load, did not finish, or was dropped from the command line leaves no verdict, and no verdict
// is a failure - never "nothing to complain about".
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { filesToRun } from './db-tier-census.mjs'

// `node scripts/run-db-tier.mjs` runs tests/db (npm run test:db); `node scripts/run-db-tier.mjs concurrency` runs
// tests/concurrency (npm run test:concurrency) under the SAME census: that tier gates every test on
// RUN_DB_CONCURRENCY_TESTS and had no tripwire at all, so a dropped variable skipped it inside a green job.
const TIERS = {
  db: {
    dir: 'tests/db',
    imports: ['./tests/no-outbound-network.cjs'],
    env: { RUN_DB_RETENTION_TESTS: '1', REQUIRE_DB_RETENTION_TESTS: '1' },
  },
  concurrency: {
    dir: 'tests/concurrency',
    imports: ['./tests/no-outbound-network.cjs', './tests/concurrency/scratch-database-preload.mts'],
    env: { RUN_DB_CONCURRENCY_TESTS: '1' },
  },
}
const tierName = process.argv[2] ?? 'db'
const tier = TIERS[tierName]
if (!tier || process.argv.length > 3) {
  console.error(`db-tier: unknown tier ${JSON.stringify(process.argv.slice(2).join(' '))} (expected one of: ${Object.keys(TIERS).join(', ')})`)
  process.exit(1)
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const shard = process.env.DB_TIER_SHARD
let files
try {
  files = filesToRun(repoRoot, tier.dir, shard)
} catch (error) {
  console.error(`db-tier: ${error.message}`)
  process.exit(1)
}
if (files.length === 0) {
  console.error(`db-tier: no ${tier.dir}/**/*.test.ts files found${shard === undefined ? '' : ` (no files in DB_TIER_SHARD=${shard})`}`)
  process.exit(1)
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'db-tier-census-'))
const verdictFile = path.join(scratch, 'verdict.json')
const tsx = path.join(repoRoot, 'node_modules', '.bin', 'tsx')

const result = spawnSync(
  tsx,
  [
    '--test',
    '--test-concurrency=1',
    '--experimental-test-module-mocks',
    ...tier.imports.flatMap((file) => ['--import', file]),
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=./scripts/db-tier-census.mjs', '--test-reporter-destination=stdout',
    ...files,
  ],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...tier.env,
      DB_TIER_ROOT: repoRoot,
      DB_TIER_DIR: tier.dir,
      DB_TIER_CENSUS_OUT: verdictFile,
    },
  },
)

let exit = result.status ?? 1
let census
try {
  census = JSON.parse(readFileSync(verdictFile, 'utf8'))
} catch {
  console.error('db-tier census: NO VERDICT was written - the reporter did not load or did not finish. Failing the run.')
  exit = 1
}
if (census && !census.ok) exit = 1
rmSync(scratch, { recursive: true, force: true })
process.exit(exit)
