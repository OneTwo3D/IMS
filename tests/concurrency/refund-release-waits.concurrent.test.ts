import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_RESERVATIONS_REFUSAL as W1 } from '@/lib/domain/sales/waiting-refund-text'
import { openShopRefundRig, shopRefundScenario, BATCH_TYPES, type ShopRefundOptions, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * THE RELEASE WAITS, AND IMS RETRIES BY ITSELF. A refund whose accounting reversals and returned stock could not be booked
 * is "waiting": no route may rebuild or trim the order's reservations until the retry succeeds, the retry then releases them,
 * and the release job retries it without anyone pressing a button. Against a real Postgres, with the refund's second step
 * really failing, the app's own retry action, release drain and cron sweep. 5 ordered at 10, cost 4.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: undefined, role: 'ADMIN' } }
let denied = new Set<string>()
const permitted = async (permission?: string) => {
  if (permission && denied.has(permission)) throw new Error(`Forbidden: missing permission ${permission}`)
  return session
}
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const actions = () => import('@/app/actions/sales')

type World = ShopRefundScenario

async function withOrder(options: ShopRefundOptions, body: (s: World) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), options)
  let zeroRateId: string | undefined
  try {
    // The IMS action's retry fence prices the credit note from the line's VAT rate: a zero rate, as the order carries no tax.
    const zero = await s.db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    zeroRateId = zero.id
    await s.db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    await body(s)
  } finally {
    await s.db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await s.clean()
    // After the order: an active rate with no country left behind changes what a later file in the same database resolves.
    if (zeroRateId) await s.db.taxRate.delete({ where: { id: zeroRateId } })
  }
}

const releaseRows = (s: World) => s.db.integrationOutbox.findMany({
  where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: s.orderId } },
  select: { status: true, attempts: true, nextAttemptAt: true },
})

/** The release job's drain, with every one of this order's release rows due. */
async function drain(s: World) {
  await s.db.integrationOutbox.updateMany({
    where: { payloadJson: { path: ['orderId'], equals: s.orderId }, status: { not: 'SUCCEEDED' } },
    data: { nextAttemptAt: new Date(Date.now() - 1000) },
  })
  const { processRefundReservationReleaseOutbox } = await import('@/lib/domain/sales/refund-reservation-release-outbox')
  return processRefundReservationReleaseOutbox()
}

/** The order page's Retry Accounting button. */
async function retry(refundId: string) {
  const result = await (await actions()).retryRefundAccounting(refundId)
  assert.equal(result.success, true, result.error)
}

