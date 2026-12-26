import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A REFUND'S POSTED JOURNALS ARE NOT POSTED AGAIN AFTER DATA RETENTION. A refund still marked for retry can queue its journals again, and the only
 * thing that stops a second posting is the old row. The real refund action, the real retention job over old rows and the real Retry Accounting.
 * Real Postgres. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: '00000000-0000-4000-8000-0000000000c9', role: 'ADMIN' } }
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
const TRIGGER = 'test_refund_discharge_fails'

async function withOrder(body: (s: ShopRefundScenario) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), {})
  const db = s.db
  let zeroRateId: string | undefined
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-journals@example.invalid', name: 'journals', passwordHash: 'x' }, update: {} })
    const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    zeroRateId = zero.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await body(s)
  } finally {
    await allowDischarge(s)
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

/** The hand-off queues everything and then cannot take the retry mark down: the refund stays marked for retry, as after a crash at that point. */
async function failDischarge(s: ShopRefundScenario) {
  await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'discharge fails (test)'; END $$`)
  await s.db.$executeRawUnsafe(`CREATE TRIGGER ${TRIGGER} BEFORE UPDATE ON "sales_order_refunds" FOR EACH ROW WHEN (OLD."accounting_retry_required" AND NOT NEW."accounting_retry_required") EXECUTE FUNCTION ${TRIGGER}()`)
}
async function allowDischarge(s: ShopRefundScenario) {
  await s.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRIGGER} ON "sales_order_refunds"`)
}

/** The connector posts everything queued, and writes a credit note's ledger id back onto its refund. */
async function post(s: ShopRefundScenario) {
  const queued = await s.db.accountingSyncLog.findMany({ where: { status: 'PENDING' }, select: { id: true, type: true, referenceId: true } })
  for (const row of queued) {
    const externalTransactionId = `xero-${row.id}`
    await s.db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'SYNCED', syncedAt: new Date(), externalTransactionId } })
    if (row.type === 'CREDIT_NOTE') await s.db.salesOrderRefund.update({ where: { id: row.referenceId }, data: { accountingCreditNoteId: externalTransactionId } })
  }
}

const rowsOf = async (s: ShopRefundScenario, referenceId: string) => (await s.db.accountingSyncLog.findMany({ where: { referenceId }, select: { id: true, type: true, status: true, payload: true, backReferenceEvidenceCompactedAt: true } }))
  .sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))
const shape = (rows: Array<{ type: string; status: string }>) => rows.map((row) => `${row.type}:${row.status}`)
const flagged = async (s: ShopRefundScenario, refundId: string) => (await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })).accountingRetryRequired

/** Older than the default six month window. */
async function age(s: ShopRefundScenario, referenceId: string) {
  const old = new Date(Date.now() - 250 * 86_400_000)
  await s.db.accountingSyncLog.updateMany({ where: { referenceId }, data: { createdAt: old, syncedAt: old } })
}
const runRetention = async () => (await import('@/lib/data-retention')).purgeExpiredData()

/**
 * A refund of 3 units of which 2 had shipped and were journalled: a COGS reversal (the 2 returned), a revenue and allocation reversal journal, and a
 * credit note, all posted, the refund left marked for retry.
 */
async function postedAndMarked(s: ShopRefundScenario) {
  await s.batch()
  await s.ship(2)
  await s.batch()
  await post(s)
  await failDischarge(s)
  const result = await (await actions()).createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 3, totalBase: 30, totalForeign: 30 }], 'Customer refund', s.returnsId, { goodsCameBack: true })
  await allowDischarge(s)
  assert.match(result.error ?? '', /discharge fails/, 'the hand-off failed only at its last step')
  const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  await post(s)
  assert.equal(await flagged(s, refund.id), true)
  assert.deepEqual(shape(await rowsOf(s, refund.id)), ['COGS_REVERSAL:SYNCED', 'CREDIT_NOTE:SYNCED', 'UNEARNED_REV_REVERSAL:SYNCED'])
  return refund.id
}

