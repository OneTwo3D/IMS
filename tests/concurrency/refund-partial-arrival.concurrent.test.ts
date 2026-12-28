import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_JOURNAL_UNSETTLED as UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { openShopRefundRig, shopRefundScenario, BATCH_TYPES, TRANSIT_SWITCH, type ShopRefundOptions, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A WAITING REFUND FINISHES WITH A PARTIAL ARRIVAL. A refund whose accounting reversals and returned stock could not be booked,
 * of whose goods the warehouse has since restocked only some: the retry takes those over (no second stock-in, no reversal of its
 * own) and books in the rest. Every case is held against a healthy run of the same refund. 5 ordered at 10, cost 4.
 * Against a real Postgres, with the app's own retry action, release, returns-inbox restock, shipments and daily batch.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: undefined, role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

type World = ShopRefundScenario
const actions = () => import('@/app/actions/sales')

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
    await s.db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await s.clean()
    // After the order: an active rate with no country left behind changes what a later file in the same database resolves.
    if (zeroRateId) await s.db.taxRate.delete({ where: { id: zeroRateId } })
  }
}

/** Ledger balances (DR - CR) over the batch journals and every journal a refund of the order queued (not its credit note). */
async function books(s: World) {
  const refunds = await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const rows = await s.db.accountingSyncLog.findMany({
    where: { type: { not: 'CREDIT_NOTE' }, OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceId: { in: refunds.map((r) => r.id) } }] },
    select: { payload: true, settlementBasis: true },
  })
  const lines = rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW')
    .flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
  const net = (code: string) => Math.round(lines.filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  return { unearned: net('2100'), allocated: net('1210'), cogs: net('5000') }
}

/** What the reclass tasks of the order ask a person to move out of COGS: the cost of the taken-over units. */
async function owedByHand(s: World) {
  const tasks = await s.activity('refund_adoption_reclass_owed')
  return Math.round(tasks.reduce((sum, task) => sum + Number((task.metadata as { owedCostBase: number }).owedCostBase), 0) * 100) / 100
}

/** The order page's Retry Accounting button. */
async function retry(refundId: string) {
  const result = await (await actions()).retryRefundAccounting(refundId)
  assert.equal(result.success, true, result.error)
}

const refundMovements = async (s: World, refundId: string) => Number((await s.db.stockMovement.aggregate({ where: { referenceType: 'SalesOrderRefund', referenceId: refundId }, _sum: { qty: true } }))._sum.qty ?? 0)
const adoptedUnits = async (s: World, refundId: string) => Number((await s.db.salesOrderRefundInboxAdoption.aggregate({ where: { refundId }, _sum: { qty: true } }))._sum.qty ?? 0)
const retryState = (s: World, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, accountingWarning: true, returnWarehouseId: true } })

async function end(s: World) {
  const { unearned, allocated, cogs } = await books(s)
  return { unearned, allocated, cogs, owed: await owedByHand(s), stock: await s.stockNow(), shipped: await s.shippedUnits() }
}

type Where = 'shop' | 'IMS'
type Rest = 'dismissed' | 'new' | 'late'

/**
 * 2 units shipped, the other 3 packed, then a refund that returns the 2 shipped units (a shop refund of all 5 also cancels the 3
 * packed ones, so its parcel has to be reopened; an IMS refund of 2 leaves the parcel to be sent). `failing`: the refund's second step fails and one of the two units is restocked from the
 * returns inbox before the retry; the other unit's parcel is dismissed, still new, or not logged yet.
 */
