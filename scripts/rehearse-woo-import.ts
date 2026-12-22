#!/usr/bin/env tsx
/**
 * WOOCOMMERCE INITIAL-IMPORT REHEARSAL (npm run rehearse:woo-import).
 *
 * Runs the REAL WooCommerce initial order import (lib/connectors/woocommerce/sync/initial-import.ts,
 * through importWcOrder and the allocation service) end to end against a LOCAL FAKE WooCommerce REST
 * server serving synthetic orders, into a throwaway PostgreSQL cluster of its own, and writes a report
 * (JSON and Markdown): orders fetched / imported / skipped with reason, the orders that imported but
 * cannot be allocated, R9 and R4 tallies, idempotency of a second pass, whether stock that lands later
 * is allocated to the waiting orders (OD-4), and the behaviour of the one-shot irreversible stamp.
 *
 * Usage:   npm run rehearse:woo-import -- [--root <dir>] [--report-dir <dir>]
 *   --root <dir>        parent directory for the throwaway cluster (default /var/tmp; refused on a
 *                       RAM-backed file system).
 *   --report-dir <dir>  where the report is written (default /var/tmp/ims-rehearsal-reports).
 *
 * Exit codes (documented once: docs/installation.md, "WooCommerce initial-import rehearsal"; the table
 * is WOO_IMPORT_EXIT in lib/ops/woo-import-rehearsal.ts and a test compares the two):
 *   0 GREEN   1 RED   2 refused to start   3 teardown incomplete
 *
 * SAFETY. The fake binds 127.0.0.1 on an ephemeral port and the connector reaches it through the
 * ordinary settings (wc_url and the two credential rows) in the throwaway database, with E2E_TEST_MODE=1
 * and no NODE_ENV=production, the only condition under which the connector's read path accepts a
 * loopback http URL. No real WooCommerce, Mintsoft or Xero host is ever named. The import is read-only:
 * no outbound-write grant exists in any environment this script builds, and the report proves that
 * no request other than GET reached the fake and that the outbound-write hold refused nothing. Every
 * child gets a whitelisted environment built from the throwaway cluster's own env file (mode 600, shredded
 * in the teardown, never on a command line); no webhook is registered (that is a POST, and the fake
 * records any).
 *
 * THE TEARDOWN RUNS IN A `finally`. It reuses the fresh-install rehearsal's (scripts/rehearse-first-install.ts).
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  writeSync,
  lstatSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type pg from 'pg'

import { databaseUrlSchema, pgConnectionConfig } from '../lib/db/database-url-schema.mjs'
import { parseWcSyncOrderStatuses } from '../lib/connectors/woocommerce/order-status-filter.ts'

import {
  type Assessment,
  type StepResult,
  RehearsalGuardError,
  assertNoConnectorEnv,
  assertThrowawayDatabaseUrl,
  assessOutboundStatus,
  redactSecrets,
} from '../lib/ops/first-install-rehearsal.ts'
import {
  ABANDONED_STATUSES,
  DECIDED_IMPORT_STATUSES,
  R4_QUANTITY_TOLERANCE,
  R9_VALUE_TOLERANCE,
  WOO_IMPORT_EXIT,
  WOO_IMPORT_EXIT_MEANING,
  WOO_STEP_CATALOGUE,
  type AllocationFact,
  type DeploymentStatusCheck,
  type StillShortResult,
  DEPLOYMENT_STATUSES_NOT_CHECKED_REASON,
  NOT_EXPECTED_TO_ALLOCATE_LABEL,
  type ImportedOrderFact,
  type LandingFacts,
  type OrderRow,
  type PassFacts,
  type R4Result,
  type RecordedEvidencePoint,
  type SideEffects,
  type R9Result,
  type StampFacts,
  type StockRowFact,
  type StoreOrderFact,
  type WooImportReport,
  type WooStepDefinition,
  type WooStepId,
  assessDeploymentStatuses,
  assessIdempotency,
  assessInvoicesAndTaxRates,
  HELD_INVOICE_ACTIONS,
  INVOICE_AWAITING_NUMBER_ACTION,
  SUBSTITUTED_TAX_ACTIONS,
  STORE_CREDIT_NOT_RELEASABLE_GATE,
  STORE_CREDIT_NOT_RELEASABLE_GUIDANCE,
  parseTaxMap,
  taxMapFindings,
  type TaxMapEntry,
  assessStillShort,
  assessLanding,
  assessNoStampAfterRehearsal,
  assessPassComplete,
  assessR4,
  assessR9,
  assessReadOnly,
  assessRealStamp,
  assessStatusSelection,
  buildWooImportReport,
  renderWooImportMarkdown,
} from '../lib/ops/woo-import-rehearsal.ts'
import {
  type ChildResult,
  type FileIdentity,
  type RunState,
  DirectoryReplacedError,
  RAM_BACKED,
  RUN_DIR_PREFIX,
  capturePostmaster,
  checkAncestors,
  databaseUrl,
  filesystemType,
  fsyncDirectory,
  getCurrentChild,
  ident,
  inheritedEnv,
  parseEnvFile,
  randomHex,
  runChild,
  socketPsql,
  tail,
  teardownRun,
  withClient,
  writeExclusive,
} from './rehearse-first-install.ts'
import { type WooVatSettings, parseWooVatSettings } from '../lib/ops/woo-vat-settings.ts'
import { type WooRecording, censusRecording, recordedPastEnd, validateRecording } from '../lib/ops/woo-recording.ts'
import { startFakeWooCommerce, type FakeWooCommerce } from '../tests/helpers/fake-woocommerce.ts'
import { SKU_STOCKED, SKU_UNSTOCKED, SKU_PLENTY, wooFixtureOrders, type FixtureOrder } from '../tests/fixtures/woo-import/orders.ts'
import { freePort, pgBinDir, startCluster } from '../tests/scripts/real-postgres-cluster.ts'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const DEFAULT_PARENT = '/var/tmp'
const DEFAULT_REPORT_DIR = '/var/tmp/ims-rehearsal-reports'
const WOO_RUN_DIR_PREFIX = `${RUN_DIR_PREFIX}woo-`
const DATABASE = 'ims_woo_rehearsal'
const DRIVER = 'scripts/lib/woo-import-driver.ts'

/** Stock that lands AFTER the import, per SKU: B had none, C had 100 and the bulk orders ask for more. */
const LANDING = [
  { sku: SKU_STOCKED, qty: 100, unitCost: 4 },
  { sku: SKU_UNSTOCKED, qty: 10, unitCost: 4 },
  { sku: SKU_PLENTY, qty: 60, unitCost: 5 },
]

/** Seams for the rehearsal's own tests. The command line reaches none of them. */
export type WooRehearsalHooks = {
  beforeStep?: (id: WooStepId) => void | Promise<void>
  /** Runs once the cluster is up and before any step; throwing aborts the run. */
  afterClusterStart?: () => void | Promise<void>
  /** Runs after the first import pass, with a client on the throwaway database; a test tampers with the imported data here. */
  afterFirstPass?: (client: pg.Client) => Promise<void>
  /** Replaces the child step environment, so a test can plant a forbidden variable. */
  tamperStepEnv?: (id: WooStepId, env: Record<string, string>) => void
  /** Called with the fake store as soon as it is up, so a test can aim a rogue request at it. */
  onFakeStore?: (fake: FakeWooCommerce) => void | Promise<void>
  /** Runs just before the report is published. */
  beforePublish?: (outDir: string) => void
}

export type WooRehearsalOptions = {
  repoRoot?: string
  parentDir?: string
  reportDir?: string
  /** The store's orders. Default: the synthetic fixtures. */
  orders?: readonly FixtureOrder[]
  /** REPLAY a recording of the real store (scripts/record-woo-store.ts) instead of the synthetic fixtures: its orders, its catalogue as the IMS products, and its page-past-the-end answer. */
  recording?: WooRecording
  /** Recorded mode only: switch this accounting connector on in the throwaway database (a setting; nothing is sent) to see what the import queues. */
  accounting?: 'xero'
  /** Recorded mode only: the WooCommerce tax-rate mappings the deployment will hold, written into the throwaway database before the import. */
  taxMap?: readonly TaxMapEntry[]
  /** Recorded mode with `accounting` only: the deployment's EU VAT settings, written into the throwaway database before the import. */
  vatSettings?: WooVatSettings
  /** Fake-store fault injection (a test models a store that fails a page). */
  /** Seed a GBP-to-USD rate (default true). A dedicated arm leaves it out: the USD order then cannot import. */
  seedUsdRate?: boolean
  /** A read-only check of a DEPLOYMENT's actual `wc_sync_order_statuses`. Absent: the step reports NOT CHECKED. */
  deploymentStatuses?: { read: () => Promise<string | null> }
  storeFaults?: { failPages?: readonly number[]; pastEnd?: 'empty' | 'error'; omitPaginationHeaders?: boolean }
  /** Run only these steps (tests); the rest are omitted from the report. */
  only?: ReadonlySet<WooStepId>
  hooks?: WooRehearsalHooks
  log?: (line: string) => void
}

export type WooRehearsalOutcome = {
  exitCode: number
  report: WooImportReport | null
  refusal?: string
  reportPaths?: { json: string; markdown: string }
  reportWriteError?: string
  runRoot?: string
}

/** What a driver phase prints on its REHEARSAL_DRIVER line (scripts/lib/woo-import-driver.ts); every field optional because each phase prints its own. */
type DriverPayload = {
  outcome?: string
  stamped?: boolean
  statuses?: string[]
  unrecordedRefusals?: number
  progress?: { activeOrdersImported?: number; activeOrdersSkipped?: number; errors?: string[] }
  stampBefore?: StampFacts
  stampAfter?: StampFacts
  openingStock?: unknown
  externalOrderIds?: number[]
  beforeLanding?: string[]
  afterLandingBeforeTrigger?: string[]
  afterBackorderAllocator?: string[]
  afterSweep?: string[]
  statusByOrder?: Record<string, string>
  backorders?: { allocated?: number; skipped?: number; errors?: number }
  sweep?: unknown
  threw?: string | null
  progressBefore?: string
  progressAfter?: string
}

