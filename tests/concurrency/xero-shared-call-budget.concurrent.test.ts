import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { PrismaClient } from '@/app/generated/prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { loadEnv } from './po-landed-fixtures'

/**
 * THE SHARED XERO DAY BUDGET AGAINST A REAL POSTGRES (lib/connectors/xero/shared-call-budget.ts).
 *
 * Production deploys blue/green, so more than one IMS process draws on one organisation's Xero allowance. Each process here is its own Prisma
 * client with its own connection pool (separate sessions, exactly what two processes are to the database), hammering one organisation's budget
 * at once:
 *   arm 1  two independent clients, many concurrent workers each, far more attempts than the limit: the total granted is EXACTLY the limit
 *          and the stored spend equals it (never above), every refusal names a wait, and another organisation is untouched
 *   arm 2  the window is Xero's ROLLING 24 hours: hours that fell out do not count, hours inside do, and a refusal's wait is when the oldest hour leaves
 *   arm 3  a released slot is available again; the purge deletes only buckets nothing can read any more
 * Mutation: take the advisory lock out of reserveSharedXeroCall -> arm 1 grants more than the limit (the sum is read before the other's increment lands).
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

function newClient(): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 8 }) })
}

test('two independent clients hammering one organisation never spend more than the shared limit in total', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCall } = await import('@/lib/connectors/xero/shared-call-budget')
  const a = newClient()
  const b = newClient()
  const tenant = `t-${randomUUID()}`
  const other = `t-${randomUUID()}`
  t.after(async () => {
    await a.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" IN (${tenant}, ${other})`
    await a.$disconnect()
    await b.$disconnect()
  })

  const LIMIT = 60
  const WORKERS_PER_CLIENT = 6
  const ATTEMPTS_PER_WORKER = 25 // 2 x 6 x 25 = 300 attempts for 60 slots
  let granted = 0
  let refused = 0
  const waits: number[] = []
  const worker = async (client: PrismaClient) => {
    for (let i = 0; i < ATTEMPTS_PER_WORKER; i++) {
      const r = await reserveSharedXeroCall(tenant, { client: client as never, limit: LIMIT })
      if (r.ok) granted += 1
      else { refused += 1; waits.push(r.waitMs) }
    }
  }
  await Promise.all([
    ...Array.from({ length: WORKERS_PER_CLIENT }, () => worker(a)),
    ...Array.from({ length: WORKERS_PER_CLIENT }, () => worker(b)),
  ])

  assert.equal(granted, LIMIT, 'exactly the limit was granted across both clients')
  assert.equal(refused, 2 * WORKERS_PER_CLIENT * ATTEMPTS_PER_WORKER - LIMIT)
  const stored = await a.$queryRaw<Array<{ total: number }>>`SELECT COALESCE(SUM("used"), 0)::int AS total FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
  assert.equal(stored[0]?.total, LIMIT, 'and the stored spend is the limit, never above it')
  assert.ok(waits.every((w) => w > 23 * 3_600_000 && w <= 25 * 3_600_000), 'a refusal says when the oldest hour leaves the window (about a day)')

  const o = await reserveSharedXeroCall(other, { client: b as never, limit: LIMIT })
  assert.equal(o.ok, true, 'another organisation has its own budget')
})

test('the window is the rolling 24 hours: old hours fall out, recent hours count, and the refusal waits for the oldest to leave', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCall } = await import('@/lib/connectors/xero/shared-call-budget')
  const a = newClient()
  const tenant = `t-${randomUUID()}`
  t.after(async () => {
    await a.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
    await a.$disconnect()
  })
  const at = async (hoursAgo: number, used: number) => a.$executeRaw`
    INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used")
    VALUES (${tenant}, date_trunc('hour', (now() AT TIME ZONE 'UTC') - make_interval(hours => ${hoursAgo}::int)), ${used})`
  await at(30, 500) // 30 hours old: outside the window whatever the minute
  await at(10, 7)   // inside
  await at(2, 3)    // inside
  // 10 spent inside the window out of 12: two more fit, the third does not (the 500 of 30 hours ago must not count).
  assert.deepEqual((await reserveSharedXeroCall(tenant, { client: a as never, limit: 12 })).ok, true)
  assert.deepEqual((await reserveSharedXeroCall(tenant, { client: a as never, limit: 12 })).ok, true)
  const third = await reserveSharedXeroCall(tenant, { client: a as never, limit: 12 })
  assert.equal(third.ok, false)
  if (!third.ok) {
    assert.equal(third.used, 12)
    // the oldest counted hour is 10-11 hours old: it leaves the window 25 hours after it started, so 14-15 hours from now
    assert.ok(third.waitMs > 13 * 3_600_000 && third.waitMs <= 15 * 3_600_000 + 60_000, `wait ${third.waitMs}`)
  }
})

test('a released slot is spendable again, and the purge removes only buckets older than the retention', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCall, releaseSharedXeroCall, purgeSharedXeroCallBudget } = await import('@/lib/connectors/xero/shared-call-budget')
  const a = newClient()
  const tenant = `t-${randomUUID()}`
  t.after(async () => {
    await a.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
    await a.$disconnect()
  })
  const first = await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })
  assert.equal(first.ok, true)
  assert.equal((await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })).ok, false)
  const slot = first.ok ? first.slot : undefined
  await releaseSharedXeroCall(tenant, slot, a as never)
  const again = await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })
  assert.equal(again.ok, true, 'the released slot was available again')
  await releaseSharedXeroCall(tenant, again.ok ? again.slot : undefined, a as never)
  await releaseSharedXeroCall(tenant, again.ok ? again.slot : undefined, a as never) // a second release of the same slot: the bucket is at zero, nothing more is taken
  await releaseSharedXeroCall(tenant, undefined, a as never) // no slot: nothing to give back
  const floor = await a.$queryRaw<Array<{ used: number }>>`SELECT "used" FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
  assert.ok(floor.every((row) => row.used >= 0), 'a release never takes a bucket below zero')

  await a.$executeRaw`INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used") VALUES (${tenant}, date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '100 hours'), 5)`
  await a.$executeRaw`INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used") VALUES (${tenant}, date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '40 hours'), 5)`
  await purgeSharedXeroCallBudget(a as never)
  const left = await a.$queryRaw<Array<{ hours_ago: number }>>`
    SELECT round(EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "bucket_start")) / 3600)::int AS hours_ago FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant} ORDER BY 1`
  assert.ok(left.every((row) => row.hours_ago < 72), 'the 100-hour bucket was purged')
  assert.ok(left.some((row) => row.hours_ago >= 39 && row.hours_ago <= 41), 'the 40-hour bucket (inside the retention) was kept')
})

test('a release gives back EXACTLY the bucket the slot was taken from, not the newest hour', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCall, releaseSharedXeroCall } = await import('@/lib/connectors/xero/shared-call-budget')
  const a = newClient()
  const tenant = `t-${randomUUID()}`
  t.after(async () => {
    await a.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
    await a.$disconnect()
  })
  // The hour turned between the reservation and the release: an older bucket holds the slot being returned, a NEWER bucket exists.
  await a.$executeRaw`INSERT INTO "xero_api_call_budget" ("tenant_id", "bucket_start", "used") VALUES (${tenant}, date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '1 hour'), 4)`
  const current = await reserveSharedXeroCall(tenant, { client: a as never, limit: 100 })
  assert.equal(current.ok, true)
  const older = { bucketStart: (await a.$queryRaw<Array<{ b: string }>>`SELECT to_char(date_trunc('hour', (now() AT TIME ZONE 'UTC') - interval '1 hour'), 'YYYY-MM-DD"T"HH24:MI:SS.US') AS b`)[0]!.b }
  await releaseSharedXeroCall(tenant, older, a as never)
  const rows = await a.$queryRaw<Array<{ hours_ago: number; used: number }>>`
    SELECT round(EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "bucket_start")) / 3600)::int AS hours_ago, "used" FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant} ORDER BY "bucket_start"`
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.used, 3, 'the named (older) bucket gave the slot back')
  assert.equal(rows[1]!.used, 1, 'the newest bucket was NOT touched')
  // and a reservation reports the bucket it wrote, in the form a release matches
  if (current.ok) {
    await releaseSharedXeroCall(tenant, current.slot, a as never)
    const after = await a.$queryRaw<Array<{ used: number }>>`SELECT "used" FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant} ORDER BY "bucket_start" DESC LIMIT 1`
    assert.equal(after[0]!.used, 0, 'the reservation\'s own slot round-trips to the row it wrote')
  }
})

test('a reservation behind a stuck lock holder FAILS within the lock timeout instead of hanging, and spends nothing', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCall, XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS } = await import('@/lib/connectors/xero/shared-call-budget')
  const { XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')
  const holder = newClient()
  const waiter = newClient()
  const tenant = `t-${randomUUID()}`
  t.after(async () => {
    await holder.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
    await holder.$disconnect()
    await waiter.$disconnect()
  })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockTaken = new Promise<void>((resolve) => { locked = resolve })
  const holding = holder.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE}::int4, hashtext(${tenant}))`
    locked()
    await held
  }, { timeout: 60_000 })
  await lockTaken
  const started = Date.now()
  await assert.rejects(reserveSharedXeroCall(tenant, { client: waiter as never, limit: 10 }), /lock timeout|55P03|canceling statement/i)
  const waited = Date.now() - started
  release()
  await holding
  assert.ok(waited >= XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS - 500 && waited < XERO_SHARED_BUDGET_LOCK_TIMEOUT_MS + 4_000, `failed after ${waited}ms, about the lock timeout`)
  const spent = await holder.$queryRaw<Array<{ total: number }>>`SELECT COALESCE(SUM("used"), 0)::int AS total FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
  assert.equal(spent[0]!.total, 0, 'the failed reservation recorded nothing')
  // and with the holder gone the same reservation succeeds
  assert.equal((await reserveSharedXeroCall(tenant, { client: waiter as never, limit: 10 })).ok, true)
})

test('the direct-read reservation (a call outside the transport) spends a slot, refuses when spent, and gives the slot back on release', SKIP, async (t) => {
  loadEnv()
  const { reserveSharedXeroCallForDirectRead } = await import('@/lib/connectors/xero/shared-call-budget')
  const a = newClient()
  const tenant = `t-${randomUUID()}`
  t.after(async () => {
    await a.$executeRaw`DELETE FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`
    await a.$disconnect()
  })
  const total = async () => (await a.$queryRaw<Array<{ total: number }>>`SELECT COALESCE(SUM("used"), 0)::int AS total FROM "xero_api_call_budget" WHERE "tenant_id" = ${tenant}`)[0]!.total
  const one = await reserveSharedXeroCallForDirectRead(tenant, { client: a as never, limit: 1 })
  assert.equal(one.ok, true)
  assert.equal(await total(), 1)
  const two = await reserveSharedXeroCallForDirectRead(tenant, { client: a as never, limit: 1 })
  assert.equal(two.ok, false)
  if (!two.ok) assert.equal(two.reason, 'budget-exhausted')
  assert.equal(await total(), 1, 'a refusal records nothing')
  if (one.ok) await one.release()
  assert.equal(await total(), 0)
  const broken = await reserveSharedXeroCallForDirectRead(tenant, { client: { $transaction: async () => { throw new Error('down') } } as never, limit: 1 })
  assert.deepEqual(broken, { ok: false, reason: 'budget-unavailable', waitMs: 0 })
})
