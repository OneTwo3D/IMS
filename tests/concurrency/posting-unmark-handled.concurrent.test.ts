import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * UNMARK a refused posting that was marked handled by mistake (owner ruling Q5, 2026-10-01), against a real
 * PostgreSQL with real transactions. Gated behind RUN_DB_CONCURRENCY_TESTS=1 (`npm run test:concurrency`).
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const TX = { timeout: 30_000, maxWait: 20_000 }

async function loadDeps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ db }, mark, row, inbox] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/accounting/posting-mark-handled.ts'),
    import('../../lib/domain/accounting/sync-log-row.ts'),
    import('../../lib/domain/accounting/posting-refusal-inbox.ts'),
  ])
  return { db, mark, createAccountingSyncLogRow: row.createAccountingSyncLogRow, recordAccountingPostingRefusal: inbox.recordAccountingPostingRefusal }
}
type Db = Awaited<ReturnType<typeof loadDeps>>['db']

const probeId = (label: string) => `Z1XXO-${label}-${process.pid}-${randomUUID()}`
/** A MANUAL-only, DOCUMENT-scoped posting whose key names ONE posting for ever (suppression is written). */
const MJ = { type: 'MANUFACTURING_JOURNAL', referenceType: 'ProductionOrder', kind: 'manufacturing_journal' }
const keyFor = (referenceId: string) => ({ type: MJ.type, referenceType: MJ.referenceType, referenceId, scope: '' })
const RECORD = {
  kind: MJ.kind as never, chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart',
  committed: 'the document stands in IMS', remedy: 'Post it by hand.',
}

async function seed(db: Db, referenceId: string): Promise<string> {
  const row = await db.accountingPostingRefusal.create({
    data: { ...keyFor(referenceId), kind: MJ.kind, chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: 'r' },
    select: { id: true },
  })
  return row.id
}
const cleanup = (db: Db, referenceId: string) => async () => {
  await db.accountingSyncLog.deleteMany({ where: { referenceId } })
  await db.accountingPostingRefusal.deleteMany({ where: { referenceId } })
}
async function markIt(db: Db, mark: Awaited<ReturnType<typeof loadDeps>>['mark'], id: string, userId = 'op-A') {
  const took = await db.$transaction((tx) => mark.claimPostingForHandPosting(tx as never, { id, userId }), TX)
  assert.equal(took.ok, true, 'PRECONDITION: claimed')
  const done = await db.$transaction((tx) => mark.markPostingHandled(tx as never, { id, userId, note: 'MJ-1' }), TX)
  assert.equal(done.ok, true, 'PRECONDITION: marked')
  return done
}
const enqueue = async (db: Db, create: Awaited<ReturnType<typeof loadDeps>>['createAccountingSyncLogRow'], referenceId: string) =>
  (await db.$transaction((tx) => create<{ id: string }>(tx, {
    connector: 'xero', type: MJ.type as never, status: 'PENDING', attemptStampingCustodyAt: new Date(),
    referenceType: MJ.referenceType, referenceId, payload: { narration: `unmark probe ${referenceId}` },
  }), TX)).row

