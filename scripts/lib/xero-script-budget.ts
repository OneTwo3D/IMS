/**
 * THE SHARED XERO CALL COUNT, FOR THE OPERATOR SCRIPTS THAT TALK TO XERO WITH A TOKEN OF THEIR OWN
 * (`audit-xero-live-e2e-footprint`, `remove-xero-live-e2e-footprint`, `audit-xero-live-contamination`).
 *
 * Xero allows 1,000 requests per organisation per rolling 24 hours and the services stop at 950 by the shared count (`xero_api_call_budget`,
 * `XERO_DAY_CALL_BUDGET`). A script that sends requests outside that count can push Xero past 1,000. These scripts therefore reserve their
 * ceiling (`--max-calls`) from the shared count BEFORE the first request, exactly as `reconcile:pack --vendor-reads-only` does
 * (`lib/reconciliation-pack/xero-run-budget.ts`): they refuse, sending nothing, when that many slots are not left, when `DATABASE_URL` is not
 * set, or when the count cannot be read. Every request then asks `beforeRequest()` first, right before it is sent (which also moves the held
 * remainder into the current hour), and `finish()` gives back what was not sent.
 *
 * AN INTERRUPTED RUN GIVES BACK TOO: SIGINT, SIGTERM and SIGHUP, an uncaught exception and an unhandled rejection each run `finish()` once and
 * then exit non-zero (130, 143, 129 or 1; a script's own failure handler exits with the signal's code when an interrupt is in progress). The handlers are installed before the reservation is made. A second signal while that is in progress,
 * or the 15 s limit, exits at once and prints a warning with the by-hand SQL filled in. Once the give-back has started `beforeRequest()` throws, so
 * nothing more is sent. SIGKILL cannot be caught: its reservation stays counted until its hour leaves the window (about 25 hours); to give it back
 * by hand run, on the database named in the start-up line:
 *   UPDATE xero_api_call_budget SET used = GREATEST(used - <n>, 0) WHERE tenant_id = '<tenant>' AND bucket_start = '<bucket>';
 */

import pg from 'pg'
import { pgConnectionConfig } from '../../lib/db/database-url-schema.mjs'
import { XERO_SHARED_DAY_BUDGET_ENV, xeroDayCallBudget, type SharedBudgetConnection } from '../../lib/connectors/xero/shared-call-budget.ts'
import { createXeroRunBudget } from '../../lib/reconciliation-pack/xero-run-budget.ts'

export type ScriptXeroBudget = {
  /** Call before EVERY request to Xero, right before it is sent. Throws (so nothing is sent) when the reservation is spent or the hold cannot be moved. */
  beforeRequest(): Promise<void>
  /** Slots reserved and not yet sent. */
  remaining(): number
  /** Give back the slots that were not sent. Runs once; never throws. */
  finish(): Promise<void>
}

export type ScriptBudgetOptions = {
  /** Opens a connection of its own (a test passes a double). Default: a plain `pg` client on DATABASE_URL. */
  open?: () => Promise<{ client: SharedBudgetConnection; close: () => Promise<void> }>
  log?: (line: string) => void
  /** Install the interrupt handlers (default true). */
  handleInterrupts?: boolean
  limit?: number
  /** The clock that decides when to move the hold into the next hour (default: the real clock; a test pins it). */
  now?: () => Date
}

async function openOnDatabaseUrl() {
  const client = new pg.Client({ ...pgConnectionConfig(process.env.DATABASE_URL), connectionTimeoutMillis: 10_000, application_name: 'xero-operator-script' })
  await client.connect()
  return { client: client as unknown as SharedBudgetConnection, close: () => client.end() }
}

/** "host:port/dbname" of DATABASE_URL: never the user, password or query. */
export function describeDatabaseTarget(url: string | undefined): string {
  if (!url) return '(DATABASE_URL not set)'
  try {
    const u = new URL(url)
    return `${u.hostname || '(socket)'}${u.port ? `:${u.port}` : ''}/${decodeURIComponent(u.pathname.replace(/^\//, '')) || '(default)'}`
  } catch { return '(DATABASE_URL could not be read as a URL)' }
}

/** What the interrupt handlers act on. Filled in step by step, so they cope with "nothing reserved yet" and "reserve in flight". */
const shared: { pending: Promise<unknown> | null; finish: (() => Promise<void>) | null; warn: (() => void) | null; stopping: boolean } = { pending: null, finish: null, warn: null, stopping: false }

