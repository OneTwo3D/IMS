import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_JOURNAL_UNSETTLED as UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { openShopRefundRig, shopRefundScenario, BATCH_TYPES, type ShopRefundOptions, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A REFUND WAITS FOR EVERY JOURNAL OF ITS ORDER THAT CAN STILL POST: the nightly batch's (Group B and Allocated Inventory), an
 * allocation reversal and an earlier refund's own reversal, at creation as on the retry. Unlike the other refund tests the journals
 * are LEFT PENDING here, and every outcome is held against the same history with each journal posted before the next step.
 * 5 ordered at 10, cost 4. Real Postgres, the app's own refund, retry and release actions, allocation editor and daily batch.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: '00000000-0000-4000-8000-0000000000b1', role: 'ADMIN' } }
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
const editor = () => import('@/app/actions/allocation')

async function withOrder(options: ShopRefundOptions, body: (s: ShopRefundScenario) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), options)
  const db = s.db
  let zeroRateId: string | undefined
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-waits-batches@example.invalid', name: 'refund waits', passwordHash: 'x' }, update: {} })
    const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    zeroRateId = zero.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await body(s)
  } finally {
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await db.setting.deleteMany({ where: { key: 'waiting_refund_retry_cursor' } })
    await s.clean()
    if (zeroRateId) await db.taxRate.delete({ where: { id: zeroRateId } })
    await db.user.deleteMany({ where: { id: session.user.id } })
  }
}

const post = (s: ShopRefundScenario) => s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
const pending = (s: ShopRefundScenario, type: string) => s.db.accountingSyncLog.count({ where: { type: type as never, status: 'PENDING' } })
/** The nightly batch, its journals left PENDING. */
async function nightly(s: ShopRefundScenario) {
  const run = await s.rig.runDailyBatchSync()
  assert.deepEqual(run.errors, [], 'the batch ran clean')
}

async function reduceTo(s: ShopRefundScenario, units: number) {
  const row = await s.db.orderAllocation.findFirstOrThrow({ where: { orderId: s.orderId } })
  const result = await (await editor()).updateAllocation(row.id, s.mainId, units)
  assert.equal(result.success, true, result.error)
}

type Route = 'ims' | 'shop'
type Goods = 'no warehouse' | 'return warehouse' | 'in transit'
let externalId = 300_000_000 + Math.floor(Math.random() * 100_000_000)

/** A refund through the app's own action: the IMS page's, or what the WooCommerce sync calls. */
async function createRefund(s: ShopRefundScenario, qty: number, route: Route, goods: Goods) {
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const before = await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const shipped = await s.shippedUnits()
  const result = await (await actions()).createRefund(
    s.orderId,
    [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty, totalBase: qty * 10, totalForeign: qty * 10 }],
    'Customer refund',
    goods === 'no warehouse' ? undefined : s.returnsId,
    // The IMS page asks whether the goods came back on a partly shipped order; the shop never does.
    route === 'shop' ? { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: ++externalId } : shipped > 0 ? { goodsCameBack: false } : undefined,
  )
  assert.equal(result.success, true, result.error)
  const made = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId, id: { notIn: before.map((row) => row.id) } }, select: { id: true } })
  return { refundId: made.id, result }
}

const state = (s: ShopRefundScenario, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({
  where: { id: refundId }, select: { accountingRetryRequired: true, reversalStagingState: true, accountingRetrySyncs: true, accountingWarning: true, allocationBasisUnresolved: true },
})

async function assertWaiting(s: ShopRefundScenario, refundId: string) {
  const row = await state(s, refundId)
  assert.deepEqual(
    { flag: row.accountingRetryRequired, state: row.reversalStagingState, syncs: row.accountingRetrySyncs, warning: row.accountingWarning, note: row.allocationBasisUnresolved },
    { flag: true, state: 'NOT_STAGED', syncs: null, warning: UNSETTLED, note: null },
  )
  assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId, type: { not: 'CREDIT_NOTE' } } }), 0, 'no reversal was queued')
  assert.equal(await s.db.stockMovement.count({ where: { referenceId: refundId } }), 0, 'no stock was booked')
  assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, level: 'ERROR' } }), 0, 'waiting is not an error')
}

