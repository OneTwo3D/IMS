import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_JOURNAL_UNSETTLED as UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A REFUSED REFUND CREDIT NOTE CAN BE SETTLED. A credit note whose only attempt FAILED, was cancelled without proof or was recorded "not
 * posted" is not queued again, and until now that left the refund marked for retry for ever, with every further refund of the order refused.
 * One exception-inbox row per posting, the existing take / mark / settle / retry steps, and never a second credit note. Real Postgres, the
 * app's own refund, retry, settlement and inbox actions. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: '00000000-0000-4000-8000-0000000000c7', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const actions = () => import('@/app/actions/sales')

async function withOrder(body: (s: ShopRefundScenario) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), {})
  const db = s.db
  let zeroRateId: string | undefined
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-cn-way-out@example.invalid', name: 'cn way out', passwordHash: 'x' }, update: {} })
    const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    zeroRateId = zero.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await body(s)
  } finally {
    const refunds = await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: [s.orderId, ...refunds.map((r) => r.id)] } } })
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await db.setting.deleteMany({ where: { key: { in: ['waiting_refund_retry_cursor', 'refund_delete_enabled'] } } })
    await s.clean()
    if (zeroRateId) await db.taxRate.delete({ where: { id: zeroRateId } })
    await db.user.deleteMany({ where: { id: session.user.id } })
  }
}

/** Every journal but the credit note posts. */
const postJournals = (s: ShopRefundScenario) => s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING', type: { not: 'CREDIT_NOTE' } }, data: { status: 'SYNCED' } })

async function createRefund(s: ShopRefundScenario, qty: number) {
  return (await actions()).createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty, totalBase: qty * 10, totalForeign: qty * 10 }], 'Customer refund', undefined, undefined)
}
const retry = async (refundId: string) => (await actions()).retryRefundAccounting(refundId)

/** A refund of 2 after the nightly batch: its journals posted, or still on their way (the refund then waits). */
async function refundOfTwo(s: ShopRefundScenario, options: { journals: 'posted' | 'pending' }) {
  const run = await s.rig.runDailyBatchSync()
  assert.deepEqual(run.errors, [])
  if (options.journals === 'posted') await postJournals(s)
  const result = await createRefund(s, 2)
  assert.equal(result.success, true, result.error)
  const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  // Waiting, the first hand-off has not happened yet: the first retry queues the credit note.
  if (options.journals === 'pending' && (await creditNotes(s, refund.id)).length === 0) await retry(refund.id)
  assert.equal((await creditNotes(s, refund.id)).length, 1, 'the credit note was queued once')
  return refund.id
}

type Death = 'FAILED' | 'CANCELLED without proof' | 'recorded as not posted'
const DEATH: Record<Death, Record<string, unknown>> = {
  'FAILED': { status: 'FAILED', attemptRevision: 1, errorMessage: 'socket hang up' },
  'CANCELLED without proof': { status: 'CANCELLED', attemptRevision: 1 },
  'recorded as not posted': { status: 'CANCELLED', attemptRevision: 1, settlementBasis: 'OPERATOR_ASSERTION' },
}
/** The credit note dies, and (the hand-off having been lost after staging) the refund is still marked for retry. */
async function kill(s: ShopRefundScenario, refundId: string, death: Death) {
  await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: DEATH[death] as never })
  await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true } })
}

const creditNotes = (s: ShopRefundScenario, refundId: string) => s.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, select: { id: true, status: true, attemptRevision: true } })
const inbox = (s: ShopRefundScenario, refundId: string) => s.db.accountingPostingRefusal.findMany({ where: { referenceId: refundId } })
const refundState = (s: ShopRefundScenario, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, accountingWarning: true } })

async function openRow(s: ShopRefundScenario, refundId: string) {
  const rows = await inbox(s, refundId)
  assert.equal(rows.length, 1, 'one inbox row for the posting')
  assert.deepEqual({ type: rows[0]!.type, kind: rows[0]!.kind, resolvedAt: rows[0]!.resolvedAt, reason: rows[0]!.reason }, { type: 'CREDIT_NOTE', kind: 'refund_credit_note', resolvedAt: null, reason: 'refund_credit_note_prior_attempt' })
  return rows[0]!
}

