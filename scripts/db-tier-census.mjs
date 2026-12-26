// o3d-dzsd / o3d-7zes - THE tests/db SKIP CENSUS: a RUNTIME property, not a reading of source.
//
// WHY THIS EXISTS. Two earlier guards (o3d-n3yt r16-r20, withdrawn) asked a SYNTACTIC question - does this
// source text read a gate? - about an OPEN space: the ways a program can read an environment variable
// (`const { env } = process`, `{ ...process.env }`, `readGate('RUN_' + 'DB_X')`, a gate read in an imported
// helper, ...). Each passed shapes its author had not thought of while reporting a clean run. And the
// hand-written REQUIRE_DB_RETENTION_TESTS tripwire covers one edit shape (the RUN_ half dropped while the
// REQUIRE_ half stays): drop both halves, or rename the pair, and every gated test skips inside a green job.
//
// THE QUESTION THAT IS ANSWERABLE. After the tier has run: did every test file on disk under tests/db
// EXECUTE at least one test, and did it report no skips? That does not care how a gate is spelled, whether
// it is read in the file or in a helper, or whether the variable exists at all - only whether the tests ran.
//
// PARTS. CI runs tests/db and tests/concurrency each as parallel jobs (`DB_TIER_SHARD=k/n`, one part each). The census of a part expects
// exactly the files of that part, and works that list out here itself (tierFiles + shardFiles), not from a list
// the wrapper hands it. That every part is run at all is the workflow's matrix, pinned in
// tests/scripts/db-tier-census.test.ts.
//
// SCOPE. The `test:db` invocation, where the expectation really is zero skips (the database is there).
// `test:unit` also globs tests/db/** but without a database, where skips are the normal state; it never
// loads this reporter.
//
// This module is BOTH the node:test reporter (default export, loaded by scripts/run-db-tier.mjs) and the
// pure evaluator (`evaluateCensus`), so tests/scripts/db-tier-census.test.ts drives the very function that
// decides the verdict.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Every `*.test.ts` under `dir`, as `/`-separated paths relative to `repoRoot`, sorted. */
export function tierFiles(repoRoot, dir = 'tests/db') {
  const out = []
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.test.ts')) out.push(path.relative(repoRoot, full).split(path.sep).join('/'))
    }
  }
  walk(path.join(repoRoot, dir))
  return out
}

/**
 * Measured seconds of the files that take much longer than the rest, used only to balance the parts: a missing or outdated entry costs
 * balance and never drops a file.
 */