async function retry(refundId: string) {
  return (await actions()).retryRefundAccounting(refundId)
}

/** Every account over every journal of the order (not credit notes), with the stock, reservations and shipments. */
async function books(s: ShopRefundScenario) {
  const refunds = await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const rows = await s.db.accountingSyncLog.findMany({
    where: { type: { not: 'CREDIT_NOTE' }, status: { notIn: ['CANCELLED', 'FAILED'] }, OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceId: { in: refunds.map((refund) => refund.id) } }] },
    select: { payload: true },
  })
  const accounts: Record<string, number> = {}
  for (const line of rows.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])) {
    accounts[line.accountCode] = Math.round(((accounts[line.accountCode] ?? 0) + (line.debit ?? 0) - (line.credit ?? 0)) * 100) / 100
  }
  const stock = await s.stockNow()
  return {
    inventory: accounts['1200'] ?? 0, allocated: accounts['1210'] ?? 0, unearned: accounts['2100'] ?? 0, cogs: accounts['5000'] ?? 0, transit: accounts['1250'] ?? 0,
    onHand: stock.map((part) => part.onHand), reserved: stock.map((part) => part.reserved), shipped: await s.shippedUnits(),
  }
}

/** Ship what the order still owes and journal it, everything posted. */
async function finish(s: ShopRefundScenario, refunded: number) {
  await post(s)
  await s.rig.allocateSalesOrder(s.db, { orderId: s.orderId })
  await post(s)
  await s.batch()
  const owed = 5 - refunded - await s.shippedUnits()
  if (owed > 0) {
    await s.ship(owed)
    await s.batch()
  }
  await post(s)
  return books(s)
}

type History = { name: string; reduce?: number; ship?: number; a2Pending?: true; refund: number; thenShip?: number; prior?: number }
const HISTORIES: History[] = [
  { name: 'edit 5->4, 1 shipped (Group B pending), refund 4', reduce: 4, ship: 1, refund: 4 },
  { name: 'edit 5->4, 1 shipped (Group B pending), refund 2', reduce: 4, ship: 1, refund: 2 },
  { name: 'only Group B pending, refund 4', ship: 1, refund: 4 },
  { name: 'only Group B pending, refund 2', ship: 1, refund: 2 },
  { name: 'only Allocated Inventory pending, refund 5', a2Pending: true, refund: 5 },
  { name: 'only Allocated Inventory pending, refund 2', a2Pending: true, refund: 2 },
  { name: 'reversal pending, 5 after 5->4', reduce: 4, refund: 5 },
  { name: 'reversal pending, 5 after 5->3', reduce: 3, refund: 5 },
  { name: 'reversal pending, 2 after 5->4, then 3 shipped', reduce: 4, refund: 2, thenShip: 3 },
  { name: 'an earlier refund\'s reversal pending, refund 3 after 2', prior: 2, refund: 3 },
  { name: 'an earlier refund\'s reversal pending, refund 1 after 2', prior: 2, refund: 1 },
]

/**
 * One history. `settled`: every journal posts before the next step (the healthy refund). Otherwise the journals stay PENDING until
 * after the refund, which is made at `creation` time or recorded broken and finished by the `retry` button.
 */
