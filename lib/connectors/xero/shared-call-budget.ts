/**
 * THE XERO DAY BUDGET, SHARED BY EVERY IMS PROCESS.
 *
 * The transport's own counter (api.ts `dayBuckets`) lives in one process's memory. Production deploys blue/green, so for a while two processes
 * serve the same organisation, and a CLI or cron process can be a third: each believed it had the whole 950 calls, so together they could pass
 * Xero's 1,000 per rolling 24 hours. This module is the budget they share. It is spent in Postgres, BEFORE each HTTP attempt (a retry is an
 * attempt like any other), so the total across processes cannot pass the limit.
 *
 * THE WINDOW IS XERO'S: a ROLLING 24 HOURS, not a UTC calendar day. A fixed UTC-day counter would let 950 calls through at 23:59 and 950 more at
 * 00:01, 1,900 inside two minutes, which Xero would refuse. Spend is therefore kept per UTC HOUR (table `xero_api_call_budget`) and read as the sum of
 * the hours that still overlap the last 24 hours. An hour overlaps the window until it is 25 hours old, so the count can include up to one hour more
 * history than Xero's does: it errs towards refusing (never towards sending), and a refused row is deferred, not failed.
 *
 * THE MINUTE LIMIT (55 of Xero's 60) STAYS PROCESS-LOCAL, on purpose. Going over it costs a 429 with a Retry-After of seconds, which the transport
 * already sleeps out and retries; it is not an outage and not a lasting block, unlike the daily limit, whose 429 asks for hours. Two processes
 * overlapping can use up to 110 in a minute at worst and are answered by Xero's own 429 handling. A shared minute counter would put a database
 * round trip's contention on every call to protect against a recoverable event.
 *
 * ATOMICITY. The sum and the increment must be one decision, so they run in one transaction under a per-organisation advisory lock
 * (`pg_advisory_xact_lock`), taken first: a second process's reservation waits for the first to commit, then reads its spend. A single
 * `INSERT ... ON CONFLICT` cannot do this, because the cap is over a sum of several rows. The lock is per organisation, so organisations do not
 * wait for each other.
 *
 * THE LIMIT is read from the environment by each process; every process (both slots, CLI, cron) must carry the SAME `XERO_DAY_CALL_BUDGET`, because each compares the one shared sum with its own value. A process with a larger value keeps spending after the others stop. docs/installation.md says so next to the variable.
 *
 * TIME comes from the database (`now()`), not from the calling process, so processes with skewed clocks still agree on the window.
 */

import { XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'

/** What was spent against Xero's 1,000 per organisation per rolling 24 hours, less a reserve for Xeroom and anything else on the organisation. */
export const XERO_SHARED_DAY_BUDGET_DEFAULT = 950
/** Raise only for a Xero plan with a larger cap (5,000 on larger plans); the ceiling stops a typo from disabling the guard. */
export const XERO_SHARED_DAY_BUDGET_MAX = 100_000
export const XERO_SHARED_DAY_BUDGET_ENV = 'XERO_DAY_CALL_BUDGET'

/** Hour buckets older than this are deleted by the data-retention job; far past the 25 hours the window can still read. */
export const XERO_SHARED_BUDGET_RETENTION_HOURS = 72
/** The longest a refused call is told to wait: the rolling day plus the hour of bucket granularity. */
export const XERO_SHARED_BUDGET_MAX_WAIT_MS = 25 * 3_600_000

/** The configured day budget: `XERO_DAY_CALL_BUDGET` when it is a whole number from 1 to 100,000, otherwise 950. Read per call so a test can set it. */
export function xeroDayCallBudget(value: string | undefined = process.env[XERO_SHARED_DAY_BUDGET_ENV]): number {
  if (value === undefined || value.trim() === '') return XERO_SHARED_DAY_BUDGET_DEFAULT
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > XERO_SHARED_DAY_BUDGET_MAX) return XERO_SHARED_DAY_BUDGET_DEFAULT
  return parsed
}

type TxClient = {
  $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>
  $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>
}
/** Any Prisma client (or a double): the reservation needs only an interactive transaction and raw SQL. */
export type SharedBudgetClient = {
  $transaction: <T>(fn: (tx: TxClient) => Promise<T>, options?: { maxWait?: number; timeout?: number }) => Promise<T>
}

/** The exact hour bucket a reservation was written to, as ISO text (UTC, microsecond precision), so a release gives back THAT row. */
export type SharedBudgetSlot = { bucketStart: string }

/** A statement waiting longer than this for the per-organisation lock fails (quickly and visibly) instead of hanging on a stuck holder. */
export const XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS = 5_000