export const SLOW_FILE_SECONDS = {
  'tests/db/reconciliation-void-mirror-contradictions.test.ts': 108,
  'tests/db/mobile-shared-pin.test.ts': 62,
  'tests/db/despatch-snapshot-followups.test.ts': 29,
  'tests/db/return-parcel-ledger.test.ts': 29,
  'tests/db/supplier-replacement.test.ts': 24,
  'tests/db/despatch-switch-prerequisites.test.ts': 21,
  'tests/db/mobile-pairing.test.ts': 21,
  'tests/db/mobile-api-parcel.test.ts': 20,
  'tests/db/mobile-api.test.ts': 20,
  'tests/db/wc-first-seen-settled-outside-ims.test.ts': 20,
  'tests/db/readiness-gate-read-only.test.ts': 19,
  'tests/db/crm-identity.test.ts': 18,
  'tests/db/refund-coupon-share-concurrency.test.ts': 18,
  'tests/db/mobile-api-supplier-returns.test.ts': 17,
  'tests/db/producer-held-drain.test.ts': 17,
  'tests/db/storefront-mapping-stamp.test.ts': 16,
  'tests/db/invoice-document-fetch.test.ts': 15,
  'tests/db/mobile-api-returns.test.ts': 15,
  'tests/db/return-arrival-book.test.ts': 15,
  // The concurrency tier, as measured on CI. Each tier is split on its own, so these move no tests/db file.
  'tests/concurrency/reconciliation-pack-no-write.concurrent.test.ts': 307,
  'tests/concurrency/tax-cleared-rate-remap.concurrent.test.ts': 193,
  'tests/concurrency/erasure-core.concurrent.test.ts': 128,
  'tests/concurrency/refund-waits-for-batches.concurrent.test.ts': 112,
  'tests/concurrency/refund-allocated-bookkeeping.concurrent.test.ts': 105,
  'tests/concurrency/supplier-credit-billing.concurrent.test.ts': 102,
  'tests/concurrency/shop-refund-unshipped-first.concurrent.test.ts': 100,
  'tests/concurrency/manual-order-shipping-vat-baseline.concurrent.test.ts': 92,
  'tests/concurrency/refund-partly-shipped-line.concurrent.test.ts': 86,
  'tests/concurrency/return-case-refund-races.concurrent.test.ts': 74,
  'tests/concurrency/wc-unpaid-reservation-release.concurrent.test.ts': 68,
  'tests/concurrency/allocated-close.concurrent.test.ts': 63,
  'tests/concurrency/bom-recipe-import.concurrent.test.ts': 56,
  'tests/concurrency/return-case-goods-in-races.concurrent.test.ts': 54,
  'tests/concurrency/invoice-basis-revenue-deferral.concurrent.test.ts': 53,
  'tests/concurrency/return-case-goods-in.concurrent.test.ts': 53,
  'tests/concurrency/refund-release-waits-edits.concurrent.test.ts': 52,
  'tests/concurrency/return-case-refund-exits.concurrent.test.ts': 46,
  'tests/concurrency/refund-partial-arrival.concurrent.test.ts': 41,
  'tests/concurrency/refund-amount-only-mixed.concurrent.test.ts': 37,
  'tests/concurrency/refund-release-waits.concurrent.test.ts': 36,
  'tests/concurrency/refund-kit-return.concurrent.test.ts': 35,
  'tests/concurrency/service-line-release.concurrent.test.ts': 35,
  'tests/concurrency/return-case-payment.concurrent.test.ts': 35,
  'tests/concurrency/wc-eu-vat-invoice-treatment.concurrent.test.ts': 34,
  'tests/concurrency/refund-waits-for-payment.concurrent.test.ts': 31,
  'tests/concurrency/return-case-refund-histories.concurrent.test.ts': 31,
  'tests/concurrency/mintsoft-align-down-write-off.concurrent.test.ts': 30,
  'tests/concurrency/tax-rekey.concurrent.test.ts': 29,
  'tests/concurrency/finish-after-withdrawal.concurrent.test.ts': 28,
  'tests/concurrency/refund-credit-note-way-out.concurrent.test.ts': 28,
  'tests/concurrency/sales-cn-refund-caps.concurrent.test.ts': 28,
  'tests/concurrency/email-outbox-claim-fence.concurrent.test.ts': 28,
  'tests/concurrency/po-line-short-closing.concurrent.test.ts': 27,
  'tests/concurrency/return-case-goods-in-later.concurrent.test.ts': 27,
  'tests/concurrency/mintsoft-align-up-stock-receipt-journal.concurrent.test.ts': 27,
  'tests/concurrency/refund-delete-void-fence.concurrent.test.ts': 26,
  'tests/concurrency/supplier-replacement.concurrent.test.ts': 24,
  'tests/concurrency/erasure-raw-payloads.concurrent.test.ts': 24,
  'tests/concurrency/manual-order-shipping-vat.concurrent.test.ts': 24,
  'tests/concurrency/sales-order-edit-confirmed.concurrent.test.ts': 22,
  'tests/concurrency/sales-order-named-rate-lock.concurrent.test.ts': 22,
  'tests/concurrency/posting-refusal-record-race.concurrent.test.ts': 21,
  'tests/concurrency/status-close-short.concurrent.test.ts': 21,
  'tests/concurrency/eu-vat-seed.concurrent.test.ts': 20,
}