async function packedParcel(kit: boolean, where: Where, failing: false | Rest) {
  let answer: Awaited<ReturnType<typeof end>> | undefined
  await withOrder({ kit }, async (s) => {
    await s.batch()
    await s.ship(2)
    await s.batch()
    const packed = await s.draft()
    await s.move(packed, ['PICKING', 'PACKED'])
    const qty = where === 'shop' ? 5 : 2
    const how = where === 'shop' ? {} : { inIms: true }
    let refundId: string
    let restParcel: string[] = []
    if (failing) {
      refundId = await s.refundWaiting(qty, how)
      await s.arrive(1)
      if (failing !== 'late') restParcel = await s.parcel(1, failing === 'dismissed' ? 'DISMISSED' : 'NEW')
      const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
      if (where === 'shop') assert.equal((await reopenShipmentForRepackAction(packed)).success, false, 'the parcel cannot be reopened while the refund waits')
      await retry(refundId)
      assert.equal((await retryState(s, refundId)).accountingRetryRequired, false)
      assert.equal(await adoptedUnits(s, refundId), s.parts.reduce((sum, part) => sum + part.factor, 0), 'one unit is taken over')
      assert.equal(await refundMovements(s, refundId), s.parts.reduce((sum, part) => sum + part.factor, 0), 'the other is booked in by the refund')
      assert.deepEqual(await s.netted(), [where === 'shop' ? 3 : 0], 'the returned units cancel no demand, the unshipped ones do')
      const took = await s.activity('refund_adopted_returns_inbox')
      assert.equal(took.length, 1)
      const each = s.parts.reduce((sum, part) => sum + part.factor, 0)
      assert.match(took[0]!.description, new RegExp(`took over ${each} unit\\(s\\) the warehouse had already restocked and booked in the remaining ${each} unit\\(s\\) itself\\.`))
      // A second retry finds nothing to do and changes nothing.
      const stock = await s.stockNow()
      const syncs = await s.db.accountingSyncLog.count({ where: { referenceId: refundId } })
      const again = await (await actions()).retryRefundAccounting(refundId)
      assert.equal(again.success, false, JSON.stringify(again))
      assert.deepEqual(await s.stockNow(), stock)
      assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId } }), syncs)
    } else {
      refundId = (await s.refund(qty, how)).createdRefund.id
    }
    // The rest of the return reaches the warehouse later: the inbox does not book it in again.
    if (failing === 'late') restParcel = await s.parcel(1)
    if (failing === 'new' || failing === 'late') {
      const stock = await s.stockNow()
      await assert.rejects(s.restock(restParcel), /already (booked|claimed)/i)
      assert.deepEqual(await s.stockNow(), stock)
    }
    if (where === 'shop') {
      const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
      const reopened = await reopenShipmentForRepackAction(packed)
      assert.equal(reopened.success, true, JSON.stringify(reopened))
      // What is left of the parcel is a draft again: pack and send it.
      // Everything unsent was cancelled, so nothing is left of the parcel or to build.
      assert.equal(await s.db.shipment.count({ where: { orderId: s.orderId, status: { not: 'SHIPPED' } } }), 0)
    } else {
      await s.move(packed, ['SHIPPED'])
    }
    await s.batch()
    answer = await end(s)
  })
  return answer!
}

for (const kit of [false, true]) {
  for (const where of ['shop', 'IMS'] as const) {
    let healthy: Awaited<ReturnType<typeof end>> | undefined
    for (const rest of ['dismissed', 'new', 'late'] as const) {
      test(`packed parcel, 1 of 2 returned units arrived, the other ${rest} (${kit ? 'kit' : 'product'}, ${where}): the retry finishes and everything equals a healthy refund`, { skip }, async (t) => {
        healthy ??= await packedParcel(kit, where, false)
        const partial = await packedParcel(kit, where, rest)
        t.diagnostic(`healthy ${JSON.stringify(healthy)}; partial ${JSON.stringify(partial)}`)
        assert.deepEqual({ unearned: partial.unearned, allocated: partial.allocated }, { unearned: 0, allocated: 0 }, 'nothing stays in 1210 or Unearned')
        assert.equal(partial.owed, 4, 'the reclass task covers the taken-over unit only')
        assert.equal(Math.round((partial.cogs - partial.owed) * 100) / 100, healthy.cogs, 'COGS equals the healthy run once the task is posted')
        assert.deepEqual(partial.stock, healthy.stock)
        assert.equal(partial.stock[0]!.reserved, 0)
        assert.equal(partial.shipped, healthy.shipped)
      })
    }
  }
}

/** Everything shipped (journaled by the batch or not), a refund of `qty` returned units that waits, `arrive` of them restocked. */
async function shippedThenWaiting(s: World, journaled: boolean, qty: number, arrive: number) {
  await s.batch()
  await s.ship()
  if (journaled) await s.batch()
  const refundId = await s.refundWaiting(qty)
  await s.arrive(arrive)
  return refundId
}

