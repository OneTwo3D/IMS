import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { clearOrphanedXeroJobs } from '../helpers/xero-orphan-jobs'

/**
 * The cleanup the Xero drain tests run before their first write (tests/helpers/xero-orphan-jobs.ts): it takes only the jobs that could
 * still be claimed and whose sync row is gone, and it refuses a database that is not stamped disposable.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/xero-orphan-jobs.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  return (await import('../../lib/db/index.ts')).db
}

test('only claimable xero/accounting.post jobs whose sync row is gone are deleted, and only on a disposable database', { skip }, async (t) => {
  const db = await load()
  const tag = `xoj${randomUUID().slice(0, 8)}`
  const kept = await db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'COGS_JOURNAL', status: 'PENDING', referenceType: 'OrphanJobProbe', referenceId: tag, payload: {} } as never,
    select: { id: true },
  })
  t.after(async () => {
    await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { startsWith: tag } } })
    await db.accountingSyncLog.deleteMany({ where: { id: kept.id } })
  })
  const stale = new Date(Date.now() - 3_600_000)
  const job = (name: string, status: string, over: { syncLogId?: string; connector?: string; lockedAt?: Date } = {}) =>
    db.integrationOutbox.create({
      data: {
        connector: over.connector ?? 'xero', operation: 'accounting.post', idempotencyKey: `${tag}-${name}`, status,
        payloadJson: { accountingSyncLogId: over.syncLogId ?? `${tag}-gone` }, lockedAt: over.lockedAt ?? null,
      },
    })
  await job('orphan-pending', 'PENDING')
  await job('orphan-retryable', 'RETRYABLE_FAILED')
  await job('orphan-abandoned', 'PROCESSING', { lockedAt: stale })
  await job('orphan-running', 'PROCESSING', { lockedAt: new Date() })
  // Inside the drain's 15-minute lease: still held.
  await job('orphan-leased', 'PROCESSING', { lockedAt: new Date(Date.now() - 12 * 60_000) })
  await job('orphan-dead', 'PERMANENT_FAILED')
  await job('orphan-done', 'SUCCEEDED')
  await job('other-connector', 'PENDING', { connector: 'quickbooks' })
  await job('has-row', 'PENDING', { syncLogId: kept.id })
  const left = async () => (await db.integrationOutbox.findMany({ where: { idempotencyKey: { startsWith: tag } }, select: { idempotencyKey: true } }))
    .map((row) => row.idempotencyKey.slice(tag.length + 1)).sort()
  const all = await left()

  const declared = process.env.IMS_CONCURRENCY_SCRATCH_DB
  delete process.env.IMS_CONCURRENCY_SCRATCH_DB
  try {
    await assert.rejects(clearOrphanedXeroJobs(db), /REFUSING/)
  } finally {
    if (declared !== undefined) process.env.IMS_CONCURRENCY_SCRATCH_DB = declared
  }
  assert.deepEqual(await left(), all, 'a refused database loses nothing')

  await clearOrphanedXeroJobs(db)
  assert.deepEqual(await left(), ['has-row', 'orphan-dead', 'orphan-done', 'orphan-leased', 'orphan-running', 'other-connector'])
})