/** `k/n` as `{ k, n }`, 1 <= k <= n. Anything else, the empty string included, throws. */
export function parseShard(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value)
  const k = Number(match?.[1])
  const n = Number(match?.[2])
  if (!match || k < 1 || k > n) throw new Error(`DB_TIER_SHARD must be written k/n with 1 <= k <= n, got ${JSON.stringify(value)}`)
  return { k, n }
}

/**
 * Part `k` of `n` of `files` (repository-relative, forward slashes), in the order given.
 *
 * The files on the slow list are dealt heaviest first into the part with the fewest listed seconds, ties by name. Every other file goes where
 * the sha1 of its path, modulo `n`, says. So editing, adding or removing an unlisted file moves no other file: the tier can depend on which
 * files ran before, and a change to one test should not reorder the rest. The price is that the parts are only roughly equal.
 *
 * @param {string[]} files
 * @param {number} k
 * @param {number} n
 * @returns {string[]}
 */
export function shardFiles(files, k, n) {
  const listed = files.filter((file) => Object.hasOwn(SLOW_FILE_SECONDS, file))
  listed.sort((a, b) => SLOW_FILE_SECONDS[b] - SLOW_FILE_SECONDS[a] || (a < b ? -1 : a > b ? 1 : 0))
  const load = Array.from({ length: n }, () => 0)
  const partOfListed = new Map()
  for (const file of listed) {
    const lightest = load.indexOf(Math.min(...load))
    load[lightest] += SLOW_FILE_SECONDS[file]
    partOfListed.set(file, lightest)
  }
  const hashed = (file) => Number(BigInt(`0x${createHash('sha1').update(file).digest('hex')}`) % BigInt(n))
  return files.filter((file) => (partOfListed.get(file) ?? hashed(file)) === k - 1)
}

/** The files a run of the tier must cover: all of it, or with `shard` (the `k/n` string) that part. */
export function filesToRun(repoRoot, dir, shard) {
  const all = tierFiles(repoRoot, dir)
  if (shard === undefined) return all
  const { k, n } = parseShard(shard)
  return shardFiles(all, k, n)
}

/**
 * Fold node:test events into per-file counts. A SUITE (`describe`) is not a test: only leaf tests count as
 * executed, so a file whose every test is skipped cannot be rescued by its wrapping suite "passing".
 * `todo` is not executed either.
 */
export function newTally() {
  return new Map()
}

export function recordEvent(tally, event) {
  if (event.type !== 'test:pass' && event.type !== 'test:fail') return
  const data = event.data
  if (!data?.file) return
  if (data.details?.type === 'suite') return
  // The runner also reports the FILE itself as a test named by its own path (a file that registers nothing
  // "passes" that way). That is not a test the file executed.
  if (data.name === data.file) return
  const entry = tally.get(data.file) ?? { executed: 0, skipped: [], todo: 0 }
  if (data.skip !== undefined && data.skip !== false) entry.skipped.push({ name: data.name, reason: typeof data.skip === 'string' ? data.skip : '' })
  else if (data.todo !== undefined && data.todo !== false) entry.todo++
  else entry.executed++
  tally.set(data.file, entry)
}

/**
 * THE ONLY SKIPS THE TIER IS ALLOWED: exact test names, each with why the environment cannot run it here and
 * where it is enforced instead. A skip whose name is not listed fails the census, and `ceiling` caps how many
 * of the listed names may skip in that file. An entry never excuses a file from executing at least one test.
 */