/** Reserve `maxCalls` from the shared Xero count for `tenantId`, or throw the plain refusal (nothing sent). */
export async function reserveScriptXeroBudget(tenantId: string, maxCalls: number, options: ScriptBudgetOptions = {}): Promise<ScriptXeroBudget> {
  const log = options.log ?? ((line: string) => console.log(line))
  if (!Number.isInteger(maxCalls) || maxCalls < 1) throw new Error(`Refused: --max-calls must be a whole number of at least 1 (got ${maxCalls}). No Xero request was made.`)
  if (options.open === undefined && !process.env.DATABASE_URL) throw new Error('Refused: DATABASE_URL is not set, so the shared Xero daily call count cannot be reserved from. No Xero request was made.')
  const open = options.open ?? openOnDatabaseUrl
  const limit = options.limit ?? xeroDayCallBudget()
  const limitSource = options.limit !== undefined || process.env[XERO_SHARED_DAY_BUDGET_ENV] ? 'from the environment' : `default; ${XERO_SHARED_DAY_BUDGET_ENV} is not set in this shell`
  log(`Shared Xero call count: reserving ${maxCalls} calls in database ${options.open === undefined ? describeDatabaseTarget(process.env.DATABASE_URL) : '(injected)'} against a day budget of ${limit} (${limitSource}). It must be the database and budget the services use.`)
  // Reporting only: the bucket the hold sits in and its `used`, so an operator has a number to look at later. Never throws, never blocks a request.
  const logHold = (bucketStart: string, tenant: string, heldCount: number) => {
    void (async () => {
      try {
        const c = await open()
        try {
          const rows = await c.client.query(`SELECT "used" FROM "xero_api_call_budget" WHERE "tenant_id" = $1 AND "bucket_start" = $2`, [tenant, bucketStart])
          log(`Xero reservation held in bucket ${bucketStart}: used = ${String(rows.rows[0]?.used)} in that bucket right after this run reserved or moved ${heldCount} calls into it (other processes keep adding to it).`)
        } finally { await c.close().catch(() => undefined) }
      } catch { /* reporting only */ }
    })()
  }
  const budget = createXeroRunBudget(maxCalls, { open, limit, onHold: logHold, ...(options.now ? { now: options.now } : {}) })
  let stopped = false
  let confirmed = false
  let finishing: Promise<void> | null = null
  const warn = () => {
    if (confirmed) return
    const r = budget.releasing()
    console.error(r !== null
      ? `WARNING: the unused part of the Xero reservation may NOT have been given back (the release may have committed without the reply being read). If unsure, do NOT run the UPDATE: an over-count only blocks calls until the hour leaves the window (about 25 hours), but running it after a committed release gives the slots back twice. To look (read only; compare with the LAST "held in bucket" line printed for this bucket (a move into a new hour prints a new line), remembering other processes keep adding to it): SELECT used FROM xero_api_call_budget WHERE tenant_id = '${r.tenantId}' AND bucket_start = '${r.bucketStart}'; Only if you are sure it was not given back: UPDATE xero_api_call_budget SET used = GREATEST(used - ${r.count}, 0) WHERE tenant_id = '${r.tenantId}' AND bucket_start = '${r.bucketStart}';`
      : `WARNING: a reservation of up to ${maxCalls} Xero calls for tenant ${tenantId} may still be counted (not given back). Find its bucket with: SELECT bucket_start, used FROM xero_api_call_budget WHERE tenant_id = '${tenantId}' ORDER BY bucket_start DESC LIMIT 3; and lower the newest by the calls that were not sent.`)
  }
  const finish = (): Promise<void> => {
    stopped = true // set first: nothing more is sent once the give-back has started
    finishing ??= budget.releaseUnused(open).then(
      (report) => {
        if (report === null) { confirmed = true; return }
        confirmed = report.ok
        if (report.ok) console.error(`Gave back ${report.count} unused Xero calls (bucket ${report.bucketStart}).`)
        else warn()
      },
      () => { warn() },
    )
    return finishing
  }
  if (options.handleInterrupts !== false) installInterruptHandlers()
  const reserving = (async () => {
    let refusal: string | null
    try {
      const connection = await open()
      try { refusal = await budget.reserve(connection.client, tenantId) } finally { await connection.close().catch(() => undefined) }
    } catch {
      refusal = `Refused: the shared Xero daily call count could not be reached, so the room for this script's ${maxCalls} calls is unknown. No Xero request was made.`
    }
    return refusal
  })()
  shared.pending = reserving
  const refusal = await reserving
  shared.pending = null
  if (refusal !== null) throw new Error(`${refusal} (lower --max-calls to fit, or run when the count has room)`)
  const gate = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  let sent = 0
  shared.finish = finish
  shared.warn = warn
  return {
    async beforeRequest() {
      if (stopped || shared.stopping) throw new Error('Refused: the run is stopping and the Xero reservation is being given back. Nothing more is sent.')
      const r = await gate.get('Organisation', {})
      if (!r.ok) throw new Error('Refused: the shared Xero call reservation is spent or could not be moved into the current hour. Nothing more was sent.')
      if (stopped || shared.stopping) throw new Error('Refused: the run is stopping and the Xero reservation is being given back. Nothing more is sent.')
      sent += 1
    },
    remaining: () => maxCalls - sent,
    finish,
  }
}

let installed = false
let interruptExitCode: number | null = null
/** The exit code an interrupt in progress will use (130, 143, 129 or 1), or null when none is. A script's own failure handler uses it so it does not exit 1 over a signal. */
export function interruptInProgressExitCode(): number | null { return interruptExitCode }
function installInterruptHandlers(): void {
  if (installed) return
  installed = true
  let exiting = false
  const bail = (code: number, why: string, isSignal: boolean) => {
    if (exiting) {
      // a second SIGNAL while giving back: stop now, and say what may still be held. A follow-on error from the run being stopped is only noise.
      if (isSignal) { shared.warn?.(); process.exit(code) }
      return
    }
    exiting = true
    interruptExitCode = code
    shared.stopping = true
    console.error(`\n${why}: giving back the unused part of the Xero reservation before exiting.`)
    const timer = setTimeout(() => { shared.warn?.(); process.exit(code) }, 15_000)
    timer.unref()
    // A reservation still being made is waited for (it may commit), then given back.
    void (shared.pending ?? Promise.resolve()).catch(() => undefined).then(() => shared.finish?.()).finally(() => process.exit(code))
  }
  process.on('SIGINT', () => bail(130, 'Interrupted (SIGINT)', true))
  process.on('SIGTERM', () => bail(143, 'Terminated (SIGTERM)', true))
  process.on('SIGHUP', () => bail(129, 'Hung up (SIGHUP)', true))
  process.on('uncaughtException', (e) => { console.error(`\nUncaught exception: ${e instanceof Error ? e.message : String(e)}`); bail(1, 'Failed', false) })
  process.on('unhandledRejection', (e) => { console.error(`\nUnhandled rejection: ${e instanceof Error ? e.message : String(e)}`); bail(1, 'Failed', false) })
}
