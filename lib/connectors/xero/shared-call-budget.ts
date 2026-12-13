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

export type SharedBudgetResult =
  | { ok: true; used: number; limit: number }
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
    // First statement, so every later one in this transaction sees what the previous holder committed (READ COMMITTED takes a new snapshot per statement).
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
    await tx.$executeRaw`
      INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used")
      VALUES (${tenantId}, date_trunc('hour', now() AT TIME ZONE 'UTC'), 1)
      ON CONFLICT ("tenant_id", "bucket_start") DO UPDATE SET "used" = "xero_api_call_budget"."used" + 1`
    return { ok: true as const, used: used + 1, limit }
  }, { maxWait: 10_000, timeout: 15_000 })
}

/**
 * Give back a slot taken by `reserveSharedXeroCall` for an attempt that was then refused BEFORE it was sent (an egress refusal, a spent
 * idempotency window, a missed deadline), so a refusal costs no budget. Best effort and never throws: failing to give it back only over-counts,
 * which is the safe direction.
 */
export async function releaseSharedXeroCall(tenantId: string, client?: SharedBudgetClient): Promise<void> {
  try {
    const c = client ?? await defaultClient()
    await c.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE}::int4, hashtext(${tenantId}))`
      await tx.$executeRaw`
        UPDATE "xero_api_call_budget" SET "used" = "used" - 1
         WHERE "tenant_id" = ${tenantId} AND "used" > 0
           AND "bucket_start" = (SELECT MAX("bucket_start") FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenantId})`
    }, { maxWait: 5_000, timeout: 10_000 })
  } catch {
    // over-counted, which is safe
  }
}

/** Delete hour buckets that no read can reach any more. Returns the rows deleted. Called by the data-retention job. */
export async function purgeSharedXeroCallBudget(client?: { $executeRaw: TxClient['$executeRaw'] }): Promise<number> {
  const c = client ?? ((await defaultClient()) as unknown as { $executeRaw: TxClient['$executeRaw'] })
  return c.$executeRaw`
    DELETE FROM "xero_api_call_budget"
     WHERE "bucket_start" < (now() AT TIME ZONE 'UTC') - (${XERO_SHARED_BUDGET_RETENTION_HOURS}::int * interval '1 hour')`
}