test('a refund marked for retry: retention keeps its posted journals (emptied), Retry Accounting queues none again, and they expire once it is finished', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await postedAndMarked(s)
    const before = await rowsOf(s, refundId)
    // A posted cash-out of the credit note, and a posted journal of no refund that could queue it again.
    await s.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'CREDIT_NOTE_ALLOCATION', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: refundId, externalTransactionId: 'alloc-1', payload: {} } })
    const gone = `gone-${refundId}`
    await s.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'COGS_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: gone, externalTransactionId: 'gone-1', payload: {} } })
    await age(s, refundId)
    await age(s, gone)

    await runRetention()
    assert.equal((await rowsOf(s, gone)).length, 0, 'a row nothing can queue again is still deleted')
    const kept = await rowsOf(s, refundId)
    for (const row of before.filter((r) => r.type !== 'CREDIT_NOTE')) {
      const now = kept.find((r) => r.id === row.id)
      assert.ok(now, `the posted ${row.type} row is kept`)
      assert.ok(now.backReferenceEvidenceCompactedAt, `the ${row.type} row was emptied`)
      assert.equal((now.payload as Record<string, unknown>)._idempotencyKey, (row.payload as Record<string, unknown>)._idempotencyKey)
      assert.equal((now.payload as Record<string, unknown>).lines, undefined, 'no lines are left')
    }

    const done = await (await actions()).retryRefundAccounting(refundId)
    assert.equal(done.success, true, done.error)
    assert.equal(await flagged(s, refundId), false)
    assert.deepEqual(shape(await rowsOf(s, refundId)), ['COGS_REVERSAL:SYNCED', 'CREDIT_NOTE:SYNCED', 'CREDIT_NOTE_ALLOCATION:SYNCED', 'UNEARNED_REV_REVERSAL:SYNCED'], 'nothing was queued a second time')

    await runRetention()
    // The credit note row is held by another rule (its back-reference is not checked yet).
    assert.deepEqual(shape(await rowsOf(s, refundId)), ['CREDIT_NOTE:SYNCED', 'CREDIT_NOTE_ALLOCATION:SYNCED'], 'the finished refund leaves the exemption: its journals expire')
  })
})