export type SharedBudgetResult =
  | { ok: true; used: number; limit: number; slot: SharedBudgetSlot }
  | { ok: false; used: number; limit: number; waitMs: number }

/** The typed refusal for a caller that prefers an exception to the result of `reserveSharedXeroCall`; carries the same facts. */
export class XeroSharedDayBudgetExhaustedError extends Error {
  readonly code = 'XERO_SHARED_DAY_BUDGET_EXHAUSTED'
  constructor(readonly tenantId: string, readonly used: number, readonly limit: number, readonly waitMs: number) {
    super(`Xero day budget exhausted for organisation ${tenantId}: ${used} of ${limit} calls spent across all IMS processes in the rolling 24 hours`)
    this.name = 'XeroSharedDayBudgetExhaustedError'
  }
}

async function defaultClient(): Promise<SharedBudgetClient> {
  const { db } = await import('@/lib/db')
  return db as unknown as SharedBudgetClient
}

/**
 * Spend ONE call from the organisation's shared rolling-day budget, atomically. `ok: true` means the call may now be sent (the slot is taken);
 * `ok: false` means the shared budget is spent and NOTHING was recorded. Throws if the database cannot be reached: the caller must treat that as
 * "not sent" and refuse, never as permission.
 */
export async function reserveSharedXeroCall(
  tenantId: string,
  options: { client?: SharedBudgetClient; limit?: number } = {},
): Promise<SharedBudgetResult> {
  const limit = options.limit ?? xeroDayCallBudget()
  const client = options.client ?? await defaultClient()
  return client.$transaction(async (tx) => {
    // `set_config(..., true)` is `SET LOCAL` (this transaction only). A waiter behind a stuck holder fails after this long (error 55P03)
    // rather than hanging up to the transaction timeout; the caller treats that as "budget unavailable", never as permission.
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS}ms`}, true)`
    // First lock statement, so every later one in this transaction sees what the previous holder committed (READ COMMITTED takes a new snapshot per statement).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE}::int4, hashtext(${tenantId}))`
    const rows = await tx.$queryRaw<Array<{ used: number; wait_ms: number | null }>>`
      SELECT COALESCE(SUM("used"), 0)::int AS used,
             (EXTRACT(EPOCH FROM (MIN("bucket_start") + interval '25 hours' - (now() AT TIME ZONE 'UTC'))) * 1000)::float8 AS wait_ms
        FROM "xero_api_call_budget"
       WHERE "tenant_id" = ${tenantId}
         AND "bucket_start" >= date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '24 hours')`
    const used = Number(rows[0]?.used ?? 0)
    if (used >= limit) {
      const waitMs = Math.min(Math.max(Number(rows[0]?.wait_ms ?? XERO_SHARED_BUDGET_MAX_WAIT_MS), 0), XERO_SHARED_BUDGET_MAX_WAIT_MS)
      return { ok: false as const, used, limit, waitMs }
    }
    const written = await tx.$queryRaw<Array<{ bucket_start: string }>>`
      INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used")
      VALUES (${tenantId}, date_trunc('hour', now() AT TIME ZONE 'UTC'), 1)
      ON CONFLICT ("tenant_id", "bucket_start") DO UPDATE SET "used" = "xero_api_call_budget"."used" + 1
      RETURNING to_char("xero_api_call_budget"."bucket_start", 'YYYY-MM-DD"T"HH24:MI:SS.US') AS bucket_start`
    const bucketStart = written[0]?.bucket_start
    if (typeof bucketStart !== 'string') throw new Error('the Xero call budget reservation did not report its bucket')
    return { ok: true as const, used: used + 1, limit, slot: { bucketStart } }
  }, { maxWait: 10_000, timeout: 15_000 })
}

/**
 * Give back a slot taken by `reserveSharedXeroCall` for an attempt that was then refused BEFORE it was sent (an egress refusal, a spent
 * idempotency window, a missed deadline), so a refusal costs no budget. It releases EXACTLY the bucket the slot was taken from (`slot`), not
 * whichever hour is newest when the release lands: a reservation made just before the hour turns and released just after must not take a slot
 * from the new hour and leave the old one inflated. If that bucket is already empty or gone nothing is given back. Best effort and never throws:
 * failing to give it back only over-counts, which is the safe direction.
 */