async function run(history: History, route: Route, goods: Goods, how: 'creation' | 'retry', settled: boolean) {
  let outcome: { books: Awaited<ReturnType<typeof books>>; waited: boolean } | undefined
  await withOrder({ transit: goods === 'in transit' }, async (s) => {
    if (history.a2Pending) await nightly(s)
    else await s.batch()
    if (settled) await post(s)
    if (history.prior) await createRefund(s, history.prior, route, goods)
    if (settled) await post(s)
    let refundId: string | undefined
    if (how === 'retry' && !settled) refundId = await s.refundWaiting(history.refund, { inIms: route === 'ims', noWarehouse: goods === 'no warehouse' })
    if (history.reduce !== undefined) await reduceTo(s, history.reduce)
    if (settled) await post(s)
    if (history.ship) {
      await s.ship(history.ship)
      await nightly(s)
      if (settled) await post(s)
    }
    let waited = false
    if (refundId) {
      const first = await retry(refundId)
      if (!first.success) {
        assert.equal(first.error, UNSETTLED)
        await assertWaiting(s, refundId)
        waited = true
      }
    } else {
      const made = await createRefund(s, history.refund, route, goods)
      refundId = made.refundId
      if ((await state(s, refundId)).accountingRetryRequired) {
        assert.equal(made.result.success && made.result.warning, UNSETTLED)
        assert.equal(made.result.accountingWaiting, true)
        await assertWaiting(s, refundId)
        waited = true
      }
    }
    if (settled) assert.equal(waited, false, 'a healthy refund does not wait')
    if (waited) {
      await post(s)
      assert.deepEqual(await retry(refundId), { success: true })
    }
    if (history.thenShip) await post(s)
    outcome = { books: await finish(s, history.refund + (history.prior ?? 0)), waited }
  })
  return outcome!
}

const VARIANTS: Array<[Route, Goods]> = [['ims', 'no warehouse'], ['shop', 'no warehouse'], ['ims', 'return warehouse'], ['shop', 'return warehouse'], ['ims', 'in transit'], ['shop', 'in transit']]

for (const history of HISTORIES) {
  for (const [route, goods] of VARIANTS) {
    // The IMS page refuses a return warehouse before the order has shipped, and none of these orders has shipped in full.
    if (route === 'ims' && goods !== 'no warehouse') continue
    test(`${history.name} (${route}, ${goods})`, { skip }, async () => {
      const healthy = await run(history, route, goods, 'creation', true)
      for (const how of ['creation', 'retry'] as const) {
        // An earlier refund's journal is only pending where no broken refund stands before it.
        const pendingRun = await run(history, route, goods, how, false)
        assert.equal(pendingRun.waited, true, `${how}: it waits`)
        assert.deepEqual(pendingRun.books, healthy.books, how)
      }
      assert.equal(healthy.books.allocated, 0)
      assert.deepEqual(healthy.books.reserved, [0])
    })
  }
}

/** The automatic run, for a refund old enough to be picked up. */
async function automatic(s: ShopRefundScenario, refundId: string) {
  await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } })
  const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')
  return retryWaitingRefundAccounting()
}
const failures = (s: ShopRefundScenario) => s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_accounting_retry_failed' } })

test('the automatic retry finishes it once the journals post; repeated manual retries add one row at most', { skip }, async () => {
  await withOrder({}, async (s) => {
    await nightly(s)
    const { refundId } = await createRefund(s, 2, 'ims', 'no warehouse')
    await assertWaiting(s, refundId)
    const before = await failures(s)
    for (let i = 0; i < 3; i++) assert.deepEqual(await retry(refundId), { success: false, error: UNSETTLED })
    assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 0, refused: 1 })
    assert.equal(await failures(s), before, 'the outcome is the one the row already says')
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingWarning: 'something else' } })
    for (let i = 0; i < 2; i++) await retry(refundId)
    assert.equal(await failures(s), before + 1, 'a changed outcome is logged once')
    await post(s)
    assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 1, refused: 0 })
    assert.equal((await state(s, refundId)).accountingRetryRequired, false)
    assert.equal((await finish(s, 2)).allocated, 0)
  })
})