type StepOutcome = { status: 'passed' | 'failed'; reason?: string; detail?: Record<string, unknown>; required?: boolean; skipped?: boolean }

function refuse(message: string): WooRehearsalOutcome {
  return { exitCode: WOO_IMPORT_EXIT.REFUSED, report: null, refusal: message }
}

const num = (value: unknown): number => Number(value ?? 0)

/** A field a driver phase must have printed: its absence is a failure of the step (it throws), never a default. */
function need<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) throw new Error(`the driver did not report ${name}`)
  return value
}

/** A recorded order as a fixture: its own statement of what a correct run does with it comes from its status alone. */
function recordedFixtures(recording: WooRecording): FixtureOrder[] {
  const decided = DECIDED_IMPORT_STATUSES as readonly string[]
  return recording.orders.map((order) => ({
    order,
    expectation: decided.includes(order.status) ? ('imports' as const) : ('abandoned-by-status' as const),
    note: 'Recorded from the real store (personal data replaced).',
  }))
}

/** What the store itself stamped on a recorded order: GBP per unit of the order currency (1 for GBP). Seeded as the rate IMS holds, so R9 measures the import's arithmetic. */
function recordedFxPerGbp(order: WooRecording['orders'][number]): number {
  if (order.currency === 'GBP') return 1
  const stamped = Number(String(order.meta_data.find((m) => m.key === '_base_currency_exchange_rate')?.value ?? ''))
  return Number.isFinite(stamped) && stamped > 0 ? 1 / stamped : Number.NaN
}