export const ALLOWED_SKIPS = {
  // Its two built-artifact legs need `.next` output, which this job does not build. The job that builds sets
  // IMS_REQUIRE_BUILD_ARTIFACT=1, which turns these very skips into failures (skipOrFail in that file).
  'tests/db/startup-option-verdict-across-bundles.test.ts': {
    ceiling: 2,
    names: [
      'o3d-2k5r r21: every copy of this module in the built output reaches the process-wide slot',
      'o3d-2k5r r20 (built server): the probe instrumentation runs lets the RUNTIME carry the schema',
    ],
  },
  // The two row-level-security legs skip themselves (t.skip) when the connecting role is a superuser, which never
  // evaluates a row-level policy. CI's service container connects as one; a developer's non-superuser role runs them.
  'tests/concurrency/stamp-scratch-database.test.ts': {
    ceiling: 2,
    names: [
      'MEDIUM-1: a row-level policy planted before the writer runs is neither executed nor trusted',
      'MEDIUM-1: the guard refuses a users row hidden by a USING (false) policy',
    ],
  },
  // Needs a Unix-socket route to PostgreSQL. CI's service container is TCP-only, so there is none; the test
  // itself skips unless UNIX_SOCKET_DATABASE_URL names one, which a developer's local cluster can supply.
  'tests/db/connection-schema-pinning.test.ts': {
    ceiling: 1,
    names: ['o3d-2k5r r24 (live): a Unix socket carries the pin, reports NO PEER, and is refused for it'],
  },
}

/**
 * The verdict. `expected` is the on-disk file list (absolute paths); `tally` is what ran. Every expected
 * file must have executed at least one test and skipped none; a file that never reported anything (it
 * failed to load, registered no tests, or was left out of the run) is a violation, not an absence.
 */
export function evaluateCensus({ expected, tally, allowedSkips = ALLOWED_SKIPS, root = '' }) {
  const problems = []
  if (expected.length === 0) problems.push('the census found NO test files under the tier directory - it is blind, not clean')
  for (const file of expected) {
    const entry = tally.get(file)
    if (!entry) { problems.push(`${file}: reported NO tests - not collected, failed to load, or registered nothing`); continue }
    const rel = root ? path.relative(root, file).split(path.sep).join('/') : file
    const allowance = allowedSkips[rel] ?? { ceiling: 0, names: [] }
    const unlisted = entry.skipped.filter((skip) => !allowance.names.includes(skip.name))
    const describe = (skips) => skips.slice(0, 3).map((skip) => `${skip.name}${skip.reason ? ` (${skip.reason})` : ''}`).join('; ') + (skips.length > 3 ? '; ...' : '')
    if (unlisted.length > 0) problems.push(`${file}: ${unlisted.length} skipped and not allowed by name (${describe(unlisted)})`)
    else if (entry.skipped.length > allowance.ceiling) problems.push(`${file}: ${entry.skipped.length} skipped, ceiling is ${allowance.ceiling} (${describe(entry.skipped)})`)
    if (entry.executed === 0) problems.push(`${file}: executed ZERO tests`)
  }
  const known = new Set(expected)
  for (const file of tally.keys()) if (!known.has(file)) problems.push(`${file}: ran but is not expected: outside the tier directory, or a file of another part`)
  return { ok: problems.length === 0, problems }
}

/** The node:test reporter. The verdict is written to DB_TIER_CENSUS_OUT, which the wrapper requires to exist. */
export default async function* dbTierCensusReporter(source) {
  const tally = newTally()
  for await (const event of source) recordEvent(tally, event)
  const root = process.env.DB_TIER_ROOT ?? process.cwd()
  const dir = process.env.DB_TIER_DIR ?? 'tests/db'
  const expected = filesToRun(root, dir, process.env.DB_TIER_SHARD).map((rel) => path.join(root, rel))
  const verdict = evaluateCensus({ expected, tally, root })
  const executed = [...tally.values()].reduce((sum, entry) => sum + entry.executed, 0)
  const out = process.env.DB_TIER_CENSUS_OUT
  if (out) {
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify({ ...verdict, files: expected.length, executed }))
  }
  yield verdict.ok
    ? `db-tier census: OK - ${expected.length} files, ${executed} tests executed, 0 skipped\n`
    : `db-tier census: FAILED\n${verdict.problems.map((problem) => `  - ${problem}`).join('\n')}\n`
}