async function takeAndMark(rowId: string) {
  const x = await import('@/app/actions/sync-exceptions')
  const taken = await x.claimAccountingPostingRefusalForHandPostingAction(rowId)
  assert.equal(taken.success, true, JSON.stringify(taken))
  const marked = await x.markAccountingPostingRefusalHandledAction(rowId, 'CN-1 found in Xero')
  assert.equal(marked.success, true, JSON.stringify(marked))
}

/** The refund is settled, no second credit note exists, and a further refund of the order is accepted. */
async function assertSettled(s: ShopRefundScenario, refundId: string, resolution: 'handled_manually' | 'queued') {
  const done = await retry(refundId)
  assert.equal(done.success, true, done.error)
  assert.equal((await refundState(s, refundId)).accountingRetryRequired, false)
  assert.equal((await creditNotes(s, refundId)).length, 1, 'never a second credit note')
  assert.deepEqual((await inbox(s, refundId)).map((row) => row.resolution), [resolution])
  await postJournals(s)
  const further = await createRefund(s, 1)
  assert.equal(further.success, true, further.error)
  assert.equal(further.warning, undefined)
}

async function assertRefused(s: ShopRefundScenario, refundId: string) {
  const first = await retry(refundId)
  assert.equal(first.success, false)
  assert.match(first.error ?? '', /CREDIT NOTE NOT SENT/)
  const row = await openRow(s, refundId)
  const again = await retry(refundId)
  assert.equal(again.success, false)
  assert.equal((await openRow(s, refundId)).id, row.id, 'the same row on a repeat')
  assert.equal((await creditNotes(s, refundId)).length, 1, 'nothing was queued')
  assert.equal((await refundState(s, refundId)).accountingWarning, again.error)
  return { row, error: again.error! }
}

for (const death of ['CANCELLED without proof', 'recorded as not posted'] as const) {
  test(`${death}: one inbox row; take, mark handled and Retry Accounting settle the refund, with no second credit note`, { skip }, async () => {
    await withOrder(async (s) => {
      const refundId = await refundOfTwo(s, { journals: 'posted' })
      // Also the case where the first credit note DID reach Xero although IMS does not say so: the operator finds it there and marks it.
      await kill(s, refundId, death)
      const blocked = await createRefund(s, 1)
      assert.equal(blocked.success, false, 'a further refund is refused while this one is unfinished')
      const { row, error } = await assertRefused(s, refundId)
      assert.match(error, /Sync > Exceptions/)
      assert.match(row.remedy, /Follow the steps on this row/)
      await takeAndMark(row.id)
      await assertSettled(s, refundId, 'handled_manually')
    })
  })
}

test('FAILED, and the credit note is in Xero: the take is refused, "It DID post" then Retry Accounting settle it, with no second credit note', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    const { row, error } = await assertRefused(s, refundId)
    assert.match(error, /It DID post/)
    assert.doesNotMatch(row.remedy, /hand posting/i, 'no step that is refused while the row is FAILED')
    const x = await import('@/app/actions/sync-exceptions')
    const taken = await x.claimAccountingPostingRefusalForHandPostingAction(row.id)
    assert.equal(taken.success, false, 'the inbox refuses the take while a FAILED row stands')

    const [creditNote] = await creditNotes(s, refundId)
    const { settleAccountingSyncRow } = await import('@/app/actions/accounting-settlement')
    const settled = await settleAccountingSyncRow(creditNote!.id, { outcome: 'POSTED', externalTransactionId: `xero-cn-${creditNote!.id}`, observedStatus: 'FAILED', observedAttemptRevision: creditNote!.attemptRevision } as never)
    assert.equal(settled.success, true, JSON.stringify(settled))
    await assertSettled(s, refundId, 'queued')
  })
})