export async function runWooImportRehearsal(options: WooRehearsalOptions = {}): Promise<WooRehearsalOutcome> {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const parentDir = path.resolve(options.parentDir ?? DEFAULT_PARENT)
  const reportDir = path.resolve(options.reportDir ?? DEFAULT_REPORT_DIR)
  const hooks = options.hooks ?? {}
  const log = options.log ?? ((line: string) => console.error(line))
  const recording = options.recording ?? null
  const fixtures = options.orders ?? (recording ? recordedFixtures(recording) : wooFixtureOrders())

  // ---- Refusals: nothing has been created yet. ----
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return refuse('refusing to run as root: initdb will not, and the rehearsal must not own an IMS tree. Run it as the account that owns the checkout.')
  }
  try {
    pgBinDir()
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  if (!existsSync(parentDir) || !statSync(parentDir).isDirectory()) return refuse(`--root ${parentDir} is not a directory`)
  const rootAncestors = checkAncestors(parentDir, '--root')
  if (rootAncestors !== null) return refuse(rootAncestors)
  try {
    const parentType = filesystemType(parentDir)
    if (RAM_BACKED.has(parentType)) return refuse(`${parentDir} is on ${parentType}: a cluster there is held in RAM. Use a disk-backed directory such as /var/tmp.`)
  } catch (error) {
    return refuse(`cannot determine the file-system type of ${parentDir}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let reportDirId: FileIdentity | null = null
  try {
    mkdirSync(reportDir, { recursive: true, mode: 0o700 })
    accessSync(reportDir, fsConstants.W_OK)
    const info = lstatSync(reportDir)
    if (!info.isDirectory()) throw new Error('it is not a real directory (a symlink is refused)')
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('it is not owned by the account running the rehearsal')
    if ((info.mode & 0o022) !== 0) throw new Error('it is writable by group or others')
    reportDirId = { dev: info.dev, ino: info.ino }
  } catch (error) {
    return refuse(`--report-dir ${reportDir} cannot be created or written: ${error instanceof Error ? error.message : String(error)}`)
  }
  const reportAncestors = checkAncestors(reportDir, '--report-dir')
  if (reportAncestors !== null) return refuse(reportAncestors)
  for (const needed of ['prisma/schema.prisma', 'node_modules/.bin/prisma', 'node_modules/.bin/tsx', DRIVER]) {
    if (!existsSync(path.join(repoRoot, needed))) return refuse(`${needed} not found under ${repoRoot}: run from an IMS checkout with its dependencies installed and prisma generated`)
  }

  // ---- State ----
  const startedAt = new Date()
  const root = mkdtempSync(path.join(parentDir, WOO_RUN_DIR_PREFIX))
  chmodSync(root, 0o700)
  const runId = path.basename(root)
  const password = randomHex(24)
  const authSecret = randomHex(32)
  const cronSecret = randomHex(32)
  const settingsKey = randomHex(32)
  const storeKey = `ck_${randomHex(16)}`
  const storeSecret = `cs_${randomHex(16)}`
  const state: RunState = {
    root,
    envFile: path.join(root, 'rehearsal.env'),
    envFileId: null,
    cluster: null,
    postmasterPid: null,
    postmaster: null,
    role: null,
    password,
    secrets: [password, authSecret, cronSecret, settingsKey, storeKey, storeSecret],
    teardown: null,
  }
  const notes: string[] = []
  const results: StepResult[] = []
  let abortReason: string | null = null
  let postgresServer: string | null = null
  let scramVerified = false
  let port: number | null = null
  let fake: FakeWooCommerce | null = null

  // ---- Facts the steps hand to each other ----
  const storeFacts: StoreOrderFact[] = fixtures.map(({ order, expectation }) => ({
    id: order.id,
    status: order.status,
    currency: order.currency,
    total: order.total,
    fxPerGbp: recording ? recordedFxPerGbp(order) : order.currency === 'EUR' ? 1.25 : order.currency === 'USD' ? 1.3 : 1,
    expectation,
  }))
  let firstPass = null as (PassFacts & { stampBefore: StampFacts; stampAfter: StampFacts; stamped: boolean }) | null
  let secondPass = null as PassFacts | null
  let importedFacts: ImportedOrderFact[] = []
  let r9 = null as R9Result | null
  let r4 = null as R4Result | null
  let r4AfterLanding = null as R4Result | null
  let landing = null as LandingFacts | null
  let allocationAtImport = new Map<number, AllocationFact>()
  const findings: WooImportReport['findings'] = []
  let stampAfterRealPass = null as StampFacts | null
  let readOnly = null as ReturnType<typeof assessReadOnly> | null
  let unallocatable: WooImportReport['unallocatable'] = []
  let counts = { ordersFirst: 0, linesFirst: 0 }
  let fetchedFirstPass = null as number | null
  let sideEffects = null as SideEffects | null
  let stillShort = null as StillShortResult | null
  let deployment: DeploymentStatusCheck = { state: 'not-checked', resolved: null, reason: DEPLOYMENT_STATUSES_NOT_CHECKED_REASON }
  let abortedRows: OrderRow[] = []
  let recordedPoints: RecordedEvidencePoint[] | null = null

  let interrupted: string | null = null
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted === null) {
      interrupted = signal
      notes.push(`The rehearsal was interrupted by ${signal}: the running step was stopped and the remaining steps were not run.`)
      log(`[woo-rehearsal] ${signal}: stopping the running step; the report and teardown will still complete`)
      const child = getCurrentChild()
      if (child?.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ }
      }
      return
    }
    log(`[woo-rehearsal] second ${signal}: tearing down now, without a report`)
    teardownRun(state)
    process.exit(WOO_IMPORT_EXIT.TEARDOWN_INCOMPLETE)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  const redact = (text: string) => redactSecrets(text, state.secrets)
  const included = (def: WooStepDefinition) => (options.only ? options.only.has(def.id) : true)

  try {
    // ---- Cluster: its own directory, port, superuser role and scram password auth. ----
    port = await freePort()
    state.cluster = startCluster(root, 'pg', port, '127.0.0.1')
    const cluster = state.cluster
    state.postmaster = capturePostmaster(cluster.data)
    if (state.postmaster === null) throw new Error('the postmaster could not be identified from its data directory')
    state.postmasterPid = state.postmaster.pid
    log(`[woo-rehearsal] cluster up: port ${port}, postmaster pid ${state.postmasterPid}, directory ${root}`)
    await hooks.afterClusterStart?.()

    const role = `rehearsal_${randomHex(4)}`
    state.role = role
    socketPsql(cluster, `create role ${ident(role)} superuser login password '${password}';\n`)
    socketPsql(cluster, `create database ${ident(DATABASE)} owner ${ident(role)};\n`)
    postgresServer = socketPsql(cluster, 'show server_version;')
    const encryption = socketPsql(cluster, 'show password_encryption;')
    const stored = socketPsql(cluster, `select rolpassword like 'SCRAM-SHA-256$%' from pg_authid where rolname = '${role}';`)
    const hostRules = socketPsql(cluster, `select string_agg(distinct auth_method, ',') from pg_hba_file_rules where type like 'host%';`)
    scramVerified = encryption === 'scram-sha-256' && stored === 't' && hostRules === 'scram-sha-256'
    if (!scramVerified) throw new Error(`the throwaway cluster is not scram-only: password_encryption=${encryption}, stored scram=${stored}, host auth methods=${hostRules}`)

    const target = { host: '127.0.0.1', port, user: role, databases: [DATABASE] as const }
    const sourceUrl = databaseUrl(role, password, port, DATABASE)

    // ---- The fake store: loopback, ephemeral port, nothing else. ----
    fake = await startFakeWooCommerce({
      orders: fixtures.map((f) => f.order),
      key: storeKey,
      secret: storeSecret,
      ...(recording ? { pastEndReplay: recordedPastEnd(recording) ?? undefined } : {}),
      ...options.storeFaults,
    })
    if (!fake.url.startsWith('http://127.0.0.1:')) throw new Error(`the fake store is not on loopback: ${fake.url}`)
    log(`[woo-rehearsal] fake WooCommerce on ${fake.url} serving ${fixtures.length} order(s)`)
    await hooks.onFakeStore?.(fake)

    // ---- The mode-600 env file: created with the mode, never on a command line. ----
    const stateDir = path.join(root, 'state')
    mkdirSync(path.join(root, 'tmp'), { recursive: true })
    mkdirSync(path.join(root, 'home'), { recursive: true })
    mkdirSync(path.join(root, 'npm-cache'), { recursive: true })
    for (const sub of ['public/avatars', 'public/branding', 'private/invoices', 'private/quarantine/invoices', 'invoices', 'backups']) {
      mkdirSync(path.join(stateDir, sub), { recursive: true })
    }
    // No NODE_ENV: the connector accepts a loopback http URL only when it is not 'production', and
    // E2E_TEST_MODE=1. The store's own address and credentials are named REHEARSAL_STORE_*, which the
    // forbidden-environment guard (WC_*, WOO*, MINTSOFT*, XERO*, ...) does not match: they reach the
    // driver, which writes them into the throwaway database as the ordinary connection settings.
    const envEntries: Record<string, string> = {
      DATABASE_URL: sourceUrl,
      TMPDIR: path.join(root, 'tmp'),
      AUTH_SECRET: authSecret,
      CRON_SECRET: cronSecret,
      SETTINGS_ENCRYPTION_KEY: settingsKey,
      NEXT_PUBLIC_APP_URL: 'https://ims-rehearsal.test',
      AUTH_URL: 'https://ims-rehearsal.test',
      PUBLIC_APP_URL: 'https://ims-rehearsal.test',
      UPLOAD_STORAGE_DIR: path.join(stateDir, 'private'),
      PUBLIC_UPLOAD_STORAGE_DIR: path.join(stateDir, 'public'),
      INVOICE_PDF_STORAGE_DIR: path.join(stateDir, 'invoices'),
      BACKUP_DIR: path.join(stateDir, 'backups'),
      FILE_SCAN_MODE: 'disabled',
      CHECKPOINT_DISABLE: '1',
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
      IMS_SKIP_ENV_FILE: '1',
      DOTENV_CONFIG_PATH: path.join(root, 'empty.env'),
      DOTENV_CONFIG_QUIET: 'true',
      E2E_TEST_MODE: '1',
      REHEARSAL_STORE_URL: fake.url,
      REHEARSAL_STORE_KEY: storeKey,
      REHEARSAL_STORE_SECRET: storeSecret,
      REHEARSAL_STORE_STATUSES: JSON.stringify([...DECIDED_IMPORT_STATUSES]),
      REHEARSAL_LANDING: JSON.stringify(LANDING),
      REHEARSAL_SEED_USD_RATE: options.seedUsdRate === false ? '0' : '1',
    }
    writeFileSync(path.join(root, 'empty.env'), '', { flag: 'wx' })
    if (recording) {
      // The driver reads the recording from here (inside the run directory, mode 600, removed with it).
      const recordingFile = path.join(root, 'recording.json')
      writeFileSync(recordingFile, JSON.stringify(recording), { flag: 'wx', mode: 0o600 })
      envEntries.REHEARSAL_RECORDING = recordingFile
      const skus = [...new Set(recording.catalogue.map((entry) => entry.sku).filter((sku) => sku !== ''))].sort()
      envEntries.REHEARSAL_LANDING = JSON.stringify(skus.map((sku) => ({ sku, qty: 50, unitCost: 5 })))
      if (options.accounting) envEntries.REHEARSAL_ACCOUNTING = options.accounting
      if (options.taxMap) envEntries.REHEARSAL_TAX_MAP = JSON.stringify(options.taxMap)
      if (options.vatSettings && options.accounting) envEntries.REHEARSAL_VAT_SETTINGS = JSON.stringify(options.vatSettings)
    }
    {
      const fd = openSync(state.envFile, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
      try {
        writeSync(fd, `${Object.entries(envEntries).map(([k, v]) => `${k}=${v}`).join('\n')}\n`)
        fsyncSync(fd)
        const info = fstatSync(fd)
        if ((info.mode & 0o777) !== 0o600) throw new Error('the env file is not mode 600')
        state.envFileId = { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs }
      } finally {
        closeSync(fd)
      }
    }
    const fileEnv = parseEnvFile(state.envFile)
    if (process.env.DATABASE_URL) notes.push("An inherited DATABASE_URL was present and was IGNORED: every step used the throwaway cluster's own URL.")

    assertThrowawayDatabaseUrl(fileEnv.DATABASE_URL, target)
    const identity = await withClient(fileEnv.DATABASE_URL!, async (client) => {
      const row = await client.query<{ db: string; port: number; dir: string }>(`select current_database() as db, inet_server_port() as port, current_setting('data_directory') as dir`)
      return row.rows[0]!
    })
    if (identity.db !== DATABASE || identity.port !== port || realpathSync(identity.dir) !== realpathSync(cluster.data)) {
      throw new Error(`connected to the wrong server: database ${identity.db}, port ${identity.port}, data directory ${identity.dir}`)
    }
    log(`[woo-rehearsal] verified: current_database()=${identity.db}, inet_server_port()=${identity.port}, data_directory=${identity.dir}`)

    // ---- Steps ----
    const stepEnv = (id: WooStepId): Record<string, string> => {
      const env = { ...inheritedEnv(root), ...fileEnv }
      hooks.tamperStepEnv?.(id, env)
      assertThrowawayDatabaseUrl(env.DATABASE_URL, target)
      assertNoConnectorEnv(env)
      return env
    }
    const bin = (name: string) => path.join(repoRoot, 'node_modules', '.bin', name)
    const childIn = async (id: WooStepId, cmd: string, args: string[]): Promise<ChildResult> => {
      const result = await runChild({ cmd, args, env: stepEnv(id), cwd: repoRoot })
      return { ...result, stdout: redact(result.stdout), stderr: redact(result.stderr) }
    }
    const outputTail = (result: ChildResult) => tail(`${result.stdout}\n${result.stderr}`.trim(), 1500)
    const db = <T>(fn: (client: pg.Client) => Promise<T>) => {
      assertThrowawayDatabaseUrl(sourceUrl, target)
      return withClient(sourceUrl, fn)
    }
    const driver = async (id: WooStepId, phase: string): Promise<{ run: ChildResult; payload: DriverPayload | null }> => {
      const run = await childIn(id, bin('tsx'), [DRIVER, phase])
      const line = run.stdout.split('\n').find((candidate) => candidate.startsWith('REHEARSAL_DRIVER '))
      let payload: DriverPayload | null = null
      if (line) {
        try { payload = JSON.parse(line.slice('REHEARSAL_DRIVER '.length)) } catch { payload = null }
      }
      return { run, payload }
    }
    const asPass = (payload: DriverPayload): PassFacts => ({
      outcome: String(payload.outcome),
      imported: num(payload.progress?.activeOrdersImported),
      skipped: num(payload.progress?.activeOrdersSkipped),
      errors: (payload.progress?.errors ?? []) as string[],
      unrecordedRefusals: num(payload.unrecordedRefusals),
      statuses: (payload.statuses ?? []) as string[],
    })

    const readImported = (client: pg.Client): Promise<ImportedOrderFact[]> =>
      client.query(`
        select l."externalOrderId", so.id as "salesOrderId", so.status::text as status, so.currency, so."totalForeign"::float8 as "totalForeign",
               so."totalBase"::float8 as "totalBase", so."subtotalForeign"::float8 as "subtotalForeign", so."taxForeign"::float8 as "taxForeign",
               so."shippingForeign"::float8 as "shippingForeign", coalesce(so."discountAmount", 0)::float8 as "orderLevelDiscountForeign",
               (so."customerId" is not null) as "hasCustomer",
               (select coalesce(sum(sol."totalForeign"), 0)::float8 from sales_order_lines sol where sol."orderId" = so.id) as "lineTotalForeignSum",
               (select count(*)::int from sales_order_lines sol where sol."orderId" = so.id) as "lineCount",
               (select count(*)::int from sales_order_lines sol where sol."orderId" = so.id and sol."productId" is null) as "linesWithoutProduct"
          from shopping_order_links l join sales_orders so on so.id = l."orderId"
         where l.connector = 'woocommerce' order by l."externalOrderId"::bigint`)
        .then((r) => r.rows.map((row) => ({ ...row, externalOrderId: Number(row.externalOrderId) }) as ImportedOrderFact))

    const readStockRows = (client: pg.Client): Promise<StockRowFact[]> =>
      client.query(`
        select sl."productId", p.sku, sl."warehouseId", sl."reservedQty"::float8 as "reservedQty",
               coalesce((select sum(oa.qty) from order_allocations oa where oa."productId" = sl."productId" and oa."warehouseId" = sl."warehouseId"), 0)::float8 as "allocationSum"
          from stock_levels sl join products p on p.id = sl."productId" order by p.sku`)
        .then((r) => r.rows as StockRowFact[])

    const countOrders = (client: pg.Client) =>
      client.query(`select (select count(*)::int from sales_orders) as orders, (select count(*)::int from sales_order_lines) as lines`).then((r) => ({ orders: num(r.rows[0].orders), lines: num(r.rows[0].lines) }))

    const readAllocation = (client: pg.Client): Promise<Map<number, AllocationFact>> =>
      client.query(`
        select l."externalOrderId", so.status::text as "imsStatus", so."orderNumber",
               (select count(*)::int from sales_order_lines sol where sol."orderId" = so.id and sol."productId" is null) as "noProductLines",
               (select count(*)::int from sales_order_lines sol where sol."orderId" = so.id and sol."productId" is not null
                   and sol.qty > coalesce((select sum(oa.qty) from order_allocations oa where oa."lineId" = sol.id), 0) + 0.0001) as "shortLines",
               (select coalesce(sum(sol.qty - coalesce((select sum(oa.qty) from order_allocations oa where oa."lineId" = sol.id), 0)), 0)::float8
                  from sales_order_lines sol where sol."orderId" = so.id and sol."productId" is not null
                   and sol.qty > coalesce((select sum(oa.qty) from order_allocations oa where oa."lineId" = sol.id), 0) + 0.0001) as "shortQty"
          from shopping_order_links l join sales_orders so on so.id = l."orderId" where l.connector = 'woocommerce'`)
        .then((r) => new Map(r.rows.map((row) => [Number(row.externalOrderId), { imsStatus: String(row.imsStatus), orderNumber: String(row.orderNumber), noProductLines: num(row.noProductLines), shortLines: num(row.shortLines), shortQty: Math.round(num(row.shortQty) * 10_000) / 10_000 }])))

    const runStep = async (def: WooStepDefinition, body: () => Promise<StepOutcome>): Promise<boolean> => {
      if (!included(def)) return true
      const began = Date.now()
      let outcome: StepOutcome
      try {
        await hooks.beforeStep?.(def.id)
        outcome = await body()
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        outcome = { status: 'failed', reason: `${error instanceof RehearsalGuardError ? 'GUARD: ' : 'threw: '}${message}` }
      }
      const result: StepResult = {
        id: def.id as unknown as StepResult['id'],
        item: 0,
        title: def.title,
        required: outcome.required ?? true,
        status: outcome.skipped ? 'skipped' : outcome.status,
        reason: outcome.reason,
        detail: outcome.detail ?? {},
        durationMs: Date.now() - began,
      }
      results.push(result)
      log(`[woo-rehearsal] ${def.id}: ${result.status}${result.reason ? ` (${result.reason})` : ''}`)
      return result.status === 'passed' || !def.prerequisite
    }
    const verdictOf = (assessment: Assessment, detail: Record<string, unknown> = {}): StepOutcome => ({
      status: assessment.ok ? 'passed' : 'failed',
      reason: assessment.ok ? undefined : assessment.failures.join('; '),
      detail,
    })

    const stepBodies: Record<WooStepId, () => Promise<StepOutcome>> = {
      'migrate-deploy': async () => {
        const run = await childIn('migrate-deploy', bin('prisma'), ['migrate', 'deploy'])
        const applied = await db(async (client) => num((await client.query('select count(*)::int as n from _prisma_migrations where finished_at is not null and rolled_back_at is null')).rows[0].n))
        const ok = run.exitCode === 0 && applied > 0
        return { status: ok ? 'passed' : 'failed', reason: ok ? undefined : `exit ${run.exitCode}; ${applied} migration(s) applied. ${outputTail(run)}`, detail: { migrationsApplied: applied } }
      },
      seed: async () => {
        const run = await childIn('seed', bin('tsx'), ['prisma/seed.ts'])
        return { status: run.exitCode === 0 ? 'passed' : 'failed', reason: run.exitCode === 0 ? undefined : `exit ${run.exitCode}. ${outputTail(run)}` }
      },
      prepare: async () => {
        const { run, payload } = await driver('prepare', 'prepare')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        // Precondition for "no allocation was hand-seeded": nothing is reserved or allocated yet.
        const pre = await db((client) => client.query(`select (select count(*)::int from order_allocations) as allocations, (select count(*)::int from sales_orders) as orders, (select coalesce(sum("reservedQty"), 0)::float8 from stock_levels) as reserved`).then((r) => r.rows[0]))
        const clean = num(pre.allocations) === 0 && num(pre.orders) === 0 && num(pre.reserved) === 0
        return { status: clean ? 'passed' : 'failed', reason: clean ? undefined : `fixtures left allocations=${pre.allocations}, orders=${pre.orders}, reserved=${pre.reserved}`, detail: { openingStock: payload.openingStock, allocationsBeforeImport: num(pre.allocations), ordersBeforeImport: num(pre.orders) } }
      },
      'outbound-held-before': async () => {
        const run = await childIn('outbound-held-before', 'npm', ['run', 'outbound:status', '--', '--json', '--expect-held'])
        return verdictOf(assessOutboundStatus(run), { output: tail(run.stdout, 800) })
      },
      'rehearsal-import': async () => {
        const { run, payload } = await driver('rehearsal-import', 'import-rehearsal')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        const parsed = { ...asPass(payload), stampBefore: need(payload.stampBefore, 'stampBefore'), stampAfter: need(payload.stampAfter, 'stampAfter'), stamped: payload.stamped === true }
        firstPass = parsed
        await db(async (client) => {
          await hooks.afterFirstPass?.(client)
          importedFacts = await readImported(client)
          const c = await countOrders(client)
          counts = { ordersFirst: c.orders, linesFirst: c.lines }
        })
        sideEffects = await db(async (client): Promise<SideEffects> => {
          const one = async (sql: string): Promise<number> => { try { return num((await client.query(sql)).rows[0].n) } catch { return -1 } }
          const queue = await client.query(`select type::text || '/' || status::text as k, count(*)::int as n from accounting_sync_logs group by 1 order by 1`).catch(() => ({ rows: [] as Array<{ k: string; n: number }> }))
          return {
            customersCreated: await one('select count(*)::int as n from customers'),
            customerLinksCreated: await one(`select count(*)::int as n from shopping_customer_links where connector = 'woocommerce'`),
            ordersWithoutCustomer: await one('select count(*)::int as n from sales_orders where "customerId" is null'),
            linesLinkedToProduct: await one('select count(*)::int as n from sales_order_lines where "productId" is not null'),
            linesWithoutProduct: await one('select count(*)::int as n from sales_order_lines where "productId" is null'),
            ordersWithTaxRateFallback: await one(`select count(distinct "entityId")::int as n from activity_logs where action = 'tax_rate_fallback'`),
            accountingQueue: Object.fromEntries(queue.rows.map((row) => [row.k, row.n])),
            stockSyncJobs: await one('select count(*)::int as n from stock_sync_jobs'),
            integrationOutbox: await one('select count(*)::int as n from integration_outbox'),
            emailOutbox: await one('select count(*)::int as n from email_outbox'),
            paidOrders: await one('select count(*)::int as n from sales_orders where "paidAt" is not null'),
            receiptsCreated: await one('select count(*)::int as n from payments where "refundId" is null'),
            paidOrdersWithoutReceipt: await one('select count(*)::int as n from sales_orders o where o."paidAt" is not null and not exists (select 1 from payments p where p."orderId" = o.id and p."refundId" is null)'),
          }
        })
        fetchedFirstPass = fake!.requests.filter((r) => r.path.endsWith('/orders')).reduce((sum, r) => sum + (r.returned ?? 0), 0)
        if (recording) {
          const census = censusRecording(recording)
          const effects = sideEffects!
          const walk = fake!.requests.filter((r) => r.path.endsWith('/orders') && r.method === 'GET').slice(0, 20).map((r) => ({ page: Number(r.query.page ?? 1), status: r.status, returned: r.returned ?? 0 }))
          const firstWalkEnd = walk.findIndex((w) => w.returned === 0 || w.status !== 200)
          const pastEnd = recordedPastEnd(recording)
          const lineFacts = await db((client) => client.query(`
            select count(*) filter (where "productId" is not null)::int as linked,
                   count(*) filter (where "productId" is null)::int as unlinked,
                   count(*)::int as total from sales_order_lines`).then((r) => r.rows[0]))
          const taxByRate = await db((client) => client.query(`
            select coalesce(tr.name, '(no rate)') as name, count(*)::int as n
              from sales_order_lines sol left join tax_rates tr on tr.id = sol."taxRateId" group by 1 order by 1`).then((r) => Object.fromEntries(r.rows.map((row) => [String(row.name), num(row.n)]))))
          const taxCharged = await db((client) => client.query(`
            select count(*) filter (where sol."taxForeign" > 0)::int as "linesWithTax",
                   count(*) filter (where sol."taxForeign" > 0 and (tr.id is null or tr.rate = 0))::int as "linesWithTaxAtZeroOrNoRate"
              from sales_order_lines sol left join tax_rates tr on tr.id = sol."taxRateId"`).then((r) => r.rows[0]))
          let recordedRatesWithAnImsTwin = 0
          for (const rate of recording.taxRates) {
            const pct = Number(rate.rate) / 100
            const twin = await db((client) => client.query(`select count(*)::int as n from tax_rates where active and "countryCode" = $1 and rate = $2::numeric`, [rate.country, pct.toFixed(4)]).then((r) => num(r.rows[0].n)))
            if (twin > 0) recordedRatesWithAnImsTwin += 1
          }
          const taxActivity = await db((client) => client.query(`select action, count(*)::int as n from activity_logs where action ilike '%tax%' group by 1 order by 1`).then((r) => Object.fromEntries(r.rows.map((row) => [String(row.action), num(row.n)]))))
          const mappedRows = await db((client) => client.query(`select count(*)::int as n from shopping_tax_rate_mappings where connector = 'woocommerce'`).then((r) => num(r.rows[0].n)))
          const decided = DECIDED_IMPORT_STATUSES as readonly string[]
          const selected = firstPass!.statuses
          const inSelection = recording.orders.filter((o) => selected.includes(o.status)).length
          const inDefault = recording.orders.filter((o) => o.status === 'processing').length
          recordedPoints = [
            {
              point: 1, title: 'How the real store answers a page past the last one', verdict: 'verified',
              note: pastEnd && pastEnd.status === 200 ? 'The real store answered HTTP 200 with an EMPTY list for the first page past the last, so the walk (which ends on an empty page) ends correctly. The replay served the same answer and the pass completed.' : `The real store answered HTTP ${pastEnd?.status ?? 'n/a'}${pastEnd?.errorCode ? ` (${pastEnd.errorCode})` : ''} for the first page past the last. The replay served the same answer; see the pass outcome for what the walk did with it.`,
              facts: { recordedPastEndStatus: pastEnd?.status ?? null, recordedPastEndErrorCode: pastEnd?.errorCode ?? null, recordedPages: recording.pages.map((p) => `${p.page}:${p.status}:${p.returned}`), replayWalk: walk.map((w) => `${w.page}:${w.status}:${w.returned}`), walkEndedOnEmptyPageAtRequest: firstWalkEnd < 0 ? null : firstWalkEnd + 1, firstPassOutcome: firstPass!.outcome, paginationHeadersOnRecordedPages: recording.pages.every((p) => p.totalHeader !== null && p.totalPagesHeader !== null) },
            },
            {
              point: 2, title: 'Real payload quirks', verdict: 'partly',
              note: 'Census of the recorded payloads, and what the import did with each order. The recording holds the open orders only (no refunds, bundles or composites were present in it), so those shapes stay unobserved.',
              facts: { ...(census as unknown as Record<string, never>), ordersImported: importedFacts.length, firstPassErrors: firstPass!.errors.length },
            },
            {
              point: 3, title: 'Which Customer rows the import creates', verdict: 'verified',
              note: 'Guest orders (customer_id 0) with a billing email create a Customer; the number of Customer rows is compared with the distinct buyers in the recording.',
              facts: { orders: census.orders, guestOrders: census.guestOrders, guestOrdersWithEmail: census.guestOrdersWithEmail, distinctBuyerEmails: census.distinctBuyerEmails, distinctWooCustomerIds: census.distinctCustomerIds, customersCreated: effects.customersCreated, linksToWooCustomerIds: effects.customerLinksCreated, ordersWithoutCustomer: effects.ordersWithoutCustomer },
            },
            {
              point: 4, title: 'Product-link resolution by SKU against the real catalogue', verdict: 'partly',
              note: 'IMS was given one product per recorded catalogue SKU (what a first load of the real catalogue would hold). Resolution is by line SKU: variation lines carry the variation SKU. A line with no WooCommerce product (product_id 0, no SKU) has no link. This proves the resolution RULE on the recorded catalogue, not that the real first load will hold every SKU.',
              facts: { recordedGoodsLines: census.lines, recordedFeeLines: census.feeLines, imsLinesTotal: num(lineFacts.total), imsLinesLinkedToProduct: num(lineFacts.linked), imsLinesWithoutProduct: num(lineFacts.unlinked), recordedLinesWithoutSku: census.linesWithoutSku, recordedLinesWithoutProductId: census.linesWithoutProductId, recordedVariationLines: census.variationLines, recordedLinesSkuNotInCatalogue: census.linesSkuNotInCatalogue, catalogueEntries: recording.catalogue.length },
            },
            {
              point: 5, title: 'Tax-rate mapping of real WooCommerce rate ids', verdict: 'partly',
              note: `${options.taxMap ? `The --tax-map file mapped ${options.taxMap.length} rate id(s); any other real rate id with no mapping row falls to IMS's default rate.` : "No rate was mapped by hand: a real rate id with no mapping row falls to IMS's default rate."} copy-tax-rates copies IMS rates between IMS databases and is not a WooCommerce rate copy; the WooCommerce rate writer (woo:tax-plan) writes to the store and was NOT run (read-only approval). Only the import side of the mapping is observed here.`,
              facts: { recordedTaxRatesInStore: recording.taxRates.length, rateIdsOnTheRecordedOrders: census.taxRateIdsOnOrders.map(String), rateIdsNotInTheRecordedTable: census.taxRateIdsNotInRecordedTable.map(String), wooRateMappingsInIms: mappedRows, recordedRatesWithASameCountrySamePercentageImsRate: recordedRatesWithAnImsTwin, ordersThatLoggedTheDefaultRateFallback: effects.ordersWithTaxRateFallback, linesByImsTaxRate: taxByRate, taxRelatedActivityLogRows: taxActivity, linesThatCarryTax: num(taxCharged.linesWithTax), linesThatCarryTaxButWereRecordedAtZeroOrNoRate: num(taxCharged.linesWithTaxAtZeroOrNoRate) },
            },
            {
              point: 6, title: 'Accounting queue for PROCESSING orders at import', verdict: options.accounting ? 'partly' : 'not-verifiable-here',
              note: options.accounting ? `The ${options.accounting} connector was switched on in the throwaway database as settings only (no credentials, no network); this is the queue the import wrote, never sent. Whether the real deployment's connector has the same settings is not shown.` : 'No accounting connector was switched on, so the queue is empty by construction. Re-run with --accounting xero to see what the import queues.',
              facts: { connectorEnabledInRehearsal: options.accounting ?? 'none', accountingQueueByTypeStatus: effects.accountingQueue, ordersWhoseInvoiceTaxDoesNotReconcile: taxActivity.wc_invoice_tax_does_not_reconcile ?? 0, ordersWithAnUnmappedWooRate: taxActivity.wc_tax_rate_unmapped ?? 0, processingOrdersImported: importedFacts.filter((f) => f.status === 'PROCESSING' || f.status === 'ALLOCATED').length },
            },
            {
              point: 7, title: 'The D7 status selection', verdict: 'verified',
              note: `The resolved list in this run comes from the rehearsal's own setting, so it proves the importer honours a selection, not what the deployment holds (the deployment check is separate). What the recording shows is how many open orders the default selection (processing alone) would leave out.${recording.orders.some((o) => o.status === 'pending' && importedFacts.some((f) => f.externalOrderId === o.id && f.status === 'ALLOCATED')) ? ' Also observed: an UNPAID pending order that found stock imported as ALLOCATED (stock reserved before payment), because the import auto-allocates every non-terminal order.' : ''}`,
              facts: { decided: [...decided], resolvedInRehearsal: selected, recordedOrdersByStatus: census.byStatus, imsStatusAfterImportByWooStatus: Object.fromEntries([...new Set(recording.orders.map((o) => o.status))].sort().map((wooStatus) => [wooStatus, Object.fromEntries([...new Set(importedFacts.filter((f) => recording.orders.find((o) => o.id === f.externalOrderId)?.status === wooStatus).map((f) => f.status))].sort().map((imsStatus) => [imsStatus, importedFacts.filter((f) => f.status === imsStatus && recording.orders.find((o) => o.id === f.externalOrderId)?.status === wooStatus).length]))])) , ordersInDecidedSelection: inSelection, ordersInDefaultSelection: inDefault, openOrdersLeftOutByTheDefault: inSelection - inDefault },
            },
          ]
        }
        const dbOrders = importedFacts.length
        return { status: 'passed', detail: { outcome: parsed.outcome, imported: parsed.imported, skipped: parsed.skipped, errors: parsed.errors.length, ordersInIms: dbOrders, requestsSoFar: fake!.requests.length } }
      },
      'status-selection': async () => verdictOf(assessStatusSelection(firstPass?.statuses ?? []), { simulated: true, resolved: firstPass?.statuses ?? [] }),
      'deployment-statuses': async () => {
        if (!options.deploymentStatuses) {
          // NEVER a pass: nothing was read. Optional (does not make the report RED) and said out loud.
          return { status: 'failed', skipped: true, required: false, reason: DEPLOYMENT_STATUSES_NOT_CHECKED_REASON, detail: { state: 'not-checked' } }
        }
        deployment = assessDeploymentStatuses(await options.deploymentStatuses.read(), parseWcSyncOrderStatuses)
        return { status: deployment.state === 'passed' ? 'passed' : 'failed', reason: deployment.state === 'passed' ? undefined : deployment.reason, detail: { state: deployment.state, resolved: deployment.resolved } }
      },
      'pass-complete': async () => {
        if (firstPass!.outcome === 'complete' && firstPass!.errors.length > 0) {
          findings.push({
            code: 'pass-complete-with-orders-that-did-not-import',
            text: `The pass ended COMPLETE although ${firstPass!.errors.length} order(s) did not import (${firstPass!.errors.map((e) => tail(e, 160)).join(' | ')}). A real pass would stamp completion and move the sync cursor past them; only an order with a durable retry row (the pending-FX queue) is recoverable afterwards. R9 checks that each such order has one.`,
            orders: firstPass!.errors.map((e) => /#(\d+):/.exec(e)?.[1] ?? '').filter(Boolean),
          })
        }
        return verdictOf(assessPassComplete(firstPass!), { outcome: firstPass!.outcome, errors: firstPass!.errors.map((e) => tail(e, 300)) })
      },
      'invoices-and-tax-rates': async () => {
        const logs = await db((client) => client.query(`
          select a.action, coalesce(l."externalOrderId", a.metadata->>'externalOrderId') as "externalOrderId", a.metadata->>'externalTaxRateId' as "externalTaxRateId"
            from activity_logs a
            left join shopping_order_links l on l."orderId" = a."entityId" and l.connector = 'woocommerce'
           where a.action = any($1::text[])
          union all
          select x.gate, l."externalOrderId", null
            from refused_actions x
            left join shopping_order_links l on l."orderId" = x.entity_id and l.connector = 'woocommerce'
           where x.gate = $2 and x.entity_type = 'SALES_ORDER'`, [[...HELD_INVOICE_ACTIONS, ...SUBSTITUTED_TAX_ACTIONS, INVOICE_AWAITING_NUMBER_ACTION], STORE_CREDIT_NOT_RELEASABLE_GATE])
          .then((r) => r.rows.map((row) => ({ action: String(row.action), externalOrderId: row.externalOrderId === null ? null : Number(row.externalOrderId), externalTaxRateId: row.externalTaxRateId === null ? null : Number(row.externalTaxRateId) }))))
        if (options.taxMap && recording) findings.push(...taxMapFindings(options.taxMap, recording.orders, options.accounting ? options.vatSettings : undefined))
        const result = assessInvoicesAndTaxRates({
          logs,
          ordersExamined: importedFacts.length,
          expectedHolds: new Set(fixtures.flatMap((f) => (f.expectedHeldInvoiceActions ?? []).map((action) => `${action}:${f.order.id}`))),
          expectedUnmappedRateIds: new Set(fixtures.flatMap((f) => f.expectedUnmappedRateIds ?? [])),
        })
        if (result.awaitingNumber.length > 0) {
          findings.push({
            code: 'invoices-held-waiting-for-an-invoice-number',
            text: `${result.awaitingNumber.length} order(s) had no WooCommerce invoice number, so their sales invoice is held until one exists. IMS releases it on its own at a later order sync.`,
            orders: result.awaitingNumber.map(String),
          })
        }
        if (result.notReleasable.length > 0) {
          findings.push({
            code: 'store-credit-invoices-that-must-be-posted-by-hand',
            text: `${result.notReleasable.length} order(s) carry store credit and had no WooCommerce invoice number, so their sales invoice is held. ${STORE_CREDIT_NOT_RELEASABLE_GUIDANCE}`,
            orders: result.notReleasable.map(String),
          })
        }
        return verdictOf(result.assessment, { heldOrders: result.heldOrders, substitutedRateIds: result.substitutedRateIds, substitutedOrders: result.substitutedOrders, awaitingNumber: result.awaitingNumber.length, notReleasable: result.notReleasable, declaredByFixtures: result.expected })
      },
      'no-stamp-on-rehearsal': async () => verdictOf(assessNoStampAfterRehearsal({ before: firstPass!.stampBefore, after: firstPass!.stampAfter, stampedFlag: firstPass!.stamped }), { before: firstPass!.stampBefore, after: firstPass!.stampAfter }),
      'r9-orders': async () => {
        const allocation = await db(readAllocation)
        const retryRun = await driver('r9-orders', 'retry-rows')
        if (retryRun.payload === null) return { status: 'failed', reason: `the driver did not report the retry rows (exit ${retryRun.run.exitCode}). ${outputTail(retryRun.run)}` }
        const retry = new Set<number>(retryRun.payload.externalOrderIds as number[])
        allocationAtImport = allocation
        r9 = assessR9({ store: storeFacts, imported: importedFacts, selectedStatuses: firstPass!.statuses, allocation, retryRecorded: retry })
        abortedRows = r9.rows
        return verdictOf(r9.assessment, { expected: r9.expectedCount, imported: r9.importedCount, missingWithRetryRow: r9.missingWithRetryRow.length, maxValueDiffForeign: r9.maxValueDiffForeign, maxValueDiffBase: r9.maxValueDiffBase, maxComponentsDiff: r9.maxComponentsDiff, tolerance: R9_VALUE_TOLERANCE })
      },
      'r4-reservations': async () => {
        r4 = assessR4(await db(readStockRows))
        return verdictOf(r4.assessment, { rowsChecked: r4.rowsChecked, rowsWithReservations: r4.rowsWithReservations, worstDiff: r4.worstDiff, tolerance: R4_QUANTITY_TOLERANCE })
      },
      'allocations-derived': async () => {
        // Nothing in this harness writes an allocation row: the driver only creates products, stock levels
        // (through the opening-stock path), settings, tax mappings and an FX rate. The check that matters
        // is therefore that every allocation row that exists carries the product's CURRENT fulfilment graph
        // version (dispatch refuses any row whose version differs) and belongs to an order and line of the
        // import, i.e. the allocation service stamped it.
        const facts = await db((client) => client.query(`
          select count(*)::int as total,
                 count(*) filter (where oa.fulfillment_graph_version <> p.fulfillment_graph_version)::int as stale,
                 count(*) filter (where l."externalOrderId" is null)::int as "notFromImport"
            from order_allocations oa join products p on p.id = oa."productId"
            left join shopping_order_links l on l."orderId" = oa."orderId" and l.connector = 'woocommerce'`).then((r) => r.rows[0]))
        const ok = num(facts.total) > 0 && num(facts.stale) === 0 && num(facts.notFromImport) === 0
        return { status: ok ? 'passed' : 'failed', reason: ok ? undefined : `allocation rows: ${facts.total}, with a stale graph version: ${facts.stale}, not from an imported order: ${facts.notFromImport}`, detail: { allocationRows: num(facts.total), staleGraphVersion: num(facts.stale), notFromImport: num(facts.notFromImport) } }
      },
      'unallocatable-list': async () => {
        unallocatable = [...allocationAtImport.entries()]
          .filter(([, fact]) => fact.noProductLines > 0 || fact.shortLines > 0)
          .sort(([x], [y]) => x - y)
          .map(([externalOrderId, fact]) => ({ externalOrderId, orderNumber: fact.orderNumber, imsStatus: fact.imsStatus, noProductLines: fact.noProductLines, shortLines: fact.shortLines, shortQty: fact.shortQty, afterLanding: 'not-run' as const }))
        // The list is recorded whatever it holds; this step fails only if the fixtures promised some
        // and the list is empty (the rehearsal would then be examining nothing).
        const promised = fixtures.filter((f) => f.expectation === 'imports-with-unallocatable-lines').length
        const ok = promised === 0 || unallocatable.length > 0
        return { status: ok ? 'passed' : 'failed', reason: ok ? undefined : `the fixtures promise ${promised} order(s) with unallocatable lines and none was found`, detail: { listed: unallocatable.length, withNoProductLine: unallocatable.filter((r) => r.noProductLines > 0).length, shortOfStock: unallocatable.filter((r) => r.shortLines > 0).length, promisedByFixtures: promised } }
      },
      'idempotent-second-pass': async () => {
        const { run, payload } = await driver('idempotent-second-pass', 'import-rehearsal')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        secondPass = asPass(payload)
        const after = await db(countOrders)
        return verdictOf(assessIdempotency({ first: firstPass!, second: secondPass, ordersAfterFirst: counts.ordersFirst, ordersAfterSecond: after.orders, linesAfterFirst: counts.linesFirst, linesAfterSecond: after.lines }), { secondImported: secondPass.imported, secondSkipped: secondPass.skipped, secondErrors: secondPass.errors.length, ordersAfterSecond: after.orders })
      },
      'stock-lands-later': async () => {
        const { run, payload } = await driver('stock-lands-later', 'land-stock')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        const facts: LandingFacts = { beforeLanding: need(payload.beforeLanding, 'beforeLanding'), afterLandingBeforeTrigger: need(payload.afterLandingBeforeTrigger, 'afterLandingBeforeTrigger'), afterBackorderAllocator: need(payload.afterBackorderAllocator, 'afterBackorderAllocator'), afterSweep: need(payload.afterSweep, 'afterSweep'), statusByOrder: need(payload.statusByOrder, 'statusByOrder') }
        landing = facts
        const after = await db(async (client) => ({ stock: await readStockRows(client), allocation: await readAllocation(client) }))
        r4AfterLanding = assessR4(after.stock)
        const landed = assessLanding(facts)
        const failures = [...landed.assessment.failures, ...r4AfterLanding.assessment.failures.map((f) => `R4 after landing: ${f}`)]
        unallocatable = unallocatable.map((row) => {
          const now = after.allocation.get(row.externalOrderId)
          const stillShort = (now?.shortLines ?? 0) > 0
          return { ...row, afterLanding: stillShort ? ('still-waiting' as const) : row.shortLines > 0 ? ('allocated-when-stock-landed' as const) : ('never-allocatable-lines-without-product' as const) }
        })
        if (landed.notPickedUp.length > 0) {
          findings.push({
            code: 'imported-short-orders-outside-processing-are-not-allocated-when-stock-lands',
            text: `${landed.notPickedUp.length} imported order(s) were short of stock at import and are still unallocated after stock landed and both the backorder allocator and the reallocation sweep ran, because both act only on PROCESSING and ALLOCATED orders (${[...new Set(landed.notPickedUp.map((o) => o.imsStatus))].join(', ')} here). An open WooCommerce order in on-hold or pending status that imports short of stock waits until something moves it.`,
            orders: landed.notPickedUp.map((o) => o.orderNumber),
          })
        }
        const withoutProduct = unallocatable.filter((row) => row.noProductLines > 0)
        if (withoutProduct.length > 0) {
          findings.push({ code: 'lines-without-product-are-never-allocatable', text: `${withoutProduct.length} imported order(s) carry a line with no product link (a SKU IMS does not hold, a line with no SKU, or a fee). No stock landing allocates such a line; the SKU must exist in IMS (and the line be re-linked) before it can.`, orders: withoutProduct.map((r) => String(r.externalOrderId)) })
        }
        return { status: failures.length === 0 ? 'passed' : 'failed', reason: failures.length === 0 ? undefined : failures.join('; '), detail: { waitingBefore: facts.beforeLanding.length, afterBareLanding: facts.afterLandingBeforeTrigger.length, afterBackorderAllocator: facts.afterBackorderAllocator.length, afterSweep: facts.afterSweep.length, pickedUp: landed.pickedUp.length, notPickedUp: landed.notPickedUp, backorders: { allocated: payload.backorders?.allocated, skipped: payload.backorders?.skipped, errors: payload.backorders?.errors }, sweep: payload.sweep } }
      },
      'short-after-landing': async () => {
        const rows = await db(readAllocation)
        const short = [...rows.entries()].filter(([, fact]) => fact.shortLines > 0).sort(([x], [y]) => x - y)
          .map(([externalOrderId, fact]) => ({ externalOrderId, orderNumber: fact.orderNumber, imsStatus: fact.imsStatus, shortLines: fact.shortLines, shortQty: fact.shortQty }))
        stillShort = assessStillShort({ ordersExamined: rows.size, short })
        return verdictOf(stillShort.assessment, { ordersExamined: rows.size, stillShortTotal: short.length, expectedToAllocateStillShort: stillShort.expectedToAllocateStillShort.length, [NOT_EXPECTED_TO_ALLOCATE_LABEL]: stillShort.notExpectedToAllocate.map((r) => `${r.externalOrderId}:${r.imsStatus}`), unclassified: stillShort.unclassified.length })
      },
      'real-pass-stamps': async () => {
        const { run, payload } = await driver('real-pass-stamps', 'import-real')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        const pass = asPass(payload)
        const stampBefore = need(payload.stampBefore, 'stampBefore')
        const stampAfter = need(payload.stampAfter, 'stampAfter')
        stampAfterRealPass = stampAfter
        const stamp = assessRealStamp({ before: stampBefore, after: stampAfter, stampedFlag: payload.stamped === true, outcome: pass.outcome })
        const failures = [...stamp.failures]
        // The real pass runs on top of the imported set: it must create no order.
        if (pass.imported !== 0) failures.push(`the real pass imported ${pass.imported} order(s) on top of an already imported set`)
        return { status: failures.length === 0 ? 'passed' : 'failed', reason: failures.length === 0 ? undefined : failures.join('; '), detail: { stampBefore, stampAfter, outcome: pass.outcome } }
      },
      'start-declines-after-stamp': async () => {
        const { run, payload } = await driver('start-declines-after-stamp', 'try-start')
        if (run.exitCode !== 0 || payload === null) return { status: 'failed', reason: `the driver did not report (exit ${run.exitCode}). ${outputTail(run)}` }
        const failures: string[] = []
        if (payload.threw !== null) failures.push(`the button's entry point threw after the stamp: ${tail(String(payload.threw), 200)} (it should return without scheduling anything)`)
        if (payload.progressAfter === 'running') failures.push('the button scheduled a pass although the stamp was set')
        if (payload.progressAfter !== payload.progressBefore) failures.push(`the progress row changed from ${payload.progressBefore} to ${payload.progressAfter}`)
        return { status: failures.length === 0 ? 'passed' : 'failed', reason: failures.length === 0 ? undefined : failures.join('; '), detail: { progressBefore: payload.progressBefore, progressAfter: payload.progressAfter } }
      },
      'read-only-proof': async () => {
        const run = await childIn('read-only-proof', 'npm', ['run', 'outbound:status', '--', '--json'])
        const held = assessOutboundStatus(run)
        let refusals: Record<string, number | null> = {}
        try {
          const lines = run.stdout.split('\n')
          const start = lines.findIndex((line) => line === '{')
          const end = lines.findIndex((line, index) => index > start && line === '}')
          const parsed = JSON.parse(lines.slice(start, end + 1).join('\n')) as { connectors: Array<{ connector: string; refusalsInWindow: number | null }> }
          refusals = Object.fromEntries(parsed.connectors.map((c) => [c.connector, c.refusalsInWindow]))
        } catch {
          refusals = { unreadable: null }
        }
        readOnly = assessReadOnly({
          requests: fake!.requests.map((r) => ({ method: r.method, path: r.path, modelled: r.modelled, status: r.status, authenticated: r.authenticated })),
          holdRefusals: refusals,
        })
        const failures = [...readOnly.assessment.failures, ...held.failures.map((f) => `outbound status after the import: ${f}`)]
        if (sideEffects !== null && sideEffects.emailOutbox !== 0) failures.push(`the import queued ${sideEffects.emailOutbox} email(s) (email_outbox must stay empty)`)
        return { status: failures.length === 0 ? 'passed' : 'failed', reason: failures.length === 0 ? undefined : failures.join('; '), detail: { totalRequests: readOnly.totalRequests, nonGet: readOnly.nonGet.length, unmodelled: readOnly.unmodelled.length, byRoute: readOnly.byRoute, holdRefusals: refusals } }
      },
      'invariant-preflight': async () => {
        const run = await childIn('invariant-preflight', 'npm', ['run', 'invariant-check:preflight'])
        const summary = run.stdout.split('\n').find((line) => line.startsWith('Invariant preflight summary:'))
        const ok = run.exitCode === 0
        return { status: ok ? 'passed' : 'failed', reason: ok ? undefined : `exit ${run.exitCode}. ${outputTail(run)}`, detail: { summary } }
      },
    }

    let prerequisiteFailed: string | null = null
    for (const definition of WOO_STEP_CATALOGUE) {
      if (!included(definition)) continue
      const skipWith = interrupted !== null
        ? `not run: interrupted by ${interrupted}`
        : prerequisiteFailed ? `not run: prerequisite step ${prerequisiteFailed} failed, so there is nothing to inspect` : null
      if (skipWith !== null) {
        results.push({ id: definition.id as unknown as StepResult['id'], item: 0, title: definition.title, required: true, status: 'skipped', reason: skipWith, detail: {}, durationMs: 0 })
        continue
      }
      const proceed = await runStep(definition, stepBodies[definition.id])
      if (!proceed) prerequisiteFailed = definition.id
    }
  } catch (error) {
    abortReason = redact(error instanceof Error ? error.message : String(error))
    notes.push(`The rehearsal aborted before or between steps: ${abortReason}`)
    log(`[woo-rehearsal] aborted: ${abortReason}`)
  } finally {
    for (const definition of WOO_STEP_CATALOGUE) {
      if (!included(definition) || results.some((result) => (result.id as string) === definition.id)) continue
      results.push({ id: definition.id as unknown as StepResult['id'], item: 0, title: definition.title, required: true, status: 'skipped', reason: `not run: ${abortReason ?? 'the rehearsal aborted'}`, detail: {}, durationMs: 0 })
    }
    try {
      if (fake) await fake.close()
    } catch (error) {
      notes.push(`closing the fake store failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      state.teardown = teardownRun(state)
    } catch (error) {
      state.teardown = { clusterStopped: false, postmasterPid: state.postmasterPid, envFileShredded: false, rootRemoved: !existsSync(root), orphanPids: [], errors: [`teardown threw: ${error instanceof Error ? error.message : String(error)}`] }
    }
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }

  const order = new Map(WOO_STEP_CATALOGUE.map((definition, index) => [definition.id as string, index]))
  results.sort((a, b) => order.get(a.id as string)! - order.get(b.id as string)!)

  const stampAfterRehearsal: StampFacts | null = firstPass ? firstPass.stampAfter : null
  const ordersByStatus: Record<string, number> = {}
  for (const o of storeFacts) ordersByStatus[o.status] = (ordersByStatus[o.status] ?? 0) + 1
  const importedFirst = firstPass
  const r9Final = r9
  const r4Final = r4
  const readOnlyFinal = readOnly
  const orderListRequests = fake ? fake.requests.filter((r) => r.path.endsWith('/orders') && r.status === 200).length : null
  const report = buildWooImportReport({
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    host: { node: process.version, postgresServer },
    cluster: { root, port, role: state.role, scramVerified, database: DATABASE },
    store: { kind: recording ? 'recorded-replay' : 'synthetic-fake', bind: fake ? fake.url : '(never started)', ordersTotal: storeFacts.length, ordersByStatus },
    statuses: { resolved: importedFirst?.statuses ?? [], decided: [...DECIDED_IMPORT_STATUSES], abandoned: [...ABANDONED_STATUSES] },
    tallies: {
      fetchedFromStore: fetchedFirstPass,
      importedFirstPass: importedFirst?.imported ?? null,
      skippedFirstPass: importedFirst?.skipped ?? null,
      errorsFirstPass: importedFirst?.errors.length ?? null,
      importedSecondPass: secondPass?.imported ?? null,
      ordersInIms: r9Final ? r9Final.importedCount : null,
      abandonedByStatus: storeFacts.filter((o) => !(DECIDED_IMPORT_STATUSES as readonly string[]).includes(o.status)).length,
    },
    r9: r9Final ? { expectedCount: r9Final.expectedCount, importedCount: r9Final.importedCount, missing: r9Final.missing, missingWithRetryRow: r9Final.missingWithRetryRow, maxValueDiffForeign: r9Final.maxValueDiffForeign, maxValueDiffBase: r9Final.maxValueDiffBase, maxComponentsDiff: r9Final.maxComponentsDiff, tolerance: R9_VALUE_TOLERANCE } : null,
    r4: r4Final ? { rowsChecked: r4Final.rowsChecked, rowsWithReservations: r4Final.rowsWithReservations, worstDiff: r4Final.worstDiff, tolerance: R4_QUANTITY_TOLERANCE, afterLanding: r4AfterLanding ? { rowsChecked: r4AfterLanding.rowsChecked, worstDiff: r4AfterLanding.worstDiff } : null } : null,
    orders: r9Final ? r9Final.rows : abortedRows,
    recorded: recording && recordedPoints ? { recordedAt: recording.recordedAt, method: recording.method, points: recordedPoints } : null,
    skippedWithReason: (r9Final ? r9Final.rows : []).filter((row) => row.outcome === 'not-imported').map((row) => ({ externalOrderId: row.externalOrderId, reason: row.reason ?? '' })),
    unallocatable,
    sideEffects,
    findings,
    stillShortAfterLanding: stillShort ? { ordersExamined: stillShort.ordersExamined, expectedToAllocate: stillShort.expectedToAllocateStillShort, notExpectedToAllocate: stillShort.notExpectedToAllocate, unclassified: stillShort.unclassified } : null,
    deployment,
    landing,
    stamp: { afterRehearsal: stampAfterRehearsal, afterRealPass: stampAfterRealPass },
    readOnly: readOnlyFinal ? { totalRequests: readOnlyFinal.totalRequests, byRoute: readOnlyFinal.byRoute, nonGetRequests: readOnlyFinal.nonGet.length, unmodelledRequests: readOnlyFinal.unmodelled.length, holdRefusals: readOnlyFinal.holdRefusals } : null,
    steps: results,
    teardown: state.teardown,
    notes: [...notes, ...(orderListRequests === null ? [] : [`The fake store answered ${orderListRequests} order-list request(s) with HTTP 200 over the whole run (two rehearsal passes and one real pass).`])],
    interrupted: interrupted as string | null,
  })

  // ---- Publication: identical discipline to the fresh-install rehearsal. ----
  const outDir = path.join(reportDir, runId)
  const json = path.join(outDir, 'woo-import-report.json')
  const markdown = path.join(outDir, 'woo-import-report.md')
  const write = writeExclusive
  let outDirCreated = false
  let outDirId: FileIdentity | null = null
  const created: string[] = []
  const assertDirectories = (): void => {
    for (const [dir, id] of [[reportDir, reportDirId], [outDir, outDirId]] as const) {
      if (id === null) continue
      const now = lstatSync(dir)
      if (now.isSymbolicLink() || now.dev !== id.dev || now.ino !== id.ino) throw new DirectoryReplacedError(`${dir} is no longer the directory that was validated (device/inode changed)`)
    }
  }
  const publish = (toPublish: WooImportReport): void => {
    const suffix = randomBytes(6).toString('hex')
    const tmpJson = path.join(outDir, `.woo-import-report.json.${suffix}.tmp`)
    const tmpMarkdown = path.join(outDir, `.woo-import-report.md.${suffix}.tmp`)
    try {
      assertDirectories()
      const markdownText = renderWooImportMarkdown(toPublish)
      const record = { ...toPublish, companionMarkdownSha256: createHash('sha256').update(markdownText).digest('hex') }
      created.push(tmpMarkdown)
      write(tmpMarkdown, markdownText)
      created.push(tmpJson)
      write(tmpJson, `${JSON.stringify(record, null, 2)}\n`)
      assertDirectories()
      created.push(markdown)
      renameSync(tmpMarkdown, markdown)
      assertDirectories()
      created.push(json)
      renameSync(tmpJson, json)
      fsyncDirectory(outDir)
      assertDirectories()
    } catch (error) {
      if (!(error instanceof DirectoryReplacedError)) for (const file of created.splice(0)) rmSync(file, { force: true })
      throw error
    }
  }
  hooks.beforePublish?.(outDir)
  try {
    assertDirectories()
    mkdirSync(outDir, { mode: 0o700 })
    outDirCreated = true
    const outInfo = lstatSync(outDir)
    outDirId = { dev: outInfo.dev, ino: outInfo.ino }
    publish(report)
  } catch (error) {
    const reportWriteError = error instanceof Error ? error.message : String(error)
    const exitCode = report.exitCode === WOO_IMPORT_EXIT.OK ? WOO_IMPORT_EXIT.RED : report.exitCode
    const amended: WooImportReport = { ...report, verdict: 'RED', exitCode, notes: [...report.notes, `The report could not be written (${reportWriteError}); this copy is the only record.`] }
    if (!outDirCreated) return { exitCode, report: amended, runRoot: root, reportWriteError }
    try {
      publish(amended)
      return { exitCode, report: amended, reportPaths: { json, markdown }, runRoot: root, reportWriteError }
    } catch {
      return { exitCode, report: amended, runRoot: root, reportWriteError }
    }
  }
  return { exitCode: report.exitCode, report, reportPaths: { json, markdown }, runRoot: root }
}

// ---------------------------------------------------------------------------------------------
// Command line.
// ---------------------------------------------------------------------------------------------

export const WOO_IMPORT_USAGE = `Usage: npm run rehearse:woo-import -- [--root <dir>] [--report-dir <dir>] [--check-deployment-statuses <env file>] [--recorded <recording.json> [--accounting xero] [--tax-map <file>] [--vat-settings <file>]]

  --recorded <file>   REPLAY a recording of the real store (made read-only by npm run record:woo-store, personal data already
                      replaced) instead of the synthetic fixtures. The report then answers the points the synthetic run left
                      UNVERIFIED, with counts only. The file must be mode 600 and outside the repository.
  --accounting xero   with --recorded: switch that connector on in the throwaway database (a setting; nothing is sent) to
                      see what the import queues.
  --tax-map <file>    with --recorded: the WooCommerce tax-rate mappings the deployment will hold, as JSON
                      {"<rate id>": {"name": "<IMS rate>", "ratePct": 20, "accountingTaxType": "...",
                      "reportingCategory": "...", "schemePostingTaxType": "...", "reverseCharge": false}}. Without them a
                      recorded store's tax rates are substituted and the run is RED. A field left out that the
                      held/queued verdict could depend on is listed in the report's findings.
  --vat-settings <file>  with --accounting xero: the deployment's EU VAT settings, as JSON with no secret in it:
                      {"salesAccount": "...", "shippingAccount": "...", "iossAccount": "...", "ddpAccount": "...", "xeroTaxRates": [{"taxType": "...", "ratePct": 0}],
                      optional "discountAccount", "regimeMode", "feeAccount", "roundingAccount", "giftCardFlagCutIn",
                      "reverseChargeSalesTaxType"}. Without them every IOSS / DDP order is held.

  --check-deployment-statuses <env file>  a mode-600 file holding DATABASE_URL=... of the DEPLOYMENT to check. Its
                      wc_sync_order_statuses is READ (one read-only transaction, nothing written) and judged against the
                      owner decision. Without it the report says NOT CHECKED; it is never a pass.

Exit codes:
${Object.entries(WOO_IMPORT_EXIT_MEANING).map(([code, meaning]) => `  ${code}  ${meaning}`).join('\n')}
`

/**
 * A DEPLOYMENT's actual `wc_sync_order_statuses`, read in ONE read-only transaction (null when the row is
 * absent). Reads one settings row and writes nothing; the URL is never logged.
 */
export async function readDeploymentStatusSetting(databaseUrl: string): Promise<string | null> {
  // THE SCHEMA IS THE APPLICATION'S, resolved by the application's own helper (lib/db/database-url-schema.mjs):
  // `?schema=` and the libpq `search_path` spelling, a conflict between them refused, no schema named meaning
  // `public`. pg itself ignores `?schema=`, so the connection is pinned to that schema through the same
  // `options=-c search_path=` the application's pool sends, AND the query is schema-qualified, so the row can
  // only come from exactly that schema. Anything that cannot be resolved or pinned THROWS: the step is then RED,
  // never a pass.
  const schema = databaseUrlSchema(databaseUrl)
  if (schema === null || schema === '') throw new Error('the deployment DATABASE_URL could not be parsed, so its schema cannot be resolved')
  const config = pgConnectionConfig(databaseUrl)
  if (config.onConnect) throw new Error('the deployment DATABASE_URL needs a startup-option backend guard (a non-ASCII schema or option), which this read-only check does not support; check the setting by hand')
  const pinnedUrl = new URL(config.connectionString)
  if (config.options) pinnedUrl.searchParams.set('options', config.options)
  pinnedUrl.searchParams.delete('schema')
  const quoted = `"${schema.replace(/"/g, '""')}"`
  return withClient(pinnedUrl.toString(), async (client) => {
    await client.query('begin read only')
    try {
      const found = await client.query<{ present: string | null }>('select to_regclass($1)::text as present', [`${quoted}.settings`])
      if (found.rows[0]?.present == null) throw new Error(`the deployment schema ${schema} has no settings table, so its status selection cannot be read`)
      const result = await client.query<{ value: string }>(`select value from ${quoted}.settings where key = $1`, ['wc_sync_order_statuses'])
      return result.rows[0]?.value ?? null
    } finally {
      await client.query('rollback')
    }
  })
}