/** Ledger balances (DR - CR) over the batch journals and every journal a refund of the order queued (not its credit note). */
async function books(s: World) {
  const refunds = await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const rows = await s.db.accountingSyncLog.findMany({
    where: { type: { not: 'CREDIT_NOTE' }, OR: [{ type: { in: [...BATCH_TYPES] } }, { referenceId: { in: refunds.map((r) => r.id) } }] },
    select: { payload: true, settlementBasis: true },
  })
  const lines = rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW')
    .flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
  const net = (code: string) => Math.round(lines.filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  return { unearned: net('2100'), allocated: net('1210'), cogs: net('5000') }
}

const rowsOf = (s: World) => s.db.orderAllocation.findMany({ where: { orderId: s.orderId }, orderBy: { id: 'asc' }, select: { lineId: true, productId: true, warehouseId: true, qty: true } })

/** Ship what is still owed (when any), journal it, and require nothing left open. */
async function finish(s: World, shipped: number, returned = 0) {
  const sent = await s.shippedUnits()
  if (shipped > sent) await s.ship(shipped - sent)
  await s.batch()
  const closed = await books(s)
  assert.deepEqual({ unearned: closed.unearned, allocated: closed.allocated }, { unearned: 0, allocated: 0 }, 'nothing stays in 1210 or Unearned')
  assert.equal(closed.cogs, (shipped - returned) * 4, 'COGS is the cost of what left and stayed out')
  assert.equal((await s.stockOf()).reserved, 0)
  assert.equal(await s.shippedUnits(), shipped)
}

for (const kit of [false, true]) {
  for (const where of ['shop', 'IMS'] as const) {
    for (const qty of [1, 2]) {
      test(`failed staging, release, retry, release, ship (${kit ? 'kit' : 'product'}, ${where}, ${qty} unit)`, { skip }, async () => {
        await withOrder({ kit }, async (s) => {
          await s.batch()
          // An IMS refund of unshipped units takes no return warehouse: nothing left, so nothing comes back.
          const refundId = await s.refundWaiting(qty, where === 'IMS' ? { inIms: true, noWarehouse: true } : {})
          const before = await rowsOf(s)

          assert.deepEqual(await drain(s), { claimed: 1, succeeded: 0, failed: 0, held: 1 }, 'the release job holds the release')
          assert.deepEqual(await rowsOf(s), before, 'nothing is released while the refund waits')
          assert.equal((await releaseRows(s))[0]!.attempts, 0)

          await retry(refundId)
          assert.equal((await releaseRows(s))[0]!.status, 'SUCCEEDED', 'the retry released at once')
          assert.equal((await s.stockOf()).reserved, 5 - qty)
          await drain(s)
          await finish(s, 5 - qty)
        })
      })
    }
  }

  test(`the nightly batch runs between the failure and the retry (${kit ? 'kit' : 'product'})`, { skip }, async () => {
    await withOrder({ kit }, async (s) => {
      await s.batch()
      const refundId = await s.refundWaiting(2)
      await drain(s)
      await s.batch()
      await retry(refundId)
      await finish(s, 3)
    })
  })

  test(`the rest is dispatched while the refund waits: the first dispatch is allowed and the retry still ends at zero (${kit ? 'kit' : 'product'})`, { skip }, async () => {
    await withOrder({ kit }, async (s) => {
      await s.batch()
      const refundId = await s.refundWaiting(2)
      await drain(s)
      const { getOrderShipments } = await import('@/app/actions/allocation')
      await s.ship(3)
      assert.equal(await s.shippedUnits(), 3)
      assert.equal((await getOrderShipments(s.orderId)).some((row) => row.repackRecoveryOutstanding), false, 'no "Finish repack recovery" for a waiting refund')
      await s.batch()
      await retry(refundId)
      await finish(s, 3)
    })
  })

  test(`nothing shipped, a manual re-allocation while the refund waits changes nothing (${kit ? 'kit' : 'product'})`, { skip }, async () => {
    await withOrder({ kit }, async (s) => {
      await s.batch()
      const refundId = await s.refundWaiting(2)
      const before = await rowsOf(s)
      const { autoAllocateOrder } = await import('@/app/actions/allocation')
      const refused = await autoAllocateOrder(s.orderId)
      assert.equal(refused.waitingForRefund, true)
      assert.equal(refused.success, false)
      assert.equal(refused.committed, false)
      assert.equal(refused.error, W1)
      const { bulkAllocateSalesOrders } = await import('@/app/actions/sales-bulk')
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'PROCESSING' } })
      const bulk = await bulkAllocateSalesOrders([s.orderId])
      assert.equal(bulk.ok && bulk.results[0]!.outcome, 'failed')
      assert.equal(bulk.ok && bulk.results[0]!.message, W1)
      assert.deepEqual(await rowsOf(s), before)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
      await retry(refundId)
      await finish(s, 3)
    })
  })
}