test('[unmark] mark -> unmark: suppression cleared, row reopened, cancelled rows stay cancelled, the next attempt is not refused and a re-refusal is recorded',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const { db, mark, createAccountingSyncLogRow, recordAccountingPostingRefusal } = await loadDeps()
    const referenceId = probeId('roundtrip')
    t.after(cleanup(db, referenceId))
    const id = await seed(db, referenceId)
    // A queued, never-claimed row the mark will cancel.
    const pending = await db.accountingSyncLog.create({
      data: { connector: 'xero', type: MJ.type as never, status: 'PENDING', referenceType: MJ.referenceType, referenceId, payload: {}, attemptStampingCustodyAt: new Date() },
      select: { id: true },
    })
    await markIt(db, mark, id) // the claim cancels the unsent row; the mark resolves and suppresses
    assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: pending.id }, select: { status: true } })).status, 'CANCELLED', 'PRECONDITION: cancelled by the mark act')
    const after = await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.ok(after.suppressedAt && after.resolvedAt, 'PRECONDITION: suppressed and resolved')
    assert.equal(await enqueue(db, createAccountingSyncLogRow, referenceId), null, 'PRECONDITION: while marked, an enqueue is refused')

    const unmarked = await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX)
    assert.equal(unmarked.ok, true)
    if (unmarked.ok) {
      assert.equal(unmarked.wasSuppressed, true)
      assert.equal(unmarked.markedBy, 'op-A')
    }
    const reopened = await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.equal(reopened.suppressedAt, null)
    assert.equal(reopened.resolvedAt, null)
    assert.equal(reopened.resolution, null)
    assert.equal(reopened.resolvedBy, null)
    assert.equal(reopened.resolutionNote, null)
    assert.equal(reopened.handPostClaimedAt, null)

    // Owner ruling: the cancelled row is NOT revived.
    const stillCancelled = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: pending.id }, select: { status: true } })
    assert.equal(stillCancelled.status, 'CANCELLED')
    assert.equal(await db.accountingSyncLog.count({ where: { referenceId, status: 'PENDING' } }), 0, 'nothing was re-queued by the unmark')

    // The next normal attempt is judged afresh: a refusal is RE-RAISED on the reopened row ...
    const countBefore = reopened.refusedCount
    const outcome = await recordAccountingPostingRefusal(db as never, keyFor(referenceId), RECORD)
    assert.equal(outcome.recorded, true, `the refusal is recorded again: ${JSON.stringify(outcome)}`)
    const raised = await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.equal(raised.resolvedAt, null)
    assert.ok(raised.refusedCount > countBefore, 'and counted')
    // ... and an enqueue is no longer refused as handled-by-hand.
    const queued = await enqueue(db, createAccountingSyncLogRow, referenceId)
    assert.ok(queued, 'the unmarked key is no longer suppressed')
  })

test('[unmark] unmark of a row that is not marked is a clear error and writes nothing',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const { db, mark } = await loadDeps()
    const referenceId = probeId('not-marked')
    t.after(cleanup(db, referenceId))
    const id = await seed(db, referenceId)
    const outstanding = await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX)
    assert.deepEqual({ ok: outstanding.ok, code: (outstanding as { code?: string }).code }, { ok: false, code: 'not_marked' })
    // Closed by IMS (queued) is not "marked" either.
    await db.accountingPostingRefusal.update({ where: { id }, data: { resolvedAt: new Date(), resolution: 'queued' } })
    const queued = await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX)
    assert.equal((queued as { code?: string }).code, 'not_marked')
    assert.equal((await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })).resolution, 'queued')
    const missing = await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id: 'no-such-row', userId: 'op-B' }), TX)
    assert.equal((missing as { code?: string }).code, 'not_found')
    // And a second unmark after a real one.
    await db.accountingPostingRefusal.update({ where: { id }, data: { resolution: null, resolvedAt: null } })
    await markIt(db, mark, id)
    assert.equal((await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX)).ok, true)
    const again = await db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX)
    assert.equal((again as { code?: string }).code, 'not_marked', 'a second unmark is a no-op error')
  })

test('[unmark] two concurrent unmarks reopen the row once; a concurrent unmark and re-mark are serialised by the per-key lock',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const { db, mark } = await loadDeps()
    const referenceId = probeId('race')
    t.after(cleanup(db, referenceId))
    const id = await seed(db, referenceId)
    await markIt(db, mark, id)

    const results = await Promise.all([
      db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX),
      db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-C' }), TX),
    ])
    assert.equal(results.filter((r) => r.ok).length, 1, 'exactly one unmark wins')
    assert.equal(results.filter((r) => !r.ok && r.code === 'not_marked').length, 1, 'the other finds nothing marked (it queued on the lock and read the committed state)')

    // Unmark racing a fresh claim+mark cycle: whatever order the lock yields, the end state is one of the two
    // consistent ones (never resolved with the suppression missing, never reopened with it set).
    await Promise.all([
      db.$transaction((tx) => mark.claimPostingForHandPosting(tx as never, { id, userId: 'op-A' }), TX),
      db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX),
    ])
    const marker = await db.$transaction((tx) => mark.markPostingHandled(tx as never, { id, userId: 'op-A', note: null }), TX)
    assert.equal(marker.ok, true)
    const [u1, u2] = await Promise.all([
      db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }), TX),
      db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-C' }), TX),
    ])
    assert.equal([u1, u2].filter((r) => r.ok).length, 1)
    const end = await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.equal(end.resolvedAt === null, end.suppressedAt === null, 'resolved and suppressed always travel together on a one-posting key')
  })