for (const journal of ['ALLOCATION_REVERSAL', 'DAILY_BATCH_GROUP_B', 'DAILY_BATCH_INVENTORY_ALLOC'] as const) {
  test(`${journal} failed: it waits; cancelled: the automatic retry finishes and says what it left`, { skip }, async () => {
    await withOrder({}, async (s) => {
      if (journal === 'DAILY_BATCH_INVENTORY_ALLOC') await nightly(s)
      else await s.batch()
      if (journal === 'ALLOCATION_REVERSAL') await reduceTo(s, 4)
      if (journal === 'DAILY_BATCH_GROUP_B') { await s.ship(1); await nightly(s) }
      await s.db.accountingSyncLog.updateMany({ where: { type: journal, status: 'PENDING' }, data: { status: 'FAILED' } })
      const { refundId } = await createRefund(s, 4, 'ims', 'no warehouse')
      await assertWaiting(s, refundId)
      assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 0, refused: 1 })
      await s.db.accountingSyncLog.updateMany({ where: { type: journal, status: 'FAILED' }, data: { status: 'CANCELLED' } })
      assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 1, refused: 0 })
      const row = await state(s, refundId)
      assert.equal(row.accountingRetryRequired, false)
    })
  })
}

// One reason that can settle beside one that never will: waiting would not end, so the refund is finished as before, with its note.
for (const [never, other] of [['DAILY_BATCH_GROUP_B', 'DAILY_BATCH_INVENTORY_ALLOC'], ['DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B']] as const) {
  test(`${never} cancelled while ${other} is pending: finished at once, with the note`, { skip }, async () => {
    await withOrder({}, async (s) => {
      await nightly(s)
      await s.ship(1)
      await nightly(s)
      await s.db.accountingSyncLog.updateMany({ where: { type: never, status: 'PENDING' }, data: { status: 'CANCELLED' } })
      assert.ok(await pending(s, other) > 0)
      const { refundId } = await createRefund(s, 4, 'ims', 'no warehouse')
      const row = await state(s, refundId)
      assert.equal(row.accountingRetryRequired, false)
      assert.ok(row.allocationBasisUnresolved)
    })
  })
}

test('a chargeback that waits is raised, not an error: a second ask neither raises nor alarms, and the automatic retry finishes it', { skip }, async () => {
  await withOrder({}, async (s) => {
    await nightly(s)
    const { raiseChargebackForReversedOrder } = await actions()
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    assert.equal((await raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })).raised, true)
    const { id: refundId } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
    await assertWaiting(s, refundId)
    assert.deepEqual(await raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS }), { raised: false, reason: 'chargeback already exists' })
    await post(s)
    assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 1, refused: 0 })
    await post(s)
    assert.equal((await books(s)).allocated, 0)
  })
})

test('a waiting refund of a shipped order is no critical accounting finding', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(1)
    await nightly(s)
    const { refundId } = await createRefund(s, 4, 'ims', 'no warehouse')
    await assertWaiting(s, refundId)
    await post(s)
    const { runAccountingInvariantReport } = await import('@/lib/domain/accounting/invariants')
    const found = (await runAccountingInvariantReport()).findings.filter((finding) => finding.code === 'refund_accounting_retry_not_visible' && finding.orderId === s.orderId)
    assert.deepEqual(found, [])
  })
})