/** The books, stock and dispatch of one order after refunding 2 of 5, with the refund's second step failing or not. */
async function afterRefund(options: ShopRefundOptions, when: 'before-any-batch' | 'before-the-dispatch-batch' | 'batch-between', fails: boolean) {
  let answer: unknown
  await withOrder(options, async (s) => {
    if (when !== 'before-any-batch') {
      await s.batch()
      await s.ship(3)
    }
    let failed = false
    if (fails) {
      // With no batch yet there is no second step to fail: the refund is saved whole (accountingWarning stays unset).
      const result = await s.request(2, {}, new Proxy({ ...(await import('./shop-refund-fixtures')).accountingSettings as object }, {
        get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount' || key === 'transitAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
      }) as never)
      assert.equal(result.success, true)
      if (!result.success) return
      failed = result.accountingWarning !== undefined
      if (failed) {
        if (when === 'batch-between') await s.batch()
        await retry(result.createdRefund.id)
      } else await s.queueReversals(result.accountingSyncs)
    } else {
      const result = await s.request(2)
      assert.equal(result.success, true)
      if (!result.success) return
      await s.queueReversals(result.accountingSyncs)
      await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    }
    await drain(s)
    const left = 3 - await s.shippedUnits()
    if (left > 0) await s.ship(left)
    await s.batch()
    await s.batch()
    answer = { failed, books: await books(s), stock: await s.stockOf(), shipped: await s.shippedUnits() }
  })
  return answer as { failed: boolean; books: { unearned: number; allocated: number; cogs: number }; stock: unknown; shipped: number }
}

for (const when of ['before-any-batch', 'before-the-dispatch-batch', 'batch-between'] as const) {
  test(`refund ${when}, staging failed, retry: the same books and stock as a healthy refund`, { skip }, async (t) => {
    const healthy = await afterRefund({}, when, false)
    const failed = await afterRefund({}, when, true)
    t.diagnostic(`healthy ${JSON.stringify(healthy)}; failed ${JSON.stringify(failed)}`)
    assert.equal(failed.failed, when !== 'before-any-batch', 'the second step really failed (there is none before the first batch)')
    assert.deepEqual(failed.books, healthy.books)
    assert.deepEqual(failed.stock, healthy.stock)
    assert.equal(failed.shipped, healthy.shipped)
  })
}

test('a shop cancel after a full refund that is still waiting ends at zero', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(5)
    const { applySalesOrderStatusTransition } = await actions()
    const { INTERNAL_STATUS_TRANSITION_BYPASS } = await import('@/lib/sales/status-transition-bypass')
    const cancelled = await applySalesOrderStatusTransition(s.orderId, 'CANCELLED', undefined, { internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS })
    assert.equal(cancelled.success, true, cancelled.error)
    await s.batch()
    await retry(refundId)
    await drain(s)
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 0 })
    assert.equal((await s.stockOf()).reserved, 0)
  })
})

test('ten drain runs while the refund waits spend no attempt and leave the row resumable', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.refundWaiting(2)
    for (let run = 0; run < 10; run++) assert.equal((await drain(s)).held, 1)
    const [row] = await releaseRows(s)
    assert.equal(row!.attempts, 0)
    assert.notEqual(row!.status, 'SUCCEEDED')
    assert.notEqual(row!.status, 'PERMANENT_FAILED')
    assert.ok(row!.nextAttemptAt!.getTime() > Date.now() + 14 * 60_000, 'offered again after about 15 minutes')
  })
})

test('a release row already dead-lettered is released by the successful retry', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(2)
    await s.db.integrationOutbox.updateMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } }, data: { status: 'PERMANENT_FAILED', attempts: 5, nextAttemptAt: null } })
    await retry(refundId)
    assert.equal((await releaseRows(s))[0]!.status, 'SUCCEEDED')
    assert.equal((await s.stockOf()).reserved, 3)
  })
})