for (const journaled of [true, false]) {
  test(`the dispatch ${journaled ? 'already journaled' : 'not yet journaled'} at the retry: COGS is reversed for the booked-in units only`, { skip }, async () => {
    await withOrder({}, async (s) => {
      const refundId = await shippedThenWaiting(s, journaled, 3, 1)
      await retry(refundId)
      await s.batch()
      await s.batch()
      assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: (5 - 2) * 4 })
      assert.equal(await owedByHand(s), 4)
      assert.equal(await s.returnedOnHand(), 3)
      assert.equal((await s.stockOf()).reserved, 0)
    })
  })
}

// Not journaled, the second refund's returned rows come from the shipments themselves, where an earlier refund's units are counted off.
for (const journaled of [true, false]) {
test(`a second refund after the partial finish returns everything that is still out and ends at zero (${journaled ? 'journaled' : 'not yet journaled'})`, { skip }, async () => {
  await withOrder({}, async (s) => {
    await retry(await shippedThenWaiting(s, journaled, 2, 1))
    const second = await s.refund(3)
    assert.equal(await refundMovements(s, second.createdRefund.id), 3, 'all three are booked in')
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 4 })
    assert.equal(await owedByHand(s), 4)
    assert.equal(await s.returnedOnHand(), 5)
    assert.deepEqual(await s.netted(), [0, 0])
  })
})

test(`two order lines of one product, one adopted unit: each returned unit counts once, then and at the next refund (${journaled ? 'journaled' : 'not yet journaled'})`, { skip }, async () => {
  await withOrder({ lines: [2, 2] }, async (s) => {
    await s.batch()
    await s.ship()
    if (journaled) await s.batch()
    const [a, b] = s.lines as [string, string]
    const one = [{ lineId: a, qty: 1 }, { lineId: b, qty: 1 }]
    const refundId = await s.refundWaiting(2, { lines: one })
    await s.arrive(1)
    await retry(refundId)
    assert.equal(await adoptedUnits(s, refundId), 1)
    assert.equal(await refundMovements(s, refundId), 1)
    assert.deepEqual(await s.netted(), [0, 0])
    const second = await s.refund(2, { lines: one })
    assert.equal(await refundMovements(s, second.createdRefund.id), 2, 'both remaining units are booked in')
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 4 })
    assert.equal(await s.returnedOnHand(), 4)
  })
})
}

test('a kit of which only one component arrived: that component is taken over, the other booked in', { skip }, async () => {
  await withOrder({ kit: true }, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    const refundId = await s.refundWaiting(1)
    const [first] = await s.parcel(1)
    await s.restock([first!])
    await retry(refundId)
    const [c0, c1] = s.parts
    const moved = async (productId: string) => Number((await s.db.stockMovement.aggregate({ where: { referenceId: refundId, productId }, _sum: { qty: true } }))._sum.qty ?? 0)
    assert.deepEqual([await moved(c0!.productId), await moved(c1!.productId)], [0, 2])
    assert.deepEqual(await s.netted(), [0], 'the whole kit came back')
    await s.batch()
    // Component 0 costs 2: that is what stays for the hand-posted reclass.
    assert.equal(await owedByHand(s), 2)
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: (5 - 1) * 4 + 2 })
    assert.equal((await s.stockOf()).reserved, 0)
  })
})

/** The client, with something done between the refund's own commit and the staging transaction that follows it. */
function beforeStaging(s: World, between: () => Promise<void>): World['db'] {
  let transactions = 0
  return new Proxy(s.db as object, {
    get: (target, key) => {
      if (key !== '$transaction') return Reflect.get(target, key)
      return async (...args: unknown[]) => {
        if (++transactions === 2) await between()
        return (s.db.$transaction as (...a: unknown[]) => unknown).apply(s.db, args)
      }
    },
  }) as World['db']
}

test('one of two units arrives between the refund and its first staging: the refund takes it over at once', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    const result = await s.request(2, { client: beforeStaging(s, async () => { await s.arrive(1) }) })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    assert.equal(result.accountingWarning, undefined)
    assert.equal(result.returnStockNotBooked, false)
    assert.deepEqual(result.returnedRows.map((row) => row.qty), [1])
    await s.queueReversals(result.accountingSyncs)
    await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    await s.release()
    assert.equal(await adoptedUnits(s, result.createdRefund.id), 1)
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: (5 - 1) * 4 })
    assert.equal(await owedByHand(s), 4)
    assert.equal(await s.returnedOnHand(), 2)
  })
})

