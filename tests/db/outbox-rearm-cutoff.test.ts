import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE RE-ARM OF A XERO DELIVERY JOB APPLIES THE WRITER-SIDE CUT-OFF ITSELF.
 *
 * A sync row queued before the live-from instant is never given an outbox job, and a settled job of it is never made PENDING again, whichever path asks. Driven over
 * a REAL database with the REAL drain; the posting transport is the only thing mocked and must never be reached. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 *
 * Named mutation (shown red in the PR): the cut-off ask at the top of scheduleXeroAccountingOutbox removed.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/outbox-rearm-cutoff.test.ts would have been skipped.')
}

const TENANT = '4f7f0c6e-1111-4222-8333-944455556677'
const ENV_KEYS = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM', 'XERO_ACCOUNTING_OUTBOX_ENABLED']
const DAY = 86_400_000
const LIVE_FROM = new Date(Date.now() - DAY).toISOString().replace(/\.\d+Z$/, 'Z')
const TODAY = new Date().toISOString().slice(0, 10)
const xeroLive = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: TENANT, XERO_WRITES_LIVE_FROM: LIVE_FROM, XERO_ACCOUNTING_OUTBOX_ENABLED: 'true' }
const posted: string[] = []

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
  try { return await fn() } finally {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value
  }
}

let loaded: Awaited<ReturnType<typeof load>> | null = null
async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const journals = await import('../../lib/connectors/xero/journals.ts')
  mock.module('../../lib/connectors/xero/journals.ts', {
    namedExports: {
      ...journals,
      postPreparedManualJournal: async (_prepared: unknown, options: { idempotencyKey: string }) => {
        posted.push(options.idempotencyKey)
        return { success: true, journalId: `J-${randomUUID()}`, reachedTheWire: true }
      },
    },
  })
  const [{ db }, processor, outbox] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/xero/sync-processor.ts'),
    import('../../lib/connectors/xero/outbox.ts'),
  ])
  // Before the first write of this file.
  await (await import('../helpers/xero-orphan-jobs.ts')).clearOrphanedXeroJobs(db)
  return { db, processor, outbox }
}
async function deps() { return (loaded ??= await load()) }
type Deps = Awaited<ReturnType<typeof deps>>

const tagOf = () => `orc${randomUUID().slice(0, 8)}`

async function seed(d: Deps, referenceId: string, createdAt: Date, type = 'COGS_JOURNAL') {
  return d.db.accountingSyncLog.create({
    data: {
      connector: 'xero', type, status: 'PENDING', referenceType: 'RearmCutoffProbe', referenceId, createdAt,
      payload: { date: TODAY, narration: referenceId, lines: [{ description: 'Inventory', accountCode: '630', debit: 16 }, { description: 'Allocated Inventory', accountCode: '631', credit: 16 }] },
      attemptStampingCustodyAt: new Date(),
    } as never,
    select: { id: true },
  })
}

async function cleanup(d: Deps, prefix: string) {
  const rows = await d.db.accountingSyncLog.findMany({ where: { referenceId: { startsWith: prefix } }, select: { id: true } })
  for (const row of rows) await d.db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: row.id } } }).catch(() => undefined)
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: { startsWith: prefix } } })
}

const outboxOf = (d: Deps, syncLogId: string) => d.db.integrationOutbox.findFirst({
  where: { connector: 'xero', idempotencyKey: { contains: syncLogId } },
  select: { id: true, status: true, attempts: true, lastError: true },
})

test('RE-ARM: a sync row queued before the cut-off gets no job, a settled job of it stays settled, and nothing is posted', { skip }, async (t) => {
  const d = await deps()
  const tag = tagOf()
  t.after(() => cleanup(d, tag))
  posted.length = 0
  await withEnv(xeroLive, async () => {
    const old = new Date(Date.now() - 3 * DAY)
    const fresh = new Date()
    const preNoJob = await seed(d, `${tag}-pre-nojob`, old)
    const preSettled = await seed(d, `${tag}-pre-settled`, old)
    const post = await seed(d, `${tag}-post`, fresh)
    const retired = await seed(d, `${tag}-retired`, old, 'TAX_RATE_SYNC')

    // The job was made BEFORE the cut-off was set (no floor in force then) and settled; the floor now covers its row.
    await withEnv({}, async () => {
      await d.outbox.scheduleXeroAccountingOutbox(d.db as never, { accountingSyncLogId: preSettled.id })
    })
    await d.db.integrationOutbox.updateMany({ where: { idempotencyKey: { contains: preSettled.id } }, data: { status: 'PERMANENT_FAILED', attempts: 5, lastError: 'old failure' } })

    assert.equal(await d.outbox.scheduleXeroAccountingOutbox(d.db as never, { accountingSyncLogId: preNoJob.id, attempts: 0, resetAttempts: true }), null)
    assert.equal(await outboxOf(d, preNoJob.id), null, 'no job is created for a pre-cut-off row')

    const settled = await d.outbox.scheduleXeroAccountingOutbox(d.db as never, { accountingSyncLogId: preSettled.id, attempts: 0, resetAttempts: true })
    assert.equal(settled?.status, 'PERMANENT_FAILED')
    assert.deepEqual(await outboxOf(d, preSettled.id).then((r) => r && [r.status, r.attempts, r.lastError]), ['PERMANENT_FAILED', 5, 'old failure'], 'a settled job is not re-armed')

    // CONTROLS: rows the cut-off does not refuse are scheduled as ever.
    assert.equal((await d.outbox.scheduleXeroAccountingOutbox(d.db as never, { accountingSyncLogId: post.id }))?.status, 'PENDING')
    assert.equal((await d.outbox.scheduleXeroAccountingOutbox(d.db as never, { accountingSyncLogId: retired.id }))?.status, 'PENDING', 'a retired writer is exempt')

    await d.processor.processPendingXeroSync()
    assert.equal(await outboxOf(d, preNoJob.id), null, 'the drain does not top one up either')
    assert.deepEqual(posted.filter((key) => key.includes(preNoJob.id) || key.includes(preSettled.id)), [], 'no transport call for a pre-cut-off row')
  })
})