/** A database refusal of every credit-note row, for as long as the body does not lift it. */
async function withCreditNoteQueueBroken(s: ShopRefundScenario, body: (mend: () => Promise<void>) => Promise<void>) {
  const mend = async () => { await s.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_credit_note ON accounting_sync_logs') }
  await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_credit_note() RETURNS trigger AS $$ BEGIN IF NEW.type::text = 'CREDIT_NOTE' THEN RAISE EXCEPTION 'credit note queue refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
  await s.db.$executeRawUnsafe('CREATE TRIGGER refuse_credit_note BEFORE INSERT ON accounting_sync_logs FOR EACH ROW EXECUTE FUNCTION refuse_credit_note()')
  try {
    await body(mend)
  } finally {
    await mend()
  }
}
const creditNotes = (s: ShopRefundScenario, refundId: string) => s.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE', referenceId: refundId } })
const PENDING_RETRY = { raised: false, error: 'chargeback exists but its accounting reversal is still pending retry' }
async function notVisible(s: ShopRefundScenario) {
  const { runAccountingInvariantReport } = await import('@/lib/domain/accounting/invariants')
  return (await runAccountingInvariantReport()).findings.filter((finding) => finding.code === 'refund_accounting_retry_not_visible' && finding.orderId === s.orderId).length
}

test('a waiting chargeback whose credit note was never queued is not "already exists", and a later retry queues it once', { skip }, async () => {
  await withOrder({}, async (s) => {
    await nightly(s)
    const { raiseChargebackForReversedOrder } = await actions()
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const ask = () => raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    await withCreditNoteQueueBroken(s, async (mend) => {
      assert.equal((await ask()).raised, false, 'a failed hand-off is an error')
      const { id: refundId } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
      assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 0, refused: 1 })
      assert.equal(await creditNotes(s, refundId), 0)
      assert.match((await state(s, refundId)).accountingWarning ?? '', /accounting queueing failed/, 'the failure is kept')
      assert.deepEqual(await ask(), PENDING_RETRY)
      await mend()
      assert.equal((await retry(refundId)).error, UNSETTLED)
      assert.equal(await creditNotes(s, refundId), 1, 'the waiting retry queued the missing credit note')
      await assertWaiting(s, refundId)
      assert.deepEqual(await ask(), { raised: false, reason: 'chargeback already exists' })
      // A credit note row that stopped being live is no evidence.
      await s.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'FAILED' } })
      assert.deepEqual(await ask(), PENDING_RETRY)
      // Nor is it queued a second time: the row is retried where it is.
      await retry(refundId)
      assert.equal(await creditNotes(s, refundId), 1)
      await s.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'PENDING' } })
      await post(s)
      assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 1, refused: 0 })
      assert.equal(await creditNotes(s, refundId), 1, 'queued exactly once')
    })
  })
})

test('a waiting refund of a shipped order whose credit note was never queued stays a critical finding', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(1)
    await nightly(s)
    await withCreditNoteQueueBroken(s, async (mend) => {
      const made = await createRefund(s, 4, 'ims', 'no warehouse')
      const { refundId } = made
      await retry(refundId)
      assert.equal(await notVisible(s), 1)
      // The warning alone proves nothing.
      await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingWarning: UNSETTLED } })
      assert.equal(await notVisible(s), 1)
      await mend()
      await retry(refundId)
      assert.equal(await notVisible(s), 0)
      assert.equal(await creditNotes(s, refundId), 1)
    })
  })
})

test('an earlier refund with no recorded relief and its reversal pending: it waits too', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await post(s)
    const first = await createRefund(s, 2, 'ims', 'no warehouse')
    // A refund recorded before the relief column existed: its journal is all that says what it credited.
    await s.db.salesOrderRefund.update({ where: { id: first.refundId }, data: { allocatedReliefAmount: null } })
    assert.ok(await s.db.accountingSyncLog.count({ where: { referenceId: first.refundId, type: 'UNEARNED_REV_REVERSAL', status: 'PENDING' } }) > 0)
    const { refundId } = await createRefund(s, 3, 'ims', 'no warehouse')
    await assertWaiting(s, refundId)
    await post(s)
    assert.deepEqual(await automatic(s, refundId), { attempted: 1, succeeded: 1, refused: 0 })
    assert.equal((await finish(s, 5)).allocated, 0)
  })
})

test('a retry that throws the same way twice adds one activity row', { skip }, async () => {
  await withOrder({}, async (s) => {
    await nightly(s)
    await withCreditNoteQueueBroken(s, async () => {
      const { refundId } = await createRefund(s, 2, 'ims', 'no warehouse')
      await post(s)
      const before = await failures(s)
      const first = await retry(refundId)
      assert.equal(first.success, false)
      assert.deepEqual(await retry(refundId), first)
      assert.equal(await failures(s), before + 1)
    })
  })
})
