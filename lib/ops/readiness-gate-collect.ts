/**
 * THE IMPURE HALF OF THE READINESS GATE: collect each check's evidence, hand it to the pure assessor,
 * and turn ANY failure to collect into an `unreadable` result, never into silence.
 *
 * Every dependency is injected (`GateDeps`) so a test can drive the whole collection without a database,
 * a child process or a disk, and so a test can PROVE the collection performs no write: the default
 * dependencies are the only place a database is touched, and each one only reads.
 *
 *  - invariant report       lib/cron/invariant-check-preflight (the function behind
 *                           `npm run invariant-check:preflight`, with its no-op writers), in process
 *  - schema state          `npm run db:migrate:status`, `db:schema:diff`, `db:schema:drift` as children (read-only;
 *                           NOT validate:db, which inserts probe rows and regenerates the client) plus a read of
 *                           pg_constraint; no shell, a whitelisted environment, the
 *                           database URL in that environment and never on a command line
 *  - outbound status        lib/ops/outbound-status (the function behind `npm run outbound:status`), in
 *                           process: it reads the ENVIRONMENT OF THIS PROCESS and the activity log
 *  - rehearsal              the newest report in the rehearsal directory, verified with verifyPublishedReport
 *  - reconciliation         collectAccountingReconciliationReadiness (lib/ops/rollout-readiness.ts), the same
 *                           code the rollout-readiness endpoint uses
 *  - read-sync liveness     `npm run read-sync:status`, only if package.json defines it
 *
 * Nothing here contacts a vendor: no connector module is imported, and the only children are npm scripts
 * that touch the database named by DATABASE_URL.
 */

import { storefrontMappingCheckResult, type StorefrontMappingInput } from '@/lib/tax/storefront-mapping-readiness'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { createHash } from 'node:crypto'
import { HEARTBEATS_ENV, HEARTBEATS_PREFIX_ENV } from '@/lib/ops/cron-heartbeats'

import { UntrustedPathError, checkAncestors, readTrustedRegularFile, readTrustedRegularFileBytes, rehearsalWriterUids, type TrustPolicy } from '@/lib/ops/published-report'
import {
  CHECK_CATALOGUE,
  PACK_ITEMS,
  READ_SYNC_STATUS_SCRIPT,
  REQUIRED_CHECK_CONSTRAINTS,
  normaliseConstraintDefinition,
  REHEARSAL_TRUST_TEXT,
  SCHEMA_STATE_SCRIPTS,
  type PackItemId,
  type ReadinessPhase,
} from '@/lib/ops/readiness-gate-constants'
import {
  assessApplyReport,
  assessInvariantReport,
  assessOutboundStatus,
  assessReadSyncStatus,
  assessRehearsalReport,
  derivePackItemFromInvariant,
  type CheckResult,
  type CollectedResults,
  type ApplyEvidence,
  type ApplyReportFile,
  type ApplyRunRow,
  type GateBinding,
  type GateWarning,
  type InvariantEvidence,
  type OutboundEvidence,
  type RehearsalEvidence,
} from '@/lib/ops/readiness-gate'
import type { BuildIdentity } from '@/lib/ops/build-identity'
import type { ServedDeployment } from '@/lib/ops/artefact-identity'
import { readConfigIdentity } from '@/lib/ops/config-identity'
import { assessPackItems, combineDerivations, type PackReportRead } from '@/lib/ops/readiness-gate-pack'
import type { AccountingReconciliationReadiness } from '@/lib/ops/rollout-readiness'

export type ChildResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }

export type ChildSpec = {
  /** The npm script name. The command is always `npm run <script>`; no other program is ever run. */
  script: string
  silent: boolean
  /** Fixed arguments after `--` (never a credential). */
  args?: readonly string[]
  env: Record<string, string>
  cwd: string
  timeoutMs: number
}

