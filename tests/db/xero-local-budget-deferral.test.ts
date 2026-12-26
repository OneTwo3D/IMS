import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * IMS'S OWN XERO CALL-BUDGET REFUSAL (day cap / minute cap) IS HANDED BACK, NOT FAILED - THROUGH THE REAL PROCESSOR OVER A REAL DATABASE.
 *
 * Only the transports are mocked, and they answer with the refusal text the real limiter writes (describeLocalBudgetRefusal): nothing contacts Xero.
 * One path: a manual journal (the daily-batch / COGS family, which hands back through the `transport-refused` hand-back). (The tax-rate sync that
 * used to be the second path is retired: a queued TAX_RATE_SYNC row is cancelled unsent, pinned by the test after the loop.) Each is drained MORE times than MAX_RETRIES, on the outbox
 * runner (the default) and the direct runner: no retry may be spent, the row is never FAILED and the job never dead-lettered, and the row's next attempt
 * is the computed wait, not "now" (no hot loop). Once the window has passed (the mock lets the post through) the same row posts.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/xero-local-budget-deferral.test.ts would have been skipped.')
}

const TODAY = new Date().toISOString().slice(0, 10)
const DRAINS = 7
const MAX_RETRIES = 5
const WAIT_MS = 2 * 3_600_000
let refuse = true
let customText: string | null = null
let calls = 0

let loaded: Awaited<ReturnType<typeof load>> | null = null
async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { describeLocalBudgetRefusal } = await import('../../lib/connectors/xero/deferral.ts')
  const refusalText = () => customText ?? `Xero day budget exhausted for this tenant: 950 calls used. ${describeLocalBudgetRefusal('day', WAIT_MS)}`
  const journals = await import('../../lib/connectors/xero/journals.ts')
  mock.module('../../lib/connectors/xero/journals.ts', {
    namedExports: {
      ...journals,
      postPreparedManualJournal: async () => {
        calls += 1
        // A custom text is Xero's OWN answer (a 429, or a rejection) on a call that reached the wire: the generic returned-error path (the retired tax-rate sync used to
        // be the fixture for it). No custom text is IMS's own budget refusal, which never left.
        if (refuse && customText) return { success: false, error: customText, reachedTheWire: true }
        if (refuse) return { success: false, error: refusalText(), reachedTheWire: false, notSent: 'rate-budget-refused' }
        return { success: true, journalId: `J-${randomUUID()}`, reachedTheWire: true }
      },
    },
  })
  const [{ db }, processor] = await Promise.all([import('../../lib/db/index.ts'), import('../../lib/connectors/xero/sync-processor.ts')])
  // Before the first write of this file.
  await (await import('../helpers/xero-orphan-jobs.ts')).clearOrphanedXeroJobs(db)
  return { db, processor }
}
async function deps() { return (loaded ??= await load()) }
type Deps = Awaited<ReturnType<typeof deps>>

const tagOf = () => `xlb${randomUUID().slice(0, 8)}`

async function seed(d: Deps, referenceId: string, kind: 'journal' | 'taxrate') {
  return d.db.accountingSyncLog.create({
    data: kind === 'journal'
      ? {
        connector: 'xero', type: 'COGS_JOURNAL', status: 'PENDING', referenceType: 'LocalBudgetProbe', referenceId,
        payload: { date: TODAY, narration: referenceId, lines: [{ description: 'Inventory', accountCode: '630', debit: 16 }, { description: 'Allocated Inventory', accountCode: '631', credit: 16 }] },
        attemptStampingCustodyAt: new Date(),
      }
      : {
        connector: 'xero', type: 'TAX_RATE_SYNC', status: 'PENDING', referenceType: 'LocalBudgetProbe', referenceId,
        payload: { name: referenceId, components: [{ name: 'VAT', rate: 20, compoundOnPrevious: false }] },
        attemptStampingCustodyAt: new Date(),
      },
    select: { id: true },
  } as never) as Promise<{ id: string }>
}

async function cleanup(d: Deps, prefix: string) {
  const rows = await d.db.accountingSyncLog.findMany({ where: { referenceId: { startsWith: prefix } }, select: { id: true } })
  for (const row of rows) await d.db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: row.id } } }).catch(() => undefined)
  await d.db.accountingEvent.deleteMany({ where: { sourceEntityId: { startsWith: prefix } } }).catch(() => undefined)
  await d.db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: prefix } } }).catch(() => undefined)
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: { startsWith: prefix } } })
}

const syncOf = (d: Deps, id: string) => d.db.accountingSyncLog.findUnique({ where: { id }, select: { status: true, retryCount: true, processingStartedAt: true, externalTransactionId: true, errorMessage: true } })
const jobOf = (d: Deps, id: string) => d.db.integrationOutbox.findFirst({ where: { connector: 'xero', idempotencyKey: { contains: id } }, select: { status: true, attempts: true, nextAttemptAt: true, lockedAt: true } })

