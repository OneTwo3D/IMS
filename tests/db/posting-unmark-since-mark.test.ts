import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * UNMARK OF A "HANDLED" POSTING ON A REUSED KEY (BILL_PAYMENT), AGAINST A REAL POSTGRES. The unmark must answer "did IMS queue or post
 * this again after the mark?" without comparing a sync row's createdAt (the inserting transaction's START time, from the database) with
 * the mark's time (the application's clock): a payment enqueue that began before the mark and waited on the key lock inserts AFTER the
 * mark with an EARLIER createdAt. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/posting-unmark-since-mark.test.ts would have been skipped.')
}

const TX = { timeout: 30_000, maxWait: 20_000 }
const KIND = 'bill_payment_ledger_settled'
const TYPE = 'BILL_PAYMENT'
const REF_TYPE = 'PurchaseInvoice'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, mark, row] = await Promise.all([
    import('../../lib/db'),
    import('../../lib/domain/accounting/posting-mark-handled'),
    import('../../lib/domain/accounting/sync-log-row'),
  ])
  return { db, mark, createAccountingSyncLogRow: row.createAccountingSyncLogRow }
}
type Deps = Awaited<ReturnType<typeof load>>
type Db = Deps['db']

const probeId = (label: string) => `UNMARK-${label}-${process.pid}-${randomUUID()}`
const payload = (referenceId: string) => ({ accountingInvoiceId: `bill-${referenceId}`, bankAccountId: 'bank-1', amount: 100, currency: 'GBP' })

async function seed(db: Db, referenceId: string): Promise<string> {
  const row = await db.accountingPostingRefusal.create({
    data: { type: TYPE, referenceType: REF_TYPE, referenceId, scope: '', kind: KIND, chartConnector: 'xero', activeConnector: 'xero', reason: 'bill_settled', committed: 'c', remedy: 'r' },
    select: { id: true },
  })
  return row.id
}
const cleanup = (db: Db, referenceId: string) => async () => {
  await db.accountingSyncLog.deleteMany({ where: { referenceId } }).catch(() => {})
  await db.accountingPostingRefusal.deleteMany({ where: { referenceId } }).catch(() => {})
}
async function claimAndMark(db: Db, mark: Deps['mark'], id: string, userId = 'op-A') {
  const took = await db.$transaction((tx) => mark.claimPostingForHandPosting(tx as never, { id, userId }), TX)
  assert.equal(took.ok, true, 'PRECONDITION: claimed')
  const done = await db.$transaction((tx) => mark.markPostingHandled(tx as never, { id, userId, note: 'PAY-1' }), TX)
  assert.equal(done.ok, true, 'PRECONDITION: marked')
}
const unmark = (db: Db, mark: Deps['mark'], id: string, userId = 'op-B') => db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId }), TX)
const enqueueIn = (tx: unknown, create: Deps['createAccountingSyncLogRow'], referenceId: string) =>
  create<{ id: string }>(tx as never, { connector: 'xero', type: TYPE as never, status: 'PENDING', attemptStampingCustodyAt: new Date(), referenceType: REF_TYPE, referenceId, payload: payload(referenceId) })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll until some other session is waiting on an advisory lock (the enqueue queued behind the mark). */
async function waitForLockWaiter(db: Db) {
  for (let i = 0; i < 200; i += 1) {
    const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
    if (Number(rows[0]?.n ?? 0) > 0) return
    await sleep(25)
  }
  throw new Error('no enqueue ever waited on the posting-key lock: the interleaving was not reproduced')
}

/**
 * The interleaving: an enqueue transaction OPENS (its createdAt is fixed to that moment), the mark then takes the key lock and holds it, the enqueue
 * reaches the key lock and WAITS, the mark commits, the enqueue inserts. The row's createdAt is earlier than the mark's time.
 */