async function countedOnce(s: World, refundId: string) {
  const rows = await s.db.accountingSyncLog.findMany({ where: { referenceId: refundId }, select: { type: true } })
  const byType: Record<string, number> = {}
  for (const row of rows) byType[row.type] = (byType[row.type] ?? 0) + 1
  for (const [type, count] of Object.entries(byType)) assert.equal(count, 1, `${type} is posted once`)
  assert.ok(Object.keys(byType).length > 1, 'the credit note and the reversals are there')
  const movements = await s.db.stockMovement.aggregate({ where: { referenceType: 'SalesOrderRefund', referenceId: refundId }, _sum: { qty: true } })
  assert.equal(Number(movements._sum.qty), 2, 'the returned units are booked in once')
  assert.equal(await s.returnedOnHand(), 2)
}

for (const second of ['manual', 'automatic'] as const) {
  test(`two retries at once (manual and ${second}) post and restock once`, { skip }, async () => {
    for (let round = 0; round < 3; round++) {
      await withOrder({ ordered: 3 }, async (s) => {
        await s.batch()
        await s.ship(3)
        await s.batch()
        const refundId = await s.refundWaiting(2)
        const { retryRefundAccounting } = await actions()
        const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
        const results = await Promise.all([
          retryRefundAccounting(refundId),
          second === 'manual' ? retryRefundAccounting(refundId) : retryRefundAccounting(refundId, { internalBypassToken: INTERNAL_ACTION_BYPASS, automatic: { previousWarning: null } }),
        ])
        assert.ok(results.some((r) => r.success), JSON.stringify(results))
        await countedOnce(s, refundId)
        const after = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })
        assert.equal(after.accountingRetryRequired, false, `no retry left armed: ${JSON.stringify(results)}`)
        await finish(s, 3, 2)
      })
    }
  })
}

const age = (s: World, refundId: string, minutes = 10) => s.db.salesOrderRefund.update({ where: { id: refundId }, data: { createdAt: new Date(Date.now() - minutes * 60_000) } })

async function sweep() {
  const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')
  return retryWaitingRefundAccounting()
}

test('the release job retries a waiting refund older than two minutes, without a session permission', { skip }, async () => {
  await withOrder({ ordered: 3 }, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    const refundId = await s.refundWaiting(2)
    assert.deepEqual(await sweep(), { attempted: 0, succeeded: 0, refused: 0 }, 'a new refund is left to the request that is creating it')
    await age(s, refundId)
    denied = new Set(['sales.refund', 'sales.process'])
    try {
      await assert.rejects(async () => (await actions()).retryRefundAccounting(refundId), /Forbidden/)
      await assert.rejects(async () => (await actions()).retryRefundAccounting(refundId, { internalBypassToken: Symbol('forged'), automatic: { previousWarning: null } }), /Forbidden/)
      const { GET } = await import('@/app/api/cron/refund-reservation-release/route')
      process.env.CRON_SECRET ??= 'test-cron-secret'
      const response = await GET(new Request('http://localhost/api/cron/refund-reservation-release', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))
      const body = await response.json() as { accountingRetry: unknown; release: { claimed: number } }
      assert.equal(response.status, 200, JSON.stringify(body))
      assert.deepEqual(body.accountingRetry, { attempted: 1, succeeded: 1, refused: 0 })
    } finally {
      denied = new Set()
    }
    await countedOnce(s, refundId)
    assert.equal((await s.stockOf()).reserved, 0)
    await finish(s, 3, 2)
  })
})

test('the automatic retry never touches a staged refund whose credit note is held', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    const result = await s.request(2)
    assert.equal(result.success, true)
    if (!result.success) return
    const refundId = result.createdRefund.id
    // Staged, the flag still set and nothing queued for the credit note: what a held credit note leaves behind.
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true, accountingRetrySyncs: result.accountingSyncs as never } })
    await age(s, refundId)
    assert.deepEqual(await sweep(), { attempted: 0, succeeded: 0, refused: 0 })
    // Staged by someone else between the selection and the retry: refused under the order lock.
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const raced = await (await actions()).retryRefundAccounting(refundId, { internalBypassToken: INTERNAL_ACTION_BYPASS, automatic: { previousWarning: null } })
    assert.equal(raced.skipped, true, JSON.stringify(raced))
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId } }), 0, 'nothing was queued')
  })
})