test('retention running while Retry Accounting is between its check and its queueing deletes nothing the retry is about to look for', { skip, timeout: 120_000 }, async () => {
  await withOrder(async (s) => {
    const refundId = await postedAndMarked(s)
    await age(s, refundId)
    // Hold the order row: the retry passes its checks and then waits for the lock its COGS journal is queued under.
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let held!: () => void
    const holding = new Promise<void>((resolve) => { held = resolve })
    const lock = s.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "sales_orders" WHERE id = ${s.orderId} FOR UPDATE`
      held()
      await released
    }, { timeout: 90_000 })
    await holding
    const retrying = (await actions()).retryRefundAccounting(refundId)
    try {
      let waiting = 0
      for (let i = 0; i < 100 && waiting === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        waiting = Number((await s.db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!.n)
      }
      assert.ok(waiting > 0, 'the retry is waiting')
      await runRetention()
    } finally {
      release()
    }
    await lock
    const done = await retrying
    assert.equal(done.success, true, done.error)
    assert.deepEqual(shape(await rowsOf(s, refundId)), ['COGS_REVERSAL:SYNCED', 'CREDIT_NOTE:SYNCED', 'UNEARNED_REV_REVERSAL:SYNCED'])
  })
})

const keys = async (s: ShopRefundScenario, refundId: string) => (await rowsOf(s, refundId)).map((row) => `${(row.payload as Record<string, unknown>)._idempotencyKey}:${row.status}`).sort()

/** A refund of 2 unshipped units that waits for its payment: only its allocation journal is sent. */
async function waitingRefund(s: ShopRefundScenario) {
  await s.batch()
  await post(s)
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const result = await (await actions()).createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 2, totalBase: 20, totalForeign: 20 }], 'Customer refund', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, waitForPayment: true })
  assert.equal(result.success, true, result.error)
  const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  await post(s)
  assert.deepEqual(await keys(s, refund.id), [`sales-order-refund:${refund.id}:unearned-reversal:SYNCED`], 'the allocation journal, posted')
  assert.equal(await flagged(s, refund.id), false)
  return refund.id
}
const pay = async (refundId: string) => (await import('@/lib/domain/sales/refund-settlement')).settleRefund(refundId, 'BY_HAND', 20, new Date().toISOString().slice(0, 10))

test('the revenue entry held for payment: queued, the refund left marked for retry, emptied by retention, and not queued again', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await waitingRefund(s)
    await failDischarge(s)
    const paid = await pay(refundId)
    await allowDischarge(s)
    assert.equal(paid.ok, true)
    assert.match(paid.ok ? paid.accountingError ?? '' : '', /discharge fails/)
    await post(s)
    assert.equal(await flagged(s, refundId), true)
    const before = await keys(s, refundId)
    assert.ok(before.includes(`sales-order-refund:${refundId}:unearned-reversal-paid:SYNCED`), before.join())
    await age(s, refundId)
    await runRetention()
    const done = await (await actions()).retryRefundAccounting(refundId)
    assert.equal(done.success, true, done.error)
    assert.deepEqual(await keys(s, refundId), before, 'nothing was queued a second time')
  })
})

test('a refund that only waits for payment keeps nothing: recording the payment queues the held entry, never the journal already sent', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await waitingRefund(s)
    await age(s, refundId)
    await runRetention()
    assert.deepEqual(await keys(s, refundId), [], 'deleted by age as before')
    const paid = await pay(refundId)
    assert.equal(paid.ok, true)
    assert.equal(paid.ok ? paid.accountingError : undefined, undefined)
    const after = await keys(s, refundId)
    assert.deepEqual(after.filter((key) => key.includes(':unearned-reversal:')), [], 'the allocation journal is not queued again')
    assert.ok(after.includes(`sales-order-refund:${refundId}:unearned-reversal-paid:PENDING`), after.join())
  })
})

/** A finished first hand-off whose credit note is in the ledger (its id stored), with an open refused-posting row for it and the refund marked for retry again. */
async function creditNoteExistsWithOpenRow(s: ShopRefundScenario) {
  const refundId = await postedAndMarked(s)
  const { recordRefundCreditNoteRefusal, refundCreditNotePostingKey } = await import('@/lib/domain/accounting/refund-credit-note-refusal')
  await recordRefundCreditNoteRefusal(s.db as never, refundCreditNotePostingKey(refundId), { syncLogId: 'earlier', failed: false })
  return refundId
}
const inboxRow = (s: ShopRefundScenario, refundId: string) => s.db.accountingPostingRefusal.findFirstOrThrow({ where: { referenceId: refundId, type: 'CREDIT_NOTE' } })
const logged = (s: ShopRefundScenario, action: string) => s.db.activityLog.findMany({ where: { entityId: s.orderId, action }, select: { description: true, metadata: true } })
/** The page lists the 50 oldest open rows, and the shared test database holds other tests' rows: this one is made the oldest. */
const rowView = async (s: ShopRefundScenario, rowId: string) => {
  await s.db.accountingPostingRefusal.update({ where: { id: rowId }, data: { firstRefusedAt: new Date(0) } })
  const data = await (await import('@/app/actions/sync-exceptions')).getExceptionInboxData()
  return data.accountingPostingRefusals.find((row) => row.id === rowId)!
}

test('the refund already has its credit note and an operator holds its row: the retry says so, and the row asks for no second one', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await creditNoteExistsWithOpenRow(s)
    const row = await inboxRow(s, refundId)
    await s.db.accountingPostingRefusal.update({ where: { id: row.id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: session.user.id } })
    const done = await (await actions()).retryRefundAccounting(refundId)
    assert.equal(done.success, true, done.error)
    const [warning] = await logged(s, 'refund_credit_note_row_held_but_posted')
    assert.match(warning!.description ?? '', /This refund already has credit note .+ do not add a second credit note/)
    assert.deepEqual(await s.db.activityLog.count({ where: { action: 'accounting_posting_refusal_clear_declined_hand_post_claim', metadata: { path: ['referenceId'], equals: refundId } } }), 0, 'nothing is reported as outstanding')
    const view = await rowView(s, row.id)
    assert.match(view.remedy, /^This refund already has credit note .+\. Do not add a second one in Xero\. Use "Release", then "Close this row"\.$/)
    assert.equal(view.handPostOrder, null)
    assert.equal(view.alreadyPosted, true)
    const kept = await inboxRow(s, refundId)
    assert.deepEqual({ resolvedAt: kept.resolvedAt, deferred: kept.handPostDeferredCount }, { resolvedAt: null, deferred: 0 }, 'the claim is theirs, and nothing was declined behind it')
  })
})

test('the row of an existing credit note cannot be closed (database error): the retry says it failed and stays available, and the next one closes it', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await creditNoteExistsWithOpenRow(s)
    const row = await inboxRow(s, refundId)
    await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'inbox write fails (test)'; END $$`)
    await s.db.$executeRawUnsafe(`CREATE TRIGGER ${TRIGGER}_inbox BEFORE UPDATE ON "accounting_posting_refusals" FOR EACH ROW WHEN (NEW."resolvedAt" IS NOT NULL) EXECUTE FUNCTION ${TRIGGER}()`)
    try {
      const failed = await (await actions()).retryRefundAccounting(refundId)
      assert.equal(failed.success, false)
      assert.equal(await flagged(s, refundId), true, 'still marked for retry')
    } finally {
      await s.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRIGGER}_inbox ON "accounting_posting_refusals"`)
    }
    const done = await (await actions()).retryRefundAccounting(refundId)
    assert.equal(done.success, true, done.error)
    assert.equal((await inboxRow(s, refundId)).resolution, 'queued')
    const [retried] = await logged(s, 'refund_accounting_retried')
    assert.equal((retried!.metadata as { accountingSyncCount: number }).accountingSyncCount, 2, 'the two journals, and no credit note')
  })
})