export type GateDeps = {
  now: () => Date
  runInvariant: () => Promise<InvariantEvidence>
  readOutbound: () => Promise<OutboundEvidence>
  readReconciliation: (now: Date) => Promise<AccountingReconciliationReadiness>
  runScript: (spec: ChildSpec) => Promise<ChildResult>
  readPackageScripts: () => Record<string, string>
  /** The commit and tree of the checkout the gate runs from. Throws when git cannot say. */
  readBuildIdentity: () => BuildIdentity
  /** The serving container's release sha, BUILD_ID and listed environment keys (lib/ops/artefact-identity.ts); throws when it cannot be read. Read from the root-written snapshot (the gate runs as ims) and re-confirmed against deploy/current and nginx. */
  readServedDeployment: () => ServedDeployment
  /** Re-confirms the SAME snapshot (the one readServedDeployment returned) against the live deployment, without re-reading or re-ageing the file. Called again just before the verdict; throws when the deployment changed or cannot be read. */
  confirmServedDeployment: (served: ServedDeployment) => void
  /** Every CHECK constraint carrying one of the required NAMES, with its table and schema (a read of pg_constraint). */
  readInstalledConstraints: () => Promise<ConstraintRow[]>
  /** The newest rehearsal report in `dir`, or a reason there is none. Throws when the directory cannot be read. */
  readNewestRehearsal: (dir: string, now: Date) => RehearsalEvidence | { none: string } | { untrusted: string }
  /** The database's cluster system identifier and its first-load run record(s) (a read). Throws when they cannot be read. */
  readApplyRun: () => Promise<{ systemId: string; runs: ApplyRunRow[] }>
  /** Every published apply report in `dir`, each read ONCE, or a reason there is none. Throws when the directory cannot be read. */
  readApplyReports: (dir: string) => ApplyReportsRead
  /** The newest reconciliation pack report in `dir` (by sequence, through the pack's chain reader), or why there is none. Throws when it cannot be classified. */
  readNewestPackReport: (dir: string, now: Date) => PackReportRead
  /** The database's cluster system identifier. Throws when it cannot be read. */
  readSystemIdentifier: () => Promise<string>
  /** The storefront tax-rate mappings, the IMS rates they name and the store identity configured now (a read; never calls WooCommerce). Throws when they cannot be read. */
  readStorefrontTaxMappings: () => Promise<StorefrontMappingInput>
  /** The environment of this process, read only by name. */
  env: Record<string, string | undefined>
  repoRoot: string
}

export type CollectOptions = {
  phase: ReadinessPhase
  expectGranted: string[] | null
  rehearsalDir: string
  applyReportDir: string
  /** Where `npm run reconcile:pack` publishes its reports. */
  packReportDir: string
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Run one check's collector; ANY throw is `unreadable`, never a pass and never skipped. */
async function guarded(label: string, collect: () => Promise<CheckResult> | CheckResult): Promise<CheckResult> {
  try {
    return await collect()
  } catch (error) {
    return { kind: 'unreadable', reason: `${label} could not be read: ${describe(error)}` }
  }
}

// ---------------------------------------------------------------------------------------------
// The child environment: a short whitelist, never the caller's whole environment.
// ---------------------------------------------------------------------------------------------

/**
 * The only variables of this process a child may inherit. PRISMA_DEV_DB_CONFIRM is the operator's own opt-in for the
 * schema commands (scripts/prisma-dev-db.sh refuses a DATABASE_URL that is not on this host without it); the gate never
 * sets it, so a database on another host makes the schema check fail with that script's refusal until the operator exports it.
 * IMS_CRON_HEARTBEATS and its _PREFIX are passed so a child (read-sync:status) resolves the same heartbeat wrapping the rendered cron.d file uses; without them it expects plain lines and reports every job unscheduled.
 * NOT a connector credential, an outbound grant, SMTP, NODE_OPTIONS or PG*. */
export const CHILD_ENV_WHITELIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'npm_config_cache', 'DATABASE_URL', 'PRISMA_DEV_DB_CONFIRM', 'IMS_SCHEDULER_CRONTAB_FILE', 'IMS_SCHEDULER_CRONTAB_FORMAT', HEARTBEATS_ENV, HEARTBEATS_PREFIX_ENV] as const

/** Fixed additions: do not source the checkout's .env over the database URL, and make no telemetry request. */
export const CHILD_ENV_FIXED: Record<string, string> = {
  IMS_SKIP_ENV_FILE: '1',
  CHECKPOINT_DISABLE: '1',
  PRISMA_HIDE_UPDATE_MESSAGE: '1',
  DOTENV_CONFIG_QUIET: 'true',
  NO_UPDATE_NOTIFIER: '1',
}

