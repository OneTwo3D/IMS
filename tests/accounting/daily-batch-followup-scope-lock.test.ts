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

const HOLD_MS = 600
const SCOPE_TYPE = 'DAILY_BATCH_REVENUE_DEFERRAL' as const

test('the daily-batch enqueue waits for a transaction holding the same scope lock, and an unrelated batch does not', async () => {
  const { createPendingSyncLog } = await import('@/lib/connectors/xero/daily-sync')
  const { lockFollowUpScope } = await import('@/lib/domain/accounting/followup-scope-lock')
  const ref = 'A1-2026-12-20-aaaa0001'
  const otherRef = 'A1-2026-12-20-bbbb0002'
  const scope = (referenceId: string) => ({ connector: 'xero', type: SCOPE_TYPE, referenceType: 'DailyBatch', referenceId })
  const params = (referenceId: string) => ({
    type: SCOPE_TYPE,
    referenceId,
    currency: 'GBP',
    payload: { date: '2026-12-20', reference: `Revenue deferral ${referenceId}`, narration: 'scope lock probe', lines: [] },
  })

  let holderCommittedAt = 0
  let signalHeld!: () => void
  const held = new Promise<void>((resolve) => { signalHeld = resolve })
  const holder = s.db.$transaction(async (tx) => {
    await lockFollowUpScope(tx, scope(ref))
    signalHeld()
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS))
    holderCommittedAt = Date.now()
  }, { timeout: 20000 })
  await held

  let blockedDoneAt = 0
  let otherDoneAt = 0
  const blocked = s.db.$transaction((tx) => createPendingSyncLog(tx, params(ref)), { timeout: 20000 })
    .then((id) => { blockedDoneAt = Date.now(); return id })
  const other = s.db.$transaction((tx) => createPendingSyncLog(tx, params(otherRef)), { timeout: 20000 })
    .then((id) => { otherDoneAt = Date.now(); return id })
  const [, blockedId, otherId] = await Promise.all([holder, blocked, other])

  assert.ok(blockedDoneAt >= holderCommittedAt - 5, `the enqueue must have waited for the held scope lock (enqueue done ${blockedDoneAt}, holder committed ${holderCommittedAt})`)
  assert.ok(otherDoneAt < holderCommittedAt, 'CONTROL: a different batch is a different scope and is not held up')
  assert.equal(await s.db.accountingSyncLog.count({ where: { id: { in: [blockedId, otherId] }, referenceType: 'DailyBatch', status: 'PENDING' } }), 2, 'both rows were created')
})