test('FAILED, and the credit note is not in Xero: "Retry this entry" then Retry Accounting settle it on the same row', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    await assertRefused(s, refundId)
    const [creditNote] = await creditNotes(s, refundId)
    const { retryFailedAccountingSync } = await import('@/app/actions/accounting-sync')
    const reset = await retryFailedAccountingSync(creditNote!.id, creditNote!.attemptRevision)
    assert.equal(reset.reset, 1, JSON.stringify(reset))
    await assertSettled(s, refundId, 'queued')
  })
})

test('FAILED then recorded as not posted: the same inbox row changes its advice, and take and mark then work', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    const { row: before } = await assertRefused(s, refundId)
    const [creditNote] = await creditNotes(s, refundId)
    const { settleAccountingSyncRow } = await import('@/app/actions/accounting-settlement')
    const settled = await settleAccountingSyncRow(creditNote!.id, { outcome: 'NOT_POSTED', observedStatus: 'FAILED', observedAttemptRevision: creditNote!.attemptRevision } as never)
    assert.equal(settled.success, true, JSON.stringify(settled))
    const { row } = await assertRefused(s, refundId)
    assert.equal(row.id, before.id)
    assert.match(row.remedy, /Follow the steps on this row/)
    await takeAndMark(row.id)
    await assertSettled(s, refundId, 'handled_manually')
  })
})

test('a waiting refund shows the credit note problem beside its waiting text, and finishes once both are dealt with', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'pending' })
    await kill(s, refundId, 'FAILED')
    const waiting = await retry(refundId)
    assert.equal(waiting.success, false)
    assert.ok(waiting.error!.startsWith(UNSETTLED), 'the waiting text is kept')
    assert.match(waiting.error!, /CREDIT NOTE NOT SENT.*It DID post/)
    const row = await openRow(s, refundId)
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { createdAt: new Date(Date.now() - 600_000) } })
    const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')
    await retryWaitingRefundAccounting()
    await retryWaitingRefundAccounting()
    assert.equal((await openRow(s, refundId)).id, row.id, 'the automatic retry keeps one row')
    assert.equal((await refundState(s, refundId)).accountingWarning, waiting.error)

    const [creditNote] = await creditNotes(s, refundId)
    const { settleAccountingSyncRow } = await import('@/app/actions/accounting-settlement')
    const settled = await settleAccountingSyncRow(creditNote!.id, { outcome: 'POSTED', externalTransactionId: `xero-cn-${creditNote!.id}`, observedStatus: 'FAILED', observedAttemptRevision: creditNote!.attemptRevision } as never)
    assert.equal(settled.success, true, JSON.stringify(settled))
    const still = await retry(refundId)
    assert.equal(still.error, UNSETTLED, 'only the waiting text is left')
    assert.deepEqual((await inbox(s, refundId)).map((r) => r.resolution), [null], 'the row stays until the refund finishes its accounting')
    await postJournals(s)
    await assertSettled(s, refundId, 'queued')
  })
})

test('a waiting refund with a cancelled credit note: take and mark, then it finishes after the journals post', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'pending' })
    await kill(s, refundId, 'CANCELLED without proof')
    const waiting = await retry(refundId)
    assert.match(waiting.error!, /CREDIT NOTE NOT SENT.*Sync > Exceptions/)
    await takeAndMark((await openRow(s, refundId)).id)
    assert.equal((await retry(refundId)).error, UNSETTLED, 'a handled credit note is no longer a problem')
    await postJournals(s)
    await assertSettled(s, refundId, 'handled_manually')
  })
})

