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
 * then exit non-zero (130, 143, 129 or 1). A second signal while that is in progress exits at once. SIGKILL cannot be caught: its reservation
 * stays counted until its hour leaves the window (about 25 hours); to give it back by hand run, on the database named in the start-up line:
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

/** Reserve `maxCalls` from the shared Xero count for `tenantId`, or throw the plain refusal (nothing sent). */
export async function reserveScriptXeroBudget(tenantId: string, maxCalls: number, options: ScriptBudgetOptions = {}): Promise<ScriptXeroBudget> {
  const log = options.log ?? ((line: string) => console.log(line))
  if (!Number.isInteger(maxCalls) || maxCalls < 1) throw new Error(`Refused: --max-calls must be a whole number of at least 1 (got ${maxCalls}). No Xero request was made.`)
  if (options.open === undefined && !process.env.DATABASE_URL) throw new Error('Refused: DATABASE_URL is not set, so the shared Xero daily call count cannot be reserved from. No Xero request was made.')
  const open = options.open ?? openOnDatabaseUrl
  const limit = options.limit ?? xeroDayCallBudget()
  const limitSource = options.limit !== undefined || process.env[XERO_SHARED_DAY_BUDGET_ENV] ? 'from the environment' : `default; ${XERO_SHARED_DAY_BUDGET_ENV} is not set in this shell`
  log(`Shared Xero call count: reserving ${maxCalls} calls in database ${options.open === undefined ? describeDatabaseTarget(process.env.DATABASE_URL) : '(injected)'} against a day budget of ${limit} (${limitSource}). It must be the database and budget the services use.`)
  const budget = createXeroRunBudget(maxCalls, { open, limit })
  let refusal: string | null
  try {
    const connection = await open()
    try { refusal = await budget.reserve(connection.client, tenantId) } finally { await connection.close().catch(() => undefined) }
  } catch {
    refusal = `Refused: the shared Xero daily call count could not be reached, so the room for this script's ${maxCalls} calls is unknown. No Xero request was made.`
  }
  if (refusal !== null) throw new Error(`${refusal} (lower --max-calls to fit, or run when the count has room)`)
  const gate = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  let sent = 0
  let finishing: Promise<void> | null = null
  const finish = (): Promise<void> => {
    finishing ??= budget.releaseUnused(open).catch(() => undefined)
    return finishing
  }
  const handle: ScriptXeroBudget = {
    async beforeRequest() {
      const r = await gate.get('Organisation', {})
      if (!r.ok) throw new Error('Refused: the shared Xero call reservation is spent or could not be moved into the current hour. Nothing more was sent.')
      sent += 1
    },
    remaining: () => maxCalls - sent,
    finish,
  }
  if (options.handleInterrupts !== false) installInterruptHandlers(finish)
  return handle
}

let installed = false
function installInterruptHandlers(finish: () => Promise<void>): void {
  if (installed) return
  installed = true
  let exiting = false
  const bail = (code: number, why: string) => {
    if (exiting) { process.exit(code) } // a second signal while giving back: stop now
    exiting = true
    console.error(`\n${why}: giving back the unused part of the Xero reservation before exiting.`)
    const timer = setTimeout(() => process.exit(code), 15_000)
    timer.unref()
    void finish().finally(() => process.exit(code))
  }
  process.on('SIGINT', () => bail(130, 'Interrupted (SIGINT)'))
  process.on('SIGTERM', () => bail(143, 'Terminated (SIGTERM)'))
  process.on('SIGHUP', () => bail(129, 'Hung up (SIGHUP)'))
  process.on('uncaughtException', (e) => { console.error(`\nUncaught exception: ${e instanceof Error ? e.message : String(e)}`); bail(1, 'Failed') })
  process.on('unhandledRejection', (e) => { console.error(`\nUnhandled rejection: ${e instanceof Error ? e.message : String(e)}`); bail(1, 'Failed') })
}