test('the automatic retry does nothing while accounting is off', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(2)
    await age(s, refundId)
    for (const key of ['xero_sync_enabled', 'plugin_xero_enabled']) {
      await s.db.setting.update({ where: { key }, data: { value: 'false' } })
      assert.deepEqual(await sweep(), { attempted: 0, succeeded: 0, refused: 0, accountingOff: true }, key)
      await s.db.setting.update({ where: { key }, data: { value: 'true' } })
    }
    const still = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, reversalStagingState: true } })
    assert.deepEqual(still, { accountingRetryRequired: true, reversalStagingState: 'NOT_STAGED' })
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId } }), 0)
  })
})

test('an unchanged refusal is kept on the refund and logged once, however often the job runs', { skip }, async () => {
  await withOrder({ ordered: 3 }, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    const refundId = await s.refundWaiting(2)
    // Part of the return is booked in by the warehouse on an order that has lost its deferral (set by hand), where nothing can
    // take it over: the retry refuses, and will go on refusing.
    await s.arrive(1)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { revenueDeferredDate: null, revenueDeferredBatchRef: null, unearnedRevenueAmount: null, inventoryAllocatedDate: null } })
    await age(s, refundId)
    const logged = async () => (await s.db.activityLog.count({ where: { action: 'refund_accounting_retry_failed', entityId: s.orderId } }))
    for (let run = 0; run < 3; run++) assert.deepEqual(await sweep(), { attempted: 1, succeeded: 0, refused: 1 })
    assert.equal(await logged(), 1)
    const { accountingWarning } = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingWarning: true } })
    assert.match(String(accountingWarning), /restocked returned units/)
  })
})

// ---------------------------------------------------------------------------
// The callers that run the allocator inside their own transaction, and the trims outside it
// ---------------------------------------------------------------------------

test('finalising a draft while a refund waits rolls back with the waiting text', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.refundWaiting(2)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'DRAFT' } })
    const before = await rowsOf(s)
    const refused = await (await actions()).updateSalesOrderStatus(s.orderId, 'PROCESSING')
    assert.equal(refused.success, false)
    assert.equal(refused.error, `The draft was not finalised: ${W1}`)
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { status: true } })).status, 'DRAFT')
    assert.deepEqual(await rowsOf(s), before)
  })
})

test('the repack recovery resumed while a refund waits rolls back with the waiting text', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const draftId = await s.draft(3)
    await s.refundWaiting(2)
    const before = await rowsOf(s)
    const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
    const refused = await reopenShipmentForRepackAction(draftId)
    assert.equal(refused.success, false, JSON.stringify(refused))
    assert.ok(String(refused.error).includes(W1), refused.error)
    assert.deepEqual(await rowsOf(s), before)
  })
})

test('closing without a refund refuses while a refund waits, and nothing is trimmed', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(2)
    await s.batch()
    await s.refundWaiting(1)
    // The state the close is for: the invoice gone after revenue was deferred from it.
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { revenueDeferralBasis: 'INVOICE', revenueDeferredDate: new Date(), revenueDeferralUnwindOwedAt: new Date(), revenueDeferralUnwindInvoiceId: null, accountingInvoiceId: null, status: 'PROCESSING' } })
    const before = await rowsOf(s)
    const refused = await (await actions()).closeOrderWithoutRefund(s.orderId)
    assert.equal(refused.success, false, JSON.stringify(refused))
    assert.equal(refused.error, W1)
    assert.deepEqual(await rowsOf(s), before)
  })
})