async function dueNow(d: Deps, id: string) {
  await d.db.accountingSyncLog.updateMany({ where: { id, status: 'PENDING', processingStartedAt: { not: null } }, data: { processingStartedAt: new Date(Date.now() - 1000) } })
  await d.db.integrationOutbox.updateMany({ where: { connector: 'xero', idempotencyKey: { contains: id } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
}

for (const outbox of ['true', 'false']) {
  for (const kind of ['journal'] as const) {
    test(`LOCAL BUDGET REFUSAL, ${kind}, outbox runner ${outbox}: ${DRAINS} drains spend no retry, never FAIL the row, wait the computed time; once the window passes the row posts`, { skip }, async (t) => {
      const d = await deps()
      const tag = tagOf()
      const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
      process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
      t.after(async () => { if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved; await cleanup(d, tag) })
      refuse = true
      calls = 0
      const row = await seed(d, `${tag}-a`, kind)
      for (let drain = 1; drain <= DRAINS; drain++) {
        const before = Date.now()
        const run = await d.processor.processPendingXeroSync()
        if (drain === 1) console.log('# run', JSON.stringify(run))
        const sync = await syncOf(d, row.id)
        assert.equal(sync?.retryCount, 0, `drain ${drain}: no retry spent`)
        assert.equal(sync?.status, 'PENDING', `drain ${drain}: never FAILED, never left PROCESSING (${sync?.errorMessage})`)
        const job = await jobOf(d, row.id)
        if (outbox === 'true') {
          assert.ok(job, `drain ${drain}: there is a job, so the job assertions are about a real queue`)
          assert.equal(job.attempts, 0, `drain ${drain}: no job attempt spent`)
          assert.notEqual(job.status, 'PERMANENT_FAILED')
        }
        // The row's gate is a FUTURE processingStartedAt on the PENDING row (releaseClaimForRetry), or the job's own next attempt on the outbox runner.
        const gate = outbox === 'true' ? (job?.nextAttemptAt?.getTime() ?? 0) : (sync?.processingStartedAt?.getTime() ?? 0)
        assert.ok(gate - before >= WAIT_MS - 1000, `drain ${drain}: waits for calls to fall out of the window, not "now" (waits ${gate - before} ms)`)
        await dueNow(d, row.id)
      }
      assert.ok(calls >= DRAINS, `PRECONDITION: the transport was reached on each drain (${calls}), so "nothing spent" is not vacuous`)

      // THE WINDOW HAS PASSED: the limiter lets the post through and the same row goes out.
      refuse = false
      await d.processor.processPendingXeroSync()
      const sync = await syncOf(d, row.id)
      assert.equal(sync?.status, 'SYNCED')
      assert.ok(sync?.externalTransactionId)
    })
  }
}

for (const outbox of ['true', 'false']) {
  test(`RETIRED WRITER, outbox runner ${outbox}: a queued TAX_RATE_SYNC row is CANCELLED unsent (no call, no retry, not FAILED) and the next drain leaves it alone`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
    process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
    t.after(async () => { if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved; await cleanup(d, tag) })
    refuse = false
    calls = 0
    const row = await seed(d, `${tag}-retired`, 'taxrate')
    for (let drain = 1; drain <= 2; drain++) {
      await d.processor.processPendingXeroSync()
      const sync = await syncOf(d, row.id)
      assert.equal(sync?.status, 'CANCELLED', `drain ${drain}: closed, not FAILED and not PENDING for ever (${sync?.errorMessage})`)
      assert.equal(sync?.externalTransactionId, null)
      assert.equal(sync?.retryCount, 0, 'no retry spent')
      assert.match(sync?.errorMessage ?? '', /mastered in the accounting system/, 'the reason is on the row')
      await dueNow(d, row.id)
    }
    assert.equal(calls, 0, 'nothing was sent to Xero')
    if (outbox === 'true') {
      const job = await jobOf(d, row.id)
      assert.notEqual(job?.status, 'PERMANENT_FAILED', 'the outbox job is completed, not dead-lettered')
    }
  })
}

test('FOLLOW-UP failure that carries the budget refusal spends no retry (and is never FAILED at the last one); an ordinary follow-up failure still does', { skip }, async (t) => {
  const d = await deps()
  const tag = tagOf()
  t.after(() => cleanup(d, tag))
  const { describeLocalBudgetRefusal } = await import('../../lib/connectors/xero/deferral.ts')
  const budgetError = new Error(`Xero day budget exhausted. ${describeLocalBudgetRefusal('day', WAIT_MS)}`)
  const row = await seed(d, `${tag}-fu`, 'journal')
  await d.db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'SYNCED', retryCount: 4, attemptRevision: 1 } })
  const budget = await d.processor.markSyncLogForFollowUpRetry({ id: row.id, attemptRevision: 1 }, { retryCount: 4 }, budgetError)
  assert.deepEqual([budget.finalFailure, budget.deferredMs != null && budget.deferredMs >= WAIT_MS], [false, true])
  assert.deepEqual(await syncOf(d, row.id).then((r) => [r?.status, r?.retryCount]), ['PENDING', 4], 'not FAILED, no retry spent, even at the last one')
  // CONTROL: the same call with an ordinary error spends the retry and fails the row.
  await d.db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'SYNCED', retryCount: 4 } })
  const ordinary = await d.processor.markSyncLogForFollowUpRetry({ id: row.id, attemptRevision: 1 }, { retryCount: 4 }, new Error('boom'))
  assert.equal(ordinary.finalFailure, true)
  assert.deepEqual(await syncOf(d, row.id).then((r) => [r?.status, r?.retryCount]), ['FAILED', 5])
})