test('returns in transit: the warehouse cannot book a parcel in while the refund waits, so there is never a partial arrival to finish', { skip }, async () => {
  await withOrder({ transit: true }, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    const refundId = await s.refundWaiting(2)
    const parcel = await s.parcel(1)
    await assert.rejects(s.restock(parcel), /awaiting_refund_valuation/)
    await retry(refundId)
    await s.restock(parcel)
    const lines = await s.db.returnExpectationLine.findMany({ where: { expectation: { refundId } }, select: { qty: true, qtyReceived: true } })
    assert.deepEqual(
      { expected: lines.reduce((sum, l) => sum + Number(l.qty), 0), received: lines.reduce((sum, l) => sum + Number(l.qtyReceived), 0) },
      { expected: 2, received: 1 },
    )
    assert.equal(await adoptedUnits(s, refundId), 0, 'an in-transit refund receives the arrival against its document')
    await s.arrive(1)
    assert.equal(await s.returnedOnHand(), 2)
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: (5 - 2) * 4 })
    assert.equal((await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })).accountingRetryRequired, false)
    await s.db.setting.update({ where: { key: TRANSIT_SWITCH }, data: { value: 'false' } })
  })
})

// ---------------------------------------------------------------------------
// A reservation was changed, and its reversal journal has not posted when the retry runs. After a dispatch from the warehouse
// that line cannot be released there any more, so the change is made after the batch and before the dispatch.
// ---------------------------------------------------------------------------

/** What a stock decrease runs: it takes one unit's worth of the order's reservation away, with a reversal journal to post. */
async function releaseOneByStockDecrease(s: World) {
  const { releaseReservationsForRemovalInTx } = await import('@/lib/fulfillment/overallocation-rebalancer')
  // Every component alike, so a kit's rows stay in matching quantities.
  for (const part of s.parts) {
    const item = { productId: part.productId, warehouseId: s.mainId }
    const { quantity, reservedQty } = await s.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: item }, select: { quantity: true, reservedQty: true } })
    const removal = Number(quantity) - (Number(reservedQty) - part.factor)
    const outcome = await s.db.$transaction((tx) => releaseReservationsForRemovalInTx(tx, item, removal, { source: 'stock_adjustment' }, [s.orderId]))
    assert.ok(outcome.releases.length > 0, 'a reservation was released')
  }
  assert.ok(await s.db.accountingSyncLog.count({ where: { type: 'ALLOCATION_REVERSAL', status: 'PENDING' } }) > 0, 'its reversal journal is waiting to post')
}

/** Everything a retry could write: the refund, its adoptions and movements, the stock, the journals, the tasks and the log. */
async function written(s: World, refundId: string) {
  return {
    refund: await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { returnWarehouseId: true, returnCostSplit: true, reversalStagingState: true, accountingRetryRequired: true, lines: { select: { costLayerSnapshot: true }, orderBy: { id: 'asc' } } } }),
    adopted: await adoptedUnits(s, refundId),
    movements: await refundMovements(s, refundId),
    stock: await s.stockNow(),
    // Not credit notes: a waiting retry queues one that was never queued (these broken refunds have none).
    journals: await s.db.accountingSyncLog.count({ where: { type: { not: 'CREDIT_NOTE' } } }),
    tasks: (await s.activity('refund_adoption_reclass_owed')).length,
    took: (await s.activity('refund_adopted_returns_inbox')).length,
  }
}