test('releasing the leftovers of a completed order refuses while a refund waits', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.refundWaiting(2)
    await s.ship(3)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'COMPLETED' } })
    const before = await rowsOf(s)
    const { loadCompletedOrderLeftoverPlan } = await import('@/lib/domain/sales/completed-order-leftovers-load')
    const { completedOrderLeftoverPlanFingerprint } = await import('@/lib/domain/sales/completed-order-leftovers')
    const { releaseCompletedOrderLeftovers } = await import('@/app/actions/allocation')
    const plan = await s.db.$transaction((tx) => loadCompletedOrderLeftoverPlan(tx, s.orderId))
    const refused = await releaseCompletedOrderLeftovers(s.orderId, 'tidy up', true, completedOrderLeftoverPlanFingerprint(plan))
    assert.equal(refused.success, false, JSON.stringify(refused))
    assert.equal(refused.error, W1)
    assert.deepEqual(await rowsOf(s), before)
  })
})

test('deallocating refuses while a refund waits, and the retry then ends at zero', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(5, { inIms: true, noWarehouse: true })
    const before = await rowsOf(s)
    const { deallocateOrder } = await import('@/app/actions/allocation')
    // The action words a thrown refusal with its class name in front.
    const refused = await deallocateOrder(s.orderId)
    assert.equal(refused.success, false)
    assert.equal(refused.error?.replace(/^Error: /, ''), W1)
    assert.deepEqual(await rowsOf(s), before)

    assert.equal((await (await actions()).retryRefundAccounting(refundId)).success, true)
    await s.batch()
    const closed = await books(s)
    assert.deepEqual({ unearned: closed.unearned, allocated: closed.allocated }, { unearned: 0, allocated: 0 }, 'nothing stays in 1210 or Unearned')
    assert.equal((await s.stockOf()).reserved, 0)
  })
})

// ---------------------------------------------------------------------------
// A retry that loses, and a release nobody is owed
// ---------------------------------------------------------------------------

const flags = (s: World, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, accountingWarning: true } })

/** The service's retry against a client whose transaction fails, as a retry that lost to a concurrent one can. */
async function losingRetry(s: World, refundId: string) {
  const { getAccountingSettings } = await import('@/lib/accounting')
  const client = new Proxy(s.db, { get: (target, key) => key === '$transaction' ? async () => { throw new Error('could not serialize') } : Reflect.get(target, key) })
  const { retrySalesOrderRefundAccounting } = await import('@/lib/domain/sales/refund-service')
  return retrySalesOrderRefundAccounting(client, { refundId, accountingSettings: await getAccountingSettings(), activeAccountingConnector: 'xero' })
}

test('a failing retry writes on a waiting refund and leaves a finished one alone', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(2, { inIms: true, noWarehouse: true })
    assert.equal((await losingRetry(s, refundId)).success, false)
    assert.match(String((await flags(s, refundId)).accountingWarning), /could not serialize/)
    await retry(refundId)
    const finished = await flags(s, refundId)
    assert.equal(finished.accountingRetryRequired, false)
    assert.equal((await losingRetry(s, refundId)).success, false)
    assert.deepEqual(await flags(s, refundId), finished)
    // The action's own catch: the settings read fails before the service is reached.
    const delegate = s.db.setting as unknown as Record<'findMany' | 'findUnique', unknown>
    const { findMany, findUnique } = delegate
    delegate.findMany = delegate.findUnique = async () => { throw new Error('settings unavailable') }
    try {
      const failed = await (await actions()).retryRefundAccounting(refundId)
      assert.match(String(failed.error), /settings unavailable/)
    } finally {
      Object.assign(delegate, { findMany, findUnique })
    }
    assert.deepEqual(await flags(s, refundId), finished)
  })
})

test('a retry releases nothing when this refund\'s release is not owed', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const refundId = await s.refundWaiting(2, { inIms: true, noWarehouse: true })
    // Already finished, as a release row the drain has completed is.
    await s.db.integrationOutbox.updateMany({ where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: s.orderId } }, data: { status: 'SUCCEEDED' } })
    const before = await rowsOf(s)
    await retry(refundId)
    assert.deepEqual(await rowsOf(s), before)
    assert.equal((await s.stockOf()).reserved, 5)
  })
})