test('a refund cannot be deleted while its row is open; where one can be deleted with the row still listed, the delete closes it', { skip }, async () => {
  await withOrder(async (s) => {
    // No nightly batch: the refund has no journal, only its credit note.
    const result = await createRefund(s, 2)
    assert.equal(result.success, true, result.error)
    const { id: refundId } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
    await kill(s, refundId, 'CANCELLED without proof')
    await assertRefused(s, refundId)
    await s.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'true' }, update: { value: 'true' } })
    const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
    const remove = () => deleteSalesOrderRefund(s.db, { refundId, actorUserId: null, reason: 'recorded in error' })
    assert.equal((await remove()).success, false, 'an unfinished refund is not deleted')
    await openRow(s, refundId)

    // Credit note posting is switched off: the retry finishes the refund with nothing queued, and the row is still listed. The attempt is
    // then proved never to have left, so the refund can be deleted.
    const before = await s.db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
    await s.db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'off' }, update: { value: 'off' } })
    try {
      const finished = await retry(refundId)
      assert.equal(finished.success, true, finished.error)
      await openRow(s, refundId)
      await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: { abandonedBeforeRemoteCall: true } })
      const deleted = await remove()
      assert.equal(deleted.success, true, JSON.stringify(deleted))
      assert.deepEqual((await inbox(s, refundId)).map((row) => row.resolution), ['refund_deleted'])
    } finally {
      if (before) await s.db.setting.update({ where: { key: before.key }, data: { value: before.value } })
      else await s.db.setting.delete({ where: { key: 'xero_sync_credit_note' } })
    }
  })
})

const inboxData = async () => (await import('@/app/actions/sync-exceptions')).getExceptionInboxData()
/** The page lists the 50 oldest open rows, and the shared test database holds other tests' rows: this one is made the oldest. */
const inboxRow = async (refundId: string) => {
  const { db } = await import('@/lib/db')
  const open = await db.accountingPostingRefusal.findFirst({ where: { referenceId: refundId, resolvedAt: null }, orderBy: { firstRefusedAt: 'asc' }, select: { id: true } })
  if (open) await db.accountingPostingRefusal.update({ where: { id: open.id }, data: { firstRefusedAt: new Date(0) } })
  return (await inboxData()).accountingPostingRefusals.find((row) => row.referenceId === refundId)!
}

/** Credit note posting switched off for the body. */
async function withPostingOff(s: ShopRefundScenario, body: () => Promise<void>) {
  const before = await s.db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
  await s.db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'off' }, update: { value: 'off' } })
  try {
    await body()
  } finally {
    if (before) await s.db.setting.update({ where: { key: before.key }, data: { value: before.value } })
    else await s.db.setting.delete({ where: { key: 'xero_sync_credit_note' } })
  }
}

const settle = async (s: ShopRefundScenario, refundId: string, outcome: 'POSTED' | 'NOT_POSTED') => {
  const [creditNote] = await creditNotes(s, refundId)
  const { settleAccountingSyncRow } = await import('@/app/actions/accounting-settlement')
  const settled = await settleAccountingSyncRow(creditNote!.id, {
    outcome, ...(outcome === 'POSTED' ? { externalTransactionId: `xero-cn-${creditNote!.id}` } : {}),
    observedStatus: 'FAILED', observedAttemptRevision: creditNote!.attemptRevision,
  } as never)
  assert.equal(settled.success, true, JSON.stringify(settled))
}

const closeRow = async (rowId: string) => (await import('@/app/actions/sync-exceptions')).closeRecordedRefundCreditNoteRefusalAction(rowId)

test('an existing row shows its credit note and order numbers, looked up when the page loads; a missing refund or number does not break it', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'CANCELLED without proof')
    await assertRefused(s, refundId)
    // Stored after the row was written.
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { creditNoteNumber: `CN-LATE-${refundId.slice(-6)}` } })
    const { orderNumber } = await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { orderNumber: true } })
    const expected = { creditNoteNumber: `CN-LATE-${refundId.slice(-6)}`, orderNumber, orderId: s.orderId }
    assert.deepEqual((await inboxRow(refundId)).refundRef, expected)
    const x = await import('@/app/actions/sync-exceptions')
    const taken = await x.claimAccountingPostingRefusalForHandPostingAction((await inboxRow(refundId)).id)
    assert.equal(taken.success, true, JSON.stringify(taken))
    assert.deepEqual((await inboxData()).accountingHandPostClaims.find((c) => c.referenceId === refundId)?.refundRef, expected)

    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { orderNumber: null, externalOrderNumber: null } })
    assert.deepEqual((await inboxRow(refundId)).refundRef, { ...expected, orderNumber: null })

    const gone = `gone-${refundId}`
    await s.db.accountingPostingRefusal.updateMany({ where: { referenceId: refundId }, data: { referenceId: gone } })
    try {
      assert.equal((await inboxRow(gone)).refundRef, null)
    } finally {
      await s.db.accountingPostingRefusal.deleteMany({ where: { referenceId: gone } })
    }
  })
})