export async function releaseSharedXeroCall(tenantId: string, slot: SharedBudgetSlot | undefined, client?: SharedBudgetClient): Promise<void> {
  if (slot === undefined) return
  try {
    const c = client ?? await defaultClient()
    await c.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS}ms`}, true)`
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE}::int4, hashtext(${tenantId}))`
      await tx.$executeRaw`
        UPDATE "xero_api_call_budget" SET "used" = "used" - 1
         WHERE "tenant_id" = ${tenantId} AND "used" > 0 AND "bucket_start" = ${slot.bucketStart}::timestamp`
    }, { maxWait: 5_000, timeout: 10_000 })
  } catch {
    // over-counted, which is safe
  }
}

export type DirectCallReservation =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; reason: 'budget-exhausted' | 'budget-unavailable'; waitMs: number }

/**
 * THE SHARED BUDGET FOR A CALL MADE OUTSIDE THE XERO TRANSPORT (the EU VAT shadow report, the connect-time organisation read). Those send one GET
 * straight to api.xero.com, which Xero counts against the same 1,000 per organisation per rolling 24 hours, so they spend a slot first like every
 * other attempt. `ok: false` means DO NOT SEND (a spent budget and an unreadable one both refuse). `release` gives the slot back when the caller
 * then refuses before sending.
 */
export async function reserveSharedXeroCallForDirectRead(tenantId: string, options: { client?: SharedBudgetClient; limit?: number } = {}): Promise<DirectCallReservation> {
  try {
    const shared = await reserveSharedXeroCall(tenantId, options)
    if (!shared.ok) return { ok: false, reason: 'budget-exhausted', waitMs: shared.waitMs }
    return { ok: true, release: () => releaseSharedXeroCall(tenantId, shared.slot, options.client) }
  } catch {
    return { ok: false, reason: 'budget-unavailable', waitMs: 0 }
  }
}

/** The slice of a plain `pg` connection the BULK reservation needs (a command that holds one connection of its own and has no application client). */
export interface SharedBudgetConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}

export type BulkReservation =
  | { ok: true; used: number; limit: number; count: number; slot: SharedBudgetSlot }
  | { ok: false; reason: 'budget-exhausted'; used: number; limit: number; remaining: number }
  | { ok: false; reason: 'budget-unavailable' }

/**
 * RESERVE `count` CALLS AT ONCE, over one plain `pg` connection, in one transaction under the same per-organisation advisory lock as
 * `reserveSharedXeroCall` (so it is exactly as atomic against the services' single reservations). For a command that makes a bounded run of
 * Xero reads but holds no application database client (`reconcile:pack`): it takes its whole worst-case number of slots BEFORE its first
 * request, and sends nothing when they are not all there. It writes only `xero_api_call_budget`. `ok: false` means DO NOT SEND: the room is
 * short (`budget-exhausted`, nothing recorded) or the count could not be read or written (`budget-unavailable`, never permission).
 * The slots are all put in the current UTC hour's bucket; `slot` names it so `releaseSharedXeroCallsOnConnection` gives back from that row.
 */
export async function reserveSharedXeroCallsOnConnection(
  client: SharedBudgetConnection,
  tenantId: string,
  count: number,
  options: { limit?: number } = {},
): Promise<BulkReservation> {
  const limit = options.limit ?? xeroDayCallBudget()
  if (!Number.isInteger(count) || count < 1) return { ok: false, reason: 'budget-unavailable' }
  let open = false
  try {
    await client.query('BEGIN')
    open = true
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS}ms`])
    await client.query(`SELECT pg_advisory_xact_lock($1::int4, hashtext($2))`, [XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE, tenantId])
    const rows = await client.query(
      `SELECT COALESCE(SUM("used"), 0)::int AS used FROM "xero_api_call_budget" WHERE "tenant_id" = $1 AND "bucket_start" >= date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '24 hours')`,
      [tenantId],
    )
    const used = Number(rows.rows[0]?.used)
    if (rows.rows.length !== 1 || !Number.isFinite(used) || used < 0) throw new Error('the Xero call count was not readable')
    if (used + count > limit) {
      await client.query('ROLLBACK')
      open = false
      return { ok: false, reason: 'budget-exhausted', used, limit, remaining: Math.max(0, limit - used) }
    }
    const written = await client.query(
      `INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used")
       VALUES ($1, date_trunc('hour', now() AT TIME ZONE 'UTC'), $2::int)
       ON CONFLICT ("tenant_id", "bucket_start") DO UPDATE SET "used" = "xero_api_call_budget"."used" + $2::int
       RETURNING to_char("xero_api_call_budget"."bucket_start", 'YYYY-MM-DD"T"HH24:MI:SS.US') AS bucket_start`,
      [tenantId, count],
    )
    const bucketStart = written.rows[0]?.bucket_start
    if (typeof bucketStart !== 'string') throw new Error('the Xero call budget reservation did not report its bucket')
    await client.query('COMMIT')
    open = false
    return { ok: true, used: used + count, limit, count, slot: { bucketStart } }
  } catch {
    if (open) { try { await client.query('ROLLBACK') } catch { /* the connection is closed by the caller */ } }
    return { ok: false, reason: 'budget-unavailable' }
  }
}

