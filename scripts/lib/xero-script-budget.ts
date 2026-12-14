/**
 * THE SHARED XERO CALL COUNT, FOR THE OPERATOR SCRIPTS THAT TALK TO XERO WITH A TOKEN OF THEIR OWN
 * (`audit-xero-live-e2e-footprint`, `remove-xero-live-e2e-footprint`, `audit-xero-live-contamination`).
 *
 * Xero allows 1,000 requests per organisation per rolling 24 hours and the services stop at 950 by the shared count (`xero_api_call_budget`,
 * `XERO_DAY_CALL_BUDGET`). A script that sends requests outside that count can push Xero past 1,000. These scripts therefore reserve their
 * ceiling (`--max-calls`) from the shared count BEFORE the first request, exactly as `reconcile:pack --vendor-reads-only` does
 * (`lib/reconciliation-pack/xero-run-budget.ts`): they refuse, sending nothing, when that many slots are not left, when `DATABASE_URL` is not
 * set, or when the count cannot be read. Every request then asks `beforeRequest()` first (which also moves the held remainder into the current
 * hour), and `finish()` gives back what was not sent.
 */

import pg from 'pg'
import { pgConnectionConfig } from '../../lib/db/database-url-schema.mjs'
import { createXeroRunBudget } from '../../lib/reconciliation-pack/xero-run-budget.ts'

export type ScriptXeroBudget = {
  /** Call before EVERY request to Xero. Throws (so nothing is sent) when the reservation is spent or the hold cannot be moved. */
  beforeRequest(): Promise<void>
  /** Give back the slots that were not sent. Never throws. */
  finish(): Promise<void>
}

async function open() {
  const client = new pg.Client({ ...pgConnectionConfig(process.env.DATABASE_URL), connectionTimeoutMillis: 10_000, application_name: 'xero-operator-script' })
  await client.connect()
  return { client: client as unknown as pg.Client & { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }, close: () => client.end() }
}

/** Reserve `maxCalls` from the shared Xero count for `tenantId`, or throw the plain refusal (nothing sent). */
export async function reserveScriptXeroBudget(tenantId: string, maxCalls: number): Promise<ScriptXeroBudget> {
  if (!Number.isInteger(maxCalls) || maxCalls < 1) throw new Error(`Refused: --max-calls must be a whole number of at least 1 (got ${maxCalls}). No Xero request was made.`)
  if (!process.env.DATABASE_URL) throw new Error('Refused: DATABASE_URL is not set, so the shared Xero daily call count cannot be reserved from. No Xero request was made.')
  const budget = createXeroRunBudget(maxCalls, { open })
  let refusal: string | null
  try {
    const connection = await open()
    try { refusal = await budget.reserve(connection.client, tenantId) } finally { await connection.close().catch(() => undefined) }
  } catch {
    refusal = `Refused: the shared Xero daily call count could not be reached, so the room for this script's ${maxCalls} calls is unknown. No Xero request was made.`
  }
  if (refusal !== null) throw new Error(`${refusal} (lower --max-calls to fit, or run when the count has room)`)
  const gate = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  return {
    async beforeRequest() {
      const r = await gate.get('Organisation', {})
      if (!r.ok) throw new Error('Refused: the shared Xero call reservation is spent or could not be moved into the current hour. Nothing more was sent.')
    },
    finish: () => budget.releaseUnused(open),
  }
}