export function parseWooImportArgs(argv: readonly string[]): { root?: string; reportDir?: string; checkDeploymentStatuses?: string; recorded?: string; accounting?: 'xero'; taxMap?: string; vatSettings?: string; help: boolean } | { error: string } {
  const out: { root?: string; reportDir?: string; checkDeploymentStatuses?: string; recorded?: string; accounting?: 'xero'; taxMap?: string; vatSettings?: string; help: boolean } = { help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--root' || arg === '--report-dir' || arg === '--check-deployment-statuses' || arg === '--recorded' || arg === '--accounting' || arg === '--tax-map' || arg === '--vat-settings') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) return { error: `${arg} needs a value` }
      if (arg === '--root') out.root = value
      else if (arg === '--report-dir') out.reportDir = value
      else if (arg === '--recorded') out.recorded = value
      else if (arg === '--tax-map') out.taxMap = value
      else if (arg === '--vat-settings') out.vatSettings = value
      else if (arg === '--accounting') {
        if (value !== 'xero') return { error: '--accounting supports only xero' }
        out.accounting = 'xero'
      } else out.checkDeploymentStatuses = value
      i += 1
    } else return { error: `unknown argument ${arg}` }
  }
  return out
}

async function main(): Promise<number> {
  const parsed = parseWooImportArgs(process.argv.slice(2))
  if ('error' in parsed) {
    console.error(`${parsed.error}\n\n${WOO_IMPORT_USAGE}`)
    return WOO_IMPORT_EXIT.REFUSED
  }
  if (parsed.help) {
    console.log(WOO_IMPORT_USAGE)
    return WOO_IMPORT_EXIT.OK
  }
  let deploymentStatuses: WooRehearsalOptions['deploymentStatuses']
  if (parsed.checkDeploymentStatuses !== undefined) {
    const file = path.resolve(parsed.checkDeploymentStatuses)
    let url: string | undefined
    try {
      const info = statSync(file)
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('it must be a regular file readable by this account only (mode 600)')
      url = parseEnvFile(file).DATABASE_URL
      if (!url) throw new Error('it has no DATABASE_URL line')
    } catch (error) {
      console.error(`Refused: --check-deployment-statuses ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return WOO_IMPORT_EXIT.REFUSED
    }
    deploymentStatuses = { read: () => readDeploymentStatusSetting(url!) }
  }
  let recording: WooRecording | undefined
  if (parsed.recorded !== undefined) {
    const file = path.resolve(parsed.recorded)
    try {
      const info = statSync(file)
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('it must be a regular file readable by this account only (mode 600)')
      const rel = path.relative(REPO_ROOT, file)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('a recording of the real store must stay outside the repository checkout')
      recording = validateRecording(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      console.error(`Refused: --recorded ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return WOO_IMPORT_EXIT.REFUSED
    }
  }
  if (parsed.accounting && !recording) {
    console.error('Refused: --accounting needs --recorded')
    return WOO_IMPORT_EXIT.REFUSED
  }
  let taxMap: TaxMapEntry[] | undefined
  if (parsed.taxMap !== undefined) {
    if (!recording) {
      console.error('Refused: --tax-map needs --recorded')
      return WOO_IMPORT_EXIT.REFUSED
    }
    try {
      taxMap = parseTaxMap(JSON.parse(readFileSync(path.resolve(parsed.taxMap), 'utf8')), recording.taxRates)
    } catch (error) {
      console.error(`Refused: --tax-map ${parsed.taxMap}: ${error instanceof Error ? error.message : String(error)}`)
      return WOO_IMPORT_EXIT.REFUSED
    }
  }
  let vatSettings: WooVatSettings | undefined
  if (parsed.vatSettings !== undefined) {
    if (!recording || !parsed.accounting) {
      console.error('Refused: --vat-settings needs --recorded and --accounting xero')
      return WOO_IMPORT_EXIT.REFUSED
    }
    let json: unknown
    try {
      json = JSON.parse(readFileSync(path.resolve(parsed.vatSettings), 'utf8'))
    } catch {
      // The parser's own message quotes the text it choked on, which in a file given by mistake could be a credential.
      console.error(`Refused: --vat-settings ${parsed.vatSettings}: it cannot be read as JSON`)
      return WOO_IMPORT_EXIT.REFUSED
    }
    try {
      vatSettings = parseWooVatSettings(json)
    } catch (error) {
      console.error(`Refused: --vat-settings ${parsed.vatSettings}: ${error instanceof Error ? error.message : String(error)}`)
      return WOO_IMPORT_EXIT.REFUSED
    }
  }
  const outcome = await runWooImportRehearsal({ parentDir: parsed.root, reportDir: parsed.reportDir, deploymentStatuses, recording, accounting: parsed.accounting, taxMap, vatSettings })
  if (outcome.report === null) {
    console.error(`Refused: ${outcome.refusal}`)
    return outcome.exitCode
  }
  console.log(renderWooImportMarkdown(outcome.report))
  if (outcome.reportPaths) {
    console.log(`Report: ${outcome.reportPaths.json}`)
    console.log(`Report: ${outcome.reportPaths.markdown}`)
  } else {
    console.error(`The report could not be written (${outcome.reportWriteError}); it is printed above.`)
  }
  return outcome.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
      process.exitCode = WOO_IMPORT_EXIT.RED
    },
  )
}

// The three SKUs are re-exported so a test can name the same products the fixtures do.
export { SKU_STOCKED, SKU_UNSTOCKED, SKU_PLENTY }
