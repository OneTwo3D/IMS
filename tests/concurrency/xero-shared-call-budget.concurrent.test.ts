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
  assert.equal((await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })).ok, true)
  assert.equal((await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })).ok, false)
  await releaseSharedXeroCall(tenant, a as never)
  assert.equal((await reserveSharedXeroCall(tenant, { client: a as never, limit: 1 })).ok, true, 'the released slot was available again')
  await releaseSharedXeroCall(tenant, a as never)
  await releaseSharedXeroCall(tenant, a as never)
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
