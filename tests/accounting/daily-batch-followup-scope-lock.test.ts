import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { startScratch, type Scratch } from '../first-load/apply-scratch'
// The application modules are imported inside the arms: the database client must be created AFTER startScratch has pointed DATABASE_URL at the scratch cluster.

/**
 * The daily-batch enqueue and the settlement of a DailyBatch row are ORDERED by the follow-up scope lock.
 *
 * Settlement takes `lockFollowUpScope` for the row's scope before it reads siblings and voids the shared
 * mirror. The enqueue (`createPendingSyncLog`) creates the DAILY_BATCH_* row and its mirror in one
 * transaction; if it does not take the same lock, the pair serialises nothing. This runs the REAL enqueue
 * against a real PostgreSQL cluster while a second transaction holds the scope lock, and asserts that the
 * enqueue waits for it - and that an unrelated batch does not (so the wait is the lock, not the harness).
 * The source-level census in followup-scope-lock.test.ts pins the lock's position inside the function.
 */

let s: Scratch
before(async () => { s = await startScratch('dbfl') })
after(async () => { await s?.stop() })

const SCOPE_TYPE = 'DAILY_BATCH_REVENUE_DEFERRAL' as const
const POLL_TIMEOUT_MS = 15000

test('the daily-batch enqueue waits for a transaction holding the same scope lock, and an unrelated batch does not', async () => {
  const { createPendingSyncLog } = await import('@/lib/connectors/xero/daily-sync')
  const { lockFollowUpScope, followUpScopeLockId } = await import('@/lib/domain/accounting/followup-scope-lock')
  const { ACCOUNTING_FOLLOWUP_SCOPE_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')
  const ref = 'A1-2026-12-20-aaaa0001'
  const otherRef = 'A1-2026-12-20-bbbb0002'
  const scope = (referenceId: string) => ({ connector: 'xero', type: SCOPE_TYPE, referenceType: 'DailyBatch', referenceId })
  const params = (referenceId: string) => ({
    type: SCOPE_TYPE,
    referenceId,
    currency: 'GBP',
    payload: { date: '2026-12-20', reference: `Revenue deferral ${referenceId}`, narration: 'scope lock probe', lines: [] },
  })

  // An ordered event log, not wall-clock deltas: what matters is the ORDER of these events.
  const events: string[] = []
  const latch = () => {
    let open!: () => void
    const promise = new Promise<void>((resolve) => { open = resolve })
    return { promise, open }
  }
  const holderHasLock = latch()
  const releaseHolder = latch()

  const holder = s.db.$transaction(async (tx) => {
    await lockFollowUpScope(tx, scope(ref))
    events.push('holder-locked')
    holderHasLock.open()
    await releaseHolder.promise
    events.push('holder-releasing')
  }, { timeout: 60000 })
  await holderHasLock.promise

  const blocked = s.db.$transaction((tx) => createPendingSyncLog(tx, params(ref)), { timeout: 60000 })
    .then((id) => { events.push('enqueue-done'); return id })
  const other = s.db.$transaction((tx) => createPendingSyncLog(tx, params(otherRef)), { timeout: 60000 })
    .then((id) => { events.push('other-done'); return id })

  // Prove the enqueue is BLOCKED on this exact lock: PostgreSQL shows a not-granted advisory lock on the scope's key.
  const waiting = async () => {
    const rows = await s.sql<{ n: string }>(
      `select count(*)::text as n from pg_locks where locktype = 'advisory' and not granted and classid = $1::oid and objid = $2::oid`,
      [ACCOUNTING_FOLLOWUP_SCOPE_LOCK_NAMESPACE >>> 0, followUpScopeLockId(scope(ref)) >>> 0],
    )
    return Number(rows[0]!.n) > 0
  }
  const startedAt = Date.now()
  while (!(await waiting())) {
    assert.ok(Date.now() - startedAt < POLL_TIMEOUT_MS, 'the enqueue never queued on the scope lock (the lock is not taken)')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  // CONTROL: the unrelated batch (a different scope) completes while the holder still holds its lock.
  const otherId = await other
  assert.ok(!events.includes('enqueue-done'), 'the enqueue must still be pending while the lock is held')

  releaseHolder.open()
  const [, blockedId] = await Promise.all([holder, blocked])

  assert.deepEqual(events, ['holder-locked', 'other-done', 'holder-releasing', 'enqueue-done'])
  assert.equal(await s.db.accountingSyncLog.count({ where: { id: { in: [blockedId, otherId] }, referenceType: 'DailyBatch', status: 'PENDING' } }), 2, 'both rows were created')
})