test('posting off, cancelled credit note: the row says what is true now, and take and mark close it', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'CANCELLED without proof')
    await assertRefused(s, refundId)
    assert.match((await inboxRow(refundId)).remedy, /Follow the steps on this row/, 'posting on: the stored remedy')
    await withPostingOff(s, async () => {
      assert.match((await inboxRow(refundId)).remedy, /switched off/)
      assert.equal((await retry(refundId)).success, true)
      const row = await inboxRow(refundId)
      assert.match(row.remedy, /shows no "Retry Accounting" button/)
      assert.equal(row.closable, false)
      assert.equal((await closeRow(row.id)).success, false, 'nothing records it as posted')
      await takeAndMark(row.id)
      assert.deepEqual((await inbox(s, refundId)).map((r) => r.resolution), ['handled_manually'])
      assert.equal((await creditNotes(s, refundId)).length, 1)
    })
  })
})

test('posting off, FAILED credit note that is in Xero: "It DID post" then "Close this row"; nothing is queued', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    await assertRefused(s, refundId)
    await withPostingOff(s, async () => {
      assert.equal((await retry(refundId)).success, true)
      const failed = await inboxRow(refundId)
      assert.equal(failed.closable, false)
      assert.equal((await closeRow(failed.id)).success, false, 'a FAILED row is not a posted one')
      await settle(s, refundId, 'POSTED')
      const row = await inboxRow(refundId)
      assert.equal(row.closable, true)
      assert.equal(row.handPostOrder, null, 'no hand posting is asked for')
      assert.match(row.remedy, /"Close this row"/)
      const x = await import('@/app/actions/sync-exceptions')
      assert.equal((await x.claimAccountingPostingRefusalForHandPostingAction(row.id)).success, false, 'the take is refused: before this there was no way out')
      const closed = await closeRow(row.id)
      assert.equal(closed.success, true, JSON.stringify(closed))
      assert.deepEqual((await inbox(s, refundId)).map((r) => r.resolution), ['queued'])
      assert.equal((await creditNotes(s, refundId)).length, 1, 'never a second credit note')
      assert.equal((await closeRow(row.id)).success, false, 'once')
    })
  })
})

test('"Close this row" is refused while the refund is unfinished, while a posting is on its way, and while somebody holds the row', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    const { row } = await assertRefused(s, refundId)
    const [creditNote] = await creditNotes(s, refundId)
    const setRefund = (accountingRetryRequired: boolean) => s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired } })
    const setNote = (data: Record<string, unknown>) => s.db.accountingSyncLog.update({ where: { id: creditNote!.id }, data: data as never })
    await setNote({ status: 'SYNCED', externalTransactionId: `xero-cn-${creditNote!.id}` })
    assert.equal((await closeRow(row.id)).success, false, 'the refund still has "Retry Accounting", which clears the row itself')
    assert.equal((await inboxRow(refundId)).closable, false)
    await setRefund(false)
    assert.equal((await inboxRow(refundId)).closable, true)
    await setNote({ status: 'PENDING', externalTransactionId: null })
    assert.equal((await closeRow(row.id)).success, false, 'queued is not posted')
    await setNote({ status: 'SYNCED', externalTransactionId: `xero-cn-${creditNote!.id}` })
    await s.db.accountingPostingRefusal.update({ where: { id: row.id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: session.user.id } })
    const held = await closeRow(row.id)
    assert.equal(held.success, false, 'somebody is in the ledger')
    assert.match((held as { error: string }).error, /Release it first/)
    assert.equal((await inboxRow(refundId)).closable, false)
    await s.db.accountingPostingRefusal.update({ where: { id: row.id }, data: { handPostClaimedAt: null, handPostClaimedBy: null, kind: 'refund_cogs_reversal' } })
    assert.equal((await closeRow(row.id)).success, false, 'only a credit note row')
    await s.db.accountingPostingRefusal.update({ where: { id: row.id }, data: { kind: 'refund_credit_note' } })
    assert.equal((await closeRow(row.id)).success, true)
  })
})