/**
 * Give back `count` slots of a bulk reservation that were never used, from exactly the bucket they were taken from. Best effort and never
 * throws: a failed release only over-counts, which is the safe direction. Never takes the bucket below zero.
 */
export async function releaseSharedXeroCallsOnConnection(client: SharedBudgetConnection, tenantId: string, slot: SharedBudgetSlot, count: number): Promise<boolean> {
  if (!Number.isInteger(count) || count < 1) return true
  let open = false
  try {
    await client.query('BEGIN')
    open = true
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS}ms`])
    await client.query(`SELECT pg_advisory_xact_lock($1::int4, hashtext($2))`, [XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE, tenantId])
    await client.query(`UPDATE "xero_api_call_budget" SET "used" = GREATEST("used" - $3::int, 0) WHERE "tenant_id" = $1 AND "bucket_start" = $2::timestamp`, [tenantId, slot.bucketStart, count])
    await client.query('COMMIT')
    open = false
    return true
  } catch {
    if (open) { try { await client.query('ROLLBACK') } catch { /* over-counted, which is safe */ } }
    return false
  }
}

/**
 * MOVE `count` HELD (reserved, not yet sent) SLOTS FROM THE BUCKET THEY WERE RESERVED IN TO THE CURRENT HOUR'S, in one transaction under the same
 * advisory lock, with no limit check (they were admitted when reserved). A bulk reservation is held across a long run; Xero counts each request from
 * the moment it is SENT, while this count drops an hour bucket ~25 hours after it starts, so a request sent in a later hour must not stay counted in
 * an earlier one. The command therefore moves its not-yet-sent remainder forward whenever the hour changes. Returns the bucket now holding them, or
 * null when the move did not happen (the caller sends nothing more: refusing is the safe side).
 */
export async function moveSharedXeroHeldCallsOnConnection(client: SharedBudgetConnection, tenantId: string, from: SharedBudgetSlot, count: number): Promise<SharedBudgetSlot | null> {
  if (!Number.isInteger(count) || count < 1) return from
  let open = false
  try {
    await client.query('BEGIN')
    open = true
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS}ms`])
    await client.query(`SELECT pg_advisory_xact_lock($1::int4, hashtext($2))`, [XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE, tenantId])
    const taken = await client.query(`UPDATE "xero_api_call_budget" SET "used" = "used" - $3::int WHERE "tenant_id" = $1 AND "bucket_start" = $2::timestamp AND "used" >= $3::int RETURNING 1 AS ok`, [tenantId, from.bucketStart, count])
    if (taken.rows.length !== 1) throw new Error('the held slots are not in the bucket they were reserved in')
    const written = await client.query(
      `INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used")
       VALUES ($1, date_trunc('hour', now() AT TIME ZONE 'UTC'), $2::int)
       ON CONFLICT ("tenant_id", "bucket_start") DO UPDATE SET "used" = "xero_api_call_budget"."used" + $2::int
       RETURNING to_char("xero_api_call_budget"."bucket_start", 'YYYY-MM-DD"T"HH24:MI:SS.US') AS bucket_start`,
      [tenantId, count],
    )
    const bucketStart = written.rows[0]?.bucket_start
    if (typeof bucketStart !== 'string') throw new Error('the Xero call budget move did not report its bucket')
    await client.query('COMMIT')
    open = false
    return { bucketStart }
  } catch {
    if (open) { try { await client.query('ROLLBACK') } catch { /* the connection is closed by the caller */ } }
    return null
  }
}

/** Delete hour buckets that no read can reach any more. Returns the rows deleted. Called by the data-retention job. */
export async function purgeSharedXeroCallBudget(client?: { $executeRaw: TxClient['$executeRaw'] }): Promise<number> {
  const c = client ?? ((await defaultClient()) as unknown as { $executeRaw: TxClient['$executeRaw'] })
  return c.$executeRaw`
    DELETE FROM "xero_api_call_budget"
     WHERE "bucket_start" < (now() AT TIME ZONE 'UTC') - (${XERO_SHARED_BUDGET_RETENTION_HOURS}::int * interval '1 hour')`
}
