import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The "withdrawn shop order was not imported" warning is written once per (order, status), against a real database: when the webhook and
 * the sweep arrive together (a per-order advisory lock the unit double cannot exercise), and after the retention sweep has run.
 *
 * GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error(
    'REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in '
    + 'tests/db/wc-withdrawal-warning-once.test.ts would have been skipped. Fix the invocation (npm run test:db).',
  )
}

const ACTION = 'wc_withdrawal_order_not_imported'

async function getDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const db = (await import('../../lib/db')).db
  const [row] = await db.$queryRaw<Array<{ n: string }>>`SELECT current_database()::text AS n`
  if (/^(postgres|template|pg_)|onetwo3d|onetwoinventory|prod|live/i.test(row!.n) || !/scratch|_ci$|_test$/i.test(row!.n)) {
    throw new Error(`refusing to run against database "${row!.n}": it is not a scratch/CI database`)
  }
  return db
}

async function scenario(fn: (id: number, warnings: () => Promise<number>, deliver: () => Promise<unknown>) => Promise<void>) {
  const db = await getDb()
  const { shouldSkipUnlinkedWithdrawalImport } = await import('../../lib/connectors/woocommerce/sync/withdrawal')
  const id = 800_000_000 + Math.floor(Math.random() * 100_000_000)
  const externalOrderId = String(id)
  try {
    await fn(
      id,
      () => db.activityLog.count({ where: { action: ACTION, entityId: externalOrderId } }),
      () => shouldSkipUnlinkedWithdrawalImport({ id, number: externalOrderId, status: 'pending-wdraw' } as never),
    )
  } finally {
    await db.activityLog.deleteMany({ where: { entityId: externalOrderId } })
    await db.wcWithdrawalSuppression.deleteMany({ where: { externalOrderId } })
  }
}

test('concurrent deliveries of one withdrawn order write one warning', { skip }, async () => {
  await scenario(async (_id, warnings, deliver) => {
    const db = await getDb()
    const DELIVERIES = 4
    let pending: Array<Promise<unknown>> = []
    // Inserts into activity_logs are held until every delivery is blocked, so all of them are inside the check-then-write at once:
    // without the per-order lock each has already read "not told" and each then writes.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE activity_logs IN SHARE MODE`
      pending = Array.from({ length: DELIVERIES }, () => deliver())
      for (let attempt = 0; ; attempt += 1) {
        const [row] = await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (row!.n >= DELIVERIES) break
        assert.ok(attempt < 200, `only ${row!.n} of ${DELIVERIES} deliveries reached the write`)
        await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }, { timeout: 20_000 })
    assert.deepEqual(await Promise.all(pending), Array.from({ length: DELIVERIES }, () => ({ suppress: true })))
    assert.equal(await warnings(), 1)
  })
})

test('an older row stored in the wc- form of the status counts as already told', { skip }, async () => {
  await scenario(async (id, warnings, deliver) => {
    const db = await getDb()
    await db.activityLog.create({ data: { entityType: 'SYNC', entityId: String(id), action: ACTION, tag: 'sync', level: 'WARNING', description: 'seeded', metadata: { wcStatus: 'wc-pending-wdraw' } } })
    await deliver()
    assert.equal(await warnings(), 1)
  })
})

test('the retention sweep keeps the warning, so a still-withdrawn order does not warn again', { skip }, async () => {
  const { purgeExpiredActivityLogs } = await import('../../lib/activity-log-cleanup')
  await scenario(async (id, warnings, deliver) => {
    const db = await getDb()
    await deliver()
    await db.activityLog.updateMany({ where: { action: ACTION, entityId: String(id) }, data: { createdAt: new Date(Date.now() - 400 * 86_400_000) } })
    await purgeExpiredActivityLogs()
    await deliver()
    assert.equal(await warnings(), 1)
    const [row] = await db.activityLog.findMany({ where: { action: ACTION, entityId: String(id) }, select: { createdAt: true } })
    assert.ok(row!.createdAt.getTime() < Date.now() - 300 * 86_400_000, 'it is the original row, not a rewrite after a purge')
  })
})