test('deleting a refund leaves a credit-note row that somebody holds to them', { skip }, async () => {
  await withOrder(async (s) => {
    const result = await createRefund(s, 2)
    assert.equal(result.success, true, result.error)
    const { id: refundId } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
    await kill(s, refundId, 'CANCELLED without proof')
    const { row } = await assertRefused(s, refundId)
    await s.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'true' }, update: { value: 'true' } })
    const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
    await withPostingOff(s, async () => {
      assert.equal((await retry(refundId)).success, true)
      const x = await import('@/app/actions/sync-exceptions')
      assert.equal((await x.claimAccountingPostingRefusalForHandPostingAction(row.id)).success, true)
      await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: { abandonedBeforeRemoteCall: true } })
      const deleted = await deleteSalesOrderRefund(s.db, { refundId, actorUserId: null, reason: 'recorded in error' })
      assert.equal(deleted.success, true, JSON.stringify(deleted))
      const [left] = await inbox(s, refundId)
      assert.equal(left!.resolvedAt, null)
      assert.equal(left!.handPostClaimedBy, session.user.id)
      assert.match((await inboxRow(refundId)).remedy, /refund has since been deleted/)
      // Released, and even with a posted row behind it, a deleted refund's row is not one to "close".
      assert.equal((await x.releaseAccountingPostingRefusalHandPostClaimAction(row.id)).success, true)
      await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: { status: 'SYNCED', externalTransactionId: `xero-cn-${refundId}` } })
      assert.equal((await inboxRow(refundId)).closable, false)
      assert.equal((await closeRow(row.id)).success, false)
    })
  })
})

test('an unexpected retry failure names the credit note problem only while credit note posting is on', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    // The write that finishes the refund is refused by the database: the retry ends in its catch.
    await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_refund_finish() RETURNS trigger AS $$ BEGIN IF NEW.id = '${refundId}' AND NEW.accounting_retry_required = false THEN RAISE EXCEPTION 'refund finish refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
    await s.db.$executeRawUnsafe('CREATE TRIGGER refuse_refund_finish BEFORE UPDATE ON sales_order_refunds FOR EACH ROW EXECUTE FUNCTION refuse_refund_finish()')
    try {
      await withPostingOff(s, async () => {
        const off = await retry(refundId)
        assert.equal(off.success, false)
        assert.match(off.error!, /refund finish refused/)
        assert.doesNotMatch(off.error!, /CREDIT NOTE NOT SENT/)
      })
      const on = await retry(refundId)
      assert.match(on.error ?? '', /CREDIT NOTE NOT SENT/)
    } finally {
      await s.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_refund_finish ON sales_order_refunds')
    }
  })
})

test('a waiting chargeback whose credit note was marked handled is neither "still pending retry" nor a hidden retry', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'pending' })
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { chargeback: true } })
    await kill(s, refundId, 'CANCELLED without proof')
    await retry(refundId)
    const { raiseChargebackForReversedOrder } = await actions()
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const ask = () => raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    const { collectAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
    const marked = async () => (await collectAccountingInvariantRows()).markedHandledCreditNoteRefundIds?.has(refundId) ?? false
    assert.equal((await ask()).error, 'chargeback exists but its accounting reversal is still pending retry')
    assert.equal(await marked(), false)
    await takeAndMark((await openRow(s, refundId)).id)
    assert.equal((await retry(refundId)).error, UNSETTLED)
    assert.deepEqual(await ask(), { raised: false, reason: 'chargeback already exists' })
    assert.equal(await marked(), true)
  })
})