export function buildChildEnv(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of CHILD_ENV_WHITELIST) {
    const value = source[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  return { ...env, ...CHILD_ENV_FIXED }
}

const OUTPUT_TAIL_BYTES = 16 * 1024
function tail(text: string): string {
  return text.length > OUTPUT_TAIL_BYTES ? text.slice(text.length - OUTPUT_TAIL_BYTES) : text
}

/** A started `npm run` child: `spawned` settles when the process exists (or could not be started); `done` is its result. */
export type StartedScript = { spawned: Promise<void>; done: Promise<ChildResult>; kill: () => void }

/**
 * Scripts that the container image ships PRE-BUNDLED (one self-contained file each, built by the Dockerfile's build stage into
 * `<cwd>/dist-scripts/`). The image has no `npm`-runnable `scripts/` tree and no tsx, so where the bundle exists the child is
 * `node <bundle> <args>`; everywhere else (the stage host, a checkout) no bundle exists and the child is `npm run <script>` exactly as before.
 */
const BUNDLED_SCRIPT_FILES: Readonly<Record<string, string>> = {
  'reconcile:pack': 'reconciliation-pack.mjs',
  'read-sync:status': 'read-sync-status.mjs',
}

export function bundledScriptPath(script: string, cwd: string, exists: (file: string) => boolean = existsSync): string | null {
  if (!Object.prototype.hasOwnProperty.call(BUNDLED_SCRIPT_FILES, script)) return null
  const file = path.join(cwd, 'dist-scripts', BUNDLED_SCRIPT_FILES[script])
  return exists(file) ? file : null
}

/** `npm run [--silent] <script>` with no shell. The child leads its own process group so a timeout stops what it started. */
export function startNpmScript(spec: ChildSpec): StartedScript {
  let kill = () => {}
  let spawned!: Promise<void>
  const done = new Promise<ChildResult>((resolve) => {
    const bundle = bundledScriptPath(spec.script, spec.cwd)
    const program = bundle === null ? 'npm' : process.execPath
    const args = bundle === null
      ? ['run', ...(spec.silent ? ['--silent'] : []), spec.script, ...(spec.args && spec.args.length > 0 ? ['--', ...spec.args] : [])]
      : [bundle, ...(spec.args ?? [])]
    const child = spawn(program, args, { cwd: spec.cwd, env: spec.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false })
    spawned = new Promise<void>((ok, fail) => {
      child.once('spawn', () => ok())
      child.once('error', (error) => fail(error))
    })
    spawned.catch(() => undefined)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    kill = () => { try { process.kill(-(child.pid as number), 'SIGKILL') } catch { /* already gone */ } }
    child.stdout.on('data', (chunk: Buffer) => { stdout = tail(stdout + chunk.toString('utf8')) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = tail(stderr + chunk.toString('utf8')) })
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, spec.timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ exitCode: null, stdout, stderr: `${stderr}${error.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })
  })
  return { spawned, done, kill: () => kill() }
}

export function runNpmScript(spec: ChildSpec): Promise<ChildResult> {
  return startNpmScript(spec).done
}

export const SCHEMA_SCRIPT_TIMEOUT_MS = 5 * 60 * 1000
export const READ_SYNC_TIMEOUT_MS = 2 * 60 * 1000

// ---------------------------------------------------------------------------------------------
// Rehearsal reports on disk.
// ---------------------------------------------------------------------------------------------

const REHEARSAL_JSON = 'readiness-report.json'
const REHEARSAL_MARKDOWN = 'readiness-report.md'
const MAX_REPORT_BYTES = 5 * 1024 * 1024

/**
 * The NEWEST rehearsal report, by the time it says it finished (or its file's modification time when it
 * says nothing readable). The newest is judged on its own: an older GREEN report is never a fallback for a
 * newer one that is RED, corrupt or fails its digest.
 *
 * TRUST, BEFORE ANYTHING IS READ. The digest only binds the Markdown to the JSON that names it; both sit in the
 * same directory, so whoever can write one can write the other. What makes a report worth reading is therefore
 * WHO COULD HAVE WRITTEN IT: the report directory and its ancestors, EVERY run directory, and both report files
 * of each must be real (never symlinks), not writable by group or others (the ancestor policy of lib/ops/published-report.ts),
 * and owned by root or the running account; the gate command passes `rehearsalTrustPolicy()`, which narrows that to root and
 * the `ims` service account (the running account counts only if it is one of those) and refuses hard-linked files. Any violation anywhere refuses the whole
 * location, even in a run directory that is not the newest: a directory somebody else can populate is not
 * evidence. A process running as the same account or as root is out of scope; this proves nothing about
 * authenticity beyond ownership and mode.
 */
/** The policy the gate command applies to rehearsal reports: only root and the `ims` service account may have written them, and no hard links. */
export function rehearsalTrustPolicy(env: Record<string, string | undefined> = process.env): TrustPolicy {
  return { allowedUids: rehearsalWriterUids(env), refuseHardlinks: true }
}

/** The serving deployment as the gate binding wants it: identity and the digest of its environment, or the reason it could not be read. */
export function readDeployment(deps: Pick<GateDeps, 'readServedDeployment'>, capture?: (served: ServedDeployment) => void): GateBinding['deployment'] {
  try {
    const served = deps.readServedDeployment()
    capture?.(served)
    return { artefact: served.artefact, config: readConfigIdentity(served.env) }
  } catch (error) {
    return { unreadable: describe(error) }
  }
}

export function readNewestRehearsal(
  dir: string,
  verify: (jsonFile: string) => { ok: true } | { ok: false; reason: string },
  policy: TrustPolicy = {},
): RehearsalEvidence | { none: string } | { untrusted: string } {
  const refuse = (reason: string) => ({ untrusted: REHEARSAL_TRUST_TEXT(reason) })
  let names: string[]
  try {
    const rootProblem = checkAncestors(dir, 'rehearsal report directory', policy)
    if (rootProblem) {
      try { lstatSync(dir) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { none: `the rehearsal report directory ${dir} does not exist` } }
      return refuse(rootProblem)
    }
    names = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { none: `the rehearsal report directory ${dir} does not exist` }
    throw error
  }
  const candidates: Array<{ json: string; parsed: unknown; sortKey: number }> = []
  for (const name of names) {
    const sub = path.join(dir, name)
    const info = lstatSync(sub)
    if (info.isSymbolicLink()) return refuse(`${sub} is a symlink`)
    if (!info.isDirectory()) continue // a stray file in the directory is not a run and is never read
    const subProblem = checkAncestors(sub, 'run directory', policy)
    if (subProblem) return refuse(subProblem)
    const json = path.join(sub, REHEARSAL_JSON)
    const markdown = path.join(sub, REHEARSAL_MARKDOWN)
    let jsonInfo
    try {
      jsonInfo = lstatSync(json)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    let text: string
    let parsed: unknown = null
    try {
      text = readTrustedRegularFile(json, MAX_REPORT_BYTES, policy)
    } catch (error) {
      if (error instanceof UntrustedPathError) return refuse(error.message)
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') return refuse(`${json} is a symlink`)
      throw error
    }
    try {
      readTrustedRegularFile(markdown, MAX_REPORT_BYTES, policy)
    } catch (error) {
      if (error instanceof UntrustedPathError) return refuse(error.message)
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') return refuse(`${markdown} is a symlink`)
      // A missing Markdown is left for the digest check to report (the pair does not verify).
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
    const finished = typeof (parsed as { finishedAt?: unknown } | null)?.finishedAt === 'string' ? Date.parse((parsed as { finishedAt: string }).finishedAt) : Number.NaN
    candidates.push({ json, parsed, sortKey: Number.isFinite(finished) ? finished : jsonInfo.mtimeMs })
  }
  if (candidates.length === 0) return { none: `no rehearsal report was found under ${dir}` }
  candidates.sort((left, right) => right.sortKey - left.sortKey || right.json.localeCompare(left.json))
  const newest = candidates[0]!
  return { digest: verify(newest.json), parsed: newest.parsed, location: newest.json }
}

// ---------------------------------------------------------------------------------------------
// Published first-load apply reports on disk.
// ---------------------------------------------------------------------------------------------

export type ApplyReportsRead = { none: string } | { untrusted: string } | { reports: ApplyReportFile[]; unparseable: number }

/** The name every apply report's JSON has (scripts/first-load-apply.ts reportStem for mode `apply`). A name selects a CANDIDATE only; nothing is believed because of it. */
const APPLY_REPORT_JSON_NAME = /^first-load-apply-apply-[A-Za-z0-9._-]+\.json$/
const MAX_APPLY_REPORT_FILES = 500

/**
 * Every candidate apply report in `dir`. The same trust policy as the rehearsal reports: the directory and every ancestor, and each file, must be ones only root or the running account could
 * have written (no symlink anywhere; any violation refuses the whole location). Each JSON is read ONCE through the trusted reader, and the digest, the parse and the Markdown comparison all
 * use those bytes: a file that changes after the read changes nothing. The Markdown beside it is read the same way. Which report speaks for the database is NOT decided here (see
 * assessApplyReport): this returns them all, in directory order, with no ranking by time.
 */
export function readApplyReports(dir: string): ApplyReportsRead {
  const refuse = (reason: string) => ({ untrusted: `the first-load apply report location is not trusted (${reason}); a report that another account could have written proves nothing, so it was not read` })
  let names: string[]
  try {
    const rootProblem = checkAncestors(dir, 'first-load apply report directory')
    if (rootProblem) {
      try { lstatSync(dir) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { none: `the first-load apply report directory ${dir} does not exist` } }
      return refuse(rootProblem)
    }
    names = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { none: `the first-load apply report directory ${dir} does not exist` }
    throw error
  }
  const candidates = names.filter((name) => APPLY_REPORT_JSON_NAME.test(name)).sort()
  if (candidates.length > MAX_APPLY_REPORT_FILES) return { untrusted: `the first-load apply report directory holds ${candidates.length} candidate reports, more than the ${MAX_APPLY_REPORT_FILES} this gate reads` }
  const reports: ApplyReportFile[] = []
  let unparseable = 0
  for (const name of candidates) {
    const json = path.join(dir, name)
    let jsonBytes: Buffer
    try {
      jsonBytes = readTrustedRegularFileBytes(json, MAX_REPORT_BYTES)
    } catch (error) {
      if (error instanceof UntrustedPathError) return refuse(error.message)
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') return refuse(`${json} is a symlink`)
      throw error
    }
    let markdownBytes: Buffer | null = null
    try {
      markdownBytes = readTrustedRegularFileBytes(json.replace(/\.json$/, '.md'), MAX_REPORT_BYTES)
    } catch (error) {
      if (error instanceof UntrustedPathError) return refuse(error.message)
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') return refuse(`${json.replace(/\.json$/, '.md')} is a symlink`)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonBytes.toString('utf8'))
    } catch {
      unparseable += 1
      continue
    }
    const recorded = typeof parsed === 'object' && parsed !== null ? (parsed as { companionMarkdownSha256?: unknown }).companionMarkdownSha256 : undefined
    const markdownDigestOk = markdownBytes !== null && typeof recorded === 'string' && createHash('sha256').update(markdownBytes).digest('hex') === recorded
    reports.push({ parsed, markdownDigestOk })
  }
  if (reports.length === 0 && unparseable === 0) return { none: `no first-load apply report was found under ${dir}` }
  return { reports, unparseable }
}

// ---------------------------------------------------------------------------------------------
// Reconciliation findings -> a check result.
// ---------------------------------------------------------------------------------------------

/** Findings the rollout-readiness endpoint reports as WARNINGS that cannot be warnings here: nothing was proven. */
export const RECONCILIATION_FINDINGS_THAT_FAIL_THE_GATE: ReadonlySet<string> = new Set([
  'accounting-reconciliation:missing',
  'accounting-reconciliation:partial',
])

export function assessReconciliationReadiness(readiness: AccountingReconciliationReadiness): CheckResult {
  const failures: string[] = []
  for (const blocker of readiness.blockers) failures.push(`${blocker.id}: ${blocker.message}`)
  const warnings: GateWarning[] = []
  for (const warning of readiness.warnings) {
    if (RECONCILIATION_FINDINGS_THAT_FAIL_THE_GATE.has(warning.id)) failures.push(`${warning.id}: ${warning.message}`)
    else warnings.push({ id: warning.id, message: warning.message })
  }
  if (readiness.latest === null) {
    // No run at all: nothing was reconciled, so nothing is proven complete. Never "no run = empty = fine".
    failures.push('no accounting reconciliation run exists, so reconciliation completeness is not proven')
  } else if (readiness.proof === null) {
    failures.push('the completeness proof was not evaluated for the newest run')
  } else if (readiness.proof.state === 'not-proven') {
    // Independent of the blocker list: the ONLY not-proven shape that may continue is "the newest run
    // predates completeness recording, and nothing else is wrong" (a warning). Anything else is a failure
    // even if a blocker was somehow not raised.
    const proof = readiness.proof
    const onlyNotRecorded = proof.newest === 'not-recorded' && proof.unresolved.length === 0 && !proof.overflow && !proof.notRecordedAfterRecording && !proof.newestNotCompleted
    if (!onlyNotRecorded) failures.push(`reconciliation completeness is not proven (newest run ${proof.newest}; ${proof.unresolved.length} unresolved truncation(s); history overflow: ${proof.overflow}; newest run completed: ${!proof.newestNotCompleted})`)
  }
  const detail = {
    latestRunId: readiness.latest?.id ?? null,
    latestRunCreatedAt: readiness.latest?.createdAt ?? null,
    proof: readiness.proof?.state ?? null,
  }
  return failures.length > 0
    ? { kind: 'fail', reasons: failures, detail, ...(warnings.length > 0 ? { warnings } : {}) }
    : { kind: 'pass', summary: readiness.proof?.state === 'proven' ? 'reconciliation is proven complete' : 'no uncovered truncation; the newest run predates completeness recording (warning)', detail, ...(warnings.length > 0 ? { warnings } : {}) }
}

// ---------------------------------------------------------------------------------------------
// CHECK constraints, by name AND table AND definition.
// ---------------------------------------------------------------------------------------------

export type ConstraintRow = { schema: string; table: string; name: string; validated: boolean; definition: string; currentSchema: string }

/**
 * Problems with the required CHECK constraints in `rows` (every constraint carrying a required NAME, in any schema).
 * A same-named constraint on another table or schema is IGNORED, never counted: only a constraint in the application's
 * schema, on the expected table, validated, whose definition equals the expected one (normalised) satisfies a requirement.
 */
export function assessCheckConstraints(rows: readonly ConstraintRow[]): string[] {
  const problems: string[] = []
  for (const expected of REQUIRED_CHECK_CONSTRAINTS) {
    const named = rows.filter((row) => row.name === expected.name)
    const home = named.filter((row) => row.table === expected.table && row.schema === row.currentSchema)
    if (home.length === 0) {
      problems.push(`CHECK constraint ${expected.name} is not installed on ${expected.table}${named.length > 0 ? ` (a constraint of that name exists elsewhere: ${named.map((row) => `${row.schema}.${row.table}`).join(', ')}, which does not count)` : ''}`)
      continue
    }
    if (home.length > 1) { problems.push(`CHECK constraint ${expected.name} on ${expected.table} appears ${home.length} times`); continue }
    const row = home[0]!
    if (!row.validated) problems.push(`CHECK constraint ${expected.name} on ${expected.table} is not validated`)
    if (normaliseConstraintDefinition(row.definition) !== normaliseConstraintDefinition(expected.definition)) {
      problems.push(`CHECK constraint ${expected.name} on ${expected.table} has the definition ${row.definition}, not the expected ${expected.definition}`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// The collection.
// ---------------------------------------------------------------------------------------------

export async function collectGateResults(options: CollectOptions, deps: GateDeps): Promise<{ results: CollectedResults; notes: string[] }> {
  const now = deps.now()
  const notes: string[] = []
  const results: Record<string, CheckResult> = {}
  const childEnv = buildChildEnv(deps.env)

  // 1. Invariant report. The raw evidence is kept so pack items R3/R4/R15 are read from the SAME report.
  let invariantEvidence: InvariantEvidence | null = null
  results['invariant-preflight'] = await guarded('the invariant report', async () => {
    invariantEvidence = await deps.runInvariant()
    return assessInvariantReport(invariantEvidence)
  })

  // 2. Schema state: read-only equivalents of validate:db. NOT validate:db itself: its constraint probe inserts rows
  // (in a transaction it rolls back) and it regenerates the Prisma client in the checkout, and the gate writes neither.
  results['schema-state'] = await guarded('the schema state', async () => {
    const problems: string[] = []
    for (const script of SCHEMA_STATE_SCRIPTS) {
      const run = await deps.runScript({ script, silent: false, env: childEnv, cwd: deps.repoRoot, timeoutMs: SCHEMA_SCRIPT_TIMEOUT_MS })
      if (run.timedOut || run.exitCode === null) return { kind: 'unreadable', reason: `npm run ${script} did not complete${run.timedOut ? ' within the time allowed' : `: ${tail(run.stderr).slice(-300)}`}` } as CheckResult
      if (run.exitCode !== 0) problems.push(`npm run ${script} exited ${run.exitCode}: ${tail(run.stdout + run.stderr).slice(-400).replace(/\s+/g, ' ')}`)
    }
    problems.push(...assessCheckConstraints(await deps.readInstalledConstraints()))
    return problems.length > 0
      ? { kind: 'fail', reasons: problems } as CheckResult
      : { kind: 'pass', summary: `schema up to date, no drift, ${REQUIRED_CHECK_CONSTRAINTS.length} CHECK constraints on their tables, validated, with their definitions`, detail: { scripts: [...SCHEMA_STATE_SCRIPTS], constraints: [...REQUIRED_CHECK_CONSTRAINTS] } } as CheckResult
  })

  // 3. Outbound status.
  results['outbound-status'] = await guarded('the outbound status', async () => assessOutboundStatus(await deps.readOutbound(), options.phase, options.expectGranted))

  // 4. Rehearsal.
  let servedSnapshot: ServedDeployment | null = null
  results['first-install-rehearsal'] = await guarded('the rehearsal report', () => {
    let gateBuild: BuildIdentity | { unreadable: string }
    try {
      gateBuild = deps.readBuildIdentity()
    } catch (error) {
      gateBuild = { unreadable: describe(error) }
    }
    const deployment = readDeployment(deps, (served) => { servedSnapshot = served })
    const found = deps.readNewestRehearsal(options.rehearsalDir, now)
    if ('none' in found) return { kind: 'fail', reasons: [found.none] } as CheckResult
    if ('untrusted' in found) return { kind: 'fail', reasons: [found.untrusted] } as CheckResult
    return assessRehearsalReport(found, now, gateBuild, { deployment })
  })

  // 4b. The first load: the database's run record (identity and status) and the published report that names it.
  results['first-load-apply'] = await guarded('the first-load apply report', async () => {
    const run = await deps.readApplyRun()
    const found = deps.readApplyReports(options.applyReportDir)
    if ('none' in found) return { kind: 'fail', reasons: [found.none] } as CheckResult
    if ('untrusted' in found) return { kind: 'fail', reasons: [found.untrusted] } as CheckResult
    const evidence: ApplyEvidence = { systemId: run.systemId, runs: run.runs, reports: found.reports, unparseable: found.unparseable }
    return assessApplyReport(evidence, now)
  })

  // 4c. Storefront tax-rate mappings: adopted by the configured store, naming active IMS rates.
  results['storefront-tax-mappings'] = await guarded('the storefront tax-rate mappings', async () => storefrontMappingCheckResult(await deps.readStorefrontTaxMappings()))

  // 5. Reconciliation completeness.
  results['reconciliation-completeness'] = await guarded('the reconciliation completeness proof', async () => assessReconciliationReadiness(await deps.readReconciliation(now)))

  // 6. Read-sync liveness: optional until the tree has the status script, then required.
  results['read-sync-liveness'] = await guarded('the read-sync liveness status', async () => {
    const scripts = deps.readPackageScripts()
    const script = scripts[READ_SYNC_STATUS_SCRIPT]
    if (typeof script !== 'string' || script.trim() === '') {
      return { kind: 'not-available', reason: `package.json has no ${READ_SYNC_STATUS_SCRIPT} script on this tree, so read-sync liveness is not checked; it becomes required the moment the script exists` } as CheckResult
    }
    const run = await deps.runScript({ script: READ_SYNC_STATUS_SCRIPT, silent: true, args: ['--json'], env: childEnv, cwd: deps.repoRoot, timeoutMs: READ_SYNC_TIMEOUT_MS })
    if (run.timedOut || run.exitCode === null) return { kind: 'unreadable', reason: `${READ_SYNC_STATUS_SCRIPT} did not complete` } as CheckResult
    return assessReadSyncStatus(run, now)
  })

  // 7. The reconciliation pack: the NEWEST report, read once, mapped item by item (readiness-gate-pack.ts). A report that is missing,
  // untrusted, for another installation or phase, or too old for an item's cadence makes that item unreadable, never a pass.
  let packRead: PackReportRead
  try {
    packRead = deps.readNewestPackReport(options.packReportDir, now)
  } catch (error) {
    // Only the system error CODE reaches the text: the message can carry a path.
    packRead = { untrusted: `the reconciliation pack report location could not be read (${(error as NodeJS.ErrnoException | undefined)?.code ?? 'error'})` }
  }
  // A report read from the host mirror is believed only for the deployment it was copied from: the root-written stamp's slot and release must equal the serving
  // deployment's (the snapshot the rehearsal check read, or one read now). A deployment that cannot be read, or another slot or release, makes the pack items unreadable.
  if ('record' in packRead && packRead.mirror !== undefined) {
    const claim = packRead.mirror
    // readDeployment folds a read failure into its result ({ unreadable }); no failure is swallowed here.
    const known = servedSnapshot as ServedDeployment | null
    const deployment = known !== null ? { artefact: known.artefact } : readDeployment(deps)
    if ('unreadable' in deployment) packRead = { untrusted: 'the reconciliation pack mirror cannot be tied to a deployment: the serving deployment could not be read' }
    else if (claim.slot !== deployment.artefact.slot || claim.release !== deployment.artefact.release) packRead = { untrusted: 'the reconciliation pack mirror was copied from another slot or release than the one now serving' }
  }
  let systemIdentifier: string | { unreadable: string }
  try {
    systemIdentifier = await deps.readSystemIdentifier()
    if (typeof systemIdentifier !== 'string' || systemIdentifier === '') systemIdentifier = { unreadable: 'the database returned no system identifier' }
  } catch {
    systemIdentifier = { unreadable: 'the database could not be asked for its system identifier' }
  }
  const packResults = assessPackItems(packRead, { phase: options.phase, now, systemIdentifier })
  for (const item of PACK_ITEMS) {
    const id = `pack-${item.id}`
    const fromPack = packResults[item.id]
    // R3, R4 and R15 are also derived by the gate from its own run of the invariant report; the two must agree.
    results[id] = item.derivedFrom === 'invariant-report'
      ? combineDerivations(item.id, derivePackItemFromInvariant(item.id as 'R3' | 'R4' | 'R15', invariantEvidence, results['invariant-preflight']!), fromPack)
      : fromPack
  }
  // The live re-check inside readDeployment ran part-way through this run; later checks can take minutes. Confirm the SAME snapshot again now,
  // just before the verdict is decided: a deployment that changed in between, or that cannot be read, makes the rehearsal check a failure (NO-GO).
  if (servedSnapshot !== null) {
    try {
      deps.confirmServedDeployment(servedSnapshot)
    } catch (error) {
      const reason = `the deployment changed or could not be re-confirmed at the end of the gate run: ${describe(error)}`
      const earlier = results['first-install-rehearsal']
      // Keep whatever the earlier result already said (reasons, detail, warnings) so the operator sees the original cause too.
      const earlierReasons = earlier === undefined || earlier.kind === 'pass' ? [] : earlier.kind === 'fail' ? earlier.reasons : [earlier.reason]
      const carried = earlier !== undefined && (earlier.kind === 'pass' || earlier.kind === 'fail')
        ? { ...(earlier.detail ? { detail: earlier.detail } : {}), ...(earlier.warnings ? { warnings: earlier.warnings } : {}) }
        : {}
      results['first-install-rehearsal'] = { kind: 'fail', reasons: [...earlierReasons, reason], ...carried } as CheckResult
    }
  }
  const slotIds = new Set(CHECK_CATALOGUE.map((definition) => definition.id as string))
  for (const id of Object.keys(results)) if (!slotIds.has(id)) notes.push(`internal: collected a result for ${id}, which the catalogue does not define`)
  return { results, notes }
}

export function packItemIds(): PackItemId[] {
  return PACK_ITEMS.map((item) => item.id)
}

// ---------------------------------------------------------------------------------------------
// Default dependencies: the ONLY place a database is read.
// ---------------------------------------------------------------------------------------------

export async function defaultRunInvariant(): Promise<InvariantEvidence> {
  const { runInvariantCheckPreflight } = await import('@/lib/cron/invariant-check-preflight')
  return await runInvariantCheckPreflight() as unknown as InvariantEvidence
}

export async function defaultReadOutbound(now: Date): Promise<OutboundEvidence> {
  const { buildOutboundStatusReport } = await import('@/lib/ops/outbound-status')
  return await buildOutboundStatusReport({ now })
}

export async function defaultReadReconciliation(now: Date): Promise<AccountingReconciliationReadiness> {
  const { collectAccountingReconciliationReadiness, createDefaultRolloutReadinessAdapters } = await import('@/lib/ops/rollout-readiness')
  const adapters = createDefaultRolloutReadinessAdapters()
  return collectAccountingReconciliationReadiness(adapters, now)
}

export async function defaultReadSystemIdentifier(): Promise<string> {
  const { db } = await import('@/lib/db')
  const ids = await db.$queryRaw<Array<{ sid: string }>>`SELECT system_identifier::text AS sid FROM pg_control_system()`
  return ids[0]?.sid ?? ''
}

export async function defaultReadStorefrontTaxMappings(): Promise<StorefrontMappingInput> {
  // The reader lives with the tax code (it reads the configured store URL from the settings and makes no request); the gate source itself imports no connector.
  const { readConfiguredStorefrontTaxMappings } = await import('@/lib/tax/storefront-mapping-readiness-read')
  return readConfiguredStorefrontTaxMappings()
}

export async function defaultReadApplyRun(): Promise<{ systemId: string; runs: ApplyRunRow[] }> {
  const { db } = await import('@/lib/db')
  const ids = await db.$queryRaw<Array<{ sid: string }>>`SELECT system_identifier::text AS sid FROM pg_control_system()`
  const rows = await db.firstLoadApplyRun.findMany({ select: { runId: true, manifestDigest: true, status: true } })
  return { systemId: ids[0]?.sid ?? '', runs: rows }
}

export function readPackageScriptsFrom(repoRoot: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.scripts !== 'object' || parsed.scripts === null) throw new Error('package.json has no scripts object')
  return parsed.scripts
}

export async function defaultReadInstalledConstraints(): Promise<ConstraintRow[]> {
  const { db } = await import('@/lib/db')
  const names = REQUIRED_CHECK_CONSTRAINTS.map((entry) => entry.name)
  return db.$queryRaw<ConstraintRow[]>`
    SELECT n.nspname AS "schema", c.relname AS "table", k.conname AS "name", k.convalidated AS "validated",
           pg_get_constraintdef(k.oid) AS "definition", current_schema() AS "currentSchema"
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE k.contype = 'c' AND k.conname = ANY(${names}::text[])`
}