async function enqueueWaitingBehindTheMark(deps: Deps, id: string, referenceId: string, finish: (tx: unknown, rowId: string) => Promise<void> = async () => {}) {
  const { db, mark, createAccountingSyncLogRow } = deps
  let openGate!: () => void
  const opened = new Promise<void>((resolve) => { openGate = resolve })
  let releaseMark!: () => void
  const markMayCommit = new Promise<void>((resolve) => { releaseMark = resolve })
  let rowId = ''
  // 1. the enqueue's transaction opens and fixes its start time ...
  const enqueue = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1`
    openGate()
    await sleep(150) // ... and has not yet asked for the key lock when the mark begins
    const made = await enqueueIn(tx, createAccountingSyncLogRow, referenceId)
    rowId = made.row?.id ?? ''
    await finish(tx, rowId)
  }, TX)
  await opened
  await sleep(50)
  // 2. the mark takes the key lock (its own clock is read now, later than the enqueue's transaction start) and holds it until released
  const marking = db.$transaction(async (tx) => {
    const done = await mark.markPostingHandled(tx as never, { id, userId: 'op-A', note: 'PAY-1' })
    assert.equal(done.ok, true, 'PRECONDITION: marked')
    await markMayCommit
  }, TX)
  await waitForLockWaiter(db)
  releaseMark()
  await Promise.all([marking, enqueue])
  return rowId
}

test('[db] unmark: a payment enqueue that began before the mark and waited on the key lock is a row SINCE the mark, however its createdAt reads', { skip }, async (t) => {
  const deps = await load()
  const { db, mark } = deps
  for (const status of ['PENDING', 'SYNCED'] as const) {
    const referenceId = probeId(`skew-${status}`)
    t.after(cleanup(db, referenceId))
    const id = await seed(db, referenceId)
    const took = await db.$transaction((tx) => mark.claimPostingForHandPosting(tx as never, { id, userId: 'op-A' }), TX)
    assert.equal(took.ok, true, 'PRECONDITION: claimed')
    const rowId = await enqueueWaitingBehindTheMark(deps, id, referenceId, async (tx, created) => {
      // Prisma fills createdAt from the APPLICATION's clock at the insert; a database default (CURRENT_TIMESTAMP) or an application node whose clock runs behind
      // stamps the row with an earlier time. Stamp it the way the database default does (this transaction's start) so the clock comparison is what the test exercises.
      await (tx as Db).$executeRaw`UPDATE accounting_sync_logs SET "createdAt" = now() WHERE id = ${created}`
      if (status === 'SYNCED') {
        await (tx as Db).accountingSyncLog.update({ where: { id: created }, data: { status: 'SYNCED', externalTransactionId: 'XERO-PAY-9', attemptRevision: 1 } })
      }
    })
    assert.ok(rowId, `PRECONDITION: the enqueue inserted its row (${status})`)
    const [marked, later] = await Promise.all([
      db.accountingPostingRefusal.findUniqueOrThrow({ where: { id }, select: { resolvedAt: true, markedSyncRowIds: true } }),
      db.accountingSyncLog.findUniqueOrThrow({ where: { id: rowId }, select: { createdAt: true, status: true } }),
    ])
    assert.ok(marked.resolvedAt, 'PRECONDITION: marked')
    assert.ok(later.createdAt.getTime() < marked.resolvedAt.getTime(), `PRECONDITION (the guard is not vacuous): the row's createdAt ${later.createdAt.toISOString()} is BEFORE the mark's time ${marked.resolvedAt.toISOString()}`)
    assert.equal((marked.markedSyncRowIds as string[]).includes(rowId), false, 'the mark did not see a row that was inserted after it')

    const result = await unmark(db, mark, id)
    assert.equal(result.ok, false, `${status}: the unmark refuses`)
    assert.equal((result as { code?: string }).code, 'posted_since_mark')
    assert.match((result as { message: string }).message, new RegExp(rowId))
    const after = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: rowId }, select: { status: true } })
    assert.equal(after.status, status, 'the later payment is NOT cancelled')
    assert.ok((await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })).resolvedAt, 'still marked')
  }
})

test('[db] unmark: history from before the mark is not a reason to refuse; rows after it that may have reached the ledger are, and are named', { skip }, async (t) => {
  const { db, mark } = await load()
  const referenceId = probeId('history')
  t.after(cleanup(db, referenceId))
  const id = await seed(db, referenceId)
  const base = { connector: 'xero', type: TYPE, referenceType: REF_TYPE, referenceId, payload: payload(referenceId) }
  await db.accountingSyncLog.create({ data: { ...base, status: 'SYNCED', externalTransactionId: 'XERO-PAY-1', attemptRevision: 1 } as never })
  await claimAndMark(db, mark, id)
  const clean = await unmark(db, mark, id)
  assert.equal(clean.ok, true, 'a payment that was already posted before the mark is history')
  const reopened = await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
  assert.equal(reopened.markedSyncRowIds, null, 'the recorded set is cleared with the reopen')

  // Mark again, then add rows the way a later attempt would leave them.
  await db.$transaction((tx) => mark.markPostingHandled(tx as never, { id, userId: 'op-B', note: 'PAY-2' }), TX)
  const unproven = await db.accountingSyncLog.create({ data: { ...base, status: 'CANCELLED', attemptRevision: 1 } as never, select: { id: true } })
  const refused = await unmark(db, mark, id)
  assert.equal((refused as { code?: string }).code, 'posted_since_mark')
  assert.match((refused as { message: string }).message, new RegExp(unproven.id))
  assert.match((refused as { message: string }).message, /nothing on the row says whether it reached the ledger/)
  const asserted = await db.accountingSyncLog.create({ data: { ...base, status: 'CANCELLED', attemptRevision: 1, settlementBasis: 'OPERATOR_ASSERTION' } as never, select: { id: true } })
  const refusedAgain = await unmark(db, mark, id)
  assert.match((refusedAgain as { message: string }).message, new RegExp(asserted.id))
  assert.match((refusedAgain as { message: string }).message, /settled by an operator as NOT posted/)
})

test('[db] unmark vs a processor claiming a queued payment: the unmark refuses either way, cancels nothing and leaves the claim intact', { skip }, async (t) => {
  const { db, mark } = await load()
  const referenceId = probeId('claim-race')
  t.after(cleanup(db, referenceId))
  const id = await seed(db, referenceId)
  await claimAndMark(db, mark, id)
  const queued = await db.accountingSyncLog.create({
    data: { connector: 'xero', type: TYPE, status: 'PENDING', referenceType: REF_TYPE, referenceId, payload: payload(referenceId), attemptStampingCustodyAt: new Date() } as never,
    select: { id: true },
  })
  // A live row is "cannot happen" for a row the mark saw (the mark cancels or refuses it), so the state is forced: the row is put INTO the recorded
  // set. The unmark then skips the since-mark branch and reaches the live-row refusal, the only place a reintroduced cancel of a queued row would run.
  await db.accountingPostingRefusal.update({ where: { id }, data: { markedSyncRowIds: [queued.id] } })
  const [unmarked, claimed] = await Promise.all([
    unmark(db, mark, id),
    db.accountingSyncLog.updateMany({ where: { id: queued.id, status: 'PENDING', attemptRevision: 0 }, data: { status: 'PROCESSING', attemptRevision: 1, processingStartedAt: new Date() } }),
  ])
  assert.equal(unmarked.ok, false)
  assert.equal((unmarked as { code?: string }).code, 'may_be_posted', 'refused by the live-row check, not by the since-mark check')
  assert.ok(claimed.count <= 1)
  const row = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: queued.id }, select: { status: true } })
  assert.notEqual(row.status, 'CANCELLED', 'the unmark never cancels the row')
  assert.equal(row.status, claimed.count === 1 ? 'PROCESSING' : 'PENDING')
  assert.ok((await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })).resolvedAt, 'still marked, nothing reopened')
})

test('[db] unmark with a queued payment the mark saw (the "cannot happen" case, forced): refuses as may_be_posted and cancels nothing', { skip }, async (t) => {
  const { db, mark } = await load()
  const referenceId = probeId('live-seen')
  t.after(cleanup(db, referenceId))
  const id = await seed(db, referenceId)
  await claimAndMark(db, mark, id)
  const queued = await db.accountingSyncLog.create({
    data: { connector: 'xero', type: TYPE, status: 'PENDING', referenceType: REF_TYPE, referenceId, payload: payload(referenceId), attemptStampingCustodyAt: new Date() } as never,
    select: { id: true },
  })
  await db.accountingPostingRefusal.update({ where: { id }, data: { markedSyncRowIds: [queued.id] } })
  const result = await unmark(db, mark, id)
  assert.equal(result.ok, false)
  assert.equal((result as { code?: string }).code, 'may_be_posted')
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: queued.id } })).status, 'PENDING', 'the queued row is not cancelled')
  assert.ok((await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })).resolvedAt, 'still marked')
})

test('[db] reused key lock order: concurrent enqueue, unmark and mark on one BILL_PAYMENT key never deadlock and never both win', { skip }, async (t) => {
  const { db, mark, createAccountingSyncLogRow } = await load()
  for (let round = 0; round < 5; round += 1) {
    const referenceId = probeId(`lock-${round}`)
    t.after(cleanup(db, referenceId))
    const id = await seed(db, referenceId)
    await claimAndMark(db, mark, id)
    const settled = await Promise.allSettled([
      db.$transaction(async (tx) => (await enqueueIn(tx, createAccountingSyncLogRow, referenceId)).row, TX),
      unmark(db, mark, id, 'op-B'),
      unmark(db, mark, id, 'op-C'),
    ])
    for (const outcome of settled) assert.equal(outcome.status, 'fulfilled', `round ${round}: no deadlock or lock error: ${outcome.status === 'rejected' ? String(outcome.reason) : ''}`)
    const [enqueued, u1, u2] = settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as [{ id: string } | null, { ok: boolean }, { ok: boolean }]
    const wins = [u1, u2].filter((r) => r.ok).length
    assert.ok(wins <= 1, 'two unmarks never both reopen the row')
    // Whichever side the lock admitted first: an unmark that won holds the claim, so the enqueue was declined; an enqueue that won is a row since the mark, so no unmark won.
    assert.equal(wins === 1, enqueued === null, `round ${round}: exactly one of "unmark reopened it" and "the payment was queued"`)
  }
})

test('[db] unmark: a row the mark saw that was retired without proof does not refuse, and is named in the result', { skip }, async (t) => {
  const { db, mark } = await load()
  const referenceId = probeId('retired-seen')
  t.after(cleanup(db, referenceId))
  const id = await seed(db, referenceId)
  const base = { connector: 'xero', type: TYPE, referenceType: REF_TYPE, referenceId, payload: payload(referenceId) }
  const unproven = await db.accountingSyncLog.create({ data: { ...base, status: 'CANCELLED', attemptRevision: 1 } as never, select: { id: true } })
  await claimAndMark(db, mark, id)
  assert.ok(((await db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })).markedSyncRowIds as string[]).includes(unproven.id), 'PRECONDITION: the mark saw the retired row')
  const done = await unmark(db, mark, id)
  assert.equal(done.ok, true, 'a retired row the mark itself saw does not refuse')
  assert.equal((done as { retiredUnproven: string[] }).retiredUnproven.length, 1)
  assert.match((done as { retiredUnproven: string[] }).retiredUnproven[0], new RegExp(unproven.id))
})