/** The credit note posted, its id written back onto the refund, and the sync rows of the refund then removed by data retention. */
async function postedAndRemoved(s: ShopRefundScenario, refundId: string) {
  await s.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'SYNCED', externalTransactionId: `xero-cn-${refundId}` } })
  await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingCreditNoteId: `xero-cn-${refundId}`, accountingCreditNoteConnector: 'xero' } })
  await s.db.accountingSyncLog.deleteMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' } })
}

test('the credit note is recorded on the refund and its posted row is gone: Retry Accounting sends no second one, queues what is still owed and clears the flag', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    // A journal of this refund that never reached the queue: recorded on the refund, as a failed hand-off leaves it.
    const journals = await s.db.accountingSyncLog.findMany({ where: { referenceId: refundId, type: { not: 'CREDIT_NOTE' } } })
    assert.ok(journals.length > 0, 'the refund posts a journal beside its credit note')
    const owed = journals.map((row) => {
      const { _idempotencyKey, ...payload } = row.payload as Record<string, unknown>
      return { type: row.type, referenceType: row.referenceType, referenceId: row.referenceId, payload, idempotencyKey: _idempotencyKey as string, chartConnector: 'xero' }
    })
    await postedAndRemoved(s, refundId)
    await s.db.accountingSyncLog.deleteMany({ where: { referenceId: refundId } })
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true, accountingRetrySyncs: JSON.parse(JSON.stringify(owed)) } })

    const done = await retry(refundId)
    assert.equal(done.success, true, done.error)
    assert.equal((await creditNotes(s, refundId)).length, 0, 'never a second credit note')
    const queued = await s.db.accountingSyncLog.findMany({ where: { referenceId: refundId }, select: { type: true } })
    assert.deepEqual(queued.map((row) => row.type).sort(), journals.map((row) => row.type).sort(), 'the journals still owed are queued')
    assert.equal((await refundState(s, refundId)).accountingRetryRequired, false)
    assert.equal((await refundState(s, refundId)).accountingWarning, null)
  })
})

test('an open credit note inbox row closes when the refund already has its credit note', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'FAILED')
    await assertRefused(s, refundId)
    await postedAndRemoved(s, refundId)
    await assertSettledWithoutCreditNote(s, refundId)
  })
})

async function assertSettledWithoutCreditNote(s: ShopRefundScenario, refundId: string) {
  const done = await retry(refundId)
  assert.equal(done.success, true, done.error)
  assert.equal((await creditNotes(s, refundId)).length, 0, 'never a second credit note')
  assert.deepEqual((await inbox(s, refundId)).map((row) => row.resolution), ['queued'])
}

test('a redelivered storefront refund whose credit note is recorded and whose posted row is gone queues no second one', { skip }, async () => {
  await withOrder(async (s) => {
    await s.rig.runDailyBatchSync()
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const externalRefundId = 700_000_000 + Math.floor(Math.random() * 1_000_000)
    const deliver = async () => (await actions()).createRefund(
      s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 2, totalBase: 20, totalForeign: 20 }], 'Customer refund', undefined,
      { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId },
    )
    const first = await deliver()
    assert.equal(first.success, true, first.error)
    const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
    assert.equal((await creditNotes(s, refund.id)).length, 1)
    await postedAndRemoved(s, refund.id)

    const again = await deliver()
    assert.equal(again.success, true, again.error)
    assert.equal((await creditNotes(s, refund.id)).length, 0, 'never a second credit note')
  })
})

test('two Retry Accounting runs at once queue one credit note', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await s.db.accountingSyncLog.deleteMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' } })
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true } })
    await Promise.all([retry(refundId), retry(refundId)])
    assert.equal((await creditNotes(s, refundId)).length, 1)
  })
})