const gateOf = async (d: Deps, id: string, outbox: string) => {
  const sync = await syncOf(d, id)
  const job = outbox === 'true' ? await jobOf(d, id) : null
  return outbox === 'true' ? (job?.nextAttemptAt?.getTime() ?? 0) : (sync?.processingStartedAt?.getTime() ?? 0)
}

for (const outbox of ['true', 'false']) {
  test(`XERO'S OWN DAILY-SHAPED 429, outbox runner ${outbox}: never FAILED, no retry spent, waits the hours Xero asked for (not a minute), and the wait is never shorter than 15 minutes`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
    process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
    t.after(async () => { customText = null; if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved; await cleanup(d, tag) })
    refuse = true
    customText = 'Rate limited; Xero asked for 3600s which exceeds the 90s we are willing to block for. This is what the DAILY cap looks like. retry after 3600000ms'
    const row = await seed(d, `${tag}-d`, 'journal')
    for (let drain = 1; drain <= DRAINS; drain++) {
      const before = Date.now()
      await d.processor.processPendingXeroSync()
      assert.equal((await syncOf(d, row.id))?.retryCount, 0, `drain ${drain}: no retry spent`)
      assert.equal((await syncOf(d, row.id))?.status, 'PENDING')
      assert.ok((await gateOf(d, row.id, outbox)) - before >= 3_600_000 - 1000, `drain ${drain}: waits what Xero asked for, not 60 s`)
      await dueNow(d, row.id)
    }
  })

  test(`XERO'S OWN MINUTE-SHAPED 429, outbox runner ${outbox}: the wait doubles with each hand-back (counted in deferrals, not retries) up to the 15 minute cap`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
    process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
    t.after(async () => { customText = null; if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved; await cleanup(d, tag) })
    refuse = true
    customText = 'Rate limited after retries; retry after 1000ms'
    const row = await seed(d, `${tag}-m`, 'journal')
    const waits: number[] = []
    for (let drain = 1; drain <= 6; drain++) {
      const before = Date.now()
      await d.processor.processPendingXeroSync()
      assert.equal((await syncOf(d, row.id))?.retryCount, 0)
      waits.push(Math.round(((await gateOf(d, row.id, outbox)) - before) / 60_000))
      await dueNow(d, row.id)
    }
    assert.deepEqual(waits, [1, 2, 4, 8, 15, 15], 'a rate-limited row does not hammer Xero every minute for ever')
  })

  test(`ORDINARY FAILURE AFTER THE LEASE, outbox runner ${outbox}: PENDING with retry+1 each time and FAILED after MAX_RETRIES (it used to be left PROCESSING and re-posted for ever)`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
    process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
    t.after(async () => { customText = null; if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved; await cleanup(d, tag) })
    refuse = true
    customText = 'Xero rejected the document: validation error'
    calls = 0
    const row = await seed(d, `${tag}-o`, 'journal')
    for (let n = 1; n <= MAX_RETRIES; n++) {
      await d.processor.processPendingXeroSync()
      const sync = await syncOf(d, row.id)
      assert.equal(sync?.retryCount, n, `failure ${n} spends exactly one retry`)
      assert.equal(sync?.status, n < MAX_RETRIES ? 'PENDING' : 'FAILED', `failure ${n}`)
      assert.equal(sync?.processingStartedAt, null, 'not left PROCESSING')
      await d.db.integrationOutbox.updateMany({ where: { connector: 'xero', idempotencyKey: { contains: row.id } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
    }
    assert.equal(calls, MAX_RETRIES, 'sent exactly MAX_RETRIES times, then stopped')
    await d.processor.processPendingXeroSync()
    assert.equal(calls, MAX_RETRIES, 'a FAILED row is not posted again')
  })
}