for (const kit of [false, true]) {
  for (const where of ['shop', 'IMS'] as const) {
    test(`a released reservation's reversal still pending at the retry (${kit ? 'kit' : 'product'}, ${where}): the retry refuses and undoes all of the take-over, then finishes once it posts`, { skip }, async () => {
      const run = async (failing: boolean) => {
        let answer: Awaited<ReturnType<typeof end>> | undefined
        await withOrder({ kit }, async (s) => {
          await s.batch()
          await releaseOneByStockDecrease(s)
          await s.ship(2)
          await s.batch()
          const how = where === 'shop' ? {} : { inIms: true }
          if (!failing) {
            // Healthy: the reservation's reversal has posted before the refund is recorded.
            await s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
            await s.refund(5, how)
          } else {
            const refundId = await s.refundWaiting(5, how)
            await s.arrive(1)
            const before = await written(s, refundId)
            assert.deepEqual(await (await actions()).retryRefundAccounting(refundId), { success: false, error: UNSETTLED })
            assert.deepEqual(await written(s, refundId), before, 'the refused retry wrote nothing')
            assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId, type: 'CREDIT_NOTE' } }), 1, 'the credit note it never had is queued, once')
            assert.equal(before.adopted + before.movements + before.tasks + before.took, 0)
            assert.equal((await retryState(s, refundId)).accountingWarning, UNSETTLED)
            await s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
            await retry(refundId)
            const each = s.parts.reduce((sum, part) => sum + part.factor, 0)
            assert.equal(await adoptedUnits(s, refundId), each)
            assert.equal(await refundMovements(s, refundId), each)
          }
          await s.batch()
          await s.batch()
          answer = await end(s)
        })
        return answer!
      }
      const healthy = await run(false)
      const partial = await run(true)
      assert.deepEqual({ unearned: partial.unearned, allocated: partial.allocated }, { unearned: 0, allocated: 0 }, 'nothing stays in 1210 or Unearned')
      assert.equal(partial.owed, 4)
      assert.equal(Math.round((partial.cogs - partial.owed) * 100) / 100, healthy.cogs)
      assert.deepEqual(partial.stock, healthy.stock)
      assert.equal(partial.shipped, healthy.shipped)
    })
  }
}

// ---------------------------------------------------------------------------
// The refusals that remain: the older restock-only path, where no reversal is ever staged again
// ---------------------------------------------------------------------------

/**
 * A waiting refund on an order that no longer carries a revenue deferral (not reachable by the refund's own steps: set by hand).
 * Staging is not what the retry runs then, so arrivals cannot be adopted there.
 */
async function loseDeferral(s: World, data: { paidAt?: null } = {}) {
  // The amount goes too: a mark cleared with the amount kept is what a full refund leaves, and that can still be reversed.
  await s.db.salesOrder.update({ where: { id: s.orderId }, data: { revenueDeferredDate: null, revenueDeferredBatchRef: null, unearnedRevenueAmount: null, inventoryAllocatedDate: null, ...data } })
}

test('arrivals before the batch has seen the dispatch: refused with a text that says it finishes by itself, and it does after the batch', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    const refundId = await s.refundWaiting(2)
    await s.arrive(1)
    await loseDeferral(s, { paidAt: null })
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } })
    const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')

    assert.deepEqual(await retryWaitingRefundAccounting(), { attempted: 1, succeeded: 0, refused: 1 })
    const refused = await retryState(s, refundId)
    assert.match(String(refused.accountingWarning), /has not been through the nightly accounting batch yet\. Nothing was booked, so no unit is counted twice\. IMS finishes the refund by itself after the next batch; nothing needs doing\./)
    assert.equal(await refundMovements(s, refundId), 0)
    assert.equal(await adoptedUnits(s, refundId), 0)

    await s.batch()
    assert.deepEqual(await retryWaitingRefundAccounting(), { attempted: 1, succeeded: 1, refused: 0 })
    assert.equal((await retryState(s, refundId)).accountingRetryRequired, false)
    assert.equal(await adoptedUnits(s, refundId), 1)
    assert.equal(await refundMovements(s, refundId), 1)
    assert.equal(await s.returnedOnHand(), 2)
  })
})

test('arrivals where no batch will change anything: refused with the text that says it cannot be finished in the app', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    const refundId = await s.refundWaiting(2)
    await s.arrive(1)
    await loseDeferral(s)
    const refused = await (await actions()).retryRefundAccounting(refundId)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /IMS cannot match them to this refund\. Nothing was booked, so no unit is counted twice\. This cannot be finished in the app: check the order's return movements and contact support\./)
    assert.doesNotMatch(String(refused.error), /by itself/)
    assert.equal(await refundMovements(s, refundId), 0)
    assert.equal(await s.returnedOnHand(), 1)
  })
})
